#!/usr/bin/env node
/**
 * 对当前仓库的 Peer 运维静态脚本（HostOps.build_script()）生成 Ed25519 离线签名束。
 *
 * 与 Agent / 应用清单共用发布私钥（AGENT_RELEASE_SIGN_KEY）及内置公钥，
 * 输出到 apps/web/public/agent/khc-host-signatures.json 随 Worker assets 部署。
 *
 * 用法：
 *   node scripts/sign-khc-host.mjs \
 *     --key <ed25519-private.pem> \
 *     [--previous apps/web/public/agent/khc-host-signatures.prev.json] \
 *     [--out apps/web/public/agent/khc-host-signatures.json] \
 *     [--script-dir apps/web/public/agent]
 */
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import {
  buildKhcHostSignPayload,
  canonical,
  mergeKhcHostSignatureBundle,
  rawPublicKeyFrom,
  sha256,
} from './lib/agent-manifest.mjs';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');

function arg(name, fallback = undefined) {
  const index = process.argv.indexOf(`--${name}`);
  return index >= 0 ? process.argv[index + 1] : fallback;
}

/** 从仓库 `agent/adapters/host_ops.py` 构造与运行时逐字节一致的 khc-host 单文件脚本。 */
export function readRepoKhcHostScript() {
  const python = process.env.PYTHON || 'python3';
  const py = [
    'import importlib.util, json, os, sys',
    `agent_dir = ${JSON.stringify(path.join(ROOT, 'agent'))}`,
    'sys.path.insert(0, agent_dir)',
    'spec = importlib.util.spec_from_file_location("khc_sign_host_ops", os.path.join(agent_dir, "adapters", "host_ops.py"))',
    'mod = importlib.util.module_from_spec(spec)',
    'spec.loader.exec_module(mod)',
    'script = mod.HostOps().build_script()',
    'version = mod.expected_script_version()',
    'print(json.dumps({"version": version, "script": script}, ensure_ascii=False))',
  ].join('\n');
  const res = spawnSync(python, ['-c', py], { cwd: ROOT, encoding: 'utf8' });
  if (res.status !== 0) {
    throw new Error(`读取仓库 khc-host 脚本失败：${res.stderr || res.stdout}`);
  }
  const parsed = JSON.parse(res.stdout);
  return {
    version: parsed.version,
    script: parsed.script,
    sha256: sha256(Buffer.from(parsed.script, 'utf8')),
  };
}

export function buildSignedKhcHostBundle({
  version,
  scriptSha256,
  privateKeyPem,
  previousBundle = null,
  maxEntries = 5,
  now = Date.now(),
}) {
  const payload = buildKhcHostSignPayload({ version, sha256: scriptSha256 });
  const privateKey = crypto.createPrivateKey(privateKeyPem);
  const signature = crypto.sign(null, Buffer.from(canonical(payload), 'utf8'), privateKey).toString('base64');
  const newEnvelope = { payload, signature };
  const pubkeyB64 = rawPublicKeyFrom(privateKeyPem);
  return mergeKhcHostSignatureBundle(newEnvelope, previousBundle, pubkeyB64, { maxEntries, now });
}

function isMain() {
  return (
    process.argv[1] &&
    path.resolve(process.argv[1]) === path.resolve(fileURLToPath(import.meta.url))
  );
}

if (isMain()) {
  const keyPath = arg('key');
  const previousPath = arg('previous');
  const scriptDir = arg('script-dir');
  const outPath = path.resolve(
    ROOT,
    arg('out', 'apps/web/public/agent/khc-host-signatures.json'),
  );
  if (!keyPath) {
    console.error(
      '用法: node scripts/sign-khc-host.mjs --key <pem> [--previous <json>] [--out apps/web/public/agent/khc-host-signatures.json] [--script-dir <dir>]',
    );
    process.exit(2);
  }
  const { version, script, sha256: scriptSha256 } = readRepoKhcHostScript();
  const privateKeyPem = fs.readFileSync(keyPath, 'utf8');
  let previousBundle = null;
  if (previousPath && fs.existsSync(previousPath)) {
    try {
      previousBundle = JSON.parse(fs.readFileSync(previousPath, 'utf8'));
    } catch {
      previousBundle = null;
    }
  }
  const bundle = buildSignedKhcHostBundle({
    version,
    scriptSha256,
    privateKeyPem,
    previousBundle,
  });
  fs.mkdirSync(path.dirname(outPath), { recursive: true });
  fs.writeFileSync(outPath, `${JSON.stringify(bundle, null, 2)}\n`, { mode: 0o644 });
  if (scriptDir) {
    const absScriptDir = path.resolve(ROOT, scriptDir);
    fs.mkdirSync(absScriptDir, { recursive: true });
    fs.writeFileSync(path.join(absScriptDir, `khc-host-${version}`), script, {
      encoding: 'utf8',
      mode: 0o644,
    });
  }
  console.log(
    `khc-host-signatures: ${outPath}（${Object.keys(bundle.signatures).length} 个版本：${Object.keys(bundle.signatures).join(', ')}）`,
  );
}
