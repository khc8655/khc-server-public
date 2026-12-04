import { bytesToB64Url, b64UrlToBytes, stringToBytes } from './encoding';
import { misconfigured } from './errors';

/**
 * 敏感字段加密（节点 token / 应用配置 / 证书私钥 / 设置 / 隧道 token）。
 *
 * - v3（带 `aad`）：HKDF-SHA256 派生 AES-256-GCM 密钥 + `additionalData = "${keyId}|${aad}"`，
 *   输出 `enc:v3:<keyId>:<iv>.<ciphertext>`，防止跨表/跨列/跨行密文替换攻击。
 * - v2（无 `aad` 历史兼容）：`SHA-256(MASTER_ENC_KEY)` + AES-GCM，输出 `enc:v2:<keyId>:<iv>.<ciphertext>`。
 * - 解密端兼容读取历史无前缀行、v2 行与 v3 行；轮换窗口先试当前钥再回退 `MASTER_ENC_KEY_PREVIOUS`。
 */

/** 当前密钥 id 的缺省值；轮换时建议显式递增（k1 → k2 …） */
export const DEFAULT_ENC_KEY_ID = 'k1';

const V2_PREFIX_RE = /^enc:v2:([^:]+):/;
const V3_PREFIX_RE = /^enc:v3:([^:]+):/;
const HKDF_SALT = stringToBytes('khc-server:enc:v3');

export interface EncKeyOptions {
  /** 写入侧：密钥 id（缺省 k1）；用于前缀与 AAD 绑定 */
  keyId?: string;
  /** 解密侧：轮换窗口内的旧钥（先试当前钥，失败再试旧钥） */
  previousKey?: string;
  /** 上下文绑定 AAD（如 `settings.value_enc|<key>`）；传入时写入 enc:v3 并强制认证 */
  aad?: string;
}

const MAX_CACHED_KEYS = 8;
const aesKeyCache = new Map<string, Promise<CryptoKey>>();

function cacheKey(mapKey: string, factory: () => Promise<CryptoKey>): Promise<CryptoKey> {
  const hit = aesKeyCache.get(mapKey);
  if (hit) return hit;

  const pending = factory().catch((err) => {
    if (aesKeyCache.get(mapKey) === pending) {
      aesKeyCache.delete(mapKey);
    }
    throw err;
  });

  if (aesKeyCache.size >= MAX_CACHED_KEYS) {
    const oldest = aesKeyCache.keys().next().value;
    if (oldest !== undefined) aesKeyCache.delete(oldest);
  }
  aesKeyCache.set(mapKey, pending);
  return pending;
}

function importLegacyAesKey(secret: string): Promise<CryptoKey> {
  if (!secret || secret.length < 16) {
    return Promise.reject(misconfigured('MASTER_ENC_KEY 未配置（需 ≥16 字符）'));
  }
  return cacheKey(`v2:${secret}`, async () => {
    const digest = await crypto.subtle.digest('SHA-256', stringToBytes(secret));
    return crypto.subtle.importKey('raw', digest, { name: 'AES-GCM' }, false, [
      'encrypt',
      'decrypt',
    ]);
  });
}

function importV3AesKey(secret: string, keyId: string): Promise<CryptoKey> {
  if (!secret || secret.length < 16) {
    return Promise.reject(misconfigured('MASTER_ENC_KEY 未配置（需 ≥16 字符）'));
  }
  return cacheKey(`v3:${keyId}:${secret}`, async () => {
    const baseKey = await crypto.subtle.importKey(
      'raw',
      stringToBytes(secret),
      'HKDF',
      false,
      ['deriveKey'],
    );
    return crypto.subtle.deriveKey(
      {
        name: 'HKDF',
        hash: 'SHA-256',
        salt: HKDF_SALT,
        info: stringToBytes(`khc-enc-v3:${keyId}`),
      },
      baseKey,
      { name: 'AES-GCM', length: 256 },
      false,
      ['encrypt', 'decrypt'],
    );
  });
}

