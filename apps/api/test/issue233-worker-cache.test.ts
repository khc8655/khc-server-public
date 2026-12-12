import { afterEach, describe, expect, it, vi } from 'vitest';
import { D1AppConfigRepo } from '../src/db/d1/apps';
import { D1AuditRepo } from '../src/db/d1/audit';
import { D1CertificateRepo } from '../src/db/d1/certs';
import { D1NodeRepo } from '../src/db/d1/nodes';
import { D1SettingsRepo } from '../src/db/d1/settings';
import { resolveSecretRefsPair } from '../src/lib/secret-refs';
import {
  getCachedAdapters,
  getCertsCached,
  invalidateCertsCache,
  observeNodeAgentVersion,
  setCachedAdapters,
} from '../src/routes/helpers';
import { authHeaders, loginAsAdmin, makeTestContext } from './helpers/context';
import { applyMigrations, openRawDatabase, toD1, type RawDatabase } from './helpers/sqlite-d1';

const MASTER_KEY = 'issue233-test-master-key-0123456789abcdef';

let raw: RawDatabase | null = null;

afterEach(() => {
  raw?.close();
  raw = null;
});

function bootSqlite() {
  raw = openRawDatabase();
  applyMigrations(raw);
  return { raw, db: toD1(raw) };
}

