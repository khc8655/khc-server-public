/**
 * 主机运维（host-ops）数据层：配置、按需 call/onboard/probe/hub_pubkey、
 * 进程/防火墙/SSH 公钥/状态结果规范化，以及错误码。
 */
import { queryOptions } from '@tanstack/react-query';
import {
  type AgentOps,
  type AgentState,
  type AppConfig,
  type AgentEnvelope,
  type AgentTask,
} from '@khc/contracts';
import { ApiError } from './client';
import { fetchAppConfig, pollNodeTask, runAppAction, saveAppConfig } from './apps';

export const HOST_OPS_APP = 'host-ops';
export const HOST_OPS_TARGET_SELF = 'self';
export const MIN_PEER_SELF_UPGRADE_VERSION = '1.10.0';
export const HOST_OPS_TASK_POLL_MS = 1_000;
/** 任务进度轮询的退避上限（请求预算）：1→2→4→8s，120s 内约 17 次而不是 120 次。 */
export const HOST_OPS_TASK_POLL_MAX_MS = 8_000;
export const HOST_OPS_TASK_TIMEOUT_MS = 120_000;

export type HostOpsVerb =
  | 'version'
  | 'status'
  | 'snapshot'
  | 'processes'
  | 'net.listen'
  | 'fw.show'
  | 'fw.apply'
  | 'fw.confirm'
  | 'keys.list'
  | 'keys.add'
  | 'keys.remove'
  | 'ssh.set-auth'
  | 'svc.list'
  | 'svc.catalog'
  | 'svc.start'
  | 'svc.stop'
  | 'pkg.status'
  | 'pkg.check'
  | 'pkg.add-repo'
  | 'pkg.upgrade'
  | 'vendor.list'
  | 'vendor.disable'
  | 'vendor.enable'
  | 'vendor.uninstall'
  | 'svc.slim-list'
  | 'svc.logs'
  | 'svc.restart'
  | 'svc.reset-failed'
  | 'svc.disable'
  | 'svc.enable'
  | 'logs.errors'
  | 'cron.list'
  | 'cron.set'
  | 'cleanup'
  | 'tune.status'
  | 'tune.swap'
  | 'tune.bbr'
  | 'tune.journal-vacuum'
  | 'tune.apt-clean'
  | 'self.upgrade';

export interface HostOpsPeerConfig {
  enabled: boolean;
  host: string;
  port: number;
  user: string;
  hostKey: string;
}

export interface HostOpsConfig {
  peers: Record<string, HostOpsPeerConfig>;
}

export interface HostOpsConfigState {
  config: HostOpsConfig;
  rev: number | null;
  appliedRev: number | null;
  exists: boolean;
}

export interface HostOpsError {
  code: string;
  message: string;
  details: string | null;
}

/** 主机运维只读查询失败抛出的结构化错误（React Query 不把 !result.ok 当成成功缓存）。 */
export class HostOpsQueryError extends Error {
  readonly hostOpsError: HostOpsError | null;

  constructor(error: HostOpsError | null) {
    super(error?.message || error?.code || '主机运维请求失败');
    this.name = 'HostOpsQueryError';
    this.hostOpsError = error;
  }
}

export interface HostOpsResult<T> {
  ok: boolean;
  v: string | null;
  data: T | null;
  error: HostOpsError | null;
  /** 适配器附带的脚本版本信息（用于「脚本需更新」状态） */
  scriptVersion: string | null;
  expectedVersion: string | null;
  updateRequired: boolean | null;
}

export interface HostOpsVersion {
  version: string | null;
  python: string | null;
  root: boolean | null;
  nft: boolean | null;
  nftInstallable: boolean | null;
  nftUnavailableReason: string | null;
}

export interface HostOpsStatus {
  ops: AgentOps | null;
  hostname: string | null;
  uptime: number | null;
  version: string | null;
  collectedAt: number | null;
  /** 运维通道临时改过 peer 用户 shell 时的可见状态（批次 S 缺陷 2）。 */
  onboard: HostOpsOnboardState | null;
}

export interface HostOpsOnboardState {
  user: string;
  originalShell: string | null;
  currentShell: string | null;
  createdUser: boolean;
  shellModified: boolean;
}

export interface HostOpsProcess {
  pid: number;
  ppid: number | null;
  name: string;
  user: string;
  startTime: number | null;
  cpu: number | null;
  mem: number | null;
  cmdline: string;
}

export type HostOpsFirewallAction = 'allow' | 'deny';
export type HostOpsFirewallMode = 'open' | 'allowlist';

export interface HostOpsFirewallAppPort {
  app: string;
  proto: string;
  port: number;
}

export interface HostOpsFirewallRule {
  id: string;
  action: HostOpsFirewallAction;
  proto: string;
  port: string;
  source: string;
  note: string;
  locked: boolean;
  lockReason: string | null;
}

export interface HostOpsFirewallPending {
  token: string;
  secondsLeft: number | null;
}

/** 主机 iptables 上的系统自动放行规则（khc-agent 插入，非用户策略）。 */
export interface HostOpsFirewallAutoRule {
  app: string;
  proto: string;
  port: string;
  note: string;
}

export interface HostOpsFirewallProtectedPorts {
  sshPorts: number[];
  wgPorts: number[];
  fixedPorts: number[];
}

export interface HostOpsFirewallShow {
  rules: HostOpsFirewallRule[];
  baseRev: string | null;
  mode: HostOpsFirewallMode;
  closePublicSsh: boolean;
  appPorts: HostOpsFirewallAppPort[];
  wgInterfaces: string[];
  wgSubnets: string[];
  other: string[];
  pending: HostOpsFirewallPending | null;
  confirmedAt?: number | null;
  rolledBackAt?: number | null;
  sshd?: HostOpsSshdStatus | null;
  liveRuleset?: string | null;
  autoRules: HostOpsFirewallAutoRule[];
  protected?: HostOpsFirewallProtectedPorts;
}

export interface HostOpsKey {
  fingerprint: string;
  type: string;
  comment: string;
  managed: boolean;
  removable: boolean;
  hubKey: boolean;
  restricted: boolean;
}

export interface HostOpsSshUser {
  user: string;
  uid: number;
  home: string;
  role: 'login' | 'channel';
}

export interface HostOpsSshdStatus {
  port: number;
  ports: number[];
  pubkeyAuthentication: boolean;
  passwordAuthentication: boolean;
  permitRootLogin: string;
  managed: boolean;
}

export interface HostOpsKeysList {
  user: string | null;
  path: string | null;
  keys: HostOpsKey[];
  loginKeyCount: number;
  defaultLoginUser: string | null;
  users: HostOpsSshUser[];
  sshd: HostOpsSshdStatus | null;
}

export interface HostOpsOnboard {
  installCommand: string;
  uninstallCommand: string;
  installScript?: string;
  uninstallScript?: string;
  publicKey: string;
  fingerprint?: string;
  hubWgIp: string;
  scriptVersion: string;
}

export interface HostOpsProbe {
  hostKey: string;
  fingerprint: string;
  algorithm: string;
  verified?: boolean;
  verifyError?: HostOpsError | null;
  scriptVersion?: string | null;
}

export interface HostOpsHubKey {
  publicKey: string;
  fingerprint: string;
}

export interface HostOpsCachedPeerStatus {
  status: HostOpsStatus | null;
  version: string | null;
  fetchedAt: number | null;
}

interface HostOpsEnvelope extends AgentEnvelope {
  v?: unknown;
  data?: unknown;
  version?: unknown;
  python?: unknown;
  root?: unknown;
  nft?: unknown;
  installCommand?: unknown;
  uninstallCommand?: unknown;
  publicKey?: unknown;
  hubWgIp?: unknown;
  scriptVersion?: unknown;
  hostKey?: unknown;
  fingerprint?: unknown;
  algorithm?: unknown;
  verified?: unknown;
  verifyError?: unknown;
  token?: unknown;
  result?: NonNullable<AgentEnvelope['result']> & Record<string, unknown>;
}

function asRecord(value: unknown): Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : {};
}

function asString(value: unknown, fallback = ''): string {
  return typeof value === 'string' ? value : fallback;
}

function asNumber(value: unknown): number | null {
  if (typeof value === 'number' && Number.isFinite(value)) return value;
  if (typeof value === 'string' && value.trim() && Number.isFinite(Number(value))) {
    return Number(value);
  }
  return null;
}

function asBoolean(value: unknown): boolean | null {
  if (typeof value === 'boolean') return value;
  return null;
}

