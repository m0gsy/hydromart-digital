#!/usr/bin/env bash
# The runnable check for DB-1's box step: scripts/ensure-db-roles.sh, the SQL it runs
# (infra/db/service-roles.sql) and the places that have to agree with the two.
#
#   bash scripts/ensure-db-roles.test.sh
#
# 1. The step against a fake docker (needs no Docker): a name that is absent or blank in .env is made, a
#    value is never touched and never printed, psql is handed the NAMES with the SQL on stdin, and every
#    failure ends in exit 1 with one line that carries no value.
# 2. The SQL read as text: each service has its own role and its own database and nothing else, no
#    server-side power, nothing granted to PUBLIC, and the closing guard.
# 3. The wiring: deploy.sh runs the step after the migrations and before it touches the stack, and puts the
#    tree back when the step fails; the test stack's roles, passwords and databases agree with the SQL;
#    production's compose file connects every service and the exporter as its own role, never the superuser.
# 4. The real thing, against a real Postgres (needs docker; without it this says SKIPPED and 1-3 still
#    count): the script runs twice, every role logs in with its password and opens its own database only,
#    a table a later migration makes is covered, drift is put back, and the guard stops a role that gained
#    a power.
set -uo pipefail
# CI runs these as `bash -e file`; the cases below fail on purpose.
set +e
cd "$(dirname "$0")/.."
# The step reads these two; a shell that exports them (on the box, say) must not decide this run.
unset PG_CONTAINER PG_USER

fails=0
ok() { echo "  ok   $1"; }
bad() {
  echo "  FAIL $1"
  fails=$((fails + 1))
}

SERVICES="auth customer product order payment delivery depot loyalty promo referral crm recommendation forecast payout admin hr"
NAMES=()
for s in $SERVICES exporter; do NAMES+=("HD_DB_${s^^}_PASSWORD"); done

W="$(mktemp -d)"
PGC="hd-db1-roles-test-$$"
cleanup() {
  docker rm -fv "$PGC" > /dev/null 2>&1 || true
  rm -rf "$W"
}
trap cleanup EXIT

# ---------------------------------------------------------------- 1. the box step, against a fake docker
echo "ensure-db-roles.sh (fake docker):"
BOX="$W/box"
mkdir -p "$BOX/scripts" "$BOX/infra/db" "$W/bin"
cp scripts/ensure-db-roles.sh scripts/env-set.sh "$BOX/scripts/"
cp infra/db/service-roles.sql "$BOX/infra/db/"
cat > "$W/bin/docker" << 'EOF'
#!/usr/bin/env bash
# Records the argv (all a process list would show) and plays the container: `true` answers, `psql` keeps
# the SQL it is given on stdin and fails when FAKE_PSQL_FAIL is set. For each `-e NAME` it keeps the VALUE
# docker would hand the container, because docker takes that from ITS OWN environment.
printf '%s\n' "$*" >> "$FAKE_LOG"
[ "$1" = exec ] || exit 0
shift
names=()
while [ "$#" -gt 0 ]; do
  case "$1" in
    -i) shift ;;
    -e) names+=("$2"); shift 2 ;;
    *) break ;;
  esac
done
container="$1"
shift
if [ "$container" != "${FAKE_CONTAINER:-hydromart-postgres}" ]; then
  echo "Error response from daemon: No such container: $container" >&2
  exit 1
fi
if [ "$1" = true ]; then
  [ -z "${FAKE_DOWN:-}" ]
  exit
fi
: > "$FAKE_PSQL_ENV"
for n in "${names[@]}"; do printf '%s=%s\n' "$n" "${!n-}" >> "$FAKE_PSQL_ENV"; done
cat > "$FAKE_SQL"
if [ -n "${FAKE_PSQL_FAIL:-}" ]; then
  echo "psql:<stdin>:44: ERROR:  FAKE failure near ${HD_DB_AUTH_PASSWORD:-}" >&2
  echo "LINE 1: ALTER ROLE hd_auth LOGIN PASSWORD '${HD_DB_AUTH_PASSWORD:-}'" >&2
  exit 3
fi
exit 0
EOF
chmod +x "$W/bin/docker"
export FAKE_LOG="$W/log" FAKE_SQL="$W/sql" FAKE_PSQL_ENV="$W/psql-env"

run() { # [VAR=value ...]: the step, in the box, against the fake docker
  : > "$FAKE_LOG"
  rm -f "$FAKE_SQL" "$FAKE_PSQL_ENV"
  (cd "$BOX" && env PATH="$W/bin:$PATH" "$@" bash scripts/ensure-db-roles.sh) > "$W/out" 2>&1
  RC=$?
}
val() { sed -n "s/^$1=//p" "$BOX/.env" | tail -1; }
want() { val "$1" | sed 's/^"\(.*\)"$/\1/'; } # the value as compose reads it
leaks() { # <file...>: succeeds when a value .env holds for one of the 17 names is in one of the files
  local n v f
  for n in "${NAMES[@]}"; do
    v="$(want "$n")"
    [ -n "$v" ] || continue
    for f in "$@"; do grep -qF -- "$v" "$f" && return 0; done
  done
  return 1
}

