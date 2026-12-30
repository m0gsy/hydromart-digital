# Cash book linked to sales and approvals — implementation plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** `/dashboard/cashbook` shows the day's cash sales, non-cash sales, approved claims and kasbon, the net, and the cash the depot must hand in.

**Architecture:** depot-service composes one `CashDay` from three internal reads (payment `depot-money`, payout approved claims, hr approved kasbon), each failing soft to `null`. Approving a claim stops crediting the courier ledger. A data-only migration reverses the credits already posted.

**Tech stack:** NestJS services (jest), Prisma, Next.js web (vitest), npm workspaces.

Spec: `docs/superpowers/specs/2026-12-30-cashbook-linked-day-design.md`.

## Global constraints

- Day window is WIB, half-open: `[dayStartUtc(date, tz), addLocalDays(from, 1, tz))`.
- A source that cannot be read is `null`; anything computed from it is `null`. Never 0.
- Internal routes: `@Public()` + `@UseGuards(InternalAuthGuard)` + `@ApiSecurity('internal-key')`, declared before any `:id` route.
- Amounts cross service boundaries as whole rupiah (`Math.round`), named `amountIdr`.
- Code, comments, commits and PR text in English. UI copy in Indonesian with an English dictionary twin.
- One heavy job at a time on the laptop; jest with `--maxWorkers=3`; `--workspace=` before `run`.
- No schema change in PR 1 or PR 2. PR 3 is one data-only migration with its `rollback.sql`.
- Nothing merges without the owner's approval of that PR; merges after 21:00 WIB.

## Files

| PR | File | Change |
|---|---|---|
| 1 | `services/payout-service/src/application/services/expense-claim.service.ts` | approve without credit; delete `creditLedger`, `sweepUnposted`; add `approvedForDepot` |
| 1 | `services/payout-service/src/application/ports/expense-claim.repository.ts`, `.../infrastructure/prisma/expense-claim.prisma.repository.ts` | delete `attachLedgerEntry`, `reopen`, `findApprovedWithoutLedger`; add `approvedInWindow` |
| 1 | `services/payout-service/src/modules/expense-approval.controller.ts`, `.../dto/expense-claim.dto.ts` | delete `internal/sweep-unposted`; add `internal/approved` + `ApprovedClaimsQueryDto` |
| 1 | `services/payout-service/src/config/env.validation.ts`, `setting-defs.ts`, `.env.example` | `EXPENSE_AUTO_APPROVE_MAX_IDR` default 0 |
| 1 | `services/admin-service/src/domain/sweep-schedule.ts` | drop the `expenses/internal/sweep-unposted` row |
| 1 | `services/hr-service/src/application/ports/loan-request.repository.ts`, `.../prisma/loan-request.prisma.repository.ts`, `.../services/loan-request.service.ts`, `.../modules/loan-request-internal.controller.ts`, `.../modules/dto/` | `listApprovedIn` → `approvedIn` → `GET loan-requests/internal/approved` |
| 1 | `services/depot-service/src/domain/cash-day.ts` | `CashDay`, `composeCashDay` |
| 1 | `services/depot-service/src/application/ports/cash-day-sources.port.ts`, `.../infrastructure/http/cash-day-sources.http.adapter.ts` | the three reads |
| 1 | `services/depot-service/src/application/services/cash-day.service.ts`, `.../modules/cashbook.controller.ts`, `.../modules/dto/cashbook.dto.ts`, `.../modules/depot.module.ts`, `.../application/tokens.ts` | `GET cashbook/day` |
| 1 | `services/depot-service/src/config/depot-config.service.ts`, `env.validation.ts`, `.env.example`, `docker-compose.prod.yml`, `docker-compose.test.yml` | `PAYOUT_SERVICE_URL` for depot |
| 2 | `apps/web/src/lib/types.ts`, `lib/endpoints/money.ts`, `lib/use-wib-day.ts` | `CashDay`, `cashbook.day`, initial day |
| 2 | `apps/web/src/app/dashboard/cashbook/page.tsx` | the new screen |
| 2 | `apps/web/src/app/dashboard/payment-recon/page.tsx` | opens on `?day=` |
| 2 | `apps/web/src/app/driver/expenses/page.tsx` | approval copy |
| 2 | `apps/web/src/lib/dictionaries/{id,en}/opsFix.ts`, `{id,en}/hrFix.ts` | copy |
| 3 | `services/payout-service/prisma/migrations/20261231090000_reverse_cash_paid_claim_credits/{migration,rollback}.sql` | reverse old credits |

