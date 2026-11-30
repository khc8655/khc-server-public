import { describe, expect, it } from 'vitest';
import { statusTone } from './statusTone';

describe('statusTone 统一映射（render #11）', () => {
  it('在线为 ok，离线/失败/故障为 danger', () => {
    expect(statusTone('online')).toBe('ok');
    expect(statusTone('offline')).toBe('danger');
    expect(statusTone('failed')).toBe('danger');
    expect(statusTone('down')).toBe('danger');
    expect(statusTone('issue')).toBe('danger');
  });
  it('临期/降级为 warn，停用/未知为 neutral', () => {
    expect(statusTone('expiring')).toBe('warn');
    expect(statusTone('degraded')).toBe('warn');
    expect(statusTone('disabled')).toBe('neutral');
    expect(statusTone('unknown')).toBe('neutral');
    expect(statusTone('whatever')).toBe('neutral');
    expect(statusTone(null)).toBe('neutral');
  });
});
