/**
 * 10 秒快照轮询（单控制面通道，基于 React Query）：
 * - 打开页面先拉一次；仅页面可见时每 10 秒一次（`refetchIntervalInBackground: false`）；
 * - 硬上限：10 分钟或 60 次请求，到顶停表并显示「已停止自动刷新 · 数据截至 xx:xx」；
 * - 统一经 Worker `/api/v1/nodes/:id/snapshot` 转发（Worker 内 2s 去重）；
 * - 图表数据只进本地环形缓冲，不落任何中间存储。
 */
import { useCallback, useEffect, useRef, useState } from 'react';
import { focusManager, useQuery } from '@tanstack/react-query';
import { type AgentSnapshot, type AgentState, type NodeSnapshotResponse } from '@khc/contracts';
import { apiRequest } from './client';

export const SNAPSHOT_POLL_MS = 10_000;
export const SNAPSHOT_MAX_POLLS = 60;
export const SNAPSHOT_MAX_SESSION_MS = 10 * 60 * 1000;
export const SNAPSHOT_RING_SIZE = 120;
/** 单次请求硬超时：留出 2s 外层转发余量（Worker 内层 /snapshot 预算为 8s）。 */
export const SNAPSHOT_TIMEOUT_MS = 10_000;

export type SnapshotMode = 'forward' | 'none';
export type SnapshotStatus = 'disabled' | 'live' | 'stopped' | 'fallback';

export interface SnapshotPoint {
  at: number;
  cpu: number | null;
  mem: number | null;
  disk: number | null;
}

export interface SnapshotState {
  status: SnapshotStatus;
  mode: SnapshotMode;
  snapshot: AgentSnapshot | null;
  /** 最近一次成功采集（本地时钟） */
  receivedAt: number | null;
  /** 最近一次请求尝试（成功或失败） */
  lastAt: number | null;
  error: string | null;
  pollCount: number;
  capped: boolean;
  history: SnapshotPoint[];
}

export interface SnapshotObservation extends SnapshotState {
  /** 手动刷新：只补一次请求，不重启自动刷新（到顶后仍可用）。 */
  refresh: () => void;
  /** 兼容旧字段名（页面上的「重新连接」按钮）。 */
  reconnect: () => void;
  /** 手动刷新并重置自动轮询上限（立即拉一帧并恢复 10s 自动刷新）。 */
  restart: () => void;
}

export interface SnapshotHookOptions {
  intervalMs?: number;
  maxPolls?: number;
  ringSize?: number;
  /** 是否开启 10s 周期轮询（仅概况页、运维页或有运行中任务时开启，#227）。 */
  pollActive?: boolean;
  /** 来自 /overview 的首帧运行态，用于合成首帧并跳过重复的 t=0 /snapshot 请求（#227）。 */
  seedState?: AgentState | null;
}

const INITIAL_STATE: SnapshotState = {
  status: 'disabled',
  mode: 'none',
  snapshot: null,
  receivedAt: null,
  lastAt: null,
  error: null,
  pollCount: 0,
  capped: false,
  history: [],
};

function pointFrom(snapshot: AgentSnapshot, at: number): SnapshotPoint {
  const ops = snapshot.ops;
  return {
    at,
    cpu: ops?.cpu?.usagePercent ?? null,
    mem: ops?.mem?.percent ?? null,
    disk: ops?.disks?.[0]?.percent ?? null,
  };
}

async function forwardSnapshot(hubId: string): Promise<AgentSnapshot> {
  const body = await apiRequest<NodeSnapshotResponse>(
    `/api/v1/nodes/${encodeURIComponent(hubId)}/snapshot`,
    { signal: AbortSignal.timeout(SNAPSHOT_TIMEOUT_MS) },
  );
  if (!body.reachable || !body.snapshot) {
    throw new Error(body.error || 'Hub 不可达');
  }
  return body.snapshot;
}

function synthesizeSnapshotFromState(state: AgentState | null | undefined): AgentSnapshot | null {
  if (!state?.ops) return null;
  // #232 B3：保留 agent 版本信息与真实数据采集时间戳，避免 TaskCenter 缺版本号或时间失真
  const ts =
    typeof state.ops.collectedAt === 'number' && state.ops.collectedAt > 0
      ? state.ops.collectedAt
      : typeof state.agent?.serverTime === 'number' && state.agent.serverTime > 0
        ? state.agent.serverTime
        : Math.floor(Date.now() / 1000);
  return {
    ts,
    host: state.host,
    ops: state.ops,
    ...(state.agent ? { agent: state.agent } : {}),
    ...(state.tasks ? { tasks: state.tasks } : {}),
  };
}

