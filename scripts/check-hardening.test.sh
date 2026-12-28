#!/usr/bin/env bash
# The runnable check for scripts/check-hardening.mjs: green on this repo, red on each way out of it.
#
#   bash scripts/check-hardening.test.sh
set -uo pipefail
set +e
cd "$(dirname "$0")/.."
fails=0
ok() { echo "  ok   $1"; }
bad() { echo "  FAIL $1"; fails=$((fails + 1)); }
W="$(mktemp -d)"
trap 'rm -rf "$W"' EXIT

fresh() {
  rm -rf "$W/repo"
  mkdir -p "$W/repo/services/auth-service" "$W/repo/apps/web" "$W/repo/docker"
  cp docker-compose.yml docker-compose.prod.yml "$W/repo/"
  cp services/auth-service/Dockerfile "$W/repo/services/auth-service/"
  cp apps/web/Dockerfile "$W/repo/apps/web/"
  cp docker/*.Dockerfile "$W/repo/docker/"
  cp --parents infra/aiweb/docker-compose.yml infra/aiweb-staging/docker-compose.yml "$W/repo/"
}
# red <label> <text it must say> <file> <sed expression>
red() {
  fresh
  sed -i -E "$4" "$W/repo/$3"
  local out rc
  out="$(node scripts/check-hardening.mjs "$W/repo" 2>&1)"
  rc=$?
  if [ "$rc" = 1 ] && grep -qF "$2" <<<"$out"; then ok "$1"; else bad "$1 (exit $rc): $(head -3 <<<"$out" | tr '\n' ' ')"; fi
}

node scripts/check-hardening.mjs >/dev/null && ok 'this repo passes' || bad 'this repo does not pass'
fresh
node scripts/check-hardening.mjs "$W/repo" >/dev/null && ok 'and so does its copy' || bad 'the untouched copy does not pass'
P=docker-compose.prod.yml
red 'a service that keeps its capabilities' 'auth: must `cap_drop: [ALL]`' $P '0,/  cap_drop: \[ALL\]/s///'
red 'a service with a writable disk' 'order: must be read_only: true' $P 's/^  order:$/  order:\n    read_only: false/'
red 'a service that may gain privileges' 'web: must set security_opt' $P '0,/security_opt:.*/s//security_opt: []/'
red 'cAdvisor privileged again' 'cadvisor: is privileged' $P 's/^    cap_add: \[SYSLOG, SYS_PTRACE\]/&\n    privileged: true/'
red 'a capability nobody reviewed' 'grafana: adds [SYS_ADMIN]' $P 's/^  grafana:$/  grafana:\n    cap_add: [SYS_ADMIN]/'
red 'a new service without the block' 'extra: must `cap_drop: [ALL]`' $P 's/^services:$/services:\n  extra:\n    image: alpine:3.25/'
red 'a tmpfs without a size' 'has no size' $P 's#/run:size=8m#/run#'
red 'an image named by tag alone' 'prometheus: image prom/prometheus:v3.17.0 is not pinned' $P 's#(prom/prometheus:v3.17.0)@sha256:[0-9a-f]+#\1#'
red 'Postgres named by tag alone' 'postgres: image postgres:16-alpine is not pinned' docker-compose.yml 's#(postgres:16-alpine)@sha256:[0-9a-f]+#\1#'
red 'hr without its scanner (F-027)' 'hr: CLAMD_HOST must be' $P 's/^      CLAMD_HOST: clamav$/      CLAMD_HOST: ""/'
red 'the scanner within reach of every service' 'clamav: it answers whoever reaches it' $P 's/^    networks: \[scan\]$/    networks: [default, scan]/'
red 'another service beside the scanner' 'clamav: it answers whoever reaches it' $P 's/^  order:$/  order:\n    networks: [default, scan]/'
red 'the AI database with its capabilities' 'infra/aiweb/docker-compose.yml: db must drop' infra/aiweb/docker-compose.yml '0,/^    cap_drop: \[ALL\]$/s///'
red 'a capability for a staging app' 'staging-aiweb adds [SYS_ADMIN]' infra/aiweb-staging/docker-compose.yml 's/^  staging-aiweb:$/  staging-aiweb:\n    cap_add: [SYS_ADMIN]/'
red 'a Dockerfile on a moving base' 'is not pinned by digest' apps/web/Dockerfile 's#(node:22[^@]*)@sha256:[0-9a-f]+#\1#'

[ "$fails" = 0 ] && echo 'check-hardening: all checks passed' || { echo "check-hardening: $fails FAILED"; exit 1; }
