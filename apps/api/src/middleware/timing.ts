import type { Context } from 'hono';
import { createMiddleware } from 'hono/factory';
import type { AppBindings } from '../types';
import { RequestTiming, runWithTiming } from '../lib/timing';

export const DEBUG_TIMING_HEADER = 'x-khc-debug-timing';
export const SLOW_REQUEST_LOG_MS = 1500;

/** 对日志路径中的一次性引导票据脱敏，防止日志留存引导凭据。 */
export function redactTimingLogPath(path: string): string {
  return path.replace(/^(\/api\/v1\/bootstrap\/)[^/]+/, '$1[redacted]');
}

function writeTimingHeader(c: Context<AppBindings>, value: string): void {
  const res = c.res;
  if (!res) return;
  try {
    res.headers.append('Server-Timing', value);
  } catch {
    const headers = new Headers(res.headers);
    headers.append('Server-Timing', value);
    c.res = new Response(res.body, {
      status: res.status,
      statusText: res.statusText,
      headers,
    });
  }
}

/**
 * 外层分段计时中间件：
 * - 仅在管理员已通过会话鉴权（user 已注入）且请求携带 X-KHC-Debug-Timing: 1 时返回 Server-Timing；
 * - 未鉴权请求（含登录/探活/401）与普通请求一律不下发 Server-Timing，防止时序侧信道探测；
 * - 总耗时达到慢请求阈值时仅打印脱敏后的分段汇总日志。
 */
export const serverTiming = createMiddleware<AppBindings>(async (c, next) => {
  const timing = new RequestTiming();
  try {
    await runWithTiming(timing, () => next());
  } finally {
    if (c.res) {
      const end = timing.now();
      const headerValue = timing.header(end);
      const shouldEmit =
        Boolean(c.get('user')) && c.req.header(DEBUG_TIMING_HEADER) === '1';
      if (shouldEmit) {
        writeTimingHeader(c, headerValue);
      }
      const { total } = timing.summary(end);
      if (total >= SLOW_REQUEST_LOG_MS) {
        console.info('[timing] slow request', {
          method: c.req.method,
          path: redactTimingLogPath(c.req.path),
          status: c.res.status,
          serverTiming: headerValue,
        });
      }
    }
  }
});
