/** 浏览器侧写操作闸门：控制面不可达时区分"保存"与"执行"两类写请求。
 *
 * 保存类（PUT 应用配置 / PUT 节点字段）只写 D1，与 Worker→Hub 通道无关，永远放行；
 * 执行类（plan/apply/rollback/自定义动作等）必须转发到 Hub，离线时拦截。
 * 这不是服务端授权，只是避免 UI 在明确不可执行时仍把请求发出去；服务端仍然按
 * 自己的鉴权/审计规则拒绝或执行。
 */
let active: { hubId: string; canMutate: boolean; reason: string } | null = null;

export function setHubWriteGuard(next: { hubId: string; canMutate: boolean; reason: string } | null): void {
  active = next;
}

function isMutating(method: string): boolean {
  return !['GET', 'HEAD', 'OPTIONS'].includes(method.toUpperCase());
}

/** 保存类纯 D1 写：`PUT/DELETE /nodes/:id/apps/:app` 与 `PUT /nodes/:id`。 */
const NODE_OR_APP_PATH = /^\/api\/v1\/nodes\/[^/]+(?:\/apps\/[^/]+)?$/;
const APP_CONFIG_PATH = /^\/api\/v1\/nodes\/[^/]+\/apps\/[^/]+$/;

function isSaveWrite(path: string, method: string): boolean {
  const upper = method.toUpperCase();
  if (upper === 'PUT') return NODE_OR_APP_PATH.test(path);
  if (upper === 'DELETE') return APP_CONFIG_PATH.test(path);
  return false;
}

/**
 * 命令生成类：只读 D1（解密 token）+ 发布清单，返回一段给人在节点上粘贴的文本，
 * **完全不触达 Hub**。节点离线时恰恰最需要它（卸载完要重装、装新机还没有 Agent），
 * 所以离线时同样放行。2026-11-07 真机：卸载后节点必然离线，UI 报
 * "控制面无法访问 Hub，写操作已禁用"，等于卸载成了单程票。
 */
const COMMAND_GEN_PATTERN =
  /^\/api\/v1\/nodes\/[^/]+\/(?:probe|agent\/(?:install|uninstall)-command|rotate-token)$/;

export function assertHubWriteAllowed(path: string, init: RequestInit = {}): void {
  if (!active || active.canMutate) return;
  if (!isMutating(init.method ?? 'GET')) return;
  const prefix = `/api/v1/nodes/${encodeURIComponent(active.hubId)}/`;
  if (!path.startsWith(prefix)) return;
  // 保存/清理类只写 D1，离线时仍然允许。
  if (isSaveWrite(path, init.method ?? 'GET')) return;
  // 生成安装/卸载命令与重置令牌仅操作控制面，不下发到 Hub，离线时必须可用。
  if (COMMAND_GEN_PATTERN.test(path)) return;
  throw new Error(active.reason || '控制面不可达，执行类操作暂停（保存配置不受影响）');
}
