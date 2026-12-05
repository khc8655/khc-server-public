/**
 * SSH 密钥规范化、Ed25519 OpenSSH 密钥对生成、私钥配对校验与指纹（P4 / ADR-0024）。
 *
 * - 支持 WebCrypto 原生生成无密码 OpenSSH `ssh-ed25519` 公私钥对；
 * - 支持导入校验 OpenSSH 私钥与可选配对公钥，异常信息永不回显私钥文本；
 * - 指纹算法与 `ssh-keygen -lf` 一致：`SHA256:` + base64(sha256(blob))（去掉尾部 `=`）。
 */

const ALLOWED_KEY_TYPES = new Set([
  'ssh-ed25519',
  'ssh-rsa',
  'ecdsa-sha2-nistp256',
  'ecdsa-sha2-nistp384',
  'ecdsa-sha2-nistp521',
  'sk-ssh-ed25519@openssh.com',
  'sk-ecdsa-sha2-nistp256@openssh.com',
]);

const KEY_TYPE_PATTERN =
  'ssh-(?:ed25519|rsa)|ecdsa-sha2-nistp(?:256|384|521)|sk-(?:ssh-ed25519|ecdsa-sha2-nistp256)@openssh\\.com';
const PUBLIC_KEY_RE = new RegExp(`^(${KEY_TYPE_PATTERN})\\s+([A-Za-z0-9+/]+={0,2})(?:\\s+(.*))?$`);

const OPENSSH_BEGIN = '-----BEGIN OPENSSH PRIVATE KEY-----';
const OPENSSH_END = '-----END OPENSSH PRIVATE KEY-----';
const OPENSSH_MAGIC = 'openssh-key-v1\0';
// RFC 8410 Ed25519 PKCS#8 DER 前缀（紧跟 32 字节 seed）
const ED25519_PKCS8_PREFIX = new Uint8Array([
  0x30, 0x2e, 0x02, 0x01, 0x00, 0x30, 0x05, 0x06, 0x03, 0x2b, 0x65, 0x70, 0x04, 0x22, 0x04, 0x20,
]);

const textEncoder = new TextEncoder();
const textDecoder = new TextDecoder();

export interface NormalizedSshKey {
  publicKey: string;
  fingerprint: string;
  comment: string | null;
}

export interface GeneratedSshKeyPair extends NormalizedSshKey {
  privateKey: string;
  filename: string;
}

export interface VerifiedSshPrivateKey extends NormalizedSshKey {
  privateKey: string;
}

function bytesToBase64(bytes: Uint8Array): string {
  let binary = '';
  const chunk = 0x8000;
  for (let i = 0; i < bytes.length; i += chunk) {
    binary += String.fromCharCode(...bytes.subarray(i, i + chunk));
  }
  return btoa(binary);
}

function base64ToBytes(base64: string): Uint8Array {
  const binary = atob(base64);
  const bytes = new Uint8Array(binary.length);
  for (let i = 0; i < binary.length; i += 1) bytes[i] = binary.charCodeAt(i);
  return bytes;
}

function base64UrlToBytes(b64u: string): Uint8Array {
  const std = b64u.replace(/-/g, '+').replace(/_/g, '/');
  const padded = std + '='.repeat((4 - (std.length % 4)) % 4);
  return base64ToBytes(padded);
}

function concatBytes(...parts: Uint8Array[]): Uint8Array {
  const total = parts.reduce((sum, p) => sum + p.length, 0);
  const out = new Uint8Array(total);
  let offset = 0;
  for (const part of parts) {
    out.set(part, offset);
    offset += part.length;
  }
  return out;
}

function u32Bytes(n: number): Uint8Array {
  const out = new Uint8Array(4);
  const u = n >>> 0;
  out[0] = (u >>> 24) & 0xff;
  out[1] = (u >>> 16) & 0xff;
  out[2] = (u >>> 8) & 0xff;
  out[3] = u & 0xff;
  return out;
}

function readU32(bytes: Uint8Array, offset: number): { value: number; next: number } {
  if (offset + 4 > bytes.length) throw new Error('OpenSSH 私钥数据不完整');
  const value =
    ((bytes[offset]! << 24) |
      (bytes[offset + 1]! << 16) |
      (bytes[offset + 2]! << 8) |
      bytes[offset + 3]!) >>>
    0;
  return { value, next: offset + 4 };
}

