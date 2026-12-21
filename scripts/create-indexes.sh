#!/usr/bin/env bash
# data_subject_requests_one_open (auth-service, 2026-10-30) is deliberately NOT in the table below: its
# migration builds the unique index only when production has no duplicate open requests and
# otherwise skips it with a NOTICE, so dirty data can never abort `prisma migrate deploy`.
# Build the indexes a pending migration wants, WITHOUT locking writes (audit H-39).
#
#   bash scripts/create-indexes.sh          # build them
#   bash scripts/create-indexes.sh --check  # report only: which are present/invalid
#
# Why this exists: every `CREATE INDEX` in the 135 migration files takes an ACCESS
# EXCLUSIVE-adjacent lock that blocks writes to the table for the whole build. On
# `orders` or `stock_movements` that is a checkout outage. `CREATE INDEX CONCURRENTLY`
# does not block writes — but it cannot run inside a transaction, which is where Prisma
# Migrate puts a migration file's statements.
#
# notifications_dedupeKey_key (crm-service, 2026-10-30) is built by its own migration, not here: the
# column is created by that very migration and every value is NULL, so the build is instant.
#
# webhook_deliveries_endpointId_eventId_key (admin-service, 2026-11-08) is built by its own migration, not here: the
# column is created by that very migration and every value is NULL, so the build is instant.
#
# support_tickets_customerId_idempotencyKey_key (admin-service, 2026-11-08) is built by its own migration, not here: the
# idempotencyKey column is created by that very migration and every value is NULL, so the build is instant.
#
# approvals_once_per_event (depot-service, 2026-12-04) is deliberately NOT in the table below: its migration builds the
# partial unique index only when no duplicate gallon approvals exist and otherwise skips it with a NOTICE, so dirty data can
# never abort `prisma migrate deploy`. The table is tiny (8 rows), so the build is instant.
#
# gallon_returns_depotId_idempotencyKey_key (depot-service, 2026-11-08) is built by its own migration, not here: the
# idempotencyKey column is created by that very migration and every value is NULL, so the build is instant.
#
# gallon_issues_depotId_idempotencyKey_key (depot-service, 2026-11-09) is built by its own migration, not here: the
# idempotencyKey column is created by that very migration and every value is NULL, so the build is instant.
#
# policy_change_requests_status_requestedAt_idx (admin-service, 2026-11-09) is built by its own migration, not here:
# the table is created by that very migration and is empty, so the build is instant.
#
# imported_sales_transactions_depotId_externalRef_lineNo_key (order-service, 2026-11-09) is built by its own migration, not here:
# the lineNo column is created by that very migration, so this script cannot build it first (it failed with
# `column "lineNo" does not exist` and, failing closed, aborted EVERY deploy after #838). Every existing row is
# lineNo 0, so the widened unique index cannot collide, and the table is the small go-live import log.
#
# price_override_proposals_aiSuggestionId_key and purchase_orders_aiSuggestionId_key (depot-service,
# 2026-11-25, HD-17 part A) are built by their own migration, not here: the aiSuggestionId column is
# created by that very migration and every value is NULL, so the build is instant.
#
# campaigns_aiSuggestionId_key (crm-service, 2026-11-26, HD-17 campaign drafts) is built by its own
# migration, not here: the aiSuggestionId column is created by that very migration and every value is
# NULL, so the build is instant.
#
# depot_drafts_prospectId_key and depot_drafts_depotId_key (depot-service, 2026-11-28, HD-21a) sit on a table its own
# migration creates: both are built by that migration, not here, and the build is instant.
#
# depot_quality_holds_depotId_startedAt_idx, depot_quality_holds_one_active_per_depot, depot_lab_tests_depotId_takenOn_idx and
# depot_permits_depotId_validUntil_idx (depot-service, 2026-11-29, HD-14) sit on three tables its own migration creates:
# built by that migration, not here, and the build is instant.
#
# unserved_demand_monthKey_idx (customer-service, 2026-11-27, HD-20b) sits on a table its own migration creates:
# built by that migration, not here, and the build is instant.
#
# b2b_prospects_phoneE164_key, b2b_prospects_source_sourceId_key, b2b_prospects_nameKey_idx,
# b2b_prospects_ownerDepotId_status_idx, b2b_prospects_assignedToId_status_idx, b2b_prospects_kecamatanCode_category_idx,
# b2b_prospects_lastActivityAt_idx, b2b_prospects_latitude_longitude_idx, b2b_prospect_visits_prospectId_visitedAt_idx and
# b2b_do_not_contact_kind_keyHash_key (customer-service, 2026-11-28, AREA-1a) sit on four tables its own migration creates:
# built by that migration, not here, and the build is instant.
#
# wa_messages_campaignId_idx (crm-service, HD-24 PR-B) IS in the table below: its column was added one release earlier by
# 20261203100000_wa_marketing, so the build finds it. A deploy that carries both skips it with a log line (the column check in table_absent).
#
# wa_consents_seq_key, wa_consents_phone_purpose_recordedAt_idx, wa_consents_customerId_purpose_recordedAt_idx,
# wa_consents_source_sourceRef_key, wa_opt_in_codes_code_key, wa_opt_in_codes_expiresAt_idx, wa_messages_dedupeKey_key,
# wa_messages_metaMessageId_key, wa_messages_status_createdAt_idx, wa_messages_monthKey_category_idx,
# wa_messages_phone_createdAt_idx, wa_inbound_events_receivedAt_idx and wa_templates_name_language_key (crm-service,
# 2026-11-29, HD-12/HD-13 WhatsApp number 1) sit on eight tables its own three migrations create: built by those
# migrations, not here, and the build is instant.
#
# So the split is: build concurrently HERE, first; the migration then finds the index
# already present (every one of them is `IF NOT EXISTS`) and is a no-op. On a fresh
# database — CI, a new environment — the migration builds it itself, where locking an
# empty table costs nothing. Same end state either way.
#
# Order of operations on production:
#   1. bash scripts/create-indexes.sh
#   2. bash scripts/migrate-prod.sh
#   3. deploy the new images
#
# Talks to the bundled Postgres the same way backup-db.sh / verify-indexes.sh do:
# docker exec as the trusted local user, no .env needed. Env: PG_CONTAINER, PG_USER.
#
# Exit: 0 = every index present and valid; 1 = a build failed or left an invalid index;
#
# courier_withdrawals_courierId_idempotencyKey_key and withdrawals_franchiseOwnerId_idempotencyKey_key
# (payout-service, 2026-10-30) are built by their own migration, not here: the columns are created by
# that very migration and every value is NULL, so the build is instant.
#       2 = can't reach the Postgres container.
set -uo pipefail

