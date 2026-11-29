#!/usr/bin/env bash
# Self-check for scripts/image-inputs.sh, the hash images.yml uses to decide that an image does not
# need building. Wrong in one direction it rebuilds for nothing, which costs CI time. Wrong in the
# other it deploys yesterday's code under today's tag, and nothing would say so. So the second
# direction is what most of this proves.
set -uo pipefail
cd "$(dirname "$0")/.."
fails=0
check() {
  if [ "$2" = "$3" ]; then echo "ok   $1"; else
    echo "FAIL $1: expected '$2', got '$3'"
    fails=1
  fi
}
H="$PWD/scripts/image-inputs.sh"

tmp="$(mktemp -d)"
r="$tmp/repo"
mkdir -p "$r/svc/src" "$r/lib" "$r/.github/workflows"
cat > "$r/svc/Dockerfile" <<'EOF'
FROM node:22-alpine AS builder
COPY package.json package-lock.json ./
COPY --chown=app:app lib ./lib
COPY ./svc/src/ ./svc/src
RUN echo build
FROM node:22-alpine AS runtime
COPY --from=builder /app/dist ./dist
EOF
echo '{}' > "$r/package.json"
echo '{}' > "$r/package-lock.json"
echo 'a' > "$r/lib/a.txt"
echo 'x' > "$r/svc/src/x.js"
echo 'unrelated' > "$r/README.md"
echo 'node_modules' > "$r/.dockerignore"
echo 'name: Images' > "$r/.github/workflows/images.yml"
commit() { git -C "$r" -c core.autocrlf=false add -A >/dev/null && git -C "$r" -c core.autocrlf=false -c user.name=t -c user.email=t@example.invalid commit -qm "$1" >/dev/null; }
git -C "$r" init -q
commit one
hash() { IMAGE_INPUTS_REPO="$r" bash "$H" svc/Dockerfile "$@" 2>/dev/null; }

h1="$(hash 'A=1')"
check "prints one sha256 for a Dockerfile it can read" yes "$(printf '%s\n' "$h1" | grep -qxE '[0-9a-f]{64}' && echo yes)"
check "the same commit gives the same hash" "$h1" "$(hash 'A=1')"
check "COPY --from=<stage> is not an input (its path is in no commit, and the hash still came out)" yes "$([ -n "$h1" ] && echo yes)"

echo 'changed' > "$r/README.md"
commit readme
check "a file no COPY takes does not change the hash" "$h1" "$(hash 'A=1')"

for f in svc/src/x.js lib/a.txt package-lock.json package.json .dockerignore .github/workflows/images.yml svc/Dockerfile; do
  before="$(hash 'A=1')"
  echo "# $f $RANDOM" >> "$r/$f"
  commit "$f"
  after="$(hash 'A=1')"
  [ -n "$after" ] && [ "$after" != "$before" ] && check "a change in $f changes the hash" changed changed ||
    check "a change in $f changes the hash" changed "before=$before after=$after"
done
check "a build arg is an input" different "$([ "$(hash 'A=1')" != "$(hash 'A=2')" ] && echo different)"
touch "$r/svc/Dockerfile.dockerignore"
commit own-ignore
before="$(hash 'A=1')"
echo 'dist' >> "$r/svc/Dockerfile.dockerignore"
commit own-ignore-2
check "the Dockerfile's own .dockerignore is an input when it exists" different "$([ "$(hash 'A=1')" != "$before" ] && echo different)"

# When it cannot be certain it prints nothing and fails, so images.yml builds instead.
uncertain() { # <name> <line to append to the Dockerfile>
  cp "$r/svc/Dockerfile" "$tmp/keep"
  printf '%s\n' "$2" >> "$r/svc/Dockerfile"
  commit "$1"
  out="$(IMAGE_INPUTS_REPO="$r" bash "$H" svc/Dockerfile 2>/dev/null)"
  rc=$?
  check "$1: no hash, non-zero exit" "1 " "$rc $out"
  cp "$tmp/keep" "$r/svc/Dockerfile"
  commit "undo $1"
}
uncertain "a COPY source missing from the commit" 'COPY not-there ./x'
uncertain "a glob" 'COPY lib/*.txt ./'
uncertain "JSON form" 'COPY ["lib", "./lib2"]'
uncertain "a line continuation" 'COPY lib \'
uncertain "ADD" 'ADD lib ./lib3'
uncertain "a bind mount from the context" 'RUN --mount=type=bind,source=lib,target=/l true'
check "uncommitted work is not what it hashes (it reads the commit)" "$(hash 'A=1')" "$(echo dirty >> "$r/lib/a.txt"; hash 'A=1')"

# The real thing: every Dockerfile images.yml publishes must be readable, or that service would
# silently always build.
n=0
for df in $(sed -n 's/.*dockerfile: *\([^ ,}]*\).*/\1/p' .github/workflows/images.yml); do
  n=$((n + 1))
  out="$(bash "$H" "$df" 2>&1)" || {
    check "$df is readable by image-inputs.sh" ok "$out"
    continue
  }
done
check "every Dockerfile images.yml publishes hashes ($n of them)" yes "$([ "$n" -ge 19 ] && echo yes)"

rm -rf "$tmp"
exit "$fails"
