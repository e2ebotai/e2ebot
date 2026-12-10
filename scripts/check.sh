#!/usr/bin/env bash
# Quality guards for the whole repo. Run by .githooks/pre-commit and by `npm run check`.
# Usage: scripts/check.sh [stage...]   (default: all stages, in order)
# The test suites (npm test, npm run e2e) are too slow for a hook: run them yourself.
set -euo pipefail
unset CDPATH
ROOT=$(cd "$(dirname "$0")/.." && pwd)
cd "$ROOT"

SHELLCHECK_IMAGE=koalaman/shellcheck:v0.10.0
SHFMT_IMAGE=mvdan/shfmt:v3.10.0
SHELL_FILES=(scripts/*.sh .githooks/pre-commit)
STAGES=(eslint tsc jscpd knip playwright-version shell-inline shellcheck shfmt)

# Native binary when installed, else the pinned Docker image (repo mounted read-only at /src).
tool() {
  local bin=$1 image=$2
  shift 2
  if command -v "$bin" >/dev/null; then
    "$bin" "$@"
  else
    docker run --rm -v "$ROOT:/src:ro" -w /src --entrypoint "$bin" "$image" "$@"
  fi
}

stage_eslint() { npm run --silent lint; }
stage_tsc() { npm run --silent typecheck; }
stage_jscpd() { npm run --silent cpd; }
stage_knip() { npm run --silent knip; }

# @playwright/test (tests) and playwright-core (library) must be the same installed version.
stage_playwright-version() {
  local test_v core_v
  test_v=$(node -p "require('@playwright/test/package.json').version")
  core_v=$(node -p "require('playwright-core/package.json').version")
  [[ "$test_v" == "$core_v" ]] || {
    echo "Playwright version mismatch: @playwright/test $test_v, playwright-core $core_v (run npm install and align the ranges in package.json)"
    return 1
  }
}

# Same policy as ESLint noInlineConfig: exceptions go in .shellcheckrc, with a reason.
stage_shell-inline() {
  local rc=0
  grep -nE '#[[:space:]]*shellcheck[[:space:]].*disable=' "${SHELL_FILES[@]}" || rc=$?
  case $rc in
    0)
      echo 'Inline "shellcheck disable" is not allowed: fix the code or justify it in .shellcheckrc'
      return 1
      ;;
    1) ;;
    *)
      echo "shell-inline: grep failed (exit $rc)"
      return 1
      ;;
  esac
}

stage_shellcheck() { tool shellcheck "$SHELLCHECK_IMAGE" -x -P SCRIPTDIR -S info "${SHELL_FILES[@]}"; }
stage_shfmt() { tool shfmt "$SHFMT_IMAGE" -d -i 2 -ci "${SHELL_FILES[@]}"; }

for stage in "${@:-${STAGES[@]}}"; do
  echo "== $stage"
  "stage_$stage"
done
echo 'Guards passed.'
