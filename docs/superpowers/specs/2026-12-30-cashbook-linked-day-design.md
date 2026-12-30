# Cash book linked to sales and approvals — design

Date: 2026-12-30. Status: approved by the owner (six decisions, listed below).

## Problem

`/dashboard/cashbook` ("Buku kas") shows three figures — Masuk, Keluar, Kas bersih — summed
from the depot's cash-book entries. Those entries are only the counter cash a cashier shift
posts when it closes, plus whatever somebody types with "Catat". The screen therefore does
not know about courier COD, QRIS or transfer sales, approved expense claims or approved
kasbon, and it cannot answer the question the owner asks of it: how much must this depot
hand in today.

## Owner decisions (2026-12-30)

1. An approved courier expense claim (bensin, bon) is paid in cash out of the depot's till.
   It no longer credits the courier's earnings balance.
2. The screen shows both `Kas bersih = (Masuk + QRIS/Transfer) − Keluar` and
   `Tunai yang harus disetor = Masuk − Keluar`.
3. "Catat" stays. Manual entries are listed apart and change none of the figures above.
4. Every claim credited to a courier balance under the old rule was already paid in cash at
   the depot. Those credits are reversed with a correcting ledger entry.
5. No claim is approved automatically any more. Every claim waits for a person.
6. The screen layout below.

## Figures

All four are for one depot and one business day (WIB), window `[day 00:00 WIB, next day 00:00 WIB)`.

| Figure | Definition | Source |
|---|---|---|
| Masuk (tunai) | Money kept from `CASH` payments whose `paidAt` is in the window: counter sales and courier COD | payment-service `GET payments/internal/depot-money?kind=collected` (exists) |
| QRIS/Transfer | The same, for every other method (`QRIS`, `TRANSFER`, `EWALLET`, `VA`) | same call |
| Keluar | Expense claims `APPROVED` with `reviewedAt` in the window, plus kasbon requests `APPROVED` with `decidedAt` in the window | payout-service and hr-service, new internal reads |
| Kas bersih | `(Masuk + QRIS/Transfer) − Keluar` | computed |
| Tunai yang harus disetor | `Masuk − Keluar` | computed |

Rules that follow from the sources:

- "Kept" is the payment amount less what was refunded, so a refund lowers the day the sale
  was paid, not the day the refund happened.
- A payment belongs to the depot of its order (a counter payment names its depot itself).
  This is what `moneyByDepot` already does.
- Keluar groups as Bensin (`FUEL`), Kasbon, Bon lain (`PARKING_TOLL`, `VEHICLE_REPAIR`, `OTHER`).
- A figure whose source could not be read is `null`, and so is every figure computed from
  it. The screen draws "—", never 0.

Payment reconciliation lists orders *placed* in a day; this screen counts money *received*
in a day. An order placed on one day and paid on the next is in different days on the two
screens. That is intended: cash is handed in on the day it arrives.

## Architecture

depot-service composes the day. The browser already asks depot-service for the cash book
and depot-service already authorises that read (`depotFinance` plus the depot scope guard),
so one more route there adds no public surface to payment, payout or hr. The three sources
are read with the internal key, in parallel, each failing soft to `null`.

```
web /dashboard/cashbook
  ├─ GET depots/api/v1/cashbook/day?depotId&date      (new)
  │     depot-service CashDayService
  │       ├─ payment-service  payments/internal/depot-money?kind=collected      (exists)
  │       ├─ payout-service   expenses/internal/approved?depotId&from&to        (new)
  │       └─ hr-service       loan-requests/internal/approved?depotId&from&to   (new)
  └─ GET depots/api/v1/cashbook?depotId&from&to       (exists, the manual entries)
```

### depot-service

- `domain/cash-day.ts`: the `CashDay` shape and a pure `composeCashDay(sources)` that does
  the grouping and the arithmetic. No I/O, unit-tested on its own.
- `application/ports/cash-day-sources.port.ts` and one HTTP adapter with three reads, each
  returning `null` on any failure (timeout 5 s, logged).
- `CashDayService.day(depotId, date)`: resolves the WIB window with the same
  `dayStartUtc`/`addLocalDays` helpers the daily close uses, reads the three sources,
  composes.
- `GET cashbook/day` on `CashbookController` (class-level `@Can('depotFinance')`, `depotId`
  in the query so the depot scope guard covers it).
- New config `PAYOUT_SERVICE_URL` (config service, env validation, both compose files).
  `PAYMENT_SERVICE_URL` and `HR_SERVICE_URL` are already there.

