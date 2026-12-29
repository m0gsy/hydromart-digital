#!/usr/bin/env bash
# F-014: the box's half of the flood switch. Cloudflare's half is the orange cloud on every DNS record,
# which a person clicks. Who presses what, and in which order: docs/RUNBOOK_DDOS.md.
#
#   bash scripts/origin-lock.sh lock     # before the clouds go orange: waits for them, then locks
#   bash scripts/origin-lock.sh unlock   # before the clouds go grey: opens at once, cron tidies up. Also
#                                        # stops a `lock` that is still waiting
#   bash scripts/origin-lock.sh ensure   # host cron, every 5 minutes; silent when there is nothing to do
#   bash scripts/origin-lock.sh status   # reads only
#
# Two things:
#   trust   Caddy takes the visitor's address from Cloudflare (infra/caddy/behind-cloudflare/on.caddy
#           imports cloudflare-ips.caddy). On BEFORE the clouds, or every visitor shares a few rate
#           limits. Off once the names point here again, or anybody can forge an address (the why is in
#           cloudflare-ips.caddy).
#   lock    TCP 80 and 443 from outside only from Cloudflare: the chain ORIGIN-LOCK, jumped to from
#           DOCKER-USER, which Docker keeps for us and which sees a published port after its rewrite. Only
#           what comes in on the outside interface: containers and the box itself are not touched. IPv4
#           only: the box has no public IPv6 address and the names have no AAAA record.
#
# A lock while a name still points here is an outage for that name. So `lock` refuses until no name does,
# and `ensure` opens it again (and alerts) when one does later. A silent DNS changes nothing.
#
# .deploy/origin-lock holds the state, written BEFORE each step, so a run that dies halfway is finished or
# undone by cron: waiting (a `lock` is under way), locked, open (trust only), closing (every name pointed
# here once; the next run ends it, so visitors with an old DNS answer have had their time). No file: off.
#
# Exit: 0 done, or nothing to do · 1 not done, and why.
set -euo pipefail
cd "$(dirname "$0")/.."
# shellcheck source=scripts/lib/deploy-common.sh
. scripts/lib/deploy-common.sh

CHAIN=ORIGIN-LOCK
STATE=.deploy/origin-lock
TRUST=infra/caddy/behind-cloudflare/on.caddy
WAIT="${ORIGIN_LOCK_WAIT:-900}" # seconds `lock` waits for the clouds
TTL="${ORIGIN_LOCK_TTL:-300}"   # seconds a resolver may keep the old answer (Cloudflare's "Auto")

say() { echo "[origin-lock] $*"; }
fail() {
  say "!! $1"
  exit 1
}
# For what shuts visitors out: also to the ops channel. Only plain characters may reach its JSON.
cry() {
  alert_once origin-lock "origin lock: $(printf '%s' "$1" | tr -cd '[:alnum:] .,:;_-' | cut -c1-300)"
  fail "$1"
}
state() { cat "$STATE" 2>/dev/null || true; }
# Off: nothing is left standing, and the next trouble is news again.
forget_state() {
  rm -f .deploy/origin-lock
  alert_clear origin-lock
  alert_clear origin-lock-open
}
env_of() { tr -d '\r' <.env 2>/dev/null | sed -n "s/^$1=//p" | head -1 || true; }
ipt() { sudo -n iptables -w "$@"; }

mode="${1:-}"
case "$mode" in
  lock | unlock | ensure | status) ;;
  *) fail "usage: origin-lock.sh lock | unlock | ensure | status" ;;
esac
# Off, and never switched on: cron's usual run ends here, before sudo or DNS.
[ "$mode" != ensure ] || [ -n "$(state)" ] || exit 0

WEB_DOMAIN="$(env_of WEB_DOMAIN)"
API_DOMAIN="$(env_of API_DOMAIN)"
[ -n "$WEB_DOMAIN" ] && [ -n "$API_DOMAIN" ] || fail "WEB_DOMAIN and API_DOMAIN are not both in .env"
EXT_IF="$(ip -4 route show default | sed -n 's/.* dev \([^ ]*\).*/\1/p' | head -1)"
[[ "$EXT_IF" =~ ^[a-z0-9.@_-]+$ ]] || fail "could not read the outside interface from the default route"
OWN="$(ip -4 -o addr show dev "$EXT_IF" | awk '{ sub("/.*", "", $4); print $4 }')"
[ -n "$OWN" ] || fail "$EXT_IF has no IPv4 address"
JUMP=(-i "$EXT_IF" -p tcp -m multiport --dports 80,443 -j "$CHAIN")

