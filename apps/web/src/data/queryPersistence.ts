import type { NodeOverviewResponse } from '@khc/contracts';
import type { QueryClient } from '@tanstack/react-query';
import { pruneProbeCache, retainProbeCache } from './probeCache';
import { fillHubOverviewCaches, HUB_PROBE_CACHE_KEY } from './queries';

export const PERSISTED_QUERY_CACHE_KEY = 'khc:rq-cache:v1';
export const PERSISTED_SCHEMA_VERSION = 1;
export const DEFAULT_MAX_AGE_MS = 7 * 24 * 60 * 60 * 1000;
export const MAX_STORAGE_BYTES = 512 * 1024;
export const MAX_PERSISTED_HUB_OVERVIEWS = 8;

export interface StorageLike {
  getItem(key: string): string | null;
  setItem(key: string, value: string): void;
  removeItem(key: string): void;
}

export interface PersistedQueryEntry {
  queryKey: unknown[];
  dataUpdatedAt: number;
  data: unknown;
}

interface PersistedPayload {
  version: number;
  savedAt: number;
  entries: PersistedQueryEntry[];
}

export interface PersistenceOptions {
  storage?: StorageLike | null;
  cacheKey?: string;
  maxAgeMs?: number;
  maxBytes?: number;
  maxOverviews?: number;
  debounceMs?: number;
  now?: () => number;
}

export interface QueryPersistenceHandle {
  flush: () => void;
  clear: () => void;
  unsubscribe: () => void;
}

const activeClearHooks = new Set<(storageOverride?: StorageLike | null) => void>();

function getDefaultStorage(): StorageLike | null {
  try {
    if (typeof window === 'undefined' || !('localStorage' in window)) return null;
    return window.localStorage;
  } catch {
    return null;
  }
}

function safeGetItem(storage: StorageLike | null, key: string): string | null {
  if (!storage) return null;
  try {
    return storage.getItem(key);
  } catch {
    return null;
  }
}

function safeSetItem(storage: StorageLike | null, key: string, value: string): boolean {
  if (!storage) return false;
  try {
    storage.setItem(key, value);
    return true;
  } catch {
    return false;
  }
}

function safeRemoveItem(storage: StorageLike | null, key: string): void {
  if (!storage) return;
  try {
    storage.removeItem(key);
  } catch {
    // 隐私模式或禁用存储时忽略清理异常
  }
}

function utf8ByteLength(text: string): number {
  if (typeof TextEncoder !== 'undefined') {
    return new TextEncoder().encode(text).length;
  }
  return text.length * 2;
}

function isNonEmptyString(value: unknown): value is string {
  return typeof value === 'string' && value.length > 0;
}

function isHubOverviewKey(queryKey: readonly unknown[]): queryKey is ['hubs', string, 'overview'] {
  return queryKey.length === 3 && queryKey[0] === 'hubs' && isNonEmptyString(queryKey[1]) && queryKey[2] === 'overview';
}

/**
 * 持久化白名单（default-deny）：仅放行确定不含凭据、私钥、证书 PEM 或原始应用配置的只读投影。
 * `/settings`、`/ssh-keys`、`/certs` 全量列表/材料、`/tunnels`、`/cf-dns`、`/apps`、`/tasks`、`/host-ops` 一律禁止落盘。
 */
export function isPersistableQueryKey(queryKey: readonly unknown[]): boolean {
  const [k0, k1, k2] = queryKey;
  if (queryKey.length === 1) {
    return k0 === 'hubs' || k0 === 'appManifests' || k0 === HUB_PROBE_CACHE_KEY[0];
  }
  if (queryKey.length === 2) {
    // auth/me 与 certs/expiring 不落盘：防止过期会话首帧闪现拓扑，及旧临期证书触发重复 ACME 续期（#226）
    if (k0 === 'diagnostics' && k1 === 'hints') return true;
    if (k0 === 'agent' && k1 === 'releases') return true;
    if (k0 === 'hubs' && isNonEmptyString(k1)) return true;
    return false;
  }
  if (queryKey.length === 3) {
    return k0 === 'hubs' && isNonEmptyString(k1) && (k2 === 'overview' || k2 === 'mode');
  }
  return false;
}

function isValidPersistedEntry(raw: unknown): raw is PersistedQueryEntry {
  if (!raw || typeof raw !== 'object') return false;
  const candidate = raw as Record<string, unknown>;
  if (!Array.isArray(candidate.queryKey) || !isPersistableQueryKey(candidate.queryKey)) return false;
  if (typeof candidate.dataUpdatedAt !== 'number' || !Number.isFinite(candidate.dataUpdatedAt)) {
    return false;
  }
  return candidate.data !== undefined;
}

