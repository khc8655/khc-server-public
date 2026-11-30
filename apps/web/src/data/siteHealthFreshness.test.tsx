// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { act, cleanup, renderHook } from '@testing-library/react';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import type { ReactNode } from 'react';

const fetchHubOverview = vi.fn();
vi.mock('./hubs', () => ({
  fetchHub: vi.fn(),
  fetchHubApps: vi.fn(),
  fetchHubOverview: (...args: unknown[]) => fetchHubOverview(...args),
  fetchHubState: vi.fn(),
  fetchHubs: vi.fn(),
}));

import {
  SITE_HEALTH_REFETCH_DELAY_MS,
  isSiteHealthStale,
  oldestSiteHealthCheckedAt,
  useRefetchStaleSiteHealth,
} from './siteHealthFreshness';
import { parseCaddyStatus } from './sites';

const NOW = 1_800_000_000;

describe('siteHealth checkedAt 新旧判断', () => {
  it('取最旧一条已完成探测；没有 checkedAt 时为 null', () => {
    expect(oldestSiteHealthCheckedAt([{ checkedAt: NOW - 5 }, { checkedAt: NOW - 90 }, { checkedAt: null }])).toBe(
      NOW - 90,
    );
    expect(oldestSiteHealthCheckedAt([{ checkedAt: null }, {}])).toBeNull();
    expect(oldestSiteHealthCheckedAt(undefined)).toBeNull();
  });

  it('超过 60 秒才算旧；旧 Agent 不带 checkedAt 时不触发', () => {
    expect(isSiteHealthStale([{ checkedAt: NOW - 60 }], NOW)).toBe(false);
    expect(isSiteHealthStale([{ checkedAt: NOW - 61 }], NOW)).toBe(true);
    expect(isSiteHealthStale([{}], NOW)).toBe(false);
  });

  it('parseCaddyStatus 透传 checkedAt', () => {
    const status = parseCaddyStatus([
      {
        name: 'caddy-site',
        status: { siteHealth: [{ name: 'a', domain: 'a.example.com', state: 'ok', checkedAt: NOW - 3 }] },
      },
    ]);
    expect(status?.siteHealth[0]?.checkedAt).toBe(NOW - 3);
  });
});

describe('useRefetchStaleSiteHealth', () => {
  let client: QueryClient;
  const wrapper = ({ children }: { children: ReactNode }) => (
    <QueryClientProvider client={client}>{children}</QueryClientProvider>
  );

  beforeEach(() => {
    vi.useFakeTimers();
    client = new QueryClient();
    fetchHubOverview.mockReset();
    fetchHubOverview.mockResolvedValue({
      node: { id: 'h1' },
      reachable: true,
      route: 'direct',
      via: null,
      error: null,
      tls: null,
      state: null,
    });
  });
  afterEach(() => {
    cleanup();
    vi.useRealTimers();
  });

  it('收到超过 60 秒的旧结果：延迟后强制重取一次，同一份旧结果不重复', async () => {
    const list = [{ checkedAt: NOW - 120 }];
    const { rerender } = renderHook(
      ({ items }) => useRefetchStaleSiteHealth('h1', items, NOW),
      { wrapper, initialProps: { items: list } },
    );
    expect(fetchHubOverview).not.toHaveBeenCalled();
    await act(async () => {
      await vi.advanceTimersByTimeAsync(SITE_HEALTH_REFETCH_DELAY_MS);
    });
    expect(fetchHubOverview).toHaveBeenCalledTimes(1);
    expect(fetchHubOverview).toHaveBeenCalledWith('h1', { force: true });
    expect(client.getQueryData(['hubs', 'h1', 'overview'])).toBeTruthy();

    // 重取后仍是同一份旧结果（Agent 还没重探完）：不再重取，避免循环
    rerender({ items: [{ checkedAt: NOW - 120 }] });
    await act(async () => {
      await vi.advanceTimersByTimeAsync(SITE_HEALTH_REFETCH_DELAY_MS * 3);
    });
    expect(fetchHubOverview).toHaveBeenCalledTimes(1);
  });

  it('新鲜结果不重取', async () => {
    renderHook(() => useRefetchStaleSiteHealth('h1', [{ checkedAt: NOW - 10 }], NOW), { wrapper });
    await act(async () => {
      await vi.advanceTimersByTimeAsync(SITE_HEALTH_REFETCH_DELAY_MS * 2);
    });
    expect(fetchHubOverview).not.toHaveBeenCalled();
  });
});