# Every name absent: all 17 are made, nothing else in .env moves.
printf 'A=1\nPOSTGRES_PASSWORD=fake-superuser-password\n' > "$BOX/.env"
run
made=0
for n in "${NAMES[@]}"; do [[ "$(val "$n")" =~ ^[0-9a-f]{64}$ ]] && made=$((made + 1)); done
[ "$RC" = 0 ] && [ "$made" = 17 ] && grep -qx 'A=1' "$BOX/.env" && grep -qx 'POSTGRES_PASSWORD=fake-superuser-password' "$BOX/.env" &&
  ok "17 names absent from .env: each made (64 hex), the other lines kept" || bad "absent: rc=$RC, made $made of 17: $(cat "$W/out")"
named=1
for n in "${NAMES[@]}"; do grep -qF "$n" "$W/out" || named=0; done
[ "$named" = 1 ] && ! leaks "$W/out" "$FAKE_LOG" &&
  ok "the output names each one it made and shows no value; no docker argv carries one either" || bad "a name is missing from the output, or a value was printed: $(cat "$W/out")"

# psql: superuser over the container's local socket, the SQL on stdin, the passwords by NAME.
sent=1
for n in "${NAMES[@]}"; do grep -qF -- " -e $n " "$FAKE_LOG" || sent=0; done
[ "$sent" = 1 ] && grep -qE -- 'exec -i -e HD_DB_.* hydromart-postgres psql -X -q -v ON_ERROR_STOP=1 -U hydromart -d postgres -f -$' "$FAKE_LOG" &&
  ! grep -qE -- '-e HD_DB_[A-Z]+_PASSWORD=' "$FAKE_LOG" && [ "$(grep -o -- '-e HD_DB_[A-Z]*_PASSWORD' "$FAKE_LOG" | wc -l | tr -d ' ')" = 17 ] &&
  ok "psql runs as the superuser over the local socket and is handed the 17 NAMES (docker -e NAME), never a value" ||
  bad "psql argv: $(grep psql "$FAKE_LOG")"
same=1
for n in "${NAMES[@]}"; do grep -qxF "$n=$(want "$n")" "$FAKE_PSQL_ENV" || same=0; done
[ "$same" = 1 ] && [ "$(wc -l < "$FAKE_PSQL_ENV" | tr -d ' ')" = 17 ] &&
  ok "what docker hands the container for those names is exactly what .env holds" || bad "the container's environment differs from .env: $(cat "$FAKE_PSQL_ENV" | cut -d= -f1 | tr '\n' ' ')"
cmp -s "$FAKE_SQL" infra/db/service-roles.sql &&
  ok "the SQL on psql's stdin is infra/db/service-roles.sql, byte for byte" || bad "psql was given other SQL than the file"

# Present values are never touched; blank ones (empty, or only blanks in quotes) and absent ones are made.
cat > "$BOX/.env" << 'ENV'
A=1
HD_DB_AUTH_PASSWORD=fake-existing-auth-password-0123456789
HD_DB_CUSTOMER_PASSWORD=
HD_DB_PRODUCT_PASSWORD="  "
HD_DB_ORDER_PASSWORD="fake-quoted-order-password-0123456789"
B=2
ENV
run
made=0
for n in "${NAMES[@]}"; do [[ "$(want "$n")" =~ ^[0-9a-f]{64}$ ]] && made=$((made + 1)); done
once=1
for n in "${NAMES[@]}"; do [ "$(grep -c "^$n=" "$BOX/.env")" = 1 ] || once=0; done
[ "$RC" = 0 ] && [ "$made" = 15 ] && [ "$once" = 1 ] && grep -qx 'A=1' "$BOX/.env" && grep -qx 'B=2' "$BOX/.env" &&
  grep -qx 'HD_DB_AUTH_PASSWORD=fake-existing-auth-password-0123456789' "$BOX/.env" &&
  grep -qx 'HD_DB_ORDER_PASSWORD="fake-quoted-order-password-0123456789"' "$BOX/.env" &&
  ok "present values untouched (quoted too); blank, blank-in-quotes and absent made, one line each" ||
  bad "partial .env: rc=$RC, $made of 15 made, once=$once: $(cat "$W/out")"
! grep -q 'HD_DB_AUTH_PASSWORD' "$W/out" && ! grep -q 'HD_DB_ORDER_PASSWORD' "$W/out" && ! leaks "$W/out" "$FAKE_LOG" &&
  grep -qx 'HD_DB_AUTH_PASSWORD=fake-existing-auth-password-0123456789' "$FAKE_PSQL_ENV" &&
  grep -qx 'HD_DB_ORDER_PASSWORD=fake-quoted-order-password-0123456789' "$FAKE_PSQL_ENV" &&
  ok "the roles are set to what .env holds (quotes off, as compose reads it); only the names it made are logged" ||
  bad "the kept values did not reach psql as .env holds them, or a value was printed: $(cat "$W/out")"

