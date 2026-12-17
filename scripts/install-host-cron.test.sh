#!/usr/bin/env bash
# Self-check for the crontab block scripts/install-host-cron.sh installs.
#
#   bash scripts/install-host-cron.test.sh
#
# The three jobs in that block are the nightly backup, the weekly restore drill and the
# 5-minute watchdog — the things that notice when production is broken. Nothing here
# touches a real crontab: `--show` prints the block and this asserts its shape.
set -uo pipefail
cd "$(dirname "$0")/.."

fails=0
ok() { echo "  ok   $1"; }
bad() {
  echo "  FAIL $1"
  fails=$((fails + 1))
}

echo "install-host-cron.sh:"

block="$(bash scripts/install-host-cron.sh --show 2>/dev/null)"

# C1b: the host runs UTC and a bare crontab follows the host, so "0 3" meant 10:00 WIB.
case "$block" in
  *"CRON_TZ=Asia/Jakarta"*) ok "declares the business zone, so 03:00 means 03:00 WIB" ;;
  *) bad "declares the business zone — block was: $block" ;;
esac

# One variable moves the container clock and this one together.
override="$(SCHEDULER_TZ=Pacific/Auckland bash scripts/install-host-cron.sh --show 2>/dev/null)"
case "$override" in
  *"CRON_TZ=Pacific/Auckland"*) ok "follows SCHEDULER_TZ when the operator sets one" ;;
  *) bad "follows SCHEDULER_TZ when the operator sets one" ;;
esac

# CRON_TZ only works ahead of the job lines: cron applies it to entries that FOLLOW it.
tz_line="$(printf '%s\n' "$block" | grep -n '^CRON_TZ=' | cut -d: -f1)"
first_job="$(printf '%s\n' "$block" | grep -n '^[0-9*]' | head -1 | cut -d: -f1)"
if [ -n "$tz_line" ] && [ -n "$first_job" ] && [ "$tz_line" -lt "$first_job" ]; then
  ok "declares it BEFORE the first job, which is the only place cron reads it"
else
  bad "declares it before the first job (CRON_TZ at $tz_line, first job at $first_job)"
fi

for job in backup-db.sh restore-db.sh watchdog.sh; do
  case "$block" in
    *"$job"*) ok "still schedules $job" ;;
    *) bad "still schedules $job" ;;
  esac
done

# Cron opens a job's redirect before it runs the job, so a log nobody created is a job that never
# starts and says nothing. The second provider's copy was scheduled like that for months (found on the
# box 2026-12-17). Every file the block appends to must be one the install creates.
created="$(sed -n 's/^for f in \(.*\); do$/\1/p' scripts/install-host-cron.sh)"
for log in $(printf '%s\n' "$block" | grep -oE '>> /var/log/[a-z0-9-]+[.]log' | sed 's#.*/##; s/[.]log$//' | sort -u); do
  case " $created " in
    *" $log "*) ok "creates the log its jobs append to: $log" ;;
    *) bad "a job appends to /var/log/$log.log, which the install never creates" ;;
  esac
done
printf '%s\n' "$block" | grep -qx 'BACKUP2_LOG=/var/log/hydromart-backup2.log' &&
  ok "the block names the second provider's log to the freshness check" || bad "the block does not set BACKUP2_LOG"

# 17 Dec 2026: once a night was the window of loss. The dumps, their offsite copies and the second
# provider run every six hours, and the freshness check follows them, so a stop is noticed the same day.
for want in '0 3,9,15,21 * * * cd ' '20 3,9,15,21 * * * cd ' '5 3,9,15,21 * * * cd ' '22 3,9,15,21 * * * cd ' '0 4,10,16,22 * * * cd ' '0 5,11,17,23 * * * cd '; do
  printf '%s\n' "$block" | grep -qF "$want" && ok "six-hourly: $want" || bad "not scheduled every six hours: $want"
done
grep -q 'BACKUP_KEEP:-56' scripts/backup-db.sh && grep -q 'BACKUP_KEEP:-56' scripts/backup-offsite.sh && grep -q 'BACKUP_KEEP:-56' scripts/backup-aiweb-db.sh &&
  ok "retention is 56 dumps, which is still 14 days at four a day" || bad "retention was not raised to match four dumps a day"
