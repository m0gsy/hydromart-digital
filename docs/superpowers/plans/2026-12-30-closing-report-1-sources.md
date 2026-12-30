# Closing report, part 1: the columns and the source reads — implementation plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Ship the three database columns and the six internal reads the nightly closing report is composed from, with nothing calling them yet.

**Architecture:** Spec `docs/superpowers/specs/2026-12-30-closing-report-design.md`. This plan covers its release steps 1 and 2: PR 1 is one additive migration in depot-service; PR 2 adds read-only internal-key routes to payout, hr, customer, delivery, payment and order. Part 2 (depot-service composes, closes, renders, reminds) and part 3 (web) get their own plans once this is live, because their code is written against these responses.

**Tech stack:** NestJS 10, Prisma, PostgreSQL, Jest. Monorepo with npm workspaces.

## Global constraints

- Every new route is `@Public() @UseGuards(InternalAuthGuard) @ApiSecurity('internal-key')` and is declared before any `:param` route of its controller.
- Money leaves a service as whole rupiah (`Math.round`), in fields ending `Idr`. Instants leave as ISO strings.
- Every window is half-open `[from, to)`.
- A read returns at most its stated cap; a cap is never silently applied to money (refuse, or say `truncated`).
- No name, phone number or address goes into a test fixture: this repository is public.
- Code, comments, commits and PR text in English. One heavy job at a time on this laptop; jest with `--maxWorkers=3`.
- Put `--workspace=` before `run` in every npm command.
- Stage files by explicit path. PR 2 is the branch `feat/closing-report` in the worktree `.claude/worktrees/closing-report`, which already holds the spec and this plan. PR 1 is the branch `chore/closing-report-columns` in its own worktree `.claude/worktrees/closing-report-pr1`, cut from `origin/main`. No `git switch`, `stash` or `add -A` anywhere.
- A merge deploys to production. Each PR merges only on the owner's word for that PR, after 21:00 WIB.

## File map

| File | Change |
|---|---|
| `services/depot-service/prisma/migrations/20261230210000_daily_close_closing_report/migration.sql` | create |
| `services/depot-service/prisma/migrations/20261230210000_daily_close_closing_report/rollback.sql` | create |
| `services/payout-service/src/application/ports/expense-claim.repository.ts` | `pendingForDepot` |
| `services/payout-service/src/infrastructure/prisma/expense-claim.prisma.repository.ts` | `pendingForDepot` |
| `services/payout-service/src/application/services/expense-claim.service.ts` | two fields on approved items, `pendingForDepot` |
| `services/payout-service/src/modules/expense-approval.controller.ts` | `GET internal/pending` |
| `services/payout-service/src/modules/dto/expense-claim.dto.ts` | `PendingClaimsQueryDto` |
| `services/hr-service/src/application/ports/loan-request.repository.ts` | `decidedBy` on the approved row, `listPendingFor` |
| `services/hr-service/src/infrastructure/prisma/loan-request.prisma.repository.ts` | the same |
| `services/hr-service/src/application/services/loan-request.service.ts` | `decidedBy` on approved items, `pendingFor` |
| `services/hr-service/src/modules/loan-request-internal.controller.ts` | `GET internal/pending` |
| `services/hr-service/src/modules/dto/loan-request.dto.ts` | `PendingLoanRequestsQueryDto` |
| `services/customer-service/src/application/ports/reseller.repository.ts` | `activeAmong` |
| `services/customer-service/src/infrastructure/prisma/reseller.prisma.repository.ts` | `activeAmong` |
| `services/customer-service/src/modules/internal.controller.ts` | `POST internal/reseller/among` |
| `services/customer-service/src/modules/dto/pdp.dto.ts` | `ResellersAmongDto` |
| `services/delivery-service/src/application/ports/settlement.repository.ts` | `CourierDeposit`, `depositedByCourier` |
| `services/delivery-service/src/infrastructure/prisma/settlement.prisma.repository.ts` | `depositedByCourier` |
| `services/delivery-service/src/application/services/settlement.service.ts` | `depositedByCourier` |
| `services/delivery-service/src/modules/settlement.controller.ts` | `GET internal/by-courier` |
| `services/payment-service/src/application/ports/payment.repository.ts` | `lastPaidAt` on `MoneyOrderRow` |
| `services/payment-service/src/infrastructure/prisma/payment.prisma.repository.ts` | `MAX("paidAt")` in the collected query |
| `services/payment-service/src/application/services/payment.service.ts` | `placedMoney` (extracted), `moneyRowsForDepot` |
| `services/payment-service/src/modules/payment.controller.ts` | `GET internal/depot-money-rows` |
| `services/payment-service/src/modules/dto/payment.dto.ts` | `DepotMoneyRowsQueryDto` |
| `services/order-service/src/application/services/report.service.ts` | `ClosingSales`, `closingSales` |
| `services/order-service/src/application/services/meter.service.ts` | `reconcileNamed` |
| `services/order-service/src/modules/report.controller.ts` | `GET internal/closing-sales` |

