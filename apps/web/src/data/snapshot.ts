/**
 * 10 秒快照轮询（单控制面通道，基于 React Query）：
 * - 打开页面先拉一次；仅页面可见时每 10 秒一次（`refetchIntervalInBackground: false`）；
 * - 硬上限：10 分钟或 60 次请求，到顶停表并显示「已停止自动刷新 · 数据截至 xx:xx」；
 * - 统一经 Worker `/api/v1/nodes/:id/snapshot` 转发（Worker 内 2s 去重）；
 * - 图表数据只进本地环形缓冲，不落任何中间存储。
 */
import { useCallback, useEffect, useRef, useState } from 'react';
import { focusManager, useQuery } from '@tanstack/react-query';
import { type AgentSnapshot, type NodeSnapshotResponse } from '@khc/contracts';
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

export function useHubSnapshot(
  hubId: string,
  options: SnapshotHookOptions = {},
): SnapshotObservation {
  const intervalMs = options.intervalMs ?? SNAPSHOT_POLL_MS;
  const maxPolls = options.maxPolls ?? SNAPSHOT_MAX_POLLS;
  const ringSize = options.ringSize ?? SNAPSHOT_RING_SIZE;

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

  useEffect(() => {
    pollCountRef.current = 0;
    cappedRef.current = false;
    hiddenRef.current = typeof document !== 'undefined' ? document.hidden : false;
    manualRef.current = false;
    lastAtRef.current = null;
    setHidden(hiddenRef.current);
    setState(hubId ? { ...INITIAL_STATE, mode: 'forward' } : INITIAL_STATE);
  }, [hubId]);

  const { refetch } = useQuery({
    queryKey: ['hubs', hubId, 'snapshot'],
    enabled: Boolean(hubId),
    retry: false,
    staleTime: 0,
    gcTime: 0,
    refetchOnWindowFocus: false,
    refetchOnReconnect: false,
    refetchIntervalInBackground: false,
    refetchInterval: hidden || state.capped ? false : intervalMs,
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
        const message = error instanceof Error ? error.message : String(error);
        setState((prev) => ({
          ...prev,
          mode: 'forward',
          lastAt: attemptAt,
          error: message,
          pollCount: nextCount,
          capped: cappedNow,
          status: cappedNow ? 'stopped' : 'fallback',
        }));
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
  }, [hubId, intervalMs, refetch]);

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
