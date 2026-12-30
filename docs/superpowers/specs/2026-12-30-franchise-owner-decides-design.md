# A franchise depot's claims and kasbon are decided by its owner — design

Date: 2026-12-30. Status: approved by the owner (three decisions, listed below).

## Problem

Since 30 Dec an approved expense claim is paid in cash out of the depot's till, and so is an
approved kasbon. At a franchise (WARALABA) depot that till is the franchise owner's. Yet the
decision was open to head office:

- A claim could be approved by anyone holding `expenseApprove` whose depot reach covers the
  depot. In production the MANAGER role's reach is set to the whole network, and FINANCE is
  network-wide by construction, so both could approve a franchise depot's claims.
- A kasbon at a depot with no assistant supervisor recorded could be decided by anyone holding
  `kasbonApprove` whose reach covers it (manager, HR). At a depot with one recorded, only that
  assistant could, and the franchise owner was refused.

## Owner decisions (2026-12-30)

1. At a franchise depot, claims and kasbon are decided by the depot's own franchise owner.
   Manager, finance, HR and the assistant supervisor are refused. A super admin stays as the
   fallback.
2. "Decided" is both directions: approving and rejecting.
3. When the system cannot tell whose a depot is, the decision is refused, not let through.

Company (HKP) depots keep their rules: claims by manager (up to the ceiling), finance and
super admin; kasbon by the depot's assistant supervisor, or by whoever's reach covers a depot
with none recorded.

## Rule

```text
franchise depot (ownershipType WARALABA):
    allowed  = the caller is one of the depot's recorded current owners, or a SUPER_ADMIN
    refused  = everybody else, 403 "... diputuskan oleh pemilik waralabanya."
company depot (HKP):
    unchanged
ownership unknown (depot-service unreachable, or an answer this build does not understand):
    refused, 503, for everybody except a SUPER_ADMIN deciding a claim
```

The caller is matched against the depot's recorded owners, not against a role. So the rule
holds whatever reach a role is given in the roles screen, and a franchise owner of another
depot gains nothing here.

A franchise depot with no owner recorded is decided by nobody but a super admin: an empty
owner list matches no one.

## Where

Both services ask depot-service's existing internal route `GET depots/internal/:id/owner`
(`{ ownerId, owners, ownershipType }`), which both are already allowed to call.

### payout-service (claims)

- `DepotOwnershipPort.franchiseOwnersOf(depotId)`: the owners' account ids, or `null` for a
  company depot; throws 503 on any doubt. `DepotOwnershipHttpAdapter` implements it.
- `ExpenseClaimService.loadPending`, which both `approve` and `reject` go through, calls
  `assertOwnerDecides` after the depot-scope check. A claim of no depot and a call with no
  reviewer (the service itself) skip it, as the scope check does.
- The port is a required constructor argument, placed before the optional ones: a build that
  forgets to provide it must fail to start rather than run without the rule.
- The automatic path on submit decides with no person at all, so it is for company depots
  only: a claim at a franchise depot, or one filed while ownership cannot be read, stays
  `PENDING` for a person. The submission itself never fails on that lookup. (The threshold is 0
  by default since #1401, so the path is off today; this holds if head office raises it.)

### hr-service (kasbon)

- `SupervisionPort.franchiseOwnersOf(depotId)`, same contract, in the adapter that already
  reads the depot's assistant supervisor.
- `LoanRequestService.decide`: a franchise depot takes the owner rule; only a company depot
  goes on to the assistant-supervisor rule.
- `decidableSummary` (the decision inbox count): a franchise depot's requests are counted for
  its owners only. A super admin may still decide there and is not counted: it is not their
  queue.

## Not changed

- Who is notified of a new claim or kasbon. A manager may still be told of a franchise depot's
  claim and will be refused when deciding it; the refusal names the owner.
- The roles screen and every capability list.
- The approval queue's contents: a manager still sees a franchise depot's claims.
- The claims half of "waiting for your decision" (`pending-approvals` in payout, read by
  dashboard-service by depot set, with no account named): a manager's count still includes a
  franchise depot's pending claims. The kasbon half is exact.
- A loan HR enters directly (`POST loans`, the loan import) is not a kasbon request: nobody
  decides it here, and it is not in the cash book's "Keluar".

## Tests

- payout: manager, finance, depot head and a custom role refused to approve and to reject,
  the claim stays pending; the owner approves and rejects; one of several owners; another
  depot's franchise owner refused; super admin allowed without a lookup; no owner recorded;
  ownership unreadable refuses both directions; company depot unchanged; no depot and no
  reviewer ask nobody. The adapter: owners, primary owner only, empty, company, and every doubt.
- hr: the owner decides where an assistant is recorded; assistant, manager and HR refused both
  directions with no loan created; another depot's owner refused; no owner recorded; super
  admin; ownership unreadable; the inbox count for the owner, the assistant and a manager, and
  its failure. The adapter likewise.
- Each rule was switched off once to confirm the tests fail (payout 6, hr 5).
