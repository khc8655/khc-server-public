import { beforeEach, describe, expect, it, vi } from 'vitest';
import { resetGeoIpCacheForTests } from '../src/lib/geoip';
import { resetRateLimitForTests } from '../src/lib/rate-limit';
import { authHeaders, createNode, loginAsAdmin, makeTestContext } from './helpers/context';

beforeEach(() => {
  resetRateLimitForTests();
  resetGeoIpCacheForTests();
});

describe('节点主机位置、公网 IP 探测与服务派生（B1）', () => {
  it('POST / PATCH /nodes 支持设置、更新与清除 location 并校验长度', async () => {
    const ctx = makeTestContext();
    const cookie = await loginAsAdmin(ctx);
    const headers = authHeaders(cookie);

    const created = await ctx.app.request(
      '/api/v1/nodes',
      {
        method: 'POST',
        headers,
        body: JSON.stringify({
          name: 'tokyo-vm',
          endpoint: 'https://tokyo.example.com:2053',
          location: ' 日本 · 东京 ',
        }),
      },
      ctx.env,
    );
    expect(created.status).toBe(201);
    const createdBody = (await created.json()) as {
      node: { id: string; location?: string | null };
    };
    expect(createdBody.node.location).toBe('日本 · 东京');

    const tooLong = await ctx.app.request(
      `/api/v1/nodes/${createdBody.node.id}`,
      {
        method: 'PATCH',
        headers,
        body: JSON.stringify({ location: 'a'.repeat(65) }),
      },
      ctx.env,
    );
    expect(tooLong.status).toBe(400);

    const updated = await ctx.app.request(
      `/api/v1/nodes/${createdBody.node.id}`,
      {
        method: 'PATCH',
        headers,
        body: JSON.stringify({ location: '新加坡' }),
      },
      ctx.env,
    );
    expect(updated.status).toBe(200);
    expect(((await updated.json()) as { node: { location?: string | null } }).node.location).toBe(
      '新加坡',
    );

    const cleared = await ctx.app.request(
      `/api/v1/nodes/${createdBody.node.id}`,
      {
        method: 'PATCH',
        headers,
        body: JSON.stringify({ location: null }),
      },
      ctx.env,
    );
    expect(cleared.status).toBe(200);
    expect(((await cleared.json()) as { node: { location?: string | null } }).node.location).toBeNull();
  });

  it('GET /nodes/geoip 校验公网 IP、过滤私网与 Cloudflare 边缘 IP，并缓存上游中文位置', async () => {
    const geoFetch = vi.fn(async (input: RequestInfo | URL) => {
      const url = String(input);
      if (url.includes('203.0.113.10')) {
        return new Response(
          JSON.stringify({ success: true, country: '日本', region: '东京都', city: '东京' }),
          { status: 200 },
        );
      }
      return new Response(JSON.stringify({ success: false }), { status: 200 });
    });
    const ctx = makeTestContext(undefined, undefined, geoFetch as unknown as typeof fetch);
    const cookie = await loginAsAdmin(ctx);

    const bad = await ctx.app.request(
      '/api/v1/nodes/geoip?ip=192.168.1.10',
      { headers: authHeaders(cookie) },
      ctx.env,
    );
    expect(bad.status).toBe(400);
    expect(geoFetch).not.toHaveBeenCalled();

    const cfEdge = await ctx.app.request(
      '/api/v1/nodes/geoip?ip=104.16.132.229',
      { headers: authHeaders(cookie) },
      ctx.env,
    );
    expect(cfEdge.status).toBe(200);
    expect(await cfEdge.json()).toEqual({ ip: '104.16.132.229', location: null });
    expect(geoFetch).not.toHaveBeenCalled();

    const hit1 = await ctx.app.request(
      '/api/v1/nodes/geoip?ip=203.0.113.10',
      { headers: authHeaders(cookie) },
      ctx.env,
    );
    expect(hit1.status).toBe(200);
    expect(await hit1.json()).toEqual({ ip: '203.0.113.10', location: '日本 · 东京' });
    expect(geoFetch).toHaveBeenCalledTimes(1);

    const hit2 = await ctx.app.request(
      '/api/v1/nodes/geoip?ip=203.0.113.10',
      { headers: authHeaders(cookie) },
      ctx.env,
    );
    expect(hit2.status).toBe(200);
    expect(geoFetch).toHaveBeenCalledTimes(1);
  });

  it('GET /nodes/:id/overview 正确派生 publicIp、installedServices，并通过 waitUntil 异步回填空 location', async () => {
    let releaseGeo!: () => void;
    const geoGate = new Promise<void>((resolve) => {
      releaseGeo = resolve;
    });
    const geoFetch = vi.fn(async () => {
      await geoGate;
      return new Response(JSON.stringify({ success: true, country: '新加坡', city: '新加坡' }), {
        status: 200,
      });
    });
    const ctx = makeTestContext(undefined, undefined, geoFetch as unknown as typeof fetch);
    const cookie = await loginAsAdmin(ctx);

    const tunnelRes = await ctx.app.request(
      '/api/v1/tunnels',
      {
        method: 'POST',
        headers: authHeaders(cookie),
        body: JSON.stringify({
          name: 'aws-sg',
          hostname: 'aws.example.com',
          originPort: 8880,
          token: 'cf-tunnel-secret-token-0123456789',
        }),
      },
      ctx.env,
    );
    expect(tunnelRes.status).toBe(201);
    const { tunnel } = (await tunnelRes.json()) as { tunnel: { id: string } };
    const nodeRes = await ctx.app.request(
      '/api/v1/nodes',
      {
        method: 'POST',
        headers: authHeaders(cookie),
        body: JSON.stringify({
          name: 'arm1-tunnel',
          accessMode: 'tunnel',
          tunnelId: tunnel.id,
        }),
      },
      ctx.env,
    );
    expect(nodeRes.status).toBe(201);
    const { node: tunnelNode } = (await nodeRes.json()) as { node: { id: string } };

    ctx.agent.handler = async () => ({
      status: 200,
      body: {
        host: {
          hostname: 'arm1',
          os: 'Ubuntu 24.04',
          kernel: '6.8.0',
          uptime: 3600,
          publicIp: '198.51.100.88',
        },
        ops: {
          services: {
            services: [
              { name: 'khc-agent', state: 'active' },
              { name: 'caddy', state: 'inactive' },
            ],
            failedUnits: [],
          },
        },
        adapters: [
          { name: 'caddy-site', version: '1.0.0', status: { installed: false } },
          {
            name: 'app-catalog',
            version: '1.0.0',
            status: {
              installedDetail: {
                'sing-box::default': {
                  manifestId: 'sing-box',
                  instance: 'default',
                  version: '1.14.7',
                  units: [{ name: 'khc-sing-box-default.service', state: 'active', active: true }],
                },
              },
            },
          },
          {
            name: 'node-exporter',
            version: '1.0.0',
            status: { installed: true, running: false },
          },
        ],
        ports: [],
      },
    });

    const pending: Promise<unknown>[] = [];
    const execCtx = {
      waitUntil: (p: Promise<unknown>) => pending.push(p),
      passThroughOnException: () => {},
      props: {},
    } as unknown as ExecutionContext;

    // 首轮请求立刻响应，不等待外部 GeoIP 往返完成
    const ov1 = await ctx.app.request(
      `/api/v1/nodes/${tunnelNode.id}/overview`,
      { headers: authHeaders(cookie) },
      ctx.env,
      execCtx,
    );
    expect(ov1.status).toBe(200);
    const ovBody = (await ov1.json()) as {
      node: { location?: string | null };
      overview: {
        publicIp?: string | null;
        installedServices?: Array<{ key: string; name: string; state: string; target: { kind: string } }>;
      };
    };
    expect(ovBody.overview.publicIp).toBe('198.51.100.88');
    expect(ovBody.node.location).toBeNull();
    // lastSeenAt 与 GeoIP 均经 waitUntil 异步执行，不阻塞响应（#227）
    expect(pending.length).toBeGreaterThanOrEqual(1);
    // 纯 Tunnel 节点未装 Caddy 时不虚报 caddy 服务
    expect(ovBody.overview.installedServices).toEqual([
      {
        key: 'systemd:khc-agent.service',
        name: 'khc-agent',
        state: 'running',
        target: { kind: 'systemd', unit: 'khc-agent.service' },
      },
      {
        key: 'manifest:sing-box::default',
        name: 'sing-box',
        state: 'running',
        target: { kind: 'manifest', manifestId: 'sing-box', instance: 'default' },
      },
      {
        key: 'adapter:node-exporter',
        name: 'node-exporter',
        state: 'stopped',
        target: { kind: 'adapter', app: 'node-exporter' },
      },
    ]);

    // 放行并等待后台 waitUntil 任务收敛，后续请求可直接读到自动回填结果
    releaseGeo();
    await Promise.all(pending);
    expect((await ctx.nodes.get(tunnelNode.id))?.location).toBe('新加坡');

    // 手动设置的 location 永不被自动识别覆盖
    await ctx.nodes.update(tunnelNode.id, { location: '手动地域' });
    const ov2 = await ctx.app.request(
      `/api/v1/nodes/${tunnelNode.id}/overview`,
      { headers: authHeaders(cookie) },
      ctx.env,
      execCtx,
    );
    expect(((await ov2.json()) as { node: { location?: string | null } }).node.location).toBe(
      '手动地域',
    );
    expect(geoFetch).toHaveBeenCalledTimes(1);
  });

  it('POST /nodes/:id/probe 旧 Agent 仅 IP 直连模式兜底字面 IP 异步回填位置', async () => {
    const geoFetch = vi.fn(async (input: RequestInfo | URL) => {
      const url = String(input);
      if (url.includes('203.0.113.1')) {
        return new Response(JSON.stringify({ success: true, country: '美国', city: '圣何塞' }));
      }
      return new Response(JSON.stringify({ success: true, country: '韩国', city: '首尔' }));
    });
    const ctx = makeTestContext(undefined, undefined, geoFetch as unknown as typeof fetch);
    const cookie = await loginAsAdmin(ctx);

    const mkIpNode = async (name: string, ip: string) => {
      const r = await ctx.app.request(
        '/api/v1/nodes',
        {
          method: 'POST',
          headers: authHeaders(cookie),
          body: JSON.stringify({
            name,
            endpoint: `http://${ip}:8880`,
            accessMode: 'ip',
            allowInsecure: true,
          }),
        },
        ctx.env,
      );
      expect(r.status).toBe(201);
      return ((await r.json()) as { node: { id: string } }).node;
    };
    const n1 = await mkIpNode('ip-1', '203.0.113.1');
    const { id: domainId } = await createNode(ctx, cookie);

    ctx.agent.handler = async () => ({
      status: 200,
      // 旧 Agent 不上报 host.publicIp
      body: { host: { hostname: 'legacy' }, adapters: [], ports: [] },
    });

    const pending: Promise<unknown>[] = [];
    const execCtx = {
      waitUntil: (p: Promise<unknown>) => pending.push(p),
      passThroughOnException: () => {},
      props: {},
    } as unknown as ExecutionContext;

    const probeRes = await ctx.app.request(
      `/api/v1/nodes/${n1.id}/probe`,
      { method: 'POST', headers: authHeaders(cookie) },
      ctx.env,
      execCtx,
    );
    expect(probeRes.status).toBe(200);
    await Promise.all(pending);
    expect((await ctx.nodes.get(n1.id))?.location).toBe('美国 · 圣何塞');

    const domainProbe = await ctx.app.request(
      `/api/v1/nodes/${domainId}/probe`,
      { method: 'POST', headers: authHeaders(cookie) },
      ctx.env,
      execCtx,
    );
    expect(domainProbe.status).toBe(200);
    expect((await ctx.nodes.get(domainId))?.location).toBeNull();
    expect(geoFetch).toHaveBeenCalledTimes(1);
  });

  it('ipwho.is 限流或失败时自动回退 get.geojs.io 与 api.ip.sb，并输出中文地点与命中缓存', async () => {
    const geoFetch = vi.fn(async (input: RequestInfo | URL) => {
      const url = String(input);
      if (url.includes('ipwho.is')) {
        return new Response(JSON.stringify({ success: false, message: 'rate limit' }), { status: 429 });
      }
      if (url.includes('get.geojs.io')) {
        if (url.includes('140.245.108.105')) {
          return new Response(
            JSON.stringify({ country_code: 'SG', country: 'Singapore', city: 'Loyang' }),
            { status: 200 },
          );
        }
        if (url.includes('198.51.100.70')) {
          return new Response(
            JSON.stringify({ country_code: 'HK', country: 'Hong Kong', city: 'Central' }),
            { status: 200 },
          );
        }
        if (url.includes('203.0.113.88')) {
          return new Response('unavailable', { status: 503 });
        }
        if (url.includes('203.0.113.99')) {
          return new Response(
            JSON.stringify({ country_code: 'CN', country: 'China', region: 'Zhejiang', city: 'Hangzhou' }),
            { status: 200 },
          );
        }
      }
      if (url.includes('api.ip.sb') && url.includes('203.0.113.88')) {
        return new Response(
          JSON.stringify({ country_code: 'JP', country: 'Japan', city: 'Tokyo' }),
          { status: 200 },
        );
      }
      return new Response(JSON.stringify({ error: 'not found' }), { status: 404 });
    });
    const ctx = makeTestContext(undefined, undefined, geoFetch as unknown as typeof fetch);
    const cookie = await loginAsAdmin(ctx);

    const sg = await ctx.app.request(
      '/api/v1/nodes/geoip?ip=140.245.108.105',
      { headers: authHeaders(cookie) },
      ctx.env,
    );
    expect(sg.status).toBe(200);
    expect(await sg.json()).toEqual({ ip: '140.245.108.105', location: '新加坡' });

    const hk = await ctx.app.request(
      '/api/v1/nodes/geoip?ip=198.51.100.70',
      { headers: authHeaders(cookie) },
      ctx.env,
    );
    expect(hk.status).toBe(200);
    expect(await hk.json()).toEqual({ ip: '198.51.100.70', location: '香港' });

    const jp = await ctx.app.request(
      '/api/v1/nodes/geoip?ip=203.0.113.88',
      { headers: authHeaders(cookie) },
      ctx.env,
    );
    expect(jp.status).toBe(200);
    expect(await jp.json()).toEqual({ ip: '203.0.113.88', location: '日本 · 东京' });

    const cn = await ctx.app.request(
      '/api/v1/nodes/geoip?ip=203.0.113.99',
      { headers: authHeaders(cookie) },
      ctx.env,
    );
    expect(cn.status).toBe(200);
    expect(await cn.json()).toEqual({ ip: '203.0.113.99', location: '中国 · 杭州' });

    const callsBeforeCache = geoFetch.mock.calls.length;
    const jpCached = await ctx.app.request(
      '/api/v1/nodes/geoip?ip=203.0.113.88',
      { headers: authHeaders(cookie) },
      ctx.env,
    );
    expect(jpCached.status).toBe(200);
    expect(await jpCached.json()).toEqual({ ip: '203.0.113.88', location: '日本 · 东京' });
    expect(geoFetch).toHaveBeenCalledTimes(callsBeforeCache);
  });
});
