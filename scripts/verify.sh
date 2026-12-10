#!/usr/bin/env bash
# 本地验证门禁：默认按改动范围增量执行；加 --full 跑全量。
set -euo pipefail
cd "$(dirname "$0")/.."

FULL=0
BASE="origin/main"

while [ "$#" -gt 0 ]; do
  case "$1" in
    --full)
      FULL=1
      shift
      ;;
    --base)
      if [ "$#" -lt 2 ]; then
        echo "ERROR: --base 需要一个 ref 参数" >&2
        exit 2
      fi
      BASE="$2"
      shift 2
      ;;
    *)
      echo "用法: $0 [--full] [--base <ref>]" >&2
      exit 2
      ;;
  esac
done

PNPM="${PNPM:-pnpm}"
if ! command -v "$PNPM" >/dev/null 2>&1; then
  PNPM="npx --yes pnpm@9.15.0"
fi

CHANGED=""
if [ "$FULL" -eq 0 ]; then
  if ! git rev-parse --verify -q "${BASE}^{commit}" >/dev/null 2>&1; then
    BASE="main"
  fi
  if git rev-parse --verify -q "${BASE}^{commit}" >/dev/null 2>&1; then
    CHANGED="$({
      git diff --name-only "$BASE...HEAD" 2>/dev/null || true
      git diff --name-only HEAD 2>/dev/null || true
      git ls-files --others --exclude-standard 2>/dev/null || true
    } | sort -u | grep -v '^$' || true)"
  else
    FULL=1
  fi
fi
if [ "$FULL" -eq 0 ] && [ -z "$CHANGED" ]; then
  FULL=1
fi

has_change() {
  [ "$FULL" -eq 1 ] && return 0
  printf '%s\n' "$CHANGED" | grep -qE "$1"
}

if [ "$FULL" -eq 1 ]; then
  echo "==> 模式：全量（--full）"
else
  echo "==> 模式：增量（相对 ${BASE}）"
fi

if has_change '^(apps/|packages/|scripts/|migrations/|wrangler\.toml$|package\.json$|pnpm-lock\.yaml$|tsconfig|vitest)'; then
  echo "==> typecheck"
  $PNPM typecheck
  if [ "$FULL" -eq 0 ] && ! has_change '^(apps/api/|packages/|scripts/|migrations/|wrangler\.toml$|pnpm-lock\.yaml$|tsconfig|vitest)'; then
    echo "==> vitest (web only)"
    $PNPM exec vitest run apps/web
  else
    echo "==> vitest"
    $PNPM test
  fi
  echo "==> build web"
  $PNPM build
else
  echo "==> [skip] typecheck / vitest / build web"
fi

if has_change '^(agent/|apps/manifests/)'; then
  echo "==> python compileall"
  python3 -m compileall -q agent
  echo "==> agent unit tests"
  python3 -m unittest discover -s agent/tests -t agent
else
  echo "==> [skip] python compileall / agent unit tests"
fi

echo "==> agent release consistency"
node scripts/verify-agent-release.mjs --repo
echo "==> panel release consistency"
node scripts/check-release-consistency.mjs --repo
echo "==> agent package retention"
node scripts/prune-agent-packages.mjs --check

if has_change '^(apps/manifests/|scripts/.*manifest)'; then
  echo "==> app manifests"
  node scripts/verify-app-manifests.mjs
  echo "==> app manifest uninstall (cleanup)"
  ./scripts/manifest-uninstall-test.sh
else
  echo "==> [skip] app manifests"
fi

if has_change '^(migrations/|wrangler\.toml$|scripts/d1-)'; then
  echo "==> d1 migrations (local)"
  ./scripts/d1-migration-local-test.sh
else
  echo "==> [skip] d1 migrations (local)"
fi

if has_change '^(agent/|scripts/install)'; then
  echo "==> installer preflight"
  ./scripts/install-preflight-test.sh
  echo "==> installer lifecycle"
  ./scripts/install-lifecycle-test.sh
else
  echo "==> [skip] installer preflight / lifecycle"
fi

echo "==> node script syntax"
for f in scripts/*.mjs scripts/lib/*.mjs; do node --check "$f"; done
echo "==> docs lint"
node scripts/docs-lint.mjs --strict
echo "==> shell syntax"
bash -n agent/*.sh scripts/*.sh
echo "==> OK"
