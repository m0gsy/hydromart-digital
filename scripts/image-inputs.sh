#!/usr/bin/env bash
# The content hash of everything one service image is built from, so images.yml can tell an image
# whose inputs did not change (it gets the new commit's tag, no build) from one that must be built
# (owner decision 2026-11-29).
#
#   bash scripts/image-inputs.sh <dockerfile> [<value>...]
#
# Prints one sha256. Hashed:
#   - the Dockerfile;
#   - every path its COPY lines take from the build context (the repo root). COPY --from=<stage>
#     reads another stage and is not an input;
#   - the root .dockerignore;
#   - .github/workflows/images.yml, which is how the image is built;
#   - each <value> given, which is the build args.
# Paths are read from git at IMAGE_INPUTS_REV (default HEAD), so this is the committed content, and a git
# object id is already a hash of the content it names. Measured 2026-11-29: an unchanged service
# already rebuilt into identical layers, so reusing it changes what runs by nothing.
#
# It prints nothing and exits non-zero when it cannot be certain: a COPY source that is not in
# the commit, a COPY or ADD form it does not read (a line continuation, JSON form, a glob), a
# bind mount from the context, or a git that cannot answer. The caller then builds. An image is
# reused only when its inputs are known exactly.
set -euo pipefail

[ "$#" -ge 1 ] || {
  echo "usage: image-inputs.sh <dockerfile> [<value>...]" >&2
  exit 2
}
df="$1"
shift
cd "${IMAGE_INPUTS_REPO:-$(dirname "$0")/..}"
REV="${IMAGE_INPUTS_REV:-HEAD}"
die() {
  echo "image-inputs: $*" >&2
  exit 1
}

[ -f "$df" ] || die "no Dockerfile at $df"
# Forms this reader does not parse. Each one could take files from the context that the list
# below would miss, so the answer is "build", never a guess.
if grep -nE '^[[:space:]]*ADD[[:space:]]' "$df" >&2; then die "$df uses ADD"; fi
if grep -nE -- '--mount=[^ ]*type=bind' "$df" >&2; then die "$df bind-mounts from the context"; fi
if grep -nE '^[[:space:]]*COPY[[:space:]].*(\\[[:space:]]*$|[[:space:]]\[|[*?])' "$df" >&2; then
  die "$df has a COPY this reader does not parse (continuation, JSON form or glob)"
fi

sources="$(grep -E '^[[:space:]]*COPY[[:space:]]' "$df" | grep -v -- '--from=' |
  sed -E 's/^[[:space:]]*COPY[[:space:]]+//; s/--[a-z-]+=[^[:space:]]+[[:space:]]+//g' |
  awk '{ for (i = 1; i < NF; i++) print $i }' | sed -E 's#^\./##; s#/+$##' | sort -u)"
[ -n "$sources" ] || die "$df copies nothing from the context, which is not a service image this reads"

manifest="image-inputs v1
dockerfile $df $(git rev-parse --verify --quiet "$REV:$df")" || die "git does not know $df at $REV"
# BuildKit reads <Dockerfile>.dockerignore in place of the root one when it exists.
own_ignore=""
[ -e "$df.dockerignore" ] && own_ignore="$df.dockerignore"
for p in $sources .dockerignore $own_ignore .github/workflows/images.yml; do
  id="$(git rev-parse --verify --quiet "$REV:$p")" || die "$p (from $df) is not in the commit $REV"
  manifest="$manifest
$p $id"
done
for v in "$@"; do
  manifest="$manifest
arg $v"
done
printf '%s\n' "$manifest" | sha256sum | cut -c1-64