# A second run changes nothing: no new value, no new backup, the same environment for psql.
cp "$BOX/.env" "$W/env.after1"
cp "$FAKE_PSQL_ENV" "$W/psql-env.after1"
baks="$(ls -1 "$BOX"/.env.bak-* 2> /dev/null | wc -l | tr -d ' ')"
run
cmp -s "$BOX/.env" "$W/env.after1" && cmp -s "$FAKE_PSQL_ENV" "$W/psql-env.after1" &&
  [ "$(ls -1 "$BOX"/.env.bak-* 2> /dev/null | wc -l | tr -d ' ')" = "$baks" ] && [ "$RC" = 0 ] && ! grep -q 'created' "$W/out" &&
  ok "run twice: .env, its backups and the passwords handed to psql are the same, so no deploy rotates anything" ||
  bad "the second run changed something: rc=$RC, $(cat "$W/out")"

# A psql failure: exit 1, ONE line, and the value its error text carries is masked.
run FAKE_PSQL_FAIL=1
[ "$RC" = 1 ] && [ "$(wc -l < "$W/out" | tr -d ' ')" = 1 ] && grep -q '^ensure-db-roles: infra/db/service-roles.sql failed: ' "$W/out" &&
  grep -q 'ERROR:  FAKE failure near \*\*\*' "$W/out" && ! grep -q 'LINE 1' "$W/out" && ! leaks "$W/out" "$FAKE_LOG" &&
  ok "a failing psql: exit 1, one line with the first error, the statement and the password it carried left out" ||
  bad "psql failure: rc=$RC, output: $(cat "$W/out")"

# The container is not there: exit 1 before psql is ever started.
run FAKE_DOWN=1
[ "$RC" = 1 ] && grep -q 'cannot reach the Postgres container (hydromart-postgres)' "$W/out" && ! grep -q ' psql ' "$FAKE_LOG" &&
  ok "no Postgres container: exit 1, nothing applied, psql never started" || bad "container down: rc=$RC, $(cat "$W/out")"

# A value that cannot sit in a URL (docker-compose.prod.yml puts it in one) is refused before docker is touched, and not printed.
cp "$BOX/.env" "$W/env.good"
sed 's|^HD_DB_AUTH_PASSWORD=.*|HD_DB_AUTH_PASSWORD=fake+not/url=safe|' "$W/env.good" > "$BOX/.env"
run
[ "$RC" = 1 ] && grep -q 'HD_DB_AUTH_PASSWORD in .env is blank or not URL-safe' "$W/out" && ! grep -qF 'fake+not/url=safe' "$W/out" && [ ! -s "$FAKE_LOG" ] &&
  ok "a value a URL cannot carry: exit 1 naming the variable, docker never called, the value never printed" || bad "not URL-safe: rc=$RC, $(cat "$W/out")"
cp "$W/env.good" "$BOX/.env"

# The container and superuser names are the ones migrate-prod.sh reads.
run FAKE_CONTAINER=other-pg PG_CONTAINER=other-pg PG_USER=other-su
[ "$RC" = 0 ] && grep -qE -- ' other-pg psql -X -q -v ON_ERROR_STOP=1 -U other-su -d postgres -f -$' "$FAKE_LOG" &&
  ok "PG_CONTAINER and PG_USER are honoured, as in migrate-prod.sh" || bad "overrides: rc=$RC, $(cat "$W/out")"

# No .env, no SQL file, no openssl: each is exit 1 with a reason, and .env is left as it was.
mv "$BOX/.env" "$W/env.keep"
run
[ "$RC" = 1 ] && grep -q 'no .env in ' "$W/out" && [ ! -s "$FAKE_LOG" ] && ok "no .env: exit 1" || bad "no .env: rc=$RC, $(cat "$W/out")"
mv "$W/env.keep" "$BOX/.env"
mv "$BOX/infra/db/service-roles.sql" "$W/sql.keep"
run
[ "$RC" = 1 ] && grep -q 'infra/db/service-roles.sql is missing' "$W/out" && ok "no SQL file: exit 1" || bad "no SQL file: rc=$RC, $(cat "$W/out")"
mv "$W/sql.keep" "$BOX/infra/db/service-roles.sql"
printf 'A=1\n' > "$BOX/.env"
cp "$BOX/.env" "$W/env.keep"
printf '#!/usr/bin/env bash\nexit 1\n' > "$W/bin/openssl"
chmod +x "$W/bin/openssl"
run
[ "$RC" = 1 ] && grep -q 'openssl failed; nothing written' "$W/out" && cmp -s "$BOX/.env" "$W/env.keep" && [ ! -s "$FAKE_LOG" ] &&
  ok "openssl failing: exit 1, .env untouched, docker never called" || bad "openssl failure: rc=$RC, $(cat "$W/out")"
rm -f "$W/bin/openssl"

# ---------------------------------------------------------------- 2. the SQL, read as text
echo "infra/db/service-roles.sql (read as text):"
SQL=infra/db/service-roles.sql
has() { grep -qxF -- "$1" "$SQL"; }
lineno() { grep -nxF -- "$1" "$SQL" | head -1 | cut -d: -f1; }
code="$(grep -v '^[[:space:]]*--' "$SQL")"
# One database's statements: from its \connect to the next one, or to the closing guard, comments left out.
block() { awk -v db="hydromart_$1" '$0 == "\\connect " db { on = 1; next } /^\\connect |^DO / { on = 0 } on' "$SQL" | grep -v '^[[:space:]]*--'; }

