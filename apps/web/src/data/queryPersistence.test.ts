// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { QueryClient } from '@tanstack/react-query';
import {
  PERSISTED_QUERY_CACHE_KEY,
  PERSISTED_SCHEMA_VERSION,
  clearPersistedQueryCache,
  hydratePersistedQueries,
  installQueryPersistence,
  isPersistableQueryKey,
  type StorageLike,
} from './queryPersistence';
import { meQueryOptions } from './auth';

function sampleNode(id: string) {
  return {
    id,
    name: id,
    endpoint: `https://${id}.example.com`,
    tunnelEndpoint: null,
    liveEndpoint: null,
    accessMode: 'domain',
    tunnelId: null,
    allowInsecure: false,
    preferredRoute: 'direct',
    status: 'online',
    lastSeenAt: 100,
    createdAt: 1,
    updatedAt: 100,
  };
}

function sampleOverview(id: string) {
  return {
    node: sampleNode(id),
    reachable: true,
    route: 'direct',
    via: 'fetch',
    error: null,
    state: {
      host: { hostname: `host-${id}`, os: 'Debian 12', kernel: '6.1', uptime: 60 },
      adapters: [],
      ports: [],
    },
    mode: {
      nodeId: id,
      mode: 'wg',
      target: 'caddy',
      reachable: true,
      blockers: [],
      warnings: [],
      checkedAt: 100,
    },
    overview: {
      apps: { online: 1, total: 1, issues: [], staticCount: 0, redirectCount: 0, items: [] },
      peers: {
        enabled: true,
        online: 1,
        total: 1,
        offline: [],
        interfaceName: 'khc0',
        listenPort: 51820,
        items: [],
      },
      forwards: { total: 0, tcpCount: 0, udpCount: 0, items: [] },
      certs: { count: 0, soonestDaysLeft: null, expiring: [] },
      accessCert: { daysLeft: 60, tlsState: 'verified' },
      host: null,
      managedServices: [],
      failedUnits: null,
    },
  };
}

