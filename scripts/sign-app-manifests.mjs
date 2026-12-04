#!/usr/bin/env node
/**
 * 对仓库内置应用清单（apps/manifests/index.json）做 Ed25519 签名。
 *
 * 与 Agent 升级清单共用同一把发布私钥（AGENT_RELEASE_SIGN_KEY）及验签公钥，
 * 输出到 apps/web/public/agent/app-manifests-signatures.json 随 Worker assets 部署。
 *
 * 用法：
 *   node scripts/sign-app-manifests.mjs \
 *     --key <ed25519-private.pem> \
 *     [--index apps/manifests/index.json] \
 *     [--out apps/web/public/agent/app-manifests-signatures.json]
 */
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { buildAppManifestSignPayload, canonical } from './lib/agent-manifest.mjs';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');

function arg(name, fallback = undefined) {
  const index = process.argv.indexOf(`--${name}`);
  return index >= 0 ? process.argv[index + 1] : fallback;
}

export function buildSignedAppManifestsBundle(
  entries,
  privateKeyPem,
  { now = Date.now() } = {},
) {
  const privateKey = crypto.createPrivateKey(privateKeyPem);
  const signatures = {};
  for (const entry of entries) {
    if (!entry || typeof entry !== 'object' || typeof entry.id !== 'string' || !entry.manifest) {
      throw new Error('apps/manifests/index.json 包含无效条目');
    }
    const payload = buildAppManifestSignPayload(entry.id, entry.manifest);
    const signature = crypto
      .sign(null, Buffer.from(canonical(payload), 'utf8'), privateKey)
      .toString('base64');
    signatures[entry.id] = { payload, signature };
  }
  return {
    version: 1,
    generatedAt: Math.floor(now / 1000),
    signatures,
  };
}

function isMain() {
  return (
    process.argv[1] &&
    path.resolve(process.argv[1]) === path.resolve(fileURLToPath(import.meta.url))
  );
}

if (isMain()) {
  const keyPath = arg('key');
  const indexPath = path.resolve(ROOT, arg('index', 'apps/manifests/index.json'));
  const outPath = path.resolve(
    ROOT,
    arg('out', 'apps/web/public/agent/app-manifests-signatures.json'),
  );
  if (!keyPath) {
    console.error(
      '用法: node scripts/sign-app-manifests.mjs --key <pem> [--index apps/manifests/index.json] [--out apps/web/public/agent/app-manifests-signatures.json]',
    );
    process.exit(2);
  }
  const entries = JSON.parse(fs.readFileSync(indexPath, 'utf8'));
  const privateKeyPem = fs.readFileSync(keyPath);
  const bundle = buildSignedAppManifestsBundle(entries, privateKeyPem);
  fs.mkdirSync(path.dirname(outPath), { recursive: true });
  fs.writeFileSync(outPath, `${JSON.stringify(bundle, null, 2)}\n`, { mode: 0o644 });
  console.log(
    `app-manifests-signatures: ${outPath}（${Object.keys(bundle.signatures).length} 份：${Object.keys(bundle.signatures).join(', ')}）`,
  );
}