Every class that `implements` a port gaining a method (the in-memory fakes under each service's `test/`) gains the same method; `npm --workspace=<pkg> run typecheck` names each one.

---

## PR 1

### Task 1: the three columns

**Files:**
- Create: `services/depot-service/prisma/migrations/20261230210000_daily_close_closing_report/migration.sql`
- Create: `services/depot-service/prisma/migrations/20261230210000_daily_close_closing_report/rollback.sql`

`schema.prisma` is NOT touched in this PR: a new column ships one release ahead of the code that reads it.

- [ ] **Step 1: its own worktree** (run from the shared checkout `g:/VsCode/Hydromart`; every later step of this task runs inside the new worktree)

```bash
git fetch origin main
git worktree add .claude/worktrees/closing-report-pr1 -b chore/closing-report-columns origin/main
```

- [ ] **Step 2: write `migration.sql`**

```sql
-- RERUNNABLE: IF NOT EXISTS, so a retry after a deploy that died mid-migrate is a no-op.
--
-- The nightly closing report (docs/superpowers/specs/2026-12-30-closing-report-design.md).
-- What a depot should have handed in, what it did hand in, and the whole report as it stood
-- when the day was closed. All three are null on every day closed before this.
-- Additive: no code reads them yet, the release after this one does.
ALTER TABLE "depot_daily_closes" ADD COLUMN IF NOT EXISTS "expectedDepositIdr" INTEGER;
ALTER TABLE "depot_daily_closes" ADD COLUMN IF NOT EXISTS "depositedCashIdr" INTEGER;
ALTER TABLE "depot_daily_closes" ADD COLUMN IF NOT EXISTS "closingReport" JSONB;
```

- [ ] **Step 3: write `rollback.sql`**

```sql
-- Rolls back 20261230210000_daily_close_closing_report. A day closed with a closing report
-- stays closed; its frozen report and the cash it recorded as handed in are lost.
ALTER TABLE "depot_daily_closes" DROP COLUMN IF EXISTS "closingReport";
ALTER TABLE "depot_daily_closes" DROP COLUMN IF EXISTS "depositedCashIdr";
ALTER TABLE "depot_daily_closes" DROP COLUMN IF EXISTS "expectedDepositIdr";
```

- [ ] **Step 4: gates**

```bash
node scripts/check-rollbacks.mjs
node scripts/check-destructive-migrations.mjs
node scripts/check-index-concurrency.mjs
```

Expected: each exits 0.

- [ ] **Step 5: commit, push, open the PR**

```bash
git add services/depot-service/prisma/migrations/20261230210000_daily_close_closing_report/migration.sql services/depot-service/prisma/migrations/20261230210000_daily_close_closing_report/rollback.sql
git commit -m "chore(depot): columns for the nightly closing report"
git push -u origin chore/closing-report-columns
```

PR title: `chore(depot): columns for the nightly closing report`. The body says: three nullable columns on `depot_daily_closes`, no code reads them, rollback included. Wait for CI. Do not merge.

---

## PR 2

Branch `feat/closing-report`, in the worktree `.claude/worktrees/closing-report`.

Each task below ends with the same three commands for its workspace, run one after the other, and a commit of the files it names:

```bash
npm --workspace=@hydromart/<name>-service run typecheck
npm --workspace=@hydromart/<name>-service run lint
npm --workspace=@hydromart/<name>-service run test:cov -- --maxWorkers=3
```

Expected: no type error, no lint error, every suite green and the coverage gate met.

### Task 2: payout-service — who asked, who approved, and what is still waiting

**Interfaces — produces:**

```ts
// GET expenses/internal/approved?depotId&from&to   (two fields added)
{ items: { id: string; category: ExpenseCategory; amountIdr: number; description: string;
           reviewedAt: string; courierId: string; reviewedBy: string | null }[] }

// GET expenses/internal/pending?depotId            (new)
{ items: { id: string; category: ExpenseCategory; amountIdr: number; description: string;
           courierId: string; createdAt: string }[] }
```

- [ ] **Step 1: failing tests.** In `test/unit/expense-approval.controller.spec.ts` add `pendingForDepot` to the `expenses` mock and:

```ts
it('internalPending answers the depot claims still waiting under "items"', async () => {
  expenses.pendingForDepot = jest.fn().mockResolvedValue([
    { id: 'c-2', category: 'OTHER', amountIdr: 9000, description: 'PB', courierId: 'u-1', createdAt: '2026-12-27T03:00:00.000Z' },
  ]);
  await expect(controller.internalPending({ depotId: 'd1' } as never)).resolves.toEqual({
    items: [
      { id: 'c-2', category: 'OTHER', amountIdr: 9000, description: 'PB', courierId: 'u-1', createdAt: '2026-12-27T03:00:00.000Z' },
    ],
  });
  expect(expenses.pendingForDepot).toHaveBeenCalledWith('d1');
});
```

In `test/expense-claim.service.spec.ts`, inside `describe('approvedForDepot (cash book)')`, extend the existing expectation of the approved item with `courierId` and `reviewedBy` (the values the fixture row carries), and add a `describe('pendingForDepot')` that seeds one PENDING and one APPROVED claim for `depot-1` and one PENDING for another depot, and expects exactly the first back, `amountIdr` rounded, `createdAt` as ISO. In `test/unit/prisma-repositories.spec.ts`, next to the `approvedInWindow` test, assert `pendingForDepot('dep-1')` calls `expenseClaim.findMany` with `{ where: { depotId: 'dep-1', status: 'PENDING' }, orderBy: { createdAt: 'asc' }, take: 200 }`.

- [ ] **Step 2: run them, see them fail** (`internalPending is not a function`, `pendingForDepot is not a function`).

- [ ] **Step 3: implement.**

`expense-claim.repository.ts`, after `approvedInWindow`:

```ts
  /** One depot's PENDING claims, oldest first, at most 200: requests nobody has decided yet. */
  pendingForDepot(depotId: string): Promise<ExpenseClaimRecord[]>;
```

`expense-claim.prisma.repository.ts`, after `approvedInWindow`:

```ts
  async pendingForDepot(depotId: string): Promise<ExpenseClaimRecord[]> {
    const rows = await this.prisma.expenseClaim.findMany({
      where: { depotId, status: 'PENDING' },
      orderBy: { createdAt: 'asc' },
      // ponytail: no paging. A depot's open claims are a handful; the cap keeps a depot that
      // never decides anything from sending the table.
      take: 200,
    });
    return rows.map((row) => this.toClaim(row as unknown as ClaimRow));
  }
```

`expense-claim.service.ts`: in `approvedForDepot` add `courierId: string; reviewedBy: string | null` to the return type and `courierId: c.courierId, reviewedBy: c.reviewedBy,` to the mapped object; after it:

```ts
  /** The closing report's "still waiting": one depot's PENDING claims, oldest first. */
  async pendingForDepot(
    depotId: string,
  ): Promise<
    { id: string; category: ExpenseCategory; amountIdr: number; description: string; courierId: string; createdAt: string }[]
  > {
    const rows = await this.claims.pendingForDepot(depotId);
    return rows.map((c) => ({
      id: c.id,
      category: c.category,
      amountIdr: Math.round(c.amount),
      description: c.description,
      courierId: c.courierId,
      createdAt: c.createdAt.toISOString(),
    }));
  }
```

`dto/expense-claim.dto.ts`:

```ts
/** The closing report asking what one depot has not decided yet. */
export class PendingClaimsQueryDto {
  @ApiProperty({ format: 'uuid' })
  @IsUUID()
  depotId!: string;
}
```

`expense-approval.controller.ts`, directly after `internalApproved` (and update that route's `@ApiOkResponse` description to list the two new fields):

```ts
  /** The closing report's "still waiting". Internal key: the caller is depot-service. */
  @ApiOkResponse({ description: '{ items: [{ id, category, amountIdr, description, courierId, createdAt }] }' })
  @Public()
  @UseGuards(InternalAuthGuard)
  @ApiSecurity('internal-key')
  @Get('internal/pending')
  @ApiOperation({ summary: "One depot's claims still waiting, oldest first (internal)" })
  async internalPending(@Query() query: PendingClaimsQueryDto): Promise<{
    items: Awaited<ReturnType<ExpenseClaimService['pendingForDepot']>>;
  }> {
    return { items: await this.expenses.pendingForDepot(query.depotId) };
  }
```

- [ ] **Step 4:** the three workspace commands for `payout`. Add `pendingForDepot` to each fake the typecheck names (`test/expense-claim.service.spec.ts`, `test/unit/coverage-edges.spec.ts`).
- [ ] **Step 5:** commit `feat(payout): the closing report reads who asked for a claim and what still waits`.

### Task 3: hr-service — who approved a kasbon, and what is still waiting

**Interfaces — produces:**

```ts
// GET loan-requests/internal/approved?depotId&from&to   (one field added)
{ items: { id: string; employeeName: string | null; amountIdr: number; decidedAt: string; decidedBy: string | null }[] }

// GET loan-requests/internal/pending?depotId            (new)
{ items: { id: string; employeeName: string | null; amountIdr: number; createdAt: string }[] }
```

- [ ] **Step 1: failing tests.** In `test/unit/prisma-repositories.spec.ts`, beside the `listApprovedIn` test: the approved row now carries `decidedBy`; `listPendingFor('d1')` calls `loanRequest.findMany` with `where: { depotId: 'd1', status: 'PENDING' }`, `orderBy: { createdAt: 'asc' }`, `take: 200` and maps `employee.fullName` to `employeeName`. In `test/unit/loan-request.service.spec.ts`: `approvedIn` passes `decidedBy` through; `pendingFor('d1')` rounds `amount` and returns `createdAt` as ISO.
- [ ] **Step 2: run, see them fail.**
- [ ] **Step 3: implement.**

`loan-request.repository.ts`: add `decidedBy: string | null;` to `ApprovedLoanRequestRow`, and:

```ts
export interface PendingLoanRequestRow {
  id: string;
  employeeName: string | null;
  amount: number;
  createdAt: Date;
}
```

```ts
  /** One depot's PENDING requests, oldest first, at most 200. */
  listPendingFor(depotId: string): Promise<PendingLoanRequestRow[]>;
```

`loan-request.prisma.repository.ts`: in `listApprovedIn` add `decidedBy: true` to `select` and `decidedBy: r.decidedBy ?? null` to the mapped row; after it:

```ts
  async listPendingFor(depotId: string): Promise<PendingLoanRequestRow[]> {
    const rows = await this.prisma.loanRequest.findMany({
      where: { depotId, status: 'PENDING' },
      orderBy: { createdAt: 'asc' },
      take: 200,
      select: { id: true, amount: true, createdAt: true, employee: { select: { fullName: true } } },
    });
    return rows.map((r) => ({
      id: r.id,
      employeeName: r.employee?.fullName ?? null,
      amount: Number(r.amount),
      createdAt: r.createdAt,
    }));
  }
```

`loan-request.service.ts`: `approvedIn` returns `decidedBy: r.decidedBy` as well (type widened); after it:

```ts
  /** The closing report's "still waiting": one depot's PENDING kasbon requests, oldest first. */
  async pendingFor(
    depotId: string,
  ): Promise<{ id: string; employeeName: string | null; amountIdr: number; createdAt: string }[]> {
    const rows = await this.repo.listPendingFor(depotId);
    return rows.map((r) => ({
      id: r.id,
      employeeName: r.employeeName,
      amountIdr: Math.round(r.amount),
      createdAt: r.createdAt.toISOString(),
    }));
  }
```

`dto/loan-request.dto.ts`:

```ts
export class PendingLoanRequestsQueryDto {
  @ApiProperty({ format: 'uuid' })
  @IsUUID()
  depotId!: string;
}
```

`loan-request-internal.controller.ts`, after `approved`:

```ts
  /** The closing report's "still waiting". Internal key: the caller is depot-service. */
  @ApiOkResponse({ description: '{ items: [{ id, employeeName, amountIdr, createdAt }] }' })
  @Public()
  @UseGuards(InternalAuthGuard)
  @ApiSecurity('internal-key')
  @Get('internal/pending')
  @ApiOperation({ summary: "One depot's kasbon requests still waiting, oldest first (internal service auth)" })
  async pending(@Query() q: PendingLoanRequestsQueryDto): Promise<{
    items: Awaited<ReturnType<LoanRequestService['pendingFor']>>;
  }> {
    return { items: await this.requests.pendingFor(q.depotId) };
  }
```

- [ ] **Step 4:** the three workspace commands for `hr`; add `listPendingFor` to the `FakeRepo` in `test/unit/loan-request.service.spec.ts`.
- [ ] **Step 5:** commit `feat(hr): the closing report reads who approved a kasbon and what still waits`.

### Task 4: customer-service — which of these buyers are agen

**Interfaces — produces:** `POST customers/internal/reseller/among`, body `{ customerIds: string[] }` (1 to 2,000 UUIDs), answer `{ customerIds: string[] }`: the ones with an ACTIVE reseller profile.

- [ ] **Step 1: failing tests.** `test/unit/reseller.repository.spec.ts`: `activeAmong(['a','b'])` calls `resellerProfile.findMany` with `{ where: { customerId: { in: ['a','b'] }, active: true }, select: { customerId: true } }` and returns the ids; `activeAmong([])` returns `[]` without a query. `test/unit/controllers.spec.ts`, in the `InternalController` block (the repository is the fifth constructor argument, `resellerRows`): `resellerRows.activeAmong` mocked to `['a']`, `c.resellersAmong({ customerIds: ['a','b','a'] })` resolves `{ customerIds: ['a'] }` and the repository was called with `['a','b']` (duplicates collapsed). A DTO test: 2,001 ids fail validation, a non-UUID fails, an empty list fails.
- [ ] **Step 2: run, see them fail.**
- [ ] **Step 3: implement.**

`reseller.repository.ts`:

```ts
  /** Of these customers, the ones with an ACTIVE reseller profile. */
  activeAmong(customerIds: readonly string[]): Promise<string[]>;
```

`reseller.prisma.repository.ts`:

```ts
  async activeAmong(customerIds: readonly string[]): Promise<string[]> {
    if (customerIds.length === 0) return [];
    const rows = await this.prisma.resellerProfile.findMany({
      where: { customerId: { in: [...customerIds] }, active: true },
      select: { customerId: true },
    });
    return rows.map((r) => r.customerId);
  }
```

No service method: `InternalController` already holds the repository as `resellerRows`, and this read has no rule of its own.

The DTO, in `modules/dto/pdp.dto.ts` beside `PurgeResellerPhotosDto` (the file `internal.controller.ts` already imports its bodies from):

```ts
export class ResellersAmongDto {
  @ApiProperty({ type: [String], maxItems: 2000 })
  @IsArray()
  @ArrayMinSize(1)
  @ArrayMaxSize(2000)
  @IsUUID('all', { each: true })
  customerIds!: string[];
}
```

`internal.controller.ts`, after `resellerPricing`:

```ts
  /** The closing report asks once per day which of that day's buyers are agen. */
  @ApiOkResponse({ description: '{ customerIds }: those with an active reseller profile' })
  @Post('internal/reseller/among')
  @HttpCode(200)
  @ApiOperation({ summary: 'Which of these customers are active agen (internal service auth)' })
  async resellersAmong(@Body() dto: ResellersAmongDto): Promise<{ customerIds: string[] }> {
    return { customerIds: await this.resellerRows.activeAmong([...new Set(dto.customerIds)]) };
  }
```

- [ ] **Step 4:** the three workspace commands for `customer`.
- [ ] **Step 5:** commit `feat(customer): the closing report asks which of a day's buyers are agen`.

### Task 5: delivery-service — COD accepted, per courier

**Interfaces — produces:** `GET settlements/internal/by-courier?depotId&from&to` → `{ items: CourierDeposit[] }`.

```ts
export interface CourierDeposit {
  driverId: string;
  expectedIdr: number;
  depositedIdr: number;
  /** The sum of the courier's short settlements in the window, as a positive amount. */
  shortfallIdr: number;
  settlements: number;
}
```

- [ ] **Step 1: failing tests.** `test/unit/prisma-repositories.spec.ts`, beside `depositedInWindow`: with `cashSettlement.groupBy` mocked to answer `[{ driverId: 'k1', _sum: { depositedAmount: 90000, expectedAmount: 100000 }, _count: { _all: 2 } }]` for the first call and `[{ driverId: 'k1', _sum: { variance: -10000 } }]` for the second, `depositedByCourier('dep-1', from, to)` resolves `[{ driverId: 'k1', expectedIdr: 100000, depositedIdr: 90000, shortfallIdr: 10000, settlements: 2 }]`; both calls carry `where.depotId = 'dep-1'`, `status: VERIFIED`, `verifiedAt: { gte: from, lt: to }`, and the second adds `variance: { lt: 0 }`. An empty day resolves `[]`. `test/unit/controllers-branches.spec.ts`: `byCourier` wraps the service answer in `{ items }` and passes the two dates as `Date`.
- [ ] **Step 2: run, see them fail.**
- [ ] **Step 3: implement.**

`settlement.repository.ts`: the `CourierDeposit` interface above, and on the port:

```ts
  /** `depositedInWindow`, per courier: VERIFIED settlements keyed on `verifiedAt`. */
  depositedByCourier(depotId: string, from: Date, to: Date): Promise<CourierDeposit[]>;
```

`settlement.prisma.repository.ts`, after `depositedInWindow`:

```ts
  async depositedByCourier(depotId: string, from: Date, to: Date): Promise<CourierDeposit[]> {
    const where = { depotId, status: SettlementStatus.VERIFIED, verifiedAt: { gte: from, lt: to } };
    const [sums, shorts] = await Promise.all([
      this.prisma.cashSettlement.groupBy({
        by: ['driverId'],
        where,
        _sum: { depositedAmount: true, expectedAmount: true },
        _count: { _all: true },
      }),
      this.prisma.cashSettlement.groupBy({
        by: ['driverId'],
        where: { ...where, variance: { lt: 0 } },
        _sum: { variance: true },
      }),
    ]);
    const shortBy = new Map(shorts.map((s) => [s.driverId, Math.abs(s._sum.variance ?? 0)]));
    return sums.map((s) => ({
      driverId: s.driverId,
      expectedIdr: s._sum.expectedAmount ?? 0,
      depositedIdr: s._sum.depositedAmount ?? 0,
      shortfallIdr: shortBy.get(s.driverId) ?? 0,
      settlements: s._count._all,
    }));
  }
```

`settlement.service.ts`, after `depositedForDepot`:

```ts
  depositedByCourier(depotId: string, from: Date, to: Date): Promise<CourierDeposit[]> {
    return this.settlements.depositedByCourier(depotId, from, to);
  }
```

`settlement.controller.ts`, after `deposited`:

```ts
  /** The closing report's "Per kurir": what each courier's accepted deposits came to. */
  @ApiOkResponse({ description: '`{ items: [{ driverId, expectedIdr, depositedIdr, shortfallIdr, settlements }] }`' })
  @Public()
  @UseGuards(InternalAuthGuard)
  @ApiSecurity('internal-key')
  @Get('internal/by-courier')
  @ApiOperation({ summary: 'COD accepted at one depot in [from, to), per courier (internal service auth)' })
  async byCourier(@Query() query: DepositedCodQueryDto): Promise<{ items: CourierDeposit[] }> {
    return {
      items: await this.settlements.depositedByCourier(query.depotId, new Date(query.from), new Date(query.to)),
    };
  }
```

- [ ] **Step 4:** the three workspace commands for `delivery`; add `depositedByCourier` to the fake repository in `test/support/fakes.ts` (group its in-memory rows by `driverId` with the same three conditions).
- [ ] **Step 5:** commit `feat(delivery): accepted COD per courier, for the closing report`.

### Task 6: payment-service — the rows behind "collected"

**Interfaces — produces:** `GET payments/internal/depot-money-rows?depotId&from&to` →

```ts
{ rows: { orderId: string; channel: 'counter' | 'delivery'; method: PaymentMethod; amountIdr: number; count: number; paidAt: string }[] }
```

One row per order and method, from the query `kind=collected` already runs, placed and capped exactly as it is. `paidAt` is the latest payment of the row.

- [ ] **Step 1: failing tests** in a new `describe('PaymentService.moneyRowsForDepot')` of `test/unit/depot-money.spec.ts`, using that file's `add` helper:

```ts
it('lists what kind=collected sums, and grouping the rows gives the same numbers', async () => {
  const delivery = add({ amount: 50_000, paidAt: new Date('2026-11-10T04:00:00.000Z') });
  orders.orderDepots.set(delivery.orderId, D1);
  add({ depotId: D1, amount: 30_000, method: PaymentMethod.QRIS });
  add({ status: PaymentStatus.REFUNDED, amount: 40_000, refundedAmount: 15_000, depotId: D1 });
  add({ depotId: D2 });
  const { rows } = await service.moneyRowsForDepot(D1, from, to);
  expect(rows).toHaveLength(3);
  expect(rows.find((r) => r.orderId === delivery.orderId)).toEqual({
    orderId: delivery.orderId, channel: 'delivery', method: 'CASH', amountIdr: 50_000, count: 1,
    paidAt: '2026-11-10T04:00:00.000Z',
  });
  const grouped = new Map<string, number>();
  for (const r of rows) grouped.set(`${r.channel}#${r.method}`, (grouped.get(`${r.channel}#${r.method}`) ?? 0) + r.amountIdr);
  const collected = await service.moneyByDepot('collected', [D1], from, to);
  for (const c of collected.rows) expect(grouped.get(`${c.channel}#${c.method}`)).toBe(c.amountIdr);
  expect(grouped.size).toBe(collected.rows.length);
});