function stringifyUnknown(value: unknown): string | null {
  if (value === undefined || value === null || value === '') return null;
  if (typeof value === 'string') return value;
  try {
    return JSON.stringify(value, null, 2);
  } catch {
    return null;
  }
}

function newIdempotencyKey(): string {
  if (typeof crypto !== 'undefined' && typeof crypto.randomUUID === 'function') {
    return crypto.randomUUID();
  }
  return `hostops-${Date.now()}-${Math.random().toString(36).slice(2)}`;
}

/* ------------------------------------------------------------------ 配置 */

export function normalizeHostOpsConfig(raw: unknown): HostOpsConfig {
  const record = asRecord(raw);
  const rawPeers = asRecord(record.peers);
  const peers: Record<string, HostOpsPeerConfig> = {};
  for (const [peerId, value] of Object.entries(rawPeers)) {
    const peer = asRecord(value);
    const host = asString(peer.host);
    if (!peerId || !host) continue;
    const port = asNumber(peer.port) ?? 22;
    peers[peerId] = {
      enabled: asBoolean(peer.enabled) ?? true,
      host,
      port: port >= 1 && port <= 65535 ? Math.floor(port) : 22,
      user: asString(peer.user) || 'khcops',
      hostKey: asString(peer.hostKey),
    };
  }
  return { peers };
}

export const hostOpsConfigQueryOptions = (hubId: string) =>
  queryOptions({
    queryKey: ['hubs', hubId, 'apps', HOST_OPS_APP],
    queryFn: () => fetchAppConfig(hubId, HOST_OPS_APP),
    select: (data: AppConfig | null): HostOpsConfigState => ({
      config: normalizeHostOpsConfig(data?.config ?? null),
      rev: data?.rev ?? null,
      appliedRev: data?.appliedRev ?? null,
      exists: Boolean(data),
    }),
    staleTime: 5_000,
    enabled: Boolean(hubId),
  });

export async function saveHostOpsConfig(
  hubId: string,
  config: HostOpsConfig,
): Promise<AppConfig> {
  return saveAppConfig(hubId, HOST_OPS_APP, config as unknown as Record<string, unknown>);
}

/* -------------------------------------------------------------- 动作调用 */

const ENVELOPE_KEYS = new Set([
  'ok',
  'v',
  'rev',
  'appliedRev',
  'changes',
  'warnings',
  'result',
  'taskId',
  'error',
  'cards',
  'data',
]);

function envelopeData(envelope: HostOpsEnvelope): unknown {
  const topData = (envelope as unknown as Record<string, unknown>).data;
  if (topData !== undefined) return topData;
  const result = asRecord(envelope.result);
  if (result.data !== undefined) return result.data;
  const rest = Object.fromEntries(
    Object.entries(result).filter(([key]) => key !== 'cards'),
  );
  if (Object.keys(rest).length > 0) return rest;
  // onboard/probe/hub_pubkey 等动作可能把字段直接放在顶层（适配器约定）。
  const top = envelope as unknown as Record<string, unknown>;
  const direct = Object.fromEntries(
    Object.entries(top).filter(([key]) => !ENVELOPE_KEYS.has(key)),
  );
  return Object.keys(direct).length > 0 ? direct : null;
}

/**
 * Agent 内核错误码 → 面板错误码。
 *
 * `busy` 是 Agent 节点级写锁的 409（同一时刻只允许一个写动作）。它是**可重试**的
 * 暂时状态，不该落到 E_UNKNOWN 显示成「操作失败」。正常使用下只读动词已不抢写锁
 * （适配器 `is_write` 钩子），只有两个写动作撞在一起才会出现。
 */
const AGENT_ERROR_CODES: Record<string, string> = {
  busy: 'E_BUSY',
};

function resultFromEnvelope<T>(envelope: HostOpsEnvelope): HostOpsResult<T> {
  const top = envelope as unknown as Record<string, unknown>;
  const result = asRecord(envelope.result);
  const scriptVersion =
    asString(top.scriptVersion ?? result.scriptVersion ?? top.v ?? result.v) || null;
  const expectedVersion =
    asString(top.expectedVersion ?? result.expectedVersion) || null;
  const updateRequired = asBoolean(top.updateRequired ?? result.updateRequired);
  if (!envelope.ok) {
    const error = envelope.error;
    const raw = error?.code || 'E_UNKNOWN';
    return {
      ok: false,
      v: asString(top.v ?? result.v) || null,
      data: null,
      error: {
        code: AGENT_ERROR_CODES[raw] ?? raw,
        message: error?.message || '主机运维操作失败',
        details: stringifyUnknown(error?.details),
      },
      scriptVersion,
      expectedVersion,
      updateRequired,
    };
  }
  return {
    ok: true,
    v: asString(top.v ?? result.v) || null,
    data: envelopeData(envelope) as T | null,
    error: null,
    scriptVersion,
    expectedVersion,
    updateRequired,
  };
}

function apiErrorResult<T>(error: ApiError): HostOpsResult<T> {
  const raw = error.code || 'E_UNKNOWN';
  return {
    ok: false,
    v: null,
    data: null,
    error: {
      code: AGENT_ERROR_CODES[raw] ?? raw,
      message: error.message,
      details: stringifyUnknown(error.fields),
    },
    scriptVersion: null,
    expectedVersion: null,
    updateRequired: null,
  };
}

async function hostOpsAction<T>(
  hubId: string,
  action: string,
  params: Record<string, unknown>,
): Promise<HostOpsResult<T>> {
  try {
    const envelope = await runAppAction(hubId, HOST_OPS_APP, action, params, {
      idempotencyKey: newIdempotencyKey(),
    });
    return resultFromEnvelope<T>(envelope as unknown as HostOpsEnvelope);
  } catch (error) {
    if (error instanceof ApiError) return apiErrorResult<T>(error);
    // 服务端 2xx 但响应体不符合契约（如网关返回空对象）时按结构化错误呈现，
    // 不让解析异常变成调用方的 unhandled rejection。
    return taskErrorResult<T>(
      'E_RESPONSE',
      error instanceof Error && error.message ? error.message : '服务端响应格式不合法',
    );
  }
}

/**
 * POST /apps/host-ops/call，body.params = { target, verb, params }。
 * 读写都带 idempotencyKey；写动词由适配器审计。
 */
export async function callHostOps<T = unknown>(
  hubId: string,
  target: string,
  verb: HostOpsVerb,
  params: Record<string, unknown> = {},
): Promise<HostOpsResult<T>> {
  return hostOpsAction<T>(hubId, 'call', { target, verb, params });
}

/** 稳定结构化 queryKey（不含每次新建的 idempotencyKey，便于 30s 缓存与精确失效）。 */
export const hostOpsQueryKey = (
  hubId: string,
  target: string,
  verb: HostOpsVerb,
  params: Record<string, unknown> = {},
) => ['hubs', hubId, 'host-ops', target, verb, params] as const;

export function hostOpsQueryOptions<T = unknown>(
  hubId: string,
  target: string,
  verb: HostOpsVerb,
  params: Record<string, unknown> = {},
) {
  return queryOptions({
    queryKey: hostOpsQueryKey(hubId, target, verb, params),
    queryFn: async (): Promise<HostOpsResult<T>> => {
      const result = await callHostOps<T>(hubId, target, verb, params);
      if (!result.ok) {
        throw new HostOpsQueryError(result.error);
      }
      return result;
    },
    staleTime: 30_000,
  });
}

export interface HostOpsTaskOptions {
  signal?: AbortSignal;
  /** 默认 1s；测试可缩短 */
  pollIntervalMs?: number;
  /** 默认 120s；测试可缩短 */
  timeoutMs?: number;
  /**
   * 进度回执：拿到 taskId 后、每次轮询到状态时各回调一次，供界面显示「执行中 · 已 N 秒 · 任务 ID」。
   * 只是把已有轮询结果转交给界面，不额外发请求。
   */
  onProgress?: (progress: HostOpsTaskProgress) => void;
}

export interface HostOpsTaskProgress {
  taskId: string;
  state: string;
}

function taskErrorResult<T>(
  code: string,
  message: string,
  details: string | null = null,
): HostOpsResult<T> {
  return {
    ok: false,
    v: null,
    data: null,
    error: { code, message, details },
    scriptVersion: null,
    expectedVersion: null,
    updateRequired: null,
  };
}

function taskResultFromValue<T>(value: unknown): HostOpsResult<T> {
  const record = value === null || value === undefined ? { ok: true } : asRecord(value);
  return resultFromEnvelope<T>({
    ...record,
    ok: record.ok !== false,
  } as unknown as HostOpsEnvelope);
}

