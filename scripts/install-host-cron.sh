#!/usr/bin/env bash
# Q-10 — install the host cron jobs this repo depends on.
#
# The schedules existed only as comments in the scripts they were meant to run. The
# nightly backup line was in backup-db.sh's header, the weekly restore drill's in
# restore-db.sh's, the watchdog's in watchdog.sh's — and a comment has never once run at
# 03:00. The restore drill in particular had never been scheduled anywhere, so "we have
# tested restores" was a capability nobody had turned on.
#
#   bash scripts/install-host-cron.sh          # install / update
#   bash scripts/install-host-cron.sh --show    # print what would be installed
#   bash scripts/install-host-cron.sh --remove  # take them out again
#
# Idempotent: the block is delimited by markers and replaced wholesale, so running it
# twice installs one copy and running it after an edit updates in place. Outside the markers
# only the hand-written lines this block replaces are removed (see `legacy` below).
#
# Runs as the deploy user, not root — every job here only needs docker socket access,
# which that user already has (it is what deploy.sh uses).
set -euo pipefail

cd "$(dirname "$0")/.."
REPO="$(pwd)"
BEGIN="# >>> hydromart (scripts/install-host-cron.sh) >>>"
END="# <<< hydromart <<<"

# Jobs are ordered so nothing overlaps: the backup finishes long before the drill reads
# it, and the drill runs on Monday when the previous night's dump is the newest one.
# ALERT_WEBHOOK_URL is read from .env by each script's own loader where it matters; the
# drill needs it in the environment, so it is exported from .env here.
# C1b — the times below are business hours, so cron must read them as business hours.
# The host runs UTC, and a bare crontab follows the host: "03:00 nightly backup" fired at
# 10:00 WIB, in the middle of the working day, and the Monday-morning restore drill landed
# on Monday LUNCHTIME. Same class of bug as the scheduler container's missing zone files,
# in the other half of the scheduling — one is inside docker, this one is not.
#
# Read from the same .env the stack uses, so one variable moves both clocks. `.env` is only
# read, never sourced (that is what load-env.sh is for).
if [ -f .env ]; then
  . ./scripts/load-env.sh
fi
CRON_TZ_VALUE="${SCHEDULER_TZ:-${PRICING_TZ:-Asia/Jakarta}}"
# The AI web drill's log (HD-9b). Created below like the others; where it cannot be, it moves
# under the repo instead (see the loop), and AIWEB_DRILL_LOG in the block points the freshness
# check at whichever file the drill writes.
AIWEB_DRILL_LOG_PATH=/var/log/hydromart-aiweb-drill.log
# AI-5: n8n's nightly check logs to its own file, with the same fallback.
AIWEB_N8N_LOG_PATH=/var/log/hydromart-aiweb-n8n.log
# The second provider's log, with the same fallback. The job was scheduled for months against a file
# nothing created (measured on the box 2026-12-17): cron opens the redirect first, so the copy would
# never have started, and nobody saw it because no second provider was configured yet.
BACKUP2_LOG_PATH=/var/log/hydromart-backup2.log

