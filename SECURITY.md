# Security policy

Hydromart handles customer addresses and phone numbers, payment records, employee
payroll and biometric templates. Treat a finding in any of those paths as serious by
default.

## Reporting a vulnerability

**Do not open a public GitHub issue.** Report privately, in this order of preference:

1. GitHub **Security Advisories** — the _Security_ tab → _Report a vulnerability_.
   This keeps the report and the fix private until a release exists.
2. Failing that, e-mail the repository owner listed in
   [`.github/CODEOWNERS`](.github/CODEOWNERS).

Please include: what you did, what happened, what you expected, and the smallest
input that reproduces it. A proof-of-concept request or a failing test is worth more
than a scanner's output.

What to expect: an acknowledgement within **3 working days** and an assessment
within **10**. A confirmed issue on an authentication, payment, payroll or biometric
path is fixed before other work. We will tell you when the fix ships, and we are
happy to credit you unless you ask otherwise.

## Scope

**In scope:** anything in this repository and the running deployment it describes —
authentication and session handling, RBAC and depot scoping, the internal
service-to-service key, payment and refund flows, the payout ledger, PoD and
attendance photos, face embeddings, exports and the bulk-import paths.

**Out of scope:** findings that need a compromised device or an already-authenticated
staff session to work; missing hardening headers on endpoints that serve no HTML;
rate-limit tuning; results from automated scanners with no demonstrated impact;
denial of service by traffic volume alone.

## Supported versions

There is one deployment and one supported version: whatever `main` is. There are no
maintenance branches and no backports — a fix ships from `main`.

## What the repository already enforces

Worth knowing before reporting, and worth keeping true:

- **Dependencies.** `npm run audit:ci` fails CI on any unreviewed high/critical
  advisory in production dependencies. Accepted residuals live in an allowlist in
  [`scripts/audit-gate.mjs`](scripts/audit-gate.mjs), each with a written reason and
  an upgrade path — that list is the triage record, not a mute button.
- **Transport.** Caddy terminates TLS and sets HSTS. Every page of the web app carries a
  Content-Security-Policy that names its own inline scripts by hash
  ([`csp.mjs`](apps/web/scripts/csp.mjs)); Caddy sets one where an answer has none
  ([`Caddyfile`](infra/caddy/Caddyfile)). A deploy without the `tls` profile has no HSTS; that posture is for
  testing only.
- **No certificate pinning in the Android apps.** Decided 28 December 2026; the Hydromart owner owns it. The
  apps refuse plain HTTP and trust what Android trusts. Caddy renews the certificate by itself every few
  weeks, so a pin that fell behind would take every installed app offline until its user updated it, and the
  apps never handle a card number. Decide it again if a payment gateway is ever built into them.
- **On the phone.** Where the phone has a screen lock, the session is encrypted with an Android Keystore key
  that works only within 30 seconds of its owner passing that lock
  ([`SessionVaultPlugin.java`](mobile/android/app/src/main/java/id/hydromart/app/SessionVaultPlugin.java)).
  A phone without a screen lock, and one whose Keystore twice in a row could not open what it sealed, keeps
  the session in the Keystore-backed storage used before.
  Work captured without signal is encrypted on disk
  ([`offline-queue.ts`](apps/web/src/lib/offline-queue.ts)), and Android is told not to show the last
  screen in the list of recent apps. The staff app sends a Play Integrity token with every punch and
  handover; what Google says about the phone is recorded beside it, and nothing is refused on it.
- **Secrets.** Every secret comes from the environment; the production overlay uses
  `${VAR:?}` so a missing one fails the deploy rather than starting with a default.
  `scripts/generate-secrets.sh` emits strong values. Boot-time validation rejects a
  production value that still contains a dev placeholder.
- **Logs.** `authorization`, `cookie`, `refreshToken`, `idToken` and `code` are
  redacted, and so are phone numbers and search terms in a request's address. Every request
  has an id (`x-request-id`, minted by the gateway) that is in the log, the audit trail and,
  on a 5xx, on the caller's screen as `ID`. Unhandled 5xx alerts are scrubbed of credentials, secrets, e-mail
  addresses and phone numbers before they leave the process
  ([`packages/platform/src/nest/error-alerter.ts`](packages/platform/src/nest/error-alerter.ts)).
- **Cross-site requests.** There is no anti-CSRF token, by decision: no page is rendered by
  a server that could plant one. The session cookies are `SameSite=Lax`, and the gateway
  refuses (403 `CSRF_ORIGIN_REFUSED`) every write that rides on them, the sign-in, refresh
  and sign-out routes included, when `Origin` is not one of ours or the browser says
  `Sec-Fetch-Site: cross-site`. A page cannot forge either header. See `crossSiteWrite` in
  [`services/gateway-service/src/gateway.setup.ts`](services/gateway-service/src/gateway.setup.ts).
