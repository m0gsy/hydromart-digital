#!/usr/bin/env bash
# F-014: scripts/origin-lock.sh against a fake firewall, DNS, docker and sudo, on a scratch copy of the
# files it reads. What matters: it never locks while a name still points at the box, it opens by itself
# when one does later, and the trust in Cloudflare is on before the lock and gone after it.
#
#   bash scripts/origin-lock.test.sh
#
# Touches no real firewall, network or container.
set -euo pipefail
cd "$(dirname "$0")/.."
# The three parts share nothing, so they run side by side.
if [ "$#" = 0 ]; then
  rc=0
  pids=()
  for part in refuses halfway locks; do
    bash scripts/origin-lock.test.sh "$part" &
    pids+=("$!")
  done
  for p in "${pids[@]}"; do wait "$p" || rc=1; done
  exit "$rc"
fi
W="$(mktemp -d)"
trap 'rm -r "${W:?}"' EXIT
fails=0
T="$W/repo"
BIN="$W/bin"
mkdir -p "$T/scripts/lib" "$T/infra/caddy" "$BIN" "$W/fw"
cp scripts/origin-lock.sh "$T/scripts/"
cp scripts/lib/deploy-common.sh "$T/scripts/lib/"
cp -r infra/caddy/sites infra/caddy/cloudflare-ips.caddy "$T/infra/caddy/"
printf 'WEB_DOMAIN=web.test\r\nAPI_DOMAIN=api.test\r\n' >"$T/.env"
ON="$T/infra/caddy/behind-cloudflare/on.caddy"
STATE="$T/.deploy/origin-lock"
OWN=198.51.100.7

printf '#!/usr/bin/env bash\n[ "$1" = -n ] && shift\n[ -z "${FAKE_NO_SUDO:-}" ] || exit 1\nexec "$@"\n' >"$BIN/sudo"
printf '#!/usr/bin/env bash\n[ -z "${FAKE_FLOCK_BUSY:-}" ]\n' >"$BIN/flock"
printf '#!/usr/bin/env bash\necho "sleep $1" >>"$FAKE_W/log"\n[ ! -f "$FAKE_W/on-sleep" ] || . "$FAKE_W/on-sleep"\n' >"$BIN/sleep"
printf '#!/usr/bin/env bash\necho alert >>"$FAKE_W/log"\n' >"$BIN/curl"
cat >"$BIN/ip" <<EOF
#!/usr/bin/env bash
case "\$*" in *route*) echo 'default via 198.51.100.1 dev eth0 proto static' ;; *) echo '2: eth0    inet $OWN/23 brd 198.51.101.255 scope global eth0' ;; esac
EOF
# One docker call matters: Caddy's reload. It says whether the trust file was there at that moment, and
# what the state was: the state must come first, or a run that dies here is never cleaned up.
cat >"$BIN/docker" <<'EOF'
#!/usr/bin/env bash
case "$*" in
  ps*) echo caddy1 ;;
  *'caddy reload'*)
    [ -z "${FAKE_BAD_CADDY:-}" ] || exit 1
    if [ -f infra/caddy/behind-cloudflare/on.caddy ]; then t=on; else t=off; fi
    echo "reload trust=$t state=$(cat .deploy/origin-lock 2>/dev/null)" >>"$FAKE_W/log" ;;
