#!/usr/bin/env bash
# Reclaim Docker disk safely. The stack's disk fills mainly from OLD image
# versions left dangling after every `up --build` (each rebuild orphans the
# previous image) plus stale build cache. This removes both.
#
# NEVER touches volumes → the Postgres data directory is safe. No `-a` on images, so
# only untagged/dangling layers go (the current running images stay tagged).
#
# Run daily via cron (install-host-cron.sh, --old-images), and/or right after a deploy:
#   bash scripts/docker-gc.sh
set -euo pipefail

#
# M13 — `--images-only` skips the BUILD CACHE prune.
#
# rebuild-stale.sh calls this between batches of three images, and pruning the builder
# there throws away the layers the NEXT batch is about to want: nineteen services share a
# base image, an `npm ci` layer and a `packages/` build, so every batch after the first was
# rebuilding what the one before it had just built. Between batches, only dangling images
# are worth reclaiming (that is where the disk pressure is); the build cache is trimmed once,
# at the end.
DOCKER="${DOCKER_BIN:-docker}"
IMAGES_ONLY=0
[ "${1:-}" = "--images-only" ] && IMAGES_ONLY=1

#
# `--old-images` — the daily cron's job. Every deploy pulls/builds a TAGGED image per service
# and the previous tag stays on disk, which `image prune -f` (dangling only) never touches:
# on 2026-11-08 the VPS held 3315 images / 130 GB, 44 GB of them used by no container, and
# docker-gc.sh reclaimed 0B while the DiskSpaceLow alert fired. Unused tagged images pulled more
# than 48 hours ago go (a container's image is never "unused"). This is NOT the default:
# rebuild-stale.sh calls this script between batches, and an image it has just built but not yet
# started is also "unused".
#
# 48 hours, daily, not 7 days weekly: on 22-29 Nov 2026 deploys added ~10 GB of images a day, and
# a weekly run that keeps a week holds up to two weeks before each run, ~140 GB on a 155 GB disk.
# The images on the box are only a cache: rollback.sh pulls the target commit's images from the
# registry. The containerd image store counts `until` from the PULL, not the build.
#
OLD_IMAGES=0
[ "${1:-}" = "--old-images" ] && OLD_IMAGES=1

#
# `--keep-releases <tag>...` — deploy.sh's call right after DEPLOY OK (owner decision 2026-11-29).
# A cleanup on a schedule lets images pile up between its runs. Cleaning where the images arrive
# keeps the box at the release that runs and the one before it, however many deploys a day. It
# touches only this registry's release images (IMAGE_PREFIX<service>:<tag>, labelled or from
# before HD-1). Every tag but the ones named goes, by `docker rmi` and never -f, so an image a
# container uses stays. The registry keeps every release: a rollback further back pulls it
# (rollback.sh does).
KEEP_RELEASES=0
[ "${1:-}" = "--keep-releases" ] && KEEP_RELEASES=1

#
# One run at a time. The daemon allows a single prune at once, and the second gets "Error response
# from daemon: a prune operation is already running", which under `set -e` ends it at its first
# line. On 22 and 29 Nov 2026 a hand-written Sunday 04:00 crontab line ran this script beside the
# block's own 04:00 --old-images, which lost both times, so nothing removed an old image for a
# fortnight and the root disk reached 85%. Runs queue on this lock instead. A run that fails for
# any reason says so: a cleanup that dies quietly looks exactly like one with nothing to clean.
# ponytail: flock only (the box has it); without flock, runs are not serialised, as before.
GC_LOCK="${GC_LOCK:-$(cd "$(dirname "$0")/.." && pwd)/.deploy/docker-gc.lock}"
GC_MODE="${1:-}"
gc_failed() { # <exit status>
  [ "$1" -eq 0 ] && return 0
  # shellcheck source=scripts/lib/deploy-common.sh
  . "$(dirname "$0")/lib/deploy-common.sh"
  alert "docker-gc.sh${GC_MODE:+ $GC_MODE} failed (exit $1): old images are not being removed, and the disk fills on its own. Log: /var/log/hydromart-ops-checks.log"
}
trap 'gc_failed $?' EXIT
if command -v flock >/dev/null 2>&1; then
  mkdir -p "$(dirname "$GC_LOCK")"
  exec 8>>"$GC_LOCK"
  # Only the daily --old-images run waits. Every other run comes from a deploy (--keep-releases) or
  # a rebuild (--images-only between batches, the full trim at its end), or from a person. Those
  # skip, because the run that is going already cleans, and the next deploy or the daily run
  # removes what this one would have. A deploy or a rebuild never stalls behind a cleanup.
  if [ "$OLD_IMAGES" -eq 0 ] && ! flock -n 8; then
    echo "docker-gc: another run is cleaning; this one is skipped"
    exit 0
  fi
  flock -w 3600 8 || {
    echo "docker-gc: another run held $GC_LOCK for an hour; this one gives up"
    exit 1
  }
fi

