import { beforeAll, beforeEach, describe, expect, it } from 'vitest';
import type { CfFetch, CfFetchResult } from '../src/lib/cf-dns';
import { authHeaders, loginAsAdmin, makeTestContext } from './helpers/context';

/**
 * ADR-0026：面板经 Cloudflare API 建隧道 / 导入 / 清理。全部走注入的假 Cloudflare，不联网。
 * 覆盖：凭据隧道能力探测、一键建隧道（成功、同名预检、各步失败补偿、无权限）、
 * 远端列表过滤、导入、删除清理（托管 / 导入 / 手工 / 活跃连接）、托管隧道禁止改域名。
 */

const TOKEN = 'cf-api-token-0123456789abcdef';
const CF_ACCOUNT = 'acc-cf-1';
const ZONE_ID = 'zone-1';
const ZONE = 'example.com';
const RUN_TOKEN = 'eyJhIjoicnVuLXRva2VuLWZvci10ZXN0In0';

type Step = 'probe' | 'create' | 'ingress' | 'dns' | 'token' | 'deleteTunnel' | 'deleteDns';

interface RemoteTunnel {
  id: string;
  name: string;
  status: string;
  remote_config: boolean;
  ingress: Array<{ hostname?: string; service: string }>;
}

interface FakeCf {
  fail: Partial<Record<Step, { status: number; body: unknown }>>;
  createReturnsToken: boolean;
  existingRecords: Array<{ id: string; type: string; name: string; content: string }>;
  tunnels: Map<string, RemoteTunnel>;
  records: Map<string, Record<string, unknown>>;
  calls: Array<{ method: string; path: string; body?: unknown }>;
  seq: number;
}

function freshCf(): FakeCf {
  return {
    fail: {},
    createReturnsToken: true,
    existingRecords: [],
    tunnels: new Map(),
    records: new Map(),
    calls: [],
    seq: 0,
  };
}

let cf = freshCf();

function ok(result: unknown, extra: Record<string, unknown> = {}): CfFetchResult {
  return { status: 200, body: { success: true, errors: [], result, ...extra } as CfFetchResult['body'] };
}

function failure(step: Step): CfFetchResult | null {
  const f = cf.fail[step];
  return f ? { status: f.status, body: f.body as CfFetchResult['body'] } : null;
}

const fakeFetch: CfFetch = async (url, init) => {
  const u = new URL(url);
  const path = u.pathname.replace('/client/v4', '');
  const method = (init.method ?? 'GET').toUpperCase();
  const body = typeof init.body === 'string' ? JSON.parse(init.body) : undefined;
  cf.calls.push({ method, path, body });

  if (path === '/zones' && method === 'GET') {
    return ok([{ id: ZONE_ID, name: ZONE, status: 'active', account: { id: CF_ACCOUNT, name: '主账号' } }], {
      result_info: { page: 1, total_pages: 1 },
    });
  }
  const zoneRecords = /^\/zones\/([^/]+)\/dns_records(?:\/([^/]+))?$/.exec(path);
  if (zoneRecords) {
    const recordId = zoneRecords[2];
    if (method === 'GET' && !recordId) {
      const name = u.searchParams.get('name');
      return ok(cf.existingRecords.filter((r) => !name || r.name === name));
    }
    if (method === 'POST') {
      const fail = failure('dns');
      if (fail) return fail;
      const id = `rec-${++cf.seq}`;
      cf.records.set(id, { id, ...body });
      return ok({ id, ...body });
    }
    if (method === 'DELETE' && recordId) {
      const fail = failure('deleteDns');
      if (fail) return fail;
      cf.records.delete(recordId);
      return ok({ id: recordId });
    }
  }
  const tunnelPath = /^\/accounts\/([^/]+)\/cfd_tunnel(?:\/([^/]+))?(?:\/(configurations|token))?$/.exec(path);
  if (tunnelPath) {
    const [, accountId, tunnelId, sub] = tunnelPath;
    if (accountId !== CF_ACCOUNT) return { status: 403, body: { success: false, errors: [{ code: 10000, message: 'Authentication error' }] } };
    if (!tunnelId && method === 'GET') {
      const fail = failure('probe');
      if (fail) return fail;
      return ok([...cf.tunnels.values()].map(({ ingress: _i, ...rest }) => rest));
    }
    if (!tunnelId && method === 'POST') {
      const fail = failure('create');
      if (fail) return fail;
      const id = `cf-tn-${++cf.seq}`;
      cf.tunnels.set(id, { id, name: body.name, status: 'inactive', remote_config: true, ingress: [] });
      return ok({ id, name: body.name, ...(cf.createReturnsToken ? { token: RUN_TOKEN } : {}) });
    }
    const tunnel = tunnelId ? cf.tunnels.get(tunnelId) : undefined;
    if (!tunnel) return { status: 404, body: { success: false, errors: [{ code: 1003, message: 'tunnel not found' }] } };
    if (sub === 'configurations' && method === 'PUT') {
      const fail = failure('ingress');
      if (fail) return fail;
      tunnel.ingress = body.config.ingress;
      return ok({ config: body.config });
    }
    if (sub === 'configurations' && method === 'GET') return ok({ config: { ingress: tunnel.ingress } });
    if (sub === 'token' && method === 'GET') {
      const fail = failure('token');
      if (fail) return fail;
      return ok(RUN_TOKEN);
    }
    if (!sub && method === 'GET') return ok({ ...tunnel });
    if (!sub && method === 'DELETE') {
      const fail = failure('deleteTunnel');
      if (fail) return fail;
      cf.tunnels.delete(tunnel.id);
      return ok({ id: tunnel.id });
    }
  }
  return { status: 404, body: { success: false, errors: [{ message: `unmocked ${method} ${path}` }] } };
};

