#!/usr/bin/env bash
# F-014: is infra/caddy/cloudflare-ips.caddy still the list Cloudflare publishes? An address missing here
# would be shut out by scripts/origin-lock.sh, and its visitors would share one rate limit. Runs weekly in
# .github/workflows/security.yml, so the list is right before anybody needs it.
#
#   bash scripts/check-cloudflare-ips.sh
set -euo pipefail
cd "$(dirname "$0")/.."
ranges() { grep -oE '[0-9a-f:.]+/[0-9]{1,3}' | LC_ALL=C sort; }
v4="$(curl -fsS -m 20 --retry 2 https://www.cloudflare.com/ips-v4)"
v6="$(curl -fsS -m 20 --retry 2 https://www.cloudflare.com/ips-v6)"
want="$(printf '%s\n%s\n' "$v4" "$v6" | ranges)"
have="$(grep -v '^#' infra/caddy/cloudflare-ips.caddy | ranges)"
if [ "$want" = "$have" ]; then
  echo "check-cloudflare-ips: $(grep -c . <<<"$have") ranges, the same as Cloudflare's"
  exit 0
fi
echo "check-cloudflare-ips: infra/caddy/cloudflare-ips.caddy differs from https://www.cloudflare.com/ips/ (< ours, > theirs)" >&2
diff <(echo "$have") <(echo "$want") >&2 || true
exit 1
