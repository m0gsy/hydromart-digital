import { Injectable, Logger } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { SettingsCache } from '@hydromart/platform';

import { StatutoryRates, TerTable, assertTerTable } from '../domain/statutory';
import { SETTING_DEF_BY_KEY } from './setting-defs';

/**
 * Typed config for hr-service. Business tunables (attendance/payroll) resolve through the
 * SettingsCache: depot override ?? global override ?? this getter's own ENV read.
 */
@Injectable()
export class HrConfigService {
  private readonly logger = new Logger(HrConfigService.name);

  constructor(
    private readonly config: ConfigService,
    private readonly settings: SettingsCache,
  ) {}

  private num(key: string): number {
    return Number(this.config.getOrThrow(key));
  }

  private tunableNum(key: string, envValue: number, depotId: string | null): number {
    const def = SETTING_DEF_BY_KEY[key];
    return this.settings.effective(key, def.type, envValue, depotId) as number;
  }

  private tunableStr(key: string, envValue: string, depotId: string | null): string {
    const def = SETTING_DEF_BY_KEY[key];
    return this.settings.effective(key, def.type, envValue, depotId) as string;
  }

  get nodeEnv(): string {
    return this.config.get<string>('NODE_ENV', 'development');
  }
  get isProduction(): boolean {
    return this.nodeEnv === 'production';
  }
  get port(): number {
    return this.num('HR_SERVICE_PORT');
  }
  get corsOrigins(): string[] {
    return this.config
      .get<string>('CORS_ALLOWED_ORIGINS', 'http://localhost:3000')
      .split(',')
      .map((o) => o.trim())
      .filter((o) => o.length > 0);
  }
  get rateLimit(): { ttlSeconds: number; limit: number } {
    return { ttlSeconds: this.num('RATE_LIMIT_TTL_SECONDS'), limit: this.num('RATE_LIMIT_MAX') };
  }
  /** Master switch for cross-depot assignments (default off): routes 404, the sweep is a no-op. */
  get depotAssignmentEnabled(): boolean {
    return this.config.get<boolean>('DEPOT_ASSIGNMENT_ENABLED', false) === true;
  }
  get timeZone(): string {
    return this.config.get<string>('PRICING_TZ', 'Asia/Jakarta');
  }
  /**
   * HR-2: the longest check-in to check-out gap paid as a shift. Past it the day is held PENDING for
   * HR. A plain env value (12-24, validated at boot), not a per-depot tunable: it guards against a
   * forgotten check-out, which is the same mistake in every depot.
   */
  get maxShiftHours(): number {
    return Number(this.config.get<number | string>('HR_MAX_SHIFT_HOURS', 18));
  }

  // --- Attendance / payroll effective business values (per depot) ---
  workStartTime(depotId: string | null = null): string {
    return this.tunableStr(
      'workStartTime',
      this.config.get<string>('HR_WORK_START_TIME', '08:00'),
      depotId,
    );
  }
  lateToleranceMinutes(depotId: string | null = null): number {
    return this.tunableNum('lateToleranceMinutes', this.num('HR_LATE_TOLERANCE_MINUTES'), depotId);
  }
  /** Sync delay a device-timestamped punch may have before HR has to approve it (0 = never auto-accept). */
  offlineAutoAcceptMinutes(depotId: string | null = null): number {
    return this.tunableNum('offlineAutoAcceptMinutes', 10, depotId);
  }
  /** Oldest device timestamp still accepted; past this the punch needs a manual HR entry. */
  offlineMaxAgeHours(depotId: string | null = null): number {
    return this.tunableNum('offlineMaxAgeHours', 336, depotId);
  }
  lateDeductionAmount(depotId: string | null = null): number {
    return this.tunableNum('lateDeductionAmount', this.num('HR_LATE_DEDUCTION_IDR'), depotId);
  }
  dailyRateTraining(depotId: string | null = null): number {
    return this.tunableNum('dailyRateTraining', this.num('HR_DAILY_RATE_TRAINING_IDR'), depotId);
  }
  absenceDeductionAmount(depotId: string | null = null): number {
    return this.tunableNum('absenceDeductionAmount', this.num('HR_ABSENCE_DEDUCTION_IDR'), depotId);
  }
  standardWorkingMinutes(depotId: string | null = null): number {
    return this.tunableNum(
      'standardWorkingMinutes',
      this.num('HR_STANDARD_WORKING_MINUTES'),
      depotId,
    );
  }
  /**
   * D2 — the unpaid break subtracted from a day of at least six hours before overtime is
   * reckoned. 90 minutes on Friday, 60 on every other day; a depot that pays its break
   * overrides the pair to 0. No env var: this is a rota number, changed from the settings
   * screen, and a release is the wrong unit of change for it.
   */
  breakMinutes(isFriday: boolean, depotId: string | null = null): number {
    return isFriday
      ? this.tunableNum('breakMinutesFriday', 90, depotId)
      : this.tunableNum('breakMinutes', 60, depotId);
  }
  /** Weekly non-working weekdays as a CSV ("0,6"); '' = every day is a working day. */
  /** M24-17: ×100 so the settings store stays integer-only (150 = 1.5×). */
  overtimeMultiplierPct(depotId: string | null = null): number {
    return this.tunableNum(
      'overtimeMultiplierPct',
      Number(this.config.get<string>('HR_OVERTIME_MULTIPLIER_PCT', '150')),
      depotId,
    );
  }