const ctx = makeTestContext(fakeFetch);
let cookie: string;

beforeAll(async () => {
  cookie = await loginAsAdmin(ctx);
});

beforeEach(async () => {
  cf = freshCf();
  ctx.tunnels.rows.clear();
  await ctx.settings.remove('cf_dns_accounts');
});

function req(path: string, init: { method?: string; body?: unknown } = {}) {
  return ctx.app.request(
    `/api/v1${path}`,
    {
      method: init.method ?? 'GET',
      headers: authHeaders(cookie),
      ...(init.body !== undefined ? { body: JSON.stringify(init.body) } : {}),
    },
    ctx.env,
  );
}

async function addCredential(): Promise<string> {
  const res = await req('/cf-dns/accounts', { method: 'POST', body: { name: '主凭据', token: TOKEN } });
  expect(res.status).toBe(201);
  return ((await res.json()) as { account: { id: string } }).account.id;
}

async function provision(credentialId: string, subdomain = 'hub-a') {
  return req('/tunnels/provision', {
    method: 'POST',
    body: { name: '东京', credentialId, zoneId: ZONE_ID, subdomain, originPort: 8880 },
  });
}

function cfMutations() {
  return cf.calls.filter((call) => call.method !== 'GET');
}

describe('凭据隧道能力探测', () => {
  it('有隧道权限：账号与 Zone 选项都标记 tunnelCapable，并记录 Cloudflare 账号 ID', async () => {
    await addCredential();
    const accounts = (await (await req('/cf-dns/accounts')).json()) as {
      accounts: Array<{ tunnelCapable: boolean; zones: Array<{ cfAccountId?: string }> }>;
    };
    expect(accounts.accounts[0]!.tunnelCapable).toBe(true);
    expect(accounts.accounts[0]!.zones[0]!.cfAccountId).toBe(CF_ACCOUNT);
    const zones = (await (await req('/cf-dns/zones')).json()) as {
      zones: Array<{ tunnelCapable: boolean }>;
    };
    expect(zones.zones[0]!.tunnelCapable).toBe(true);
  });

  it('隧道接口 403：凭据照常保存，但 tunnelCapable=false，建隧道返回 cf_tunnel_not_capable', async () => {
    cf.fail.probe = { status: 403, body: { success: false, errors: [{ code: 10000, message: 'Authentication error' }] } };
    const id = await addCredential();
    const accounts = (await (await req('/cf-dns/accounts')).json()) as {
      accounts: Array<{ tunnelCapable: boolean }>;
    };
    expect(accounts.accounts[0]!.tunnelCapable).toBe(false);
    const res = await provision(id);
    expect(res.status).toBe(400);
    expect(((await res.json()) as { error: { code: string } }).error.code).toBe('cf_tunnel_not_capable');
    expect(cfMutations()).toEqual([]);
  });
});

