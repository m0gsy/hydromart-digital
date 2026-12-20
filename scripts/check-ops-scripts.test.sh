#!/usr/bin/env bash
# The runnable check for N13/N14: both ops scripts must FAIL when the thing they watch is
# wrong, and pass when it is right. Written because a check that cannot go red is the exact
# failure class both of them exist to close — see the twenty green checks that proved
# nothing before them.
#
#   bash scripts/check-ops-scripts.test.sh
set -euo pipefail
cd "$(dirname "$0")/.."
fails=0

# Plain pass/fail, for assertions that are not "this command exits N".
ok() { echo "ok   $1"; }
bad() {
  echo "FAIL $1"
  fails=1
}

check() {
  local label="$1" expected="$2" actual="$3"
  if [ "$expected" = "$actual" ]; then
    echo "ok   $label"
  else
    echo "FAIL $label (expected exit $expected, got $actual)"
    fails=1
  fi
}

run() {
  set +e
  "$@" >/dev/null 2>&1
  local code=$?
  set -e
  echo "$code"
}

# --- N13: a domain that cannot present a certificate must be reported, not skipped ------
# `.invalid` is reserved by RFC 2606 and never resolves, so this asserts the "no certificate
# at all" branch without depending on the network being up.
check "tls: unreachable host is a failure" 1 "$(run bash scripts/check-tls-expiry.sh nothing.invalid)"

# A deploy with no domains at all (bare IP) has no certificate to watch; saying so beats a
# green check that measured nothing.
check "tls: no domains is not a failure" 0 "$(WEB_DOMAIN= API_DOMAIN= run bash scripts/check-tls-expiry.sh)"

# --- N14: the log-retention check must fail when the daemon is not configured -----------
# No docker (or no hydromart-gateway-1 container) is exactly the state a fresh host is in, and
# it must be reported rather than passed.
check "logs: unconfigured host is a failure" 1 "$(run bash scripts/check-log-retention.sh)"

# --- the deploy must INSTALL the host cron, not advise somebody to -----------------------
#
# `scripts/install-host-cron.sh` is idempotent by construction, and the box has still been
# caught twice running an out-of-date copy of it: three weekly safety scripts from #323
# (measured 2026-08-25), then backup-offsite.sh and check-backup-freshness.sh (2026-08-27).
# Both times the line was in the repo, in the installer, and had never run — because
# installing it was a step a human had to remember.
#
# deploy.sh has ALWAYS named the installer, in `Fix: bash scripts/install-host-cron.sh`
# advice text. That is why this assertion cannot just grep for the filename: the whole
# defect is the difference between mentioning a command and running one. So it looks for an
# invocation on a line that is not a log message and not a comment.
INVOKES="$(grep -nE '^[[:space:]]*(if )?bash scripts/install-host-cron\.sh' scripts/deploy.sh || true)"
if [ -n "$INVOKES" ]; then
  ok "deploy runs install-host-cron.sh rather than advising it"
else
  bad "deploy.sh never executes install-host-cron.sh — every cron job added to the installer stays unscheduled until somebody SSHes in, which is how two sets of jobs have already been missed"
fi

# And the probe that verifies the result must still be there, AFTER the install. A deploy
# that installs and does not check has replaced one blind spot with another.
INSTALL_LINE="$(grep -nE '^[[:space:]]*(if )?bash scripts/install-host-cron\.sh' scripts/deploy.sh | head -1 | cut -d: -f1)"
PROBE_LINE="$(grep -n 'missing jobs the installer schedules' scripts/deploy.sh | head -1 | cut -d: -f1)"
if [ -n "$INSTALL_LINE" ] && [ -n "$PROBE_LINE" ] && [ "$INSTALL_LINE" -lt "$PROBE_LINE" ]; then
  ok "the missing-jobs probe runs after the install, so it measures what the deploy just did"
else
  bad "the install must come before the probe (install=$INSTALL_LINE probe=$PROBE_LINE)"
fi

# --- caddy drift is RELOADED, not narrated ---------------------------------------------
#
# The drift handler restarts the observability containers and, for everything else, prints
# "this deploy did not fix it". That rule is right for a container whose restart drops
# in-flight requests — and Caddy is not one: `caddy reload` validates the new file and swaps
# the config with the listeners still open, so the reason not to touch it does not apply.
#
# Leaving it as advice cost twenty days of missing HSTS and CSP once already, and the
# production deploy printed the same line again on 2026-08-27.
if grep -qE 'caddy reload --config' scripts/deploy.sh; then
  ok "deploy reloads a stale Caddyfile instead of describing it"
else
  bad "deploy.sh only NAMES a stale caddy config — a reload costs no connections and is the whole reason the restart rule does not apply here"
fi

# A reload that fails means the Caddyfile did not validate, and Caddy keeps serving the old
# one. That is the right outcome and the wrong thing to be quiet about.
if grep -qE 'alert "caddy refused to reload' scripts/deploy.sh; then
  ok "a Caddyfile that will not validate raises an alert rather than passing quietly"
else
  bad "a failed caddy reload must alert: the release is live and the front door is not"
fi

# --- the OTP channel is probed on the box ------------------------------------------------
#
# scripts/check-launch-blockers.mjs asks this of the REPO's .env, on a laptop, and is never
# executed on the box (grep it across .github/ and scripts/ — only the script and its own
# self-test). So the credential pair standing between a stranger and an account had no
# measurement anywhere near production, while VAPID and FCM — strictly less critical — both
# had one.
if grep -qE 'otp probe — channel' scripts/deploy.sh; then
  ok "deploy probes the OTP channel's credentials inside auth"
else
  bad "nothing measures the OTP credentials on the box: VAPID and FCM are probed and the one that gates every sign-in is not"
fi

# `console` prints the code into the container log. A stack left on it is one log read away
# from signing in as any customer, so it must shout rather than pass quietly.
if grep -qE 'OTP codes are only logged, not sent' scripts/deploy.sh; then
  ok "an OTP channel of console raises an alert"
else
  bad "a box on OTP_DELIVERY_CHANNEL=console must alert — the code is in the log"
fi

# --- the env contract can SEE the production OTP credentials -----------------------------
#
# deploy-common.sh compares the box's .env against .env.example, so a variable absent from
# the example is a variable the per-deploy gate is structurally blind to. ZENZIVA_* was
# absent while production ran on that channel.
if grep -qE '^ZENZIVA_USERKEY=' .env.example && grep -qE '^ZENZIVA_PASSKEY=' .env.example; then
  ok ".env.example declares the Zenziva credentials, so the env-contract gate can see them"
else
  bad ".env.example omits ZENZIVA_* while production runs that channel — the env gate cannot see the two keys every sign-in needs"
fi

# And ONLY those two. ZENZIVA_BASE_URL carries a Joi default that IS the production value
# (env.validation.ts:91), so a box that never sets it is a box that is working — listing it
# here made the contract gate warn on the first deploy after it was added, about nothing. A
# line that can never indicate a fault is noise in a gate whose entire value is being read.
if grep -qE '^ZENZIVA_BASE_URL=' .env.example; then
  bad "ZENZIVA_BASE_URL is back in .env.example — it has a default equal to the production value, so it can only ever produce a false warning"
else
  ok "the contract lists the two Zenziva keys that can actually be wrong, and not the one that cannot"
fi

# --- the Sentry probe reads the BUNDLE, and its advice follows the mode ---------------------
#
# Its advice was wrong twice, in opposite directions, because each version hard-coded one
# deployment mode. Both remedies must be present, chosen by `registry_mode`.
if grep -qE 'exec -T web .*grep .*\[0-9a-f\]\{32\}@' scripts/deploy.sh; then
  ok "the Sentry probe reads the DSN inlined into the running web bundle"
else
  bad "the Sentry probe does not read the web bundle — NEXT_PUBLIC_SENTRY_DSN is ENV only in the Dockerfile builder stage, so printenv in the runtime image is always empty"
