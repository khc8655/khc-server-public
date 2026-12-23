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
 * 3. **30 秒内按节点复用**：概览 ↔ 列表来回切换直接复用缓存；写操作后由 `refreshHubRuntime` 清除，
 *    回首页强制重探；列表新增节点只补探缺失项。
 * 4. **仅复核离线节点**：存在离线节点时按 60s/120s/240s 最多自动复核 3 次，且只重探不可达节点。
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
import { HUB_PROBE_CACHE_KEY, hubsQueryOptions } from './queries';
import { isAgentNotInstalled } from './channels';

/** 探测阶段：进行中 / 已拿到结论 / 请求本身全部失败 */
export type HubProbePhase = 'probing' | 'done' | 'failed';

/** 浏览器侧按节点并发探测池大小（防止单次打开过多并发连接）。 */
export const PROBE_CONCURRENCY = 6;

/** 结果复用窗口：避免概览与列表来回切换时重复探测 */
export const PROBE_TTL_MS = 30_000;
const PROBE_CACHE_KEY = HUB_PROBE_CACHE_KEY;

/**
 * 离线节点的有节制自动复核：5s → 15s → 30s → 60s → 60s，最多 5 次。
 * 首探遇到弱网抖动时 5 秒即可自愈，节点真失联时再逐步拉长并停手；恢复、切回前台或手动刷新即重置。
 */
export const PROBE_RETRY_DELAYS_MS = [5_000, 15_000, 30_000, 60_000, 60_000] as const;

/** 第 attempt 次自动复核前的等待时长；null 表示不再复核。 */
export function nextProbeRetryDelay(attempt: number): number | null {
  return PROBE_RETRY_DELAYS_MS[attempt] ?? null;
}

interface ProbeCache {
  itemsById: Record<string, NodeProbeItem>;
  probedAt: number | null;
  at: number;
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

  const initialCache = useMemo(() => {
    const cached = queryClient.getQueryData<ProbeCache>(PROBE_CACHE_KEY);
    return cached && Date.now() - cached.at < PROBE_TTL_MS ? cached : null;
  }, [queryClient]);

  const [itemsById, setItemsById] = useState<Record<string, NodeProbeItem>>(
    () => initialCache?.itemsById ?? {},
  );
  const [probedAt, setProbedAt] = useState<number | null>(() => initialCache?.probedAt ?? null);
  const [phase, setPhase] = useState<HubProbePhase>('probing');
  const [error, setError] = useState<string | null>(null);

  const hubsDataRef = useRef<Node[] | undefined>(hubsQuery.data);
  hubsDataRef.current = hubsQuery.data;
  const isHubsErrorRef = useRef<boolean>(hubsQuery.isError);
  isHubsErrorRef.current = hubsQuery.isError;
  const itemsByIdRef = useRef<Record<string, NodeProbeItem>>(itemsById);
  itemsByIdRef.current = itemsById;
  const probedAtRef = useRef<number | null>(probedAt);
  probedAtRef.current = probedAt;
  const refetchCertsRef = useRef(expiringCertsQuery.refetch);
  refetchCertsRef.current = expiringCertsQuery.refetch;

  const mountedRef = useRef(true);
  const runIdRef = useRef(0);
  const runningIdsRef = useRef<Set<string>>(new Set());
  const retryAttemptRef = useRef(0);
  const retryTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const lastRunAtRef = useRef(0);
  const runProbeRef = useRef<(opts?: { force?: boolean; onlyOffline?: boolean }) => Promise<void>>(
    async () => {},
  );

  const clearRetry = useCallback(() => {
    if (retryTimerRef.current !== null) {
      clearTimeout(retryTimerRef.current);
      retryTimerRef.current = null;
    }
  }, []);

