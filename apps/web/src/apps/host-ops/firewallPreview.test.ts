import { describe, expect, it } from 'vitest';
import type { HostOpsFirewallRule } from '../../data/hostOps';
import {
  blockedListeningPorts,
  confirmDeadline,
  fieldErrorCount,
  firewallChangeSummary,
  secondsUntil,
  validateRuleFields,
} from './firewallPreview';
import { hostOpsErrorTaskId, hostOpsErrorTitle, isHostOpsTaskUnknown, offlineRows } from './Common';

function rule(id: string, patch: Partial<HostOpsFirewallRule> = {}): HostOpsFirewallRule {
  return {
    id,
    action: 'allow',
    proto: 'tcp',
    port: '443',
    source: '0.0.0.0/0',
    note: '',
    locked: false,
    lockReason: null,
    ...patch,
  };
}

describe('validateRuleFields（#03 字段级校验）', () => {
  it('逐条逐字段返回错误，锁定规则跳过', () => {
    const errors = validateRuleFields([
      rule('a', { port: '70000' }),
      rule('b', { source: 'not-an-ip' }),
      rule('c', { port: 'x', source: 'y' }),
      rule('locked', { port: 'bad', locked: true }),
      rule('ok', { port: '8000-8100', source: '10.0.0.0/8' }),
    ]);
    expect(Object.keys(errors).sort()).toEqual(['a', 'b', 'c']);
    expect(errors.a?.port).toBeTruthy();
    expect(errors.a?.source).toBeUndefined();
    expect(errors.b?.source).toBeTruthy();
    expect(fieldErrorCount(errors)).toBe(4);
  });

  it('端口区间倒置视为非法', () => {
    expect(validateRuleFields([rule('r', { port: '9000-8000' })]).r?.port).toBeTruthy();
  });
});

describe('firewallChangeSummary（#06 变更摘要）', () => {
  it('统计新增 / 修改 / 删除与模式变化', () => {
    const summary = firewallChangeSummary({
      serverRules: [rule('a'), rule('b', { port: '80' }), rule('c', { port: '22' })],
      rules: [rule('a'), rule('b', { port: '8080' }), rule('d', { port: '9000' })],
      serverMode: 'open',
      mode: 'allowlist',
      serverClosePublicSsh: false,
      closePublicSsh: true,
    });
    expect(summary).toMatchObject({
      added: 1,
      changed: 1,
      removed: 1,
      modeFrom: 'open',
      modeTo: 'allowlist',
      closeSshTo: true,
    });
  });

  it('open 模式下 closePublicSsh 不生效', () => {
    const summary = firewallChangeSummary({
      serverRules: [],
      rules: [],
      serverMode: 'open',
      mode: 'open',
      serverClosePublicSsh: false,
      closePublicSsh: true,
    });
    expect(summary.closeSshTo).toBe(false);
  });
});

describe('blockedListeningPorts（#06 allowlist 影响预览）', () => {
  const listening = [
    { proto: 'tcp', address: '0.0.0.0', port: 22, process: 'sshd' },
    { proto: 'tcp', address: '0.0.0.0', port: 443, process: 'caddy' },
    { proto: 'tcp', address: '127.0.0.1', port: 2019, process: 'caddy' },
    { proto: 'tcp6', address: '::1', port: 6379, process: 'redis' },
    { proto: 'tcp', address: '0.0.0.0', port: 8388, process: 'sing-box' },
    { proto: 'tcp6', address: '::', port: 8388, process: 'sing-box' },
    { proto: 'tcp', address: '0.0.0.0', port: 9100, process: 'node_exporter' },
    { proto: 'tcp', address: '0.0.0.0', port: 8880, process: 'python3' },
    { proto: 'tcp', address: '0.0.0.0', port: 3000 },
  ];

  it('排除 SSH、回环、应用登记端口、允许规则与保留端口，并按端口去重', () => {
    const blocked = blockedListeningPorts({
      listening,
      appPorts: [{ app: 'caddy-site', proto: 'tcp', port: 443 }],
      rules: [rule('r', { port: '9000-9200' })],
      closePublicSsh: false,
      keepPorts: [8880],
    });
    expect(blocked.map((item) => item.port)).toEqual([3000, 8388]);
  });

  it('关闭公网 SSH 时 22 也算被拦截（交给 L3 强确认说明）', () => {
    const blocked = blockedListeningPorts({
      listening,
      appPorts: [],
      rules: [],
      closePublicSsh: true,
      keepPorts: [8880],
    });
    expect(blocked.map((item) => item.port)).toContain(22);
  });

  it('拒绝规则不算放行', () => {
    const blocked = blockedListeningPorts({
      listening: [{ proto: 'tcp', address: '0.0.0.0', port: 3000 }],
      appPorts: [],
      rules: [rule('d', { action: 'deny', port: '3000' })],
      closePublicSsh: false,
    });
    expect(blocked).toHaveLength(1);
  });
});

describe('确认倒计时（#05 以服务端为准）', () => {
  it('有服务端剩余秒数时以它为准', () => {
    expect(
      confirmDeadline({
        nowMs: 100_000,
        applyStartedAtMs: 80_000,
        serverSecondsLeft: 41,
        expiresInSeconds: 60,
        fallbackSeconds: 60,
      }),
    ).toBe(141_000);
  });

  it('回读不到时按 apply 发起时刻 + 确认期保守估计（不会比服务端更晚）', () => {
    expect(
      confirmDeadline({
        nowMs: 100_000,
        applyStartedAtMs: 80_000,
        serverSecondsLeft: null,
        expiresInSeconds: null,
        fallbackSeconds: 60,
      }),
    ).toBe(140_000);
  });

  it('secondsUntil 向上取整且不为负', () => {
    expect(secondsUntil(10_500, 10_000)).toBe(1);
    expect(secondsUntil(9_000, 10_000)).toBe(0);
  });
});

describe('长任务错误映射（#07）', () => {
  it('E_TASK_* 都有中文映射，超时不再说成「失败」', () => {
    for (const code of [
      'E_TASK_TIMEOUT',
      'E_TASK_POLL',
      'E_TASK_CANCELED',
      'E_TASK_SUBMIT',
      'E_TASK_NO_ID',
      'E_TASK_FAILED',
      'E_RESPONSE',
    ]) {
      expect(hostOpsErrorTitle({ code, message: '', details: null })).not.toBe(
        '操作失败，请稍后重试。',
      );
    }
    expect(hostOpsErrorTitle({ code: 'E_TASK_TIMEOUT', message: '', details: null })).toContain(
      '勿重复提交',
    );
  });

  it('从 details 取出 taskId；结果未知类错误不应重试', () => {
    const error = { code: 'E_TASK_TIMEOUT', message: 'x', details: 'taskId: task-9' };
    expect(hostOpsErrorTaskId(error)).toBe('task-9');
    expect(isHostOpsTaskUnknown(error)).toBe(true);
    expect(isHostOpsTaskUnknown({ code: 'E_TASK_SUBMIT', message: '', details: null })).toBe(false);
  });
});

describe('offlineRows（#08）', () => {
  it('离线无缓存给空数组（不停在骨架），有缓存或在线保持原值', () => {
    expect(offlineRows(true, undefined)).toEqual([]);
    expect(offlineRows(true, [1])).toEqual([1]);
    expect(offlineRows(false, undefined)).toBeUndefined();
  });
});
