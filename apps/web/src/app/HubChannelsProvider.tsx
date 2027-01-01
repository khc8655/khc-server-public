import {
  createContext,
  useCallback,
  useContext,
  useEffect,
  useRef,
  useState,
  type ReactNode,
} from 'react';
import {
  useQuery,
  useQueryClient,
  type UseQueryResult,
} from '@tanstack/react-query';
import type { AppConfig, Node, NodeOverviewResponse, NodeStateResponse } from '@khc/contracts';
import { useHubSnapshot, type SnapshotObservation } from '../data/snapshot';
import {
  controlProbeRetryDelayMs,
  deriveHubChannels,
  isAuthErrorText,
  type HubChannels,
} from '../data/channels';
import { fetchHubOverview } from '../data/hubs';
import {
  canSatisfyNodeAppsFromOverview,
  fillHubOverviewCaches,
  hasAdapterCapability,
  hubAppsQueryOptions,
  hubOverviewQueryOptions,
  hubStateQueryOptions,
  refreshHubRuntime,
  resolveAdapterPresence,
  useMarkHubReachable,
  type AdapterLike,
} from '../data/queries';
import { setHubWriteGuard } from '../data/writeGuard';
import { Banner, Button, ConnectionPill } from '../ui';
import { zh, fmt } from '../i18n/zh';
import { formatStamp } from '../i18n/format';
import { channelRows, connectionState } from '../apps/host-ops/connectionState';

interface HubChannelsContextValue {
  hubId: string;
  stateQuery: UseQueryResult<NodeStateResponse, Error>;
  overviewQuery: UseQueryResult<NodeOverviewResponse, Error>;
  runtimePending: boolean;
  runtimeError: Error | null;
  refreshRuntime: (opts?: { force?: boolean }) => Promise<void>;
  /** 动作返回 taskId 时主动开启 10s 快照任务轮询（#232 B2）。 */
  notifyTaskStarted: () => void;
  /** 当前页面是否处于自动轮询模式（区分非指标页「最近 hh:mm」与停表「自动刷新已暂停」，#232 B3）。 */
  autoPollEnabled: boolean;
  live: SnapshotObservation;
  channels: HubChannels;
}

export const HubChannelsContext = createContext<HubChannelsContextValue | null>(null);

