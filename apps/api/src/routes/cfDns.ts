import { Hono } from 'hono';
import {
  cfDnsAccountCreateRequestSchema,
  cfDnsAccountResponseSchema,
  cfDnsAccountUpdateRequestSchema,
  cfDnsAccountsResponseSchema,
  cfDnsRecordCreateForZoneRequestSchema,
  cfDnsRecordCreateRequestSchema,
  cfDnsRecordDeleteResponseSchema,
  cfDnsRecordItemResponseSchema,
  cfDnsRecordResponseSchema,
  cfDnsRecordUpdateRequestSchema,
  cfDnsResolveCheckRequestSchema,
  cfDnsResolveCheckResponseSchema,
  cfDnsZoneListResponseSchema,
  cfDnsZoneRecordsResponseSchema,
  okResponseSchema,
  type CfDnsAccount,
  type CfDnsZoneOption,
  type CfDnsZoneRef,
} from '@khc/contracts';
import type { AppBindings, AppDeps, Env } from '../types';
import { AppError, badRequest, misconfigured, notFound } from '../lib/errors';
import { decryptSecret } from '../lib/crypto';
import { parseJsonBody } from '../lib/validate';
import { requireAuth } from '../middleware/auth';
import { forgetNode, requireNode } from './helpers';
import { newId, nowSec } from '../lib/ids';
import { resolveDnsName } from '../lib/doh';
import { probeTunnelAccess } from '../lib/cf-tunnel';
import {
  KHC_RECORD_COMMENT,
  createRecord,
  defaultCfFetch,
  deleteRecord,
  findZone,
  listDnsRecords,
  listZones,
  updateRecord,
  type CfFetch,
} from '../lib/cf-dns';

/**
 * Cloudflare DNS 集成：
 * - 多账号配置存 settings（key=cf_dns_accounts，D1SettingsRepo 整行以 AES-GCM + AAD 加密存储）；
 *   每条 = 名称 + Token + 该 Token 可见的 Zone 列表，主人勾选启用哪些 Zone。
 * - 加节点后代建 A/AAAA 记录（comment 标记面板托管），域名写回 nodes.domain；
 * - 删节点时联动删除（错误清单回显，不阻断节点删除本身）。
 */

const CF_DNS_ACCOUNTS_KEY = 'cf_dns_accounts';
const nodeKey = (nodeId: string) => `cf_dns_node_${nodeId}`;

const IPV4_RE = /^(\d{1,3}\.){3}\d{1,3}$/;
const IPV6_RE = /^\[?[0-9a-f:]+\]?$/i;

/** D1SettingsRepo.put 已以 AES-GCM + AAD 加密整个 JSON；读路径兼容历史内层 encToken 行。 */
interface StoredAccount {
  id: string;
  name: string;
  accountName?: string | null;
  token?: string;
  encToken?: string;
  enabled: boolean;
  zones: CfDnsZoneRef[];
  enabledZoneIds: string[];
  /** 探测到具备隧道权限的 Cloudflare 账号 ID（ADR-0026）；旧行缺省视为无 */
  tunnelAccountIds?: string[];
}

interface StoredAccounts {
  accounts: StoredAccount[];
}

export interface CfAccountRuntime {
  id: string;
  name: string;
  accountName: string | null;
  token: string;
  enabled: boolean;
  zones: CfDnsZoneRef[];
  enabledZoneIds: string[];
  tunnelAccountIds: string[];
}

type AccountRuntime = CfAccountRuntime;

interface ManagedRecord {
  id: string;
  type: 'A' | 'AAAA';
  name: string;
  content: string;
  accountId?: string;
  zoneId?: string;
}

interface ManagedRecords {
  records: ManagedRecord[];
}

