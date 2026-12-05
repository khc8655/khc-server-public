/**
 * Agent 发布清单的纯函数（无进程副作用），供：
 *   - scripts/sign-agent-release.mjs（签发）
 *   - scripts/carry-over-agent-release.mjs（发版前取回 N-1）
 *   - scripts/test/agent-manifest.test.ts（单测）
 *
 * 口径见 ADR-0019：回滚包与升级包由**同一份签名**覆盖，清单 `releases`
 * 第 0 条永远是本次要发布的新版本，第 1 条是上一版（N-1）。
 * 顺序是硬约束（面板 `/agent/releases` 直接按数组顺序取最新），
 * 因此这里用断言而不是注释来保证。
 */
import crypto from 'node:crypto';

const SHA256_RE = /^[0-9a-f]{64}$/;

/** 与 sign-agent-release.mjs / Worker / Agent 三端一致：key 递归排序、无空白 */
export function canonical(value) {
  if (value === null || typeof value !== 'object') return JSON.stringify(value);
  if (Array.isArray(value)) return `[${value.map(canonical).join(',')}]`;
  return `{${Object.keys(value)
    .sort()
    .map((key) => `${JSON.stringify(key)}:${canonical(value[key])}`)
    .join(',')}}`;
}

function assertRelease(release, where) {
  if (!release || typeof release !== 'object') {
    throw new Error(`${where} 条目必须是对象`);
  }
  const { version, url, sha256 } = release;
  if (typeof version !== 'string' || !/^\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?$/.test(version)) {
    throw new Error(`${where} 版本号不合法：${JSON.stringify(version)}`);
  }
  if (typeof url !== 'string' || !/^https:\/\//.test(url)) {
    throw new Error(`${where} url 必须是 https 地址：${JSON.stringify(url)}`);
  }
  if (typeof sha256 !== 'string' || !SHA256_RE.test(sha256.toLowerCase())) {
    throw new Error(`${where} sha256 必须是 64 位 hex`);
  }
}

/**
 * 组装签名 payload 并强制断言顺序：「新版本必须在 releases[0]」。
 *
 * 面板 `AgentCard` 用 releases[0] 当"最新版本"、releases[1] 当"上一版"，
 * Worker 的卸载命令也取 releases[0]。顺序错了不会报错，只会让回滚/升级
 * 指向错误版本——所以这里直接抛错，不靠约定。
 */
export function buildReleasePayload(newRelease, previousReleases = [], { now = Date.now() } = {}) {
  assertRelease(newRelease, '新版本');
  const releases = [{ ...newRelease, sha256: newRelease.sha256.toLowerCase() }];
  for (const [index, release] of previousReleases.entries()) {
    assertRelease(release, `上一版[${index}]`);
    const entry = { ...release, sha256: release.sha256.toLowerCase() };
    if (entry.version === newRelease.version) {
      // 同版本重复（例如纯面板发版时取回的线上版就是本次构建版本）：调用方应先跳过 carry-over。
      throw new Error(`清单版本重复：${entry.version}（新版本与上一版相同，应跳过 carry-over）`);
    }
    releases.push(entry);
  }
  const seen = new Set();
  for (const release of releases) {
    if (seen.has(release.version)) throw new Error(`清单版本重复：${release.version}`);
    seen.add(release.version);
  }
  if (releases[0].version !== newRelease.version) {
    throw new Error('清单顺序错误：新版本不在 releases[0]');
  }
  return { version: 1, generatedAt: Math.floor(now / 1000), releases };
}

/** 用内置公钥（raw 32B base64）验证清单签名；任何异常一律 false */
export function verifyManifestSignature(manifest, pubkeyB64) {
  try {
    if (!manifest || typeof manifest !== 'object') return false;
    const payload = manifest.payload;
    const signature = manifest.signature;
    if (!payload || typeof signature !== 'string') return false;
    if (!Array.isArray(payload.releases) || payload.releases.length === 0) return false;
    const raw = Buffer.from(String(pubkeyB64).replace(/-/g, '+').replace(/_/g, '/'), 'base64');
    if (raw.length !== 32) return false;
    const spki = Buffer.concat([Buffer.from('302a300506032b6570032100', 'hex'), raw]);
    const key = crypto.createPublicKey({ key: spki, format: 'der', type: 'spki' });
    return crypto.verify(
      null,
      Buffer.from(canonical(payload)),
      key,
      Buffer.from(signature, 'base64'),
    );
  } catch {
    return false;
  }
}

