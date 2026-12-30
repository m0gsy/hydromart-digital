# Nightly depot closing report — design

Date: 2026-12-30. Status: approved by the owner (six decisions, listed below).

## Problem

Every night a depot types its closing report into WhatsApp by hand: meter readings, gallons by
kind, income, expenses, the cash handed in and a stock note. The figures are added up by the
person typing. The report of Jatiwaringin for 27 Dec 2026 has three sums that do not hold
(the meter difference, the gallon total and the cash handed in), and its stock section says
"banyak" for every item.

The system already holds almost every figure on that sheet, spread over four screens (Meter,
Laporan harian, Buku kas, Stok). Nothing joins them into one sheet, nothing splits the sales
the way the depot reads them (kasir, antaran, reseller, voucher, ongkir), and nothing compares
the cash actually handed in with the cash that should have been.

## Owner decisions (2026-12-30)

1. The report is built from app data. Staff type only what the system cannot know: the evening
   meter reading, the cash handed in, and the physical stock count.
2. Detail goes down to one row per nota, per payment and per bon, with the time and the names.
   Twelve sections (listed under "The report").
3. It is read on a screen in the app, downloaded as a PDF, and sent to WhatsApp with a button.
   The owner is notified when a depot closes.
4. Courier ongkir is paid in cash every night from the till. The system works the amount out
   from the day's delivered notas, and it lowers the cash to hand in.
5. Stock: the system computes what should be left, staff count physically every night, and the
   report shows the difference.
6. The flow, the cash formula, the stock rule and the release order below.
7. The 22:00 reminder covers every depot that sold that day, in one message.
8. A depot head reads their own depot's cash figures on the closing screen, approved kasbon
   with the employee's name included.
9. Nothing is sent to WhatsApp by the system. The staff member who closes sends the summary
   with the button, to the chat or group they pick. The depot's staff and its overseers get an
   app notification, and so does the owner's own account, for every depot that closes and for
   the 22:00 list, whether or not that account oversees the depot.

Not chosen, and so not built: filing a bon or a kasbon from the closing screen.

## What production holds for the day the owner sent

Read-only SQL on production, 30 Dec, depot Jatiwaringin, WIB day 27 Dec 2026:

| Line | Typed report | System |
|---|---|---|
| Gallons | 70 by its own lines (header says 71) | 70 |
| Income | Rp475.000 | Rp475.000 (26 live notas) |
| Meter | 1345.733 → 1356.092 | 1354.733 → 1356.092 = 1.359 m³ |
| Ongkir | 32 × 1.000 | 8 delivered notas, 32 gallons, Rp32.000, one courier |
| Voucher | 8 gallons | 7 free lines + Rp8.000 off one nota |
| Reseller | 25 × 6.000 | 3 agen notas, 25 gallons, Rp150.000 after discount |
| Bensin | Rp12.000 | one FUEL claim, approved 11:51 |
| Transfer | Rp36.000 | none: every nota was rung as CASH |
| "PB" | Rp9.000 | not in the app |
| Kasbon | Rp100.000 | not in the app |

Sales agree to the rupiah. The last three lines were never recorded, and no report can show
what nobody entered. With the formula below the day reads: cash in 475.000 − bensin 12.000 −
ongkir 32.000 = 431.000 to hand in; 322.000 was handed in; the difference of −109.000 is the
"PB" and the kasbon.

## The report

One depot, one business day (WIB), window `[day 00:00 WIB, next day 00:00 WIB)`.

