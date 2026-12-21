// .xlsx side of the bulk-import wizard. exceljs is loaded lazily (dynamic import)
// so only the import pages pay for it — every other route stays untouched.
//
// Why xlsx at all when CSV already works: a spreadsheet carries cell TYPES and cell
// FORMATS. Types kill the "is 150.000 a hundred-fifty-thousand or 150.0?" guesswork
// CSV forces, and formats let the template we hand out pre-mark the phone column as
// Text — which is what stops Excel turning a long number into 8.12E+10 and losing
// digits for real.

import { downloadBlob, neutraliseCell, type CsvCell, type CsvRecord } from './csv';
import type { ExportMeta } from './export-log';

const XLSX_MIME = 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet';

export interface TemplateColumn {
  key: string;
  example: string;
  /** Enum values — become a dropdown in the template so typos never reach us. */
  options?: readonly string[];
  /** Format this column as Text so Excel keeps it verbatim (phone numbers, codes). */
  text?: boolean;
}

/** Rows the wizard can validate; row 1 is the header. Blank rows are dropped. */
const TEMPLATE_VALIDATION_ROWS = 500;

async function excel() {
  return (await import('exceljs')).default;
}

/** A cell can be text, a number, a date, rich text, a hyperlink or a formula result. */
function cellText(value: unknown): string {
  if (value == null) return '';
  // tz-ok: this reads cells of an UPLOADED sheet, where exceljs returns a zone-less spreadsheet date
  // as UTC-midnight — the UTC slice is the date the person typed, not an instant to convert.
  if (value instanceof Date) return value.toISOString().slice(0, 10);
  if (typeof value === 'object') {
    const obj = value as { text?: unknown; result?: unknown; richText?: { text: string }[] };
    if (Array.isArray(obj.richText)) return obj.richText.map((r) => r.text).join('');
    if (obj.text != null) return cellText(obj.text);
    if (obj.result != null) return cellText(obj.result);
    return '';
  }
  return String(value).trim();
}

/** Read the first worksheet into the same header-keyed records the CSV path produces. */
export async function parseXlsxRecords(file: File): Promise<CsvRecord[]> {
  const ExcelJS = await excel();
  const workbook = new ExcelJS.Workbook();
  await workbook.xlsx.load(await file.arrayBuffer());

  const sheet = workbook.worksheets[0];
  if (!sheet) return [];

  // exceljs row.values is 1-indexed with a hole at [0].
  const header = (sheet.getRow(1).values as unknown[]).slice(1).map(cellText);
  if (header.length === 0) return [];

  const records: CsvRecord[] = [];
  sheet.eachRow((row, rowNumber) => {
    if (rowNumber === 1) return;
    const cells = (row.values as unknown[]).slice(1);
    const record = Object.fromEntries(header.map((key, i) => [key, cellText(cells[i])]));
    if (Object.values(record).some((v) => v !== '')) records.push(record);
  });
  return records;
}

/**
 * Excel rejects an inline dropdown source over 255 characters ("We found a problem with
 * some content"), and a comma or quote inside an item splits or breaks it. exceljs writes
 * the string through unchecked, so the file only fails when Excel opens it.
 */