CONTAINER="${PG_CONTAINER:-hydromart-postgres}"
PG_USER="${PG_USER:-hydromart}"
CHECK_ONLY=0
[ "${1:-}" = "--check" ] && CHECK_ONLY=1

# A deploy runs the PREVIOUS release's deploy.sh, so its own call to this is not there yet on the first
# release that needs the key; a migrating deploy runs this script from the NEW tree, before any container
# is recreated. Idempotent, and never prints the value.
if [ "$CHECK_ONLY" -eq 0 ]; then
  bash "$(dirname "$0")/ensure-prospect-key.sh" || exit 2
fi

ok() { echo "  ✅ $1"; }
no() { echo "  ❌ $1"; }

FAIL=0

# One statement against one service DB.
psql_do() { docker exec "$CONTAINER" psql -tAX -U "$PG_USER" -d "hydromart_$1" -c "$2" 2>&1; }

# THREE indexes are deliberately NOT in the table below yet: order_disputes_customerId_idx,
# cashbook_entries_reversesId_key, and orders_trackingToken_key.
#
# The deploy builds these indexes BEFORE it runs migrations, and the column they index has
# to exist first. Registering it in the same release as the migration that adds
# order_disputes."customerId" made the build fail on a column that was not there — and this
# script did exactly what it should: refused, rather than letting the migration build it
# under an ACCESS EXCLUSIVE lock. The deploy rolled back cleanly and production stayed on
# the previous release.
#
# It goes in with the erasure executor that reads the column, one release AFTER the column
# — the same "column first, code later" order the migration's own header states.
#
# cashbook_entries_reversesId_key (CA-2-22) hit the identical wall, in the identical way,
# with this warning already written above it: the index was registered here in the SAME
# release as the migration that adds `cashbook_entries."reversesId"`, so the production
# deploy of 40c78a11 refused and rolled back. Nothing shipped, which is the guard working.
#
# It goes back in the release AFTER the column is on production. Until then the reversal
# guard is `findReversalOf` in cashbook.service.ts alone — a read-then-write, so two
# operators pressing the button in the same instant could still post two reversals. That
# window is why the index is coming back, and it is one release wide.
#
# orders_trackingToken_key (#34, 2026-10-01) hit the SAME wall on its FIRST attempt, before
# ever reaching production: the registration below and the migration's own `ADD COLUMN
# "trackingToken"` were in the SAME release, so this script tried to build an index on a
# column that did not exist yet — "column does not exist" — and the deploy refused and
# rolled back cleanly, exactly as designed. It goes in one release after the column is live,
# same as the two above. Until then the token is 128 bits of randomness (randomBytes(16)),
# not a 1-in-N identifier a near-term collision is realistic for.
#
# fraud_flags_one_open_per_entity (2026-10-30, race program) is deliberately NOT in the table below
# either, for a different reason: its migration builds the index only when production has no
# duplicate OPEN flags and otherwise skips it with a NOTICE, so a dirty table can never abort
# `prisma migrate deploy`. The flags table is small; the plain build under that guard is cheap.
#
# db|index name|CREATE INDEX CONCURRENTLY statement. One line per index; keep the index
# name identical to the one the migration creates, or the migration will build a second
# copy under Prisma's default name.
# PYO-2/PYO-3 (2026-09-17): four indexes on two brand-new tables. On production they build
# in an instant because the tables are empty — they are listed because the H-39 gate asks
# every new index for a concurrent path, and a table that is empty today will not be at the
# next migration. The PENDING predicate is dollar-quoted: this block is a single-quoted
# shell string, and one apostrophe in it would end the table right there.
#
# Item 5 fase 1 (2026-10-04): four indexes across three promo-service migrations, all
# shipping in the same release — same PYO-2/PYO-3 situation. `promo_rules`/`promo_applications`
# are created by the FIRST of the three (20261002144839_promo_rules), so at the moment this
# script runs (before any migration in the release) every one of these tables is still
# absent; `table_absent` skips all four correctly, and each owning migration builds its own
# index under a lock that costs nothing on an empty table. They stay registered here for
# whichever migration touches this table next.
# Multi-owner depots (2026-10-29): four indexes on the brand-new depot_owners table, created
# by 20261029100000_depot_owners — same situation as PYO-2/PYO-3 above: absent when this
# script runs, so table_absent skips them and the migration builds them on an empty table.
INDEXES='
depot|depot_owners_depotId_effectiveTo_idx|CREATE INDEX CONCURRENTLY IF NOT EXISTS "depot_owners_depotId_effectiveTo_idx" ON "depot_owners"("depotId", "effectiveTo")
depot|depot_owners_ownerId_effectiveTo_idx|CREATE INDEX CONCURRENTLY IF NOT EXISTS "depot_owners_ownerId_effectiveTo_idx" ON "depot_owners"("ownerId", "effectiveTo")
depot|depot_owners_open_owner_key|CREATE UNIQUE INDEX CONCURRENTLY IF NOT EXISTS "depot_owners_open_owner_key" ON "depot_owners"("depotId", "ownerId") WHERE "effectiveTo" IS NULL
depot|depot_owners_open_primary_key|CREATE UNIQUE INDEX CONCURRENTLY IF NOT EXISTS "depot_owners_open_primary_key" ON "depot_owners"("depotId") WHERE "effectiveTo" IS NULL AND "isPrimary"
product|product_price_changes_productId_changedAt_idx|CREATE INDEX CONCURRENTLY IF NOT EXISTS "product_price_changes_productId_changedAt_idx" ON "product_price_changes"("productId", "changedAt")
payout|hq_release_requests_status_createdAt_idx|CREATE INDEX CONCURRENTLY IF NOT EXISTS "hq_release_requests_status_createdAt_idx" ON "hq_release_requests"("status", "createdAt")
payout|hq_release_requests_one_pending_per_owner|CREATE UNIQUE INDEX CONCURRENTLY IF NOT EXISTS "hq_release_requests_one_pending_per_owner" ON "hq_release_requests"("franchiseOwnerId") WHERE "status"::text = $$PENDING$$
payout|payout_bank_accounts_subjectId_key|CREATE UNIQUE INDEX CONCURRENTLY IF NOT EXISTS "payout_bank_accounts_subjectId_key" ON "payout_bank_accounts"("subjectId")
payout|payout_bank_accounts_status_createdAt_idx|CREATE INDEX CONCURRENTLY IF NOT EXISTS "payout_bank_accounts_status_createdAt_idx" ON "payout_bank_accounts"("status", "createdAt")
auth|audit_logs_kind_createdAt_idx|CREATE INDEX CONCURRENTLY IF NOT EXISTS "audit_logs_kind_createdAt_idx" ON "audit_logs"("kind", "createdAt")
delivery|deliveries_customerId_createdAt_idx|CREATE INDEX CONCURRENTLY IF NOT EXISTS "deliveries_customerId_createdAt_idx" ON "deliveries"("customerId", "createdAt" DESC)
delivery|deliveries_depotId_failedAt_idx|CREATE INDEX CONCURRENTLY IF NOT EXISTS "deliveries_depotId_failedAt_idx" ON "deliveries"("depotId", "failedAt")
delivery|delivery_status_history_status_createdAt_idx|CREATE INDEX CONCURRENTLY IF NOT EXISTS "delivery_status_history_status_createdAt_idx" ON "delivery_status_history"("status", "createdAt")
order|orders_customerId_createdAt_idx|CREATE INDEX CONCURRENTLY IF NOT EXISTS "orders_customerId_createdAt_idx" ON "orders"("customerId", "createdAt")
order|orders_subscriptionId_createdAt_idx|CREATE INDEX CONCURRENTLY IF NOT EXISTS "orders_subscriptionId_createdAt_idx" ON "orders"("subscriptionId", "createdAt")
order|orders_status_statusChangedAt_idx|CREATE INDEX CONCURRENTLY IF NOT EXISTS "orders_status_statusChangedAt_idx" ON "orders"("status", "statusChangedAt")
payment|payments_cashierShiftId_idx|CREATE INDEX CONCURRENTLY IF NOT EXISTS "payments_cashierShiftId_idx" ON "payments"("cashierShiftId")
depot|stock_movements_itemId_createdAt_idx|CREATE INDEX CONCURRENTLY IF NOT EXISTS "stock_movements_itemId_createdAt_idx" ON "stock_movements"("itemId", "createdAt")
depot|stock_movements_type_createdAt_idx|CREATE INDEX CONCURRENTLY IF NOT EXISTS "stock_movements_type_createdAt_idx" ON "stock_movements"("type", "createdAt")
depot|stock_transfers_reference_key|CREATE UNIQUE INDEX CONCURRENTLY IF NOT EXISTS "stock_transfers_reference_key" ON "stock_transfers"("reference")
depot|stock_transfers_toDepotId_status_sentAt_idx|CREATE INDEX CONCURRENTLY IF NOT EXISTS "stock_transfers_toDepotId_status_sentAt_idx" ON "stock_transfers"("toDepotId", "status", "sentAt")
depot|stock_transfers_fromDepotId_status_sentAt_idx|CREATE INDEX CONCURRENTLY IF NOT EXISTS "stock_transfers_fromDepotId_status_sentAt_idx" ON "stock_transfers"("fromDepotId", "status", "sentAt")
depot|gallon_issues_orderId_key|CREATE UNIQUE INDEX CONCURRENTLY IF NOT EXISTS "gallon_issues_orderId_key" ON "gallon_issues"("orderId")
depot|gallon_returns_orderId_key|CREATE UNIQUE INDEX CONCURRENTLY IF NOT EXISTS "gallon_returns_orderId_key" ON "gallon_returns"("orderId")
depot|gallon_reminders_depotId_customerId_key|CREATE UNIQUE INDEX CONCURRENTLY IF NOT EXISTS "gallon_reminders_depotId_customerId_key" ON "gallon_reminders"("depotId", "customerId")
depot|depot_monthly_closes_depotId_businessMonth_key|CREATE UNIQUE INDEX CONCURRENTLY IF NOT EXISTS "depot_monthly_closes_depotId_businessMonth_key" ON "depot_monthly_closes"("depotId", "businessMonth")
hr|shift_reminders_sent_employeeId_workDate_key|CREATE UNIQUE INDEX CONCURRENTLY IF NOT EXISTS "shift_reminders_sent_employeeId_workDate_key" ON "shift_reminders_sent"("employeeId", "workDate")
customer|customer_profiles_favoriteDepotId_idx|CREATE INDEX CONCURRENTLY IF NOT EXISTS "customer_profiles_favoriteDepotId_idx" ON "customer_profiles"("favoriteDepotId")
customer|reseller_price_changes_customerId_createdAt_idx|CREATE INDEX CONCURRENTLY IF NOT EXISTS "reseller_price_changes_customerId_createdAt_idx" ON "reseller_price_changes"("customerId", "createdAt" DESC)
customer|reseller_price_changes_appliedAt_effectiveAt_idx|CREATE INDEX CONCURRENTLY IF NOT EXISTS "reseller_price_changes_appliedAt_effectiveAt_idx" ON "reseller_price_changes"("appliedAt", "effectiveAt")
crm|notifications_event_createdAt_idx|CREATE INDEX CONCURRENTLY IF NOT EXISTS "notifications_event_createdAt_idx" ON "notifications"("event", "createdAt")
crm|wa_messages_campaignId_idx|CREATE INDEX CONCURRENTLY IF NOT EXISTS "wa_messages_campaignId_idx" ON "wa_messages"("campaignId")
crm|campaigns_scheduledFor_idx|CREATE INDEX CONCURRENTLY IF NOT EXISTS "campaigns_scheduledFor_idx" ON "campaigns"("scheduledFor") WHERE "scheduledFor" IS NOT NULL
admin|scheduled_reports_enabled_nextRunAt_idx|CREATE INDEX CONCURRENTLY IF NOT EXISTS "scheduled_reports_enabled_nextRunAt_idx" ON "scheduled_reports"("enabled", "nextRunAt")
hr|loan_requests_employeeId_createdAt_idx|CREATE INDEX CONCURRENTLY IF NOT EXISTS "loan_requests_employeeId_createdAt_idx" ON "loan_requests"("employeeId", "createdAt")
hr|loan_requests_depotId_status_idx|CREATE INDEX CONCURRENTLY IF NOT EXISTS "loan_requests_depotId_status_idx" ON "loan_requests"("depotId", "status")
hr|loan_requests_employee_pending_key|CREATE UNIQUE INDEX CONCURRENTLY IF NOT EXISTS "loan_requests_employee_pending_key" ON "loan_requests"("employeeId") WHERE "status" = 'PENDING'
hr|employee_depot_moves_employeeId_effectiveDate_idx|CREATE INDEX CONCURRENTLY IF NOT EXISTS "employee_depot_moves_employeeId_effectiveDate_idx" ON "employee_depot_moves"("employeeId", "effectiveDate")
hr|employee_depot_moves_assignmentId_kind_key|CREATE UNIQUE INDEX CONCURRENTLY IF NOT EXISTS "employee_depot_moves_assignmentId_kind_key" ON "employee_depot_moves"("assignmentId", "kind")
hr|employee_depot_assignments_employeeId_startDate_idx|CREATE INDEX CONCURRENTLY IF NOT EXISTS "employee_depot_assignments_employeeId_startDate_idx" ON "employee_depot_assignments"("employeeId", "startDate")
hr|employee_depot_assignments_status_startDate_idx|CREATE INDEX CONCURRENTLY IF NOT EXISTS "employee_depot_assignments_status_startDate_idx" ON "employee_depot_assignments"("status", "startDate")
hr|employee_depot_assignments_status_endDate_idx|CREATE INDEX CONCURRENTLY IF NOT EXISTS "employee_depot_assignments_status_endDate_idx" ON "employee_depot_assignments"("status", "endDate")
hr|payroll_depot_shares_payrollId_depotId_key|CREATE UNIQUE INDEX CONCURRENTLY IF NOT EXISTS "payroll_depot_shares_payrollId_depotId_key" ON "payroll_depot_shares"("payrollId", "depotId")
hr|payroll_depot_shares_depotId_payrollId_idx|CREATE INDEX CONCURRENTLY IF NOT EXISTS "payroll_depot_shares_depotId_payrollId_idx" ON "payroll_depot_shares"("depotId", "payrollId")
forecast|service_settings_scope_depot_id_idx|CREATE INDEX CONCURRENTLY IF NOT EXISTS "service_settings_scope_depot_id_idx" ON "service_settings"("scope", "depot_id")
forecast|service_settings_global_key_key|CREATE UNIQUE INDEX CONCURRENTLY IF NOT EXISTS "service_settings_global_key_key" ON "service_settings"("key") WHERE "scope" = 'GLOBAL'
forecast|service_settings_depot_key_key|CREATE UNIQUE INDEX CONCURRENTLY IF NOT EXISTS "service_settings_depot_key_key" ON "service_settings"("depot_id", "key") WHERE "scope" = 'DEPOT'
order|imported_sales_transactions_depotId_externalRef_key|CREATE UNIQUE INDEX CONCURRENTLY IF NOT EXISTS "imported_sales_transactions_depotId_externalRef_key" ON "imported_sales_transactions"("depotId", "externalRef")
order|imported_sales_transactions_depotId_occurredAt_idx|CREATE INDEX CONCURRENTLY IF NOT EXISTS "imported_sales_transactions_depotId_occurredAt_idx" ON "imported_sales_transactions"("depotId", "occurredAt")
order|imported_sales_transactions_batchId_idx|CREATE INDEX CONCURRENTLY IF NOT EXISTS "imported_sales_transactions_batchId_idx" ON "imported_sales_transactions"("batchId")
promo|promo_rules_active_depotId_idx|CREATE INDEX CONCURRENTLY IF NOT EXISTS "promo_rules_active_depotId_idx" ON "promo_rules"("active", "depotId")
promo|promo_applications_orderId_idx|CREATE INDEX CONCURRENTLY IF NOT EXISTS "promo_applications_orderId_idx" ON "promo_applications"("orderId")
promo|promo_applications_orderId_promoRuleId_productId_key|CREATE UNIQUE INDEX CONCURRENTLY IF NOT EXISTS "promo_applications_orderId_promoRuleId_productId_key" ON "promo_applications"("orderId", "promoRuleId", "productId")
promo|promo_applications_order_rule_shipping_key|CREATE UNIQUE INDEX CONCURRENTLY IF NOT EXISTS "promo_applications_order_rule_shipping_key" ON "promo_applications"("orderId", "promoRuleId") WHERE "productId" IS NULL
delivery|cash_settlements_orderIds_gin_idx|CREATE INDEX CONCURRENTLY IF NOT EXISTS "cash_settlements_orderIds_gin_idx" ON "cash_settlements" USING GIN ("orderIds")
depot|franchise_application_stage_events_stage_applicationId_idx|CREATE INDEX CONCURRENTLY IF NOT EXISTS "franchise_application_stage_events_stage_applicationId_idx" ON "franchise_application_stage_events"("stage", "applicationId")
payout|ledger_entries_depotId_occurredAt_idx|CREATE INDEX CONCURRENTLY IF NOT EXISTS "ledger_entries_depotId_occurredAt_idx" ON "ledger_entries"("depotId", "occurredAt")
loyalty|reward_redemptions_depotId_status_usedAt_idx|CREATE INDEX CONCURRENTLY IF NOT EXISTS "reward_redemptions_depotId_status_usedAt_idx" ON "reward_redemptions"("depotId", "status", "usedAt")
loyalty|points_transactions_createdAt_idx|CREATE INDEX CONCURRENTLY IF NOT EXISTS "points_transactions_createdAt_idx" ON "points_transactions"("createdAt")
loyalty|loyalty_accounts_createdAt_idx|CREATE INDEX CONCURRENTLY IF NOT EXISTS "loyalty_accounts_createdAt_idx" ON "loyalty_accounts"("createdAt")
referral|referrals_createdAt_idx|CREATE INDEX CONCURRENTLY IF NOT EXISTS "referrals_createdAt_idx" ON "referrals"("createdAt")
referral|referrals_status_qualifiedAt_idx|CREATE INDEX CONCURRENTLY IF NOT EXISTS "referrals_status_qualifiedAt_idx" ON "referrals"("status", "qualifiedAt")
order|subscriptions_createdAt_idx|CREATE INDEX CONCURRENTLY IF NOT EXISTS "subscriptions_createdAt_idx" ON "subscriptions"("createdAt")
crm|campaigns_status_sentAt_idx|CREATE INDEX CONCURRENTLY IF NOT EXISTS "campaigns_status_sentAt_idx" ON "campaigns"("status", "sentAt")
'

