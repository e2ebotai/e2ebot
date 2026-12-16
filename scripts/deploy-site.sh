#!/usr/bin/env bash
# Deploys site/ (the landing page at https://e2ebot.ai) to Cloudflare Pages.
# Needs CLOUDFLARE_API_TOKEN and CLOUDFLARE_ACCOUNT_ID (a token with Pages Edit, plus Zone Read and Cache Purge on CF_ZONE for the purge after the deploy; never commit it). When unset,
# they are read from .secrets/cloudflare-token and .secrets/cloudflare-account-id (gitignored, mode 600); the
# environment wins. Optional: CF_PAGES_PROJECT (default e2ebot), CF_PAGES_BRANCH (default main).
# The site is staged in a temp directory with cache-busted asset URLs; the checkout is left untouched.
set +x
set -euo pipefail
WRANGLER=wrangler@4.172.0
cd "$(dirname "$0")/.."
out=$(mktemp -d)
trap 'rm -rf "$out"' EXIT
cp site/index.html site/404.html site/landing.css site/landing.js site/favicon.svg site/_headers "$out/"
for page in index.html 404.html; do
  for f in landing.js landing.css; do
    v=$(shasum "site/$f" | cut -c1-8)
    sed -i.bak "s#\"\(/\{0,1\}\)$f\"#\"\1$f?v=$v\"#" "$out/$page"
  done
  rm -f "$out/$page.bak"
  if ! { grep -q 'landing.css?v=' "$out/$page" && grep -q 'landing.js?v=' "$out/$page"; }; then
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
# The custom domain's edge cache keeps pages of older deploys (paths that no longer exist included): purge it.
# The token needs Zone Read and Cache Purge on CF_ZONE (default e2ebot.ai). The header goes through a file
# descriptor, so the token never shows on a command line.
cf() { curl -sS -H @<(printf 'Authorization: Bearer %s\n' "$CLOUDFLARE_API_TOKEN") "$@"; }
field() { node -e 'let s="";process.stdin.on("data",d=>s+=d).on("end",()=>{try{const j=JSON.parse(s);process.stdout.write(String(eval(process.argv[1])??""))}catch{}})' "$1"; }
zone=${CF_ZONE:-e2ebot.ai}
zid=$(cf "https://api.cloudflare.com/client/v4/zones?name=$zone" | field 'j.result?.[0]?.id')
[ -n "$zid" ] || {
  echo "deployed, but the cache of $zone was not purged: the token cannot read the zone (needs Zone Read)" >&2
  exit 1
}
ok=$(cf -X POST -H 'Content-Type: application/json' --data '{"purge_everything":true}' "https://api.cloudflare.com/client/v4/zones/$zid/purge_cache" | field 'j.success')
[ "$ok" = true ] || {
  echo "deployed, but the cache of $zone was not purged (needs Cache Purge)" >&2
  exit 1
}
echo "purged the cache of $zone"
