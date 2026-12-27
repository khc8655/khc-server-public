import { Hono } from 'hono';
import {
  createTunnelRequestSchema,
  deleteTunnelResponseSchema,
  importTunnelRequestSchema,
  provisionTunnelRequestSchema,
  remoteTunnelListResponseSchema,
  tunnelHostnameSchema,
  tunnelListResponseSchema,
  tunnelResponseSchema,
  updateTunnelRequestSchema,
  type RemoteTunnel,
  type Tunnel,
} from '@khc/contracts';
import type { AppBindings, AppDeps, Env } from '../types';
import type { TunnelRecord } from '../domain/repos';
import { AppError, badRequest, conflict, misconfigured, notFound } from '../lib/errors';
import { encryptSecret } from '../lib/crypto';
import { parseJsonBody } from '../lib/validate';
import { requireAuth } from '../middleware/auth';
import { forgetNode } from './helpers';
import { canProvisionTunnelInZone, loadCfAccounts, type CfAccountRuntime } from './cfDns';
import {
  KHC_RECORD_COMMENT,
  createRecord,
  defaultCfFetch,
  deleteRecord,
  findRecordsByName,
  type CfFetch,
} from '../lib/cf-dns';
import {
  createTunnel,
  deleteTunnel,
  getIngress,
  getTunnel,
  getTunnelToken,
  listTunnels,
  loopbackRoute,
  putLoopbackIngress,
} from '../lib/cf-tunnel';

/**
 * 全局隧道配置。
 * - 手工路径（PR1）：主人在 Cloudflare 侧建隧道，面板只存「域名 / 源站端口 / Token」；
 * - 托管路径（ADR-0026）：用「设置 → Cloudflare」凭据经 Cloudflare API 建隧道或导入已有隧道，
 *   记录 Cloudflare 侧引用，删除时可一并清理；手工行永不触碰 Cloudflare 侧资源；
 * - Token 只写不读：响应只回 hasToken；
 * - 节点通过 tunnelId 引用；删除隧道前先解除节点引用（避免安装命令失效）。
 */

/** 列远端隧道时最多再读多少条 ingress（守住 Workers 单请求子请求上限）。 */
const REMOTE_INGRESS_BUDGET = 30;

function fetcher(deps: AppDeps): CfFetch {
  return deps.cfFetch ?? defaultCfFetch;
}

async function encryptTunnelToken(env: Env, token: string): Promise<string> {
  if (!env.MASTER_ENC_KEY) throw misconfigured('MASTER_ENC_KEY 未配置');
  return encryptSecret(env.MASTER_ENC_KEY, token, {
    keyId: env.MASTER_ENC_KEY_ID,
    aad: 'tunnels.token_enc',
  });
}

async function requireCredential(
  deps: AppDeps,
  env: Env,
  credentialId: string,
): Promise<CfAccountRuntime> {
  const accounts = await loadCfAccounts(deps, env);
  const account = accounts.find((item) => item.id === credentialId);
  if (!account) throw notFound('Cloudflare 账号不存在');
  if (!account.enabled) throw badRequest('该 Cloudflare 账号已停用', { credentialId: '已停用' });
  return account;
}

async function assertHostnameFree(deps: AppDeps, hostname: string): Promise<void> {
  const existing = await deps.tunnels.list();
  if (existing.some((tunnel) => tunnel.hostname === hostname)) {
    throw conflict(`域名 ${hostname} 已被其他隧道使用`);
  }
}

function sanitize(tunnel: TunnelRecord): Tunnel {
  return {
    id: tunnel.id,
    name: tunnel.name,
    hostname: tunnel.hostname,
    originPort: tunnel.originPort,
    hasToken: Boolean(tunnel.tokenEnc),
    managed: Boolean(tunnel.cfTunnelId),
    cfTunnelId: tunnel.cfTunnelId ?? null,
    hasDnsRecord: Boolean(tunnel.dnsRecordId),
    credentialId: tunnel.credentialId ?? null,
    createdAt: tunnel.createdAt,
    updatedAt: tunnel.updatedAt,
  };
}

