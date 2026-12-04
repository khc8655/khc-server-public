/** React Query 查询：唯一允许调用 API 的目录。 */
import { useEffect } from 'react';
import { queryOptions, type QueryClient, useQueryClient } from '@tanstack/react-query';
import type { Node, NodeOverviewResponse, NodeStateResponse } from '@khc/contracts';
import { fetchAppConfig, fetchRevisions } from './apps';
import { meQueryOptions } from './auth';
import { fetchHub, fetchHubApps, fetchHubOverview, fetchHubState, fetchHubs } from './hubs';

export { meQueryOptions };

export const hubsQueryOptions = () =>
  queryOptions({
    queryKey: ['hubs'],
    queryFn: fetchHubs,
    staleTime: 30_000,
  });

export const hubQueryOptions = (hubId: string) =>
  queryOptions({
    queryKey: ['hubs', hubId],
    queryFn: () => fetchHub(hubId),
    staleTime: 30_000,
    enabled: Boolean(hubId),
  });

export const hubStateQueryOptions = (hubId: string) =>
  queryOptions({
    queryKey: ['hubs', hubId, 'state'],
    queryFn: () => fetchHubState(hubId),
    staleTime: 30_000,
    enabled: Boolean(hubId),
  });

export const hubOverviewQueryOptions = (hubId: string) =>
  queryOptions({
    queryKey: ['hubs', hubId, 'overview'],
    queryFn: () => fetchHubOverview(hubId),
    staleTime: 30_000,
    enabled: Boolean(hubId),
  });

export const hubAppsQueryOptions = (hubId: string) =>
  queryOptions({
    queryKey: ['hubs', hubId, 'apps'],
    queryFn: () => fetchHubApps(hubId),
    staleTime: 30_000,
    enabled: Boolean(hubId),
  });

export const appConfigQueryOptions = (hubId: string, app: string) =>
  queryOptions({
    queryKey: ['hubs', hubId, 'apps', app],
    queryFn: () => fetchAppConfig(hubId, app),
    staleTime: 30_000,
    enabled: Boolean(hubId && app),
  });

export const revisionsQueryOptions = (hubId: string, app: string) =>
  queryOptions({
    queryKey: ['hubs', hubId, 'apps', app, 'revisions'],
    queryFn: () => fetchRevisions(hubId, app),
    staleTime: 5_000,
    enabled: Boolean(hubId && app),
  });

/** 将 `/overview` 返回的节点、控制面状态与模式预检回填进共享缓存，消除额外 `/nodes/:id`、`/state` 与 `/mode` 请求。 */
export function fillHubOverviewCaches(
  queryClient: Pick<QueryClient, 'setQueryData'>,
  hubId: string,
  data: NodeOverviewResponse,
): void {
  queryClient.setQueryData(['hubs', hubId], data.node);
  queryClient.setQueryData<NodeStateResponse>(['hubs', hubId, 'state'], {
    reachable: data.reachable,
    route: data.route,
    via: data.via,
    error: data.error,
    ...(data.epochStale ? { epochStale: data.epochStale } : {}),
    tls: data.tls,
    state: data.state,
  });
  if (data.mode) {
    queryClient.setQueryData(['hubs', hubId, 'mode'], data.mode);
  }
}

/** 强制重拉一次 `/overview` 并回填共享缓存（只读刷新，不失效其它查询）。 */
export async function refetchHubOverview(
  queryClient: Pick<QueryClient, 'setQueryData'>,
  hubId: string,
): Promise<void> {
  const fresh = await fetchHubOverview(hubId, { force: true });
  queryClient.setQueryData(['hubs', hubId, 'overview'], fresh);
  fillHubOverviewCaches(queryClient, hubId, fresh);
}

/** 首页批量探测结果的缓存键（`useHubProbe` 读写；写操作后由 `refreshHubRuntime` 清除）。 */
export const HUB_PROBE_CACHE_KEY = ['hub-probe'] as const;

/**
 * 写操作后统一刷新工作区运行态：
 * - 节点概况走 `/overview`（force 时直拉并回填 `['hubs', id]` 与 `['hubs', id, 'state']`）；
 * - 失效 `['hubs', hubId]` 前缀（应用配置、修订、模式等），但不重拉刚回填或会被 `/overview`
 *   回填的 `state`，避免多打一次 Agent `/state`；
 * - 失效首页依赖的 `['hubs']`（`/nodes` 计数）并清掉 `['hub-probe']`，回首页时强制重探，
 *   不再复用最长 30 秒的旧计数与旧「应用异常」（ui-audit A-01）。
 */
export async function refreshHubRuntime(
  queryClient: Pick<QueryClient, 'invalidateQueries' | 'setQueryData' | 'removeQueries'>,
  hubId: string,
  opts?: { force?: boolean },
): Promise<void> {
  queryClient.removeQueries({ queryKey: HUB_PROBE_CACHE_KEY, exact: true });
  const global = queryClient.invalidateQueries({ queryKey: ['hubs'], exact: true });
  let filled = false;
  let filledMode = false;
  if (opts?.force) {
    try {
      const fresh = await fetchHubOverview(hubId, { force: true });
      queryClient.setQueryData(['hubs', hubId, 'overview'], fresh);
      fillHubOverviewCaches(queryClient, hubId, fresh);
      filled = true;
      filledMode = Boolean(fresh.mode);
    } catch {
      // force 直拉失败时退回失效，由挂载中的 Provider 重试。
    }
  }
  await Promise.all([
    global,
    queryClient.invalidateQueries({
      queryKey: ['hubs', hubId],
      predicate: (query) => {
        const sub = query.queryKey[2];
        if (sub === 'state') return false; // 由 /overview 回填，不单独打 /state
        if (filled && (sub === undefined || sub === 'overview')) return false;
        if (filledMode && sub === 'mode') return false;
        return true;
      },
    }),
  ]);
}



/**
 * 打开面板时的 /state 探测成功会更新服务端 lastSeen；同步更新前端节点缓存，
 * 避免列表/侧栏继续显示旧的“离线”。
 */
export function useMarkHubReachable(hubId: string, reachable: boolean | undefined): void {
  const queryClient = useQueryClient();
  useEffect(() => {
    if (reachable === undefined) return;
    const now = Math.floor(Date.now() / 1000);
    const status = reachable ? 'online' : 'offline';
    queryClient.setQueryData<Node | undefined>(['hubs', hubId], (old) =>
      old ? { ...old, status, ...(reachable ? { lastSeenAt: now } : {}) } : old,
    );
    queryClient.setQueryData<Node[] | undefined>(['hubs'], (old) =>
      old?.map((node) =>
        node.id === hubId ? { ...node, status, ...(reachable ? { lastSeenAt: now } : {}) } : node,
      ),
    );
  }, [hubId, queryClient, reachable]);
}
