#!/usr/bin/env bash
# Deploys src/ui/ + site/ (the dashboard served at https://e2ebot.ai) to Cloudflare Pages.
# Needs CLOUDFLARE_API_TOKEN and CLOUDFLARE_ACCOUNT_ID (a token scoped to Pages edit only; never commit it). When unset,
# they are read from .secrets/cloudflare-token and .secrets/cloudflare-account-id (gitignored, mode 600); the
# environment wins. Optional: CF_PAGES_PROJECT (default e2ebot), CF_PAGES_BRANCH (default main).
# The site is staged in a temp directory with cache-busted asset URLs; the checkout is left untouched.
set +x
set -euo pipefail
WRANGLER=wrangler@4.172.0
cd "$(dirname "$0")/.."
out=$(mktemp -d)
trap 'rm -rf "$out"' EXIT
cp src/ui/index.html src/ui/local.html src/ui/dashboard.js src/ui/dashboard.css site/404.html site/_headers "$out/"
for page in index.html local.html; do
  for f in dashboard.js dashboard.css; do
    v=$(shasum "src/ui/$f" | cut -c1-8)
    sed -i.bak "s#\"$f\"#\"$f?v=$v\"#" "$out/$page"
  done
  rm -f "$out/$page.bak"
  if ! { grep -q 'dashboard.js?v=' "$out/$page" && grep -q 'dashboard.css?v=' "$out/$page"; }; then
    echo "cache-bust failed: $page" >&2
    exit 1
  fi
done
if [ -n "${DRY_RUN:-}" ]; then
  echo "staged: $out"
  (cd "$out" && find . -type f | sort | xargs shasum)
  exit 0
fi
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
npx --yes "$WRANGLER" pages deploy "$out" --project-name "${CF_PAGES_PROJECT:-e2ebot}" --branch "${CF_PAGES_BRANCH:-main}" --commit-dirty=true