function taskFailure<T>(task: AgentTask, fallback: string): HostOpsResult<T> {
  const error = task.error;
  return taskErrorResult<T>(
    error?.code || 'E_TASK_FAILED',
    error?.message || fallback,
    stringifyUnknown(error?.details),
  );
}

export function isHostOpsAbortError(error: unknown): boolean {
  return error instanceof Error && error.name === 'AbortError';
}

function abortError(): Error {
  const error = new Error('任务轮询已取消');
  error.name = 'AbortError';
  return error;
}

async function runHostOpsTaskAction<T = unknown>(
  hubId: string,
  actionName: string,
  params: Record<string, unknown>,
  options: HostOpsTaskOptions = {},
): Promise<HostOpsResult<T>> {
  const signal = options.signal;
  const pollIntervalMs = options.pollIntervalMs ?? HOST_OPS_TASK_POLL_MS;
  const timeoutMs = options.timeoutMs ?? HOST_OPS_TASK_TIMEOUT_MS;
  if (signal?.aborted) throw abortError();

  let envelope: AgentEnvelope;
  try {
    envelope = await runAppAction(hubId, HOST_OPS_APP, actionName, params, {
      idempotencyKey: newIdempotencyKey(),
    });
  } catch (error) {
    if (isHostOpsAbortError(error)) throw error;
    if (error instanceof ApiError) return apiErrorResult<T>(error);
    return taskErrorResult<T>(
      'E_TASK_SUBMIT',
      error instanceof Error && error.message ? error.message : '任务提交失败',
    );
  }

  if (!envelope.ok) {
    return resultFromEnvelope<T>(envelope as unknown as HostOpsEnvelope);
  }
  const taskId =
    typeof (envelope as unknown as Record<string, unknown>).taskId === 'string'
      ? String((envelope as unknown as Record<string, unknown>).taskId).trim()
      : '';
  if (!taskId) {
    return taskErrorResult<T>('E_TASK_NO_ID', '任务提交成功但未返回 taskId');
  }
  options.onProgress?.({ taskId, state: 'queued' });

  let polled;
  try {
    polled = await pollNodeTask(hubId, taskId, {
      pollIntervalMs,
      maxIntervalMs: HOST_OPS_TASK_POLL_MAX_MS,
      timeoutMs,
      backoffMode: 'exponential',
      signal,
      onUpdate: (next) => options.onProgress?.({ taskId, state: next.task.state }),
    });
  } catch (error) {
    if (isHostOpsAbortError(error)) throw error;
    if (error instanceof ApiError) return apiErrorResult<T>(error);
    return taskErrorResult<T>(
      'E_TASK_POLL',
      error instanceof Error && error.message ? error.message : '任务状态查询失败',
      `taskId: ${taskId}`,
    );
  }

  if (polled.timedOut || !polled.task) {
    return taskErrorResult<T>(
      'E_TASK_TIMEOUT',
      `任务在 ${Math.round(timeoutMs / 1000)} 秒内未完成`,
      `taskId: ${taskId}`,
    );
  }
  const task = polled.task.task;
  if (task.state === 'done') return taskResultFromValue<T>(task.result);
  if (task.state === 'error') return taskFailure<T>(task, '任务执行失败');
  if (task.state === 'canceled') {
    return taskErrorResult<T>('E_TASK_CANCELED', '任务已取消', `taskId: ${taskId}`);
  }
  return taskErrorResult<T>(
    'E_TASK_TIMEOUT',
    `任务在 ${Math.round(timeoutMs / 1000)} 秒内未完成`,
    `taskId: ${taskId}`,
  );
}

/**
 * 任务模式调用（#17）：POST call_task 拿 taskId，按退避轮询 /tasks/:taskId。
 * done → 解析 task.result 为 HostOpsResult；error → task.error；取消/超时返回错误结果。
 * 只服务于用户主动发起的写操作进度回执，有硬超时与退避上限，不是后台定时轮询；
 * 关闭抽屉时通过 AbortSignal 立即终止。
 */
export async function callHostOpsTask<T = unknown>(
  hubId: string,
  target: string,
  verb: HostOpsVerb,
  params: Record<string, unknown> = {},
  options: HostOpsTaskOptions = {},
): Promise<HostOpsResult<T>> {
  return runHostOpsTaskAction<T>(hubId, 'call_task', { target, verb, params }, options);
}

/** 在 Hub 本机一键安装 nftables 系统包（task 模式，最长等待 300s）。 */
export async function installHostOpsNftables(
  hubId: string,
  options: HostOpsTaskOptions = {},
): Promise<HostOpsResult<{ installed?: boolean; manager?: string | null; nftVersion?: string | null }>> {
  return runHostOpsTaskAction(
    hubId,
    'install_nftables',
    {},
    { timeoutMs: 300_000, ...options },
  );
}

export async function onboardHostOps(
  hubId: string,
  params: {
    peerId?: string;
    host: string;
    port?: number;
    user?: string;
    scriptUrl?: string;
    scriptSha256?: string;
  },
): Promise<HostOpsResult<HostOpsOnboard>> {
  return hostOpsAction<HostOpsOnboard>(hubId, 'onboard', params);
}

export async function probeHostOps(
  hubId: string,
  params:
    | { peerId: string; verify?: boolean; user?: string }
    | { host: string; port?: number; verify?: boolean; user?: string },
): Promise<HostOpsResult<HostOpsProbe>> {
  return hostOpsAction<HostOpsProbe>(hubId, 'probe', params);
}

export async function hubPubKeyHostOps(
  hubId: string,
): Promise<HostOpsResult<HostOpsHubKey>> {
  return hostOpsAction<HostOpsHubKey>(hubId, 'hub_pubkey', {});
}

/** PUT app config，然后 plan + apply。失败时返回结构化错误（配置可能已保存）。 */
export async function applyHostOpsConfig(
  hubId: string,
  config: HostOpsConfig,
): Promise<HostOpsResult<null>> {
  try {
    await saveHostOpsConfig(hubId, config);
  } catch (error) {
    if (error instanceof ApiError) return apiErrorResult<null>(error);
    throw error;
  }
  for (const action of ['plan', 'apply']) {
    try {
      const envelope = await runAppAction(hubId, HOST_OPS_APP, action, {}, {
        idempotencyKey: newIdempotencyKey(),
      });
      if (!envelope.ok) {
        return {
          ok: false,
          v: null,
          data: null,
          error: {
            code: envelope.error?.code || 'E_UNKNOWN',
            message:
              envelope.error?.message ||
              (action === 'plan' ? '主机运维配置计划失败' : '主机运维配置应用失败'),
            details: stringifyUnknown(envelope.error?.details),
          },
          scriptVersion: null,
          expectedVersion: null,
          updateRequired: null,
        };
      }
    } catch (error) {
      if (error instanceof ApiError) return apiErrorResult<null>(error);
      throw error;
    }
  }
  return {
    ok: true,
    v: null,
    data: null,
    error: null,
    scriptVersion: null,
    expectedVersion: null,
    updateRequired: null,
  };
}

/* ---------------------------------------------------------- 结果规范化 */

export function normalizeVersion(data: unknown): HostOpsVersion {
  const record = asRecord(data);
  return {
    version:
      asString(record.version) ||
      asString(record.scriptVersion) ||
      asString(record.v) ||
      null,
    python: asString(record.python) || null,
    root: asBoolean(record.root),
    nft: asBoolean(record.nft),
    nftInstallable: asBoolean(record.nftInstallable),
    nftUnavailableReason: asString(record.nftUnavailableReason) || null,
  };
}

export function normalizeStatus(data: unknown): HostOpsStatus {
  const record = asRecord(data);
  const nested = asRecord(record.ops);
  const opsSource = Object.keys(nested).length > 0 ? nested : record;
  const looksLikeOps =
    'cpu' in opsSource ||
    'mem' in opsSource ||
    'disks' in opsSource ||
    'services' in opsSource ||
    'processes' in opsSource ||
    'network' in opsSource;
  const host = asRecord(record.host);
  const collectedRaw = asNumber(record.collectedAt) ?? asNumber(opsSource.collectedAt);
  return {
    ops: looksLikeOps ? (opsSource as AgentOps) : null,
    hostname: asString(record.hostname) || asString(host.hostname) || null,
    uptime: asNumber(record.uptime) ?? asNumber(host.uptime),
    version: asString(record.version) || null,
    collectedAt:
      collectedRaw === null
        ? null
        : collectedRaw > 10_000_000_000
          ? Math.floor(collectedRaw / 1000)
          : collectedRaw,
    onboard: normalizeOnboardState(record.onboard),
  };
}

