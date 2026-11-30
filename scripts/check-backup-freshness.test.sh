#!/usr/bin/env bash
# The runnable check for CMP-04 — scripts/check-backup-freshness.sh.
#
#   bash scripts/check-backup-freshness.test.sh
#
# The thing being closed is an ABSENCE: backups that stop happening. Every assertion here is
# therefore about the script going RED on a state that used to be invisible — a directory
# with no dump in it, a dump that is a week old, a box where no drill has ever run. The
# happy path is asserted too, because a check that is red on everything is the same useless
# instrument in the other direction.
set -uo pipefail
# NOTE: CI invokes this as `bash -e file`, which sets -e for the whole script regardless of
# what the line below asks for — and this file runs commands that are SUPPOSED to fail
# (pg_isready while Postgres is still starting exits 2; every negative case exits 1). Under
# -e the first of those killed the run and reported the failure as the script's own. So -e
# is switched off explicitly here: the assertions below are the verdict, not the shell's.
set +e
cd "$(dirname "$0")/.."

export ALERT_WEBHOOK_URL=''   # no ops pings from a test that fails on purpose
fails=0
ok() { echo "  ok   $1"; }
bad() {
  echo "  FAIL $1"
  fails=$((fails + 1))
}
check() {
  local label="$1" want="$2" got="$3"
  if [ "$want" = "$got" ]; then ok "$label"; else bad "$label (want exit $want, got $got)"; fi
}

WORK="$(mktemp -d)"
trap 'rm -rf "$WORK"' EXIT
DUMPS="$WORK/backups"
mkdir -p "$DUMPS"
DRILL_LOG="$WORK/drill.log"
OBJECTS_LOG="$WORK/objects.log"
AIWEB_DRILL_LOG="$WORK/aiweb-drill.log"

# The five cases below each assert ONE reason for going red. Now that the script also asks
# whether a copy exists off-box, they need a destination that works — otherwise every one of
# them would go red for the new reason and still look like it passed its own assertion.
OFFSITE="$WORK/offsite"
mkdir -p "$OFFSITE"

# `touch` alone is not enough any more: backup-offsite.sh refuses a 0-byte dump, correctly,
# because sha256 of nothing matches sha256 of nothing. So a dump gets bytes, and the offsite
# twin is written at the same time — the cases below assert staleness and drills, and must
# not go red for a reason they are not testing.
#
# D8: the twin is the dump ENCRYPTED, so it is made the way production makes it, by
# backup-offsite.sh itself (to the committed certificate): <dump>.enc beside the dump and at the
# destination. A plaintext cp there would no longer count, which is case 9b below.
make_dump() {
  printf 'hydromart-fake-dump-%s
' "$1" | gzip >"$DUMPS/$1"
  env -u BACKUP_ENV_CERT BACKUP_OFFSITE_DEST="$OFFSITE" BACKUP_OFFSITE_ALLOW_SAME_FS=1 \
    bash scripts/backup-offsite.sh "$DUMPS/$1" >"$WORK/make-dump.out" 2>&1 ||
    bad "could not send $1 offsite to set the case up: $(tail -1 "$WORK/make-dump.out")"
}

run_check() {
  set +e
  BACKUP_DIR="$DUMPS" DRILL_LOG="$DRILL_LOG" OBJECTS_LOG="${OBJECTS_OVERRIDE-$OBJECTS_LOG}"     BACKUP_OFFSITE_DEST="${OFFSITE_OVERRIDE-$OFFSITE}"     BACKUP_OFFSITE_ALLOW_SAME_FS=1     AIWEB_DB_CONTAINER="${AIWEB_OVERRIDE-}" AIWEB_DRILL_LOG="$AIWEB_DRILL_LOG"     bash scripts/check-backup-freshness.sh >"$WORK/out" 2>&1
  RC=$?
  set -e
  OUT="$(cat "$WORK/out")"
}

echo "backup freshness:"

