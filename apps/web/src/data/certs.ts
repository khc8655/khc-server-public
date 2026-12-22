/** 全局证书库 API + certificates 适配器动作（签发/导入/解析）。 */
import { queryOptions } from '@tanstack/react-query';
import {
  agentEnvelopeSchema,
  certificateBindResponseSchema,
  certificateListResponseSchema,
  certificateMaterialResponseSchema,
  certificateResponseSchema,
  certificateSyncResponseSchema,
  certificateUsagesResponseSchema,
  expiringCertsResponseSchema,
  issueCfDnsCertificateRequestSchema,
  patchCertificateRequestSchema,
  type AgentEnvelope,
  type Certificate,
  type CertificateBindResponse,
  type CertificateMaterialResponse,
  type CertificateSyncTargetResult,
  type CertificateUsageItem,
  type CreateCertificateRequest,
  type ExpiringCertSummary,
  type IssueCfDnsCertificateRequest,
  type TaskResponse,
  type UpdateCertificateRequest,
} from '@khc/contracts';
import { apiRequest } from './client';
import { fetchTask } from './apps';
import { toErrorText } from '../i18n/errors';
import { zh } from '../i18n/zh';

export interface CertActionEnvelope extends AgentEnvelope {
  result?:
    | (NonNullable<AgentEnvelope['result']> & {
        certPem?: unknown;
        keyPem?: unknown;
        notAfter?: unknown;
        issuer?: unknown;
        domains?: unknown;
      })
    | undefined;
  /** 兼容 Agent 顶层字段 */
  certPem?: unknown;
  keyPem?: unknown;
  notAfter?: unknown;
  issuer?: unknown;
  domains?: unknown;
}

export interface CertificateMaterial {
  certPem: string;
  keyPem: string;
  notAfter: number | null;
  domains: string[];
  issuer: string | null;
}

function asString(value: unknown): string {
  return typeof value === 'string' ? value : '';
}

function asNumber(value: unknown): number | null {
  return typeof value === 'number' && Number.isFinite(value) ? value : null;
}

/** Agent 返回的 notAfter 可能是 ISO8601 字符串（openssl），统一转成 Unix 秒。 */
function asEpochSeconds(value: unknown): number | null {
  if (typeof value === 'number' && Number.isFinite(value)) return Math.floor(value);
  if (typeof value === 'string' && value.trim()) {
    const parsed = Date.parse(value);
    if (Number.isFinite(parsed)) return Math.floor(parsed / 1000);
  }
  return null;
}

function asStringList(value: unknown): string[] {
  return Array.isArray(value) ? value.filter((item): item is string => typeof item === 'string') : [];
}

export function extractCertificateResult(
  envelope: CertActionEnvelope,
): CertificateMaterial | null {
  const result = envelope.result;
  const certPem =
    asString(result?.certPem) || asString(envelope.certPem) || asString(result?.cards?.[0]?.value);
  const keyPem = asString(result?.keyPem) || asString(envelope.keyPem);
  if (!certPem || !keyPem) return null;
  const domains =
    asStringList(result?.domains).length > 0
      ? asStringList(result?.domains)
      : asStringList(envelope.domains);
  return {
    certPem,
    keyPem,
    notAfter: asEpochSeconds(result?.notAfter) ?? asEpochSeconds(envelope.notAfter),
    issuer: asString(result?.issuer) || asString(envelope.issuer) || null,
    domains,
  };
}

/** 任务（ACME）结果里取证书材料：兼容 result 直接字段 / 嵌套 result / cards。 */
export function extractTaskCertificateResult(task: TaskResponse['task']): CertificateMaterial | null {
  const record = task.result;
  if (!record) return null;
  const nested =
    record.result !== null && typeof record.result === 'object' && !Array.isArray(record.result)
      ? (record.result as Record<string, unknown>)
      : record;
  const certPem = asString(nested.certPem) || asString(record.certPem);
  const keyPem = asString(nested.keyPem) || asString(record.keyPem);
  if (!certPem || !keyPem) return null;
  return {
    certPem,
    keyPem,
    notAfter: asEpochSeconds(nested.notAfter) ?? asEpochSeconds(record.notAfter),
    issuer: asString(nested.issuer) || asString(record.issuer) || null,
    domains: asStringList(nested.domains).length
      ? asStringList(nested.domains)
      : asStringList(record.domains),
  };
}

export interface InspectResult {
  notAfter: number | null;
  domains: string[];
}

export function extractInspectResult(envelope: CertActionEnvelope): InspectResult | null {
  const result = envelope.result;
  const notAfter = asEpochSeconds(result?.notAfter) ?? asEpochSeconds(envelope.notAfter);
  const domains = asStringList(result?.domains).length
    ? asStringList(result?.domains)
    : asStringList(envelope.domains);
  if (notAfter === null && domains.length === 0) return null;
  return { notAfter, domains };
}

