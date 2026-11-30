/**
 * Agent 远程升级/回滚的下发记录（审计 apps-ops #10）。
 * - 两次下发间隔需 ≥60 秒（连续下发会触发看门狗重叠回滚）：前端按下发时刻节流；
 * - 记录按 hubId 存 sessionStorage：切换页面再回来仍保持节流与「已下发」提示；
 * - 超过 STALE_MS 的记录视为过期，不再展示。
 */
export interface AgentDispatch {
  kind: 'upgrade' | 'rollback';
  /** 下发的目标版本；节点上报版本等于它即视为完成。 */
  target: string;
  /** 下发时刻（ms）。 */
  at: number;
}

export const UPGRADE_COOLDOWN_MS = 60_000;
const STALE_MS = 10 * 60_000;
const KEY_PREFIX = 'khc.agentDispatch.';

function storage(): Storage | null {
  try {
    return typeof window !== 'undefined' ? window.sessionStorage : null;
  } catch {
    return null;
  }
}

export function readAgentDispatch(hubId: string, now: number = Date.now()): AgentDispatch | null {
  const raw = storage()?.getItem(KEY_PREFIX + hubId);
  if (!raw) return null;
  try {
    const value = JSON.parse(raw) as Partial<AgentDispatch>;
    if (
      (value.kind !== 'upgrade' && value.kind !== 'rollback') ||
      typeof value.target !== 'string' ||
      typeof value.at !== 'number' ||
      now - value.at > STALE_MS
    ) {
      return null;
    }
    return { kind: value.kind, target: value.target, at: value.at };
  } catch {
    return null;
  }
}

export function writeAgentDispatch(hubId: string, value: AgentDispatch | null): void {
  const store = storage();
  if (!store) return;
  try {
    if (value) store.setItem(KEY_PREFIX + hubId, JSON.stringify(value));
    else store.removeItem(KEY_PREFIX + hubId);
  } catch {
    // 存储不可用（隐私模式等）时只在内存里节流。
  }
}

/** 距离可再次下发还剩的整秒数；不在冷却期返回 0。 */
export function dispatchCooldownSeconds(dispatch: AgentDispatch | null, now: number): number {
  if (!dispatch) return 0;
  const left = dispatch.at + UPGRADE_COOLDOWN_MS - now;
  return left > 0 ? Math.ceil(left / 1000) : 0;
}
