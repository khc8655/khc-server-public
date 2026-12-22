import { beforeEach, describe, expect, it, vi } from 'vitest';
import { D1NodeRepo } from '../src/db/d1/nodes';
import { resetRateLimitForTests } from '../src/lib/rate-limit';
import { HubUnreachableError } from '../src/lib/node-client';
import { resolveSecretRefs } from '../src/lib/secret-refs';
import { authHeaders, createNode, loginAsAdmin, makeTestContext } from './helpers/context';

beforeEach(() => resetRateLimitForTests());

const stateBody = {
  host: { hostname: 'hub', publicIp: '198.51.100.10' },
  agent: { version: '0.24.3', serverTime: 1_700_000_000 },
  adapters: [
    {
      name: 'wireguard',
      version: '1.0.0',
      status: { installed: false, running: false },
    },
    {
      name: 'caddy-site',
      version: '1.0.0',
      status: {
        installed: true,
        running: true,
        siteHealth: [
          {
            name: 'app-1',
            domain: 'app.example.com',
            state: 'ok',
            status: 200,
            upstreams: ['127.0.0.1:8080'],
          },
        ],
      },
    },
    { name: 'host-ops', version: '1.0.0' },
  ],
  ports: [],
};

describe('POST /nodes/:id/probe & GET /certs/expiring（单节点探活与 #227 优化）', () => {
  it('已下线旧批量接口 POST /nodes/probe（返回 404）', async () => {
    const ctx = makeTestContext();
    const cookie = await loginAsAdmin(ctx);
    const res = await ctx.app.request(
      '/api/v1/nodes/probe',
      { method: 'POST', headers: authHeaders(cookie) },
      ctx.env,
    );
    expect(res.status).toBe(404);
  });

  it('POST /nodes/:id/probe 返回可达结果、应用状态与同源 projection，60s 节流写 lastSeenAt', async () => {
    const ctx = makeTestContext();
    const cookie = await loginAsAdmin(ctx);
    const headers = authHeaders(cookie);
    const fast = await createNode(ctx, cookie);
    const other = await createNode(ctx, cookie);
    await ctx.apps.put(fast.id, 'caddy-site', {
      schemaVersion: 1,
      config: {
        sites: [
          { name: 'app-1', domains: ['app.example.com'], listenPort: 443, enabled: true },
        ],
      },
      actor: 'admin',
    });

    const batchSpy = vi.spyOn(ctx.nodes, 'touchLastSeenBatch');
    ctx.agent.handler = async (_method, path, _body, node) => {
      expect(path).toBe('/state');
      if (node?.id === fast.id) return { status: 200, body: stateBody };
      throw new HubUnreachableError('Hub 不可达', { direct: 'ECONNREFUSED' });
    };

    const okRes = await ctx.app.request(
      `/api/v1/nodes/${fast.id}/probe`,
      { method: 'POST', headers },
      ctx.env,
    );
    expect(okRes.status).toBe(200);
    const okBody = (await okRes.json()) as {
      probedAt: number;
      node: {
        id: string;
        reachable: boolean;
        lastSeenAt: number | null;
        agentVersion?: string | null;
        apps?: Array<{ name: string }>;
        projection?: { apps: { total: number; online: number | null } };
      };
    };
    expect(okBody.node.id).toBe(fast.id);
    expect(okBody.node.reachable).toBe(true);
    expect(okBody.node.agentVersion).toBe('0.24.3');
    expect(okBody.node.apps?.map((a) => a.name)).toEqual(['wireguard', 'caddy-site', 'host-ops']);
    expect(okBody.node.apps?.find((a) => a.name === 'caddy-site')).toMatchObject({
      installed: true,
      running: true,
    });
    expect(okBody.node.projection?.apps).toMatchObject({ total: 1, online: 1 });
    expect((await ctx.nodes.get(fast.id))?.lastSeenAt).toBe(okBody.probedAt);
    expect((await ctx.nodes.get(other.id))?.lastSeenAt).toBeNull();
    expect(batchSpy).toHaveBeenCalledTimes(1);

    // 60 秒内再次探测不重复写 D1
    const secondOkRes = await ctx.app.request(
      `/api/v1/nodes/${fast.id}/probe`,
      { method: 'POST', headers },
      ctx.env,
    );
    expect(secondOkRes.status).toBe(200);
    expect(batchSpy).toHaveBeenCalledTimes(1);

    // 离线节点也返回 200 + reachable:false，且不写 D1
    const offRes = await ctx.app.request(
      `/api/v1/nodes/${other.id}/probe`,
      { method: 'POST', headers },
      ctx.env,
    );
    expect(offRes.status).toBe(200);
    const offBody = (await offRes.json()) as {
      node: { id: string; reachable: boolean; error: string | null };
    };
    expect(offBody.node.id).toBe(other.id);
    expect(offBody.node.reachable).toBe(false);
    expect(offBody.node.error).toContain('Hub 不可达');
    expect((await ctx.nodes.get(other.id))?.lastSeenAt).toBeNull();
  });

  it('Agent /state 返回非 2xx 或 D1 读异常时，单节点探测降级返回 200 绝不 500（P2-10）', async () => {
    const ctx = makeTestContext();
    const cookie = await loginAsAdmin(ctx);
    const headers = authHeaders(cookie);
    const { id } = await createNode(ctx, cookie);

    // 1) Agent 返回 401 -> reachable=false，不更新 lastSeenAt
    ctx.agent.handler = async () => ({ status: 401, body: { error: { code: 'unauthorized' } } });
    const res401 = await ctx.app.request(`/api/v1/nodes/${id}/probe`, { method: 'POST', headers }, ctx.env);
    expect(res401.status).toBe(200);
    const body401 = (await res401.json()) as { node: { reachable: boolean; apps?: unknown } };
    expect(body401.node.reachable).toBe(false);
    expect(body401.node.apps).toBeUndefined();

    // 2) Agent 正常但 D1 certs.list 抛错 -> 降级空数组返回 200，不抛 500
    ctx.agent.handler = async () => ({ status: 200, body: stateBody });
    vi.spyOn(ctx.certs, 'list').mockRejectedValueOnce(new Error('D1 read error'));
    const resDegraded = await ctx.app.request(
      `/api/v1/nodes/${id}/probe`,
      { method: 'POST', headers },
      ctx.env,
    );
    expect(resDegraded.status).toBe(200);
    const bodyDegraded = (await resDegraded.json()) as { node: { reachable: boolean } };
    expect(bodyDegraded.node.reachable).toBe(true);
  });

  it('POST /nodes/:id/probe 未鉴权 401、不存在 404，并通过 waitUntil 异步回填位置与 lastSeenAt 不阻塞响应', async () => {
    let releaseGeo!: () => void;
    const geoGate = new Promise<void>((resolve) => {
      releaseGeo = resolve;
    });
    const geoFetch = vi.fn(async () => {
      await geoGate;
      return new Response(JSON.stringify({ success: true, country: '日本', city: '东京' }), {
        status: 200,
      });
    });
    const ctx = makeTestContext(undefined, undefined, geoFetch as unknown as typeof fetch);
    expect((await ctx.app.request('/api/v1/nodes/nd_1/probe', { method: 'POST' }, ctx.env)).status).toBe(401);

    const cookie = await loginAsAdmin(ctx);
    const headers = authHeaders(cookie);
    expect(
      (await ctx.app.request('/api/v1/nodes/nd_missing/probe', { method: 'POST', headers }, ctx.env)).status,
    ).toBe(404);

    const tunnel = await ctx.tunnels.create({
      name: 'jp-t',
      hostname: 'jp-t.example.com',
      originPort: 8880,
      tokenEnc: 'enc-dummy',
    });
    const created = await ctx.app.request(
      '/api/v1/nodes',
      {
        method: 'POST',
        headers,
        body: JSON.stringify({ name: 'jp-node', accessMode: 'tunnel', tunnelId: tunnel.id }),
      },
      ctx.env,
    );
    const { node } = (await created.json()) as { node: { id: string } };
    ctx.agent.handler = async () => ({ status: 200, body: stateBody });

    const pending: Promise<unknown>[] = [];
    const execCtx = {
      waitUntil: (p: Promise<unknown>) => pending.push(p),
      passThroughOnException: () => {},
      props: {},
    } as unknown as ExecutionContext;

    const res = await ctx.app.request(
      `/api/v1/nodes/${node.id}/probe`,
      { method: 'POST', headers },
      ctx.env,
      execCtx,
    );
    expect(res.status).toBe(200);
    // lastSeenAt 与 GeoIP 回填均走 waitUntil，不阻塞响应
    expect(pending.length).toBeGreaterThanOrEqual(2);
    expect((await ctx.nodes.get(node.id))?.location).toBeNull();

    releaseGeo();
    await Promise.all(pending);
    expect((await ctx.nodes.get(node.id))?.location).toBe('日本 · 东京');
  });

  it('D1NodeRepo.touchLastSeenBatch 与 backfillGeoIfEmpty 使用单条 SQL（COALESCE 永不覆盖手填值）', async () => {
    const bound: unknown[][] = [];
    const sqls: string[] = [];
    const fakeDb = {
      prepare(sql: string) {
        sqls.push(sql);
        return {
          bind(...args: unknown[]) {
            bound.push(args);
            return { run: async () => ({ success: true }) };
          },
        };
      },
    } as unknown as D1Database;
    const repo = new D1NodeRepo(fakeDb);
    await repo.touchLastSeenBatch(['n1', 'n2', 'n1'], 1_700_000_000);
    expect(sqls[0]).toContain('WHERE id IN (?, ?)');
    expect(bound[0]).toEqual([1_700_000_000, expect.any(Number), 'n1', 'n2']);

    await repo.backfillGeoIfEmpty('n1', { location: '东京', provider: 'Oracle Cloud' });
    expect(sqls[1]).toContain('COALESCE(location, ?)');
    expect(sqls[1]).toContain('COALESCE(provider, ?)');
  });

  it('#227：静态 /assets/* 返回 immutable 长缓存；GET /apps 缓存 /adapters；resolveSecretRefs 去重并发', async () => {
    const ctx = makeTestContext();
    const cookie = await loginAsAdmin(ctx);
    const headers = authHeaders(cookie);
    const { id } = await createNode(ctx, cookie);

    // 1) /assets/* 返回 immutable 长缓存，HTML 保持 no-store
    ctx.env.ASSETS = {
      fetch: async (req: Request) => {
        const pathname = new URL(req.url).pathname;
        if (pathname.startsWith('/assets/')) {
          return new Response('console.log(1)', {
            status: 200,
            headers: { 'content-type': 'application/javascript' },
          });
        }
        return new Response('<!doctype html>', {
          status: 200,
          headers: { 'content-type': 'text/html; charset=utf-8' },
        });
      },
    } as unknown as Fetcher;
    const assetRes = await ctx.app.request('/assets/index-abc123.js', {}, ctx.env);
    expect(assetRes.headers.get('cache-control')).toBe('public, max-age=31536000, immutable');
    const htmlRes = await ctx.app.request('/', {}, ctx.env);
    expect(htmlRes.headers.get('cache-control')).toContain('no-store');

    // 2) GET /nodes/:id/apps 10 分钟内复用 Agent /adapters 缓存
    let adapterCalls = 0;
    ctx.agent.handler = async (_method, path) => {
      if (path === '/adapters') {
        adapterCalls += 1;
        return {
          status: 200,
          body: { adapters: [{ name: 'caddy-site', version: '1.0.0', api: 1, actions: {}, schema: {} }] },
        };
      }
      return { status: 200, body: {} };
    };
    expect((await ctx.app.request(`/api/v1/nodes/${id}/apps`, { headers }, ctx.env)).status).toBe(200);
    expect((await ctx.app.request(`/api/v1/nodes/${id}/apps`, { headers }, ctx.env)).status).toBe(200);
    expect(adapterCalls).toBe(1);

    // 3) resolveSecretRefs 对多处引用同一 $cert 只查 1 次 D1/解密
    const cert = await ctx.certs.create({
      name: 'wild',
      domains: ['*.example.com'],
      issuer: 'acme',
      notAfter: Math.floor(Date.now() / 1000) + 90 * 86_400,
      certPem: 'CERT-PEM',
      keyPem: 'KEY-PEM',
      sourceNodeId: null,
    });
    const materialSpy = vi.spyOn(ctx.certs, 'material');
    const resolved = (await resolveSecretRefs(
      { certs: ctx.certs, settings: ctx.settings } as unknown as Parameters<typeof resolveSecretRefs>[0],
      {
      sites: [
        { name: 'a', tls: { cert: { $cert: cert.id } } },
        { name: 'b', tls: { cert: { $cert: cert.id } } },
        { name: 'c', tls: { cert: { $cert: cert.id } } },
      ],
    })) as { sites: Array<{ tls: { cert: { certPem: string } } }> };
    expect(materialSpy).toHaveBeenCalledTimes(1);
    expect(resolved.sites.map((s) => s.tls.cert.certPem)).toEqual(['CERT-PEM', 'CERT-PEM', 'CERT-PEM']);
  });

  it('GET /certs/expiring 返回 ≤15 天临期及已过期证书摘要，未鉴权 401', async () => {
    const ctx = makeTestContext();
    expect((await ctx.app.request('/api/v1/certs/expiring', {}, ctx.env)).status).toBe(401);

    const cookie = await loginAsAdmin(ctx);
    const headers = authHeaders(cookie);
    const now = Math.floor(Date.now() / 1000);
    await ctx.certs.create({
      name: 'soon-cert',
      domains: ['soon.example.com'],
      issuer: 'acme',
      notAfter: now + 5 * 86_400,
      certPem: 'CERT',
      keyPem: 'KEY',
      sourceNodeId: null,
      autoSync: true,
      acme: { provider: 'cf-dns01', credentialKey: 'dns.cf', ca: null, keyType: null },
    });
    await ctx.certs.create({
      name: 'far-cert',
      domains: ['far.example.com'],
      issuer: 'manual',
      notAfter: now + 45 * 86_400,
      certPem: 'CERT',
      keyPem: 'KEY',
      sourceNodeId: null,
    });

    const res = await ctx.app.request('/api/v1/certs/expiring', { headers }, ctx.env);
    expect(res.status).toBe(200);
    const body = (await res.json()) as {
      checkedAt: number;
      expiringCerts: Array<{ name: string; daysLeft: number; renewable?: boolean }>;
    };
    expect(body.checkedAt).toBeGreaterThan(0);
    expect(body.expiringCerts.map((c) => c.name)).toEqual(['soon-cert']);
    expect(body.expiringCerts[0]?.renewable).toBe(true);
  });
});