# 1. The state a rebuilt VPS is in, and the state this whole script exists for.
run_check
check "an empty backup directory is a failure" 1 "$RC"
case "$OUT" in *"no dump at all"*) ok "  ...and it says which directory it looked in" ;; *) bad "  expected 'no dump at all': $OUT" ;; esac

# 2. A fresh dump and a fresh drill: the only green state.
make_dump hydromart-20260827-030000.sql.gz
touch "$DRILL_LOG" "$OBJECTS_LOG"
run_check
check "a fresh dump plus a fresh drill passes" 0 "$RC"

# The object bucket holds the proof a delivery happened and the proof money arrived. Every
# check above passes while not one byte of it has ever left the box, which is the state this
# system was actually in — so these two cases are the ones that would have caught it.
OBJECTS_OVERRIDE="$WORK/never-ran.log"
run_check
check "an object backup that has never run is a failure" 1 "$RC"
case "$OUT" in *"never been copied off this"*) ok "  ...and it says the files never left the box" ;; *) bad "  expected the never-copied wording: $OUT" ;; esac

touch -d '3 days ago' "$OBJECTS_LOG" 2>/dev/null ||
  touch -t "$(date -v-3d +%Y%m%d%H%M 2>/dev/null || echo 202608240300)" "$OBJECTS_LOG"
unset OBJECTS_OVERRIDE
run_check
check "an object backup that STOPPED three days ago is a failure" 1 "$RC"
case "$OUT" in *"object backup last ran"*) ok "  ...and it names how long ago it last ran" ;; *) bad "  expected the last-ran wording: $OUT" ;; esac
touch "$OBJECTS_LOG"

# 3. Backups stopped three days ago. The console would still be showing the last OK.
touch -d '3 days ago' "$DUMPS/hydromart-20260827-030000.sql.gz" 2>/dev/null ||
  touch -t "$(date -v-3d +%Y%m%d%H%M 2>/dev/null || echo 202608240300)" "$DUMPS/hydromart-20260827-030000.sql.gz"
run_check
check "a three-day-old dump is a failure" 1 "$RC"
case "$OUT" in *"has stopped running"*) ok "  ...and it names the cause in words" ;; *) bad "  expected 'has stopped running': $OUT" ;; esac

# 4. Dumps are fine, but nothing has verified one in a month: they are unverified backups,
#    which is the claim this repo has been burned by before.
touch "$DUMPS/hydromart-20260827-030000.sql.gz"
touch -d '30 days ago' "$DRILL_LOG" 2>/dev/null ||
  touch -t "$(date -v-30d +%Y%m%d%H%M 2>/dev/null || echo 202607280300)" "$DRILL_LOG"
run_check
check "a month-old restore drill is a failure" 1 "$RC"
case "$OUT" in *UNVERIFIED*) ok "  ...and it calls the backups UNVERIFIED" ;; *) bad "  expected UNVERIFIED: $OUT" ;; esac

# 5. A box that has never drilled at all.
rm -f "$DRILL_LOG"
run_check
check "no drill log at all is a failure" 1 "$RC"

# 6. The state the production box is in right now: dumps fresh, drill recent, and not one
#    byte of this database anywhere except the disk it lives on. Both checks above pass.
#    This is the whole reason the third one was added, so it is asserted from the outside:
#    a green gate here for five months would have been a green gate over zero offsite copies.
touch "$DUMPS/hydromart-20260827-030000.sql.gz" "$DRILL_LOG" "$OBJECTS_LOG"
OFFSITE_OVERRIDE=''
run_check
check "fresh dumps + recent drill still FAIL with no offsite destination" 1 "$RC"
case "$OUT" in
  *"on the disk the"*) ok "  ...and it says the copies are on the disk they back up" ;;
  *) bad "  expected the disk sentence: $OUT" ;;
esac

