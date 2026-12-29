# Deploying Hydromart on a single VPS

A production single-host deploy with Docker Compose: base infra
(`docker-compose.yml` → Postgres) plus the production overlay
(`docker-compose.prod.yml` → the 18 microservices behind the gateway, the Next.js web app, the
`scheduler` sidecar, and the monitoring stack — 28 containers in all).

> **Day-to-day you do not run most of this by hand.** A merge to `main` runs CI, then
> `.github/workflows/deploy.yml` runs `scripts/deploy.sh` on the box: it applies pending migrations
> (after taking a dump), pulls the commit's images in registry mode, converges the stack, waits for
> health, smoke-tests, and rolls back on failure. The numbered steps below are the FIRST install and the
> manual fallback. `bash scripts/deploy.sh` is the manual form of the same thing.

The app services are only reachable on the internal docker network. The two
ports you actually serve are **8080** (API gateway) and **3000** (web).

> Postgres (`5432`) comes from the base infra file, which publishes it on the
> host so host-side migrations can reach `localhost:5432`. It is **not** locked to
> loopback by the compose files — you MUST block it at the VPS firewall (see §1).
> Never let the public internet reach 5432.
>
> Redis is gone (Q-9). Nothing in the codebase ever imported a client; it was a
> container, a volume and an open port with no reader. After pulling this change,
> `docker compose ... up -d --remove-orphans` once, or the old container keeps
> running with nothing talking to it.

---

## 1. Prerequisites (on the VPS)

- Linux with **Docker Engine + the Compose v2 plugin** (`docker compose version`).
- **Sizing (measured on the live box, 2026-09-24):** 28 containers idle at ~2.2 GB with 15 GiB present;
  the peaks that matter are image builds, which registry mode removes. **4 vCPU / 8 GB + 4 GB swap /
  80–100 GB NVMe** is the recommended target for ~50 depots in registry mode; grow it if CPU p95 stays
  above 60% or `MemAvailable` falls under 1.5 GB. The per-container ceilings in the compose file
  (512 MB each) add up to more than 8 GB on purpose — they are ceilings, not reservations.
- **Node.js 22+** on the host (`package.json` `engines` is `>=22.24.0 <23`; the containers are already
  `node:22`). The host runs the cron backup and the migration step. Node 20 reached end of life on
  30 April 2026 and AWS SDK v3 drops it in January 2027; `deploy.sh` reports a host below 22.
- **Host firewall (required).** Allow only `22` (SSH) + `3000` + `8080` (or
  `80`/`443` with a reverse proxy — see §6). Explicitly block `5432` from the
  internet, e.g. with ufw:

  ```bash
  ufw default deny incoming
  ufw allow 22/tcp && ufw allow 3000/tcp && ufw allow 8080/tcp
  ufw enable
  ```

---

## 2. Clone + configure secrets

```bash
git clone <your-repo-url> hydromart
cd hydromart

cp .env.production.example .env
# Edit .env and fill EVERY value marked REQUIRED. Generate strong secrets with:
#   openssl rand -hex 32
```

Compose auto-loads `./.env`. The prod overlay uses `${VAR:?...}` for every
secret, so `up` fails fast with a clear message if any required value is unset.

The database passwords of the services (`HD_DB_<SERVICE>_PASSWORD`, DB-1) are not typed in: run
`bash scripts/ensure-db-roles.sh` once now. It writes the 17 lines to `.env`, then stops at "cannot reach the
Postgres container", which is expected before step 3. The roles themselves are made at the end of step 4.

---

## 3. Build + start everything

```bash
node scripts/service-keys.cjs   # one key file per service, from INTERNAL_SERVICE_KEY in .env
docker compose -f docker-compose.yml -f docker-compose.prod.yml up -d --build
```

Without those files every service but the gateway refuses to start. `deploy.sh` writes them on every later
release. First run builds the images (slow — many minutes; with `IMAGE_PREFIX` set, see "Registry mode" below,
it pulls prebuilt ones instead). Watch them come up healthy:

```bash
docker compose -f docker-compose.yml -f docker-compose.prod.yml ps
```

The app services will boot but return errors until migrations are applied
(next step) — their databases exist (init-databases.sql) but have no tables yet.

---

## 4. Run database migrations (first install only — `deploy.sh` does this for every later release)

`scripts/deploy.sh` applies a release's pending migrations itself, BEFORE any container starts on the new
code, after a fresh dump and after building new indexes concurrently (B-20, H-39). What follows is what it
runs, for a first install or a manual repair.

