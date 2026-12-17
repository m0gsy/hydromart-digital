import { SettingType } from '@hydromart/platform';

export interface SettingDef {
  key: string;
  label: string;
  type: SettingType;
  unit?: string;
  min?: number;
  max?: number;
  envDefault: number | string;
  /**
   * `string` settings only: anchored regex the value must match. `min`/`max` cannot police
   * a string, and a CSV something downstream has to parse fails at the reader rather than
   * at the person who typed it otherwise. Enforced by SettingsSliceService.put.
   */
  pattern?: string;
  /** Global-only tunable: no per-depot override is offered (server rejects DEPOT scope). */
  global?: boolean;
  /** Per-depot only: no network default is offered (server rejects GLOBAL scope). */
  depotOnly?: boolean;
  /**
   * CA-1-41: this value is a document, not a figure — a regulation table measured in
   * kilobytes. Stated on the DEF rather than guessed from the key or sniffed from the unit
   * string, so the console can render it a textarea and the DTO's length limit has
   * something to point at other than a hardcoded list of key names.
   */
  long?: boolean;
}

// SalaryConfiguration business tunables. Env keys stay the boot-time fallback; values
// here are the documented defaults so the UI can show "ikut default (N)" before any override.
// envDefault must mirror this service's env.validation.ts defaults.
export const SETTING_DEFS: SettingDef[] = [
  { key: 'workStartTime', label: 'Jam masuk', type: 'string', unit: 'HH:MM', envDefault: '08:00' },
  {
    key: 'lateToleranceMinutes',
    label: 'Toleransi keterlambatan',
    type: 'int',
    unit: 'menit',
    min: 0,
    max: 120,
    envDefault: 15,
  },
  {
    key: 'lateDeductionAmount',
    label: 'Potongan terlambat',
    type: 'money',
    unit: 'Rp',
    min: 0,
    max: 1000000,
    envDefault: 10000,
  },
  {
    key: 'dailyRateTraining',
    label: 'Upah harian training',
    type: 'money',
    unit: 'Rp',
    min: 0,
    max: 10000000,
    envDefault: 30000,
  },
  {
    key: 'absenceDeductionAmount',
    label: 'Potongan absen',
    type: 'money',
    unit: 'Rp',
    min: 0,
    max: 10000000,
    envDefault: 0,
  },
  {
    key: 'standardWorkingMinutes',
    label: 'Jam kerja standar',
    type: 'int',
    unit: 'menit',
    min: 0,
    max: 1440,
    envDefault: 480,
  },
  // D2 — the unpaid break, taken off any day of six hours or more before overtime is
  // reckoned. Two keys because Friday is longer (Jumatan). Per depot, and settable to 0 by
  // a depot that genuinely pays its people through the break.
  {
    key: 'breakMinutes',
    label: 'Istirahat (hari biasa)',
    type: 'int',
    unit: 'menit (0 = istirahat dibayar)',
    min: 0,
    max: 240,
    envDefault: 60,
  },
  {
    key: 'breakMinutesFriday',
    label: 'Istirahat (Jumat)',
    type: 'int',
    unit: 'menit (0 = istirahat dibayar)',
    min: 0,
    max: 240,
    envDefault: 90,
  },
  {
    key: 'annualLeaveQuotaDays',
    label: 'Kuota cuti tahunan',
    type: 'int',
    unit: 'hari kerja',
    min: 0,
    max: 60,
    envDefault: 12,
  },
  {
    key: 'weeklyOffDays',
    label: 'Hari libur mingguan',
    type: 'string',
    unit: '0=Min..6=Sab, koma',
    envDefault: '',
  },
  // M24-17. Multipliers are stored ×100 so the settings store stays integer-only
  // (150 = 1.5×). 0 on the ordinary multiplier switches overtime pay off entirely.
  {
    key: 'overtimeMultiplierPct',
    label: 'Pengali lembur hari kerja',
    type: 'int',
    unit: '% (150 = 1,5x)',
    min: 0,
    max: 500,
    envDefault: 150,
  },
  {
    key: 'overtimeOffDayMultiplierPct',
    label: 'Pengali lembur hari libur',
    type: 'int',
    unit: '% (200 = 2x)',
    min: 0,
    max: 500,
    envDefault: 200,
  },
  // Q-13 statutory payroll. Percentages are stored ×100 so the settings store stays
  // integer-only (100 = 1.00%). Every one of these moves on the government's schedule,
  // not ours — an accountant must be able to correct them without a deploy. Legal source
  // is named against each so a reader can check the number, not just trust it.
  {
    // Perpres 64/2020: 5% of wage, 1% employee / 4% employer.
    key: 'bpjsHealthEmployeePctX100',
    label: 'BPJS Kesehatan — potongan karyawan',
    type: 'int',
    unit: '% ×100 (100 = 1,00%)',
    min: 0,
    max: 2000,
    envDefault: 100,
  },
  {
    key: 'bpjsHealthCeilingIdr',
    label: 'BPJS Kesehatan — batas upah',
    type: 'int',
    unit: 'IDR/bulan (0 = tanpa batas)',
    min: 0,
    envDefault: 12_000_000,
  },
  {
    // PP 46/2015: JHT 5,7% total, 2% employee. No wage ceiling.
    key: 'bpjsJhtEmployeePctX100',
    label: 'BPJS JHT — potongan karyawan',
    type: 'int',
    unit: '% ×100 (200 = 2,00%)',
    min: 0,
    max: 2000,
    envDefault: 200,
  },
  {
    // PP 45/2015: JP 3% total, 1% employee, wage ceiling re-issued annually by BPJS.
    key: 'bpjsJpEmployeePctX100',
    label: 'BPJS Jaminan Pensiun — potongan karyawan',
    type: 'int',
    unit: '% ×100 (100 = 1,00%)',
    min: 0,
    max: 2000,
    envDefault: 100,
  },
  {
    // PP 46/2015 + PP 44/2015: the employer's half - Kesehatan 4%, JHT 3,7%, JP 2%, JKM 0,30%,
    // JKK 0,24-1,74% by risk class. Used by the company-cost report only.
    key: 'bpjsHealthEmployerPctX100',
    label: 'BPJS Kesehatan — beban perusahaan',
    type: 'int',
    unit: '% ×100 (400 = 4,00%)',
    min: 0,
    max: 2000,
    envDefault: 400,
  },
  {
    key: 'bpjsJhtEmployerPctX100',
    label: 'BPJS JHT — beban perusahaan',
    type: 'int',
    unit: '% ×100 (370 = 3,70%)',
    min: 0,
    max: 2000,
    envDefault: 370,
  },
  {
    key: 'bpjsJpEmployerPctX100',
    label: 'BPJS Jaminan Pensiun — beban perusahaan',
    type: 'int',
    unit: '% ×100 (200 = 2,00%)',
    min: 0,
    max: 2000,
    envDefault: 200,
  },
  {
    key: 'bpjsJkkPctX100',
    label: 'BPJS JKK — beban perusahaan (sesuai kelas risiko)',
    type: 'int',
    unit: '% ×100 (24 = 0,24%, kelas terendah)',
    min: 0,
    max: 500,
    envDefault: 24,
  },
  {
    key: 'bpjsJkmPctX100',
    label: 'BPJS JKM — beban perusahaan',
    type: 'int',
    unit: '% ×100 (30 = 0,30%)',
    min: 0,
    max: 500,
    envDefault: 30,
  },
  {
    key: 'bpjsJpCeilingIdr',
    label: 'BPJS Jaminan Pensiun — batas upah',
    type: 'int',
    unit: 'IDR/bulan (0 = tanpa batas)',
    min: 0,
    envDefault: 10_547_400,
  },
  {
    // PMK 250/PMK.03/2008: biaya jabatan 5% of gross, capped Rp 500.000/month.
    key: 'occupationalCostPctX100',
    label: 'Biaya jabatan',
    type: 'int',
    unit: '% ×100 (500 = 5,00%)',
    min: 0,
    max: 2000,
    envDefault: 500,
  },
  {
    key: 'occupationalCostCapIdr',
    label: 'Biaya jabatan — batas',
    type: 'int',
    unit: 'IDR/bulan',
    min: 0,
    envDefault: 500_000,
  },
  {
    // UU 36/2008 Article 21(5a): 20% higher rate for an employee with no NPWP.
    key: 'noNpwpSurchargePct',
    label: 'Tambahan PPh 21 tanpa NPWP',
    type: 'int',
    unit: '%',
    min: 0,
    max: 100,
    envDefault: 20,
  },
  // CA-1-45 — the payslip THR rides, per depot. Empty is what every depot reads until
  // someone fills it in, so no payslip moves on its own the release this lands.
  //
  // It is the payslip's PERIOD, and a payslip cannot be generated until its month has
  // ended (`assertPeriodClosed`). PP 36/2021 wants THR paid at latest H-7, so the month
  // named here is the one BEFORE hari raya: naming the hari-raya month itself pays it in
  // the following month, which is late. The unit says so, because a setting whose correct
  // value is a month earlier than the obvious one will otherwise be typed wrong once.
  {
    key: 'thrPeriodMonth',
    label: 'Bulan pembayaran THR',
    type: 'string',
    unit: 'YYYY-MM, periode slip SEBELUM hari raya (kosong = nonaktif)',
    envDefault: '',
    pattern: '^$|^\\d{4}-(0[1-9]|1[0-2])$',
  },
  {
    key: 'tenureRaiseLadder',
    label: 'Kenaikan gaji masa kerja (Kepala Depot)',
    type: 'string',
    unit: 'tahun:persen, koma (mis. 1:5,2:10)',
    envDefault: '',
  },
  // Depot SOP: denda telat bertingkat, per jabatan. Three rupiah steps in the order the
  // SOP table prints them — telat 1, telat 2, tidak absen. Empty = the depot keeps the flat
  // `lateDeductionAmount` above, so no existing depot's payroll moves on its own.
  {
    key: 'lateFineStaff',
    label: 'Denda telat bertingkat — staf',
    type: 'string',
    unit: 'telat1,telat2,tidakAbsen (Rp)',
    envDefault: '',
    pattern: '^$|^\\d+,\\d+,\\d+$',
  },
  /**
   * The three TER tables (PMK 168/2023), as JSON, per category.
   *
   * A setting rather than a constant for the same reason every other rate here is one:
   * the numbers are a regulation, they move on the regulator's schedule, and an accountant
   * must be able to load them without a deploy. It ships EMPTY, and empty means the
   * annualised progressive method keeps running — see domain/statutory.ts.
   *
   * Shape: {"A":[{"upToIdr":5400000,"rate":0},…],"B":[…],"C":[…]} with the top band of each
   * category open-ended (`upToIdr: null`). `assertTerTable` refuses anything partial,
   * unsorted, or with a percentage typed as a whole number.
   *
   * `reference/pph21-ter-pmk-168-2023.json` holds the regulation's own three tables in
   * exactly that shape — 44, 40 and 41 bands — ready to paste into this setting. It is a
   * reference, NOT a default: nothing loads it, and until somebody pastes it deliberately
   * the annualised method keeps running. `test/unit/ter-table-reference.spec.ts` proves the
   * file is shaped the way the loader above demands, which is the failure that would
   * otherwise show up as a single ignored log line and a payroll run that quietly used the
   * other method.
   */
  {
    key: 'pph21TerTableJson',
    label: 'Tabel TER PPh 21 (PMK 168/2023)',
    type: 'string',
    unit: 'JSON per kategori A/B/C',
    envDefault: '',
    // 125 bands across three categories: 4.2 KB minified, 7.4 KB as it ships in
    // `reference/pph21-ter-pmk-168-2023.json`.
    long: true,
  },
  {
    key: 'lateFineManager',
    label: 'Denda telat bertingkat — kepala depot',
    type: 'string',
    unit: 'telat1,telat2,tidakAbsen (Rp)',
    envDefault: '',
    pattern: '^$|^\\d+,\\d+,\\d+$',
  },
  // Both boundaries are minutes AFTER `workStartTime`, not clock times — the same frame
  // `lateToleranceMinutes` already uses, and the frame `Attendance.lateMinutes` is recorded
  // in. For the SOP's 07:50 start that makes 09:00 = 70 and 10:00 = 130. 0 = step disabled.
  {
    key: 'lateTier2AfterMinutes',
    label: 'Batas denda telat 2',
    type: 'int',
    unit: 'menit setelah jam masuk (0 = nonaktif)',
    min: 0,
    max: 1440,
    envDefault: 0,
  },
  {
    key: 'absentAfterMinutes',
    label: 'Batas dianggap tidak absen',
    type: 'int',
    unit: 'menit setelah jam masuk (0 = nonaktif)',
    min: 0,
    max: 1440,
    envDefault: 0,
  },
  // Depot SOP: a daily gallon-sales target ladder paid IN FULL to every staff member who
  // attended that day. Separate from the bonus-rule engine, which is monthly and reckons in
  // IDR — a daily gallon step cannot be expressed as a metric there. Empty = feature off.
  {
    key: 'dailySalesBonusTiers',
    label: 'Bonus target penjualan harian (galon)',
    type: 'string',
    unit: 'galon:rupiah, koma (mis. 120:15000,150:20000)',
    envDefault: '',
    pattern: '^$|^\\d+:\\d+(,\\d+:\\d+)*$',
  },
  // The attendance point of ONE depot, so per depot only: a network default would fence every
  // other depot around somebody else's door. Empty = the depot's own master coordinates
  // (depot-service), the same point the courier fence uses. Dot-decimal only: "-6,2001" and a
  // pasted "-6.25, 106.97" used to be stored and then read as no point at all.
  {
    key: 'geofenceLat',
    label: 'Titik absen — lintang',
    type: 'string',
    unit: 'desimal pakai titik (mis. -6.2001); kosong = lokasi depot',
    envDefault: '',
    min: -90,
    max: 90,
    pattern: '^$|^-?\\d{1,3}(\\.\\d+)?$',
    depotOnly: true,
  },
  {
    key: 'geofenceLng',
    label: 'Titik absen — bujur',
    type: 'string',
    unit: 'desimal pakai titik (mis. 106.8123); kosong = lokasi depot',
    envDefault: '',
    min: -180,
    max: 180,
    pattern: '^$|^-?\\d{1,3}(\\.\\d+)?$',
    depotOnly: true,
  },
  // Face thresholds (x100: 62 = 0.62). Global-only and SUPER_ADMIN-only to write: they decide
  // who may punch in and who is flagged as a duplicate, network-wide. ENV is the initial default.
  {
    key: 'faceMatchX100',
    label: 'Ambang kecocokan wajah',
    type: 'int',
    unit: 'x100 (62 = 0,62); makin tinggi makin ketat',
    min: 1,
    max: 100,
    envDefault: 62,
    global: true,
  },
  {
    key: 'faceDupX100',
    label: 'Ambang wajah duplikat',
    type: 'int',
    unit: 'x100 (75 = 0,75)',
    min: 1,
    max: 100,
    envDefault: 75,
    global: true,
  },
  {
    key: 'geofenceRadiusM',
    label: 'Radius absen (geofence)',
    type: 'int',
    unit: 'meter (0 = nonaktif)',
    min: 0,
    max: 5000,
    envDefault: 0,
  },
  // Offline punches carry a device timestamp. Anything that reaches us quickly is
  // indistinguishable from a live punch (geofence and face are re-checked server-side either
  // way), so only the ones that sat on the device long enough for the clock to matter go to HR.
  {
    key: 'offlineAutoAcceptMinutes',
    label: 'Absen offline lolos otomatis',
    type: 'int',
    unit: 'menit (0 = selalu minta persetujuan)',
    min: 0,
    max: 240,
    envDefault: 10,
  },
  {
    key: 'offlineMaxAgeHours',
    label: 'Batas usia absen offline',
    type: 'int',
    unit: 'jam',
    min: 1,
    // 14 days (owner decision 2026-12-17). The server was out for three days on 14-17 Dec 2026 and a
    // 24-hour window would have refused every punch the phones held through it. Anything older than
    // offlineAutoAcceptMinutes still waits for HR's approval, so a longer window does not mean a
    // longer blind spot: it means HR sees those punches instead of re-entering them by hand.
    max: 336,
    envDefault: 336,
  },
  // Performance scoring (C2). The three weights need not add to 100 — the score renormalises
  // them, and it renormalises again whenever a component cannot be measured at all.
  {
    key: 'perfWeightAttendance',
    label: 'Bobot kehadiran',
    type: 'int',
    unit: 'bobot',
    min: 0,
    max: 100,
    envDefault: 40,
  },
  {
    key: 'perfWeightDiscipline',
    label: 'Bobot kedisiplinan',
    type: 'int',
    unit: 'bobot',
    min: 0,
    max: 100,
    envDefault: 30,
  },
  {
    key: 'perfWeightSales',
    label: 'Bobot penjualan',
    type: 'int',
    unit: 'bobot',
    min: 0,
    max: 100,
    envDefault: 30,
  },
  {
    key: 'perfSalesTargetMonthly',
    label: 'Target penjualan depot per bulan',
    type: 'money',
    unit: 'Rp (0 = tanpa target)',
    min: 0,
    max: 100000000000,
    envDefault: 0,
  },
];

// Null-prototype so keys like `constructor`/`toString` don't resolve to inherited
// Object.prototype members and slip past the `if (!def) throw` unknown-key guard.
export const SETTING_DEF_BY_KEY: Record<string, SettingDef> = Object.assign(
  Object.create(null),
  Object.fromEntries(SETTING_DEFS.map((d) => [d.key, d])),
);