```ts
interface CashDay {
  depotId: string;
  date: string; // YYYY-MM-DD, WIB
  cashIn: { totalIdr: number; counterIdr: number; deliveryIdr: number; count: number } | null;
  nonCash: { totalIdr: number; qrisIdr: number; transferIdr: number; otherIdr: number; count: number } | null;
  out: {
    totalIdr: number;
    fuelIdr: number;
    kasbonIdr: number;
    otherIdr: number;
    items: { kind: 'FUEL' | 'KASBON' | 'OTHER'; id: string; label: string; amountIdr: number; at: string }[];
  } | null;
  netIdr: number | null;
  cashToDepositIdr: number | null;
}
```

### payout-service

- Approval marks the claim `APPROVED` and stops there. `creditLedger`, the reopen-on-failed-
  credit path, `sweepUnposted`, its internal route and its repository reads are deleted.
  `expense_claims.ledgerEntryId` stays as history.
- Submission no longer auto-approves: the threshold's default drops from Rp 50.000 to 0,
  and 0 already means "every claim needs a reviewer". The rule and its setting stay, so
  nothing is deleted and `GET courier/expense-limit` (called by app builds already
  installed) answers 0. Raising the setting again is a deliberate head-office act; a claim
  it then approves is still paid in cash and still counted as Keluar.
- New `GET expenses/internal/approved?depotId&from&to` (internal key): the approved claims
  of one depot with `reviewedAt` in `[from, to)`, oldest first: id, category, amount,
  description, reviewedAt.

### admin-service

- The `expenses/internal/sweep-unposted` row leaves the sweep schedule in the same PR that
  deletes the route.

### hr-service

- New `GET loan-requests/internal/approved?depotId&from&to` (internal key): the kasbon
  requests of one depot `APPROVED` with `decidedAt` in `[from, to)`: id, employee name,
  amount, decidedAt. Nothing else about kasbon changes; payroll deducts as before.

### web

- `/dashboard/cashbook`: four cards (Masuk tunai, QRIS/Transfer, Keluar, Kas bersih), each
  with its breakdown line; the "Tunai yang harus disetor" line; "Rincian keluar" (one row per
  approved claim or kasbon, linking to `/dashboard/expense-claims` or `/hr/loans/requests`
  for a reader who may open them); Masuk and QRIS/Transfer link to
  `/dashboard/payment-recon?day=<date>`; then "Catatan lain (tidak dihitung)" with the
  existing list, "Catat" and "Koreksi", showing manual entries only (the automatic
  `shift:` rows are the counter cash already inside Masuk).
- Export (Excel, CSV): the figures, the Keluar rows, then the manual entries.
- `/dashboard/payment-recon` opens on the day named by `?day=`.
- `/driver/expenses`: the line about automatic approval becomes "every claim waits for
  approval, and an approved claim is paid in cash at the depot".

## Reversing the old credits

A data-only migration in payout-service, shipped one release after the code above so that
no new credit can appear behind it. For every approved claim with a ledger entry it inserts
one `ADJUSTMENT` of the opposite amount, `sourceRef = 'expense-cash:<claimId>'`,
description "Koreksi: klaim sudah dibayar tunai di depot". `sourceRef` is unique, so the
statement is idempotent. It ships with its `rollback.sql`. The deploy backs the database up
before it runs.

## Release order

1. PR 1, backend: payout, admin, hr, depot, compose env.
2. PR 2, web. Depends on PR 1 being live.
3. PR 3, the payout data migration alone. Depends on PR 1 being live.
4. A new app build, because the phone app carries its own copy of the web screens.

Each merges after 21:00 WIB on the owner's approval of that PR.

## Tests

- depot-service: `composeCashDay` (grouping, arithmetic, every `null` combination); the
  adapter (each source failing alone); the service's WIB window; the controller's scope.
- payout-service: approve leaves the ledger untouched; with the default threshold a submit
  is `PENDING`; the new read's window is half-open and depot-bound.
- hr-service: the new read's window, status and depot.
- web: the cards from a `CashDay`, "—" for `null`, the two formulas, manual entries left out
  of the figures, the links, the export rows, the recon `?day=`.
- Each internal response shape is pinned on both sides: the producer's spec and the depot
  adapter's spec assert the same body.
- After PR 1 is live and before the screen ships: for each depot with sales, seven days of
  the three internal reads compared with plain SQL on production, to the rupiah. After
  PR 2: the screen itself against the same SQL.

## Not in this change

The daily close ("Tutup buku"), the Insight cash-book card, scheduled reports and the AI
read API keep reading the cash-book entries as they do today. Comparing what was actually
handed in against "Tunai yang harus disetor" is the natural next step and is not built here.
