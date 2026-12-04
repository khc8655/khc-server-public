/**
 * 仓库内置只读应用清单与 Ed25519 签名校验（B3）。
 *
 * 清单定义来自构建期打包的 `apps/manifests/index.json`（只读、零硬编码应用名）；
 * 运行时签名束读取顺序与 `agent-releases.ts` 一致：
 * 1. Worker 静态资源 `/agent/app-manifests-signatures.json`；
 * 2. 兼容/测试兜底 `env.APP_MANIFEST_SIGNATURES`。
 */
import { appManifestDefinitionV2Schema, type AppManifest, type AppManifestDefinitionV2 } from '@khc/contracts';
import builtinIndex from '../../../../apps/manifests/index.json';
import type { AppManifestRepo } from '../domain/repos';
import type { Env } from '../types';
import { canonicalManifestPayload, decodeBase64Bytes } from './agent-releases';
import { sha256Hex } from './app-manifests';
import { AppError } from './errors';

export const BUNDLED_APP_MANIFEST_SIGNATURES_PATH = '/agent/app-manifests-signatures.json';

export interface AppManifestSignatureEnvelope {
  payload: Record<string, unknown>;
  signature: string;
}

export type AppManifestSignatureEnv = Pick<
  Env,
  | 'ENVIRONMENT'
  | 'ASSETS'
  | 'AGENT_RELEASE_PUBKEY'
  | 'AGENT_RELEASE_REQUIRE_MANIFEST'
  | 'APP_MANIFEST_SIGNATURES'
>;

interface RawIndexEntry {
  id: string;
  enabled?: boolean;
  manifest: unknown;
}

function cloneRecord(record: AppManifest): AppManifest {
  return JSON.parse(JSON.stringify(record)) as AppManifest;
}

export class BuiltinAppManifestRepo implements AppManifestRepo {
  private readonly records: Map<string, AppManifest>;

  constructor(entries: readonly RawIndexEntry[] = builtinIndex as readonly RawIndexEntry[]) {
    this.records = new Map();
    for (const entry of entries) {
      if (!entry || typeof entry.id !== 'string' || !entry.id) continue;
      const parsed = appManifestDefinitionV2Schema.safeParse(entry.manifest);
      const record: AppManifest = parsed.success
        ? {
            id: entry.id,
            manifest: parsed.data,
            enabled: entry.enabled !== false,
            createdAt: 0,
            updatedAt: 0,
          }
        : {
            id: entry.id,
            invalid: true,
            error: parsed.error.issues[0]?.message ?? '内置应用清单格式不合法',
            enabled: entry.enabled !== false,
            createdAt: 0,
            updatedAt: 0,
          };
      this.records.set(entry.id, record);
    }
  }

  async list(): Promise<AppManifest[]> {
    return [...this.records.values()].map(cloneRecord);
  }

  async get(id: string): Promise<AppManifest | null> {
    const found = this.records.get(id);
    return found ? cloneRecord(found) : null;
  }
}

/** 构造规范化签名载荷（与 `scripts/lib/agent-manifest.mjs` 与 `agent/khc/release_verify.py` 一致）。 */
export async function buildAppManifestSignPayload(
  id: string,
  manifest: AppManifestDefinitionV2,
): Promise<Record<string, unknown>> {
  const mode = manifest.runtime.mode === 'root' ? 'root' : 'create';
  const user = mode === 'create' && typeof manifest.runtime.user === 'string' ? manifest.runtime.user : '';
  const shaObj: Record<string, string> = {
    install: manifest.sha256.install.toLowerCase(),
    uninstall: manifest.sha256.uninstall.toLowerCase(),
  };
  if (manifest.sha256.upgrade) {
    shaObj.upgrade = manifest.sha256.upgrade.toLowerCase();
  }
  const unitsText = (manifest.units ?? []).map((u) => `${u.scope}:${u.name}`).join('\n');
  const writesText = (manifest.writes ?? []).join('\n');
  return {
    id,
    kind: 'khc-app-manifest-v1',
    mode,
    sha256: shaObj,
    unitsSha256: await sha256Hex(unitsText),
    user,
    version: String(manifest.version),
    writesSha256: await sha256Hex(writesText),
  };
}

function signatureRequired(env: AppManifestSignatureEnv): boolean {
  if (env.AGENT_RELEASE_REQUIRE_MANIFEST === '1' || env.AGENT_RELEASE_REQUIRE_MANIFEST === 'true') {
    return true;
  }
  return env.ENVIRONMENT === 'production';
}

