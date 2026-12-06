import { afterEach, describe, expect, it } from 'vitest';
import worker, { getWorkerRuntime } from '../src/index';
import { RequestTiming, unionDuration } from '../src/lib/timing';
import { DEBUG_TIMING_HEADER, redactTimingLogPath } from '../src/middleware/timing';
import { resetRateLimitForTests } from '../src/lib/rate-limit';
import { resetGeoIpCacheForTests } from '../src/lib/geoip';
import type { FetchLike } from '../src/lib/node-client';
import type { Env } from '../src/types';
import { applyMigrations, openRawDatabase, toD1 } from './helpers/sqlite-d1';
import { authHeaders, loginAsAdmin, makeTestContext } from './helpers/context';

const executionCtx = {
  waitUntil: () => {},
  passThroughOnException: () => {},
  props: {},
} as unknown as ExecutionContext;

function makeWorkerEnv(db: D1Database): Env {
  return {
    DB: db,
    ASSETS: { fetch: async () => new Response('not found', { status: 404 }) },
    ENVIRONMENT: 'development',
    ADMIN_PASSWORD: 'test-pass',
    SESSION_SECRET: 'test-secret-0123456789abcdef0123456789',
    MASTER_ENC_KEY: 'test-master-key-0123456789',
  } as unknown as Env;
}

afterEach(() => {
  resetRateLimitForTests();
  resetGeoIpCacheForTests();
});

