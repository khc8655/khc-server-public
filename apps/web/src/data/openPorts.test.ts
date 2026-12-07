// @vitest-environment jsdom
import { describe, expect, it } from 'vitest';
import {
  buildOpenPortPoolStatus,
  collectListeningItems,
  listAvailableOpenPorts,
  mergeListeningIntoOpenPorts,
  normalizeOpenPortItems,
  parseOpenPortSpecs,
} from './openPorts';

describe('openPorts 端口池工具函数', () => {
  it('parseOpenPortSpecs 支持单端口与区间批量解析', () => {
    const parsed = parseOpenPortSpecs('443, 8443, 20000-20010', 'both', '安全组');
    expect(parsed.error).toBeNull();
    expect(parsed.items).toEqual([
      { port: '443', proto: 'both', note: '安全组' },
      { port: '8443', proto: 'both', note: '安全组' },
      { port: '20000-20010', proto: 'both', note: '安全组' },
    ]);

    expect(parseOpenPortSpecs('70000', 'tcp').error).not.toBeNull();
    expect(parseOpenPortSpecs('9000-8000', 'tcp').error).not.toBeNull();
  });

  it('normalizeOpenPortItems 去重并标准化单值区间 8443-8443', () => {
    const normalized = normalizeOpenPortItems([
      { port: '8443-8443', proto: 'tcp', note: 'A' },
      { port: '8443', proto: 'tcp', note: 'dup' },
      { port: '443', proto: 'both', note: 'HTTPS' },
    ]);
    expect(normalized.error).toBeNull();
    expect(normalized.items).toEqual([
      { port: '8443', proto: 'tcp', note: 'A' },
      { port: '443', proto: 'both', note: 'HTTPS' },
    ]);
  });

  it('mergeListeningIntoOpenPorts 从监听中补充未声明的非回环端口', () => {
    const listening = collectListeningItems(
      [{ app: 'caddy', proto: 'tcp', port: 443 }],
      [
        { proto: 'tcp', port: 22222, address: '0.0.0.0', process: 'sshd' },
        { proto: 'udp', port: 443, address: '0.0.0.0', process: 'caddy' },
        { proto: 'tcp', port: 12700, address: '127.0.0.1', process: 'local' },
      ],
    );
    expect(listening).toEqual([
      { port: 443, proto: 'tcp', owner: 'caddy' },
      { port: 443, proto: 'udp', owner: 'caddy' },
      { port: 22222, proto: 'tcp', owner: 'sshd' },
    ]);

    const merged = mergeListeningIntoOpenPorts(
      [{ port: '443', proto: 'tcp', note: 'web' }],
      listening,
    );
    expect(merged.addedCount).toBe(2);
    expect(merged.next).toEqual([
      { port: '443', proto: 'tcp', note: 'web' },
      { port: '443', proto: 'udp', note: 'caddy' },
      { port: '22222', proto: 'tcp', note: 'sshd' },
    ]);
  });

  it('buildOpenPortPoolStatus 与 listAvailableOpenPorts 准确对比占用状态与空闲推荐', () => {
    const pool = [
      { port: '443', proto: 'tcp' as const, note: '' },
      { port: '20000-20003', proto: 'both' as const, note: 'range' },
      { port: '51820', proto: 'udp' as const, note: 'wg' },
    ];
    const status = buildOpenPortPoolStatus(pool, [
      { port: 443, proto: 'tcp', owner: 'caddy' },
      { port: 20001, proto: 'tcp', owner: 'forward' },
      { port: 9090, proto: 'tcp', owner: 'metrics' },
    ]);

    expect(status.rows.map((r) => [r.item.port, r.status, r.usedCount, r.freeCount])).toEqual([
      ['443', 'used', 1, 0],
      ['20000-20003', 'mixed', 1, 3],
      ['51820', 'free', 0, 1],
    ]);
    expect(status.undeclaredListening).toEqual([{ port: 9090, proto: 'tcp', owner: 'metrics' }]);

    expect(
      listAvailableOpenPorts({
        openPorts: pool,
        proto: 'tcp',
        usedPorts: [443, 20001],
        limit: 4,
      }),
    ).toEqual([20000, 20002, 20003]);

    expect(
      listAvailableOpenPorts({
        openPorts: pool,
        proto: 'udp',
        usedPorts: [20001],
        limit: 8,
      }),
    ).toEqual([20000, 20002, 20003, 51820]);
  });
});
