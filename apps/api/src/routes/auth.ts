import type { Context } from 'hono';
import { Hono } from 'hono';
import {
  loginRequestSchema,
  loginResponseSchema,
  meResponseSchema,
  okResponseSchema,
} from '@khc/contracts';
import type { AppBindings } from '../types';
import { parseJsonBody } from '../lib/validate';
import { isRateLimited, recordRateLimitHit } from '../lib/rate-limit';
import { AppError, misconfigured } from '../lib/errors';
import {
  SESSION_TTL_SEC,
  TOTP_LAST_STEP_KEY,
  TOTP_SECRET_KEY,
  buildClearSessionCookie,
  buildSessionCookie,
  bumpSessionEpoch,
  readSessionEpoch,
  signSession,
} from '../lib/session';
import { verifyTotpStep } from '../lib/totp';
import { buildClearD1BookmarkCookie } from '../lib/d1-session';
import { requireAuth, verifyAdminPassword } from '../middleware/auth';

const CDN_LOGIN_RATE_LIMIT_KEY = 'login:global:fail';
const CDN_LOGIN_FAIL_LIMIT = 50;
const DIRECT_LOGIN_FAIL_LIMIT = 10;
const TOTP_LOGIN_RATE_LIMIT_KEY = 'login:totp:fail';
const TOTP_LOGIN_FAIL_LIMIT = 5;
const LOGIN_WINDOW_SEC = 300;

function parseLiveEntries(raw: string | undefined): { origins: Set<string>; hosts: Set<string> } {
  const origins = new Set<string>();
  const hosts = new Set<string>();
  for (const part of (raw ?? '').split(',')) {
    const value = part.trim();
    if (!value) continue;
    try {
      const parsed = new URL(value);
      origins.add(parsed.origin.toLowerCase());
      hosts.add(parsed.hostname.toLowerCase());
    } catch {
      // ignore invalid URL
    }
  }
  return { origins, hosts };
}

/** 提取 IP（IPv6 归约到 /64 前缀），避免直连 workers.dev 时同段 IPv6 轮换绕过限流。 */
export function ipPrefixBucket(rawIp: string | undefined): string {
  const clean = (rawIp ?? '').trim().toLowerCase().split('%')[0]?.replace(/^\[|\]$/g, '') ?? '';
  if (!clean) return 'unknown';
  if (!clean.includes(':')) return clean;
  if (clean.startsWith('::ffff:') && clean.includes('.')) {
    return clean.slice('::ffff:'.length);
  }
  const [leftRaw, rightRaw] = clean.split('::');
  const left = leftRaw ? leftRaw.split(':').filter(Boolean) : [];
  const right = rightRaw ? rightRaw.split(':').filter(Boolean) : [];
  const missing = Math.max(0, 8 - left.length - right.length);
  const hextets = [...left, ...Array<string>(missing).fill('0'), ...right];
  if (hextets.length < 4) return clean;
  return `${hextets
    .slice(0, 4)
    .map((h) => h.padStart(4, '0'))
    .join(':')}::/64`;
}

function classifyLoginBucket(c: Context<AppBindings>): { key: string; limit: number } {
  const hostHeader = (
    c.req.header('x-forwarded-host') ??
    c.req.header('host') ??
    new URL(c.req.url).host
  )
    .split(',')[0]
    ?.trim()
    .toLowerCase()
    .replace(/:\d+$/, '');
  const originHeader = (c.req.header('origin') ?? '').trim().toLowerCase();
  const live = parseLiveEntries(c.env.LIVE_ORIGINS);
  const fromLiveOrigin =
    (hostHeader ? live.hosts.has(hostHeader) : false) ||
    (originHeader ? live.origins.has(originHeader) : false);

  if (hostHeader && hostHeader.endsWith('.workers.dev') && !fromLiveOrigin) {
    const ip = c.req.header('cf-connecting-ip') ?? c.req.header('x-forwarded-for')?.split(',')[0];
    return {
      key: `login:wdev:${ipPrefixBucket(ip)}`,
      limit: DIRECT_LOGIN_FAIL_LIMIT,
    };
  }
  return {
    key: CDN_LOGIN_RATE_LIMIT_KEY,
    limit: CDN_LOGIN_FAIL_LIMIT,
  };
}

function isSecureRequest(c: Context): boolean {
  const proto = c.req.header('x-forwarded-proto')?.split(',')[0]?.trim();
  return proto === 'https' || new URL(c.req.url).protocol === 'https:';
}

