import { afterEach, describe, expect, it } from 'vitest';
import { assertHubWriteAllowed, setHubWriteGuard } from './writeGuard';

afterEach(() => setHubWriteGuard(null));

describe('浏览器侧写闸门：保存类放行、执行类拦截', () => {
  it('控制面不可达时放行保存类 PUT 与应用配置 DELETE，拦截节点级 DELETE 与执行类 POST', () => {
    setHubWriteGuard({ hubId: 'hub_a', canMutate: false, reason: '只读' });
    expect(() => assertHubWriteAllowed('/api/v1/nodes/hub_a/apps/caddy-site', { method: 'PUT' })).not.toThrow();
    expect(() => assertHubWriteAllowed('/api/v1/nodes/hub_a/apps/wireguard', { method: 'DELETE' })).not.toThrow();
    expect(() => assertHubWriteAllowed('/api/v1/nodes/hub_a', { method: 'PUT' })).not.toThrow();
    expect(() => assertHubWriteAllowed('/api/v1/nodes/hub_a/apps/caddy-site/apply', { method: 'POST' })).toThrow('只读');
    expect(() => assertHubWriteAllowed('/api/v1/nodes/hub_a/apps/wireguard/plan', { method: 'POST' })).toThrow('只读');
    expect(() => assertHubWriteAllowed('/api/v1/nodes/hub_a/apps/caddy-site', { method: 'GET' })).not.toThrow();
    expect(() => assertHubWriteAllowed('/api/v1/certs', { method: 'POST' })).not.toThrow();
  });

  it('保存类放行仅限精确路径；节点删除与其他 POST 仍拦截', () => {
    setHubWriteGuard({ hubId: 'hub_a', canMutate: false, reason: '只读' });
    expect(() => assertHubWriteAllowed('/api/v1/nodes/hub_a/certificates', { method: 'DELETE' })).toThrow('只读');
    expect(() => assertHubWriteAllowed('/api/v1/nodes/hub_a/apps/caddy-site/apply', { method: 'DELETE' })).toThrow('只读');
    expect(() => assertHubWriteAllowed('/api/v1/nodes/hub_a/agent/upgrade', { method: 'POST' })).toThrow('只读');
  });

  it('离线时放行「单节点探活」、「生成安装/卸载命令」与「重置令牌」（不触达执行类变更）', () => {
    // 2026-11-07 真机：卸载后节点必然离线，若拦截就等于卸载成了单程票；2026-12-06：按节点并发探活同样需放行。
    setHubWriteGuard({ hubId: 'hub_a', canMutate: false, reason: '只读' });
    expect(() =>
      assertHubWriteAllowed('/api/v1/nodes/hub_a/probe', { method: 'POST' }),
    ).not.toThrow();
    expect(() =>
      assertHubWriteAllowed('/api/v1/nodes/hub_a/agent/install-command', { method: 'POST' }),
    ).not.toThrow();
    expect(() =>
      assertHubWriteAllowed('/api/v1/nodes/hub_a/agent/uninstall-command', { method: 'POST' }),
    ).not.toThrow();
    expect(() =>
      assertHubWriteAllowed('/api/v1/nodes/hub_a/rotate-token', { method: 'POST' }),
    ).not.toThrow();
    // 但真正的执行类（下发升级）仍然拦截
    expect(() => assertHubWriteAllowed('/api/v1/nodes/hub_a/agent/upgrade', { method: 'POST' })).toThrow('只读');
  });

  it('控制面可达时不拦截', () => {
    setHubWriteGuard({ hubId: 'hub_a', canMutate: true, reason: '' });
    expect(() => assertHubWriteAllowed('/api/v1/nodes/hub_a/apps/caddy-site/apply', { method: 'POST' })).not.toThrow();
  });
});