block() {
  cat <<EOF
$BEGIN
# Managed by scripts/install-host-cron.sh. Edit that file, not this block.
SHELL=/bin/bash
PATH=/usr/local/sbin:/usr/local/bin:/usr/sbin:/usr/bin:/sbin:/bin
# Every time in this block is local, not UTC.
CRON_TZ=$CRON_TZ_VALUE
# Where the AI web drill and the second provider's copy log, for check-backup-freshness.sh.
AIWEB_DRILL_LOG=$AIWEB_DRILL_LOG_PATH
BACKUP2_LOG=$BACKUP2_LOG_PATH

# Full-cluster dump every six hours (03, 09, 15 and 21 hours), kept here in plaintext for the drill;
# backup-offsite.sh below sends it off the box encrypted (D8). Reports OK/FAILED to admin-service (H-37).
# Once a night meant losing up to a day of orders. Six hours is cheap: the whole cluster is about 4 MB.
0 3,9,15,21 * * * cd $REPO && . ./scripts/load-env.sh && bash scripts/backup-db.sh >> /var/log/hydromart-backup.log 2>&1

# Weekly tested restore into a scratch container (H-36/Q-10). Non-destructive. Verifies
# the newest dump against the LIVE cluster and alerts loudly when it does not match.
30 4 * * 1 cd $REPO && . ./scripts/load-env.sh && bash scripts/restore-db.sh --drill >> /var/log/hydromart-restore-drill.log 2>&1

# CMP-03 — get the dump OFF this box, and READ IT BACK. backup-db.sh's own S3 push failed
# soft (a WARN in a log nobody reads) and nothing ever verified the object afterwards (D8
# removed it: it sent the dump in the clear); backup-offsite.sh encrypts the dump to the
# owner's public certificate, copies it, then re-reads and compares SHA-256 — and it existed
# in this repo for weeks with NOTHING calling it: not cron, not deploy, not CI. Twenty
# minutes after the nightly dump, so it copies the file that job just wrote.
20 3,9,15,21 * * * cd $REPO && . ./scripts/load-env.sh && bash scripts/backup-offsite.sh >> /var/log/hydromart-backup.log 2>&1

# HD-9b — the AI web's database (ai, in the hydromart-ai project), on hydromart's schedule: a
# dump just after the cluster's, off the box just after its copy, to the second provider by
# backup-second-provider.sh at 04:00, a restore drill into a scratch container weekly. Jobs of
# their own, so a missing or broken AI web never fails or hides hydromart's backup.
5 3,9,15,21 * * * cd $REPO && . ./scripts/load-env.sh && bash scripts/backup-aiweb-db.sh >> /var/log/hydromart-backup.log 2>&1
22 3,9,15,21 * * * cd $REPO && . ./scripts/load-env.sh && bash scripts/backup-offsite.sh --aiweb >> /var/log/hydromart-backup.log 2>&1
45 4 * * 1 cd $REPO && . ./scripts/load-env.sh && bash scripts/backup-aiweb-db.sh --drill >> $AIWEB_DRILL_LOG_PATH 2>&1

# AI-5 — n8n beside the AI web: what it runs must be what git holds (its drift check), and its
# machine secret must not near its last day without a deploy to renew it. Alerts once per
# condition. Daily, before the Monday drill; its own log.
40 4 * * * cd $REPO && . ./scripts/load-env.sh && bash scripts/aiweb-n8n-check.sh >> $AIWEB_N8N_LOG_PATH 2>&1

# A database is not a system. Restored onto a fresh box it will not start, because .env holds
# the 68 keys that tell it what it is — database URLs, JWT secrets, S3 credentials, the OTP
# provider, every Sentry DSN. Measured on production 2026-08-31: 7,925 bytes, and the only
# copy of it lived on the box it describes.
#
# Encrypted to a PUBLIC certificate, so the box can write tomorrow's copy and cannot read
# yesterday's. Runs after the dump, not before: if the night is going to fail it should fail
# on the bigger artefact first.
25 3 * * * cd $REPO && . ./scripts/load-env.sh && bash scripts/backup-env.sh >> /var/log/hydromart-backup.log 2>&1

# The databases were going offsite every night and the FILES were not — not once. Seven
# services write to the object bucket, and two of those prefixes are evidence rather than
# decoration: "pod/" is the proof a delivery happened, "payment-proof/" is the proof money
# arrived. Restoring every database onto a fresh box would have produced orders pointing at
# photographs that no longer existed anywhere.
#
# Its own log, because its mtime is what check-backup-freshness.sh reads to notice the job
# has STOPPED — and a failed run must still touch it, or silence would read as success.
40 3 * * * cd $REPO && . ./scripts/load-env.sh && node scripts/backup-objects.mjs >> /var/log/hydromart-objects.log 2>&1

# A SECOND provider. The dump, the offsite copy and the evidence bucket all live with one provider,
# so a suspension, a billing lapse or a regional failure there takes every copy at once. When
# BACKUP2_OFFSITE_DEST is set this copies the newest dump and the evidence bucket to another
# provider; unset, it says "one provider only" and exits 0. Every six hours, forty minutes after each
# primary dump copy (the evidence bucket copy is incremental, so the repeat costs almost nothing).
# Its own log, whose mtime check-backup-freshness.sh reads to notice the job has STOPPED.
0 4,10,16,22 * * * cd $REPO && . ./scripts/load-env.sh && bash scripts/backup-second-provider.sh >> $BACKUP2_LOG_PATH 2>&1

# CMP-04 — notice when the backups STOP. Every other job here reports an outcome; none of
# them reports an absence, so a cron block that was never installed on a rebuilt box, or a
# job that stopped being able to write, leaves /hq/retention showing the last OK forever.
# This reads the age of the newest dump and of the last drill, and is loud when either is
# too old. Every six hours, an hour after each second-provider copy.
0 5,11,17,23 * * * cd $REPO && . ./scripts/load-env.sh && bash scripts/check-backup-freshness.sh >> /var/log/hydromart-ops-checks.log 2>&1

# Money invariants (3 Dec 2026 bug-fix program): rows where order, payment, delivery, bills and
# loans disagree. Read only; pages ALERT_WEBHOOK_URL only for rows made in the last 48 hours.
30 6 * * * cd $REPO && . ./scripts/load-env.sh && bash scripts/check-money-invariants.sh >> /var/log/hydromart-ops-checks.log 2>&1

# Converge anything that stopped between deploys, and record why it stopped.
*/5 * * * * cd $REPO && . ./scripts/load-env.sh && bash scripts/watchdog.sh >> /var/log/hydromart-watchdog.log 2>&1

# The host's ssh, closed to the AI web's docker networks (owner decision 2026-11-24). A reboot
# forgets the rule and a network made again gets a new bridge, so it is checked here as well as by
# every AI web deploy: at boot, from the bridges the last run saved when docker is not up yet
# (docker starts the AI web's containers again on its own), and every 5 minutes. Silent unless
# it wrote; a failing run says so every time and alerts once.
@reboot cd $REPO && bash scripts/aiweb-firewall.sh >> /var/log/hydromart-watchdog.log 2>&1
*/5 * * * * cd $REPO && bash scripts/aiweb-firewall.sh >> /var/log/hydromart-watchdog.log 2>&1

# Hermes Agent's network, closed to the box and to every private range (owner decision 2026-11-27), the same way
# and for the same reasons, then keeps the container running. Does nothing while Hermes has never been deployed.
# Docker does not restart it (restart: "no"): the boot run waits for dockerd and DOCKER-USER, closes the network, and
# only then starts the container, if deploy mode "hermes" left .deploy/hermes.enabled. The 5-minute run does the same.
@reboot cd $REPO && bash scripts/hermes-ensure.sh --boot >> /var/log/hydromart-watchdog.log 2>&1
*/5 * * * * cd $REPO && bash scripts/hermes-ensure.sh >> /var/log/hydromart-watchdog.log 2>&1

# F-014: the flood switch (docs/RUNBOOK_DDOS.md). Does nothing while it is off. While it is on: puts the
# lock back after a reboot, opens it when a name points straight here again, and ends the trust in
# Cloudflare once the clouds are grey.
*/5 * * * * cd $REPO && bash scripts/origin-lock.sh ensure >> /var/log/hydromart-watchdog.log 2>&1

# N13 — TLS expiry. Renewal is automatic, which is exactly why nobody watches it: the
# failure is not a loud renewal error, it is renewal quietly stopping and every browser
# refusing the site three weeks later. Weekly is enough for a 21-day window.
15 5 * * 1 cd $REPO && . ./scripts/load-env.sh && bash scripts/check-tls-expiry.sh >> /var/log/hydromart-ops-checks.log 2>&1

# L1.3 — the rollbacks are RUN, not merely present. check-rollbacks.sh proves the file
# exists; this proves it works, against a throwaway copy of the live database with real
# rows in it. Monday, after the restore drill, on the newest migrations of every service.
30 6 * * 1 cd $REPO && . ./scripts/load-env.sh && bash scripts/rollback-drill.sh >> /var/log/hydromart-ops-checks.log 2>&1

# N14 — container log caps. ops/docker-daemon.json is a file somebody has to copy to the
# host by hand; nothing ever checked that they did, and the default is unbounded.
45 5 * * 1 cd $REPO && . ./scripts/load-env.sh && bash scripts/check-log-retention.sh >> /var/log/hydromart-ops-checks.log 2>&1

# Bind-mounted config a container is not actually running. deploy.sh checks this too, but
# only when a deploy happens: Prometheus sat on a pre-Q-9 ruleset from 5 August through
# many deploys, because converge never touches a container whose definition is unchanged,
# and the alerts it was missing were the two the on-call runbook calls customer-visible.
0 6 * * 1 cd $REPO && . ./scripts/load-env.sh && bash scripts/check-config-drift.sh >> /var/log/hydromart-ops-checks.log 2>&1

# L1.7 — query plans, read on the data volume that actually exists. Scheduled rather than
# left to whoever remembers, because its answer CHANGES on its own: on 2026-08-26 the
# largest table held 136 rows and every plan was a sequential scan over almost nothing. The
# script prints NOT A MEASUREMENT below EVIDENCE_FLOOR, so these weekly runs stay honestly
# useless until real traffic arrives — and then start reporting the plans that matter,
# without anybody having had to diarise it. Read-only: EXPLAIN, never EXPLAIN ANALYZE.
15 6 * * 1 cd $REPO && . ./scripts/load-env.sh && bash scripts/explain-hot-queries.sh >> /var/log/hydromart-ops-checks.log 2>&1

# Old tagged images. Each deploy leaves the previous tag behind and nothing removed it:
# 3315 images / 130 GB on 2026-11-08, root disk at 90%, DiskSpaceLow firing. Daily, keeping
# what was pulled in the last 48 hours: on 22-29 Nov 2026 deploys added ~10 GB a day, more than
# a weekly run keeping a week can hold on this disk. A rollback pulls its images from the registry.
0 4 * * * cd $REPO && bash scripts/docker-gc.sh --old-images >> /var/log/hydromart-ops-checks.log 2>&1

# Login is an SMS one-time code, and the credit that pays for it was watched by nobody: at zero
# nobody signs in on any depot, and the first report would be a customer. Asks Zenziva from
# inside the auth container every six hours; alerts under ZENZIVA_MIN_BALANCE, on a credit that
# is about to expire, and on a balance it cannot read twice in a row.
10 */6 * * * cd $REPO && . ./scripts/load-env.sh && bash scripts/check-zenziva-balance.sh >> /var/log/hydromart-ops-checks.log 2>&1
$END
EOF
}