fi

# The measurement that alarmed on a bundle that carried the DSN (2026-09-17). Must not return.
if grep -qE 'exec -T web .*\$\{NEXT_PUBLIC_SENTRY_DSN' scripts/deploy.sh; then
  bad "the Sentry probe reads the runtime environment again — it is empty in every image, so it always alarms"
else
  ok "the Sentry probe does not read the runtime environment"
fi

if grep -qE 'Fix: set SENTRY_DSN_WEB in THIS .env' scripts/deploy.sh &&
   grep -qE 'Fix: set the GitHub repo variable SENTRY_DSN_WEB' scripts/deploy.sh; then
  ok "the Sentry probe names the remedy for both build mode (.env) and registry mode (repo variable)"
else
  bad "the Sentry probe names only one remedy — the right place depends on registry_mode"
fi

# --- a depot with nowhere for money to land is REPORTED ----------------------------------
#
# payments.ts hides TRANSFER without a bank account and QRIS without an image, and never
# filters CASH — so a depot with all four columns blank sells quietly, cash only, and nothing
# on any screen says two methods were removed rather than declined. The check that would have
# said so already existed (check-launch-blockers.mjs L2.3) and had never run on the box;
# measured 2026-08-29, all three production depots were in exactly that state.
if grep -qE 'depot payment probe' scripts/deploy.sh; then
  ok "deploy reports active depots with no payment destination"
else
  bad "nothing tells the box that a depot takes cash only — the L2.3 question is asked by a gate that never runs here"
fi

# An unreadable answer must be a FINDING. The outbox probe next to it printed "unreadable"
# for its whole life and proved nothing, quietly.
if grep -qE 'depot payment probe cannot read' scripts/deploy.sh; then
  ok "an unreadable depot database is treated as a finding, not a pass"
else
  bad "the depot payment probe can fail to read and stay silent — that is the outbox bug again"
fi

# --- a franchise depot with no commission scheme is REPORTED -----------------------------
#
# payout.service.ts:179 is `(await this.schemes.currentForDepot(depotId))?.pct ?? 0`, so a
# WARALABA depot with no commission_schemes row accrues nothing for HQ — and the ledger
# BALANCES, the statement PRINTS, every number reconciles. There is no broken thing to
# notice, only money that never arrived. The order-service detector catches it on the first
# ORDER; this catches it before one is placed.
if grep -qE 'franchise commission probe' scripts/deploy.sh; then
  ok "deploy reports active WARALABA depots with no commission scheme"
else
  bad "nothing reports a franchise depot with no commission scheme — HQ would take 0% and the ledger would still balance"
fi

if grep -qE 'franchise commission probe cannot read' scripts/deploy.sh; then
  ok "an unreadable answer is a finding here too"
else
  bad "the franchise commission probe can fail to read and stay silent"
fi

# --- variables that exist and never arrive ------------------------------------------------
#
# Three separate features were unreachable rather than merely off: the code read an env var,
# .env.example documented it, and docker-compose.prod.yml passed it to nothing. There was no
# value anybody could have set. That is a worse failure than a bug, because every layer looks
# correct on its own.
#
# SENTRY_DSN: packages/platform/src/nest/sentry.ts:26 returns immediately when blank, so
# every 5xx across ~19 services aggregated nowhere.
if grep -qE '^  SENTRY_DSN:' docker-compose.prod.yml; then
  ok "SENTRY_DSN reaches the services that read it"
else
  bad "SENTRY_DSN is read by every service and passed to none — backend error reporting cannot be switched on at all"
fi

# RATE_LIMIT_*: documented in .env.example since they were written, passed to no container,
# so production ran the Joi defaults and an operator editing .env during an incident changed
# nothing whatsoever.
RL_MISSING=''
for V in RATE_LIMIT_TTL_SECONDS RATE_LIMIT_MAX RATE_LIMIT_BURST_MAX RATE_LIMIT_OTP_MAX RATE_LIMIT_OTP_WINDOW_SECONDS; do
  grep -qE "^      $V:" docker-compose.prod.yml || RL_MISSING="$RL_MISSING $V"
done
if [ -z "$RL_MISSING" ]; then
  ok "all five rate-limit knobs reach the gateway"
else
  bad "rate-limit knobs the gateway never receives:$RL_MISSING - turning them in .env would do nothing"
fi

# NEXT_PUBLIC_* is inlined by `next build`, so a runtime-only value is one the bundle never
# sees. Same failure shape as NEXT_PUBLIC_SENTRY_DSN.
if grep -qE 'ARG NEXT_PUBLIC_COURIER_HOTLINE' apps/web/Dockerfile; then
  ok "the courier hotline is a build arg, so the bundle can actually carry it"
else
  bad "NEXT_PUBLIC_COURIER_HOTLINE is not a build ARG — the courier help screen's call and WhatsApp buttons can never appear"
fi

# And the stale number that hid the whole class: .env.example advertised 100 while production
# ran 600, and neither reached a container, so nobody found out.
# --- and the contract stays free of lines that cannot indicate a fault -------------------
#
# deploy-common.sh:329 compares the box's .env against .env.example key by key and warns about
# every key the box does not set. So a variable whose BLANK is a correct, working state costs
# a warning on every single deploy and buys nothing.
#
# This is the ZENZIVA_BASE_URL lesson (#384) a second time, and I caused it a second time: the
# first deploy after the compose passthrough landed printed six such keys at once. All five
# rate-limit knobs (and the two OTP_DAILY_MAX_PER_NUMBER caps, AUTH-1) default to exactly what production
# runs, and COURIER_HOTLINE blank correctly hides both buttons. Their reference lives in
# .env.production.example, which is the operator's document and is not compared against anything.
NOISE=''
for V in RATE_LIMIT_TTL_SECONDS RATE_LIMIT_MAX RATE_LIMIT_BURST_MAX RATE_LIMIT_OTP_MAX RATE_LIMIT_OTP_WINDOW_SECONDS OTP_DAILY_MAX_PER_NUMBER OTP_DAILY_MAX_PER_NUMBER_IP COURIER_HOTLINE; do
  grep -qE "^$V=" .env.example && NOISE="$NOISE $V"
done
if [ -z "$NOISE" ]; then
  ok ".env.example carries no key whose blank is already correct"
else
  bad "keys back in .env.example whose absence can never be a fault:$NOISE - every deploy would warn about a working box"
fi

# SENTRY_DSN is the one that stays. Blank there is not a working state dressed as a gap: it
# means ~19 services aggregate their 5xx nowhere, and nothing else on the box reports it.
if grep -qE '^SENTRY_DSN=' .env.example; then
  ok "the contract still asks about backend error reporting, which nothing else measures"
else
  bad "SENTRY_DSN dropped from the contract — blank means every 5xx goes nowhere and no probe would say so"
fi

# And the reference the operator actually reads must carry all of them.
MISSING=''
for V in RATE_LIMIT_TTL_SECONDS RATE_LIMIT_MAX RATE_LIMIT_BURST_MAX RATE_LIMIT_OTP_MAX RATE_LIMIT_OTP_WINDOW_SECONDS OTP_DAILY_MAX_PER_NUMBER OTP_DAILY_MAX_PER_NUMBER_IP COURIER_HOTLINE SENTRY_DSN; do
  grep -qE "^$V=" .env.production.example || MISSING="$MISSING $V"
done
if [ -z "$MISSING" ]; then
  ok ".env.production.example documents every knob, including the ones the contract skips"
else
  bad "knobs missing from the operator's reference:$MISSING"
fi

# --- which face verifier is running, and whether it can work -----------------------------
#
# FACE_VERIFIER_DRIVER defaults to `onnx` in three places at once — the Joi schema, the
# compose default, and .env.production.example — while the comment above the compose line
# says production is meant to be `neo`. No .onnx file is committed and nothing downloads one,
# so a box on the default answers 503 on every enrolment and every check-in: attendance
# simply does not work, quietly. Nothing measured which of those it was.
if grep -qE 'face verifier probe' scripts/deploy.sh; then
  ok "deploy reports which face verifier is running"