  /**
   * The statutory deduction rates (Q-13): BPJS employee shares, their wage ceilings,
   * biaya jabatan and the no-NPWP surcharge.
   *
   * Percentages are stored ×100 in the settings store (integer-only) and divided back
   * here, so callers deal in real percentages. Every value is per-depot tunable for the
   * same reason the rest are: a rate changes by regulation, not by release.
   */
  statutoryRates(depotId: string | null = null): StatutoryRates {
    const pct = (key: string, env: string, fallback: string): number =>
      this.tunableNum(key, Number(this.config.get<string>(env, fallback)), depotId) / 100;
    const idr = (key: string, env: string, fallback: string): number =>
      this.tunableNum(key, Number(this.config.get<string>(env, fallback)), depotId);
    return {
      healthEmployeePct: pct('bpjsHealthEmployeePctX100', 'HR_BPJS_HEALTH_EMPLOYEE_PCT_X100', '100'),
      healthCeilingIdr: idr('bpjsHealthCeilingIdr', 'HR_BPJS_HEALTH_CEILING_IDR', '12000000'),
      jhtEmployeePct: pct('bpjsJhtEmployeePctX100', 'HR_BPJS_JHT_EMPLOYEE_PCT_X100', '200'),
      jpEmployeePct: pct('bpjsJpEmployeePctX100', 'HR_BPJS_JP_EMPLOYEE_PCT_X100', '100'),
      jpCeilingIdr: idr('bpjsJpCeilingIdr', 'HR_BPJS_JP_CEILING_IDR', '10547400'),
      occupationalCostPct: pct('occupationalCostPctX100', 'HR_OCCUPATIONAL_COST_PCT_X100', '500'),
      occupationalCostCapIdr: idr('occupationalCostCapIdr', 'HR_OCCUPATIONAL_COST_CAP_IDR', '500000'),
      noNpwpSurchargePct: idr('noNpwpSurchargePct', 'HR_NO_NPWP_SURCHARGE_PCT', '20'),
    };
  }

  /**
   * The employer's BPJS rates, for the company-cost report. A separate method (not more keys
   * on `statutoryRates`) because every payslip path reads that one, and nothing on a payslip
   * may depend on a cost that is not deducted from anybody.
   */
  employerRates(depotId: string | null = null): Pick<
    StatutoryRates,
    'healthEmployerPct' | 'jhtEmployerPct' | 'jpEmployerPct' | 'jkkPct' | 'jkmPct'
  > {
    const pct = (key: string, env: string, fallback: string): number =>
      this.tunableNum(key, Number(this.config.get<string>(env, fallback)), depotId) / 100;
    return {
      healthEmployerPct: pct('bpjsHealthEmployerPctX100', 'HR_BPJS_HEALTH_EMPLOYER_PCT_X100', '400'),
      jhtEmployerPct: pct('bpjsJhtEmployerPctX100', 'HR_BPJS_JHT_EMPLOYER_PCT_X100', '370'),
      jpEmployerPct: pct('bpjsJpEmployerPctX100', 'HR_BPJS_JP_EMPLOYER_PCT_X100', '200'),
      jkkPct: pct('bpjsJkkPctX100', 'HR_BPJS_JKK_PCT_X100', '24'),
      jkmPct: pct('bpjsJkmPctX100', 'HR_BPJS_JKM_PCT_X100', '30'),
    };
  }

