#!/usr/bin/env bash
# F-013: the containers of docker-compose.prod.yml that no other test starts, started from that file
# with everything it takes away from them, and made to do the one thing that could need it back.
#
#   bash scripts/check-hardened-boot.sh                # the third-party ones
#   bash scripts/check-hardened-boot.sh web face       # ours; IMAGE_TAG names local images (hydromart-web:<tag>)
#
# The services of docker-compose.test.yml are proven by the integration and e2e runs. These were
# proven by nothing: a scheduler that may not change user runs no sweep, a Caddy that may not bind
# port 443 is every app down, and each would first be seen on the production box.
#
# CI only. It creates networks named like production's and takes ports 3000, 3300, 9090 and 9093.
set -euo pipefail
cd "$(dirname "$0")/.."
[ -n "${CI:-}" ] || { echo 'check-hardened-boot: CI only (it takes ports 3000, 3300, 9090 and 9093)' >&2; exit 2; }

SERVICES=("$@")
[ $# -gt 0 ] || SERVICES=(scheduler prometheus node-exporter postgres-exporter cadvisor alertmanager grafana caddy clamav)
has() { [[ " ${SERVICES[*]} " == *" $1 "* ]]; }

W="$(mktemp -d)"
# Every variable the file refuses to start without, with a value nothing accepts.
grep -oE '\$\{[A-Z0-9_]+:\?' docker-compose.prod.yml | tr -d '${:?' | sort -u |
  sed 's#$#=https://ci.example.test/not-a-secret-0123456789#' >"$W/env"
# The real Caddyfile names real domains, and starting it here would ask Let's Encrypt for them;
# check-caddy-validate.sh judges its content. This one binds the same two ports inside its container; outside, docker
# picks free ones: on 29 Dec 2026 a runner had its own 443 taken, twice, and main stopped shipping.
mkdir "$W/caddy"
printf ':80 {\n  respond "ok"\n}\nhttps://localhost {\n  tls internal\n  respond "ok"\n}\n' >"$W/caddy/Caddyfile"
# F-010: each container its own keys, made the way the deploy makes them. The server's key is in a file of
# its own here, so that compose never sees it: nothing it starts may need it.
echo 'INTERNAL_SERVICE_KEY=https://ci.example.test/not-a-secret-0123456789' >"$W/server.env"
node scripts/service-keys.cjs --env "$W/server.env" >/dev/null
cat >"$W/override.yml" <<YML
services:
  caddy:
    volumes:
      - $W/caddy:/etc/caddy:ro
    ports: !override ["127.0.0.1::80", "127.0.0.1::443"]
YML
made_url=''
if [ ! -e ops/alertmanager.webhook-url ]; then
  echo 'https://ci.example.test/hook' >ops/alertmanager.webhook-url
  made_url=1
fi
mkdir -p ops/alertmanager-secondary

DC=(docker compose -p hydromart-boot -f docker-compose.yml -f docker-compose.prod.yml -f "$W/override.yml" --env-file "$W/env" --profile tls)
fails=0
ok() { echo "  ok   $1"; }
bad() { echo "  FAIL $1"; fails=$((fails + 1)); }
finish() {
  local rc=$?
  if [ "$rc" != 0 ] || [ "$fails" != 0 ]; then "${DC[@]}" logs --tail 40 "${SERVICES[@]}" || true; fi
  docker rm -f hydromart-boot-oom >/dev/null 2>&1 || true
  "${DC[@]}" down -v --remove-orphans >/dev/null 2>&1 || true
  [ -z "$made_url" ] || rm -f ops/alertmanager.webhook-url
  rm -rf "$W"
}
trap finish EXIT
in_c() { "${DC[@]}" exec -T "$@"; }
# until_ok <seconds> <label> <command...>
until_ok() {
  local end=$((SECONDS + $1)) label="$2"
  shift 2
  until "$@" >/dev/null 2>&1; do
    if [ $SECONDS -ge $end ]; then bad "$label"; return 0; fi
    sleep 2
  done
  ok "$label"
}

# Its log has to be watched from the start: a container cAdvisor has not seen yet has no counter.
"${DC[@]}" up -d --no-deps --no-build --quiet-pull "${SERVICES[@]}"

if has cadvisor; then
  docker run -d --name hydromart-boot-oom --memory 32m --memory-swap 32m \
    "$(sed -n 's/^    image: \(alpine:[^ ]*\)$/\1/p' docker-compose.prod.yml | head -1)" \
    sh -c 'for i in 1 2 3 4 5 6; do sleep 10; sh -c "tail /dev/zero" || true; done; sleep 300' >/dev/null
fi
if has scheduler; then
  # A job of its own, on the minute. cron.update is how busybox crond is told to read a file again.
  in_c scheduler sh -c 'echo "* * * * * id -u > /run/sweep/ran" >> /etc/crontabs/root && echo root > /etc/crontabs/cron.update'
fi

for s in "${SERVICES[@]}"; do
  id="$("${DC[@]}" ps -aq "$s")"
  got="$(docker inspect -f '{{.HostConfig.CapDrop}} {{.HostConfig.ReadonlyRootfs}} {{.HostConfig.SecurityOpt}} {{.HostConfig.Privileged}}' "$id")"
  # Docker adds label=disable by itself to a container that shares the host's pids (node-exporter).
  got="${got/ label=disable]/]}"
  [ "$got" = '[ALL] true [no-new-privileges:true] false' ] && ok "$s runs hardened" || bad "$s runs as: $got"
done

if has caddy; then
  http="$("${DC[@]}" port caddy 80)" https="$("${DC[@]}" port caddy 443)"
  until_ok 30 'caddy answers on port 80' curl -fsS -m 5 "http://$http/"
  until_ok 30 'caddy answers on port 443 with a certificate it made and stored' curl -fsSk -m 5 "https://localhost:${https##*:}/"
  in_c caddy caddy reload --config /etc/caddy/Caddyfile --force >/dev/null 2>&1 && ok 'caddy reloads its config' || bad 'caddy would not reload'
fi
if has prometheus; then until_ok 60 'prometheus is ready' curl -fsS -m 5 http://127.0.0.1:9090/-/ready; fi
if has alertmanager; then until_ok 30 'alertmanager is ready' curl -fsS -m 5 http://127.0.0.1:9093/-/ready; fi
if has grafana; then until_ok 90 'grafana is ready' curl -fsS -m 5 http://127.0.0.1:3300/api/health; fi
if has node-exporter; then until_ok 30 'node-exporter reports the disk' sh -c "$(printf '%q ' "${DC[@]}") exec -T node-exporter wget -qO- http://127.0.0.1:9100/metrics | grep -q '^node_filesystem_avail_bytes'"; fi
if has postgres-exporter; then until_ok 30 'postgres-exporter answers' sh -c "$(printf '%q ' "${DC[@]}") exec -T postgres-exporter wget -qO- http://127.0.0.1:9187/metrics | grep -q '^pg_exporter\\|^pg_up'"; fi
if has clamav; then
  until_ok 240 'clamd loaded its signatures' in_c clamav clamdcheck.sh
  # hr-service's own client, against the real clamd. EICAR is the harmless file every scanner agrees to
  # call a virus; it is put together here so that nobody's scanner objects to this repository.
  scanned="$(node --input-type=module -e '
    const { clamdFinds } = await import("./services/hr-service/src/infrastructure/scan/clamd.ts");
    const eicar = ["X5O!P%@AP[4\\PZX54(P^)7CC)7}$EICAR", "STANDARD-ANTIVIRUS-TEST-FILE!$H+H*"].join("-");
    const pdf = (inside) => Buffer.from(`%PDF-1.7\n1 0 obj\n<< /Type /Catalog /Names << /EmbeddedFiles << /Names [(a.com) 2 0 R] >> >> >>\nendobj\n2 0 obj\n<< /Type /Filespec /F (a.com) /EF << /F 3 0 R >> >>\nendobj\n3 0 obj\n<< /Type /EmbeddedFile /Length ${inside.length} >>\nstream\n${inside}\nendstream\nendobj\ntrailer\n<< /Root 1 0 R >>\n%%EOF\n`, "latin1");
    // A zip whose one file asks for a password: nobody can look inside, so it may not be called clean.
    const u = (...pairs) => Buffer.concat(pairs.map(([size, value]) => { const b = Buffer.alloc(size); b.writeUIntLE(value, 0, size); return b; }));
    const entry = [[2, 20], [2, 1], [2, 0], [2, 0], [2, 33], [4, 0x12345678], [4, 24], [4, 12], [2, 5], [2, 0]];
    const local = Buffer.concat([u([4, 0x04034b50], ...entry), Buffer.from("a.txt"), Buffer.alloc(24, 9)]);
    const central = Buffer.concat([u([4, 0x02014b50], [2, 20], ...entry, [2, 0], [2, 0], [2, 0], [4, 0], [4, 0]), Buffer.from("a.txt")]);
    const locked = Buffer.concat([local, central, u([4, 0x06054b50], [2, 0], [2, 0], [2, 1], [2, 1], [4, central.length], [4, local.length], [2, 0])]).toString("latin1");
    const ask = (body) => clamdFinds(process.argv[1], 3310, body, 60000).then((found) => (found ? "found" : "clean"), (e) => e.message);
    console.log(await ask(pdf("nothing")), await ask(Buffer.from(eicar)), await ask(pdf(eicar)), await ask(pdf(locked)), await ask(Buffer.alloc(13 * 1024 * 1024)));
  ' "$(docker inspect -f '{{range .NetworkSettings.Networks}}{{.IPAddress}}{{end}}' "$("${DC[@]}" ps -q clamav)")" || true)"
  case "$scanned" in
    'clean found found found clean' | 'clean found found found found') bad 'clamd judged a file over StreamMaxLength, which it can only have read in part' ;;
    'clean found found found '*) ok "clamd passes a clean PDF, finds EICAR on its own and inside a PDF, and refuses a locked zip inside one (13 MB: ${scanned#clean found found found })" ;;
    *) bad "clamd answered: $scanned" ;;
  esac
  # Said, not judged: the download is somebody else's server, which turns busy addresses away.
  echo "       its signatures: $(in_c clamav sh -c 'cd /var/lib/clamav && ls -l daily.c*' 2>&1 | tr -s ' ')"
