#!/usr/bin/env bash
# Self-check for F-010's box step (service-keys.cjs) and its list (check-service-calls.mjs).
# What the keys do is tested where they are used: packages/platform/src/http/service-identity.spec.ts.
set -uo pipefail
cd "$(dirname "$0")/.." || exit 1
W="$(mktemp -d)"
trap 'rm -rf "$W"' EXIT
fails=0
ok() { echo "  ok   $1"; }
bad() { echo "  FAIL $1"; fails=$((fails + 1)); }

MASTER=master-key-only-the-server-has
make() { node scripts/service-keys.cjs --env "$W/env" --out "$W/$1" >"$W/log" 2>&1; }
of() { sed -n "s/^$2=//p" "$W/$1.env"; }

printf 'INTERNAL_SERVICE_KEY=first\nA=1\nINTERNAL_SERVICE_KEY="%s"\r\n' "$MASTER" >"$W/env"
make a && ok 'it reads .env the way compose does and writes' || bad "it failed: $(cat "$W/log")"
[ "$(ls "$W/a" | wc -l)" = "$(node -p 'Object.keys(require("./infra/service-calls.json")).length')" ] &&
  ok 'one file per service, and nothing half-written beside them' || bad "files: $(ls "$W/a" | tr '\n' ' ')"
grep -rqF "$MASTER" "$W/a" && bad 'the server key is inside a container file' || ok 'the server key is in no file'
grep -qE '[0-9a-f]{32}' "$W/log" && bad 'a key was printed' || ok 'no key is printed'
[ "$(cat "$W"/a/*.env | sed -n 's/^\(SERVICE_KEY_IN\|INTERNAL_SERVICE_KEY\)=//p' | sort | uniq -d | wc -l)" = 0 ] &&
  ok 'no two services share a key' || bad 'two services share a key'
[ -z "$(of a/face SERVICE_KEYS_OUT)" ] && [[ "$(of a/gateway SERVICE_KEYS_OUT)" =~ ^auth=[0-9a-f]{64}$ ]] &&
  ok 'face can call nobody, the gateway only auth' || bad 'face or the gateway can call too much'
if [ "$(uname -o 2>/dev/null)" != Msys ]; then
  [ "$(stat -c %a "$W/a") $(stat -c %a "$W/a/auth.env")" = '700 600' ] && ok 'only the deploy user can read them' || bad 'the files can be read by others'
fi

# F-033: the public half of the login-token key, for every service; the private half for auth-service alone.
PUB="$(of a/order ACCESS_TOKEN_PUBLIC_KEYS)"
[ "$(sed -n 's/^ACCESS_TOKEN_PUBLIC_KEYS=//p' "$W"/a/*.env | sort -u | wc -l)" = 1 ] && [ -n "$PUB" ] &&
  ok 'every service gets the same public key for login tokens' || bad 'the public key differs between services, or is missing'
PUB="$PUB" node -e 'const k = require("node:crypto").createPublicKey({ key: Buffer.from(process.env.PUB, "base64"), format: "der", type: "spki" }); process.exit(k.asymmetricKeyDetails.namedCurve === "prime256v1" ? 0 : 1)' &&
  ok 'it is a public key on the curve the services accept' || bad 'the public key cannot be read'
MASTER="$MASTER" DIR="$W/a" node -e '
  const { accessTokenKey } = require("./scripts/service-keys.cjs"); const fs = require("node:fs");
  const { privateKey } = accessTokenKey(process.env.MASTER);
  const read = (f) => fs.readFileSync(process.env.DIR + "/" + f, "utf8");
  const others = fs.readdirSync(process.env.DIR).filter((f) => f !== "auth.env").map(read).join("\n");
  const { d } = privateKey.export({ format: "jwk" });
  const forms = [d, Buffer.from(d, "base64url").toString("base64"), Buffer.from(d, "base64url").toString("hex"), privateKey.export({ type: "pkcs8", format: "der" }).toString("base64")];
  process.exit(read("auth.env").includes("\nACCESS_TOKEN_SIGNING_KEY=" + forms[3] + "\n") && !forms.some((f) => others.includes(f)) ? 0 : 1)' &&
  ok 'only auth-service gets the key that signs login tokens' || bad 'auth-service has no signing key, or another service has it'

make b && diff -r "$W/a" "$W/b" >/dev/null && ok 'a second run writes the same files' || bad 'a second run changed the keys'
printf 'INTERNAL_SERVICE_KEY=the-next-key-after-a-rotation\nINTERNAL_SERVICE_KEY_PREVIOUS=%s\n' "$MASTER" >"$W/env"
make c
[ "$(of c/order SERVICE_KEY_IN_PREVIOUS)" = "$(of a/order SERVICE_KEY_IN)" ] && [ "$(of c/order SERVICE_KEY_IN)" != "$(of a/order SERVICE_KEY_IN)" ] &&
  ok 'a rotation keeps the old key beside the new one' || bad 'a rotation lost the previous key'
[ "$(of c/order ACCESS_TOKEN_PUBLIC_KEYS | tr ',' '\n' | wc -l)" = 2 ] && [ "$(of c/order ACCESS_TOKEN_PUBLIC_KEYS | cut -d, -f2)" = "$PUB" ] &&
  ok 'and login tokens signed before it stay valid until they expire' || bad 'a rotation would sign everybody out'