export function certCoversDomain(domains: readonly string[], target: string): boolean {
  const host = target.trim().toLowerCase().replace(/\.$/, '');
  if (!host) return false;
  return domains.some((raw) => {
    const pattern = raw.trim().toLowerCase().replace(/\.$/, '');
    if (!pattern) return false;
    if (pattern === host) return true;
    if (!pattern.startsWith('*.')) return false;
    const base = pattern.slice(2);
    if (!base || !host.endsWith(`.${base}`)) return false;
    const prefix = host.slice(0, host.length - base.length - 1);
    return prefix.length > 0 && !prefix.includes('.');
  });
}

export interface CertMatchCandidate {
  id: string;
  domains: readonly string[];
  notAfter: number | null;
  createdAt?: number;
}

export function isCertExpired(
  cert: CertMatchCandidate,
  nowSec = Math.floor(Date.now() / 1000),
): boolean {
  return typeof cert.notAfter === 'number' && Number.isFinite(cert.notAfter) && cert.notAfter <= nowSec;
}

function hasExactDomain(cert: CertMatchCandidate, host: string): boolean {
  return cert.domains.some((raw) => raw.trim().toLowerCase().replace(/\.$/, '') === host);
}

/** 找出覆盖目标域名的证书并按「未过期 > 精确域名 > 最新到期时间」排序。 */
export function matchingCertsForDomain<T extends CertMatchCandidate>(
  certs: readonly T[],
  domain: string,
  nowSec = Math.floor(Date.now() / 1000),
): T[] {
  const host = domain.trim().toLowerCase().replace(/\.$/, '');
  if (!host) return [];
  return certs
    .filter((cert) => certCoversDomain(cert.domains, host))
    .sort((a, b) => {
      const aExp = isCertExpired(a, nowSec) ? 1 : 0;
      const bExp = isCertExpired(b, nowSec) ? 1 : 0;
      if (aExp !== bExp) return aExp - bExp;
      const aExact = hasExactDomain(a, host) ? 0 : 1;
      const bExact = hasExactDomain(b, host) ? 0 : 1;
      if (aExact !== bExact) return aExact - bExact;
      const aAfter = a.notAfter ?? Number.MAX_SAFE_INTEGER;
      const bAfter = b.notAfter ?? Number.MAX_SAFE_INTEGER;
      if (aAfter !== bAfter) return bAfter - aAfter;
      return (b.createdAt ?? 0) - (a.createdAt ?? 0);
    });
}

export function findCoveringCert<T extends CertMatchCandidate>(
  certs: readonly T[],
  domain: string,
  nowSec = Math.floor(Date.now() / 1000),
): T | null {
  const list = matchingCertsForDomain(certs, domain, nowSec);
  const valid = list.find((cert) => !isCertExpired(cert, nowSec));
  return valid ?? null;
}

export function pickPreferredCertId(
  certs: readonly CertMatchCandidate[],
  domain: string,
  preferredCertId?: string | null,
  nowSec = Math.floor(Date.now() / 1000),
): string {
  const host = domain.trim().toLowerCase().replace(/\.$/, '');
  if (!host) return '';
  if (preferredCertId) {
    const preferred = certs.find((cert) => cert.id === preferredCertId);
    if (preferred && certCoversDomain(preferred.domains, host) && !isCertExpired(preferred, nowSec)) {
      return preferred.id;
    }
  }
  return findCoveringCert(certs, host, nowSec)?.id ?? '';
}

export async function fetchCertificates(): Promise<Certificate[]> {
  const body = await apiRequest('/api/v1/certs');
  return certificateListResponseSchema.parse(body).certificates;
}

export async function fetchExpiringCerts(): Promise<ExpiringCertSummary[]> {
  const body = await apiRequest('/api/v1/certs/expiring');
  return expiringCertsResponseSchema.parse(body).expiringCerts;
}

export async function createCertificate(input: CreateCertificateRequest): Promise<Certificate> {
  const body = await apiRequest('/api/v1/certs', {
    method: 'POST',
    body: JSON.stringify(input),
  });
  return certificateResponseSchema.parse(body).certificate;
}

/** 控制面直连 Cloudflare DNS-01 签发全局证书（无需节点安装 acme.sh）。 */
export async function issueCfDnsCertificate(
  input: IssueCfDnsCertificateRequest,
): Promise<Certificate> {
  const payload = issueCfDnsCertificateRequestSchema.parse(input);
  const body = await apiRequest('/api/v1/certs/issue-dns01', {
    method: 'POST',
    body: JSON.stringify(payload),
  });
  return certificateResponseSchema.parse(body).certificate;
}