/**
 * 从已验签的 payload 里挑出「上一版」。
 *
 * - 线上清单的 releases[0] 就是当前生产版本；
 * - 与本次构建版本相同（纯面板发版）时返回 null：没有 N-1 可取，也不需要；
 * - 条目缺 url/sha256 时返回 null（宁可不带回滚，也不带一个坏条目）。
 */
export function selectPreviousRelease(payload, newVersion) {
  const releases = payload && Array.isArray(payload.releases) ? payload.releases : [];
  const current = releases[0];
  if (!current || typeof current !== 'object') return null;
  if (typeof current.version !== 'string' || current.version === newVersion) return null;
  try {
    assertRelease(current, '上一版');
  } catch {
    return null;
  }
  return { version: current.version, url: current.url, sha256: current.sha256.toLowerCase() };
}

export function sha256(buffer) {
  return crypto.createHash('sha256').update(buffer).digest('hex');
}

/** 构造内置应用清单签名规范化载荷（与 Worker / Agent 逐字节一致，纯 ASCII）。 */
export function buildAppManifestSignPayload(id, manifest) {
  if (typeof id !== 'string' || !id) throw new Error('manifestId 不能为空');
  if (!manifest || typeof manifest !== 'object') throw new Error('manifest 必须是对象');
  const hashes = manifest.sha256 && typeof manifest.sha256 === 'object' ? manifest.sha256 : {};
  const installSha = String(hashes.install ?? '').toLowerCase();
  const uninstallSha = String(hashes.uninstall ?? '').toLowerCase();
  if (!SHA256_RE.test(installSha) || !SHA256_RE.test(uninstallSha)) {
    throw new Error(`应用 ${id} 缺少合法的 install/uninstall sha256`);
  }
  const shaObj = {
    install: installSha,
    uninstall: uninstallSha,
  };
  if (typeof hashes.upgrade === 'string' && hashes.upgrade) {
    const upgradeSha = hashes.upgrade.toLowerCase();
    if (!SHA256_RE.test(upgradeSha)) {
      throw new Error(`应用 ${id} upgrade sha256 格式非法`);
    }
    shaObj.upgrade = upgradeSha;
  }
  const units = Array.isArray(manifest.units) ? manifest.units : [];
  const writes = Array.isArray(manifest.writes) ? manifest.writes : [];
  const runtime = manifest.runtime && typeof manifest.runtime === 'object' ? manifest.runtime : {};
  const mode = runtime.mode === 'root' ? 'root' : 'create';
  const user = mode === 'create' && typeof runtime.user === 'string' ? runtime.user : '';
  return {
    id,
    kind: 'khc-app-manifest-v1',
    mode,
    sha256: shaObj,
    unitsSha256: sha256(Buffer.from(units.map((u) => `${u.scope}:${u.name}`).join('\n'), 'utf8')),
    user,
    version: String(manifest.version ?? ''),
    writesSha256: sha256(Buffer.from(writes.join('\n'), 'utf8')),
  };
}

/** 用内置公钥（raw 32B base64）验证单个应用清单签名；任何异常或载荷不匹配一律 false。 */
export function verifyAppManifestSignature(envelope, pubkeyB64, expectedId, v2Manifest) {
  try {
    if (!envelope || typeof envelope !== 'object') return false;
    const { payload, signature } = envelope;
    if (!payload || typeof payload !== 'object' || typeof signature !== 'string') return false;
    const expected = buildAppManifestSignPayload(expectedId, v2Manifest);
    if (canonical(payload) !== canonical(expected)) return false;
    const raw = Buffer.from(String(pubkeyB64).replace(/-/g, '+').replace(/_/g, '/'), 'base64');
    if (raw.length !== 32) return false;
    const spki = Buffer.concat([Buffer.from('302a300506032b6570032100', 'hex'), raw]);
    const key = crypto.createPublicKey({ key: spki, format: 'der', type: 'spki' });
    return crypto.verify(null, Buffer.from(canonical(expected), 'utf8'), key, Buffer.from(signature, 'base64'));
  } catch {
    return false;
  }
}

export const KHC_HOST_SIGN_KIND = 'khc-host-script-v1';
const KHC_HOST_SEMVER_RE = /^\d+\.\d+\.\d+$/;