# Sorts every public name into DIRECT (points at this box), PROXIED (somewhere else) or SILENT (no
# answer). Asked of 1.1.1.1, not of the box's resolver, which may hold an old answer.
look() {
  DIRECT='' PROXIED='' SILENT=''
  local h ips
  while read -r h; do
    ips="$(dig +short +time=3 +tries=2 A "$h" @1.1.1.1 2>/dev/null </dev/null | grep -E '^[0-9.]+$' || true)"
    if [ -z "$ips" ]; then
      SILENT+=" $h"
    elif grep -qxF -- "$OWN" <<<"$ips"; then
      DIRECT+=" $h"
    else
      PROXIED+=" $h"
    fi
  done < <(public_hosts)
}

caddy_reload() {
  local id _
  id="$(docker ps -q --filter label=com.docker.compose.project=hydromart --filter label=com.docker.compose.service=caddy | head -1)"
  [ -n "$id" ] || return 1
  for _ in 1 2 3; do
    docker exec "$id" caddy reload --config /etc/caddy/Caddyfile --force >/dev/null 2>&1 && return 0
    sleep "${ORIGIN_LOCK_PAUSE:-5}"
  done
  return 1
}
write_trust() { mkdir -p infra/caddy/behind-cloudflare && echo 'import ../cloudflare-ips.caddy' >"$TRUST"; }
drop_trust() { rm -f infra/caddy/behind-cloudflare/on.caddy; }
# Both always reload, also when the file is already as wanted: a run that died between the file and the
# reload left Caddy with the old config. A change Caddy did not take is put back.
trust_on() {
  local had=''
  [ ! -f "$TRUST" ] || had=1
  write_trust || return 1
  if ! caddy_reload; then
    [ -n "$had" ] || drop_trust
    return 1
  fi
  say "trust: Caddy takes the visitor's address from Cloudflare"
}
trust_off() {
  drop_trust || return 1
  if ! caddy_reload; then
    write_trust
    return 1
  fi
  say "trust: off, the visitor is whoever opens the connection"
}

lock_on() {
  local ranges want have r
  ranges="$(grep -v '^#' infra/caddy/cloudflare-ips.caddy | grep -oE '([0-9]{1,3}\.){3}[0-9]{1,3}/[0-9]{1,2}' || true)"
  # Cloudflare publishes 15. A list cut short would lock real visitors out.
  if [ "$(grep -c . <<<"$ranges")" -lt 10 ]; then
    say "!! cloudflare-ips.caddy names too few IPv4 ranges"
    return 1
  fi
  if ! have="$(ipt -S 2>&1)"; then
    say "!! iptables did not answer: $(tail -1 <<<"$have")"
    return 1
  fi
  if ! grep -qx -- '-N DOCKER-USER' <<<"$have"; then
    say "!! no DOCKER-USER chain yet (docker is starting)"
    return 1
  fi
  want="-N $CHAIN"
  for r in $ranges; do want+=$'\n'"-A $CHAIN -s $r -j RETURN"; done
  want+=$'\n'"-A $CHAIN -j DROP"
  if [ "$(awk -v c="$CHAIN" '($1 == "-N" || $1 == "-A") && $2 == c' <<<"$have")" != "$want" ]; then
    # DROP goes in last: a chain that is only half written lets everybody in, not nobody.
    ipt -N "$CHAIN" 2>/dev/null || ipt -F "$CHAIN" || return 1
    for r in $ranges; do ipt -A "$CHAIN" -s "$r" -j RETURN || return 1; done
    ipt -A "$CHAIN" -j DROP || return 1
    say "lock: wrote $CHAIN"
  fi
  if ! ipt -C DOCKER-USER "${JUMP[@]}" 2>/dev/null; then
    ipt -I DOCKER-USER 1 "${JUMP[@]}" || return 1
    say "lock: ports 80 and 443 on $EXT_IF answer Cloudflare only"
  fi
}
# What the firewall says, or nothing and 1 when it did not answer: never take silence for an open door.
wall() {
  local have
  have="$(ipt -S 2>/dev/null)" || return 1
  if grep -qE -- "^-A DOCKER-USER .*-j $CHAIN\$" <<<"$have"; then echo locked; else echo open; fi
}
lock_off() {
  wall >/dev/null || return 1
  while ipt -C DOCKER-USER "${JUMP[@]}" 2>/dev/null; do
    ipt -D DOCKER-USER "${JUMP[@]}" || return 1
  done
  if ipt -S "$CHAIN" >/dev/null 2>&1; then
    ipt -F "$CHAIN" || return 1
    ipt -X "$CHAIN" || return 1
  fi
  [ "$(wall)" = open ] || return 1
  say "lock: off, ports 80 and 443 answer everybody"
}

if [ "$mode" = status ]; then
  look
  now="$(state)"
  trust=off
  [ ! -f "$TRUST" ] || trust=on
  say "state: ${now:-off} · trust: $trust · firewall: $(wall || echo 'no answer (sudo iptables)')"
  say "points here:${DIRECT:- none} · proxied:${PROXIED:- none} · no answer:${SILENT:- none}"
  exit 0
