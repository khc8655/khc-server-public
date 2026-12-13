import { describe, expect, it, vi } from 'vitest';
import {
  DEFAULT_WG_INTERFACE,
  deriveDefaultPublicEndpoint,
  isSandboxRefreshScheduled,
  isValidCidr,
  migrationPeer,
  normalizeWgConfig,
  parseWireGuardStatus,
  syncPublicEndpointPort,
  uniquePeerName,
  waitForSandboxRefresh,
  type WgConfig,
  type WgPeer,
} from './wireguard';

function peer(overrides: Partial<WgPeer> = {}): WgPeer {
  return {
    name: 'vm-a',
    publicKey: 'a'.repeat(43) + '=',
    privateKey: 'b'.repeat(43) + '=',
    allowedIps: ['10.99.0.2/32'],
    keepalive: 25,
    endpoint: null,
    enabled: true,
    ...overrides,
  };
}

function config(peers: WgPeer[] = []): WgConfig {
  return { interface: { ...DEFAULT_WG_INTERFACE }, peers };
}

describe('allowedIps 地址校验', () => {
  it('接受合法 IPv4/IPv6 与 CIDR', () => {
    for (const value of [
      '10.99.0.2/32',
      '10.99.0.2',
      '172.16.0.0/12',
      'fd00::2/128',
      'fd00::2',
      '::1',
      '::ffff:10.0.0.1',
    ]) {
      expect(isValidCidr(value), value).toBe(true);
    }
  });

  it('拒绝只有十六进制字符的伪地址与越界前缀', () => {
    for (const value of ['abc', 'deadbeef', '10.99.0.2/33', 'fd00::2/129', '10.99.0.256/32', '1.2.3/24', '10.99.0.2/']) {
      expect(isValidCidr(value), value).toBe(false);
    }
  });
});