gaps=""
for s in $SERVICES; do
  r="hd_$s"
  d="hydromart_$s"
  has "\\getenv pw_$s HD_DB_${s^^}_PASSWORD" || gaps+=" [$s: \\getenv]"
  has "SELECT 'CREATE ROLE $r' WHERE NOT EXISTS (SELECT FROM pg_roles WHERE rolname = '$r') \\gexec" || gaps+=" [$s: CREATE ROLE]"
  has "ALTER ROLE $r LOGIN NOSUPERUSER NOBYPASSRLS NOCREATEDB NOCREATEROLE NOREPLICATION PASSWORD :'pw_$s';" || gaps+=" [$s: ALTER ROLE]"
  g="$(lineno "GRANT CONNECT, TEMPORARY ON DATABASE $d TO $r;")"
  v="$(lineno "REVOKE ALL ON DATABASE $d FROM PUBLIC;")"
  { [ -n "$g" ] && [ -n "$v" ] && [ "$g" -lt "$v" ]; } || gaps+=" [$s: the database grant must come before PUBLIC loses it]"
  b="$(block "$s")"
  while IFS= read -r stmt; do
    grep -qxF -- "$stmt" <<< "$b" || gaps+=" [$s: $stmt]"
  done << EOF
REVOKE CREATE ON SCHEMA public FROM PUBLIC;
GRANT USAGE ON SCHEMA public TO $r;
GRANT SELECT, INSERT, UPDATE, DELETE ON ALL TABLES IN SCHEMA public TO $r;
GRANT USAGE, SELECT, UPDATE ON ALL SEQUENCES IN SCHEMA public TO $r;
GRANT EXECUTE ON ALL FUNCTIONS IN SCHEMA public TO $r;
ALTER DEFAULT PRIVILEGES FOR ROLE hydromart IN SCHEMA public GRANT SELECT, INSERT, UPDATE, DELETE ON TABLES TO $r;
ALTER DEFAULT PRIVILEGES FOR ROLE hydromart IN SCHEMA public GRANT USAGE, SELECT, UPDATE ON SEQUENCES TO $r;
ALTER DEFAULT PRIVILEGES FOR ROLE hydromart IN SCHEMA public GRANT EXECUTE ON FUNCTIONS TO $r;
SELECT 'REVOKE INSERT, UPDATE, DELETE ON public._prisma_migrations FROM $r' WHERE to_regclass('public._prisma_migrations') IS NOT NULL \\gexec
EOF
  [ "$(grep -o 'hd_[a-z_]*' <<< "$b" | sort -u | tr '\n' ' ')" = "$r " ] || gaps+=" [$s: its block names another role]"
done
[ -z "$gaps" ] && ok "each of the 16 services: its own role and password, CONNECT on its own database before PUBLIC loses it, schema, table, sequence and function grants, default privileges, _prisma_migrations read-only, no other role in its block" ||
  bad "gaps:$gaps"

counts="$(grep -c '^ALTER ROLE hd_' "$SQL") $(grep -c '^\\getenv ' "$SQL") $(grep -c '^\\connect ' "$SQL") $(grep -c ' ON DATABASE ' <<< "$code")"
[ "$counts" = "17 17 16 33" ] &&
  ok "17 roles with a password each, 16 databases entered, 33 database statements (16 grants, 16 revokes, the exporter's CONNECT on postgres): nothing extra" ||
  bad "counts (ALTER ROLE, \\getenv, \\connect, ON DATABASE) are $counts, want 17 17 16 33"

forbidden=""
for pat in '(^|[^O])SUPERUSER' 'TRUNCATE' 'ALL PRIVILEGES' 'GRANT OPTION' 'TO[[:space:]]+PUBLIC' "PASSWORD '" '^GRANT[^;]*[[:space:]]CREATE([[:space:],]|$)' 'REFERENCES' 'TRIGGER'; do
  grep -qiE -- "$pat" <<< "$code" && forbidden+=" [$pat]"
done
[ -z "$forbidden" ] && ok "no SUPERUSER, TRUNCATE, ALL PRIVILEGES, GRANT OPTION, REFERENCES or TRIGGER; nothing granted TO PUBLIC; no CREATE privilege; no password written into the file" ||
  bad "the SQL contains:$forbidden"

[ "$(sed -n '/[^[:space:]]/p' <<< "$code" | head -3)" = "$(printf '%s\n' 'SET log_min_error_statement = panic;' "SET log_statement = 'none';" 'SET log_min_duration_statement = -1;')" ] &&
  ok "it opens by keeping its statements, which carry the passwords, out of the server log: failing or not, whatever the server's logging is set to" ||
  bad "the SQL does not open with the three SETs that keep a password out of the server log"

has 'GRANT pg_monitor TO hd_exporter;' && has 'GRANT CONNECT ON DATABASE postgres TO hd_exporter;' && [ "$(grep -ci 'pg_monitor' <<< "$code")" = 1 ] &&
  ! grep -qiE '^GRANT[[:space:]]+pg_(read|write|execute)' <<< "$code" &&
  ok "the exporter: pg_monitor and CONNECT on postgres, the one database its DSN opens; no file or program role" || bad "the exporter's grants are not exactly pg_monitor + CONNECT on postgres"

