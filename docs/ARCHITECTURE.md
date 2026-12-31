# Hydromart — Architecture

> Living document: update it in the PR that changes the architecture.

## 1. Context

Hydromart digitizes the operations of a network of refillable drinking-water depots
(3 active on production as of 2026-09-24, one of them a demo fixture; the requirement documents
target ~50, then 100+ — the brief for the first launch is ~10 depots and 50–150 concurrent users). It replaces phone/WhatsApp ordering and manual
spreadsheets with a single platform spanning customers, drivers, depots, franchise
owners, and head office.

Non-functional targets (PRD §20): 99.9% uptime; Login < 2s, Checkout < 3s,
Dashboard < 5s; scale to 1,000+ orders/day and 100,000+ customers; JWT + refresh,
RBAC, TLS 1.3, AES-256 at rest, audit logging.

## 2. Architecture style

**Microservices** behind an API gateway, one service per bounded context. Each
service owns its own database schema (no cross-service DB access) and communicates
over REST (`/api/v1/...`). This matches PRD §23–25.

```
                    ┌──────────────┐
   Customer      ───▶│             │──▶ auth      customer   product   order
   Courier       ──▶│  API Gateway │──▶ payment   delivery   depot     dashboard
   Depot console ──▶│  (routing,   │──▶ loyalty   promo      referral  crm
   HQ console    ──▶│   session BFF│──▶ recommendation  forecast  payout
                    │   rate limit)│──▶ admin     hr
                    └──────────────┘
                          │              (18 services; one bounded context each,
                          ▼               reachable only on the internal network)
                          │
                          ▼
                  PostgreSQL (a database per service) · Object Storage (S3)
```

Bounded contexts follow the PRD data model: Customer, Order, Product, Inventory,
Delivery, Payment, Depot, Franchise, CRM, Reporting.

Cross-cutting building blocks (DomainError, Role, JWT/Roles guards, decorators,
exception filter, validation pipe, request-context, the settings slice, the error
alerter) are shared via the `@hydromart/platform` package (`packages/platform`),
and the RBAC capability map via `@hydromart/access`. Both are consumed by every
service, auth-service included. Each service verifies auth-service's JWT access
tokens with the public half of auth-service's key pair (`ACCESS_TOKEN_PUBLIC_KEYS`,
F-033). Each service owns its own Prisma
client (custom generator `output`) so the hoisted `node_modules/@prisma/client` is
never shared across schemas.

> **`packages/platform` is an 18× multiplier (audit Q-2).** A change in it reaches
> every service, so the repository treats it that way rather than relying on care:
> `needs_full_rebuild()` in `scripts/lib/deploy-common.sh` classifies any
> `packages/` change as a full rebuild, CI's affected-only filter therefore never
> skips the Docker jobs for it, and `npm run test:cov` runs every workspace's suite
> on every push regardless. There is no path where a platform edit ships having
> been tested only against the service its author had open.

### Deployment target

**A single VPS running Docker Compose** — `docker-compose.yml` (PostgreSQL) plus
`docker-compose.prod.yml` (19 services + web + scheduler + Prometheus, Alertmanager
and Grafana), with Caddy terminating TLS and holding HSTS/CSP. Object storage is
BiznetGio NEO (S3-compatible). CI/CD is GitHub Actions; a merge to `main` deploys
itself — including database migrations: `scripts/deploy.sh` takes a dump and applies pending
migrations BEFORE any container starts on the new code (B-20), and rolls the code back if the release
is unhealthy. Production runs in registry mode: CI builds the images, the box only pulls them.

An earlier revision of this document specified Google Cloud Run, Cloud SQL,
Memorystore, Secret Manager, Cloud Build, Artifact Registry and Firebase Hosting.
None of that was ever provisioned, and reading it cost more than it explained — see
[`DEPLOY.md`](../DEPLOY.md) for what actually runs.

## 3. Service internal architecture (Clean Architecture / DDD)

Every service is layered so dependencies point inward (SOLID / Dependency Rule):

