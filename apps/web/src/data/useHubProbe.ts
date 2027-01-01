import { toErrorText } from '../i18n/errors';
/**
 * 节点探测（概览页与节点列表页共用）。
 *
 * 设计目标：
 * 1. **先列表后按节点并发探测**：`GET /nodes`（命中 D1 副本）与 `GET /certs/expiring` 并行秒出，
 *    各卡片立即显示；随后按节点并发请求 `POST /nodes/:id/probe`（浏览器并发池上限 6），快的先渲染。
 * 2. **只有三种用户可见状态**：探测中 / 在线 / 离线。
 *    - 尚未拿到本次结论时**丢弃 `/nodes` 租约状态**，呈现为「探测中…」；
 *    - 请求本身（5xx / 断网）失败才落到「未知」并展示错误横幅。
 * 3. **5 分钟内按节点复用**：进页面、切标签页、刷新浏览器都不重探；写操作后由 `refreshHubRuntime`
 *    清除该节点，新增节点只补探缺失项。
 * 4. **重探时保留上次结果**：过期或手动刷新时旧结论继续显示，新结论到达后原地替换。
 * 5. **仅复核离线节点**：存在离线节点时按 60s/120s/240s 最多自动复核 3 次，且只重探不可达节点。
 */
import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { useQuery, useQueryClient } from '@tanstack/react-query';
import type {
  ExpiringCertSummary,
  Node,
  NodeProbeApp,
  NodeProbeItem,
  NodeProbeProjection,
} from '@khc/contracts';
import { fmt, zh } from '../i18n/zh';
import { expiringCertsQueryOptions } from './certs';
import { probeHub } from './hubs';
import {
  PROBE_TTL_MS,
  readProbeCache,
  retainProbeCache,
  writeProbeCache,
  type ProbeCache,
} from './probeCache';
import { hubsQueryOptions } from './queries';
import { isAgentNotInstalled } from './channels';

/** 探测阶段：进行中 / 已拿到结论 / 请求本身全部失败 */
export type HubProbePhase = 'probing' | 'done' | 'failed';

/** 浏览器侧按节点并发探测池大小（防止单次打开过多并发连接）。 */
export const PROBE_CONCURRENCY = 6;

/** 离线节点的自动复核间隔，最多 3 次；过期重探或手动刷新后重新计数。 */
export const PROBE_RETRY_DELAYS_MS = [60_000, 120_000, 240_000] as const;

/** 第 attempt 次自动复核前的等待时长；null 表示不再复核。 */
export function nextProbeRetryDelay(attempt: number): number | null {
  return PROBE_RETRY_DELAYS_MS[attempt] ?? null;
}

/** 列表行 = 节点 + 本次探测是否有结论 */
export interface HubView extends Node {
  /** true 表示本次探测已给出结论；false 表示仍在探测或探测失败 */
  probed: boolean;
  /** 本次探测拿到的适配器实装/运行状态（/state 投影）；不可达或未上报时缺失 */
  apps?: NodeProbeApp[];
  /** 首页与 VM 概况同源的投影（应用/Peer/转发/证书与接入证书结论） */
  projection?: NodeProbeProjection;
  /** 本次探测拿到的节点 Agent 版本号（#254，零额外请求） */
  agentVersion?: string | null;
  /** 本次探测的错误原文（不可达时） */
  probeError?: string | null;
}

/** S-03：本次探测确认不可达、从未上线且不是鉴权错误 → 待接入（未安装 Agent），中性状态，不算离线。 */
export function hubNotInstalled(hub: HubView): boolean {
  return (
    hub.probed &&
    isAgentNotInstalled({
      reachable: hub.status === 'online' ? true : hub.status === 'offline' ? false : null,
      lastSeenAt: hub.lastSeenAt,
      error: hub.probeError,
    })
  );
}

/** 确认离线（有过上线记录的不可达节点）；待接入节点不算。 */
export function hubConfirmedOffline(hub: HubView): boolean {
  return hub.probed && hub.status === 'offline' && !hubNotInstalled(hub);
}

export interface HubStatusView {
  tone: 'ok' | 'danger' | 'neutral';
  label: string;
}

/**
 * 离线节点已失联天数：以最后一次成功探测（lastSeenAt）为基准。
 * - 在线 / 未探测 / 从未成功上线过 → null；
 * - 只对"本次探测确认不可达"的节点计算，避免把未知或过期租约当成失联。
 */