## Interfaces (shared by every task)

```ts
// payout  GET expenses/internal/approved?depotId&from&to
{ items: { id: string; category: 'FUEL'|'PARKING_TOLL'|'VEHICLE_REPAIR'|'OTHER'; amountIdr: number; description: string; reviewedAt: string }[] }

// hr      GET loan-requests/internal/approved?depotId&from&to
{ items: { id: string; employeeName: string | null; amountIdr: number; decidedAt: string }[] }

// payment GET payments/internal/depot-money?kind=collected&depotIds=<id>&from&to   (exists)
{ rows: { depotId: string; channel: 'counter'|'delivery'; method: string; amountIdr: number; count: number }[]; unplaced: {...} }

// depot   GET cashbook/day?depotId&date=YYYY-MM-DD   (@Can('depotFinance'))
interface CashDay {
  depotId: string;
  date: string;
  cashIn: { totalIdr: number; counterIdr: number; deliveryIdr: number; count: number } | null;
  nonCash: { totalIdr: number; qrisIdr: number; transferIdr: number; otherIdr: number; count: number } | null;
  out: { totalIdr: number; fuelIdr: number; kasbonIdr: number; otherIdr: number;
         items: { kind: 'FUEL'|'KASBON'|'OTHER'; id: string; label: string; amountIdr: number; at: string }[] } | null;
  netIdr: number | null;            // (cashIn + nonCash) - out
  cashToDepositIdr: number | null;  // cashIn - out
}
```

`out` is `null` when either the claims or the kasbon read failed. `out.items` is ordered by `at`
ascending. A claim's `label` is its description; a kasbon's is the employee name, or `Kasbon`
when the name is null. `PARKING_TOLL`, `VEHICLE_REPAIR` and `OTHER` are kind `OTHER`.

---

## PR 1 — backend (branch `feat/cashbook-linked-day`)

### Task 1: payout — approval no longer credits; approved-claims read

- [ ] Test first, `services/payout-service/test/expense-claim.service.spec.ts`:
  - approve: claim becomes `APPROVED`, `ledger.create` and `ledger.findBySourceRef` are never called, `ledgerEntryId` stays null.
  - approve when `markReviewed` answers null: `ExpenseClaimNotPendingError`.
  - submit under a positive threshold with a proven receipt: `APPROVED`, ledger untouched (the rule still works when the setting is raised).
  - `approvedForDepot(depot, from, to)` maps repository rows to `{ id, category, amountIdr, description, reviewedAt }` with `amountIdr` rounded.
  - delete the specs of `sweepUnposted`, of the failed-credit reopen and of the credit idempotency.
- [ ] Run: `npm --workspace=@hydromart/payout-service run test -- --maxWorkers=3 expense-claim` → the new cases fail.
- [ ] Implement in `expense-claim.service.ts`:

```ts
  /** Owner decision 2026-12-30: an approved claim is paid in cash at the depot, not through the courier's balance. */
  private async approveClaim(claim: ExpenseClaimRecord, reviewedBy: string | null, note: string | null): Promise<ExpenseClaimRecord> {
    const approved = await this.claims.markReviewed(claim.id, { status: 'APPROVED', reviewedBy, reviewNote: note });
    if (!approved) throw new ExpenseClaimNotPendingError();
    return approved;
  }

  /** The depot cash book's "Keluar": one depot's claims approved in `[from, to)`, oldest first. */
  async approvedForDepot(depotId: string, from: Date, to: Date) {
    const rows = await this.claims.approvedInWindow(depotId, from, to);
    return rows.map((c) => ({
      id: c.id, category: c.category, amountIdr: Math.round(c.amount),
      description: c.description, reviewedAt: (c.reviewedAt as Date).toISOString(),
    }));
  }
```

  `fileClaim` ends `if (!auto) { this.tellReviewers(claim); return claim; } return this.approveClaim(claim, null, 'Disetujui otomatis (di bawah ambang)');`. `approve` calls `approveClaim`. Delete `creditLedger`, `sweepUnposted`, `UNPOSTED_*`. The `ledger` dependency stays (`costsByDepot`).
