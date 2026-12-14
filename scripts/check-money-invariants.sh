#!/usr/bin/env bash
# Daily money-invariant check: rows where two services disagree about the same money.
#
#   bash scripts/check-money-invariants.sh
#
# The 3 Dec 2026 sweep found payments PAID on cancelled orders, deliveries FAILED under live
# orders, courier cash refunded by the cancel, VOID bills that were paid, approved loan requests
# with no loan. Each was a code path; this is the alarm that says the next one happened.
#
# READ ONLY. Every statement is a SELECT, or a TEMP table that dies with the psql session
# (nothing persistent is created). `check-money-invariants.test.sh` fails on any write verb.
#
# Classes (Indonesian label in the alert):
#   A1 order CANCELLED/VOIDED but payment PAID        A2 order DELIVERED/COMPLETED but payment fully REFUNDED
#   A3 order in flight but payment REFUNDED           B1 delivery FAILED but order not CANCELLED
#   B2 delivery RESCHEDULED but order not PREPARING/CANCELLED   B3 delivery DELIVERED but order CANCELLED
#   C  delivery FAILED, collected CASH refunded by the cancel   P1 partner bill VOID but paid
#   H1 loan request APPROVED without a loan           H2 same employee + principal loans within 24 h
#
# A1 leaves out a refund that is waiting in the HQ queue and not past the date promised: above the
# approval threshold a cancel KEEPS the payment PAID (refundApproval PENDING) until HQ decides, so
# that is the flow working. Past refundDueAt it counts again, and the 48 h window runs from there.
# C is the D1 rule exactly: courier-held cash (CASH, PAID, no depotId) that went REFUNDED with no
# HQ decision (refundApproval NONE) and no courier saying he handed it back. Since D1 the cancel
# parks that refund in the HQ queue, and HQ approving it after the deposit (APPROVED) is the flow
# working, not breaking. A counter-paid sale (depotId set) was never in a courier's hands.
# The alert names the orders in the window, so it can be acted on from the message alone.
#
# Output: one line per class (the cron appends it to /var/log/hydromart-ops-checks.log), with the
# ALL-TIME count, so history stays visible. ALERT_WEBHOOK_URL gets a message only for rows made in
# the last WINDOW_HOURS (48), so resolved history does not page every morning.
# Window clock = the EVENT time: the latest updatedAt among the order, payment and delivery rows
# involved (A/B/C); the bill's paidAt (P1: partner_bills has no updatedAt or voidedAt); createdAt (H1/H2).
#
# Exit: 0 = ran (findings are not a failure); 2 = cannot reach Postgres OR any query failed: an alarm
# never prints zeros it did not measure.
set -uo pipefail

CONTAINER="${PG_CONTAINER:-hydromart-postgres}"
PG_USER="${PG_USER:-hydromart}"
WINDOW_HOURS=48

W="interval '${WINDOW_HOURS} hours'"

# pg <db> [psql args]: SQL on stdin or via -c. The payout and hr checks are pure SELECTs, so they
# run with the session forced read only (PG_RO=1).
pg() {
  local db="$1"
  shift
  local env=()
  [ "${PG_RO:-}" = 1 ] && env=(-e "PGOPTIONS=-c default_transaction_read_only=on")
  docker exec -i "${env[@]}" "$CONTAINER" psql -U "$PG_USER" -X -q -At -F '|' -v ON_ERROR_STOP=1 -d "$db" "$@"
}

fail() {
  echo "!! $1"
  exit 2
}

alert() {
  local url="${ALERT_WEBHOOK_URL:-}"
  [ -z "$url" ] && return 0
  local host text
  host="$(hostname 2>/dev/null || echo host)"
  text="🚨 Hydromart invarian uang di ${host}: $1"
  text="${text//\\/\\\\}"
  text="${text//\"/\\\"}"
  curl -fsS -m 10 -X POST -H 'content-type: application/json' \
    --data "{\"text\":\"${text}\",\"content\":\"${text}\"}" "$url" >/dev/null 2>&1 || echo "!! alert gagal terkirim"
}

if ! docker exec "$CONTAINER" true </dev/null >/dev/null 2>&1; then
  echo "!! cannot reach Postgres container '$CONTAINER'. Set PG_CONTAINER, or run this on the box."
  exit 2
