import { describe, expect, it, vi } from 'vitest';
import { ApiError } from './client';
import { runSerialAgentUpgrade } from './batchAgentUpgrade';

const RELEASE = {
  version: '0.25.0',
  url: 'https://releases.example.com/khc-agent-0.25.0.tar.gz',
  sha256: 'a'.repeat(64),
};

describe('runSerialAgentUpgrade (#254)', () => {
  it('冷却严格从复查通过时刻 T 起算，下一台下发 ≥ T + 60s', async () => {
    let clock = 1_000;
    let firstVerifiedAt = 0;
    let secondDispatchedAt = 0;
    let probeCount = 0;
    const phases: string[] = [];

    const outcome = await runSerialAgentUpgrade({
      targets: [
        { id: 'n1', name: 'hk-1', currentVersion: '0.24.3' },
        { id: 'n2', name: 'jp-1', currentVersion: '0.24.3' },
      ],
      release: RELEASE,
      cooldownMs: 60_000,
      verifyTimeoutMs: 120_000,
      verifyStepMs: 20_000,
      now: () => clock,
      sleep: async (ms) => {
        clock += ms;
      },
      upgradeNode: async (id) => {
        if (id === 'n2') secondDispatchedAt = clock;
      },
      probeNode: async (id) => {
        probeCount += 1;
        if (id === 'n1' && probeCount === 1) {
          // 第一次探测（20s）仍是旧版本，第二次探测（40s）才升到目标版本
          return { reachable: true, agentVersion: '0.24.3' };
        }
        if (id === 'n1') {
          firstVerifiedAt = clock;
        }
        return { reachable: true, agentVersion: '0.25.0' };
      },
      onProgress: (p) => {
        if (p.state === 'running') phases.push(p.phase);
      },
    });

    expect(outcome).toEqual({ state: 'done', done: 2, total: 2, targetVersion: '0.25.0' });
    expect(firstVerifiedAt).toBe(41_000);
    expect(secondDispatchedAt - firstVerifiedAt).toBeGreaterThanOrEqual(60_000);
    expect(phases).toContain('cooldown');
  });

  it('节点在 100s 才复查通过时不误报超时或失败', async () => {
    let clock = 0;
    const outcome = await runSerialAgentUpgrade({
      targets: [{ id: 'n1', name: 'hk-1', currentVersion: '0.24.3' }],
      release: RELEASE,
      verifyTimeoutMs: 120_000,
      verifyStepMs: 20_000,
      now: () => clock,
      sleep: async (ms) => {
        clock += ms;
      },
      upgradeNode: async () => undefined,
      probeNode: async () => {
        if (clock < 100_000) return { reachable: true, agentVersion: '0.24.3' };
        return { reachable: true, agentVersion: '0.25.0' };
      },
      onProgress: () => undefined,
    });

    expect(outcome).toEqual({ state: 'done', done: 1, total: 1, targetVersion: '0.25.0' });
  });

  it('节点可达但缺失 agentVersion 时不得判定成功，最终按复查超时中止', async () => {
    let clock = 0;
    const upgradeSpy = vi.fn(async () => undefined);
    const outcome = await runSerialAgentUpgrade({
      targets: [
        { id: 'n1', name: 'hk-1', currentVersion: '0.24.3' },
        { id: 'n2', name: 'jp-1', currentVersion: '0.24.3' },
      ],
      release: RELEASE,
      verifyTimeoutMs: 120_000,
      verifyStepMs: 30_000,
      now: () => clock,
      sleep: async (ms) => {
        clock += ms;
      },
      upgradeNode: upgradeSpy,
      probeNode: async () => ({ reachable: true, agentVersion: null }),
      onProgress: () => undefined,
    });

    expect(upgradeSpy).toHaveBeenCalledTimes(1);
    expect(outcome.state).toBe('failed');
    if (outcome.state === 'failed') {
      expect(outcome.failedName).toBe('hk-1');
      expect(outcome.reason).toContain('复查超时');
    }
  });

  it('遇到 426 panel_too_old 立即中止并停止升级后续节点', async () => {
    const upgradeSpy = vi.fn(async (id: string) => {
      if (id === 'n1') {
        throw new ApiError(426, 'panel_too_old', 'panel outdated');
      }
    });

    const outcome = await runSerialAgentUpgrade({
      targets: [
        { id: 'n1', name: 'hk-1', currentVersion: '0.24.3' },
        { id: 'n2', name: 'jp-1', currentVersion: '0.24.3' },
      ],
      release: RELEASE,
      sleep: async () => undefined,
      upgradeNode: upgradeSpy,
      probeNode: async () => ({ reachable: true, agentVersion: '0.25.0' }),
      onProgress: () => undefined,
    });

    expect(upgradeSpy).toHaveBeenCalledTimes(1);
    expect(outcome.state).toBe('failed');
    if (outcome.state === 'failed') {
      expect(outcome.failedName).toBe('hk-1');
      expect(outcome.done).toBe(0);
      expect(outcome.reason).toContain('426');
    }
  });

  it('停止请求不打断当前节点复查，结束后不再下发下一台', async () => {
    let clock = 0;
    let stopRequested = false;
    const upgradeSpy = vi.fn(async () => undefined);
    const probeSpy = vi.fn(async () => {
      stopRequested = true;
      return { reachable: true, agentVersion: '0.25.0' };
    });

    const outcome = await runSerialAgentUpgrade({
      targets: [
        { id: 'n1', name: 'hk-1', currentVersion: '0.24.3' },
        { id: 'n2', name: 'jp-1', currentVersion: '0.24.3' },
      ],
      release: RELEASE,
      cooldownMs: 60_000,
      verifyTimeoutMs: 120_000,
      verifyStepMs: 20_000,
      now: () => clock,
      sleep: async (ms) => {
        clock += ms;
      },
      isStopRequested: () => stopRequested,
      upgradeNode: upgradeSpy,
      probeNode: probeSpy,
      onProgress: () => undefined,
    });

    expect(upgradeSpy).toHaveBeenCalledTimes(1);
    expect(probeSpy).toHaveBeenCalledTimes(1);
    expect(outcome).toEqual({
      state: 'stopped',
      done: 1,
      total: 2,
      targetVersion: '0.25.0',
      stoppedBeforeName: 'jp-1',
    });
  });
});