describe('wireguard 数据层', () => {
  it('新配置的接口名默认固定为 khc0', () => {
    expect(DEFAULT_WG_INTERFACE.name).toBe('khc0');
    expect(normalizeWgConfig(null).interface.name).toBe('khc0');
  });

  it('目标节点重名时自动追加序号，且不超过 32 字符', () => {
    expect(uniquePeerName(config(), 'vm-a')).toBe('vm-a');
    expect(uniquePeerName(config([peer({ name: 'vm-a' })]), 'vm-a')).toBe('vm-a-2');
    expect(uniquePeerName(config([peer({ name: 'vm-a' }), peer({ name: 'vm-a-2' })]), 'vm-a')).toBe(
      'vm-a-3',
    );
    const longName = 'x'.repeat(32);
    expect(uniquePeerName(config([peer({ name: longName })]), longName)).toHaveLength(30);
  });

  it('迁移在目标节点现场生成新密钥并重新分配地址，不复用源密钥', () => {
    const target = config([peer({ name: 'other', allowedIps: ['10.99.0.2/32'] })]);
    const migrated = migrationPeer(target, peer({ name: 'vm-a', allowedIps: ['10.99.0.9/32'] }));

    expect(migrated.name).toBe('vm-a');
    expect(migrated.publicKey).toBe('');
    expect(migrated.privateKey).toBe('');
    expect(migrated.allowedIps).toEqual(['10.99.0.3/32']);
    expect(migrated.keepalive).toBe(25);
  });

  it('normalizeWgConfig 保留 reach / reachPeers / egress，且缺省字段保持 undefined（N-6 兼容）', () => {
    const normalized = normalizeWgConfig({
      interface: DEFAULT_WG_INTERFACE,
      peers: [
        {
          name: 'phone-1',
          publicKey: 'k1',
          privateKey: 'p1',
          allowedIps: ['10.99.0.2/32'],
          reach: 'hub',
          egress: 'internal',
        },
        {
          name: 'laptop-1',
          publicKey: 'k2',
          privateKey: 'p2',
          allowedIps: ['10.99.0.3/32'],
          reach: 'peers',
          reachPeers: ['phone-1', 'nas-1'],
          egress: 'all',
        },
        {
          name: 'legacy-1',
          publicKey: 'k3',
          privateKey: 'p3',
          allowedIps: ['10.99.0.4/32'],
          reach: 'invalid-value',
          egress: 'bogus',
        },
      ],
    });

    const [phone, laptop, legacy] = normalized.peers;
    if (!phone || !laptop || !legacy) throw new Error('missing normalized peers');

    expect(phone).toMatchObject({ reach: 'hub', egress: 'internal' });
    expect('reachPeers' in phone).toBe(false);
    expect(laptop).toMatchObject({
      reach: 'peers',
      reachPeers: ['phone-1', 'nas-1'],
      egress: 'all',
    });
    expect(legacy.reach).toBeUndefined();
    expect(legacy.reachPeers).toBeUndefined();
    expect(legacy.egress).toBeUndefined();
  });

  it('deriveDefaultPublicEndpoint 按接入方式与端口推导默认值', () => {
    expect(
      deriveDefaultPublicEndpoint({ accessMode: 'ip', endpoint: 'http://203.0.113.10:8880', domain: null }, 51820),
    ).toEqual({ value: '203.0.113.10:51820', host: '203.0.113.10', source: 'ip' });

    expect(
      deriveDefaultPublicEndpoint({ accessMode: 'ip', endpoint: 'http://[2001:db8::1]:8880', domain: null }, 5000),
    ).toEqual({ value: '[2001:db8::1]:5000', host: '[2001:db8::1]', source: 'ip' });

    expect(
      deriveDefaultPublicEndpoint(
        { accessMode: 'domain', endpoint: 'https://hub.example.com:8443', domain: 'hub.example.com' },
        51820,
      ),
    ).toEqual({ value: 'hub.example.com:51820', host: 'hub.example.com', source: 'domain' });

    // 有实测公网 IP 时，domain / tunnel 模式也优先使用公网 IP（避开橙云代理/隧道不支持 UDP）
    expect(
      deriveDefaultPublicEndpoint(
        { accessMode: 'domain', endpoint: 'https://hk.example.cyou:2053', domain: 'hk.example.cyou' },
        51820,
        '116.204.132.175',
      ),
    ).toEqual({ value: '116.204.132.175:51820', host: '116.204.132.175', source: 'ip' });

    expect(
      deriveDefaultPublicEndpoint(
        { accessMode: 'tunnel', endpoint: 'https://tun.example.com', domain: 'tun.example.com' },
        51820,
        '2001:db8::99',
      ),
    ).toEqual({ value: '[2001:db8::99]:51820', host: '[2001:db8::99]', source: 'ip' });

    expect(
      deriveDefaultPublicEndpoint(
        { accessMode: 'tunnel', endpoint: 'https://tun.example.com', domain: 'tun.example.com' },
        51820,
      ),
    ).toEqual({ value: '', host: '', source: null });

    expect(
      deriveDefaultPublicEndpoint({ accessMode: 'ip', endpoint: 'http://127.0.0.1:8880', domain: null }, 51820),
    ).toEqual({ value: '', host: '', source: null });

    expect(
      deriveDefaultPublicEndpoint({ accessMode: 'ip', endpoint: 'http://203.0.113.10:8880', domain: null }, null),
    ).toEqual({ value: '', host: '', source: null });
  });

  it('syncPublicEndpointPort 自动联动与手工端口保留', () => {
    expect(syncPublicEndpointPort('203.0.113.10:51820', 51820, 5000, '203.0.113.10', true)).toBe(
      '203.0.113.10:5000',
    );
    expect(syncPublicEndpointPort('wg.example.com:51820', 51820, 5000, '', false)).toBe(
      'wg.example.com:5000',
    );
    expect(syncPublicEndpointPort('nat.example.com:40000', 51820, 5000, '203.0.113.10', false)).toBe(
      'nat.example.com:40000',
    );
    expect(syncPublicEndpointPort('203.0.113.10:51820', 51820, null, '203.0.113.10', true)).toBe(
      '203.0.113.10:51820',
    );
  });

  it('parseWireGuardStatus 解析 confDirPresent 与 confDirWritable（兼容旧 Agent 缺省为 null）', () => {
    const modern = parseWireGuardStatus([
      {
        name: 'wireguard',
        status: {
          installed: true,
          running: false,
          interface: null,
          confDirPresent: true,
          confDirWritable: false,
          peers: [],
          rotations: [],
        },
      },
    ]);
    expect(modern?.confDirPresent).toBe(true);
    expect(modern?.confDirWritable).toBe(false);

    const legacy = parseWireGuardStatus([
      {
        name: 'wireguard',
        status: { installed: true, running: true, interface: 'khc0', peers: [], rotations: [] },
      },
    ]);
    expect(legacy?.confDirPresent).toBeNull();
    expect(legacy?.confDirWritable).toBeNull();
  });

  it('isSandboxRefreshScheduled 与 waitForSandboxRefresh 在重启短断连后收敛', async () => {
    expect(isSandboxRefreshScheduled({ sandboxRefreshScheduled: true })).toBe(true);
    expect(isSandboxRefreshScheduled({ sandboxRefreshScheduled: false })).toBe(false);
    expect(isSandboxRefreshScheduled(null)).toBe(false);

    let count = 0;
    const refresh = vi.fn(async () => {
      count += 1;
      if (count === 1) throw new Error('502 restarting');
    });
    await waitForSandboxRefresh(refresh, () => count >= 3, {
      initialDelayMs: 0,
      retryDelayMs: 0,
      maxAttempts: 4,
    });
    expect(refresh).toHaveBeenCalledTimes(3);
  });
});
