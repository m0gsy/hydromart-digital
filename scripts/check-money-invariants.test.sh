#!/usr/bin/env bash
# Proof that scripts/check-money-invariants.sh cannot write, and that it alerts and exits as promised.
#
#   bash scripts/check-money-invariants.test.sh
#
# Needs no database and no Docker: a fake `docker` and a fake `curl` stand in, so it runs on any CI machine.
set -uo pipefail
cd "$(dirname "$0")/.."

TARGET=scripts/check-money-invariants.sh
fails=0
ok() { echo "  ok   $1"; }
bad() {
  echo "  FAIL $1"
  fails=$((fails + 1))
}
[ -f "$TARGET" ] || {
  echo "FAIL — $TARGET is missing."
  exit 1
}

# Comments and echo lines stripped first, so the script's own explanation cannot trip the gate.
code() { grep -vE '^[[:space:]]*#' "$1" | grep -vE '^[[:space:]]*(say|echo)[[:space:]]'; }
# create temp table is allowed (session-scoped); every other write verb is not.
WRITES='(insert[[:space:]]+into|update[[:space:]]+"?[a-z_]+"?[[:space:]]+set|delete[[:space:]]+from|truncate|drop[[:space:]]+(table|column)|alter[[:space:]]+table|create[[:space:]]+(table|index|view)|--(apply|write|fix|repair|execute))'

if code "$TARGET" | grep -inE "$WRITES" >/dev/null; then
  bad "a write statement or apply flag is present"
else ok "no write verb, no apply flag (only TEMP tables)"; fi
code "$TARGET" | grep -iE 'create[[:space:]]+temp[[:space:]]+table' >/dev/null && ok "its scratch tables are TEMP" || bad "no TEMP table found"
bash -n "$TARGET" 2>/dev/null && ok "the script parses" || bad "the script does not parse"

WORK="$(mktemp -d)"
trap 'rm -rf "$WORK"' EXIT
cp "$TARGET" "$WORK/probe.sh"
printf '\nq "UPDATE loans SET principal = 0;"\n' >> "$WORK/probe.sh"
code "$WORK/probe.sh" | grep -inE "$WRITES" >/dev/null && ok "the grep catches an UPDATE added to a copy" || bad "an UPDATE was NOT caught; the gate proves nothing"

# every class id is in the script's SQL (a dropped or renamed class must fail the build)
# `select '<id>'` is the query branch itself: the VALUES list alone must not satisfy this.
for c in A1 A2 A3 B1 B2 B3 C P1 H1 H2; do
  grep -qE "select '$c'" "$TARGET" && ok "class $c has its own query branch" || bad "class $c has no query branch in the SQL"
done
# C is the D1 rule: an HQ-approved refund after the deposit, or a counter-paid sale, is not courier cash refunded by the cancel
{ grep -q 'not p.counter' "$TARGET" && grep -q "p.approval = 'NONE'" "$TARGET"; } &&
  ok "C leaves out counter-paid sales and refunds HQ decided" || bad "C would page on the D1 flow working (HQ approval) or on counter cash"
# A1 is not the HQ refund queue: a refund waiting for approval, inside its promised date, is the flow working
{ grep -q "and not (p.approval = 'PENDING' and coalesce(p.due > " "$TARGET" && grep -q 'refundDueAt' "$TARGET"; } &&
  ok "A1 leaves out refunds still waiting on HQ, and counts them once overdue" || bad "A1 would page on a refund the HQ queue is holding as designed"
# the window follows the event time, and psql stops on the first error
grep -q 'updatedAt' "$TARGET" && grep -q 'ON_ERROR_STOP=1' "$TARGET" && ok "event-time window and ON_ERROR_STOP" || bad "updatedAt or ON_ERROR_STOP missing"

# --- behaviour with a fake docker -------------------------------------------
mkdir -p "$WORK/bin"
cat > "$WORK/bin/docker" <<'FAKE'
#!/usr/bin/env bash
# docker exec [-i] [-e X] <container> psql ... -d <db> [-c sql]  |  docker exec <c> true  |  docker exec <c> rm ...
[ "${FAKE_DOWN:-}" = 1 ] && exit 1
args="$*"
case "$args" in
  *" psql "*)
    db="$(printf '%s' "$args" | sed -E 's/.* -d ([a-z_]+).*/\1/')"
    if [ "${FAKE_FAIL_DB:-}" = "$db" ]; then cat >/dev/null; echo "ERROR: boom" >&2; exit 3; fi
    case "$db" in
      hydromart_order)
        cat >/dev/null
        if [ -n "${FAKE_ORDER_RAW+x}" ]; then printf '%s\n' "$FAKE_ORDER_RAW"; else
          for c in A1 A2 A3 B1 B2 B3 C; do
            l="$(printf '%s\n' "${FAKE_ORDER:-}" | grep "^$c|")"
            printf '%s\n' "${l:-$c|0|0|0|0}"
          done
        fi ;;
      hydromart_payout) printf '%s\n' "${FAKE_P1:-P1|0|0|0|0}" ;;
      hydromart_hr) case "$args" in *loan_requests*) printf '%s\n' "${FAKE_H1:-H1|0|0|0|0}" ;; *) printf '%s\n' "${FAKE_H2:-H2|0|0|0|0}" ;; esac ;;
    esac ;;