else
  bad "nothing says which face verifier the box runs — on the default it 503s every check-in and reports nothing"
fi

# `stub` accepts ANY frame. Fine on a laptop; on a real box it turns the biometric gate into
# a formality, and that must never pass quietly.
if grep -qE 'ACCEPTS ANY FACE' scripts/deploy.sh; then
  ok "a stub face verifier is called out rather than passing quietly"
else
  bad "a box running the stub face verifier would report nothing — the biometric check would accept anyone"
fi

# --- /metrics is asked of the SERVER, not of the disk -------------------------------------
#
# check-public-metrics.mjs has always supported `--url`, and its own header says why: "a
# config that is not deployed protects nothing". CI runs it WITHOUT one, so it read the
# Caddyfile on disk, found the block, and passed — while the live API answered 200 with
# 404 KB of the platform's traffic for two days. The block was committed and never reached
# the container: the Caddyfile was bind-mounted as a single FILE, and that mount pins an
# inode, so `git reset --hard` wrote a new file the container could not see.
if grep -qE 'check-public-metrics.mjs --url' scripts/deploy.sh; then
  ok "deploy asks the live API whether /metrics is public"
else
  bad "nothing asks the SERVER about /metrics — the gate reads a file, and a file is not a deployment"
fi

# The mount is the root cause, and it must stay a directory.
if grep -qE '^      - \./infra/caddy:/etc/caddy:ro' docker-compose.prod.yml; then
  ok "the Caddyfile is mounted as a directory, so a new file is visible to the container"
else
  bad "the Caddyfile is bind-mounted as a single file again — the mount pins an inode and every deploy silently serves the old config"
fi

# --- W6: something must verify the RELEASE, not only the containers -----------------------
#
# The whole deploy gate was health_ok(): gateway /health answers 200 and no container is
# unhealthy. Neither question touches a business path. `scripts/smoke.sh` drives a real
# customer flow and `grep -n smoke scripts/deploy.sh` was EMPTY — it existed only as a
# manual mode in deploy.yml:204, so it ran when somebody remembered, which on this repo's
# own evidence is never.
if grep -qE 'release smoke probe' scripts/deploy.sh; then
  ok "deploy asks the live API a business question after health_ok"
else
  bad "nothing verifies the release works: health_ok proves the containers are up, and a container that answers /health while its routes 500 is exactly the gap smoke.sh was written for"
fi

# ...and it must be able to ROLL BACK, or it is one more line in a log. A release whose
# customer-facing reads do not answer is not serving, which is the same situation health_ok
# already rolls back for (H-17).
if grep -A 40 -E 'release smoke probe' scripts/deploy.sh | grep -qE 'rollback\.sh'; then
  ok "a release that cannot serve its public reads is rolled back, not narrated"
else
  bad "the smoke probe reports and continues — a finding nobody acts on is the failure class this repo keeps re-buying"
fi

# The WRITE half must stay opt-in. smoke.sh grants loyalty points, redeems a reward into a
# real depot's pickup queue, stores a payment method and renames the demo profile — running
# that on every deploy manufactures production data forever. So deploy may invoke it, but
# only behind an explicit switch.
if grep -qE 'bash scripts/smoke\.sh' scripts/deploy.sh; then
  # `grep DEPLOY_SMOKE` used to be the whole assertion, and it printed "behind an explicit
  # opt-in" over a default of `${DEPLOY_SMOKE:-full}` — the string is in the file whichever
  # way the default points, so the gate stated the OPPOSITE of the behaviour. Assert the two
  # properties that actually matter instead.
  if grep -qE 'DEMO_CUSTOMER_PHONE' scripts/deploy.sh; then
    ok "the write-path smoke is gated on a demo CUSTOMER, not just on an OTP"
  else
    bad "deploy.sh runs smoke.sh without checking DEMO_CUSTOMER_PHONE — it falls back to REVIEWER_PHONE, which is staff, and staff is 403 on every customer route smoke drives"
  fi
  # And the missing-credential path must stay SILENT. A box with no demo account is a
  # legitimate state that .env.production.example blesses; alerting on it fires Discord on
  # every deploy of a healthy production, which is how a channel stops being read.
  skip_block="$(sed -n '/elif \[ -z "\$SMOKE_CRED" \]/,/^  else$/p' scripts/deploy.sh)"
  if [ -z "$skip_block" ]; then
    bad "could not find the smoke skip branch in deploy.sh — the shape moved, re-read this check"
  elif printf '%s' "$skip_block" | grep -qE '^\s*alert '; then
    bad "the smoke skip branch ALERTS when no demo account is configured — that is a Discord ping on every deploy of a healthy box"
  else
    ok "an unconfigured box skips the write smoke quietly instead of paging"
  fi
else
  ok "the write-path smoke is not wired in unconditionally"
fi

# --- the disk that holds the database AND its own backups --------------------------------
#
# PARTLY ALREADY BUILT, and that is the finding: ask-the-box.sh:200-230 asks `df -Pk /`,
# judges it at 85/95 and lists `pg_database_size` per database. Nothing SCHEDULES it — not
# the deploy, not the host cron (only ci.yml's self-test and registry-check's manual
# `diagnose` mode name the file). A judgement a human must SSH in to read is the same
# category as the three weekly scripts that sat in the installer and never ran.
if grep -qE 'disk probe —' scripts/deploy.sh; then
  ok "every deploy records free disk on the box"
else
  bad "no deploy has ever asked how much disk is left: a full disk on the machine holding both the database and its dumps is the one failure here that destroys data rather than uptime"
fi

if grep -qE 'pg_database_size' scripts/deploy.sh; then
  ok "and how big the databases actually are"
else
  bad "free bytes alone cannot say whether a restore would fit — nothing asks pg_database_size on a schedule"
fi

# It must ALERT, which is the one thing ask-the-box.sh cannot do (it echoes to a terminal
# somebody is already looking at).
if grep -A 30 -E 'disk probe —' scripts/deploy.sh | grep -qE 'alert "'; then
  ok "a disk about to stop Postgres reaches a human"
else
  bad "the disk probe only prints — ask-the-box.sh already prints, and printing is what has kept this unmeasured"
fi

# --- the alert destination is finally IN the contract -------------------------------------
#
# One variable decides whether every 5xx alert, the watchdog, the backup failure and the
# restore drill reach a person. It was absent from .env.example, so missing_env_keys() —
# which compares .env.example against the box's .env — was structurally incapable of ever
# reporting it. Blank is not a working state here, so it belongs in the contract next to
# SENTRY_DSN rather than in the noise list beside COURIER_HOTLINE.
if grep -qE '^ALERT_WEBHOOK_URL=' .env.example; then
  ok ".env.example declares ALERT_WEBHOOK_URL, so the env-contract gate can see it"
else
  bad ".env.example omits ALERT_WEBHOOK_URL — the deploy gate cannot report the one key that decides whether ANY alert reaches a human"
fi

# Declaring it is only half. compose_ignores_env() drops every .env.example key no compose
# file interpolates, so a key compose never mentions is filtered back out of the warning and
# the gate stays blind with the line present. docker-compose.prod.yml:23 passes this one.
if grep -qE '\$\{ALERT_WEBHOOK_URL' docker-compose.yml docker-compose.prod.yml; then
  ok "compose interpolates it, so compose_ignores_env() does not filter it back out"
else
  bad "no compose file reads ALERT_WEBHOOK_URL — compose_ignores_env() would drop it from the warning and adding it to .env.example would achieve nothing"
fi