case "${1:-}" in
  --show)
    block
    exit 0
    ;;
  --remove)
    # `crontab -l` exits non-zero when the user has no crontab at all.
    crontab -l 2>/dev/null | sed "\|^$BEGIN\$|,\|^$END\$|d" | crontab -
    echo "removed the hydromart cron block"
    exit 0
    ;;
  '')
    ;;
  *)
    echo "usage: $0 [--show|--remove]" >&2
    exit 2
    ;;
esac

# Log files must exist and be writable by this user before cron first appends to them —
# a redirect into an unwritable path fails the job silently, which is the failure mode
# this whole script exists to stop.
for f in hydromart-backup hydromart-restore-drill hydromart-watchdog hydromart-ops-checks hydromart-objects hydromart-backup2 hydromart-aiweb-drill hydromart-aiweb-n8n; do
  if [ ! -w "/var/log/$f.log" ]; then
    sudo -n touch "/var/log/$f.log" 2>/dev/null && sudo -n chown "$(id -u):$(id -g)" "/var/log/$f.log" 2>/dev/null || {
      # The AI web's logs (HD-9b's drill, AI-5's n8n check) and the second provider's are newer than
      # the box: without passwordless sudo they do not exist yet, and that must not keep the whole
      # block from installing. Such a job logs under the repo (.deploy/ is this user's) until root
      # creates its file, and the next install moves it back.
      case "$f" in
        hydromart-aiweb-drill | hydromart-aiweb-n8n | hydromart-backup2)
          mkdir -p "$REPO/.deploy" && touch "$REPO/.deploy/$f.log"
          case "$f" in
            hydromart-aiweb-drill) AIWEB_DRILL_LOG_PATH="$REPO/.deploy/$f.log" ;;
            hydromart-aiweb-n8n) AIWEB_N8N_LOG_PATH="$REPO/.deploy/$f.log" ;;
            hydromart-backup2) BACKUP2_LOG_PATH="$REPO/.deploy/$f.log" ;;
          esac
          echo "!! /var/log/$f.log could not be created (no passwordless sudo): that job logs to $REPO/.deploy/$f.log for now." >&2
          echo "   Run once as root:  touch /var/log/$f.log && chown $(id -un) /var/log/$f.log   then: bash scripts/install-host-cron.sh" >&2
          continue
          ;;
      esac
      echo "!! /var/log/$f.log is not writable and passwordless sudo is unavailable." >&2
      echo "   Run once as root:  touch /var/log/$f.log && chown $(id -un) /var/log/$f.log" >&2
      exit 1
    }
  fi
