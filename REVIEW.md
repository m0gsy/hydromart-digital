# Review instructions

Failure in this repo means money, stock or pay comes out wrong for a depot, a franchise owner, a courier or an employee, or one depot or user sees another's data. Findings like that are always Important.

- A claim about behavior needs a file and a line as evidence.
- If a bug is part of a pattern, say so, so every case gets fixed.
- Skip lockfiles, generated files (`dist/`, `*.generated.*`, Prisma clients) and what CI already checks: types, lint, coverage gates, secret and image scans.
- Style and naming are a Nit. Report five of those at most.

## When these change, check what broke there before

Money and stock (orders, voids, refunds, payouts, commission, inventory):

- The guarded status write (compare-and-set) happens before any money or stock moves. A counter void once refunded before its guarded update and left sales half-voided.
- Side effects ride an outbox row written in the same transaction (pattern K2.3, order-service `cancel()`).
- A test proves that when the status write loses, no money or stock moves.
- A replayed request (retry, double tap, lost response) moves money or stock at most once.

Depot access:

- A route that loads a row by id calls `assertDepotAccess`, or `assertDepotOwnership` for a franchise owner, before it reads or changes anything.
- A list or report that gets no depot filter limits itself to the caller's depots (`depotScopeIds`, `reportScopeIds`). Treating a missing filter as "everything" once showed depot staff the whole network.

Dates and reports:

- A day or month boundary converts with `AT TIME ZONE 'UTC' AT TIME ZONE 'Asia/Jakarta'`. One hop, or `date_trunc` on the raw column, moves orders placed between 00:00 and 07:00 WIB into the previous day.

Database:

- A PR that adds a column does not also ship code that reads it. Deploy applies migrations before the new code starts, and each deploy changes either the schema or the code that depends on it, not both.
- A migration that drops, renames or retypes a column or table comes a release after the last code that used it and carries a `-- destructive-migration-approved:` line, because a failed health check rolls the code back but keeps the schema.

Screens and messages:

- An error message names only a cause that is certain.
- A button or action is offered only where the server accepts it.
- A screen shows an empty state and an error state, not a blank page or a raw error.
