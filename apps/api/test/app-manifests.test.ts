import { createHash } from 'node:crypto';
import { beforeEach, describe, expect, it } from 'vitest';
import { resetRateLimitForTests } from '../src/lib/rate-limit';
import { BuiltinAppManifestRepo } from '../src/lib/builtin-app-manifests';
import { authHeaders, loginAsAdmin, makeTestContext } from './helpers/context';

const INSTALL = '#!/usr/bin/env bash\necho KHC_RESULT={}\n';
const UNINSTALL = '#!/usr/bin/env bash\necho removed\n';
const sha = (text: string) => createHash('sha256').update(text).digest('hex');

function v2Definition(overrides: Record<string, unknown> = {}): import('@khc/contracts').AppManifestAnyDefinition {
  return {
    schema: 2,
    name: '测试应用',
    version: '0.1.0',
    runtime: { mode: 'create', user: 'khc-app-test', linger: true },
    params: [{ key: 'port', type: 'integer', default: 3425 }],
    scripts: { install: INSTALL, uninstall: UNINSTALL },
    sha256: { install: sha(INSTALL), uninstall: sha(UNINSTALL) },
    writes: ['~/.local/share/khc-apps/test'],
    ...overrides,
  } as import('@khc/contracts').AppManifestAnyDefinition;
}

beforeEach(() => resetRateLimitForTests());

describe('全局应用清单只读目录 /app-manifests（R1 / B3）', () => {
  it('未登录不能读取目录或凭据状态', async () => {
    const ctx = makeTestContext();
    expect((await ctx.app.request('/api/v1/app-manifests', {}, ctx.env)).status).toBe(401);
    expect((await ctx.app.request('/api/v1/app-manifests/demo/secrets', {}, ctx.env)).status).toBe(401);
  });

  it('BuiltinAppManifestRepo 从仓库索引加载 schema=2 清单且返回防御性拷贝', async () => {
    const repo = new BuiltinAppManifestRepo();
    const list = await repo.list();
    expect(list.length).toBeGreaterThan(0);
    for (const item of list) {
      expect(item.invalid).toBeUndefined();
      expect(item.manifest?.schema).toBe(2);
    }
    const first = list[0]!;
    first.manifest!.writes.push('/tmp/mutated');
    const reread = await repo.get(first.id);
    expect(reread?.manifest?.writes).not.toContain('/tmp/mutated');
    expect(await repo.get('not-found-app')).toBeNull();
  });

  it('GET /app-manifests 与 GET /app-manifests/:id/secrets 正常返回（value 绝不回显）', async () => {
    const ctx = makeTestContext();
    const cookie = await loginAsAdmin(ctx);
    await ctx.appManifests.create({
      id: 'sec-demo',
      enabled: true,
      manifest: v2Definition({ secrets: [{ name: 'api_key', label: 'API Key', hint: '只写凭据' }] }),
    });
    await ctx.settings.put('app.sec-demo.api_key', {
      value: 'super-secret-value',
      allowHosts: ['api.example.com'],
    });

    const listRes = await ctx.app.request(
      '/api/v1/app-manifests',
      { headers: authHeaders(cookie) },
      ctx.env,
    );
    expect(listRes.status).toBe(200);
    const listBody = (await listRes.json()) as { appManifests: Array<{ id: string }> };
    expect(listBody.appManifests.map((item) => item.id)).toContain('sec-demo');

    const secRes = await ctx.app.request(
      '/api/v1/app-manifests/sec-demo/secrets',
      { headers: authHeaders(cookie) },
      ctx.env,
    );
    expect(secRes.status).toBe(200);
    const secText = await secRes.text();
    expect(secText).not.toContain('super-secret-value');
    expect(JSON.parse(secText)).toMatchObject({
      secrets: [
        {
          name: 'api_key',
          label: 'API Key',
          configured: true,
          allowHosts: ['api.example.com'],
        },
      ],
    });
    expect(
      (
        await ctx.app.request(
          '/api/v1/app-manifests/missing-id/secrets',
          { headers: authHeaders(cookie) },
          ctx.env,
        )
      ).status,
    ).toBe(404);
  });

  it('已下线在线写入口：POST / PUT / DELETE /app-manifests 一律返回 404', async () => {
    const ctx = makeTestContext();
    const cookie = await loginAsAdmin(ctx);
    await ctx.appManifests.create({ id: 'test-app', enabled: true, manifest: v2Definition() });

    const postRes = await ctx.app.request(
      '/api/v1/app-manifests',
      {
        method: 'POST',
        headers: authHeaders(cookie),
        body: JSON.stringify({ id: 'new-app', manifest: v2Definition() }),
      },
      ctx.env,
    );
    expect(postRes.status).toBe(404);

    const putRes = await ctx.app.request(
      '/api/v1/app-manifests/test-app',
      {
        method: 'PUT',
        headers: authHeaders(cookie),
        body: JSON.stringify({ manifest: v2Definition() }),
      },
      ctx.env,
    );
    expect(putRes.status).toBe(404);

    const delRes = await ctx.app.request(
      '/api/v1/app-manifests/test-app',
      { method: 'DELETE', headers: authHeaders(cookie) },
      ctx.env,
    );
    expect(delRes.status).toBe(404);
    expect(ctx.audit.entries.some((e) => e.action.startsWith('appManifest.'))).toBe(false);
  });
});
