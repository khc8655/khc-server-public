import { apiErrorSchema } from '@khc/contracts';
import { assertHubWriteAllowed } from './writeGuard';
import { isSessionExpiredResponse, notifySessionExpired } from './session';
import {
  DEBUG_TIMING_HEADER,
  isDebugTimingEnabled,
  parseServerTimingHeader,
  recordApiTiming,
  type ParsedServerTiming,
} from './timing';

export class ApiError extends Error {
  constructor(
    readonly status: number,
    readonly code: string,
    message: string,
    readonly fields?: Record<string, string>,
    readonly details?: Record<string, unknown>,
  ) {
    super(message);
    this.name = 'ApiError';
  }
}

/** 写方法一律按 JSON 发送：浏览器对无 body 的 POST/DELETE 仍会带空 body 流。 */
const WRITE_METHODS = new Set(['POST', 'PUT', 'PATCH', 'DELETE']);

/** 统一请求封装：同源 Cookie、JSON、契约化错误 */
export async function apiRequest<T>(path: string, init: RequestInit = {}): Promise<T> {
  assertHubWriteAllowed(path, init);
  const headers = new Headers(init.headers);
  const method = (init.method ?? 'GET').toUpperCase();
  const isWrite = WRITE_METHODS.has(method);
  if (!headers.has('content-type') && (isWrite || init.body != null)) {
    headers.set('content-type', 'application/json');
  }
  // 无 body 的写请求也发空 JSON：Worker 以「有 body」判定需要 content-type，
  // 浏览器/Curl 对无 body 的 POST/DELETE 仍会给出非空空流，只补头仍可能被判 415。
  const body = isWrite && init.body == null ? '{}' : init.body;

  const debugTiming = isDebugTimingEnabled();
  if (debugTiming && !headers.has(DEBUG_TIMING_HEADER)) {
    headers.set(DEBUG_TIMING_HEADER, '1');
  }
  const startedAt = debugTiming ? performance.now() : 0;
  let recordedStatus = 0;
  let recordedOk = false;
  let recordedServerTiming: ParsedServerTiming | null = null;

  let res: Response;
  try {
    try {
      res = await fetch(path, {
        ...init,
        body,
        headers,
        credentials: 'same-origin',
      });
    } catch (err) {
      if (err instanceof DOMException && err.name === 'AbortError' && init?.signal?.aborted) {
        throw err;
      }
      throw new ApiError(0, 'network', '网络连接异常或控制面不可达，请检查网络后重试');
    }
    recordedStatus = res.status;
    recordedOk = res.ok;
    recordedServerTiming = debugTiming
      ? parseServerTimingHeader(res.headers.get('server-timing'))
      : null;
  } finally {
    if (debugTiming) {
      recordApiTiming({
        method,
        path,
        status: recordedStatus,
        ok: recordedOk,
        wallMs: Math.max(0, performance.now() - startedAt),
        serverTiming: recordedServerTiming,
        at: new Date().toISOString(),
      });
    }
  }

  const text = await res.text();
  let data: unknown = null;
  let parsedJsonOk = false;
  if (text) {
    try {
      data = JSON.parse(text);
      parsedJsonOk = true;
    } catch {
      data = null;
    }
  }

  if (!res.ok) {
    const parsed = apiErrorSchema.safeParse(data);
    const code = parsed.success ? parsed.data.error.code : 'http_error';
    if (isSessionExpiredResponse(path, res.status, code)) notifySessionExpired();
    if (parsed.success) {
      const rawDetails = (data as { error?: { details?: unknown } } | null)?.error?.details;
      const details =
        rawDetails && typeof rawDetails === 'object' && !Array.isArray(rawDetails)
          ? (rawDetails as Record<string, unknown>)
          : undefined;
      throw new ApiError(
        res.status,
        parsed.data.error.code,
        parsed.data.error.message,
        parsed.data.error.fields,
        details,
      );
    }
    if (!parsedJsonOk && res.status >= 500) {
      throw new ApiError(
        res.status,
        'upstream_unavailable',
        `服务暂时不可用（HTTP ${res.status}），请稍后重试`,
      );
    }
    throw new ApiError(res.status, 'http_error', `HTTP ${res.status}`);
  }

  return data as T;
}
