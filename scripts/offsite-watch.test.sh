#!/usr/bin/env bash
# The runnable check for scripts/offsite-watch.sh.
#
#   bash scripts/offsite-watch.test.sh
#
# The watch exists for the day the server is gone, so its two jobs are asserted here with a stand-in for
# the provider: it must stay quiet while copies keep arriving, and it must say so, loudly and once per
# check, when they stop, when a prefix is empty, and when the bucket cannot be read at all.
set -uo pipefail
set +e
cd "$(dirname "$0")/.."

WORK="$(mktemp -d)"
trap 'rm -rf "$WORK"' EXIT
fails=0
ok() { echo "  ok   $1"; }
bad() {
  echo "  FAIL $1"
  fails=$((fails + 1))
}

mkdir -p "$WORK/bin"
# aws: answers by prefix from FAKE_DB / FAKE_AI / FAKE_ENV (an ISO time, "null", or "ERROR"). Like the real
# CLI it prints a quoted string for --output json, and one line per page for --output text (two pages here).
cat > "$WORK/bin/aws" <<'SH'
#!/usr/bin/env bash
prefix="" out=json
while [ $# -gt 0 ]; do
  [ "$1" = --prefix ] && prefix="$2"
  [ "$1" = --output ] && out="$2"
  shift
done
case "$prefix" in
  db-aiweb/) v="$FAKE_AI" ;;
  db/) v="$FAKE_DB" ;;
  env/) v="$FAKE_ENV" ;;
  *) v=null ;;
esac
[ "$v" = ERROR ] && exit 255
[ "$out" = text ] && { echo "$v"; echo "$v"; exit 0; }
[ "$v" = null ] && echo null || echo "\"$v\""
SH
cat > "$WORK/bin/curl" <<'SH'
#!/usr/bin/env bash
cat >> "$WORK/webhook" <<EOF
$*
EOF
SH
sed -i "s#\$WORK#$WORK#g" "$WORK/bin/curl"
chmod +x "$WORK/bin/aws" "$WORK/bin/curl"
export PATH="$WORK/bin:$PATH"

ago() { date -u -d "$1 hours ago" +%Y-%m-%dT%H:%M:%S+00:00; }
configure() {
  export WATCH_ENDPOINT=https://s3.example.test WATCH_BUCKET=hydromart-backup2 WATCH_KEY_ID=KEYID WATCH_KEY_SECRET=SECRET
  export ALERT_WEBHOOK_URL=https://hooks.example.test/x
  export FAKE_DB="$(ago 3)" FAKE_AI="$(ago 3)" FAKE_ENV="$(ago 20)"
}
run() { rm -f "$WORK/webhook"; bash scripts/offsite-watch.sh > "$WORK/out" 2>&1; RC=$?; }
hooks() { [ -f "$WORK/webhook" ] && wc -l < "$WORK/webhook" | tr -d ' ' || echo 0; }

echo "offsite watch:"

unset WATCH_ENDPOINT WATCH_BUCKET WATCH_KEY_ID WATCH_KEY_SECRET
run
[ "$RC" = 0 ] && grep -q '::notice::offsite watch is not configured' "$WORK/out" && [ "$(hooks)" = 0 ] &&
  ok "not configured: exit 0 with a visible notice, nothing posted" || bad "unconfigured must be a green run with a notice (rc=$RC): $(cat "$WORK/out")"

configure
run
[ "$RC" = 0 ] && [ "$(hooks)" = 0 ] && ok "fresh copies: exit 0, quiet" || bad "fresh copies must stay quiet (rc=$RC, hooks=$(hooks)): $(cat "$WORK/out")"

configure; export FAKE_DB="$(ago 30)"
run
[ "$RC" = 1 ] && [ "$(hooks)" = 1 ] && grep -q 'database dump: newest object is 30h old' "$WORK/out" &&
  ok "a dump 30 hours old: exit 1 and one alert, naming the dump" || bad "a stale dump must alert (rc=$RC, hooks=$(hooks)): $(cat "$WORK/out")"

configure; export FAKE_AI=null
run
[ "$RC" = 1 ] && grep -q 'AI web dump: no object under db-aiweb/' "$WORK/out" &&
  ok "an empty AI web prefix is a failure, not a pass" || bad "an empty prefix must fail (rc=$RC): $(cat "$WORK/out")"

configure; export FAKE_DB=ERROR FAKE_AI=ERROR FAKE_ENV=ERROR
run
[ "$RC" = 1 ] && [ "$(hooks)" = 3 ] && ok "the bucket cannot be read: exit 1, every check says so" || bad "an unreadable bucket must fail loudly (rc=$RC, hooks=$(hooks))"

configure; export FAKE_ENV="$(ago 40)"
run
[ "$RC" = 1 ] && grep -q '.env (encrypted): newest object is 40h old' "$WORK/out" &&
  ok "the encrypted .env has a daily window of its own (30h)" || bad "a stale .env copy must fail (rc=$RC): $(cat "$WORK/out")"

configure; export WATCH_MAX_AGE_HOURS=2
run
[ "$RC" = 1 ] && ok "the limit is configurable" || bad "WATCH_MAX_AGE_HOURS was ignored (rc=$RC)"
unset WATCH_MAX_AGE_HOURS

grep -q 'offsite-watch.sh' .github/workflows/backup-watch.yml && ok "the workflow runs it" || bad ".github/workflows/backup-watch.yml does not call the watch"
grep -q "cron:" .github/workflows/backup-watch.yml && ok "the workflow is scheduled" || bad "the workflow has no schedule"

[ "$fails" -eq 0 ] && echo "offsite watch: all checks passed" || {
  echo "offsite watch: $fails check(s) failed"
  exit 1
}