export function useHubSnapshot(
  hubId: string,
  options: SnapshotHookOptions = {},
): SnapshotObservation {
  const intervalMs = options.intervalMs ?? SNAPSHOT_POLL_MS;
  const maxPolls = options.maxPolls ?? SNAPSHOT_MAX_POLLS;
  const ringSize = options.ringSize ?? SNAPSHOT_RING_SIZE;
  const pollActive = options.pollActive ?? true;
  const seededSnapshot = synthesizeSnapshotFromState(options.seedState);

  const [state, setState] = useState<SnapshotState>(() =>
    hubId ? { ...INITIAL_STATE, mode: 'forward' } : INITIAL_STATE,
  );
  const [hidden, setHidden] = useState(() =>
    typeof document !== 'undefined' ? document.hidden : false,
  );
  const pollCountRef = useRef(0);
  const cappedRef = useRef(false);
  const hiddenRef = useRef(typeof document !== 'undefined' ? document.hidden : false);
  const manualRef = useRef(false);
  const lastAtRef = useRef<number | null>(null);
  const seededHubRef = useRef<string | null>(null);
  const consecutiveFailuresRef = useRef(0);

  useEffect(() => {
    pollCountRef.current = 0;
    cappedRef.current = false;
    hiddenRef.current = typeof document !== 'undefined' ? document.hidden : false;
    manualRef.current = false;
    lastAtRef.current = null;
    seededHubRef.current = null;
    consecutiveFailuresRef.current = 0;
    setHidden(hiddenRef.current);
    setState(hubId ? { ...INITIAL_STATE, mode: 'forward' } : INITIAL_STATE);
  }, [hubId]);

  // 首帧复用 /overview 返回的 ops/tasks，省去进入工作区时的并发重复 /snapshot（#227）
  useEffect(() => {
    if (!hubId || !seededSnapshot || seededHubRef.current === hubId) return;
    seededHubRef.current = hubId;
    const at = Date.now();
    lastAtRef.current = at;
    setState((prev) => {
      if (prev.snapshot !== null) return prev;
      return {
        ...prev,
        mode: 'forward',
        snapshot: seededSnapshot,
        receivedAt: at,
        lastAt: at,
        error: null,
        status: pollActive ? 'live' : 'stopped',
        history: [pointFrom(seededSnapshot, at)].slice(-ringSize),
      };
    });
  }, [hubId, pollActive, ringSize, seededSnapshot]);

  const { refetch } = useQuery({
    queryKey: ['hubs', hubId, 'snapshot'],
    enabled: Boolean(hubId) && pollActive,
    retry: false,
    staleTime: seededSnapshot ? intervalMs : 0,
    gcTime: 0,
    initialData: seededSnapshot ?? undefined,
    initialDataUpdatedAt: seededSnapshot ? Date.now() : undefined,
    refetchOnWindowFocus: false,
    refetchOnReconnect: false,
    refetchIntervalInBackground: false,
    refetchInterval: !pollActive || hidden || state.capped ? false : intervalMs,
    queryFn: async () => {
      const manual = manualRef.current;
      manualRef.current = false;
      if (!manual && (cappedRef.current || hiddenRef.current)) return state.snapshot;
      const nextCount = pollCountRef.current + 1;
      pollCountRef.current = nextCount;
      const attemptAt = Date.now();
      lastAtRef.current = attemptAt;
      const cappedNow = cappedRef.current || nextCount >= maxPolls;
      cappedRef.current = cappedNow;
      try {
        const snapshot = await forwardSnapshot(hubId);
        consecutiveFailuresRef.current = 0;
        const at = Date.now();
        setState((prev) => ({
          ...prev,
          mode: 'forward',
          snapshot,
          receivedAt: at,
          lastAt: attemptAt,
          error: null,
          pollCount: nextCount,
          capped: cappedNow,
          status: cappedNow ? 'stopped' : 'live',
          history: [...prev.history, pointFrom(snapshot, at)].slice(-ringSize),
        }));
        return snapshot;
      } catch (error) {
        const nextFails = consecutiveFailuresRef.current + 1;
        consecutiveFailuresRef.current = nextFails;
        const message = error instanceof Error ? error.message : String(error);
        setState((prev) => {
          // 已有实时帧且仅单次自动轮询抖动时保持 live 视图不闪黄；无帧、手动刷新或连续 >=2 次失败再进入 fallback
          const holdLive = !manual && prev.snapshot !== null && prev.status === 'live' && nextFails < 2;
          return {
            ...prev,
            mode: 'forward',
            lastAt: attemptAt,
            error: holdLive ? prev.error : message,
            pollCount: nextCount,
            capped: cappedNow,
            status: cappedNow ? 'stopped' : holdLive ? 'live' : 'fallback',
          };
        });
        return null;
      }
    },
  });

  useEffect(() => {
    if (!hubId || typeof document === 'undefined') return;
    focusManager.setFocused(!document.hidden);
    const onVisibility = () => {
      const nextHidden = document.hidden;
      hiddenRef.current = nextHidden;
      setHidden(nextHidden);
      focusManager.setFocused(!nextHidden);
      if (
        pollActive &&
        !nextHidden &&
        !cappedRef.current &&
        (lastAtRef.current === null || Date.now() - lastAtRef.current >= intervalMs)
      ) {
        void refetch();
      }
    };
    document.addEventListener('visibilitychange', onVisibility);
    return () => {
      document.removeEventListener('visibilitychange', onVisibility);
      focusManager.setFocused(true);
    };
  }, [hubId, intervalMs, pollActive, refetch]);

  const refresh = useCallback(() => {
    if (!hubId) return;
    manualRef.current = true;
    void refetch();
  }, [hubId, refetch]);

  const restart = useCallback(() => {
    if (!hubId) return;
    manualRef.current = true;
    pollCountRef.current = 0;
    cappedRef.current = false;
    setState((prev) => ({
      ...prev,
      mode: 'forward',
      pollCount: 0,
      capped: false,
    }));
    void refetch();
  }, [hubId, refetch]);

  return { ...state, refresh, reconnect: refresh, restart };
}