last="$(grep -n '^\\connect ' "$SQL" | tail -1 | cut -d: -f1)"
guard="$(grep -n "RAISE EXCEPTION 'DB-1:" "$SQL" | head -1 | cut -d: -f1)"
unchecked=""
for term in rolsuper rolbypassrls rolcreatedb rolcreaterole rolreplication datdba pg_execute_server_program pg_write_server_files pg_read_server_files; do
  grep -qF -- "$term" <<< "$code" || unchecked+=" $term"
done
[ -n "$guard" ] && [ -n "$last" ] && [ "$guard" -gt "$last" ] && [ -z "$unchecked" ] &&
  ok "it ends with the guard: an hd_ role that is a superuser, bypasses RLS, creates databases or roles, replicates, owns a database or can reach the server's files or a program fails the run" ||
  bad "the closing guard is missing or does not look at:$unchecked"

[ "$(sed -n 's/^for s in \(.*\); do$/\1/p' scripts/ensure-db-roles.sh)" = "$SERVICES exporter" ] &&
  ok "the script's 17 names and the SQL's 17 \\getenv lines are the same list" || bad "scripts/ensure-db-roles.sh names other services than the SQL"

ours="$(printf '%s\n' $SERVICES | sort | tr '\n' ' ')"
mig="$(awk '/^for svc in/ { c++ } c == 1 { print } c == 1 && /; do$/ { exit }' scripts/migrate-prod.sh | sed 's/for svc in//; s/; do//; s/\\//g' | tr -s ' \t\n' '\n' | sed '/^$/d' | sort | tr '\n' ' ')"
made="$({ echo auth; sed -n 's/^CREATE DATABASE hydromart_\([a-z]*\);$/\1/p' infra/postgres/init-databases.sql; } | sort | tr '\n' ' ')"
[ "$mig" = "$ours" ] && ok "the 16 services with a role are the 16 migrate-prod.sh migrates (a database with no role, or a role with no database, fails here)" ||
  bad "migrate-prod.sh migrates [$mig], the SQL has roles for [$ours]"
grep -q 'POSTGRES_DB: hydromart_auth' docker-compose.yml && [ "$made" = "$ours" ] &&
  ok "the test stack's postgres creates exactly those 16 databases (init-databases.sql plus POSTGRES_DB), so every \\connect has a database" ||
  bad "the compose postgres creates [$made], the SQL connects to [$ours]"

missing=""
for n in "${NAMES[@]}"; do grep -qxF "# $n=" .env.production.example || missing+=" $n"; done
[ -z "$missing" ] && ok ".env.production.example documents all 17 names" || bad ".env.production.example lacks:$missing"

# ---------------------------------------------------------------- 3. the wiring
echo "deploy.sh, the test stack and production's compose file:"
L_MIG="$(grep -n 'MIGRATE_SKIP_BACKUP=1 bash scripts/migrate-prod.sh' scripts/deploy.sh | head -1 | cut -d: -f1)"
L_KEY="$(grep -n '^if ! bash scripts/ensure-prospect-key.sh; then$' scripts/deploy.sh | head -1 | cut -d: -f1)"
L_ROLES="$(grep -n '^if ! bash scripts/ensure-db-roles.sh; then$' scripts/deploy.sh | head -1 | cut -d: -f1)"
L_STACK="$(grep -nE '^ +until pull_images |^ +rebuild_or_rollback |^converge$' scripts/deploy.sh | head -1 | cut -d: -f1)"
{ [ -n "$L_MIG" ] && [ -n "$L_KEY" ] && [ -n "$L_ROLES" ] && [ -n "$L_STACK" ] && [ "$L_MIG" -lt "$L_KEY" ] && [ "$L_KEY" -lt "$L_ROLES" ] && [ "$L_ROLES" -lt "$L_STACK" ]; } &&
  ok "deploy.sh: the step runs after the migrations and the prospect key, before it pulls, builds or converges anything" ||
  bad "deploy.sh order is wrong (migrate $L_MIG, prospect key $L_KEY, roles $L_ROLES, first pull/build/converge $L_STACK)"

# deploy.sh's own lines for the step, run with the step, log, alert and git replaced.
BLOCK="$(awk '/^if ! bash scripts\/ensure-db-roles\.sh; then$/ { on = 1 } on { print } on && /^fi$/ { exit }' scripts/deploy.sh)"
mkdir -p "$W/dep/scripts"
step() { # <exit status of the roles step>
  printf '#!/usr/bin/env bash\nexit %s\n' "$1" > "$W/dep/scripts/ensure-db-roles.sh"
  : > "$W/dep/git.log"
  : > "$W/dep/alert.log"
  (
    cd "$W/dep" || exit 99
    set -euo pipefail
    log() { echo "[deploy] $*"; }
    alert() { echo "$*" >> alert.log; }
    git() { echo "git $*" >> git.log; }
    PREV_SHA=prev-sha-fake
    NEW_SHA=new-sha-fake
    eval "$BLOCK"
    echo REACHED-THE-NEXT-STEP
  ) > "$W/dep/out" 2>&1
  DRC=$?
}
step 1
[ "$DRC" = 1 ] && grep -qx 'git reset --hard prev-sha-fake' "$W/dep/git.log" && grep -q 'new-sha-fake' "$W/dep/alert.log" && grep -q 'prev-sha-fake' "$W/dep/alert.log" &&
  ! grep -q REACHED-THE-NEXT-STEP "$W/dep/out" &&
  ok "a failing step aborts the deploy: exit 1, the tree reset to PREV_SHA, an alert naming both SHAs, nothing after it runs" ||
  bad "failing step: exit $DRC, git: $(cat "$W/dep/git.log"), alert: $(cat "$W/dep/alert.log"), out: $(cat "$W/dep/out")"
