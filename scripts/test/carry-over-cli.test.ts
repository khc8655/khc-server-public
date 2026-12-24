import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterEach, describe, expect, it } from 'vitest';

/**
 * 回归：CLI 入口 main() 必须能读到内置发布公钥。
 * 之前 `export { readBuiltinPubkey } from …` 只转出不绑定，main() 一调用就 ReferenceError，
 * 每次发版都降级为「不含 N-1」。这里用回环上没人监听的端口（不联网），
 * 让脚本走到取线上清单那一步再失败：失败原因必须是取清单，而不是读公钥。
 */
const SCRIPT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../carry-over-agent-release.mjs');

let tmp: string | null = null;
afterEach(() => {
  if (tmp) fs.rmSync(tmp, { recursive: true, force: true });
  tmp = null;
});

describe('carry-over-agent-release CLI', () => {
  it('能读取内置公钥并继续到取线上清单；取不到时 fail-open 退出 0', () => {
    tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'khc-carry-'));
    const run = spawnSync(
      process.execPath,
      [SCRIPT, '--origin', 'http://127.0.0.1:9', '--dest', tmp, '--new-version', '99.0.0'],
      { encoding: 'utf8', timeout: 30_000 },
    );
    expect(run.status).toBe(0);
    const line = run.stdout.trim().split('\n').pop() ?? '';
    const result = JSON.parse(line) as { ok: boolean; reason?: string };
    expect(result.ok).toBe(false);
    expect(result.reason ?? '').not.toContain('内置发布公钥');
    expect(`${run.stderr}${run.stdout}`).not.toContain('is not defined');
  });
});
