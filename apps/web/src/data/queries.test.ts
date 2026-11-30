import { QueryClient } from '@tanstack/react-query';
import { beforeEach, describe, expect, it, vi } from 'vitest';

const fetchHubOverview = vi.fn();
vi.mock('./hubs', () => ({
  fetchHub: vi.fn(),
  fetchHubApps: vi.fn(),
  fetchHubOverview: (...args: unknown[]) => fetchHubOverview(...args),
  fetchHubState: vi.fn(),
  fetchHubs: vi.fn(),
}));

import { HUB_PROBE_CACHE_KEY, refreshHubRuntime } from './queries';

function seed(client: QueryClient) {
  client.setQueryData(HUB_PROBE_CACHE_KEY, { result: { nodes: [] }, at: Date.now() });
  client.setQueryData(['hubs'], [{ id: 'h1' }]);
  client.setQueryData(['hubs', 'h1'], { id: 'h1' });
  client.setQueryData(['hubs', 'h1', 'overview'], { stale: true });
  client.setQueryData(['hubs', 'h1', 'state'], { reachable: true });
  client.setQueryData(['hubs', 'h1', 'apps', 'caddy-site'], { sites: [] });
  client.setQueryData(['hubs', 'h2', 'apps'], { other: true });
}

const invalidated = (client: QueryClient, key: unknown[]) =>
  client.getQueryCache().find({ queryKey: key, exact: true })?.state.isInvalidated ?? false;

describe('refreshHubRuntime（ui-audit A-01）', () => {
  beforeEach(() => {
    fetchHubOverview.mockReset();
  });

  it('写操作后失效首页计数与该节点前缀，并清掉 hub-probe 缓存', async () => {
    const client = new QueryClient();
    seed(client);
    await refreshHubRuntime(client, 'h1');
    expect(client.getQueryData(HUB_PROBE_CACHE_KEY)).toBeUndefined();
    expect(invalidated(client, ['hubs'])).toBe(true);
    expect(invalidated(client, ['hubs', 'h1'])).toBe(true);
    expect(invalidated(client, ['hubs', 'h1', 'overview'])).toBe(true);
    expect(invalidated(client, ['hubs', 'h1', 'apps', 'caddy-site'])).toBe(true);
    // state 由 /overview 回填，不单独失效；其它节点不受影响
    expect(invalidated(client, ['hubs', 'h1', 'state'])).toBe(false);
    expect(invalidated(client, ['hubs', 'h2', 'apps'])).toBe(false);
  });

  it('force 直拉成功时回填概况，不再重复失效刚回填的键', async () => {
    const client = new QueryClient();
    seed(client);
    fetchHubOverview.mockResolvedValue({
      node: { id: 'h1', fresh: true },
      reachable: true,
      route: 'direct',
      via: null,
      error: null,
      tls: null,
      state: null,
    });
    await refreshHubRuntime(client, 'h1', { force: true });
    expect(fetchHubOverview).toHaveBeenCalledWith('h1', { force: true });
    expect(client.getQueryData(HUB_PROBE_CACHE_KEY)).toBeUndefined();
    expect(invalidated(client, ['hubs'])).toBe(true);
    expect(invalidated(client, ['hubs', 'h1', 'overview'])).toBe(false);
    expect(invalidated(client, ['hubs', 'h1'])).toBe(false);
    expect(invalidated(client, ['hubs', 'h1', 'apps', 'caddy-site'])).toBe(true);
  });

  it('force 直拉失败时退回整体失效', async () => {
    const client = new QueryClient();
    seed(client);
    fetchHubOverview.mockRejectedValue(new Error('boom'));
    await refreshHubRuntime(client, 'h1', { force: true });
    expect(invalidated(client, ['hubs', 'h1', 'overview'])).toBe(true);
    expect(client.getQueryData(HUB_PROBE_CACHE_KEY)).toBeUndefined();
  });
});