function normalizeOnboardState(value: unknown): HostOpsOnboardState | null {
  const record = asRecord(value);
  const user = asString(record.user);
  if (!user) return null;
  return {
    user,
    originalShell: asString(record.originalShell) || null,
    currentShell: asString(record.currentShell) || null,
    createdUser: asBoolean(record.createdUser) === true,
    shellModified: asBoolean(record.shellModified) === true,
  };
}

const INTERPRETER_NAME = /^(python[\d.]*|node|nodejs|ruby|perl|java|bash|sh|dash|php[\d.]*)$/i;

function basenameOfPath(value: string): string {
  return value.split('/').filter(Boolean).pop() ?? value;
}

/**
 * 进程可读名：内核 comm 只有 15 字符，解释器进程还只会显示 python3/node。
 * 纯展示层补全，不改变 Agent 采集口径：优先脚本名，其次补全被截断的 basename。
 */
export function displayProcessName(comm: string, cmdline: string): string {
  const args = cmdline.trim().split(/\s+/).filter(Boolean);
  if (INTERPRETER_NAME.test(comm)) {
    const script = args.slice(1).find((arg) => !arg.startsWith('-'));
    if (script) return basenameOfPath(script);
  }
  if (comm.length >= 15) {
    const full = args
      .map(basenameOfPath)
      .find((item) => item.length > comm.length && item.startsWith(comm));
    if (full) return full;
  }
  return comm;
}

export function normalizeProcesses(data: unknown): HostOpsProcess[] {
  const record = asRecord(data);
  const rawList = Array.isArray(data)
    ? data
    : Array.isArray(record.processes)
      ? record.processes
      : [];
  return rawList
    .map((value) => asRecord(value))
    .map((process) => {
      const pid = asNumber(process.pid);
      if (pid === null || pid <= 0) return null;
      const cmdline =
        asString(process.cmdline) ||
        asString(process.cmd) ||
        asString(process.command) ||
        asString(process.name) ||
        '—';
      const comm = asString(process.name) || asString(process.comm) || '—';
      return {
        pid: Math.floor(pid),
        ppid: asNumber(process.ppid),
        name: displayProcessName(comm, cmdline),
        user: asString(process.user) || '—',
        startTime: asNumber(process.startTime),
        cpu: asNumber(process.cpu),
        mem: asNumber(process.mem),
        cmdline,
      } satisfies HostOpsProcess;
    })
    .filter((process): process is HostOpsProcess => process !== null);
}

function normalizeFirewallAction(value: unknown): HostOpsFirewallAction {
  const text = asString(value).toLowerCase();
  return text === 'deny' || text === 'drop' || text === 'reject' ? 'deny' : 'allow';
}

function normalizeFirewallRule(value: unknown, index: number): HostOpsFirewallRule {
  const rule = asRecord(value);
  return {
    id: asString(rule.id) || `rule-${index + 1}`,
    action: normalizeFirewallAction(rule.action),
    proto: asString(rule.proto),
    port: asString(rule.port) || '—',
    source: asString(rule.source) || '0.0.0.0/0',
    note: asString(rule.note),
    locked: asBoolean(rule.locked) === true || asBoolean(rule.protected) === true,
    lockReason: asString(rule.lockReason) || null,
  };
}

function normalizeOtherRules(value: unknown): string[] {
  if (value === undefined || value === null) return [];
  if (Array.isArray(value)) {
    return value.flatMap((item) => {
      if (typeof item === 'string') return item.trim() ? [item] : [];
      const text = stringifyUnknown(item);
      return text ? [text] : [];
    });
  }
  const text = stringifyUnknown(value);
  return text ? [text] : [];
}

function normalizeFirewallAppPorts(value: unknown): HostOpsFirewallAppPort[] {
  if (!Array.isArray(value)) return [];
  return value.flatMap((item) => {
    const record = asRecord(item);
    const app = asString(record.app) || 'app';
    const proto = asString(record.proto).toLowerCase();
    const port = asNumber(record.port);
    if ((proto !== 'tcp' && proto !== 'udp') || port === null || port < 1 || port > 65535) {
      return [];
    }
    return [{ app, proto, port: Math.floor(port) }];
  });
}

function normalizeStringList(value: unknown): string[] {
  if (!Array.isArray(value)) return [];
  return value.flatMap((item) => {
    const text = asString(item);
    return text ? [text] : [];
  });
}

function normalizePortNumberList(value: unknown): number[] {
  if (!Array.isArray(value)) return [];
  const seen = new Set<number>();
  for (const item of value) {
    const n = asNumber(item);
    if (n !== null && Number.isInteger(n) && n >= 1 && n <= 65535) {
      seen.add(n);
    }
  }
  return Array.from(seen).sort((a, b) => a - b);
}

function parseLockedPortsByPrefix(
  rules: readonly HostOpsFirewallRule[],
  prefix: string,
): number[] {
  const seen = new Set<number>();
  for (const rule of rules) {
    if (!rule.id.startsWith(prefix)) continue;
    const raw = rule.port.trim();
    if (/^\d+$/.test(raw)) {
      const n = Number(raw);
      if (n >= 1 && n <= 65535) seen.add(n);
    }
  }
  return Array.from(seen).sort((a, b) => a - b);
}

function normalizeProtectedPorts(
  value: unknown,
  rules: readonly HostOpsFirewallRule[],
): HostOpsFirewallProtectedPorts {
  const record = asRecord(value);
  const sshRaw = normalizePortNumberList(record.sshPorts);
  const wgRaw = normalizePortNumberList(record.wgPorts);
  const fixedRaw = normalizePortNumberList(record.fixedPorts);
  return {
    sshPorts:
      Array.isArray(record.sshPorts) ? sshRaw : parseLockedPortsByPrefix(rules, '__ssh_'),
    wgPorts: Array.isArray(record.wgPorts) ? wgRaw : parseLockedPortsByPrefix(rules, '__wg_'),
    fixedPorts:
      Array.isArray(record.fixedPorts) ? fixedRaw : parseLockedPortsByPrefix(rules, '__fixed_'),
  };
}

export function normalizeFirewallShow(data: unknown): HostOpsFirewallShow {
  const record = asRecord(data);
  const pendingRecord = asRecord(record.pending);
  const pendingToken = asString(pendingRecord.token);
  const pending: HostOpsFirewallPending | null = pendingToken
    ? {
        token: pendingToken,
        secondsLeft: asNumber(pendingRecord.secondsLeft),
      }
    : null;
  const rawRules = Array.isArray(data)
    ? data
    : Array.isArray(record.rules)
      ? record.rules
      : [];
  const rules = rawRules.map(normalizeFirewallRule);
  const rawMode = asString(record.mode);
  const mode: HostOpsFirewallMode = rawMode === 'allowlist' ? 'allowlist' : 'open';
  const closePublicSsh = mode === 'allowlist' && asBoolean(record.closePublicSsh) === true;
  const confirmedAt = asNumber(record.confirmedAt);
  const rolledBackAt = asNumber(record.rolledBackAt);
  const liveRuleset =
    typeof record.liveRuleset === 'string' && record.liveRuleset.trim()
      ? record.liveRuleset
      : null;
  return {
    rules,
    baseRev:
      asString(record.baseRev) ||
      asString(record.rev) ||
      asString(record.hash) ||
      null,
    mode,
    closePublicSsh,
    appPorts: normalizeFirewallAppPorts(record.appPorts),
    wgInterfaces: normalizeStringList(record.wgInterfaces),
    wgSubnets: normalizeStringList(record.wgSubnets),
    other: normalizeOtherRules(
      record.other ?? record.otherRules ?? record.tables ?? record.otherTables,
    ),
    pending,
    confirmedAt: confirmedAt !== null ? Math.floor(confirmedAt) : null,
    rolledBackAt: rolledBackAt !== null ? Math.floor(rolledBackAt) : null,
    sshd: normalizeSshdStatus(record.sshd),
    liveRuleset,
    autoRules: normalizeFirewallAutoRules(record.autoRules),
    protected: normalizeProtectedPorts(record.protected, rules),
  };
}

function normalizeFirewallAutoRules(value: unknown): HostOpsFirewallAutoRule[] {
  if (!Array.isArray(value)) return [];
  return value.flatMap((item) => {
    const record = asRecord(item);
    const app = asString(record.app);
    const proto = asString(record.proto);
    const port = asString(record.port);
    if (!app || !proto || !port) return [];
    return [
      {
        app,
        proto,
        port,
        note: asString(record.note),
      },
    ];
  });
}

