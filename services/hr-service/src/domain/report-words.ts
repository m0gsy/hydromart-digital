// The words a person reads in an HR export, where the database holds a code, a UTC instant or a
// "2026-12" period. Pure, no I/O. The word maps mirror the web's `hrFix.map.*`, so a screen and
// the file downloaded from it say the same thing.

import { localDayKey, localMinutesOfDay } from '@hydromart/platform';

import { calendarDayText } from './calendar';

/** A stored code as its word; an unknown code is printed as it came, so a new member never blanks a cell. */
export function wordOf(words: Readonly<Record<string, string>>, code: string): string {
  return words[code] ?? code;
}

export const ATTENDANCE_STATUS_WORD: Readonly<Record<string, string>> = {
  PRESENT: 'Hadir',
  LATE: 'Terlambat',
  ABSENT: 'Absen',
  LEAVE: 'Cuti',
  HOLIDAY: 'Libur',
  PENDING: 'Menunggu persetujuan',
};

export const PAYROLL_STATUS_WORD: Readonly<Record<string, string>> = {
  DRAFT: 'Draft',
  APPROVED: 'Disetujui',
  PAID: 'Dibayar',
};

export const LEAVE_STATUS_WORD: Readonly<Record<string, string>> = {
  PENDING_MANAGER: 'Menunggu atasan',
  PENDING_HR: 'Menunggu HR',
  APPROVED: 'Disetujui',
  REJECTED: 'Ditolak',
  CANCELLED: 'Dibatalkan',
};

export const ASSET_TYPE_WORD: Readonly<Record<string, string>> = {
  MOTORCYCLE: 'Motor',
  SMARTPHONE: 'Ponsel',
  UNIFORM: 'Seragam',
  LAPTOP: 'Laptop',
  PRINTER: 'Printer',
  SCANNER: 'Scanner',
  OTHER: 'Lainnya',
};

export const ASSET_STATUS_WORD: Readonly<Record<string, string>> = {
  AVAILABLE: 'Tersedia',
  ASSIGNED: 'Dipegang',
  RETURNED: 'Dikembalikan',
  MAINTENANCE: 'Perbaikan',
  LOST: 'Hilang',
};

export const ANNOUNCE_LEVEL_WORD: Readonly<Record<string, string>> = {
  INFO: 'Informasi',
  WARNING: 'Perhatian',
  URGENT: 'Mendesak',
};

export const ANNOUNCE_DIMENSION_WORD: Readonly<Record<string, string>> = {
  COMPANY: 'Seluruh perusahaan',
  DEPOT: 'Depot',
  DEPARTMENT: 'Departemen',
  POSITION: 'Jabatan',
  EMPLOYEE: 'Karyawan tertentu',
};

/**
 * Where a depot's name could not be read (depot-service down, depot gone): words, never its id.
 * The same line the payslip's depot block prints (payroll.service, `depotShares`).
 */
export const DEPOT_UNNAMED = 'Depot (nama tidak terbaca)';

const MONTH_LABEL = new Intl.DateTimeFormat('id-ID', {
  month: 'long',
  year: 'numeric',
  timeZone: 'UTC',
});

/** "2026-12" read as "Desember 2026"; anything else is printed as it came. */
export function periodLabel(periodMonth: string): string {
  const match = /^(\d{4})-(\d{2})$/.exec(periodMonth);
  if (!match) return periodMonth;
  const month = Number(match[2]);
  if (month < 1 || month > 12) return periodMonth;
  return MONTH_LABEL.format(new Date(Date.UTC(Number(match[1]), month - 1, 1)));
}

/**
 * An instant as a person in `timeZone` reads it: "20 Desember 2026 08:03". The columns hold UTC,
 * so 01:03 UTC is 08:03 WIB; an ISO string in an export reads seven hours early. Empty for no instant.
 */
export function dateTimeText(at: Date | null, timeZone: string): string {
  if (!at) return '';
  const minutes = localMinutesOfDay(at, timeZone);
  const clock = `${String(Math.floor(minutes / 60)).padStart(2, '0')}:${String(minutes % 60).padStart(2, '0')}`;
  return `${calendarDayText(localDayKey(at, timeZone))} ${clock}`;
}