fi

# Cross-database: export the other services' rows, load them into TEMP tables of the order DB.
docker exec "$CONTAINER" rm -f /tmp/mi_pay.csv /tmp/mi_dlv.csv </dev/null >/dev/null 2>&1
pg hydromart_payment -c "\copy (select \"orderId\", method, status, amount, coalesce(\"refundedAmount\",0), coalesce(\"refundReason\",''), (\"paidAt\" is not null), \"updatedAt\", (\"depotId\" is not null), \"refundApproval\", \"refundDueAt\" from payments where status in ('PAID','REFUNDED')) to '/tmp/mi_pay.csv' csv" </dev/null >/dev/null ||
  fail "payment export failed"
pg hydromart_delivery -c "\copy (select \"orderId\", status, \"updatedAt\" from deliveries) to '/tmp/mi_dlv.csv' csv" </dev/null >/dev/null ||
  fail "delivery export failed"

# One row per class, always (VALUES left-joined to the counts): a MISSING row means the query
# failed, a zero row means it measured nothing wrong.
# class|count all-time|rupiah all-time|count in window|rupiah in window|order numbers in window
ROWS="$(pg hydromart_order <<SQL
create temp table pay(order_id uuid, method text, status text, amount numeric, refunded numeric, reason text, paid bool, upd timestamp, counter bool, approval text, due timestamp);
\copy pay from '/tmp/mi_pay.csv' csv
create temp table dlv(order_id uuid, status text, upd timestamp);
\copy dlv from '/tmp/mi_dlv.csv' csv
select c.cls, count(x.cls), coalesce(sum(x.idr),0)::bigint, count(x.cls) filter (where x.recent), coalesce(sum(x.idr) filter (where x.recent),0)::bigint,
       coalesce(string_agg(x.ref, ' ' order by x.ref) filter (where x.recent), '')
from (values ('A1'),('A2'),('A3'),('B1'),('B2'),('B3'),('C')) c(cls)
left join (
  select 'A1' cls, p.amount idr, greatest(o."updatedAt", p.upd, case when p.approval = 'PENDING' then p.due end) > (now() at time zone 'utc') - ${W} recent, o."orderNumber" ref
    from orders o join pay p on p.order_id = o.id where o.status in ('CANCELLED','VOIDED') and p.status = 'PAID'
      and not (p.approval = 'PENDING' and coalesce(p.due > (now() at time zone 'utc'), false))
  union all
  select 'A2', p.refunded, greatest(o."updatedAt", p.upd) > (now() at time zone 'utc') - ${W}, o."orderNumber"
    from orders o join pay p on p.order_id = o.id where o.status in ('DELIVERED','COMPLETED') and p.status = 'REFUNDED' and p.refunded >= p.amount
  union all
  select 'A3', p.refunded, greatest(o."updatedAt", p.upd) > (now() at time zone 'utc') - ${W}, o."orderNumber"
    from orders o join pay p on p.order_id = o.id where o.status in ('CREATED','CONFIRMED','PREPARING','DRIVER_ASSIGNED','PICKED_UP','ON_DELIVERY') and p.status = 'REFUNDED'
  union all
  select 'B1', 0, greatest(o."updatedAt", d.upd) > (now() at time zone 'utc') - ${W}, o."orderNumber"
    from dlv d join orders o on o.id = d.order_id where d.status = 'FAILED' and o.status <> 'CANCELLED'
  union all
  select 'B2', 0, greatest(o."updatedAt", d.upd) > (now() at time zone 'utc') - ${W}, o."orderNumber"
    from dlv d join orders o on o.id = d.order_id where d.status = 'RESCHEDULED' and o.status not in ('PREPARING','CANCELLED')
  union all
  select 'B3', 0, greatest(o."updatedAt", d.upd) > (now() at time zone 'utc') - ${W}, o."orderNumber"
    from dlv d join orders o on o.id = d.order_id where d.status = 'DELIVERED' and o.status = 'CANCELLED'
  union all
  select 'C', p.refunded, greatest(o."updatedAt", d.upd, p.upd) > (now() at time zone 'utc') - ${W}, o."orderNumber"
    from dlv d join pay p on p.order_id = d.order_id join orders o on o.id = d.order_id
   where d.status = 'FAILED' and p.method = 'CASH' and p.status = 'REFUNDED' and p.paid
     and not p.counter and p.approval = 'NONE' and p.reason not like 'Kurir mengembalikan tunai%'
) x on x.cls = c.cls group by c.cls order by c.cls;
SQL
)" || {
  docker exec "$CONTAINER" rm -f /tmp/mi_pay.csv /tmp/mi_dlv.csv </dev/null >/dev/null 2>&1
  fail "order-database check failed"
}
docker exec "$CONTAINER" rm -f /tmp/mi_pay.csv /tmp/mi_dlv.csv </dev/null >/dev/null 2>&1

