#!/usr/bin/env bash
# F-014: which visitor address do the apps get from Caddy? Every rate limit and every audit row hangs on
# it, so it is asked of the real Caddyfile in the pinned image, not read off the file.
#
#   bash scripts/check-visitor-ip.sh
#
# 1. Every reverse_proxy in every site sets the three headers `import visitor` sets.
# 2. The API site, called from two networks: one whose addresses are Cloudflare's (a private docker
#    network may have any), one whose are not. Switch off: what a caller writes into the headers counts
#    for nothing, Cloudflare's addresses included (a Worker calls from those). Switch on, the way
#    scripts/origin-lock.sh does it: CF-Connecting-IP counts, from Cloudflare's addresses only.
# Needs docker and node.
set -euo pipefail
cd "$(dirname "$0")/.."
image="$(sed -n 's/^ *image: *\(caddy:[^ ]*@sha256:[0-9a-f]\{64\}\).*/\1/p' docker-compose.prod.yml | head -1)"
[ -n "$image" ] || { echo "check-visitor-ip: no pinned caddy image in docker-compose.prod.yml" >&2; exit 1; }
me="visitor-ip-$$"
trap 'docker rm -f "$me-caddy" "$me-app" "$me-adapt" >/dev/null 2>&1 || true; docker network rm "$me-cf" "$me-out" >/dev/null 2>&1 || true' EXIT
fails=0
is() { # <label> <expected> <actual>
  if [ "$2" = "$3" ]; then echo "ok   $1"; else echo "FAIL $1: expected '$2', got '$3'"; fails=1; fi
}

docker create --name "$me-adapt" -e WEB_DOMAIN=web.test -e API_DOMAIN=api.test "$image" \
  caddy adapt --config /etc/caddy/Caddyfile >/dev/null
docker cp infra/caddy/. "$me-adapt:/etc/caddy/" >/dev/null
bare="$(docker start -a "$me-adapt" 2>/dev/null | node -e '
  const want = { "X-Forwarded-For": "{http.vars.client_ip}", "X-Forwarded-Proto": "{http.request.scheme}", "X-Forwarded-Host": "{http.request.host}" };
  const bad = [];
  let n = 0;
  (function walk(o) {
    if (!o || typeof o !== "object") return;
    if (o.handler === "reverse_proxy") {
      n++;
      const set = o.headers?.request?.set ?? {};
      if (Object.entries(want).some(([k, v]) => set[k]?.length !== 1 || set[k][0] !== v)) bad.push(o.upstreams?.[0]?.dial);
    }
    Object.values(o).forEach(walk);
  })(JSON.parse(require("fs").readFileSync(0, "utf8")));
  console.log(n < 5 ? `only ${n} proxies found` : bad.join(" ") || "none");
')"
is "every reverse_proxy imports visitor (without it: $bare)" none "$bare"

docker network create --internal --subnet 173.245.48.0/28 "$me-cf" >/dev/null
docker network create --internal --subnet 198.51.100.0/28 "$me-out" >/dev/null
# The app: answers with the three headers it was given.
docker create --name "$me-app" --network "$me-cf" --network-alias gateway "$image" sh -c \
  'printf "{\n admin off\n auto_https off\n}\nhttp://:8080 {\n respond \"{header.X-Forwarded-For} {header.X-Forwarded-Proto} {header.X-Forwarded-Host}\"\n}\n" >/tmp/app && exec caddy run --config /tmp/app --adapter caddyfile' >/dev/null
docker start "$me-app" >/dev/null
# The API site over plain http, which needs no certificate: the scheme is part of the name it is given.
docker create --name "$me-caddy" --network "$me-cf" --network-alias api.test -e WEB_DOMAIN=web.test -e API_DOMAIN=http://api.test "$image" >/dev/null
docker network connect --alias api.test "$me-out" "$me-caddy"
docker cp infra/caddy/. "$me-caddy:/etc/caddy/" >/dev/null
docker start "$me-caddy" >/dev/null

ask() { # <network> <caller's address> [header]...: what the app was told
  local net="$1" ip="$2" h=()
  shift 2
  for x in "$@"; do h+=(--header "$x"); done
  docker run --rm --network "$me-$net" --ip "$ip" "$image" wget -q -T 5 -O - ${h[@]+"${h[@]}"} http://api.test/x 2>&1 || true
}
for _ in 1 2 3 4 5 6 7 8 9 10; do
  [ "$(ask out 198.51.100.9)" != "198.51.100.9 http api.test" ] || break
  sleep 1
done
FORGED=('CF-Connecting-IP: 203.0.113.9' 'X-Forwarded-For: 203.0.113.8' 'X-Forwarded-Proto: gopher' 'X-Forwarded-Host: evil.test')
is "switch off, a visitor with forged headers is still itself" "198.51.100.9 http api.test" "$(ask out 198.51.100.9 "${FORGED[@]}")"
is "switch off, a Worker at Cloudflare with forged headers is still itself" "173.245.48.9 http api.test" "$(ask cf 173.245.48.9 "${FORGED[@]}")"

docker exec "$me-caddy" mkdir -p /etc/caddy/behind-cloudflare
line="$(sed -n "s/^write_trust() .*echo '\(.*\)' >.*/\1/p" scripts/origin-lock.sh)"
docker exec "$me-caddy" sh -c 'echo "$1" >/etc/caddy/behind-cloudflare/on.caddy' sh "$line"
docker exec "$me-caddy" caddy reload --config /etc/caddy/Caddyfile --force >/dev/null 2>&1 || is "Caddy reloads with the switch on" yes no
is "switch on, Cloudflare names the visitor, and only that header counts" "203.0.113.9 http api.test" "$(ask cf 173.245.48.9 "${FORGED[@]}")"
is "switch on, Cloudflare naming nobody is itself" "173.245.48.9 http api.test" "$(ask cf 173.245.48.9)"
is "switch on, anybody else with the same headers is still itself" "198.51.100.9 http api.test" "$(ask out 198.51.100.9 "${FORGED[@]}")"
exit "$fails"
