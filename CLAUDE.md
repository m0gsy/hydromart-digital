# Hydromart

Hydromart runs water-refill depots in Indonesia: a customer app, staff and courier apps, a franchise portal, and HR with attendance and payroll. Most services move real money, stock or pay, and `main` deploys straight to production, so a mistake reaches the depots the same day.

## Working with the owner

- Reply to the owner in Indonesian. Code, comments, commits and PRs stay in English.
- When a decision is the owner's, ask with AskUserQuestion in plain Indonesian and put the recommended option first, because the owner answers popups, not questions buried in a long message.

## Checking a change

CI runs `npm run typecheck`, `npm run lint` and `npm run build` over every workspace, then each workspace's own `test:cov` with its coverage gate. Run the same for every workspace you touched, for example:

```bash
npm --workspace=@hydromart/order-service run typecheck
npm --workspace=@hydromart/order-service run lint
npm --workspace=@hydromart/order-service run test:cov -- --maxWorkers=3
```

- Put `--workspace=` before `run`. Written after it, the flag once reached eslint instead of npm, and the lint passed without checking anything.
- After changing `packages/access` or `packages/platform`, rebuild it (`npm --workspace=@hydromart/platform run build`), because the other workspaces import its `dist/`, and a stale `dist/` makes typechecks and tests elsewhere pass or fail wrongly.
- On the owner's laptop, run one heavy job (jest, vitest, tsc, docker) at a time and keep jest at `--maxWorkers=3`. Parallel runs have crashed the 16 GB machine, and coverage suites run side by side fail with timeouts that are not real.

## Merging and deploying

- A merge to `main` deploys to production on its own (CI, then Images, then Deploy to the VPS). Merge only a PR the owner approved in the current task, and by default after 21:00 WIB, when the depots are closed, unless the owner says it can go now.
- Database migrations run on deploy. `scripts/deploy.sh` (block B-20) backs up the databases and applies a merge's new migrations before any container starts on the new code; `DEPLOY_MIGRATE` is unset on the VPS, which means `apply`. A new column still ships one release ahead of the code that reads it: first a PR with only the `migration.sql`, then the PR with `schema.prisma` and the code, so each deploy changes either the schema or the code that depends on it, never both.
- A failed health check rolls the code back but keeps the schema. So a migration that drops, renames or retypes anything ships a release after the last code that used it, and carries a `-- destructive-migration-approved: <reason>` line, or CI (`scripts/check-destructive-migrations.mjs`) fails it.

## Time

Every timestamp column is a plain `timestamp(3)` holding UTC, and business days are WIB (Asia/Jakarta). Convert with two hops: `"createdAt" AT TIME ZONE 'UTC' AT TIME ZONE 'Asia/Jakarta'`. On its own, `date_trunc('day', "createdAt")` cuts the day at 07:00 WIB.

## Shared checkout

Several Claude sessions work in this folder at the same time.

- Do branch work in a git worktree under `.claude/worktrees/`, and stage files by explicit path.
- Don't run `git add -A`, `commit -a`, `stash`, `switch`, `checkout -- .`, `restore` or `reset --hard` in the shared folder, because they take or destroy another session's uncommitted work.
- Before removing a worktree, unlink its `node_modules` junctions and check that none are left, then run `git worktree remove` without `--force`. Git on Windows follows junctions, and it has twice deleted thousands of files in other checkouts this way.

## Public repository

This repository is public. Never commit `.env` files, keys, database dumps or real customer data such as names, phone numbers and addresses, because anyone can read a pushed file at once, and a later commit does not take it back.