#
# HD-1 — this project's images only. The box also runs another compose project (the AI web),
# and its rollback images are not ours to delete. Compose labels every image it BUILDS with
# com.docker.compose.project, and images.yml puts the same label on every image CI publishes.
#
# An image with NO project label belongs to nobody we can name: the CI images published before
# HD-1 (1972 on the box on 2026-11-21) and the third-party ones (postgres, prometheus, caddy).
# They are pruned only while no other compose project has a container here. Once one does, an
# unlabelled image may be its, and they stay.
PROJECT=hydromart
mine="label=com.docker.compose.project=$PROJECT"
# `|| true`: grep exits 1 when it selects nothing, which is the normal case, and under
# `set -euo pipefail` that would end this script before it pruned anything.
others="$($DOCKER ps -a --format '{{.Label "com.docker.compose.project"}}' 2>/dev/null |
  grep -vx -e "$PROJECT" -e '' | sort -u | tr '\n' ' ' || true)"
# A project this repository deploys beside us is DECLARED by its compose file
# (infra/<dir>/docker-compose*.yml with its own `name:`, HD-9), and it counts as here even
# with no container at this moment: mid-redeploy or stopped, its pulled images are still
# its rollback. Asking only `docker ps` would prune them in exactly that window.
INFRA_DIR="${GC_INFRA_DIR:-$(cd "$(dirname "$0")/.." && pwd)/infra}"
declared="$(sed -n 's/^name:[[:space:]]*//p' "$INFRA_DIR"/*/docker-compose*.yml 2>/dev/null |
  tr -d "\"'\r" | grep -vx -e "$PROJECT" -e '' | sort -u | tr '\n' ' ' || true)"
others="$(printf '%s %s' "$others" "$declared" | tr ' ' '\n' | grep -v '^$' | sort -u |
  tr '\n' ' ' || true)"

prune_images() {
  $DOCKER image prune -f "$@" --filter "$mine"
  if [ -z "$others" ]; then
    $DOCKER image prune -f "$@" --filter 'label!=com.docker.compose.project'
  else
    echo "docker-gc: other compose project(s) here: ${others}— unlabelled images left alone"
  fi
}

# HD-9b — the AI web's own images (labelled com.docker.compose.project=hydromart-ai by its CI),
# which nothing above ever removes: every release pulls an app, a migration and (AI-5) an n8n image
# by digest, and they piled up. Kept: the digests infra/aiweb/docker-compose.yml pins now (n8n's
# with the app's: every digest in the file counts, whichever service names it), the ones the
# file pinned before them (the previous release, a revert's rollback target, already here), and
# any image a container uses, running or stopped. Everything else of that project goes, with
# `docker rmi` and never -f, so the daemon refuses anything in use even if the list above missed
# it. In the daily --old-images run only: between rebuild batches nothing of the AI web changes.
#
# pinned_digests <file>: the sha256 digests a compose file pins, one per line.
pinned_digests() { grep -oE '@sha256:[0-9a-f]{64}' "$1" 2>/dev/null | cut -c2- | sort -u || true; }
aiweb_prune() {
  local file="$INFRA_DIR/aiweb/docker-compose.yml" staging_file="$INFRA_DIR/aiweb-staging/docker-compose.yml" repo project keep now prev rev used id refs digest kept=0 removed=0 now_s='' prev_s=''
  [ -f "$file" ] || return 0
  project="$(sed -n 's/^name:[[:space:]]*//p' "$file" | tr -d "\"' \r")"
  [ -n "$project" ] || return 0
  now="$(pinned_digests "$file")"
  # Nothing pinned by digest (tags, or no image at all) means nothing here to keep by: an empty
  # keep list would remove every AI web image no container uses, the rollback target included.
  if [ -z "$now" ]; then
    echo "docker-gc: the compose file pins no digest; AI web images left alone"
    return 0
  fi
  # The previous release: walk the file's history back to the first version whose pins differ.
  repo="$(cd "$INFRA_DIR/.." && pwd)"
  prev=''
  for rev in $(git -C "$repo" log --format=%H -- infra/aiweb/docker-compose.yml 2>/dev/null || true); do
    prev="$(git -C "$repo" show "$rev:infra/aiweb/docker-compose.yml" 2>/dev/null | grep -oE '@sha256:[0-9a-f]{64}' | cut -c2- | sort -u || true)"
    [ -n "$prev" ] && [ "$prev" != "$now" ] && break
    prev=''
  done
  [ -n "$prev" ] || echo "docker-gc: no earlier release of the AI web in this checkout's history; keeping only the current one"
  # D3 staging: the staging AI web pins its own releases (infra/aiweb-staging/docker-compose.yml),
  # often newer than production's, and its images carry the same project label. Its pinned
  # digests, and the ones it pinned before them, are kept exactly like production's.
  if [ -f "$staging_file" ]; then
    now_s="$(pinned_digests "$staging_file")"
    for rev in $(git -C "$repo" log --format=%H -- infra/aiweb-staging/docker-compose.yml 2>/dev/null || true); do
      prev_s="$(git -C "$repo" show "$rev:infra/aiweb-staging/docker-compose.yml" 2>/dev/null | grep -oE '@sha256:[0-9a-f]{64}' | cut -c2- | sort -u || true)"
      [ -n "$prev_s" ] && [ "$prev_s" != "$now_s" ] && break
      prev_s=''
    done
  fi
  keep="$(printf '%s\n%s\n%s\n%s\n' "$now" "$prev" "$now_s" "$prev_s" | sed '/^$/d' | sort -u)"
  # The image ids every container references, running or not.
  used="$($DOCKER ps -aq 2>/dev/null | xargs -r $DOCKER inspect --format '{{.Image}}' 2>/dev/null || true)"
  for id in $($DOCKER images -q --no-trunc --filter "label=com.docker.compose.project=$project" 2>/dev/null | sort -u || true); do
    if grep -qxF "$id" <<<"$used"; then
      kept=$((kept + 1))
      continue
    fi
    refs="$($DOCKER image inspect --format '{{range .RepoDigests}}{{.}} {{end}}' "$id" 2>/dev/null || true)"
    digest=''
    for r in $refs; do
      if grep -qxF "${r#*@}" <<<"$keep"; then digest="${r#*@}"; fi
    done
    if [ -n "$digest" ] || grep -qxF "$id" <<<"$keep"; then
      kept=$((kept + 1))
    elif $DOCKER rmi "$id" >/dev/null 2>&1; then
      removed=$((removed + 1))
    else
      kept=$((kept + 1))
    fi
  done
  echo "docker-gc: AI web images ($project): $removed removed, $kept kept (the pinned releases of production and staging, the one before each, and any in use)"
}