# 7. Configured but the copy is not actually there — a destination that is set and empty is
#    worse than one that is unset, because the operator believes it works.
OFFSITE_OVERRIDE="$WORK/empty-offsite" ; mkdir -p "$OFFSITE_OVERRIDE"
run_check
check "a destination with no copy in it is a failure" 1 "$RC"
case "$OUT" in
  *"NOT verifiable"*) ok "  ...and it says the dump is not verifiable" ;;
  *) bad "  expected 'NOT verifiable': $OUT" ;;
esac

# 7b. What reaches Discord for that same state (30 Nov 2026). It was two messages per dump: the
#     --verify run's own exit trap ("offsite backup of ... FAILED", from a run that copies
#     nothing), then this script's, quoting the first line --verify prints, its
#     "offsite: <key> -> <dest>" banner, so the reason never left the log. Now one, with the reason.
STUB="$WORK/stub"
mkdir -p "$STUB"
cat >"$STUB/curl" <<'STUBEOF'
#!/usr/bin/env bash
printf '%s\n' "$*" >>"$ALERT_CAPTURE"
STUBEOF
chmod +x "$STUB/curl"
: >"$WORK/alerts"
OLD_PATH="$PATH"
export ALERT_WEBHOOK_URL='http://alert.invalid/hook' ALERT_CAPTURE="$WORK/alerts" PATH="$STUB:$PATH"
run_check
export ALERT_WEBHOOK_URL='' PATH="$OLD_PATH"
PAGES="$(cat "$WORK/alerts")"
[ "$(grep -c . "$WORK/alerts" || true)" = 1 ] && ok "  ...it pages once for it" ||
  bad "  expected one page, got: $PAGES"
case "$PAGES" in
  *"offsite: hydromart-"*) bad "  the page quotes the banner, not the reason: $PAGES" ;;
  *"does not exist"*) ok "  ...and the page says why" ;;
  *) bad "  expected the reason in the page: $PAGES" ;;
esac
unset OFFSITE_OVERRIDE

# 8. And the happy path, so this is not an instrument that is red on everything: the copy
#    make_dump wrote is still sitting at $OFFSITE, and the same gate goes green.
run_check
check "a real offsite copy passes" 0 "$RC"
case "$OUT" in
  *"reads back byte-identical"*) ok "  ...by reading the bytes back, not by trusting a log" ;;
  *) bad "  expected the read-back line: $OUT" ;;
esac
# D8: and what it read back is the encrypted copy; the dump itself never went.
if [ -s "$OFFSITE/hydromart-20260827-030000.sql.gz.enc" ] && [ ! -e "$OFFSITE/hydromart-20260827-030000.sql.gz" ]; then
  ok "  ...the copy offsite is the encrypted twin, and no plaintext dump is there"
else
  bad "  expected only hydromart-20260827-030000.sql.gz.enc offsite: $(ls "$OFFSITE" | tr '\n' ' ')"
fi

# 9. HD-9b: the AI web's database. Not on this box: nothing is expected, and it is said.
case "$OUT" in
  *"AI web's database is not on this box"*) ok "no AI web here: no AI web dump is expected, and the run says so" ;;
  *) bad "  expected the AI web absence line: $OUT" ;;
esac

# 9b. D8: a destination holding only a PLAINTEXT copy of the newest dump (what was sent before
#     D8) is not a verified offsite copy: the gate judges the newest dump by its encrypted object.
OFFSITE_OVERRIDE="$WORK/pre-d8-offsite"
mkdir -p "$OFFSITE_OVERRIDE"
cp "$DUMPS/hydromart-20260827-030000.sql.gz" "$OFFSITE_OVERRIDE/"
run_check
check "a plaintext copy offsite (sent before D8) does not pass for the encrypted one" 1 "$RC"
case "$OUT" in
  *"NOT verifiable"*) ok "  ...and it says the dump is not verifiable" ;;
  *) bad "  expected 'NOT verifiable': $OUT" ;;
esac
unset OFFSITE_OVERRIDE

