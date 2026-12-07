import { beforeEach, describe, expect, it, vi } from 'vitest';
import { D1NodeRepo } from '../src/db/d1/nodes';
import { resetGeoIpCacheForTests } from '../src/lib/geoip';
import { projectNodeOverview } from '../src/lib/node-overview';
import { resetRateLimitForTests } from '../src/lib/rate-limit';
import { authHeaders, loginAsAdmin, makeTestContext } from './helpers/context';
import { applyMigrations, openRawDatabase, toD1 } from './helpers/sqlite-d1';

beforeEach(() => {
  resetRateLimitForTests();
  resetGeoIpCacheForTests();
});

describe('节点提供商 provider、开放端口池 openPorts 与双栈 publicIpv6', () => {
  it('POST / PATCH /nodes 支持设置、归一化与清除 provider 与 openPorts（Memory + D1 一致）', async () => {
    const ctx = makeTestContext();
    const cookie = await loginAsAdmin(ctx);
    const headers = { ...authHeaders(cookie), 'content-type': 'application/json' };

    const created = await ctx.app.request(
      '/api/v1/nodes',
      {
        method: 'POST',
        headers,
        body: JSON.stringify({
          name: '0168-hk',
          endpoint: 'http://[2408:4005::1]:8880',
          accessMode: 'ip',
          allowInsecure: true,
          provider: '  阿里云 ',
          openPorts: [
            { port: '443-443', proto: 'tcp', note: ' Web ' },
            { port: '443', proto: 'tcp', note: 'dup' },
            { port: '20000-20010', proto: 'both', note: '备用段' },
          ],
        }),
      },
      ctx.env,
    );
    expect(created.status).toBe(201);
    const createdBody = (await created.json()) as {
      node: {
        id: string;
        provider?: string | null;
        openPorts?: Array<{ port: string; proto: string; note: string }>;
      };
    };
    expect(createdBody.node.provider).toBe('阿里云');
    expect(createdBody.node.openPorts).toEqual([
      { port: '443', proto: 'tcp', note: 'Web' },
      { port: '20000-20010', proto: 'both', note: '备用段' },
    ]);

    const badPort = await ctx.app.request(
      `/api/v1/nodes/${createdBody.node.id}`,
      {
        method: 'PATCH',
        headers,
        body: JSON.stringify({ openPorts: [{ port: '9000-8000', proto: 'tcp' }] }),
      },
      ctx.env,
    );
    expect(badPort.status).toBe(400);

    const patched = await ctx.app.request(
      `/api/v1/nodes/${createdBody.node.id}`,
      {
        method: 'PATCH',
        headers,
        body: JSON.stringify({ provider: null, openPorts: [] }),
      },
      ctx.env,
    );
    expect(patched.status).toBe(200);
    const patchedBody = (await patched.json()) as {
      node: { provider?: string | null; openPorts?: unknown[] };
    };
    expect(patchedBody.node.provider).toBeNull();
    expect(patchedBody.node.openPorts).toEqual([]);

    // D1NodeRepo 迁移列持久化验证
    const raw = openRawDatabase();
    applyMigrations(raw);
    const d1 = new D1NodeRepo(toD1(raw));
    const d1Created = await d1.create({
      name: 'd1-hk',
      endpoint: 'https://d1.example.com',
      tokenEnc: 'enc',
      provider: 'GCP',
      openPorts: [{ port: '8443', proto: 'tcp', note: 'HTTPS' }],
    });
    expect(d1Created.provider).toBe('GCP');
    expect(d1Created.openPorts).toEqual([{ port: '8443', proto: 'tcp', note: 'HTTPS' }]);
    const d1Fetched = await d1.get(d1Created.id);
    expect(d1Fetched?.provider).toBe('GCP');
    expect(d1Fetched?.openPorts).toEqual([{ port: '8443', proto: 'tcp', note: 'HTTPS' }]);
    const d1Cleared = await d1.update(d1Created.id, { provider: null, openPorts: [] });
    expect(d1Cleared?.provider).toBeNull();
    expect(d1Cleared?.openPorts).toEqual([]);
  });

  it('GET /nodes/geoip 自动识别常见云厂商简称并回传可选 provider', async () => {
    const geoFetch = vi.fn(async () =>
      new Response(
        JSON.stringify({
          success: true,
          country: '中国',
          city: '香港',
          connection: { org: 'Alibaba (US) Technology Co., Ltd.', isp: 'Aliyun' },
        }),
        { status: 200 },
      ),
    );
    const ctx = makeTestContext(undefined, undefined, geoFetch as unknown as typeof fetch);
    const cookie = await loginAsAdmin(ctx);

    const res = await ctx.app.request(
      '/api/v1/nodes/geoip?ip=2408:4005::88',
      { headers: authHeaders(cookie) },
      ctx.env,
    );
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({
      ip: '2408:4005::88',
      location: '香港',
      provider: '阿里云',
    });
  });

  it('projectNodeOverview 正确派生双栈 publicIpv6 与 IPv6-only endpoint', () => {
    const dual = projectNodeOverview({
      node: {
        id: 'nd_1',
        domain: null,
        endpoint: 'https://hk.example.com:8443',
        accessMode: 'domain',
      },
      configs: [],
      certs: [],
      tls: null,
      state: {
        host: {
          hostname: 'hk',
          os: 'Ubuntu 24.04',
          kernel: '6.8',
          uptime: 100,
          publicIp: '198.51.100.1',
          publicIpv6: '2408:4005::1',
        },
        adapters: [],
        ports: [],
      },
    });
    expect(dual.publicIp).toBe('198.51.100.1');
    expect(dual.publicIpv6).toBe('2408:4005::1');

    const v6Only = projectNodeOverview({
      node: {
        id: 'nd_2',
        domain: null,
        endpoint: 'http://[2408:4005::99]:8880',
        accessMode: 'ip',
      },
      configs: [],
      certs: [],
      tls: null,
      state: null,
    });
    expect(v6Only.publicIp).toBe('2408:4005::99');
    expect(v6Only.publicIpv6).toBe('2408:4005::99');
  });

  it('存量节点已有 location 但缺少 provider 时，/overview 与 /probe 仅回填 provider 且不覆盖手填 location', async () => {
    const geoFetch = vi.fn(async () =>
      new Response(
        JSON.stringify({
          success: true,
          country: '韩国',
          city: '首尔',
          connection: { org: 'Oracle Corporation', isp: 'Oracle Cloud' },
        }),
        { status: 200 },
      ),
    );
    const ctx = makeTestContext(undefined, undefined, geoFetch as unknown as typeof fetch);
    const cookie = await loginAsAdmin(ctx);
    const headers = { ...authHeaders(cookie), 'content-type': 'application/json' };

    const createdRes = await ctx.app.request(
      '/api/v1/nodes',
      {
        method: 'POST',
        headers,
        body: JSON.stringify({
          name: 'oracle-x86-2',
          endpoint: 'http://140.245.108.105:8880',
          accessMode: 'ip',
          allowInsecure: true,
          location: '韩国 · 自定备注',
        }),
      },
      ctx.env,
    );
    expect(createdRes.status).toBe(201);
    const { node } = (await createdRes.json()) as { node: { id: string } };

    ctx.agent.handler = async () => ({
      status: 200,
      body: {
        host: {
          hostname: 'oracle-x86-2',
          os: 'Ubuntu 24.04',
          kernel: '7.0.0-1016-oracle',
          uptime: 3600,
          publicIp: '140.245.108.105',
        },
        adapters: [],
        ports: [],
      },
    });

    const pending: Promise<unknown>[] = [];
    const execCtx = {
      waitUntil: (p: Promise<unknown>) => pending.push(p),
      passThroughOnException: () => {},
      props: {},
    } as unknown as ExecutionContext;

    const ovRes = await ctx.app.request(
      `/api/v1/nodes/${node.id}/overview`,
      { headers: authHeaders(cookie) },
      ctx.env,
      execCtx,
    );
    expect(ovRes.status).toBe(200);
    await Promise.all(pending);

    const updated = await ctx.nodes.get(node.id);
    expect(updated?.location).toBe('韩国 · 自定备注');
    expect(updated?.provider).toBe('Oracle');
  });
});
