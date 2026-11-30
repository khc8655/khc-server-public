// @vitest-environment jsdom
import { beforeEach, describe, expect, it } from 'vitest';
import { dispatchCooldownSeconds, readAgentDispatch, writeAgentDispatch } from './agentDispatch';

describe('Agent 升级下发节流（#10）', () => {
  beforeEach(() => window.sessionStorage.clear());

  it('下发后 60 秒内处于冷却，之后可再次下发', () => {
    const dispatch = { kind: 'upgrade' as const, target: '0.2.0', at: 1_000_000 };
    expect(dispatchCooldownSeconds(dispatch, 1_000_000)).toBe(60);
    expect(dispatchCooldownSeconds(dispatch, 1_059_500)).toBe(1);
    expect(dispatchCooldownSeconds(dispatch, 1_060_000)).toBe(0);
    expect(dispatchCooldownSeconds(null, 1_000_000)).toBe(0);
  });

  it('按 hubId 存取，过期记录丢弃', () => {
    const now = Date.now();
    writeAgentDispatch('hub-a', { kind: 'rollback', target: '0.1.0', at: now });
    expect(readAgentDispatch('hub-a', now)).toEqual({ kind: 'rollback', target: '0.1.0', at: now });
    expect(readAgentDispatch('hub-b', now)).toBeNull();
    expect(readAgentDispatch('hub-a', now + 11 * 60_000)).toBeNull();
    writeAgentDispatch('hub-a', null);
    expect(readAgentDispatch('hub-a', now)).toBeNull();
  });
});