# And the gate must still actually go RED for it. Asserted by RUNNING missing_env_keys()
# against a fixture, not by reading the two conditions above and believing them.
REPO="$PWD"
ENVFIX="$(mktemp -d)"
printf 'ALERT_WEBHOOK_URL=\n' >"$ENVFIX/.env.example"
printf 'NODE_ENV=production\n' >"$ENVFIX/.env"
printf 'services:\n  gateway:\n    environment:\n      ALERT_WEBHOOK_URL: ${ALERT_WEBHOOK_URL:-}\n' \
  >"$ENVFIX/docker-compose.prod.yml"
RED_FOR="$( (cd "$ENVFIX" && . "$REPO/scripts/lib/deploy-common.sh" >/dev/null 2>&1 && missing_env_keys) || true)"
rm -rf "$ENVFIX"
case "$RED_FOR" in
  *ALERT_WEBHOOK_URL*) ok "missing_env_keys() reports ALERT_WEBHOOK_URL when the box does not set it" ;;
  *) bad "the env gate cannot go red for ALERT_WEBHOOK_URL (it printed: '${RED_FOR:-nothing}')" ;;
esac

# --- the backup keys compose never passes -------------------------------------------------
#
# BACKUP_OFFSITE_DEST and BACKUP_S3_* are read by scripts (backup-offsite.sh, backup-db.sh),
# never by compose. So compose_ignores_env() filters them and .env.example can NEVER make the
# env gate see them, however carefully they are listed there. The only instrument that can is
# a probe that reads .env directly — which is what deploy.sh does for STORAGE_DRIVER already.
if grep -qE 'ops secrets probe —' scripts/deploy.sh; then
  ok "deploy reads the script-only backup secrets out of .env itself"
else
  bad "BACKUP_OFFSITE_DEST/BACKUP_S3_* reach no compose file, so the env-contract gate is structurally blind to them and nothing else asks — every copy of the database can sit on the database's own disk unnoticed"
fi

# --- W7: a rollback that REBUILDS on the sick box, in a mode nobody measured --------------
#
# MEASURED 2026-08-29, not assumed. `registry_mode()` (deploy-common.sh:37) is
# `[ -n "${IMAGE_PREFIX:-}" ]` and IMAGE_PREFIX is empty on the production box, so both
# deploy.sh and rollback.sh take the LOCAL branch: rebuild-stale.sh runs `compose build`.
# That makes the documented remedy for a broken release "recompile nineteen images on the
# machine that is currently broken", through the same parallel-BuildKit path whose daemon
# panic stopped all 25 containers on 2026-08-02.
#
# It did not have to be that way, and the measurement is what says so:
#   - .github/workflows/images.yml publishes one image per service on every green CI,
#     tagged with the commit SHA.
#   - curl against ghcr.io with an ANONYMOUS token returned 200 for all 19 services at
#     main's HEAD, and 403 for a package that does not exist. The packages are PUBLIC, so
#     no `docker login`, no PAT and no repo secret is needed to pull them. 270 SHA tags are
#     already published — 270 rollback targets nobody could reach.
#
# So the missing piece was never a credential. It was one key in .env and a document that
# said so. These assertions pin the three halves of that which live in this repo.

# The box's own reference must carry the switch, because images.yml's header sends the
# operator to DEPLOY.md for it ("The VPS opts in by setting IMAGE_PREFIX + IMAGE_TAG in
# .env (see DEPLOY.md)") and DEPLOY.md did not contain the string IMAGE_PREFIX at all.
# A cross-reference to a page that never mentions the subject is worse than no reference.
if grep -q 'IMAGE_PREFIX' DEPLOY.md; then
  ok "DEPLOY.md documents the registry switch images.yml already tells operators to read it for"
else
  bad "images.yml says 'see DEPLOY.md' for IMAGE_PREFIX and DEPLOY.md never mentions it — the one document an operator reads does not contain the one key that turns a 19-image rebuild into a pull"
fi

# And it must name the way to CHECK the pull before betting a release on it.
# scripts/check-registry-pull.sh already exists for exactly this and nothing pointed at it.
if grep -q 'check-registry-pull.sh' DEPLOY.md; then
  ok "DEPLOY.md names the command that proves the box can pull before the switch is flipped"
else
  bad "DEPLOY.md documents the switch with no way to verify it — a wrong IMAGE_PREFIX is then discovered mid-deploy, which is the moment it costs the most"
fi

# ROLLBACK'S OWN BUG, found by reading what .env is left saying afterwards.
#
# deploy.sh calls persist_image_tag after its pull (deploy.sh:225) and rollback.sh did not.
# deploy-common.sh:63 spells out why that matters: .env is the only place a bare
# `docker compose` looks for IMAGE_TAG. So after a rollback, every manual command in the
# runbook — `up -d --force-recreate <svc>`, the documented fix for a container on a stale
# config — still resolved the tag of the release that had just been rolled BACK, and would
# have re-deployed the broken images by hand, silently, during an incident.
if grep -q 'persist_image_tag' scripts/rollback.sh; then
  ok "rollback writes the tag it landed on into .env, so manual compose calls do not re-deploy the bad release"
else
  bad "rollback.sh never calls persist_image_tag — .env keeps naming the release that was just rolled back, so 'docker compose up -d --force-recreate <svc>' from the runbook re-deploys the broken images"
fi

# HD-7: crond reads the crontab only at start. A release that added a sweep and was then rolled
# back left crond calling that sweep on code that no longer has it, paging every tick.
if grep -qF "grep -q '^scripts/scheduler/' <<<\"\$CHANGED\"" scripts/rollback.sh &&
  grep -q 'restart scheduler' scripts/rollback.sh; then
  ok "rollback restarts the scheduler when the crontab it returns to differs"
else
  bad "rollback.sh must restart the scheduler when scripts/scheduler/ differs from the release it leaves"
fi

# THE NUMBER MUST NOT BE A 2AM SURPRISE. What a rollback costs depends entirely on which
# mode is live, and nothing anywhere said which mode that was or what it implied.
if grep -q 'rollback cost probe' scripts/deploy.sh; then
  ok "every deploy states what a rollback would cost in the mode that is actually active"
else
  bad "nothing reports the cost of the escape hatch — in build mode a rollback recompiles every image on the box that is already broken, and the first time anybody learns that is while the site is down"
fi

# ...and it must be THIS BOX'S measured number, not a figure quoted from a comment. The
# 40-minute deploy timeout quoted in rebuild-stale.sh:30 is itself three times out of date
# (deploy.yml:226 is command_timeout: 120m), which is what a quoted number decays into.
if grep -q 'image-cost' scripts/deploy.sh; then
  ok "the rollback cost is derived from this box's own last image step, not quoted"
else
  bad "the rollback cost is a number somebody wrote down once — every such number in this repo has gone stale (see the 40m timeout that is now 120m)"
fi

# --- SMOKE: the write half must leave production exactly as it found it -------------------
#
# It was opt-in for a real reason: it granted loyalty points, redeemed a reward into a real
# depot's pickup queue (a redemption a staff member then has to physically hand over),
# stored a payment method on a real account and renamed that profile to "Smoke Edited" —
# permanently, once per run. Behind DEPLOY_SMOKE=full it therefore ran approximately never,
# which means the customer money path was verified approximately never. Opt-in was not
# caution, it was the write path going unmeasured while looking like a deliberate choice.
#
# Every one of those has an existing endpoint that undoes it — MEASURED in the code, not
# assumed:
#   POST /rewards/redemptions/:id/cancel  (reward.controller.ts:123, @Roles(CUSTOMER))
#     refunds the points AND restores stock, and sets status CANCELLED — which is what takes
#     the row out of the depot queue (reward.prisma.repository.ts:159 filters on status).
#   DELETE /customers/api/v1/payment-methods/:id  (payment-method.controller.ts:68)
#   PATCH  /auth/api/v1/auth/me                   (account.controller.ts:55)
# So the residue was never necessary. These assertions are what let the write half run on
# every deploy instead of never.
if grep -q 'redemptions/$REDEMPTION_ID/cancel' scripts/smoke.sh; then
  ok "smoke cancels the redemption it created, so no depot is left a reward to hand over"
