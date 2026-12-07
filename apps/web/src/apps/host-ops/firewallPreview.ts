import type {
  HostOpsFirewallAppPort,
  HostOpsFirewallMode,
  HostOpsFirewallRule,
} from '../../data/hostOps';
import type { ListeningPort } from '../../data/services';
import { zh } from '../../i18n/zh';

/* ------------------------------------------------------ 字段级校验（#03） */

const PORT_RE = /^\d{1,5}(-\d{1,5})?$/;
const SOURCE_RE = /^[0-9A-Fa-f:.]+(\/\d{1,3})?$/;

export interface FirewallFieldErrors {
  port?: string;
  source?: string;
}

export function portError(raw: string): string | undefined {
  const value = raw.trim();
  if (!PORT_RE.test(value)) return zh.hostOps.firewallRules.invalidPort;
  const [startRaw, endRaw] = value.split('-').map(Number);
  const start = startRaw ?? 0;
  const end = endRaw ?? null;
  if (
    !Number.isInteger(start) ||
    start < 1 ||
    start > 65535 ||
    (end !== null && (!Number.isInteger(end) || end < start || end > 65535))
  ) {
    return zh.hostOps.firewallRules.invalidPort;
  }
  return undefined;
}

export function sourceError(raw: string): string | undefined {
  return SOURCE_RE.test(raw.trim()) ? undefined : zh.hostOps.firewallRules.invalidSource;
}

/** 逐条、逐字段校验；返回 ruleId → 字段错误。锁定规则不校验（不可编辑）。 */
export function validateRuleFields(
  rules: readonly HostOpsFirewallRule[],
): Record<string, FirewallFieldErrors> {
  const result: Record<string, FirewallFieldErrors> = {};
  for (const rule of rules) {
    if (rule.locked) continue;
    const errors: FirewallFieldErrors = {};
    const port = portError(rule.port);
    const source = sourceError(rule.source);
    if (port) errors.port = port;
    if (source) errors.source = source;
    if (errors.port || errors.source) result[rule.id] = errors;
  }
  return result;
}

export function fieldErrorCount(errors: Record<string, FirewallFieldErrors>): number {
  return Object.values(errors).reduce(
    (sum, item) => sum + (item.port ? 1 : 0) + (item.source ? 1 : 0),
    0,
  );
}

/* --------------------------------------------------- 变更摘要（#06） */

export interface FirewallChangeSummary {
  modeFrom: HostOpsFirewallMode;
  modeTo: HostOpsFirewallMode;
  added: number;
  changed: number;
  removed: number;
  closeSshFrom: boolean;
  closeSshTo: boolean;
}

function ruleKey(rule: HostOpsFirewallRule): string {
  return JSON.stringify([rule.action, rule.proto, rule.port.trim(), rule.source.trim(), rule.note.trim()]);
}

export function firewallChangeSummary(input: {
  serverRules: readonly HostOpsFirewallRule[];
  rules: readonly HostOpsFirewallRule[];
  serverMode: HostOpsFirewallMode;
  mode: HostOpsFirewallMode;
  serverClosePublicSsh: boolean;
  closePublicSsh: boolean;
}): FirewallChangeSummary {
  const before = new Map(input.serverRules.map((rule) => [rule.id, ruleKey(rule)]));
  const after = new Map(input.rules.map((rule) => [rule.id, ruleKey(rule)]));
  let added = 0;
  let changed = 0;
  let removed = 0;
  for (const [id, key] of after) {
    const old = before.get(id);
    if (old === undefined) added += 1;
    else if (old !== key) changed += 1;
  }
  for (const id of before.keys()) {
    if (!after.has(id)) removed += 1;
  }
  return {
    modeFrom: input.serverMode,
    modeTo: input.mode,
    added,
    changed,
    removed,
    closeSshFrom: input.serverClosePublicSsh,
    closeSshTo: input.mode === 'allowlist' ? input.closePublicSsh : false,
  };
}