export async function encryptSecret(
  secret: string,
  plaintext: string,
  options: EncKeyOptions = {},
): Promise<string> {
  const keyId = options.keyId ?? DEFAULT_ENC_KEY_ID;
  const iv = crypto.getRandomValues(new Uint8Array(12));
  if (options.aad) {
    const key = await importV3AesKey(secret, keyId);
    const cipher = await crypto.subtle.encrypt(
      {
        name: 'AES-GCM',
        iv,
        additionalData: stringToBytes(`${keyId}|${options.aad}`) as unknown as BufferSource,
      },
      key,
      stringToBytes(plaintext),
    );
    const body = `${bytesToB64Url(iv)}.${bytesToB64Url(new Uint8Array(cipher))}`;
    return `enc:v3:${keyId}:${body}`;
  }
  const key = await importLegacyAesKey(secret);
  const cipher = await crypto.subtle.encrypt(
    { name: 'AES-GCM', iv },
    key,
    stringToBytes(plaintext),
  );
  const body = `${bytesToB64Url(iv)}.${bytesToB64Url(new Uint8Array(cipher))}`;
  return `enc:v2:${keyId}:${body}`;
}

async function decryptV2With(secret: string, body: string): Promise<string> {
  const [ivPart, dataPart] = body.split('.');
  if (!ivPart || !dataPart) throw misconfigured('加密字段格式错误');
  const key = await importLegacyAesKey(secret);
  const plain = await crypto.subtle.decrypt(
    { name: 'AES-GCM', iv: b64UrlToBytes(ivPart) as unknown as BufferSource },
    key,
    b64UrlToBytes(dataPart) as unknown as BufferSource,
  );
  return new TextDecoder().decode(plain);
}

async function decryptV3With(
  secret: string,
  keyId: string,
  body: string,
  aad: string,
): Promise<string> {
  const [ivPart, dataPart] = body.split('.');
  if (!ivPart || !dataPart) throw misconfigured('加密字段格式错误');
  const key = await importV3AesKey(secret, keyId);
  const plain = await crypto.subtle.decrypt(
    {
      name: 'AES-GCM',
      iv: b64UrlToBytes(ivPart) as unknown as BufferSource,
      additionalData: stringToBytes(`${keyId}|${aad}`) as unknown as BufferSource,
    },
    key,
    b64UrlToBytes(dataPart) as unknown as BufferSource,
  );
  return new TextDecoder().decode(plain);
}

export async function decryptSecret(
  secret: string,
  payload: string,
  options: EncKeyOptions = {},
): Promise<string> {
  const v3Match = V3_PREFIX_RE.exec(payload);
  if (v3Match) {
    const keyId = v3Match[1]!;
    const body = payload.slice(v3Match[0].length);
    const aad = options.aad;
    if (!aad) {
      throw misconfigured(`加密字段缺少上下文 AAD（keyId=${keyId}）`);
    }
    try {
      return await decryptV3With(secret, keyId, body, aad);
    } catch {
      if (options.previousKey) {
        try {
          return await decryptV3With(options.previousKey, keyId, body, aad);
        } catch {
          // 落到统一错误
        }
      }
      throw misconfigured(
        `加密字段解密失败（keyId=${keyId}）：当前密钥或上下文 AAD 不匹配${
          options.previousKey ? '，旧钥也不匹配' : '，且未配置 MASTER_ENC_KEY_PREVIOUS（若刚轮换过密钥请先配置旧钥）'
        }`,
      );
    }
  }

  let body = payload;
  const v2Match = V2_PREFIX_RE.exec(payload);
  if (v2Match) body = payload.slice(v2Match[0].length);
  try {
    return await decryptV2With(secret, body);
  } catch {
    if (options.previousKey) {
      try {
        return await decryptV2With(options.previousKey, body);
      } catch {
        // 落到统一错误
      }
    }
    const keyId = v2Match ? v2Match[1] : '<无前缀（旧格式）>';
    throw misconfigured(
      `加密字段解密失败（keyId=${keyId}）：当前密钥不匹配${
        options.previousKey ? '，旧钥也不匹配' : '，且未配置 MASTER_ENC_KEY_PREVIOUS（若刚轮换过密钥请先配置旧钥）'
      }`,
    );
  }
}

/** 生成节点 token（32 字节随机，base64url） */
export function newNodeToken(): string {
  return bytesToB64Url(crypto.getRandomValues(new Uint8Array(32)));
}

/** 生成一次性幂等键 */
export function newIdempotencyKey(): string {
  return bytesToB64Url(crypto.getRandomValues(new Uint8Array(12)));
}
