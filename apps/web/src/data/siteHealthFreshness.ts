/**
 * Caddy 站点健康的新旧判断（Agent `siteHealth[].checkedAt`）。
 *
 * Agent 对 siteHealth 走 SWR：缓存陈旧时先返回旧结果、后台重探（最长返回 300 秒前的结果）。
 * 面板收到比 Agent 当前时间早 60 秒以上的结果时，等后台重探跑完再强制重取一次概况；
 * 同一份旧结果只重取一次，不轮询。
 */
import { useEffect, useRef } from 'react';
import { useQueryClient } from '@tanstack/react-query';
import type { CaddySiteHealth } from './sites';
import { refetchHubOverview } from './queries';

/** 超过此秒数视为旧结果。 */
export const SITE_HEALTH_STALE_SEC = 60;
/** 发现旧结果后等待 Agent 后台重探的时间（单站 3 秒超时，总预算 8 秒）。 */
export const SITE_HEALTH_REFETCH_DELAY_MS = 4_000;

/** 最旧一条已完成探测的时间；没有任何 checkedAt（旧 Agent、探测中）时为 null。 */
export function oldestSiteHealthCheckedAt(
  list: readonly Pick<CaddySiteHealth, 'checkedAt'>[] | null | undefined,
): number | null {
  let oldest: number | null = null;
  for (const item of list ?? []) {
    const at = item.checkedAt;
    if (typeof at !== 'number' || !Number.isFinite(at) || at <= 0) continue;
    if (oldest === null || at < oldest) oldest = at;
  }
  return oldest;
}

/**
 * 是否收到了旧结果。`nowSec` 优先传 Agent 的 `serverTime`（与 checkedAt 同一时钟，
 * 不受浏览器时钟偏差影响），缺失时用浏览器时间。
 */
export function isSiteHealthStale(
  list: readonly Pick<CaddySiteHealth, 'checkedAt'>[] | null | undefined,
  nowSec: number,
): boolean {
  const oldest = oldestSiteHealthCheckedAt(list);
  return oldest !== null && nowSec - oldest > SITE_HEALTH_STALE_SEC;
}

/** 收到超过 60 秒的旧 siteHealth 时自动强制重取一次 `/overview`（每份旧结果只重取一次）。 */
export function useRefetchStaleSiteHealth(
  hubId: string,
  list: readonly Pick<CaddySiteHealth, 'checkedAt'>[] | null | undefined,
  agentServerTime: number | null | undefined,
): void {
  const queryClient = useQueryClient();
  const handled = useRef<string | null>(null);
  const oldest = oldestSiteHealthCheckedAt(list);
  const nowSec =
    typeof agentServerTime === 'number' && Number.isFinite(agentServerTime) && agentServerTime > 0
      ? agentServerTime
      : Math.floor(Date.now() / 1000);
  const stale = oldest !== null && nowSec - oldest > SITE_HEALTH_STALE_SEC;

  useEffect(() => {
    if (!hubId || !stale || oldest === null) return;
    const key = `${hubId}:${oldest}`;
    if (handled.current === key) return;
    handled.current = key;
    const timer = window.setTimeout(() => {
      void refetchHubOverview(queryClient, hubId).catch(() => undefined);
    }, SITE_HEALTH_REFETCH_DELAY_MS);
    return () => window.clearTimeout(timer);
  }, [hubId, stale, oldest, queryClient]);
}
