import { AppError } from './errors';
import type { CfApiBody, CfFetch, CfFetchResult } from './cf-dns';

/**
 * Cloudflare Tunnel API 最小客户端（ADR-0026）。
 * 只做远程托管隧道（config_src=cloudflare）的建 / 列 / 读配置 / 写配置 / 取 Token / 删。
 * fetch 复用 cf-dns 的注入式 CfFetch（测试 mock，不触达真实 CF API）。错误分类：
 * - cf_tunnel_permission  Token 缺账户级 Cloudflare Tunnel → Edit
 * - cf_tunnel_auth        Token 无效
 * - cf_tunnel_not_found   隧道不存在
 * - cf_tunnel_active      隧道仍有活跃连接，Cloudflare 拒绝删除
 * - cf_tunnel_network     网络失败 / 超时
 * - cf_tunnel_api         其他 Cloudflare 错误
 * 错误信息只带 Cloudflare 返回的 message，不回显 Token。
 */

const CF_API_BASE = 'https://api.cloudflare.com/client/v4';

/** 面板建隧道时的固定回源：只回环 HTTP（方案 B：源站类型必须是 HTTP）。 */
export function loopbackService(originPort: number): string {
  return `http://127.0.0.1:${originPort}`;
}

function classify(status: number, body: CfApiBody): AppError {
  const message = body.errors?.[0]?.message ?? '未知错误';
  const code = body.errors?.[0]?.code;
  // 1022：Cannot delete tunnel because it has active connections
  if (code === 1022 || /active connection/i.test(message)) {
    return new AppError(
      409,
      'cf_tunnel_active',
      '隧道仍有活跃连接，Cloudflare 拒绝删除；请先在主机上停止 cloudflared 后重试',
    );
  }
  if (status === 401 || code === 9109 || code === 1000) {
    return new AppError(502, 'cf_tunnel_auth', `Cloudflare Token 无效或已失效：${message}`);
  }
  if (status === 403 || code === 10000) {
    return new AppError(
      502,
      'cf_tunnel_permission',
      `Cloudflare Token 缺少账户级「Cloudflare Tunnel → Edit」权限：${message}`,
    );
  }
  if (status === 404) {
    return new AppError(502, 'cf_tunnel_not_found', `隧道不存在：${message}`);
  }
  return new AppError(502, 'cf_tunnel_api', `Cloudflare API 错误（${status}）：${message}`);
}

async function call(
  fetcher: CfFetch,
  path: string,
  token: string,
  init: { method?: string; body?: unknown } = {},
): Promise<CfFetchResult> {
  let response: CfFetchResult;
  try {
    response = await fetcher(`${CF_API_BASE}${path}`, {
      method: init.method ?? 'GET',
      headers: { authorization: `Bearer ${token}`, 'content-type': 'application/json' },
      ...(init.body !== undefined ? { body: JSON.stringify(init.body) } : {}),
    });
  } catch (error) {
    const reason = error instanceof Error && error.name === 'TimeoutError' ? '超时' : '网络失败';
    throw new AppError(504, 'cf_tunnel_network', `无法连接 Cloudflare API（${reason}）`);
  }
  if (response.body.success === false || response.status >= 400) {
    throw classify(response.status, response.body);
  }
  return response;
}

function tunnelsPath(accountId: string): string {
  return `/accounts/${encodeURIComponent(accountId)}/cfd_tunnel`;
}

function tunnelPath(accountId: string, tunnelId: string): string {
  return `${tunnelsPath(accountId)}/${encodeURIComponent(tunnelId)}`;
}

export interface CfTunnelInfo {
  id: string;
  name: string;
  status: string;
  /** 远程托管（面板 / Dashboard 管理配置）才能读写 ingress */
  remoteConfig: boolean;
}

function mapTunnel(row: Record<string, unknown>): CfTunnelInfo {
  return {
    id: String(row.id),
    name: String(row.name ?? ''),
    status: String(row.status ?? ''),
    remoteConfig: row.remote_config === true || row.config_src === 'cloudflare',
  };
}

/**
 * 隧道读权限探测：403 → false；其他错误（网络、Token 无效）上抛，避免把临时故障记成「无权限」。
 * 只证明 Read；Edit 在首次建隧道时才实际验证（与 DNS Edit 一致）。
 */
export async function probeTunnelAccess(
  fetcher: CfFetch,
  token: string,
  accountId: string,
): Promise<boolean> {
  try {
    await call(fetcher, `${tunnelsPath(accountId)}?per_page=1&is_deleted=false`, token);
    return true;
  } catch (error) {
    if (error instanceof AppError && error.code === 'cf_tunnel_permission') return false;
    throw error;
  }
}

/** 列出账号内未删除的 cloudflared 隧道（最多 100 条，足够面板场景）。 */
export async function listTunnels(
  fetcher: CfFetch,
  token: string,
  accountId: string,
): Promise<CfTunnelInfo[]> {
  const { body } = await call(fetcher, `${tunnelsPath(accountId)}?per_page=100&is_deleted=false`, token);
  const rows = Array.isArray(body.result) ? (body.result as Array<Record<string, unknown>>) : [];
  return rows.filter((row) => row.id).map(mapTunnel);
}