export function normalizeFirewallToken(data: unknown): string | null {
  const record = asRecord(data);
  return asString(record.token) || asString(record.confirmToken) || null;
}

export interface HostOpsFirewallApplyResult {
  token: string;
  /** 应用后的规则版本；回读时用它判断「被确认」还是「已回滚」。 */
  rev: string | null;
  /** 服务端给出的确认期（秒）；旧 Agent 不返回时为 null。 */
  expiresInSeconds: number | null;
}

/** fw.apply 结果：token + rev + 服务端确认期（khc_host.fw_apply_verb 返回 expiresInSeconds）。 */
export function normalizeFirewallApply(data: unknown): HostOpsFirewallApplyResult | null {
  const token = normalizeFirewallToken(data);
  if (!token) return null;
  const record = asRecord(data);
  const expires = asNumber(record.expiresInSeconds);
  return {
    token,
    rev: asString(record.rev) || null,
    expiresInSeconds: expires !== null && expires > 0 ? expires : null,
  };
}

export function normalizeKillResult(data: unknown): string | null {
  const record = asRecord(data);
  return asString(record.result) || asString(record.status) || null;
}

export function normalizeKeys(data: unknown): HostOpsKey[] {
  const record = asRecord(data);
  const rawList = Array.isArray(data)
    ? data
    : Array.isArray(record.keys)
      ? record.keys
      : [];
  return rawList.flatMap((value) => {
    const key = asRecord(value);
    const fingerprint =
      asString(key.fingerprint) ||
      asString(key.fp) ||
      asString(key.sha256);
    if (!fingerprint) return [];
    const comment = asString(key.comment) || asString(key.label);
    const hubKey =
      asBoolean(key.hubKey) === true ||
      asBoolean(key.protected) === true ||
      comment.startsWith('khc-hub-');
    const managed = asBoolean(key.managed) ?? false;
    const removable = asBoolean(key.removable) ?? (managed && !hubKey);
    const restricted = asBoolean(key.restricted) === true || hubKey;
    return [
      {
        fingerprint,
        type: asString(key.type) || asString(key.algorithm) || '—',
        comment,
        managed,
        removable,
        hubKey,
        restricted,
      },
    ];
  });
}

function normalizeSshUsers(value: unknown): HostOpsSshUser[] {
  if (!Array.isArray(value)) return [];
  return value.flatMap((item) => {
    const rec = asRecord(item);
    const user = asString(rec.user);
    if (!user) return [];
    return [
      {
        user,
        uid: asNumber(rec.uid) ?? 0,
        home: asString(rec.home),
        role: rec.role === 'channel' ? ('channel' as const) : ('login' as const),
      },
    ];
  });
}

function normalizeSshdStatus(value: unknown): HostOpsSshdStatus | null {
  const raw = asRecord(value);
  const pwdAuth = asBoolean(raw.passwordAuthentication);
  if (pwdAuth === null) return null;
  const rawPorts = Array.isArray(raw.ports)
    ? raw.ports
        .map((item) => asNumber(item))
        .filter((n): n is number => n !== null && n >= 1 && n <= 65535)
    : [];
  const port = asNumber(raw.port) ?? rawPorts[0] ?? 22;
  const ports = rawPorts.length > 0 ? rawPorts : [port];
  return {
    port: Math.floor(port),
    ports: ports.map((p) => Math.floor(p)),
    pubkeyAuthentication: asBoolean(raw.pubkeyAuthentication) ?? true,
    passwordAuthentication: pwdAuth,
    permitRootLogin: asString(raw.permitRootLogin) || 'unknown',
    managed: asBoolean(raw.managed) === true,
  };
}

export function normalizeKeysList(data: unknown): HostOpsKeysList {
  const record = asRecord(data);
  const keys = normalizeKeys(data);
  const loginKeyCount =
    asNumber(record.loginKeyCount) ?? keys.filter((k) => !k.hubKey && !k.restricted).length;
  return {
    user: asString(record.user) || null,
    path: asString(record.path) || null,
    keys,
    loginKeyCount,
    defaultLoginUser: asString(record.defaultLoginUser) || null,
    users: normalizeSshUsers(record.users),
    sshd: normalizeSshdStatus(record.sshd),
  };
}

/* ------------------------------------------------------------------ svc / cron */

export interface HostOpsService {
  unit: string;
  load: string;
  active: string;
  sub: string;
  description: string;
  /** 面板安装应用（systemd --user）为 `'user'`，系统服务省略或为 `'system'` */
  scope?: 'system' | 'user';
  /** 用户级服务所属的托管应用账号（如 `khc-app-<app>`） */
  user?: string | null;
}

export interface HostOpsSlimService {
  id: string;
  unit: string;
  units: string[];
  active: string;
  sub: string;
  enabled: string;
  running: boolean;
  memoryBytes: number | null;
  description: string;
  blocked: boolean;
  blockedReason: string | null;
  canLogs: boolean;
}

export interface HostOpsSvcLogs {
  unit: string;
  lines: string[];
}

export interface HostOpsCronEntry {
  name: string;
  file: string;
  enabled: boolean;
  lines: string[];
}

export interface HostOpsCronList {
  dir: string;
  available: boolean;
  managed: HostOpsCronEntry[];
  unmanaged: string[];
  writable: boolean;
}

const SERVICE_UNIT_RE = /^[A-Za-z0-9_.@:\\-]{1,64}\.service$/;
const CRON_NAME_RE = /^[A-Za-z0-9_-]{1,32}$/;

export function normalizeServices(data: unknown): HostOpsService[] {
  const record = asRecord(data);
  const rawList = Array.isArray(record.services) ? record.services : [];
  return rawList.flatMap((value) => {
    const item = asRecord(value);
    const unit = asString(item.unit);
    if (!unit) return [];
    const scope = item.scope === 'user' ? 'user' : item.scope === 'system' ? 'system' : undefined;
    const user = typeof item.user === 'string' && item.user ? item.user : undefined;
    return [
      {
        unit,
        load: asString(item.load) || '—',
        active: asString(item.active) || '—',
        sub: asString(item.sub) || '—',
        description: asString(item.description) || '',
        ...(scope ? { scope } : {}),
        ...(user ? { user } : {}),
      },
    ];
  });
}

/** `svc.catalog` 的分组：面板安装的、常见服务、目录外的失败单元（ADR-0027）。 */
export type HostOpsServiceGroup = 'ours' | 'common' | 'other';

export interface HostOpsServicePort {
  proto: 'tcp' | 'udp';
  port: number;
  scope: HostOpsListeningScope;
}

export interface HostOpsCatalogService {
  unit: string;
  group: HostOpsServiceGroup;
  description: string;
  active: string;
  sub: string;
  enabled: string;
  memoryBytes: number | null;
  ports: HostOpsServicePort[];
  pids: number[];
  canStart: boolean;
  canStop: boolean;
  canRestart: boolean;
  canLogs: boolean;
  stopBlockedReason: string | null;
  scope?: 'user';
  user?: string;
}

export function normalizeCatalog(data: unknown): HostOpsCatalogService[] {
  const record = asRecord(data);
  const rawList = Array.isArray(record.services) ? record.services : [];
  return rawList.flatMap((value): HostOpsCatalogService[] => {
    const item = asRecord(value);
    const unit = asString(item.unit);
    if (!unit) return [];
    const group = item.group === 'ours' || item.group === 'common' ? item.group : 'other';
    const ports = (Array.isArray(item.ports) ? item.ports : []).flatMap((raw): HostOpsServicePort[] => {
      const entry = asRecord(raw);
      const port = asNumber(entry.port);
      if (port === null) return [];
      const scope = entry.scope === 'all' || entry.scope === 'specific' ? entry.scope : 'loopback';
      return [{ proto: entry.proto === 'udp' ? 'udp' : 'tcp', port, scope }];
    });
    const user = asString(item.user);
    return [
      {
        unit,
        group,
        description: asString(item.description),
        active: asString(item.active) || 'inactive',
        sub: asString(item.sub),
        enabled: asString(item.enabled),
        memoryBytes: asNumber(item.memoryBytes),
        ports,
        pids: (Array.isArray(item.pids) ? item.pids : []).flatMap((pid) => asNumber(pid) ?? []),
        canStart: asBoolean(item.canStart) === true,
        canStop: asBoolean(item.canStop) === true,
        canRestart: asBoolean(item.canRestart) === true,
        canLogs: asBoolean(item.canLogs) === true,
        stopBlockedReason: asString(item.stopBlockedReason) || null,
        ...(user ? { user, scope: 'user' as const } : {}),
      },
    ];
  });
}

