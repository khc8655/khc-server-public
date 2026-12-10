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

import {
  HUB_PROBE_CACHE_KEY,
  markAppConfigApplied,
  refreshHubRuntime,
  removeHubFromCache,
  writeBackAppConfig,
  writeBackHub,
} from './queries';

function seed(client: QueryClient) {
  client.setQueryData(HUB_PROBE_CACHE_KEY, {
    itemsById: { h1: { id: 'h1', reachable: true }, h2: { id: 'h2', reachable: true } },
    at: Date.now(),
  });
  client.setQueryData(['hubs'], [{ id: 'h1' }]);
  client.setQueryData(['hubs', 'h1'], { id: 'h1' });
  client.setQueryData(['hubs', 'h1', 'overview'], { stale: true });
  client.setQueryData(['hubs', 'h1', 'state'], { reachable: true });
  client.setQueryData(['hubs', 'h1', 'mode'], { mode: 'wg' });
  client.setQueryData(['hubs', 'h1', 'snapshot'], { ts: 1 });
  client.setQueryData(['hubs', 'h1', 'apps', 'caddy-site'], { sites: [] });
  client.setQueryData(['hubs', 'h1', 'apps', 'wireguard'], { peers: [] });
  client.setQueryData(['hubs', 'h2', 'apps'], { other: true });
}

const invalidated = (client: QueryClient, key: unknown[]) =>
  client.getQueryCache().find({ queryKey: key, exact: true })?.state.isInvalidated ?? false;

