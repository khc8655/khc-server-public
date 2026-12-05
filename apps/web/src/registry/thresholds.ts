/**
 * 状态阈值唯一出处（DS-07）。页面不再自己写 `<= 14`、`>= 90`。
 *
 * 取值以修复前代码里最常见的口径为准（待主人拍板，规范 §8.1 / page-specs §1.4 写的是 30/7）：
 * - 到期（证书、节点续费）：剩余 ≤14 天提醒（warn），当天到期或已过期（≤0 天）危险（danger）；
 * - 资源：CPU / 内存 ≥90% 危险；磁盘 ≥85% 提醒；其余中性。
 */

export const EXPIRY_WARN_DAYS = 14;
export const NODE_EXPIRY_WARN_DAYS = 30;
export const EXPIRY_DANGER_DAYS = 0;

export const RESOURCE_THRESHOLDS = {
  cpu: { danger: 90 },
  mem: { danger: 90 },
  disk: { warn: 85 },
} as const;

export type ThresholdTone = 'ok' | 'warn' | 'danger' | 'neutral';
export type ResourceKind = keyof typeof RESOURCE_THRESHOLDS;

/** 剩余天数是否进入提醒区（含已过期）。null/undefined 视为未设置。 */
export function isExpiringSoon(days: number | null | undefined): days is number {
  return days !== null && days !== undefined && days <= EXPIRY_WARN_DAYS;
}

/**
 * 到期天数 → 色调。healthy 是「远未到期」时的色调：证书列表用 ok，概览/徽标用 neutral（正常指标用中性灰，§2）。
 */
export function expiryTone(
  days: number | null | undefined,
  healthy: 'ok' | 'neutral' = 'ok',
): ThresholdTone {
  if (days === null || days === undefined) return 'neutral';
  if (days <= EXPIRY_DANGER_DAYS) return 'danger';
  if (days <= EXPIRY_WARN_DAYS) return 'warn';
  return healthy;
}

/** 节点剩余天数是否进入提醒区（到期前 1 个月 = ≤30 天，含已过期）。null/undefined 视为未设置。 */
export function isNodeExpiringSoon(days: number | null | undefined): days is number {
  return days !== null && days !== undefined && days <= NODE_EXPIRY_WARN_DAYS;
}

/** 节点到期天数 → 色调（≤0 天危险红，1–30 天提醒琥珀，>30 天中性）。 */
export function nodeExpiryTone(
  days: number | null | undefined,
  healthy: 'ok' | 'neutral' = 'neutral',
): ThresholdTone {
  if (days === null || days === undefined) return 'neutral';
  if (days <= EXPIRY_DANGER_DAYS) return 'danger';
  if (days <= NODE_EXPIRY_WARN_DAYS) return 'warn';
  return healthy;
}

/** 资源使用率 → 色调；未知值为中性。 */
export function resourceTone(kind: ResourceKind, pct: number | null | undefined): 'warn' | 'danger' | 'neutral' {
  if (pct === null || pct === undefined || !Number.isFinite(pct)) return 'neutral';
  const rule = RESOURCE_THRESHOLDS[kind] as { warn?: number; danger?: number };
  if (rule.danger !== undefined && pct >= rule.danger) return 'danger';
  if (rule.warn !== undefined && pct >= rule.warn) return 'warn';
  return 'neutral';
}
