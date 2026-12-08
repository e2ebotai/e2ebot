#!/usr/bin/env bash
# Deploys site/ (the dashboard served at https://e2e.bot) to Cloudflare Pages.
# Needs CLOUDFLARE_API_TOKEN and CLOUDFLARE_ACCOUNT_ID in the environment (a token scoped to Pages edit only;
# never commit it). Optional: CF_PAGES_PROJECT (default e2e-bot), CF_PAGES_BRANCH (default main).
# The site is staged in a temp directory with cache-busted asset URLs; the checkout is left untouched.
set +x
set -euo pipefail
WRANGLER=wrangler@4.172.0
cd "$(dirname "$0")/.."
[ -n "${CLOUDFLARE_API_TOKEN:-}" ] || { echo "set CLOUDFLARE_API_TOKEN" >&2; exit 1; }
[ -n "${CLOUDFLARE_ACCOUNT_ID:-}" ] || { echo "set CLOUDFLARE_ACCOUNT_ID" >&2; exit 1; }
out=$(mktemp -d); trap 'rm -rf "$out"' EXIT
cp site/index.html site/dashboard.js site/dashboard.css site/_headers "$out/"
for f in dashboard.js dashboard.css; do
  v=$(shasum "site/$f" | cut -c1-8)
  sed -i.bak "s#\"$f\"#\"$f?v=$v\"#" "$out/index.html"
done
rm -f "$out/index.html.bak"
grep -q 'dashboard.js?v=' "$out/index.html" && grep -q 'dashboard.css?v=' "$out/index.html" || { echo "cache-bust failed" >&2; exit 1; }
npx --yes "$WRANGLER" pages deploy "$out" --project-name "${CF_PAGES_PROJECT:-e2e-bot}" --branch "${CF_PAGES_BRANCH:-main}" --commit-dirty=true
