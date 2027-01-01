// @vitest-environment jsdom
import { afterEach, describe, expect, it, vi } from 'vitest';
import { cleanup, fireEvent, render } from '@testing-library/react';
import type { NodeProbeProjection } from '@khc/contracts';
import { HubCard } from './HubCard';
import { NodeExpiryChip } from './NodePresentation';
import type { HubView } from '../data/useHubProbe';

afterEach(cleanup);

const NOW = Math.floor(Date.now() / 1000);

function baseProjection(patch: Partial<NodeProbeProjection> = {}): NodeProbeProjection {
  return {
    apps: { online: 3, total: 3, issues: [], staticCount: 0, redirectCount: 0 },
    peers: {
      online: 1,
      total: 2,
      enabled: true,
      offline: ['pad'],
      interfaceName: 'khc0',
      listenPort: 51820,
    },
    forwards: { total: 1, tcpCount: 1, udpCount: 0 },
    certs: { count: 1, soonestDaysLeft: 63, expiring: [] },
    accessCert: { daysLeft: 63, tlsState: 'verified' },
    ...patch,
  };
}

function hub(patch: Partial<HubView> = {}): HubView {
  return {
    id: 'n1',
    name: 'oracle-x86-2',
    endpoint: 'https://hub.example.com',
    tunnelEndpoint: null,
    liveEndpoint: null,
    domain: 'hub.example.com',
    accessMode: 'domain',
    tunnelId: null,
    allowInsecure: false,
    preferredRoute: 'direct',
    status: 'online',
    lastSeenAt: NOW - 12,
    createdAt: NOW - 1000,
    updatedAt: NOW - 1000,
    summary: { mode: 'wg', peers: 2, sites: { total: 3, disabled: 0 }, forwards: 1 },
    probed: true,
    projection: baseProjection(),
    ...patch,
  };
}