esac
EOF
# DNS: $W/dns holds "name address" lines; a name that is not there gets no answer.
cat >"$BIN/dig" <<'EOF'
#!/usr/bin/env bash
while read -r n ip; do case " $* " in *" $n "*) echo "$ip" ;; esac; done <"$FAKE_W/dns"
EOF
# iptables: one file per chain, each line a rule as `-S` prints it.
cat >"$BIN/iptables" <<'EOF'
#!/usr/bin/env bash
[ "$1" = -w ] && shift
op="$1"; c="${2:-}"; f="$FAKE_W/fw/$c"; shift; [ "$#" = 0 ] || shift
[ "$op" = -I ] && shift
[ "$op" = -S ] || [ "$op" = -C ] || echo "iptables $op $c $*" >>"$FAKE_W/log"
case "$op" in
  -S) [ -z "$c" ] || [ -e "$f" ] || exit 1
      for x in "$FAKE_W/fw"/*; do echo "-N ${x##*/}"; done
      for x in "$FAKE_W/fw"/*; do while IFS= read -r r; do echo "-A ${x##*/} $r"; done <"$x"; done ;;
  -N) [ ! -e "$f" ] || exit 1; : >"$f" ;;
  -F) [ -e "$f" ] || exit 1; : >"$f" ;;
  -X) [ -e "$f" ] && [ ! -s "$f" ] || exit 1; rm "${f:?}" ;;
  -A) [ -e "$f" ] && echo "$*" >>"$f" ;;
  -I) { echo "$*"; cat "$f"; } >"$f.new" && mv "$f.new" "$f" ;;
  -C) grep -qxF -- "$*" "$f" ;;
  -D) n="$(grep -nxF -- "$*" "$f" | head -1 | cut -d: -f1)"; [ -n "$n" ] && sed -i "${n}d" "$f" ;;
  *) echo "the fake does not do $op" >&2; exit 2 ;;
esac
EOF
chmod +x "$BIN"/*

ok() { echo "ok   $1"; }
bad() {
  echo "FAIL $1"
  sed 's/^/       /' "$W/out" "$W/log" | tail -12
  fails=1
}
t() { # <label> <condition>...: all must hold
  local label="$1" c
  shift
  for c in "$@"; do
    if ! eval "$c"; then
      bad "$label  [$c]"
      return
    fi
  done
  ok "$label"
}
NAMES="$(WEB_DOMAIN=web.test API_DOMAIN=api.test bash -c 'eval "$(sed -n "/^public_hosts()/,/^}/p" scripts/lib/deploy-common.sh)"; public_hosts')"
dns() { # <address for every name>
  for n in $NAMES; do echo "$n $1"; done >"$W/dns"
}
run() { # <mode> [env assignment]...
  local mode="$1"
  shift
  : >"$W/log"
  RC=0
  env "PATH=$BIN:$PATH" "FAKE_W=$W" ORIGIN_LOCK_WAIT=20 ORIGIN_LOCK_TTL=30 ALERT_WEBHOOK_URL=http://alerts.test "ALERT_MEMORY_DIR=$W/alerts" "$@" \
    bash "$T/scripts/origin-lock.sh" "$mode" >"$W/out" 2>&1 || RC=$?
}
locked() { grep -qF -- '-j ORIGIN-LOCK' "$W/fw/DOCKER-USER"; }
open_() { ! locked && [ ! -e "$W/fw/ORIGIN-LOCK" ]; }
st() { cat "$STATE" 2>/dev/null || echo off; }
said() { grep -qF -- "$1" "$W/out"; }
logged() { grep -qF -- "$1" "$W/log"; }
line() { grep -nF -- "$1" "$W/log" | head -1 | cut -d: -f1; }
echo '-j HERMES-NO-LAN' >"$W/fw/DOCKER-USER"

if [ "$1" = refuses ]; then
t "the names: both domains, www and every site file" '[ "$(grep -c . <<<"$NAMES")" = 7 ]' 'grep -qx depothydromart.id <<<"$NAMES"'
dns "$OWN"
run ensure FAKE_NO_SUDO=1
t "never switched on: cron does nothing and says nothing" '[ "$RC" = 0 ]' '[ ! -s "$W/out" ]' '[ ! -s "$W/log" ]'

run lock
t "clouds stay grey: no lock, and the trust is taken back" '[ "$RC" = 1 ]' open_ '[ ! -e "$ON" ]' '[ "$(st)" = off ]' 'said "Still pointing here: web.test"' 'logged "reload trust=on state=waiting"' 'logged "reload trust=off"'

dns 104.16.0.1
sed -i "s/^api.test .*/api.test $OWN/" "$W/dns"
run lock
t "one cloud forgotten: no lock, it is named, and the trust stays for the others" '[ "$RC" = 1 ]' open_ '[ -e "$ON" ]' '[ "$(st)" = open ]' 'said "Still pointing here: api.test."'

dns 104.16.0.1
sed -i '/^api.test /d' "$W/dns"
run lock
t "a name with no answer is not taken for an orange cloud" '[ "$RC" = 1 ]' open_ 'said "No answer: api.test"'

