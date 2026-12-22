import { writeAgentDispatch } from '../apps/node-settings/agentDispatch';
import { compareSemver, upgradeAgentRemote, type AgentRelease } from './agent';
import { ApiError } from './client';
import { probeHub } from './hubs';
import { toErrorText } from '../i18n/errors';
import { fmt, zh } from '../i18n/zh';

export interface BatchUpgradeTarget {
  id: string;
  name: string;
  currentVersion: string;
}

export type BatchUpgradeProgress =
  | { state: 'running'; done: number; total: number; currentName: string }
  | { state: 'done'; done: number; total: number }
  | { state: 'failed'; done: number; total: number; failedName: string; reason: string };

const DEFAULT_COOLDOWN_MS = 60_000;
const DEFAULT_VERIFY_STEP_MS = 20_000;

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
 * - 依次下发 POST /nodes/:id/agent/upgrade，并在重启后探测复验版本；
 * - 节点间至少满足 60 秒冷却后再触发下一台；
 * - 任意节点下发失败或复验未通过立即中止，保留剩余节点不操作。
 */
export async function runSerialAgentUpgrade(opts: {
  targets: readonly BatchUpgradeTarget[];
  release: AgentRelease;
  cooldownMs?: number;
  verifyStepMs?: number;
  sleep?: (ms: number) => Promise<void>;
  probeNode?: (nodeId: string) => Promise<{ reachable: boolean; agentVersion?: string | null }>;
  upgradeNode?: (nodeId: string, release: AgentRelease) => Promise<void>;
  writeDispatch?: (nodeId: string, targetVersion: string) => void;
  onProgress: (progress: BatchUpgradeProgress) => void;
  isCancelled?: () => boolean;
}): Promise<BatchUpgradeProgress> {
  const {
    targets,
    release,
    cooldownMs = DEFAULT_COOLDOWN_MS,
    verifyStepMs = DEFAULT_VERIFY_STEP_MS,
    sleep = defaultSleep,
    probeNode = async (nodeId) => (await probeHub(nodeId)).node,
    upgradeNode = (nodeId, rel) =>
      upgradeAgentRemote(nodeId, { packageUrl: rel.url, sha256: rel.sha256 }).then(() => undefined),
    writeDispatch = (nodeId, version) =>
      writeAgentDispatch(nodeId, { kind: 'upgrade', target: version, at: Date.now() }),
    onProgress,
    isCancelled,
  } = opts;

  const total = targets.length;
  for (let i = 0; i < total; i += 1) {
    const target = targets[i]!;
    if (isCancelled?.()) {
      return {
        state: 'failed',
        done: i,
        total,
        failedName: target.name,
        reason: zh.overview.batchUpgradeAborted,
      };
    }

    onProgress({ state: 'running', done: i, total, currentName: target.name });
    try {
      await upgradeNode(target.id, release);
      writeDispatch(target.id, release.version);
    } catch (error) {
      const failed: BatchUpgradeProgress = {
        state: 'failed',
        done: i,
        total,
        failedName: target.name,
        reason: formatUpgradeError(error),
      };
      onProgress(failed);
      return failed;
    }

    const isLast = i === total - 1;
    const minWaitMs = isLast ? Math.min(cooldownMs, verifyStepMs) : cooldownMs;
    const stepMs = Math.max(1, Math.min(verifyStepMs, minWaitMs));
    let elapsed = 0;
    let verified = false;
    let lastObservedVersion: string | null | undefined;
    let lastProbeError: string | null = null;

    while (elapsed < minWaitMs || !verified) {
      if (isCancelled?.()) {
        return {
          state: 'failed',
          done: i,
          total,
          failedName: target.name,
          reason: zh.overview.batchUpgradeAborted,
        };
      }
      const nextWait = verified ? minWaitMs - elapsed : stepMs;
      await sleep(nextWait);
      elapsed += nextWait;
      if (verified) break;

      try {
        const res = await probeNode(target.id);
        lastObservedVersion = res.agentVersion ?? null;
        if (
          res.reachable &&
          (!res.agentVersion || compareSemver(res.agentVersion, release.version) >= 0)
        ) {
          verified = true;
          lastProbeError = null;
        }
      } catch (err) {
        lastProbeError = toErrorText(err, zh.overview.batchUpgradeVerifyFailed);
      }
      if (!verified && elapsed >= cooldownMs) break;
    }

    if (!verified) {
      const reason =
        lastProbeError ??
        (lastObservedVersion
          ? fmt(zh.overview.batchUpgradeVerifyMismatch, {
              target: release.version,
              current: lastObservedVersion,
            })
          : zh.overview.batchUpgradeVerifyFailed);
      const failed: BatchUpgradeProgress = {
        state: 'failed',
        done: i,
        total,
        failedName: target.name,
        reason,
      };
      onProgress(failed);
      return failed;
    }
  }

  const done: BatchUpgradeProgress = { state: 'done', done: total, total };
  onProgress(done);
  return done;
}
