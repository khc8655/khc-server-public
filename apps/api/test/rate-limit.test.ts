import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import {
  allowRequest,
  isRateLimited,
  recordRateLimitHit,
  resetRateLimitForTests,
} from '../src/lib/rate-limit';
import { makeTestContext } from './helpers/context';

/** 模拟 D1 rate_limit 表的查询与单语句 upsert 语义 */
class FakeD1 {
  readonly statements: Array<{ sql: string; params: unknown[] }> = [];
  fail = false;
  private rows = new Map<string, { count: number; resetAt: number }>();

  prepare(sql: string) {
    const self = this;
    return {
      bind: (...params: unknown[]) => ({
        first: async <T>() => {
          self.statements.push({ sql, params });
          if (self.fail) throw new Error('d1 unavailable');
          if (sql.includes('SELECT count, reset_at')) {
            const key = params[0] as string;
            const row = self.rows.get(key);
            return (row ? { count: row.count, reset_at: row.resetAt } : null) as T;
          }
          const [key, now, resetAt] = params as [string, number, number];
          const row = self.rows.get(key);
          if (!row || row.resetAt <= now) {
            self.rows.set(key, { count: 1, resetAt });
            return { count: 1 } as T;
          }
          row.count += 1;
          return { count: row.count } as T;
        },
        run: async () => {
          self.statements.push({ sql, params });
          if (sql.includes('DELETE FROM rate_limit')) {
            const cutoff = params[0] as number;
            for (const [k, v] of self.rows.entries()) {
              if (v.resetAt < cutoff) self.rows.delete(k);
            }
          }
          return { success: true };
        },
      }),
    };
  }
}

beforeEach(() => resetRateLimitForTests());
afterEach(() => resetRateLimitForTests());

