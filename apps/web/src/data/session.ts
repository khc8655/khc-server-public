/**
 * 会话过期统一出口（S-01）：任何 API 返回 401（口令错误除外）都通知这里，
 * 由应用入口注册的处理器清掉 ['auth','me'] 并带 redirect 跳回 /login。
 * data/ 层不依赖路由，只暴露注册点；未注册时（单测）什么都不做。
 */
type SessionExpiredHandler = () => void;

let handler: SessionExpiredHandler | null = null;

export function setSessionExpiredHandler(next: SessionExpiredHandler): () => void {
  handler = next;
  return () => {
    if (handler === next) handler = null;
  };
}

/** 登录接口自身的 401 是「口令错误」，不是会话过期。 */
export function isSessionExpiredResponse(path: string, status: number, code: string): boolean {
  if (status !== 401) return false;
  if (path.startsWith('/api/v1/auth/login')) return false;
  if (code === 'invalid_credentials') return false;
  return true;
}

export function notifySessionExpired(): void {
  handler?.();
}

/** 只接受站内路径，且不回跳 /login 自身（防开放重定向与循环）。 */
export function safeRedirectTarget(href: string | null | undefined): string | undefined {
  if (typeof href !== 'string') return undefined;
  if (!href.startsWith('/') || href.startsWith('//') || href.startsWith('/\\')) return undefined;
  if (href === '/login' || href.startsWith('/login?') || href.startsWith('/login/')) return undefined;
  return href;
}
