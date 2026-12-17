#!/usr/bin/env bash
# CMP-04 — notice when the backups STOP.
#
# Everything around backups reported outcomes; nothing reported an absence. backup-db.sh
# writes OK or FAILED to /hq/retention when it runs, restore-db.sh --drill does the same
# weekly — and if either simply stops running (cron block removed, log file unwritable, the
# job erroring before it can report, the VPS rebuilt without `install-host-cron.sh`), the
# console keeps showing the LAST verdict, forever, with a date nobody reads as a date. The
# card says OK. It said OK three weeks ago too.
#
# This is the missing half: the age of the newest artefact, checked on a schedule, loud when
# it is too old. It reads the DUMPS THEMSELVES rather than the console — the file on disk is
# the thing a recovery needs, and it cannot be stale-and-green at the same time.
#
# It asked two questions and needed three. "Is there a recent dump" and "has a drill read one
# back" are both answered by files on the SAME DISK as the database, so both stay green
# through the failure that takes the disk — which is the failure backups exist for. The word
# "offsite" did not appear in this file at all, while backup-offsite.sh ran nightly and, on a
# box with no destination set, exited 2 into a log nobody reads. Green gate, zero copies
# anywhere else. The third question is below, and it is asked by re-running the verifier
# rather than by trusting its last verdict — same principle as the other two.
#
#   bash scripts/check-backup-freshness.sh
#
# Env:
#   BACKUP_DIR                 where the dumps live (default: whichever of the two holds them)
#   BACKUP_MAX_AGE_HOURS       default 8  — a six-hourly job plus two hours of slack (it was 26, nightly)
#   BACKUP2_MAX_AGE_HOURS      default 8  — the same for the second provider's copy
#   DRILL_MAX_AGE_DAYS         default 9  — a weekly drill plus two days
#   DRILL_LOG                  default /var/log/hydromart-restore-drill.log
#   BACKUP_OFFSITE_DEST        where a copy lives that is NOT this disk; unset is a failure
#   ALERT_WEBHOOK_URL          same webhook the services and the drill use; unset = log only
#
# Exit: 0 fresh, 1 stale or missing (the loud one), 2 nothing to check on this box.
set -uo pipefail
cd "$(dirname "$0")/.."
. ./scripts/lib/backup-dir.sh

MAX_AGE_HOURS="${BACKUP_MAX_AGE_HOURS:-8}"
BACKUP2_MAX_AGE_HOURS="${BACKUP2_MAX_AGE_HOURS:-8}"
DRILL_MAX_AGE_DAYS="${DRILL_MAX_AGE_DAYS:-9}"
DRILL_LOG="${DRILL_LOG:-/var/log/hydromart-restore-drill.log}"
OBJECTS_LOG="${OBJECTS_LOG:-/var/log/hydromart-objects.log}"
OBJECTS_MAX_AGE_HOURS="${OBJECTS_MAX_AGE_HOURS:-26}"
BACKUP_DIR="${BACKUP_DIR:-$(hydromart_backup_dir)}"

alert() {
  local url="${ALERT_WEBHOOK_URL:-}"
  [ -z "$url" ] && return 0
  local host text
  host="$(hostname 2>/dev/null || echo host)"
  text="🚨 Hydromart backups on ${host}: $1"
  curl -fsS -m 10 -X POST -H 'content-type: application/json' \
    --data "{\"text\":\"${text}\",\"content\":\"${text}\"}" "$url" >/dev/null 2>&1 || true
}

# Why a backup-offsite.sh --verify failed, for the alert: its "!!" lines and the SDK's one-line
# error, never its first line. That one is the "offsite: <key> -> <dest>" banner it prints before
# reading anything back, and on 30 Nov 2026 the banner was all that reached Discord: the reason
# stayed in this log. Quotes and backslashes are dropped so the alert's JSON stays valid.
offsite_why() {
  local why
  why="$(printf '%s\n' "$1" | grep -E '^(!!|s3 read-back failed)' | head -3 | tr '\n' ' ')"
  [ -n "$why" ] || why="$(printf '%s\n' "$1" | tail -1)"
  printf '%s' "${why% }" | tr -d '"\\'
}

