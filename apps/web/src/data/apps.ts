/** 应用配置 / 任务 API 封装。 */
import {
  agentEnvelopeSchema,
  appConfigResponseSchema,
  revisionListResponseSchema,
  rollbackResponseSchema,
  taskResponseSchema,
  type AgentEnvelope,
  type AppConfig,
  type Revision,
  type RollbackResponse,
  type TaskResponse,
} from '@khc/contracts';
import { ApiError, apiRequest } from './client';

/**
 * 旧版 Agent 的原始错误 → 可操作提示。
 * 例如直接暴露「未知动作: caddy_import_scan」「recipe 清单不存在或不是 JSON 对象」，
 * 用户看不出这是「Agent 太旧」，这里统一转成升级引导。
 */
export { friendlyAgentError } from '../i18n/errors';

export async function fetchAppConfig(hubId: string, app: string): Promise<AppConfig | null> {
  try {
    const body = await apiRequest(
      `/api/v1/nodes/${encodeURIComponent(hubId)}/apps/${encodeURIComponent(app)}`,
    );
    return appConfigResponseSchema.parse(body).app;
  } catch (error) {
    if (error instanceof ApiError && error.status === 404) return null;
    throw error;
  }
}

export async function saveAppConfig(
  hubId: string,
  app: string,
  config: Record<string, unknown>,
  note?: string,
  options?: { baseRev?: number },
): Promise<AppConfig> {
  const payload: Record<string, unknown> = { config };
  if (note !== undefined) payload.note = note;
  if (options?.baseRev !== undefined) payload.baseRev = options.baseRev;
  const body = await apiRequest(
    `/api/v1/nodes/${encodeURIComponent(hubId)}/apps/${encodeURIComponent(app)}`,
    {
      method: 'PUT',
      body: JSON.stringify(payload),
    },
  );
  return appConfigResponseSchema.parse(body).app;
}

export async function runAppAction(
  hubId: string,
  app: string,
  action: string,
  params: Record<string, unknown> = {},
  options: { idempotencyKey?: string } = {},
): Promise<AgentEnvelope> {
  const body: Record<string, unknown> = { params };
  if (options.idempotencyKey) body.idempotencyKey = options.idempotencyKey;
  const response = await apiRequest(
    `/api/v1/nodes/${encodeURIComponent(hubId)}/apps/${encodeURIComponent(app)}/${action}`,
    { method: 'POST', body: JSON.stringify(body) },
  );
  return agentEnvelopeSchema.parse(response);
}

export async function fetchTask(hubId: string, taskId: string): Promise<TaskResponse> {
  const body = await apiRequest(
    `/api/v1/nodes/${encodeURIComponent(hubId)}/tasks/${encodeURIComponent(taskId)}`,
  );
  return taskResponseSchema.parse(body);
}

/** 轮询节点任务时遇到可恢复的网络/控制面短暂波动（5xx / 408 / 429 / 冷却 / fetch 网络错），可继续重试。 */
export function isTransientTaskPollError(error: unknown): boolean {
  if (error instanceof ApiError) {
    return (
      error.status >= 500 ||
      error.status === 408 ||
      error.status === 429 ||
      error.code === 'hub_unreachable' ||
      error.code === 'timeout'
    );
  }
  return error instanceof TypeError;
}

/** 任务轮询退避时长（连续失败后指数退避，并随 pollIntervalMs 缩放上限以保持测试高速）。 */
export function taskPollBackoffMs(pollIntervalMs: number, consecutiveErrors: number): number {
  if (consecutiveErrors <= 0) return pollIntervalMs;
  const cap = Math.max(pollIntervalMs, Math.min(6_000, pollIntervalMs * 8));
  return Math.min(pollIntervalMs * 2 ** Math.min(consecutiveErrors - 1, 3), cap);
}

function makeAbortError(message = '轮询已取消'): Error {
  const error = new Error(message);
  error.name = 'AbortError';
  return error;
}