export function hubOutageDays(hub: HubView, nowMs = Date.now()): number | null {
  if (!hub.probed || hub.status !== 'offline' || !hub.lastSeenAt) return null;
  return Math.floor(Math.max(0, nowMs - hub.lastSeenAt * 1000) / 86_400_000);
}

/** 失联标记：≥1 天 →「已失联 N 天」；不足 1 天或从未上线 → null（仍显示「离线」）。 */
export function hubOutageLabel(hub: HubView, nowMs = Date.now()): string | null {
  if (!hub.probed || hub.status !== 'offline') return null;
  const days = hubOutageDays(hub, nowMs);
  return days !== null && days >= 1 ? fmt(zh.status.staleDays, { days }) : null;
}

/**
 * 状态徽标口径（唯一来源）：只有 在线 / 离线 / 探测中 / 未知 四种。
 *
 * 关键：不信任列表里的租约 status，是否有结论只看本次探测。
 */
export function hubStatusView(
  hub: HubView,
  phase: HubProbePhase,
  nowMs = Date.now(),
): HubStatusView {
  if (!hub.probed) {
    return phase === 'failed' || phase === 'done'
      ? { tone: 'neutral', label: zh.status.unknown }
      : { tone: 'neutral', label: zh.status.probing };
  }
  if (hub.status === 'online') return { tone: 'ok', label: zh.status.online };
  if (hubNotInstalled(hub)) return { tone: 'neutral', label: zh.status.notInstalledAgent };
  const outage = hubOutageLabel(hub, nowMs);
  return { tone: 'danger', label: outage ? `${zh.status.offline} · ${outage}` : zh.status.offline };
}

/** 把单节点探测结论增量同步进 ['hubs'] 列表与 ['hubs', id] 详情缓存 */
function syncSingleHubCache(
  queryClient: ReturnType<typeof useQueryClient>,
  item: NodeProbeItem,
  probedAt: number,
): void {
  const apply = <T extends { status: Node['status']; lastSeenAt: number | null }>(entry: T): T => ({
    ...entry,
    status: item.reachable ? 'online' : 'offline',
    lastSeenAt: item.lastSeenAt ?? (item.reachable ? probedAt : entry.lastSeenAt),
  });
  queryClient.setQueryData<Node[] | undefined>(['hubs'], (old) =>
    old?.map((entry) => (entry.id === item.id ? apply(entry) : entry)),
  );
  queryClient.setQueryData<Node | undefined>(['hubs', item.id], (old) =>
    old ? apply(old) : old,
  );
}