- [ ] Repository: delete `attachLedgerEntry`, `reopen`, `findApprovedWithoutLedger` from port and Prisma class; add

```ts
  async approvedInWindow(depotId: string, from: Date, to: Date): Promise<ExpenseClaimRecord[]> {
    const rows = await this.prisma.expenseClaim.findMany({
      where: { depotId, status: 'APPROVED', reviewedAt: { gte: from, lt: to } },
      orderBy: { reviewedAt: 'asc' },
      take: 1000, // ponytail: a depot-day holds a handful; the caller's window is one day
    });
    return rows.map((row) => this.toClaim(row as unknown as ClaimRow));
  }
```

- [ ] Controller: delete `internalSweepUnposted`; add after `internalDepotCosts`

```ts
  @ApiOkResponse({ description: '{ items: [{ id, category, amountIdr, description, reviewedAt }] }' })
  @Public()
  @UseGuards(InternalAuthGuard)
  @ApiSecurity('internal-key')
  @Get('internal/approved')
  @ApiOperation({ summary: "One depot's claims approved in a window (internal)" })
  async internalApproved(@Query() query: ApprovedClaimsQueryDto) {
    return { items: await this.expenses.approvedForDepot(query.depotId, new Date(query.from), new Date(query.to)) };
  }
```

  `ApprovedClaimsQueryDto`: `depotId` `@IsUUID()`, `from` `@IsDateString()`, `to` `@IsDateString()`.
