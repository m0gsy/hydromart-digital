#!/usr/bin/env bash
# CMP-02 — one answer to "where do the dumps live".
#
# There were two. backup-db.sh writes to /var/backups/hydromart when it can create it and
# falls back to $HOME/backups when it cannot (the deploy user is not root, which is the
# normal case) — so on the production box the dumps land in ~/backups. restore-db.sh had
# `BACKUP_DIR="${BACKUP_DIR:-/var/backups/hydromart}"` hardcoded, looked there every Monday
# at 04:30, found nothing, and failed for a reason that had nothing to do with the backups.
# The nightly job reported OK the same week. Two scripts, two answers, one directory that
# actually holds the files.
#
# This is the READER's answer: the directory that HOLDS dumps, not the first one that is
# writable. backup-offsite.sh already got it right; this is that function, in one place.

# hydromart_backup_dir — echo the directory holding hydromart-*.sql.gz dumps.
# Falls back to the canonical location so an error message on a box with no dumps names
# somewhere real.
hydromart_backup_dir() {
  local d
  for d in /var/backups/hydromart "$HOME/backups"; do
    if [ -d "$d" ] && ls -1 "$d"/hydromart-*.sql.gz >/dev/null 2>&1; then
      echo "$d"
      return 0
    fi
  done
  echo /var/backups/hydromart
}

# F-011: a dump is every customer, employee and payslip in one plain file, and on 2026-12-20 the
# ones on the box were mode 664 in a folder every account could open. The scripts that write one
# set `umask 077`; this closes what older runs left behind.
#
# lock_backup_dir DIR: the folder and the dumps in it become owner-only. Reported, never fatal: a
# backup must not fail over a mode. A symlink is never followed.
lock_backup_dir() {
  local d="$1" f
  chmod 700 "$d" 2>/dev/null || echo "!! could not make $d owner-only (chmod 700)" >&2
  for f in "$d"/*.sql.gz; do
    if [ -f "$f" ] && [ ! -L "$f" ]; then
      chmod 600 "$f" 2>/dev/null || echo "!! could not make $f owner-only (chmod 600)" >&2
    fi
  done
  return 0
}

# HD-9b — the AI web's database: `ai`, in the `db` container of the compose project
# infra/aiweb/docker-compose.yml names. Its dumps sit in the same directory as aiweb-<stamp>.sql.gz,
# a name no hydromart-*.sql.gz glob (the newest dump, the drill, retention) can ever match.
#
# aiweb_db_container — that container's id on this box, running or stopped; nothing when the AI
# web is not here. AIWEB_DB_CONTAINER, when SET (empty included), answers instead: the self-tests.
aiweb_db_container() {
  if [ -n "${AIWEB_DB_CONTAINER+set}" ]; then
    printf '%s' "$AIWEB_DB_CONTAINER"
    return 0
  fi
  local project
  project="$(sed -n 's/^name:[[:space:]]*//p' infra/aiweb/docker-compose.yml 2>/dev/null | tr -d "\"' \r")"
  [ -n "$project" ] || return 0
  docker ps -aq --filter "label=com.docker.compose.project=$project" \
    --filter label=com.docker.compose.service=db 2>/dev/null | head -1 || true
}