/** 从存储恢复白名单查询并立即标 stale（保留 0ms 首帧渲染，同时触发后台重拉验证）。 */
export function hydratePersistedQueries(
  queryClient: QueryClient,
  options: PersistenceOptions = {},
): number {
  const storage = options.storage === undefined ? getDefaultStorage() : options.storage;
  const cacheKey = options.cacheKey ?? PERSISTED_QUERY_CACHE_KEY;
  const maxAgeMs = options.maxAgeMs ?? DEFAULT_MAX_AGE_MS;
  const now = (options.now ?? Date.now)();

  const raw = safeGetItem(storage, cacheKey);
  if (!raw) return 0;

  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    safeRemoveItem(storage, cacheKey);
    return 0;
  }

  if (!parsed || typeof parsed !== 'object') {
    safeRemoveItem(storage, cacheKey);
    return 0;
  }
  const payload = parsed as Partial<PersistedPayload>;
  if (
    payload.version !== PERSISTED_SCHEMA_VERSION ||
    typeof payload.savedAt !== 'number' ||
    !Number.isFinite(payload.savedAt) ||
    now - payload.savedAt > maxAgeMs ||
    payload.savedAt > now + 60_000 ||
    !Array.isArray(payload.entries)
  ) {
    safeRemoveItem(storage, cacheKey);
    return 0;
  }

  const validEntries = payload.entries.filter(
    (entry): entry is PersistedQueryEntry =>
      isValidPersistedEntry(entry) && now - entry.dataUpdatedAt <= maxAgeMs,
  );
  if (validEntries.length === 0) {
    safeRemoveItem(storage, cacheKey);
    return 0;
  }

  const overviewEntries = validEntries.filter((entry) => isHubOverviewKey(entry.queryKey));
  const otherEntries = validEntries.filter((entry) => !isHubOverviewKey(entry.queryKey));
  const overviewUpdatedAtByHub = new Map<string, number>();

  for (const entry of overviewEntries) {
    const [, hubId] = entry.queryKey as ['hubs', string, 'overview'];
    queryClient.setQueryData(entry.queryKey, entry.data, { updatedAt: entry.dataUpdatedAt });
    const maybeOverview = entry.data as Partial<NodeOverviewResponse> | null;
    if (maybeOverview && typeof maybeOverview === 'object' && maybeOverview.node) {
      fillHubOverviewCaches(queryClient, hubId, maybeOverview as NodeOverviewResponse, {
        updatedAt: entry.dataUpdatedAt,
      });
      overviewUpdatedAtByHub.set(hubId, entry.dataUpdatedAt);
    }
  }

  for (const entry of otherEntries) {
    if (entry.queryKey[0] === HUB_PROBE_CACHE_KEY[0]) {
      const probe = pruneProbeCache(entry.data, now);
      if (probe) {
        retainProbeCache(queryClient);
        queryClient.setQueryData(entry.queryKey, probe, { updatedAt: entry.dataUpdatedAt });
      }
      continue;
    }
    const isDerivedHubField =
      entry.queryKey[0] === 'hubs' &&
      typeof entry.queryKey[1] === 'string' &&
      (entry.queryKey.length === 2 || entry.queryKey[2] === 'mode');
    if (isDerivedHubField) {
      const overviewUpdatedAt = overviewUpdatedAtByHub.get(entry.queryKey[1] as string);
      if (overviewUpdatedAt !== undefined && overviewUpdatedAt > entry.dataUpdatedAt) continue;
    }
    queryClient.setQueryData(entry.queryKey, entry.data, { updatedAt: entry.dataUpdatedAt });
  }

  for (const entry of validEntries) {
    void queryClient.invalidateQueries({
      queryKey: entry.queryKey,
      exact: true,
      refetchType: 'none',
    });
  }
  for (const hubId of overviewUpdatedAtByHub.keys()) {
    void queryClient.invalidateQueries({
      queryKey: ['hubs', hubId],
      exact: true,
      refetchType: 'none',
    });
    void queryClient.invalidateQueries({
      queryKey: ['hubs', hubId, 'mode'],
      exact: true,
      refetchType: 'none',
    });
  }

  return validEntries.length;
}

