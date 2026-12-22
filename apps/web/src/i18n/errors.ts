import { fmt, zh } from './zh';

/**
 * 错误文案统一出口（DS-05）：页面一律经由这里把 unknown 错误转成给人看的一句话。
 * - 契约解析失败（zod 的原始 JSON 串）→「服务端响应格式异常」，不把 `[{"expected":…` 甩给用户；
 * - Agent 版本过旧类错误 → 升级提示；
 * - 其余取 Error.message，空则用 fallback。
 */

/** Agent 侧「未知动作 / recipe 不存在」→ 升级提示；其余原样返回。空串返回 null。 */
export function friendlyAgentError(message: string | null | undefined): string | null {
  const raw = (message ?? '').trim();
  if (!raw) return null;
  const action =
    raw.match(/未知动作[:：]\s*([A-Za-z0-9_.-]+)/)?.[1] ??
    raw.match(/unknown action[:：\s]+([A-Za-z0-9_.-]+)/i)?.[1];
  if (action) return fmt(zh.agentUpgrade.action, { action });
  if (/recipe\s*清单不存在|清单不存在或不是\s*JSON|recipe.*not\s+found/i.test(raw)) {
    return zh.agentUpgrade.recipe;
  }
  return raw;
}

function looksLikeSchemaDump(message: string): boolean {
  const text = message.trim();
  return text.startsWith('[') && /"(expected|code|path)"\s*:/.test(text);
}

const NETWORK_ERROR_RE =
  /^(failed to fetch|networkerror\b|load failed|the internet connection appears to be offline|network request failed)/i;

export function toErrorText(error: unknown, fallback: string): string {
  if (error == null) return fallback;
  if (typeof error === 'string') return friendlyAgentError(error) ?? fallback;
  if (error instanceof Error) {
    if (error.name === 'ZodError' || looksLikeSchemaDump(error.message)) return zh.common.badResponse;
    const maybeCode = 'code' in error && typeof (error as { code?: unknown }).code === 'string'
      ? (error as { code: string; status?: unknown })
      : null;
    if (maybeCode?.code === 'network') return zh.errors.networkError;
    if (maybeCode?.code === 'upstream_unavailable') {
      const status = typeof maybeCode.status === 'number' ? maybeCode.status : 502;
      return error.message || fmt(zh.errors.upstreamUnavailable, { status: String(status) });
    }
    if (maybeCode?.code === 'acme_budget_exhausted') {
      return error.message || zh.errors.acmeBudgetExhausted;
    }
    if (maybeCode?.code === 'http_error' && typeof maybeCode.status === 'number' && maybeCode.status >= 500) {
      return fmt(zh.errors.upstreamUnavailable, { status: String(maybeCode.status) });
    }
    if (NETWORK_ERROR_RE.test(error.message.trim())) return zh.errors.networkError;
    return friendlyAgentError(error.message) ?? fallback;
  }
  return fallback;
}
