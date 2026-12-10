import type { AppDeps } from '../types';
import { badRequest } from './errors';

function collectSecretRefs(
  value: unknown,
  certIds: Set<string>,
  dnsCredKeys: Set<string>,
): void {
  if (Array.isArray(value)) {
    for (const item of value) collectSecretRefs(item, certIds, dnsCredKeys);
    return;
  }
  if (value && typeof value === 'object') {
    const record = value as Record<string, unknown>;
    if (typeof record.$cert === 'string') {
      certIds.add(record.$cert);
      return;
    }
    if (typeof record.$dnsCred === 'string') {
      if (!record.$dnsCred.startsWith('dns.')) {
        throw badRequest('DNS 凭据引用必须以 dns. 前缀开头', { setting: record.$dnsCred });
      }
      dnsCredKeys.add(record.$dnsCred);
      return;
    }
    for (const item of Object.values(record)) {
      collectSecretRefs(item, certIds, dnsCredKeys);
    }
  }
}

function substituteSecretRefs(
  value: unknown,
  certMap: Map<string, { domains: string[]; certPem: string; keyPem: string }>,
  credMap: Map<string, unknown>,
): unknown {
  if (Array.isArray(value)) {
    return value.map((item) => substituteSecretRefs(item, certMap, credMap));
  }
  if (value && typeof value === 'object') {
    const record = value as Record<string, unknown>;
    if (typeof record.$cert === 'string') {
      const material = certMap.get(record.$cert);
      if (!material) throw badRequest('引用的证书不存在', { cert: record.$cert });
      return material;
    }
    if (typeof record.$dnsCred === 'string') {
      if (!credMap.has(record.$dnsCred)) {
        throw badRequest('引用的凭据不存在', { setting: record.$dnsCred });
      }
      return credMap.get(record.$dnsCred);
    }
    const resolved: Record<string, unknown> = {};
    for (const [key, item] of Object.entries(record)) {
      resolved[key] = substituteSecretRefs(item, certMap, credMap);
    }
    return resolved;
  }
  return value;
}

/**
 * 配置/参数中的密钥引用（对适配器透明）：
 *   { "$cert": "cert_xxx" }   -> { domains, certPem, keyPem }
 *   { "$dnsCred": "dns.cf" }  -> 解密后的凭据对象
 * 先去重收集全部引用并并发查询一次，消除多站点引用同一证书时的 N+1 串行解密（#227）；缺失时 400。
 */
export async function resolveSecretRefs(deps: AppDeps, value: unknown): Promise<unknown> {
  const certIds = new Set<string>();
  const dnsCredKeys = new Set<string>();
  collectSecretRefs(value, certIds, dnsCredKeys);
  if (certIds.size === 0 && dnsCredKeys.size === 0) return value;

  const certMap = new Map<string, { domains: string[]; certPem: string; keyPem: string }>();
  const credMap = new Map<string, unknown>();

  await Promise.all([
    ...[...certIds].map(async (id) => {
      const material = await deps.certs.material(id);
      if (!material) throw badRequest('引用的证书不存在', { cert: id });
      certMap.set(id, {
        domains: material.domains,
        certPem: material.certPem,
        keyPem: material.keyPem,
      });
    }),
    ...[...dnsCredKeys].map(async (key) => {
      const credential = await deps.settings.getValue(key);
      if (credential === null) throw badRequest('引用的凭据不存在', { setting: key });
      credMap.set(key, credential);
    }),
  ]);

  return substituteSecretRefs(value, certMap, credMap);
}