/**
 * 旧 Agent / 旧运维脚本不认识 `svc.catalog`：界面回落到 `svc.list`。
 * 适配器对未知动词回 E_BAD_REQUEST「不支持的动词」，Peer 脚本过旧回 E_SCRIPT_OLD。
 */
export function isCatalogUnsupported(error: HostOpsError | null): boolean {
  if (!error) return false;
  if (error.code === 'E_UNKNOWN_VERB' || error.code === 'E_SCRIPT_OLD') return true;
  return error.code === 'E_BAD_REQUEST' && error.message.includes('不支持的动词');
}

/** `pkg.status`：面板可升级的软件（ADR-0028）。能不能升级、升到哪一版都以节点返回为准。 */
export interface HostOpsPackageStatus {
  unit: string;
  package: string;
  supported: boolean;
  reason: string | null;
  installed: string;
  candidate: string;
  upgradable: boolean;
  hasRepo: boolean;
  canAddRepo: boolean;
  delayed: boolean;
  checkWarning: string | null;
  lastUpgrade: {
    at: number;
    from: string;
    to: string;
    state: 'pending' | 'ok' | 'restored' | 'failed' | 'install-failed';
  } | null;
}

/** 只决定要不要问节点版本信息；是否支持由 `pkg.status` 回答。 */
export function isUpgradableUnit(unit: string): boolean {
  return unit === 'caddy.service' || /^cloudflared(@[A-Za-z0-9_.-]+)?\.service$/.test(unit);
}

export function normalizePackageStatus(data: unknown): HostOpsPackageStatus {
  const record = asRecord(data);
  const last = asRecord(record.lastUpgrade);
  const state = last.state;
  return {
    unit: asString(record.unit),
    package: asString(record.package),
    supported: asBoolean(record.supported) === true,
    reason: asString(record.reason) || null,
    installed: asString(record.installed),
    candidate: asString(record.candidate),
    upgradable: asBoolean(record.upgradable) === true,
    hasRepo: asBoolean(record.hasRepo) === true,
    canAddRepo: asBoolean(record.canAddRepo) === true,
    delayed: asBoolean(record.delayed) === true,
    checkWarning: asString(record.checkWarning) || null,
    lastUpgrade:
      state === 'pending' ||
      state === 'ok' ||
      state === 'restored' ||
      state === 'failed' ||
      state === 'install-failed'
        ? {
            at: asNumber(last.at) ?? 0,
            from: asString(last.from),
            to: asString(last.to),
            state,
          }
        : null,
  };
}

/** `vendor.list`：本机检测到的云厂商组件（ADR-0029）。 */
export interface HostOpsVendorComponent {
  id: string;
  running: boolean;
  units: { unit: string; active: string; enabled: string }[];
  processes: string[];
  canDisable: boolean;
  canEnable: boolean;
  uninstallMethod: 'snap' | 'apt' | 'script' | null;
  uninstallTargets: string[];
  uninstallBlockedReason: string | null;
}

export function normalizeVendorComponents(data: unknown): HostOpsVendorComponent[] {
  const record = asRecord(data);
  const rawList = Array.isArray(record.components) ? record.components : [];
  const strings = (value: unknown) =>
    (Array.isArray(value) ? value : []).map((item) => asString(item)).filter(Boolean);
  return rawList.flatMap((value): HostOpsVendorComponent[] => {
    const item = asRecord(value);
    const id = asString(item.id);
    if (!id) return [];
    const method = item.uninstallMethod;
    return [
      {
        id,
        running: asBoolean(item.running) === true,
        units: (Array.isArray(item.units) ? item.units : []).flatMap((raw) => {
          const entry = asRecord(raw);
          const unit = asString(entry.unit);
          return unit
            ? [{ unit, active: asString(entry.active), enabled: asString(entry.enabled) }]
            : [];
        }),
        processes: strings(item.processes),
        canDisable: asBoolean(item.canDisable) === true,
        canEnable: asBoolean(item.canEnable) === true,
        uninstallMethod: method === 'snap' || method === 'apt' || method === 'script' ? method : null,
        uninstallTargets: strings(item.uninstallTargets),
        uninstallBlockedReason: asString(item.uninstallBlockedReason) || null,
      },
    ];
  });
}

export function normalizeSlimServices(data: unknown): HostOpsSlimService[] {
  const record = asRecord(data);
  const rawList = Array.isArray(record.services) ? record.services : [];
  return rawList.flatMap((value) => {
    const item = asRecord(value);
    const id = asString(item.id);
    const unit = asString(item.unit);
    if (!id || !unit) return [];
    const units = Array.isArray(item.units)
      ? item.units.map((u) => asString(u)).filter(Boolean)
      : [unit];
    return [
      {
        id,
        unit,
        units: units.length > 0 ? units : [unit],
        active: asString(item.active) || 'inactive',
        sub: asString(item.sub) || 'dead',
        enabled: asString(item.enabled) || 'disabled',
        running: asBoolean(item.running) === true,
        memoryBytes: asNumber(item.memoryBytes),
        description: asString(item.description) || '',
        blocked: asBoolean(item.blocked) === true,
        blockedReason: asString(item.blockedReason) || null,
        canLogs: asBoolean(item.canLogs) !== false && unit.endsWith('.service'),
      },
    ];
  });
}

export function normalizeSvcLogs(data: unknown): HostOpsSvcLogs {
  const record = asRecord(data);
  const rawLines = Array.isArray(record.lines) ? record.lines : [];
  return {
    unit: asString(record.unit) || '—',
    lines: rawLines.flatMap((line) => (typeof line === 'string' ? [line] : [])),
  };
}

/** logs.errors：一条脱敏后的错误日志或内核 OOM 记录。 */
export interface HostOpsLogEntry {
  id: string;
  time: number | null;
  priority: string;
  level: string;
  message: string;
  oom: boolean;
}

export interface HostOpsLogErrors {
  windowHours: number;
  count: number;
  oomCount: number;
  /** OOM 记录与错误日志合并成一张表，按时间倒序。 */
  entries: HostOpsLogEntry[];
}

function normalizeLogEntryList(raw: unknown, oom: boolean, prefix: string): HostOpsLogEntry[] {
  return (Array.isArray(raw) ? raw : []).flatMap((value, index) => {
    const item = asRecord(value);
    const message = asString(item.message);
    if (!message) return [];
    return [
      {
        id: `${prefix}-${index}`,
        time: asNumber(item.time),
        priority: asString(item.priority),
        level: asString(item.level),
        message,
        oom,
      },
    ];
  });
}

export function normalizeLogErrors(data: unknown): HostOpsLogErrors {
  const record = asRecord(data);
  const errors = normalizeLogEntryList(record.entries, false, 'err');
  const oom = normalizeLogEntryList(record.oom, true, 'oom');
  return {
    windowHours: asNumber(record.windowHours) ?? 24,
    count: errors.length,
    oomCount: oom.length,
    entries: [...oom, ...errors].sort((a, b) => (b.time ?? 0) - (a.time ?? 0)),
  };
}

export function normalizeCronList(data: unknown): HostOpsCronList {
  const record = asRecord(data);
  const managed = Array.isArray(record.managed)
    ? record.managed.flatMap((value) => {
        const item = asRecord(value);
        const name = asString(item.name);
        if (!name) return [];
        const rawLines = Array.isArray(item.lines) ? item.lines : [];
        return [
          {
            name,
            file: asString(item.file) || `khc-${name}`,
            enabled: asBoolean(item.enabled) ?? true,
            lines: rawLines.flatMap((line) => (typeof line === 'string' ? [line] : [])),
          },
        ];
      })
    : [];
  const unmanaged = Array.isArray(record.unmanaged)
    ? record.unmanaged.flatMap((name) => (typeof name === 'string' ? [name] : []))
    : [];
  return {
    dir: asString(record.dir) || '/etc/cron.d',
    available: asBoolean(record.available) ?? managed.length > 0,
    managed,
    unmanaged,
    writable: asBoolean(record.writable) ?? false,
  };
}

/** 与 khc-host 侧相同的护栏：仅 *.service。返回错误 key（invalid/protected）或 null。 */
export function validateServiceUnit(unit: string): 'invalid' | 'protected' | null {
  if (!SERVICE_UNIT_RE.test(unit)) return 'invalid';
  if (unit.startsWith('systemd-')) return 'protected';
  if (unit === 'ssh.service' || unit === 'sshd.service' || unit === 'dbus.service') {
    return 'protected';
  }
  return null;
}