it('is refused, not cut short, on the conditions that refuse kind=collected', async () => {
  const delivery = add({});
  orders.orderDepots.set(delivery.orderId, D1);
  orders.strictFails = true;
  await expect(service.moneyRowsForDepot(D1, from, to)).rejects.toBeInstanceOf(ServiceUnavailableException);
});
```

Plus a DTO test: `to` before `from` fails, a window over 31 days fails, a non-UUID `depotId` fails. Plus, in the `PaymentPrismaRepository.moneyByOrder` block, that the collected rows map `lastPaidAt` from the query row.

- [ ] **Step 2: run, see them fail** (`moneyRowsForDepot is not a function`).
- [ ] **Step 3: implement.**

`payment.repository.ts`, on `MoneyOrderRow`:

```ts
  /** Collected only: the latest `paidAt` among the row's payments. Null for the other kinds. */
  lastPaidAt: Date | null;
```

`payment.prisma.repository.ts`: add `lastPaidAt: Date | null` to the `MoneyRaw` row type; in the three selects add, after `count`, `MAX("paidAt") AS "lastPaidAt"` (collected) and `NULL::timestamp AS "lastPaidAt"` (pending, refunded); in the final map add `lastPaidAt: r.lastPaidAt ?? null`. `test/support/fakes.ts` `moneyByOrder` returns the latest `paidAt` of each group the same way.

`payment.service.ts`: move the body of `moneyByDepot` from `const cap` down to the end of the `try/catch` plus the placement loop into a private method, and let both readers use it:

```ts
  /** The window's money rows, each placed in the depot it belongs to. Shared by both readers below. */
  private async placedMoney(
    kind: MoneyKind,
    depotIds: readonly string[],
    from: Date,
    to: Date,
  ): Promise<{
    placed: (MoneyOrderRow & { depotId: string; channel: 'counter' | 'delivery' })[];
    unplaced: { orders: number; amountIdr: number };
  }> {
    // (the existing cap check, order-depot lookup and its two refusals, unchanged)
    const wanted = new Set(depotIds);
    const placed: (MoneyOrderRow & { depotId: string; channel: 'counter' | 'delivery' })[] = [];
    const unplacedOrders = new Set<string>();
    let unplacedIdr = 0;
    for (const r of raw) {
      const depotId = r.counterDepotId ?? orderDepot.get(r.orderId);
      if (!r.counterDepotId && orderDepot.get(r.orderId) === null) {
        unplacedOrders.add(r.orderId);
        unplacedIdr += r.amountIdr;
      }
      if (!depotId || !wanted.has(depotId)) continue;
      placed.push({ ...r, depotId, channel: r.counterDepotId ? 'counter' : 'delivery' });
    }
    return { placed, unplaced: { orders: unplacedOrders.size, amountIdr: unplacedIdr } };
  }