function verifyCanonicalEd25519(payload, signature, pubkeyB64) {
  const raw = Buffer.from(String(pubkeyB64).replace(/-/g, '+').replace(/_/g, '/'), 'base64');
  if (raw.length !== 32) return false;
  const spki = Buffer.concat([Buffer.from('302a300506032b6570032100', 'hex'), raw]);
  const key = crypto.createPublicKey({ key: spki, format: 'der', type: 'spki' });
  return crypto.verify(null, Buffer.from(canonical(payload), 'utf8'), key, Buffer.from(signature, 'base64'));
}

function compareSimpleSemver(a, b) {
  const pa = a.split('.').map(Number);
  const pb = b.split('.').map(Number);
  for (let i = 0; i < 3; i += 1) {
    if (pa[i] !== pb[i]) return pa[i] - pb[i];
  }
  return 0;
}

/** 构造 khc-host 单文件脚本的离线签名载荷（与 khc_host.py verify_script_signature 一致）。 */
export function buildKhcHostSignPayload({ version, sha256: scriptSha256 }) {
  if (typeof version !== 'string' || !KHC_HOST_SEMVER_RE.test(version)) {
    throw new Error(`khc-host 版本号不合法：${JSON.stringify(version)}`);
  }
  const normalizedSha = String(scriptSha256 ?? '').toLowerCase();
  if (!SHA256_RE.test(normalizedSha)) {
    throw new Error('khc-host sha256 必须是 64 位 hex');
  }
  return {
    kind: KHC_HOST_SIGN_KIND,
    sha256: normalizedSha,
    version,
  };
}

/** 验证单个 khc-host 签名信封；可附加核对期望 version 与 sha256。 */
export function verifyKhcHostSignature(envelope, pubkeyB64, expected = undefined) {
  try {
    if (!envelope || typeof envelope !== 'object') return false;
    const { payload, signature } = envelope;
    if (!payload || typeof payload !== 'object' || Array.isArray(payload) || typeof signature !== 'string') {
      return false;
    }
    const keys = Object.keys(payload).sort();
    if (keys.join(',') !== 'kind,sha256,version') return false;
    const rebuilt = buildKhcHostSignPayload({
      version: payload.version,
      sha256: payload.sha256,
    });
    if (canonical(payload) !== canonical(rebuilt)) return false;
    if (expected?.version !== undefined && payload.version !== expected.version) return false;
    if (expected?.sha256 !== undefined && payload.sha256 !== String(expected.sha256).toLowerCase()) {
      return false;
    }
    return verifyCanonicalEd25519(rebuilt, signature, pubkeyB64);
  } catch {
    return false;
  }
}

/**
 * 合并新版 khc-host 签名与历史有效签名（carry-over 最近 maxEntries 个版本）。
 * - 先丢弃任何验签失败或版本键不匹配的旧条目，杜绝污染新捆绑包；
 * - 按 semver 降序裁剪到 maxEntries（新版本如不在前 5 也强制保留）。
 */
export function mergeKhcHostSignatureBundle(
  newEnvelope,
  previousBundle,
  pubkeyB64,
  { maxEntries = 5, now = Date.now() } = {},
) {
  if (!verifyKhcHostSignature(newEnvelope, pubkeyB64)) {
    throw new Error('新版 khc-host 签名信封验签失败，拒绝写入签名束');
  }
  const newVersion = newEnvelope.payload.version;
  const collected = new Map([[newVersion, newEnvelope]]);
  const prevSigs = previousBundle && typeof previousBundle.signatures === 'object' ? previousBundle.signatures : null;
  if (prevSigs && !Array.isArray(prevSigs)) {
    for (const [ver, env] of Object.entries(prevSigs)) {
      if (ver === newVersion) continue;
      if (verifyKhcHostSignature(env, pubkeyB64, { version: ver })) {
        collected.set(ver, env);
      }
    }
  }
  const olderSorted = [...collected.keys()]
    .filter((v) => v !== newVersion)
    .sort((a, b) => compareSimpleSemver(b, a));
  const keepVersions = [newVersion, ...olderSorted.slice(0, Math.max(0, maxEntries - 1))];
  const signatures = {};
  for (const ver of keepVersions) {
    signatures[ver] = collected.get(ver);
  }
  return {
    version: 1,
    generatedAt: Math.floor(now / 1000),
    signatures,
  };
}

/** 仅用于测试/工具：从 PEM 私钥导出 raw 公钥（base64） */
export function rawPublicKeyFrom(privateKeyPem) {
  const privateKey = crypto.createPrivateKey(privateKeyPem);
  const spki = crypto.createPublicKey(privateKey).export({ format: 'der', type: 'spki' });
  return spki.subarray(spki.length - 32).toString('base64');
}
