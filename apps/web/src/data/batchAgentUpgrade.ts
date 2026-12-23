import { writeAgentDispatch } from '../apps/node-settings/agentDispatch';
import { upgradeAgentRemote, type AgentRelease } from './agent';
import { ApiError } from './client';
import { probeHub } from './hubs';
import { toErrorText } from '../i18n/errors';
import { fmt, zh } from '../i18n/zh';

export interface BatchUpgradeTarget {
  id: string;
  name: string;
  currentVersion: string;
}

export type BatchUpgradePhase = 'dispatching' | 'verifying' | 'cooldown';

export type BatchUpgradeProgress =
  | {
      state: 'running';
      phase: BatchUpgradePhase;
      done: number;
      total: number;
      currentName: string;
      targetVersion: string;
    }
  | { state: 'done'; done: number; total: number; targetVersion: string }
  | {
      state: 'stopped';
      done: number;
      total: number;
      targetVersion: string;
      stoppedBeforeName?: string;
    }
  | {
      state: 'failed';
      done: number;
      total: number;
      targetVersion: string;
      failedName: string;
      reason: string;
    };

export const DEFAULT_COOLDOWN_MS = 60_000;
export const DEFAULT_VERIFY_TIMEOUT_MS = 120_000;
export const DEFAULT_VERIFY_STEP_MS = 20_000;

function defaultSleep(ms: number): Promise<void> {
  return new Promise((resolve) => {
    setTimeout(resolve, ms);
  });
}

function formatUpgradeError(error: unknown): string {
  if (error instanceof ApiError && (error.status === 426 || error.code === 'panel_too_old')) {
    return zh.overview.batchUpgradePanelTooOld;
  }
  return toErrorText(error, zh.agent.remoteUpgradeFailed);
}

/**
 * 概览页逐台串行升级（#254）：
 * - 严格串行：下发升级 → 复查窗口 ≥120s，必须拿到 agentVersion 且等于目标版本才算成功；
 * - 复查通过时刻记为 T，下一台下发严格 ≥ T + cooldownMs（默认 60s，避开 D-12 看门狗重叠回滚）；
 * - 区分「升级失败」与「复查超时」；
 * - 停止语义：只阻止下一台下发，不中断正在升级或复查的节点。
 */
