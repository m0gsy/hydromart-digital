#!/usr/bin/env bash
# Full backup of the bundled Postgres (ALL Hydromart service databases + roles),
# gzipped and timestamped, with retention. Scheduled by `bash scripts/install-host-cron.sh`
# (Q-10) — the schedule lives there, not in this comment, because a comment has never
# once run at 03:00.
#
# Restore (whole cluster) from a dump:
#   gunzip -c hydromart-YYYYMMDD-HHMMSS.sql.gz | docker exec -i hydromart-postgres psql -U hydromart
#
# Env overrides: PG_CONTAINER, PG_USER, BACKUP_DIR, BACKUP_KEEP.
# ponytail: pg_dumpall over the whole cluster (one file restores everything) —
# switch to per-db pg_dump only if a single DB ever needs isolated restore.
set -euo pipefail

# Cron runs this with an absolute path from an arbitrary cwd; the compose helpers below
# resolve their config relative to the repo root.
cd "$(dirname "$0")/.."
. scripts/lib/deploy-common.sh
. scripts/lib/backup-report.sh
# shellcheck source=scripts/lib/backup-dir.sh
. scripts/lib/backup-dir.sh
# F-011: only this account may read what this script writes.
umask 077

# H-37: whatever happens from here on gets recorded in admin-service, so /hq/retention
# stops being a card that can only say NONE. The trap covers every failure path — a dump
# that never ran is exactly the case the console must not keep reporting as fine.
PART=''
trap 'rc=$?; [ -n "$PART" ] && rm -f "$PART"; [ "$rc" -ne 0 ] && report_backup_run BACKUP FAILED "backup-db.sh exited $rc — see the backup log"; exit $rc' EXIT

CONTAINER="${PG_CONTAINER:-hydromart-postgres}"
PG_USER="${PG_USER:-hydromart}"
# 56 dumps = 14 days at four a day (03, 09, 15 and 21 hours; it was 14 nights at one a day).
KEEP="${BACKUP_KEEP:-56}"

# /var/backups needs root, and this runs as the deploy user — the old default made the
# script fail exactly when it mattered (before a migration). Try the system location,
# fall back to the user's home rather than aborting. An explicit BACKUP_DIR always wins.
default_backup_dir() {
  if mkdir -p /var/backups/hydromart 2>/dev/null && [ -w /var/backups/hydromart ]; then
    echo /var/backups/hydromart
  else
    echo "$HOME/backups"
  fi
}
BACKUP_DIR="${BACKUP_DIR:-$(default_backup_dir)}"

mkdir -p "$BACKUP_DIR"
STAMP="$(date +%Y%m%d-%H%M%S)"
FILE="$BACKUP_DIR/hydromart-$STAMP.sql.gz"

# Stream the dump straight through gzip so nothing large lands uncompressed.
# It is written under a part name and renamed, so a dump that is cut short (a full disk, a killed
# run) never wears the final name that backup-offsite.sh and the restore drills glob for.
PART="$BACKUP_DIR/.hydromart-$STAMP.sql.gz.part"
docker exec "$CONTAINER" pg_dumpall -U "$PG_USER" | gzip > "$PART"

# Fail loudly if the dump is suspiciously tiny (container down / auth failed).
SIZE=$(wc -c < "$PART")
if [ "$SIZE" -lt 1000 ]; then
  echo "ERROR: backup $FILE is only ${SIZE}B — dump likely failed" >&2
  exit 1
fi
gzip -t "$PART" || { echo "ERROR: backup $FILE is not valid gzip — dump cut short" >&2; exit 1; }
mv -f "$PART" "$FILE"
PART=''
HUMAN_SIZE="$(du -h "$FILE" | cut -f1)"
echo "backup OK: $FILE ($HUMAN_SIZE)"
report_backup_run BACKUP OK "$HUMAN_SIZE, $(basename "$FILE")"

# The dump stays HERE, plaintext, for the restore drills. It leaves the box one way only:
# scripts/backup-offsite.sh (cron, 03:20), which encrypts it to the owner's public certificate
# (D8), sends it and reads it back. This script used to upload the dump itself, in the clear,
# whenever BACKUP_S3_BUCKET was set, and never read it back; D8 removed that path rather than
# encrypt it a second time here. BACKUP_S3_BUCKET is no longer read: BACKUP_OFFSITE_DEST is.

# Local retention: keep the newest $KEEP, delete older. Offsite retention is
# backup-offsite.sh's (s3-prune.mjs); it also removes the encrypted twin (<dump>.enc) it made
# beside each dump once that dump is gone from here.
ls -1t "$BACKUP_DIR"/hydromart-*.sql.gz 2>/dev/null | tail -n +"$((KEEP + 1))" | xargs -r rm -f
lock_backup_dir "$BACKUP_DIR"

# F-011: the fallback folder is outside that retention once dumps land in the system one, so the 14
# dumps written there in August 2026 were still there in December. With a good dump just written
# elsewhere, what is left in it expires at the same 14 days (owner approved, 2026-12-28).
if [ "$BACKUP_DIR" != "$HOME/backups" ] && [ -d "$HOME/backups" ]; then
  find "$HOME/backups" -maxdepth 1 -type f -name 'hydromart-*.sql.gz' -mtime +14 -print -delete |
    sed 's/^/expired leftover: /' || true
  lock_backup_dir "$HOME/backups"
fi