export function validateCronName(name: string): 'invalid' | null {
  if (!CRON_NAME_RE.test(name)) return 'invalid';
  return null;
}

export function normalizeOnboard(data: unknown): HostOpsOnboard | null {
  const record = asRecord(data);
  const installCommand =
    asString(record.installCommand) || asString(record.install);
  if (!installCommand) return null;
  const installScript = asString(record.installScript);
  const uninstallScript = asString(record.uninstallScript);
  return {
    installCommand,
    uninstallCommand:
      asString(record.uninstallCommand) || asString(record.uninstall),
    ...(installScript ? { installScript } : {}),
    ...(uninstallScript ? { uninstallScript } : {}),
    publicKey: asString(record.publicKey),
    fingerprint: asString(record.fingerprint),
    hubWgIp: asString(record.hubWgIp),
    scriptVersion: asString(record.scriptVersion) || asString(record.version),
  };
}

export function normalizeProbe(data: unknown): HostOpsProbe | null {
  const record = asRecord(data);
  const verified =
    typeof record.verified === 'boolean' ? record.verified : undefined;
  const rawVerifyErr = asRecord(record.verifyError);
  const verifyError =
    verified === false && asString(rawVerifyErr.code)
      ? {
          code: asString(rawVerifyErr.code),
          message: asString(rawVerifyErr.message) || asString(rawVerifyErr.code),
          details: null,
        }
      : null;
  const scriptVersion = asString(record.scriptVersion) || null;
  // probe 返回 keys[]（每个类型一个）；优先 ed25519，否则取第一把。
  const keys = Array.isArray(record.keys)
    ? record.keys.flatMap((item) => {
        const key = asRecord(item);
        const publicKey = asString(key.key) || asString(key.publicKey);
        const fingerprint = asString(key.fingerprint);
        if (!publicKey || !fingerprint) return [];
        return [
          {
            hostKey: publicKey,
            fingerprint,
            algorithm: asString(key.type) || asString(key.algorithm),
          },
        ];
      })
    : [];
  if (keys.length > 0) {
    const picked = keys.find((key) => key.algorithm.includes('ed25519')) ?? keys[0];
    if (!picked) return null;
    return {
      ...picked,
      ...(verified !== undefined ? { verified, verifyError, scriptVersion } : {}),
    };
  }
  const fingerprint =
    asString(record.fingerprint) || asString(record.hostKeyFingerprint);
  const hostKey = asString(record.hostKey) || asString(record.publicKey);
  if (!fingerprint && !hostKey) return null;
  return {
    hostKey,
    fingerprint,
    algorithm: asString(record.algorithm) || asString(record.type),
    ...(verified !== undefined ? { verified, verifyError, scriptVersion } : {}),
  };
}

export function normalizeHubKey(data: unknown): HostOpsHubKey | null {
  const record = asRecord(data);
  const publicKey = asString(record.publicKey) || asString(record.key);
  if (!publicKey) return null;
  return { publicKey, fingerprint: asString(record.fingerprint) };
}

/* ------------------------------------------------------------------ cleanup */

export interface HostOpsCleanupRemaining {
  item: string;
  reason: string;
}

export interface HostOpsCleanupResult {
  cleaned: string[];
  remaining: HostOpsCleanupRemaining[];
  note: string | null;
}

export interface KhcHostScriptSignatureEnvelope {
  payload: {
    kind: string;
    sha256: string;
    version: string;
  };
  signature: string;
}

export interface HostOpsScriptUpgradeResult {
  fromVersion: string | null;
  toVersion: string | null;
  sha256: string | null;
  alreadyLatest: boolean;
}

/**
 * 读取随面板静态资产发布的 Peer 运维脚本离线 Ed25519 签名。
 * 缺省（本地开发未注入或版本未入包）返回 null，由前端回退手动更新命令引导。
 */
export async function fetchKhcHostSignature(
  expectedVersion: string,
): Promise<KhcHostScriptSignatureEnvelope | null> {
  const version = expectedVersion.trim();
  if (!version) return null;
  let response: Response;
  try {
    response = await fetch(
      `/agent/khc-host-signatures.json?v=${encodeURIComponent(version)}`,
      { cache: 'no-store', headers: { accept: 'application/json' } },
    );
  } catch {
    return null;
  }
  if (!response.ok) return null;
  let parsed: unknown;
  try {
    parsed = await response.json();
  } catch {
    return null;
  }
  const bundle = asRecord(parsed);
  const signatures = asRecord(bundle.signatures);
  const entry = asRecord(signatures[version]);
  const payload = asRecord(entry.payload);
  const signature = asString(entry.signature);
  if (
    asString(payload.kind) !== 'khc-host-script-v1' ||
    !asString(payload.sha256) ||
    asString(payload.version) !== version ||
    !signature
  ) {
    return null;
  }
  return {
    payload: {
      kind: asString(payload.kind),
      sha256: asString(payload.sha256),
      version: asString(payload.version),
    },
    signature,
  };
}

/**
 * 解析并核对面板托管的静态 `/agent/khc-host-<ver>` 脚本地址与 sha256：
 * 本地 dev 未生成静态资产或遇到 SPA fallback（text/html）时返回 null（fail-open 回退内联脚本）。
 */
export async function resolvePublishedKhcHostAsset(
  expectedVersion?: string | null,
): Promise<{ scriptUrl: string; scriptSha256: string } | null> {
  if (typeof window === 'undefined' || !window.location?.origin) return null;
  let sigRes: Response;
  try {
    sigRes = await fetch('/agent/khc-host-signatures.json', {
      cache: 'no-store',
      headers: { accept: 'application/json' },
    });
  } catch {
    return null;
  }
  if (!sigRes.ok) return null;
  const sigType = sigRes.headers.get('content-type') ?? '';
  if (sigType.includes('text/html')) return null;

  let bundleParsed: unknown;
  try {
    bundleParsed = await sigRes.json();
  } catch {
    return null;
  }
  const signatures = asRecord(asRecord(bundleParsed).signatures);
  const versions = Object.keys(signatures);
  if (versions.length === 0) return null;
  const preferred = expectedVersion?.trim();
  const targetVer =
    preferred && preferred in signatures
      ? preferred
      : versions.sort((a, b) => compareVersions(b, a))[0]!;
  const entry = asRecord(signatures[targetVer]);
  const payload = asRecord(entry.payload);
  const sha = asString(payload.sha256).trim().toLowerCase();
  if (
    asString(payload.kind) !== 'khc-host-script-v1' ||
    asString(payload.version) !== targetVer ||
    !/^[0-9a-f]{64}$/.test(sha)
  ) {
    return null;
  }

  const assetPath = `/agent/khc-host-${encodeURIComponent(targetVer)}`;
  try {
    const headRes = await fetch(assetPath, { method: 'HEAD', cache: 'no-store' });
    const headType = headRes.headers.get('content-type') ?? '';
    if (!headRes.ok || headType.includes('text/html')) return null;
  } catch {
    return null;
  }

  return {
    scriptUrl: `${window.location.origin}${assetPath}`,
    scriptSha256: sha,
  };
}

/** 经 Hub 发起 Peer 运维脚本签名自升级（Peer 本机独立验签并七重护栏自检替换）。 */
export async function upgradePeerScript(
  hubId: string,
  peerId: string,
  expectedVersion: string,
): Promise<HostOpsResult<HostOpsScriptUpgradeResult>> {
  const signatureEnvelope = await fetchKhcHostSignature(expectedVersion);
  if (!signatureEnvelope) {
    return taskErrorResult<HostOpsScriptUpgradeResult>(
      'E_SIGNATURE_MISSING',
      `未找到脚本 ${expectedVersion} 的发布签名，请刷新页面或改用手动更新命令`,
    );
  }
  return callHostOps<HostOpsScriptUpgradeResult>(hubId, peerId, 'self.upgrade', {
    signatureEnvelope,
  });
}

/** cleanup 动词结果规范化：缺失字段按空清单处理（保持可展示）。 */
export function normalizeCleanup(data: unknown): HostOpsCleanupResult {
  const record = asRecord(data);
  const remaining = Array.isArray(record.remaining)
    ? record.remaining.flatMap((value) => {
        const item = asRecord(value);
        const name = asString(item.item);
        if (!name) return [];
        return [{ item: name, reason: asString(item.reason) || '原因未说明' }];
      })
    : [];
  const cleaned = Array.isArray(record.cleaned)
    ? record.cleaned.flatMap((value) => (typeof value === 'string' ? [value] : []))
    : [];
  return {
    cleaned,
    remaining,
    note: asString(record.note) || null,
  };
}