function sleepSignal(ms: number, signal?: AbortSignal): Promise<void> {
  return new Promise((resolve, reject) => {
    if (signal?.aborted) {
      reject(makeAbortError());
      return;
    }
    const timer = setTimeout(() => {
      signal?.removeEventListener('abort', onAbort);
      resolve();
    }, Math.max(0, ms));
    const onAbort = () => {
      clearTimeout(timer);
      signal?.removeEventListener('abort', onAbort);
      reject(makeAbortError());
    };
    signal?.addEventListener('abort', onAbort, { once: true });
  });
}

export interface PollNodeTaskOptions {
  initialDelayMs?: number;
  pollIntervalMs?: number;
  maxIntervalMs?: number;
  timeoutMs?: number;
  maxPolls?: number;
  backoffMode?: 'transient-error' | 'exponential';
  signal?: AbortSignal;
  isCancelled?: () => boolean;
  onUpdate?: (task: TaskResponse) => void;
  onTransientError?: (error: unknown, consecutiveErrors: number) => void;
}

export interface PollNodeTaskResult {
  task: TaskResponse | null;
  timedOut: boolean;
  cancelled: boolean;
}

/** 统一节点异步任务轮询：支持退避/超时/取消/短暂故障容忍。 */
export async function pollNodeTask(
  hubId: string,
  taskId: string,
  options: PollNodeTaskOptions = {},
): Promise<PollNodeTaskResult> {
  const pollIntervalMs = options.pollIntervalMs ?? 1_000;
  const maxIntervalMs = options.maxIntervalMs ?? 8_000;
  const backoffMode = options.backoffMode ?? 'transient-error';
  const deadline = options.timeoutMs !== undefined ? Date.now() + options.timeoutMs : undefined;
  let delay = pollIntervalMs;
  let current: TaskResponse | null = null;
  let consecutiveErrors = 0;
  let lastError: unknown = null;

  for (let attempt = 0; ; attempt += 1) {
    if (options.signal?.aborted) throw makeAbortError('任务轮询已取消');
    if (options.isCancelled?.()) return { task: current, timedOut: false, cancelled: true };

    if (attempt === 0 && options.initialDelayMs && options.initialDelayMs > 0) {
      const remaining = deadline !== undefined ? deadline - Date.now() : options.initialDelayMs;
      if (deadline !== undefined && remaining <= 0) {
        return { task: current, timedOut: true, cancelled: false };
      }
      await sleepSignal(Math.min(options.initialDelayMs, remaining), options.signal);
      if (options.isCancelled?.()) return { task: current, timedOut: false, cancelled: true };
    }
    if (attempt > 0) {
      const waitMs =
        backoffMode === 'exponential'
          ? delay
          : taskPollBackoffMs(pollIntervalMs, consecutiveErrors);
      const remaining = deadline !== undefined ? deadline - Date.now() : waitMs;
      if (deadline !== undefined && remaining <= 0) {
        return { task: current, timedOut: true, cancelled: false };
      }
      await sleepSignal(Math.min(waitMs, remaining), options.signal);
      if (options.isCancelled?.()) return { task: current, timedOut: false, cancelled: true };
      if (backoffMode === 'exponential') {
        delay = Math.min(delay * 2, maxIntervalMs);
      }
    }

    try {
      const next = await fetchTask(hubId, taskId);
      if (options.signal?.aborted) throw makeAbortError('任务轮询已取消');
      if (options.isCancelled?.()) return { task: next, timedOut: false, cancelled: true };
      consecutiveErrors = 0;
      lastError = null;
      current = next;
      options.onUpdate?.(next);
      if (next.task.state !== 'pending' && next.task.state !== 'running') {
        return { task: next, timedOut: false, cancelled: false };
      }
    } catch (error) {
      if (error instanceof Error && error.name === 'AbortError') throw error;
      if (options.isCancelled?.()) return { task: current, timedOut: false, cancelled: true };
      if (backoffMode !== 'transient-error' || !isTransientTaskPollError(error)) {
        throw error;
      }
      consecutiveErrors += 1;
      lastError = error;
      options.onTransientError?.(error, consecutiveErrors);
      if (deadline !== undefined && Date.now() >= deadline) {
        return { task: current, timedOut: true, cancelled: false };
      }
    }

    if (options.maxPolls !== undefined && attempt >= options.maxPolls) {
      if (current && (current.task.state === 'pending' || current.task.state === 'running')) {
        return { task: current, timedOut: true, cancelled: false };
      }
      if (lastError !== null) throw lastError;
      return { task: current, timedOut: false, cancelled: false };
    }
    if (deadline !== undefined && Date.now() >= deadline) {
      return { task: current, timedOut: true, cancelled: false };
    }
  }
}

