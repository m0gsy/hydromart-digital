#!/usr/bin/env bash
# usage: scripts/tts-all.sh   (needs ELEVENLABS_VOICE_ID; key via env or proxy placeholder). Skips SOPs that already have timings.
cd "$(dirname "$0")/.."
export NODE_USE_ENV_PROXY=1 NODE_EXTRA_CA_CERTS=${NODE_EXTRA_CA_CERTS:-/root/.ccr/ca-bundle.crt} NODE_NO_WARNINGS=1
export ELEVENLABS_API_KEY=${ELEVENLABS_API_KEY:-proxy-injected}
todo=$(for f in data/scripts/*.json; do n=$(basename $f .json); [ "$(cat data/timings/$n.json)" = "{}" ] && echo $n; done)
echo "$todo" | xargs -P 3 -I{} sh -c 'node scripts/tts.mjs {} >/dev/null 2>logs-{}.err && echo ok {} || { echo FAIL {}; tail -2 logs-{}.err; }'
