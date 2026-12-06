import type { Context } from 'hono';
import { createMiddleware } from 'hono/factory';
import type { AppBindings } from '../types';
import {
  D1_BOOKMARK_COOKIE,
  buildD1BookmarkCookie,
  isValidD1Bookmark,
  readD1BookmarkCookie,
  runWithD1Session,
} from '../lib/d1-session';

const READ_ONLY_METHODS = new Set(['GET', 'HEAD']);
const NODE_BOOTSTRAP_PATH_RE = /^\/api\/v1\/nodes\/[^/]+\/bootstrap(?:\/|$)/;

/**
 * 判断路径是否必须跳过 D1 读副本会话（直连主库）：
 * - /api/v1/auth/*：TOTP 防重放窗口（auth.totp_last_step）、会话版本变更与登录状态必须强一致直连主库；
 * - /api/v1/bootstrap* 与 /api/v1/nodes/:id/bootstrap*：一次性引导票据兑换与防重放 nonce 必须直连主库；
 * - /api/v1/health、/api/v1/version：无库查询探活，不开启 D1 会话也不回写书签。
 */
export function shouldBypassD1Session(path: string): boolean {
  if (path === '/api/v1/health' || path === '/api/v1/version') return true;
  if (path === '/api/v1/auth' || path.startsWith('/api/v1/auth/')) return true;
  if (path === '/api/v1/bootstrap' || path.startsWith('/api/v1/bootstrap/')) return true;
  if (NODE_BOOTSTRAP_PATH_RE.test(path)) return true;
  return false;
}

function hasD1BookmarkSetCookie(res: Response): boolean {
  const prefix = `${D1_BOOKMARK_COOKIE}=`;
  if (typeof res.headers.getSetCookie === 'function') {
    return res.headers.getSetCookie().some((cookie) => cookie.startsWith(prefix));
  }
  const raw = res.headers.get('set-cookie');
  if (!raw) return false;
  return raw.split(/,\s*(?=[^;]+=)/).some((cookie) => cookie.trimStart().startsWith(prefix));
}

function isSecureRequest(c: Context<AppBindings>): boolean {
  const proto = c.req.header('x-forwarded-proto')?.split(',')[0]?.trim().toLowerCase();
  return proto === 'https' || c.req.url.startsWith('https://');
}

function appendSetCookie(c: Context<AppBindings>, cookie: string): void {
  const res = c.res;
  if (!res) return;
  try {
    res.headers.append('Set-Cookie', cookie);
  } catch {
    const headers = new Headers(res.headers);
    headers.append('Set-Cookie', cookie);
    c.res = new Response(res.body, {
      status: res.status,
      statusText: res.statusText,
      headers,
    });
  }
}

/**
 * 为受保护的常规 /api/v1/* 请求开启独立的 D1 读副本会话并维护 khc_d1bm 读己之写书签：
 * - auth / bootstrap / health / version 路径直连主库并跳过会话包装；
 * - 带合法 khc_d1bm 时从该 bookmark 起步（保障单浏览器顺序一致）；
 * - 否则 GET/HEAD 走 first-unconstrained（就近副本），写请求走 first-primary（主库）。
 */
export const d1Session = createMiddleware<AppBindings>(async (c, next) => {
  if (shouldBypassD1Session(c.req.path)) {
    return next();
  }

  const db = c.env?.DB;
  if (!db || typeof db.withSession !== 'function') {
    return next();
  }

  const bookmark = readD1BookmarkCookie(c.req.header('cookie'));
  const fallbackConstraint: D1SessionConstraint = READ_ONLY_METHODS.has(
    c.req.method.toUpperCase(),
  )
    ? 'first-unconstrained'
    : 'first-primary';

  let session: D1DatabaseSession;
  if (bookmark) {
    try {
      session = db.withSession(bookmark);
    } catch {
      session = db.withSession(fallbackConstraint);
    }
  } else {
    session = db.withSession(fallbackConstraint);
  }

  try {
    await runWithD1Session(session, () => next());
  } finally {
    let nextBookmark: string | null = null;
    try {
      nextBookmark = session.getBookmark();
    } catch {
      nextBookmark = null;
    }
    if (isValidD1Bookmark(nextBookmark) && c.res && !hasD1BookmarkSetCookie(c.res)) {
      appendSetCookie(c, buildD1BookmarkCookie(nextBookmark, isSecureRequest(c)));
    }
  }
});