```

`moneyByDepot` keeps its signature and its grouping loop, now over `placed` (reading `r.depotId` and `r.channel` from the row). After it:

```ts
  /**
   * The closing report's "Uang masuk": the rows `moneyByDepot('collected')` sums, for one depot.
   * Same query, same placement, same refusals, so the report's rows and its totals cannot disagree.
   */
  async moneyRowsForDepot(
    depotId: string,
    from: Date,
    to: Date,
  ): Promise<{
    rows: { orderId: string; channel: 'counter' | 'delivery'; method: PaymentMethod; amountIdr: number; count: number; paidAt: string }[];
  }> {
    const { placed } = await this.placedMoney('collected', [depotId], from, to);
    return {
      rows: placed.map((r) => ({
        orderId: r.orderId,
        channel: r.channel,
        method: r.method,
        amountIdr: r.amountIdr,
        count: r.count,
        // A collected row always has a payment with a paidAt: the query filters on it.
        paidAt: (r.lastPaidAt as Date).toISOString(),
      })),
    };
  }
```

`dto/payment.dto.ts`:

```ts
/** The closing report: one depot's collected money, row by row. */
export class DepotMoneyRowsQueryDto {
  @ApiProperty({ format: 'uuid' })
  @IsUUID()
  depotId!: string;