grep -q 'BACKUP_MAX_AGE_HOURS:-8' scripts/check-backup-freshness.sh &&
  ok "the freshness check calls a dump stale after 8 hours, not 26" || bad "the freshness check still allows a day of silence"

# HD-9b: the AI web's database on hydromart's schedule, as jobs of their own: the nightly dump,
# its offsite copy, and the weekly drill writing the log check-backup-freshness.sh watches.
for want in 'bash scripts/backup-aiweb-db.sh >> /var/log/hydromart-backup.log' \
  'bash scripts/backup-offsite.sh --aiweb >> /var/log/hydromart-backup.log' \
  'bash scripts/backup-aiweb-db.sh --drill >> /var/log/hydromart-aiweb-drill.log'; do
  printf '%s\n' "$block" | grep -qF "$want" && ok "schedules: $want" || bad "does not schedule: $want"
done
printf '%s\n' "$block" | grep -F 'bash scripts/check-money-invariants.sh >> /var/log/hydromart-ops-checks.log' | grep -qE '^30 6 [*] [*] [*] ' &&
  ok "schedules the daily money-invariant check at 06:30" || bad "does not schedule check-money-invariants.sh daily at 06:30"
grep -qF 'hydromart-aiweb-drill.log}' scripts/check-backup-freshness.sh &&
  ok "the AI web drill writes the log the freshness check reads" || bad "the AI web drill log and the freshness check disagree"
printf '%s\n' "$block" | grep -qx 'AIWEB_DRILL_LOG=/var/log/hydromart-aiweb-drill.log' &&
  ok "  ...and the block names that file to the freshness check" || bad "the block does not set AIWEB_DRILL_LOG to the drill's log"
# AI-5: n8n's nightly check, daily at 04:40 local time, its own log, .env read rather than run.
n8n_line="$(printf '%s\n' "$block" | grep -F 'scripts/aiweb-n8n-check.sh')"
case "$n8n_line" in
  "40 4 * * * cd "*" && . ./scripts/load-env.sh && bash scripts/aiweb-n8n-check.sh >> /var/log/hydromart-aiweb-n8n.log 2>&1")
    ok "schedules n8n's nightly check at 04:40, into its own log" ;;
  *) bad "n8n's nightly check is not scheduled as expected: '$n8n_line'" ;;
esac
grep -q 'hydromart-aiweb-drill hydromart-aiweb-n8n; do' scripts/install-host-cron.sh &&
  ok "  ...and its log is created with the others" || bad "the n8n check's log is not in the list of logs install-host-cron.sh creates"

# The AI web drill's log is newer than the box: without passwordless sudo it cannot be created,
# and that must not keep the block from installing. A fake sudo and a fake crontab stand in.
W="$(mktemp -d)"
mkdir -p "$W/bin"
cat > "$W/bin/sudo" <<'SH'
#!/usr/bin/env bash
[ -n "${SUDO_LOG:-}" ] && printf '%s\n' "$*" >> "$SUDO_LOG"
case "$*" in *"${SUDO_FAILS_FOR:-no such log}"*) exit 1 ;; esac
exit 0
SH
# `crontab -` writes through a temporary file, as the real one does: a plain `cat >` truncated
# the tab while `crontab -l` in the same pipeline was still reading it, so every pre-existing
# line vanished and a test about which hand-written lines survive passed for the wrong reason.
cat > "$W/bin/crontab" <<'SH'
#!/usr/bin/env bash
case "$1" in
  -l) cat "$FAKE_CRONTAB" 2>/dev/null || exit 1 ;;
  -) cat > "$FAKE_CRONTAB.new" && mv "$FAKE_CRONTAB.new" "$FAKE_CRONTAB" ;;