- [ ] Defaults: `EXPENSE_AUTO_APPROVE_MAX_IDR` default `0` in `env.validation.ts`, `envDefault: 0` in `setting-defs.ts`, `0` in `.env.example`. Update `test/config.spec.ts` line 132 and any spec asserting the unset default; specs that pass `'50000'` explicitly stay.
- [ ] Update `test/unit/expense-approval.controller.spec.ts`, `coverage-edges.spec.ts`, `prisma-repositories.spec.ts` for the deleted and added members (window: a claim reviewed exactly at `to` is out, exactly at `from` is in; another depot's claim is out; `PENDING`/`REJECTED` are out).
- [ ] Gates: `npm --workspace=@hydromart/payout-service run typecheck`, `run lint`, `run test:cov -- --maxWorkers=3` → all pass.
- [ ] Commit `feat(payout): an approved claim is paid in cash at the depot, and every claim waits for a person`.

### Task 2: admin — the sweep row

- [ ] Delete the `expenses/internal/sweep-unposted` line in `services/admin-service/src/domain/sweep-schedule.ts`; fix any spec that counts or names it.
- [ ] `node scripts/check-scheduler-routes.mjs` → pass. admin typecheck, lint, `test:cov`.
- [ ] Commit `chore(admin): stop sweeping claim credits that no longer exist`.

### Task 3: hr — approved-kasbon read

- [ ] Test first (repository spec + service spec + controller spec): `APPROVED` with `decidedAt` in `[from, to)` at the depot is returned oldest first with the employee's name; `to` itself, another depot, `PENDING`, `REJECTED`, `CANCELLED` are not.
- [ ] Port + Prisma:

```ts
  /** The depot cash book's kasbon line: requests APPROVED at this depot with `decidedAt` in `[from, to)`. */
  listApprovedIn(depotId: string, from: Date, to: Date): Promise<LoanRequestListRow[]>;

  async listApprovedIn(depotId: string, from: Date, to: Date): Promise<LoanRequestListRow[]> {
    const rows = await this.prisma.loanRequest.findMany({
      where: { depotId, status: 'APPROVED', decidedAt: { gte: from, lt: to } },
      orderBy: { decidedAt: 'asc' },
      take: 1000,
      include: { employee: { select: { fullName: true, employeeCode: true } } },
    });
    return rows.map(({ employee, ...r }) => ({ ...r, employeeName: employee?.fullName ?? null, employeeCode: employee?.employeeCode ?? null }));
  }
```

- [ ] Service `approvedIn(depotId, from, to)` → `{ id, employeeName, amountIdr: Math.round(Number(r.amount)), decidedAt: r.decidedAt.toISOString() }[]`.
- [ ] `LoanRequestInternalController`: `@Get('internal/approved')` returning `{ items }`, query DTO as in Task 1.
- [ ] Gates for `@hydromart/hr-service`. Commit `feat(hr): approved kasbon of a depot in a window, for the cash book`.

### Task 4: depot — `composeCashDay`, the sources, the route

- [ ] Test first, `services/depot-service/test/unit/cash-day.spec.ts`, on `composeCashDay(depotId, date, { collected, claims, kasbon })`:
  - cash 433_000 counter + 20_000 delivery, QRIS 72_000, one FUEL 30_000, one OTHER 20_000, one kasbon 50_000 → `cashIn.totalIdr 453_000`, `nonCash.totalIdr 72_000`, `out.totalIdr 100_000` (`fuelIdr 30_000`, `kasbonIdr 50_000`, `otherIdr 20_000`), `netIdr 425_000`, `cashToDepositIdr 353_000`.
  - `TRANSFER`, `EWALLET`, `VA` → `transferIdr`, `otherIdr`, `otherIdr`; counts add up.
  - rows of another depot are ignored.
  - `collected: null` → `cashIn`, `nonCash`, `netIdr`, `cashToDepositIdr` null; `out` still computed.
  - `claims: null` or `kasbon: null` → `out`, `netIdr`, `cashToDepositIdr` null; `cashIn` still computed.
  - nothing at all → every total 0, `items` empty.
  - `items` ordered by `at`; kasbon with a null name is labelled `Kasbon`; `PARKING_TOLL` and `VEHICLE_REPAIR` are kind `OTHER`.
- [ ] Implement `src/domain/cash-day.ts` (types above, pure function, no imports from Nest).
- [ ] Adapter spec `test/unit/cash-day-sources.http.adapter.spec.ts` with `fetch` mocked: the three URLs and the `x-internal-key` header; a blank base URL or key, a non-2xx, a thrown fetch, a body that is not the expected array, and an amount that is not a finite non-negative number each answer `null`.
- [ ] Implement `CashDaySourcesPort` (`collected`, `approvedClaims`, `approvedKasbon`, each `(depotId, from, to) => Promise<T[] | null>`) and `CashDaySourcesHttpAdapter` (one private `read<T>(base, path, query, pick)`; 5 s timeout; `logger.warn` on failure).
- [ ] `CashDayService.day(depotId, date)`: depot must exist (`DepotNotFoundError`), `date` must parse (`BadRequestException('Tanggal tidak valid (pakai YYYY-MM-DD).')`), window from `dayStartUtc`/`addLocalDays`, three reads in `Promise.all`, `composeCashDay`. Spec: the window for `2026-12-30` is `2026-12-29T17:00:00.000Z` to `2026-12-30T17:00:00.000Z`.
- [ ] Controller `@Get('day')` on `CashbookController` with `CashDayQueryDto` (`depotId` `@IsUUID()`, `date` `@Matches(/^\d{4}-\d{2}-\d{2}$/)`); wire service, port token `DEPOT_TOKENS.CashDaySources` and adapter in `depot.module.ts`.
- [ ] Config: `payoutServiceUrl` getter, `PAYOUT_SERVICE_URL: Joi.string().uri().allow('').default('')`, `.env.example`, and `PAYOUT_SERVICE_URL: http://payout:3016` in the `depot:` block of both compose files.
- [ ] `node scripts/check-depot-scope.mjs`, `check-depot-scope-guards.mjs`, `check-route-authz.mjs`, `check-env-contract.mjs` → pass.
- [ ] Gates for `@hydromart/depot-service`. Commit `feat(depot): the cash book's day, from sales and approvals`.

### Task 5: PR 1

- [ ] `npm run typecheck`, `npm run lint`, `npm run build` at the root, one at a time.
- [ ] Independent review of the diff (code-review skill); fix every finding on a money path.
- [ ] Push, open PR 1, wait for CI green, ask the owner to approve the merge.
- [ ] After the deploy, on the box, from inside the depot container (the key never printed): call the three internal reads for every depot with sales for each of the last 7 WIB days, and compare with plain SQL on `payments`, `expense_claims`, `loan_requests`. Every figure equal to the rupiah.
- [x] Production holds no stored `expenseAutoApproveMaxIdr` row (checked 2026-12-30, `service_settings` is empty), so the new default of 0 is what applies.
- [ ] Rollback note for the PR: a claim approved by the new code is `APPROVED` with no ledger entry, which is what the old sweep credited. Do not revert the payout or scheduler part while such claims exist; PR 3 follows the same night.

## PR 2 — web (branch `feat/cashbook-linked-day-web`, from `main` once PR 1 is live)

### Task 6: the screen

- [ ] Types, endpoint (one line: `day: (q: { depotId: string; date: string }) => \`/depots/api/v1/cashbook/day?depotId=${encodeURIComponent(q.depotId)}&date=${q.date}\``), `useWibDay(rollOver = true, initial?: string)` taking a pickable initial day.
- [ ] Test first, `apps/web/test/cashbook-linked-day.test.tsx`: the four cards and the deposit line from a `CashDay`; "—" for each `null`; the breakdown lines; the Keluar rows and their links by capability (`expenseApprove`, `kasbonApprove`); the recon link carries `?day=`; manual entries are listed under "Catatan lain" and change no figure; rows with a `shift:` `sourceRef` are not listed; the export rows.
- [ ] Rewrite `CashbookBody`: `day` read beside the existing entries read; cards; deposit line; "Rincian keluar"; "Catatan lain (tidak dihitung)" keeping `CreateForm`, the correction sheet and `CashierLiabilities` as they are.
- [ ] `payment-recon/page.tsx`: initial day from `?day=`, read once from `window.location.search`.
- [ ] `driver/expenses/page.tsx`: when the limit is 0 or unknown, show `hrFix.expenses.needsApproval` ("Semua klaim menunggu persetujuan. Klaim yang disetujui dibayar tunai di kas depot."); above 0 keep the existing line plus the cash sentence.
- [ ] Dictionaries id + en; update the specs that read the old cash-book cards.
- [ ] Gates, from `apps/web`: `npx tsc --noEmit`, `npx eslint .`, `npx vitest run --coverage --maxWorkers=3`; root `npm --workspace=@hydromart/web run build`.
- [ ] Screens at 360 px and 1280 px on a local build against recorded `CashDay` fixtures.
- [ ] Review, push, PR 2, CI, owner approval, merge, then the page on production against the SQL of Task 5.

## PR 3 — reversing the old credits (branch `chore/reverse-cash-paid-claim-credits`, from `main` once PR 1 is live)

### Task 7: the migration

- [ ] `migration.sql`:

```sql
-- Owner decision 2026-12-30: claims approved under the old rule were paid in cash at the
-- depot, so the credit each one put on the courier's balance is reversed. Matched on the
-- credit's own "sourceRef" ('expense:<claim id>'), not on expense_claims."ledgerEntryId":
-- a credit that landed but was never linked to its claim is still a credit. Idempotent on
-- the unique "sourceRef". No schema change.
INSERT INTO "courier_ledger_entries"
  ("id", "courierId", "depotId", "type", "amount", "description", "sourceRef", "occurredAt", "createdAt")
SELECT gen_random_uuid(), l."courierId", l."depotId", 'ADJUSTMENT'::"CourierLedgerEntryType", -l."amount",
       'Koreksi: klaim sudah dibayar tunai di depot', 'expense-cash:' || substr(l."sourceRef", 9),
       (now() AT TIME ZONE 'UTC'), (now() AT TIME ZONE 'UTC')
FROM "courier_ledger_entries" l
WHERE l."sourceRef" LIKE 'expense:%' AND l."amount" > 0
ON CONFLICT ("sourceRef") DO NOTHING;
```

- [ ] `rollback.sql`: `DELETE FROM "courier_ledger_entries" WHERE "sourceRef" LIKE 'expense-cash:%';`
- [ ] Run both against a local Postgres seeded with two credited claims (one of them never linked to its claim), one rejected claim, one uncredited approved claim and one unrelated `earning:` entry: two reversals, a second run adds none, the rollback removes exactly two.
- [ ] `bash scripts/check-rollbacks.sh`, `node scripts/check-destructive-migrations.mjs` → pass.
- [ ] PR 3, CI, owner approval, merge. After the deploy: on production, `SUM(amount)` over `sourceRef LIKE 'expense:%' OR sourceRef LIKE 'expense-cash:%'` is 0, and no `expense:` entry lacks its `expense-cash:` twin.

## After the three PRs

### Task 8: the app build

- [ ] Build mobile 1.29.0 from `main` (the recipe in `docs/MOBILE_PLAY_STORE.md`), verify the cash-book screen in it, put it on the owner's Desktop, and ask the owner in a popup to upload it.