step 0
[ "$DRC" = 0 ] && grep -q REACHED-THE-NEXT-STEP "$W/dep/out" && [ ! -s "$W/dep/git.log" ] && [ ! -s "$W/dep/alert.log" ] &&
  ok "a passing step changes nothing and the deploy goes on" || bad "passing step: exit $DRC, git: $(cat "$W/dep/git.log"), out: $(cat "$W/dep/out")"

# docker-compose.test.yml and docker-compose.load-limits.yml connect each service as hd_<service> with the
# password test/integration/db-roles.mjs gives it; the superuser URL is gone from both.
mismatch=""
for s in $SERVICES; do
  url="${s^^}_DATABASE_URL: postgresql://hd_$s:itest-hd-$s-password@postgres:5432/hydromart_$s\\?schema=public&connection_limit=5"
  grep -qE "^ +$url\$" docker-compose.test.yml || mismatch+=" test:$s"
  grep -qE "^ +$url&pool_timeout=10\$" docker-compose.load-limits.yml || mismatch+=" load:$s"
done
! grep -q 'postgresql://hydromart:' docker-compose.test.yml docker-compose.load-limits.yml && [ -z "$mismatch" ] &&
  ok "docker-compose.test.yml and docker-compose.load-limits.yml: all 16 URLs are hd_<service>:itest-hd-<service>-password, none is the superuser" ||
  bad "a test-stack URL does not match its role:$mismatch"
[ "$(sed -n '/^const ROLES = \[/,/^\];/p' test/integration/db-roles.mjs | sed -n "s/^  '\([a-z]*\)',\$/\1/p" | tr '\n' ' ')" = "$SERVICES exporter " ] &&
  grep -qF 'itest-hd-${role}-password' test/integration/db-roles.mjs && grep -qF 'infra/db/service-roles.sql' test/integration/db-roles.mjs &&
  ok "test/integration/db-roles.mjs makes the same 17 roles, with those passwords, from the same SQL file" || bad "test/integration/db-roles.mjs does not match the SQL and the test compose file"

l1="$(grep -n 'db:migrate failed after retries' .github/workflows/ci.yml | head -1 | cut -d: -f1)"
l2="$(grep -n '^ *node test/integration/db-roles.mjs$' .github/workflows/ci.yml | head -1 | cut -d: -f1)"
l3="$(awk -v from="${l2:-0}" 'NR > from && /config --format json/ { print NR; exit }' .github/workflows/ci.yml)"
m1="$(grep -n 'db:migrate failed after 5 attempts' test/integration/run.mjs | head -1 | cut -d: -f1)"
m2="$(grep -n 'createServiceRoles(COMPOSE)' test/integration/run.mjs | head -1 | cut -d: -f1)"
m3="$(grep -n 'composeConfig().services' test/integration/run.mjs | head -1 | cut -d: -f1)"
{ [ -n "$l1" ] && [ -n "$l2" ] && [ -n "$l3" ] && [ "$l1" -lt "$l2" ] && [ "$l2" -lt "$l3" ] && [ -n "$m1" ] && [ -n "$m2" ] && [ -n "$m3" ] && [ "$m1" -lt "$m2" ] && [ "$m2" -lt "$m3" ]; } &&
  ok "the e2e job (ci.yml) and run.mjs (integration, load, UAT) make the roles after the migrations and before any service is built or started" ||
  bad "the roles are not made between the migrations and the build (ci.yml $l1/$l2/$l3, run.mjs $m1/$m2/$m3)"

# Production connects every service as hd_<service> and the exporter as hd_exporter, each with the password
# ensure-db-roles.sh keeps in .env, and the superuser URL is gone. A deploy runs the PREVIOUS release's deploy.sh;
# from part A on, that one makes the roles and the passwords before any container starts. The `:?` makes compose
# refuse to start a service whose password line is missing instead of starting it with an empty one.
mismatch=""
for s in $SERVICES; do
  grep -qF "${s^^}_DATABASE_URL: postgresql://hd_$s:\${HD_DB_${s^^}_PASSWORD:?run scripts/ensure-db-roles.sh}@postgres:5432/hydromart_$s?" docker-compose.prod.yml ||
    mismatch+=" $s"
done
grep -qF 'DATA_SOURCE_NAME: postgresql://hd_exporter:${HD_DB_EXPORTER_PASSWORD:?run scripts/ensure-db-roles.sh}@postgres:5432/postgres?' docker-compose.prod.yml ||
  mismatch+=" exporter"