fi
if has web; then
  for path in / /login /kebijakan-privasi; do until_ok 60 "web serves $path" curl -fsS -m 10 "http://127.0.0.1:3000$path"; done
  # F-025: the image that is shipped, not only the build CI made for the browser tests.
  node scripts/check-web-csp.mjs --url http://127.0.0.1:3000 && ok 'every shell of the web image sends its own script rules' || bad 'the web image sends no usable script rules'
fi
if has face; then
  until_ok 90 'face loaded and checked its models' sh -c "[ \"\$(docker inspect -f '{{.State.Health.Status}}' $("${DC[@]}" ps -q face))\" = healthy ]"
  # F-010: hr is the one service with a key for face. The other stacks do not start face, so it is asked here.
  asked() { # <service> <key> -> the status face answers that service's signed, empty request with
    in_c face node -e '
      const { signServiceCall } = require("@hydromart/platform/dist/http/service-identity");
      const [caller, key] = process.argv.slice(1);
      const path = "/api/v1/internal/embed";
      const token = signServiceCall(key, { caller, callee: "face", method: "POST", path });
      fetch(`http://127.0.0.1:3019${path}`, { method: "POST", headers: { "x-internal-key": token } })
        .then((r) => console.log(r.status), () => console.log("no answer"));' "$1" "$2"
  }
  hr_key="$(sed -n 's/^SERVICE_KEYS_OUT=.*face=\([0-9a-f]*\).*/\1/p' .deploy/service-keys/hr.env)"
  as_hr="$(asked hr "$hr_key")"
  as_other="$(asked order "$hr_key")"
  [ "$as_other" = 401 ] && [[ "$as_hr" =~ ^4 ]] && [ "$as_hr" != 401 ] &&
    ok "face lets hr in (its empty request: $as_hr) and nobody who signs as another service" ||
    bad "face answered hr $as_hr and another service $as_other"
