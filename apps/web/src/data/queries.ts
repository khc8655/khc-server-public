/** React Query 查询：唯一允许调用 API 的目录。 */
import { useEffect } from 'react';
import { toErrorText } from '../i18n/errors';
import { zh } from '../i18n/zh';
import { queryOptions, type QueryClient, useQueryClient } from '@tanstack/react-query';
import type {
  AppConfig,
  AppConfigListResponse,
  Node,
  NodeOverviewResponse,
  NodeStateResponse,
} from '@khc/contracts';
import { fetchAppConfig, fetchRevisions } from './apps';
import { meQueryOptions } from './auth';
import { fetchHub, fetchHubApps, fetchHubOverview, fetchHubState, fetchHubs, sortHubs } from './hubs';

export { meQueryOptions };

export const hubsQueryOptions = () =>
  queryOptions({
    queryKey: ['hubs'],
    queryFn: fetchHubs,
    select: sortHubs,
    staleTime: 2 * 60_000,
  });

export const hubQueryOptions = (hubId: string) =>
  queryOptions({
    queryKey: ['hubs', hubId],
    queryFn: () => fetchHub(hubId),
    staleTime: 2 * 60_000,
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

export interface AdapterPresenceState {
  /** 仅当确认适配器清单已返回、无获取错误、且不包含该适配器时才为 true（绝不把超时/冷却误判为未安装）。 */
  adapterMissing: boolean;
  /** /adapters 拉取失败或存在 adaptersError 时的错误原因。 */
  adaptersLoadError: string | null;
}

export interface AdapterLike {
  name: string;
  capabilities?: Record<string, unknown>;
}

/**
 * 判断适配器是否在节点上存在、以及是否存在拉取错误。
 * 优先认 `/overview` 下 `/state` 已返回的 `state.adapters`，即使 `/adapters` 未调用或失败也不会误报缺失。
 */
export function resolveAdapterPresence(
  appsQuery: { data?: AppConfigListResponse; error?: Error | null },
  adapterName: string,
  stateAdapters?: ReadonlyArray<AdapterLike>,
): AdapterPresenceState {
  const data = appsQuery.data;
  const adaptersLoadError =
    data?.adaptersError ?? (appsQuery.error ? toErrorText(appsQuery.error, zh.errors.loadHint) : null);
  const inState = Boolean(stateAdapters?.some((adapter) => adapter.name === adapterName));
  const inApps = Boolean(data?.adapters.some((adapter) => adapter.name === adapterName));
  return {
    adapterMissing: !inState && Boolean(data && !data.adaptersError && !inApps),
    adaptersLoadError,
  };
}

/** 读取指定适配器声明的布尔能力（优先 `/state` 随附能力，缺失时回退 `/adapters` 缓存）。 */
export function hasAdapterCapability(
  adapterName: string,
  capability: string,
  stateAdapters?: ReadonlyArray<AdapterLike>,
  appsAdapters?: ReadonlyArray<AdapterLike>,
): boolean {
  const fromState = stateAdapters?.find((item) => item.name === adapterName)?.capabilities?.[
    capability
  ];
  if (typeof fromState === 'boolean') return fromState;
  const fromApps = appsAdapters?.find((item) => item.name === adapterName)?.capabilities?.[
    capability
  ];
  return Boolean(fromApps);
}

/** 判断 `/overview` 是否已足够满足深度集成页（无需再额外请求 `/nodes/:id/apps`）。 */
export function canSatisfyNodeAppsFromOverview(
  overview: NodeOverviewResponse | undefined,
  opts?: { needsCapabilities?: boolean },
): boolean {
  if (!overview || overview.appConfigs === undefined) return false;
  if (!overview.reachable || !overview.state) return true;
  if (!opts?.needsCapabilities) return true;
  return overview.state.adapters.some((item) => item.capabilities !== undefined);
}

function backfillAppConfigsCache(
  queryClient: Pick<QueryClient, 'setQueryData'>,
  hubId: string,
  apps: ReadonlyArray<AppConfig>,
  setOpts?: { updatedAt?: number },
): void {
  // 按 rev 单调回填单应用缓存：防止旧列表覆盖刚保存的配置（#227/#232 B1），同版本保留精确对象引用
  for (const app of apps) {
    queryClient.setQueryData<AppConfig | undefined>(
      ['hubs', hubId, 'apps', app.app],
      (old) => (old && old.rev >= app.rev ? old : app),
      setOpts,
    );
  }
}

function writeBackHubAppsList(
  queryClient: Pick<QueryClient, 'setQueryData'>,
  hubId: string,
  list: AppConfigListResponse,
): AppConfigListResponse {
  queryClient.setQueryData(['hubs', hubId, 'apps'], list);
  backfillAppConfigsCache(queryClient, hubId, list.apps);
  return list;
}

/** 跳过 Worker 10 分钟 /adapters 缓存强刷一次应用与适配器列表。 */
export async function forceRefetchHubApps(
  queryClient: Pick<QueryClient, 'setQueryData'>,
  hubId: string,
): Promise<AppConfigListResponse> {
  const list = await fetchHubApps(hubId, { force: true });
  return writeBackHubAppsList(queryClient, hubId, list);
}

export const hubAppsQueryOptions = (hubId: string) =>
  queryOptions({
    queryKey: ['hubs', hubId, 'apps'],
    queryFn: async ({ client }) => writeBackHubAppsList(client, hubId, await fetchHubApps(hubId)),
    // /adapters 失败走 HTTP 200 + adaptersError 降级；带错结果不按 30s 缓存，切回/重探立刻重拉
    staleTime: (query) => (query.state.data?.adaptersError ? 0 : 30_000),
    retry: 1,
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
    staleTime: 60_000,
    enabled: Boolean(hubId && app),
  });

/** 将 `/overview` 返回的节点、控制面状态与模式预检回填进共享缓存，消除额外 `/nodes/:id`、`/state` 与 `/mode` 请求。 */
export function fillHubOverviewCaches(
  queryClient: Pick<QueryClient, 'setQueryData'>,
  hubId: string,
  data: NodeOverviewResponse,
  options?: { updatedAt?: number },
): void {
  const setOpts = options?.updatedAt !== undefined ? { updatedAt: options.updatedAt } : undefined;
  queryClient.setQueryData(['hubs', hubId], data.node, setOpts);
  queryClient.setQueryData<NodeStateResponse>(
    ['hubs', hubId, 'state'],
    {
      reachable: data.reachable,
      route: data.route,
      via: data.via,
      error: data.error,
      ...(data.epochStale ? { epochStale: data.epochStale } : {}),
      tls: data.tls,
      state: data.state,
    },
    setOpts,
  );
  if (data.mode) {
    queryClient.setQueryData(['hubs', hubId, 'mode'], data.mode, setOpts);
  }
  if (data.appConfigs) {
    backfillAppConfigsCache(queryClient, hubId, data.appConfigs, setOpts);
  }
}

/** 每个节点的 force overview 单调代际计数与在途合并，防止并发先发后到覆盖新结果（#232 B5）。 */
const overviewForceSeq = new Map<string, number>();
const overviewForceInflight = new Map<string, Promise<NodeOverviewResponse>>();

async function fetchHubOverviewForceCoalesced(
  queryClient: Pick<QueryClient, 'setQueryData'> & Partial<Pick<QueryClient, 'cancelQueries'>>,
  hubId: string,
): Promise<NodeOverviewResponse> {
  const existing = overviewForceInflight.get(hubId);
  if (existing) return existing;
  const seq = (overviewForceSeq.get(hubId) ?? 0) + 1;
  overviewForceSeq.set(hubId, seq);
  const run = (async () => {
    await queryClient.cancelQueries?.({ queryKey: ['hubs', hubId, 'overview'], exact: true });
    const fresh = await fetchHubOverview(hubId, { force: true });
    if (overviewForceSeq.get(hubId) === seq) {
      queryClient.setQueryData(['hubs', hubId, 'overview'], fresh);
      fillHubOverviewCaches(queryClient, hubId, fresh);
    }
    return fresh;
  })().finally(() => {
    if (overviewForceInflight.get(hubId) === run) {
      overviewForceInflight.delete(hubId);
    }
  });
  overviewForceInflight.set(hubId, run);
  return run;
}

/** 强制重拉一次 `/overview` 并回填共享缓存（只读刷新，合并并发在途请求）。 */
export async function refetchHubOverview(
  queryClient: Pick<QueryClient, 'setQueryData'> & Partial<Pick<QueryClient, 'cancelQueries'>>,
  hubId: string,
): Promise<void> {
  await fetchHubOverviewForceCoalesced(queryClient, hubId);
}

/** 节点探测结论的缓存键（结构见 `probeCache.ts`；写操作后由 `refreshHubRuntime` 清除该节点）。 */
export const HUB_PROBE_CACHE_KEY = ['hub-probe'] as const;

function mergeHubPreservingSummary(existing: Node | undefined, next: Node): Node {
  if (next.summary !== undefined || !existing?.summary) return next;
  return { ...next, summary: existing.summary };
}

/** 节点创建/修改后立即用响应对象回填 ['hubs', id]、['hubs'] 与 overview.node，减少整页阻塞 refetch。 */
export function writeBackHub(
  queryClient: Pick<QueryClient, 'setQueryData'>,
  node: Node,
): void {
  queryClient.setQueryData<Node | undefined>(['hubs', node.id], (old) =>
    mergeHubPreservingSummary(old, node),
  );
  queryClient.setQueryData<Node[] | undefined>(['hubs'], (old) => {
    if (!old) return old;
    let found = false;
    const updated = old.map((item) => {
      if (item.id !== node.id) return item;
      found = true;
      return mergeHubPreservingSummary(item, node);
    });
    return sortHubs(found ? updated : [...updated, node]);
  });
  queryClient.setQueryData<NodeOverviewResponse | undefined>(['hubs', node.id, 'overview'], (old) =>
    old ? { ...old, node: mergeHubPreservingSummary(old.node, node) } : old,
  );
}

/** 删除节点后立即从列表、工作区缓存与探活映射移除。 */
export function removeHubFromCache(
  queryClient: Pick<QueryClient, 'setQueryData' | 'removeQueries'>,
  hubId: string,
): void {
  queryClient.setQueryData<Node[] | undefined>(['hubs'], (old) =>
    old?.filter((item) => item.id !== hubId),
  );
  queryClient.removeQueries({ queryKey: ['hubs', hubId] });
  queryClient.setQueryData<Record<string, unknown> & { itemsById?: Record<string, unknown> } | undefined>(
    HUB_PROBE_CACHE_KEY,
    (old) => {
      if (!old?.itemsById || !(hubId in old.itemsById)) return old;
      const nextItems = { ...old.itemsById };
      delete nextItems[hubId];
      return { ...old, itemsById: nextItems };
    },
  );
}

/** 保存应用配置后直接回填单应用与列表缓存，并将 revisions 置为后台失效。 */
export function writeBackAppConfig(
  queryClient: Pick<QueryClient, 'setQueryData' | 'invalidateQueries'>,
  hubId: string,
  saved: AppConfig,
): void {
  queryClient.setQueryData(['hubs', hubId, 'apps', saved.app], saved);
  queryClient.setQueryData<AppConfigListResponse | undefined>(['hubs', hubId, 'apps'], (old) => {
    if (!old) return old;
    const exists = old.apps.some((item) => item.app === saved.app);
    return {
      ...old,
      apps: exists
        ? old.apps.map((item) => (item.app === saved.app ? saved : item))
        : [...old.apps, saved],
    };
  });
  void queryClient.invalidateQueries({
    queryKey: ['hubs', hubId, 'apps', saved.app, 'revisions'],
  });
}

/** 生效成功后同步将本地缓存的 appliedRev 对齐到 rev，消除“待生效”短暂回闪。 */
export function markAppConfigApplied(
  queryClient: Pick<QueryClient, 'setQueryData'>,
  hubId: string,
  app: string,
): void {
  const patch = (entry: AppConfig): AppConfig => ({
    ...entry,
    appliedRev: entry.rev,
    lastApplyError: null,
  });
  queryClient.setQueryData<AppConfig | null | undefined>(['hubs', hubId, 'apps', app], (old) =>
    old ? patch(old) : old,
  );
  queryClient.setQueryData<AppConfigListResponse | undefined>(['hubs', hubId, 'apps'], (old) => {
    if (!old) return old;
    return {
      ...old,
      apps: old.apps.map((item) => (item.app === app ? patch(item) : item)),
    };
  });
}

function isHubStateSubKey(query: { queryKey: readonly unknown[] }): boolean {
  return query.queryKey[0] === 'hubs' && query.queryKey[2] === 'state';
}

/**
 * 写操作后统一刷新工作区运行态（#227 范围收敛）：
 * - 首页探测缓存只移除当前节点 `itemsById[hubId]`，不再清掉全部 N 个节点；
 * - 绝不失效 `state`、`snapshot`、`mode`（由 `/overview` 回填）与 `['hubs', hubId]`；
 * - 支持通过 `scope.apps` 精确收窄应用配置失效范围，`invalidateHubsList: false` 跳过整表 `/nodes` 重拉。
 */
export async function refreshHubRuntime(
  queryClient: Pick<QueryClient, 'invalidateQueries' | 'setQueryData' | 'removeQueries'> &
    Partial<Pick<QueryClient, 'cancelQueries'>>,
  hubId: string,
  opts?: { force?: boolean; apps?: string[]; invalidateHubsList?: boolean },
): Promise<void> {
  // 首页探测缓存只删当前变更节点，避免回到首页时 N 台未改动节点全部重探
  queryClient.setQueryData<
    (Record<string, unknown> & { itemsById?: Record<string, unknown> }) | undefined
  >(HUB_PROBE_CACHE_KEY, (old) => {
    if (!old?.itemsById || !(hubId in old.itemsById)) return old;
    const nextItems = { ...old.itemsById };
    delete nextItems[hubId];
    return { ...old, itemsById: nextItems };
  });
  const global =
    opts?.invalidateHubsList === false
      ? Promise.resolve()
      : queryClient.invalidateQueries({ queryKey: ['hubs'], exact: true });
  let filled = false;
  if (opts?.force) {
    try {
      await fetchHubOverviewForceCoalesced(queryClient, hubId);
      filled = true;
    } catch {
      // force 直拉失败时退回失效，由挂载中的 Provider 重试。
    }
  }
  const appScope = opts?.apps ? new Set(opts.apps) : null;
  await Promise.all([
    global,
    queryClient.invalidateQueries({
      queryKey: ['hubs', hubId],
      predicate: (query) => {
        if (isHubStateSubKey(query)) return false; // 由 /overview 回填，不单独打 /state
        const sub = query.queryKey[2];
        // snapshot / mode / 单节点详情均由 10s 快照或 /overview 回填，写操作后不再重复失效
        if (sub === 'snapshot' || sub === 'mode' || sub === undefined) return false;
        if (filled && sub === 'overview') return false;
        if (appScope && sub === 'apps') {
          const appName = query.queryKey[3];
          return typeof appName === 'string' && appScope.has(appName);
        }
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