# Age in whole hours of the newest file matching a glob, or empty when there is none.
newest_age_hours() {
  local newest
  newest="$(ls -1t $1 2>/dev/null | head -1)"
  [ -z "$newest" ] && return 1
  local mtime now
  mtime="$(date -r "$newest" +%s 2>/dev/null)" || return 1
  now="$(date +%s)"
  echo $(( (now - mtime) / 3600 ))
}

fails=0

AGE="$(newest_age_hours "$BACKUP_DIR/hydromart-*.sql.gz")"
if [ -z "$AGE" ]; then
  echo "!! no dump at all in $BACKUP_DIR — nothing here has ever been backed up," >&2
  echo "   or backup-db.sh writes somewhere else. Neither is a state to leave running." >&2
  alert "no dump found in $BACKUP_DIR"
  fails=1
elif [ "$AGE" -gt "$MAX_AGE_HOURS" ]; then
  echo "!! newest dump in $BACKUP_DIR is ${AGE}h old (limit ${MAX_AGE_HOURS}h)." >&2
  echo "   The nightly job has stopped running, or stopped writing here." >&2
  alert "newest dump is ${AGE}h old (limit ${MAX_AGE_HOURS}h)"
  fails=1
else
  echo "ok   newest dump is ${AGE}h old (limit ${MAX_AGE_HOURS}h)"
fi

# The drill's own log is the signal: it appends on every run, so its mtime is when a drill
# last happened — including the runs that FAILED, which is the point. A box that has never
# run one has no log, and that is reported rather than passed.
if [ ! -f "$DRILL_LOG" ]; then
  echo "!! $DRILL_LOG does not exist — no restore drill has ever run on this box." >&2
  alert "no restore drill has ever run (no $DRILL_LOG)"
  fails=1
else
  DRILL_AGE="$(newest_age_hours "$DRILL_LOG")"
  DRILL_DAYS=$(( ${DRILL_AGE:-0} / 24 ))
  if [ "$DRILL_DAYS" -gt "$DRILL_MAX_AGE_DAYS" ]; then
    echo "!! the last restore drill was ${DRILL_DAYS}d ago (limit ${DRILL_MAX_AGE_DAYS}d)." >&2
    echo "   Until one passes again, these backups are UNVERIFIED." >&2
    alert "last restore drill was ${DRILL_DAYS}d ago (limit ${DRILL_MAX_AGE_DAYS}d)"
    fails=1
  else
    echo "ok   last restore drill was ${DRILL_DAYS}d ago (limit ${DRILL_MAX_AGE_DAYS}d)"
  fi
fi

# --- 2b. the FILES, not just the databases ------------------------------------------------
# The dumps carry rows that point at photographs: the proof a delivery happened (`pod/`) and
# the proof money arrived (`payment-proof/`). Those live in the object bucket, and for the
# whole life of this system nothing copied them anywhere. A restore that brings back every
# row and none of the evidence is not a recovery, and every check above would have called it
# one.
#
# Same signal as the drill: the log mtime, so a run that FAILED still counts as a run that
# happened and only true silence is reported.
if [ ! -f "$OBJECTS_LOG" ]; then
  echo "!! $OBJECTS_LOG does not exist — the object bucket has never been copied off this" >&2
  echo "   box. Install the cron block: bash scripts/install-host-cron.sh" >&2
  alert "the object bucket (delivery and payment evidence) has never been backed up"
  fails=1
else
  OBJ_AGE="$(newest_age_hours "$OBJECTS_LOG")"
  if [ "${OBJ_AGE:-0}" -gt "$OBJECTS_MAX_AGE_HOURS" ]; then
    echo "!! the object backup last ran ${OBJ_AGE}h ago (limit ${OBJECTS_MAX_AGE_HOURS}h)." >&2
    alert "object backup last ran ${OBJ_AGE}h ago (limit ${OBJECTS_MAX_AGE_HOURS}h)"
    fails=1
  else
    echo "ok   the object backup ran ${OBJ_AGE}h ago (limit ${OBJECTS_MAX_AGE_HOURS}h)"
  fi