async function readBundledSignatures(
  env: AppManifestSignatureEnv,
  origin?: string,
): Promise<string | null> {
  if (!env.ASSETS) return null;
  let response: Response;
  try {
    response = await env.ASSETS.fetch(
      new Request(`${origin ?? 'https://khc-assets.invalid'}${BUNDLED_APP_MANIFEST_SIGNATURES_PATH}`, {
        headers: { accept: 'application/json' },
      }),
    );
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    throw new AppError(503, 'app_manifest_signature_unavailable', `读取应用清单签名失败：${message}`);
  }
  if (response.status === 404) return null;
  if (!response.ok) {
    throw new AppError(
      503,
      'app_manifest_signature_unavailable',
      `应用清单签名文件返回 HTTP ${response.status}`,
    );
  }
  return response.text();
}

/**
 * 加载并校验单个内置应用清单的 Ed25519 签名。
 * - production 或显式要求清单时：缺签名/错载荷/验签失败一律 fail-closed 抛 AppError；
 * - 未配置签名的本地 development 环境返回 undefined，便于离线调试。
 */
export async function loadAppManifestSignature(
  env: AppManifestSignatureEnv,
  manifestId: string,
  manifest: AppManifestDefinitionV2,
  origin?: string,
): Promise<AppManifestSignatureEnvelope | undefined> {
  const required = signatureRequired(env);
  const bundled = await readBundledSignatures(env, origin);
  const raw = bundled ?? env.APP_MANIFEST_SIGNATURES ?? null;
  if (!raw) {
    if (required) {
      throw new AppError(
        503,
        'app_manifest_signature_missing',
        '生产环境缺少内置应用清单签名（app-manifests-signatures.json）',
      );
    }
    return undefined;
  }

  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    throw new AppError(503, 'app_manifest_signature_invalid', '应用清单签名文件不是合法 JSON');
  }
  if (
    !parsed ||
    typeof parsed !== 'object' ||
    !('signatures' in parsed) ||
    !parsed.signatures ||
    typeof parsed.signatures !== 'object' ||
    Array.isArray(parsed.signatures)
  ) {
    throw new AppError(503, 'app_manifest_signature_invalid', '应用清单签名文件格式错误');
  }

  const signatures = parsed.signatures as Record<string, unknown>;
  if (!(manifestId in signatures)) {
    if (required) {
      throw new AppError(
        503,
        'app_manifest_signature_missing',
        `应用 ${manifestId} 缺少已签名的 manifest 凭据`,
      );
    }
    return undefined;
  }

  const rawEnvelope = signatures[manifestId];
  if (
    !rawEnvelope ||
    typeof rawEnvelope !== 'object' ||
    Array.isArray(rawEnvelope) ||
    !('payload' in rawEnvelope) ||
    !('signature' in rawEnvelope) ||
    !rawEnvelope.payload ||
    typeof rawEnvelope.payload !== 'object' ||
    Array.isArray(rawEnvelope.payload) ||
    typeof rawEnvelope.signature !== 'string'
  ) {
    throw new AppError(503, 'app_manifest_signature_invalid', `应用 ${manifestId} 签名信封格式错误`);
  }

  const envelope: AppManifestSignatureEnvelope = {
    payload: rawEnvelope.payload as Record<string, unknown>,
    signature: rawEnvelope.signature,
  };
  const expectedPayload = await buildAppManifestSignPayload(manifestId, manifest);
  if (canonicalManifestPayload(envelope.payload) !== canonicalManifestPayload(expectedPayload)) {
    throw new AppError(
      503,
      'app_manifest_signature_mismatch',
      '应用清单签名载荷与当前清单不一致',
    );
  }

  if (env.AGENT_RELEASE_PUBKEY || required) {
    if (!env.AGENT_RELEASE_PUBKEY) {
      throw new AppError(
        503,
        'release_pubkey_missing',
        '缺少 AGENT_RELEASE_PUBKEY，无法校验内置应用清单签名',
      );
    }
    let key: CryptoKey;
    try {
      key = await crypto.subtle.importKey(
        'raw',
        decodeBase64Bytes(env.AGENT_RELEASE_PUBKEY),
        { name: 'Ed25519' },
        false,
        ['verify'],
      );
    } catch {
      throw new AppError(503, 'release_pubkey_invalid', 'AGENT_RELEASE_PUBKEY 不是合法 Ed25519 公钥');
    }
    let ok = false;
    try {
      ok = await crypto.subtle.verify(
        'Ed25519',
        key,
        decodeBase64Bytes(envelope.signature),
        new TextEncoder().encode(canonicalManifestPayload(expectedPayload)),
      );
    } catch {
      ok = false;
    }
    if (!ok) {
      throw new AppError(
        403,
        'app_manifest_signature_invalid',
        '应用清单 Ed25519 签名校验失败',
      );
    }
  }

  return envelope;
}