| # | Section | Content |
|---|---|---|
| 1 | Ringkasan | gallons sold, income, cash to hand in, cash handed in, cash difference, meter difference |
| 2 | Meter air | morning and evening reading with who and when, water through the meter, gallons that equals, gallons sold, difference in gallons and rupiah, tank level |
| 3 | Penjualan per jenis | Kasir, Antaran, Ambil sendiri, Reseller, Gratis/voucher, Potongan lain, Ongkir; each line quantity × price = rupiah; the lines add up to the day's income |
| 4 | Tiap nota | one row per nota: time, number, buyer, kind, gallons, total, payment method, cashier or courier; cancelled and voided notas listed and marked |
| 5 | Per kasir | notas, gallons, income, cash and non-cash |
| 6 | Per kurir | notas delivered and failed, gallons, ongkir, cash collected, cash deposited, short |
| 7 | Uang masuk | cash at the counter, cash from couriers, QRIS, transfer, other; one row per non-cash payment |
| 8 | Uang keluar | one row per approved bon, per approved kasbon and per courier's ongkir: time, what for, who, amount |
| 9 | Setoran | cash in − cash out = cash to hand in; cash handed in; difference; the note |
| 10 | Galon kosong | returned, damaged, issued |
| 11 | Stok | per item: opening, in, used, should be left, counted, difference |
| 12 | Perlu dilihat | everything on the day that needs a second look (list below) |

### Sales by kind

Every live nota (not CANCELLED, not VOIDED) falls in exactly one kind:

1. Reseller: the buyer is a registered agen when the day is composed.
2. Antaran: otherwise, the nota carries a delivery fee, or it is neither a counter sale nor
   "ambil sendiri" (`!isWalkIn && !isPickup`).
3. Kasir: otherwise, `isWalkIn`: a counter sale the buyer takes away. Production flags such a
   sale `isWalkIn` AND `isPickup` (364 notas in the 30 days to 30 Dec), so this rule comes
   before the next one; the other way round every counter sale reads as "ambil sendiri".
4. Ambil sendiri: everything else, which is an app or WhatsApp order collected at the depot
   (`isPickup` and not `isWalkIn`).

Within a kind, lines are grouped by product and unit price, so "Air Galon 19L 23 × 8.000"
and "Air Galon 19L 3 × 7.000" are two lines. A product is named as the nota names it.

Free and discounted gallons, for a nota that is not a reseller's:

