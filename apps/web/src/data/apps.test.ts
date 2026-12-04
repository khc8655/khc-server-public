import { afterEach, describe, expect, it, vi } from 'vitest';
import { ApiError } from './client';
import { pollNodeTask, pollUntil, runPostApplyRefreshes } from './apps';

function jsonResponse(body: unknown, status = 200) {
  return new Response(JSON.stringify(body), {
    status,
    headers: { 'Content-Type': 'application/json' },
  });
}

function taskBody(state: 'pending' | 'running' | 'done' | 'error' | 'canceled', extra: Record<string, unknown> = {}) {
  return {
    task: {
      id: 'task-1',
      action: 'manifest_install',
      state,
      progress: state === 'done' ? 100 : 10,
      result: state === 'done' ? { ok: true } : null,
      error: null,
      logs: [],
      startedAt: 1,
      endedAt: state === 'done' ? 2 : null,
      ...extra,
    },
  };
}

describe('pollNodeTask / pollUntil / runPostApplyRefreshes', () => {
  afterEach(() => {
    vi.restoreAllMocks();
  });

  it('轮询直至任务完成并回调每次更新', async () => {
    const states: string[] = [];
    let calls = 0;
    vi.stubGlobal(
      'fetch',
      vi.fn(async () => {
        calls += 1;
        return jsonResponse(taskBody(calls < 3 ? 'running' : 'done'));
      }),
    );

    const outcome = await pollNodeTask('hub-1', 'task-1', {
      pollIntervalMs: 1,
      timeoutMs: 1_000,
      onUpdate: (next) => states.push(next.task.state),
    });

    expect(outcome.timedOut).toBe(false);
    expect(outcome.cancelled).toBe(false);
    expect(outcome.task?.task.state).toBe('done');
    expect(states).toEqual(['running', 'running', 'done']);
  });

  it('transient-error 模式自动容忍 5xx 波动并在恢复后完成', async () => {
    let calls = 0;
    const warnings: number[] = [];
    vi.stubGlobal(
      'fetch',
      vi.fn(async () => {
        calls += 1;
        if (calls === 2) {
          return jsonResponse({ error: { code: 'hub_unreachable', message: 'busy' } }, 502);
        }
        return jsonResponse(taskBody(calls >= 3 ? 'done' : 'running'));
      }),
    );

    const outcome = await pollNodeTask('hub-1', 'task-1', {
      pollIntervalMs: 1,
      maxPolls: 5,
      backoffMode: 'transient-error',
      onTransientError: (_err, n) => warnings.push(n),
    });

    expect(warnings).toEqual([1]);
    expect(outcome.task?.task.state).toBe('done');
  });

  it('transient-error 模式遇非短暂错误（如 404）立即上抛', async () => {
    vi.stubGlobal(
      'fetch',
      vi.fn(async () => jsonResponse({ error: { code: 'not_found', message: 'missing' } }, 404)),
    );

    await expect(
      pollNodeTask('hub-1', 'task-1', {
        pollIntervalMs: 1,
        maxPolls: 3,
        backoffMode: 'transient-error',
      }),
    ).rejects.toBeInstanceOf(ApiError);
  });

  it('exponential 模式遇错误不上试直接上抛；AbortSignal 可中止', async () => {
    const ctrl = new AbortController();
    ctrl.abort();
    await expect(
      pollNodeTask('hub-1', 'task-1', {
        pollIntervalMs: 1,
        timeoutMs: 500,
        backoffMode: 'exponential',
        signal: ctrl.signal,
      }),
    ).rejects.toMatchObject({ name: 'AbortError' });
  });

  it('达 maxPolls 仍未结束时返回 timedOut=true', async () => {
    vi.stubGlobal('fetch', vi.fn(async () => jsonResponse(taskBody('running'))));

    const outcome = await pollNodeTask('hub-1', 'task-1', {
      pollIntervalMs: 1,
      maxPolls: 2,
    });
    expect(outcome.timedOut).toBe(true);
    expect(outcome.task?.task.state).toBe('running');
  });

  it('pollUntil 与 runPostApplyRefreshes 按次数收敛或补拉', async () => {
    let n = 0;
    const res = await pollUntil(
      async () => ++n,
      (v) => v >= 3,
      { intervalMs: 1, maxAttempts: 5 },
    );
    expect(res).toEqual({ value: 3, converged: true });

    let refreshed = 0;
    await runPostApplyRefreshes(async () => {
      refreshed += 1;
    }, { repeats: 2, delayMs: 1 });
    expect(refreshed).toBe(2);
  });
});
