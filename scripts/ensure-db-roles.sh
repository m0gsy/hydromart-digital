#!/usr/bin/env bash
# DB-1: one login role per service, and one for the Postgres exporter, made on the box on every deploy.
# Every service used to connect as `hydromart`, the superuser, so one compromised service could read
# and write every database and run superuser-only statements (COPY ... PROGRAM). Now each gets
# hd_<service>, with row privileges on its own database only (infra/db/service-roles.sql).
#
#   1. Each of the 17 HD_DB_<SERVICE>_PASSWORD names that is absent or blank in the live .env is created:
#      64 hex from `openssl rand -hex 32`, through env-set.sh (backup first, upsert, never prints a
#      value). A non-blank value is NEVER touched, and the roles are then set to exactly what .env holds,
#      which is what the compose files will read.
#   2. infra/db/service-roles.sql runs as the superuser over the container's local socket. The passwords
#      reach psql as environment variable NAMES on `docker exec -e NAME`: docker takes each value from
#      this script's own environment, so it is on no command line and in no `ps`, and the SQL reads them
#      with \getenv. Idempotent: every deploy puts back a role attribute, a grant or a password that drifted.
#
# Called by deploy.sh after its migration block (a table that block just made is covered at once) and
# before its first compose call. PR-A of two: nothing connects as these roles yet. A deploy runs the
# PREVIOUS release's deploy.sh (see its ONE-RELEASE LAG note), so the first deploy to run this is the one
# after the release that ships it, and docker-compose.prod.yml switches over only after that.
# deploy.sh calls this file by path, and so does the release before the next one: never delete or rename
# it, neutralise it (exit 0) if the roles are ever withdrawn.
#
# Prints names and counts, never a value. Env: PG_CONTAINER, PG_USER (as migrate-prod.sh reads them).
# Exit: 0 roles in place, 1 no .env / no container / a password that cannot go in a URL / psql failed.
set -uo pipefail

HERE="$(cd "$(dirname "$0")" && pwd)"
cd "$HERE/.." || exit 1

PG="${PG_CONTAINER:-hydromart-postgres}"
PG_USER="${PG_USER:-hydromart}"
SQL=infra/db/service-roles.sql

# The 16 services that own a database (migrate-prod.sh's list), then the Postgres exporter.
NAMES=()
for s in auth customer product order payment delivery depot loyalty promo referral crm recommendation forecast payout admin hr exporter; do
  NAMES+=("HD_DB_${s^^}_PASSWORD")
done

fail() {
  echo "ensure-db-roles: $1" >&2
  exit 1
}

[ -f .env ] || fail "no .env in $PWD"
[ -f "$SQL" ] || fail "$SQL is missing"

# As compose reads it: last line wins, no CR, one layer of quotes off.
value() {
  local v
  v="$(tr -d '\r' < .env | sed -n "s/^$1=//p" | tail -1)"
  case "$v" in
    \"*\") v="${v#\"}" && v="${v%\"}" ;;
    \'*\') v="${v#\'}" && v="${v%\'}" ;;
  esac
  printf '%s' "$v"
}

# Absent, blank, or only whitespace in quotes: made here. Anything else is left exactly as it is.
BLOCK=''
MADE=''
for n in "${NAMES[@]}"; do
  v="$(value "$n")"
  [ -z "${v//[[:space:]]/}" ] || continue
  new="$(openssl rand -hex 32)" || fail "openssl failed; nothing written"
  BLOCK+="$n=$new"$'\n'
  MADE+=" $n"
done
if [ -n "$BLOCK" ]; then
  ENV_SET_BLOCK="$BLOCK" bash "$HERE/env-set.sh" > /dev/null || fail "could not write${MADE} to .env"
  echo "ensure-db-roles: absent or blank in .env, created (64 hex, values not shown):$MADE"
fi
unset BLOCK new v

# What psql will read is what .env holds now. The value goes into a URL in docker-compose.prod.yml, so
# anything a URL would need escaped is refused here rather than failing as a login at the next release.
ENV_ARGS=()
for n in "${NAMES[@]}"; do
  v="$(value "$n")"
  case "$v" in
    '' | *[!A-Za-z0-9._~-]*) fail "$n in .env is blank or not URL-safe (A-Z a-z 0-9 . _ ~ -); blank it and the deploy makes one" ;;
  esac
  export "$n=$v"
  ENV_ARGS+=(-e "$n")
done
unset v

docker exec "$PG" true > /dev/null 2>&1 || fail "cannot reach the Postgres container ($PG); nothing applied"

if ! out="$(docker exec -i "${ENV_ARGS[@]}" "$PG" psql -X -q -v ON_ERROR_STOP=1 -U "$PG_USER" -d postgres -f - < "$SQL" 2>&1)"; then
  # The first error line only (or, with none, the first line docker printed): psql then prints the
  # statement it choked on, and that one can hold a password. Any value left in the line is masked,
  # and only then is the line cut, so a value is never cut in half and left behind.
  why="$(printf '%s\n' "$out" | grep -m1 -iE 'error|fatal' || printf '%s\n' "$out" | head -1)"
  for n in "${NAMES[@]}"; do why="${why//"${!n}"/***}"; done
  why="${why:0:200}"
  fail "$SQL failed: ${why:-no output from docker}"
fi
echo "ensure-db-roles: the 16 service roles and the exporter's are set from .env (values not shown)"
