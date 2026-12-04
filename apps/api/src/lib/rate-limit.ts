interface WindowRecord {
  count: number;
  resetAt: number;
}

const MAX_MEMORY_ENTRIES = 1000;
const memory = new Map<string, WindowRecord>();
const D1_CLEANUP_INTERVAL = 20;
let d1CleanupTick = 0;

/** 限流可用的存储：D1（生产主路径），缺省时退化为有界进程内 Map */
export interface RateLimitStores {
  db?: D1Database;
}

function pruneMemory(now: number): void {
  if (memory.size < MAX_MEMORY_ENTRIES) return;
  for (const [k, v] of memory) {
    if (v.resetAt <= now) memory.delete(k);
  }
  while (memory.size >= MAX_MEMORY_ENTRIES) {
    const oldest = memory.keys().next().value;
    if (oldest === undefined) break;
    memory.delete(oldest);
  }
}

/**
 * 固定窗口限流（检查并递增）：
 * - 有 D1 时用单语句原子 upsert（跨 isolate 计数，主路径）
 * - 无 D1 或异常时退化为有界进程内 Map（本地 dev、单测）
 */
export async function allowRequest(
  stores: RateLimitStores,
  key: string,
  limit: number,
  windowSec: number,
): Promise<boolean> {
  const count = await recordRateLimitHit(stores, key, windowSec);
  return count <= limit;
}

/** 只读检查当前窗口计数是否已达到上限（不递增；用于失败计数的登录入口） */
export async function isRateLimited(
  stores: RateLimitStores,
  key: string,
  limit: number,
): Promise<boolean> {
  const now = Math.floor(Date.now() / 1000);
  if (stores.db) {
    try {
      const row = await stores.db
        .prepare('SELECT count, reset_at FROM rate_limit WHERE key = ?')
        .bind(key)
        .first<{ count: number; reset_at: number }>();
      if (row && Number.isFinite(row.count) && Number.isFinite(row.reset_at)) {
        return row.reset_at > now && row.count >= limit;
      }
      return false;
    } catch {
      // 存储异常时继续检查内存兜底
    }
  }
  const record = memory.get(key);
  if (!record || record.resetAt <= now) return false;
  return record.count >= limit;
}

/** 记录一次触发（如登录失败），返回当前窗口内累计次数 */
export async function recordRateLimitHit(
  stores: RateLimitStores,
  key: string,
  windowSec: number,
): Promise<number> {
  const now = Math.floor(Date.now() / 1000);
  const resetAt = now + windowSec;

  if (stores.db) {
    try {
      const row = await stores.db
        .prepare(
          `INSERT INTO rate_limit (key, count, reset_at) VALUES (?1, 1, ?3)
           ON CONFLICT(key) DO UPDATE SET
             count = CASE WHEN rate_limit.reset_at <= ?2 THEN 1 ELSE rate_limit.count + 1 END,
             reset_at = CASE WHEN rate_limit.reset_at <= ?2 THEN ?3 ELSE rate_limit.reset_at END
           RETURNING count`,
        )
        .bind(key, now, resetAt)
        .first<{ count: number }>();
      if (row && Number.isFinite(row.count)) {
        d1CleanupTick = (d1CleanupTick + 1) % D1_CLEANUP_INTERVAL;
        if (d1CleanupTick === 0) {
          await stores.db
            .prepare('DELETE FROM rate_limit WHERE reset_at < ?')
            .bind(now)
            .run()
            .catch(() => {});
        }
        return row.count;
      }
    } catch {
      // 存储异常时退回内存限流，避免阻塞登录主路径
    }
  }

  pruneMemory(now);
  const record = memory.get(key);
  if (!record || record.resetAt <= now) {
    memory.set(key, { count: 1, resetAt });
    return 1;
  }
  record.count += 1;
  return record.count;
}

/** 仅供测试使用 */
export function resetRateLimitForTests(): void {
  memory.clear();
  d1CleanupTick = 0;
}