describe('refreshHubRuntime（ui-audit A-01）', () => {
  beforeEach(() => {
    fetchHubOverview.mockReset();
  });

  it('写操作后只移除当前节点探活缓存，不失效 state/snapshot/mode/单节点详情（#227）', async () => {
    const client = new QueryClient();
    seed(client);
    await refreshHubRuntime(client, 'h1', { apps: ['caddy-site'] });
    const probe = client.getQueryData<{ itemsById?: Record<string, unknown> }>(HUB_PROBE_CACHE_KEY);
    expect(probe?.itemsById?.h1).toBeUndefined();
    expect(probe?.itemsById?.h2).toBeDefined();
    expect(invalidated(client, ['hubs'])).toBe(true);
    expect(invalidated(client, ['hubs', 'h1'])).toBe(false);
    expect(invalidated(client, ['hubs', 'h1', 'overview'])).toBe(true);
    expect(invalidated(client, ['hubs', 'h1', 'apps', 'caddy-site'])).toBe(true);
    expect(invalidated(client, ['hubs', 'h1', 'apps', 'wireguard'])).toBe(false);
    expect(invalidated(client, ['hubs', 'h1', 'state'])).toBe(false);
    expect(invalidated(client, ['hubs', 'h1', 'mode'])).toBe(false);
    expect(invalidated(client, ['hubs', 'h1', 'snapshot'])).toBe(false);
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
    const probe = client.getQueryData<{ itemsById?: Record<string, unknown> }>(HUB_PROBE_CACHE_KEY);
    expect(probe?.itemsById?.h1).toBeUndefined();
    expect(probe?.itemsById?.h2).toBeDefined();
    expect(invalidated(client, ['hubs'])).toBe(true);
    expect(invalidated(client, ['hubs', 'h1', 'overview'])).toBe(false);
    expect(invalidated(client, ['hubs', 'h1'])).toBe(false);
    expect(invalidated(client, ['hubs', 'h1', 'apps', 'caddy-site'])).toBe(true);
  });

  it('force 直拉失败时退回失效 overview（且仍不失效 state/snapshot/mode）', async () => {
    const client = new QueryClient();
    seed(client);
    fetchHubOverview.mockRejectedValue(new Error('boom'));
    await refreshHubRuntime(client, 'h1', { force: true });
    expect(invalidated(client, ['hubs', 'h1', 'overview'])).toBe(true);
    expect(invalidated(client, ['hubs', 'h1', 'snapshot'])).toBe(false);
    const probe = client.getQueryData<{ itemsById?: Record<string, unknown> }>(HUB_PROBE_CACHE_KEY);
    expect(probe?.itemsById?.h1).toBeUndefined();
  });

  it('writeBackHub / removeHubFromCache / writeBackAppConfig / markAppConfigApplied 同步回填缓存', () => {
    const client = new QueryClient();
    const summary = { mode: 'wg' as const, peers: 2, sites: { total: 1, disabled: 0 }, forwards: 1 };
    const initialNode = {
      id: 'h1',
      name: 'old',
      endpoint: 'https://h1.example.com',
      tunnelEndpoint: null,
      liveEndpoint: null,
      accessMode: 'domain' as const,
      tunnelId: null,
      allowInsecure: false,
      preferredRoute: 'direct' as const,
      status: 'online' as const,
      lastSeenAt: 100,
      createdAt: 1,
      updatedAt: 100,
      summary,
    };
    client.setQueryData(['hubs'], [initialNode]);
    client.setQueryData(['hubs', 'h1'], initialNode);
    client.setQueryData(['hubs', 'h1', 'overview'], { node: initialNode, reachable: true });
    client.setQueryData(['hubs', 'h1', 'state'], { reachable: true });
    client.setQueryData(HUB_PROBE_CACHE_KEY, {
      itemsById: { h1: { id: 'h1', reachable: true } },
      probedAt: 100,
      at: Date.now(),
    });

    // PATCH 响应不带 summary，writeBackHub 保留既有 summary 并同步写回列表/详情/概览
    writeBackHub(client, {
      id: 'h1',
      name: 'renamed',
      endpoint: 'https://h1.example.com',
      tunnelEndpoint: null,
      liveEndpoint: null,
      accessMode: 'domain',
      tunnelId: null,
      allowInsecure: false,
      preferredRoute: 'direct',
      status: 'online',
      lastSeenAt: 100,
      createdAt: 1,
      updatedAt: 200,
    });
    expect(client.getQueryData<{ name: string; summary?: unknown }>(['hubs', 'h1'])?.name).toBe('renamed');
    expect(client.getQueryData<{ name: string; summary?: unknown }>(['hubs', 'h1'])?.summary).toEqual(summary);
    expect(client.getQueryData<Array<{ name: string; summary?: unknown }>>(['hubs'])?.[0]?.summary).toEqual(summary);
    expect(client.getQueryData<{ node: { name: string } }>(['hubs', 'h1', 'overview'])?.node.name).toBe('renamed');

    // 应用配置写回 + apply 后 appliedRev 对齐（不失效 state）
    client.setQueryData(['hubs', 'h1', 'apps'], {
      apps: [{ app: 'caddy-site', schemaVersion: 1, config: { sites: [] }, rev: 1, appliedRev: 1, updatedAt: 1 }],
      adapters: [],
      adaptersError: null,
    });
    writeBackAppConfig(client, 'h1', {
      app: 'caddy-site',
      schemaVersion: 1,
      config: { sites: [{ name: 's1' }] },
      rev: 2,
      appliedRev: 1,
      lastApplyError: { code: 'E', message: 'old' },
      updatedAt: 200,
    });
    expect(client.getQueryData<{ rev: number; appliedRev: number }>(['hubs', 'h1', 'apps', 'caddy-site'])?.rev).toBe(2);
    markAppConfigApplied(client, 'h1', 'caddy-site');
    const applied = client.getQueryData<{ rev: number; appliedRev: number; lastApplyError: unknown }>([
      'hubs',
      'h1',
      'apps',
      'caddy-site',
    ]);
    expect(applied?.appliedRev).toBe(2);
    expect(applied?.lastApplyError).toBeNull();
    expect(invalidated(client, ['hubs', 'h1', 'state'])).toBe(false);

    // 删除节点同步从列表、子树和探测缓存移除
    removeHubFromCache(client, 'h1');
    expect(client.getQueryData(['hubs'])).toEqual([]);
    expect(client.getQueryData(['hubs', 'h1'])).toBeUndefined();
    expect(client.getQueryData<{ itemsById: Record<string, unknown> }>(HUB_PROBE_CACHE_KEY)?.itemsById).toEqual({});
  });
});
