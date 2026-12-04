#!/usr/bin/env bash
# 全量验证：提交前必须全绿（CI 同款）
set -euo pipefail
cd "$(dirname "$0")/.."

PNPM="${PNPM:-pnpm}"
if ! command -v "$PNPM" >/dev/null 2>&1; then
  PNPM="npx --yes pnpm@9.15.0"
fi

echo "==> typecheck"
$PNPM typecheck
echo "==> vitest"
$PNPM test
echo "==> build web"
$PNPM build
echo "==> python compileall"
python3 -m compileall -q agent
echo "==> agent unit tests"
python3 -m unittest discover -s agent/tests -t agent
echo "==> agent release consistency"
node scripts/verify-agent-release.mjs --repo
echo "==> panel release consistency"
node scripts/check-release-consistency.mjs --repo
echo "==> agent package retention"
node scripts/prune-agent-packages.mjs --check
echo "==> app manifests"
node scripts/verify-app-manifests.mjs
echo "==> app manifest uninstall (cleanup)"
./scripts/manifest-uninstall-test.sh
echo "==> d1 migrations (local)"
./scripts/d1-migration-local-test.sh
echo "==> installer lifecycle"
./scripts/install-lifecycle-test.sh
echo "==> node script syntax"
for f in scripts/*.mjs scripts/lib/*.mjs; do node --check "$f"; done
echo "==> docs lint"
node scripts/docs-lint.mjs --strict
echo "==> shell syntax"
bash -n agent/*.sh scripts/*.sh
echo "==> OK"
