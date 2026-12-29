# Extra Caddy sites

`../Caddyfile` ends with `import sites/*.caddy`, so every `*.caddy` file here is a site
block Caddy serves next to the two hydromart-digital sites. Nothing else in this folder is
read.

- One file per site: `aiweb.caddy` (the AI web, Plan Eksekusi HD-9), `staging-ai.caddy` (its staging copy) and
  `depothydromart-id.caddy` (the public site, AI-15 go-live).
- The upstream is reached over the `edge` network, never this project's default network.
- A file here may `import hsts` and `import private`, snippets defined at the top of `../Caddyfile`. Every
  `reverse_proxy` must `import visitor` (`scripts/check-visitor-ip.sh`): the app behind it then gets the
  visitor's address, also while Cloudflare's proxy is on (`docs/RUNBOOK_DDOS.md`).
- A release that changes anything under `infra/caddy/` reloads Caddy (`scripts/deploy.sh`).
  `caddy reload` validates first; a file that does not validate leaves the old config
  serving and raises an alert.