export async function runSerialAgentUpgrade(opts: {
  targets: readonly BatchUpgradeTarget[];
  release: AgentRelease;
  cooldownMs?: number;
  verifyTimeoutMs?: number;
  verifyStepMs?: number;
  now?: () => number;
  sleep?: (ms: number) => Promise<void>;
  probeNode?: (nodeId: string) => Promise<{ reachable: boolean; agentVersion?: string | null }>;
  upgradeNode?: (nodeId: string, release: AgentRelease) => Promise<void>;
  writeDispatch?: (nodeId: string, targetVersion: string) => void;
  onProgress: (progress: BatchUpgradeProgress) => void;
  isStopRequested?: () => boolean;
}): Promise<BatchUpgradeProgress> {
  const {
    targets,
    release,
    cooldownMs = DEFAULT_COOLDOWN_MS,
    verifyTimeoutMs = DEFAULT_VERIFY_TIMEOUT_MS,
    verifyStepMs = DEFAULT_VERIFY_STEP_MS,
    now = () => Date.now(),
    sleep = defaultSleep,
    probeNode = async (nodeId) => (await probeHub(nodeId)).node,
    upgradeNode = (nodeId, rel) =>
      upgradeAgentRemote(nodeId, { packageUrl: rel.url, sha256: rel.sha256 }).then(() => undefined),
    writeDispatch = (nodeId, version) =>
      writeAgentDispatch(nodeId, { kind: 'upgrade', target: version, at: now() }),
    onProgress,
    isStopRequested,
  } = opts;

  const total = targets.length;
  const targetVersion = release.version.trim();

  for (let i = 0; i < total; i += 1) {
    const target = targets[i]!;
    if (isStopRequested?.()) {
      const stopped: BatchUpgradeProgress = {
        state: 'stopped',
        done: i,
        total,
        targetVersion,
        stoppedBeforeName: target.name,
      };
      onProgress(stopped);
      return stopped;
    }

    onProgress({
      state: 'running',
      phase: 'dispatching',
      done: i,
      total,
      currentName: target.name,
      targetVersion,
    });
    try {
      await upgradeNode(target.id, release);
      writeDispatch(target.id, targetVersion);
    } catch (error) {
      const failed: BatchUpgradeProgress = {
        state: 'failed',
        done: i,
        total,
        targetVersion,
        failedName: target.name,
        reason: formatUpgradeError(error),
      };
      onProgress(failed);
      return failed;
    }

    onProgress({
      state: 'running',
      phase: 'verifying',
      done: i,
      total,
      currentName: target.name,
      targetVersion,
    });

    const verifyStart = now();
    const stepMs = Math.max(1, verifyStepMs);
    let verified = false;
    let lastObservedVersion: string | null = null;
    let lastProbeError: string | null = null;

    while (!verified) {
      const elapsed = now() - verifyStart;
      if (elapsed >= verifyTimeoutMs) break;
      const waitMs = Math.min(stepMs, Math.max(1, verifyTimeoutMs - elapsed));
      await sleep(waitMs);
      try {
        const res = await probeNode(target.id);
        const reported = typeof res.agentVersion === 'string' ? res.agentVersion.trim() : '';
        lastObservedVersion = reported || null;
        if (res.reachable && reported && reported === targetVersion) {
          verified = true;
          lastProbeError = null;
          break;
        }
      } catch (err) {
        lastProbeError = toErrorText(err, zh.overview.batchUpgradeVerifyFailed);
      }
      if (now() - verifyStart >= verifyTimeoutMs) break;
    }

    if (!verified) {
      const reason =
        lastObservedVersion && lastObservedVersion !== targetVersion
          ? fmt(zh.overview.batchUpgradeVerifyMismatch, {
              target: targetVersion,
              current: lastObservedVersion,
            })
          : lastProbeError
            ? `${fmt(zh.overview.batchUpgradeVerifyTimeout, { target: targetVersion })}（${lastProbeError}）`
            : fmt(zh.overview.batchUpgradeVerifyTimeout, { target: targetVersion });
      const failed: BatchUpgradeProgress = {
        state: 'failed',
        done: i,
        total,
        targetVersion,
        failedName: target.name,
        reason,
      };
      onProgress(failed);
      return failed;
    }

    const isLast = i === total - 1;
    if (!isLast) {
      const nextTarget = targets[i + 1]!;
      if (isStopRequested?.()) {
        const stopped: BatchUpgradeProgress = {
          state: 'stopped',
          done: i + 1,
          total,
          targetVersion,
          stoppedBeforeName: nextTarget.name,
        };
        onProgress(stopped);
        return stopped;
      }

      // 冷却严格从「复查通过时刻 T」开始计时，确保下一台下发 ≥ T + cooldownMs。
      const verifiedAt = now();
      onProgress({
        state: 'running',
        phase: 'cooldown',
        done: i + 1,
        total,
        currentName: nextTarget.name,
        targetVersion,
      });
      while (now() - verifiedAt < cooldownMs) {
        const remaining = cooldownMs - (now() - verifiedAt);
        await sleep(Math.max(1, remaining));
      }
      if (isStopRequested?.()) {
        const stopped: BatchUpgradeProgress = {
          state: 'stopped',
          done: i + 1,
          total,
          targetVersion,
          stoppedBeforeName: nextTarget.name,
        };
        onProgress(stopped);
        return stopped;
      }
    }
  }

  const done: BatchUpgradeProgress = { state: 'done', done: total, total, targetVersion };
  onProgress(done);
  return done;
}