/** 读取多账号配置（兼容历史内层 encToken 密文行，读路径永不回显明文）。 */
export async function loadCfAccounts(deps: AppDeps, env: Env): Promise<AccountRuntime[]> {
  if (!env.MASTER_ENC_KEY) throw misconfigured('MASTER_ENC_KEY 未配置');
  const file = (await deps.settings.getValue(CF_DNS_ACCOUNTS_KEY)) as StoredAccounts | null;
  if (!file || !Array.isArray(file.accounts) || file.accounts.length === 0) return [];
  const result: AccountRuntime[] = [];
  for (const account of file.accounts) {
    if (!account) continue;
    let token: string | null = null;
    if (typeof account.token === 'string' && account.token.length > 0) {
      token = account.token;
    } else if (typeof account.encToken === 'string' && account.encToken.length > 0) {
      token = await decryptSecret(env.MASTER_ENC_KEY, account.encToken, {
        previousKey: env.MASTER_ENC_KEY_PREVIOUS,
        aad: `cf_dns.token|${account.id}`,
      });
    }
    if (!token) continue;
    result.push({
      id: account.id,
      name: account.name,
      accountName: account.accountName ?? null,
      token,
      enabled: !!account.enabled,
      zones: Array.isArray(account.zones) ? account.zones : [],
      enabledZoneIds: Array.isArray(account.enabledZoneIds)
        ? account.enabledZoneIds
        : (account.zones ?? []).map((zone) => zone.id),
      tunnelAccountIds: Array.isArray(account.tunnelAccountIds) ? account.tunnelAccountIds : [],
    });
  }
  return result;
}

/** 该凭据能否在指定 Zone 所属账号下建隧道（需刷新凭据后才有 cfAccountId）。 */
export function canProvisionTunnelInZone(account: CfAccountRuntime, zone: CfDnsZoneRef): boolean {
  return Boolean(zone.cfAccountId && account.tunnelAccountIds.includes(zone.cfAccountId));
}

/**
 * 对 Token 可见的每个 Cloudflare 账号探测隧道读权限（通常只有 1 个账号，1 个子请求）。
 * 网络等临时错误记为无权限，不阻断凭据保存；主人可稍后「重新拉取 Zone」重新探测。
 */
async function probeTunnelAccounts(
  fetcher_: CfFetch,
  token: string,
  zones: CfDnsZoneRef[],
): Promise<string[]> {
  const accountIds = [...new Set(zones.map((zone) => zone.cfAccountId).filter((id): id is string => !!id))];
  const capable: string[] = [];
  for (const accountId of accountIds) {
    try {
      if (await probeTunnelAccess(fetcher_, token, accountId)) capable.push(accountId);
    } catch {
      // 临时故障不记为有权限
    }
  }
  return capable;
}

function zoneRefs(listed: Array<{ id: string; name: string; accountId?: string }>): CfDnsZoneRef[] {
  return listed.map((zone) => ({
    id: zone.id,
    name: zone.name,
    ...(zone.accountId ? { cfAccountId: zone.accountId } : {}),
  }));
}

const loadAccounts = loadCfAccounts;

async function persistAccounts(deps: AppDeps, env: Env, accounts: AccountRuntime[]): Promise<void> {
  if (!env.MASTER_ENC_KEY) throw misconfigured('MASTER_ENC_KEY 未配置');
  // settings.value_enc 在 D1SettingsRepo.put 已作 AES-GCM + AAD 加密，不再双层加密 token。
  const stored: StoredAccount[] = accounts.map((account) => ({
    id: account.id,
    name: account.name,
    accountName: account.accountName,
    token: account.token,
    enabled: account.enabled,
    zones: account.zones,
    enabledZoneIds: account.enabledZoneIds,
    tunnelAccountIds: account.tunnelAccountIds,
  }));
  await deps.settings.put(CF_DNS_ACCOUNTS_KEY, { accounts: stored });
}

function sanitize(account: AccountRuntime): CfDnsAccount {
  return {
    id: account.id,
    name: account.name,
    accountName: account.accountName,
    hasToken: !!account.token,
    enabled: account.enabled,
    tunnelCapable: account.tunnelAccountIds.length > 0,
    zones: account.zones,
    enabledZoneIds: account.enabledZoneIds,
  };
}