  /**
   * The TER table for this depot, or `{}` when none is loaded.
   *
   * Parsed and VALIDATED on every read rather than trusted: the value is typed into a
   * settings screen, and a table that is half-typed or has percentages as whole numbers
   * would withhold the wrong amount from every payslip it touched. A refused table logs
   * the reason and behaves as no table at all, which is the state the service ships in.
   *
   * `upToIdr: null` in the JSON is the open-ended top band — JSON has no Infinity.
   */
  pph21TerTable(depotId: string | null = null): TerTable {
    const raw = this.tunableStr('pph21TerTableJson', this.config.get<string>('HR_PPH21_TER_TABLE_JSON', ''), depotId);
    if (!raw.trim()) return {};
    let parsed: TerTable;
    try {
      const json = JSON.parse(raw) as Record<string, { upToIdr: number | null; rate: number }[]>;
      parsed = Object.fromEntries(
        Object.entries(json).map(([category, bands]) => [
          category,
          bands.map((b) => ({ upToIdr: b.upToIdr ?? Number.POSITIVE_INFINITY, rate: b.rate })),
        ]),
      ) as TerTable;
    } catch (error) {
      this.logger.error(`PPh 21 TER table ignored — not valid JSON: ${(error as Error).message}`);
      return {};
    }
    const problem = assertTerTable(parsed);
    if (problem) {
      this.logger.error(`PPh 21 TER table ignored — ${problem}`);
      return {};
    }
    return parsed;
  }

  /** Weekly-off days and national holidays share this rate (M24-17). */
  overtimeOffDayMultiplierPct(depotId: string | null = null): number {
    return this.tunableNum(
      'overtimeOffDayMultiplierPct',
      Number(this.config.get<string>('HR_OVERTIME_OFF_DAY_MULTIPLIER_PCT', '200')),
      depotId,
    );
  }

  /** Working days of ANNUAL/PERMISSION leave an employee gets per calendar year. */
  annualLeaveQuotaDays(depotId: string | null = null): number {
    return this.tunableNum(
      'annualLeaveQuotaDays',
      Number(this.config.get<string>('HR_ANNUAL_LEAVE_QUOTA_DAYS', '12')),
      depotId,
    );
  }
  weeklyOffDays(depotId: string | null = null): string {
    return this.tunableStr(
      'weeklyOffDays',
      this.config.get<string>('HR_WEEKLY_OFF_DAYS', ''),
      depotId,
    );
  }
  /** Component weights for the performance score. They need not add to 100 (C2). */
  performanceWeights(depotId: string | null = null): {
    attendance: number;
    discipline: number;
    sales: number;
  } {
    return {
      attendance: this.tunableNum('perfWeightAttendance', 40, depotId),
      discipline: this.tunableNum('perfWeightDiscipline', 30, depotId),
      sales: this.tunableNum('perfWeightSales', 30, depotId),
    };
  }
  /** Monthly depot sales target the sales component scores against; 0 = no target set. */
  performanceSalesTarget(depotId: string | null = null): number {
    return this.tunableNum('perfSalesTargetMonthly', 0, depotId);
  }
  /**
   * Attendance geofence settings for a depot: HR's point (lat/lng, '' = unset) + radius
   * (0 = disabled). Settings only: an unset point means the depot's master location, which
   * AttendanceService looks up (it is not a setting).
   */
  geofence(depotId: string | null = null): {
    lat: number | null;
    lng: number | null;
    radiusM: number;
  } {
    const parse = (s: string): number | null => {
      const n = Number(s);
      return s.trim() !== '' && Number.isFinite(n) ? n : null;
    };
    return {
      lat: parse(this.tunableStr('geofenceLat', '', depotId)),
      lng: parse(this.tunableStr('geofenceLng', '', depotId)),
      radiusM: this.tunableNum('geofenceRadiusM', 0, depotId),
    };
  }
  /**
   * Depot SOP tiered late fine for one jabatan, as the SOP's own three-number CSV.
   * '' = this depot has no tiered fine and keeps the flat `lateDeductionAmount`.
   */
  lateFineCsv(isDepotManager: boolean, depotId: string | null = null): string {
    return isDepotManager
      ? this.tunableStr(
          'lateFineManager',
          this.config.get<string>('HR_LATE_FINE_MANAGER', ''),
          depotId,
        )
      : this.tunableStr('lateFineStaff', this.config.get<string>('HR_LATE_FINE_STAFF', ''), depotId);
  }
  /** Minutes after `workStartTime` at which the second late step starts; 0 = disabled. */
  lateTier2AfterMinutes(depotId: string | null = null): number {
    return this.tunableNum(
      'lateTier2AfterMinutes',
      Number(this.config.get<string>('HR_LATE_TIER2_AFTER_MINUTES', '0')),
      depotId,
    );
  }
  /** Minutes after `workStartTime` past which the SOP counts the day as not attended; 0 = disabled. */
  absentAfterMinutes(depotId: string | null = null): number {
    return this.tunableNum(
      'absentAfterMinutes',
      Number(this.config.get<string>('HR_ABSENT_AFTER_MINUTES', '0')),
      depotId,
    );
  }
  /** Daily gallon-target bonus ladder as CSV ("120:15000,150:20000"); '' = feature off. */
  dailySalesBonusTiers(depotId: string | null = null): string {
    return this.tunableStr(
      'dailySalesBonusTiers',
      this.config.get<string>('HR_DAILY_SALES_BONUS_TIERS', ''),
      depotId,
    );
  }
  /** The 'YYYY-MM' payslip month THR is paid in; '' = no THR line at all (CA-1-45). */
  thrPeriodMonth(depotId: string | null = null): string {
    return this.tunableStr(
      'thrPeriodMonth',
      this.config.get<string>('HR_THR_PERIOD_MONTH', ''),
      depotId,
    );
  }