fi

# --- 3. is there a copy that is NOT on this disk, and are its bytes still the right bytes --
# backup-offsite.sh --verify is idempotent and never uploads: it reads the newest dump's
# remote twin back and compares size + sha256. Re-running it here costs one read-back a day
# and is the only thing in this repo that can distinguish "offsite is configured" from
# "offsite is working". Reused rather than reimplemented — a second checksum comparison
# would be a second thing to keep true. D8: the twin offsite is the dump ENCRYPTED
# (<dump>.enc), compared with the <dump>.enc this box made and sent; a plaintext copy sent
# before D8 is not taken for it.
if [ -z "${BACKUP_OFFSITE_DEST:-}" ]; then
  echo "!! BACKUP_OFFSITE_DEST is not set: every copy of this database is on the disk the" >&2
  echo "   database is on. The two checks above pass in exactly this state, which is why" >&2
  echo "   this one exists. Set it in .env — see scripts/backup-offsite.sh --help." >&2
  alert "no offsite destination — every backup is on the disk it backs up"
  fails=1
elif OFFSITE_OUT="$(bash scripts/backup-offsite.sh --verify 2>&1)"; then
  echo "ok   the newest dump is offsite and reads back byte-identical"
else
  echo "!! the newest dump is NOT verifiable at $BACKUP_OFFSITE_DEST:" >&2
  echo "$OFFSITE_OUT" | sed 's/^/   /' >&2
  alert "newest dump is not verifiable offsite — $(offsite_why "$OFFSITE_OUT")"
  fails=1
fi

# --- 4. a SECOND provider, when there is one ----------------------------------------------
# Everything above can be green while every copy sits with one provider. Unset is a decision
# the owner may make, so it is reported, not failed; SET is a promise, so it is checked the way
# the first is: the job ran lately, and the newest dump reads back byte-identical from there.
# shellcheck source=scripts/lib/second-provider.sh
. ./scripts/lib/second-provider.sh
BACKUP2_LOG="${BACKUP2_LOG:-/var/log/hydromart-backup2.log}"
if [ -z "${BACKUP2_OFFSITE_DEST:-}" ]; then
  echo "..   one provider only (BACKUP2_OFFSITE_DEST unset): a suspension there takes every copy with it"
elif [ -n "$(second_provider_missing)" ]; then
  echo "!! the second backup provider is half-configured; missing: $(second_provider_missing)" >&2
  alert "second backup provider is half-configured (missing $(second_provider_missing))"
  fails=1
elif second_provider_is_primary; then
  echo "!! BACKUP2_S3_ENDPOINT is the same host as the primary — that is one provider, not two" >&2
  alert "second backup provider points at the SAME provider as the first"
  fails=1
else
  B2_AGE="$(newest_age_hours "$BACKUP2_LOG" || true)"
  if [ -z "$B2_AGE" ]; then
    echo "!! $BACKUP2_LOG does not exist — the second provider is configured and has never run." >&2
    echo "   Install the cron block: bash scripts/install-host-cron.sh" >&2
    alert "second backup provider is configured but has never run"
    fails=1
  elif [ "$B2_AGE" -gt "$BACKUP2_MAX_AGE_HOURS" ]; then
    echo "!! the second-provider backup last ran ${B2_AGE}h ago (limit ${BACKUP2_MAX_AGE_HOURS}h)." >&2
    alert "second-provider backup last ran ${B2_AGE}h ago (limit ${BACKUP2_MAX_AGE_HOURS}h)"
    fails=1
  elif B2_OUT="$( (second_provider_env; bash scripts/backup-offsite.sh --verify) 2>&1)"; then
    echo "ok   the newest dump also reads back byte-identical from the second provider (ran ${B2_AGE}h ago)"
  else
    echo "!! the newest dump is NOT verifiable at the second provider:" >&2
    echo "$B2_OUT" | sed 's/^/   /' >&2
    alert "newest dump is not verifiable at the second provider — $(offsite_why "$B2_OUT")"
    fails=1
  fi