else
  bad "smoke.sh leaves a live redemption in a real depot's pickup queue on every run — staff see a reward to hand to a customer who never asked for one"
fi

if grep -q 'payment-methods/$PMID' scripts/smoke.sh; then
  ok "smoke deletes the payment method it stored"
else
  bad "smoke.sh adds one more 'GoPay ****4821' to a real account every run and removes none"
fi

if grep -q 'ORIG_NAME' scripts/smoke.sh; then
  ok "smoke restores the profile name it changed"
else
  bad "smoke.sh renames a real customer to 'Smoke Edited' and never changes it back"
fi

# The switch may now default ON — but ONLY because of the three above. Written as an
# implication so it cannot rot in either direction: if the deploy runs the write half
# without an opt-in, the cleanup has to be there.
if grep -qE '^[[:space:]]*(if !)? *bash scripts/smoke\.sh' scripts/deploy.sh; then
  if grep -q 'smoke_cleanup' scripts/smoke.sh; then
    ok "the deploy runs the write path every release, and the write path cleans up after itself"
  else
    bad "deploy.sh runs scripts/smoke.sh while smoke.sh has no cleanup — that manufactures production data on every single release"
  fi
else
  ok "the write-path smoke is not wired in"
fi

# And the cleanup is proved by RUNNING it, not by reading it. A grep says a line exists;
# only a run says the requests are actually sent, in a shape a server accepts, after the
# steps that created the data. smoke.sh cds to its own parent directory, so a COPY in a
# fixture reads that fixture's .env and never touches the box's own — which is what makes
# this runnable in CI, where there is no .env at all.
if ! command -v node >/dev/null 2>&1; then
  bad "node is missing, so the smoke cleanup could not be exercised — and smoke.sh needs node to read JSON at all, so this is not a skip, it is an unmeasured production write path"
else
  SMOKEFIX="$(mktemp -d)"
  mkdir -p "$SMOKEFIX/scripts"
  cp scripts/smoke.sh scripts/load-env.sh "$SMOKEFIX/scripts/"
  printf 'DEMO_CUSTOMER_PHONE=+628100000000\nREVIEWER_OTP_CODE=424242\n' >"$SMOKEFIX/.env"
  cat >"$SMOKEFIX/stub.mjs" <<'SMOKE_STUB'
// A gateway that answers every call smoke.sh makes and RECORDS them. The balance it
// reports is deliberately huge so the point-grant step — the one call that needs a live
// docker container — is skipped: this fixture is about what smoke.sh REMOVES.
import http from 'node:http';
import { writeFileSync } from 'node:fs';
const [, , logPath, portPath] = process.argv;
const seen = [];
const srv = http.createServer((req, res) => {
  let body = '';
  req.on('data', (d) => (body += d)).on('end', () => {
    seen.push(`${req.method} ${req.url}`);
    const NL = String.fromCharCode(10);
    writeFileSync(logPath, seen.join(NL) + NL);
    const u = req.url;
    const send = (o) => {
      res.setHeader('content-type', 'application/json');
      res.end(JSON.stringify(o));
    };
    // Order matters: /redemptions/ before /rewards/redeem, and /auth/me before the rest.
    if (u.includes('/auth/login')) return send({ challengeId: 'c1' });
    if (u.includes('/otp/verify')) return send({ customer: { id: 'cid-1' } });
    if (u.includes('/auth/me'))
      return send({
        id: 'cid-1',
        fullName: req.method === 'PATCH' ? JSON.parse(body).fullName : 'Nama Asli',
      });
    if (u.includes('/rewards/catalog'))
      return send([{ id: 'r1', name: 'Galon', active: true, stock: null, pointsCost: 10 }]);
    if (u.includes('/loyalty/me')) return send({ customerId: 'cid-1', pointsBalance: 999999 });
    if (u.includes('/depots')) return send([{ id: 'depot-1' }]);
    if (u.includes('/redemptions/'))
      return send({ redemptionId: 'red-1', pointsSpent: 10, pointsBalance: 999999, status: 'CANCELLED' });
    if (u.includes('/rewards/redeem'))
      return send({ redemptionId: 'red-1', pointsSpent: 10, pointsBalance: 999989, status: 'ACTIVE' });
    if (u.includes('/vouchers/me')) return send([]);
    if (u.includes('/payment-methods'))
      return send(req.method === 'GET' ? [{ id: 'pm-1', isDefault: true }] : { id: 'pm-1', isDefault: true });
    return send({});
  });
});
srv.listen(0, '127.0.0.1', () => writeFileSync(portPath, String(srv.address().port)));
SMOKE_STUB
  node "$SMOKEFIX/stub.mjs" "$SMOKEFIX/calls.log" "$SMOKEFIX/port" &
  STUB_PID=$!
  # `if`, not `[ ... ] && break`: this file runs under `set -e`, where a false `&&` list at
  # the end of a loop body kills the whole self-test — and it would do so only on a runner
  # slow enough that node had not listened yet, i.e. intermittently, in CI, for no reason.
  for _ in 1 2 3 4 5 6 7 8 9 10; do
    if [ -s "$SMOKEFIX/port" ]; then break; fi
    sleep 0.5
  done
  SMOKE_OUT=""
  if [ -s "$SMOKEFIX/port" ]; then
    SMOKE_OUT="$(GW="http://127.0.0.1:$(cat "$SMOKEFIX/port")" bash "$SMOKEFIX/scripts/smoke.sh" 2>&1 || true)"
  fi
  kill "$STUB_PID" 2>/dev/null || true
  CALLS="$(cat "$SMOKEFIX/calls.log" 2>/dev/null || true)"
  rm -rf "$SMOKEFIX"

  case "$CALLS" in
    *"POST /loyalty/api/v1/rewards/redemptions/red-1/cancel"*)
      ok "run proof: smoke actually sends the redemption cancel" ;;
    *) bad "smoke.sh did NOT cancel the redemption it created (calls: $(printf '%s' "$CALLS" | tr '\n' ';'))" ;;
  esac
  case "$CALLS" in
    *"DELETE /customers/api/v1/payment-methods/pm-1"*)
      ok "run proof: smoke actually deletes the payment method it stored" ;;
    *) bad "smoke.sh did NOT delete the payment method it created (calls: $(printf '%s' "$CALLS" | tr '\n' ';'))" ;;
  esac
  # Two PATCHes: the edit under test, then the restore. One PATCH means the demo customer
  # is still called "Smoke Edited".
  # `|| true`: grep exits 1 when it counts zero, and this file runs `set -o pipefail`.
  PATCHES="$(printf '%s' "$CALLS" | grep -c 'PATCH /auth/api/v1/auth/me' || true)"
  if [ "${PATCHES:-0}" -ge 2 ]; then
    ok "run proof: smoke changes the profile name and changes it back"
  else
    bad "smoke.sh edited the profile and never restored it (calls: $(printf '%s' "$CALLS" | tr '\n' ';'))"
  fi
  # The point of all of it is that a clean run stays GREEN. A cleanup that fails its own
  # script would turn every deploy's smoke into a false alarm, which is the shape that got
  # the previous version switched off.
  case "$SMOKE_OUT" in
    *"semua langkah lulus"*) ok "run proof: the cleaned-up smoke still passes end to end" ;;
    *) bad "smoke.sh does not pass against a stub that answers every call: $SMOKE_OUT" ;;
  esac
fi