printf ' export INTERNAL_SERVICE_KEY=%s\n' "$MASTER" >"$W/env"
make e && diff -r "$W/a" "$W/e" >/dev/null && ok 'an exported line gives the same keys, as in compose' || bad 'an exported line gave other keys'
for v in "$MASTER # the old one" 'half$HOME' "'$MASTER' # quoted"; do
  printf 'INTERNAL_SERVICE_KEY=%s\n' "$v" >"$W/env"
  make f && bad "it accepted a value compose reads differently: $v" || ok "a value compose reads differently is refused: $v"
done
grep -qF "$MASTER" "$W/log" && bad 'the refusal printed the key' || ok 'the refusal does not print the key'
printf 'A=1\n' >"$W/env"
make d && bad 'it accepted an empty key' || ok 'without a key it fails, and the deploy stops'

# deploy.sh: after the roles, before anything is pulled, built or started.
L_ROLES="$(grep -n '^if ! bash scripts/ensure-db-roles.sh; then$' scripts/deploy.sh | cut -d: -f1)"
L_KEYS="$(grep -n '^if ! node scripts/service-keys.cjs; then$' scripts/deploy.sh | cut -d: -f1)"
L_STACK="$(grep -nE '^ +until pull_images |^ +rebuild_or_rollback |^converge$' scripts/deploy.sh | head -1 | cut -d: -f1)"
[ -n "$L_KEYS" ] && [ "$L_ROLES" -lt "$L_KEYS" ] && [ "$L_KEYS" -lt "$L_STACK" ] &&
  ok 'deploy.sh writes the keys before it touches the stack' || bad "deploy.sh order: roles $L_ROLES, keys $L_KEYS, stack $L_STACK"

# The list's own gate can go red.
mkdir -p "$W/r/infra" "$W/r/scripts/scheduler"
AUTH=services/auth-service/src/modules/auth
mapfile -t CALLERS < <(grep -rlE 'auth/internal/|@InternalCallers' services/*/src --include='*.ts')
fresh() { cp --parents "${CALLERS[@]}" "$W/r/"; cp docker-compose.yml docker-compose.prod.yml docker-compose.test.yml "$W/r/"; cp infra/service-calls.json "$W/r/infra/"; cp scripts/scheduler/crontab "$W/r/scripts/scheduler/"; }
red() { # <what> <file> <sed expression>
  fresh
  sed -i "$3" "$W/r/$2"
  cmp -s "$2" "$W/r/$2" && { bad "$1: the mutation changed nothing"; return; }
  node scripts/check-service-calls.mjs "$W/r" >/dev/null 2>&1 && bad "$1 passes" || ok "$1 is refused"
}
fresh
node scripts/check-service-calls.mjs "$W/r" >/dev/null && ok 'the list as it is passes' || bad 'the list as it is fails'
red 'a call that was forgotten' infra/service-calls.json 's/"face", //'
red 'a call nobody makes' infra/service-calls.json 's/"face": \[\]/"face": ["payment"]/'
red 'a gateway that may call everybody' infra/service-calls.json 's/"gateway": \["auth"\]/"gateway": ["auth", "payment"]/'
red 'a new address in compose' docker-compose.prod.yml 's#^      FACE_SERVICE_PORT: 3019#&\n      AUTH_SERVICE_URL: http://auth:3001#'
red 'a new target in the crontab' scripts/scheduler/crontab '$a 0 0 * * * sh /scripts/sweep.sh x/y dashboard:3008'
red 'a service without its file' docker-compose.prod.yml '/service-keys\/order.env/d'
red 'a service given another one’s file' docker-compose.test.yml 's#service-keys/order.env#service-keys/admin.env#'
red 'a service given a second file' docker-compose.prod.yml 's#path: .deploy/service-keys/order.env, required: false }#&, { path: .deploy/service-keys/auth.env, required: false }#'
red 'a route that no longer names its caller' "$AUTH/internal.controller.ts" "/@InternalCallers('hr')/{N;s/'hr')\(\n *@Post('staff\/role')\)/'crm')\1/}"
red 'a new call to a route that does not name it' services/crm-service/src/infrastructure/http/depot-staff.http.adapter.ts "\$a const x = 'auth/internal/staff/role';"
red 'the server key for every service' docker-compose.prod.yml 's/^  NODE_ENV: production$/&\n  INTERNAL_SERVICE_KEY: ${INTERNAL_SERVICE_KEY:?set it}/'
red 'the server key for one service, under another name' docker-compose.prod.yml 's/^      FACE_SERVICE_PORT: 3019$/&\n      FACE_KEY: ${INTERNAL_SERVICE_KEY}/'
red 'the server key passed through from the shell' docker-compose.prod.yml 's/^      FACE_SERVICE_PORT: 3019$/&\n      - INTERNAL_SERVICE_KEY/'
red 'a service given the whole .env' docker-compose.prod.yml 's#env_file: \[{ path: .deploy/service-keys/order.env#env_file: [.env, { path: .deploy/service-keys/order.env#'
red 'the whole .env mounted' docker-compose.prod.yml 's#^      FACE_SERVICE_PORT: 3019$#&\n    volumes:\n      - ./.env:/app/.env:ro#'
red 'the server key in the base file' docker-compose.yml '$a x-any:\n  INTERNAL_SERVICE_KEY: abc'
red 'the server key in the test stack' docker-compose.test.yml '0,/^      SERVICE_NAME: hr$/s//&\n      INTERNAL_SERVICE_KEY: abc/'
red 'a service under another name' docker-compose.prod.yml 's/SERVICE_NAME: hr$/SERVICE_NAME: admin/'

[ "$fails" = 0 ] && echo 'service-keys: all checks passed' || { echo "service-keys: $fails FAILED"; exit 1; }