async function loadManaged(deps: AppDeps, nodeId: string): Promise<ManagedRecords | null> {
  const value = (await deps.settings.getValue(nodeKey(nodeId))) as ManagedRecords | null;
  return value && Array.isArray(value.records) ? value : null;
}

function fetcher(deps: AppDeps): CfFetch {
  return deps.cfFetch ?? defaultCfFetch;
}

/** endpoint（https://host:port）→ { host, recordType, content }；仅支持 IP 形式。 */
function ipFromEndpoint(endpoint: string): { type: 'A' | 'AAAA'; content: string } {
  let host: string;
  try {
    host = new URL(endpoint).hostname;
  } catch {
    throw badRequest('节点 endpoint 不是合法 URL', { endpoint: '格式错误' });
  }
  if (host.startsWith('[') && host.endsWith(']')) host = host.slice(1, -1);
  if (IPV4_RE.test(host)) return { type: 'A', content: host };
  if (IPV6_RE.test(host) && host.includes(':')) return { type: 'AAAA', content: host };
  throw badRequest(
    '节点 endpoint 是域名，无法推断记录值；请使用 IP 形式的 endpoint 或在 Cloudflare 手工建记录',
    { endpoint: '需要 IP' },
  );
}

/**
 * 未显式选择 Zone 时的默认解析（多凭据模型）：
 * - 恰好一个「已启用账号 + 已启用 Zone」→ 自动使用；
 * - 0 个 → 未启用；
 * - 多个 → 必须显式选择，避免把记录建到错误 Zone。
 * 旧单 Zone 配置由 loadAccounts 投影为 id='legacy' 的账号参与同一套判断。
 */
async function resolveDefaultZoneSelection(
  deps: AppDeps,
  env: Env,
): Promise<
  | { ok: true; account: AccountRuntime; zone: CfDnsZoneRef }
  | { ok: false; reason: 'disabled' | 'ambiguous'; zoneNames: string[] }
> {
  const accounts = await loadAccounts(deps, env);
  const candidates: { account: AccountRuntime; zone: CfDnsZoneRef }[] = [];
  for (const account of accounts) {
    if (!account.enabled) continue;
    for (const zone of account.zones) {
      if (zone.id && !account.enabledZoneIds.includes(zone.id)) continue;
      candidates.push({ account, zone });
    }
  }
  if (candidates.length === 0) return { ok: false, reason: 'disabled', zoneNames: [] };
  if (candidates.length > 1) {
    return {
      ok: false,
      reason: 'ambiguous',
      zoneNames: candidates.map((item) => item.zone.name),
    };
  }
  const only = candidates[0]!;
  let zone = only.zone;
  if (!zone.id) {
    const resolved = await findZone(fetcher(deps), only.account.token, zone.name);
    zone = { id: resolved.id, name: zone.name };
  }
  return { ok: true, account: only.account, zone };
}

/** 把「所选 Zone + 子域名」解析到具体账号/Zone；旧单 Zone 配置也能命中。 */
async function resolveZoneSelection(
  deps: AppDeps,
  env: Env,
  zoneId: string,
): Promise<{ account: AccountRuntime; zone: CfDnsZoneRef } | null> {
  const accounts = await loadAccounts(deps, env);
  const fetcher_ = fetcher(deps);
  for (const account of accounts) {
    if (!account.enabled) continue;
    for (const zone of account.zones) {
      // 旧单 Zone 配置没有缓存 id，勾选状态按「空 id」表达
      if (zone.id && !account.enabledZoneIds.includes(zone.id)) continue;
      if (zone.id === zoneId) return { account, zone };
      if (!zone.id) {
        // 旧配置只有 Zone 名：解析一次拿 id
        try {
          const resolved = await findZone(fetcher_, account.token, zone.name);
          if (resolved.id === zoneId) return { account, zone: { id: zoneId, name: zone.name } };
        } catch {
          // 解析失败则继续尝试下一条账号
        }
      }
    }
  }
  return null;
}