describe('一键建隧道', () => {
  it('建远程托管隧道 → 回环 ingress → 代理 CNAME → Token 加密落库且不回显', async () => {
    const id = await addCredential();
    const res = await provision(id);
    expect(res.status).toBe(201);
    const text = await res.text();
    expect(text).not.toContain(RUN_TOKEN);
    const tunnel = (JSON.parse(text) as {
      tunnel: { id: string; hostname: string; managed: boolean; hasDnsRecord: boolean; cfTunnelId: string };
    }).tunnel;
    expect(tunnel).toMatchObject({ hostname: `hub-a.${ZONE}`, managed: true, hasDnsRecord: true, credentialId: id });

    const created = cf.calls.find((call) => call.method === 'POST' && call.path.endsWith('/cfd_tunnel'));
    expect(created?.body).toEqual({ name: `khc-hub-a.${ZONE}`, config_src: 'cloudflare' });
    const remote = cf.tunnels.get(tunnel.cfTunnelId)!;
    expect(remote.ingress).toEqual([
      { hostname: `hub-a.${ZONE}`, service: 'http://127.0.0.1:8880', originRequest: {} },
      { service: 'http_status:404' },
    ]);
    const [record] = [...cf.records.values()];
    expect(record).toMatchObject({
      type: 'CNAME',
      name: `hub-a.${ZONE}`,
      content: `${tunnel.cfTunnelId}.cfargotunnel.com`,
      proxied: true,
    });
    // 建隧道响应自带 token 时不再单独取
    expect(cf.calls.some((call) => call.path.endsWith('/token'))).toBe(false);

    const row = ctx.tunnels.rows.get(tunnel.id)!;
    expect(row.tokenEnc).not.toContain(RUN_TOKEN);
    expect(row).toMatchObject({ cfAccountId: CF_ACCOUNT, credentialId: id, zoneId: ZONE_ID });

    // 节点引用后 endpoint 由隧道域名推导
    const node = await req('/nodes', {
      method: 'POST',
      body: { name: '隧道节点', endpoint: 'https://placeholder.example.com', accessMode: 'tunnel', tunnelId: tunnel.id },
    });
    expect(((await node.json()) as { node: { endpoint: string } }).node.endpoint).toBe(`https://hub-a.${ZONE}`);
  });

  it('建隧道响应不带 token 时改用 GET /token', async () => {
    cf.createReturnsToken = false;
    const id = await addCredential();
    expect((await provision(id)).status).toBe(201);
    expect(cf.calls.some((call) => call.method === 'GET' && call.path.endsWith('/token'))).toBe(true);
  });

  it('子域名已有解析记录：409，且不在 Cloudflare 建任何东西', async () => {
    const id = await addCredential();
    cf.existingRecords = [{ id: 'old', type: 'A', name: `hub-a.${ZONE}`, content: '198.51.100.1' }];
    const res = await provision(id);
    expect(res.status).toBe(409);
    expect(cfMutations()).toEqual([]);
    expect(ctx.tunnels.rows.size).toBe(0);
  });

  it('面板已有同域名隧道：409，不调用 Cloudflare 写接口', async () => {
    const id = await addCredential();
    expect((await provision(id)).status).toBe(201);
    const before = cfMutations().length;
    expect((await provision(id)).status).toBe(409);
    expect(cfMutations().length).toBe(before);
  });

  for (const step of ['ingress', 'dns', 'token'] as const) {
    it(`第 ${step} 步失败：逆序删除已建的 CNAME 与隧道，不留面板行`, async () => {
      const id = await addCredential();
      if (step === 'token') cf.createReturnsToken = false;
      cf.fail[step] = { status: 500, body: { success: false, errors: [{ code: 1, message: `${step} boom` }] } };
      const res = await provision(id);
      expect(res.status).toBe(502);
      expect(cf.tunnels.size).toBe(0);
      expect(cf.records.size).toBe(0);
      expect(ctx.tunnels.rows.size).toBe(0);
      const deletes = cfMutations().filter((call) => call.method === 'DELETE');
      expect(deletes.some((call) => call.path.includes('/cfd_tunnel/'))).toBe(true);
      expect(deletes.some((call) => call.path.includes('/dns_records/'))).toBe(step === 'token');
    });
  }
});