  const scheduleRetry = useCallback(() => {
    if (!mountedRef.current) return;
    clearRetry();
    const delay = nextProbeRetryDelay(retryAttemptRef.current);
    if (delay === null) return;
    retryTimerRef.current = setTimeout(() => {
      retryTimerRef.current = null;
      retryAttemptRef.current += 1;
      void runProbeRef.current({ force: true, onlyOffline: true });
    }, delay);
  }, [clearRetry]);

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
        setItemsById({});
        itemsByIdRef.current = {};
        setPhase('done');
        setError(null);
        lastRunAtRef.current = Date.now();
        clearRetry();
        return;
      }

      const cached = queryClient.getQueryData<ProbeCache>(PROBE_CACHE_KEY);
      const cacheFresh = Boolean(cached && Date.now() - cached.at < PROBE_TTL_MS);

      let targetIds: string[];
      if (onlyOffline) {
        targetIds = nodes
          .filter((node) => {
            const cur = itemsByIdRef.current[node.id];
            return !cur || !cur.reachable;
          })
          .map((node) => node.id);
      } else if (force) {
        targetIds = nodes.map((node) => node.id);
      } else if (cacheFresh && cached) {
        if (Object.keys(itemsByIdRef.current).length === 0 && Object.keys(cached.itemsById).length > 0) {
          itemsByIdRef.current = cached.itemsById;
          setItemsById(cached.itemsById);
          if (cached.probedAt !== null) {
            probedAtRef.current = cached.probedAt;
            setProbedAt(cached.probedAt);
          }
        }
        targetIds = nodes
          .filter((node) => !(node.id in cached.itemsById) || !cached.itemsById[node.id]?.reachable)
          .map((node) => node.id);
      } else {
        targetIds = nodes.map((node) => node.id);
      }

      if (force && !onlyOffline) {
        runIdRef.current += 1;
        runningIdsRef.current.clear();
        const nextMap = { ...itemsByIdRef.current };
        for (const id of targetIds) {
          delete nextMap[id];
        }
        itemsByIdRef.current = nextMap;
        setItemsById(nextMap);
        void refetchCertsRef.current();
      } else {
        targetIds = targetIds.filter((id) => !runningIdsRef.current.has(id));
      }

      if (targetIds.length === 0) {
        if (runningIdsRef.current.size === 0) {
          setPhase('done');
          setError(null);
          lastRunAtRef.current = cached?.at ?? Date.now();
          if (nodes.some((node) => itemsByIdRef.current[node.id]?.reachable === false)) {
            scheduleRetry();
          } else {
            retryAttemptRef.current = 0;
            clearRetry();
          }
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
            const nextMap = { ...itemsByIdRef.current, [res.node.id]: res.node };
            itemsByIdRef.current = nextMap;
            setItemsById(nextMap);
            probedAtRef.current = res.probedAt;
            setProbedAt(res.probedAt);
            queryClient.setQueryData<ProbeCache>(PROBE_CACHE_KEY, {
              itemsById: nextMap,
              probedAt: res.probedAt,
              at: Date.now(),
            });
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

      if (runningIdsRef.current.size === 0) {
        lastRunAtRef.current = Date.now();
        if (firstError !== null && successCount === 0) {
          setError(firstError);
          setPhase('failed');
        } else if (firstError !== null) {
          setError(firstError);
          setPhase('done');
        } else {
          setError(null);
          setPhase('done');
        }

        const latestNodes = hubsDataRef.current ?? [];
        if (latestNodes.some((node) => itemsByIdRef.current[node.id]?.reachable === false)) {
          scheduleRetry();
        } else if (firstError === null) {
          retryAttemptRef.current = 0;
          clearRetry();
        }
      }
    },
    [queryClient, scheduleRetry, clearRetry],
  );
  runProbeRef.current = runProbe;

  // 手动/首次探测：重置自动复核计数，避免与用户操作叠加。
  const probe = useCallback(
    async (options?: { force?: boolean }) => {
      clearRetry();
      retryAttemptRef.current = 0;
      await runProbe({ force: options?.force ?? false });
    },
    [clearRetry, runProbe],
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

  // 回到前台且超过 60 秒全量复核；若当前仍有离线节点，超过 10 秒即重探离线节点
  useEffect(() => {
    const onVisibility = () => {
      if (document.visibilityState !== 'visible') return;
      const elapsed = Date.now() - lastRunAtRef.current;
      const hasOffline = (hubsDataRef.current ?? []).some(
        (node) => itemsByIdRef.current[node.id]?.reachable === false,
      );
      if (elapsed >= 60_000) {
        void probe();
      } else if (hasOffline && elapsed >= 10_000) {
        retryAttemptRef.current = 0;
        clearRetry();
        void runProbe({ force: true, onlyOffline: true });
      }
    };
    document.addEventListener('visibilitychange', onVisibility);
    return () => document.removeEventListener('visibilitychange', onVisibility);
  }, [clearRetry, probe, runProbe]);

  const hubs = useMemo<HubView[]>(() => {
    const list = hubsQuery.data ?? [];
    return list.map((node) => {
      const hit = itemsById[node.id];
      // 没有本次探测结论时，丢弃列表里的租约 status，统一呈现"探测中…"或失败"未知"。
      if (!hit) return { ...node, status: 'unknown' as const, probed: false };
      return {
        ...node,
        status: hit.reachable ? ('online' as const) : ('offline' as const),
        lastSeenAt: hit.lastSeenAt ?? (hit.reachable ? (probedAt ?? node.lastSeenAt) : node.lastSeenAt),
        probed: true,
        probeError: hit.error,
        apps: hit.apps,
        agentVersion: hit.agentVersion ?? null,
        ...(hit.projection ? { projection: hit.projection } : {}),
      };
    });
  }, [hubsQuery.data, itemsById, probedAt]);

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
