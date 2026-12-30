/**
 * The texts and dedupe keys of the closing report's notifications. Pure, so they are tested without
 * I/O. The words are Indonesian: they are read by depot staff and head office.
 */

/** What a close reports about its day; null is a figure that was not read or not entered. */
export interface ClosingFigures {
  gallons: number | null;
  revenueIdr: number | null;
  expectedIdr: number | null;
  depositedIdr: number | null;
}

/** Depots named in the 22:00 list; the rest is counted. */
const LISTED_DEPOTS = 10;
const MONTHS = ['Jan', 'Feb', 'Mar', 'Apr', 'Mei', 'Jun', 'Jul', 'Agu', 'Sep', 'Okt', 'Nov', 'Des'];

export const rupiah = (idr: number): string => `${idr < 0 ? '-' : ''}Rp${Math.abs(idr).toLocaleString('id-ID')}`;

/** `2026-12-27` as `27 Des 2026`. It is already a business day, so no time zone is involved. */
export function businessDateLabel(date: string): string {
  const [year, month, day] = date.split('-').map(Number);
  return `${day} ${MONTHS[month - 1]} ${year}`;
}

export function closingSummary({ gallons, revenueIdr, expectedIdr, depositedIdr }: ClosingFigures): string {
  const sales =
    gallons === null || revenueIdr === null
      ? 'penjualan belum terbaca'
      : `${gallons} galon, omzet ${rupiah(revenueIdr)}`;
  return `${sales}; ${cashPart(expectedIdr, depositedIdr)}`;
}

function cashPart(expectedIdr: number | null, depositedIdr: number | null): string {
  if (depositedIdr === null) return 'uang setoran belum diisi';
  if (expectedIdr === null) return `setor ${rupiah(depositedIdr)}, yang harus disetor belum terhitung`;
  const difference = depositedIdr - expectedIdr;
  const verdict = difference === 0 ? 'pas' : `selisih ${rupiah(difference)}`;
  return `setor ${rupiah(depositedIdr)} dari ${rupiah(expectedIdr)}, ${verdict}`;
}

export const closedDigestLine = (depotName: string, date: string, figures: ClosingFigures): string =>
  `${depotName} ${businessDateLabel(date)}: ${closingSummary(figures)}`;

export function notClosedDigest(date: string, depotNames: readonly string[]): string {
  const rest = depotNames.length - LISTED_DEPOTS;
  const named = depotNames.slice(0, LISTED_DEPOTS).join(', ');
  return `${depotNames.length} depot belum tutup buku ${businessDateLabel(date)}: ${named}${
    rest > 0 ? `, dan ${rest} lainnya` : ''
  }`;
}

/** `closedAt` is in the keys: a day head office reopened and the depot closed again is told again. */
export const closingKeys = {
  closed: (depotId: string, date: string, closedAt: string): string =>
    `closing-closed:${depotId}:${date}:${closedAt}`,
  closedDigest: (depotId: string, date: string, closedAt: string, recipient: string): string =>
    `closing-digest:${depotId}:${date}:${closedAt}:${recipient}`,
  notClosed: (depotId: string, date: string): string => `closing-not-closed:${depotId}:${date}`,
  notClosedDigest: (date: string, recipient: string): string => `closing-digest-open:${date}:${recipient}`,
};