export async function getTunnel(
  fetcher: CfFetch,
  token: string,
  accountId: string,
  tunnelId: string,
): Promise<CfTunnelInfo> {
  const { body } = await call(fetcher, tunnelPath(accountId, tunnelId), token);
  const row = body.result as Record<string, unknown> | undefined;
  if (!row?.id) throw new AppError(502, 'cf_tunnel_api', 'Cloudflare 隧道响应缺少 id');
  return mapTunnel(row);
}

/** POST /cfd_tunnel（config_src=cloudflare）；响应自带 token 时一并返回，省一次请求。 */
export async function createTunnel(
  fetcher: CfFetch,
  token: string,
  accountId: string,
  name: string,
): Promise<{ id: string; token: string | null }> {
  const { body } = await call(fetcher, tunnelsPath(accountId), token, {
    method: 'POST',
    body: { name, config_src: 'cloudflare' },
  });
  const result = body.result as Record<string, unknown> | undefined;
  if (!result?.id) throw new AppError(502, 'cf_tunnel_api', 'Cloudflare 建隧道响应缺少 id');
  return {
    id: String(result.id),
    token: typeof result.token === 'string' && result.token ? result.token : null,
  };
}

export interface CfIngressRule {
  hostname?: string;
  service: string;
}

/** PUT configurations：一条回环 ingress + 末尾 404 兜底（Cloudflare 要求必须有 catch-all）。 */
export async function putLoopbackIngress(
  fetcher: CfFetch,
  token: string,
  accountId: string,
  tunnelId: string,
  hostname: string,
  originPort: number,
): Promise<void> {
  await call(fetcher, `${tunnelPath(accountId, tunnelId)}/configurations`, token, {
    method: 'PUT',
    body: {
      config: {
        ingress: [
          { hostname, service: loopbackService(originPort), originRequest: {} },
          { service: 'http_status:404' },
        ],
      },
    },
  });
}

export async function getIngress(
  fetcher: CfFetch,
  token: string,
  accountId: string,
  tunnelId: string,
): Promise<CfIngressRule[]> {
  const { body } = await call(fetcher, `${tunnelPath(accountId, tunnelId)}/configurations`, token);
  const result = body.result as { config?: { ingress?: unknown } } | undefined;
  const ingress = Array.isArray(result?.config?.ingress) ? result!.config!.ingress : [];
  return (ingress as Array<Record<string, unknown>>)
    .filter((rule) => typeof rule.service === 'string')
    .map((rule) => ({
      service: String(rule.service),
      ...(typeof rule.hostname === 'string' && rule.hostname ? { hostname: rule.hostname } : {}),
    }));
}

const LOOPBACK_SERVICE_RE = /^http:\/\/(127\.0\.0\.1|localhost):(\d{1,5})\/?$/i;

/**
 * 判断 ingress 能否作为面板控制通道导入：恰好一条带 hostname 且回源 http 回环的规则。
 * 多条或回源 HTTPS / 非回环都拒绝（避免误把业务隧道当成 Agent 通道）。
 */
export function loopbackRoute(
  ingress: CfIngressRule[],
): { ok: true; hostname: string; originPort: number } | { ok: false; reason: string } {
  const routed = ingress.filter((rule) => rule.hostname);
  if (routed.length === 0) return { ok: false, reason: '没有配置公网域名' };
  const loopback = routed
    .map((rule) => ({ rule, match: LOOPBACK_SERVICE_RE.exec(rule.service) }))
    .filter((item) => item.match);
  if (loopback.length === 0) return { ok: false, reason: '回源不是 http://127.0.0.1 或 localhost' };
  if (routed.length > 1) return { ok: false, reason: '有多条域名路由，无法确定 Agent 入口' };
  const port = Number(loopback[0]!.match![2]);
  if (!Number.isInteger(port) || port < 1 || port > 65535) {
    return { ok: false, reason: '回源端口不合法' };
  }
  return { ok: true, hostname: loopback[0]!.rule.hostname!, originPort: port };
}

/** GET /cfd_tunnel/:id/token：result 是 Token 字符串。 */
export async function getTunnelToken(
  fetcher: CfFetch,
  token: string,
  accountId: string,
  tunnelId: string,
): Promise<string> {
  const { body } = await call(fetcher, `${tunnelPath(accountId, tunnelId)}/token`, token);
  if (typeof body.result !== 'string' || !body.result) {
    throw new AppError(502, 'cf_tunnel_api', 'Cloudflare 未返回隧道 Token');
  }
  return body.result;
}

/** DELETE /cfd_tunnel/:id（幂等：已不存在视为成功；有活跃连接抛 cf_tunnel_active）。 */
export async function deleteTunnel(
  fetcher: CfFetch,
  token: string,
  accountId: string,
  tunnelId: string,
): Promise<void> {
  try {
    await call(fetcher, tunnelPath(accountId, tunnelId), token, { method: 'DELETE' });
  } catch (error) {
    if (error instanceof AppError && error.code === 'cf_tunnel_not_found') return;
    throw error;
  }
}