function sshString(input: Uint8Array | string): Uint8Array {
  const data = typeof input === 'string' ? textEncoder.encode(input) : input;
  return concatBytes(u32Bytes(data.length), data);
}

function readSshString(bytes: Uint8Array, offset: number): { value: Uint8Array; next: number } {
  const len = readU32(bytes, offset);
  if (len.value > bytes.length - len.next) throw new Error('OpenSSH 私钥结构长度非法');
  return {
    value: bytes.subarray(len.next, len.next + len.value),
    next: len.next + len.value,
  };
}

function equalBytes(a: Uint8Array, b: Uint8Array): boolean {
  if (a.length !== b.length) return false;
  for (let i = 0; i < a.length; i += 1) {
    if (a[i] !== b[i]) return false;
  }
  return true;
}

function blobKeyType(bytes: Uint8Array): string | null {
  if (bytes.length < 4) return null;
  const length =
    ((bytes[0]! << 24) | (bytes[1]! << 16) | (bytes[2]! << 8) | bytes[3]!) >>> 0;
  if (length === 0 || length > bytes.length - 4 || length > 128) return null;
  let text = '';
  for (let i = 4; i < 4 + length; i += 1) text += String.fromCharCode(bytes[i]!);
  return /^[\x21-\x7e]+$/.test(text) ? text : null;
}

async function computeFingerprint(blob: Uint8Array): Promise<string> {
  const copy = new Uint8Array(blob.length);
  copy.set(blob);
  const digest = await crypto.subtle.digest('SHA-256', copy);
  return `SHA256:${bytesToBase64(new Uint8Array(digest)).replace(/=+$/, '')}`;
}

export function safeSshKeySlug(name: string): string {
  const slug = name
    .trim()
    .replace(/[^A-Za-z0-9_-]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, 32);
  return slug || 'khc';
}

export function safeSshKeyFilename(name: string): string {
  return `id_ed25519_${safeSshKeySlug(name)}.pem`;
}

/** 校验并规范化公钥，指纹在 Worker 侧计算（与 Agent 侧同算法）。 */
export async function normalizeSshPublicKey(raw: string): Promise<NormalizedSshKey> {
  const match = PUBLIC_KEY_RE.exec(raw.trim());
  if (!match) throw new Error('公钥格式非法（需要 OpenSSH 单行公钥）');
  const type = match[1]!;
  const blob = match[2]!;
  const comment = match[3]?.trim() ? match[3]!.trim() : null;

  let bytes: Uint8Array;
  try {
    bytes = base64ToBytes(blob);
  } catch {
    throw new Error('公钥 Base64 格式非法');
  }
  if (blobKeyType(bytes) !== type) throw new Error('公钥类型与内容不一致');

  const fingerprint = await computeFingerprint(bytes);
  return {
    publicKey: `${type} ${blob}${comment ? ` ${comment}` : ''}`,
    fingerprint,
    comment,
  };
}

/**
 * 使用 WebCrypto 生成标准无密码 OpenSSH Ed25519 密钥对（`ssh-ed25519` + `openssh-key-v1` PEM）。
 */
export async function generateEd25519SshKeyPair(name: string): Promise<GeneratedSshKeyPair> {
  const kp = (await crypto.subtle.generateKey({ name: 'Ed25519' }, true, [
    'sign',
    'verify',
  ])) as CryptoKeyPair;
  const jwk = (await crypto.subtle.exportKey('jwk', kp.privateKey)) as {
    kty?: string;
    crv?: string;
    d?: string;
    x?: string;
  };
  if (jwk.kty !== 'OKP' || jwk.crv !== 'Ed25519' || !jwk.d || !jwk.x) {
    throw new Error('生成 Ed25519 密钥失败');
  }
  const seed = base64UrlToBytes(jwk.d);
  const pub = base64UrlToBytes(jwk.x);
  if (seed.length !== 32 || pub.length !== 32) {
    throw new Error('生成的 Ed25519 密钥长度异常');
  }

  const comment = `khc-${safeSshKeySlug(name)}`;
  const pubBlob = concatBytes(sshString('ssh-ed25519'), sshString(pub));
  const checkInt = crypto.getRandomValues(new Uint32Array(1))[0]!;
  const privBody = concatBytes(
    u32Bytes(checkInt),
    u32Bytes(checkInt),
    sshString('ssh-ed25519'),
    sshString(pub),
    sshString(concatBytes(seed, pub)),
    sshString(comment),
  );
  const padLen = (8 - (privBody.length % 8)) % 8;
  const pad = new Uint8Array(padLen);
  for (let i = 0; i < padLen; i += 1) pad[i] = i + 1;
  const privPadded = concatBytes(privBody, pad);

  const full = concatBytes(
    textEncoder.encode(OPENSSH_MAGIC),
    sshString('none'),
    sshString('none'),
    sshString(new Uint8Array(0)),
    u32Bytes(1),
    sshString(pubBlob),
    sshString(privPadded),
  );
  const b64 = bytesToBase64(full);
  const wrapped = b64.match(/.{1,70}/g)?.join('\n') ?? b64;
  const privateKey = `${OPENSSH_BEGIN}\n${wrapped}\n${OPENSSH_END}\n`;
  const fingerprint = await computeFingerprint(pubBlob);

  return {
    publicKey: `ssh-ed25519 ${bytesToBase64(pubBlob)} ${comment}`,
    privateKey,
    fingerprint,
    comment,
    filename: safeSshKeyFilename(name),
  };
}

