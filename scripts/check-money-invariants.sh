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
# Output: one line per class (the cron appends it to /var/log/hydromart-ops-checks.log), with the
# ALL-TIME count, so history stays visible. ALERT_WEBHOOK_URL gets a message only for rows made in
# the last WINDOW_HOURS (48), so resolved history does not page every morning.
# Window clock: the order's createdAt (A/B/C), the bill's paidAt (P1: partner_bills has no
# updatedAt), createdAt (H1/H2).
#
# Exit: 0 = ran (findings are not a failure); 2 = cannot reach Postgres.
set -uo pipefail

CONTAINER="${PG_CONTAINER:-hydromart-postgres}"
PG_USER="${PG_USER:-hydromart}"
WINDOW_HOURS=48

pg() { # pg <db> [psql args]; SQL on stdin or via -c
  local db="$1"
  shift
  docker exec -i "$CONTAINER" psql -U "$PG_USER" -X -q -At -F '|' -d "$db" "$@"
}

alert() {
  local url="${ALERT_WEBHOOK_URL:-}"
  [ -z "$url" ] && return 0
  local host text
  host="$(hostname 2>/dev/null || echo host)"
  text="🚨 Hydromart invarian uang di ${host}: $1"
  curl -fsS -m 10 -X POST -H 'content-type: application/json' \
    --data "{\"text\":\"${text}\",\"content\":\"${text}\"}" "$url" >/dev/null 2>&1 || true
}

if ! docker exec "$CONTAINER" true </dev/null >/dev/null 2>&1; then
  echo "!! cannot reach Postgres container '$CONTAINER'. Set PG_CONTAINER, or run this on the box."
  exit 2
fi

# Cross-database: export the other services' rows, load them into TEMP tables of the order DB.
pg hydromart_payment -c "\copy (select \"orderId\", method, status, amount, coalesce(\"refundedAmount\",0), coalesce(\"refundReason\",''), (\"paidAt\" is not null) from payments where status in ('PAID','REFUNDED')) to '/tmp/mi_pay.csv' csv" </dev/null >/dev/null
pg hydromart_delivery -c "\copy (select \"orderId\", status from deliveries) to '/tmp/mi_dlv.csv' csv" </dev/null >/dev/null

# class|count all-time|rupiah all-time|count in window|rupiah in window
ROWS="$(pg hydromart_order <<SQL
create temp table pay(order_id uuid, method text, status text, amount numeric, refunded numeric, reason text, paid bool);
\copy pay from '/tmp/mi_pay.csv' csv
create temp table dlv(order_id uuid, status text);
\copy dlv from '/tmp/mi_dlv.csv' csv
select cls, count(*), coalesce(sum(idr),0)::bigint, count(*) filter (where recent), coalesce(sum(idr) filter (where recent),0)::bigint
from (
  select 'A1' cls, p.amount idr, o."createdAt" > now() - interval '${WINDOW_HOURS} hours' recent
    from orders o join pay p on p.order_id = o.id where o.status in ('CANCELLED','VOIDED') and p.status = 'PAID'
  union all
  select 'A2', p.refunded, o."createdAt" > now() - interval '${WINDOW_HOURS} hours'
    from orders o join pay p on p.order_id = o.id where o.status in ('DELIVERED','COMPLETED') and p.status = 'REFUNDED' and p.refunded >= p.amount
  union all
  select 'A3', p.refunded, o."createdAt" > now() - interval '${WINDOW_HOURS} hours'
    from orders o join pay p on p.order_id = o.id where o.status in ('CREATED','CONFIRMED','PREPARING','DRIVER_ASSIGNED','PICKED_UP','ON_DELIVERY') and p.status = 'REFUNDED'
  union all
  select 'B1', 0, o."createdAt" > now() - interval '${WINDOW_HOURS} hours'
    from dlv d join orders o on o.id = d.order_id where d.status = 'FAILED' and o.status <> 'CANCELLED'
  union all
  select 'B2', 0, o."createdAt" > now() - interval '${WINDOW_HOURS} hours'
    from dlv d join orders o on o.id = d.order_id where d.status = 'RESCHEDULED' and o.status not in ('PREPARING','CANCELLED')
  union all
  select 'B3', 0, o."createdAt" > now() - interval '${WINDOW_HOURS} hours'
    from dlv d join orders o on o.id = d.order_id where d.status = 'DELIVERED' and o.status = 'CANCELLED'
  union all
  select 'C', p.refunded, o."createdAt" > now() - interval '${WINDOW_HOURS} hours'
    from dlv d join pay p on p.order_id = d.order_id join orders o on o.id = d.order_id
   where d.status = 'FAILED' and p.method = 'CASH' and p.status = 'REFUNDED' and p.paid and p.reason not like 'Kurir mengembalikan tunai%'
) x group by cls;
SQL
)"
rc=$?
docker exec "$CONTAINER" rm -f /tmp/mi_pay.csv /tmp/mi_dlv.csv </dev/null >/dev/null 2>&1
if [ "$rc" -ne 0 ]; then
  echo "!! the order-database check failed (psql exit $rc)."
  exit 2
fi

ROWS="$ROWS
$(pg hydromart_payout -c "select 'P1', count(*), coalesce(sum(\"totalIdr\"),0)::bigint, count(*) filter (where \"paidAt\" > now() - interval '${WINDOW_HOURS} hours'), coalesce(sum(\"totalIdr\") filter (where \"paidAt\" > now() - interval '${WINDOW_HOURS} hours'),0)::bigint from partner_bills where status = 'VOID' and \"paidAt\" is not null" </dev/null)
$(pg hydromart_hr -c "select 'H1', count(*), coalesce(sum(amount),0)::bigint, count(*) filter (where \"createdAt\" > now() - interval '${WINDOW_HOURS} hours'), coalesce(sum(amount) filter (where \"createdAt\" > now() - interval '${WINDOW_HOURS} hours'),0)::bigint from loan_requests where status = 'APPROVED' and \"loanId\" is null" </dev/null)
$(pg hydromart_hr -c "select 'H2', count(*), coalesce(sum(b.principal),0)::bigint, count(*) filter (where b.\"createdAt\" > now() - interval '${WINDOW_HOURS} hours'), coalesce(sum(b.principal) filter (where b.\"createdAt\" > now() - interval '${WINDOW_HOURS} hours'),0)::bigint from loans a join loans b on a.\"employeeId\" = b.\"employeeId\" and a.principal = b.principal and a.id < b.id and abs(extract(epoch from a.\"createdAt\" - b.\"createdAt\")) < 86400" </dev/null)"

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

MSG=""
while IFS='|' read -r cls label; do
  line="$(printf '%s\n' "$ROWS" | grep "^${cls}|" | head -1)"
  IFS='|' read -r _ n idr nw idrw <<<"${line:-$cls|0|0|0|0}"
  echo "$(date -u '+%Y-%m-%dT%H:%M:%SZ') money-invariants $cls all=${n:-0} rp=${idr:-0} last${WINDOW_HOURS}h=${nw:-0} rp=${idrw:-0} :: $label"
  if [ "${nw:-0}" -gt 0 ]; then
    MSG="${MSG}${cls} ${label}: ${nw} baris, Rp ${idrw}. "
  fi
done <<<"$LABELS"

[ -n "$MSG" ] && alert "${MSG}(${WINDOW_HOURS} jam terakhir; scripts/check-money-invariants.sh)"
exit 0