fi
if has scheduler; then
  signed="$(in_c scheduler sh -c '. /scripts/sign.sh; hmac_sha256 "$1" "$2"' _ "$(printf '%064d' 6)" /a)"
  [ "$signed" = "$(node -p 'require("node:crypto").createHmac("sha256", "6".padStart(64, "0")).update("/a").digest("hex")')" ] &&
    ok 'the scheduler signs its calls right with the tools of its own image' || bad "the scheduler signed $signed"
  until_ok 130 'crond ran a job, as root' sh -c "[ \"\$($(printf '%q ' "${DC[@]}") exec -T scheduler cat /run/sweep/ran)\" = 0 ]"
fi
if has cadvisor; then
  metrics() { in_c cadvisor wget -qO- http://127.0.0.1:8080/metrics; }
  # Read whole first: `grep -q` leaves at the first match, and under pipefail the writer it cuts off
  # turns a match into a failure.
  named() { grep -q '^container_memory_working_set_bytes{.*name="hydromart-boot-oom"' <<<"$(metrics)"; }
  oomed() { grep '^container_oom_events_total{.*name="hydromart-boot-oom"' <<<"$(metrics)" | grep -v ' 0\( [0-9]*\)\?$' >/dev/null; }
  until_ok 60 'cadvisor names the containers it measures' named
  until_ok 120 'cadvisor counts an OOM kill (ContainerOOMKilled is built on it)' oomed
fi

for s in "${SERVICES[@]}"; do
  [ "$(docker inspect -f '{{.State.Status}} {{.RestartCount}}' "$("${DC[@]}" ps -aq "$s")")" = 'running 0' ] && ok "$s never restarted" || bad "$s stopped or restarted"
  if "${DC[@]}" logs "$s" 2>&1 | grep -iE 'read-only file system|operation not permitted'; then bad "$s was refused something, above"; fi
done
# F-013: the AI web's two databases belong to other compose projects, whose deploy cannot go back by itself,
# and depothydromart.id reads one of them. So: a cluster made with the image's defaults, as the one on the box
# was, then the change that deploy makes, on the same volume.
ai_db() { # <folder under infra>
  local dc=(docker compose -p "hydromart-boot-$1" -f "infra/$1/docker-compose.yml" --env-file "$W/ai.env") got=''
  sql() { "${dc[@]}" exec -T db psql -X -tA -v ON_ERROR_STOP=1 -U postgres -c "$1"; }
  if "${dc[@]}" -f "$W/ai-before.yml" up -d --wait --quiet-pull db && sql 'CREATE TABLE kept AS SELECT generate_series(1, 1000) AS n' &&
    "${dc[@]}" up -d --wait db && "${dc[@]}" restart db && "${dc[@]}" up -d --wait db; then
    got="$(docker inspect -f '{{.HostConfig.CapDrop}} {{.HostConfig.ReadonlyRootfs}}' "$("${dc[@]}" ps -q db)") $(sql 'SELECT count(*) FROM kept') $("${dc[@]}" exec -T db pg_dump -U postgres postgres | grep -c '^COPY public.kept')" || true
  fi
  [ "$got" = '[ALL] true 1000 1' ] && ok "the database of infra/$1 keeps its data, answers and dumps when hardened" || bad "the database of infra/$1, hardened: $got"
  if "${dc[@]}" logs db 2>&1 | grep -iE 'read-only file system|operation not permitted|permission denied'; then bad "the database of infra/$1 was refused something, above"; fi
  [ "$fails" = 0 ] || "${dc[@]}" logs --tail 40 db || true
  "${dc[@]}" down -v >/dev/null 2>&1 || true
}
if [ $# -eq 0 ]; then
  grep -ohE '\$\{[A-Z0-9_]+:\?' infra/aiweb/docker-compose.yml infra/aiweb-staging/docker-compose.yml | tr -d '${:?' | sort -u | sed 's/$/=not-a-secret-0123456789/' >"$W/ai.env"
  printf 'services:\n  db:\n    cap_drop: !reset []\n    cap_add: !reset []\n    security_opt: !reset []\n    read_only: !reset false\n    tmpfs: !reset []\n' >"$W/ai-before.yml"
  ai_db aiweb
  ai_db aiweb-staging
fi

[ "$fails" = 0 ] && echo 'check-hardened-boot: all checks passed' || { echo "check-hardened-boot: $fails FAILED"; exit 1; }
