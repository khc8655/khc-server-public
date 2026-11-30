import { afterEach, describe, expect, it, vi } from 'vitest';
import { ApiError, apiRequest } from './client';
import { isSessionExpiredResponse, safeRedirectTarget, setSessionExpiredHandler } from './session';

function mockFetch(status: number, body: unknown): void {
  vi.stubGlobal(
    'fetch',
    vi.fn(async () => new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } })),
  );
}

let release: (() => void) | null = null;
afterEach(() => {
  release?.();
  release = null;
  vi.unstubAllGlobals();
});

describe('会话过期判定（S-01）', () => {
  it('普通接口 401 视为会话过期；登录口令错误不算', () => {
    expect(isSessionExpiredResponse('/api/v1/nodes', 401, 'unauthorized')).toBe(true);
    expect(isSessionExpiredResponse('/api/v1/nodes', 401, 'http_error')).toBe(true);
    expect(isSessionExpiredResponse('/api/v1/auth/login', 401, 'invalid_credentials')).toBe(false);
    expect(isSessionExpiredResponse('/api/v1/nodes', 403, 'forbidden')).toBe(false);
    expect(isSessionExpiredResponse('/api/v1/nodes', 502, 'http_error')).toBe(false);
  });

  it('redirect 只接受站内路径，且不回跳 /login', () => {
    expect(safeRedirectTarget('/hubs/tyo-1/sites?tab=certs')).toBe('/hubs/tyo-1/sites?tab=certs');
    expect(safeRedirectTarget('//evil.example')).toBeUndefined();
    expect(safeRedirectTarget('/\\evil.example')).toBeUndefined();
    expect(safeRedirectTarget('https://evil.example')).toBeUndefined();
    expect(safeRedirectTarget('/login?redirect=/')).toBeUndefined();
    expect(safeRedirectTarget(undefined)).toBeUndefined();
  });

  it('apiRequest 遇到 401 通知处理器并仍抛 ApiError', async () => {
    const handler = vi.fn();
    release = setSessionExpiredHandler(handler);
    mockFetch(401, { error: { code: 'unauthorized', message: '会话已过期，请重新登录' } });
    await expect(apiRequest('/api/v1/nodes')).rejects.toBeInstanceOf(ApiError);
    expect(handler).toHaveBeenCalledTimes(1);
  });

  it('登录口令错误与 5xx 不触发会话过期', async () => {
    const handler = vi.fn();
    release = setSessionExpiredHandler(handler);
    mockFetch(401, { error: { code: 'invalid_credentials', message: '口令错误' } });
    await expect(apiRequest('/api/v1/auth/login', { method: 'POST', body: '{}' })).rejects.toBeInstanceOf(ApiError);
    mockFetch(502, { error: { code: 'upstream', message: 'bad gateway' } });
    await expect(apiRequest('/api/v1/nodes')).rejects.toBeInstanceOf(ApiError);
    expect(handler).not.toHaveBeenCalled();
  });
});
