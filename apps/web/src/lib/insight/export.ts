import {
  campaignChannelLabel,
  campaignStatusLabel,
  churnRiskLabel,
  itemTypeLabel,
  ownershipLabel,
  paymentMethodLabel,
  paymentStatusLabel,
  tierLabel,
} from '@/lib/code-labels';
import type { CsvCell } from '@/lib/csv';
import { formatDateTime } from '@/lib/format';

export type ExportTable = { headers: string[]; rows: CsvCell[][] };

/** What a sheet needs to speak words: the screen's `t`, and the depots it can name. */
export interface ExportContext {
  t: (key: string) => string;
  /** Depot names by id, from the depot list the screen already holds. */
  depotNames: Readonly<Record<string, string>>;
}

type Translate = ExportContext['t'];

const isPlain = (v: unknown): v is Record<string, unknown> =>
  typeof v === 'object' && v !== null && !Array.isArray(v);

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const ISO_TIMESTAMP = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}/;
const ENUM_CODE = /^[A-Z][A-Z0-9]*(?:_[A-Z0-9]+)*$/;
/** An id of a person or a thing that has a name: never printed, whatever shape the id has. */
const NAMED_THING_ID =
  /^(customer|courier|driver|product|cashier|operator|account|user|staff|owner)Ids?$/;
/**
 * How to reach or find a person: never in a sheet, whoever opens the widget. A card can carry the
 * deliveries in couriers' hands, recipient phone and address included; the screen does not print
 * them, and a file someone can forward must not either.
 */
const PERSONAL_KEY = /(phone|address|email|lat|lng|latitude|longitude|coordinates?)$/i;
/** Free text and identifiers a person typed or was given: "AIR19L" is a SKU, not a code to translate. */
const WRITTEN_KEY = /(name|number|sku|code|label|note|reason|reference|area|unit|address)$/i;

/** A cell a spreadsheet can hold; anything nested is left out rather than printed as [object Object]. */
const cell = (v: unknown): CsvCell | boolean =>
  v == null || typeof v === 'string' || typeof v === 'number' || typeof v === 'boolean'
    ? (v as CsvCell | boolean)
    : undefined;

/** "orderCount" / "PICKED_UP" -> "Order count" / "Picked up": a name nobody has written words for yet. */
function humanize(key: string): string {
  const words = key
    .replace(/([a-z0-9])([A-Z])/g, '$1 $2')
    .replace(/[_\-.]+/g, ' ')
    .trim()
    .toLowerCase();
  return words.charAt(0).toUpperCase() + words.slice(1);
}

/**
 * The words for a code the server sends: the label helpers first, then the order status and the
 * sheet's own words. A code with none stays as it is, unless it is plainly a code (it has an
 * underscore), which is spelled out.
 */
function codeWord(t: Translate, code: string): string {
  for (const label of [
    paymentMethodLabel,
    paymentStatusLabel,
    tierLabel,
    churnRiskLabel,
    itemTypeLabel,
    campaignStatusLabel,
    campaignChannelLabel,
    ownershipLabel,
  ]) {
    const word = label(t, code);
    if (word !== code) return word;
  }
  for (const key of [`order.status.${code}`, `insight.sheet.value.${code}`]) {
    const word = t(key);
    if (word !== key) return word;
  }
  return code.includes('_') ? humanize(code) : code;
}

function valueOf(ctx: ExportContext, key: string, v: string | number | boolean): CsvCell {
  if (typeof v === 'boolean') return ctx.t(v ? 'insight.sheet.yes' : 'insight.sheet.no');
  if (typeof v !== 'string') return v;
  // A timestamp is a business event in WIB, never the ISO text the server stores.
  if (ISO_TIMESTAMP.test(v)) return formatDateTime(v);
  return !WRITTEN_KEY.test(key) && ENUM_CODE.test(v) ? codeWord(ctx.t, v) : v;
}

function headerOf(t: Translate, key: string): string {
  const full = `insight.sheet.col.${key}`;
  const found = t(full);
  return found !== full ? found : humanize(key);
}

/** A column that is only ids for a reader: dropped rather than printed as 36 characters each. */
function isIdColumn(key: string, values: unknown[]): boolean {
  if (key === 'id' || NAMED_THING_ID.test(key)) return true;
  const present = values.filter((v) => v != null);
  return present.length > 0 && present.every((v) => typeof v === 'string' && UUID.test(v));
}

/**
 * The rows a widget's answer can honestly be exported as: the answer itself when it is a list of
 * records, or else its first list of records. Anything else (a single total, a chart series of
 * bare numbers) has no table in it, so it returns null and the menu offers no export.
 *
 * What a person opens is words, not what the API called things: Indonesian headers, "Ya"/"Tidak"
 * for a flag, WIB text for a time, the label helpers' words for a code, a depot's name for its
 * id. A column that is only ids (a record's own id, a customer, courier or product id, anything
 * that is a bare UUID) is left out, so a sheet never carries a value nobody can read. A key with
 * no header written yet is spelled out in words. Column order is the order the keys first appear in.
 */
export function exportTable(data: unknown, ctx: ExportContext): ExportTable | null {
  const list = Array.isArray(data)
    ? data
    : isPlain(data)
      ? Object.values(data).find((v) => Array.isArray(v) && v.length > 0 && v.every(isPlain))
      : undefined;
  if (!Array.isArray(list) || list.length === 0 || !list.every(isPlain)) return null;

  const keys = [
    ...new Set(list.flatMap((r) => Object.keys(r).filter((k) => cell(r[k]) !== undefined))),
  ];
  const columns: { key: string; read: (r: Record<string, unknown>) => CsvCell }[] = [];
  for (const key of keys) {
    if (PERSONAL_KEY.test(key)) continue;
    if (key === 'depotId') {
      // A row that already names its depot in words needs nothing more; otherwise the depot list
      // the screen holds turns the id into a name (and a column of unknown depots is left out).
      if (keys.includes('depotName') || keys.includes('depot')) continue;
      const named = (r: Record<string, unknown>): CsvCell => ctx.depotNames[String(r.depotId)] ?? null;
      // A network row is the depot itself: its own `name` already says which one.
      const repeatsName = list.every((r) => named(r) == null || named(r) === r.name);
      if (!repeatsName && list.some((r) => named(r) != null)) {
        // A depot the list cannot name still reads as words: a blank cell looks like "no depot".
        const unnamed = ctx.t('insight.sheet.depotUnnamed');
        columns.push({ key, read: (r) => (r.depotId ? (named(r) ?? unnamed) : null) });
      }
      continue;
    }
    if (isIdColumn(key, list.map((r) => r[key]))) continue;
    columns.push({
      key,
      read: (r) => {
        const v = cell(r[key]);
        return v == null ? null : valueOf(ctx, key, v);
      },
    });
  }
  if (columns.length === 0) return null;

  // Two keys can share one header ("Kurir"); a repeated header is spelled from its own key instead.
  const used = new Set<string>();
  const headers = columns.map(({ key }) => {
    let header = headerOf(ctx.t, key);
    if (used.has(header)) header = humanize(key);
    for (let n = 2; used.has(header); n += 1) header = `${humanize(key)} ${n}`;
    used.add(header);
    return header;
  });
  return { headers, rows: list.map((r) => columns.map((c) => c.read(r))) };
}