! grep -q 'postgresql://hydromart:' docker-compose.prod.yml && [ -z "$mismatch" ] &&
  ok "docker-compose.prod.yml connects all 16 services and the exporter as their own roles, with the passwords ensure-db-roles.sh keeps in .env, and none as the superuser" ||
  bad "a production URL does not use its role:$mismatch"

# ---------------------------------------------------------------- 4. the real thing, against a real Postgres
echo "ensure-db-roles.sh (real Postgres):"
if ! docker info > /dev/null 2>&1; then
  echo "  SKIPPED: docker is not available, so the real-Postgres cases did not run. Run this where it is."
  [ "$fails" -eq 0 ] && echo "ensure-db-roles: all checks that could run passed" && exit 0
  echo "ensure-db-roles: $fails check(s) failed" >&2
  exit 1
fi
export MSYS_NO_PATHCONV=1
IMAGE="${PG_IMAGE:-postgres:16-alpine}"
docker run -d --name "$PGC" -e POSTGRES_USER=hydromart -e POSTGRES_PASSWORD=fake-superuser-password -e POSTGRES_DB=hydromart_auth "$IMAGE" > /dev/null ||
  { bad "could not start $IMAGE"; exit 1; }
up=0
for _ in $(seq 1 60); do
  # TCP, not the socket: the image's init server answers the socket and then goes away (see ci.yml).
  docker exec "$PGC" psql -tAX -h 127.0.0.1 -U hydromart -d postgres -c 'SELECT 1' > /dev/null 2>&1 && { up=1; break; }
  sleep 1
done
[ "$up" = 1 ] || { bad "$IMAGE never answered on TCP"; exit 1; }
su() { # <database> <sql>: as the superuser over the container's socket, the way the deploy reaches it
  printf '%s\n' "$2" | docker exec -i "$PGC" psql -qX -tA -v ON_ERROR_STOP=1 -U hydromart -d "$1" 2>&1
}
# The databases the way the compose postgres makes them, then what the migrations leave in each: a table
# with a serial column (so a sequence), and _prisma_migrations.
docker exec -i "$PGC" psql -qX -v ON_ERROR_STOP=1 -U hydromart -d postgres < infra/postgres/init-databases.sql > "$W/init-out" 2>&1 ||
  { bad "infra/postgres/init-databases.sql did not apply: $(head -3 "$W/init-out")"; exit 1; }
{
  for s in $SERVICES; do
    echo "\\connect hydromart_$s"
    echo 'CREATE TABLE _prisma_migrations (id text PRIMARY KEY, migration_name text);'
    echo 'CREATE TABLE things (id serial PRIMARY KEY, v text);'
    echo "INSERT INTO things (v) VALUES ('seed');"
  done
} | docker exec -i "$PGC" psql -qX -v ON_ERROR_STOP=1 -U hydromart -d postgres > "$W/seed-out" 2>&1 ||
  { bad "could not seed the 16 databases: $(head -3 "$W/seed-out")"; exit 1; }

REAL="$W/real"
mkdir -p "$REAL/scripts" "$REAL/infra/db"
cp scripts/ensure-db-roles.sh scripts/env-set.sh "$REAL/scripts/"
cp infra/db/service-roles.sql "$REAL/infra/db/"
printf 'POSTGRES_PASSWORD=fake-superuser-password\n' > "$REAL/.env"
real_run() { (cd "$REAL" && PG_CONTAINER="$PGC" bash scripts/ensure-db-roles.sh) > "$W/real-out" 2>&1; RC=$?; }
IP="$(docker inspect -f '{{range .NetworkSettings.Networks}}{{.IPAddress}}{{end}}' "$PGC" 2> /dev/null)"
[ -n "$IP" ] || { bad "could not read the container's address, so no role can be tried over TCP"; exit 1; }
as_role() { # <service|exporter> <database> <sql> [password]: as hd_<name>, from the container's own address
  # (127.0.0.1 is `trust` in the image, so a password is only asked for from there); the password by NAME
  local pw="${4:-$(sed -n "s/^HD_DB_${1^^}_PASSWORD=//p" "$REAL/.env" | tail -1)}"
  printf '%s\n' "$3" | PGPASSWORD="$pw" docker exec -i -e PGPASSWORD "$PGC" psql -qX -tA -v ON_ERROR_STOP=1 -h "$IP" -U "hd_$1" -d "$2" 2>&1
}
deny() { # <what> <message psql must show> <output>
  grep -qF -- "$2" <<< "$3" && ok "$1" || bad "$1: wanted '$2', got: $3"
}

real_run
[ "$RC" = 0 ] && ok "the script runs on a fresh cluster: 17 passwords made, 17 roles set" || bad "first run: rc=$RC, $(cat "$W/real-out")"

