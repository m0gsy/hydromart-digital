export { DomainError, HTTP_STATUS } from './domain/domain-error';
export { StaleWriteError, assertFresh, isDecisionOnlyPatch } from './domain/stale-write';
export { readAllPages } from './domain/read-all';
export type { PendingItem } from './domain/pending-item';
export { INT4_MAX, MAX_DAYS, decimalMax } from './domain/number-bounds';
export {
  pageArgs,
  nextCursor,
  encodeCursor,
  decodeCursor,
  type KeysetArgs,
  type KeysetQuery,
} from './domain/keyset';
export { Role } from './domain/role.enum';
export { money } from './domain/money';
export { netProfit, type NetProfitTerms } from './domain/net-profit';
export {
  DEFAULT_TAX_ROUNDING,
  TaxRounding,
  computePpn,
  isTaxRounding,
  roundIdr,
} from './domain/tax';
export {
  APPROXIMATE_ACCURACY_M,
  geofenceEnabled,
  gridCell1km,
  gridCellCenter,
  haversineKm,
  haversineMeters,
  isApproximateFix,
  onCoarseGrid,
  withinGeofence,
  type Geofence,
} from './domain/geo';
export { normalizeIdPhone } from './domain/phone';
export {
  pointInServiceArea,
  depotServes,
  servingDepot,
  readServiceArea,
  type ServingDepot,
  cross as areaCross,
  within as areaWithin,
  type LatLng,
  type ServiceArea,
} from './domain/service-area';
export {
  BUSINESS_TIME_ZONE,
  addLocalDays,
  addLocalMonths,
  dayStartUtc,
  localDayKey,
  localDayRange,
  localHour,
  localMinutesOfDay,
  localMonthKey,
  localMonthRange,
  startOfLocalDay,
  startOfLocalMonth,
  zoneOffsetMs,
} from './domain/business-time';
export {
  runImport,
  type ImportRowResult,
  type ImportRowOutcome,
  type ImportRowStatus,
  type ImportSummary,
} from './domain/import-runner';
export { AuthenticatedUser, RequestContext } from './http/authenticated-user';
export { getRequestContext, isTrustedProxyPeer } from './http/request-context';
export { REQUEST_ID_HEADER, requestId } from './http/request-id';
export { HTTP_LOG_OPTIONS, redactUrl } from './http/request-log';
export {
  clientIpTracker,
  clientTracker,
  isInternalCall,
  perClientThrottle,
} from './http/per-client-throttle';
export {
  AI_TOKEN_AUDIENCE,
  EXTERNAL_JWKS_PATH,
  EXTERNAL_TOKEN_ALGORITHM,
  MACHINE_TOKEN_AUDIENCE,
  TOKEN_ALGORITHM,
  TOKEN_AUDIENCE,
  TOKEN_ISSUER,
} from './nest/token-claims';
export {
  keyThumbprint,
  userTokenKeys,
  verifyUserToken,
  type UserClaims,
} from './nest/access-token';
export {
  EXTERNAL_ACCESS_KEY,
  ExternalAccess,
  ExternalKeyStore,
  MACHINE_ROLE,
  externalKeyStore,
  resetExternalKeyStores,
  tokenAlgorithm,
  verifiedExternalCaller,
  verifyExternalToken,
  type ExternalCaller,
  type ExternalClaims,
  type ExternalKeyStoreOptions,
} from './nest/external-access';
export {
  Public,
  Roles,
  Can,
  CurrentUser,
  SelfScoped,
  IS_PUBLIC_KEY,
  ROLES_KEY,
  CAPABILITY_KEY,
  SELF_SCOPED_KEY,
  MachineCan,
  MACHINE_CAPABILITY_KEY,
  OwnerCan,
  OWNER_CAPABILITY_KEY,
  AuditSelfRecorded,
  AUDIT_SELF_RECORDED_KEY,
} from './nest/decorators';
export { assertCapability, ownerCan } from './nest/capability';
export {
  recordAuditEvent,
  recordAuditEventOrThrow,
  AuditWriteError,
  type AuditEvent,
  type AuditTrailConfig,
} from './nest/audit-trail';
export {
  AUDIT_KINDS,
  KEEP_DAYS,
  KEEP_DAYS_LONG,
  isLongKeep,
  isHrLongKeep,
  isHrMustRecordFirst,
  kindOfAction,
  mustRecordFirst,
  refuseFirstEnabled,
  type AuditKind,
} from './nest/audit-rules';
export { HttpAuditSink, enableAuditTrail } from './nest/audit-recorder';
export { parkAuditBefore, parkAuditBeforeOf, parkAuditBeforeRow } from './nest/audit-before';
export {
  AuditMutationsInterceptor,
  AUDIT_MUTATION_SINK,
  describeRoute,
  redactBody,
  type AuditMutationSink,
} from './nest/audit-mutations.interceptor';
export {
  startCapabilityRefresh,
  httpCapabilityLoader,
  capabilityMatrixStatus,
  resetCapabilityRefreshStatus,
  type CapabilityMatrixStatus,
} from './nest/capability-refresh';
export { rbacHealth, type RbacHealth } from './nest/rbac-health';
export { JwtAuthGuard } from './nest/jwt-auth.guard';
export { RolesGuard } from './nest/roles.guard';
export { DepotScopeGuard } from './nest/depot-scope.guard';
export {
  assertDepotAccess,
  assertRowDepot,
  assertDepotOwnership,
  depotScopeIds,
  reportScopeIds,
  scopedDepotSet,
  depotWhere,
  isDepotLocked,
  isDepotResolved,
  isDepotScoped,
  effectiveScope,
  DEPOT_LOCKED_ROLES,
  DEPOT_SCOPED_ROLES,
} from './nest/depot-scope';
export {
  configureDepotScope,
  httpDepotScopeResolver,
  resetDepotScope,
  resolveDepotScope,
  depotScopeStatus,
  type DepotScopeStatus,
} from './nest/depot-scope-resolver';
export { httpSuperiorResolver, type SuperiorResolver } from './nest/superior-resolver';
export {
  httpAccountNameResolver,
  labelWithoutPhone,
  maskedPhoneLabel,
  type AccountNameResolver,
} from './nest/account-name-resolver';
export { ANONYMOUS_CUSTOMER_ID, httpRestrictedCustomers, type RestrictedCustomers } from './nest/restricted-customers';
export { httpDeviceIntegrity, type DeviceIntegrityToken, type DeviceIntegrityVerdict } from './nest/device-integrity';
export { httpFeatureFlagReader, type FeatureFlagReader } from './nest/feature-flag-reader';
export { InternalAuthGuard, InternalCallers, INTERNAL_KEY_HEADER } from './nest/internal-auth.guard';
export { serviceCaller } from './http/service-identity';
export { LOG_REDACT_PATHS, redactPaths, maskPhone } from './nest/log-redact';
export { AllExceptionsFilter, isMalformedId } from './nest/all-exceptions.filter';
export { alertServerError, redactLogText } from './nest/error-alerter';
export { initSentry, captureServerError } from './nest/sentry';
export { guardProcess } from './nest/process-guard';
export { GlobalValidationPipe } from './nest/validation.pipe';
export { IsNotBefore } from './nest/date-range.validator';
export { IsWithinDays, MAX_RANGE_DAYS } from './nest/date-range-span.validator';
export { IsPublicHttpsUrl } from './nest/public-url.validator';
export { IsIanaTimezone } from './nest/timezone.validator';
export { enableMetrics, reportDegraded } from './nest/metrics';
export {
  DEFAULT_MAX_ROWS,
  loggedQueryBounds,
  queryBoundsMiddleware,
  type QueryBoundsMiddleware,
  type QueryBoundsOptions,
  type QueryBoundsParams,
} from './nest/query-bounds';
export { protectDocs } from './nest/docs-guard';
export { requiredSecret, loginTokenSecret, optionalSecret, internalServiceKey } from './config/env-secret';
export { UPLOAD_LIMITS } from './upload/upload-limits';
export { sniffFileType, SNIFFED_MIME, type SniffedType } from './upload/file-type';
export {
  SettingType,
  SettingRow,
  SettingsSource,
  coerce,
  resolveRaw,
  SettingsCache,
} from './config/settings';
export {
  SettingsSliceService,
  narrowSettingsSchema,
  type SettingDef,
  type SettingOverrides,
  type SettingsSliceRepository,
  type PutSettingInput,
} from './config/settings-slice';