  /** Depot-head tenure raise ladder as CSV ("1:5,2:10"); '' = no automatic raise (Rule-E). */
  tenureRaiseLadder(depotId: string | null = null): string {
    return this.tunableStr(
      'tenureRaiseLadder',
      this.config.get<string>('HR_TENURE_RAISE_LADDER', ''),
      depotId,
    );
  }

  // --- Face recognition. ENV is the initial default; a GLOBAL override (SUPER_ADMIN only,
  // stored x100 because the settings store is integer-only) wins over it. ---
  /** Owner, 2026-12-14: attendance is a stamped photo, with no face recognition. */
  get photoOnlyAttendance(): boolean {
    return this.config.get<string>('HR_FACE_RECOGNITION', 'on') === 'off';
  }
  /** On once every depot phone runs an app that checks for fake GPS; older ones are then refused. */
  get requireLocationCheck(): boolean {
    return this.config.get<string>('HR_REQUIRE_LOCATION_CHECK', 'off') === 'on';
  }
  get faceVerifierDriver(): string {
    return this.config.get<string>('FACE_VERIFIER_DRIVER', 'onnx');
  }
  get faceMatchThreshold(): number {
    return this.faceThreshold('faceMatchX100', 'HR_FACE_MATCH_THRESHOLD');
  }
  get faceDuplicateThreshold(): number {
    return this.faceThreshold('faceDupX100', 'HR_FACE_DUPLICATE_THRESHOLD');
  }
  private faceThreshold(key: string, env: string): number {
    return this.tunableNum(key, Math.round(this.num(env) * 100), null) / 100;
  }
  get faceModelPath(): string {
    return this.config.get<string>('HR_FACE_MODEL_PATH', './models/arcface.onnx');
  }
  get faceServiceUrl(): string {
    return this.config.get<string>('FACE_SERVICE_URL', '');
  }
  /** Face plan: `off` (default) changes nothing; `shadow` compares the local engine with NEO. */
  get faceFallback(): 'off' | 'shadow' {
    return this.config.get<'off' | 'shadow'>('FACE_FALLBACK', 'off');
  }
  /** The scanner uploaded documents go through. A blank host means there is none. */
  get clamd(): { host: string; port: number } {
    return { host: this.config.get<string>('CLAMD_HOST', ''), port: this.config.get<number>('CLAMD_PORT', 3310) };
  }
  /** face-service base URL + the service key it is called with. */
  get faceService(): { url: string; internalKey: string } {
    return {
      url: this.faceServiceUrl,
      internalKey: this.config.get<string>('INTERNAL_SERVICE_KEY', ''),
    };
  }
  /**
   * Key the enrolled embeddings are encrypted with at rest (B-19). Required in production
   * by env validation; the dev fallback keeps a local box and CI running on throwaway data.
   */
  get faceEncryptionKey(): string {
    return this.config.get<string>('HR_FACE_ENCRYPTION_KEY', 'hydromart-dev-face-key');
  }
  /** order-service base URL + internal key for the SALES_TOTAL bonus aggregate. */
  get orderService(): { url: string; internalKey: string } {
    return {
      url: this.config.get<string>('ORDER_SERVICE_URL', ''),
      internalKey: this.config.get<string>('INTERNAL_SERVICE_KEY', ''),
    };
  }
  /** auth-service base URL + internal key for provisioning staff logins on import. */
  get authService(): { url: string; internalKey: string } {
    return {
      url: this.config.get<string>('AUTH_SERVICE_URL', ''),
      internalKey: this.config.get<string>('INTERNAL_SERVICE_KEY', ''),
    };
  }
  /** crm-service base URL + internal key for HR notifications (in-app feed + WhatsApp). */
  get crmService(): { url: string; internalKey: string } {
    return {
      url: this.config.get<string>('CRM_SERVICE_URL', ''),
      internalKey: this.config.get<string>('INTERNAL_SERVICE_KEY', ''),
    };
  }
  /**
   * depot-service base URL + internal key, for the two reads that cross that boundary:
   * who a person reports to, and who is the assistant supervisor of a depot.
   *
   * A getter, read when the method runs — NOT a field initialiser. `SupervisionHttpAdapter`
   * has no constructor and reads `process.env` while its fields are built, and
   * `check-endpoint-contracts` can only resolve `this.config.get(...)`; a URL assembled from
   * a bare `process.env` is invisible to it.
   */
  get depotService(): { url: string; internalKey: string } {
    return {
      url: this.config.get<string>('DEPOT_SERVICE_URL', ''),
      internalKey: this.config.get<string>('INTERNAL_SERVICE_KEY', ''),
    };
  }
  /**
   * NEO passive liveness (RisetAI `liveness-api/verify-face-liveness`).
   *
   * `off` asks nothing. `shadow` asks on every punch and only LOGS the verdict — it never
   * blocks and swallows its own failures — so real traffic can be read before it is allowed
   * to refuse anyone. `enforce` rejects a frame the provider calls spoof. When the provider cannot
   * be reached it never reads 'could not check' as 'is live': the punch is held PENDING with no
   * score for HR to judge from the frame (owner, 2026-11-18), never accepted on the match alone.
   * Both modes cost a second NEO hit on every matched punch, which is why the default is `off`.
   * The route exists on fr.neoapi.id (answers 401 without a token, 404 elsewhere); what a real
   * face returns for `is_real` has not been seen, which is why `shadow` comes first.
   */
  get neoLiveness(): { mode: 'off' | 'shadow' | 'enforce'; path: string } {
    const raw = this.config.get<string>('NEO_FR_LIVENESS', 'off');
    const mode = raw === 'enforce' ? 'enforce' : raw === 'shadow' ? 'shadow' : 'off';
    return {
      mode,
      path: this.config.get<string>(
        'NEO_FR_LIVENESS_PATH',
        '/risetai/liveness-api/verify-face-liveness',
      ),
    };
  }

