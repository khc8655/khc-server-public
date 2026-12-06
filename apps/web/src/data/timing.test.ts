// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { apiRequest } from './client';
import {
  DEBUG_TIMING_HEADER,
  DEBUG_TIMING_STORAGE_KEY,
  MAX_TIMING_ENTRIES,
  clearApiTimings,
  disableDebugTiming,
  enableDebugTiming,
  getApiTimings,
  isDebugTimingEnabled,
  parseServerTimingHeader,
  recordApiTiming,
  sanitizeTimingPath,
  summarizeApiTimings,
} from './timing';

function captureFetch(serverTiming?: string): Array<{ url: string; init?: RequestInit }> {
  const calls: Array<{ url: string; init?: RequestInit }> = [];
  vi.stubGlobal(
    'fetch',
    vi.fn(async (url: string, init?: RequestInit) => {
      calls.push({ url, init });
      const headers: Record<string, string> = { 'content-type': 'application/json' };
      if (serverTiming) headers['server-timing'] = serverTiming;
      return new Response(JSON.stringify({ ok: true }), { status: 200, headers });
    }),
  );
  return calls;
}

describe('api client debug timing recorder', () => {
  beforeEach(() => {
    clearApiTimings();
    localStorage.removeItem(DEBUG_TIMING_STORAGE_KEY);
  });

  afterEach(() => {
    clearApiTimings();
    localStorage.removeItem(DEBUG_TIMING_STORAGE_KEY);
    vi.unstubAllGlobals();
  });

  it('Vitest 环境默认关闭计时头注入且不写入缓冲', async () => {
    expect(isDebugTimingEnabled()).toBe(false);
    const calls = captureFetch('total;dur=5.0');
    await apiRequest('/api/v1/nodes');

    const sentHeaders = new Headers(calls[0]?.init?.headers);
    expect(sentHeaders.has(DEBUG_TIMING_HEADER)).toBe(false);
    expect(getApiTimings()).toHaveLength(0);
  });

  it('开启后自动发送 X-KHC-Debug-Timing: 1、解析 Server-Timing 并脱敏路径', async () => {
    enableDebugTiming();
    expect(isDebugTimingEnabled()).toBe(true);

    const calls = captureFetch('auth;dur=1.2;desc="n=1", d1;dur=14.5;desc="n=2", total;dur=16.8');
    await apiRequest('/api/v1/nodes?include=state');

    const sentHeaders = new Headers(calls[0]?.init?.headers);
    expect(sentHeaders.get(DEBUG_TIMING_HEADER)).toBe('1');

    const recorded = getApiTimings();
    expect(recorded).toHaveLength(1);
    expect(recorded[0]).toMatchObject({
      method: 'GET',
      path: '/api/v1/nodes',
      status: 200,
      ok: true,
      serverTiming: {
        auth: { dur: 1.2, count: 1, desc: 'n=1' },
        d1: { dur: 14.5, count: 2, desc: 'n=2' },
        total: { dur: 16.8, count: null, desc: null },
      },
    });
    expect(window.__KHC_TIMINGS__?.entries).toHaveLength(1);

    disableDebugTiming();
    expect(isDebugTimingEnabled()).toBe(false);
  });

  it('sanitizeTimingPath 脱敏引导票据且 parseServerTimingHeader 容忍异常头', () => {
    expect(sanitizeTimingPath('/api/v1/bootstrap/bt_secretTicket123456?foo=1')).toBe(
      '/api/v1/bootstrap/[redacted]',
    );
    expect(parseServerTimingHeader(null)).toBeNull();
    expect(parseServerTimingHeader('bad!header, agent;dur=9.5;desc="n=1 fetch"')).toEqual({
      agent: { dur: 9.5, count: 1, desc: 'n=1 fetch' },
    });
  });

  it('环形缓冲上限为 200 条且 summary 准确聚合 p50/max', () => {
    for (let i = 1; i <= MAX_TIMING_ENTRIES + 10; i += 1) {
      recordApiTiming({
        method: 'GET',
        path: '/api/v1/nodes',
        status: 200,
        ok: true,
        wallMs: i,
        serverTiming: null,
        at: '2026-12-06T12:00:00.000Z',
      });
    }

    const all = getApiTimings();
    expect(all).toHaveLength(MAX_TIMING_ENTRIES);
    expect(all[0]?.wallMs).toBe(11);
    expect(all[all.length - 1]?.wallMs).toBe(210);

    const summary = summarizeApiTimings();
    expect(summary).toHaveLength(1);
    expect(summary[0]).toMatchObject({
      route: 'GET /api/v1/nodes',
      count: 200,
      p50WallMs: 110,
      maxWallMs: 210,
    });
  });
});