# --- a quoted escape that got eaten ---------------------------------------------------------
# `tr -d '\r'` strips the carriage returns a .env edited on Windows carries. Written through a
# tool that processes escapes, the two characters become a REAL newline inside the quotes:
#
#     API_HOST="$(tr -d '
#     ' < .env | sed -n 's/^API_DOMAIN=//p' | head -1)"
#
# which is still valid shell, still exits 0, and deletes every newline instead — collapsing the
# whole file into one line so `^API_DOMAIN=` never matches again. Measured on the real thing:
# the intact form yields `api.hydromart-digital.com`, the eaten form yields the entire .env
# concatenated. It killed the public-/metrics probe (the gate that FOUND 404 KB of open metrics
# traffic) and made the ops-secrets probe report four set keys as EMPTY on every deploy.
#
# Five lines of deploy.sh carried it at once and SIX gates were green over them, because every
# one of those gates greps for text and the text was all still there. This asserts the shape
# instead: no `tr -d '` may end a line.
for f in scripts/deploy.sh scripts/lib/deploy-common.sh scripts/ask-the-box.sh scripts/backup-offsite.sh; do
  [ -f "$f" ] || continue
  if grep -nE "tr -d '$" "$f" >/dev/null 2>&1; then
    bad "$f has a `tr -d '...'` whose quotes were split by a literal newline — the escape was eaten"
    grep -nE "tr -d '$" "$f" | sed 's/^/         /'
  else
    ok "$f keeps its tr escapes on one line"
  fi
done


# --- no tool-eaten escape may survive as a literal control character ----------------------
# The sibling above catches one shape of this. The general shape has now bitten four times
# in this repo: a tool that processes escapes writes the CHARACTER instead of the two
# characters you typed. `\r` became a real carriage return, `\n` a real newline, and
# `\b` a real backspace (0x08) inside a grep pattern, where it matched nothing and made a
# coverage gate report all sixteen alert rules as untested.
#
# The fourth time was the comment ABOVE THIS ONE, describing the first three.
#
# None of them broke syntax. All of them stayed exit 0. They are invisible in a diff and in
# a terminal, which is why a byte-level check is the only thing that finds them. Tab,
# newline and carriage return are legal; nothing else in this range ever is.
#
# LC_ALL=C, and the exit code is read rather than discarded. The first version of this
# check ended in `|| true`, and grep -P refused to run at all here ("supports only unibyte
# and UTF-8 locales", exit 2). The gate printed ok over a file with a backspace in it. A
# check that cannot tell "found nothing" from "could not look" is worse than no check: it
# is a green line that means nothing.
# grep -P is not usable here: it refuses with "supports only unibyte and UTF-8 locales"
# (exit 2) even under LC_ALL=C, which is how the first version of this check came to print
# ok over a file that had a backspace in it. A POSIX bracket class of the actual bytes,
# built by printf rather than typed, needs no PCRE and cannot itself be eaten.
CTRL_PATTERN="$(printf '[\001-\010\013\014\016-\037]')"
CTRL_RC=0
CTRL="$(grep -rl "$CTRL_PATTERN" scripts ops .github/workflows 2>&1)" || CTRL_RC=$?
if [ "$CTRL_RC" -eq 0 ]; then
  bad "these files carry a literal control character where an escape was meant:"
  printf "%s\n" "$CTRL" | sed "s/^/         /"
elif [ "$CTRL_RC" -gt 1 ]; then
  bad "the control-character scan could not run (grep exit $CTRL_RC), so nothing was checked:"
  printf "%s\n" "$CTRL" | sed "s/^/         /"
else
  ok "no script carries a literal control character where an escape was meant"
fi

# --- the disaster-recovery runbook must not become fiction --------------------------------
# A runbook is read once, in an emergency, by somebody who cannot check whether its commands
# still exist. Every script and flag it names is asserted here so a rename breaks CI instead
# of breaking the recovery.
RUNBOOK=docs/DISASTER_RECOVERY.md
if [ ! -f "$RUNBOOK" ]; then
  bad "docs/DISASTER_RECOVERY.md is gone — losing the box is back to being an undocumented event"
else
  for cmd in \
    'scripts/restore-db.sh' \
    'scripts/env-doctor.sh' \
    'scripts/deploy.sh' \
    'scripts/smoke.sh' \
    'scripts/check-backup-freshness.sh' \
    'scripts/install-host-cron.sh' \
    'scripts/backup-objects.mjs'; do
    if ! grep -q "$cmd" "$RUNBOOK"; then
      bad "the runbook no longer mentions $cmd"
    elif [ ! -f "$cmd" ]; then
      bad "the runbook tells you to run $cmd and that file does not exist"
    else
      ok "runbook: $cmd is named and present"
    fi
  done
  # The two that are not scripts but are the whole recovery: the decrypt line and the flag
  # that stops --into-prod being pressed by accident.
  grep -q 'openssl smime -decrypt' "$RUNBOOK" ||
    bad "the runbook lost the .env decrypt command — the dump alone cannot boot a box"
  grep -q 'CONFIRM=RESTORE' "$RUNBOOK" ||
    bad "the runbook no longer shows CONFIRM=RESTORE, which --into-prod requires"
  grep -q 'CONFIRM=RESTORE' scripts/restore-db.sh ||
    bad "restore-db.sh no longer requires CONFIRM=RESTORE but the runbook says it does"
  ok "runbook: the decrypt and the confirm flag both still match the scripts"
fi

# ---------------------------------------------------------------- standing probes run on BOTH paths
#
# A deploy whose commit is already contained in the running one exits early with "nothing new
# to ship". That used to mean nothing was CHECKED either — and the probes it skipped ask about
# the box (`.env`, the public surface, disk, the CSP), none of which is decided by which commit
# is running. A CSP fix applied by hand was undone by a `git reset --hard`, and every deploy
# after it was green while the browser dropped every crash report.
DP=scripts/deploy.sh
DEF_LINE="$(grep -n '^standing_probes() {' "$DP" | cut -d: -f1)"
CALL_LINES="$(grep -n '^ *standing_probes$' "$DP" | cut -d: -f1)"
if [ -z "$DEF_LINE" ]; then
  bad "deploy.sh has no standing_probes function — the probes cannot run on both paths"
elif [ "$(printf '%s
' "$CALL_LINES" | grep -c .)" -lt 2 ]; then
  bad "standing_probes is called $(printf '%s
' "$CALL_LINES" | grep -c .) time(s); both the deploy path and the no-op path must call it"
else
  ok "standing_probes is called on both the deploy path and the no-op path"
fi

# bash defines functions as it READS the file. A call above the definition is not a warning,
# it is `standing_probes: command not found` at runtime — and on the no-op path that is a path
# nothing in CI ever executes. I wrote exactly this bug while extracting the function.
if [ -n "$DEF_LINE" ] && [ -n "$CALL_LINES" ]; then
  FIRST_CALL="$(printf '%s
' "$CALL_LINES" | head -1)"
  if [ "$DEF_LINE" -gt "$FIRST_CALL" ]; then
    bad "standing_probes is defined at line $DEF_LINE but first called at line $FIRST_CALL — bash will not have read it yet"
  else
    ok "standing_probes is defined (line $DEF_LINE) before its first call (line $FIRST_CALL)"
  fi
fi

# The early exit must come AFTER the probes, or extracting them bought nothing.
if ! awk '/nothing new to ship/,/exit 0/' "$DP" | grep -q '^ *standing_probes$'; then
  bad "the no-op path exits without running standing_probes — a green deploy that checked nothing"
else
  ok "the no-op path runs the probes before it exits"
fi

# ---------------------------------------------------------------- the object bucket goes offsite
#
# The dumps left the box every night; the FILES never did. Two of those prefixes are evidence:
# `pod/` is the proof a delivery happened, `payment-proof/` the proof money arrived. A restore
# that brings back every row and none of the photographs is not a recovery.
if [ ! -f scripts/backup-objects.mjs ]; then
  bad "scripts/backup-objects.mjs is gone — nothing copies the object bucket anywhere"
elif ! node scripts/backup-objects.mjs --self-test >/dev/null 2>&1; then
  bad "backup-objects.mjs --self-test fails; its incremental plan is wrong"
else
  ok "backup-objects: the copy plan is idempotent and never proposes a deletion"
fi

# A script nothing calls is the state backup-offsite.sh sat in for weeks.
grep -q 'backup-objects.mjs' scripts/install-host-cron.sh ||
  bad "no cron line runs backup-objects.mjs — the script exists and never runs"
grep -q 'OBJECTS_LOG' scripts/check-backup-freshness.sh ||
  bad "check-backup-freshness.sh no longer notices when the object backup STOPS"
ok "backup-objects: scheduled, and its silence is watched for"

# --- S2A-04: every abort after the tree moved to NEW_SHA must put it back -------------------
# deploy.sh `git reset --hard "$PREV_SHA"` on each refusal that comes AFTER the pull. The
# pre-migration backup branch exited without it, so the tree stayed at NEW_SHA while the
# stack served PREV_SHA, and a retry of the same SHA then read "already contained" and
# exited 0: a green deploy that deployed nothing.
backup_branch="$(awk '/if ! bash scripts\/backup-db\.sh; then/{f=1} f{print} f&&/^    fi/{exit}' scripts/deploy.sh)"
[ -n "$backup_branch" ] || bad "deploy.sh: the pre-migration backup branch was not found (test is stale)"
case "$backup_branch" in
  *'git reset --hard "$PREV_SHA"'*) ok "deploy.sh: a failed pre-migration backup restores the tree" ;;
  *) bad "deploy.sh: a failed pre-migration backup exits with the tree still at NEW_SHA" ;;