describe('queryPersistence（受控持久化 + 严格白名单 + 登出清理）', () => {
  beforeEach(() => {
    window.localStorage.clear();
  });

  afterEach(() => {
    vi.useRealTimers();
    vi.restoreAllMocks();
    window.localStorage.clear();
  });

  it('白名单严格放行非敏感查询，并拦截凭据/证书材料/原始配置及过期敏感键', () => {
    const allowed: unknown[][] = [
      ['hubs'],
      ['hubs', 'h1'],
      ['hubs', 'h1', 'overview'],
      ['hubs', 'h1', 'mode'],
      ['appManifests'],
      ['diagnostics', 'hints'],
      ['agent', 'releases'],
      ['hub-probe'],
    ];
    for (const key of allowed) {
      expect(isPersistableQueryKey(key)).toBe(true);
    }

    const forbidden: unknown[][] = [
      ['auth', 'me'],
      ['certs', 'expiring'],
      ['settings'],
      ['sshKeys'],
      ['certs'],
      ['certs', 'c1', 'material'],
      ['certs', 'c1', 'usages'],
      ['tunnels'],
      ['cfDns', 'accounts'],
      ['cfDns', 'zones'],
      ['cfDns', 'records', 'z1'],
      ['appManifestSecrets', 'magpie'],
      ['hubs', 'h1', 'apps'],
      ['hubs', 'h1', 'apps', 'wireguard'],
      ['hubs', 'h1', 'apps', 'caddy-site', 'revisions'],
      ['hubs', 'h1', 'tasks', 't1'],
      ['hubs', 'h1', 'host-ops', 'self', 'svc.list', {}],
      ['hubs', 'h1', 'snapshot'],
      ['hubs', 'h1', 'state'],
      ['audit'],
    ];
    for (const key of forbidden) {
      expect(isPersistableQueryKey(key)).toBe(false);
    }
  });

  it('节点探测结论刷新浏览器后仍可复用，超过 5 分钟的结论不恢复', () => {
    const now = 10_000_000;
    const item = (id: string) => ({
      id,
      reachable: true,
      route: 'direct',
      via: 'fetch',
      error: null,
      lastSeenAt: 1,
    });
    localStorage.setItem(
      PERSISTED_QUERY_CACHE_KEY,
      JSON.stringify({
        version: 1,
        savedAt: now,
        entries: [
          {
            queryKey: ['hub-probe'],
            dataUpdatedAt: now,
            data: {
              itemsById: { fresh: item('fresh'), old: item('old') },
              metaById: {
                fresh: { probedAt: 2, at: now - 60_000 },
                old: { probedAt: 1, at: now - 6 * 60_000 },
              },
              retry: { attempt: 0, at: 0 },
            },
          },
        ],
      }),
    );
    const qc = new QueryClient();
    hydratePersistedQueries(qc, { now: () => now });
    const restored = qc.getQueryData<{ itemsById: Record<string, unknown> }>(['hub-probe']);
    expect(Object.keys(restored?.itemsById ?? {})).toEqual(['fresh']);
  });

  it('只落盘白名单数据并在冷启动恢复后 0ms 可读且标记为 stale', () => {
    const qc1 = new QueryClient();
    const handle1 = installQueryPersistence(qc1);

    qc1.setQueryData(['auth', 'me'], { user: { name: 'admin' }, totpEnabled: false });
    qc1.setQueryData(['hubs'], [sampleNode('h1')]);
    qc1.setQueryData(['certs', 'expiring'], [{ id: 'c1', name: 'example.com', daysLeft: 5, nodeId: 'h1' }]);
    qc1.setQueryData(['hubs', 'h1', 'overview'], sampleOverview('h1'));
    qc1.setQueryData(['appManifests'], [{ id: 'magpie' }]);
    qc1.setQueryData(['diagnostics', 'hints'], { hintsVersion: '1', hints: [] });
    qc1.setQueryData(['agent', 'releases'], []);

    // 注入黑名单敏感键，确认即使进入内存缓存也不会写入 localStorage
    qc1.setQueryData(['settings'], [{ key: 'dns.cloudflare' }]);
    qc1.setQueryData(['sshKeys'], [{ id: 'k1', name: 'root' }]);
    qc1.setQueryData(['certs'], [{ id: 'c1', name: 'secret-cert' }]);
    qc1.setQueryData(['tunnels'], [{ id: 't1', hostname: 't.example.com' }]);
    qc1.setQueryData(['cfDns', 'accounts'], [{ id: 'a1' }]);
    qc1.setQueryData(['hubs', 'h1', 'apps'], { apps: [], adapters: [], adaptersError: null });
    qc1.setQueryData(['hubs', 'h1', 'apps', 'wireguard'], { app: 'wireguard', config: { privateKey: 'SECRET' } });

    handle1.flush();
    handle1.unsubscribe();

    const raw = window.localStorage.getItem(PERSISTED_QUERY_CACHE_KEY);
    expect(raw).toBeTruthy();
    expect(raw).not.toContain('dns.cloudflare');
    expect(raw).not.toContain('secret-cert');
    expect(raw).not.toContain('SECRET');

    const parsed = JSON.parse(raw!) as { version: number; entries: { queryKey: unknown[] }[] };
    expect(parsed.version).toBe(PERSISTED_SCHEMA_VERSION);
    const persistedKeys = parsed.entries.map((entry) => JSON.stringify(entry.queryKey));
    expect(persistedKeys).not.toContain('["auth","me"]');
    expect(persistedKeys).not.toContain('["certs","expiring"]');
    expect(persistedKeys).toContain('["hubs"]');
    expect(persistedKeys).toContain('["hubs","h1","overview"]');
    expect(persistedKeys).not.toContain('["settings"]');
    expect(persistedKeys).not.toContain('["sshKeys"]');
    expect(persistedKeys).not.toContain('["certs"]');
    expect(persistedKeys).not.toContain('["hubs","h1","apps"]');
    expect(persistedKeys).not.toContain('["hubs","h1","apps","wireguard"]');

    // 在全新 QueryClient 上 0ms 恢复，同步填充 overview -> node/state/mode 且标记 stale
    const qc2 = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    const restoredCount = hydratePersistedQueries(qc2);
    expect(restoredCount).toBe(parsed.entries.length);
    expect(qc2.getQueryData(['hubs'])).toEqual([sampleNode('h1')]);
    expect(qc2.getQueryData(['hubs', 'h1'])).toEqual(sampleNode('h1'));
    expect(qc2.getQueryData<{ state?: { host?: { hostname?: string } } }>(['hubs', 'h1', 'state'])?.state?.host?.hostname).toBe('host-h1');
    expect(qc2.getQueryState(['hubs'])?.isInvalidated).toBe(true);
    expect(qc2.getQueryState(['hubs', 'h1', 'overview'])?.isInvalidated).toBe(true);
    // state 缓存绝不可被 invalidateQueries 标记（满足 workspace-cache 不变式）
    expect(qc2.getQueryState(['hubs', 'h1', 'state'])?.isInvalidated).toBe(false);
  });

  it('冷启动不恢复 auth/me：必须由服务端 /auth/me 实时校验会话（#226）', async () => {
    const qc1 = new QueryClient();
    const h1 = installQueryPersistence(qc1);
    qc1.setQueryData(['auth', 'me'], { user: { name: 'admin' } });
    qc1.setQueryData(['hubs'], [sampleNode('h1')]);
    h1.flush();
    h1.unsubscribe();

    const qc2 = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    hydratePersistedQueries(qc2);
    expect(qc2.getQueryData(['auth', 'me'])).toBeUndefined();

    const fetchSpy = vi.fn(
      async () =>
        new Response(JSON.stringify({ user: { name: 'admin' }, totpEnabled: true }), {
          status: 200,
          headers: { 'content-type': 'application/json' },
        }),
    );
    vi.stubGlobal('fetch', fetchSpy);

    const me = await qc2.ensureQueryData({ ...meQueryOptions(), revalidateIfStale: true });
    expect(me).toEqual({ user: { name: 'admin' }, totpEnabled: true });
    expect(fetchSpy).toHaveBeenCalledTimes(1);
    vi.unstubAllGlobals();
  });

  it('未登录状态防护：缺少 auth/me 时不落盘并清除已有持久化缓存', () => {
    const qc = new QueryClient();
    const handle = installQueryPersistence(qc);
    window.localStorage.setItem(PERSISTED_QUERY_CACHE_KEY, '{"version":1}');

    // 比如登出并发后的孤立 /nodes 成功响应：因为 auth/me 不在缓存内，拒绝落盘并清理
    qc.setQueryData(['hubs'], [sampleNode('h1')]);
    handle.flush();
    expect(window.localStorage.getItem(PERSISTED_QUERY_CACHE_KEY)).toBeNull();
    handle.unsubscribe();
  });

  it('处理过期 TTL、版本不匹配、损坏 JSON 与概览数量上限裁剪', () => {
    const qc = new QueryClient();
    const handle = installQueryPersistence(qc, { maxOverviews: 2 });

    qc.setQueryData(['auth', 'me'], { user: { name: 'admin' } });
    qc.setQueryData(['hubs', 'h1', 'overview'], sampleOverview('h1'), { updatedAt: 100 });
    qc.setQueryData(['hubs', 'h2', 'overview'], sampleOverview('h2'), { updatedAt: 300 });
    qc.setQueryData(['hubs', 'h3', 'overview'], sampleOverview('h3'), { updatedAt: 200 });
    handle.flush();

    const trimmed = JSON.parse(window.localStorage.getItem(PERSISTED_QUERY_CACHE_KEY)!) as {
      entries: { queryKey: unknown[] }[];
    };
    const overviewIds = trimmed.entries
      .filter((e) => e.queryKey[2] === 'overview')
      .map((e) => e.queryKey[1]);
    expect(overviewIds).toEqual(['h2', 'h3']);
    handle.unsubscribe();

    // 损坏 JSON
    window.localStorage.setItem(PERSISTED_QUERY_CACHE_KEY, '{broken json');
    expect(hydratePersistedQueries(new QueryClient())).toBe(0);
    expect(window.localStorage.getItem(PERSISTED_QUERY_CACHE_KEY)).toBeNull();

    // 版本不匹配
    window.localStorage.setItem(
      PERSISTED_QUERY_CACHE_KEY,
      JSON.stringify({ version: 999, savedAt: Date.now(), entries: [] }),
    );
    expect(hydratePersistedQueries(new QueryClient())).toBe(0);
    expect(window.localStorage.getItem(PERSISTED_QUERY_CACHE_KEY)).toBeNull();

    // TTL 过期
    window.localStorage.setItem(
      PERSISTED_QUERY_CACHE_KEY,
      JSON.stringify({
        version: PERSISTED_SCHEMA_VERSION,
        savedAt: 1_000,
        entries: [{ queryKey: ['hubs'], dataUpdatedAt: 1_000, data: [] }],
      }),
    );
    expect(hydratePersistedQueries(new QueryClient(), { now: () => 1_000 + 8 * 24 * 3600_000 })).toBe(0);
    expect(window.localStorage.getItem(PERSISTED_QUERY_CACHE_KEY)).toBeNull();

    // 坏存储不崩溃
    const failingStorage: StorageLike = {
      getItem: () => null,
      setItem: () => {
        throw new Error('QuotaExceededError');
      },
      removeItem: () => undefined,
    };
    const hFail = installQueryPersistence(new QueryClient(), { storage: failingStorage });
    expect(() => hFail.flush()).not.toThrow();
    hFail.unsubscribe();
  });

  it('登出/401 调用 queryClient.clear 或 clearPersistedQueryCache 会立即清盘并取消待写入定时器', () => {
    vi.useFakeTimers();
    const qc = new QueryClient();
    const handle = installQueryPersistence(qc, { debounceMs: 150 });

    qc.setQueryData(['auth', 'me'], { user: { name: 'admin' } });
    qc.setQueryData(['hubs'], [sampleNode('h1')]);
    vi.advanceTimersByTime(150);
    expect(window.localStorage.getItem(PERSISTED_QUERY_CACHE_KEY)).not.toBeNull();

    // 触发一次新的成功写入，防抖定时器处于排队中，此时立即登出清理
    qc.setQueryData(['hubs'], [sampleNode('h1'), sampleNode('h2')]);
    clearPersistedQueryCache();
    qc.clear();
    expect(window.localStorage.getItem(PERSISTED_QUERY_CACHE_KEY)).toBeNull();

    // 时间推进超过防抖延迟，已取消的定时器绝不可回写僵尸数据
    vi.advanceTimersByTime(300);
    expect(window.localStorage.getItem(PERSISTED_QUERY_CACHE_KEY)).toBeNull();
    handle.unsubscribe();
  });
});
