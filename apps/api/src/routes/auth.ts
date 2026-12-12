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

const LOGIN_RATE_LIMIT_KEY = 'login:global:fail';
const LOGIN_FAIL_LIMIT = 10;
const LOGIN_WINDOW_SEC = 300;

function isSecureRequest(c: Context): boolean {
  const proto = c.req.header('x-forwarded-proto')?.split(',')[0]?.trim();
  return proto === 'https' || new URL(c.req.url).protocol === 'https:';
}

export function authRoutes(): Hono<AppBindings> {
  const router = new Hono<AppBindings>();

  router.post('/auth/login', async (c) => {
    // 单管理员系统 + 国内第三方 CDN 共享回源 IP 拓扑：
    // 采用「全局仅统计失败次数」限流，避免共享回源 IP 误伤正常登录，并彻底防住直连 workers.dev 轮换 IPv6 爆破。
    const limited = await isRateLimited({ db: c.env.DB }, LOGIN_RATE_LIMIT_KEY, LOGIN_FAIL_LIMIT);
    if (limited) {
      throw new AppError(429, 'too_many_attempts', '尝试次数过多，请 5 分钟后再试');
    }

    const body = await parseJsonBody(c, loginRequestSchema);
    const secret = c.env.SESSION_SECRET;
    if (!secret || secret.length < 32) {
      throw misconfigured('SESSION_SECRET 未配置（需 ≥32 字节）');
    }

    const settings = c.get('settings');
    if (!settings) throw misconfigured('设置仓储未注入，无法完成登录校验');

    const ok = await verifyAdminPassword(c.env, body.password);
    if (!ok) {
      await recordRateLimitHit({ db: c.env.DB }, LOGIN_RATE_LIMIT_KEY, LOGIN_WINDOW_SEC);
      throw new AppError(401, 'invalid_credentials', '口令错误');
    }

    const now = Math.floor(Date.now() / 1000);

    // TOTP 已启用时必须校验二次验证码并防时间步重放；缺失/错误与口令错误合并为同一 401（避免枚举、零回显）。
    const stored = await settings.getValue(TOTP_SECRET_KEY);
    if (typeof stored === 'string' && stored.length > 0) {
      const lastRaw = await settings.getValue(TOTP_LAST_STEP_KEY);
      const lastStep = typeof lastRaw === 'number' && Number.isFinite(lastRaw) ? lastRaw : undefined;
      const matchedStep = body.totp
        ? await verifyTotpStep(stored, body.totp, now, undefined, lastStep)
        : null;
      if (matchedStep === null) {
        await recordRateLimitHit({ db: c.env.DB }, LOGIN_RATE_LIMIT_KEY, LOGIN_WINDOW_SEC);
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
