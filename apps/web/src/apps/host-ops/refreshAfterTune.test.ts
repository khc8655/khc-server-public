/**
 * 优化写操作后的刷新按 target 区分（2026-11-30 Peer 精简运维）：
 * - 失效的是该 target 的 tune.status（原先硬编码 self，Peer 写完列表不刷新）；
 * - 只有 Hub 本机才刷新 Hub 的轻量快照（live.refresh），Peer 不碰 Hub 快照。
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { HOST_OPS_TARGET_SELF, hostOpsQueryKey } from '../../data/hostOps';
import { refreshAfterTune } from './TuneSegment';

describe('refreshAfterTune', () => {
  beforeEach(() => {
    vi.useFakeTimers();
  });

  afterEach(() => {
    vi.useRealTimers();
  });

  it('Peer：只失效该 Peer 的 tune.status，不调用 live.refresh()', () => {
    const invalidateQueries = vi.fn().mockResolvedValue(undefined);
    const refresh = vi.fn();
    refreshAfterTune({ invalidateQueries }, 'hub-1', 'peer-1', { lastAt: null, refresh });
    vi.runAllTimers();
    expect(invalidateQueries).toHaveBeenCalledWith({
      queryKey: hostOpsQueryKey('hub-1', 'peer-1', 'tune.status', {}),
    });
    expect(refresh).not.toHaveBeenCalled();
  });

  it('Hub 本机：失效 self 的 tune.status 并刷新 Hub 快照', () => {
    const invalidateQueries = vi.fn().mockResolvedValue(undefined);
    const refresh = vi.fn();
    refreshAfterTune({ invalidateQueries }, 'hub-1', HOST_OPS_TARGET_SELF, { lastAt: null, refresh });
    vi.runAllTimers();
    expect(invalidateQueries).toHaveBeenCalledWith({
      queryKey: hostOpsQueryKey('hub-1', HOST_OPS_TARGET_SELF, 'tune.status', {}),
    });
    expect(refresh).toHaveBeenCalledTimes(1);
  });
});
