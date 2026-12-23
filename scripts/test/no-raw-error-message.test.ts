import { readdirSync, readFileSync, statSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { describe, expect, it } from 'vitest';

const RAW_MESSAGE_ALLOWLIST = new Set<string>([
  'data/snapshot.ts',
  'data/manifestApps.ts',
  'i18n/errors.ts',
]);

function walkTsFiles(dir: string): string[] {
  const out: string[] = [];
  for (const entry of readdirSync(dir)) {
    const full = join(dir, entry);
    const stat = statSync(full);
    if (stat.isDirectory()) {
      out.push(...walkTsFiles(full));
    } else if (/\.(ts|tsx)$/.test(entry) && !/\.(test|spec)\.(ts|tsx)$/.test(entry)) {
      out.push(full);
    }
  }
  return out;
}

describe('apps/web 错误提示防回归 (#253 / #262)', () => {
  it('非测试代码中不再直接写 instanceof Error ? err.message 直出（显式豁免除外）', () => {
    const srcRoot = resolve(__dirname, '../../apps/web/src');
    const offenders: string[] = [];
    for (const file of walkTsFiles(srcRoot)) {
      const rel = file.slice(srcRoot.length + 1).replace(/\\/g, '/');
      if (RAW_MESSAGE_ALLOWLIST.has(rel)) continue;
      const content = readFileSync(file, 'utf8');
      if (/instanceof\s+(?:Error|ApiError)\s*\?\s*[\w$.]+\.message\b/.test(content)) {
        offenders.push(rel);
      }
    }
    expect(offenders).toEqual([]);
  });
});