/** 控制面一键续期 Cloudflare DNS-01 证书（若启用 autoSync 会返回 syncResults）。 */
export async function renewCertificate(
  id: string,
  options?: { auto?: boolean },
): Promise<{
  certificate: Certificate;
  syncResults?: CertificateSyncTargetResult[];
  syncTargets?: CertificateUsageItem[];
}> {
  const body = await apiRequest(`/api/v1/certs/${encodeURIComponent(id)}/renew`, {
    method: 'POST',
    body: JSON.stringify(options?.auto ? { auto: true } : {}),
  });
  return certificateResponseSchema.parse(body);
}

/** 切换证书续期后自动同步开关。 */
export async function patchCertificateAutoSync(
  id: string,
  autoSync: boolean,
): Promise<Certificate> {
  const payload = patchCertificateRequestSchema.parse({ autoSync });
  const body = await apiRequest(`/api/v1/certs/${encodeURIComponent(id)}`, {
    method: 'PATCH',
    body: JSON.stringify(payload),
  });
  return certificateResponseSchema.parse(body).certificate;
}

/** 查询引用此证书的关联节点与应用。 */
export async function fetchCertificateUsages(id: string): Promise<CertificateUsageItem[]> {
  const body = await apiRequest(`/api/v1/certs/${encodeURIComponent(id)}/usages`);
  return certificateUsagesResponseSchema.parse(body).usages;
}

/** 手动或按目标节点依次推送证书到关联在线节点并重载引用应用。 */
export async function syncCertificate(
  id: string,
  nodeId?: string,
): Promise<CertificateSyncTargetResult[]> {
  const body = await apiRequest(`/api/v1/certs/${encodeURIComponent(id)}/sync`, {
    method: 'POST',
    body: JSON.stringify(nodeId ? { nodeId } : {}),
  });
  return certificateSyncResponseSchema.parse(body).results;
}

/**
 * 续期/更新证书后按目标节点逐台触发 /sync，避免单次请求内扇出多节点触发 Worker 子请求上限。
 */
export async function syncCertificateTargets(
  id: string,
  targets: CertificateUsageItem[],
): Promise<CertificateSyncTargetResult[]> {
  const results: CertificateSyncTargetResult[] = [];
  for (const target of targets) {
    try {
      const nodeResults = await syncCertificate(id, target.nodeId);
      results.push(...nodeResults);
    } catch (error) {
      results.push({
        nodeId: target.nodeId,
        nodeName: target.nodeName,
        status: 'error',
        appliedApps: [],
        tlsBound: false,
        error: toErrorText(error, zh.certs.actionFailed),
      });
    }
  }
  return results;
}

export async function deleteCertificate(id: string): Promise<void> {
  await apiRequest(`/api/v1/certs/${encodeURIComponent(id)}`, { method: 'DELETE' });
}

/** 续期成功后替换同一条证书记录（材料 + 到期时间）。 */
export async function updateCertificate(
  id: string,
  input: UpdateCertificateRequest,
): Promise<{
  certificate: Certificate;
  syncTargets?: CertificateUsageItem[];
}> {
  const body = await apiRequest(`/api/v1/certs/${encodeURIComponent(id)}`, {
    method: 'PUT',
    body: JSON.stringify(input),
  });
  return certificateResponseSchema.parse(body);
}

/** 把证书安装到节点 Agent 的 TLS 目录并热重载（控制通道 HTTPS）。 */
export async function bindCertificate(
  id: string,
  nodeId: string,
): Promise<CertificateBindResponse> {
  const body = await apiRequest(`/api/v1/certs/${encodeURIComponent(id)}/bind`, {
    method: 'POST',
    body: JSON.stringify({ nodeId }),
  });
  return certificateBindResponseSchema.parse(body);
}

export async function fetchCertificateMaterial(id: string): Promise<CertificateMaterialResponse> {
  const body = await apiRequest(`/api/v1/certs/${encodeURIComponent(id)}/material`);
  return certificateMaterialResponseSchema.parse(body);
}

export const certificatesQueryOptions = () =>
  queryOptions({
    queryKey: ['certs'],
    queryFn: fetchCertificates,
    staleTime: 2 * 60_000,
  });

export const expiringCertsQueryOptions = () =>
  queryOptions({
    queryKey: ['certs', 'expiring'],
    queryFn: fetchExpiringCerts,
    staleTime: 2 * 60_000,
  });

export async function runCertificateAction(
  hubId: string,
  action: 'issue_selfsigned' | 'issue_acme' | 'inspect',
  params: Record<string, unknown>,
): Promise<CertActionEnvelope> {
  const body = await apiRequest(
    `/api/v1/nodes/${encodeURIComponent(hubId)}/apps/certificates/${action}`,
    { method: 'POST', body: JSON.stringify({ params }) },
  );
  return agentEnvelopeSchema.parse(body) as CertActionEnvelope;
}

export async function fetchCertificateTask(
  hubId: string,
  taskId: string,
): Promise<TaskResponse> {
  return fetchTask(hubId, taskId);
}