  @ApiProperty({ format: 'date-time' })
  @IsDateString()
  from!: string;

  @ApiProperty({ format: 'date-time', description: 'Exclusive end of the window, after `from`, at most 31 days later.' })
  @IsDateString()
  @IsNotBefore('from')
  @IsWithinDays('from', 31)
  to!: string;
}
```

`payment.controller.ts`, after `depotMoney`:

```ts
  /** The closing report's "Uang masuk": what `depot-money?kind=collected` sums, one row per order and method. */
  @ApiOkResponse({ description: '`{ rows: [{ orderId, channel, method, amountIdr, count, paidAt }] }`' })
  @Public()
  @UseGuards(InternalAuthGuard)
  @ApiSecurity('internal-key')
  @Get('internal/depot-money-rows')
  @ApiOperation({ summary: "One depot's collected money in a window, by order and method (internal service auth)" })
  depotMoneyRows(@Query() query: DepotMoneyRowsQueryDto) {
    return this.payments.moneyRowsForDepot(query.depotId, new Date(query.from), new Date(query.to));
  }
```

- [ ] **Step 4:** the three workspace commands for `payment`. The existing `moneyByDepot` suites must pass unchanged: that is the proof the extraction changed nothing.
- [ ] **Step 5:** commit `feat(payment): the rows behind a depot's collected money, for the closing report`.