describe('rate-limit（D1 固定窗口计数 + 全局失败计数）', () => {
  it('D1 路径：窗口内累计计数，超限后拒绝', async () => {
    const db = new FakeD1();
    const stores = { db: db as unknown as D1Database };
    for (let i = 1; i <= 10; i += 1) {
      expect(await allowRequest(stores, 'login:1.2.3.4', 10, 300)).toBe(true);
    }
    expect(await allowRequest(stores, 'login:1.2.3.4', 10, 300)).toBe(false);
    expect(await allowRequest(stores, 'login:5.6.7.8', 10, 300)).toBe(true);
    expect(db.statements).toHaveLength(12);
    const first = db.statements[0];
    expect(first?.sql).toContain('RETURNING count');
    expect(first?.sql).toContain('ON CONFLICT(key)');
  });

  it('D1 异常时退化为有界内存限流，不阻塞登录主路径', async () => {
    const db = new FakeD1();
    db.fail = true;
    const stores = { db: db as unknown as D1Database };
    for (let i = 1; i <= 10; i += 1) {
      expect(await allowRequest(stores, 'login:1.2.3.4', 10, 300)).toBe(true);
    }
    expect(await allowRequest(stores, 'login:1.2.3.4', 10, 300)).toBe(false);
  });

  it('无 D1 时内存限流与 isRateLimited/recordRateLimitHit 生效', async () => {
    expect(await isRateLimited({}, 'login:global:fail', 2)).toBe(false);
    expect(await recordRateLimitHit({}, 'login:global:fail', 300)).toBe(1);
    expect(await isRateLimited({}, 'login:global:fail', 2)).toBe(false);
    expect(await recordRateLimitHit({}, 'login:global:fail', 300)).toBe(2);
    expect(await isRateLimited({}, 'login:global:fail', 2)).toBe(true);
  });

  it('登录集成：直连 workers.dev 按 IPv6 /64 单独计数（10 次触发 429），跨网段与 CDN 入口互不锁死', async () => {
    const ctx = makeTestContext();
    const env = {
      ...ctx.env,
      DB: new FakeD1() as unknown as D1Database,
      LIVE_ORIGINS: 'https://panel.example.com',
    } as typeof ctx.env;
    const directRequest = (password: string, ip = '2001:db8:0:1::1') =>
      ctx.app.request(
        'https://demo.workers.dev/api/v1/auth/login',
        {
          method: 'POST',
          headers: { 'content-type': 'application/json', 'cf-connecting-ip': ip },
          body: JSON.stringify({ password }),
        },
        env,
      );

    // 正常登录不消耗失败配额
    for (let i = 1; i <= 12; i += 1) {
      const okRes = await directRequest('test-pass', '2001:db8:0:1::9');
      expect(okRes.status).toBe(200);
      expect(okRes.headers.get('server-timing')).toBeNull();
    }

    // 同一 /64 前缀换后缀尝试 10 次触发限流
    for (let i = 1; i <= 10; i += 1) {
      const res = await directRequest('wrong-pass', `2001:db8:0:1::${i}`);
      expect(res.status).toBe(401);
    }
    const blocked = await directRequest('test-pass', '2001:db8:0:1::99');
    expect(blocked.status).toBe(429);
    const body = (await blocked.json()) as { error: { code: string } };
    expect(body.error.code).toBe('too_many_attempts');

    // 另一个 /64 前缀及 CDN 入口仍可正常登录
    expect((await directRequest('test-pass', '2001:db8:0:2::1')).status).toBe(200);
    const cdnOk = await ctx.app.request(
      'https://panel.example.com/api/v1/auth/login',
      {
        method: 'POST',
        headers: {
          'content-type': 'application/json',
          origin: 'https://panel.example.com',
          'cf-connecting-ip': '203.0.113.5',
        },
        body: JSON.stringify({ password: 'test-pass' }),
      },
      env,
    );
    expect(cdnOk.status).toBe(200);
  });

  it('登录集成：直连 workers.dev 伪造 Origin / X-Forwarded-Host 仍按 CF-Connecting-IP /64 单独计数', async () => {
    const ctx = makeTestContext();
    const env = {
      ...ctx.env,
      DB: new FakeD1() as unknown as D1Database,
      LIVE_ORIGINS: 'https://panel.example.com',
    } as typeof ctx.env;
    const spoofedDirect = (password: string, ip = '2001:db8:0:9::1') =>
      ctx.app.request(
        'https://demo.workers.dev/api/v1/auth/login',
        {
          method: 'POST',
          headers: {
            'content-type': 'application/json',
            origin: 'https://panel.example.com',
            'x-forwarded-host': 'panel.example.com',
            'cf-connecting-ip': ip,
          },
          body: JSON.stringify({ password }),
        },
        env,
      );

    for (let i = 1; i <= 10; i += 1) {
      expect((await spoofedDirect('wrong-pass', `2001:db8:0:9::${i}`)).status).toBe(401);
    }
    expect((await spoofedDirect('test-pass', '2001:db8:0:9::99')).status).toBe(429);
    // 伪造头不会污染全局 CDN 桶，真实 CDN 入口仍正常登录
    const cdnOk = await ctx.app.request(
      'https://panel.example.com/api/v1/auth/login',
      {
        method: 'POST',
        headers: { 'content-type': 'application/json', 'cf-connecting-ip': '203.0.113.5' },
        body: JSON.stringify({ password: 'test-pass' }),
      },
      env,
    );
    expect(cdnOk.status).toBe(200);
  });

  it('登录集成：CDN 全局锁（50 次）触发后，绕过路径先验 TOTP 且按 IP 限流（不锁死其他 IP 管理员）', async () => {
    const ctx = makeTestContext();
    const env = {
      ...ctx.env,
      DB: new FakeD1() as unknown as D1Database,
      LIVE_ORIGINS: 'https://panel.example.com',
    } as typeof ctx.env;
    const cdnRequest = (body: { password: string; totp?: string }, ip = '198.51.100.1') =>
      ctx.app.request(
        'https://panel.example.com/api/v1/auth/login',
        {
          method: 'POST',
          headers: {
            'content-type': 'application/json',
            'cf-connecting-ip': ip,
          },
          body: JSON.stringify(body),
        },
        env,
      );

    for (let i = 1; i <= 50; i += 1) {
      expect((await cdnRequest({ password: 'wrong' })).status).toBe(401);
    }
    // 全局锁触发后，无 totp 或未开 TOTP 时伪造 totp 均被 429 拦截
    expect((await cdnRequest({ password: 'test-pass' })).status).toBe(429);
    expect((await cdnRequest({ password: 'test-pass', totp: '123456' })).status).toBe(429);

    // 启用 TOTP：攻击者 IP 用「错误口令 + 错误 totp」打满 5 次，只锁攻击者 IP
    const { generateTotpSecret, totpAt } = await import('../src/lib/totp');
    const secret = generateTotpSecret();
    await ctx.settings.put('auth.totp_secret', secret);
    for (let i = 1; i <= 5; i += 1) {
      expect((await cdnRequest({ password: 'wrong', totp: '000000' }, '198.51.100.2')).status).toBe(401);
    }
    expect((await cdnRequest({ password: 'test-pass', totp: '000000' }, '198.51.100.2')).status).toBe(429);

    // 另一 IP 的管理员：先输错口令+有效 totp 不耗 TOTP 桶；再用正确口令+有效 totp（下一时间步防重放）仍可登录
    const nowSec = Math.floor(Date.now() / 1000);
    const code = await totpAt(secret, nowSec);
    expect((await cdnRequest({ password: 'wrong', totp: code }, '203.0.113.8')).status).toBe(401);
    expect((await cdnRequest({ password: 'test-pass', totp: code }, '203.0.113.8')).status).toBe(200);
  });

  it('每 20 次 D1 计数顺带清理过期 rate_limit 行，避免表无限增长', async () => {
    const db = new FakeD1();
    const stores = { db: db as unknown as D1Database };
    for (let i = 1; i <= 20; i += 1) {
      await allowRequest(stores, `ip:${i}`, 5, 60);
    }
    const cleanups = db.statements.filter((s) => s.sql.includes('DELETE FROM rate_limit'));
    expect(cleanups).toHaveLength(1);
    expect(cleanups[0]?.sql).toBe('DELETE FROM rate_limit WHERE reset_at < ?');
  });
});
