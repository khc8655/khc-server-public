// @vitest-environment jsdom
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { Node } from '@khc/contracts';
import {
  TUNNELS_SETTINGS_HREF,
  accessDraftIssue,
  initialAccessDraft,
  isAccessDraftSubmittable,
  materializeTunnelDraft,
  toCreatePayload,
  toPatchPayload,
  type NodeAccessDraft,
} from './AccessForm';

function draft(patch: Partial<NodeAccessDraft> = {}): NodeAccessDraft {
  return {
    name: 'node-9',
    accessMode: 'domain',
    domainSource: 'record',
    zoneId: 'z1',
    recordId: 'rec-1',
    domain: 'agent.example.com',
    domainPort: '2053',
    tlsCertId: '',
    tunnelId: '',
    tunnelHostname: '',
    tunnelSource: 'existing',
    tunnelZoneId: '',
    tunnelSubdomain: '',
    tunnelOriginPort: '8880',
    ipHost: '',
    ipPort: '8880',
    insecureConfirmed: false,
    dnsZoneId: '',
    dnsSubdomain: '',
    location: '',
    provider: '',
    expiresAt: '',
    ...patch,
  };
}

describe('AccessForm 纯函数', () => {
  it('域名模式：create / patch payload 自动生成 https endpoint、domain 与 tlsCertId', () => {
    expect(toCreatePayload(draft())).toEqual({
      name: 'node-9',
      accessMode: 'domain',
      endpoint: 'https://agent.example.com:2053',
      domain: 'agent.example.com',
    });
    expect(toCreatePayload(draft({ tlsCertId: 'cert-1' }))).toEqual({
      name: 'node-9',
      accessMode: 'domain',
      endpoint: 'https://agent.example.com:2053',
      domain: 'agent.example.com',
      tlsCertId: 'cert-1',
    });
    expect(toPatchPayload(draft({ domainPort: '8443' }))).toEqual({
      accessMode: 'domain',
      endpoint: 'https://agent.example.com:8443',
      domain: 'agent.example.com',
      tlsCertId: null,
    });
    expect(toPatchPayload(draft({ domainPort: '8443', tlsCertId: 'cert-2' }))).toEqual({
      accessMode: 'domain',
      endpoint: 'https://agent.example.com:8443',
      domain: 'agent.example.com',
      tlsCertId: 'cert-2',
    });
  });

  it('Tunnel 模式：payload 只带 tunnelId（endpoint 由服务端推导）', () => {
    const tunnelDraft = draft({
      accessMode: 'tunnel',
      tunnelId: 't1',
      tunnelHostname: 'agent.example.com',
    });
    expect(toCreatePayload(tunnelDraft)).toEqual({
      name: 'node-9',
      accessMode: 'tunnel',
      tunnelId: 't1',
    });
    expect(toPatchPayload(tunnelDraft)).toEqual({
      accessMode: 'tunnel',
      tunnelId: 't1',
    });
  });

  it('IP 模式：payload 固定 http + allowInsecure', () => {
    const ipDraft = draft({
      accessMode: 'ip',
      ipHost: '198.51.100.20',
      ipPort: '8880',
      insecureConfirmed: true,
    });
    expect(toCreatePayload(ipDraft)).toEqual({
      name: 'node-9',
      accessMode: 'ip',
      endpoint: 'http://198.51.100.20:8880',
      allowInsecure: true,
    });
    expect(toPatchPayload(ipDraft)).toEqual({
      accessMode: 'ip',
      endpoint: 'http://198.51.100.20:8880',
      allowInsecure: true,
    });
  });

  it('IP 未确认明文风险时不可提交', () => {
    const ipDraft = draft({
      accessMode: 'ip',
      ipHost: '198.51.100.20',
      ipPort: '8880',
      insecureConfirmed: false,
    });
    expect(accessDraftIssue(ipDraft)).toBe('请确认明文 HTTP 风险');
    expect(isAccessDraftSubmittable(ipDraft)).toBe(false);
    expect(isAccessDraftSubmittable({ ...ipDraft, insecureConfirmed: true })).toBe(true);
  });

  it('域名模式：手动输入域名时不带 Zone / 记录，仍生成 https endpoint', () => {
    const manual = draft({ domainSource: 'manual', zoneId: '', recordId: '', domain: 'app.other.net' });
    expect(toCreatePayload(manual)).toEqual({
      name: 'node-9',
      accessMode: 'domain',
      endpoint: 'https://app.other.net:2053',
      domain: 'app.other.net',
    });
    expect(toPatchPayload({ ...manual, domainPort: '8443' })).toEqual({
      accessMode: 'domain',
      endpoint: 'https://app.other.net:8443',
      domain: 'app.other.net',
      tlsCertId: null,
    });
  });

  it('域名模式：手动输入时框空 / 含协议端口或路径 / 非法域名不可提交', () => {
    expect(accessDraftIssue(draft({ domainSource: 'manual', zoneId: '', recordId: '', domain: '' }))).toBe(
      '请填写域名',
    );
    expect(
      accessDraftIssue(draft({ domainSource: 'manual', zoneId: '', recordId: '', domain: 'not a domain' })),
    ).toBe('域名格式不正确');
    expect(
      accessDraftIssue(
        draft({ domainSource: 'manual', zoneId: '', recordId: '', domain: 'https://app.other.net/x' }),
      ),
    ).toBe('请只填写纯域名（例如 app.example.com），不要包含 http/https:// 或 :端口号');
    expect(
      accessDraftIssue(
        draft({ domainSource: 'manual', zoneId: '', recordId: '', domain: 'foo.com:8443' }),
      ),
    ).toBe('请只填写纯域名（例如 app.example.com），不要包含 http/https:// 或 :端口号');
    expect(
      isAccessDraftSubmittable(
        draft({ domainSource: 'manual', zoneId: '', recordId: '', domain: 'app.other.net' }),
      ),
    ).toBe(true);
  });

  it('新节点默认 Agent 端口避开 443，且无自动发布/发布端口字段', () => {
    const fresh = initialAccessDraft();
    expect(fresh.domainPort).toBe('2053');
    expect(fresh.domainPort).not.toBe('443');
    expect(fresh.tlsCertId).toBe('');
    expect(fresh).not.toHaveProperty('autoPublish');
    expect(fresh).not.toHaveProperty('publishPort');
    expect(fresh).not.toHaveProperty('upstreamPort');
  });

  it('存量节点有域名与 tlsCertId 时保留回显并默认落到「手动输入」', () => {
    const existing = initialAccessDraft({
      id: 'n2',
      name: 'existing',
      endpoint: 'https://app.other.net',
      tunnelEndpoint: null,
      liveEndpoint: null,
      preferredRoute: 'direct',
      accessMode: 'domain',
      domain: 'app.other.net',
      tlsCertId: 'cert-9',
      status: 'offline',
      lastSeenAt: null,
      createdAt: 1,
      updatedAt: 1,
    } as Node);
    expect(existing.tlsCertId).toBe('cert-9');
    expect(existing.domainSource).toBe('manual');
    expect(existing.domain).toBe('app.other.net');
  });

  it('Tunnel 空态链接指向设置页隧道分段', () => {
    expect(TUNNELS_SETTINGS_HREF).toBe('/settings?tab=tunnels');
  });

  it('存量旧隧道节点：展示 Tunnel 但 tunnelId 为空，禁止静默保存', () => {
    const legacy = initialAccessDraft({
      id: 'n1',
      name: 'legacy',
      endpoint: 'https://old.example.com',
      tunnelEndpoint: null,
      liveEndpoint: null,
      preferredRoute: 'tunnel',
      accessMode: 'domain',
      status: 'offline',
      lastSeenAt: null,
      createdAt: 1,
      updatedAt: 1,
    } as Node);
    expect(legacy.accessMode).toBe('tunnel');
    expect(legacy.tunnelId).toBe('');
    expect(accessDraftIssue(legacy)).toBe('请选择一条隧道配置');
  });

  it('location 与 expiresAt：创建/修改载荷透传并在基线清除时显式传 null', () => {
    const withMeta = draft({ location: ' 日本 · 东京 ', expiresAt: '2027-06-30' });
    expect(toCreatePayload(withMeta)).toMatchObject({
      location: '日本 · 东京',
      expiresAt: '2027-06-30',
    });
    expect(toPatchPayload(withMeta)).toMatchObject({
      location: '日本 · 东京',
      expiresAt: '2027-06-30',
    });
    expect(
      toPatchPayload(draft({ location: '', expiresAt: '' }), {
        location: '日本 · 东京',
        expiresAt: '2027-06-30',
      }),
    ).toMatchObject({
      location: null,
      expiresAt: null,
    });
    expect(accessDraftIssue(draft({ expiresAt: '2026-02-30' }))).toBe(
      '到期日期格式不正确（请使用 YYYY-MM-DD）',
    );
    expect(accessDraftIssue(draft({ location: 'x'.repeat(65) }))).toBe('主机位置不能超过 64 个字符');
    expect(accessDraftIssue(draft({ provider: 'x'.repeat(65) }))).toBe('提供商名称不能超过 64 个字符');
  });

  it('IPv6 裸地址、方括号地址与带端口 URL 解析正确并拒绝畸形格式', () => {
    const bare = draft({ accessMode: 'ip', ipHost: '2408:4005::1', ipPort: '8880', insecureConfirmed: true });
    expect(accessDraftIssue(bare)).toBeNull();
    expect(toCreatePayload(bare).endpoint).toBe('http://[2408:4005::1]:8880');

    const bracketed = draft({
      accessMode: 'ip',
      ipHost: '[2408:4005::1]:8880',
      ipPort: '8880',
      insecureConfirmed: true,
    });
    expect(accessDraftIssue(bracketed)).toBeNull();
    expect(toCreatePayload(bracketed).endpoint).toBe('http://[2408:4005::1]:8880');

    const fullUrl = draft({
      accessMode: 'ip',
      ipHost: 'http://[2408:4005::1]:8880/health',
      ipPort: '8880',
      insecureConfirmed: true,
    });
    expect(accessDraftIssue(fullUrl)).toBeNull();
    expect(toCreatePayload(fullUrl).endpoint).toBe('http://[2408:4005::1]:8880');

    const malformed = draft({
      accessMode: 'ip',
      ipHost: '2408:::1',
      ipPort: '8880',
      insecureConfirmed: true,
    });
    expect(accessDraftIssue(malformed)).toBe('请填写合法的主机名或 IP');

    const restored = initialAccessDraft({
      id: 'n6',
      name: 'hk-v6',
      endpoint: 'http://[2408:4005::1]:8880',
      tunnelEndpoint: null,
      liveEndpoint: null,
      accessMode: 'ip',
      allowInsecure: true,
      provider: '阿里云',
      status: 'online',
      lastSeenAt: 1,
      createdAt: 1,
      updatedAt: 1,
    } as Node);
    expect(restored.ipHost).toBe('2408:4005::1');
    expect(restored.provider).toBe('阿里云');
  });

  it('provider：创建/修改载荷透传并在基线清除时显式传 null', () => {
    const withProvider = draft({ provider: ' 阿里云 ' });
    expect(toCreatePayload(withProvider)).toMatchObject({ provider: '阿里云' });
    expect(toPatchPayload(withProvider)).toMatchObject({ provider: '阿里云' });
    expect(
      toPatchPayload(draft({ provider: '' }), {
        location: '',
        expiresAt: '',
        provider: 'AWS',
      }),
    ).toMatchObject({ provider: null });
  });
});

