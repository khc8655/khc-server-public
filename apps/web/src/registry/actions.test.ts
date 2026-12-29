import { describe, expect, it } from 'vitest';
import { actions, action, actionMeta } from './actions';
import { zh, fmt } from '../i18n/zh';

describe('agent.rollback 动作注册（ADR-0019）', () => {
  it('是 L2 危险动作', () => {
    const meta = actionMeta(action('agent.rollback'));
    expect(meta.level).toBe('L2');
    expect(meta.kind).toBe('update');
  });

  it('全站 L3 毁灭性确认保留给高危不可逆或断联操作', () => {
    const l3Ids = Object.entries(actions)
      .filter(([, meta]) => 'level' in meta && meta.level === 'L3')
      .map(([id]) => id);
    expect(l3Ids).toEqual([
      'hub.delete',
      'hub.batchDelete',
      'wg.disable',
      'agent.rotateToken',
      'backup.import',
      'hostOps.vendorUninstall',
    ]);
  });

  it('标签与升级动作区分开', () => {
    expect(zh.actions['agent.rollback']).not.toBe(zh.actions['agent.remoteUpgrade']);
  });

  it('确认文案写明从哪个版本降级到哪个版本', () => {
    const text = fmt(zh.agent.rollbackBody, { hub: 'node-a', from: '0.1.41', to: '0.1.40' });
    expect(text).toContain('降级');
    expect(text).toContain('0.1.41');
    expect(text).toContain('0.1.40');
  });
});