esac
SH
chmod +x "$W/bin/sudo" "$W/bin/crontab"
fallback="$PWD/.deploy/hydromart-aiweb-drill.log"
had_fallback=0
[ -e "$fallback" ] && had_fallback=1
had_deploy_dir=0
[ -d .deploy ] && had_deploy_dir=1
# No crontab at all yet (the fake crontab -l exits 1, as the real one does): it must install anyway.
PATH="$W/bin:$PATH" FAKE_CRONTAB="$W/tab" SUDO_FAILS_FOR=hydromart-aiweb-drill bash scripts/install-host-cron.sh >/dev/null 2>"$W/err"
rc=$?
[ "$rc" = 0 ] && grep -q 'scripts/backup-db.sh' "$W/tab" 2>/dev/null &&
  ok "an AI web drill log that cannot be created does not stop the install (on a box with no crontab yet)" || bad "the install stopped (rc=$rc): $(cat "$W/err")"
grep -qF "backup-aiweb-db.sh --drill >> $fallback 2>&1" "$W/tab" 2>/dev/null && [ -e "$fallback" ] &&
  ok "  ...the drill logs to a file under the repo it can write" || bad "the drill's fallback log: $(grep -F -- '--drill' "$W/tab" 2>/dev/null)"
grep -qx "AIWEB_DRILL_LOG=$fallback" "$W/tab" 2>/dev/null && ok "  ...and the freshness check is pointed at that same file" ||
  bad "AIWEB_DRILL_LOG does not follow the fallback: $(grep AIWEB_DRILL_LOG "$W/tab" 2>/dev/null)"
grep -qF 'touch /var/log/hydromart-aiweb-drill.log' "$W/err" && ok "  ...and it says what root has to run once" || bad "no root command in: $(cat "$W/err")"
[ "$had_fallback" = 1 ] || rm -f "$fallback"
# The same for n8n's check log.
n8n_fallback="$PWD/.deploy/hydromart-aiweb-n8n.log"
had_n8n_fallback=0
[ -e "$n8n_fallback" ] && had_n8n_fallback=1
PATH="$W/bin:$PATH" FAKE_CRONTAB="$W/tab3" SUDO_FAILS_FOR=hydromart-aiweb-n8n bash scripts/install-host-cron.sh >/dev/null 2>"$W/err"
rc=$?
[ "$rc" = 0 ] && grep -qF "aiweb-n8n-check.sh >> $n8n_fallback 2>&1" "$W/tab3" 2>/dev/null && [ -e "$n8n_fallback" ] &&
  grep -qF 'touch /var/log/hydromart-aiweb-n8n.log' "$W/err" &&
  ok "n8n's check log that cannot be created: installed anyway, logging under the repo, saying what root runs" ||
  bad "n8n log fallback (rc=$rc): $(grep -F aiweb-n8n "$W/tab3" 2>/dev/null) $(cat "$W/err")"
[ "$had_n8n_fallback" = 1 ] || rm -f "$n8n_fallback"
# And for the second provider's log: the copy moves to a file it can write, and the check follows it.
b2_fallback="$PWD/.deploy/hydromart-backup2.log"
had_b2_fallback=0
[ -e "$b2_fallback" ] && had_b2_fallback=1
PATH="$W/bin:$PATH" FAKE_CRONTAB="$W/tab7" SUDO_FAILS_FOR=hydromart-backup2 bash scripts/install-host-cron.sh >/dev/null 2>"$W/err"
rc=$?
[ "$rc" = 0 ] && grep -qF "backup-second-provider.sh >> $b2_fallback 2>&1" "$W/tab7" 2>/dev/null && [ -e "$b2_fallback" ] &&
  grep -qx "BACKUP2_LOG=$b2_fallback" "$W/tab7" && grep -qF 'touch /var/log/hydromart-backup2.log' "$W/err" &&
  ok "the second provider's log that cannot be created: the copy logs under the repo, and the check reads it there" ||
  bad "second provider log fallback (rc=$rc): $(grep -F backup-second "$W/tab7" 2>/dev/null) $(cat "$W/err")"
[ "$had_b2_fallback" = 1 ] || rm -f "$b2_fallback"
[ "$had_deploy_dir" = 1 ] || rmdir .deploy 2>/dev/null
PATH="$W/bin:$PATH" FAKE_CRONTAB="$W/tab2" SUDO_FAILS_FOR=hydromart-backup bash scripts/install-host-cron.sh >/dev/null 2>&1
rc=$?
[ "$rc" = 1 ] && [ ! -e "$W/tab2" ] && ok "hydromart's own logs are still a hard stop: nothing installed without them" ||
  bad "a missing hydromart log should stop the install (rc=$rc)"