- **The public edge.** The gateway answers 404 for `/<service>/metrics` and for any path
  with an `internal` segment; Prometheus and the services call each other directly. After
  every deploy `scripts/check-public-metrics.mjs --url` asks the live API for each of them.
- **Authorization.** One capability map (`@hydromart/access`) backs both the NestJS
  guards and the web console, so the two cannot drift. Depot scoping fails closed.
- **Between our own services (F-010).** A service proves which one it is. Each call carries a
  token good for five minutes, for one method and path of the one service it was made for,
  signed with a key only those two can work out. A container holds the keys for the calls
  `infra/service-calls.json` allows it and no others; they are made on the server at every
  deploy (`scripts/service-keys.cjs`) from `INTERNAL_SERVICE_KEY`. The service called logs the
  caller's name on the request, and a change made through a route meant for people is in the
  audit trail under that name. Such a key opens every internal route of the service it is for,
  so auth-service's internal routes, which make accounts and change roles, also name their
  callers one by one (`@InternalCallers`). A route meant for people names the services that use it
  the same way (F-033): the test stack refuses any other, production reports it (`ServiceDegraded`,
  `unnamed-service-call`) until a month of its own calls has shown that none is missing. See
  [`packages/platform/src/http/service-identity.ts`](packages/platform/src/http/service-identity.ts).
- **Login tokens (F-033).** auth-service signs them with a key pair only it holds the private half
  of; the other services check them with the public half, both worked out from the server key at
  every deploy by the same script. A token signed with `JWT_ACCESS_SECRET` is refused wherever
  the public half is set, which is every deployed server, and no container there is given that
  secret; only a stack started without key files (a developer machine) still uses it.
- **Callers outside the platform (HD-2).** The AI web and machine accounts (n8n) use
  ES256 tokens that only auth-service can sign; they never hold `JWT_ACCESS_SECRET` or
  `INTERNAL_SERVICE_KEY`. Such a token reaches only routes marked `@ExternalAccess`
  (403 elsewhere). A machine account may use exactly the capabilities its token lists.
  Services verify against the keys auth-service publishes and re-read them every 30
  seconds: publishing an empty set switches every AI and machine token off, and a set
  that cannot be re-read is trusted for 60 seconds, then not at all. Their requests are
  rate-limited per account, and a change they make is written to the audit trail before
  it runs, or refused. See
  [`packages/platform/src/nest/external-access.ts`](packages/platform/src/nest/external-access.ts).
  auth-service signs them (HD-3) with `AI_TOKEN_SIGNING_KEY`; leaving it blank is the
  kill switch. A person gets one only through a 60-second, single-use PKCE handoff from
  their own staff session; a machine account only with its secret, which expires within
  90 days. Tokens last 15 minutes and are never refreshed. See
  [`services/auth-service/src/application/services/external-access.service.ts`](services/auth-service/src/application/services/external-access.service.ts).
  Direksi, HQ, Finance and SUPER_ADMIN, and anyone who set one up, also pass an
  authenticator app code (TOTP) at that handoff (HD-4). Setting one up takes the person's
  session and an SMS code to the account's number, so a stolen session cannot bind its own
  app. The secrets are sealed with `TOTP_ENCRYPTION_KEY` (AES-256-GCM, bound to the
  account); a code is accepted once; every try is counted before it is compared, and five
  wrong codes lock the step for 15 minutes; ten single-use recovery codes are stored as
  keyed hashes. A passed step yields a 12-hour ticket, a bearer value the AI web keeps on
  its server, so the code is typed once per session; a reset voids it. Only another
  SUPER_ADMIN resets an authenticator. See
  [`services/auth-service/src/application/services/totp.service.ts`](services/auth-service/src/application/services/totp.service.ts).
- **Moving an account to another phone number** takes a code from the new number and a code
  from the old one, or the authenticator when the old number no longer works; a session
  alone is not enough. An account gets ten tries a day. It signs every session out and
  leaves a notice in the account and on its devices; what reaches the old number itself is
  the code. Whoever has neither asks a person who checks who they are: HR for the staff
  whose role HR may grant, a SUPER_ADMIN for an office account, a customer, or a staff login
  that also has orders or points of its own. Nobody moves their own number that way, and each
  such move is in the audit trail with who made it. A role is taken away only by those who may
  grant it, so an office account cannot first be turned into one that HR may move. See
  [`services/auth-service/src/application/services/phone-change.service.ts`](services/auth-service/src/application/services/phone-change.service.ts).
- **Personal data.** Consent and retention are enforced by a purge engine, not by
  intent; export and erasure paths exist for UU PDP.

## If you find a leaked secret

Assume it is disclosed and say so immediately — rotation is cheap, a quiet
"probably fine" is not. Every service's key is worked out from
`INTERNAL_SERVICE_KEY`, and a service is let in as SUPER_ADMIN, so it is the one to report
first and rotate first.