esac

# --- S2A-26: deploy-path alerts must reach the webhook ---------------------------------------
# Measured on the box 2026-11-06: ALERT_WEBHOOK_URL is in .env but absent from the SSH session
# that runs deploy.sh / rollback.sh / rebuild-stale.sh, so alert() returned at its first line
# and every deploy-time alert was a no-op. Asserted by RUNNING alert() with no variable in the
# environment and a .env beside it, against a curl stub that records the URL it was given.
A_DIR="$(mktemp -d)"
mkdir -p "$A_DIR/bin"
printf '#!/bin/sh
for a; do last="$a"; done
echo "$last" >> "%s/hits"
' "$A_DIR" >"$A_DIR/bin/curl"
chmod +x "$A_DIR/bin/curl"
printf 'ALERT_WEBHOOK_URL=http://alert.invalid/hook
OTHER=1
' >"$A_DIR/.env"
(cd "$A_DIR" && env -u ALERT_WEBHOOK_URL PATH="$A_DIR/bin:$PATH" bash -c ". '$REPO/scripts/lib/deploy-common.sh' >/dev/null 2>&1; alert probe") || true
if grep -q 'alert.invalid/hook' "$A_DIR/hits" 2>/dev/null; then
  ok "alert() reads ALERT_WEBHOOK_URL from .env when the session did not export it"
else
  bad "alert() is a no-op when ALERT_WEBHOOK_URL is only in .env (deploy.sh, rollback.sh, rebuild-stale.sh never alert)"
fi
rm -rf "$A_DIR"

# --- S2A-36: needs_full_rebuild must not depend on a pipe -----------------------------------
# `echo "$1" | grep -q` : grep exits on the first match, echo takes SIGPIPE, and under
# pipefail the function returns 141 on a large diff, which reads as "no full rebuild".
BIG="$(printf 'packages/x/%d.ts
' $(seq 1 60000))"
if (set -o pipefail; . scripts/lib/deploy-common.sh >/dev/null 2>&1; needs_full_rebuild "$BIG"); then
  ok "needs_full_rebuild answers correctly on a 60000-line diff under pipefail"
else
  bad "needs_full_rebuild returns non-zero on a large diff under pipefail (SIGPIPE from echo)"
fi

# --- F-26/F-27: rollback must resolve the SHA, pull BEFORE it resets, and survive its own reset --
rb="$(cat scripts/rollback.sh)"
case "$rb" in
  *'TARGET="$(git rev-parse --verify --quiet "$TARGET^{commit}")"'*) ok "rollback.sh: the target is expanded to a full SHA before it becomes an image tag" ;;
  *) bad "rollback.sh: a short SHA or ref would be used as the image tag" ;;
esac
pull_line="$(grep -n 'pull_images "\$TARGET"' scripts/rollback.sh | head -1 | cut -d: -f1)"
reset_line="$(grep -n 'git reset --hard "\$TARGET"' scripts/rollback.sh | head -1 | cut -d: -f1)"
if [ -n "$pull_line" ] && [ -n "$reset_line" ] && [ "$pull_line" -lt "$reset_line" ]; then
  ok "rollback.sh: images are pulled before the tree moves"
else
  bad "rollback.sh: git reset --hard runs before the image pull, so a failed pull leaves the tree moved (pull line '${pull_line:-none}', reset line '${reset_line:-none}')"
fi
case "$rb" in
  *'main "$@"'*) ok "rollback.sh: body is wrapped so bash never reads a file git is rewriting" ;;
  *) bad "rollback.sh: runs git reset --hard on itself while bash is still reading it" ;;
esac

# --- PR-D2: gates that go green when the thing they watch cannot be read ---------------------
D2="$(mktemp -d)"
mkdir -p "$D2/bin"
# docker stub: `exec ... true` works (container reachable), any psql call fails like a dead server.
printf '#!/bin/sh\ncase "$*" in *psql*) echo "psql: error: connection to server failed" >&2; exit 2;; esac\nexit 0\n' >"$D2/bin/docker"
chmod +x "$D2/bin/docker"

# S2A-01: create-indexes.sh table_absent must not read a psql ERROR as "table not there yet".
sed -n '/^table_absent() {/,/^}/p' scripts/create-indexes.sh >"$D2/ta.sh"
(
  . "$D2/ta.sh"
  psql_do() { echo 'psql: error: connection to server failed'; }
  if table_absent x 'CREATE INDEX CONCURRENTLY IF NOT EXISTS "i" ON "t"("a")'; then exit 1; fi
  exit 0
) && ok "create-indexes: a psql error is not read as 'table absent' (the index would be skipped, exit 0)" ||
  bad "create-indexes: table_absent treats a psql error as 'table absent', so every index is skipped and the script exits 0"

# F-25: verify-indexes.sh must FAIL when its queries fail, not report 0 violations.
rc=0; out="$(PATH="$D2/bin:$PATH" bash scripts/verify-indexes.sh 2>&1)" || rc=$?
case "$out" in *"data clean"*) bad "verify-indexes: reports 'data clean' when every query failed" ;; *) ok "verify-indexes: a failing query is not reported as clean data" ;; esac
[ "$rc" -ne 0 ] && ok "verify-indexes: exits non-zero when it cannot query" || bad "verify-indexes: exit $rc when it cannot query anything"

# S2A-39: an empty inventory must throw, not pass vacuously.
EMPTYROOT="$(mktemp -d)"
if HYDROMART_ROOT="$EMPTYROOT" node -e "import('./scripts/lib/route-inventory.mjs').then(m=>{m.serviceNames();process.exit(0)}).catch(()=>process.exit(3))"; then
  bad "route-inventory: serviceNames() returns [] for a root with no services, so every gate built on it passes vacuously"
else
  ok "route-inventory: a root with no services throws instead of passing vacuously"
fi
rm -rf "$EMPTYROOT"

# S2A-19: a run where nothing passed (all skipped) must not exit 0.
case "$(cat scripts/f6-approvals.mjs)" in
  *'failed === 0 && passed > 0'*) ok "f6-approvals: 0 passed is a failure, not a green run" ;;
  *) bad "f6-approvals: '0 passed, 0 failed' exits 0" ;;
esac
rm -rf "$D2"