export function tunnelRoutes(deps: AppDeps): Hono<AppBindings> {
  const router = new Hono<AppBindings>();
  router.use('/tunnels', requireAuth);
  router.use('/tunnels/*', requireAuth);

  router.get('/tunnels', async (c) => {
    const tunnels = await deps.tunnels.list();
    return c.json(tunnelListResponseSchema.parse({ tunnels: tunnels.map(sanitize) }));
  });

  router.post('/tunnels', async (c) => {
    if (!c.env.MASTER_ENC_KEY) throw misconfigured('MASTER_ENC_KEY 未配置');
    const body = await parseJsonBody(c, createTunnelRequestSchema);
    const existing = await deps.tunnels.list();
    if (existing.some((tunnel) => tunnel.hostname === body.hostname)) {
      throw conflict(`域名 ${body.hostname} 已被其他隧道使用`);
    }
    const tunnel = await deps.tunnels.create({
      name: body.name,
      hostname: body.hostname,
      originPort: body.originPort,
      tokenEnc: await encryptSecret(c.env.MASTER_ENC_KEY, body.token, {
        keyId: c.env.MASTER_ENC_KEY_ID,
        aad: 'tunnels.token_enc',
      }),
    });
    await deps.audit.log({
      actor: c.get('user').name,
      action: 'tunnel.create',
      detail: { tunnelId: tunnel.id, hostname: tunnel.hostname, originPort: tunnel.originPort },
    });
    return c.json(tunnelResponseSchema.parse({ tunnel: sanitize(tunnel) }), 201);
  });

  router.patch('/tunnels/:id', async (c) => {
    if (!c.env.MASTER_ENC_KEY) throw misconfigured('MASTER_ENC_KEY 未配置');
    const id = c.req.param('id');
    const body = await parseJsonBody(c, updateTunnelRequestSchema);
    const current = await deps.tunnels.get(id);
    if (!current) throw notFound('隧道配置不存在');
    if (
      current.cfTunnelId &&
      ((body.hostname !== undefined && body.hostname !== current.hostname) ||
        (body.originPort !== undefined && body.originPort !== current.originPort) ||
        body.token !== undefined)
    ) {
      throw badRequest('该隧道由 Cloudflare 侧配置管理，面板只能改名称；域名、端口或 Token 请删除后重建', {
        tunnel: '托管隧道',
      });
    }
    if (body.hostname && body.hostname !== current.hostname) {
      const existing = await deps.tunnels.list();
      if (existing.some((tunnel) => tunnel.id !== id && tunnel.hostname === body.hostname)) {
        throw conflict(`域名 ${body.hostname} 已被其他隧道使用`);
      }
    }
    const tunnel = await deps.tunnels.update(id, {
      ...(body.name !== undefined ? { name: body.name } : {}),
      ...(body.hostname !== undefined ? { hostname: body.hostname } : {}),
      ...(body.originPort !== undefined ? { originPort: body.originPort } : {}),
      ...(body.token !== undefined
        ? {
            tokenEnc: await encryptSecret(c.env.MASTER_ENC_KEY, body.token, {
              keyId: c.env.MASTER_ENC_KEY_ID,
              aad: 'tunnels.token_enc',
            }),
          }
        : {}),
    });
    if (!tunnel) throw notFound('隧道配置不存在');
    if (tunnel.hostname !== current.hostname) {
      const derived = `https://${tunnel.hostname}`;
      const nodes = await deps.nodes.list();
      await Promise.all(
        nodes
          .filter((node) => node.tunnelId === id)
          .map(async (node) => {
            await deps.nodes.update(node.id, { endpoint: derived, tunnelEndpoint: derived });
            forgetNode(deps, node.id);
          }),
      );
    }
    await deps.audit.log({
      actor: c.get('user').name,
      action: 'tunnel.update',
      detail: { tunnelId: id, tokenRotated: body.token !== undefined },
    });
    return c.json(tunnelResponseSchema.parse({ tunnel: sanitize(tunnel) }));
  });

  /**
   * 删除隧道配置。`?cleanup=1` 时对托管隧道先删 Cloudflare 侧隧道、再删面板代建的 CNAME，
   * 两步都幂等，任一步失败保留面板行并报错（可重试）。手工行即使带 cleanup 也只删面板行。
   */
  router.delete('/tunnels/:id', async (c) => {
    const id = c.req.param('id');
    const cleanup = c.req.query('cleanup') === '1';
    const current = await deps.tunnels.get(id);
    if (!current) throw notFound('隧道配置不存在');
    const nodes = await deps.nodes.list();
    const usedBy = nodes.filter((node) => node.tunnelId === id);
    if (usedBy.length > 0) {
      throw conflict(
        `该隧道仍被节点引用（${usedBy.map((node) => node.name).join('、')}），请先修改节点接入方式`,
      );
    }
    let cleaned = false;
    if (cleanup && current.cfTunnelId && current.cfAccountId) {
      if (!current.credentialId) throw badRequest('隧道缺少账号引用，无法清理 Cloudflare 侧资源');
      const accounts = await loadCfAccounts(deps, c.env);
      const credential = accounts.find((item) => item.id === current.credentialId);
      if (!credential) {
        throw badRequest('建隧道用的 Cloudflare 账号已删除，无法清理；可不勾选清理只删面板记录', {
          credentialId: '账号不存在',
        });
      }
      const fetcher_ = fetcher(deps);
      await deleteTunnel(fetcher_, credential.token, current.cfAccountId, current.cfTunnelId);
      if (current.dnsRecordId && current.zoneId) {
        await deleteRecord(fetcher_, credential.token, current.zoneId, current.dnsRecordId);
      }
      cleaned = true;
    }
    await deps.tunnels.remove(id);
    await deps.audit.log({
      actor: c.get('user').name,
      action: 'tunnel.delete',
      detail: { tunnelId: id, cleaned, cfTunnelId: current.cfTunnelId },
    });
    return c.json(deleteTunnelResponseSchema.parse({ ok: true, cleaned }));
  });

  /**
   * 一键建隧道（ADR-0026）：同名记录预检 → 建远程托管隧道 → 写回环 ingress → 建代理 CNAME →
   * 取 Token 落库。预检之后任一步失败，逆序删除已建的 CNAME 与隧道再报错。
   */
  router.post('/tunnels/provision', async (c) => {
    const body = await parseJsonBody(c, provisionTunnelRequestSchema);
    if (!c.env.MASTER_ENC_KEY) throw misconfigured('MASTER_ENC_KEY 未配置');
    const credential = await requireCredential(deps, c.env, body.credentialId);
    const zone = credential.zones.find((item) => item.id === body.zoneId);
    if (!zone || !credential.enabledZoneIds.includes(zone.id)) {
      throw badRequest('所选域名不属于该账号或未启用', { zoneId: '不可用' });
    }
    if (!canProvisionTunnelInZone(credential, zone)) {
      throw new AppError(
        400,
        'cf_tunnel_not_capable',
        '该账号没有账户级「Cloudflare Tunnel → Edit」权限；补权限后在「设置 → Cloudflare」重新拉取 Zone',
      );
    }
    const cfAccountId = zone.cfAccountId!;
    const parsedHost = tunnelHostnameSchema.safeParse(`${body.subdomain}.${zone.name}`);
    if (!parsedHost.success) throw badRequest('域名格式不正确', { subdomain: '格式错误' });
    const hostname = parsedHost.data.toLowerCase();
    await assertHostnameFree(deps, hostname);

    const fetcher_ = fetcher(deps);
    const existing = await findRecordsByName(fetcher_, credential.token, zone.id, hostname);
    if (existing.length > 0) {
      throw conflict(`${hostname} 已有 ${existing[0]!.type} 解析记录，请换一个子域名或先删除该记录`);
    }

    const created = await createTunnel(fetcher_, credential.token, cfAccountId, `khc-${hostname}`);
    let recordId: string | null = null;
    try {
      await putLoopbackIngress(
        fetcher_,
        credential.token,
        cfAccountId,
        created.id,
        hostname,
        body.originPort,
      );
      const record = await createRecord(fetcher_, credential.token, {
        zoneId: zone.id,
        type: 'CNAME',
        name: hostname,
        content: `${created.id}.cfargotunnel.com`,
        comment: KHC_RECORD_COMMENT,
        proxied: true,
      });
      recordId = record.id;
      const runToken =
        created.token ?? (await getTunnelToken(fetcher_, credential.token, cfAccountId, created.id));
      const tunnel = await deps.tunnels.create({
        name: body.name,
        hostname,
        originPort: body.originPort,
        tokenEnc: await encryptTunnelToken(c.env, runToken),
        cfTunnelId: created.id,
        cfAccountId,
        credentialId: credential.id,
        zoneId: zone.id,
        dnsRecordId: recordId,
      });
      await deps.audit.log({
        actor: c.get('user').name,
        action: 'tunnel.provision',
        detail: { tunnelId: tunnel.id, cfTunnelId: created.id, hostname, originPort: body.originPort },
      });
      return c.json(tunnelResponseSchema.parse({ tunnel: sanitize(tunnel) }), 201);
    } catch (error) {
      // 补偿：逆序清理，清理失败不覆盖原始错误
      if (recordId) {
        await deleteRecord(fetcher_, credential.token, zone.id, recordId).catch(() => undefined);
      }
      await deleteTunnel(fetcher_, credential.token, cfAccountId, created.id).catch(() => undefined);
      throw error;
    }
  });

  /** 凭据可见账号内的隧道（只读，不含 Token）；只读前若干条 ingress，其余导入时再校验。 */
  router.get('/tunnels/remote', async (c) => {
    const credentialId = c.req.query('credentialId') ?? '';
    if (!credentialId) throw badRequest('缺少 credentialId', { credentialId: '必填' });
    const credential = await requireCredential(deps, c.env, credentialId);
    const cfAccountIds = credential.tunnelAccountIds;
    if (cfAccountIds.length === 0) {
      throw new AppError(
        400,
        'cf_tunnel_not_capable',
        '该账号没有账户级「Cloudflare Tunnel → Edit」权限；补权限后在「设置 → Cloudflare」重新拉取 Zone',
      );
    }
    const fetcher_ = fetcher(deps);
    const local = await deps.tunnels.list();
    const byCfId = new Map(local.filter((t) => t.cfTunnelId).map((t) => [t.cfTunnelId!, t]));
    let budget = REMOTE_INGRESS_BUDGET;
    const result: RemoteTunnel[] = [];
    for (const cfAccountId of cfAccountIds) {
      const tunnels = await listTunnels(fetcher_, credential.token, cfAccountId);
      for (const tunnel of tunnels) {
        const imported = byCfId.get(tunnel.id);
        const base = { cfTunnelId: tunnel.id, cfAccountId, name: tunnel.name, status: tunnel.status };
        if (imported) {
          result.push({
            ...base,
            hostname: imported.hostname,
            originPort: imported.originPort,
            importable: false,
            reason: '已在面板中',
            imported: true,
          });
          continue;
        }
        if (!tunnel.remoteConfig) {
          result.push({
            ...base,
            hostname: null,
            originPort: null,
            importable: false,
            reason: '本地配置文件管理的隧道，面板读不到它的路由',
            imported: false,
          });
          continue;
        }
        if (budget <= 0) {
          result.push({ ...base, hostname: null, originPort: null, importable: true, reason: null, imported: false });
          continue;
        }
        budget -= 1;
        const route = loopbackRoute(await getIngress(fetcher_, credential.token, cfAccountId, tunnel.id));
        result.push({
          ...base,
          hostname: route.ok ? route.hostname : null,
          originPort: route.ok ? route.originPort : null,
          importable: route.ok,
          reason: route.ok ? null : route.reason,
          imported: false,
        });
      }
    }
    return c.json(remoteTunnelListResponseSchema.parse({ tunnels: result }));
  });

  /** 导入已有远程托管隧道：Worker 现场校验 ingress 并取 Token，浏览器不经手 Token。 */
  router.post('/tunnels/import', async (c) => {
    const body = await parseJsonBody(c, importTunnelRequestSchema);
    if (!c.env.MASTER_ENC_KEY) throw misconfigured('MASTER_ENC_KEY 未配置');
    const credential = await requireCredential(deps, c.env, body.credentialId);
    if (!credential.tunnelAccountIds.includes(body.cfAccountId)) {
      throw badRequest('该 Cloudflare 账号不属于此账号条目或没有隧道权限', { cfAccountId: '不可用' });
    }
    const local = await deps.tunnels.list();
    if (local.some((tunnel) => tunnel.cfTunnelId === body.cfTunnelId)) {
      throw conflict('该隧道已在面板中');
    }
    const fetcher_ = fetcher(deps);
    const remote = await getTunnel(fetcher_, credential.token, body.cfAccountId, body.cfTunnelId);
    if (!remote.remoteConfig) {
      throw badRequest('本地配置文件管理的隧道无法导入，请在 Cloudflare 控制台迁移为远程托管', {
        cfTunnelId: '非远程托管',
      });
    }
    const route = loopbackRoute(await getIngress(fetcher_, credential.token, body.cfAccountId, body.cfTunnelId));
    if (!route.ok) throw badRequest(`无法导入：${route.reason}`, { cfTunnelId: route.reason });
    const parsedHost = tunnelHostnameSchema.safeParse(route.hostname);
    if (!parsedHost.success) throw badRequest('隧道域名格式不正确', { cfTunnelId: '域名不合法' });
    await assertHostnameFree(deps, parsedHost.data);
    const runToken = await getTunnelToken(fetcher_, credential.token, body.cfAccountId, body.cfTunnelId);
    const tunnel = await deps.tunnels.create({
      name: body.name ?? (remote.name || parsedHost.data),
      hostname: parsedHost.data,
      originPort: route.originPort,
      tokenEnc: await encryptTunnelToken(c.env, runToken),
      cfTunnelId: body.cfTunnelId,
      cfAccountId: body.cfAccountId,
      credentialId: credential.id,
      zoneId: null,
      dnsRecordId: null,
    });
    await deps.audit.log({
      actor: c.get('user').name,
      action: 'tunnel.import',
      detail: { tunnelId: tunnel.id, cfTunnelId: body.cfTunnelId, hostname: tunnel.hostname },
    });
    return c.json(tunnelResponseSchema.parse({ tunnel: sanitize(tunnel) }), 201);
  });

  return router;
}