export function cfDnsRoutes(deps: AppDeps): Hono<AppBindings> {
  const router = new Hono<AppBindings>();
  router.use('/cf-dns', requireAuth);
  router.use('/cf-dns/*', requireAuth);

  // 多凭据：列表（Token 只回 hasToken 语义，绝不回显）
  router.get('/cf-dns/accounts', async (c) => {
    const accounts = await loadAccounts(deps, c.env);
    return c.json(cfDnsAccountsResponseSchema.parse({ accounts: accounts.map(sanitize) }));
  });

  // 多凭据：新增（验证 Token 并拉取全部 Zone；默认全部勾选）
  router.post('/cf-dns/accounts', async (c) => {
    const body = await parseJsonBody(c, cfDnsAccountCreateRequestSchema);
    const fetcher_ = fetcher(deps);
    let listed;
    try {
      listed = await listZones(fetcher_, body.token);
    } catch (error) {
      throw new AppError(400, 'cf_dns_token_invalid', error instanceof Error ? error.message : 'Token 校验失败');
    }
    if (listed.length === 0) {
      throw new AppError(400, 'cf_dns_no_zones', '该 Token 下没有可用 Zone（需要 Zone:Read 权限）');
    }
    const zones: CfDnsZoneRef[] = zoneRefs(listed);
    const tunnelAccountIds = await probeTunnelAccounts(fetcher_, body.token, zones);
    const accounts = await loadAccounts(deps, c.env);
    const account: AccountRuntime = {
      id: newId('cf'),
      name: body.name,
      accountName: listed.find((zone) => zone.accountName)?.accountName ?? null,
      token: body.token,
      enabled: true,
      zones,
      enabledZoneIds: zones.map((zone) => zone.id),
      tunnelAccountIds,
    };
    const next = [...accounts, account];
    await persistAccounts(deps, c.env, next);
    await deps.audit.log({
      actor: c.get('user').name,
      action: 'cfDns.account.create',
      detail: {
        accountId: account.id,
        name: account.name,
        zones: zones.length,
        tunnelCapable: tunnelAccountIds.length > 0,
      },
    });
    return c.json(
      cfDnsAccountResponseSchema.parse({
        account: sanitize(account),
        zones: account.zones,
      }),
      201,
    );
  });

  // 多凭据：改名称 / 启停 / 勾选 Zone
  router.put('/cf-dns/accounts/:id', async (c) => {
    const id = c.req.param('id');
    const body = await parseJsonBody(c, cfDnsAccountUpdateRequestSchema);
    const accounts = await loadAccounts(deps, c.env);
    const account = accounts.find((item) => item.id === id);
    if (!account) throw notFound('凭据不存在');
    if (body.name !== undefined) account.name = body.name;
    if (body.enabled !== undefined) account.enabled = body.enabled;
    if (body.enabledZoneIds !== undefined) {
      const known = new Set(account.zones.map((zone) => zone.id));
      const invalid = body.enabledZoneIds.filter((zoneId) => !known.has(zoneId));
      if (invalid.length) throw badRequest('包含不属于该凭据的 Zone', { zones: invalid.join(',') });
      account.enabledZoneIds = body.enabledZoneIds;
    }
    await persistAccounts(deps, c.env, accounts);
    await deps.audit.log({
      actor: c.get('user').name,
      action: 'cfDns.account.update',
      detail: { accountId: id, enabled: account.enabled, zones: account.enabledZoneIds.length },
    });
    return c.json(cfDnsAccountResponseSchema.parse({ account: sanitize(account) }));
  });

  // 多凭据：删除（不动 Cloudflare 侧记录；节点托管记录删节点时仍会尝试清理）
  router.delete('/cf-dns/accounts/:id', async (c) => {
    const id = c.req.param('id');
    const accounts = await loadAccounts(deps, c.env);
    const account = accounts.find((item) => item.id === id);
    if (!account) throw notFound('凭据不存在');
    const remaining = accounts.filter((item) => item.id !== id);
    if (remaining.length === 0) {
      await deps.settings.remove(CF_DNS_ACCOUNTS_KEY);
    } else {
      await persistAccounts(deps, c.env, remaining);
    }
    await deps.audit.log({
      actor: c.get('user').name,
      action: 'cfDns.account.delete',
      detail: { accountId: id },
    });
    return c.json(cfDnsAccountsResponseSchema.parse({ accounts: remaining.map(sanitize) }));
  });

  // 多凭据：重新拉取 Zone 列表（合并已勾选项）
  router.post('/cf-dns/accounts/:id/refresh', async (c) => {
    const id = c.req.param('id');
    const accounts = await loadAccounts(deps, c.env);
    const account = accounts.find((item) => item.id === id);
    if (!account) throw notFound('凭据不存在');
    const fetcher_ = fetcher(deps);
    const listed = await listZones(fetcher_, account.token);
    const zones = zoneRefs(listed);
    account.tunnelAccountIds = await probeTunnelAccounts(fetcher_, account.token, zones);
    const known = new Set(zones.map((zone) => zone.id));
    account.accountName = listed.find((zone) => zone.accountName)?.accountName ?? account.accountName;
    account.zones = zones;
    account.enabledZoneIds = account.enabledZoneIds.filter((zoneId) => known.has(zoneId));
    await persistAccounts(deps, c.env, accounts);
    await deps.audit.log({
      actor: c.get('user').name,
      action: 'cfDns.account.refresh',
      detail: { accountId: id, zones: zones.length, tunnelCapable: account.tunnelAccountIds.length > 0 },
    });
    return c.json(cfDnsAccountResponseSchema.parse({ account: sanitize(account), zones }));
  });

  // 加节点时可选 Zone（跨凭据汇总，只含启用账号里已勾选的 Zone）
  router.get('/cf-dns/zones', async (c) => {
    const accounts = await loadAccounts(deps, c.env);
    const fetcher_ = fetcher(deps);
    const zones: CfDnsZoneOption[] = [];
    let migrated = false;
    for (const account of accounts) {
      if (!account.enabled) continue;
      for (const zone of account.zones) {
        // 旧单 Zone 配置没有缓存 id，勾选状态按「空 id」表达
        if (zone.id && !account.enabledZoneIds.includes(zone.id)) continue;
        let id = zone.id;
        if (!id) {
          // 旧单 Zone 配置没有缓存 id：解析一次（失败则跳过，不影响手工路径）
          try {
            id = (await findZone(fetcher_, account.token, zone.name)).id;
            // 解析成功即回写，后续编辑/建记录不再每次调 Cloudflare
            zone.id = id;
            account.enabledZoneIds = account.enabledZoneIds
              .filter((zoneId) => zoneId)
              .concat(id);
            migrated = true;
          } catch {
            continue;
          }
        }
        zones.push({
          id,
          name: zone.name,
          ...(zone.cfAccountId ? { cfAccountId: zone.cfAccountId } : {}),
          accountId: account.id,
          accountName: account.name,
          tunnelCapable: canProvisionTunnelInZone(account, zone),
        });
      }
    }
    if (migrated) await persistAccounts(deps, c.env, accounts);
    return c.json(cfDnsZoneListResponseSchema.parse({ zones }));
  });

  /**
   * 解析检测：从公网视角（DoH）问「这个记录名现在解析成什么」。
   * 不读凭据、不碰 Cloudflare API —— 手填域名的用户也能自查是否生效。
   */
  router.post('/cf-dns/resolve-check', async (c) => {
    const body = await parseJsonBody(c, cfDnsResolveCheckRequestSchema);
    const name = body.name.trim().toLowerCase().replace(/\.$/, '');
    if (body.type !== undefined) {
      let result;
      try {
        result = await resolveDnsName(body.name, body.type);
      } catch (error) {
        throw new AppError(
          502,
          'dns_resolve_failed',
          `解析检测失败：${error instanceof Error ? error.message : String(error)}`,
        );
      }
      return c.json(
        cfDnsResolveCheckResponseSchema.parse({
          name,
          type: body.type,
          resolved: result.status === 0 && result.answers.length > 0,
          answers: result.answers,
          status: result.status,
          checkedAt: nowSec(),
        }),
      );
    }

    // 未指定记录类型时并发探测 A 与 AAAA，避免纯 IPv6 域名默认查 A 误报未解析
    const [aRes, aaaaRes] = await Promise.allSettled([
      resolveDnsName(body.name, 'A'),
      resolveDnsName(body.name, 'AAAA'),
    ]);
    const aAnswers = aRes.status === 'fulfilled' && aRes.value.status === 0 ? aRes.value.answers : [];
    const aaaaAnswers =
      aaaaRes.status === 'fulfilled' && aaaaRes.value.status === 0 ? aaaaRes.value.answers : [];
    const answers = [...new Set([...aAnswers, ...aaaaAnswers])];

    if (answers.length === 0 && (aRes.status === 'rejected' || aaaaRes.status === 'rejected')) {
      const reason =
        aRes.status === 'rejected'
          ? aRes.reason
          : (aaaaRes as PromiseRejectedResult).reason;
      throw new AppError(
        502,
        'dns_resolve_failed',
        `解析检测失败：${reason instanceof Error ? reason.message : String(reason)}`,
      );
    }

    const status =
      answers.length > 0
        ? 0
        : aRes.status === 'fulfilled' && aRes.value.status !== 0
          ? aRes.value.status
          : aaaaRes.status === 'fulfilled'
            ? aaaaRes.value.status
            : 0;
    const type: 'A' | 'AAAA' = aAnswers.length > 0 ? 'A' : aaaaAnswers.length > 0 ? 'AAAA' : 'A';
    return c.json(
      cfDnsResolveCheckResponseSchema.parse({
        name,
        type,
        resolved: answers.length > 0,
        answers,
        status,
        checkedAt: nowSec(),
      }),
    );
  });

  // 读取已启用 Zone 的现有解析记录（只读；添加节点时选择已有记录）。
  router.get('/cf-dns/records', async (c) => {    const zoneId = c.req.query('zoneId')?.trim();
    if (!zoneId) throw badRequest('缺少 zoneId');
    const selection = await resolveZoneSelection(deps, c.env, zoneId);
    if (!selection) {
      throw new AppError(409, 'cf_dns_zone_unavailable', '所选 Zone 未启用或凭据已变更；请重新选择');
    }
    const records = await listDnsRecords(fetcher(deps), selection.account.token, zoneId);
    const typeRank: Record<string, number> = { A: 0, AAAA: 1, CNAME: 2 };
    records.sort(
      (a, b) =>
        (typeRank[a.type] ?? 9) - (typeRank[b.type] ?? 9) ||
        a.name.localeCompare(b.name) ||
        a.content.localeCompare(b.content),
    );
    return c.json(
      cfDnsZoneRecordsResponseSchema.parse({
        zoneId,
        zoneName: selection.zone.name,
        records: records.map((record) => ({
          ...record,
          managed: record.comment === KHC_RECORD_COMMENT,
        })),
      }),
    );
  });

  // 全局域名管理：单条记录改 / 删（设置页「域名」，不依赖节点）。
  router.patch('/cf-dns/records/:zoneId/:recordId', async (c) => {
    const zoneId = c.req.param('zoneId');
    const recordId = c.req.param('recordId');
    const body = await parseJsonBody(c, cfDnsRecordUpdateRequestSchema);
    const selection = await resolveZoneSelection(deps, c.env, zoneId);
    if (!selection) {
      throw new AppError(409, 'cf_dns_zone_unavailable', '所选 Zone 未启用或凭据已变更；请重新选择');
    }
    if (body.name) {
      const zoneName = selection.zone.name;
      if (body.name !== zoneName && !body.name.endsWith(`.${zoneName}`)) {
        throw badRequest('记录名必须是所选 Zone 的子域', { name: `需以 .${zoneName} 结尾` });
      }
    }
    const record = await updateRecord(fetcher(deps), selection.account.token, {
      zoneId,
      recordId,
      ...body,
    });
    await deps.audit.log({
      actor: c.get('user').name,
      action: 'cfDns.record.update',
      detail: { zoneId, recordId, name: record.name },
    });
    return c.json(
      cfDnsRecordItemResponseSchema.parse({
        record: { ...record, managed: record.comment === KHC_RECORD_COMMENT },
      }),
    );
  });

  router.delete('/cf-dns/records/:zoneId/:recordId', async (c) => {
    const zoneId = c.req.param('zoneId');
    const recordId = c.req.param('recordId');
    const selection = await resolveZoneSelection(deps, c.env, zoneId);
    if (!selection) {
      throw new AppError(409, 'cf_dns_zone_unavailable', '所选 Zone 未启用或凭据已变更；请重新选择');
    }
    await deleteRecord(fetcher(deps), selection.account.token, zoneId, recordId);
    await deps.audit.log({
      actor: c.get('user').name,
      action: 'cfDns.record.delete',
      detail: { zoneId, recordId },
    });
    return c.json(okResponseSchema.parse({ ok: true }));
  });

  // 全局域名管理：在指定 Zone 下新增一条记录（不绑定节点）。
  router.post('/cf-dns/records/:zoneId', async (c) => {
    const zoneId = c.req.param('zoneId');
    const body = await parseJsonBody(c, cfDnsRecordCreateForZoneRequestSchema);
    const selection = await resolveZoneSelection(deps, c.env, zoneId);
    if (!selection) {
      throw new AppError(409, 'cf_dns_zone_unavailable', '所选 Zone 未启用或凭据已变更；请重新选择');
    }
    const zoneName = selection.zone.name;
    if (body.name !== zoneName && !body.name.endsWith(`.${zoneName}`)) {
      throw badRequest('记录名必须是所选 Zone 的子域', { name: `需以 .${zoneName} 结尾` });
    }
    const record = await createRecord(fetcher(deps), selection.account.token, {
      zoneId,
      type: body.type,
      name: body.name,
      content: body.content,
      proxied: body.proxied,
      ttl: body.ttl,
    });
    await deps.audit.log({
      actor: c.get('user').name,
      action: 'cfDns.record.create',
      detail: { zoneId, type: record.type, name: record.name },
    });
    return c.json(
      cfDnsRecordItemResponseSchema.parse({
        record: {
          ...record,
          proxied: body.proxied ?? false,
          comment: null,
          managed: false,
        },
      }),
      201,
    );
  });

  // 代建记录：面板调用；DNS 失败不影响节点本身（独立端点）。
  router.post('/cf-dns/records', async (c) => {
    const body = await parseJsonBody(c, cfDnsRecordCreateRequestSchema);
    const node = await requireNode(deps, body.nodeId);
    const existingManaged = await loadManaged(deps, node.id);
    const first = existingManaged?.records[0];
    if (first) {
      // 幂等重入：面板已托管该节点的记录，直接返回，不重复创建。
      if (!node.domain) {
        await deps.nodes.update(node.id, { domain: first.name });
        forgetNode(deps, node.id);
      }
      return c.json(
        cfDnsRecordResponseSchema.parse({
          created: false,
          record: { id: first.id, type: first.type, name: first.name, content: first.content },
          domain: first.name,
        }),
      );
    }
    const { type, content } = ipFromEndpoint(node.endpoint);
    const fetcher_ = fetcher(deps);

    let token: string;
    let zoneId: string;
    let zoneName: string;
    let accountId: string | undefined;

    if (body.zoneId) {
      const selection = await resolveZoneSelection(deps, c.env, body.zoneId);
      if (!selection) {
        throw new AppError(409, 'cf_dns_zone_unavailable', '所选 Zone 未启用或凭据已变更；请重新选择');
      }
      token = selection.account.token;
      zoneId = selection.zone.id;
      zoneName = selection.zone.name;
      accountId = selection.account.id;
    } else {
      // 多凭据模型：未显式选择 Zone 时，只有唯一启用 Zone 才自动代建；
      // 多个 Zone 必须让前端带上选择，不能默默挑一个。
      const selection = await resolveDefaultZoneSelection(deps, c.env);
      if (!selection.ok) {
        if (selection.reason === 'ambiguous') {
          throw new AppError(
            409,
            'cf_dns_zone_required',
            `检测到多个已启用的 Zone（${selection.zoneNames.join('、')}）；请选择具体 Zone 与子域后重试`,
          );
        }
        throw new AppError(
          409,
          'cf_dns_disabled',
          'Cloudflare DNS 集成未启用；可在设置页配置，或在 Cloudflare 手工建记录',
        );
      }
      token = selection.account.token;
      zoneId = selection.zone.id;
      zoneName = selection.zone.name;
      accountId = selection.account.id;
    }

    const name = body.subdomain ? `${body.subdomain}.${zoneName}` : `${node.name}.${zoneName}`;
    const record = await createRecord(fetcher_, token, {
      zoneId,
      type,
      name,
      content,
      comment: KHC_RECORD_COMMENT,
    });
    // 写托管清单 + 节点域名；失败 → 回滚刚建的记录，不留面板不知道的 CF 记录。
    try {
      await deps.settings.put(nodeKey(node.id), {
        records: [{ ...record, accountId, zoneId }],
      });
      await deps.nodes.update(node.id, { domain: record.name });
      forgetNode(deps, node.id);
    } catch (error) {
      await deleteRecord(fetcher_, token, zoneId, record.id).catch(() => {});
      throw new AppError(500, 'internal_error', `记录已创建但登记失败，已回滚：${String(error)}`);
    }
    await deps.audit.log({
      actor: c.get('user').name,
      nodeId: node.id,
      action: 'cfDns.record.create',
      detail: { type, name: record.name, content, accountId },
    });
    return c.json(
      cfDnsRecordResponseSchema.parse({
        created: true,
        record: { id: record.id, type: record.type, name: record.name, content: record.content },
        domain: record.name,
      }),
      201,
    );
  });

  // 联动删除：错误清单回显，不抛错（不阻断节点删除）。
  router.delete('/cf-dns/records/:nodeId', async (c) => {
    const nodeId = c.req.param('nodeId');
    const errors: string[] = [];
    let deleted = false;
    const managed = await loadManaged(deps, nodeId);
    if (!managed) {
      // 从未代建（或已删）：幂等成功。
      return c.json(cfDnsRecordDeleteResponseSchema.parse({ deleted: true, errors }));
    }
    const accounts = await loadAccounts(deps, c.env);
    const fetcher_ = fetcher(deps);
    const remaining: ManagedRecord[] = [];
    for (const record of managed.records) {
      let token: string | null = null;
      let zoneId = record.zoneId ?? '';
      if (record.accountId) {
        const account = accounts.find((item) => item.id === record.accountId);
        token = account?.token ?? null;
        if (!zoneId && account) {
          const zone = account.zones.find((item) => record.name.endsWith(`.${item.name}`));
          zoneId = zone?.id ?? '';
        }
      }
      if (!token) {
        errors.push(`${record.name}：面板已无对应 Cloudflare 凭据，请手工删除`);
        remaining.push(record);
        continue;
      }
      try {
        await deleteRecord(fetcher_, token, zoneId, record.id);
        deleted = true;
      } catch (error) {
        errors.push(`${record.name}：${error instanceof Error ? error.message : '删除失败'}`);
        remaining.push(record);
      }
    }
    if (remaining.length === 0) {
      await deps.settings.remove(nodeKey(nodeId));
    } else {
      await deps.settings.put(nodeKey(nodeId), { records: remaining });
    }
    await deps.audit.log({
      actor: c.get('user').name,
      nodeId,
      action: 'cfDns.record.delete',
      detail: { deleted, failed: remaining.length },
    });
    return c.json(cfDnsRecordDeleteResponseSchema.parse({ deleted, errors }));
  });

  return router;
}