dns 104.16.0.1
run lock FAKE_NO_SUDO=1
t "no sudo: said and alerted, visitors still served, and cron keeps trying" '[ "$RC" = 1 ]' open_ '[ -e "$ON" ]' '[ "$(st)" = locked ]' 'logged alert' '! said LOCKED'

rm "$ON" "$STATE"
run unlock
t "unlock when it was never locked is harmless" '[ "$RC" = 0 ]' open_ '[ "$(st)" = off ]'
run lock FAKE_BAD_CADDY=1
t "Caddy refuses the list: nothing is switched" '[ "$RC" = 1 ]' open_ '[ ! -e "$ON" ]' '[ "$(st)" = off ]'
exit "$fails"
fi

if [ "$1" = halfway ]; then
# What happens while `lock` waits. The hook runs at every sleep, inside the scratch copy.
dns 104.16.0.1
echo "sed -i 's/^api.test .*/api.test $OWN/' \"\$FAKE_W/dns\"" >"$W/on-sleep"
run lock
t "a cloud goes grey again during the last wait: no lock" '[ "$RC" = 1 ]' open_ '[ "$(st)" = open ]' 'said "point here again: api.test"'
rm "$ON" "$STATE"
dns "$OWN"
echo 'echo open >.deploy/origin-lock' >"$W/on-sleep"
run lock
t "origin-unlock stops a lock that waits for the clouds" '[ "$RC" = 1 ]' open_ '[ "$(st)" = open ]' 'said "stopped by origin-unlock"' '[ "$(grep -c sleep "$W/log")" = 1 ]'
dns 104.16.0.1
run lock
rm "$W/on-sleep"
t "origin-unlock stops a lock that waits for old answers" '[ "$RC" = 1 ]' open_ 'said "stopped by origin-unlock"' '[ "$(grep -c sleep "$W/log")" = 1 ]'
echo waiting >"$STATE"
run unlock FAKE_FLOCK_BUSY=1
t "origin-unlock says stop before it queues behind the waiting lock" '[ "$RC" = 1 ]' '[ "$(st)" = open ]' 'said "another run holds"'

# A run that died halfway leaves its state behind, and cron ends what it began.
echo waiting >"$STATE"
run ensure
t "died while waiting, clouds orange: Caddy is told again, though the file was there" '[ "$RC" = 0 ]' '[ "$(st)" = open ]' 'logged "reload trust=on"'
run ensure
t "half on: a fresh one is left alone" '[ "$RC" = 0 ]' '! logged alert' '! logged reload'
touch -d '-2 hours' "$STATE"
run ensure
t "half on for over an hour: alerts" '[ "$RC" = 0 ]' 'logged alert' '[ "$(st)" = open ]'
echo waiting >"$STATE"
dns "$OWN"
run ensure
run ensure
t "died while waiting, clouds grey: back to off in two runs" '[ "$(st)" = off ]' '[ ! -e "$ON" ]' 'logged "reload trust=off"'
echo closing >"$STATE"
run ensure
t "died between dropping the file and the reload: Caddy is told, then off" '[ "$(st)" = off ]' 'logged "reload trust=off state=closing"'
exit "$fails"
fi

dns 104.16.0.1
run lock
t "every cloud orange: trust, the wait for old answers, then the lock" '[ "$RC" = 0 ]' locked '[ "$(st)" = locked ]' \
  '[ "$(line "reload trust=on")" -lt "$(line sleep)" ]' '[ "$(line sleep)" -lt "$(line "iptables -N")" ]' '[ "$(grep -c sleep "$W/log")" = 3 ]'
t "Cloudflare's 15 IPv4 ranges pass, everybody else is dropped, last" '[ "$(grep -c RETURN "$W/fw/ORIGIN-LOCK")" = 15 ]' \
  '[ "$(tail -1 "$W/fw/ORIGIN-LOCK")" = "-j DROP" ]' '[ "$(wc -l <"$W/fw/ORIGIN-LOCK")" = 16 ]'
t "only the web ports, only from outside, and Hermes' rule is still there" \
  'grep -qx -- "-i eth0 -p tcp -m multiport --dports 80,443 -j ORIGIN-LOCK" "$W/fw/DOCKER-USER"' 'grep -qx -- "-j HERMES-NO-LAN" "$W/fw/DOCKER-USER"'

