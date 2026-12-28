#!/usr/bin/env bash
# Who built this image? (audit F-012)
#
# A tag in the registry can be moved by anybody who can write to the registry, and the box used to
# run whatever the tag named. The Images workflow now signs each image it builds, by digest, and the
# deploy starts nothing that workflow did not sign. The signature is keyless: GitHub vouches for the
# workflow itself, so there is no signing key to keep or to lose.
#
#   image-signature.sh sign    <repo@sha256:...>...   in images.yml, straight after the build
#   image-signature.sh verify  <repo@sha256:...>...   in images.yml, before an older image is reused
#   image-signature.sh release <commit>               on the box, after the pull and before the start
#
# Ceiling: this proves our workflow built the image on main, not that it built it for THIS commit (an
# unchanged image is reused, so its signature is older). Somebody who can write to the registry could
# still put back an older image of ours.
set -euo pipefail
cd "$(dirname "$0")/.."

# v3.1.7, by digest: the tool that decides what may run is not taken on trust from a tag.
COSIGN=ghcr.io/sigstore/cosign/cosign@sha256:14c59b6bf8c81a92558aef3628978860e0ca4997797cff8d1bb363d61266134d
ISSUER=https://token.actions.githubusercontent.com
PRODUCTION=m0gsy/hydromart-digital/.github/workflows/images.yml@refs/heads/main
# Signatures already checked. A digest names the bytes, so the answer never changes, and a rollback at
# a bad moment does not have to wait for somebody else's servers.
CHECKED="${CHECKED_IMAGES:-.deploy/signed-images}"

cosign() {
  local args=(--rm --read-only --cap-drop ALL --security-opt no-new-privileges --tmpfs /tmp
    --user "$(id -u):$(id -g)" -e HOME=/tmp -e TUF_ROOT=/tmp/sigstore
    -e ACTIONS_ID_TOKEN_REQUEST_URL -e ACTIONS_ID_TOKEN_REQUEST_TOKEN)
  local login="${DOCKER_CONFIG:-$HOME/.docker}/config.json"
  if [ -r "$login" ]; then args+=(-v "$login:/login/config.json:ro" -e DOCKER_CONFIG=/login); fi
  docker run "${args[@]}" "$COSIGN" "$@"
}

# The transparency log and the registry are on the internet, and one lost request is not an answer.
patiently() {
  local try
  for try in 1 2 3; do
    if "$@"; then return 0; fi
    if [ "$try" -lt 3 ]; then sleep "${SIGNATURE_RETRY_SECONDS:-10}"; fi
  done
  return 1
}

verify_as() {
  local who="$1"
  shift
  cosign verify --certificate-oidc-issuer "$ISSUER" \
    --certificate-identity "https://github.com/$who" "$@" >/dev/null
}

release() {
  local commit="$1" image digests ref fresh=() count=0
  . scripts/lib/deploy-common.sh
  if ! registry_mode; then
    echo "[signature] images are built on this box; there is no registry to check"
    return 0
  fi
  export IMAGE_TAG="$commit"
  while read -r image; do
    case "$image" in "$IMAGE_PREFIX"*) ;; *) continue ;; esac
    count=$((count + 1))
    # Read off the image that was pulled, not asked of the registry again: this is what will run.
    digests="$(docker image inspect --format '{{range .RepoDigests}}{{println .}}{{end}}' "$image" |
      grep -xE "${image%:*}@sha256:[0-9a-f]{64}" || true)"
    if [ -z "$digests" ]; then
      echo "[signature] !! $image has no digest from the registry" >&2
      return 1
    fi
    for ref in $digests; do
      grep -qxF "$ref" "$CHECKED" 2>/dev/null || fresh+=("$ref")
    done
  done < <($COMPOSE config --images | tr -d '\r' | sort -u)
  # A check that looked at nothing is not a pass.
  if [ "$count" -eq 0 ]; then
    echo "[signature] !! compose names no image under $IMAGE_PREFIX" >&2
    return 1
  fi
  if [ "${#fresh[@]}" -gt 0 ]; then
    patiently verify_as "$PRODUCTION" "${fresh[@]}" || return 1
    mkdir -p "$(dirname "$CHECKED")"
    printf '%s\n' "${fresh[@]}" >>"$CHECKED"
  fi
  echo "[signature] $count images are signed by our own workflow (${#fresh[@]} checked now)"
}

command="${1:-}"
[ "$#" -ge 2 ] || { echo "usage: image-signature.sh sign|verify|release <ref>..." >&2; exit 2; }
shift
case "$command" in
  sign) patiently cosign sign --yes "$@" ;;
  # The workflow that runs this is the one whose signature counts: a branch cannot vouch for main.
  verify) verify_as "${GITHUB_WORKFLOW_REF:-$PRODUCTION}" "$@" ;;
  release) release "$1" ;;
  *) echo "unknown command: $command" >&2; exit 2 ;;
esac