# One rule, one place. It lived in two places for exactly one deploy, and in that deploy the
# loop skipped three indexes correctly while the end-state re-check called the same three
# MISSING and failed the release. Two copies of a rule is how you fix half a bug.
#
# "The table does not exist yet" means the migration that creates the table creates this
# index with it: nothing to pre-build, nothing to lock, nothing missing.
table_absent() {
  _ta_db="$1"
  # The backreference is \1. It was a raw 0x01 byte from #186 until 27 Aug 2026 — sed
  # substituted a control character in, every table name came back as that byte, no table
  # was ever found, and so EVERY index took the "its table does not exist yet" branch:
  # nothing was ever pre-built and the end-state re-check could never report anything
  # MISSING. The script exited 0 for five months without doing its job.
  _ta_table="$(printf '%s' "$2" | sed -n 's/.* ON "\([^"]*\)".*/\1/p')"
  [ -n "$_ta_table" ] || return 1
  _ta_found="$(psql_do "$_ta_db" "SELECT 1 FROM information_schema.tables WHERE table_name='$_ta_table';" | tr -d '[:space:]')"
  # Absent means psql ANSWERED and found no row. An error (dead server, bad credentials,
  # a timeout) also comes back as non-"1" text; reading that as "absent" skipped every
  # index and exited 0. Anything but an empty answer is "not known to be absent", so the
  # build is attempted and its own failure is what the run reports.
  [ -z "$_ta_found" ] && return 0
  # A column the index names that is not there yet (a deploy that carries the column and its index together: the
  # builds run BEFORE the migrations) is skipped the same way, and said so. Same fail-closed rule: only an empty
  # ANSWER means absent; an error is "not known to be absent" and the build's own failure is reported.
  _ta_col="$(printf '%s' "$2" | sed -n 's/.* ON "[^"]*"("\([^"]*\)".*/\1/p')"
  [ -n "$_ta_col" ] || return 1
  _ta_colfound="$(psql_do "$_ta_db" "SELECT 1 FROM information_schema.columns WHERE table_name='$_ta_table' AND column_name='$_ta_col';" | tr -d '[:space:]')"
  [ -z "$_ta_colfound" ] && echo "  (column $_ta_table.$_ta_col does not exist yet: its migration owns this index)" >&2
  [ -z "$_ta_colfound" ]
}

if ! docker exec "$CONTAINER" true >/dev/null 2>&1; then
  echo "ERROR: cannot exec into Postgres container '$CONTAINER'. Is the stack up? (override with PG_CONTAINER=...)" >&2
  exit 2
fi

echo "$INDEXES" | while IFS='|' read -r db idx stmt; do
  [ -z "${db:-}" ] && continue

  # A CONCURRENTLY build that fails leaves the index behind marked invalid. It is not
  # used by any query and blocks a retry, so say so plainly instead of "already exists".
  invalid="$(psql_do "$db" "SELECT 1 FROM pg_index i JOIN pg_class c ON c.oid = i.indexrelid WHERE c.relname = '$idx' AND NOT i.indisvalid;" | tr -d '[:space:]')"
  if [ "$invalid" = "1" ]; then
    no "$db.$idx exists but is INVALID (a previous concurrent build failed). Run: DROP INDEX CONCURRENTLY \"$idx\"; then re-run this script."
    FAIL=1
    continue
  fi

  # One rule, everywhere: "present" means present AND valid (DB-1).
  present="$(psql_do "$db" "SELECT 1 FROM pg_index i JOIN pg_class c ON c.oid = i.indexrelid WHERE c.relname = '$idx' AND i.indisvalid;" | tr -d '[:space:]')"
  if [ "$present" = "1" ]; then
    ok "$db.$idx already present"
    continue
  fi

  # A brand-new TABLE cannot have its index pre-built, and does not need one.
  #
  # This script runs BEFORE the migration so the migration finds the index already there
  # and does not build it under a write lock. That reasoning only applies to a table that
  # already holds rows somebody is writing. When the same migration creates the table AND
  # its indexes, there is nothing here yet to lock — and the pre-build cannot even be
  # attempted: `relation "service_settings" does not exist`.
  #
  # That is not a reason to fail the deploy, which is what happened on 2026-08-17: three
  # such indexes aborted the whole release before a single container was touched. Skipped,
  # named, and left to the migration that owns the table.
  if table_absent "$db" "$stmt"; then
    ok "$db.$idx skipped — its table does not exist yet; the migration that creates it owns this index"
    continue
  fi

  if [ "$CHECK_ONLY" = "1" ]; then
    no "$db.$idx MISSING (run without --check to build it)"
    FAIL=1
    continue
  fi

  echo "  … building $db.$idx (writes stay open)"
  out="$(psql_do "$db" "$stmt")"
  if echo "$out" | grep -qi "error"; then
    no "$db.$idx build FAILED: $out"
    FAIL=1
  else
    ok "$db.$idx built"
  fi
done

# The loop above runs in a subshell (pipe), so FAIL cannot come back out of it. Re-check
# the end state instead of trusting a variable that the shell threw away.
#
# It applies the SAME new-table rule as the loop, and the deploy that shipped the loop's
# version of it proved why: the three service_settings indexes were correctly skipped —
# three ✅ lines in the log — and then this re-check called them MISSING and failed the
# release anyway. Half a fix reads exactly like no fix from the outside.
# DB-1 / MONEY-02: `pg_indexes` is NOT a validity check. A `CREATE UNIQUE INDEX
# CONCURRENTLY` that fails leaves the index behind marked `indisvalid = false` — and
# pg_indexes lists it exactly like a good one. Measured on a real Postgres: the failed
# build errors, `SELECT 1 FROM pg_indexes` still answers 1, `indisvalid` is `f`, and a
# duplicate INSERT then SUCCEEDS. So this re-check called an index that enforces nothing
# "present", exited 0, and the deploy went out on top of it.
#
# The loop above DOES notice invalidity — and its `FAIL=1` is thrown away by the subshell,
# which is the whole reason this end-state re-check exists. Half a rule again.
#
# What that buys, concretely: `gallon_issues_orderId_key` is in the table above. It is the
# only thing making the deposit-held booking idempotent, because Prisma's `upsert` is a
# SELECT-then-INSERT with no constraint behind it. Invalid index, green deploy, at-least-once
# completion fan-out — the depot books the same deposit twice.
MISSING="$(echo "$INDEXES" | while IFS='|' read -r db idx stmt; do
  [ -z "${db:-}" ] && continue
  got="$(psql_do "$db" "SELECT 1 FROM pg_index i JOIN pg_class c ON c.oid = i.indexrelid WHERE c.relname = '$idx' AND i.indisvalid;" | tr -d '[:space:]')"
  [ "$got" = "1" ] && continue
  table_absent "$db" "$stmt" && continue
  echo "$db.$idx"
done)"

echo "=============================="
if [ -n "$MISSING" ]; then
  echo "MISSING:"
  echo "$MISSING" | sed 's/^/  /'
  exit 1
fi
echo "All indexes present."

# points_transactions_customerId_idempotencyKey_key (loyalty-service, 2026-10-30) is built by its own
# migration, not by this script: the column is created by that very migration and every value is NULL.

# webhook_event_outbox_eventId_key and webhook_event_outbox_status_nextAttemptAt_idx (delivery-service,
# 2026-11-08) are built by their own migration, not here: they index a table that migration creates,
# so it is empty and the build is instant.

# totp_recovery_codes_customerId_idx (auth-service, 2026-11-22, HD-4) is built by its own migration,
# not here: it indexes a table that migration creates, so it is empty and the build is instant.

# depot_legal_entities_depotId_effectiveFrom_key and legal_entities_lower_name_key (depot-service,
# 2026-11-22, HD-5) and employee_legal_entities_employeeId_effectiveFrom_key (hr-service, same day)
# are built by their own migrations, not here: they index tables those migrations create, so they
# are empty and the build is instant.

# webhook_event_outbox_eventId_key and webhook_event_outbox_status_nextAttemptAt_idx (depot-service,
# 2026-11-22, HD-7) are built by their own migration, not here: same names as delivery-service's,
# in depot-service's own database, on a table that migration creates, so it is empty and the build
# is instant. admin-service's 20261122220000_webhook_secret_required builds no index.

# depot_fixed_costs_depotId_month_category_key and depot_fixed_costs_month_idx (depot-service,
# 2026-11-26, HD-16) are built by their own migration, not here: they index a table that migration
# creates, so it is empty and the build is instant.

# attendance_month_rollups_employeeId_month_depotId_key and attendance_month_rollups_depotId_month_idx
# (hr-service, 2026-11-24, HD-6 A7) are built by their own migration, not here: they index a table
# that migration creates, so it is empty and the build is instant.

# sop_versions_sopId_versionNo_key, sop_versions_sopId_effectiveFrom_idx, sop_version_depots_depotId_idx,
# sop_acks_versionId_employeeId_key and sop_acks_employeeId_idx (hr-service, 2026-11-27, HD-16) are
# built by their own migration, not here: they index tables that migration creates, so they are
# empty and the build is instant.

# visit_template_items_templateId_position_idx (depot-service, 2026-11-27, HD-15B) is built by its own
# migration, not here: it indexes a table that migration creates, so it is empty and the build is
# instant.

# visits_depotId_checkInAt_idx, visits_visitorId_status_idx, visits_visitorId_depotId_in_progress_key, visit_items_visitId_idx and
# visit_items_depotId_followUpDueOn_open_idx (depot-service, 2026-11-27, HD-15B PR-4) are built by their own
# migration, not here: they index tables that migration creates, so they are empty and the build is instant.

# partner_bills_month_status_idx, partner_bill_lines_billId_idx and partner_bills_one_live_per_entity_month (payout-service,
# 2026-11-26, HD-23) are built by their own migration, not here: they index tables that migration creates, so
# they are empty and the build is instant.
