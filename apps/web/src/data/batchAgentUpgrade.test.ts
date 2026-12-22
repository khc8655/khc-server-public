import { describe, expect, it, vi } from 'vitest';
import { ApiError } from './client';
import { runSerialAgentUpgrade } from './batchAgentUpgrade';

const RELEASE = {
  version: '0.25.0',
  url: 'https://releases.example.com/khc-agent-0.25.0.tar.gz',
  sha256: 'a'.repeat(64),
};

describe('runSerialAgentUpgrade (#254)', () => {
  it('严格逐台串行升级并在节点间等待 >=60s 冷却与重连校验', async () => {
    const events: string[] = [];
    const sleeps: number[] = [];
    const progressStates: string[] = [];

    const outcome = await runSerialAgentUpgrade({
      targets: [
        { id: 'n1', name: 'hk-1', currentVersion: '0.24.3' },
        { id: 'n2', name: 'jp-1', currentVersion: '0.24.3' },
      ],
      release: RELEASE,
      cooldownMs: 60_000,
      verifyStepMs: 20_000,
      sleep: async (ms) => {
        sleeps.push(ms);
        events.push(`sleep:${ms}`);
      },
      upgradeNode: async (id) => {
        events.push(`upgrade:${id}`);
      },
      writeDispatch: (id, ver) => {
        events.push(`dispatch:${id}:${ver}`);
      },
      probeNode: async (id) => {
        events.push(`probe:${id}`);
        return { reachable: true, agentVersion: '0.25.0' };
      },
      onProgress: (p) => {
        progressStates.push(p.state);
      },
    });

    expect(outcome).toEqual({ state: 'done', done: 2, total: 2 });
    expect(progressStates).toEqual(['running', 'running', 'done']);
    // 第一台与第二台升级之间必须经过完整 >=60s 冷却与复验
    const firstUpgradeIdx = events.indexOf('upgrade:n1');
    const secondUpgradeIdx = events.indexOf('upgrade:n2');
    expect(firstUpgradeIdx).toBeGreaterThanOrEqual(0);
    expect(secondUpgradeIdx).toBeGreaterThan(firstUpgradeIdx);
    expect(events.slice(firstUpgradeIdx, secondUpgradeIdx)).toContain('probe:n1');
    // 第一台冷却 20s + 40s = 60s
    expect(sleeps.slice(0, 2).reduce((sum, v) => sum + v, 0)).toBeGreaterThanOrEqual(60_000);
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

  it('重连后版本未更新且冷却耗尽时中止后续升级', async () => {
    const upgradeSpy = vi.fn(async () => undefined);
    const outcome = await runSerialAgentUpgrade({
      targets: [
        { id: 'n1', name: 'hk-1', currentVersion: '0.24.3' },
        { id: 'n2', name: 'jp-1', currentVersion: '0.24.3' },
      ],
      release: RELEASE,
      cooldownMs: 60_000,
      verifyStepMs: 30_000,
      sleep: async () => undefined,
      upgradeNode: upgradeSpy,
      probeNode: async () => ({ reachable: true, agentVersion: '0.24.3' }),
      onProgress: () => undefined,
    });

    expect(upgradeSpy).toHaveBeenCalledTimes(1);
    expect(outcome.state).toBe('failed');
    if (outcome.state === 'failed') {
      expect(outcome.failedName).toBe('hk-1');
      expect(outcome.reason).toContain('0.24.3');
    }
  });
});