function serializePersistableEntries(
  queryClient: QueryClient,
  opts: { maxBytes: number; maxOverviews: number; now: number },
): string | null {
  const authState = queryClient.getQueryState(['auth', 'me']);
  if (authState?.status !== 'success' || authState.data === undefined) return null;

  const queries = queryClient.getQueryCache().getAll();
  const baseEntries: PersistedQueryEntry[] = [];
  const overviewEntries: PersistedQueryEntry[] = [];

  for (const query of queries) {
    const { state, queryKey } = query;
    if (state.status !== 'success' || state.data === undefined) continue;
    if (!isPersistableQueryKey(queryKey)) continue;
    const entry: PersistedQueryEntry = {
      queryKey: [...queryKey],
      dataUpdatedAt: state.dataUpdatedAt,
      data: state.data,
    };
    if (isHubOverviewKey(queryKey)) {
      overviewEntries.push(entry);
    } else {
      baseEntries.push(entry);
    }
  }

  overviewEntries.sort((a, b) => b.dataUpdatedAt - a.dataUpdatedAt);
  const keptOverviews = overviewEntries.slice(0, opts.maxOverviews);
  const currentEntries = [...baseEntries, ...keptOverviews];
  if (currentEntries.length === 0) return null;

  const encode = (entries: PersistedQueryEntry[]): string =>
    JSON.stringify({
      version: PERSISTED_SCHEMA_VERSION,
      savedAt: opts.now,
      entries,
    } satisfies PersistedPayload);

  let encoded = encode(currentEntries);
  if (utf8ByteLength(encoded) <= opts.maxBytes) return encoded;

  // 超限优先淘汰最旧的节点概览，保证核心节点列表与会话元数据可落盘。
  const trimmedOverviews = [...keptOverviews];
  while (trimmedOverviews.length > 0 && utf8ByteLength(encoded) > opts.maxBytes) {
    trimmedOverviews.pop();
    encoded = encode([...baseEntries, ...trimmedOverviews]);
  }
  if (utf8ByteLength(encoded) <= opts.maxBytes) return encoded;

  // 仍超限时按低优先级顺序丢弃体积较大的辅助目录。
  const dropOrder = (entry: PersistedQueryEntry): number => {
    const k0 = entry.queryKey[0];
    if (k0 === 'appManifests' || k0 === 'diagnostics' || k0 === 'agent') return 0;
    if (k0 === HUB_PROBE_CACHE_KEY[0]) return 1;
    if (entry.queryKey.length === 3) return 1;
    if (entry.queryKey.length === 2 && k0 === 'hubs') return 2;
    return 3;
  };
  const remaining = [...baseEntries].sort((a, b) => dropOrder(a) - dropOrder(b));
  while (remaining.length > 0 && utf8ByteLength(encoded) > opts.maxBytes) {
    remaining.shift();
    encoded = encode(remaining);
  }
  if (remaining.length === 0 || utf8ByteLength(encoded) > opts.maxBytes) return null;
  return encoded;
}

/** 立即清空持久化缓存并取消所有待执行的防抖写入，防止登出后异步定时器回写。 */
export function clearPersistedQueryCache(
  storage: StorageLike | null = getDefaultStorage(),
  cacheKey = PERSISTED_QUERY_CACHE_KEY,
): void {
  for (const hook of activeClearHooks) {
    hook(storage);
  }
  safeRemoveItem(storage, cacheKey);
}

/**
 * 安装受控 QueryClient 持久化：
 * 1. 启动时同步恢复白名单缓存；
 * 2. 防抖落盘成功态白名单查询；
 * 3. `queryClient.clear()`（登出 / 401）时立即清理。
 */
export function installQueryPersistence(
  queryClient: QueryClient,
  options: PersistenceOptions = {},
): QueryPersistenceHandle {
  const storage = options.storage === undefined ? getDefaultStorage() : options.storage;
  const cacheKey = options.cacheKey ?? PERSISTED_QUERY_CACHE_KEY;
  const maxBytes = options.maxBytes ?? MAX_STORAGE_BYTES;
  const maxOverviews = options.maxOverviews ?? MAX_PERSISTED_HUB_OVERVIEWS;
  const debounceMs = options.debounceMs ?? 150;
  const now = options.now ?? Date.now;

  let timer: ReturnType<typeof setTimeout> | null = null;
  let cleared = false;

  const cancelTimer = () => {
    if (timer !== null) {
      clearTimeout(timer);
      timer = null;
    }
  };

  const clear = (targetStorage?: StorageLike | null) => {
    cleared = true;
    cancelTimer();
    safeRemoveItem(targetStorage ?? storage, cacheKey);
  };

  const flush = () => {
    cancelTimer();
    if (!storage) return;
    let encoded: string | null = null;
    try {
      encoded = serializePersistableEntries(queryClient, {
        maxBytes,
        maxOverviews,
        now: now(),
      });
    } catch {
      return;
    }
    if (!encoded) {
      safeRemoveItem(storage, cacheKey);
      return;
    }
    safeSetItem(storage, cacheKey, encoded);
  };

  const scheduleFlush = () => {
    cleared = false;
    cancelTimer();
    timer = setTimeout(() => {
      timer = null;
      if (cleared) return;
      flush();
    }, debounceMs);
  };

  activeClearHooks.add(clear);
  hydratePersistedQueries(queryClient, options);

  const unsubscribeCache = queryClient.getQueryCache().subscribe((event) => {
    if (event.type === 'removed' && queryClient.getQueryCache().getAll().length === 0) {
      clear();
      return;
    }
    const query = event.query;
    if (!query || !isPersistableQueryKey(query.queryKey)) return;
    if (event.type === 'updated' && event.action.type === 'success') {
      scheduleFlush();
      return;
    }
    if (event.type === 'removed') {
      scheduleFlush();
    }
  });

  const unsubscribe = () => {
    cancelTimer();
    activeClearHooks.delete(clear);
    unsubscribeCache();
  };

  return { flush, clear: () => clear(), unsubscribe };
}