/* ------------------------------------- 切到 allowlist 后会被拦截的监听端口 */

function isLoopback(address: string): boolean {
  return (
    address === 'localhost' ||
    address === '::1' ||
    address === '[::1]' ||
    /^127\.\d{1,3}\.\d{1,3}\.\d{1,3}$/.test(address)
  );
}

function portInRange(port: number, spec: string): boolean {
  const [startRaw, endRaw] = spec.trim().split('-');
  const start = Number(startRaw);
  const end = endRaw === undefined ? start : Number(endRaw);
  return Number.isInteger(start) && Number.isInteger(end) && port >= start && port <= end;
}

/**
 * allowlist（policy drop）只保留：SSH、WireGuard、Agent 入口、面板登记的应用端口与「允许」规则。
 * 用最近一次 /state 快照里的 TCP 监听端口估算会被拦截的端口（UDP 不在快照里，不估）。
 * keepPorts：调用方已知会被保留的端口（Agent 入口端口等）。
 */
export function blockedListeningPorts(input: {
  listening: readonly ListeningPort[];
  appPorts: readonly HostOpsFirewallAppPort[];
  rules: readonly HostOpsFirewallRule[];
  closePublicSsh: boolean;
  keepPorts?: readonly number[];
  sshPorts?: readonly number[];
}): ListeningPort[] {
  const keep = new Set<number>(input.keepPorts ?? []);
  if (!input.closePublicSsh && input.sshPorts && input.sshPorts.length > 0) {
    for (const port of input.sshPorts) keep.add(port);
  }
  for (const item of input.appPorts) {
    if (item.proto.toLowerCase() === 'tcp') keep.add(item.port);
  }
  const seen = new Set<number>();
  const result: ListeningPort[] = [];
  for (const item of input.listening) {
    const proto = item.proto.toLowerCase();
    if (proto !== 'tcp' && proto !== 'tcp6') continue;
    if (isLoopback(item.address.trim().toLowerCase())) continue;
    if (keep.has(item.port) || seen.has(item.port)) continue;
    const owner = (item.process ?? '').toLowerCase();
    // SSH 在 allowlist 下默认保留（关闭公网 SSH 另走 L3 强确认）；Agent 进程自己的入口端口也保留。
    if (!input.closePublicSsh && (item.port === 22 || owner.startsWith('sshd'))) continue;
    if (owner.includes('khc')) continue;
    const allowed = input.rules.some(
      (rule) =>
        rule.action === 'allow' &&
        (rule.proto === 'tcp' || rule.proto === '') &&
        portInRange(item.port, rule.port),
    );
    if (allowed) continue;
    seen.add(item.port);
    result.push(item);
  }
  return result.sort((a, b) => a.port - b.port);
}

/* ------------------------------------------- 确认倒计时（#05，以服务端为准） */

/** 距离截止时间剩余的整秒数（向上取整，最小 0）。 */
export function secondsUntil(deadlineMs: number, nowMs: number = Date.now()): number {
  return Math.max(0, Math.ceil((deadlineMs - nowMs) / 1000));
}

/**
 * 计算确认截止时间：优先用服务端 fw.show 回读的 pending.secondsLeft；
 * 回读不到时按「apply 发起时刻 + 服务端确认期」保守估计（服务端计时只会更早开始，不会更晚）。
 */
export function confirmDeadline(input: {
  nowMs: number;
  applyStartedAtMs: number;
  serverSecondsLeft: number | null;
  expiresInSeconds: number | null;
  fallbackSeconds: number;
}): number {
  if (input.serverSecondsLeft !== null && input.serverSecondsLeft >= 0) {
    return input.nowMs + input.serverSecondsLeft * 1000;
  }
  const window = input.expiresInSeconds ?? input.fallbackSeconds;
  return input.applyStartedAtMs + window * 1000;
}
