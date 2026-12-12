import { createMiddleware } from 'hono/factory';
import type { AppBindings, Env } from '../types';
import { misconfigured, unauthorized } from '../lib/errors';
import { timingSafeEqualString, verifyPassword } from '../lib/password';
import {
  SESSION_COOKIE,
  TOTP_SECRET_KEY,
  parseCookie,
  readSessionEpoch,
  verifySession,
} from '../lib/session';
import { timed } from '../lib/timing';
import { runWithPrimaryD1 } from '../lib/d1-session';

/** 校验管理员口令：生产用 pbkdf2 哈希；仅 development 允许明文 ADMIN_PASSWORD */
export async function verifyAdminPassword(env: Env, password: string): Promise<boolean> {
  if (env.ADMIN_PW_HASH) return verifyPassword(password, env.ADMIN_PW_HASH);
  if (env.ENVIRONMENT === 'development' && env.ADMIN_PASSWORD) {
    return timingSafeEqualString(password, env.ADMIN_PASSWORD);
  }
  throw misconfigured('ADMIN_PW_HASH 未配置');
}

/** 受保护路由：校验签名 Cookie 会话 + 会话版本（auth.session_epoch） */
export const requireAuth = createMiddleware<AppBindings>(async (c, next) => {
  // 全局 /api/v1/* 已鉴权时跳过子路由重复挂接，避免同一请求串行查两遍 D1。
  if (c.get('user')) {
    await next();
    return;
  }
  await timed('auth', async () => {
    const secret = c.env.SESSION_SECRET;
    if (!secret || secret.length < 32) {
      throw misconfigured('SESSION_SECRET 未配置（需 ≥32 字节）');
    }
    const token = parseCookie(c.req.header('cookie'), SESSION_COOKIE);
    if (!token) throw unauthorized();
    const settings = c.get('settings');
    let epoch = 0;
    if (settings) {
      if (c.req.path === '/api/v1/auth/me') {
        // #232 R2 / #233：/auth/me 冷启动时并行读取 epoch 与 TOTP 开关，消除两次串行 D1 往返
        const [resolvedEpoch, totpSecret] = await Promise.all([
          runWithPrimaryD1(() => readSessionEpoch(settings)),
          settings.getValue(TOTP_SECRET_KEY),
        ]);
        epoch = resolvedEpoch;
        c.set('totpEnabled', typeof totpSecret === 'string' && totpSecret.length > 0);
      } else {
        epoch = await runWithPrimaryD1(() => readSessionEpoch(settings));
      }
    }
    const session = await verifySession(secret, token, epoch);
    if (!session) throw unauthorized('会话已过期，请重新登录');
    c.set('user', { name: session.sub });
  });
  await next();
});