esac
exit 0
FAKE
cat > "$WORK/bin/curl" <<'FAKE'
#!/usr/bin/env bash
printf '%s\n' "$*" >> "$FAKE_CURL_LOG"
[ "${FAKE_CURL_FAIL:-}" = 1 ] && exit 22
exit 0
FAKE
chmod +x "$WORK/bin/docker" "$WORK/bin/curl"
run() { PATH="$WORK/bin:$PATH" ALERT_WEBHOOK_URL=http://x FAKE_CURL_LOG="$WORK/curl.log" bash "$TARGET" 2>&1; }

: > "$WORK/curl.log"
out="$(FAKE_ORDER='A1|3|150000|0|0' run)"; rc=$?
{ [ "$rc" = 0 ] && [ ! -s "$WORK/curl.log" ] && printf '%s' "$out" | grep 'A1 all=3 rp=150000 last48h=0' >/dev/null; } &&
  ok "old rows only: logged all-time, exit 0, NO alert" || bad "old-only rows: rc=$rc alert=$(cat "$WORK/curl.log")"

: > "$WORK/curl.log"
out="$(FAKE_ORDER='C|2|90000|1|40000' run)"; rc=$?
{ [ "$rc" = 0 ] && grep -q '"content"' "$WORK/curl.log" && grep -q 'C Pengiriman gagal' "$WORK/curl.log" && grep -q 'Rp 40000' "$WORK/curl.log"; } &&
  ok "an order-side row in the window: alert with class, count and rupiah, exit 0" || bad "window row: rc=$rc"

: > "$WORK/curl.log"
out="$(FAKE_ORDER='C|4|36000|1|9000|HM-20261203-1000066' run)"; rc=$?
{ [ "$rc" = 0 ] && grep -q 'Rp 9000 (HM-20261203-1000066)' "$WORK/curl.log" && printf '%s' "$out" | grep 'orders=HM-20261203-1000066' >/dev/null; } &&
  ok "the alert and the log name the orders in the window" || bad "order numbers: rc=$rc alert=$(cat "$WORK/curl.log")"

: > "$WORK/curl.log"
out="$(FAKE_P1='P1|1|500000|1|500000' run)"; rc=$?
{ [ "$rc" = 0 ] && grep -q 'P1 Tagihan mitra' "$WORK/curl.log" && grep -q 'Rp 500000' "$WORK/curl.log"; } && ok "a P1 row in the window alerts" || bad "P1 alert: rc=$rc"

: > "$WORK/curl.log"
out="$(FAKE_H2='H2|2|8000000|1|4000000' run)"; rc=$?
{ [ "$rc" = 0 ] && grep -q 'H2 Pinjaman kembar' "$WORK/curl.log"; } && ok "an H2 row in the window alerts" || bad "H2 alert: rc=$rc"

: > "$WORK/curl.log"
out="$(run)"; rc=$?
{ [ "$rc" = 0 ] && [ ! -s "$WORK/curl.log" ] && [ "$(printf '%s\n' "$out" | grep -c 'money-invariants')" = 10 ]; } &&
  ok "nothing found: ten zero lines, no alert, exit 0" || bad "clean run: rc=$rc"

out="$(FAKE_DOWN=1 run)"; rc=$?
[ "$rc" = 2 ] && ok "Postgres unreachable: exit 2" || bad "unreachable: rc=$rc"

for db in hydromart_order hydromart_payout hydromart_hr hydromart_payment hydromart_delivery; do
  out="$(FAKE_FAIL_DB=$db run)"; rc=$?
  { [ "$rc" = 2 ] && printf '%s' "$out" | grep '^!!' >/dev/null && ! printf '%s' "$out" | grep 'money-invariants' >/dev/null; } &&
    ok "psql fails on $db: '!!' line, exit 2, no zeros printed" || bad "$db failure: rc=$rc out=$out"
done

out="$(FAKE_ORDER_RAW='A1|0|0|0|0' run)"; rc=$?
{ [ "$rc" = 2 ] && printf '%s' "$out" | grep 'returned no row' >/dev/null; } && ok "a class with no row is a failure, not a zero" || bad "missing class: rc=$rc"

: > "$WORK/curl.log"
out="$(FAKE_ORDER='A1|1|100|1|100' FAKE_CURL_FAIL=1 run)"; rc=$?
{ [ "$rc" = 0 ] && printf '%s' "$out" | grep 'alert gagal terkirim' >/dev/null; } && ok "a failed alert is said out loud, exit 0" || bad "curl failure: rc=$rc"

echo
if [ "$fails" -eq 0 ]; then
  echo "PASS — the money-invariant check is read-only, alerts only on recent rows, and exits as promised."
  exit 0
fi
echo "FAIL — $fails assertion(s) above."
exit 1
