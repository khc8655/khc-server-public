// @vitest-environment jsdom
import { createElement, type ReactNode } from 'react';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { act, renderHook } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { useHubSnapshot } from './snapshot';

const SNAP = {
  ts: 1,
  host: { hostname: 'hub', uptime: 100, load: [0, 0, 0] },
  ops: {
    cpu: { cores: 2, model: 'x', usagePercent: 10, load: [0, 0, 0] },
    mem: { total: 100, available: 50, used: 50, percent: 50 },
    disks: [{ name: 'root', path: '/', total: 100, used: 20, free: 80, percent: 20 }],
    collectedAt: 1,
  },
};

function makeWrapper() {
  const client = new QueryClient({
    defaultOptions: {
      queries: { retry: false, refetchOnWindowFocus: false, refetchOnReconnect: false },
    },
  });
  return ({ children }: { children: ReactNode }) =>
    createElement(QueryClientProvider, { client }, children);
}

function setDocumentHidden(hidden: boolean) {
  Object.defineProperty(document, 'hidden', { value: hidden, configurable: true });
}

describe('useHubSnapshot：React Query 10s 轮询 / 可见性 / 上限 / 环形缓冲', () => {
  beforeEach(() => {
    vi.useFakeTimers();
    setDocumentHidden(false);
  });

  afterEach(() => {
    vi.useRealTimers();
    vi.restoreAllMocks();
    setDocumentHidden(false);
  });

  it('hubId 为空时不发起请求并保持 disabled', async () => {
    const fetchMock = vi.fn();
    vi.stubGlobal('fetch', fetchMock);
    const { result } = renderHook(() => useHubSnapshot(''), { wrapper: makeWrapper() });
    await act(async () => {
      await vi.advanceTimersByTimeAsync(20_000);
    });
    expect(fetchMock).not.toHaveBeenCalled();
    expect(result.current.status).toBe('disabled');
    expect(result.current.mode).toBe('none');
  });

  it('打开即拉一次，之后每 10 秒一次，并按 ringSize 截断历史', async () => {
    let calls = 0;
    vi.stubGlobal(
      'fetch',
      vi.fn(async () => {
        calls += 1;
        return new Response(JSON.stringify({ reachable: true, snapshot: SNAP }), {
          status: 200,
          headers: { 'Content-Type': 'application/json' },
        });
      }),
    );

    const { result } = renderHook(
      () => useHubSnapshot('hub-1', { ringSize: 3 }),
      { wrapper: makeWrapper() },
    );

    await act(async () => {
      await vi.advanceTimersByTimeAsync(0);
    });
    expect(calls).toBe(1);
    expect(result.current.status).toBe('live');

    await act(async () => {
      await vi.advanceTimersByTimeAsync(30_000);
    });
    expect(calls).toBe(4);
    expect(result.current.history).toHaveLength(3);
    expect(result.current.history.at(-1)?.cpu).toBe(10);
  });

  it('标签隐藏立即停表，切回可见按间隔恢复且不叠加循环', async () => {
    let calls = 0;
    vi.stubGlobal(
      'fetch',
      vi.fn(async () => {
        calls += 1;
        return new Response(JSON.stringify({ reachable: true, snapshot: SNAP }), {
          status: 200,
          headers: { 'Content-Type': 'application/json' },
        });
      }),
    );

    renderHook(() => useHubSnapshot('hub-1'), { wrapper: makeWrapper() });

    await act(async () => {
      await vi.advanceTimersByTimeAsync(10_000);
    });
    expect(calls).toBe(2);

    await act(async () => {
      setDocumentHidden(true);
      document.dispatchEvent(new Event('visibilitychange'));
      await vi.advanceTimersByTimeAsync(30_000);
    });
    expect(calls).toBe(2);

    await act(async () => {
      setDocumentHidden(false);
      document.dispatchEvent(new Event('visibilitychange'));
      await vi.advanceTimersByTimeAsync(10_000);
    });
    expect(calls).toBe(4);
  });

  it('达最大次数后自动停表；refresh 单次补拉，restart 重置并恢复 10s 轮询', async () => {
    let calls = 0;
    vi.stubGlobal(
      'fetch',
      vi.fn(async () => {
        calls += 1;
        return new Response(JSON.stringify({ reachable: true, snapshot: SNAP }), {
          status: 200,
          headers: { 'Content-Type': 'application/json' },
        });
      }),
    );

    const { result } = renderHook(
      () => useHubSnapshot('hub-1', { maxPolls: 3 }),
      { wrapper: makeWrapper() },
    );

    await act(async () => {
      await vi.advanceTimersByTimeAsync(30_000);
    });
    expect(calls).toBe(3);
    expect(result.current.status).toBe('stopped');
    expect(result.current.capped).toBe(true);

    await act(async () => {
      await vi.advanceTimersByTimeAsync(30_000);
    });
    expect(calls).toBe(3);

    await act(async () => {
      result.current.refresh();
      await vi.advanceTimersByTimeAsync(0);
    });
    expect(calls).toBe(4);
    expect(result.current.status).toBe('stopped');

    await act(async () => {
      result.current.restart();
      await vi.advanceTimersByTimeAsync(0);
    });
    expect(calls).toBe(5);
    expect(result.current.status).toBe('live');
    expect(result.current.capped).toBe(false);

    await act(async () => {
      await vi.advanceTimersByTimeAsync(10_000);
    });
    expect(calls).toBe(6);
  });

  it('请求失败进入 fallback 并保留上一帧，恢复后回到 live', async () => {
    let fail = true;
    vi.stubGlobal(
      'fetch',
      vi.fn(async () => {
        if (fail) {
          fail = false;
          throw new Error('network');
        }
        return new Response(JSON.stringify({ reachable: true, snapshot: SNAP }), {
          status: 200,
          headers: { 'Content-Type': 'application/json' },
        });
      }),
    );

    const { result } = renderHook(() => useHubSnapshot('hub-1'), { wrapper: makeWrapper() });

    await act(async () => {
      await vi.advanceTimersByTimeAsync(0);
    });
    expect(result.current.status).toBe('fallback');
    expect(result.current.error).toContain('network');

    await act(async () => {
      await vi.advanceTimersByTimeAsync(10_000);
    });
    expect(result.current.status).toBe('live');
    expect(result.current.error).toBeNull();
    expect(result.current.snapshot).toEqual(SNAP);
  });

  it('已有实时帧时单次自动轮询抖动保持 live 不闪黄，连续 2 次失败才切 fallback', async () => {
    let mode: 'ok' | 'fail' = 'ok';
    vi.stubGlobal(
      'fetch',
      vi.fn(async () => {
        if (mode === 'fail') throw new Error('jitter');
        return new Response(JSON.stringify({ reachable: true, snapshot: SNAP }), {
          status: 200,
          headers: { 'Content-Type': 'application/json' },
        });
      }),
    );

    const { result } = renderHook(() => useHubSnapshot('hub-1'), { wrapper: makeWrapper() });
    await act(async () => {
      await vi.advanceTimersByTimeAsync(0);
    });
    expect(result.current.status).toBe('live');

    // 第 1 次失败：抗抖动保留 live 状态
    mode = 'fail';
    await act(async () => {
      await vi.advanceTimersByTimeAsync(10_000);
    });
    expect(result.current.status).toBe('live');

    // 第 2 次连续失败：进入 fallback 并记录错误
    await act(async () => {
      await vi.advanceTimersByTimeAsync(10_000);
    });
    expect(result.current.status).toBe('fallback');
    expect(result.current.error).toContain('jitter');
  });
});