# 10. Here and never backed up: red, and hydromart's green lines still read green beside it.
AIWEB_OVERRIDE=fake-ai-db
touch "$AIWEB_DRILL_LOG"
run_check
check "the AI web is here with no dump of it: a failure" 1 "$RC"
case "$OUT" in
  *"never been backed up"*"ok   the newest dump is offsite"* | *"ok   the newest dump is offsite"*"never been backed up"*)
    ok "  ...said as the AI web's, with hydromart's own lines still ok" ;;
  *) bad "  expected the AI web line beside hydromart's ok lines: $OUT" ;;
esac

# 10b. Its dump stopped three days ago, with the copy offsite and the drill recent: the age alone
# must make it red.
make_dump aiweb-20260824-030500.sql.gz
touch -d '3 days ago' "$DUMPS/aiweb-20260824-030500.sql.gz" 2>/dev/null ||
  touch -t "$(date -v-3d +%Y%m%d%H%M 2>/dev/null || echo 202608240300)" "$DUMPS/aiweb-20260824-030500.sql.gz"
run_check
check "a three-day-old AI web dump is a failure, though it is offsite and drilled" 1 "$RC"
case "$OUT" in *"backup-aiweb-db.sh has stopped"*) ok "  ...naming the AI web's job" ;; *) bad "  expected the AI web stale line: $OUT" ;; esac
rm -f "$DUMPS/aiweb-20260824-030500.sql.gz" "$DUMPS/aiweb-20260824-030500.sql.gz.enc" "$OFFSITE/aiweb-20260824-030500.sql.gz.enc"

# 11. A fresh AI web dump, its offsite twin and a recent AI web drill: green.
make_dump aiweb-20260827-030500.sql.gz
touch "$AIWEB_DRILL_LOG"
run_check
check "a fresh AI web dump, offsite, with a recent AI web drill passes" 0 "$RC"
case "$OUT" in
  *"newest AI web dump is offsite and reads back byte-identical"*) ok "  ...its copy read back, not assumed" ;;
  *) bad "  expected the AI web read-back line: $OUT" ;;
esac

# 12. The AI web's drill stopped a month ago: red, named as the AI web's.
touch -d '30 days ago' "$AIWEB_DRILL_LOG" 2>/dev/null ||
  touch -t "$(date -v-30d +%Y%m%d%H%M 2>/dev/null || echo 202607280300)" "$AIWEB_DRILL_LOG"
run_check
check "a month-old AI web drill is a failure" 1 "$RC"
case "$OUT" in *"last AI web restore drill"*) ok "  ...named as the AI web's drill" ;; *) bad "  expected the AI web drill line: $OUT" ;; esac
touch "$AIWEB_DRILL_LOG"

# 13. Its offsite copy is gone: red.
rm -f "$OFFSITE/aiweb-20260827-030500.sql.gz.enc"
run_check
check "an AI web dump with no offsite copy is a failure" 1 "$RC"
case "$OUT" in *"AI web dump is NOT verifiable"*) ok "  ...said as the AI web's" ;; *) bad "  expected the AI web offsite line: $OUT" ;; esac
cp "$DUMPS/aiweb-20260827-030500.sql.gz.enc" "$OFFSITE/"

# 14. A green AI web never hides a red hydromart: hydromart's dump stopped, the AI web's did not.
touch -d '3 days ago' "$DUMPS/hydromart-20260827-030000.sql.gz" 2>/dev/null ||
  touch -t "$(date -v-3d +%Y%m%d%H%M 2>/dev/null || echo 202608240300)" "$DUMPS/hydromart-20260827-030000.sql.gz"
run_check
check "hydromart's dump stopped while the AI web's runs: still a failure" 1 "$RC"
case "$OUT" in *"has stopped running"*) ok "  ...naming hydromart's dump" ;; *) bad "  expected hydromart's stale line: $OUT" ;; esac
unset AIWEB_OVERRIDE

exit "$fails"