done

# The systemd journal (owner decision 2026-11-29). By default it may grow to 10% of the
# filesystem, and it held 2.4 GB of the disk the database lives on. It is capped at 500 MB with
# the same file that was put on the box that day, so a box that already has it is not restarted.
# Without passwordless sudo it says so and goes on: the cron block matters more than the cap.
JOURNALD_CONF=/etc/systemd/journald.conf.d/hydromart.conf
JOURNALD_WANT='[Journal]
# hydromart (owner decision 2026-11-29): the journal was 2.4 GB on the disk that holds the database.
SystemMaxUse=500M'
if [ "$(cat "$JOURNALD_CONF" 2>/dev/null)" != "$JOURNALD_WANT" ]; then
  if sudo -n mkdir -p "$(dirname "$JOURNALD_CONF")" 2>/dev/null &&
    printf '%s\n' "$JOURNALD_WANT" | sudo -n tee "$JOURNALD_CONF" >/dev/null 2>&1 &&
    sudo -n systemctl restart systemd-journald 2>/dev/null; then
    echo "the systemd journal is capped at 500 MB ($JOURNALD_CONF)"
  else
    echo "!! could not cap the systemd journal (no passwordless sudo?). Run once as root:" >&2
    echo "   mkdir -p $(dirname "$JOURNALD_CONF") && printf '[Journal]\\nSystemMaxUse=500M\\n' > $JOURNALD_CONF && systemctl restart systemd-journald" >&2
  fi