Migrations run from the **host** against the compose Postgres, which is
published on `127.0.0.1:5432`. Each Prisma schema reads its own
`<SVC>_DATABASE_URL` from the environment (same mechanism as
`.github/workflows/ci.yml`'s integration job), so every URL must point at
`localhost:5432` with your **prod** `POSTGRES_PASSWORD`.

**Verify schema state first.** Some of these migrations add _unique_ indexes
(one active payment per order, one primary address per customer, …). If the live
data already violates one, `db:migrate:prod` aborts partway through while building
that index. Check before you migrate:

```bash
bash scripts/verify-indexes.sh   # read-only; needs the stack (§3) up
```

[`scripts/verify-indexes.sh`](scripts/verify-indexes.sh) reports, per index,
whether it is already present and whether current data would violate it. **PASS**
= safe to migrate. A **DIRTY** result means resolve the duplicate rows first, or
the migration will fail. (On a first deploy every index shows MISSING — that's
expected; the migrate step below creates them. Re-run the check after migrating to
confirm PASS.)

```bash
# from the repo root, with .env already filled in:
npm ci                    # installs workspaces + generates Prisma clients (postinstall)
npm run db:migrate:prod   # derives every *_DATABASE_URL (16 databases) from POSTGRES_PASSWORD, then migrates
```

`db:migrate:prod` ([`scripts/migrate-prod.sh`](scripts/migrate-prod.sh)) loads
`.env`, builds every `<SVC>_DATABASE_URL` from `POSTGRES_PASSWORD` in a loop
(no more 13 manual `export` lines — that's the whole point), then fans out
`prisma migrate deploy` across all service workspaces (`--if-present`); the web
app has no schema and is skipped. Re-running it is safe — already-applied
migrations are no-ops.

> Alternative (no Node on the host): run the same script inside a throwaway
> container on the compose network — `MIGRATE_DB_HOST=postgres` swaps the host:
>
> ```bash
> docker compose -f docker-compose.yml -f docker-compose.prod.yml run --rm \
>   -e MIGRATE_DB_HOST=postgres auth bash scripts/migrate-prod.sh
> ```
>
> The host-side path above is simpler.

After migrating, restart the app tier so anything that bailed on empty tables
comes up clean:

```bash
docker compose -f docker-compose.yml -f docker-compose.prod.yml restart
```

The `scheduler` sidecar comes up with the stack and drives the internal sweeps
that nothing else calls: hourly it places due subscription orders
(`subscriptions/process-due`), daily at 08:00 it sends refill reminders
(`orders/reminders/reorder`), daily at 03:30 it enforces retention
(`retention/internal/purge`), and every 15 minutes it releases HR announcements
whose schedule has come due (`announcements/publish-due`). Without the sidecar a
scheduled announcement simply never sends — there is no timer inside hr-service.
Times are **WIB** (`Asia/Jakarta`), not UTC: the container inherits `PRICING_TZ`, so the
whole platform cuts its days at one boundary. Override just this one with `SCHEDULER_TZ`
in `.env` if you ever need to.

That was a lie for as long as it was written. `TZ` was set, but the `alpine` image ships no
zone files, so the C library read every value as UTC and each sweep fired seven hours late
— the 08:00 refill nudge went out at 15:00 WIB, the 03:30 retention purge ran at 10:30 WIB.
The container now gets the host's `/usr/share/zoneinfo`, and **every deploy prints the
scheduler's clock**, so the claim on this line is re-proved on each release instead of
being trusted:

```text
[deploy] scheduler clock WIB+0700 (TZ=Asia/Jakarta) — cron times are local, as written
```

The same was true of the HOST crontab that `scripts/install-host-cron.sh` installs (backup,
restore drill, watchdog): it followed the host's UTC clock until `CRON_TZ` was declared in
the block. Both halves now read the same `.env` value.

Watch it with `docker compose logs -f scheduler`; disable with
`... up -d --scale scheduler=0`.

Last, with the tables in place, make the service roles (DB-1) and let the services log in as them:

```bash
bash scripts/ensure-db-roles.sh
docker compose -f docker-compose.yml -f docker-compose.prod.yml up -d
```

---

## 5. Smoke test

```bash
curl -fsS http://localhost:8080/health && echo OK      # gateway
curl -fsS http://localhost:3000 >/dev/null && echo web-OK
```

Then open `http://<vps-ip>:3000` in a browser. The web app talks to the API
via `PUBLIC_API_URL` (baked at build time — default `http://localhost:8080`;
set it to your public gateway URL in `.env` **before** building if you serve a
real domain, since Next inlines `NEXT_PUBLIC_*` at build).

---

## 6. TLS / real domain (Caddy — included, opt-in)

Serving auth over plain HTTP on the public internet is not safe (bearer tokens
travel in cleartext). A **Caddy** reverse proxy is included as an opt-in `tls`
compose profile — it terminates HTTPS and auto-provisions/renews Let's Encrypt
certs. Without the profile the stack stays on plain HTTP `:3000`/`:8080`.

**Setup:**

1. **DNS** — point two records at your VPS's public IP:
   `app.your-domain.com` (web) and `api.your-domain.com` (gateway). Any names
   work; they just have to resolve to this host.
2. **Firewall** — open `80` + `443`, and _close_ `3000`/`8080` to the public so
   visitors only reach Caddy:
   ```bash
   ufw allow 80/tcp && ufw allow 443/tcp
   ufw delete allow 3000/tcp && ufw delete allow 8080/tcp
   ```
   (Caddy reaches `web`/`gateway` over the internal docker network, so they need
   no host ports. Optionally also change their `ports:` to `127.0.0.1:3000:3000`
   / `127.0.0.1:8080:8080` in the overlay for defence in depth.)
3. **`.env`** — set the domains and point the baked API URL at the HTTPS gateway:
   ```
   WEB_DOMAIN=app.your-domain.com
   API_DOMAIN=api.your-domain.com
   PUBLIC_API_URL=https://api.your-domain.com
   ```
4. **Build + run with the profile** (the `PUBLIC_API_URL` change means the web
   image must be rebuilt — it's baked in):
   ```bash
   docker compose -f docker-compose.yml -f docker-compose.prod.yml --profile tls up -d --build
   ```
   Caddy gets certs on first request (ports 80/443 must be reachable from the
   internet). Then browse `https://app.your-domain.com`.

**Security headers (H-23).** The `Caddyfile` now sets them, because this proxy is
the only component that sees TLS:

- `Strict-Transport-Security: max-age=31536000; includeSubDomains` on all three
  hostnames. No `preload` — that is a one-way submission to a browser-vendor list.
- A **Content-Security-Policy** on the web host, and a `default-src 'none'` one on
  the API host. A page's own policy comes from the web build, which names every
  inline script by hash (`apps/web/scripts/csp.mjs`), so an injected script does not
  run; Caddy only fills in a policy where an answer has none. After a deploy,
  `node scripts/check-web-csp.mjs --url https://<web>` checks one page of every shell.
- `img-src` allows any `https:` origin (object-storage host is deployment-specific)
  plus `blob:`/`data:` for camera capture and canvas renders.

**Without the `tls` profile there is no HSTS, and no CSP on the API.** A bare-IP deploy is a test posture, not a production one.

Changing the API hostname means changing `connect-src` too. Caddy's copy reads
`{$API_DOMAIN}`; a page's copy is baked from `NEXT_PUBLIC_API_URL`, like the bundle
that calls it, so the web image has to be rebuilt either way. Validate any edit before
restarting, with the Caddy image the stack pins:

```bash
docker run --rm -e WEB_DOMAIN -e API_DOMAIN -v "$PWD/infra/caddy:/etc/caddy:ro" \
  "$(grep -o 'caddy:2-alpine@sha256:[0-9a-f]*' docker-compose.prod.yml)" \
  caddy validate --config /etc/caddy/Caddyfile --adapter caddyfile
```

**More sites (HD-1).** The `Caddyfile` ends with `import sites/*.caddy`: one file per
extra site in `infra/caddy/sites/` (see its README). Their upstreams join the `edge`
network, never this project's default one. A release that changes anything under
`infra/caddy/` reloads Caddy, and a file that does not validate leaves the old config
serving and raises an alert.


### Supervisor visit photos (HD-15B)

Finding photos live in a PRIVATE bucket, `hydromart-visits`; while `VISIT_STORAGE_S3_BUCKET` is blank the
photo upload answers 503 and every other visit route works. NEO keys belong to an account, not a bucket,
and the owner chose (27 Nov 2026) to reuse the delivery account's key rather than open a new account, so
the bucket's privacy is the whole protection. Once: (1) Deploy mode `visit-bucket` creates it and fails
unless an anonymous LIST and an anonymous object GET are both refused; (2) `ENV_SET_BLOCK` with
`VISIT_STORAGE_S3_BUCKET=hydromart-visits`, then Deploy mode `env-set` for depot. Leave the two
`VISIT_STORAGE_S3_*_KEY*` values blank: compose falls back to delivery's; a dedicated key, if one is ever
made, goes there and wins. The deploy's anonymous-listing probe covers the bucket from then on.

`hydromart-pod` (proof-of-delivery photos, signatures, receipts, incident photos) is PRIVATE since 27 Nov 2026: every reader
uses a presigned link (delivery `GET :id/proof-links`, incident links, payout `POST /proofs/photo-link`). Once after
merging, run Deploy mode `storage-policy`: for that bucket it deletes the old public-read policy and proves an
anonymous GET of a probe answers 401/403 (200 fails the run). `verify-object-storage.mjs` refuses public mode on
`hydromart-pod`.

`hydromart-products` is public per folder: `products/`, `promotions/` and `qris/` are served to anyone, every other
folder is closed. `avatars/`, `resellers/` (agen photos, often a KTP) and `payment-proof/` (transfer receipts) share the
bucket and are read through links the services sign for 15 minutes. The same `storage-policy` run sets this and proves
it folder by folder. A new folder that strangers must read goes into `PUBLIC_PREFIXES` first.

---

## 7. Operations

```bash
# logs (all or one service)
docker compose -f docker-compose.yml -f docker-compose.prod.yml logs -f
docker compose -f docker-compose.yml -f docker-compose.prod.yml logs -f order

# update to new code — merge to main and let deploy.yml do it, or by hand:
bash scripts/deploy.sh              # migrations, images, converge, health, smoke, rollback on failure
bash scripts/deploy.sh --all        # rebuild/pull everything

# stop (keeps volumes/data)
docker compose -f docker-compose.yml -f docker-compose.prod.yml down

# stop AND delete Postgres data — destructive
docker compose -f docker-compose.yml -f docker-compose.prod.yml down -v
```

> Tip: alias the long invocation once —
> `alias dcp='docker compose -f docker-compose.yml -f docker-compose.prod.yml'`.

### Database roles (DB-1) — one Postgres login per service

Every service used to connect as `hydromart`, the Postgres superuser, so one compromised service could read and
write every database. [`scripts/ensure-db-roles.sh`](scripts/ensure-db-roles.sh) makes one login role per service
(`hd_auth`, `hd_order`, ... 16 in all, row privileges on its own database only) and `hd_exporter` (`pg_monitor`)
for the Postgres exporter.

- **Every deploy** runs it, after the migration block and before the new release's images are pulled and started.
  It makes each
  `HD_DB_<SERVICE>_PASSWORD` (and `HD_DB_EXPORTER_PASSWORD`) in `.env` when its line is absent or blank (64 hex,
  through `env-set.sh`, never printed; a non-blank value is never touched and must be URL-safe), then pipes
  [`infra/db/service-roles.sql`](infra/db/service-roles.sql) to `psql` as the superuser, handing it the password
  _names_ (`docker exec -e NAME`), never values. The SQL is idempotent: the roles and their passwords, CONNECT on
  their own database only, row privileges on tables, USAGE/SELECT/UPDATE on sequences, no DDL and no TRUNCATE,
  `_prisma_migrations` read-only, default privileges for the tables a later migration creates, and a closing check
  that fails the run if any `hd_` role is a superuser, bypasses row security or owns a database. A failure aborts the
  deploy before anything is touched (tree restored, alert). By hand: `bash scripts/ensure-db-roles.sh`; to look:
  `docker exec hydromart-postgres psql -U hydromart -d postgres -c '\du hd_*'`.
- **Services connect as these roles.** `docker-compose.prod.yml` gives each service
  `postgresql://hd_<service>:${HD_DB_<SERVICE>_PASSWORD:?...}@postgres:5432/hydromart_<service>` and the exporter
  `hd_exporter`. The `:?` makes compose refuse to run while a password line is missing, rather than start a service
  with an empty password: `bash scripts/ensure-db-roles.sh` puts the line back and sets the role to it. On a new box:
  Postgres up, migrations, this script, and only then the services, the order `deploy.sh` keeps.
- **Restores.** `backup-db.sh` dumps with `pg_dumpall`, which carries the roles with their password hashes and every
  grant, so a restore brings them back with the passwords `.env` holds (the script never changes a password that is
  set). After restoring a dump older than the roles, run `bash scripts/ensure-db-roles.sh` before starting the
  services.
- Migrations, `backup-db.sh` and the deploy's own probes stay on the superuser. The previous release's `deploy.sh`
  calls the script by path, so never delete or rename it. To withdraw the roles, point the compose URLs back at the
  superuser first, then make the script `exit 0`.
- The CI test stack (`docker-compose.test.yml`) already connects as these roles, with throwaway passwords made by
  `test/integration/db-roles.mjs`, so the e2e suite proves the grants before production uses them.

### The AI web (HD-9) — a second compose project on this box

[`infra/aiweb/docker-compose.yml`](infra/aiweb/docker-compose.yml) runs the AI web
(m0gsy/hydromart-ai) as project `hydromart-ai`: `aiweb` (the app), `db` (its own Postgres, never
hydromart's), `migrate` (a one-shot job), and since AI-5 `n8n` with its one-shot `n8n-setup`
(see [n8n](#n8n-ai-5) below). Caddy serves it at `https://ai.hydromart-digital.com` from
[`infra/caddy/sites/aiweb.caddy`](infra/caddy/sites/aiweb.caddy) over the `edge` network, and
answers 404 for `/api/internal/*` (n8n's alarm route is the app's alone).

- **Every deploy** runs [`scripts/aiweb-secrets.sh`](scripts/aiweb-secrets.sh) before its
  converge and [`scripts/aiweb-deploy.sh`](scripts/aiweb-deploy.sh) after `DEPLOY OK`. The first
  makes, on the box, every key whose line is absent from `.env` (`AIWEB_*` database passwords,
  n8n's keys, `AI_TOKEN_SIGNING_KEY`, `TOTP_ENCRYPTION_KEY`, `AI_WEB_RETURN_URL`), through
  `env-set.sh`, never printing a value; `.env`'s nightly encrypted backup carries them off the
  box. It also keeps n8n's entry in `MACHINE_ACCOUNTS` (below), before the converge, so
  auth-service is recreated with it under the same deploy's gate.
  `TOTP_ENCRYPTION_KEY` is made only while `hydromart_auth.totp_credentials` is empty (a
  read-only count): over sealed secrets a new key would be data loss, so it writes nothing,
  alerts, and the old key comes back from the `.env` backup. The second pulls any missing image
  by digest (logged in with the Deploy job's own token, logged out at once), makes every network
  the release uses without starting anything (`up --no-start --no-recreate`, the app, the render
  worker and n8n held at the containers they have), closes the host's ssh to those networks
  ([below](#the-hosts-ssh-closed-to-the-ai-web)) before any container of the project starts on
  them, starts the
  database, applies [`infra/aiweb/roles.sql`](infra/aiweb/roles.sql) (`ai_owner` owns database
  `ai` and migrates; `ai_app` exists; `n8n` owns database `n8n`; each role may connect to its own
  database only), migrates as `ai_owner` (15 minutes at most), removes n8n and runs `n8n-setup`
  (5 minutes at most), only then gives `ai_app` its password
  ([`infra/aiweb/app-role.sql`](infra/aiweb/app-role.sql), row privileges only), starts the app,
  the render worker and n8n until all are healthy, and probes. The probe tries every address of
  every running hydromart container on every TCP port it exposes, from inside the app's container
  and again from inside n8n's and the render worker's (which must not reach the internet either:
  see ["Buat video"](#buat-video-on-production-ai-18-h2)): only no answer at all (a timeout) or no route counts as isolated, while a
  connection or a refusal is a breach, and each one's own database must open or the probe counts
  itself blind. It also checks that only Caddy and `aiweb` sit on `edge` and only n8n on its
  `egress` network, that nothing publishes a host port but n8n's editor on `127.0.0.1:5678`, that
  no host port hydromart publishes opens, that the host's ssh answers neither at any gateway of
  their networks nor at the public address ([below](#the-hosts-ssh-closed-to-the-ai-web)), that
  the public URL answers, that the app and n8n both
  reach hydromart's API and the app reaches n8n, that n8n holds exactly what git holds
  (hydromart-ai's `drift.mjs`), and that `ai_app` holds exactly `INSERT, SELECT` on its two
  record tables and `INSERT, SELECT, UPDATE` on `hd_events`. Every target is printed with its
  outcome.
- **A failure there never fails hydromart's deploy.** It prints `[aiweb] !!` lines, alerts once
  (again when the reason or the release changes, else weekly) and leaves the AI web as it was:
  a refused pull or a failed migration does not touch the running app, nor the password it
  connects with. deploy.sh stops the step after 30 minutes.
- **A release is a PR** that changes the four `ghcr.io/m0gsy/hydromart-ai@sha256:` digests in
  the compose file: the app (on `aiweb` and `site`), `migrate`, n8n (one digest on both `n8n`
  and `n8n-setup`) and the render worker; hydromart-ai's CI prints them for every commit on its
  main, and the probe fails a release whose four images are not one commit. To go back, revert that PR; a
  migration it applied stays applied, so every AI web migration must be expand/contract: the
  release before it must still run on the new schema. n8n's workflows go back with it: its
  setup publishes the reverted image's copy of git.
- **Kill switch for AI tokens:** keep the line and blank it (`AI_TOKEN_SIGNING_KEY=` through
  deploy mode `env-set`, `services` = `auth`). Deleting the line instead makes a new key on the
  next deploy.
- **Its first appearance takes two deploys:** deploy.sh changes run one release late (its own
  header says why), so the deploy that merges HD-9 only reloads Caddy (the certificate). Press
  Deploy (mode `deploy`) once after it to bring the AI web up.

By hand, on the box:

```bash
alias dca='docker compose -f infra/aiweb/docker-compose.yml --env-file .env'
dca ps; dca logs -f aiweb
bash scripts/aiweb-deploy.sh --probe   # the isolation probe, against what runs now
bash scripts/aiweb-deploy.sh           # a full run; a missing image needs the Deploy workflow's token
bash scripts/aiweb-firewall.sh         # close the host's ssh to the AI web now (cron: every 5 minutes)
bash scripts/backup-aiweb-db.sh         # dump databases ai and n8n now (the 03:05 job)
bash scripts/backup-aiweb-db.sh --drill # restore the newest AI web dump into a scratch container
bash scripts/aiweb-n8n-check.sh         # n8n's drift, its machine secret's day, 2FA on every account (the 04:40 job)
dca logs -f n8n                         # n8n's own log (a failed run is kept ~72 h, readable in the editor)
```

`--probe` reads `.env` through Compose: when a key the file requires (`:?`, such as
`AIWEB_RENDER_TOKEN`) is missing, every Compose call fails and the probe says "no aiweb container is
running". `dca config -q` names the key; a deploy makes it.

#### n8n (AI-5)

hydromart's events go to the AI web first (`POST /api/ingress/hd`, signed, recorded in its
`hd_events` before it answers); the AI web hands each one to n8n on the private network, and n8n
acts on hydromart only through `https://api.hydromart-digital.com`, with a machine account whose
token carries up to three capabilities (`franchiseApplicationNotify`, `morningSummaryNotify` for the AI-9
morning summary, `aiAccessRequestNotify` for AI-7c). n8n is hydromart-ai's image (n8n
2.48.8 with its configuration locked in, the workflows from git and their setup): the compose file
gives it only its database, its encryption key and the editor's address. It sits on `private` and
its own `egress` network (its way to the public API, which nothing else joins), keeps nothing
outside its database (its `~/.n8n` is in memory), and publishes one port, the editor, on the box's
loopback only.

- **Every deploy** sets n8n up from git: `n8n-setup` stores the two credentials (the AI web's
  token, the machine account), unpublishes everything, imports and publishes the image's
  workflows, and checks the result; n8n then starts. A failed setup leaves n8n off (removed, so
  the watchdog cannot start it half set up) and the deploy reports the AI web as not deployed;
  events wait in `hd_events`, retried without end, until a deploy sets n8n up.
- **Keys**, made by `aiweb-secrets.sh` when their line is absent: `AIWEB_N8N_DB_PASSWORD`,
  `AIWEB_N8N_ENCRYPTION_KEY` (seals n8n's stored credentials: made once, never delete its line;
  it travels in the `.env` backup, and the weekly drill proves it still opens the backed-up
  credentials), `AIWEB_N8N_TOKEN` (the AI web and n8n, both ways), `AIWEB_N8N_MACHINE_ID`.
- **The machine secret** (`AIWEB_N8N_MACHINE_SECRET`, valid until `AIWEB_N8N_MACHINE_NOT_AFTER`)
  is rotated by any deploy from 30 days before its day: a new one until today + 89 days, and
  `MACHINE_ACCOUNTS` rewritten to keep the old entry (n8n holds it until that deploy's setup) and
  add the new one. Only n8n's entries are touched; another account's are kept as they are.
  `aiweb-secrets.sh` writes nothing if `MACHINE_ACCOUNTS` does not parse, or if the release being
  deployed has no capability `franchiseApplicationNotify` (auth-service would refuse to boot, and
  a rollback does not undo `.env`). n8n's entry carries both scopes, but each only while this tree
  and the last good release (`.deploy/last-good-sha`) both hold it: `morningSummaryNotify` is added
  on the first deploy after the release holding it has become the last good one (the n8n morning
  summary works from then on), and dropped again, in every n8n entry, if a rollback or removal makes
  it not so. Until then the deploy logs `the last good release <sha12> has no capability
  morningSummaryNotify yet; n8n's entry gets it on a later deploy` and goes on. The nightly check
  alerts when fewer than 14 days are left:
  press Deploy (mode `deploy`).
- **Scopes** (AI-9): the release carries a second capability, `morningSummaryNotify`, for n8n's
  trigger of the Direksi morning summary (`POST crm/api/v1/notifications/external/morning-summary`,
  contracts/ai-v1/notifications.openapi.json). `aiweb-secrets.sh` writes it into n8n's
  `MACHINE_ACCOUNTS` entry beside `franchiseApplicationNotify` once the release holding it is the
  last good one (on the box since the deploy of cecff4b2d, 25 Nov 2026); without it the route
  answers 403 to n8n. The n8n workflow (hydromart-ai 0e51d9c, `hd-morning-summary`) calls it every
  day at 07.00 WIB; a run missed while n8n is down is not caught up: run it once from the n8n
  editor the same day. crm also
  needs `DASHBOARD_SERVICE_URL` (set in the compose files) to ask each recipient's queues.
  A 503 from the route means some recipient was not reached (their queues could not be read at all):
  rerun the same body the SAME WIB day; after midnight WIB the date is no longer today (400) and the
  unfinished recipients get nothing for that day.
- **Scopes** (AI-7c): a third capability, `aiAccessRequestNotify`, for n8n's "someone asks for AI web
  access" call (`POST crm/api/v1/notifications/external/ai-access-requested`, ids only; hydromart looks
  up the names and tells the holders of `legalEntityAiAccess`). `aiweb-secrets.sh` adds it to n8n's
  `MACHINE_ACCOUNTS` entry on the first deploy after the release holding it is the last good one
  (read on the box 25 Nov 2026 with a4a2b2a4a live); without it the route answers 403 to n8n.
  The n8n workflow (hydromart-ai bd6de7e, `ai-access-request`) calls it for each "Minta akses" form
  sent in the AI web. crm needs `DEPOT_SERVICE_URL` (already set) for entity names;
  a 503 means the requester, the entities or a recipient could not be read: n8n retries the same body.
  The route caps itself: 3 distinct requests per requester and 30 overall per rolling hour; past it the answer is 200 with `capped: true` and nothing is sent (a warning is logged).
- **Scopes** (HD-18): a fourth and fifth capability, `orderStatusByPhone` and `customerReminderNotify`,
  for the machine routes behind n8n's WhatsApp answers and customer reminders.
  `aiweb-secrets.sh` adds each to n8n's `MACHINE_ACCOUNTS` entry on the first deploy after the release
  holding it is the last good one; until then the routes answer 403 to n8n.
  `POST order/api/v1/machine/orders/by-phone` (body `{ "msisdn": "<WhatsApp number>" }`: a POST on
  purpose, so the number is in no access log, and `msisdn` is redacted from the audit entry) answers
  that number's running orders and last 3 finished ones, and an empty list for an unknown number
  (a 503 means auth-service could not be asked: retry, never read it as "no orders").
  `POST crm/api/v1/notifications/external/customer-reminders` (`{ "kind", "date" }`, kind one of
  `SUBSCRIPTION_TOMORROW`, `POINTS_EXPIRING`, `UNPAID_ORDER`; date today in WIB, else 400) files the in-app
  and push reminder per due customer and answers counts; a retry or a second tick sends nothing twice
  (`skipped`). crm needs `ORDER_SERVICE_URL` and, new, `LOYALTY_SERVICE_URL` (set in the compose
  files). Recommended cron (WIB): `SUBSCRIPTION_TOMORROW` once a day at 17.00, `POINTS_EXPIRING` once a
  day at 10.00, `UNPAID_ORDER` every 10 minutes (an order is reminded once it is 40 of the 60 minutes
  to the auto-cancel). The reminder window is `abandonMinutes`/3 wide (20 minutes by default), so the
  n8n cron must run at most every 10 minutes, or an order can slip through between two ticks; if
  the cancel setting is lowered the window shrinks with it. An admin sweep run with a smaller
  `olderThanMinutes` can cancel an order before its reminder. Orders booked for a later slot and
  subscription deliveries are never reminded, because the sweep never cancels them either (one shared
  predicate). A tick that finds more than 200 unpaid orders (1000 subscriptions, 500 point lots) answers
  `truncated: true` and logs a warning; the oldest are served first and the next tick takes the rest.
  WhatsApp stays `pending` in every answer until per-number consent (HD-13) exists.
- **Scopes** (HD-15): a further capability, `maintenanceDueNotify`, for n8n's daily maintenance sweep
  (`POST crm/api/v1/notifications/external/maintenance-due`, body `{"date":"<today WIB>"}`,
  contracts/ai-v1/notifications.openapi.json). `aiweb-secrets.sh` adds it to n8n's `MACHINE_ACCOUNTS` entry on the
  first deploy after the release holding it is the last good one; until then the route answers 403 to n8n. n8n
  should call it once a day at 07:30 WIB; hydromart tells the depot's Kepala, the supervisors over it and HQ Operasional
  of each item due by days or by water volume, once and then every 3 days while it stays due. crm needs
  `DEPOT_SERVICE_URL` (already set); depot-service needs `ORDER_SERVICE_URL` (already set) to read the meter volume.
  Two more capabilities ride the same list (HD-14): `complianceDueNotify` (`POST .../external/compliance-due`, the daily
  permit and lab-test sweep, same body) and `qualityHoldNotify` (`POST .../external/quality-hold`, body
  `{"holdDepotId","status","changedAt"}` from the `depot.quality_hold_changed` event; the depot id is `holdDepotId`
  because a body key named `depotId` makes the depot-scope guard refuse a machine token). Without them n8n gets 403.
  hydromart re-reads the depot's live hold state and answers `{"notified":0,"stale":true}` (200, do not retry) when the
  event no longer agrees; 503 means retry.
- **Partner royalty bills** (HD-23): a further capability, `partnerBillGenerate`, for n8n's monthly draft run
  (`POST payout/api/v1/external/partner-bills/generate`, body `{"month":"YYYY-MM"}` of a closed month; it answers counts only:
  `made`, `existing`, `skippedZero`, `unassigned`, `commissionRows`). `aiweb-secrets.sh` adds it to n8n's scopes like the
  others. Run it from the 8th. Finance approves each draft on `/hq/partner-bills` (one click sends it); approval is refused
  with 409 `BANK_ACCOUNT_MISSING` until the franchisor's official account is entered on `/hq/legal-entities`. The amount is
  HQ's commission (the `COMMISSION` ledger rows, metric W-05); with no commission scheme set `commissionRows` is 0 and
  nothing is billed. Franchise ledger balances are no longer paid out (409 `PAYOUT_BY_PARTNER_BILL`). payout-service needs
  `DEPOT_SERVICE_URL`, `CRM_SERVICE_URL` and `AUTH_SERVICE_URL` (all already set); migrations: depot-service
  `20261126200000_legal_entity_bank_account`, payout-service `20261126201000_partner_bills`.
  A 503 means the due items, the meter volume, a recipient list or a recipient could not be read: rerun the same
  body the SAME WIB day (an unreadable meter is an error, never "nothing due").
  Each person is told per item: the depot's Kepala and the supervisors over it get one digest per depot listing its due
  items, HQ Operasional (every HEAD_OFFICE account, who gets no depot digest on top) one digest per run, sent when an item it has not heard of is due, with the due count per depot. A depot digest names up to 5 items and "dan N lainnya"; the tap opens the maintenance screen, which lists them all (it does not filter by the link's depot yet). A person not
  reached is told on the next run; everyone else is reminded every 3 days while an item stays due.
  **First run after the release:** every item already past its date (or over its volume) is found due at once, so each
  Kepala, overseer and HQ account gets one digest row (bell, push, email) on that first call, then reminders every 3
  days. Run it by hand from the n8n editor in working hours the first time, not at 07:30.
  **Rollout order:** depot-service's migration `20261125200000_maintenance_volume_limit` makes `intervalDays` and
  `nextDueAt` nullable. A release from before it reads both without a null check, so a volume-only item (no day
  interval) created while old and new depot-service run side by side makes the old one answer 500 on that depot's
  maintenance list. Do not create volume-only items until the rollout has finished, and a code rollback needs
  `rollback.sql` of that migration too (it resets items due by volume to "healthy for 365 days").
- **Ordering over WhatsApp** (plan v3, HD-3): a further capability, `orderViaWhatsApp`, for n8n's
  four order routes on number 2: `POST order/api/v1/machine/orders/wa/catalog`, `.../wa/quote`, `.../wa` (place)
  and `.../wa/cancel`. Personal data (`msisdn`, name, address, location) sits nested under `customer`, so the audit
  entry stores only `[object]`; `quoteId`, `placeBy` and `orderNumber` stay on top. A business outcome is 200 with
  `kind` (`PLACED`, `QUOTE_CHANGED`, `DEPOT_CLOSED`, `NEEDS_CS`, ...); 503 means a dependency did not answer: retry
  the same body (place is idempotent per `quoteId`, cancel per order). HD-3 defined the capability and HD-5 added
  it to n8n's entry in `aiweb-secrets.sh` (never to the AI web's own token: the AI web holds no order scope), one
  release later because auth-service refuses a scope it does not know at boot.
  **Off until switched on per depot:** the depot setting `waOrder` (env default `ORDER_WA_ORDER`, `0`) must be `1`
  before any quote is priced; every other depot answers `DEPOT_NOT_ENABLED`. Pilot: Jatiwaringin only. A QRIS
  buyer pays and sends the proof on the order's tracking link (HD-4); a rollback below HD-4 with a depot still on
  would leave a QRIS order waiting at the accept gate until the abandon sweep cancels it, so set `waOrder` back to
  0 first. The depot also needs its opening hours filled in: a depot with none answers `DEPOT_CLOSED` to WhatsApp.
  **Rolling back the AI web pin (HD-7, hydromart-ai af10e1f):** the migration `20261224100000_wa2_order_draft` only
  adds nullable columns to `wa_menu_sessions`, so an older pin runs on it unchanged. But only the new code empties a
  draft: a draft holds the customer's pin, address and the ids of the messages that carried them, and the 6-hourly
  sweep (`purgeDrafts`) clears every draft past its 15-minute expiry and empties those messages. So when ordering has
  been on, first blank `AIWEB_WA2_ORDER_ENABLED` (env-set, deploy), let one sweep run after the last draft expired,
  then roll the pin back.
  **Rolling back below hydromart-ai ee0f398 (#120):** the migration `20261224110000_wa_audit_erase` only adds the
  audit action `ERASE`, so an older pin runs on it. But while an `ERASE` row ("Hapus data satu nomor" was used) is among
  the 20 latest audit rows, an older pin cannot open Setelan CS: that page lists them, and Prisma refuses an action its
  client does not know. `wa_audit` is append-only, so do not delete the row; fix forward instead.
  **Schema:** `orders.waPaymentMethod` (`CASH`/`QRIS`, NULL = not a WhatsApp order) came one release earlier
  (HD-3a, `20261223210000_order_wa_payment_method`). Roll this code back before that migration's `rollback.sql`,
  or every order query fails (P2022).
  **Accept gate:** a WhatsApp order cannot go CREATED -> CONFIRMED until payment-service holds a live payment for
  it (a pending CASH row for a cash order, PAID for QRIS): 409 `ORDER_WA_QRIS_NOT_CONFIRMED` sends staff to the
  Payments menu, 503 `ORDER_WA_PAYMENT_UNREADABLE` means retry. Confirming the QRIS proof accepts the order itself.
  New internal routes (internal key, no new env): payment `POST payments/internal/for-wa-order`, crm
  `POST whatsapp/internal/order-consent-preview` and `.../order-consent`, auth
  `POST auth/internal/customers/:id/whatsapp-consent`. crm's preview answers 503 while its WhatsApp settings are
  incomplete, so no quote promises status updates that cannot be sent.
  **Paying a QRIS order (HD-4):** the WhatsApp reply's `/track?token=` link shows the depot's own QRIS image
  (never its bank account) and the total while the order is CREATED and unpaid (`waQris` on
  `GET orders/track/:token`, now `Cache-Control: no-store`), and takes the receipt with no login at
  `POST payments/api/v1/payments/track/:token/proof` (10 per minute per client; the link token is the credential).
  One receipt per payment, and only on a PENDING one: a later upload stores nothing. A receipt sent after the order
  was cancelled lands on a PENDING QRIS payment (opened for it if the cancellation failed the old one) and the depot
  is told, as PAY-1 does for the app (the reconciliation screen counts it as unsettled): staff confirming it on the
  order ("Konfirmasi lunas") makes the cancelled-order reconcile refund the money; rejecting it ends there. A
  cancelled order already refunded takes no receipt (409, the page points to CS). Each tracking-link receipt is on the audit trail as
  `payment.proof.tracking_link` (actor `tracking-link`). The same first-receipt rule now holds in the app: a
  second upload used to delete the receipt staff were checking. New internal routes (internal key, no new env):
  order `GET orders/internal/track/:token`, depot `GET depots/internal/:id/qris`. The depot needs its QRIS
  uploaded (Depot form > QRIS), or the page shows no card and the order waits at the accept gate.
- **Nightly** at 04:40 [`scripts/aiweb-n8n-check.sh`](scripts/aiweb-n8n-check.sh) (log
  `/var/log/hydromart-aiweb-n8n.log`) runs hydromart-ai's `drift.mjs` inside n8n: what is
  published, and the credentials n8n holds, must be what the image's copy of git holds. A drift
  alerts once. Workflows change only by a PR in hydromart-ai and a release here; whatever is
  changed in the editor is drift, and the next deploy's setup unpublishes it. The same job reads
  database n8n for accounts that can sign in to the editor without 2FA (D5, owner decision
  24 Nov 2026: n8n Community cannot make 2FA compulsory, the risk is accepted with this check). It
  alerts with their roles, never their addresses, and says how many are invites not yet taken: turn
  2FA on for the account in the editor (Settings, Personal), or remove the account or the invite
  (an invite cannot turn 2FA on before it is taken). Like every alert here it is said when it
  starts or changes, then weekly while it lasts. A query that fails, as after an n8n upgrade
  renames a column, alerts as "could not check".

**The editor**, through an ssh tunnel only (n8n's port is on the box's loopback):

```bash
ssh -L 5678:127.0.0.1:5678 hydromart@<box>
# then open http://localhost:5678 on your own machine
```

The first visit creates n8n's owner account. Do it at once, right after n8n first runs: until it
is done, whoever reaches that page first becomes the owner. Use a long unique password and turn on
two-factor authentication in the editor (Settings, Personal, per the access procedure); the
editor is for looking, not for changing workflows.

**Connecting hydromart's events (the owner, once):**

1. In hydromart's console at `/hq/webhooks` (SUPER_ADMIN), register
   `https://ai.hydromart-digital.com/api/ingress/hd` for `franchise.application_submitted` ONLY
   (never `delivery.delivered`, which carries a recipient's name). Copy the signing secret it
   shows once (64 hex characters).
2. Put `AIWEB_HD_EVENT_SECRET=<that secret>` in the `ENV_SET_BLOCK` repository secret, run Deploy
   with mode `env-set` and `services` left empty, then Deploy with mode `deploy`. The AI web is
   recreated with the secret; until then its ingress answers 503 and hydromart keeps retrying.

**Rotating that secret** (`contracts/ai-v1/events.openapi.json`, "Rotating the secret"): make a
new one (`openssl rand -hex 32`), set `AIWEB_HD_EVENT_SECRET_NEXT=<new>` (env-set, then deploy:
the AI web now accepts both), replace the endpoint's secret with
`PATCH https://api.hydromart-digital.com/admin/api/v1/webhooks/<id>` `{"secret":"<new>"}` as a
SUPER_ADMIN (the console has no rotate action yet), wait 5 minutes, then set
`AIWEB_HD_EVENT_SECRET=<new>` and `AIWEB_HD_EVENT_SECRET_NEXT=` (env-set, then deploy). Never
rotate by deleting and registering the endpoint again: that drops its queued deliveries.

**Kill switches**, fastest first:

- n8n off at once, on the box: `dca rm -sf n8n`. A removed container is one the watchdog leaves
  alone; the next deploy starts it again, unless the next switch is set too.
- n8n off and cut off from hydromart: keep `AIWEB_N8N_MACHINE_SECRET` and blank it (env-set, then
  deploy). Its entry leaves `MACHINE_ACCOUNTS` (auth refuses n8n from that deploy's converge), the
  AI web step removes n8n and never sets it up, the probe and the nightly check say "switched
  off". Events wait in `hd_events`. Back on: delete that line on the box (or, through the
  workflow, set it to any word with `AIWEB_N8N_MACHINE_NOT_AFTER=` blank) and deploy: a new
  secret is made and n8n set up with it.
- No event into the AI web: switch the endpoint off at `/hq/webhooks` (hydromart keeps what it
  queued and sends it when switched back on), or blank `AIWEB_HD_EVENT_SECRET` (env-set, then
  deploy: the ingress answers 503 and hydromart retries).
- Every AI and machine token: `AI_TOKEN_SIGNING_KEY` kept and blanked (above).

**A stuck event.** Each is a row of `hd_events` in database `ai`; the AI web retries a `PENDING`
one without end (30 s, 1, 2, 5, 10 minutes, then every 15) and tells on-call at the third
failure. As the database's superuser:

```bash
dca exec db psql -U postgres -d ai
```

```sql
-- what waits, and why
SELECT event_id, event, attempts, next_attempt_at, last_error, received_at
FROM hd_events WHERE state = 'PENDING' ORDER BY received_at;
-- try one again now (the sweep picks it up within 30 seconds)
UPDATE hd_events SET next_attempt_at = NULL WHERE event_id = '<eventId>' AND state = 'PENDING';
-- give one up for good: kept, never sent again, a replay of it deduped
UPDATE hd_events SET state = 'IGNORED', next_attempt_at = NULL,
  last_error = left('given up by <who> on <date>: <why>', 300)
WHERE event_id = '<eventId>' AND state = 'PENDING';
```

Never delete a row: `hd_events` is the dedupe ledger, and a deleted event would be processed
again when hydromart replays it.

Looked after between deploys (HD-9b), each apart from hydromart's own jobs so neither can fail or
hide the other:

- **Backups.** [`scripts/backup-aiweb-db.sh`](scripts/backup-aiweb-db.sh) dumps databases `ai`
  and `n8n` (one file: ai's dump, a `\connect n8n` line, n8n's) at
  03:05 next to hydromart's dumps, as `aiweb-<stamp>.sql.gz` (gzip, plaintext on the box like
  hydromart's; 14 kept). `backup-offsite.sh --aiweb` copies it off the box, encrypted
  ([D8](#offsite-copies-are-encrypted-d8)), at 03:22 under
  `<prefix>-aiweb/` with its own 14, `backup-second-provider.sh` copies it to the second provider
  at 04:00, `--drill` restores it weekly (Monday 04:45, log
  `/var/log/hydromart-aiweb-drill.log`) into a throwaway container on a throwaway internal
  network, with 512m of memory and half a CPU, and compares it with the live database; for n8n it
  then starts the image the live n8n runs on that network alone (1g, half a CPU, no capability),
  which must open one restored credential with the `AIWEB_N8N_ENCRYPTION_KEY` `.env` holds (the
  value is never printed). `check-backup-freshness.sh`
  alerts at 05:00 when any of that stopped. No dump is taken while the backup disk is 95% full
  (alerted). A missing AI web is said once a week; it never writes admin-service's backup card,
  which shows hydromart's verdict.
  If `install-host-cron.sh` could not create the drill's log (no passwordless sudo), it says so,
  installs the block anyway, and points the drill and the freshness check at
  `.deploy/hydromart-aiweb-drill.log` in the repo; n8n's nightly check likewise falls back to
  `.deploy/hydromart-aiweb-n8n.log`. Run once as the deploy user (sudo asks for its password),
  and the reinstall moves them back:

  ```bash
  sudo touch /var/log/hydromart-aiweb-drill.log /var/log/hydromart-aiweb-n8n.log
  sudo chown "$(id -un)" /var/log/hydromart-aiweb-drill.log /var/log/hydromart-aiweb-n8n.log
  bash scripts/install-host-cron.sh
  ```

- **Watchdog.** Every 5 minutes, after hydromart's own check, under the stack lock and for at most
  60 seconds: an `exited` or `created` `db`, `aiweb` or `n8n` is started again with `docker start`
  (the same container and image deploy left, never a pull or a compose `up`), the database
  first. Running but unhealthy, `restarting` (a crash loop), `paused`, `dead` and `removing` are
  alerted after two sightings and never started; those and a start that fails are said once per
  container until all run healthy again. `migrate` and `n8n-setup` are never touched, and a
  missing container (n8n switched off) is left to deploy.
- **docker-gc.** The daily prune keeps the AI web images the compose file pins (n8n's
  included), those it pinned in the release before (a revert's rollback), and any a container
  uses, and removes the rest of that project's images. It leaves them all alone when the compose
  file pins no digest, and skips them (until the next day) while a deploy holds the stack lock.
  For hydromart's own images, two cleanups run (owner decision 2026-11-29, after the root disk
  reached 85%). Every successful deploy runs `docker-gc.sh --keep-releases <new> <previous>`
  right after DEPLOY OK. It removes every `${IMAGE_PREFIX}<service>:<tag>` image except the
  release that runs and the one before it. The daily 04:00 `--old-images` run removes unused
  images pulled more than 48 hours ago. Runs queue on `.deploy/docker-gc.lock` and never collide,
  and a run that fails alerts. A rollback further back than the previous release pulls its
  images from the registry.

#### The AI web's own machine account (AI-31)

The AI web's agents (the first: Keuangan's daily cash-anomaly scan) read hydromart's AI read API on a
schedule with nobody signed in. They use ONE machine account of the AI web app, separate from n8n's
(never n8n's id, secret or token), read-only, with the single capability `aiReadAgent` (SUPER_ADMIN
only and in `CUSTOM_FORBIDDEN`: it exists for this account alone).

- **What it may read.** `GET dashboard/api/v1/ai/read/money`, the same route a person's AI token uses
  (contracts/ai-v1/read.openapi.json), for the whole network (every depot and legal entity, no role to
  narrow by), and only the metrics P-01, U-02, U-04 and U-05 (403 for any other). Every other route of
  the read API, and every other family (people, HR, stock), answers 403 to it. `split=depot` on U-02,
  U-04 and U-05 answers per depot, each row with its `depotId` and depot `code` (P-01's split keeps its `depotId` only). Every machine
  read is written to the audit trail first (actor = the account id); if the trail cannot be written the
  answer is 503 and nothing is read.
- **How the app gets in.** `scripts/aiweb-secrets.sh` makes and rotates `AIWEB_APP_MACHINE_ID`,
  `AIWEB_APP_MACHINE_SECRET` and `AIWEB_APP_MACHINE_NOT_AFTER` by exactly n8n's rules (made when the
  line is absent; a new secret from 30 days before its day, valid until today + 89 days UTC;
  `MACHINE_ACCOUNTS` keeps this id's entries that are still valid beside the new one, every other
  account's entries as they were; nothing written when the value does not parse). The scope is written
  only while this tree AND the last good release hold `aiReadAgent`: on the first deploy after the
  capability ships the line `... has no capability aiReadAgent yet; the aiweb machine account is made
  on a later deploy` is normal and the deploy goes on. The compose file hands the id and the secret to
  the `aiweb` service ONLY, as `HYDROMART_MACHINE_ID` and `HYDROMART_MACHINE_SECRET` (never to n8n or
  n8n-setup; check-aiweb-compose.mjs refuses any other reader, and refuses n8n's keys in the app). The
  app trades them at `POST /auth/api/v1/auth/machine/token` (body `{ "accountId", "secret" }`, a 15-minute
  ES256 token, aud `hydromart-machine`, scopes `["aiReadAgent"]`), caches the token until it expires and
  calls the money route with it.
- **Rotation reaches the running app.** The value of `HYDROMART_MACHINE_SECRET` is part of the
  `aiweb` service's configuration, so the deploy's `up -d` (step 8 of scripts/aiweb-deploy.sh)
  recreates the app container when the secret changes. The old secret stays valid in
  `MACHINE_ACCOUNTS` until it lapses (its own day), which covers the window between auth-service's
  converge and the app's recreate: the same dual-entry rule as n8n's.
- **Kill switch.** Keep `AIWEB_APP_MACHINE_SECRET` and blank it (deploy mode env-set, then deploy): its
  entries leave `MACHINE_ACCOUNTS` (auth refuses the account from the converge), the line stays blank
  and the app gets no secret, so the scheduled reads stop; n8n and everything else are untouched. Back
  on: delete the line on the box (or set any word with `AIWEB_APP_MACHINE_NOT_AFTER` blank) and deploy.
- **Staging.** The staging AI web keeps NO machine account: its hydromart is the mock, so the agents'
  scheduled reads are off there (infra/aiweb-staging/docker-compose.yml and
  scripts/aiweb-staging-secrets.sh are unchanged).

#### Go-live of depothydromart.id (AI-15, PR-S5(ii))

The public site is a second service of the AI web's own image, `site` in
[`infra/aiweb/docker-compose.yml`](infra/aiweb/docker-compose.yml): `SITE_MODE=live`, `SITE_URL=https://depothydromart.id`,
`SITE_INDEXABLE` unset, connecting as `ai_site` (reads `site_live_pages` and `site_live_claims`, counts hits in
`site_daily_hits`, nothing else; [`app-role.sql`](infra/aiweb/app-role.sql) puts exactly that back after every migration;
its password is `AIWEB_DB_SITE_PASSWORD`, made by `scripts/aiweb-secrets.sh`). **Live since the go-live PR (7 Dec 2026)**:
no profile, so `up` starts it; Caddy serves `depothydromart.id` from
[`infra/caddy/sites/depothydromart-id.caddy`](infra/caddy/sites/depothydromart-id.caddy). `site` runs the whole app
image, so that file is its wall: only the site's own public paths pass, mapped onto the app's `/situs` routes (`/` to
`/situs`, the seven pages such as `/peluang` to `/situs/peluang`, `/skrip/*`, `/font/*`, `/brand/*`, `/_hit`,
`/robots.txt`, `/sitemap.xml`), `/api/health` passes as it is, and everything else (`/situs*` and `/api/internal*`
included) gets the site's own 404 page from a fixed address. Every address sent to the app is fixed or built from the
list's match on the cleaned path, never from the request's own path, so a `/../` cannot reach a path the list does not
name; no redirect is sent but `www` to the apex. The staff host `ai.hydromart-digital.com`
still answers 404 for `/situs*`. `scripts/check-aiweb-compose.mjs` holds the Caddy file's blocks in place (its third
argument). The pages' WhatsApp buttons read `AIWEB_LEAD_FORM_WA_NUMBER`,
the one form setting the `site` service gets. Preview needs none of this: staging runs `SITE_MODE=preview`. The steps
below are how it went live; step 5 (indexing) and step 6 (back out) still apply.

**Merging this PR:** the `db` service gains an environment key (`AIWEB_DB_SITE_PASSWORD`), so the first deploy after it
recreates the AI web's database container: a short database restart (the app reconnects). Merge it after 21:00 WIB.

Owner gates (spec AI-15, section 5.2) that must all be done first: G1 domain audit (registrar, owner, 2FA), G2 hosting
and CMS confirmed, G3 legal opinion recorded at `/klaim/hukum` (the database refuses a LIVE page citing a legal-required
claim without it), G4 design direction picked, G5 DNS, G6 consent text and legal entity confirmed for the Konsultasi form,
G7 prospectus PDF registered, G8 release gate signed off (Impeccable no P0/P1, CWV, a11y, JS budget, screenshots, one
screen-reader test). Then, in this order:

1. **Secrets and pin.** On the box `.env` holds `AIWEB_DB_SITE_PASSWORD` (made by the next deploy when absent). Set
   `AIWEB_SITE_AI_ORIGIN=https://ai.hydromart-digital.com`, `AIWEB_SITE_CONTACT_EMAIL` and `AIWEB_SITE_PRIVACY_URL` with
   `ENV_SET_BLOCK`, and add `https://depothydromart.id` to `AIWEB_LEAD_FORM_ORIGINS` (G6). The `site` image is the `aiweb` image
   (same digest): a release PR that moves one moves the other.
2. **Go-live PR** (one PR, merged only after G1-G8): remove `profiles: ["site"]` from `site` and the matching profile rule
   from `check-aiweb-compose.mjs` (the check is the guard), and add
   [`infra/caddy/sites/depothydromart-id.caddy`](infra/caddy/sites/) for `depothydromart.id` and `www.depothydromart.id` (`www` redirects to
   the apex): `import hsts`, no `log` directive, `/api/internal*` 404, `/situs*` 404 from outside, `/` and every other
   public path rewritten to `/situs/...` and proxied to `site:3000`, anything else 404. Commit the Caddy file ONLY now:
   the apex already points at the box, so the file is what makes Caddy request a certificate and serve the site.
3. **DNS (G5).** The domain is `depothydromart.id`, registered by the owner at Biznet Gio on 7 Dec 2026, with its zone
   on Cloudflare in the same account as `hydromart-digital.com` (nameservers `arnold.ns.cloudflare.com` and
   `luciana.ns.cloudflare.com`). It replaced `hydromart.id`, which stays at Jagoan Hosting for the old WordPress site and
   the `admin@`/`cs@hydromart.id` mail and is not touched by this go-live. The zone holds an A record for the apex to the
   box (`103.175.216.157`) and a CNAME `www` to the apex, both DNS only like the other hosts, set ahead of go-live on
   7 Dec 2026: nothing answers for the name until the Caddy file exists. The box has no IPv6, so no AAAA. Search
   Console verification by TXT or meta tag.
4. **Deploy twice** (deploy.sh runs one release late): the first reloads Caddy and gets the certificate once DNS answers,
   the second starts `site`. `aiweb-deploy.sh` accepts `site` on `edge` (with `aiweb` and Caddy) and probes the rest as
   before. Check `https://depothydromart.id/api/health`, `/situs` paths answering 404 on the staff host, and `site_daily_hits`
   counting.
5. **Indexing last.** `SITE_INDEXABLE=1` came in its own PR, which also taught the check this one key. It landed after the
   seven pages were checked at 390 and 1280 px; by the owner's decision of 7 Dec 2026 it did not wait for G8. Since then
   `robots.txt` lets search engines in and names `/sitemap.xml`, and pages carry no `noindex`. Submit the sitemap in Search
   Console once it is deployed. To take the site out of search again, drop the key from the compose and the check, then
   deploy.
6. **Back out.** Revert the go-live PR and deploy. The revert puts the profile back on `site` and removes the Caddy site
   file together with the check's rules for it, so Caddy stops serving the name; a `site` container still running is out
   of the public's reach until `docker compose ... rm --stop --force site` removes it. The staff host and its data are
   untouched. `scripts/backup-aiweb-db.sh --drill` already counts `site_pages` (6) and at
   most one LIVE version per page after every restore.

#### Switching on the AI web's external gates

The owner's decision of 4 December 2026: every external gate goes on as soon as its account exists. Production and
staging already pass every switch and credential through (`AIWEB_*` and `STAGING_*`, each blank = off), so turning one
on is only an `ENV_SET_BLOCK` change. For every gate the order is the same: set the lines in the `ENV_SET_BLOCK` secret,
run Deploy in mode `env-set`, then deploy (the app reads its environment only when it starts). Only names are listed
here, never values. Webhooks are registered at Meta for the host `https://ai.hydromart-digital.com`.

- **WhatsApp number 2 (customer service).** `AIWEB_WA2_ENABLED=true`, `AIWEB_WA2_ACCESS_TOKEN`, `AIWEB_WA2_APP_SECRET`,
  `AIWEB_WA2_VERIFY_TOKEN`, `AIWEB_WA2_PHONE_NUMBER_ID`, `AIWEB_WA2_WABA_ID`, `AIWEB_WA2_LEGAL_ENTITY_ID`,
  `AIWEB_WA2_PUBLIC_E164`. Callback URL at Meta: `https://ai.hydromart-digital.com/api/ingress/wa`, with the verify token.
- **WhatsApp number 3 (Sales).** `AIWEB_WA3_ENABLED=true`, `AIWEB_WA3_ACCESS_TOKEN`, `AIWEB_WA3_APP_SECRET`,
  `AIWEB_WA3_VERIFY_TOKEN`, `AIWEB_WA3_PHONE_NUMBER_ID`, `AIWEB_WA3_WABA_ID`, `AIWEB_WA3_LEGAL_ENTITY_ID`,
  `AIWEB_WA3_PUBLIC_E164`. Callback URL: `https://ai.hydromart-digital.com/api/ingress/wa3`.
- **Meta lead forms.** `AIWEB_META_LEADS_ENABLED=true`, `AIWEB_META_LEADS_APP_SECRET`, `AIWEB_META_LEADS_VERIFY_TOKEN`,
  `AIWEB_META_LEADS_PAGE_ID`, `AIWEB_META_LEADS_PAGE_TOKEN`, `AIWEB_META_LEADS_FORM_IDS`. Webhook URL (object Page, field
  `leadgen`): `https://ai.hydromart-digital.com/api/ingress/meta-leads`.
- **Google Business Profile.** `AIWEB_GBP_ENABLED=true`, `AIWEB_GBP_CLIENT_ID`, `AIWEB_GBP_CLIENT_SECRET`,
  `AIWEB_GBP_REFRESH_TOKEN`, `AIWEB_GBP_ACCOUNT_ID`. No webhook: the app polls Google. The OAuth scope of the refresh
  token is `https://www.googleapis.com/auth/business.manage`, granted by an account that manages the locations. After the
  deploy a location still needs `verified` and `active` in the app, and `gbp_state.paused` starts true.
- **The assistants (WhatsApp 2 and 3).** `AIWEB_ASSIST_ENABLED=true`, `AIWEB_ASSIST_NOTICE_OK=true` and
  `AIWEB_LLM_PERSONAL_DATA_VENDORS=anthropic`, together with the WA2/WA3 lines above. Set `AIWEB_ASSIST_NOTICE_OK` only
  once the privacy policy naming Anthropic is live at the privacy URL below. `LLM_ROUTES` already names `agent:cs-faq`
  and `agent:sales-asisten`, and the LLM key lines are the ones in "The AI web".
- **Ordering over WhatsApp on number 2 (plan v3).** `AIWEB_WA2_ORDER_ENABLED=true` (or `1`; blank = off, and menu 1
  then points to the app), with number 2's lines above already on and `HYDROMART_WEB_URL` https (fixed in compose: the
  tracking and terms links). The flag alone takes no order: a depot prices a quote only with its setting `waOrder` at 1
  and opening hours filled in (see "Ordering over WhatsApp" above; pilot Jatiwaringin). Staging: `STAGING_WA2_ORDER_ENABLED`.
- **Ads.** On while `AIWEB_ADS_ENABLED` is blank (owner, 29 December 2026: every agent runs); `false` turns it off. Nothing
  is sent to Meta: the person types an ad in by hand, and the LIVE mark still
  needs, on `/iklan/gerbang`, the verified Meta business account and either a recorded legal opinion or the risk a
  SUPER_ADMIN recorded as accepted.
- **Further switches (all blank = off).** Production and staging pass these too, and each stays blank until the owner turns
  it on with `ENV_SET_BLOCK` + `env-set` + deploy: `AIWEB_SALES_SEQUENCES_ENABLED`, `AIWEB_SALES_BOOKING_ENABLED`,
  `AIWEB_QUOTES_ENABLED`, `AIWEB_QUOTE_WA_ENABLED`, `AIWEB_DOC_LINKS_MODE`, `AIWEB_INVOICES_ENABLED`,
  `AIWEB_INVOICE_REMINDERS_ENABLED`, `AIWEB_PARTNER_REMINDERS_ENABLED`, `AIWEB_ATTRIBUTION_ENABLED`, `AIWEB_VIDEO_ENABLED`,
  `AIWEB_UPSELL_ENABLED` (staging: the same names with `STAGING_`). `AIWEB_SALES_BOOKING_SECRET` and `AIWEB_DOC_LINK_SECRET`
  are made on the box by `scripts/aiweb-secrets.sh` when absent (never set by hand); `AIWEB_DOC_LINK_SECRET_NEXT` is set only
  during a rotation. The app's `SITE_URL` is fixed to `https://depothydromart.id` in production compose.
- **The privacy URL.** `AIWEB_SITE_PRIVACY_URL` defaults to `https://ai.hydromart-digital.com/kebijakan-privasi`; set it
  only to move the policy elsewhere (the staging default is the same path on `staging-ai.hydromart-digital.com`).

#### "Buat video" on production (AI-18, H2)

Shipped off. The render worker `render` (hydromart-ai's `-render` image: Chromium and ffmpeg) runs
on `private` only, read-only, with no way out, and holds one secret, `AIWEB_RENDER_TOKEN` (made by
the key maker on the first deploy). It opens the app's `/render` pages at `http://aiweb:3000`. Caddy
answers `/render*` with 404 and reads no `/api/video/*` body past 9 MB (a clip arrives in 8 MiB
chunks). The clips, narration and MP4s are on the `aivideo` volume (`/data/video`, the app and the
worker only, not backed up; the daily purge and the 20 GB quota are the app's). The app reaches
ElevenLabs itself over `edge`: production has no proxy. The worker may use up to 1.5 GB while it
renders and little when idle.

The probe also checks that the worker sits on `private` alone and reaches neither hydromart, the
host's ssh nor the internet; that the app reaches `render:3100`; that `/data/video` belongs to uid
1000 in both; that the four hydromart-ai images are one commit (their revision labels); and that
the public URL answers `/render/*` with 404. It prints both switches and whether the ElevenLabs key
is set, never the key.

**Switching it on waits for a second person at HQ.** The STPW claim (`perusahaan.stpw`) and every
video must be approved by someone other than its maker; one person signing in twice does not count.
Only after that gate: the owner types `AIWEB_VIDEO_ENABLED=true`, `AIWEB_VIDEO_RENDER_ENABLED=true`
and `AIWEB_ELEVENLABS_API_KEY=<the owner's production key>` into the `ENV_SET_BLOCK` secret, then
runs Deploy `env-set` (no services) and `deploy`; the AI web step recreates the app with them. The
voice defaults to Zan and the model to `eleven_v4` (`AIWEB_VIDEO_VOICE_ID` and
`AIWEB_VIDEO_TTS_MODEL` override them).

**Switching it off:** `AIWEB_VIDEO_ENABLED=` (blank, line kept) through the same two steps; the
worker stays up, idle. A new key goes the same way. The watchdog starts a stopped worker again, as
it does the app. Reverting the whole H2 PR (the compose file and the scripts together: the deploy
holds `--scale render`, which Compose refuses for a service the file no longer has) removes the
worker on the next deploy (`--remove-orphans`); the `aivideo` volume stays until
`docker volume rm hydromart-ai_aivideo`.

#### The host's ssh, closed to the AI web

The owner's decision of 24 November 2026: the box's ssh (TCP 22) answers nothing that comes from
the AI web's docker networks: `edge` (Caddy and the app), `hydromart-ai_private` (internal, but its
gateway is the host) and `hydromart-ai_egress` (n8n). SSH from anywhere else, the internet and the
Deploy workflow included, is exactly as it was.

- **What is closed.** [`scripts/aiweb-firewall.sh`](scripts/aiweb-firewall.sh) keeps a chain of
  its own, `AIWEB-NO-SSH`, holding `-i br-<first 12 of the network's id> -j DROP` for each of those
  networks, and one rule first in `INPUT`: `-p tcp --dport 22 -j AIWEB-NO-SSH`. No other `INPUT`
  rule and none of Docker's chains is touched. Matched by the bridge a packet comes in on, it
  closes every address of the host at once: each gateway, and the public address the AI web
  reaches hydromart by (the box holds its public address on `eth0`, no 1:1 NAT: checked on
  24 November 2026, so no packet to it leaves the box). When the jump is not rule 1 of `INPUT`,
  or is there twice, every copy goes and it goes
  back in first. IPv4 only: those networks are IPv4-only, and Docker leaves a container on one no
  IPv6 at all; a network with IPv6 on is still closed over IPv4, then reported (`!!`, an alert).
- **Kept.** A reboot forgets the rules and a network made again gets a new bridge. Host cron runs
  the script at boot (`@reboot`) and every 5 minutes; every AI web deploy runs it once it has made
  the release's networks and before any container of the project starts on them. A run that has
  docker's answer saves the bridges it wrote in `.deploy/aiweb-firewall.bridges`; at boot, before
  docker answers, the saved ones are written (a network keeps its id, so its bridge's name,
  across a reboot), so port 22 is closed before docker starts the containers again. One run at a
  time (`flock` on `.deploy/aiweb-firewall.lock`). It runs as the deploy user and gets root
  through `sudo -n`. Log `/var/log/hydromart-watchdog.log`: silent unless it wrote; a failing run
  (no passwordless sudo, no docker answer and nothing saved, a bad project name) writes nothing,
  prints its `!!` line on every run, and alerts once.
- **Proved.** The probe asks port 22 at the gateway of every network the app and n8n are on and at
  `api.hydromart-digital.com:22`, from inside both containers. A connection is a breach and fails
  the AI web step; no answer, or a refusal, is closed; a name that does not resolve proves nothing
  and fails it too, as does a network whose gateway it cannot read.
- **Check it**, on the box: `bash scripts/aiweb-deploy.sh --probe` prints one
  `host-ssh <address>:22 ... -> closed` line per address, from the app (`probe:`) and from n8n
  (`probe(n8n):`); `sudo iptables -S AIWEB-NO-SSH` lists one bridge per network
  (`docker network ls` shows each id) and `sudo iptables -S INPUT | head -2` the one jump, first.
- **Undo it**: revert the PR that brought `aiweb-firewall.sh` (its cron lines, the deploy's call
  and the probe's verdict go with it) and deploy. The rules then stay until a reboot, or go at once
  with, on the box:

  ```bash
  sudo iptables -D INPUT -p tcp --dport 22 -j AIWEB-NO-SSH
  sudo iptables -F AIWEB-NO-SSH && sudo iptables -X AIWEB-NO-SSH
  ```

  Without the revert those two lines last 5 minutes at most: cron puts the rules back.

Not covered yet:

- **What the AI web may reach on the network is not all decided.** The probe prints whether it
  reaches the cloud metadata address (`169.254.169.254:80`) and never fails on it: the owner
  decides whether to block it. The host's ssh is decided, and closed (above).

#### The staging AI web (D3 staging)

A copy of the AI web that runs a hydromart-ai release AHEAD of production, always on, at
https://staging-ai.hydromart-digital.com, behind one login. Everything in it is made up: a fake
hydromart (`infra/aiweb-staging/mock/`) plays hydromart-digital's sign-in and API with invented
people, n8n's workflows are pointed at it, and its database is its own. It has no production
secret, no production data and no way to reach production, the production AI web, the internet
or the host's ssh (the probe proves each after every deploy); its one door out is `tts-proxy`, which
tunnels the narration to api.elevenlabs.io:443 and to nothing else (owner, 8 December 2026). It is
its own compose project, `hydromart-ai-staging` (`infra/aiweb-staging/docker-compose.yml`): `db`,
`staging-aiweb`, `hydromart-mock`, `n8n`, the render worker `staging-render`, `tts-proxy`, and the
one-shots `migrate` and `n8n-setup`; their memory limits add up to about 2.4 GB (a gate holds the
budget at 2.5 GB), 1 GB of it the render worker's, used only while it renders. Its data is not backed up and nothing pages anyone: `restart:
unless-stopped` and the next deploy keep it up; a failed staging step raises one alert, "staging AI
web ... NOT deployed", and never fails hydromart's deploy.

**Opening it.** Go to the URL, and answer the browser's login prompt with user `staging` and the
password in the `STAGING_AI_PASSWORD` repo secret. The AI web's own "sign in" then lands on the
fake hydromart's page: pick a made-up person (one per role). Roles that need an authenticator
(Direktur, Kantor Pusat, Keuangan, Super Admin) take the code `123456`, or the recovery code
`STAGE-ABCDE`; the picker page says so. `/_mock/` (behind the same login) is the fake hydromart's
console: its call log, a switch that turns the AI tokens off (the kill switch), a button that sends a
signed `franchise.application_submitted` event to the AI web (the whole event path: ingress, n8n,
the fake notification), and a reset.

**The password.** One secret, `STAGING_AI_PASSWORD` (repo secret, at least 16 characters of
`A-Z a-z 0-9 . _ ~ -`). Every deploy hands it to the box only to be hashed by Caddy's own
`hash-password` over stdin (bcrypt, cost 10: anyone can send credentials to the site and each guess
costs this box one hash); only the hash is kept, in `.env` (`STAGING_AI_BASIC_AUTH_HASH`) and in
`infra/caddy/staging-auth/10-staging.caddy` (not in git), and Caddy is reloaded when it changes. The
plaintext is never written to the box or a log. A normal deploy only runs when there is a release, so after
setting, changing or deleting the secret press Deploy with mode `staging-deploy`: it runs just the
staging step. Delete the secret and deploy `staging-deploy` and staging is OFF: its containers are
removed (data kept), the login file is gone and the site is 401 for everyone: that is the way to give
the memory back. Set it again and the same mode brings it up.

**A new hydromart-ai release.** Change the four digests (app, migration job, n8n, render worker) in
`infra/aiweb-staging/docker-compose.yml` in a PR; the deploy after its merge runs it on staging, and
its probe checks that the four images carry one commit (their `org.opencontainers.image.revision`).
Try it there. Then a second PR copies the same digests into `infra/aiweb/docker-compose.yml`.
CI warns (never fails) when a production pin was never pinned on staging first
(`scripts/check-aiweb-promotion.mjs`).

**Reset.** Deploy workflow, mode `staging-reset`, `confirm` = `staging`: drops staging's containers
and volumes (its database, n8n's and the video files) and deploys it again from nothing. The fake hydromart forgets
its codes and counters at every restart by itself.

**n8n's editor.** On the box's loopback only, port 5679 (production's is 5678):
`ssh -L 5679:127.0.0.1:5679 <the box>`, then http://localhost:5679. Its workflows are the image's, with
hydromart's public API replaced by the fake hydromart (`infra/aiweb-staging/n8n-rewrite.mjs` makes
the copy that setup and the drift check use, and refuses any production host name left in it).

**Where it can fail.** `docker logs` of the staging containers (`hydromart-ai-staging-*`); the
deploy log's `[staging]` lines; `bash scripts/aiweb-staging-deploy.sh --probe` repeats the probe
alone. The keys are made by `scripts/aiweb-staging-secrets.sh` when their lines are absent from
`.env`, and it refuses (writing nothing) any staging value equal to a production AI web value, or
the mock's signing key being the same key as production's `AI_TOKEN_SIGNING_KEY`.

**"Buat video" (AI-18b to AI-18f).** Off until the owner switches it on. The render worker
(`staging-render`, hydromart-ai's `-render` image: Chromium and ffmpeg) sits on `private` only and holds
one secret, `STAGING_RENDER_TOKEN` (made by the key maker, refused when it equals production's
`AIWEB_RENDER_TOKEN`). It opens the app's `/render` pages at `http://aiweb:3000`, and Caddy answers
`/render*` with 404. The clips, narration and MP4s are on the `aivideo-staging` volume (`/data/video`,
the app and the worker only, not backed up; the daily purge and the 20 GB quota are the app's). To switch
it on, put `STAGING_VIDEO_ENABLED=true`, `STAGING_VIDEO_RENDER_ENABLED=true` and
`STAGING_ELEVENLABS_API_KEY=<the owner's STAGING key>` in the `ENV_SET_BLOCK` secret, then run Deploy
`env-set` (no services) and `staging-deploy`. The key maker refuses a staging ElevenLabs key equal to
production's `AIWEB_ELEVENLABS_API_KEY`. The voice defaults to Zan and the model to `eleven_v4`
(`STAGING_VIDEO_VOICE_ID` and `STAGING_VIDEO_TTS_MODEL` override them on staging). The narration
reaches ElevenLabs only through `tts-proxy` (`infra/aiweb-staging/tts-proxy/proxy.mjs`, alone on the
`egress-tts` network). It refuses every other host or port, and logs each refusal as
`tts-proxy: refused CONNECT "<target>"`. A staging call to any other https host fails there instead of
on a missing route. It dials only a public address: a DNS answer inside the box is logged as
`tts-proxy: api.elevenlabs.io did not answer (ENOTPUBLIC)`.

**Memory and a quiet failure.** The memory limits add up to about 2.4 GB. At steady state much less is
used: the render worker starts Chromium and ffmpeg only for a render. While a deploy
runs, the migration job runs beside the running app (and n8n's setup runs while n8n is removed), so the
peak is about 400 MB above that. The box had about 12.5 GB available when this was measured (24 November
2026).
Without a certificate or DNS for staging-ai yet, the probe says "the password was answered 000"
(no answer): one alert, said again only when the text changes or after a week (`alert_once`).

**Rollback.** `staging-deploy` with the secret deleted switches it off. Reverting this change
removes the step; whatever still runs is removed once with
`docker compose -p hydromart-ai-staging down -v` (a deploy mode can do it: `staging-reset` needs
the script, so keep it until staging is off).

**The front door and the host guards** (the plumbing under all of the above):

- `docker-compose.prod.yml` makes an internal network, `edge-staging`, and Caddy joins it with the
  staging host name as an alias. Staging is never put on `edge` (a second container there would take
  production's traffic). Deploying this recreates Caddy once.
- `infra/caddy/sites/staging-ai.caddy` is the login-walled site. Its users are every file in
  `infra/caddy/staging-auth/`: the tracked `00-locked.caddy` (a login nobody can use) and
  `10-staging.caddy`, which the deploy writes from the `STAGING_AI_PASSWORD` secret (a bcrypt hash,
  not in git; bcrypt cost 10, about 60 ms, because anyone can send credentials and each guess costs
  this shared box one hash: the deploy must hash the password with `--algorithm bcrypt
  --bcrypt-cost 10`, never Caddy's default of 14). With no password every request is 401; with the password but the stack down the
  upstream is missing and the answer is 502 behind the wall.
- `scripts/aiweb-firewall.sh` also drops TCP 22 from `edge-staging` and every network of the
  `hydromart-ai-staging` project; `scripts/docker-gc.sh` keeps the images
  `infra/aiweb-staging/docker-compose.yml` pins (and the release before).
- `scripts/check-caddy-validate.sh` (CI) validates infra/caddy/ with the pinned Caddy image, with
  and without a staging login hash.

### Hermes Agent (owner decision, 27 Nov 2026) — the owner's personal assistant, isolated

What it is: Nous Research's Hermes Agent (`nousresearch/hermes-agent`, pinned by digest, v0.23.4) running 24/7 as a
THIRD compose project (`hydromart-hermes`, `infra/hermes/docker-compose.yml`) beside hydromart and the AI web. The
owner talks to it on Telegram (chat, research, drafts, reminders). It never works on HYDROMART code, data or servers.
This replaces the 19 Nov rule "no all-purpose agent on the server", on the owner's decision of 27 Nov, on the
condition that it is isolated as below. Default model `claude-haiku-5-5` (cost); the owner can switch models in chat
(undone by the next deploy) or by PR in `infra/hermes/config.yaml`.

The three keys, in `.env`, set by the owner through ENV_SET_BLOCK (deploy mode `env-set`), documented in
`.env.production.example`: `HERMES_ANTHROPIC_API_KEY` (the pay-per-use Anthropic key of another Console org),
`HERMES_TELEGRAM_BOT_TOKEN` (from @BotFather), `HERMES_TELEGRAM_ALLOWED_USERS` (the owner's numeric Telegram
id, from @userinfobot; comma-separated for more, digits and commas only: the deploy refuses anything else; unset means nobody).

Two Anthropic keys, one pool (owner decision, 27 Nov 2026). Hermes holds the pay-per-use `HERMES_ANTHROPIC_API_KEY`
(`ANTHROPIC_API_KEY`, PRIMARY, required) and, when set, the AI web's `AIWEB_LLM_ANTHROPIC_API_KEY` (`ANTHROPIC_API_KEY_2`,
FALLBACK, optional: the key of the Console org linked to the Claude Max plan, whose subscription credits run out and are then
refused by the API, nothing billed). Upstream seeds both into one `anthropic` credential pool at load (the numbered sibling
`_2`; an empty value is skipped) and `infra/hermes/config.yaml` sets `credential_pool_strategies: {anthropic: fill_first}`:
the first key is used until it fails out of credit, then the second. When both are out Hermes cannot answer until the pay-per-use
key is topped up or the subscription credits renew (it never bills the second key). That AI web key is the only non-`HERMES_*`
value Hermes can read (`scripts/check-hermes-compose.mjs` refuses any other, and refuses it under any other name). The deploy
prints `anthropic credential pool: N entries` (a count, never a key) and a note when N is 1 (fallback key not installed).
N counts the pool's stored rows: after a key is removed from `.env` its row can stay listed until a `hermes auth` action
prunes it, while Hermes no longer rotates to it (upstream drops an empty env row from rotation).

Deploy modes (manual only; a normal deploy never touches Hermes):
- `hermes`: refuses, naming the missing KEYS, when any of the three is absent from `.env`; pulls the pinned digest;
  makes the network and runs `scripts/hermes-firewall.sh`; copies `infra/hermes/config.yaml` into the data volume (a
  copy by a one-off container of the same image, not a mount: Hermes writes that file itself and its init chowns it);
  starts the gateway; waits (180 s) for `telegram connected` in THIS container's log; then probes from inside the container
  and prints results only: the network gateway and the box's own public IPv4 (printed, read from the host, not a name) on
  ports 22, 5432 and 2375, and 169.254.169.254:80, must NOT answer; api.anthropic.com:443 and api.telegram.org:443 MUST. A
  probe that cannot run (no python3, exec failed, name not resolved) is an error, never a pass. It also fails if Docker's IPv6
  is on (the firewall is IPv4), and if `hermes tools list --platform telegram` shows an enabled browser tool. Any failure
  stops the container and removes the flag. Only a deploy that passes writes `.deploy/hermes.enabled`.
- Docker does not restart it (`restart: "no"`): at boot dockerd would start it before `DOCKER-USER` exists. Host cron
  (`scripts/hermes-ensure.sh`, at boot after waiting for dockerd and `DOCKER-USER`, then every 5 minutes) closes the
  network and starts the container only if that flag exists and the firewall run succeeded.
- `hermes-stop`: removes the flag, then `compose down`; the `hermes-data` volume (sessions, memories, skills) is kept.

What it can reach: the internet (Telegram, the LLM provider, the web). What it cannot: any hydromart database, any
`.env` value but its own three, the docker socket, a host file, a hydromart or AI web network or container, the box's
own ports (ssh included) and the provider's private ranges. Held by: no port, no socket, no host mount,
`cap_drop: ALL` plus only CHOWN, DAC_OVERRIDE, FOWNER, SETUID, SETGID, KILL (the image's init chowns the volume and
drops to UID 10000), `no-new-privileges`, 1536 MB / 1 CPU / 512 pids; `scripts/check-hermes-compose.mjs` in CI;
`scripts/hermes-firewall.sh` (chains `HERMES-NO-HOST` in INPUT and `HERMES-NO-LAN` in DOCKER-USER; at boot, every 5
minutes and in every deploy); the approvals deny list and `unattended_mode`/`cron_mode: deny` in its config. The deny globs are ADVISORY: a command
spelled another way (`python -c`, a script it writes) is not matched. The firewall and the container's lack of any
hydromart credential are the boundary, not those globs. Docker's
embedded DNS keeps working: it answers inside the container's own namespace and never crosses the host chains.

Stop it for good: Deploy mode `hermes-stop`; to remove its data too, `docker volume rm hydromart-hermes_hermes-data` on
the box. Not built: any hydromart data access for it, WhatsApp, the browser toolset (enable by PR), a backup of
`hermes-data` (follow-up).

### Backups + restore drill (host cron)

[`scripts/backup-db.sh`](scripts/backup-db.sh) dumps the whole Postgres cluster
nightly; [`scripts/restore-db.sh --drill`](scripts/restore-db.sh) proves a dump
actually restores (a backup you have never restored is not a backup). Both run
from **host cron**, not the `scheduler` container:

```cron
# `crontab -e` as the deploy user. NOTE: these paths are illustrative — the live box
# checks the repo out at /home/hydromart/hydromart, not /opt/hydromart. Use the real
# one, or cron fails silently into a log nobody reads.
0 3 * * *  cd /opt/hydromart && ALERT_WEBHOOK_URL=... bash scripts/backup-db.sh      >> /var/log/hydromart-backup.log 2>&1
0 4 * * 1  cd /opt/hydromart && ALERT_WEBHOOK_URL=... bash scripts/restore-db.sh --drill >> /var/log/hydromart-restore-drill.log 2>&1
*/5 * * * * cd /opt/hydromart && ALERT_WEBHOOK_URL=... bash scripts/watchdog.sh        >> /var/log/hydromart-watchdog.log 2>&1
```

### Offsite copies are encrypted (D8)

Owner decision D8 (24 Nov 2026): every database dump that leaves the box is encrypted; the dumps
on the box are not.

- **On the box:** `hydromart-<stamp>.sql.gz` and `aiweb-<stamp>.sql.gz` in `BACKUP_DIR` stay
  plain gzip, so the weekly drills (`restore-db.sh --drill`, `backup-aiweb-db.sh --drill`) read
  them unchanged.
- **Off the box:** [`scripts/backup-offsite.sh`](scripts/backup-offsite.sh) (03:20, `--aiweb`
  03:22) and `backup-second-provider.sh` (04:00) send `<dump>.enc` instead: the dump encrypted
  with the `.env` backup's command and certificate (`openssl smime -encrypt`, AES-256, DER,
  streamed, to `BACKUP_ENV_CERT`, default `ops/env-backup-public.pem`). The box holds only that
  public certificate. The owner's private key (`hydromart-env-private.pem`, the one that opens
  `env/env-<date>.enc`) opens every copy and never goes on the box.
- Objects are `db/hydromart-<stamp>.sql.gz.enc` and `db-aiweb/aiweb-<stamp>.sql.gz.enc` (under
  `BACKUP_OFFSITE_DEST`'s prefix; the second provider under `BACKUP2_OFFSITE_DEST`'s). The `.enc`
  is made once per dump and kept beside it until the dump is pruned, so both providers get the
  same bytes and the read-back still compares the object with the file that was sent.
- No certificate on the box: exit 2 and an alert, nothing sent. Never a plaintext copy instead.
- Each night's log line ends `encrypted from <dump>, sha256 <hash>`: the hash the copy must have
  once decrypted. `/var/log/hydromart-backup.log` on the box, or **Actions → Deploy → mode
  `backup-offsite`** for the newest dump.

**Plaintext copies sent before D8** (`<dump>.sql.gz` objects, no `.enc`) are left where they
are; nothing deletes them for being plaintext, and a locked bucket could not. On NEO they age out
with the usual 14-copy window: `s3-prune.mjs` sorts them with the encrypted copies by date, so
they are the oldest and leave the listing within about two weeks; NEO keeps a pruned object as a
noncurrent version for 30 more days. Any in the second provider's locked bucket (key without
delete) stay until that bucket's own lifecycle rule removes them after its lock, about 395 days.
Until then anyone with that bucket's key can read them, as before D8.

**The twin is checked before it leaves.** `<dump>.enc` has its dump's sha256 beside it
(`<dump>.enc.sha256`). Before every send, and on every `--verify`, it must parse as DER to its
end, be larger than its dump and carry the dump's current hash (the box's OpenSSL 3.0.2 exits 0
on a full disk and leaves a cut-short envelope, and a dump can be replaced under its name). A
twin that fails is deleted and made again once by the copy run; `--verify` only reports it. A
dump that is not valid gzip is an alert and nothing is sent. To force a new encryption, delete
the twin and its hash: `rm <dump>.enc <dump>.enc.sha256`, then run `backup-offsite.sh`. Twins of
dumps already pruned, and `.part` files older than an hour, are removed by the next copy run.

**The first night after this deploys.** Until the 03:20 copy run has made `<dump>.enc` for the
newest dump, every `--verify` exits 1 saying "no encrypted copy yet": that is
a deploy's backup check, or a hand-run `check-backup-freshness.sh` (the cron one, at 05:00, comes
after the copy). If one runs before 03:20 on that day, one red check or alert is expected and
clears by itself once the 03:20 run has sent the first copy. On any night, a `--verify` that
starts while a copy run is sending (03:20, 03:22 for the AI web, 04:00 for the second provider)
waits up to 5 minutes for it, then fails with "a copy run held the lock": run it again after.

**Rolling back across this change.** A release before D8 has a `backup-db.sh` that uploads each
dump itself, in the clear, whenever `BACKUP_S3_BUCKET` is set. Before rolling back past it, the
box's `.env` must not have `BACKUP_S3_BUCKET` (checked 24 Nov 2026: it has none). If it has, remove
it first, or the old script sends plaintext dumps to that bucket.

**Restoring from an encrypted copy.** On your own machine, never the box (Git Bash works):

```bash
# 1. Fetch the copy (any S3 client; NEO shown, the second provider works the same way).
aws --endpoint-url https://nos.jkt-1.neo.id s3 ls s3://<bucket>/db/
aws --endpoint-url https://nos.jkt-1.neo.id s3 cp s3://<bucket>/db/hydromart-<stamp>.sql.gz.enc .

# 2. Open it with the private key. What comes out is the dump the box had.
openssl smime -decrypt -binary -inform DER -in hydromart-<stamp>.sql.gz.enc \
  -inkey hydromart-env-private.pem -out hydromart-<stamp>.sql.gz
gzip -t hydromart-<stamp>.sql.gz
```

Then the existing steps apply to `hydromart-<stamp>.sql.gz`: copy it to the box and run
`CONFIRM=RESTORE bash scripts/restore-db.sh --into-prod hydromart-<stamp>.sql.gz` (the whole box
lost: [docs/DISASTER_RECOVERY.md](docs/DISASTER_RECOVERY.md)), or
`bash scripts/restore-db.sh --drill hydromart-<stamp>.sql.gz` to try it without touching
production. An AI web copy (`db-aiweb/aiweb-<stamp>.sql.gz.enc`) opens the same way and is tried
with `bash scripts/backup-aiweb-db.sh --drill aiweb-<stamp>.sql.gz`.

**The owner's drill, off the box** (once after the first encrypted night, then monthly; nothing
on the box can do it, because the box cannot decrypt):

1. Fetch the newest `db/hydromart-*.sql.gz.enc` and `db-aiweb/aiweb-*.sql.gz.enc` (step 1 above).
2. Open each with the private key from the password manager (step 2 above); `gzip -t` passes.
3. `sha256sum hydromart-<stamp>.sql.gz` prints the hash that night's log line gives after
   `encrypted from hydromart-<stamp>.sql.gz, sha256` (the same for the AI web dump). On the box:
   `grep 'encrypted from' /var/log/hydromart-backup.log | tail -4`.
4. Delete the opened dumps from your machine: they are the whole database in the clear.

Equal hashes mean the copy opens to byte-for-byte the dump the box had when it was encrypted:
before every send the `.enc` is checked whole (it parses as DER, ends with the envelope's five
end-of-contents pairs, which a cut at any element boundary lacks, and is larger than its dump)
and tied to its dump by the recorded sha256. The weekly drill there proves that dump restores. A copy that does not open means the box encrypts to a certificate
whose private key you do not hold: check `BACKUP_ENV_CERT` and `ops/env-backup-public.pem`
before anything else.

**Without the private key no offsite copy opens**, by design, and only the dumps on the box
remain. A new keypair (header of [`scripts/backup-env.sh`](scripts/backup-env.sh)) replaces
`ops/env-backup-public.pem` for the copies after it; the ones before stay sealed to the old key.

### Docker daemon config — `live-restore` is load-bearing

Copy [`ops/docker-daemon.json`](ops/docker-daemon.json) to `/etc/docker/daemon.json` and
`sudo systemctl reload docker` (a reload, not a restart — containers keep running).

On 2026-08-02 at 17:48 WIB dockerd 29.6.1 died mid-deploy with

```text
fatal error: concurrent map iteration and map write
  github.com/moby/buildkit/solver.(*subBuilder).EachValue      solver/jobs.go:359
  github.com/moby/buildkit/solver/llbsolver.loadProxyNetwork   llbsolver/network.go:51
docker.service: Main process exited, code=exited, status=2/INVALIDARGUMENT
```

A Go `fatal error` cannot be recovered, so the whole daemon went down and took all 25
containers with it — that is the "everything `Exited (0)` at the same instant" nobody
could explain. systemd restarted dockerd two seconds later, and the new daemon logged
`stopping restart-manager` for every container rather than restarting it, which is why
`restart: unless-stopped` rescued nothing. No OOM, no reboot: the box had been up 17
days and had 13 GB available.

The trigger is our own build concurrency. `rebuild-stale.sh` runs `docker compose build`
over a batch of 4, and BuildKit solves those jobs in parallel against shared solver
state — that is the map being iterated and written at once. Rare (once in 30 days), and
it fires exactly when a full rebuild is running, i.e. during a deploy.

`live-restore` is the answer to the class, not to this one bug: containers keep running
while dockerd is absent, so a daemon crash costs a failed build instead of a dead site.
Keep the engine current too (this is a BuildKit bug, and BuildKit ships inside it).

### Watchdog (host cron) — install this, it is not optional

[`scripts/watchdog.sh`](scripts/watchdog.sh) converges the stack every 5 minutes and
dumps diagnostics for anything it finds stopped.

On 2026-08-02 nineteen containers sat `Exited (0)` for four hours with RAM and disk
fine. `restart: unless-stopped` does not rescue that state: exit 0 under that policy
means the container was stopped _deliberately_ (a `docker stop`/`compose stop`, or a
daemon shutdown), and Docker honours the stop until something asks for the container
again. The only thing that ever asked was a deploy — which runs when someone merges,
not when prod falls over. The watchdog is what asks in between.

It also writes `.deploy/incident-<timestamp>.log` with each stopped container's exit
code, `OOMKilled` flag, last 40 log lines, and the daemon's recent `stop`/`die`/`kill`
events. We still do not know what issued the original stop — the daemon's event buffer
had rolled over by the time anyone looked. That report is how a second occurrence gets
a cause instead of a guess, so read it before restarting anything by hand.

A crash loop is reported separately: if a container is still down 20s after the
converge, the watchdog exits 1 and alerts with "still down" rather than "recovered".

**Why host cron and not the `scheduler` container:** the drill spins an _ephemeral
scratch Postgres_ (`docker run` + `docker exec`) to restore into. The scheduler
container is busybox `crond` with no Docker CLI and no Docker socket — giving it
one would mean mounting the host socket into a long-running container (a privilege
escalation) just for a weekly job. The host already owns the Docker daemon and
already runs the nightly backup, so the drill belongs next to it.

**Set `ALERT_WEBHOOK_URL`** in the cron env (same incoming webhook the services
use). A failed drill then POSTs a `🚨 ... restore drill FAILED` message to it —
without it a broken/empty dump fails silently into the log and you find out only
when you need the backup for real.

- **Run one manually:** `bash scripts/restore-db.sh --drill`
- **Passing drill** ends with `drill OK: <dump> restores cleanly (<N> db)` and
  exit 0 — non-destructive, the scratch container is always torn down.
- **Failed drill:** read `/var/log/hydromart-restore-drill.log` for the reason
  (no dump found / corrupt gzip / restore produced no databases). Until a drill
  passes, treat the backups as unusable: check that `backup-db.sh` is actually
  running and producing non-tiny `.sql.gz` files in `BACKUP_DIR`, and re-run the
  drill against a known-good dump to confirm the restore path itself works.

### Before you run a SECOND gateway — the rate limiter is in-memory

The gateway's throttler counts requests in the memory of **one process**. That is correct
today, because there is one gateway; it stops being correct the moment there are two.

Two replicas each hold their own counter, so a limit of 600/min becomes 1200/min for anyone
whose requests land alternately — and the person who notices first is whoever is scraping
you, not whoever is monitoring you. Nothing in the stack will report it: both processes are
enforcing their limit correctly, and the limit is simply no longer the limit.

**The trigger, stated so it is a decision rather than a surprise:** before scaling the
gateway past one replica, move the bucket to a shared store (Redis or Postgres) — or accept,
in writing, that the effective ceiling multiplies by the replica count.

The limiter is a **token bucket** now, not a fixed window: `RATE_LIMIT_MAX` per
`RATE_LIMIT_TTL_SECONDS` is the refill rate and `RATE_LIMIT_BURST_MAX` is the capacity. That
removed the window-boundary doubling entirely — a window let a caller spend a full quota at
the end of one and another at the start of the next, twice the limit in two seconds, inside
the rules. What it does NOT remove is this: two processes hold two buckets.

The same applies to the per-process alert dedupe in `packages/platform/src/nest/
error-alerter.ts`: with two processes, a 5xx storm sends two messages a minute instead of
one. That one is noise; the rate limit is exposure.

### Checkout load test (k6 — DB-7 hot path)

[`scripts/load/checkout.k6.js`](scripts/load/checkout.k6.js) load-tests the
checkout hot path. DB-7 (sequential per-product catalog fetch at checkout) is now
a parallel fan-out (`order.service.ts` `pricedAll`); this proves p95 stays flat as
`CART_LINES` grows instead of degrading linearly. Run it against **staging**, not
prod — it places real orders.

```bash
# Install k6 (once): https://k6.io/docs/get-started/installation
# Mint one bearer token per test customer the smoke.sh way, then:
TOKENS="<t1>,<t2>,...,<tN>" VUS=10 CART_LINES=3 \
  k6 run scripts/load/checkout.k6.js
```

- **One token per VU.** Checkout drains a customer's server-side cart, so VUs
  sharing a token contend on one cart and skew latency. Supply `VUS` tokens
  (comma-separated in `TOKENS`); the run warns if you give fewer.
- **DB-7 check:** bump `CART_LINES` (3 → 8 → 15) across runs. `checkout_latency`
  p95 should stay roughly flat. Linear growth means the fan-out regressed to
  sequential — inspect `pricedAll`.
- **Thresholds** (override via env): `checkout_latency` p95 < `CHECKOUT_P95_MS`
  (1500), `checkout_success` rate > 0.99, `http_req_failed` < 0.01. k6 exits
  non-zero if any breaches, so it gates in CI/pipeline use.
- Needs a seeded catalog (`scripts/seed.mjs`) — setup() reads the live product
  list and fails fast if there are fewer than `CART_LINES` products.

### Registry mode — and what a rollback actually costs

`.github/workflows/images.yml` has always ended its header with _"The VPS opts in by
setting `IMAGE_PREFIX` + `IMAGE_TAG` in `.env` (see DEPLOY.md)"_. Until now this page
never mentioned `IMAGE_PREFIX`, so that sentence pointed at nothing.

**Two modes, and the difference only shows up on your worst day.**

|                  | `IMAGE_PREFIX` empty (until 2026-09-17)         | `IMAGE_PREFIX` set (**production, since 2026-09-17**) |
| ---------------- | ----------------------------------------------- | ----------------------------------------------------- |
| a deploy         | compiles 19 images **on this box**              | pulls 19 prebuilt images                              |
| a rollback       | recompiles them, **while the box is unhealthy** | pulls the target commit's images                      |
| what runs        | whatever this box built                         | the exact bytes CI tested                             |
| rollback targets | none — local images are tagged `:local`         | every SHA the registry still holds                    |

`scripts/rollback.sh` is the only way out of a bad release. With `IMAGE_PREFIX` empty it
falls through to `rebuild-stale.sh`, i.e. the remedy for a broken release is to recompile
every image on the machine that is already broken — over the parallel BuildKit path whose
daemon panic stopped all 25 containers on 2026-08-02. Every deploy now prints a
`rollback cost probe` line saying which mode is live and, using the image step it just
timed on this box, roughly what a rollback would cost in it.

**Unchanged services are not rebuilt** (owner decision 2026-11-29). `scripts/image-inputs.sh`
hashes everything an image is built from: the Dockerfile, every path it COPYs, `.dockerignore`,
`images.yml` and the build args. When the registry already holds an image tagged
`inputs-<that hash>`, `images.yml` only adds the new commit's SHA tag to it. A deploy still finds
every service's SHA tag. An unchanged image's creation date is older than its commit, and that is
expected. When the hash cannot be computed, the service builds as before.

**The NestJS services share one node_modules layer** (owner decision 2026-11-29). Each of the
18 images used to carry its own copy, about 230 MB, so a change to `package-lock.json` put 18 new
layers on the box at once. `docker/node-base.Dockerfile` now installs the production
node_modules of the whole workspace once, and each service's runtime stage starts from it
(`FROM node-base`) and adds only its own `dist`, `prisma` directory and generated Prisma
client. `images.yml` builds the base in the `node-base` job, tagged `inputs-<hash>` like the
services, and passes it to each service build by digest; a new base changes every service's
input hash. When the lockfile does not change, the layer is already on the box and a deploy
pulls only each service's own layers. A service Dockerfile carries a copy of the base as its
`node-base` stage so that a plain `docker build` still works; edit the base, then run
`node scripts/sync-node-base.mjs`. `scripts/check-node-base.mjs` runs in CI and fails when a
copy differs or a service is missing from the base's list of `package.json` files. `face` (Debian)
and `web` do not use the base.

**No credential is needed.** Measured 2026-08-29: `images.yml` publishes all 19 service
images to GHCR on every green CI, tagged with the commit SHA, and the packages are
**public** — an anonymous token pulled the manifest for every service at `main`'s HEAD
(HTTP 200; a package that does not exist returns 403). There is no `docker login`, no
personal access token and no repo secret to arrange first.

```bash
# 1. Prove this box can pull, BEFORE betting a release on it. Discovering a wrong
#    prefix mid-deploy is discovering it at the most expensive moment.
IMAGE_PREFIX=ghcr.io/m0gsy/hydromart-digital- IMAGE_TAG=$(git rev-parse HEAD) \
  bash scripts/check-registry-pull.sh

# 2. Only if that passed, make it the box's mode. The prefix is a PREFIX: it ends with
#    the dash, because docker-compose.prod.yml appends the service name to it
#    (`${IMAGE_PREFIX:-hydromart-}gateway`).
echo 'IMAGE_PREFIX=ghcr.io/m0gsy/hydromart-digital-' >> .env

# 3. Deploy as usual. Do NOT set IMAGE_TAG by hand — deploy.sh and rollback.sh each write
#    the commit they are shipping into .env, which is what keeps a bare
#    `docker compose up -d <svc>` resolving to the release that is actually running.
bash scripts/deploy.sh
```

Substitute your own owner/repo if this is a fork: the image name is
`ghcr.io/<owner>/<repo>-<service>`, lowercased, exactly as `images.yml` builds it.

To go back: delete the `IMAGE_PREFIX` line from `.env` and deploy. Nothing else changes —
compose falls back to `hydromart-<svc>:local` and the box builds its own images again.

**One caveat that is not optional.** `deploy.yml` and `images.yml` are both triggered by
_CI completed_, so they run in parallel: a deploy can arrive before its images exist.
`deploy.sh` already waits up to `IMAGE_WAIT_SECONDS` (default 600) and then aborts without
touching the running stack, so this is a slower deploy, never a broken one.

### Rolling back

```bash
# one step back — the previous good release, recorded by the last successful deploy
bash scripts/rollback.sh

# or to a specific commit (must be a commit this checkout has; in registry mode its
# images must still be in GHCR)
bash scripts/rollback.sh <sha>
```

`deploy.sh` writes `.deploy/prev-sha` (one step back) and `.deploy/last-good-sha` (what is
serving) after a **green** health check, and `.deploy/` is gitignored, so `git reset --hard`
during a deploy cannot erase them. Nothing else on the box records which release is live.

Code only. A migration that must also be undone is a separate step —
`scripts/restore-db.sh` against the dump `deploy.sh` takes immediately before migrating.

### Alerting (Prometheus + Alertmanager)

Each service already pings `ALERT_WEBHOOK_URL` on its own 5xx (error-alerter). The
`alertmanager` service adds the **infra-level** alerts a broken process can't send
about itself — down, crash-looping, high 5xx rate, high p95 latency, event-loop
lag — from Prometheus rules in [`ops/alert-rules.yml`](ops/alert-rules.yml).

One-time setup (the webhook URL is a secret, so it lives in a gitignored file, not
in `alertmanager.yml`):

```bash
# same URL the rest of ops uses; for Discord append /slack to the webhook
printf '%s' "$ALERT_WEBHOOK_URL" > ops/alertmanager.webhook-url
docker compose -f docker-compose.yml -f docker-compose.prod.yml up -d alertmanager
```

- No `ops/alertmanager.webhook-url` file → the container won't start. That's
  intentional: a missing webhook means alerting is unconfigured, and a silent
  no-op alerter is worse than a loud failure at boot.
- **Alerts:** sixteen rules in `ops/alert-rules.yml` — availability (`ServiceDown`,
  `ServiceCrashLooping`), latency and errors (`HighErrorRate`, `HighLatencyP95`), runtime and host
  (`ExporterDown`, `EventLoopLagHigh`, `DiskSpaceLow`, `HostMemoryLow`, `ContainerOOMKilled`), datastores
  (`PostgresDown`, `PostgresConnectionsNearMax`, `PostgresDeadlocks`), and business
  (`NoOrdersCreated`, `CheckoutFailing`, `PaymentConfirmFailing`, `SchedulerSweepsSilent`). A firing
  critical inhibits same-service warnings so an incident pages once, not three times. What to do for
  each: [docs/RUNBOOK_INCIDENTS.md](docs/RUNBOOK_INCIDENTS.md); a flood of fake visits:
  [docs/RUNBOOK_DDOS.md](docs/RUNBOOK_DDOS.md); who is woken and how fast:
  [docs/RUNBOOK_ONCALL.md](docs/RUNBOOK_ONCALL.md). Everything above lives ON the box; the one check that
  does not is `.github/workflows/uptime.yml`, which asks production from GitHub every ten minutes.
- **View state:** Prometheus `Alerts` tab at `127.0.0.1:9090` (SSH-tunnel), or
  Alertmanager UI at `127.0.0.1:9093`. Both are loopback-only.
- **Validate after editing rules/config:**
  `docker run --rm --entrypoint promtool -v "$PWD/ops:/ops:ro" prom/prometheus:v3.17.0 check rules /ops/alert-rules.yml`
  and `... --entrypoint amtool ... prom/alertmanager:v0.35.1 check-config /ops/alertmanager.yml`.
