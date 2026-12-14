#!/usr/bin/env bash
# Deploys site/ (the dashboard served at https://e2ebot.ai) to Cloudflare Pages.
# Needs CLOUDFLARE_API_TOKEN and CLOUDFLARE_ACCOUNT_ID (a token scoped to Pages edit only; never commit it). When unset,
# they are read from .secrets/cloudflare-token and .secrets/cloudflare-account-id (gitignored, mode 600); the
# environment wins. Optional: CF_PAGES_PROJECT (default e2ebot), CF_PAGES_BRANCH (default main).
# The site is staged in a temp directory with cache-busted asset URLs; the checkout is left untouched.
set +x
set -euo pipefail
WRANGLER=wrangler@4.172.0
cd "$(dirname "$0")/.."
secret() { [ -f ".secrets/$1" ] && tr -d '\n\r' <".secrets/$1"; }
if [ -z "${CLOUDFLARE_API_TOKEN:-}" ]; then
  CLOUDFLARE_API_TOKEN=$(secret cloudflare-token || true)
  export CLOUDFLARE_API_TOKEN
fi
if [ -z "${CLOUDFLARE_ACCOUNT_ID:-}" ]; then
  CLOUDFLARE_ACCOUNT_ID=$(secret cloudflare-account-id || true)
  export CLOUDFLARE_ACCOUNT_ID
fi
[ -n "${CLOUDFLARE_API_TOKEN:-}" ] || {
  echo "set CLOUDFLARE_API_TOKEN (or .secrets/cloudflare-token)" >&2
  exit 1
}
[ -n "${CLOUDFLARE_ACCOUNT_ID:-}" ] || {
  echo "set CLOUDFLARE_ACCOUNT_ID (or .secrets/cloudflare-account-id)" >&2
  exit 1
}
out=$(mktemp -d)
trap 'rm -rf "$out"' EXIT
cp site/index.html site/local.html site/dashboard.js site/dashboard.css site/_headers site/_redirects "$out/"
for page in index.html local.html; do
  for f in dashboard.js dashboard.css; do
    v=$(shasum "site/$f" | cut -c1-8)
    sed -i.bak "s#\"$f\"#\"$f?v=$v\"#" "$out/$page"
  done
  rm -f "$out/$page.bak"
  if ! { grep -q 'dashboard.js?v=' "$out/$page" && grep -q 'dashboard.css?v=' "$out/$page"; }; then
    echo "cache-bust failed: $page" >&2
    exit 1
  fi
done
npx --yes "$WRANGLER" pages deploy "$out" --project-name "${CF_PAGES_PROJECT:-e2ebot}" --branch "${CF_PAGES_BRANCH:-main}" --commit-dirty=true
