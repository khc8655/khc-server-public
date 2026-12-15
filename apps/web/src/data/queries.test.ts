import { QueryClient } from '@tanstack/react-query';
import { beforeEach, describe, expect, it, vi } from 'vitest';

const fetchHubOverview = vi.fn();
const fetchHubApps = vi.fn();
vi.mock('./hubs', async (importOriginal) => {
  const actual = await importOriginal<typeof import('./hubs')>();
  return {
    ...actual,
    fetchHub: vi.fn(),
    fetchHubApps: (...args: unknown[]) => fetchHubApps(...args),
    fetchHubOverview: (...args: unknown[]) => fetchHubOverview(...args),
    fetchHubState: vi.fn(),
    fetchHubs: vi.fn(),
  };
});

import {
  HUB_PROBE_CACHE_KEY,
  canSatisfyNodeAppsFromOverview,
  fillHubOverviewCaches,
  forceRefetchHubApps,
  hasAdapterCapability,
  hubAppsQueryOptions,
  markAppConfigApplied,
  refreshHubRuntime,
  removeHubFromCache,
  resolveAdapterPresence,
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

  it('#232 B1：/apps 列表回填按 rev 单调写入，不覆盖更新的本地配置缓存', async () => {
    const client = new QueryClient();
    client.setQueryData(['hubs', 'h1', 'apps', 'caddy-site'], {
      app: 'caddy-site',
      schemaVersion: 1,
      config: { sites: [{ name: 'new' }] },
      rev: 5,
      appliedRev: 4,
      updatedAt: 500,
    });
    fetchHubApps.mockResolvedValue({
      apps: [
        { app: 'caddy-site', schemaVersion: 1, config: { sites: [{ name: 'stale' }] }, rev: 4, appliedRev: 4, updatedAt: 400 },
        { app: 'wireguard', schemaVersion: 1, config: { enabled: true }, rev: 2, appliedRev: 2, updatedAt: 200 },
      ],
      adapters: [],
      adaptersError: null,
    });
    await client.fetchQuery(hubAppsQueryOptions('h1'));
    expect(client.getQueryData<{ rev: number }>(['hubs', 'h1', 'apps', 'caddy-site'])?.rev).toBe(5);
    expect(client.getQueryData<{ rev: number }>(['hubs', 'h1', 'apps', 'wireguard'])?.rev).toBe(2);
  });

  it('#232 B5：并发 force refreshHubRuntime 合并在途请求，只发 1 次 /overview?force=1', async () => {
    const client = new QueryClient();
    seed(client);
    let resolveOverview!: (value: unknown) => void;
    fetchHubOverview.mockImplementation(
      () =>
        new Promise((resolve) => {
          resolveOverview = resolve;
        }),
    );
    const p1 = refreshHubRuntime(client, 'h1', { force: true, apps: [] });
    const p2 = refreshHubRuntime(client, 'h1', { force: true, apps: [] });
    await vi.waitFor(() => expect(fetchHubOverview).toHaveBeenCalledTimes(1));
    resolveOverview({
      node: { id: 'h1', fresh: true },
      reachable: true,
      route: 'direct',
      via: null,
      error: null,
      tls: null,
      state: null,
    });
    await Promise.all([p1, p2]);
    expect(fetchHubOverview).toHaveBeenCalledTimes(1);
  });

  it('writeBackHub 新增或改名节点时按名称自然排序维护 [' + "'hubs'" + '] 缓存', () => {
    const client = new QueryClient();
    const base = {
      endpoint: 'https://example.com',
      tunnelEndpoint: null,
      liveEndpoint: null,
      accessMode: 'domain' as const,
      tunnelId: null,
      allowInsecure: false,
      preferredRoute: 'direct' as const,
      status: 'online' as const,
      lastSeenAt: 100,
      updatedAt: 100,
    };
    client.setQueryData(['hubs'], [
      { ...base, id: 'n3', name: 'z-node', createdAt: 1 },
      { ...base, id: 'n2', name: 'aws-10', createdAt: 2 },
    ]);
    writeBackHub(client, { ...base, id: 'n4', name: 'aws-2', createdAt: 3 });
    writeBackHub(client, { ...base, id: 'n1', name: 'Ali', createdAt: 4 });
    expect(client.getQueryData<Array<{ name: string }>>(['hubs'])?.map((n) => n.name)).toEqual([
      'Ali',
      'aws-2',
      'aws-10',
      'z-node',
    ]);
  });

  it('resolveAdapterPresence 区分真缺失与 adaptersError；forceRefetchHubApps 透传 force 并更新缓存', async () => {
    expect(
      resolveAdapterPresence(
        {
          data: { apps: [], adapters: [], adaptersError: 'Hub 不可达（冷却）' },
          error: null,
        },
        'wireguard',
      ),
    ).toEqual({
      adapterMissing: false,
      adaptersLoadError: 'Hub 不可达（冷却）',
    });

    expect(
      resolveAdapterPresence(
        {
          data: { apps: [], adapters: [], adaptersError: null },
          error: null,
        },
        'wireguard',
      ),
    ).toEqual({
      adapterMissing: true,
      adaptersLoadError: null,
    });

    const client = new QueryClient();
    fetchHubApps.mockResolvedValue({
      apps: [],
      adapters: [{ name: 'wireguard', version: '1.2.0', api: 1 }],
      adaptersError: null,
    });
    await forceRefetchHubApps(client, 'h1');
    expect(fetchHubApps).toHaveBeenCalledWith('h1', { force: true });
    expect(
      client.getQueryData<{ adapters: Array<{ name: string }> }>(['hubs', 'h1', 'apps'])?.adapters[0]?.name,
    ).toBe('wireguard');

    const opts = hubAppsQueryOptions('h1');
    const staleFn = opts.staleTime as (query: { state: { data?: { adaptersError?: string | null } } }) => number;
    expect(staleFn({ state: { data: { adaptersError: 'timeout' } } })).toBe(0);
    expect(staleFn({ state: { data: { adaptersError: null } } })).toBe(30_000);
  });

  it('canSatisfyNodeAppsFromOverview / hasAdapterCapability / fillHubOverviewCaches 复用 /overview 的 state 与 appConfigs', () => {
    const client = new QueryClient();
    const overviewBase = {
      node: {
        id: 'h1',
        name: 'h1',
        endpoint: 'https://h1.example.com:2083',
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
      },
      reachable: true,
      route: 'direct' as const,
      via: 'fetch' as const,
      error: null,
      tls: null,
      state: {
        host: { hostname: 'h1' },
        adapters: [
          { name: 'wireguard', version: '1.2.0', capabilities: { pkgInstall: true } },
          { name: 'port-forward', version: '1.2.2' },
        ],
        ports: [],
      },
      overview: {
        apps: { online: 0, total: 0, issues: [], staticCount: 0, redirectCount: 0, items: [] },
        peers: { enabled: false, online: 0, total: 0, offline: [], interfaceName: null, listenPort: null, items: [] },
        forwards: { total: 0, tcpCount: 0, udpCount: 0, items: [] },
        certs: { count: 0, soonestDaysLeft: null, expiring: [] },
        accessCert: { daysLeft: null, tlsState: 'none' as const },
        host: null,
        managedServices: [],
        failedUnits: null,
      },
      appConfigs: [
        { app: 'wireguard', schemaVersion: 1, config: { enabled: true }, rev: 2, appliedRev: 2, updatedAt: 200, lastApplyError: null },
      ],
    };

    expect(canSatisfyNodeAppsFromOverview(overviewBase, { needsCapabilities: true })).toBe(true);
    expect(
      hasAdapterCapability('wireguard', 'pkgInstall', overviewBase.state.adapters),
    ).toBe(true);
    expect(
      resolveAdapterPresence({ data: undefined, error: null }, 'wireguard', overviewBase.state.adapters),
    ).toEqual({ adapterMissing: false, adaptersLoadError: null });

    fillHubOverviewCaches(client, 'h1', overviewBase);
    expect(client.getQueryData<{ rev: number }>(['hubs', 'h1', 'apps', 'wireguard'])?.rev).toBe(2);
  });
});