/** 写后延迟补拉：避免 D1/Agent 状态收敛短暂滞后（默认补 2 次 × 700ms）。 */
export async function runPostApplyRefreshes(
  refresh: () => Promise<unknown>,
  opts: { repeats?: number; delayMs?: number } = {},
): Promise<void> {
  const repeats = opts.repeats ?? 2;
  const delayMs = opts.delayMs ?? 700;
  for (let i = 0; i < repeats; i += 1) {
    await sleepSignal(delayMs);
    await refresh();
  }
}

/** 受限次数/超时的收敛轮询（供 systemd 启动与模式切换确认复用）。 */
export async function pollUntil<T>(
  step: (attempt: number) => Promise<T>,
  done: (value: T) => boolean,
  opts: {
    intervalMs: number;
    maxAttempts?: number;
    maxIntervalMs?: number;
    timeoutMs?: number;
    signal?: AbortSignal;
    abortMessage?: string;
  },
): Promise<{ value: T; converged: boolean }> {
  const deadline = opts.timeoutMs !== undefined ? Date.now() + opts.timeoutMs : undefined;
  let delay = opts.intervalMs;
  for (let attempt = 0; ; attempt += 1) {
    if (opts.signal?.aborted) throw makeAbortError(opts.abortMessage);
    const value = await step(attempt);
    if (done(value)) return { value, converged: true };
    if (opts.maxAttempts !== undefined && attempt + 1 >= opts.maxAttempts) {
      return { value, converged: false };
    }
    const remaining = deadline !== undefined ? deadline - Date.now() : delay;
    if (deadline !== undefined && remaining <= 0) {
      return { value, converged: false };
    }
    await sleepSignal(Math.min(delay, remaining), opts.signal);
    if (opts.maxIntervalMs !== undefined) {
      delay = Math.min(delay * 2, opts.maxIntervalMs);
    }
  }
}

/** apply 响应里 hostFw 报告的人话消息（“已自动放行 …”回显，passthrough 字段）。 */
export function hostFwMessages(envelope: AgentEnvelope): string[] {
  const record = envelope as unknown as Record<string, unknown>;
  const hostFw = record?.hostFw as { messages?: unknown } | undefined;
  if (!Array.isArray(hostFw?.messages)) return [];
  return hostFw.messages.filter((message): message is string => typeof message === 'string');
}

export async function fetchRevisions(hubId: string, app: string): Promise<Revision[]> {
  const body = await apiRequest(
    `/api/v1/nodes/${encodeURIComponent(hubId)}/apps/${encodeURIComponent(app)}/revisions`,
  );
  return revisionListResponseSchema.parse(body).revisions;
}

export async function rollbackApp(
  hubId: string,
  app: string,
  rev: number,
): Promise<RollbackResponse> {
  const body = await apiRequest(
    `/api/v1/nodes/${encodeURIComponent(hubId)}/apps/${encodeURIComponent(app)}/rollback/${rev}`,
    { method: 'POST', body: JSON.stringify({}) },
  );
  return rollbackResponseSchema.parse(body);
}