describe('Server-Timing 分段计时与按需鉴权开关', () => {
  it('unionDuration 合并重叠区间，RequestTiming 过滤非安全 detail', () => {
    expect(unionDuration([])).toBe(0);
    expect(
      unionDuration([
        [10, 40],
        [20, 60],
        [70, 90],
      ]),
    ).toBe(70);

    let now = 100;
    const timing = new RequestTiming(() => now);
    now = 115;
    timing.record('agent', 100, 115, 'fetch');
    timing.record('agent', 105, 125, 'https://1.2.3.4:8443/secret');
    timing.record('agent', 105, 125, '192.168.1.1');
    timing.record('agent', 105, 125, 'invalid token with space');
    timing.record('agent', 105, 125, 'a'.repeat(33));

    const header = timing.header(130);
    expect(header).toBe('agent;dur=25.0;desc="n=5 fetch", total;dur=30.0');
    expect(header).not.toContain('1.2.3.4');
    expect(header).not.toContain('192.168.1.1');
    expect(header).not.toContain('secret');
  });

  it('redactTimingLogPath 脱敏一次性引导票据', () => {
    expect(redactTimingLogPath('/api/v1/bootstrap/bt_secretTicket1234567890')).toBe(
      '/api/v1/bootstrap/[redacted]',
    );
    expect(redactTimingLogPath('/api/v1/nodes/nd_1/state')).toBe('/api/v1/nodes/nd_1/state');
  });

  it('未携带 X-KHC-Debug-Timing: 1 时默认静默（含健康检查、登录与已鉴权接口）', async () => {
    const ctx = makeTestContext();

    const healthRes = await ctx.app.request('/api/v1/health', {}, ctx.env);
    expect(healthRes.status).toBe(200);
    expect(healthRes.headers.get('server-timing')).toBeNull();

    const loginRes = await ctx.app.request(
      '/api/v1/auth/login',
      {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ password: 'test-pass' }),
      },
      ctx.env,
    );
    expect(loginRes.status).toBe(200);
    expect(loginRes.headers.get('server-timing')).toBeNull();
    const cookie = (loginRes.headers.get('set-cookie') ?? '').split(';')[0] ?? '';

    const meRes = await ctx.app.request('/api/v1/auth/me', { headers: { cookie } }, ctx.env);
    expect(meRes.status).toBe(200);
    expect(meRes.headers.get('server-timing')).toBeNull();

    const nodesRes = await ctx.app.request('/api/v1/nodes', { headers: { cookie } }, ctx.env);
    expect(nodesRes.status).toBe(200);
    expect(nodesRes.headers.get('server-timing')).toBeNull();
  });

  it('未鉴权请求即使携带 X-KHC-Debug-Timing: 1 也不返回 Server-Timing', async () => {
    const ctx = makeTestContext();
    const debugHeader = { [DEBUG_TIMING_HEADER]: '1' };

    const healthRes = await ctx.app.request('/api/v1/health', { headers: debugHeader }, ctx.env);
    expect(healthRes.status).toBe(200);
    expect(healthRes.headers.get('server-timing')).toBeNull();

    const badLoginRes = await ctx.app.request(
      '/api/v1/auth/login',
      {
        method: 'POST',
        headers: { ...debugHeader, 'content-type': 'application/json' },
        body: JSON.stringify({ password: 'wrong-password' }),
      },
      ctx.env,
    );
    expect(badLoginRes.status).toBe(401);
    expect(badLoginRes.headers.get('server-timing')).toBeNull();

    const okLoginRes = await ctx.app.request(
      '/api/v1/auth/login',
      {
        method: 'POST',
        headers: { ...debugHeader, 'content-type': 'application/json' },
        body: JSON.stringify({ password: 'test-pass' }),
      },
      ctx.env,
    );
    expect(okLoginRes.status).toBe(200);
    expect(okLoginRes.headers.get('server-timing')).toBeNull();

    const unauthedNodesRes = await ctx.app.request(
      '/api/v1/nodes',
      { headers: debugHeader },
      ctx.env,
    );
    expect(unauthedNodesRes.status).toBe(401);
    expect(unauthedNodesRes.headers.get('server-timing')).toBeNull();
  });

  it('已鉴权且带 X-KHC-Debug-Timing: 1 时返回 auth/d1/agent/ext/total，含 502 错误响应且不泄露主机名', async () => {
    const raw = openRawDatabase();
    try {
      applyMigrations(raw);
      const db = toD1(raw);
      const env = makeWorkerEnv(db);
      let failAgent = false;
      const secretHost = 'secret-hub-node.internal.example.com';

      const mockFetch: FetchLike = async (url) => {
        if (String(url).includes('ipwho.is')) {
          return new Response(
            JSON.stringify({ success: true, country_code: 'SG', country: 'Singapore', city: 'Singapore' }),
            { status: 200, headers: { 'content-type': 'application/json' } },
          );
        }
        if (failAgent) {
          throw new Error('ECONNREFUSED');
        }
        return new Response(
          JSON.stringify({ nodeId: 'nd_1', agentVersion: '0.20.0', apps: {}, services: [] }),
          { status: 200, headers: { 'content-type': 'application/json' } },
        );
      };

      const runtime = getWorkerRuntime(env, { fetchImpl: mockFetch });
      const loginRes = await runtime.app.fetch(
        new Request('http://localhost/api/v1/auth/login', {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({ password: 'test-pass' }),
        }),
        env,
        executionCtx,
      );
      expect(loginRes.status).toBe(200);
      const cookie = (loginRes.headers.get('set-cookie') ?? '').split(';')[0] ?? '';

      const createRes = await runtime.app.fetch(
        new Request('http://localhost/api/v1/nodes', {
          method: 'POST',
          headers: {
            cookie,
            'content-type': 'application/json',
            [DEBUG_TIMING_HEADER]: '1',
          },
          body: JSON.stringify({
            name: 'Singapore Hub',
            endpoint: `https://${secretHost}:8443`,
          }),
        }),
        env,
        executionCtx,
      );
      expect(createRes.status).toBe(201);
      const createTiming = createRes.headers.get('server-timing') ?? '';
      expect(createTiming).toContain('auth;dur=');
      expect(createTiming).toContain('d1;dur=');
      expect(createTiming).toContain('total;dur=');
      const { node } = (await createRes.json()) as { node: { id: string } };

      const stateRes = await worker.fetch(
        new Request(`http://localhost/api/v1/nodes/${node.id}/state`, {
          headers: { cookie, [DEBUG_TIMING_HEADER]: '1' },
        }),
        env,
        executionCtx,
      );
      expect(stateRes.status).toBe(200);
      const stateTiming = stateRes.headers.get('server-timing') ?? '';
      expect(stateTiming).toContain('auth;dur=');
      expect(stateTiming).toContain('d1;dur=');
      expect(stateTiming).toContain('agent;dur=');
      expect(stateTiming).toContain('fetch');
      expect(stateTiming).toContain('total;dur=');
      expect(stateTiming).not.toContain(secretHost);
      expect(stateTiming).not.toContain(node.id);

      const geoRes = await runtime.app.fetch(
        new Request('http://localhost/api/v1/nodes/geoip?ip=8.8.8.8', {
          headers: { cookie, [DEBUG_TIMING_HEADER]: '1' },
        }),
        env,
        executionCtx,
      );
      expect(geoRes.status).toBe(200);
      const geoTiming = geoRes.headers.get('server-timing') ?? '';
      expect(geoTiming).toContain('ext;dur=');
      expect(geoTiming).toContain('geoip');

      failAgent = true;
      const errRes = await runtime.app.fetch(
        new Request(`http://localhost/api/v1/nodes/${node.id}/apps/wireguard/rotate_peer`, {
          method: 'POST',
          headers: {
            cookie,
            'content-type': 'application/json',
            [DEBUG_TIMING_HEADER]: '1',
          },
          body: JSON.stringify({ params: { peer: 'phone' }, idempotencyKey: 'idem-timing-502' }),
        }),
        env,
        executionCtx,
      );
      expect(errRes.status).toBe(502);
      const errTiming = errRes.headers.get('server-timing') ?? '';
      expect(errTiming).toContain('auth;dur=');
      expect(errTiming).toContain('d1;dur=');
      expect(errTiming).toContain('agent;dur=');
      expect(errTiming).toContain('total;dur=');
      expect(errTiming).not.toContain(secretHost);
    } finally {
      raw.close();
    }
  });

  it('makeTestContext 下普通与 debug 请求符合门控约定', async () => {
    const ctx = makeTestContext();
    const cookie = await loginAsAdmin(ctx);

    const silentRes = await ctx.app.request('/api/v1/nodes', { headers: authHeaders(cookie) }, ctx.env);
    expect(silentRes.headers.get('server-timing')).toBeNull();

    const debugRes = await ctx.app.request(
      '/api/v1/nodes',
      { headers: { ...authHeaders(cookie), [DEBUG_TIMING_HEADER]: '1' } },
      ctx.env,
    );
    const header = debugRes.headers.get('server-timing') ?? '';
    expect(header).toContain('auth;dur=');
    expect(header).toContain('total;dur=');
  });
});