export function useHubProbe() {
  const queryClient = useQueryClient();
  const hubsQuery = useQuery(hubsQueryOptions());
  const expiringCertsQuery = useQuery({
    ...expiringCertsQueryOptions(),
    enabled: !hubsQuery.isError,
  });

  retainProbeCache(queryClient);
  const [results, setResults] = useState<Pick<ProbeCache, 'itemsById' | 'metaById'>>(() => {
    const { itemsById, metaById } = readProbeCache(queryClient);
    return { itemsById, metaById };
  });
  const [phase, setPhase] = useState<HubProbePhase>('probing');
  const [error, setError] = useState<string | null>(null);

  const hubsDataRef = useRef<Node[] | undefined>(hubsQuery.data);
  hubsDataRef.current = hubsQuery.data;
  const isHubsErrorRef = useRef<boolean>(hubsQuery.isError);
  isHubsErrorRef.current = hubsQuery.isError;
  const resultsRef = useRef(results);
  resultsRef.current = results;
  const refetchCertsRef = useRef(expiringCertsQuery.refetch);
  refetchCertsRef.current = expiringCertsQuery.refetch;

  const mountedRef = useRef(true);
  const runIdRef = useRef(0);
  const runningIdsRef = useRef<Set<string>>(new Set());
  const retryTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const runProbeRef = useRef<(opts?: { force?: boolean; onlyOffline?: boolean }) => Promise<void>>(
    async () => {},
  );

  const clearRetry = useCallback(() => {
    if (retryTimerRef.current !== null) {
      clearTimeout(retryTimerRef.current);
      retryTimerRef.current = null;
    }
  }, []);

  // 等待时长从上一轮结束时刻起算，所以离开页面再回来不会重置节奏。
  const scheduleRetry = useCallback(() => {
    clearRetry();
    if (!mountedRef.current) return;
    const nodes = hubsDataRef.current ?? [];
    const { retry } = readProbeCache(queryClient);
    if (!nodes.some((node) => resultsRef.current.itemsById[node.id]?.reachable === false)) {
      if (retry.attempt > 0) {
        writeProbeCache(queryClient, (cache) => ({ ...cache, retry: { attempt: 0, at: 0 } }));
      }
      return;
    }
    const delay = nextProbeRetryDelay(retry.attempt);
    if (delay === null) return;
    retryTimerRef.current = setTimeout(
      () => {
        retryTimerRef.current = null;
        writeProbeCache(queryClient, (cache) => ({
          ...cache,
          retry: { attempt: cache.retry.attempt + 1, at: Date.now() },
        }));
        void runProbeRef.current({ force: true, onlyOffline: true });
      },
      Math.max(0, retry.at + delay - Date.now()),
    );
  }, [clearRetry, queryClient]);

  const runProbe = useCallback(
    async ({ force = false, onlyOffline = false }: { force?: boolean; onlyOffline?: boolean } = {}) => {
      const nodes = hubsDataRef.current;
      if (nodes === undefined) {
        if (isHubsErrorRef.current) {
          setPhase('done');
          setError(null);
        } else {
          setPhase('probing');
        }
        return;
      }

      if (nodes.length === 0) {
        resultsRef.current = { itemsById: {}, metaById: {} };
        setResults(resultsRef.current);
        setPhase('done');
        setError(null);
        clearRetry();
        return;
      }

      const cache = readProbeCache(queryClient);
      const now = Date.now();
      let targetIds = nodes
        .filter((node) => {
          if (onlyOffline) return !cache.itemsById[node.id]?.reachable;
          if (force) return true;
          const meta = cache.metaById[node.id];
          return !cache.itemsById[node.id] || !meta || now - meta.at >= PROBE_TTL_MS;
        })
        .map((node) => node.id);

      // 手动刷新，或离线结论已过期重探：自动复核重新计数。
      if (
        !onlyOffline &&
        (force || targetIds.some((id) => cache.itemsById[id]?.reachable === false))
      ) {
        clearRetry();
        writeProbeCache(queryClient, (current) => ({ ...current, retry: { attempt: 0, at: now } }));
      }

      if (force && !onlyOffline) {
        runIdRef.current += 1;
        runningIdsRef.current.clear();
        void refetchCertsRef.current();
      } else {
        targetIds = targetIds.filter((id) => !runningIdsRef.current.has(id));
      }

      if (targetIds.length === 0) {
        if (runningIdsRef.current.size === 0) {
          setPhase('done');
          scheduleRetry();
        }
        return;
      }

      const myRunId = runIdRef.current;
      for (const id of targetIds) {
        runningIdsRef.current.add(id);
      }
      setPhase('probing');
      setError(null);

      let cursor = 0;
      let successCount = 0;
      let firstError: string | null = null;
      const concurrency = Math.min(PROBE_CONCURRENCY, targetIds.length);

      const worker = async (): Promise<void> => {
        while (cursor < targetIds.length) {
          if (!mountedRef.current || myRunId !== runIdRef.current) return;
          const id = targetIds[cursor];
          cursor += 1;
          if (!id) continue;
          try {
            const res = await probeHub(id);
            if (!mountedRef.current || myRunId !== runIdRef.current) return;
            successCount += 1;
            const meta = { probedAt: res.probedAt, at: Date.now() };
            resultsRef.current = {
              itemsById: { ...resultsRef.current.itemsById, [res.node.id]: res.node },
              metaById: { ...resultsRef.current.metaById, [res.node.id]: meta },
            };
            setResults(resultsRef.current);
            // 基于最新缓存合并，避免把写操作期间已移除的节点结论带回去。
            writeProbeCache(queryClient, (current) => ({
              ...current,
              itemsById: { ...current.itemsById, [res.node.id]: res.node },
              metaById: { ...current.metaById, [res.node.id]: meta },
            }));
            syncSingleHubCache(queryClient, res.node, res.probedAt);
          } catch (caught) {
            if (!mountedRef.current || myRunId !== runIdRef.current) return;
            firstError ??= toErrorText(caught, zh.overview.probeFailedHint);
          } finally {
            // 仅本轮仍为最新轮次时移除 running 标记，避免被强刷作废的旧 worker 误删新一轮的标记（#226）
            if (myRunId === runIdRef.current) {
              runningIdsRef.current.delete(id);
            }
          }
        }
      };

      await Promise.all(Array.from({ length: concurrency }, worker));
      if (!mountedRef.current || myRunId !== runIdRef.current) return;

      // 本轮有节点不可达（或请求失败）时，从现在起算下一次自动复核。
      if (targetIds.some((id) => firstError !== null || !resultsRef.current.itemsById[id]?.reachable)) {
        writeProbeCache(queryClient, (current) => ({
          ...current,
          retry: { ...current.retry, at: Date.now() },
        }));
      }

      if (runningIdsRef.current.size === 0) {
        setError(firstError);
        setPhase(firstError !== null && successCount === 0 ? 'failed' : 'done');
        scheduleRetry();
      }
    },
    [queryClient, scheduleRetry, clearRetry],
  );
  runProbeRef.current = runProbe;

  const probe = useCallback(
    async (options?: { force?: boolean }) => {
      await runProbe({ force: options?.force ?? false });
    },
    [runProbe],
  );

  // mounted 必须先于触发探测注册：StrictMode 重挂载时清理运行状态并递增代际计数。
  useEffect(() => {
    mountedRef.current = true;
    const runningIds = runningIdsRef.current;
    return () => {
      mountedRef.current = false;
      runIdRef.current += 1;
      runningIds.clear();
      clearRetry();
    };
  }, [clearRetry]);

  // 节点列表就绪或节点 ID 集合变化时按节点并发探测（仅关注 ID 变化，不被单卡写回 status/lastSeenAt 递归重触发）。
  const hasHubsData = hubsQuery.data !== undefined;
  const hubsIdsKey = useMemo(
    () => (hubsQuery.data ?? []).map((node) => node.id).join('\0'),
    [hubsQuery.data],
  );

  useEffect(() => {
    if (!hasHubsData && !hubsQuery.isError) return;
    void runProbe();
  }, [hasHubsData, hubsIdsKey, hubsQuery.isError, runProbe]);

  // 回到前台：只重探已过期的节点，未过期时仅续上离线复核计时。
  useEffect(() => {
    const onVisibility = () => {
      if (document.visibilityState === 'visible') void runProbe();
    };
    document.addEventListener('visibilitychange', onVisibility);
    return () => document.removeEventListener('visibilitychange', onVisibility);
  }, [runProbe]);

  const hubs = useMemo<HubView[]>(() => {
    const list = hubsQuery.data ?? [];
    return list.map((node) => {
      const hit = results.itemsById[node.id];
      // 没有本次探测结论时，丢弃列表里的租约 status，统一呈现"探测中…"或失败"未知"。
      if (!hit) return { ...node, status: 'unknown' as const, probed: false };
      return {
        ...node,
        status: hit.reachable ? ('online' as const) : ('offline' as const),
        lastSeenAt:
          hit.lastSeenAt ??
          (hit.reachable ? (results.metaById[node.id]?.probedAt ?? node.lastSeenAt) : node.lastSeenAt),
        probed: true,
        probeError: hit.error,
        apps: hit.apps,
        agentVersion: hit.agentVersion ?? null,
        ...(hit.projection ? { projection: hit.projection } : {}),
      };
    });
  }, [hubsQuery.data, results]);

  // 页面上标注的探测时间取最旧的一条结论，不把个别节点的复核说成整页已更新。
  const probedAt = useMemo(() => {
    const times = (hubsQuery.data ?? []).flatMap((node) => {
      const meta = results.metaById[node.id];
      return meta && results.itemsById[node.id] ? [meta.probedAt] : [];
    });
    return times.length > 0 ? Math.min(...times) : null;
  }, [hubsQuery.data, results]);

  const counts = useMemo(() => {
    const online = hubs.filter((hub) => hub.status === 'online').length;
    const offline = hubs.filter(hubConfirmedOffline).length;
    const notInstalled = hubs.filter(hubNotInstalled).length;
    return { online, offline, notInstalled, total: hubs.length };
  }, [hubs]);

  return {
    hubs,
    hubsQuery,
    phase,
    error,
    probe,
    counts,
    probedAt,
    expiringCerts: (expiringCertsQuery.data ?? []) as ExpiringCertSummary[],
    expiringCertsFresh: expiringCertsQuery.isFetchedAfterMount && !expiringCertsQuery.isStale,
  };
}