export function authRoutes(): Hono<AppBindings> {
  const router = new Hono<AppBindings>();

  router.post('/auth/login', async (c) => {
    const settings = c.get('settings');
    if (!settings) throw misconfigured('设置仓储未注入，无法完成登录校验');

    // 分入口限流（#248 方案 C）：
    // - 第三方 CDN 回源 / 面板入口共享 IP：全局失败计数阈值 50（防误伤）
    // - 直连 *.workers.dev：按 CF-Connecting-IP（IPv6 按 /64 前缀）独立计数，阈值 10
    // - 已启用 TOTP 时，携带 totp 的请求可绕过外层全局锁，但受更严的 TOTP 专用失败上限（5 次）约束
    const bucket = classifyLoginBucket(c);
    const bucketLimited = await isRateLimited({ db: c.env.DB }, bucket.key, bucket.limit);
    const body = await parseJsonBody(c, loginRequestSchema);

    let storedTotp: unknown;
    let totpEnabled = false;
    let bypassedByTotp = false;

    if (bucketLimited) {
      if (!body.totp) {
        throw new AppError(429, 'too_many_attempts', '尝试次数过多，请 5 分钟后再试');
      }
      storedTotp = await settings.getValue(TOTP_SECRET_KEY);
      totpEnabled = typeof storedTotp === 'string' && storedTotp.length > 0;
      if (!totpEnabled) {
        throw new AppError(429, 'too_many_attempts', '尝试次数过多，请 5 分钟后再试');
      }
      const totpLimited = await isRateLimited(
        { db: c.env.DB },
        TOTP_LOGIN_RATE_LIMIT_KEY,
        TOTP_LOGIN_FAIL_LIMIT,
      );
      if (totpLimited) {
        throw new AppError(429, 'too_many_attempts', '尝试次数过多，请 5 分钟后再试');
      }
      bypassedByTotp = true;
    }

    const secret = c.env.SESSION_SECRET;
    if (!secret || secret.length < 32) {
      throw misconfigured('SESSION_SECRET 未配置（需 ≥32 字节）');
    }

    const recordFailure = async () => {
      await recordRateLimitHit({ db: c.env.DB }, bucket.key, LOGIN_WINDOW_SEC);
      if (bypassedByTotp) {
        await recordRateLimitHit({ db: c.env.DB }, TOTP_LOGIN_RATE_LIMIT_KEY, LOGIN_WINDOW_SEC);
      }
    };

    const ok = await verifyAdminPassword(c.env, body.password);
    if (!ok) {
      await recordFailure();
      throw new AppError(401, 'invalid_credentials', '口令错误');
    }

    const now = Math.floor(Date.now() / 1000);

    // TOTP 已启用时必须校验二次验证码并防时间步重放；缺失/错误与口令错误合并为同一 401（避免枚举、零回显）。
    if (!bypassedByTotp) {
      storedTotp = await settings.getValue(TOTP_SECRET_KEY);
      totpEnabled = typeof storedTotp === 'string' && storedTotp.length > 0;
    }
    if (totpEnabled && typeof storedTotp === 'string') {
      const lastRaw = await settings.getValue(TOTP_LAST_STEP_KEY);
      const lastStep = typeof lastRaw === 'number' && Number.isFinite(lastRaw) ? lastRaw : undefined;
      const matchedStep = body.totp
        ? await verifyTotpStep(storedTotp, body.totp, now, undefined, lastStep)
        : null;
      if (matchedStep === null) {
        await recordFailure();
        throw new AppError(401, 'invalid_credentials', '口令错误');
      }
      await settings.put(TOTP_LAST_STEP_KEY, matchedStep);
    }

    const epoch = await readSessionEpoch(settings);
    const expiresAt = now + SESSION_TTL_SEC;
    const token = await signSession(secret, {
      sub: 'admin',
      iat: now,
      exp: expiresAt,
      ver: epoch,
    });
    c.header('set-cookie', buildSessionCookie(token, SESSION_TTL_SEC, isSecureRequest(c)));

    return c.json(
      loginResponseSchema.parse({ ok: true, user: { name: 'admin' }, expiresAt }),
    );
  });

  router.post('/auth/logout', (c) => {
    const secure = isSecureRequest(c);
    c.header('set-cookie', buildClearSessionCookie(secure));
    c.header('set-cookie', buildClearD1BookmarkCookie(secure), { append: true });
    return c.json(okResponseSchema.parse({ ok: true }));
  });

  /** 显式「全部登出」：递增会话版本号，撤销既有会话（含当前会话；受 15s epoch 缓存约束） */
  router.post('/auth/logout-all', requireAuth, async (c) => {
    const settings = c.get('settings');
    if (settings) await bumpSessionEpoch(settings);
    const secure = isSecureRequest(c);
    c.header('set-cookie', buildClearSessionCookie(secure));
    c.header('set-cookie', buildClearD1BookmarkCookie(secure), { append: true });
    return c.json(okResponseSchema.parse({ ok: true }));
  });

  router.get('/auth/me', requireAuth, async (c) => {
    const preloaded = c.get('totpEnabled');
    if (typeof preloaded === 'boolean') {
      return c.json(meResponseSchema.parse({ user: c.get('user'), totpEnabled: preloaded }));
    }
    const settings = c.get('settings');
    const stored = settings ? await settings.getValue(TOTP_SECRET_KEY) : null;
    const totpEnabled = typeof stored === 'string' && stored.length > 0;
    return c.json(meResponseSchema.parse({ user: c.get('user'), totpEnabled }));
  });

  return router;
}