fi

# --- 5. the AI web's database (HD-9b), when the AI web is on this box ---------------------
# The same three questions about its own dumps (aiweb-*.sql.gz, backup-aiweb-db.sh), its own
# drill log and its own offsite twins. Every line here says "AI web", so a red one can never be
# read as hydromart's, and a green one never answers for hydromart's sections above.
AIWEB_DRILL_LOG="${AIWEB_DRILL_LOG:-/var/log/hydromart-aiweb-drill.log}"
if [ -z "$(aiweb_db_container)" ]; then
  echo "..   the AI web's database is not on this box, so no AI web dump is expected"
else
  AI_AGE="$(newest_age_hours "$BACKUP_DIR/aiweb-*.sql.gz")"
  if [ -z "$AI_AGE" ]; then
    echo "!! the AI web's database is here and $BACKUP_DIR holds no aiweb-*.sql.gz: it has never been backed up." >&2
    alert "AI web: its database has never been backed up (no aiweb dump in $BACKUP_DIR)"
    fails=1
  elif [ "$AI_AGE" -gt "$MAX_AGE_HOURS" ]; then
    echo "!! the newest AI web dump is ${AI_AGE}h old (limit ${MAX_AGE_HOURS}h): backup-aiweb-db.sh has stopped." >&2
    alert "AI web: newest dump is ${AI_AGE}h old (limit ${MAX_AGE_HOURS}h)"
    fails=1
  else
    echo "ok   the newest AI web dump is ${AI_AGE}h old (limit ${MAX_AGE_HOURS}h)"
  fi
  AI_DRILL_AGE="$(newest_age_hours "$AIWEB_DRILL_LOG" || true)"
  if [ -z "$AI_DRILL_AGE" ]; then
    echo "!! $AIWEB_DRILL_LOG does not exist: no AI web restore drill has ever run on this box." >&2
    alert "AI web: no restore drill has ever run (no $AIWEB_DRILL_LOG)"
    fails=1
  elif [ $((AI_DRILL_AGE / 24)) -gt "$DRILL_MAX_AGE_DAYS" ]; then
    echo "!! the last AI web restore drill was $((AI_DRILL_AGE / 24))d ago (limit ${DRILL_MAX_AGE_DAYS}d)." >&2
    alert "AI web: last restore drill was $((AI_DRILL_AGE / 24))d ago (limit ${DRILL_MAX_AGE_DAYS}d)"
    fails=1
  else
    echo "ok   the last AI web restore drill was $((AI_DRILL_AGE / 24))d ago (limit ${DRILL_MAX_AGE_DAYS}d)"
  fi
  # Offsite: only when a destination is set; its absence is section 3's finding, said once.
  if [ -n "${BACKUP_OFFSITE_DEST:-}" ]; then
    if AI_OUT="$(bash scripts/backup-offsite.sh --aiweb --verify 2>&1)"; then
      echo "ok   the newest AI web dump is offsite and reads back byte-identical"
    else
      echo "!! the newest AI web dump is NOT verifiable at $BACKUP_OFFSITE_DEST:" >&2
      echo "$AI_OUT" | sed 's/^/   /' >&2
      alert "AI web: newest dump is not verifiable offsite — $(offsite_why "$AI_OUT")"
      fails=1
    fi
  fi
  if [ -n "${BACKUP2_OFFSITE_DEST:-}" ] && [ -z "$(second_provider_missing)" ] && ! second_provider_is_primary; then
    if AI2_OUT="$( (second_provider_env; bash scripts/backup-offsite.sh --aiweb --verify) 2>&1)"; then
      echo "ok   the newest AI web dump also reads back byte-identical from the second provider"
    else
      echo "!! the newest AI web dump is NOT verifiable at the second provider:" >&2
      echo "$AI2_OUT" | sed 's/^/   /' >&2
      alert "AI web: newest dump is not verifiable at the second provider — $(offsite_why "$AI2_OUT")"
      fails=1
    fi
  fi
fi

exit "$fails"
