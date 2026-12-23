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
const TOTP_LOGIN_FAIL_LIMIT = 5;
const LOGIN_WINDOW_SEC = 300;

function parseLiveHosts(raw: string | undefined): Set<string> {
  const hosts = new Set<string>();
  for (const part of (raw ?? '').split(',')) {
    const value = part.trim();
    if (!value) continue;
    try {
      const parsed = new URL(value);
      hosts.add(parsed.hostname.toLowerCase());
    } catch {
      // ignore invalid URL
    }
  }
  return hosts;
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
  // 仅依据 Worker 真实请求 URL host 分流，不采信客户端可伪造的 Origin / X-Forwarded-Host。
  const reqHost = new URL(c.req.url).hostname.toLowerCase();
  const liveHosts = parseLiveHosts(c.env.LIVE_ORIGINS);

  if (reqHost.endsWith('.workers.dev') && !liveHosts.has(reqHost)) {
    const ip = c.req.header('cf-connecting-ip');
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

function totpRateLimitKey(c: Context<AppBindings>): string {
  const ip = c.req.header('cf-connecting-ip') ?? c.req.header('x-forwarded-for')?.split(',')[0];
  return `login:totp:${ipPrefixBucket(ip)}`;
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

    // 分入口限流（#248 方案 B 最小过渡修法）：
    // - 仅依据真实请求 URL host 分流，不采信可伪造的 Origin / X-Forwarded-Host
    // - 直连 *.workers.dev：按 CF-Connecting-IP（IPv6 按 /64 前缀）独立计数，阈值 10
    // - CDN / 面板入口：外层全局失败阈值 50；开启 TOTP 且外层已锁时：
    //   先验 TOTP 再验口令；TOTP 失败仅计入按 IP 桶（不计入全局桶）；口令错误仅计入已锁定的外层桶。
    const bucket = classifyLoginBucket(c);
    const bucketLimited = await isRateLimited({ db: c.env.DB }, bucket.key, bucket.limit);
    const body = await parseJsonBody(c, loginRequestSchema);
    const totpIpKey = totpRateLimitKey(c);

    let storedTotp: unknown;
    let totpEnabled = false;
    let bypassedByTotp = false;
    let verifiedTotpStep: number | null = null;
    const now = Math.floor(Date.now() / 1000);

    if (bucketLimited) {
      if (!body.totp) {
        throw new AppError(429, 'too_many_attempts', '尝试次数过多，请 5 分钟后再试');
      }
      storedTotp = await settings.getValue(TOTP_SECRET_KEY);
      totpEnabled = typeof storedTotp === 'string' && storedTotp.length > 0;
      if (!totpEnabled || typeof storedTotp !== 'string') {
        throw new AppError(429, 'too_many_attempts', '尝试次数过多，请 5 分钟后再试');
      }
      const totpLimited = await isRateLimited({ db: c.env.DB }, totpIpKey, TOTP_LOGIN_FAIL_LIMIT);
      if (totpLimited) {
        throw new AppError(429, 'too_many_attempts', '尝试次数过多，请 5 分钟后再试');
      }
      const lastRaw = await settings.getValue(TOTP_LAST_STEP_KEY);
      const lastStep = typeof lastRaw === 'number' && Number.isFinite(lastRaw) ? lastRaw : undefined;
      const matchedStep = await verifyTotpStep(storedTotp, body.totp, now, undefined, lastStep);
      if (matchedStep === null) {
        // 绕过路径：TOTP 校验失败只计入按 IP 桶，不污染全局计数。
        await recordRateLimitHit({ db: c.env.DB }, totpIpKey, LOGIN_WINDOW_SEC);
        throw new AppError(401, 'invalid_credentials', '口令错误');
      }
      verifiedTotpStep = matchedStep;
      bypassedByTotp = true;
    }

    const secret = c.env.SESSION_SECRET;
    if (!secret || secret.length < 32) {
      throw misconfigured('SESSION_SECRET 未配置（需 ≥32 字节）');
    }

    const ok = await verifyAdminPassword(c.env, body.password);
    if (!ok) {
      // 绕过路径下 TOTP 已通过、仅口令错误：只计入外层桶，不消耗按 IP TOTP 桶。
      await recordRateLimitHit({ db: c.env.DB }, bucket.key, LOGIN_WINDOW_SEC);
      throw new AppError(401, 'invalid_credentials', '口令错误');
    }

    // TOTP 已启用时必须校验二次验证码并防时间步重放；缺失/错误与口令错误合并为同一 401（避免枚举、零回显）。
    if (!bypassedByTotp) {
      storedTotp = await settings.getValue(TOTP_SECRET_KEY);
      totpEnabled = typeof storedTotp === 'string' && storedTotp.length > 0;
      if (totpEnabled && typeof storedTotp === 'string') {
        const lastRaw = await settings.getValue(TOTP_LAST_STEP_KEY);
        const lastStep = typeof lastRaw === 'number' && Number.isFinite(lastRaw) ? lastRaw : undefined;
        const matchedStep = body.totp
          ? await verifyTotpStep(storedTotp, body.totp, now, undefined, lastStep)
          : null;
        if (matchedStep === null) {
          await recordRateLimitHit({ db: c.env.DB }, bucket.key, LOGIN_WINDOW_SEC);
          await recordRateLimitHit({ db: c.env.DB }, totpIpKey, LOGIN_WINDOW_SEC);
          throw new AppError(401, 'invalid_credentials', '口令错误');
        }
        verifiedTotpStep = matchedStep;
      }
    }
    if (totpEnabled && verifiedTotpStep !== null) {
      await settings.put(TOTP_LAST_STEP_KEY, verifiedTotpStep);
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
