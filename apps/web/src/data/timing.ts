export const DEBUG_TIMING_HEADER = 'x-khc-debug-timing';
export const DEBUG_TIMING_STORAGE_KEY = 'khc:debug-timing';
export const MAX_TIMING_ENTRIES = 200;

export interface ParsedServerTimingMetric {
  dur: number | null;
  count: number | null;
  desc: string | null;
}

export type ParsedServerTiming = Record<string, ParsedServerTimingMetric>;

export interface ApiTimingEntry {
  method: string;
  path: string;
  status: number;
  ok: boolean;
  wallMs: number;
  serverTiming: ParsedServerTiming | null;
  at: string;
}

export interface ApiTimingRouteSummary {
  route: string;
  count: number;
  p50WallMs: number;
  maxWallMs: number;
  lastServerTiming: ParsedServerTiming | null;
}

export interface KhcTimingsApi {
  readonly entries: ApiTimingEntry[];
  enabled: () => boolean;
  enable: () => void;
  disable: () => void;
  clear: () => void;
  summary: () => ApiTimingRouteSummary[];
}

declare global {
  interface Window {
    __KHC_TIMINGS__?: KhcTimingsApi;
  }
}

const entries: ApiTimingEntry[] = [];

function splitTimingHeader(raw: string): string[] {
  const parts: string[] = [];
  let start = 0;
  let inQuotes = false;
  for (let i = 0; i < raw.length; i += 1) {
    const ch = raw[i];
    if (ch === '"' && raw[i - 1] !== '\\') {
      inQuotes = !inQuotes;
    } else if (ch === ',' && !inQuotes) {
      parts.push(raw.slice(start, i));
      start = i + 1;
    }
  }
  parts.push(raw.slice(start));
  return parts;
}

/** 解析 HTTP Server-Timing 响应头；格式异常时静默忽略损坏项。 */
export function parseServerTimingHeader(raw: string | null): ParsedServerTiming | null {
  if (typeof raw !== 'string' || !raw.trim()) return null;
  const result: ParsedServerTiming = {};
  for (const part of splitTimingHeader(raw)) {
    const trimmed = part.trim();
    if (!trimmed) continue;
    const segments = trimmed.split(';').map((s) => s.trim()).filter(Boolean);
    const name = segments[0]?.toLowerCase();
    if (!name || !/^[a-z0-9_-]{1,32}$/.test(name)) continue;

    let dur: number | null = null;
    let count: number | null = null;
    let desc: string | null = null;

    for (const seg of segments.slice(1)) {
      const durMatch = /^dur\s*=\s*([0-9]+(?:\.[0-9]+)?)$/i.exec(seg);
      if (durMatch) {
        const value = Number(durMatch[1]);
        if (Number.isFinite(value)) dur = value;
        continue;
      }
      const descMatch = /^desc\s*=\s*"([^"]*)"$/i.exec(seg);
      if (descMatch) {
        desc = descMatch[1] ?? '';
        for (const tok of desc.split(/\s+/).filter(Boolean)) {
          const nMatch = /^n=(\d+)$/.exec(tok);
          if (nMatch) count = Number(nMatch[1]);
        }
      }
    }
    result[name] = { dur, count, desc };
  }
  return Object.keys(result).length > 0 ? result : null;
}

/** 剥离查询参数并脱敏一次性引导票据，避免前端内存记录留存查询凭据。 */
export function sanitizeTimingPath(path: string): string {
  const withoutQuery = path.split('?')[0] ?? path;
  return withoutQuery.replace(/(\/bootstrap\/)bt_[A-Za-z0-9_-]+/, '$1[redacted]');
}

function readStorageFlag(): string | null {
  try {
    return typeof localStorage !== 'undefined'
      ? localStorage.getItem(DEBUG_TIMING_STORAGE_KEY)
      : null;
  } catch {
    return null;
  }
}

function writeStorageFlag(value: '1' | '0'): void {
  try {
    if (typeof localStorage !== 'undefined') {
      localStorage.setItem(DEBUG_TIMING_STORAGE_KEY, value);
    }
  } catch {
    // 无 localStorage 权限或隐私模式时静默跳过
  }
}

/**
 * 是否开启前端计时探测：
 * - localStorage `khc:debug-timing` 显式设为 `'1'` / `'0'` 时优先遵循；
 * - 未显式设置时仅在 Vite 本地开发模式开启（单测 mode=test 与生产默认关闭，按需开启）。
 */
export function isDebugTimingEnabled(): boolean {
  const override = readStorageFlag();
  if (override === '1') return true;
  if (override === '0') return false;
  return Boolean(import.meta.env.DEV) && import.meta.env.MODE !== 'test';
}

export function enableDebugTiming(): void {
  writeStorageFlag('1');
}

export function disableDebugTiming(): void {
  writeStorageFlag('0');
}

export function recordApiTiming(entry: ApiTimingEntry): void {
  entries.push({
    ...entry,
    path: sanitizeTimingPath(entry.path),
    wallMs: Math.round(entry.wallMs * 10) / 10,
  });
  if (entries.length > MAX_TIMING_ENTRIES) {
    entries.splice(0, entries.length - MAX_TIMING_ENTRIES);
  }
}

export function getApiTimings(): ApiTimingEntry[] {
  return entries.slice();
}

export function clearApiTimings(): void {
  entries.length = 0;
}

/** 按 `METHOD path` 聚合并计算 p50 / max 墙钟耗时与最近一次 Server-Timing。 */
export function summarizeApiTimings(): ApiTimingRouteSummary[] {
  const grouped = new Map<string, ApiTimingEntry[]>();
  for (const entry of entries) {
    const route = `${entry.method} ${entry.path}`;
    let list = grouped.get(route);
    if (!list) {
      list = [];
      grouped.set(route, list);
    }
    list.push(entry);
  }

  const out: ApiTimingRouteSummary[] = [];
  for (const [route, list] of grouped.entries()) {
    const sorted = list.map((item) => item.wallMs).sort((a, b) => a - b);
    const p50WallMs = sorted[Math.floor((sorted.length - 1) / 2)] ?? 0;
    const maxWallMs = sorted[sorted.length - 1] ?? 0;
    const lastServerTiming = list[list.length - 1]?.serverTiming ?? null;
    out.push({
      route,
      count: list.length,
      p50WallMs,
      maxWallMs,
      lastServerTiming,
    });
  }
  return out;
}

if (typeof window !== 'undefined') {
  window.__KHC_TIMINGS__ = {
    get entries() {
      return entries.slice();
    },
    enabled: isDebugTimingEnabled,
    enable: enableDebugTiming,
    disable: disableDebugTiming,
    clear: clearApiTimings,
    summary: summarizeApiTimings,
  };
}