describe('远端列表与导入', () => {
  function seedRemote() {
    cf.tunnels.set('t-loop', {
      id: 't-loop', name: 'home', status: 'healthy', remote_config: true,
      ingress: [{ hostname: `home.${ZONE}`, service: 'http://localhost:9000' }, { service: 'http_status:404' }],
    });
    cf.tunnels.set('t-https', {
      id: 't-https', name: 'web', status: 'healthy', remote_config: true,
      ingress: [{ hostname: `web.${ZONE}`, service: 'https://127.0.0.1:443' }, { service: 'http_status:404' }],
    });
    cf.tunnels.set('t-local', { id: 't-local', name: 'legacy', status: 'down', remote_config: false, ingress: [] });
  }

  it('只把「远程托管 + 单条回环 ingress」标为可导入', async () => {
    const id = await addCredential();
    seedRemote();
    const res = await req(`/tunnels/remote?credentialId=${id}`);
    expect(res.status).toBe(200);
    const list = ((await res.json()) as {
      tunnels: Array<{ cfTunnelId: string; importable: boolean; hostname: string | null; originPort: number | null }>;
    }).tunnels;
    const byId = Object.fromEntries(list.map((t) => [t.cfTunnelId, t]));
    expect(byId['t-loop']).toMatchObject({ importable: true, hostname: `home.${ZONE}`, originPort: 9000 });
    expect(byId['t-https']!.importable).toBe(false);
    expect(byId['t-local']!.importable).toBe(false);
  });

  it('导入：Worker 取 Token 落库，不建 DNS；再次列出标记已导入；不可导入的返回 400', async () => {
    const id = await addCredential();
    seedRemote();
    const res = await req('/tunnels/import', {
      method: 'POST',
      body: { credentialId: id, cfAccountId: CF_ACCOUNT, cfTunnelId: 't-loop' },
    });
    expect(res.status).toBe(201);
    const text = await res.text();
    expect(text).not.toContain(RUN_TOKEN);
    expect(JSON.parse(text).tunnel).toMatchObject({
      hostname: `home.${ZONE}`, originPort: 9000, managed: true, hasDnsRecord: false, name: 'home',
    });
    expect(cf.records.size).toBe(0);

    const list = ((await (await req(`/tunnels/remote?credentialId=${id}`)).json()) as {
      tunnels: Array<{ cfTunnelId: string; imported: boolean }>;
    }).tunnels;
    expect(list.find((t) => t.cfTunnelId === 't-loop')!.imported).toBe(true);

    const bad = await req('/tunnels/import', {
      method: 'POST',
      body: { credentialId: id, cfAccountId: CF_ACCOUNT, cfTunnelId: 't-https' },
    });
    expect(bad.status).toBe(400);
    const again = await req('/tunnels/import', {
      method: 'POST',
      body: { credentialId: id, cfAccountId: CF_ACCOUNT, cfTunnelId: 't-loop' },
    });
    expect(again.status).toBe(409);
  });
});

