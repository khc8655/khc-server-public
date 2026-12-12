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
 * 先去重收集全部引用并通过单次 IN 查询批量取回（#227/#233）；缺失时 400。
 */
export async function resolveSecretRefs(deps: AppDeps, value: unknown): Promise<unknown> {
  const certIds = new Set<string>();
  const dnsCredKeys = new Set<string>();
  collectSecretRefs(value, certIds, dnsCredKeys);
  if (certIds.size === 0 && dnsCredKeys.size === 0) return value;

  const certMap = new Map<string, { domains: string[]; certPem: string; keyPem: string }>();
  const credMap = new Map<string, unknown>();

  const certList = [...certIds];
  const credList = [...dnsCredKeys];

  const loadCerts = async (): Promise<void> => {
    if (certList.length === 0) return;
    if (deps.certs.materialsByIds) {
      const fetched = await deps.certs.materialsByIds(certList);
      for (const id of certList) {
        const material = fetched.get(id);
        if (!material) throw badRequest('引用的证书不存在', { cert: id });
        certMap.set(id, {
          domains: material.domains,
          certPem: material.certPem,
          keyPem: material.keyPem,
        });
      }
      return;
    }
    await Promise.all(
      certList.map(async (id) => {
        const material = await deps.certs.material(id);
        if (!material) throw badRequest('引用的证书不存在', { cert: id });
        certMap.set(id, {
          domains: material.domains,
          certPem: material.certPem,
          keyPem: material.keyPem,
        });
      }),
    );
  };

  const loadCreds = async (): Promise<void> => {
    if (credList.length === 0) return;
    if (deps.settings.getValues) {
      const fetched = await deps.settings.getValues(credList);
      for (const key of credList) {
        if (!fetched.has(key) || fetched.get(key) === null) {
          throw badRequest('引用的凭据不存在', { setting: key });
        }
        credMap.set(key, fetched.get(key));
      }
      return;
    }
    await Promise.all(
      credList.map(async (key) => {
        const credential = await deps.settings.getValue(key);
        if (credential === null) throw badRequest('引用的凭据不存在', { setting: key });
        credMap.set(key, credential);
      }),
    );
  };

  await Promise.all([loadCerts(), loadCreds()]);
  return substituteSecretRefs(value, certMap, credMap);
}

/** 合并两份对象（如 params 与 config）的密钥引用，在一轮 IN 查询内统一解析（#233 O6）。 */
export async function resolveSecretRefsPair(
  deps: AppDeps,
  first: unknown,
  second: unknown,
): Promise<[unknown, unknown]> {
  const [resolvedFirst, resolvedSecond] = (await resolveSecretRefs(deps, [first, second])) as [
    unknown,
    unknown,
  ];
  return [resolvedFirst, resolvedSecond];
}