function inlineListSafe(options: readonly string[]): boolean {
  return options.join(',').length <= 255 && !options.some((o) => /[",]/.test(o));
}

/** Build the downloadable template: header + one example row, formats and dropdowns applied. */
export async function buildTemplateXlsx(
  columns: readonly TemplateColumn[],
  sheetName: string,
): Promise<Blob> {
  const ExcelJS = await excel();
  const workbook = new ExcelJS.Workbook();
  const sheet = workbook.addWorksheet(sheetName);
  let lists: ReturnType<typeof workbook.addWorksheet> | undefined;
  let listColumns = 0;

  sheet.addRow(columns.map((c) => c.key));
  sheet.getRow(1).font = { bold: true };
  sheet.addRow(columns.map((c) => c.example));

  columns.forEach((column, index) => {
    const col = sheet.getColumn(index + 1);
    col.width = Math.max(12, column.key.length + 4);
    // '@' = Excel's Text format. Applied BEFORE the user types, which is the only
    // moment that matters: Excel mangles the value on entry, not on save.
    if (column.text) col.numFmt = '@';

    const options = [...new Set((column.options ?? []).map((o) => o.trim()).filter(Boolean))];
    if (options.length > 0) {
      let formula: string;
      if (inlineListSafe(options)) {
        formula = `"${options.join(',')}"`;
      } else {
        // Created after the data sheet so worksheets[0] stays the one the parser reads.
        lists ??= workbook.addWorksheet('Lists', { state: 'hidden' });
        listColumns += 1;
        options.forEach((option, i) => {
          lists!.getCell(i + 1, listColumns).value = option;
        });
        const letter = lists.getColumn(listColumns).letter;
        formula = `Lists!$${letter}$1:$${letter}$${options.length}`;
      }
      // ONE range per column. Assigning `cell.dataValidation` row by row looks equivalent, but
      // exceljs then merges the cells back into ranges and writes overlapping ones ("D2:D501"
      // next to "D10:D501"). Excel treats overlapping validations as corrupt and, on opening,
      // reports "Removed Feature: Data validation" - the dropdown simply vanishes - for every
      // list, short or long. A single range per column cannot overlap.
      const letter = sheet.getColumn(index + 1).letter;
      (
        sheet as unknown as {
          dataValidations: { add(range: string, rule: object): void };
        }
      ).dataValidations.add(`${letter}2:${letter}${TEMPLATE_VALIDATION_ROWS + 1}`, {
        type: 'list',
        allowBlank: true,
        showErrorMessage: true,
        formulae: [formula],
      });
    }
  });

  return new Blob([await workbook.xlsx.writeBuffer()], { type: XLSX_MIME });
}

/**
 * Build a plain single-sheet .xlsx from a header row + data rows — the Excel twin of
 * `toCsv`. Numbers stay numbers, so Excel sums them without a locale fight, and strings
 * stay strings, so a phone number keeps its leading zero instead of becoming 8.12E+10.
 */
export async function toXlsxBlob(
  headers: string[],
  rows: CsvCell[][],
  sheetName: string,
): Promise<Blob> {
  const ExcelJS = await excel();
  const workbook = new ExcelJS.Workbook();
  const sheet = workbook.addWorksheet(sheetName.slice(0, 31)); // Excel's sheet-name limit

  sheet.addRow(headers);
  sheet.getRow(1).font = { bold: true };
  // A string a user typed can start with = + - @: shown, never run (numbers stay numbers).
  for (const row of rows) sheet.addRow(row.map((cell) => (typeof cell === 'number' ? cell : neutraliseCell(cell))));

  headers.forEach((header, index) => {
    sheet.getColumn(index + 1).width = Math.max(12, header.length + 4);
  });

  return new Blob([await workbook.xlsx.writeBuffer()], { type: XLSX_MIME });
}

export interface WorkbookSheet {
  /** Tab name (cut to Excel's 31 characters). */
  name: string;
  headers: string[];
  rows: CsvCell[][];
  /** Header names whose cells are written verbatim (phone, coordinates): everything else is neutralised. */
  raw?: readonly string[];
  /** Header names formatted as Text so Excel keeps leading zeros. */
  text?: readonly string[];
  /** One-cell lines under the table (attribution, notes). */
  footer?: string[];
}

/**
 * A multi-sheet .xlsx for an export. Every string cell goes through `neutraliseCell` (a name that
 * starts with = + - @ is shown, never run) except the `raw` columns; numbers stay numbers; no cell
 * is ever a formula object.
 */
export async function toWorkbookBlob(sheets: readonly WorkbookSheet[]): Promise<Blob> {
  const ExcelJS = await excel();
  const workbook = new ExcelJS.Workbook();
  for (const s of sheets) {
    const sheet = workbook.addWorksheet(s.name.slice(0, 31));
    sheet.addRow(s.headers);
    sheet.getRow(1).font = { bold: true };
    for (const row of s.rows) {
      sheet.addRow(
        row.map((cell, i) =>
          typeof cell === 'number' || s.raw?.includes(s.headers[i] ?? '') ? (cell ?? '') : neutraliseCell(cell),
        ),
      );
    }
    for (const line of s.footer ?? []) sheet.addRow([neutraliseCell(line)]);
    s.headers.forEach((header, index) => {
      const col = sheet.getColumn(index + 1);
      col.width = Math.max(12, header.length + 4);
      if (s.text?.includes(header)) col.numFmt = '@';
    });
  }
  return new Blob([await workbook.xlsx.writeBuffer()], { type: XLSX_MIME });
}

/** Build and download an .xlsx in one call — the Excel twin of `downloadCsv`. */
export async function downloadXlsx(
  filename: string,
  headers: string[],
  rows: CsvCell[][],
  sheetName: string,
  meta?: ExportMeta,
): Promise<void> {
  downloadBlob(filename, await toXlsxBlob(headers, rows, sheetName), { rowCount: rows.length, ...meta });
}

export type ImportFileKind = 'spreadsheet' | 'delimited' | 'legacy' | 'unsupported';

/**
 * What the wizard should do with a picked file.
 *
 * `legacy` is the one worth its own case: .xls (Excel 2003) and .ods are still common
 * in offices and exceljs reads neither. Without this they fell through to the CSV
 * parser, which chewed on binary and reported "kolom wajib hilang" — an error about
 * the wrong thing entirely.
 */
export function classifyImportFile(fileName: string): ImportFileKind {
  if (/\.(xlsx|xlsm)$/i.test(fileName)) return 'spreadsheet';
  if (/\.(csv|tsv|txt)$/i.test(fileName)) return 'delimited';
  if (/\.(xls|xlsb|ods|numbers)$/i.test(fileName)) return 'legacy';
  return 'unsupported';
}
