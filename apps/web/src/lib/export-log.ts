import { api } from './api';
import { endpoints } from './endpoints';
import { sessionRole } from './roles';

/** What a browser-built file is, for the export log: the dataset as the person knows it, and how many rows. */
export interface ExportMeta {
  dataset?: string;
  rowCount?: number;
}

const FORMAT_BY_EXTENSION: Record<string, 'CSV' | 'XLSX' | 'PDF'> = { csv: 'CSV', xlsx: 'XLSX', pdf: 'PDF' };

/**
 * Says to the audit trail that this person took a file out of the app.
 *
 * The files are built in the browser from what the screen already fetched, so the server never sees
 * them leave: the read was recorded at the gateway, the DOWNLOAD only the browser can report. One call,
 * from the one place every file is saved (`downloadBlob`), so a screen written tomorrow is covered.
 *
 * Staff only (the route is closed to customers, whose own data export has its own ledger); a failure to
 * write the entry must never read as a failed download, so it is swallowed.
 */
export async function recordBrowserExport(filename: string, meta: ExportMeta = {}): Promise<void> {
  const format = FORMAT_BY_EXTENSION[(/\.([a-z0-9]{2,5})$/i.exec(filename)?.[1] ?? '').toLowerCase()];
  const role = sessionRole();
  if (!format || !role || role === 'CUSTOMER') return;
  const dataset = (meta.dataset ?? filename.replace(/\.[a-z0-9]{2,5}$/i, '')).trim().slice(0, 200);
  if (!dataset) return;
  try {
    await api.post(
      endpoints.admin.recordExport,
      { dataset, format, ...(meta.rowCount !== undefined ? { rowCount: Math.max(0, Math.floor(meta.rowCount)) } : {}) },
      true,
    );
  } catch {
    // the file is already in their hands
  }
}