describe('HubCard（方案 C 两段式节点卡 · R2/R3/R5）', () => {
  it('域名接入：健康在线仅在首行展示状态圆点、不堆绿色「在线」胶囊；隐藏常态 HTTPS 赘述并通过 title 保留说明', () => {
    const { container } = render(<HubCard hub={hub()} phase="done" onOpen={() => {}} />);

    expect(container.querySelector('.ui-node-card-identity > .ui-dot-ok')).toBeTruthy();
    expect(container.querySelector('.ui-node-card-name')?.textContent).toBe('oracle-x86-2');
    // Peer 部分离线：节点在线、状态点保持绿色，右上给一个柔和琥珀徽标
    expect(container.querySelector('.ui-node-card-badge.is-warn')?.textContent).toBe('Peer 离线');
    expect(container.querySelector('.ui-node-card-identity .sr-only')?.textContent).toBe('在线');
    expect(container.querySelector('.ui-node-card-access-chip')).toBeNull();
    expect(container.querySelector('.ui-access-host')?.textContent).toBe('hub.example.com');
    expect(container.querySelector('.ui-access-sec')).toBeNull();
    expect(container.querySelector('.ui-access-line')?.getAttribute('title')).toBe(
      'HTTPS · 接入证书剩 63 天',
    );

    const text = container.textContent ?? '';
    expect(text).toContain('应用');
    expect(text).toContain('3/3');
    expect(text).toContain('Peer');
    expect(text).toContain('1/2');
    expect(text).toContain('转发');
    expect(text).toContain('证书1 张');
  });

  it('Tunnel、IP 明文与临期接入证书：Tunnel 省略常规提示，IP 明文与临期证书行内警告', () => {
    const tunnel = render(
      <HubCard
        hub={hub({
          id: 't1',
          accessMode: 'tunnel',
          domain: null,
          tunnelId: 'tn_1',
          endpoint: 'https://tunnel.example.com',
          projection: baseProjection({
            accessCert: { daysLeft: null, tlsState: 'verified' },
            peers: {
              online: null,
              total: 0,
              enabled: false,
              offline: [],
              interfaceName: null,
              listenPort: null,
            },
            forwards: { total: 0, tcpCount: 0, udpCount: 0 },
            certs: { count: 0, soonestDaysLeft: null, expiring: [] },
          }),
        })}
        phase="done"
        onOpen={() => {}}
      />,
    );
    expect(tunnel.container.querySelector('.ui-node-card-access-chip')?.textContent).toBe('Tunnel');
    expect(tunnel.container.querySelector('.ui-access-host')?.textContent).toBe('tunnel.example.com');
    expect(tunnel.container.querySelector('.ui-access-line')?.getAttribute('title')).toBe(
      'HTTPS · 由 Cloudflare 边缘托管',
    );
    // R2：0 Peer / 0 转发 / 0 证书隐藏
    expect(tunnel.container.textContent).not.toContain('Peer');
    expect(tunnel.container.textContent).not.toContain('转发');
    expect(tunnel.container.textContent).not.toContain('证书');

    cleanup();

    const ip = render(
      <HubCard
        hub={hub({
          id: 'ip1',
          accessMode: 'ip',
          domain: null,
          allowInsecure: true,
          endpoint: 'http://203.0.113.8:8443',
          projection: baseProjection({
            accessCert: { daysLeft: null, tlsState: 'none' },
          }),
        })}
        phase="done"
        onOpen={() => {}}
      />,
    );
    expect(ip.container.querySelector('.ui-node-card-access-chip')).toBeNull();
    expect(ip.container.querySelector('.ui-access-host')?.textContent).toBe('203.0.113.8:8443');
    expect(ip.container.querySelector('.ui-access-sec--warn')?.textContent).toBe(
      'HTTP 明文 · 无接入证书',
    );

    cleanup();

    const expiringCert = render(
      <HubCard
        hub={hub({
          projection: baseProjection({
            accessCert: { daysLeft: 7, tlsState: 'verified' },
          }),
        })}
        phase="done"
        onOpen={() => {}}
      />,
    );
    expect(expiringCert.container.querySelector('.ui-access-sec--warn')?.textContent).toBe(
      'HTTPS · 接入证书剩 7 天',
    );
  });

  it('R2：未配置任何应用/Peer/转发/证书时展示中性底注，不出 0 或 —', () => {
    const { container } = render(
      <HubCard
        hub={hub({
          summary: { mode: null, peers: null, sites: null, forwards: null },
          projection: baseProjection({
            apps: { online: 0, total: 0, issues: [], staticCount: 0, redirectCount: 0 },
            peers: {
              online: null,
              total: 0,
              enabled: false,
              offline: [],
              interfaceName: null,
              listenPort: null,
            },
            forwards: { total: 0, tcpCount: 0, udpCount: 0 },
            certs: { count: 0, soonestDaysLeft: null, expiring: [] },
          }),
        })}
        phase="done"
        onOpen={() => {}}
      />,
    );

    expect(container.querySelector('.ui-node-card-stats .ui-node-stat-empty')?.textContent).toBe(
      '仅主机托管',
    );
    expect(container.textContent).not.toContain('0 / 0');
    expect(container.textContent).not.toContain('暂无');
    expect(container.textContent).not.toContain('—');
  });

  it('R3：可达节点应用全部离线时只有右上徽标标红，微指标保持中性', () => {
    const { container } = render(
      <HubCard
        hub={hub({
          projection: baseProjection({
            apps: {
              online: 0,
              total: 3,
              issues: [
                { name: 'a', domain: 'a.dev', state: 'down', status: 502 },
                { name: 'b', domain: 'b.dev', state: 'down', status: 502 },
                { name: 'c', domain: 'c.dev', state: 'down', status: 502 },
              ],
              staticCount: 0,
              redirectCount: 0,
            },
          }),
        })}
        phase="done"
        onOpen={() => {}}
      />,
    );

    expect(container.querySelector('.ui-node-card')?.getAttribute('data-state')).toBe('attention');
    expect(container.querySelector('.ui-node-card-identity > .ui-dot-ok')).toBeTruthy();
    expect(container.querySelector('.ui-node-card-badge.is-danger')?.textContent).toBe('应用异常');
    expect(container.querySelectorAll('.ui-node-card .is-danger').length).toBe(1);
    expect(container.querySelector('.ui-node-stat-val')?.textContent).toBe('3 个离线');
  });

  it('R3：节点本身离线或探测中时，只显示中性总数，不伪造 0 / N 或红色离线', () => {
    const offline = render(
      <HubCard
        hub={hub({
          status: 'offline',
          projection: baseProjection({
            apps: { online: null, total: 3, issues: [], staticCount: 0, redirectCount: 0 },
            peers: {
              online: null,
              total: 2,
              enabled: true,
              offline: [],
              interfaceName: 'khc0',
              listenPort: 51820,
            },
          }),
        })}
        phase="done"
        onOpen={() => {}}
      />,
    );

    expect(offline.container.querySelector('.ui-node-card')?.getAttribute('data-state')).toBe('offline');
    // 离线的红色由状态点承担，徽标用中性灰
    expect(offline.container.querySelector('.ui-node-card-identity > .ui-dot-danger')).toBeTruthy();
    expect(offline.container.querySelector('.ui-node-card-badge.is-neutral')?.textContent).toBe('离线');
    expect(offline.container.querySelector('.ui-node-card .is-danger')).toBeNull();
    expect(offline.container.textContent).not.toContain('0/3');
    expect(offline.container.textContent).not.toContain('3 个离线');

    cleanup();

    const probing = render(
      <HubCard
        hub={hub({ status: 'unknown', probed: false, projection: undefined })}
        phase="probing"
        onOpen={() => {}}
      />,
    );
    expect(probing.container.querySelector('.ui-node-card-badge')?.textContent).toBe('探测中…');
    expect(probing.container.querySelector('.ui-node-card .is-danger')).toBeNull();
  });

  it('整卡链接可点击打开节点详情', () => {
    const onOpen = vi.fn();
    const { getByRole } = render(<HubCard hub={hub()} phase="done" onOpen={onOpen} />);
    const link = getByRole('link');
    expect(link.getAttribute('href')).toBe('/hubs/n1');
    fireEvent.click(link);
    expect(onOpen).toHaveBeenCalledTimes(1);
  });

  it('节点到期与位置：健康卡右侧显示位置，临期换成唯一徽标，被占位时退到微指标', () => {
    const cleanPeers = {
      online: 2,
      total: 2,
      enabled: true,
      offline: [],
      interfaceName: 'khc0',
      listenPort: 51820,
    };
    const unset = render(
      <HubCard
        hub={hub({ projection: baseProjection({ peers: cleanPeers }) })}
        phase="done"
        onOpen={() => {}}
      />,
    );
    expect(unset.container.querySelector('.ui-expiry-chip')).toBeNull();
    cleanup();

    const far = render(
      <HubCard
        hub={hub({
          expiresAt: '2099-01-01',
          location: '日本 · 东京',
          projection: baseProjection({ peers: cleanPeers }),
        })}
        phase="done"
        expirySlot={<NodeExpiryChip expiresAt="2099-01-01" daysLeft={45} />}
        onOpen={() => {}}
      />,
    );
    expect(far.container.querySelector('.ui-node-card-location')?.textContent).toBe('日本 · 东京');
    expect(far.container.querySelector('.ui-expiry-chip')).toBeNull();
    expect(far.container.querySelector('.ui-node-card')?.getAttribute('data-state')).toBe('ok');
    cleanup();

    const soonMonth = render(
      <HubCard
        hub={hub({ expiresAt: '2026-12-25', projection: baseProjection({ peers: cleanPeers }) })}
        phase="done"
        hasWarn
        expirySlot={<NodeExpiryChip expiresAt="2026-12-25" daysLeft={20} />}
        onOpen={() => {}}
      />,
    );
    expect(soonMonth.container.querySelector('.ui-expiry-chip--warn')?.textContent).toBe('到期剩 20 天');
    expect(soonMonth.container.querySelector('.ui-node-card[data-state="attention"]')).toBeTruthy();
    cleanup();

    const soon = render(
      <HubCard
        hub={hub({ expiresAt: '2026-12-01', projection: baseProjection({ peers: cleanPeers }) })}
        phase="done"
        hasWarn
        expirySlot={<NodeExpiryChip expiresAt="2026-12-01" daysLeft={7} />}
        onOpen={() => {}}
      />,
    );
    expect(soon.container.querySelector('.ui-expiry-chip--warn')?.textContent).toBe('到期剩 7 天');
    expect(soon.container.querySelector('.ui-node-card[data-state="attention"]')).toBeTruthy();
    cleanup();

    const expired = render(
      <HubCard
        hub={hub({ expiresAt: '2026-11-10', projection: baseProjection({ peers: cleanPeers }) })}
        phase="done"
        hasWarn
        expirySlot={<NodeExpiryChip expiresAt="2026-11-10" daysLeft={-2} />}
        onOpen={() => {}}
      />,
    );
    expect(expired.container.querySelector('.ui-expiry-chip--danger')?.textContent).toBe(
      '已过期 2 天',
    );
    expect(expired.container.querySelector('.ui-node-card[data-state="attention"]')).toBeTruthy();
    cleanup();

    const offlineSoon = render(
      <HubCard
        hub={hub({ status: 'offline', expiresAt: '2026-12-01' })}
        phase="done"
        hasWarn
        expiryDaysLeft={7}
        expirySlot={<NodeExpiryChip expiresAt="2026-12-01" daysLeft={7} />}
        onOpen={() => {}}
      />,
    );
    expect(offlineSoon.container.querySelector('.ui-expiry-chip')).toBeNull();
    expect(offlineSoon.container.querySelector('.ui-node-card-stats')?.textContent).toContain('到期7 天');
  });
});