function wrapOpenSshPem(rawBytes: Uint8Array): string {
  const b64 = bytesToBase64(rawBytes);
  const wrapped = b64.match(/.{1,70}/g)?.join('\n') ?? b64;
  return `${OPENSSH_BEGIN}\n${wrapped}\n${OPENSSH_END}\n`;
}

async function verifyEd25519Keypair(seed: Uint8Array, pub: Uint8Array): Promise<void> {
  const pkcs8 = concatBytes(ED25519_PKCS8_PREFIX, seed);
  const pubCopy = new Uint8Array(pub.length);
  pubCopy.set(pub);
  const pkcs8Copy = new Uint8Array(pkcs8.length);
  pkcs8Copy.set(pkcs8);
  const privKey = await crypto.subtle.importKey('pkcs8', pkcs8Copy, { name: 'Ed25519' }, false, [
    'sign',
  ]);
  const pubKey = await crypto.subtle.importKey('raw', pubCopy, { name: 'Ed25519' }, false, [
    'verify',
  ]);
  const challenge = crypto.getRandomValues(new Uint8Array(16));
  const sig = await crypto.subtle.sign({ name: 'Ed25519' }, privKey, challenge);
  const valid = await crypto.subtle.verify({ name: 'Ed25519' }, pubKey, sig, challenge);
  if (!valid) throw new Error('Ed25519 公私钥数学校验未通过');
}

/**
 * 解析并校验无密码 OpenSSH 私钥（`openssh-key-v1`）；
 * 可同时校验与输入公钥匹配，绝不在错误信息中回显私钥文本。
 */