# F-04 / F-03 / F-06 (restore-db.sh needs docker to run; these assert the guards exist and are ordered)
rd="$(cat scripts/restore-db.sh)"
case "$rd" in *'DRILL_MAX_AGE_HOURS'*) ok "restore-db drill: refuses a dump older than DRILL_MAX_AGE_HOURS" ;; *) bad "restore-db drill: restores whatever dump is newest, however old (F-04)" ;; esac
case "$rd" in *'proved nothing'*) ok "restore-db drill: fails when no database could be probed for rows" ;; *) bad "restore-db drill: passes on schema counts alone when every probe was skipped (F-03)" ;; esac
safety_line="$(grep -n 'pg_dumpall' scripts/restore-db.sh | head -1 | cut -d: -f1 || true)"
drop_line="$(grep -n 'DROP DATABASE IF EXISTS' scripts/restore-db.sh | head -1 | cut -d: -f1 || true)"
if [ -n "$safety_line" ] && [ -n "$drop_line" ] && [ "$safety_line" -lt "$drop_line" ]; then
  ok "restore-db --into-prod: a safety dump is taken before any database is dropped"
else
  bad "restore-db --into-prod: drops every database with no safety dump first (safety '${safety_line:-none}', drop '${drop_line:-none}')"
fi
# F-28
case "$(cat scripts/rollback-drill.sh)" in
  *"trap "*"rm -f"*) ok "rollback-drill: the production dump in /tmp is removed on any exit" ;;
  *) bad "rollback-drill: a production dump is left in /tmp if the drill dies (F-28)" ;;
esac

# --- PR-D3: operator scripts that wrote, printed or deleted more than they said -------------
chk() { # chk <file> <needle> <ok-label> <bad-label>
  case "$(cat "$1")" in *"$2"*) ok "$3" ;; *) bad "$4" ;; esac
}
# S2A-10: --inspect names the line, never shows a PEM body
D3="$(mktemp -d)"; printf 'FINE=1\nMIIEvQIBADANBgkqhkiG9w0BAQEFAASCfake\n' >"$D3/.env"
inspect_out="$(cd "$D3" && bash "$OLDPWD/scripts/env-doctor.sh" --inspect 2>&1 || true)"
case "$inspect_out" in *MIIE*) bad "env-doctor --inspect prints the start of secret-looking lines (S2A-10)" ;; *) ok "env-doctor --inspect prints no part of a non-KEY=VALUE line" ;; esac
rm -rf "$D3"
# S1B-09
chk scripts/check-launch-blockers.mjs 'chars)' "check-launch-blockers: credential report is built" "check-launch-blockers: test is stale"
case "$(cat scripts/check-launch-blockers.mjs)" in *'value.slice(0, 4)'*) bad "check-launch-blockers prints the first 4 characters of an OTP credential (S1B-09)" ;; *) ok "check-launch-blockers prints only set/blank + length for credentials" ;; esac
# S1B-24: restore the Caddyfile BEFORE the work dir (which holds the backup) is deleted
tl="$(grep -n "^trap " scripts/check-public-metrics.test.sh | head -1 || true)"
case "$tl" in *'cp "$WORK/Caddyfile.orig"'*'rm -rf "$WORK"'*|*'rm -rf "$WORK"'*'cp'*) : ;; esac
cp_pos="$(printf '%s' "$tl" | grep -bo 'cp "\$WORK' | head -1 | cut -d: -f1 || true)"; rm_pos="$(printf '%s' "$tl" | grep -bo 'rm -rf "\$WORK"' | head -1 | cut -d: -f1 || true)"
if [ -n "$cp_pos" ] && [ -n "$rm_pos" ] && [ "$cp_pos" -lt "$rm_pos" ]; then ok "check-public-metrics.test: Caddyfile restored before its backup is deleted"; else bad "check-public-metrics.test: trap deletes \$WORK before copying the backup out of it (S1B-24)"; fi
# F-30
case "$(cat scripts/s3-prune.mjs)" in *"arg('--prefix', '')"*) bad "s3-prune: --prefix defaults to empty, so a bare call prunes the whole bucket (F-30)" ;; *) ok "s3-prune: --prefix is required" ;; esac
# F-01 / F-02
chk scripts/reset-test-data.sh 'RESET_MAX_CUSTOMERS' "reset-test-data: refuses a large customer base" "reset-test-data: only prints the customer count (F-02)"
chk scripts/reset-test-data.sh 'PG_CONTAINER is required' "reset-test-data: --execute needs an explicit PG_CONTAINER" "reset-test-data: --execute picks a container by heuristic (F-01)"
# F-33
chk scripts/tz-day-boundary-check.mjs "['SIGINT', 'SIGTERM']" "tz-day-boundary: restores the fixture on Ctrl-C/SIGTERM" "tz-day-boundary: Ctrl-C leaves a real order's createdAt changed (F-33)"
# F-46
chk scripts/seed.mjs 'ALLOW_SEED' "seed: refuses a non-local gateway without ALLOW_SEED=1" "seed: no production guard (F-46)"
chk scripts/seed-hierarchy.mjs 'ALLOW_SEED' "seed-hierarchy: refuses a non-local gateway without ALLOW_SEED=1" "seed-hierarchy: no production guard (F-46)"
# S2A-21
chk scripts/f6-dynamic-matrix.mjs 'STACK_IS_TEST' "f6-dynamic-matrix: refuses to stop containers unless STACK_IS_TEST=1" "f6-dynamic-matrix: stops containers named like production with no guard (S2A-21)"
# S2A-28
case "$(grep -n "scheduledAt: future" -A3 scripts/f6-hris-flows.mjs)" in *"dimension: 'COMPANY'"*) bad "f6-hris-flows: schedules a COMPANY-wide announcement that will reach every employee in 7 days (S2A-28)" ;; *) ok "f6-hris-flows: the scheduled fixture targets one depot, not the company" ;; esac
# 52a backfill
for f in scripts/backfill-favorite-depot.mjs scripts/backfill-order-volume.mjs scripts/backfill-staff-sync.mjs scripts/backfill-address-regions.mjs; do
  chk "$f" 'unknown argument' "$f: a mistyped flag is an error, not a live write" "$f: --dryrun (typo) silently runs the real write"
done
# F-32
chk scripts/verify-object-storage.mjs 'face' "verify-object-storage: refuses the face-photo bucket" "verify-object-storage: will open any bucket anonymously, including face photos (F-32)"
chk scripts/verify-object-storage.mjs 'PRIVATE_BUCKETS' "verify-object-storage: refuses public mode on the private pod bucket" "verify-object-storage: can re-apply public-read to hydromart-pod"

# --- PR-D4: the three owner-decided scripts -------------------------------------------------
# S1B-50: the parity test mutates a COPY of the tree, never the tracked controller.
case "$(cat scripts/check-route-parity.test.sh)" in
  *'cp "$WORK/victim.orig" "$VICTIM"; cp'*) bad "check-route-parity.test mutates the tracked controller in place and relies on a trap to undo it (S1B-50)" ;;
  *) ok "check-route-parity.test works on a temp copy of the tree" ;;
esac
# backup-objects: the live-bucket lifecycle write can be switched off, and says so
case "$(cat scripts/backup-objects.mjs)" in
  *BACKUP_APPLY_LIFECYCLE*) ok "backup-objects: BACKUP_APPLY_LIFECYCLE=0 stops it editing the live bucket's lifecycle" ;;
  *) bad "backup-objects: no way to keep it from rewriting the live bucket's lifecycle rules" ;;
esac
# apk-device-checklist: an explicit real OTP means a real account
case "$(cat scripts/apk-device-checklist.mjs)" in
  *APK_CHECK_ALLOW_PROD*) ok "apk-device-checklist: a real --otp needs APK_CHECK_ALLOW_PROD=1" ;;
  *) bad "apk-device-checklist: creates PoD and cash records against whatever account it is given, no guard" ;;
esac

exit "$fails"