  /** BiznetGio NEO Face Recognition (FACE_VERIFIER_DRIVER=neo). Token is box-`.env` only. */
  get neoFr(): { endpoint: string; token: string; galleryId: string } {
    return {
      endpoint: this.config.get<string>('NEO_FR_ENDPOINT', 'https://fr.neoapi.id'),
      token: this.config.get<string>('NEO_FR_TOKEN', ''),
      galleryId: this.config.get<string>('NEO_FR_GALLERY_ID', 'hydromart-hr'),
    };
  }

  // --- Photo storage (attendance frames + enrolled face source photos). Same env var
  // names as auth-service; 's3' enables uploads, anything else = no-op (photoUrl null). ---
  get storageDriver(): string {
    return this.config.get<string>('STORAGE_DRIVER', 'disabled');
  }
  get storagePublicBaseUrl(): string {
    return this.config.get<string>('STORAGE_PUBLIC_BASE_URL', '');
  }
  get s3(): {
    region: string;
    endpoint: string;
    bucket: string;
    accessKeyId: string;
    secretAccessKey: string;
  } {
    return {
      region: this.config.get<string>('STORAGE_S3_REGION', 'auto'),
      endpoint: this.config.get<string>('STORAGE_S3_ENDPOINT', ''),
      bucket: this.config.get<string>('STORAGE_S3_BUCKET', ''),
      accessKeyId: this.config.get<string>('STORAGE_S3_ACCESS_KEY_ID', ''),
      secretAccessKey: this.config.get<string>('STORAGE_S3_SECRET_ACCESS_KEY', ''),
    };
  }
}