describe('#233 Worker/D1 写路径与缓存优化', () => {
  it('R3：observeNodeAgentVersion 在 Agent 版本变更时自动作废 /adapters 缓存', () => {
    const ctx = makeTestContext();
    observeNodeAgentVersion(ctx, 'node_1', '0.23.0');
    setCachedAdapters(ctx, 'node_1', [{ name: 'caddy-site' }]);
    expect(getCachedAdapters(ctx, 'node_1')).toEqual([{ name: 'caddy-site' }]);

    // 同版本命中缓存
    observeNodeAgentVersion(ctx, 'node_1', '0.23.0');
    expect(getCachedAdapters(ctx, 'node_1')).toEqual([{ name: 'caddy-site' }]);

    // 升级到新版本后立刻失效
    observeNodeAgentVersion(ctx, 'node_1', '0.23.1');
    expect(getCachedAdapters(ctx, 'node_1')).toBeNull();
  });

  it('O5：D1AppConfigRepo.put 带 baseRev + audit 单批原子落库，409 冲突不写脏 revision 与 audit', async () => {
    const { db } = bootSqlite();
    const nodes = new D1NodeRepo(db);
    const apps = new D1AppConfigRepo(db, MASTER_KEY);
    const audit = new D1AuditRepo(db);
    const node = await nodes.create({
      name: 'n1',
      endpoint: 'https://203.0.113.10:2083',
      tokenEnc: 'enc-token',
    });

    const first = await apps.put(node.id, 'caddy-site', {
      schemaVersion: 1,
      config: { sites: [{ name: 'a' }] },
      actor: 'admin',
      baseRev: 0,
      audit: { actor: 'admin', nodeId: node.id, app: 'caddy-site', action: 'app.config.put' },
    });
    expect(first.rev).toBe(1);

    const second = await apps.put(node.id, 'caddy-site', {
      schemaVersion: 1,
      config: { sites: [{ name: 'b' }] },
      actor: 'admin',
      baseRev: 1,
      audit: { actor: 'admin', nodeId: node.id, app: 'caddy-site', action: 'app.config.put' },
    });
    expect(second.rev).toBe(2);

    // 过期的 baseRev=1 必须 409，且不新增 revision 或 audit
    await expect(
      apps.put(node.id, 'caddy-site', {
        schemaVersion: 1,
        config: { sites: [{ name: 'stale' }] },
        actor: 'admin',
        baseRev: 1,
        audit: { actor: 'admin', nodeId: node.id, app: 'caddy-site', action: 'app.config.put' },
      }),
    ).rejects.toMatchObject({ status: 409, code: 'conflict' });

    const revisions = await apps.listRevisions(node.id, 'caddy-site');
    expect(revisions.map((r) => r.rev)).toEqual([2, 1]);
    const logs = await audit.list({ nodeId: node.id, limit: 10 });
    expect(logs).toHaveLength(2);
    expect(logs[0]?.detail).toEqual({ rev: 2 });
  });

  it('O6：markAppliedWithAudit 单批更新 applied_rev 并落审计，且 resolveSecretRefsPair 走单次 IN 查询', async () => {
    const { db } = bootSqlite();
    const nodes = new D1NodeRepo(db);
    const apps = new D1AppConfigRepo(db, MASTER_KEY);
    const audit = new D1AuditRepo(db);
    const certs = new D1CertificateRepo(db, MASTER_KEY);
    const settings = new D1SettingsRepo(db, MASTER_KEY);
    const node = await nodes.create({
      name: 'n1',
      endpoint: 'https://203.0.113.10:2083',
      tokenEnc: 'enc-token',
    });

    await apps.put(node.id, 'caddy-site', {
      schemaVersion: 1,
      config: { sites: [] },
      actor: 'admin',
    });
    await apps.setLastApplyError(node.id, 'caddy-site', {
      code: 'apply_failed',
      message: 'boom',
      at: 100,
    });
    await apps.markAppliedWithAudit(node.id, 'caddy-site', 1, {
      actor: 'admin',
      nodeId: node.id,
      app: 'caddy-site',
      action: 'app.apply',
      detail: { rev: 1 },
    });

    const updated = await apps.get(node.id, 'caddy-site');
    expect(updated?.appliedRev).toBe(1);
    expect(updated?.lastApplyError).toBeNull();
    const logs = await audit.list({ nodeId: node.id, limit: 5 });
    expect(logs[0]?.action).toBe('app.apply');

    const c1 = await certs.create({
      name: 'c1',
      domains: ['a.example.com'],
      issuer: 'acme',
      notAfter: null,
      certPem: '-----BEGIN CERTIFICATE-----\nAAA\n-----END CERTIFICATE-----',
      keyPem: '-----BEGIN PRIVATE KEY-----\nKKK\n-----END PRIVATE KEY-----',
      sourceNodeId: null,
    });
    const c2 = await certs.create({
      name: 'c2',
      domains: ['b.example.com'],
      issuer: 'acme',
      notAfter: null,
      certPem: '-----BEGIN CERTIFICATE-----\nBBB\n-----END CERTIFICATE-----',
      keyPem: '-----BEGIN PRIVATE KEY-----\nMMM\n-----END PRIVATE KEY-----',
      sourceNodeId: null,
    });
    await settings.put('dns.cf', { token: 'cf-secret' });

    const materialsByIdsSpy = vi.spyOn(certs, 'materialsByIds');
    const getValuesSpy = vi.spyOn(settings, 'getValues');
    const ctx = makeTestContext();
    const customDeps = { ...ctx, certs, settings };

    const [resolvedParams, resolvedConfig] = await resolveSecretRefsPair(
      customDeps,
      { cert: { $cert: c1.id }, dns: { $dnsCred: 'dns.cf' } },
      { sites: [{ tls: { $cert: c1.id } }, { tls: { $cert: c2.id } }] },
    );
    expect(materialsByIdsSpy).toHaveBeenCalledTimes(1);
    expect(getValuesSpy).toHaveBeenCalledTimes(1);
    expect((resolvedParams as { dns: { token: string } }).dns.token).toBe('cf-secret');
    expect((resolvedConfig as { sites: Array<{ tls: { domains: string[] } }> }).sites[1]?.tls.domains).toEqual([
      'b.example.com',
    ]);
  });

  it('O10 & O11：certs.list 5s 缓存可复用与失效，单应用 GET 命中配置时不先查 nodes 表', async () => {
    const ctx = makeTestContext();
    const { app, env } = ctx;
    const listSpy = vi.spyOn(ctx.certs, 'list');
    await getCertsCached(ctx);
    await getCertsCached(ctx);
    expect(listSpy).toHaveBeenCalledTimes(1);
    invalidateCertsCache(ctx);
    await getCertsCached(ctx);
    expect(listSpy).toHaveBeenCalledTimes(2);

    const cookie = await loginAsAdmin(ctx);
    const node = await ctx.nodes.create({
      name: 'n1',
      endpoint: 'https://203.0.113.10:2083',
      tokenEnc: 'enc',
    });
    await ctx.apps.put(node.id, 'wireguard', {
      schemaVersion: 1,
      config: { enabled: true },
      actor: 'admin',
    });

    const nodeGetSpy = vi.spyOn(ctx.nodes, 'get');
    const res = await app.request(
      `/api/v1/nodes/${node.id}/apps/wireguard`,
      { headers: authHeaders(cookie) },
      env,
    );
    expect(res.status).toBe(200);
    expect(nodeGetSpy).not.toHaveBeenCalled();

    // 不存在的节点仍返回 404 节点不存在
    const missing = await app.request(
      '/api/v1/nodes/node_missing/apps/wireguard',
      { headers: authHeaders(cookie) },
      env,
    );
    expect(missing.status).toBe(404);
  });
});