```
interface/        Controllers, DTOs, guards, filters, Swagger  (HTTP edge)
   │  depends on
application/       Use-case services, ports (interfaces)        (orchestration)
   │  depends on
domain/            Entities, value objects, domain errors, rules (pure, no I/O)
   ▲  implemented by
infrastructure/    Prisma repositories, external adapters, config, logging
```

- **Ports & adapters**: the application layer declares interfaces (e.g.
  `OtpDeliveryPort`, `CustomerRepository`); `infrastructure/` provides concrete
  adapters. Business logic never imports Prisma or HTTP directly.
- **Dependency injection** via NestJS providers + injection tokens.
- Enables unit tests that run **without a database** by substituting in-memory/mock
  adapters at the port boundary.

## 4. Milestone 1 — auth-service

Implements PRD Module 1 (Authentication, FR-001…010) and the related business rules.

| Endpoint                          | Purpose                                  | FR / BR            |
| --------------------------------- | ---------------------------------------- | ------------------ |
| `POST /api/v1/auth/register`      | Start phone registration, issue OTP      | FR-001, FR-002     |
| `POST /api/v1/auth/otp/verify`    | Verify OTP, activate account, issue JWTs | FR-003/004, BR-002 |
| `POST /api/v1/auth/otp/resend`    | Resend OTP (cooldown enforced)           | FR-002             |
| `POST /api/v1/auth/login`         | Phone login → issue OTP challenge        | FR-005             |
| `POST /api/v1/auth/google`        | Google Sign-In (verify ID token)         | FR-006             |
| `POST /api/v1/auth/token/refresh` | Rotate refresh token, new access token   | FR-005             |
| `POST /api/v1/auth/logout`        | Revoke a refresh token (one session)     | FR-008             |
| `POST /api/v1/auth/logout/all`    | Revoke all sessions (multi-device)       | FR-010             |
| `GET  /api/v1/auth/me`            | Current authenticated identity           | FR-009             |
| `GET  /api/v1/sessions`           | List active sessions (devices)           | FR-010             |
| `GET  /health`                    | Liveness/readiness                       | NFR                |

### Enforced business rules

- **BR-001** one phone number ↔ at most one account (unique constraint + guard).
- **BR-002** OTP valid ≤ 5 minutes (`OTP_TTL_SECONDS`), single-use, max attempts,
  resend cooldown.
- JWT: short-lived access token + long-lived **rotating** refresh token (reuse of a
  rotated/revoked refresh token revokes the whole family — theft detection).
- RBAC scaffolding: `Role` claim (`CUSTOMER` default) + `RolesGuard` for downstream
  services.
- Audit log for every security-relevant event (register, verify, login, refresh,
  logout, failures).

### Data model (auth schema)

- `Customer` — identity (id, phone unique, email nullable-unique, fullName, role,
  status, googleSub nullable-unique, timestamps).
- `OtpToken` — hashed OTP code, purpose, expiresAt, attempts, consumedAt.
- `RefreshToken` — hashed token, family id, expiresAt, revokedAt, replacedById,
  device metadata.
- `AuditLog` — actor, action, ip, userAgent, metadata, createdAt.

OTP codes and refresh tokens are **hashed at rest** (never stored in plaintext).

## 4b. Roles, capabilities and depot reach (RBAC)

One source of truth, `@hydromart/access`. Every service evaluates `can(capability, role, depotIds?)`
against an in-memory snapshot that auth-service serves at `GET /access/internal/overrides` and each
service polls every 30 s (`startCapabilityRefresh`). If the source is unreachable the service keeps
the last snapshot for 5 minutes, then falls back to the compiled defaults (never a 503).

What a SUPER_ADMIN can change at runtime, on `/hq/access`:

| Layer | Stored in | Effect |
|---|---|---|
| Capability matrix | `capability_overrides` | Which roles hold a capability. Sparse: no row = compiled default. |
| Built-in role settings | `role_settings` | Display name, description, depot **scope**, and **disabled**. SUPER_ADMIN and CUSTOMER can never be disabled; SUPER_ADMIN, CUSTOMER and FRANCHISE_OWNER have a fixed scope. |
| Custom roles | `custom_roles` | Key `C_<slug>`, a scope (`LOCKED` one depot / `RESOLVED` assigned depots / `GLOBAL`), archived never deleted. Created empty or as a copy of a built-in role. |
| Per-depot exceptions | `capability_depot_overrides` | `(capability, role, depot) -> GRANT | DENY`. |

Evaluation, in order: SUPER_ADMIN always passes; a disabled role, an archived/unknown custom role, or a
capability in `CUSTOM_FORBIDDEN` for a custom role fails; a DENY at any depot the request names fails;
otherwise the global list decides; otherwise a GRANT at **every** named depot allows it. A request that
names no depot only sees the global list, so a depot-only GRANT never opens an endpoint without a depot.

Depot reach comes from `effectiveScope(role)` in `@hydromart/platform`: a SUPER_ADMIN setting on a built-in
role, then a custom role's declared scope (unknown or archived = `LOCKED`), then the compiled sets. A role
the system does not recognise is therefore narrowed, never widened. `DepotScopeGuard` still fences every
depot id a request carries; the per-depot check runs in `RolesGuard` before it and cannot be used to
reach a depot outside the caller's set.

A franchise owner runs the depots they own. Their scope is `RESOLVED` (like a supervisor's) and the set is
the depots whose current owner row names them (`HierarchyService.scopedDepotIds`, asked of depot-service on
a cache miss, 60 s), so every depot-scoped route fences them to those depots exactly as it fences a manager;
an owner with no depot is refused, never answered with the network, and an unreachable depot-service is a
503. The scope is fixed (`SCOPE_FIXED_ROLES`): a SUPER_ADMIN setting cannot widen an owner past what they
own. Owner decision 2026-12-11 ("operasional + manajer + SDM depot"): the owner holds the depot floor
(orders, counter, stock, meter, returns, couriers, COD settlement, their customers, incidents, the day's
close), the manager's decisions over that depot (its terms and price proposals, the approval queue,
purchasing, vouchers, resellers, expense claims) and the people there (leave and kasbon decisions, the
roster, the HR console). Everything network-wide, who owns a depot, money out (`refundIssue`, payouts,
payroll runs) and account administration (`staffAdmin`: its routes act on an account BY ID with no depot
fence) are not theirs; the pinned lists in `capabilities.spec.ts` say which, and why. Because head office
can invite an owner and attach it to a depot, `FRANCHISE_OWNER` must hold none of the money capabilities
head office lacks (XCUT-4), and the spec pins everything an owner holds that head office does not.
`check-depot-scope.mjs` counts an owner as depot-scoped, so a by-id route they can reach without a depot
assertion fails the gate.

An owner's scope is the resolved set and nothing else: the depot an owner token happens to carry
(`assignedDepotId`) is a placement for staff, so `DepotScopeGuard` does not count it for this role. Only
SUPER_ADMIN invites an owner account (`RESTRICTED_GRANTS`), because head office both invites accounts and
names a depot's owners. Two routes that name no depot answered with the whole network and are now cut to
the caller's depots: the depot export (`GET depots/import/export`, bank accounts included) and the GLOBAL
view of `settings/schema` (`narrowSettingsSchema`: every depot's own value of a key, the agreed fee among
them). A staff payment is checked against the ORDER's depot, an expense claim above the manager ceiling is
FINANCE's whoever the reviewer is, and an employee lent in from another depot is not opened for an owner.

A franchise owner reads attendance at their own depots through `hrViewOwn` (owners only), not `hrView`:
`hrView` reads are limited by depot ROLE, so an owner holding it would read every depot and every face
photo. The owner routes (`GET /attendance/owner`, `/owner/summary`, `/owner/:id/photo/:which`) take the
owner's depots from depot-service (`Depot.ownerId`) on every call, answer 403 for a depot outside that set
and 404 for a photo outside it, give an owner with no depots an empty answer (never an unfiltered one) and
fail with 503 when depot-service cannot be asked. They are read-only.

