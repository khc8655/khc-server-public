/**
 * 状态 → 色调的唯一映射（render #11）。页面不再各写一套 online/offline 着色。
 *
 * - online / ok / active / synced → ok
 * - offline / failed / down / issue / error → danger
 * - expiring（临期）/ degraded（降级）/ warn → warn
 * - disabled（停用）/ unknown / probing / pending → neutral
 *
 * 防火墙动作（allow/deny）这类「配置」不是状态，不走这里、也不用状态色。
 */
import type { Tone } from '../ui/primitives';

export type StatusKey =
  | 'online'
  | 'ok'
  | 'active'
  | 'synced'
  | 'offline'
  | 'failed'
  | 'down'
  | 'issue'
  | 'error'
  | 'expiring'
  | 'degraded'
  | 'warn'
  | 'disabled'
  | 'unknown'
  | 'probing'
  | 'pending';

const MAP: Record<StatusKey, Tone> = {
  online: 'ok',
  ok: 'ok',
  active: 'ok',
  synced: 'ok',
  offline: 'danger',
  failed: 'danger',
  down: 'danger',
  issue: 'danger',
  error: 'danger',
  expiring: 'warn',
  degraded: 'warn',
  warn: 'warn',
  disabled: 'neutral',
  unknown: 'neutral',
  probing: 'neutral',
  pending: 'neutral',
};

/** 未知字符串一律中性，不猜颜色。 */
export function statusTone(status: StatusKey | string | null | undefined): Tone {
  if (!status) return 'neutral';
  return (MAP as Record<string, Tone>)[status] ?? 'neutral';
}
