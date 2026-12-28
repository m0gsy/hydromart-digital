#!/usr/bin/env bash
# F-012: the deploy must refuse an image our workflow did not sign, and must not refuse a rollback
# because somebody else's servers are down. A fake docker stands in for the daemon and for cosign.
#
#   bash scripts/image-signature.test.sh
set -uo pipefail
cd "$(dirname "$0")/.."
fails=0
ok() { echo "ok   $1"; }
bad() { echo "FAIL $1"; fails=1; }

T="$(mktemp -d)"
trap 'rm -rf "$T"' EXIT
mkdir -p "$T/scripts/lib" "$T/bin" "$T/home/.docker"
cp scripts/image-signature.sh scripts/load-env.sh "$T/scripts/" 2>/dev/null || cp scripts/image-signature.sh "$T/scripts/"
cp scripts/lib/*.sh "$T/scripts/lib/"
echo 'IMAGE_PREFIX=ghcr.io/me/app-' >"$T/.env"
echo '{}' >"$T/home/.docker/config.json"
A="$(printf 'a%.0s' {1..64})"
B="$(printf 'b%.0s' {1..64})"
cat >"$T/bin/docker" <<'STUB'
#!/usr/bin/env bash
echo "$*" >>"$LOG"
case "$1" in
  compose) printf '%s\n' ${IMAGES:-"ghcr.io/me/app-web:$IMAGE_TAG" "ghcr.io/me/app-auth:$IMAGE_TAG" postgres:16} ;;
  image)
    ref="${*: -1}"; repo="${ref%:*}"
    [ -n "${NO_DIGEST:-}" ] && exit 0
    case "$repo" in *web) echo "$repo@sha256:$A" ;; *) echo "$repo@sha256:$B" ;; esac ;;
  run) case " $* " in *" $REFUSE "*) echo "no matching signatures" >&2; exit 1 ;; esac ;;
esac
STUB
chmod +x "$T/bin/docker"
export A B LOG="$T/log" REFUSE=none HOME="$T/home" SIGNATURE_RETRY_SECONDS=0 COMPOSE="docker compose"
unset DOCKER_CONFIG GITHUB_WORKFLOW_REF
go() { : >"$LOG"; (cd "$T" && PATH="$T/bin:$PATH" bash scripts/image-signature.sh "$@") >"$T/out" 2>&1; RC=$?; }
runs() { grep -c '^run ' "$LOG" || true; }

REFUSE=sign go release abc123
[ "$RC" = 0 ] && [ "$(runs)" = 1 ] && grep '^run ' "$LOG" | grep -q "app-auth@sha256:$B .*app-web@sha256:$A\|app-web@sha256:$A .*app-auth@sha256:$B" &&
  ok "a release is checked in one call, by the digests that were pulled" || bad "release: rc=$RC $(cat "$T/out" "$LOG")"
grep '^run ' "$LOG" | grep -q -- '--certificate-identity https://github.com/m0gsy/hydromart-digital/.github/workflows/images.yml@refs/heads/main ' &&
  ok "  ...and only main's own workflow counts" || bad "identity: $(cat "$LOG")"
grep '^run ' "$LOG" | grep -q postgres && bad "somebody else's image was asked for our signature" || ok "  ...third-party images are not asked for it"

REFUSE=verify go release abc123
[ "$RC" = 0 ] && [ "$(runs)" = 0 ] && ok "a digest checked before is not asked again, so a rollback needs no internet" || bad "cache: rc=$RC runs=$(runs)"

rm -rf "$T/.deploy"
REFUSE=verify go release abc123
[ "$RC" != 0 ] && [ "$(runs)" = 3 ] && [ ! -s "$T/.deploy/signed-images" ] &&
  ok "an unsigned image stops the release after three tries, and is not remembered as good" || bad "unsigned: rc=$RC runs=$(runs)"

NO_DIGEST=1 go release abc123
[ "$RC" != 0 ] && [ "$(runs)" = 0 ] && ok "an image with no registry digest stops the release" || bad "no digest: rc=$RC"
IMAGES=postgres:16 go release abc123
[ "$RC" != 0 ] && ok "a check that found no image of ours is a failure" || bad "empty check passed"

: >"$T/.env"
go release abc123
[ "$RC" = 0 ] && [ "$(runs)" = 0 ] && ok "a box that builds its own images has nothing to check" || bad "local build mode: rc=$RC $(cat "$T/out")"

GITHUB_WORKFLOW_REF=m0gsy/hydromart-digital/.github/workflows/images.yml@refs/heads/try go verify "x@sha256:$A"
grep -q 'images.yml@refs/heads/try ' "$LOG" && ok "in the workflow, a branch is judged as that branch" || bad "branch identity: $(cat "$LOG")"
GITHUB_WORKFLOW_REF=evil/evil/.github/workflows/images.yml@refs/heads/main
echo 'IMAGE_PREFIX=ghcr.io/me/app-' >"$T/.env"
export GITHUB_WORKFLOW_REF; go release abc123; unset GITHUB_WORKFLOW_REF
grep -q evil "$LOG" && bad "the environment chose whose signature counts on the box" || ok "on the box the environment does not choose whose signature counts"
go sign "x@sha256:$A"
grep -q "sign --yes x@sha256:$A" "$LOG" && ok "sign signs the digest it is given" || bad "sign: $(cat "$LOG")"
go bogus x; [ "$RC" = 2 ] && ok "an unknown command is refused" || bad "bogus rc=$RC"

# Where it is called from.
line() { grep -nF -- "$1" "$2" | head -1 | cut -d: -f1; }
pull="$(line 'until pull_images "$NEW_SHA"' scripts/deploy.sh)"; check="$(line 'image-signature.sh release "$NEW_SHA"' scripts/deploy.sh)"
tag="$(line 'persist_image_tag "$NEW_SHA"' scripts/deploy.sh)"
[ -n "$check" ] && [ "$pull" -lt "$check" ] && [ "$check" -lt "$tag" ] && ok "deploy.sh checks after the pull and before anything uses the images" || bad "deploy.sh order: pull=$pull check=$check tag=$tag"
check="$(line 'image-signature.sh release "$TARGET"' scripts/rollback.sh)"; reset="$(line 'git reset --hard "$TARGET"' scripts/rollback.sh)"
[ -n "$check" ] && [ "$check" -lt "$reset" ] && ok "rollback.sh checks before the tree moves" || bad "rollback.sh order: check=$check reset=$reset"
[ "$(grep -c 'image-signature.sh sign "\$REF"' .github/workflows/images.yml)" = 2 ] && [ "$(grep -c 'if ! bash scripts/image-signature.sh verify' .github/workflows/images.yml)" = 2 ] &&
  ok "images.yml signs both builds, and reuses only what it signed" || bad "images.yml does not sign or verify where it must"

[ "$fails" = 0 ] && echo "image-signature: all checks passed"
exit "$fails"
