/**
 * 节点探测结论缓存：`useHubProbe` 读写，随查询持久化落盘（刷新浏览器后仍可复用）。
 */
import type { NodeProbeItem } from '@khc/contracts';
import type { QueryClient } from '@tanstack/react-query';
import { HUB_PROBE_CACHE_KEY } from './queries';

/** 结论直接复用的时长：期间进页面、切标签页、刷新浏览器都不重新探测。 */
export const PROBE_TTL_MS = 5 * 60_000;

export interface ProbeMeta {
  /** 控制面给出的探测时间（秒） */
  probedAt: number;
  /** 浏览器收到结论的时间（毫秒），用于判断是否过期 */
  at: number;
}

export interface ProbeCache {
  itemsById: Record<string, NodeProbeItem>;
  metaById: Record<string, ProbeMeta>;
  /** 离线节点自动复核进度：已复核次数、最近一轮结束时间（毫秒） */
  retry: { attempt: number; at: number };
}

export function readProbeCache(queryClient: Pick<QueryClient, 'getQueryData'>): ProbeCache {
  const cached = queryClient.getQueryData<Partial<ProbeCache>>(HUB_PROBE_CACHE_KEY);
  return {
    itemsById: cached?.itemsById ?? {},
    metaById: cached?.metaById ?? {},
    retry: cached?.retry ?? { attempt: 0, at: 0 },
  };
}

export function writeProbeCache(
  queryClient: Pick<QueryClient, 'getQueryData' | 'setQueryData'>,
  patch: (cache: ProbeCache) => ProbeCache,
): void {
  queryClient.setQueryData<ProbeCache>(HUB_PROBE_CACHE_KEY, patch(readProbeCache(queryClient)));
}

/** 缓存没有组件订阅，默认 5 分钟后会被回收；须在首次写入前调用。 */
export function retainProbeCache(queryClient: Pick<QueryClient, 'setQueryDefaults'>): void {
  queryClient.setQueryDefaults(HUB_PROBE_CACHE_KEY, { gcTime: Infinity });
}

/** 落盘内容恢复时只保留仍在有效期内的结论，避免打开浏览器后显示很久以前的在线状态。 */
export function pruneProbeCache(data: unknown, nowMs: number): ProbeCache | null {
  if (!data || typeof data !== 'object') return null;
  const { itemsById, metaById, retry } = data as Partial<ProbeCache>;
  if (!itemsById || !metaById) return null;
  const freshIds = Object.keys(itemsById).filter((id) => {
    const at = metaById[id]?.at;
    return typeof at === 'number' && nowMs - at < PROBE_TTL_MS;
  });
  if (freshIds.length === 0) return null;
  return {
    itemsById: Object.fromEntries(freshIds.map((id) => [id, itemsById[id]!])),
    metaById: Object.fromEntries(freshIds.map((id) => [id, metaById[id]!])),
    retry: retry ?? { attempt: 0, at: 0 },
  };
}
