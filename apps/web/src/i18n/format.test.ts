import { describe, expect, it } from 'vitest';
import { formatBytes, formatDate, formatDuration, formatPercent } from './format';
import { toErrorText } from './errors';

describe('统一格式化（DS-08）', () => {
  it('字节统一二进制单位', () => {
    expect(formatBytes(512)).toBe('512 B');
    expect(formatBytes(0)).toBe('0 B');
    expect(formatBytes(18 * 1024 * 1024)).toBe('18.0 MiB');
    expect(formatBytes(512 * 1024 * 1024)).toBe('512 MiB');
    expect(formatBytes(null)).toBe('—');
  });

  it('时长：默认一级，precision=2 带下一级', () => {
    expect(formatDuration(42)).toBe('42 秒');
    expect(formatDuration(3 * 86400 + 4 * 3600)).toBe('3 天');
    expect(formatDuration(3 * 86400 + 4 * 3600, { precision: 2 })).toBe('3 天 4 小时');
    expect(formatDuration(2 * 3600 + 5 * 60, { precision: 2 })).toBe('2 小时 5 分钟');
    expect(formatDuration(3 * 86400, { precision: 2 })).toBe('3 天');
  });

  it('日期按本地时区，不用 UTC', () => {
    const local = new Date(2026, 0, 2, 3, 0, 0); // 本地 01-02 03:00
    expect(formatDate(local.getTime() / 1000)).toBe('2026-01-02');
    expect(formatDate(null)).toBe('—');
  });

  it('百分比保留 1 位', () => {
    expect(formatPercent(87.25)).toBe('87.3%');
  });
});

describe('错误文案统一出口（DS-05）', () => {
  it('契约解析失败不把原始 JSON 甩给用户', () => {
    const err = new Error('[{"expected":"object","code":"invalid_type","path":[]}]');
    expect(toErrorText(err, '失败')).toBe('服务端响应格式异常');
  });

  it('普通错误取 message，空则用 fallback；旧 Agent 提示升级', () => {
    expect(toErrorText(new Error('磁盘已满'), '失败')).toBe('磁盘已满');
    expect(toErrorText(new Error(''), '失败')).toBe('失败');
    expect(toErrorText(undefined, '失败')).toBe('失败');
    expect(toErrorText(new Error('未知动作: caddy_import_scan'), '失败')).toContain('升级节点 Agent');
  });
});