run ensure
t "locked: cron changes nothing" '[ "$RC" = 0 ]' locked '! logged iptables' '! logged reload' '[ ! -s "$W/out" ]'
rm "$W/fw/ORIGIN-LOCK"
echo '-j HERMES-NO-LAN' >"$W/fw/DOCKER-USER"
run ensure
t "after a reboot: cron puts the lock back" '[ "$RC" = 0 ]' locked '[ "$(wc -l <"$W/fw/ORIGIN-LOCK")" = 16 ]'
sed -i 3d "$W/fw/ORIGIN-LOCK"
run ensure
t "a rule gone missing: cron writes the chain again" '[ "$RC" = 0 ]' '[ "$(wc -l <"$W/fw/ORIGIN-LOCK")" = 16 ]' '[ "$(grep -c ORIGIN-LOCK "$W/fw/DOCKER-USER")" = 1 ]'
: >"$W/dns"
run ensure
t "DNS silent: the lock stays" '[ "$RC" = 0 ]' locked '[ "$(st)" = locked ]'

dns 104.16.0.1
sed -i "s/^web.test .*/web.test $OWN/" "$W/dns"
run ensure
t "a name points here while locked: opens by itself and alerts" '[ "$RC" = 0 ]' open_ '[ "$(st)" = open ]' '[ -e "$ON" ]' 'logged alert'

dns 104.16.0.1
run lock
run unlock FAKE_NO_SUDO=1
t "the firewall does not answer: unlock says so, never OPEN, and alerts" '[ "$RC" = 1 ]' locked '! said OPEN' 'logged alert' 'said "By hand: sudo iptables -D DOCKER-USER -i eth0"'
dns "$OWN"
run ensure FAKE_NO_SUDO=1
t "it still does not answer and the clouds are grey: the trust is not ended" '[ "$RC" = 1 ]' locked '[ -e "$ON" ]' '[ "$(st)" = open ]'
run ensure
t "it answers again: cron opens the lock that was left standing" '[ "$RC" = 0 ]' open_
dns 104.16.0.1
run lock
dns "$OWN"
run ensure FAKE_NO_SUDO=1
t "names point here, locked, and the firewall does not answer: alerts" '[ "$RC" = 1 ]' '[ "$(st)" = locked ]' 'logged alert' 'said "so they are down"'
run lock FAKE_NO_SUDO=1
t "lock pressed again in that state: the wall is not forgotten" '[ "$RC" = 1 ]' locked '[ -e "$ON" ]' '[ "$(st)" = open ]'
run ensure
t "and cron opens it once the firewall answers" '[ "$RC" = 0 ]' open_
run status FAKE_NO_SUDO=1
t "status never calls a silent firewall open" 'said "firewall: no answer"'
dns 104.16.0.1
run unlock
t "unlock opens at once and keeps the trust while the clouds are orange" '[ "$RC" = 0 ]' open_ '[ "$(st)" = open ]' '[ -e "$ON" ]'
run ensure
t "clouds still orange: the trust stays" '[ "$(st)" = open ]' '[ -e "$ON" ]'
dns "$OWN"
run ensure
t "clouds grey, first run: the trust stays for old answers" '[ "$(st)" = closing ]' '[ -e "$ON" ]'
run ensure
t "clouds grey, second run: the trust is gone and the switch is off" '[ "$(st)" = off ]' '[ ! -e "$ON" ]' 'logged "reload trust=off"'

# The buttons and the cron line exist, and a running deploy cannot hold the switch up.
D=.github/workflows/deploy.yml
t "deploy.yml has the three modes, each outside the deploy queue" \
  '( for m in lock unlock status; do grep -qE "^ +origin-$m,$" "$D" && grep -qF "origin-$m) echo \"run=bash scripts/origin-lock.sh $m\"" "$D" || exit 1; done )' \
  'grep -qF "startsWith(github.event.inputs.mode, '"'origin-'"') && github.event.inputs.mode || '"'deploy-prod'"'" "$D"'
t "host cron runs it every 5 minutes" 'grep -qE "^\*/5 .*bash scripts/origin-lock.sh ensure" scripts/install-host-cron.sh'
exit "$fails"