Limits by design: a custom role can be assigned only by SUPER_ADMIN (`canGrantRole`), cannot hold
`CUSTOM_FORBIDDEN` capabilities (matrix editing, staff admin, hierarchy admin, global settings), and does
not open surfaces tied to a literal built-in role: the courier app (`@Roles(STAFF_DEPOT)`), the operator
and manager consoles, attendance and payroll rules. HR and the staff import keep their closed role lists,
so an employee file cannot mint a custom role. Every change is written to the audit trail with before/after.

## 4c. Legal entities (HD-5)

Three kinds of data owner share this network: the franchisor (Indowater), the operator of the
company-owned HKP depots (Kelola), and each franchise partner. Head office records them on
`/hq/legal-entities` (`legalEntityAdmin`); nothing is seeded.

| Data | Owner | Stored in |
|---|---|---|
| Legal entities (name unique ignoring case, kind, on/off, never deleted) | depot-service | `legal_entities` |
| Which entity a depot belongs to, by date | depot-service | `depot_legal_entities` |
| Which entity employs a person, by date | hr-service | `employee_legal_entities` (bare entity id, checked against depot-service on every write) |
| Role x legal entity matrix | depot-service | `legal_entity_ai_grants` |

A history is a list of change points: on day D the entity is the latest point on or before D, and a
second write on the same day corrects that point. Every dated write and every take-back names what
the screen showed for that point (`seen`, `?legalEntityId=`); a point changed since is refused with
409 STALE_WRITE, a write the day already holds is a no-op, and each (depot or employee, day) is
written under an advisory lock taken in sorted order.

The matrix limits ONLY the AI web and the AI read API (owner decision 2026-11-22): nothing in
hydromart-digital reads it, so its permissions and depot scopes are as in 4b. A row means that role
may read the entity there; a new entity is readable by nobody but SUPER_ADMIN until granted. It only
narrows: the AI read API applies the caller's own depot scope or ownership first and the matrix on
top, so a grant never widens a scoped role past its own depots. Saving it is `legalEntityAiAccess`,
SUPER_ADMIN by default and in `CUSTOM_FORBIDDEN`, like `legalEntityAdmin`.

## 5. MVP roadmap

| Milestone | Scope                                           | Status |
| --------- | ----------------------------------------------- | ------ |
| M1        | Authentication                                  | Done   |
| M2        | Customer profile + addresses, Product catalog   | Done   |
| M3        | Cart → Checkout → Payment                       | Done   |
| M4        | Order management + Delivery (proof of delivery) | Done   |
| M5        | Depot management + Inventory                    | Done   |
| M6        | Operational dashboard; API gateway hardening    | Done   |

Release 2 also shipped: Loyalty, Membership, Voucher, Referral, CRM (WhatsApp
automation was dropped deliberately — push + in-app notifications are final). Beyond
the original roadmap the repository now also carries the HRIS (hr-service), franchise
payouts (payout-service), forecasting, recommendations, an admin plane (feature flags,
API keys, outbound webhooks, the retention purge engine), and the HQ / depot / courier
consoles in `apps/web`.

This table was three milestones out of date until the audit's Q-18 pass; if you are
adding a milestone row, the honest thing is to correct the ones above it at the same
time.
Release 3: BI/Franchise dashboards, AI recommendation, dynamic pricing.

## 6. Cross-cutting standards

- **Validation** — `class-validator` DTOs; whitelist + forbid unknown fields.
- **Errors** — domain errors mapped to RFC-7807-style problem responses by a global
  exception filter; standard HTTP codes (PRD §21).
- **Logging** — structured JSON (`nestjs-pino`), request id correlation, secrets
  redacted.
- **Config** — validated at boot (`@nestjs/config` + Joi schema); no hardcoded
  secrets or URLs.
- **Security** — Helmet, CORS allow-list, rate limiting on public endpoints,
  bcrypt/argon2-grade hashing for secrets.
- **Docs** — OpenAPI/Swagger generated from decorators at `/docs`.