### Task 7: order-service — the day's notas and its meter

**Interfaces — produces:** `GET reports/internal/closing-sales?depotId&date` →

```ts
export interface ClosingNota {
  id: string;
  orderNumber: string;
  createdAt: string;
  status: string;
  /** The daily report's rule: not CANCELLED, not VOIDED. */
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
}

export interface ClosingSales {
  depotId: string;
  /** The reported day, 'YYYY-MM-DD' (WIB). */
  date: string;
  notas: ClosingNota[];
  /** True past CLOSING_NOTA_CAP notas: the caller treats the read as failed. */
  truncated: boolean;
}
```

The route answers `ClosingSales & { meter: MeterReconciliationWithTank & { openedByName: string | null; closedByName: string | null } }`.

- [ ] **Step 1: failing tests** in a new `test/unit/closing-sales.spec.ts`, built like `test/unit/reseller-rollup.spec.ts` (`new ReportService(repo as unknown as OrderRepository, reportTestConfig(), undefined, undefined, undefined, undefined, undefined, undefined, accountNames)`):
  - two notas out of order come back oldest first, with every field of `ClosingNota` (amounts rounded, a cancelled one with `countsAsSale: false`, a voided one with its `voidReason`);
  - the window passed to `ordersForDepot` for `date: '2026-12-27'` is `2026-12-26T17:00:00.000Z` to `2026-12-27T17:00:00.000Z`;
  - `cashierName` is the account name, asked once per distinct cashier; `'Kasir tanpa nama'` when the name cannot be read; `null` when the nota has no cashier;
  - with 2,001 rows, `truncated` is true and `notas` has 2,000.
  In `test/unit/meter.service.spec.ts`: `reconcileNamed` returns the reconciliation plus the two names, and `null` for both when there is no reading. In `test/unit/report.controller.spec.ts`: the route calls `closingSales(depotId, date)` then `reconcileNamed(depotId, sales.date)` and returns both merged.