out="$(as_role auth hydromart_auth "SELECT current_user, (SELECT rolsuper FROM pg_roles WHERE rolname = current_user)")"
[ "$out" = 'hd_auth|f' ] && ok "hd_auth logs in over TCP with the password .env holds, and is no superuser" || bad "login as hd_auth: $out"
out="$(as_role auth hydromart_auth "INSERT INTO things (v) VALUES ('mine'); UPDATE things SET v = 'mine2' WHERE v = 'mine'; DELETE FROM things WHERE v = 'mine2'; SELECT count(*) FROM things; CREATE TEMP TABLE probe (a int); SELECT 'temp-ok'")"
[ "$out" = "$(printf '1\ntemp-ok')" ] && ok "in its own database it reads, inserts (a sequence), updates and deletes rows and uses a temporary table" || bad "own database: $out"
out="$(as_role auth hydromart_auth "SELECT count(*) FROM _prisma_migrations")"
[ "$out" = 0 ] && ok "_prisma_migrations can be read" || bad "reading _prisma_migrations: $out"
deny "_prisma_migrations cannot be written" 'permission denied for table _prisma_migrations' "$(as_role auth hydromart_auth "UPDATE _prisma_migrations SET migration_name = 'x'")"
deny "another service's database is closed: hd_auth cannot open hydromart_order" 'permission denied for database "hydromart_order"' "$(as_role auth hydromart_order 'SELECT 1')"
deny "...and hd_order cannot open hydromart_auth" 'permission denied for database "hydromart_auth"' "$(as_role order hydromart_auth 'SELECT 1')"
deny "no DDL: CREATE TABLE is refused" 'permission denied for schema public' "$(as_role auth hydromart_auth 'CREATE TABLE evil (a int)')"
deny "no TRUNCATE" 'permission denied for table things' "$(as_role auth hydromart_auth 'TRUNCATE things')"
deny "no COPY ... PROGRAM" 'permission denied' "$(as_role auth hydromart_auth "COPY (SELECT 1) TO PROGRAM 'true'")"
deny "a wrong password is refused" 'password authentication failed' "$(as_role auth hydromart_auth 'SELECT 1' fake-wrong-password)"

out="$(as_role exporter postgres "SELECT (SELECT count(*) FROM pg_stat_database) >= 16, pg_database_size('hydromart_auth') > 0, (SELECT count(*) FROM pg_stat_activity) > 0, (SELECT count(*) FROM pg_settings WHERE name = 'max_connections') = 1")"
[ "$out" = 't|t|t|t' ] && ok "hd_exporter reads the server's statistics, every database's size and the settings from the postgres database" || bad "the exporter's reads: $out"
deny "...and has no door into a service database" 'permission denied for database "hydromart_auth"' "$(as_role exporter hydromart_auth 'SELECT 1')"

su hydromart_auth 'CREATE TABLE later (id serial PRIMARY KEY, v text)' > /dev/null
out="$(as_role auth hydromart_auth "INSERT INTO later (v) VALUES ('ok'); SELECT count(*) FROM later")"
[ "$out" = 1 ] && ok "a table (and its sequence) a later migration creates is covered at once, with no second run" || bad "table created after the run: $out"
[ "$(su hydromart_order 'SELECT count(*) FROM things')" = 1 ] && ok "the superuser, which migrates and backs up, still reads every database" || bad "the superuser lost a database"

cp "$REAL/.env" "$W/real-env.1"
real_run
out="$(as_role auth hydromart_auth 'SELECT 1')"
[ "$RC" = 0 ] && cmp -s "$REAL/.env" "$W/real-env.1" && [ "$out" = 1 ] &&
  ok "a second run: exit 0, .env unchanged, the same password still opens the role" || bad "second run: rc=$RC, login: $out, $(cat "$W/real-out")"

su postgres 'ALTER ROLE hd_auth SUPERUSER BYPASSRLS CREATEDB' > /dev/null
su postgres 'GRANT ALL ON DATABASE hydromart_order TO PUBLIC' > /dev/null
real_run
[ "$RC" = 0 ] && [ "$(su postgres "SELECT rolsuper, rolbypassrls, rolcreatedb FROM pg_roles WHERE rolname = 'hd_auth'")" = 'f|f|f' ] &&
  ok "an attribute that drifted (superuser, bypassrls, createdb) is put back by the next run" || bad "drifted attributes: rc=$RC, $(su postgres "SELECT rolsuper, rolbypassrls, rolcreatedb FROM pg_roles WHERE rolname = 'hd_auth'")"
deny "...and so is a PUBLIC grant that crept back onto a database" 'permission denied for database "hydromart_order"' "$(as_role auth hydromart_order 'SELECT 1')"

su postgres 'GRANT pg_execute_server_program TO hd_hr' > /dev/null
real_run
[ "$RC" = 1 ] && [ "$(wc -l < "$W/real-out" | tr -d ' ')" = 1 ] && grep -q 'more power than a service gets: hd_hr' "$W/real-out" &&
  ok "a role that gained a server-side power fails the run (and so the deploy) with one line naming it" || bad "the guard: rc=$RC, $(cat "$W/real-out")"
su postgres 'REVOKE pg_execute_server_program FROM hd_hr' > /dev/null
real_run
[ "$RC" = 0 ] && ok "...and the next run passes once the power is gone" || bad "after revoking: rc=$RC, $(cat "$W/real-out")"

if [ "$fails" -gt 0 ]; then
  echo "ensure-db-roles: $fails check(s) failed" >&2
  exit 1
fi
echo "ensure-db-roles: all checks passed"
