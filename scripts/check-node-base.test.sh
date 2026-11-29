#!/usr/bin/env bash
# Self-check for scripts/check-node-base.mjs: the clean tree passes, and each way the shared base
# can go wrong makes the gate fail with the reason. Runs on a copy, so nothing in the repo changes.
set -uo pipefail
cd "$(dirname "$0")/.."
fails=0
tmp="$(mktemp -d)"
trap 'rm -rf "$tmp"' EXIT
mkdir -p "$tmp/docker" "$tmp/.github/workflows"
reset() {
  cp docker/node-base.Dockerfile "$tmp/docker/"
  cp .github/workflows/images.yml "$tmp/.github/workflows/"
  for d in services/*/; do
    [ -f "$d/Dockerfile" ] && mkdir -p "$tmp/$d" && cp "$d/Dockerfile" "$tmp/$d/"
  done
}
expect() { # <name> <expected exit> <text the output must contain>
  out="$(node scripts/check-node-base.mjs "$tmp" 2>&1)"
  rc=$?
  if [ "$rc" = "$2" ] && printf '%s' "$out" | grep -qF -- "$3"; then echo "ok   $1"; else
    echo "FAIL $1: exit $rc, wanted $2 with '$3'"; printf '%s\n' "$out" | head -5
    fails=1
  fi
}

reset
expect "the committed tree passes" 0 "service images use the shared base"

reset
sed -i 's/^ENV NODE_ENV=production/ENV NODE_ENV=development/' "$tmp/services/order-service/Dockerfile"
expect "a block that differs from the canonical file" 1 "services/order-service/Dockerfile: node-base block differs"

reset
sed -i '/^# >>> node-base/d' "$tmp/services/crm-service/Dockerfile"
expect "a Dockerfile with no block" 1 "services/crm-service/Dockerfile: no node-base block"

reset
sed -i '/services\/hr-service\/package.json/d' "$tmp/docker/node-base.Dockerfile"
expect "a service missing from the base's package.json list" 1 "no COPY of hr-service/package.json"

reset
sed -i 's/^FROM node-base AS runtime/FROM node:22.23.4-alpine AS runtime/' "$tmp/services/auth-service/Dockerfile"
expect "a service whose runtime is not on the base" 1 "services/auth-service/Dockerfile: runtime stage is not"

reset
sed -i '/service: gateway,/s/, base: node//' "$tmp/.github/workflows/images.yml"
expect "a matrix entry without base: node" 1 "gateway has no \`base: node\`"

reset
sed -i 's/^  node-base:/  node-base-gone:/' "$tmp/.github/workflows/images.yml"
expect "no node-base job" 1 "no \`node-base\` job"

exit $fails