# 29 Nov 2026: a hand-written Sunday 04:00 docker-gc.sh line beside the block's own 04:00 run made
# the daemon refuse one of the two prunes every week. It goes; other hand-written lines stay.
printf '%s\n' '# bersihin docker tiap Minggu jam 04:00' \
  '0 4 * * 0 /home/hydromart/hydromart/scripts/docker-gc.sh >> /home/hydromart/docker-gc.log 2>&1' \
  '40 3 * * * docker exec hydromart-postgres find /var/lib/postgresql/data/wal_archive -type f -mtime +4 -delete' > "$W/tab4"
PATH="$W/bin:$PATH" FAKE_CRONTAB="$W/tab4" bash scripts/install-host-cron.sh >/dev/null 2>&1
gc_lines="$(grep -c 'scripts/docker-gc\.sh' "$W/tab4" 2>/dev/null)"
[ "$gc_lines" = 1 ] && grep -q '^0 4 \* \* \* cd .* && bash scripts/docker-gc\.sh --old-images ' "$W/tab4" &&
  ok "a hand-written docker-gc.sh line is retired: only the block's daily run is left" ||
  bad "docker-gc.sh lines after install ($gc_lines): $(grep -F docker-gc "$W/tab4" 2>/dev/null | tr '\n' ';')"
grep -qF 'wal_archive -type f -mtime +4 -delete' "$W/tab4" &&
  ok "  ...and the other hand-written lines stay" || bad "a hand-written line that is not docker-gc was removed"
# 29 Nov 2026: the systemd journal held 2.4 GB of the database's disk. The install caps it, and a
# box where sudo fails still gets its cron block.
: > "$W/sudo.log"
PATH="$W/bin:$PATH" FAKE_CRONTAB="$W/tab5" SUDO_LOG="$W/sudo.log" bash scripts/install-host-cron.sh >/dev/null 2>&1
grep -q '^-n tee /etc/systemd/journald.conf.d/hydromart.conf$' "$W/sudo.log" &&
  grep -q '^-n systemctl restart systemd-journald$' "$W/sudo.log" &&
  ok "caps the systemd journal (writes its drop-in, restarts journald)" ||
  bad "the journal cap was not installed: $(tr '\n' ';' < "$W/sudo.log")"
PATH="$W/bin:$PATH" FAKE_CRONTAB="$W/tab6" SUDO_FAILS_FOR=journald bash scripts/install-host-cron.sh >/dev/null 2>"$W/err"
rc=$?
[ "$rc" = 0 ] && grep -q 'scripts/backup-db.sh' "$W/tab6" 2>/dev/null && grep -qF 'could not cap the systemd journal' "$W/err" &&
  ok "  ...and without sudo for it, the block still installs and says what root runs" ||
  bad "a journal cap that cannot be written stopped the install (rc=$rc): $(cat "$W/err")"
rm -rf "$W"

# The block is an UNQUOTED heredoc (it expands $REPO), so a backtick in one of its comments is a
# command: three of them ran `pod/`, `payment-proof/` and `ops/docker-daemon.json` on every
# install, and printed errors nobody read. --show must be silent on stderr.
errs="$(bash scripts/install-host-cron.sh --show 2>&1 >/dev/null)"
[ -z "$errs" ] && ok "printing the block runs nothing (no backtick in its comments)" ||
  bad "printing the block ran something: $(printf '%s' "$errs" | head -2 | tr '\n' ' ')"

# Sourcing .env would run it; every one of these lines reads it instead (see load-env.sh).
case "$block" in
  *'. ./scripts/load-env.sh'*) ok "each job reads .env rather than executing it" ;;
  *) bad "each job reads .env rather than executing it" ;;
esac

if [ "$fails" -gt 0 ]; then
  echo "install-host-cron.sh: $fails check(s) failed" >&2
  exit 1
fi
echo "install-host-cron.sh: all checks passed"