export function HubChannelsProvider({
  hubId,
  pathname: pathnameProp,
  children,
}: {
  hubId: string;
  pathname?: string;
  children: ReactNode;
}) {
  const queryClient = useQueryClient();

  // 工作区单一取数入口：始终通过 /overview 获取节点详情、控制面状态与 D1 摘要，并回填共享缓存。
  const baseOverviewOptions = hubOverviewQueryOptions(hubId);
  const overviewQuery = useQuery({
    ...baseOverviewOptions,
    queryFn: async () => {
      const data = await fetchHubOverview(hubId);
      fillHubOverviewCaches(queryClient, hubId, data);
      return data;
    },
    enabled: Boolean(hubId),
  });

  // 仅当本次挂载已拉取到实时 /overview 或内存缓存未过期时才采信连通性与写闸门，
  // 避免从 localStorage 恢复的陈旧 overview 放行写操作或伪造「在线 / 刚刚」（#226）。
  const overviewLive = overviewQuery.isFetchedAfterMount || !overviewQuery.isStale;

  useEffect(() => {
    const data = overviewQuery.data;
    if (!data || !overviewLive) return;
    fillHubOverviewCaches(queryClient, hubId, data);
  }, [hubId, overviewLive, overviewQuery.data, queryClient]);

  // stateQuery 只作禁用状态缓存订阅（由 overview 回填），页面不得调用 stateQuery.refetch()。
  const stateQuery = useQuery({
    ...hubStateQueryOptions(hubId),
    enabled: false,
  });

  const pathname =
    pathnameProp ?? (typeof window !== 'undefined' ? window.location.pathname : '');
  // 10s 快照轮询仅在节点概况页、主机运维页或存在运行中任务时开启（#227/#232 R1/B2）
  const isMetricsRoute = (() => {
    const parts = pathname.split('/').filter(Boolean);
    if (parts[0] !== 'hubs' || !parts[1]) return true;
    return parts.length === 2 || parts[2] === 'ops';
  })();
  // B2：动作在非指标页返回 taskId 时主动开启轮询，直到快照回报无运行中任务后自动收敛停止
  const [taskWatchActive, setTaskWatchActive] = useState(false);
  const [liveHasRunningTasks, setLiveHasRunningTasks] = useState<boolean | null>(null);
  useEffect(() => {
    setTaskWatchActive(false);
    setLiveHasRunningTasks(null);
  }, [hubId]);

  const overviewHasRunningTasks = Boolean(
    overviewQuery.data?.state?.tasks?.items?.some(
      (task) => task.state === 'pending' || task.state === 'running',
    ),
  );
  // 优先采用更实时快照里的任务状态判断，避免任务在快照里已结束却仍空转到 60 次上限（#232 B2）
  const hasRunningTasks =
    taskWatchActive || (liveHasRunningTasks !== null ? liveHasRunningTasks : overviewHasRunningTasks);
  const autoPollEnabled = isMetricsRoute || hasRunningTasks;
  // #232 R1：等待 /overview 返回后再启用 /snapshot，任何冷入口都能复用首帧、彻底消除 t=0 重复 /snapshot
  const live = useHubSnapshot(hubId, {
    pollActive: autoPollEnabled && !overviewQuery.isPending,
    seedState: overviewLive ? overviewQuery.data?.state : undefined,
  });

  useEffect(() => {
    const snapTasks = live.snapshot?.tasks;
    if (!snapTasks) return;
    const running = Boolean(
      snapTasks.items?.some((task) => task.state === 'pending' || task.state === 'running'),
    );
    setLiveHasRunningTasks(running);
    // 收到最新一帧真实轮询快照且不再有运行中任务时，关闭手动任务监视开关
    if (!running && live.pollCount > 0) {
      setTaskWatchActive(false);
    }
  }, [live.pollCount, live.snapshot?.tasks]);

  const notifyTaskStarted = useCallback(() => {
    setTaskWatchActive(true);
    setLiveHasRunningTasks(true);
    live.restart();
  }, [live]);
  useMarkHubReachable(hubId, overviewLive ? overviewQuery.data?.reachable : undefined);

  const listHubStatus =
    queryClient.getQueryData<Node[]>(['hubs'])?.find((node) => node.id === hubId)?.status ?? null;
  const knownStatus = overviewQuery.data?.node?.status ?? listHubStatus;

  const channels = deriveHubChannels({
    controlReachable: overviewLive
      ? (overviewQuery.data?.reachable ?? stateQuery.data?.reachable ?? null)
      : null,
    controlError: overviewLive
      ? (overviewQuery.data?.error ?? stateQuery.data?.error ?? null)
      : null,
    live,
    knownStatus,
    lastSeenAt: overviewQuery.data?.node ? overviewQuery.data.node.lastSeenAt : undefined,
  });

  // 控制面探测失败后，按退避阶梯自动补探 /overview（仅前台可见时运行；切回前台时重置再探），
  // 同时兼顾有/无 /snapshot 的页面，避免非指标页一抖就死锁离线。
  const attempts = useRef(0);
  const [tabHidden, setTabHidden] = useState(() =>
    typeof document !== 'undefined' ? document.hidden : false,
  );
  useEffect(() => {
    attempts.current = 0;
  }, [hubId]);

  const controlReachable = overviewQuery.data?.reachable;
  const controlError = overviewQuery.data?.error ?? null;
  const lastSeenAt = overviewQuery.data?.node?.lastSeenAt;
  const failed = overviewQuery.isError;
  const hasLiveFrame =
    (live.status === 'live' || live.status === 'stopped' || live.status === 'fallback') &&
    live.snapshot !== null;
  const lastFrameTs = live.snapshot?.ts ?? null;

  // 若控制面从不可达恢复为可达，且当前应用的 /apps 缓存带着 adaptersError 或错误态，顺便自动重拉一次
  const prevReachableRef = useRef<boolean | null | undefined>(undefined);
  useEffect(() => {
    const prev = prevReachableRef.current;
    prevReachableRef.current = controlReachable;
    if (!hubId || controlReachable !== true || prev === true) return;
    const appsState = queryClient.getQueryState<{ adaptersError?: string | null }>([
      'hubs',
      hubId,
      'apps',
    ]);
    if (appsState?.status === 'error' || appsState?.data?.adaptersError) {
      void queryClient.invalidateQueries({ queryKey: ['hubs', hubId, 'apps'], exact: true });
    }
  }, [controlReachable, hubId, queryClient]);

  useEffect(() => {
    if (!hubId || typeof document === 'undefined') return;
    const onVisibility = () => {
      const hiddenNow = document.hidden;
      setTabHidden(hiddenNow);
      if (
        !hiddenNow &&
        (controlReachable === false || failed) &&
        !isAuthErrorText(controlError) &&
        !overviewQuery.isFetching
      ) {
        attempts.current = 0;
        void overviewQuery.refetch();
      }
    };
    document.addEventListener('visibilitychange', onVisibility);
    return () => document.removeEventListener('visibilitychange', onVisibility);
  }, [controlError, controlReachable, failed, hubId, overviewQuery.isFetching, overviewQuery.refetch]);

  useEffect(() => {
    if (!hubId || tabHidden) return;
    if (controlReachable === true || (!failed && controlReachable == null)) {
      attempts.current = 0;
      return;
    }
    const delay = controlProbeRetryDelayMs({
      attempts: attempts.current,
      controlReachable,
      controlError,
      hasLiveFrame,
      fetching: overviewQuery.isFetching,
      failed,
      lastSeenAt,
    });
    if (delay === null) return;
    const retry = () => {
      attempts.current += 1;
      void overviewQuery.refetch();
    };
    if (delay === 0) {
      retry();
      return;
    }
    const timer = setTimeout(retry, delay);
    return () => clearTimeout(timer);
  }, [
    controlError,
    controlReachable,
    failed,
    hasLiveFrame,
    hubId,
    lastFrameTs,
    lastSeenAt,
    overviewQuery.isFetching,
    overviewQuery.refetch,
    tabHidden,
  ]);

  const { canApply, control, presence } = channels;

  useEffect(() => {
    setHubWriteGuard(
      control.reachable === false
        ? {
            hubId,
            canMutate: false,
            reason:
              presence === 'not-installed'
                ? zh.channels.notInstalledWriteReason
                : zh.channels.controlFailed,
          }
        : null,
    );
    return () => setHubWriteGuard(null);
  }, [canApply, control.reachable, hubId, presence]);

  const refreshRuntime = useCallback(
    async (opts?: { force?: boolean }) => {
      if (!hubId) return;
      await refreshHubRuntime(queryClient, hubId, opts);
    },
    [hubId, queryClient],
  );

  return (
    <HubChannelsContext.Provider
      value={{
        hubId,
        stateQuery,
        overviewQuery,
        runtimePending: overviewQuery.isPending,
        runtimeError: overviewQuery.error,
        refreshRuntime,
        notifyTaskStarted,
        autoPollEnabled,
        live,
        channels,
      }}
    >
      {children}
    </HubChannelsContext.Provider>
  );
}