P1="$(PG_RO=1 pg hydromart_payout -c "select 'P1', count(*), coalesce(sum(\"totalIdr\"),0)::bigint, count(*) filter (where \"paidAt\" > (now() at time zone 'utc') - ${W}), coalesce(sum(\"totalIdr\") filter (where \"paidAt\" > (now() at time zone 'utc') - ${W}),0)::bigint from partner_bills where status = 'VOID' and \"paidAt\" is not null" </dev/null)" || fail "payout check (P1) failed"
H1="$(PG_RO=1 pg hydromart_hr -c "select 'H1', count(*), coalesce(sum(amount),0)::bigint, count(*) filter (where \"createdAt\" > (now() at time zone 'utc') - ${W}), coalesce(sum(amount) filter (where \"createdAt\" > (now() at time zone 'utc') - ${W}),0)::bigint from loan_requests where status = 'APPROVED' and \"loanId\" is null" </dev/null)" || fail "hr check (H1) failed"
H2="$(PG_RO=1 pg hydromart_hr -c "select 'H2', count(*), coalesce(sum(b.principal),0)::bigint, count(*) filter (where b.\"createdAt\" > (now() at time zone 'utc') - ${W}), coalesce(sum(b.principal) filter (where b.\"createdAt\" > (now() at time zone 'utc') - ${W}),0)::bigint from loans a join loans b on a.\"employeeId\" = b.\"employeeId\" and a.principal = b.principal and a.id < b.id and abs(extract(epoch from a.\"createdAt\" - b.\"createdAt\")) < 86400" </dev/null)" || fail "hr check (H2) failed"
ROWS="$ROWS
$P1
$H1
$H2"

LABELS="A1|Order batal tapi pembayaran masih PAID
A2|Order selesai tapi pembayaran sudah REFUND penuh
A3|Order berjalan tapi pembayaran sudah REFUND
B1|Pengiriman GAGAL tapi order belum batal
B2|Pengiriman dijadwal ulang tapi order bukan PREPARING/batal
B3|Pengiriman terkirim tapi order batal
C|Pengiriman gagal, tunai kurir direfund oleh pembatalan
P1|Tagihan mitra VOID tapi sudah dibayar
H1|Pengajuan pinjaman disetujui tanpa pinjaman
H2|Pinjaman kembar (karyawan dan pokok sama dalam 24 jam)"

# Every class must have answered, before anything is printed or alerted.
while IFS='|' read -r cls _; do
  printf '%s\n' "$ROWS" | grep -q "^${cls}|" || fail "class ${cls} returned no row (query failed or was cut short)"
done <<<"$LABELS"

MSG=""
while IFS='|' read -r cls label; do
  line="$(printf '%s\n' "$ROWS" | grep "^${cls}|" | head -1)"
  IFS='|' read -r _ n idr nw idrw refs <<<"$line"
  # The first five order numbers: enough to open them in HQ, short enough for one chat line.
  refs="$(printf '%s' "${refs:-}" | cut -d' ' -f1-5)"
  echo "$(date -u '+%Y-%m-%dT%H:%M:%SZ') money-invariants $cls all=${n} rp=${idr} last${WINDOW_HOURS}h=${nw} rp=${idrw}${refs:+ orders=${refs}} :: $label"
  if [ "${nw:-0}" -gt 0 ]; then
    MSG="${MSG}${cls} ${label}: ${nw} baris, Rp ${idrw}${refs:+ (${refs})}. "
  fi
done <<<"$LABELS"

[ -n "$MSG" ] && alert "${MSG}(${WINDOW_HOURS} jam terakhir; scripts/check-money-invariants.sh)"
exit 0