- [ ] **Step 2: run, see them fail.**
- [ ] **Step 3: implement.**

`report.service.ts`: the two interfaces above next to `DepotDailyRow`, and after `depotDailyRows`:

```ts
  /** Past this many notas in one depot-day the closing read says so instead of sending part of a day. */
  static readonly CLOSING_NOTA_CAP = 2000;

  /**
   * The closing report's sales side: the day's notas with their lines, cancelled and voided ones
   * included and marked. Reads the window `depotDaily` reads, from the same method, so the two
   * cannot disagree about which notas belong to the day.
   */
  async closingSales(depotId: string, date?: string): Promise<ClosingSales> {
    const { day, from, to } = this.dayWindow(date);
    const rows = (await this.orders.ordersForDepot(depotId, { from, to }))
      .slice()
      .sort((a, b) => a.createdAt.getTime() - b.createdAt.getTime());
    const cap = ReportService.CLOSING_NOTA_CAP;
    const kept = rows.slice(0, cap);
    const cashierIds = [...new Set(kept.flatMap((r) => (r.cashierId ? [r.cashierId] : [])))];
    const names = new Map(
      await Promise.all(
        cashierIds.map(
          async (id) => [id, this.accountNames ? await this.accountNames.nameOf(id) : null] as const,
        ),
      ),
    );
    return {
      depotId,
      date: day,
      truncated: rows.length > cap,
      notas: kept.map((r) => ({
        id: r.id,
        orderNumber: r.orderNumber,
        createdAt: r.createdAt.toISOString(),
        status: r.status,
        countsAsSale: countsAsSale(r.status),
        voidReason: r.voidReason ?? null,
        isWalkIn: r.isWalkIn === true,
        isPickup: r.isPickup === true,
        customerId: r.customerId,
        recipientName: r.recipientName,
        cashierId: r.cashierId ?? null,
        cashierName: r.cashierId ? (names.get(r.cashierId) ?? 'Kasir tanpa nama') : null,
        driverId: r.driverId ?? null,
        driverName: r.driverName ?? null,
        subtotalIdr: Math.round(r.subtotal),
        deliveryFeeIdr: Math.round(r.deliveryFee),
        discountIdr: Math.round(r.discount),
        totalIdr: Math.round(r.total),
        items: r.items.map((i) => ({
          productName: i.productName,
          unitPriceIdr: Math.round(i.unitPrice),
          quantity: i.quantity,
          lineTotalIdr: Math.round(i.lineTotal),
          isGallon: i.isGallon,
        })),
      })),
    };
  }
```