- A line at unit price 0 (a promo's free unit) counts as Gratis/voucher.
- An order discount pays for whole gallons first, dearest line first: from each paid gallon
  line, as many units as the discount still covers at that line's unit price move to
  Gratis/voucher at 0. What is left of the discount is "Potongan lain", in rupiah.

A reseller's nota keeps its gallons in Reseller, at the rupiah left after its discount, with
the average price per gallon shown.

Ongkir is the sum of the notas' delivery fees, with the number of notas and gallons behind it.
By construction: kinds + Gratis/voucher (0) − Potongan lain + Ongkir = the day's income. It
rests on three facts production held for every nota of the 30 days to 30 Dec: a total is its
subtotal less its discount plus its delivery fee, a subtotal is the sum of its lines, and a
line is its unit price times its quantity. A nota that breaks one does not stop a close: the
section carries the gap as its own line and "Perlu dilihat" names it.

### Cash to hand in

```text
cash to hand in = cash in − approved bon − approved kasbon − courier ongkir
difference      = cash handed in − cash to hand in
```

- Cash in, approved bon and approved kasbon are the Buku kas figures of 30 Dec, unchanged:
  payments by `paidAt`, claims by `reviewedAt`, kasbon by `decidedAt`.
- Courier ongkir is the delivery fee of every live nota created in the day that names a
  courier, summed per courier. A nota with a delivery fee and no courier is not paid out; it is
  listed under "Perlu dilihat".
- The ongkir is paid in cash whatever the nota's payment method was.
- A non-zero difference cannot be saved without a note.
- Buku kas shows the same formula with ongkir as its own group under Keluar, so the two screens
  cannot disagree.

### Stock

Counted every night: galon kosong, tutup, segel, tisu. Raw water is the tank level the meter
form already takes.

```text
should be left = opening + in − used
difference     = counted − should be left
```

- Opening is the item's count on the depot's most recent earlier close that holds one. With no
  earlier count the item shows the count only; that night is the baseline.
- Only last night's count is carried. When the most recent count is older, days lie in between
  that nobody counted: what was used and what came in on them is unknown. The row then shows
  the old count with its day and tonight's count, with no "should be left" and no difference,
  "Perlu dilihat" says so, and tonight's count is the baseline for tomorrow. A difference
  worked out over two days' use against one day's sales would be a wrong number.
- In is typed at close (goods received today).
- Used: tutup and segel, the gallons sold in the day. Galon kosong, gallons issued less gallons
  returned in good condition. Tisu has no rule; it shows opening, in, counted and what that
  implies was used.

The counts live on the closing record. The inventory ledger is not touched: production's
inventory lines for this depot are seed numbers with no opname behind them.

### Perlu dilihat

- Cancelled and voided notas, with the void reason.
- Sales still being prepared or on their way when the sheet is read. They are counted, and so
  is their ongkir; the line tells whoever closes the day that goods or money may still be out.
- Payments refunded in the day, a delivery order's included.
- Bon and kasbon still waiting for approval.
- A delivery fee on a nota with no courier.
- A cash difference other than 0.
- A meter difference above the depot's tolerance.
- A stock difference other than 0.
- A stock item whose opening count is older than last night.
- A day with sales and no payment by transfer or QRIS (a transfer rung as cash looks like this).
- A nota whose lines do not add up to its total.
- A figure whose source could not be read.

## Flow

1. Kepala depot opens "Closing" for today. The screen shows the report as it stands now, marked
   "belum ditutup".
2. They enter the evening meter reading and tank level (the existing meter form), the cash
   handed in, the stock counts and goods received, and a note.
3. "Tutup hari" closes the day. It is refused while a cashier shift is open (today's rule),
   while the day has a morning meter reading and no evening one, while the cash handed in is
   empty, or while a figure needed for the cash formula could not be read. A depot that read
   no meter at all that day can close; its meter section is empty and "Perlu dilihat" says so.
   A stock item left blank was not counted: it shows "—" and is listed the same way.
   What is signed is the sheet composed at that moment, not the one that was on the screen. The
   screen therefore reads the day again before it sends the close, and sends the cash to hand in
   it showed (`closing.seenExpectedIdr`); a close against a figure that has since moved is
   refused (409) and the new figure is shown, so nobody signs a difference they did not see.
4. At that moment the whole report is frozen onto the closing record. Later corrections never
   change a closed report; head office can reopen a day, as today, and it is then closed again.
   The second close replaces the frozen report, so the reopen hands the audit trail the cash to
   hand in and the cash handed in of the sheet it lets go, beside the figures it already kept.
5. The closed report offers "Kirim ke WhatsApp" (the summary as text) and "Unduh PDF" (all
   twelve sections).
6. The depot's staff, its overseers and every account that asked for the digest are notified
   in the app with the summary line. At 22:00 WIB a depot that sold today and has not closed is
   reported the same way.

A figure whose source could not be read is `null` and draws "—", never 0, on the screen, in
the PDF and in the WhatsApp text.

A close sent by an app build from before this change carries none of the new inputs. It is
accepted as it is today, so no depot is locked out of closing; its report is frozen with the
cash handed in and the stock counts empty, and "Perlu dilihat" says so.

## Architecture

depot-service composes the day, as it does for Buku kas. It owns the close, the frozen record,
the gallon ledger and the stock counts, and it already reads payment, payout and hr for the
cash day. `infra/service-calls.json` already lets it call every service named below, so no new
edge is added.

```text
web /dashboard/closing
  ├─ GET  depots/api/v1/depots/:depotId/daily-close/report?businessDate      (new)
  ├─ GET  depots/api/v1/depots/:depotId/daily-close/report/pdf?businessDate  (new)
  ├─ POST depots/api/v1/depots/:depotId/daily-close                   (exists, body grows)
  └─ PUT  orders/api/v1/reports/meter/:depotId/:date                  (exists, the meter form)

depot-service ClosingService
  ├─ order-service    reports/internal/closing-sales?depotId&date             (new)
  ├─ payment-service  payments/internal/depot-money-rows?depotId&from&to      (new)
  ├─ payment-service  payments/internal/depot-refund-rows?depotId&from&to     (new)
  ├─ payout-service   expenses/internal/approved                              (exists, two fields added)
  ├─ payout-service   expenses/internal/pending?depotId                       (new)
  ├─ hr-service       loan-requests/internal/approved                         (exists, one field added)
  ├─ hr-service       loan-requests/internal/pending?depotId                  (new)
  ├─ customer-service customers/internal/reseller/among                       (new)
  ├─ delivery-service settlements/internal/by-courier?depotId&from&to         (new)
  ├─ auth-service     auth/internal/customers/by-ids                          (exists, names)
  └─ its own tables: daily closes, gallon returns and issues
```

Every read uses the internal key, runs in parallel with a 5 s timeout, and fails soft to
`null`. The compose function decides what a `null` source empties.

### order-service

`GET reports/internal/closing-sales?depotId&date` (internal key). The day's notas in the same
WIB window and from the same repository read as `depotDaily`, plus the day's meter
reconciliation from `MeterService.reconcile`:

```ts
{
  depotId: string;
  date: string;
  notas: {
    id: string;
    orderNumber: string;
    createdAt: string;
    status: string;
    /** The Laporan harian rule: not CANCELLED, not VOIDED. */
    countsAsSale: boolean;
    voidReason: string | null;
    isWalkIn: boolean;
    isPickup: boolean;
    customerId: string;
    recipientName: string;
    cashierId: string | null;
    cashierName: string | null;
    driverId: string | null;
    driverName: string | null;
    subtotalIdr: number;
    deliveryFeeIdr: number;
    discountIdr: number;
    totalIdr: number;
    items: { productName: string; unitPriceIdr: number; quantity: number; lineTotalIdr: number; isGallon: boolean }[];
  }[];
  /** True past 2,000 notas; the caller then treats the read as failed. */
  truncated: boolean;
  meter: MeterReconciliationWithTank & { openedByName: string | null; closedByName: string | null };
}
```

Cashier names come from the same `namedCashiers` path the daily report uses.

### payment-service

`GET payments/internal/depot-money-rows?depotId&from&to` (internal key): the money behind
`depot-money?kind=collected` for one depot, one row per order and method, from the same query,
with the same placement rule (a payment belongs to the depot of its order) and the same kept
amount (paid less refunded). `paidAt` is the latest payment of the row:

```ts
{ rows: { orderId: string; channel: 'counter' | 'delivery'; method: string; amountIdr: number; count: number; paidAt: string }[] }
```

`GET payments/internal/depot-refund-rows?depotId&from&to` (internal key): the same for
`depot-money?kind=refunded`, without `paidAt`. The report lists refunds from it, one figure per
order. The older `depot-refunds-by-order` is not used: it reads only payments that name a
depot, which are counter payments, so a delivery or app order's refund would never be listed
(on production one refund in 77 over 90 days is of that kind).

Refused past the cap `kind=collected` already has. The closing report builds its cash-in
figures from these rows alone, so its totals and its rows cannot disagree; a payment-service
test pins that grouping the rows gives exactly what `kind=collected` answers for the same
window. A nota's payment method in "Tiap nota" is the method of its row, and a nota with no
row reads "Belum dibayar".

### payout-service and hr-service

- `expenses/internal/approved` items gain `courierId` and `reviewedBy`;
  `loan-requests/internal/approved` items gain `decidedBy`. Additive.
- `GET expenses/internal/pending?depotId` → `{ items: { id, category, amountIdr, description, courierId, createdAt }[], truncated }`.
- `GET loan-requests/internal/pending?depotId` → `{ items: { id, employeeName, amountIdr, createdAt }[], truncated }`.

Both pending reads are plain per-depot reads of `PENDING` rows, oldest first, at most 200;
`truncated` says more are waiting than listed, and the report then says "more than 200".

### customer-service

`POST customers/internal/reseller/among` (internal key), body `{ customerIds: string[] }` (at
most 2,000), answers `{ customerIds: string[] }`: those with an active reseller profile.

### delivery-service

`GET settlements/internal/by-courier?depotId&from&to` (internal key): the settlements behind
`internal/deposited`, keyed on `verifiedAt` like it, grouped by courier, the sums and the
shortfalls read in one snapshot:

```ts
{ items: { driverId: string; expectedIdr: number; depositedIdr: number; shortfallIdr: number; settlements: number }[] }
```

### depot-service

- `domain/closing.ts`: the `ClosingReport` shape (`version: 1`) and a pure
  `composeClosing(sources, inputs)`. It does the kind split, the voucher rule, the cash formula,
  the stock arithmetic and the "Perlu dilihat" list. No I/O, no clock.
- `domain/cash-day.ts`: `CashDaySources` gains optional `courierFees`. When given, `out` gains
  `ongkirIdr` and one item of kind `ONGKIR` per courier, and both formulas subtract it. When
  not given, the result is byte-for-byte today's.
- `ClosingSourcesPort` and its HTTP adapter hold the reads above, beside the cash-day port, which
  is left as it is. Every answer is checked field by field, and one that is late, refused or
  malformed becomes `null`, which the report prints as "tidak terbaca", never as 0.
- `ClosingService.compose(depotId, date, inputs)`: resolves the WIB window, reads the sources
  side by side, asks customer-service only about the buyers of the live notas, resolves names
  in one batch, composes. `view` and `pdf` sit on top of it and assert depot access.
- `DailyCloseService.close` takes an optional `closing` input
  `{ depositedCashIdr, stock: { item, counted?, received? }[] }` with `item` one of
  `GALON_KOSONG`, `TUTUP`, `SEGEL`, `TISU`. With it, the rules under "Flow" apply and the
  composed report is stored. Without it, the close behaves as today and stores the report with
  empty inputs. The existing snapshot columns keep their meaning.
- `depot_daily_closes` gains three nullable columns: `expectedDepositIdr Int`,
  `depositedCashIdr Int`, `closingReport Json`.
- `GET depots/:depotId/daily-close/report?businessDate` (`dailyClose`, depot access asserted):
  `{ frozen, close, report }`. The frozen report when the day is closed and holds one, otherwise
  the report composed now; a day head office reopened is open again and is composed afresh. It
  sits on the daily-close controller, beside the close it belongs to.
- `GET depots/:depotId/daily-close/report/pdf?businessDate` (same gate): the twelve sections on
  A4, from the same `ClosingReport` the screen draws. `pdfkit` is added to depot-service at the
  version order-service uses, typed by hand as the other two renderers are. Every table cell is
  measured and cut to its column: pdfkit wraps a text wider than its width onto a second line
  even with `lineBreak: false`, and in a table that line lands on the row below.
- `GET cashbook/day` takes `fees=1`. With it the cash day includes courier ongkir; without it
  the answer is unchanged, so the Buku kas screen that is live keeps working until the new one
  ships. The parameter is removed once no client calls without it.
- In PR 3b: `POST closing/internal/unclosed-reminder` (internal key): the 22:00 sweep. It asks
  order-service's existing `reports/internal/depot-sales-summary` which active depots sold
  today, leaving out the demo depot (code `DEMO-…`, as the AI read API does), drops those with
  a close for today that is not reopened, and sends `DEPOT_NOT_CLOSED` for each of the rest and
  one `CLOSING_DIGEST` naming them all to each account that asked for it. It answers
  `{ ok, depots }`. With nothing to report it sends nothing.

`dailyClose` holds KEPALA_DEPOT. A depot head therefore reads their own depot's cash figures
and its staff's approved kasbon on this report, which Buku kas (`depotFinance`) does not show
them today. That is what closing the day requires, and it is one depot only.

### crm-service, admin-service, scheduler

- crm-service never sends an ops event to WhatsApp: it files the row (the bell) and pushes to
  accounts. An event with a depot id and no capability reaches that depot's staff, and its
  overseers (hierarchy chain and depot owners) when it is in `OVERSEER_EVENTS`; an event with
  no depot id and no capability pushes to nobody. So, with both template tables, a tap
  destination of `/dashboard/reports` (every app build in the field has that screen and not yet the
  closing one), and the web's event types and dictionaries:
  - `DEPOT_DAY_CLOSED` (depot, date, gallons, income, cash to hand in, handed in, difference),
    in `OPS_EVENTS` and `OVERSEER_EVENTS`, sent with the depot id.
  - `DEPOT_NOT_CLOSED` (depot, date), in `OPS_EVENTS` and `OVERSEER_EVENTS`, sent with the depot
    id for each depot the 22:00 sweep finds, so the people who can close it are the ones woken.
  - `CLOSING_DIGEST` (the same summary line, or the 22:00 list: date, count, names), in
    `OPS_EVENTS` and `PERSONAL_OPS_EVENTS`, addressed to one account at a time: every account
    that turned on the profile switch "Laporan closing semua depot". The switch is offered to
    HEAD_OFFICE, DIREKTUR and SUPER_ADMIN (the network-wide roles that hold `dailyClose`), by
    push only, and it is off until its owner turns it on. If the switches cannot be read nobody
    gets a digest and the sender is told to try again: an opt-in notice fails closed.
  - `DEPOT_DAY_CLOSED` rides the depot's existing "Ringkasan harian depot" switch;
    `DEPOT_NOT_CLOSED` has no switch and is always pushed. An account told as the depot's staff
    or overseer is not sent the digest of that close too, unless it switched the depot summary
    off, in which case the digest is how it hears.
  - Every row is keyed (depot, day and the moment of the close; depot and day for the reminder),
    so a repeat files nothing twice. depot-service sends a close notice crm did not take again
    after one and five minutes; a 22:00 reminder crm did not take answers 503, which the
    scheduler sends again.
- `scripts/scheduler/crontab`: `0 22 * * * sh /scripts/sweep.sh closing/internal/unclosed-reminder depot:3007`,
  with its entry in admin-service's `SWEEP_SCHEDULE`.

### web

- `/dashboard/closing`, in the depot menu for `dailyClose`: depot and day pickers as on Laporan
  harian; the three inputs while the day is open; the twelve sections; "Tutup hari";
  "Kirim ke WhatsApp"; "Unduh PDF". At phone width the nota table becomes a list.
- `lib/closing-text.ts`: the WhatsApp summary as plain text, built from the same
  `ClosingReport`. The button opens `https://wa.me/?text=…`, where WhatsApp asks which chat or
  group. Where the browser can share files, a second button hands the PDF to the share sheet;
  elsewhere the PDF is downloaded and attached by hand.
- `/dashboard/reports`: "Tutup buku" becomes a link to the closing screen, so the web has one
  way to close a day.
- `/dashboard/cashbook`: asks for `fees=1`; Keluar gains the group "Ongkir kurir" and its rows;
  the export gains the same rows.

## Release order

1. PR 1: the migration alone (three nullable columns, with its `rollback.sql`). Merged as #1411.
2. PR 2: the source reads in order, payment, payout, hr, customer and delivery. Nothing calls
   them yet. Merged as #1413.
3. PR 3: depot-service: the report composed, read, frozen at close and printed, and the cash
   book able to count ongkir. It sends no notification.
4. PR 3b: the notifications: the three crm events, the profile switch for the digest, the
   depot-service notifier, the 22:00 sweep with its crontab line and schedule entry.
5. Production replay, before any screen: Jatiwaringin's 27, 28 and 29 Dec composed by the
   deployed code inside the depot container and compared with plain SQL, to the rupiah. For
   27 Dec the report must say 70 gallons, Rp475.000, Kasir 23 × 8.000 and 3 × 7.000, Antaran
   11 × 8.000, Reseller 25 gallons for Rp150.000, Gratis/voucher 8, ongkir Rp32.000 on 8 notas,
   bensin Rp12.000, cash to hand in Rp431.000, meter 1.359 m³.
6. PR 4: web.
7. A new app build, because the phone app carries its own copy of the web screens.

Each merges after 21:00 WIB on the owner's approval of that PR.

## The 27 Dec fixture

The day's 26 live notas as production holds them: time, kind, agen, courier named, ongkir,
discount, total, lines. It carries no name, phone or id, and it is the fixture `composeClosing`
is tested on. As production flags them: "konter" with no courier is `isWalkIn` and `isPickup`,
"konter" with a courier is `isWalkIn` only, and "app" is neither.

```text
07:24 konter -    courier  4000      0  36000  4x8000
08:04 konter -    -           0      0   8000  1x8000
08:24 konter -    -           0      0   8000  1x8000
09:07 konter -    -           0      0   8000  1x8000
09:07 konter -    courier  1000      0   9000  1x8000
10:14 konter -    -           0      0  16000  2x8000
10:14 konter -    courier  1000      0   9000  1x8000
10:44 konter -    courier  1000      0   9000  1x8000
11:18 konter -    -           0      0   8000  1x8000
12:59 konter agen courier 15000  30000 105000  15x8000
13:37 konter agen courier  5000  10000  35000  5x8000
13:38 konter -    -           0      0   7000  1x7000
13:43 konter -    -           0      0   8000  1x8000 + 1x0
14:55 konter -    -           0      0   8000  1x8000 + 1x0
15:16 konter -    -           0      0   8000  1x8000 + 1x0
16:47 konter -    -           0      0   8000  1x8000 + 1x0
17:50 konter -    -           0      0   8000  1x8000 + 1x0
17:50 konter -    -           0      0  32000  4x8000
17:51 konter -    -           0      0  14000  2x7000
17:52 konter agen -           0  10000  30000  5x8000
17:53 konter -    -           0      0   8000  1x8000
18:03 konter -    -           0      0  40000  5x8000
18:38 konter -    courier  3000      0  27000  3x8000
18:52 app    -    courier  2000   8000  10000  2x8000
19:30 konter -    -           0      0   8000  1x8000 + 1x0
20:08 konter -    -           0      0   8000  1x8000 + 1x0
```

Under the rules above this gives Kasir 23 × 8.000 and 3 × 7.000, Antaran 11 × 8.000, Reseller
25 gallons for Rp150.000, Gratis/voucher 8 (seven free lines and one gallon paid by the
Rp8.000 discount), ongkir Rp32.000 on 8 notas: the typed report's own lines, and Rp475.000.

## Tests

- depot-service: `composeClosing` on the 27 Dec fixture above; every kind rule; the voucher
  rule at its edges (discount below one gallon, above the paid gallons, mixed prices); the
  income equality; the cash formula with and without ongkir, and a nota with a fee and no
  courier; each stock rule and the first-night baseline; every `null` source and what it
  empties; close with inputs (each refusal), close without inputs, reopen then close; the
  frozen report unchanged by a later correction; the reminder's depot selection; the PDF's
  text for every section; `composeCashDay` unchanged without `courierFees`.
- Each new internal route: its window, its depot binding, its cap. Each response shape is
  pinned on both sides, in the producer's spec and in the depot adapter's spec.
- payment-service: rows grouped equal `kind=collected`.
- web: the form's rules, the twelve sections from a `ClosingReport`, "—" for `null`, the
  WhatsApp text, the Buku kas ongkir group, the reports link.
- CI gates run locally before the first push: `check-service-calls`, `check-scheduler-routes`,
  `check-scheduler-targets`, `check-sweep-observer`, `check-notification-events`,
  `check-tz-usage`, `check-route-parity`, `check-i18n`, `check-destructive-migrations`.

## Not in this change

- Filing a bon or a kasbon from the closing screen.
- Changing a nota's payment method after the sale. A transfer rung as cash stays cash, and
  shows as a difference.
- The inventory ledger, Tutup bulan, the Insight cash-book card, scheduled reports and the AI
  read API.
- Naming the voucher or promo behind each free gallon.