export async function parseAndVerifyOpenSshPrivateKey(
  rawPrivateKey: string,
  expectedPublicKey?: string,
): Promise<VerifiedSshPrivateKey> {
  const normalizedInput = rawPrivateKey.replace(/\r\n?/g, '\n').trim();
  const beginIdx = normalizedInput.indexOf(OPENSSH_BEGIN);
  const endIdx = normalizedInput.indexOf(OPENSSH_END);
  if (beginIdx !== 0 || endIdx <= beginIdx) {
    throw new Error('私钥格式非法（仅支持无密码 OpenSSH 私钥）');
  }
  const afterEnd = normalizedInput.slice(endIdx + OPENSSH_END.length).trim();
  if (afterEnd) {
    throw new Error('私钥格式非法（包含多余尾部内容）');
  }
  const innerB64 = normalizedInput
    .slice(OPENSSH_BEGIN.length, endIdx)
    .replace(/\s+/g, '');
  if (!innerB64 || !/^[A-Za-z0-9+/]+={0,2}$/.test(innerB64)) {
    throw new Error('私钥格式非法（Base64 编码错误）');
  }

  let bytes: Uint8Array;
  try {
    bytes = base64ToBytes(innerB64);
  } catch {
    throw new Error('私钥格式非法（无法解码 Base64）');
  }

  const magic = textEncoder.encode(OPENSSH_MAGIC);
  if (bytes.length < magic.length + 16 || !equalBytes(bytes.subarray(0, magic.length), magic)) {
    throw new Error('私钥格式非法（缺少 openssh-key-v1 头）');
  }

  let pos = magic.length;
  const cipher = readSshString(bytes, pos);
  pos = cipher.next;
  const kdf = readSshString(bytes, pos);
  pos = kdf.next;
  const kdfOpts = readSshString(bytes, pos);
  pos = kdfOpts.next;
  const numKeys = readU32(bytes, pos);
  pos = numKeys.next;
  if (numKeys.value !== 1) {
    throw new Error('私钥必须且只能包含 1 把密钥');
  }

  const cipherName = textDecoder.decode(cipher.value);
  const kdfName = textDecoder.decode(kdf.value);
  if (cipherName !== 'none' || kdfName !== 'none') {
    throw new Error('暂不支持带口令保护的 OpenSSH 私钥，请先移除口令或使用面板生成');
  }

  const pubBlobRes = readSshString(bytes, pos);
  pos = pubBlobRes.next;
  const privBlobRes = readSshString(bytes, pos);
  const pubBlob = pubBlobRes.value;
  const privBlob = privBlobRes.value;

  const keyType = blobKeyType(pubBlob);
  if (!keyType || !ALLOWED_KEY_TYPES.has(keyType)) {
    throw new Error('不支持的 OpenSSH 私钥类型');
  }

  // 解析未加密私钥段：check1 + check2 + innerKeyType + 密钥参数 + comment + padding
  const c1 = readU32(privBlob, 0);
  const c2 = readU32(privBlob, c1.next);
  if (c1.value !== c2.value) {
    throw new Error('OpenSSH 私钥校验字不匹配');
  }
  let privPos = c2.next;
  const innerTypeRes = readSshString(privBlob, privPos);
  privPos = innerTypeRes.next;
  const innerType = textDecoder.decode(innerTypeRes.value);
  if (innerType !== keyType) {
    throw new Error('OpenSSH 私钥内部密钥类型与公钥段不一致');
  }

  let extractedComment: string | null = null;
  if (keyType === 'ssh-ed25519') {
    const outerPub = readSshString(pubBlob, readSshString(pubBlob, 0).next).value;
    const innerPubRes = readSshString(privBlob, privPos);
    privPos = innerPubRes.next;
    const seedPubRes = readSshString(privBlob, privPos);
    privPos = seedPubRes.next;
    const commentRes = readSshString(privBlob, privPos);
    privPos = commentRes.next;
    if (
      outerPub.length !== 32 ||
      innerPubRes.value.length !== 32 ||
      seedPubRes.value.length !== 64 ||
      !equalBytes(outerPub, innerPubRes.value) ||
      !equalBytes(outerPub, seedPubRes.value.subarray(32, 64))
    ) {
      throw new Error('Ed25519 私钥与公钥数据不一致');
    }
    await verifyEd25519Keypair(seedPubRes.value.subarray(0, 32), outerPub);
    extractedComment = textDecoder.decode(commentRes.value).trim() || null;
  } else if (keyType === 'ssh-rsa') {
    for (let i = 0; i < 6; i += 1) {
      const part = readSshString(privBlob, privPos);
      privPos = part.next;
    }
    const commentRes = readSshString(privBlob, privPos);
    privPos = commentRes.next;
    extractedComment = textDecoder.decode(commentRes.value).trim() || null;
  } else if (keyType.startsWith('ecdsa-sha2-')) {
    for (let i = 0; i < 3; i += 1) {
      const part = readSshString(privBlob, privPos);
      privPos = part.next;
    }
    const commentRes = readSshString(privBlob, privPos);
    privPos = commentRes.next;
    extractedComment = textDecoder.decode(commentRes.value).trim() || null;
  }

  // 验证剩余字节仅是 1..padLen 规范对齐填充（若有）
  const rem = privBlob.length - privPos;
  for (let i = 0; i < rem; i += 1) {
    if (privBlob[privPos + i] !== i + 1) {
      throw new Error('OpenSSH 私钥填充校验失败');
    }
  }

  const fingerprint = await computeFingerprint(pubBlob);
  const pubB64 = bytesToBase64(pubBlob);
  let finalPublicKey = `${keyType} ${pubB64}${extractedComment ? ` ${extractedComment}` : ''}`;
  let finalComment = extractedComment;

  if (expectedPublicKey?.trim()) {
    const normalizedPub = await normalizeSshPublicKey(expectedPublicKey);
    if (normalizedPub.fingerprint !== fingerprint) {
      throw new Error('公钥与私钥不匹配');
    }
    finalPublicKey = normalizedPub.publicKey;
    finalComment = normalizedPub.comment ?? extractedComment;
  }

  return {
    publicKey: finalPublicKey,
    fingerprint,
    comment: finalComment,
    privateKey: wrapOpenSshPem(bytes),
  };
}