`meter.service.ts`, after `reconcile`:

```ts
  /** `reconcile`, with the names of who read the dial in the morning and in the evening. */
  async reconcileNamed(
    depotId: string,
    date: string,
  ): Promise<MeterReconciliationWithTank & { openedByName: string | null; closedByName: string | null }> {
    const result = await this.reconcile(depotId, date);
    const nameOf = (id: string | null | undefined): Promise<string | null> =>
      id && this.accountNames ? this.accountNames.nameOf(id) : Promise.resolve(null);
    const [openedByName, closedByName] = await Promise.all([
      nameOf(result.reading?.openedBy),
      nameOf(result.reading?.closedBy),
    ]);
    return { ...result, openedByName, closedByName };
  }
```

`report.controller.ts`, among the internal routes:

```ts
  /**
   * The closing report's sales side and the day's meter, for depot-service. Internal key: it
   * carries every buyer's name for the day, and depot-service has already checked the reader.
   */
  @ApiOkResponse({ description: '`{ depotId, date, notas, truncated, meter }`' })
  @Public()
  @UseGuards(InternalAuthGuard)
  @ApiSecurity('internal-key')
  @Get('internal/closing-sales')
  @ApiOperation({ summary: "One depot's notas and meter for one day (internal service auth)" })
  async internalClosingSales(@Query() q: DepotDailyQueryDto) {
    const sales = await this.reports.closingSales(q.depotId, q.date);
    return { ...sales, meter: await this.meter.reconcileNamed(q.depotId, sales.date) };
  }
```

- [ ] **Step 4:** the three workspace commands for `order`.
- [ ] **Step 5:** commit `feat(order): the day's notas and meter, for the closing report`.

### Task 8: the gates CI runs, then the PR

- [ ] **Step 1:** run every check script `.github/workflows/ci.yml` names and print only failures:

```bash
for f in $(grep -o 'scripts/check-[a-z-]*\.mjs' .github/workflows/ci.yml | sort -u); do node "$f" >/tmp/chk.log 2>&1 || { echo "FAIL $f"; tail -20 /tmp/chk.log; }; done
```

Expected: no `FAIL` line. The ones this PR can trip: `check-route-authz`, `check-controllers-registered`, `check-api-responses`, `check-endpoint-contracts`, `check-tz-usage`, `check-page-size`, `check-depot-scope`.

- [ ] **Step 2:** `npm run build` for the six workspaces, one at a time.
- [ ] **Step 3:** push `feat/closing-report-sources`, open the PR titled `feat: the source reads the nightly closing report is composed from`. The body lists the six routes with their response shapes, says nothing calls them yet, and links the spec. Wait for CI. Do not merge.

## After this plan

When PR 1 and PR 2 are live: read each new route once on production from inside the depot container for Jatiwaringin's 27 Dec and compare with the spec's fixture, then write part 2 (depot-service) against those answers.