describe('删除与清理', () => {
  it('托管隧道 cleanup=1：删 Cloudflare 隧道与面板代建 CNAME', async () => {
    const id = await addCredential();
    const tunnel = ((await (await provision(id)).json()) as { tunnel: { id: string } }).tunnel;
    const res = await req(`/tunnels/${tunnel.id}?cleanup=1`, { method: 'DELETE' });
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ ok: true, cleaned: true });
    expect(cf.tunnels.size).toBe(0);
    expect(cf.records.size).toBe(0);
    expect(ctx.tunnels.rows.size).toBe(0);
  });

  it('隧道仍有活跃连接：409，面板行保留，CNAME 不动', async () => {
    const id = await addCredential();
    const tunnel = ((await (await provision(id)).json()) as { tunnel: { id: string } }).tunnel;
    cf.fail.deleteTunnel = {
      status: 400,
      body: { success: false, errors: [{ code: 1022, message: 'Cannot delete tunnel because it has active connections' }] },
    };
    const res = await req(`/tunnels/${tunnel.id}?cleanup=1`, { method: 'DELETE' });
    expect(res.status).toBe(409);
    expect(((await res.json()) as { error: { code: string } }).error.code).toBe('cf_tunnel_active');
    expect(ctx.tunnels.rows.size).toBe(1);
    expect(cf.records.size).toBe(1);
  });

  it('不带 cleanup：只删面板行，Cloudflare 侧不动', async () => {
    const id = await addCredential();
    const tunnel = ((await (await provision(id)).json()) as { tunnel: { id: string } }).tunnel;
    const before = cfMutations().length;
    const res = await req(`/tunnels/${tunnel.id}`, { method: 'DELETE' });
    expect(await res.json()).toEqual({ ok: true, cleaned: false });
    expect(cfMutations().length).toBe(before);
    expect(cf.tunnels.size).toBe(1);
  });

  it('手工填 Token 的隧道即使 cleanup=1 也不调用 Cloudflare', async () => {
    const created = await req('/tunnels', {
      method: 'POST',
      body: { name: '手工', hostname: `manual.${ZONE}`, originPort: 8880, token: 'manual-token-0123456789abcdef' },
    });
    const tunnel = ((await created.json()) as { tunnel: { id: string; managed: boolean } }).tunnel;
    expect(tunnel).toMatchObject({ managed: false, credentialId: null });
    const res = await req(`/tunnels/${tunnel.id}?cleanup=1`, { method: 'DELETE' });
    expect(await res.json()).toEqual({ ok: true, cleaned: false });
    expect(cf.calls).toEqual([]);
  });

  it('导入的隧道 cleanup=1：只删隧道，不删 DNS', async () => {
    const id = await addCredential();
    cf.tunnels.set('t-loop', {
      id: 't-loop', name: 'home', status: 'inactive', remote_config: true,
      ingress: [{ hostname: `home.${ZONE}`, service: 'http://127.0.0.1:8880' }, { service: 'http_status:404' }],
    });
    const imported = await req('/tunnels/import', {
      method: 'POST',
      body: { credentialId: id, cfAccountId: CF_ACCOUNT, cfTunnelId: 't-loop' },
    });
    const tunnel = ((await imported.json()) as { tunnel: { id: string } }).tunnel;
    await req(`/tunnels/${tunnel.id}?cleanup=1`, { method: 'DELETE' });
    expect(cf.tunnels.size).toBe(0);
    expect(cfMutations().some((call) => call.path.includes('/dns_records/'))).toBe(false);
  });
});

describe('托管隧道的编辑限制', () => {
  it('只能改名称；改域名 / 端口 / Token 返回 400', async () => {
    const id = await addCredential();
    const tunnel = ((await (await provision(id)).json()) as { tunnel: { id: string } }).tunnel;
    const renamed = await req(`/tunnels/${tunnel.id}`, { method: 'PATCH', body: { name: '改名' } });
    expect(renamed.status).toBe(200);
    for (const body of [{ hostname: `other.${ZONE}` }, { originPort: 9001 }, { token: 'rotated-token-0123456789abc' }]) {
      const res = await req(`/tunnels/${tunnel.id}`, { method: 'PATCH', body });
      expect(res.status).toBe(400);
    }
  });
});

describe('Tunnel 节点卸载命令', () => {
  it('system 模式卸载后注销 cloudflared，保证随后能清理 Cloudflare 侧隧道', async () => {
    const id = await addCredential();
    const tunnel = ((await (await provision(id)).json()) as { tunnel: { id: string } }).tunnel;
    const node = ((await (
      await req('/nodes', {
        method: 'POST',
        body: { name: '隧道节点', endpoint: 'https://placeholder.example.com', accessMode: 'tunnel', tunnelId: tunnel.id },
      })
    ).json()) as { node: { id: string } }).node;
    const res = await req(`/nodes/${node.id}/agent/uninstall-command`, {
      method: 'POST',
      body: {
        mode: 'system',
        packageUrl: 'https://downloads.example.com/khc-agent/khc-agent-0.1.0.tar.gz',
        sha256: 'a'.repeat(64),
      },
    });
    expect(res.status).toBe(200);
    const script = ((await res.json()) as { script?: string }).script ?? '';
    const uninstallAt = script.indexOf('./uninstall.sh');
    const cloudflaredAt = script.indexOf('sudo cloudflared service uninstall');
    expect(uninstallAt).toBeGreaterThan(-1);
    expect(cloudflaredAt).toBeGreaterThan(uninstallAt);
  });
});