export function useHubChannelsContext(): HubChannelsContextValue {
  const value = useContext(HubChannelsContext);
  if (!value) throw new Error('useHubChannelsContext 必须在 HubChannelsProvider 内使用');
  return value;
}

export function useOptionalHubChannelsContext(): HubChannelsContextValue | null {
  return useContext(HubChannelsContext);
}

/**
 * 深度集成页统一的节点应用配置与适配器视图：
 * 优先复用 `/overview` 已返回的 `appConfigs` 与 `state.adapters`（零多余跨海 `/adapters` 连接）；
 * 仅在 `/overview` 未携带（旧 Agent / 老 mock）时按需拉取 `/nodes/:id/apps`。
 */
export function useNodeAppsSummary(options?: { needsCapabilities?: boolean }) {
  const { hubId, overviewQuery, stateQuery } = useHubChannelsContext();
  const satisfied = canSatisfyNodeAppsFromOverview(overviewQuery.data, options);
  const appsQuery = useQuery({
    ...hubAppsQueryOptions(hubId),
    enabled: Boolean(hubId) && !overviewQuery.isPending && !satisfied,
  });
  const stateAdapters = (stateQuery.data?.state?.adapters ?? []) as ReadonlyArray<AdapterLike>;
  const appConfigs: AppConfig[] =
    overviewQuery.data?.appConfigs ?? appsQuery.data?.apps ?? [];
  const hasAppsError = appsQuery.isError;
  const isLoading = overviewQuery.isPending || (!satisfied && appsQuery.isLoading);
  const isFetching = appsQuery.isFetching;

  const hasAdapter = (name: string) =>
    stateAdapters.some((item) => item.name === name) ||
    Boolean(appsQuery.data?.adapters.some((item) => item.name === name));

  const hasCapability = (name: string, capability: string) =>
    hasAdapterCapability(name, capability, stateAdapters, appsQuery.data?.adapters);

  const presenceOf = (name: string) =>
    resolveAdapterPresence(appsQuery, name, stateAdapters);

  return {
    appsQuery,
    appConfigs,
    stateAdapters,
    hasAppsError,
    isLoading,
    isFetching,
    hasAdapter,
    hasCapability,
    presenceOf,
  };
}

