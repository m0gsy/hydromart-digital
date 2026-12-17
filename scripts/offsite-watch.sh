#!/usr/bin/env bash
# Is the SECOND provider's copy of the database still arriving? Asked from OUTSIDE the box.
#
#   bash scripts/offsite-watch.sh        # run by .github/workflows/backup-watch.yml every three hours
#
# 14-17 Dec 2026: the server froze for three days. Every check that could have said "no new backup"
# (check-backup-freshness.sh, the cron mails, the Prometheus alerts) ran on that same server and froze
# with it. This reads the newest object in the second provider's bucket with a READ-ONLY key from a
# GitHub runner, so the question is asked by something that does not go down with the box.
#
# Configuration (repository variables and secrets, see .github/workflows/backup-watch.yml):
#   WATCH_ENDPOINT / WATCH_BUCKET / WATCH_REGION   where the second copy lives (variables, not secret)
#   WATCH_PREFIX                                    put before db/, db-aiweb/ and env/; normally empty, because
#                                                   BACKUP2_OFFSITE_DEST=s3://<bucket>/db gives the first bucket's layout
#   WATCH_KEY_ID / WATCH_KEY_SECRET                 a key that can list and read, nothing else
#   WATCH_MAX_AGE_HOURS                             default 8: the dump runs every six hours, plus slack
#   WATCH_ENV_MAX_AGE_HOURS                         default 30: the encrypted .env is copied daily
#   ALERT_WEBHOOK_URL                               the ops channel; unset = the red run is the alert
#
# Not configured is a green run with a visible notice, not a failure: the watch exists before the second
# provider does, and a standing red would teach everybody to ignore it. The notice says what is missing.
# Exit: 0 fresh or not configured · 1 stale, missing, or the bucket cannot be read.
set -uo pipefail

MAX_H="${WATCH_MAX_AGE_HOURS:-8}"
MAX_ENV_H="${WATCH_ENV_MAX_AGE_HOURS:-30}"
PREFIX="${WATCH_PREFIX:-}"
REGION="${WATCH_REGION:-us-east-005}"

missing=""
for k in WATCH_ENDPOINT WATCH_BUCKET WATCH_KEY_ID WATCH_KEY_SECRET; do
  [ -z "${!k:-}" ] && missing="$missing $k"
done
if [ -n "$missing" ]; then
  echo "::notice::offsite watch is not configured (missing:$missing). Nothing is checking the second provider from outside."
  exit 0
fi

export AWS_ACCESS_KEY_ID="$WATCH_KEY_ID" AWS_SECRET_ACCESS_KEY="$WATCH_KEY_SECRET"
export AWS_DEFAULT_REGION="$REGION" AWS_EC2_METADATA_DISABLED=true

alert() {
  [ -z "${ALERT_WEBHOOK_URL:-}" ] && return 0
  local text="🚨 Hydromart offsite backup (checked from GitHub): $1"
  text="${text//\\/\\\\}"
  text="${text//\"/\\\"}"
  curl -fsS -m 10 -X POST -H 'content-type: application/json' \
    --data "{\"text\":\"${text}\",\"content\":\"${text}\"}" "$ALERT_WEBHOOK_URL" >/dev/null 2>&1 || true
}

# The newest LastModified under a prefix, or nothing. A read error is also "nothing", and says so below.
# JSON, not text: with --output text the CLI runs the query once per page of 1000 objects and prints one
# line for each, so the watch would start failing on the day the folder outgrows its first page.
newest() {
  aws s3api list-objects-v2 --endpoint-url "$WATCH_ENDPOINT" --bucket "$WATCH_BUCKET" --prefix "$1" \
    --query 'sort_by(Contents,&LastModified)[-1].LastModified' --output json 2>/dev/null | tr -d '"'
}

fails=0
check() { # <label> <prefix under the destination> <max age in hours>
  local ts secs age
  ts="$(newest "${PREFIX}$2")"
  if [ -z "$ts" ] || [ "$ts" = null ] || ! secs="$(date -d "$ts" +%s 2>/dev/null)"; then
    echo "!! $1: no object under ${PREFIX}$2 in $WATCH_BUCKET, or the bucket could not be read."
    alert "$1: nothing found under ${PREFIX}$2 (or the bucket cannot be read)"
    fails=1
    return
  fi
  age=$(( ($(date +%s) - secs) / 3600 ))
  if [ "$age" -gt "$3" ]; then
    echo "!! $1: newest object is ${age}h old (limit ${3}h), $ts"
    alert "$1: newest copy is ${age}h old (limit ${3}h). The server may be down or the backup job stopped."
    fails=1
  else
    echo "ok   $1: newest object is ${age}h old (limit ${3}h)"
  fi
}

check "database dump" "db/" "$MAX_H"
check "AI web dump" "db-aiweb/" "$MAX_H"
check ".env (encrypted)" "env/" "$MAX_ENV_H"

exit "$fails"