fi

# Retire the hand-written lines this block replaces, not just an older copy of the block.
#
# Measured on the live box 2026-08-17: installing the block left the four pre-marker lines
# standing, so backup, restore-drill and watchdog were each scheduled TWICE — once in the
# correct form and once in the `set -a; . ./.env` form that has been failing since
# 2026-08-11. Two full pg_dumps at 03:00 and two watchdogs every five minutes is a worse
# state than before the fix, and nothing would have said so.
#
# The markers are narrow on purpose: `set -a` is the exact defect being retired, and the
# home-dir BACKUP_DIR is the one override the old backup line carried. Anything else in the
# user's crontab (whatever ops added by hand) is left alone, with one exception.
#
# The exception is docker-gc.sh. The box kept a hand-written `0 4 * * 0 .../docker-gc.sh` line
# beside this block's own 04:00 run. The daemon allows one prune at a time, so on 22 and 29 Nov
# 2026 the block's --old-images run died on "a prune operation is already running", and the
# root disk reached 85% (measured 2026-11-29). The block's line is deleted before this grep
# runs, so any docker-gc.sh line still left is a hand-written duplicate.
legacy='(set -a; *\. *\./\.env|BACKUP_DIR=.*/backups .*scripts/backup-db\.sh|scripts/docker-gc\.sh)'

# `|| true`: with no crontab yet, or one that is only this block, nothing is left for grep to
# select and it exits 1; under pipefail that ended the group before `block`, and `crontab -`
# then installed an empty crontab.
{
  crontab -l 2>/dev/null | sed "\|^$BEGIN\$|,\|^$END\$|d" | grep -Ev "$legacy" || true
  block
} | crontab -

echo "installed:"
crontab -l | sed -n "\|^$BEGIN\$|,\|^$END\$|p"