/**
 * 页头的统一连接指示数据：三态 + 每类数据走控制面说明。
 */
export function useConnectionIndicator(): {
  state: { label: string; tone: 'ok' | 'warn' | 'neutral' | 'danger' };
  rows: ReadonlyArray<{ name: string; channel: string }>;
} {
  const { channels } = useHubChannelsContext();
  const state = connectionState(channels);
  return { state: { label: state.label, tone: state.tone }, rows: channelRows() };
}

/** 当前数据的来源与时间。 */
function useSnapshotStatus(): { text: string; title: string } {
  const { autoPollEnabled, live, overviewQuery } = useHubChannelsContext();
  const snapshotAt = live.receivedAt ?? 0;
  const overviewAt = overviewQuery.dataUpdatedAt ?? 0;
  const latestMs = Math.max(snapshotAt, overviewAt);
  const timeText = latestMs > 0 ? formatStamp(latestMs) : null;

  let text: string;
  if (live.mode === 'none' || !autoPollEnabled) {
    // #232 B3：非指标页不开启 10s 轮询，顶栏显示「最近 hh:mm」而非误报「自动刷新已暂停」或「10s 快照」
    text = timeText ? fmt(zh.snapshot.updatedAt, { time: timeText }) : zh.snapshot.noData;
  } else if (live.status === 'stopped') {
    text = timeText ? `${zh.snapshot.stoppedShort} · ${timeText}` : zh.snapshot.stoppedShort;
  } else if (live.status === 'fallback') {
    text = timeText ? `${zh.snapshot.unavailableShort} · ${timeText}` : zh.snapshot.unavailableShort;
  } else {
    text = timeText ? `${zh.snapshot.modeForward} · ${timeText}` : zh.snapshot.modeForward;
  }

  const title =
    live.status === 'fallback' && live.error
      ? fmt(zh.snapshot.unavailable, { reason: live.error })
      : zh.snapshot.refreshTitle;

  return { text, title };
}

/**
 * 同步状态与统一刷新入口（节点工作区唯一的整页刷新）：
 * 点击时同时强制刷新控制面 `/overview?force=1`（含 Peer 在线状态、站点与服务）并重置 10s 自动快照预算。
 */
export function HubRefreshControl({ status }: { status: { text: string; title: string } }) {
  const { live, overviewQuery, refreshRuntime } = useHubChannelsContext();
  const [pending, setPending] = useState(false);
  const busy = pending || overviewQuery.isFetching;

  const handleRefresh = () => {
    if (busy) return;
    setPending(true);
    if (live.mode !== 'none') live.restart();
    void refreshRuntime({ force: true }).finally(() => setPending(false));
  };

  return (
    <div className="ui-page-sync">
      <span className="ui-page-sync-text" title={status.title}>
        {status.text}
      </span>
      <Button
        label={busy ? zh.snapshot.refreshing : zh.snapshot.refresh}
        icon="refresh"
        size="sm"
        loading={busy}
        onClick={handleRefresh}
      />
    </div>
  );
}

/** 节点工作区顶栏（手机为内容区首行）：连接通道指示 + 同步状态 + 刷新。 */
export function HubHeaderStatus() {
  const connection = useConnectionIndicator();
  const status = useSnapshotStatus();
  return (
    <>
      <ConnectionPill connection={{ ...connection, note: status.text }} />
      <HubRefreshControl status={status} />
    </>
  );
}

/**
 * 节点离线横幅（S-05）：离线时全工作区只有这一条，各页面不再自己叠加离线横幅。
 * 标题带「数据截至」时间（节点最近一次上线），控制面原始错误折进「详情」。
 * 只在确认离线时出现：探测中不误报，待接入（未安装 Agent）由概况页的中性提示负责。
 */
export function HubReadOnlyNotice() {
  const { channels, overviewQuery, refreshRuntime } = useHubChannelsContext();
  if (channels.presence !== 'offline') return null;
  const lastSeenAt = overviewQuery.data?.node?.lastSeenAt ?? null;
  const title = lastSeenAt
    ? fmt(zh.channels.offlineTitleAt, { time: formatStamp(lastSeenAt * 1000) })
    : zh.channels.controlUnavailableTitle;
  return (
    <div className="ui-hub-notice">
      <Banner
        tone="danger"
        title={title}
        description={zh.channels.controlUnavailableDesc}
        detail={channels.control.error ?? undefined}
        action={
          <Button
            label={zh.channels.retryControl}
            size="sm"
            loading={overviewQuery.isFetching}
            onClick={() => void refreshRuntime()}
          />
        }
      />
    </div>
  );
}