/**
 * 删除节点/Peer 前的本机残留清理（走查 #4）。返回 null 表示清理完成且无残留；
 * 有残留时返回拼接好的错误消息（含清单），调用方以此阻止删除并提示。
 * 清理调用本身失败（不可达/未 onboard）抛 Error，消息来自结构化错误。
 */
export async function cleanupForDelete(
  hubId: string,
  target: string,
): Promise<string | null> {
  const result = await callHostOps<unknown>(hubId, target, 'cleanup');
  if (!result.ok || !result.data) {
    throw new Error(result.error?.message || '残留清理调用失败');
  }
  const cleanup = normalizeCleanup(result.data);
  if (cleanup.remaining.length === 0) return null;
  return cleanup.remaining.map((item) => `${item.item}：${item.reason}`).join('；');
}

/* --------------------------------------------------- /state 缓存状态读取 */

/** 从 /state 的 host-ops adapter status 读取某 target 的缓存状态（无数据则 null）。 */
export function cachedHostOpsStatus(
  state: AgentState | null | undefined,
  target: string,
): HostOpsCachedPeerStatus | null {
  const adapter = state?.adapters?.find((item) => item.name === HOST_OPS_APP);
  if (!adapter) return null;
  const status = asRecord(adapter.status);
  const peers = asRecord(status.peers);
  const statuses = asRecord(status.statuses);
  let entry: unknown = peers[target] ?? statuses[target];
  if (
    entry === undefined &&
    (asString(status.target) === target || asString(status.peerId) === target)
  ) {
    entry = status;
  }
  const record = entry === undefined || entry === null ? null : asRecord(entry);
  if (!record) {
    if (target === HOST_OPS_TARGET_SELF) {
      const normalized = normalizeStatus(status);
      if (!normalized.ops) return null;
      return { status: normalized, version: normalized.version, fetchedAt: null };
    }
    return null;
  }
  const statusData = normalizeStatus(record.ops !== undefined ? record : record.status ?? record);
  const version = asString(record.version) || statusData.version;
  const collected = asNumber(record.collectedAt) ?? statusData.collectedAt;
  return {
    status: statusData.ops ? statusData : null,
    version: version || null,
    fetchedAt:
      collected === null
        ? null
        : collected > 10_000_000_000
          ? Math.floor(collected / 1000)
          : collected * 1000,
  };
}

export interface HostOpsTuneSwap {
  active: boolean;
  managed: boolean;
  external: boolean;
  totalBytes: number;
  usedBytes: number;
  percent: number;
  memTotalBytes: number | null;
  rootFreeBytes: number | null;
  swappiness: number | null;
  sources: string[];
}

export interface HostOpsTuneBbr {
  supported: boolean;
  enabled: boolean;
  congestionControl: string | null;
  qdisc: string | null;
}

export interface HostOpsTuneJournal {
  available: boolean;
  usedBytes: number | null;
  maxUse: string | null;
  managed: boolean;
}

export interface HostOpsTuneApt {
  available: boolean;
  cacheBytes: number;
}

export interface HostOpsTuneStatus {
  swap: HostOpsTuneSwap;
  bbr: HostOpsTuneBbr;
  journal: HostOpsTuneJournal;
  apt: HostOpsTuneApt;
}

export function normalizeTuneStatus(data: unknown): HostOpsTuneStatus {
  const root = asRecord(data);
  const swapRec = asRecord(root.swap);
  const bbrRec = asRecord(root.bbr);
  const journalRec = asRecord(root.journal);
  const aptRec = asRecord(root.apt);

  const sources = Array.isArray(swapRec.sources)
    ? swapRec.sources.map((item) => asString(item)).filter(Boolean)
    : [];

  return {
    swap: {
      active: asBoolean(swapRec.active) === true,
      managed: asBoolean(swapRec.managed) === true,
      external: asBoolean(swapRec.external) === true,
      totalBytes: asNumber(swapRec.totalBytes) ?? 0,
      usedBytes: asNumber(swapRec.usedBytes) ?? 0,
      percent: asNumber(swapRec.percent) ?? 0,
      memTotalBytes: asNumber(swapRec.memTotalBytes),
      rootFreeBytes: asNumber(swapRec.rootFreeBytes),
      swappiness: asNumber(swapRec.swappiness),
      sources,
    },
    bbr: {
      supported: asBoolean(bbrRec.supported) === true,
      enabled: asBoolean(bbrRec.enabled) === true,
      congestionControl: asString(bbrRec.congestionControl) || null,
      qdisc: asString(bbrRec.qdisc) || null,
    },
    journal: {
      available: asBoolean(journalRec.available) === true,
      usedBytes: asNumber(journalRec.usedBytes),
      maxUse: asString(journalRec.maxUse) || null,
      managed: asBoolean(journalRec.managed) === true,
    },
    apt: {
      available: asBoolean(aptRec.available) === true,
      cacheBytes: asNumber(aptRec.cacheBytes) ?? 0,
    },
  };
}

export type HostOpsListeningScope = 'all' | 'specific' | 'loopback';

export interface HostOpsListeningItem {
  proto: 'tcp' | 'udp';
  port: number;
  address: string;
  addresses: string[];
  scope: HostOpsListeningScope;
  pid: number | null;
  process: string;
  user: string;
  cmdline: string;
  systemNoise: boolean;
}

export interface HostOpsListeningResult {
  total: number;
  businessCount: number;
  hiddenNoiseCount: number;
  items: HostOpsListeningItem[];
}

export function normalizeListening(data: unknown): HostOpsListeningResult {
  const root = asRecord(data);
  const rawItems = Array.isArray(root.items) ? root.items : [];
  const items: HostOpsListeningItem[] = [];
  for (const raw of rawItems) {
    const rec = asRecord(raw);
    const port = asNumber(rec.port);
    if (port === null || !Number.isInteger(port) || port < 1 || port > 65535) continue;
    const rawProto = asString(rec.proto).toLowerCase();
    const proto: 'tcp' | 'udp' = rawProto.startsWith('udp') ? 'udp' : 'tcp';
    const rawScope = asString(rec.scope).toLowerCase();
    const scope: HostOpsListeningScope =
      rawScope === 'all' || rawScope === 'specific' || rawScope === 'loopback'
        ? rawScope
        : 'specific';
    const addresses = Array.isArray(rec.addresses)
      ? rec.addresses.map((v) => asString(v)).filter(Boolean)
      : [];
    const address = asString(rec.address) || addresses[0] || '*';
    const pidNum = asNumber(rec.pid);
    items.push({
      proto,
      port,
      address,
      addresses: addresses.length > 0 ? addresses : [address],
      scope,
      pid: pidNum !== null && Number.isInteger(pidNum) && pidNum > 0 ? pidNum : null,
      process: asString(rec.process),
      user: asString(rec.user),
      cmdline: asString(rec.cmdline),
      systemNoise: asBoolean(rec.systemNoise) === true,
    });
  }
  const businessCount = items.filter((item) => !item.systemNoise).length;
  const total = asNumber(root.total) ?? items.length;
  const hiddenNoiseCount =
    asNumber(root.hiddenNoiseCount) ?? Math.max(0, items.length - businessCount);
  return { total, businessCount, hiddenNoiseCount, items };
}

/* ------------------------------------------------------------------ 工具 */

export function peerHostAddress(allowedIps: readonly string[]): string {
  const candidates = allowedIps
    .map((item) => item.trim())
    .map((item) => ({ raw: item, address: item.split('/')[0] ?? '' }))
    .filter((item) => item.address && /^[0-9a-fA-F:.]+$/.test(item.address));
  const exact = candidates.find((item) => item.raw.endsWith('/32') || item.raw.endsWith('/128'));
  return (exact ?? candidates[0])?.address ?? '';
}

/** 语义化版本比较：a<b 返回负数。 */
export function compareVersions(a: string, b: string): number {
  const left = a.split(/[^0-9]+/).filter(Boolean).map(Number);
  const right = b.split(/[^0-9]+/).filter(Boolean).map(Number);
  const length = Math.max(left.length, right.length);
  for (let index = 0; index < length; index += 1) {
    const diff = (left[index] ?? 0) - (right[index] ?? 0);
    if (diff !== 0) return diff;
  }
  return 0;
}
