import { afterEach, describe, expect, it } from 'vitest';
import { getWorkerRuntime } from '../src/index';
import {
  D1_BOOKMARK_COOKIE,
  buildClearD1BookmarkCookie,
  buildD1BookmarkCookie,
  currentD1Session,
  isValidD1Bookmark,
  readD1BookmarkCookie,
} from '../src/lib/d1-session';
import { shouldBypassD1Session } from '../src/middleware/d1-session';
import { resetRateLimitForTests } from '../src/lib/rate-limit';
import type { Env } from '../src/types';
import { applyMigrations, openRawDatabase, toD1 } from './helpers/sqlite-d1';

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

function getSetCookies(res: Response): string[] {
  if (typeof res.headers.getSetCookie === 'function') {
    return res.headers.getSetCookie();
  }
  const raw = res.headers.get('set-cookie');
  return raw ? [raw] : [];
}

function cookiePair(setCookies: string[], name: string): string | null {
  const prefix = `${name}=`;
  const hit = setCookies.find((entry) => entry.startsWith(prefix));
  if (!hit) return null;
  return hit.split(';')[0] ?? null;
}

afterEach(() => {
  resetRateLimitForTests();
});

describe('ADR-0022 D1 Read Replication 会话与安全直连例外', () => {
  it('bookmark 校验拒绝保留约束关键词与控制字符，Cookie 构造遵循 HttpOnly/SameSite/Path=/api', () => {
    expect(isValidD1Bookmark('00000001-00000000-00000000-00000001')).toBe(true);
    expect(isValidD1Bookmark('first-primary')).toBe(false);
    expect(isValidD1Bookmark('first-unconstrained')).toBe(false);
    expect(isValidD1Bookmark('bad;cookie=1')).toBe(false);
    expect(isValidD1Bookmark('')).toBe(false);

    expect(
      readD1BookmarkCookie(`${D1_BOOKMARK_COOKIE}=00000001-bm; khc_sess=abc`),
    ).toBe('00000001-bm');
    expect(readD1BookmarkCookie(`${D1_BOOKMARK_COOKIE}=first-unconstrained`)).toBeNull();

    const secureCookie = buildD1BookmarkCookie('00000001-bm', true);
    expect(secureCookie).toContain(`${D1_BOOKMARK_COOKIE}=00000001-bm`);
    expect(secureCookie).toContain('HttpOnly');
    expect(secureCookie).toContain('SameSite=Strict');
    expect(secureCookie).toContain('Path=/api');
    expect(secureCookie).toContain('Secure');
    expect(secureCookie).not.toContain('Domain=');

    const cleared = buildClearD1BookmarkCookie(false);
    expect(cleared).toContain(`${D1_BOOKMARK_COOKIE}=`);
    expect(cleared).toContain('Max-Age=0');
  });

  it('shouldBypassD1Session 覆盖 health/version/auth/bootstrap 路径', () => {
    expect(shouldBypassD1Session('/api/v1/health')).toBe(true);
    expect(shouldBypassD1Session('/api/v1/version')).toBe(true);
    expect(shouldBypassD1Session('/api/v1/auth/login')).toBe(true);
    expect(shouldBypassD1Session('/api/v1/auth/logout')).toBe(true);
    expect(shouldBypassD1Session('/api/v1/auth/logout-all')).toBe(true);
    expect(shouldBypassD1Session('/api/v1/auth/me')).toBe(true);
    expect(shouldBypassD1Session('/api/v1/bootstrap')).toBe(true);
    expect(shouldBypassD1Session('/api/v1/bootstrap/bt_abcdefghijklmnopqrstuv')).toBe(true);
    expect(shouldBypassD1Session('/api/v1/nodes/nd_1/bootstrap/tls')).toBe(true);
    expect(shouldBypassD1Session('/api/v1/nodes')).toBe(false);
    expect(shouldBypassD1Session('/api/v1/certs')).toBe(false);
  });

  it('GET 走 first-unconstrained、写请求走 first-primary、合法 bookmark 复用且异常回退', async () => {
    const raw = openRawDatabase();
    try {
      applyMigrations(raw);
      const withSessionCalls: Array<string | undefined> = [];
      let throwOnBookmark: string | null = null;
      const baseDb = toD1(raw, {
        onWithSession: (constraintOrBookmark) => {
          withSessionCalls.push(constraintOrBookmark);
          if (throwOnBookmark && constraintOrBookmark === throwOnBookmark) {
            throw new Error('stale bookmark');
          }
        },
      });
      const env = makeWorkerEnv(baseDb);
      const { app } = getWorkerRuntime(env);

      // 登录必须直连主库（即使客户端带有旧 khc_d1bm Cookie）
      const loginRes = await app.fetch(
        new Request('https://panel.example.com/api/v1/auth/login', {
          method: 'POST',
          headers: {
            'content-type': 'application/json',
            cookie: `${D1_BOOKMARK_COOKIE}=stale-bookmark-from-client`,
          },
          body: JSON.stringify({ password: 'test-pass' }),
        }),
        env,
        executionCtx,
      );
      expect(loginRes.status).toBe(200);
      expect(withSessionCalls).toHaveLength(0);
      const loginCookies = getSetCookies(loginRes);
      const sessCookie = cookiePair(loginCookies, 'khc_sess')!;
      expect(sessCookie).toBeTruthy();
      expect(cookiePair(loginCookies, D1_BOOKMARK_COOKIE)).toBeNull();

      // 无书签 GET /nodes → first-unconstrained + 下发 khc_d1bm（https 带 Secure）
      const getNodesRes = await app.fetch(
        new Request('https://panel.example.com/api/v1/nodes', {
          headers: { cookie: sessCookie },
        }),
        env,
        executionCtx,
      );
      expect(getNodesRes.status).toBe(200);
      expect(withSessionCalls).toEqual(['first-unconstrained']);
      const firstSetCookies = getSetCookies(getNodesRes);
      const bmHeader = firstSetCookies.find((c) => c.startsWith(`${D1_BOOKMARK_COOKIE}=`)) ?? '';
      expect(bmHeader).toContain('HttpOnly; SameSite=Strict; Path=/api; Max-Age=28800; Secure');
      const bmCookie = cookiePair(firstSetCookies, D1_BOOKMARK_COOKIE)!;
      expect(bmCookie).toBeTruthy();

      // 无书签 POST /nodes → first-primary
      withSessionCalls.length = 0;
      const postNodeRes = await app.fetch(
        new Request('https://panel.example.com/api/v1/nodes', {
          method: 'POST',
          headers: {
            cookie: sessCookie,
            'content-type': 'application/json',
          },
          body: JSON.stringify({
            name: 'Tokyo Hub',
            endpoint: 'https://tokyo.example.com:8443',
          }),
        }),
        env,
        executionCtx,
      );
      expect(postNodeRes.status).toBe(201);
      expect(withSessionCalls).toEqual(['first-primary']);
      const writeBmCookie = cookiePair(getSetCookies(postNodeRes), D1_BOOKMARK_COOKIE)!;
      expect(writeBmCookie).toBeTruthy();

      // 携带合法写后 bookmark 查询 GET /nodes → 复用该书签并读到新建节点
      withSessionCalls.length = 0;
      const followGetRes = await app.fetch(
        new Request('https://panel.example.com/api/v1/nodes', {
          headers: { cookie: `${sessCookie}; ${writeBmCookie}` },
        }),
        env,
        executionCtx,
      );
      expect(followGetRes.status).toBe(200);
      expect(withSessionCalls).toEqual([writeBmCookie.slice(`${D1_BOOKMARK_COOKIE}=`.length)]);
      const listJson = (await followGetRes.json()) as { nodes: Array<{ name: string }> };
      expect(listJson.nodes.map((n) => n.name)).toContain('Tokyo Hub');

      // 畸形/保留书签字符串应被忽略并回退 first-unconstrained
      withSessionCalls.length = 0;
      const reservedRes = await app.fetch(
        new Request('https://panel.example.com/api/v1/nodes', {
          headers: { cookie: `${sessCookie}; ${D1_BOOKMARK_COOKIE}=first-primary` },
        }),
        env,
        executionCtx,
      );
      expect(reservedRes.status).toBe(200);
      expect(withSessionCalls).toEqual(['first-unconstrained']);

      // withSession(bookmark) 抛异常时自动回退到 first-unconstrained
      withSessionCalls.length = 0;
      throwOnBookmark = 'bad-remote-bm';
      const fallbackRes = await app.fetch(
        new Request('https://panel.example.com/api/v1/nodes', {
          headers: { cookie: `${sessCookie}; ${D1_BOOKMARK_COOKIE}=bad-remote-bm` },
        }),
        env,
        executionCtx,
      );
      expect(fallbackRes.status).toBe(200);
      expect(withSessionCalls).toEqual(['bad-remote-bm', 'first-unconstrained']);
      expect(currentD1Session()).toBeUndefined();
    } finally {
      raw.close();
    }
  });

  it('auth / bootstrap 直连主库且不创建会话，logout / logout-all 同步清除 khc_d1bm', async () => {
    const raw = openRawDatabase();
    try {
      applyMigrations(raw);
      const withSessionCalls: Array<string | undefined> = [];
      const db = toD1(raw, {
        onWithSession: (arg) => {
          withSessionCalls.push(arg);
        },
      });
      const env = makeWorkerEnv(db);
      const { app } = getWorkerRuntime(env);

      const loginRes = await app.fetch(
        new Request('http://localhost/api/v1/auth/login', {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({ password: 'test-pass' }),
        }),
        env,
        executionCtx,
      );
      const sessCookie = cookiePair(getSetCookies(loginRes), 'khc_sess')!;

      // 1. /auth/me 带 khc_d1bm 也必须跳过 withSession
      withSessionCalls.length = 0;
      const meRes = await app.fetch(
        new Request('http://localhost/api/v1/auth/me', {
          headers: { cookie: `${sessCookie}; ${D1_BOOKMARK_COOKIE}=00000001-bm` },
        }),
        env,
        executionCtx,
      );
      expect(meRes.status).toBe(200);
      expect(withSessionCalls).toHaveLength(0);

      // 2. /bootstrap/* 与 /nodes/:id/bootstrap/tls 跳过 withSession
      const bootstrapCreateRes = await app.fetch(
        new Request('http://localhost/api/v1/bootstrap', {
          method: 'POST',
          headers: {
            cookie: `${sessCookie}; ${D1_BOOKMARK_COOKIE}=00000001-bm`,
            'content-type': 'application/json',
          },
          body: JSON.stringify({ kind: 'hub-install', script: '#!/bin/sh\necho hi\n' }),
        }),
        env,
        executionCtx,
      );
      expect(bootstrapCreateRes.status).toBe(200);
      expect(withSessionCalls).toHaveLength(0);
      const { url } = (await bootstrapCreateRes.json()) as { url: string };
      const ticketPath = new URL(url).pathname;

      const redeemRes = await app.fetch(
        new Request(`http://localhost${ticketPath}`, {
          headers: { cookie: `${D1_BOOKMARK_COOKIE}=00000001-bm` },
        }),
        env,
        executionCtx,
      );
      expect(redeemRes.status).toBe(200);
      expect(withSessionCalls).toHaveLength(0);

      const tlsRes = await app.fetch(
        new Request('http://localhost/api/v1/nodes/nd_missing/bootstrap/tls', {
          headers: { cookie: `${D1_BOOKMARK_COOKIE}=00000001-bm` },
        }),
        env,
        executionCtx,
      );
      expect(tlsRes.status).toBe(401);
      expect(withSessionCalls).toHaveLength(0);

      // 3. logout 同时清除 khc_sess 与 khc_d1bm（且不重新种下）
      const logoutRes = await app.fetch(
        new Request('http://localhost/api/v1/auth/logout', {
          method: 'POST',
          headers: { cookie: `${sessCookie}; ${D1_BOOKMARK_COOKIE}=00000001-bm` },
        }),
        env,
        executionCtx,
      );
      expect(logoutRes.status).toBe(200);
      expect(withSessionCalls).toHaveLength(0);
      const logoutCookies = getSetCookies(logoutRes);
      expect(logoutCookies.some((c) => c.startsWith('khc_sess=;') && c.includes('Max-Age=0'))).toBe(
        true,
      );
      const clearBm = logoutCookies.filter((c) => c.startsWith(`${D1_BOOKMARK_COOKIE}=`));
      expect(clearBm).toHaveLength(1);
      expect(clearBm[0]).toContain(`${D1_BOOKMARK_COOKIE}=;`);
      expect(clearBm[0]).toContain('Max-Age=0');

      // 4. logout-all 同样清除 khc_sess 与 khc_d1bm 且递增 session_epoch 直连主库
      const logoutAllRes = await app.fetch(
        new Request('http://localhost/api/v1/auth/logout-all', {
          method: 'POST',
          headers: { cookie: `${sessCookie}; ${D1_BOOKMARK_COOKIE}=00000001-bm` },
        }),
        env,
        executionCtx,
      );
      expect(logoutAllRes.status).toBe(200);
      expect(withSessionCalls).toHaveLength(0);
      const logoutAllCookies = getSetCookies(logoutAllRes);
      expect(
        logoutAllCookies.some((c) => c.startsWith('khc_sess=;') && c.includes('Max-Age=0')),
      ).toBe(true);
      const clearAllBm = logoutAllCookies.filter((c) => c.startsWith(`${D1_BOOKMARK_COOKIE}=`));
      expect(clearAllBm).toHaveLength(1);
      expect(clearAllBm[0]).toContain(`${D1_BOOKMARK_COOKIE}=;`);
      expect(clearAllBm[0]).toContain('Max-Age=0');
    } finally {
      raw.close();
    }
  });
});
