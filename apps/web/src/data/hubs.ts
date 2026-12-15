/** 节点（Hub）API 封装。 */
import {
  appConfigListResponseSchema,
  nodeGeoIpResponseSchema,
  nodeListResponseSchema,
  nodeOverviewResponseSchema,
  nodeResponseSchema,
  nodeStateResponseSchema,
  nodeWithTokenResponseSchema,
  singleNodeProbeResponseSchema,
  type AppConfigListResponse,
  type CreateNodeRequest,
  type Node,
  type NodeGeoIpResponse,
  type NodeOverviewResponse,
  type SingleNodeProbeResponse,
  type UpdateNodeRequest,
  type NodeStateResponse,
  type NodeWithTokenResponse,
} from '@khc/contracts';
import { apiRequest } from './client';

const hubNameCollator = new Intl.Collator(['zh-Hans-CN', 'en'], {
  numeric: true,
  sensitivity: 'base',
});

/**
 * 全站节点（VM / Hub）统一固定排序规则：
 * 1. 按名称首字母自然排序（不区分大小写，数字按数值大小：aws-2 在 aws-10 前；中文按拼音）；
 * 2. 名称相同时按创建时间升序（createdAt ASC）；
 * 3. 仍相同时按节点 ID 字典序兜底，保证刷新与并发探活期间位置稳定不跳动。
 */
export function compareHubs(
  a: Pick<Node, 'name' | 'createdAt' | 'id'>,
  b: Pick<Node, 'name' | 'createdAt' | 'id'>,
): number {
  const byName = hubNameCollator.compare(a.name.trim(), b.name.trim());
  if (byName !== 0) return byName;
  const byExact = a.name.localeCompare(b.name);
  if (byExact !== 0) return byExact;
  if (a.createdAt !== b.createdAt) return a.createdAt - b.createdAt;
  return a.id.localeCompare(b.id);
}

export function sortHubs<T extends Pick<Node, 'name' | 'createdAt' | 'id'>>(
  hubs: readonly T[],
): T[] {
  return [...hubs].sort(compareHubs);
}

export async function fetchHubs(): Promise<Node[]> {
  const body = await apiRequest('/api/v1/nodes');
  return sortHubs(nodeListResponseSchema.parse(body).nodes);
}

export async function fetchHub(hubId: string): Promise<Node> {
  const body = await apiRequest(`/api/v1/nodes/${encodeURIComponent(hubId)}`);
  return nodeResponseSchema.parse(body).node;
}

export async function updateHub(hubId: string, patch: UpdateNodeRequest): Promise<Node> {
  const body = await apiRequest(`/api/v1/nodes/${encodeURIComponent(hubId)}`, {
    method: 'PATCH',
    body: JSON.stringify(patch),
  });
  return nodeResponseSchema.parse(body).node;
}

export async function createHub(input: CreateNodeRequest): Promise<NodeWithTokenResponse> {
  const body = await apiRequest('/api/v1/nodes', { method: 'POST', body: JSON.stringify(input) });
  return nodeWithTokenResponseSchema.parse(body);
}

export async function deleteHub(hubId: string): Promise<void> {
  await apiRequest(`/api/v1/nodes/${encodeURIComponent(hubId)}`, { method: 'DELETE' });
}

export async function fetchHubState(
  hubId: string,
  options: { force?: boolean } = {},
): Promise<NodeStateResponse> {
  // force=1 跳过 Agent 侧 ops 采集的 5 秒缓存：写操作成功后要立刻看到真值。
  const query = options.force ? '?force=1' : '';
  const body = await apiRequest(
    `/api/v1/nodes/${encodeURIComponent(hubId)}/state${query}`,
  );
  return nodeStateResponseSchema.parse(body);
}

/** 单节点轻量探测（首页/列表按节点并发调用，快的先显示）。 */
export async function probeHub(hubId: string): Promise<SingleNodeProbeResponse> {
  const body = await apiRequest(`/api/v1/nodes/${encodeURIComponent(hubId)}/probe`, {
    method: 'POST',
  });
  return singleNodeProbeResponseSchema.parse(body);
}

export async function fetchHubApps(
  hubId: string,
  options: { force?: boolean } = {},
): Promise<AppConfigListResponse> {
  const query = options.force ? '?force=1' : '';
  const body = await apiRequest(`/api/v1/nodes/${encodeURIComponent(hubId)}/apps${query}`);
  return appConfigListResponseSchema.parse(body);
}

/** 节点详情概况单请求聚合（D1 投影 + 一次 /state；离线仍返回 D1 部分）。 */
export async function fetchHubOverview(
  hubId: string,
  options: { force?: boolean } = {},
): Promise<NodeOverviewResponse> {
  const query = options.force ? '?force=1' : '';
  const body = await apiRequest(`/api/v1/nodes/${encodeURIComponent(hubId)}/overview${query}`);
  return nodeOverviewResponseSchema.parse(body);
}

/** 按公网 IP 查询主机位置（仅控制面查询，不连节点）。 */
export async function fetchNodeGeoIp(ip: string): Promise<NodeGeoIpResponse> {
  const body = await apiRequest(`/api/v1/nodes/geoip?ip=${encodeURIComponent(ip.trim())}`);
  return nodeGeoIpResponseSchema.parse(body);
}