describe('Tunnel 新建隧道（ADR-0026）', () => {
  afterEach(() => vi.unstubAllGlobals());

  const newDraft = (patch: Partial<NodeAccessDraft> = {}) =>
    draft({
      accessMode: 'tunnel',
      tunnelSource: 'new',
      tunnelZoneId: 'zone-1',
      tunnelSubdomain: 'hub-a',
      tunnelOriginPort: '8880',
      ...patch,
    });

  it('校验：缺 Zone、子域名非法、端口非法分别拦截；齐全即可提交（不要求 tunnelId）', () => {
    expect(accessDraftIssue(newDraft({ tunnelZoneId: '' }))).toBe('请选择域名');
    expect(accessDraftIssue(newDraft({ tunnelSubdomain: 'a.b' }))).toBe(
      '子域名只能包含小写字母、数字和连字符',
    );
    expect(accessDraftIssue(newDraft({ tunnelOriginPort: '70000' }))).toBe('端口需为 1–65535');
    expect(isAccessDraftSubmittable(newDraft())).toBe(true);
  });

  it('materializeTunnelDraft：调用 provision 并把草稿改为引用新隧道', async () => {
    const fetchMock = vi.fn(async () =>
      new Response(
        JSON.stringify({
          tunnel: {
            id: 'tn_new',
            name: 'node-9',
            hostname: 'hub-a.example.com',
            originPort: 8880,
            hasToken: true,
            managed: true,
            cfTunnelId: 'cf-1',
            hasDnsRecord: true,
            createdAt: 1,
            updatedAt: 1,
          },
        }),
        { status: 201, headers: { 'content-type': 'application/json' } },
      ),
    );
    vi.stubGlobal('fetch', fetchMock);
    const ready = await materializeTunnelDraft(newDraft(), [{ id: 'zone-1', accountId: 'cf_cred' }]);
    expect(ready).toMatchObject({ tunnelSource: 'existing', tunnelId: 'tn_new', tunnelHostname: 'hub-a.example.com' });
    const [url, init] = fetchMock.mock.calls[0] as unknown as [string, RequestInit];
    expect(url).toBe('/api/v1/tunnels/provision');
    expect(JSON.parse(String(init.body))).toEqual({
      name: 'node-9',
      credentialId: 'cf_cred',
      zoneId: 'zone-1',
      subdomain: 'hub-a',
      originPort: 8880,
    });
    expect(toCreatePayload(ready)).toMatchObject({ accessMode: 'tunnel', tunnelId: 'tn_new' });
  });

  it('非新建隧道原样返回，不发请求', async () => {
    const fetchMock = vi.fn();
    vi.stubGlobal('fetch', fetchMock);
    const existing = draft({ accessMode: 'tunnel', tunnelId: 't1' });
    expect(await materializeTunnelDraft(existing, [])).toBe(existing);
    expect(fetchMock).not.toHaveBeenCalled();
  });
});