# release_prune <image prefix> <tag to keep>...: every <prefix><service>:<tag> but the tags named.
# In batches, because the first run after an outage can find hundreds. A refused removal (an image
# a container uses) is the daemon doing its job, so it is not a failure here.
release_prune() {
  local prefix="$1" refs before after
  shift
  refs="$($DOCKER images --filter "reference=${prefix}*" --format '{{.Repository}}:{{.Tag}}' 2>/dev/null | sort -u || true)"
  before="$(printf '%s\n' "$refs" | grep -c . || true)"
  printf '%s\n' "$refs" |
    awk -F: -v keep="$*" 'BEGIN { n = split(keep, k, " "); for (i = 1; i <= n; i++) K[k[i]] = 1 } NF && !($NF in K)' |
    xargs -r -n 50 $DOCKER rmi >/dev/null 2>&1 || true
  after="$($DOCKER images --filter "reference=${prefix}*" --format '{{.Repository}}:{{.Tag}}' 2>/dev/null | sort -u | grep -c . || true)"
  echo "docker-gc: release images (${prefix}*): $before before, $after after (kept: tags $*, and any image a container uses)"
}

before=$(df --output=avail -BG / | tail -1 | tr -dc '0-9')

if [ "$KEEP_RELEASES" -eq 1 ]; then
  [ "$#" -ge 2 ] || {
    echo "usage: docker-gc.sh --keep-releases <tag>..." >&2
    exit 2
  }
  # shellcheck source=scripts/lib/deploy-common.sh
  . "$(dirname "$0")/lib/deploy-common.sh"
  if registry_mode; then
    release_prune "$IMAGE_PREFIX" "${@:2}"
  else
    echo "docker-gc: IMAGE_PREFIX is empty (this box builds its images); no release images to clean"
  fi
fi
prune_images                                    # dangling/orphaned images (rebuild leftovers)
if [ "$OLD_IMAGES" -eq 1 ]; then
  # A deploy pulls the next release before it starts it, and in between an image it is about to
  # use is used by no container. A rollback can even reuse one pulled days ago, which the 48 h
  # window would then remove. aiweb_prune has the same gap for the AI web's pinned images. So both
  # run only while no deploy holds the stack lock, and never wait for one
  # (scripts/lib/deploy-common.sh). The next day's run prunes instead, and every deploy cleans its
  # own release images anyway (--keep-releases).
  # shellcheck source=scripts/lib/deploy-common.sh
  . "$(dirname "$0")/lib/deploy-common.sh"
  if stack_lock 0; then
    prune_images -a --filter "until=48h"        # unused tagged images pulled more than 48 h ago
    aiweb_prune
    exec 9>&- # the lock's descriptor: a deploy waiting on it need not wait for the cache trim below
  else
    echo "docker-gc: a deploy holds the stack lock; old images and AI web images left alone until the next day's run"
  fi
fi
if [ "$IMAGES_ONLY" -eq 0 ]; then
  # Host-wide, and that is right: the build cache carries no project label, and only this
  # project builds on this box (the AI web is pull-only, Plan Eksekusi §4 decision 1).
  $DOCKER builder prune -f --keep-storage 3g    # trim old build cache, keep 3G warm for fast rebuilds
fi

after=$(df --output=avail -BG / | tail -1 | tr -dc '0-9')
echo "docker-gc: freed ~$((after - before))G — $(df -h / | awk 'NR==2{print $4" free ("$5" used)"}')"