fi

# `lock` is told to stop by a state that is no longer `waiting`. It looks every 10 seconds.
stopped() { [ "$(state)" != waiting ]; }
pause() { # <seconds>
  local left="$1"
  while [ "$left" -gt 0 ] && ! stopped; do
    sleep 10
    left=$((left - 10))
  done
}
# Before the queue below: a waiting `lock` holds it.
[ "$mode" != unlock ] || [ -z "$(state)" ] || echo open >"$STATE"

# One at a time. `lock` keeps this while it waits for the clouds, so cron cannot end the trust meanwhile.
mkdir -p .deploy
exec 8>>.deploy/origin-lock.flock
if [ "$mode" = ensure ]; then
  flock -n 8 || exit 0
else
  flock -w 120 8 || fail "another run holds .deploy/origin-lock.flock"
fi

case "$mode" in
  lock)
    if [ "$(state)" = locked ] && [ "$(wall || true)" = locked ]; then
      say "LOCKED already; cron keeps it that way"
      exit 0
    fi
    before="$(state)"
    echo waiting >"$STATE"
    if ! trust_on; then
      if [ -n "$before" ]; then echo open >"$STATE"; else forget_state; fi
      fail "Caddy did not take the Cloudflare list, so nothing was switched"
    fi
    say "ready: turn every cloud orange now (waiting up to $((WAIT / 60)) minutes)"
    left="$WAIT"
    look
    while [ -n "$DIRECT$SILENT" ] && [ "$left" -gt 0 ] && ! stopped; do
      pause 10
      left=$((left - 10))
      look
    done
    ! stopped || fail "stopped by origin-unlock, not locked"
    if [ -n "$DIRECT$SILENT" ]; then
      # Some clouds are orange: their visitors need the trust. None is: back to where it began, but only when
      # the firewall says it is open: without a state cron never looks at it again.
      if [ -z "$PROXIED$SILENT" ] && [ "$(wall || true)" = open ] && trust_off; then forget_state; else echo open >"$STATE"; fi
      fail "not locked. Still pointing here:${DIRECT:- none}. No answer:${SILENT:- none}"
    fi
    say "every name goes through Cloudflare; $TTL seconds for old DNS answers to run out"
    pause "$TTL"
    ! stopped || fail "stopped by origin-unlock, not locked"
    look
    if [ -n "$DIRECT" ]; then
      echo open >"$STATE"
      fail "not locked: these names point here again:$DIRECT"
    fi
    echo locked >"$STATE"
    if ! lock_on; then
      lock_off || cry "the firewall was not set, or only half, and could not be opened again; cron keeps trying"
      echo open >"$STATE"
      fail "the firewall was not set. The clouds and the trust are on, so visitors are served"
    fi
    alert_clear origin-lock
    alert_clear origin-lock-open
    say "LOCKED"
    ;;
  unlock)
    lock_off || cry "could not open the firewall. By hand: sudo iptables -D DOCKER-USER ${JUMP[*]}"
    [ -z "$(state)" ] || echo open >"$STATE"
    say "OPEN: turn every cloud grey now. The trust goes off by itself within 15 minutes after that"
    ;;
  ensure)
    look
    case "$(state)" in
      locked)
        if [ -n "$DIRECT" ]; then
          lock_off || cry "these names point here and the firewall could not be opened, so they are down:$DIRECT"
          echo open >"$STATE"
          alert_once origin-lock "origin lock opened by itself, these names point straight at the server:$DIRECT"
        else
          [ -f "$TRUST" ] || trust_on || say "!! Caddy did not take the Cloudflare list; the next run tries again"
          lock_on || fail "the lock could not be put back; the next run tries again"
        fi
        ;;
      waiting | open | closing)
        # Not locked, says the state, so no wall may stand: it would shut out everybody once the clouds are
        # grey. And the trust never ends before that is certain.
        [ "$(wall || true)" = open ] || lock_off || cry "the state is '$(state)' but the firewall could not be read or opened"
        if [ -n "$PROXIED$SILENT" ]; then
          if [ "$(state)" != open ]; then
            trust_on || fail "Caddy did not take the Cloudflare list; the next run tries again"
            echo open >"$STATE"
          fi
          # Half on for long is nobody's plan: anybody may reach the server, and Cloudflare is believed.
          [ -z "$(find "$STATE" -mmin +60)" ] ||
            alert_once origin-lock-open "origin lock half on for over an hour. Through Cloudflare:$PROXIED. Straight here:$DIRECT. No answer:$SILENT"
        elif [ "$(state)" != closing ]; then
          echo closing >"$STATE"
        else
          trust_off || fail "Caddy did not reload, so it still trusts Cloudflare; the next run tries again"
          forget_state
        fi
        ;;
      *) fail "$STATE holds '$(state)', not a state" ;;
    esac
    ;;
esac
