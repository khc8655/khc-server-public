/** Hub 单控制面通道模型。
 *
 * 控制面（浏览器 -> Worker -> Hub）只在打开工作区时经 `/overview` 探测一次
 * （判断可写 + 更新可达租约），不做周期轮询。
 * 10 秒快照轮询统一经 Worker `/nodes/:id/snapshot` 转发（仅概况页、运维页或
 * 存在运行中任务时开启，首帧复用 `/overview` 运行态，后台页签自动暂停）。
 */
import type { SnapshotObservation, SnapshotStatus } from './snapshot';

/**
 * - managed-online：控制面确认可达；
 * - offline：曾经上线过、本次确认不可达（规范 §8.1：离线必须有探测失败证据）；
 * - not-installed：从未上线（lastSeenAt 为空）且不是鉴权错误——新建后还没装 Agent，属中性状态（S-03）；
 * - unknown：探测中 / 未确认。
 */
export type HubPresence = 'managed-online' | 'offline' | 'not-installed' | 'unknown';
/** 运维观测数据来源：统一经控制面转发快照，或尚未启动。 */
export type ObservationSource = 'forward' | 'none';

export interface HubChannels {
  control: {
    reachable: boolean | null;
    error: string | null;
  };
  live: {
    status: SnapshotStatus;
    lastFrameAt: number | null;
    error: string | null;
  };
  presence: HubPresence;
  /** 保存期望配置（PUT apps 配置 / 节点字段，纯 D1 写）永远允许，与通道无关。 */
  canSave: boolean;
  /** 执行类动作（plan/apply/rollback/自定义动作）需要 Worker→Hub 通道。 */
  canApply: boolean;
  /** 兼容别名（= canApply）：执行类写闸门。存量页面逐步迁移到 canApply。 */
  canMutate: boolean;
  readSource: ObservationSource;
}

/** 控制面返回的节点错误是否属于鉴权失败（token 不匹配、签名/时钟问题）。 */
export function isAuthErrorText(error: string | null | undefined): boolean {
  return Boolean(error && /鉴权失败|HTTP 40[13]|unauthorized|invalid token/i.test(error));
}

/** 控制面返回的节点错误属于协议版本不匹配或响应格式非法（说明对端有服务应答，非未安装）。 */
export function isProtocolOrFormatError(error: string | null | undefined): boolean {
  return Boolean(error && /版本协商失败|panel_too_old|返回格式不合法/i.test(error));
}

/**
 * 「未安装 Agent」判定（S-03）：本次确认不可达、从未上线过、且不是鉴权或协议错误。
 * lastSeenAt 为 undefined 表示调用方不知道，不做推断。
 */
export function isAgentNotInstalled(input: {
  reachable: boolean | null | undefined;
  lastSeenAt: number | null | undefined;
  error?: string | null;
}): boolean {
  return (
    input.reachable === false &&
    input.lastSeenAt === null &&
    !isAuthErrorText(input.error) &&
    !isProtocolOrFormatError(input.error)
  );
}

export function deriveHubChannels(input: {
  controlReachable: boolean | null;
  controlError?: string | null;
  live: Pick<SnapshotObservation, 'status' | 'snapshot' | 'error' | 'mode'>;
  knownStatus?: 'online' | 'offline' | 'unknown' | null;
  /** 节点最近一次上线时间；null = 从未上线；undefined = 未知（不推断「未安装」）。 */
  lastSeenAt?: number | null;
}): HubChannels {
  const { controlReachable, controlError = null, live, knownStatus = null, lastSeenAt } = input;
  // 控制面探测失败但节点列表仍标记在线（lastSeen 租约未过期）时属于「未确认」，
  // 不能直接宣称离线，否则会和概况页的「在线」互相矛盾。
  const presence: HubPresence =
    controlReachable === true
      ? 'managed-online'
      : controlReachable === false
        ? knownStatus === 'online'
          ? 'unknown'
          : isAgentNotInstalled({ reachable: false, lastSeenAt, error: controlError })
            ? 'not-installed'
            : 'offline'
        : 'unknown';
  return {
    control: { reachable: controlReachable, error: controlError },
    live: {
      status: live.status,
      lastFrameAt: live.snapshot?.ts ?? null,
      error: live.error,
    },
    presence,
    canSave: true,
    canApply: controlReachable === true,
    canMutate: controlReachable === true,
    readSource: live.mode === 'none' ? 'none' : live.mode,
  };
}

/** 弱网恢复阶梯：5s → 15s → 30s → 60s（封顶 60s），仅前台可见时按序触发。 */
export const CONTROL_RETRY_DELAYS_MS = [5_000, 15_000, 30_000, 60_000] as const;

export interface ControlProbeRetryInput {
  attempts: number;
  controlReachable: boolean | null | undefined;
  controlError?: string | null;
  hasLiveFrame: boolean;
  fetching: boolean;
  failed?: boolean;
  lastSeenAt?: number | null;
}

/**
 * 计算控制面探测失败后的自动复核等待时长（毫秒），null 表示不触发：
 * - 正在请求、控制面已可达或鉴权失败（换 token 前重试无意义）：null；
 * - 不可达但观测面刚拿到新帧：0ms 立即补探（最多 3 次防抖动循环）；
 * - 即使在非指标页（无 `/snapshot`、hasLiveFrame=false），也按 5s→15s→30s→60s
 *   有节制自动复核，防止一次网络抖动永久死锁离线（未安装节点最多 3 次）。
 */
export function controlProbeRetryDelayMs(input: ControlProbeRetryInput): number | null {
  if (input.fetching) return null;
  if (input.controlReachable === true) return null;
  if (!input.failed && input.controlReachable == null) return null;
  if (isAuthErrorText(input.controlError)) return null;

  if (input.controlReachable === false && input.hasLiveFrame && input.attempts < 3) {
    return 0;
  }
  const neverSeen = input.controlReachable === false && input.lastSeenAt === null;
  if (neverSeen && input.attempts >= 3) return null;
  if (!neverSeen && input.attempts >= 20) return null;

  if (input.failed && input.controlReachable == null && input.attempts === 0) {
    return 1_500;
  }
  return (
    CONTROL_RETRY_DELAYS_MS[Math.min(input.attempts, CONTROL_RETRY_DELAYS_MS.length - 1)] ?? 60_000
  );
}

/** 是否应当自动补探控制面（`controlProbeRetryDelayMs !== null` 的布尔封装）。 */
export function shouldRetryControlProbe(input: ControlProbeRetryInput): boolean {
  return controlProbeRetryDelayMs(input) !== null;
}
