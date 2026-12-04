import crypto, { createHash } from 'node:crypto';
import { beforeEach, describe, expect, it } from 'vitest';
import { AGENT_MANIFEST_FEATURES } from '@khc/contracts';
import { canonicalManifestPayload } from '../src/lib/agent-releases';
import { buildAppManifestSignPayload } from '../src/lib/builtin-app-manifests';
import { resetRateLimitForTests } from '../src/lib/rate-limit';
import { authHeaders, createNode, loginAsAdmin, makeTestContext } from './helpers/context';

const INSTALL = '#!/usr/bin/env bash\necho KHC_RESULT={}\n';
const UNINSTALL = '#!/usr/bin/env bash\necho removed\n';
const UPGRADE = '#!/usr/bin/env bash\necho upgraded\n';
const sha = (text: string) => createHash('sha256').update(text).digest('hex');

function definition(
  overrides: Record<string, unknown> = {},
): import('@khc/contracts').AppManifestAnyDefinition {
  return {
    schema: 2,
    name: '测试应用',
    version: '0.2.0',
    runtime: { mode: 'root', linger: true },
    params: [],
    scripts: { install: INSTALL, uninstall: UNINSTALL, upgrade: UPGRADE },
    sha256: { install: sha(INSTALL), uninstall: sha(UNINSTALL), upgrade: sha(UPGRADE) },
    writes: [],
    ...overrides,
  } as import('@khc/contracts').AppManifestAnyDefinition;
}

function createDefinition(): import('@khc/contracts').AppManifestAnyDefinition {
  return definition({ runtime: { mode: 'create', user: 'khc-app-x', linger: true } });
}

function makeEd25519Pair() {
  const { publicKey, privateKey } = crypto.generateKeyPairSync('ed25519');
  const spki = publicKey.export({ format: 'der', type: 'spki' });
  const pubB64 = spki.subarray(spki.length - 32).toString('base64');
  return { pubB64, privateKey };
}

async function signEnvelope(
  id: string,
  manifest: import('@khc/contracts').AppManifestAnyDefinition,
  privateKey: ReturnType<typeof makeEd25519Pair>['privateKey'],
) {
  const payload = await buildAppManifestSignPayload(id, manifest);
  const signature = crypto
    .sign(null, Buffer.from(canonicalManifestPayload(payload), 'utf8'), privateKey)
    .toString('base64');
  return { payload, signature };
}

async function setup() {
  const ctx = makeTestContext();
  const cookie = await loginAsAdmin(ctx);
  const { id } = await createNode(ctx, cookie);
  ctx.agent.handler = async (_method, reqPath) => {
    if (reqPath.endsWith('/manifest_preflight')) {
      return {
        status: 200,
        body: {
          ok: true,
          capabilities: { schemas: [2], features: [...AGENT_MANIFEST_FEATURES] },
          checks: [],
          installed: { version: '0.1.0', schema: 2, facts: {} },
        },
      };
    }
    return { status: 200, body: { ok: true, taskId: 'task-1' } };
  };
  return { ctx, cookie, nodeId: id };
}

function actionBody(params: Record<string, unknown>, idempotencyKey = 'idem-manifest-1') {
  return JSON.stringify({ params, idempotencyKey });
}

beforeEach(() => resetRateLimitForTests());

describe('应用清单下发与签名注入：Worker 注入 manifest 与 manifestSignature（R1 / B3）', () => {
  it('带 manifestId 时，Worker 从只读目录取出正文附上，不把 id 直传当成正文', async () => {
    const { ctx, cookie, nodeId } = await setup();
    const manifest = definition();
    await ctx.appManifests.create({ id: 'test-app', manifest, enabled: true });

    const res = await ctx.app.request(
      `/api/v1/nodes/${nodeId}/apps/app-catalog/manifest_install`,
      {
        method: 'POST',
        headers: authHeaders(cookie),
        body: actionBody({ manifestId: 'test-app', values: { port: 3425 }, instance: 'a' }),
      },
      ctx.env,
    );
    expect(res.status).toBe(200);

    const execReq = ctx.agent.requests.find((r) => r.path.endsWith('/manifest_install'));
    const params = (execReq?.body as { params: Record<string, unknown> }).params;
    expect(params.manifest).toEqual(manifest);
    expect(params.manifestId).toBe('test-app');
    expect(params.instance).toBe('a');
  });

  it('已签名的内置清单从 ASSETS 或 APP_MANIFEST_SIGNATURES 注入 manifestSignature（含重放）', async () => {
    const { ctx, cookie, nodeId } = await setup();
    const manifest = createDefinition();
    await ctx.appManifests.create({ id: 'signed-app', manifest, enabled: true });
    const { pubB64, privateKey } = makeEd25519Pair();
    const envSigned = await signEnvelope('signed-app', manifest, privateKey);
    const bundleRaw = JSON.stringify({ version: 1, generatedAt: 1796000000, signatures: { 'signed-app': envSigned } });

    ctx.env.AGENT_RELEASE_PUBKEY = pubB64;
    ctx.env.ENVIRONMENT = 'production';
    ctx.env.ASSETS = {
      fetch: async (req: Request) => {
        if (new URL(req.url).pathname === '/agent/app-manifests-signatures.json') {
          return new Response(bundleRaw, { status: 200, headers: { 'content-type': 'application/json' } });
        }
        return new Response('not found', { status: 404 });
      },
    } as unknown as Fetcher;

    const res1 = await ctx.app.request(
      `/api/v1/nodes/${nodeId}/apps/app-catalog/manifest_install`,
      {
        method: 'POST',
        headers: authHeaders(cookie),
        body: actionBody({ manifestId: 'signed-app', values: {} }, 'idem-sign-1'),
      },
      ctx.env,
    );
    expect(res1.status).toBe(200);
    const exec1 = ctx.agent.requests.filter((r) => r.path.endsWith('/manifest_install')).at(-1);
    expect((exec1?.body as { params: Record<string, unknown> }).params.manifestSignature).toEqual(envSigned);

    // 幂等重放也保留 manifestSignature
    const res2 = await ctx.app.request(
      `/api/v1/nodes/${nodeId}/apps/app-catalog/manifest_install`,
      {
        method: 'POST',
        headers: authHeaders(cookie),
        body: actionBody({ manifestId: 'signed-app', values: {} }, 'idem-sign-1'),
      },
      ctx.env,
    );
    expect(res2.status).toBe(200);
    const exec2 = ctx.agent.requests.filter((r) => r.path.endsWith('/manifest_install')).at(-1);
    expect((exec2?.body as { params: Record<string, unknown> }).params.manifestSignature).toEqual(envSigned);

    // APP_MANIFEST_SIGNATURES fallback 同样在 upgrade/uninstall 生效
    ctx.env.ASSETS = { fetch: async () => new Response('not found', { status: 404 }) } as unknown as Fetcher;
    ctx.env.APP_MANIFEST_SIGNATURES = bundleRaw;
    const upgRes = await ctx.app.request(
      `/api/v1/nodes/${nodeId}/apps/app-catalog/manifest_upgrade`,
      {
        method: 'POST',
        headers: authHeaders(cookie),
        body: actionBody({ manifestId: 'signed-app', values: {} }, 'idem-sign-upg'),
      },
      ctx.env,
    );
    expect(upgRes.status).toBe(200);
    const upgExec = ctx.agent.requests.find((r) => r.path.endsWith('/manifest_upgrade'));
    expect((upgExec?.body as { params: Record<string, unknown> }).params.manifestSignature).toEqual(envSigned);
  });

  it('production 环境缺签名、载荷被篡改或 Ed25519 验签失败时 fail-closed 阻断（不调用 Agent）', async () => {
    const { ctx, cookie, nodeId } = await setup();
    const manifest = createDefinition();
    await ctx.appManifests.create({ id: 'prod-app', manifest, enabled: true });
    const { pubB64, privateKey } = makeEd25519Pair();
    const validEnv = await signEnvelope('prod-app', manifest, privateKey);

    ctx.env.ENVIRONMENT = 'production';
    ctx.env.AGENT_RELEASE_PUBKEY = pubB64;

    const callInstall = (key: string) =>
      ctx.app.request(
        `/api/v1/nodes/${nodeId}/apps/app-catalog/manifest_install`,
        {
          method: 'POST',
          headers: authHeaders(cookie),
          body: actionBody({ manifestId: 'prod-app', values: {} }, key),
        },
        ctx.env,
      );

    // 1. 缺签名束
    const missingRes = await callInstall('prod-miss-1');
    expect(missingRes.status).toBe(503);
    expect(((await missingRes.json()) as { error: { code: string } }).error.code).toBe(
      'app_manifest_signature_missing',
    );
    expect(ctx.agent.requests).toHaveLength(0);

    // 2. 载荷不匹配（例如版本号被改）
    const mismatchEnv = {
      payload: { ...validEnv.payload, version: '9.9.9' },
      signature: validEnv.signature,
    };
    ctx.env.APP_MANIFEST_SIGNATURES = JSON.stringify({
      version: 1,
      signatures: { 'prod-app': mismatchEnv },
    });
    const mismatchRes = await callInstall('prod-mis-1');
    expect(mismatchRes.status).toBe(503);
    expect(((await mismatchRes.json()) as { error: { code: string } }).error.code).toBe(
      'app_manifest_signature_mismatch',
    );
    expect(ctx.agent.requests).toHaveLength(0);

    // 3. Ed25519 签名篡改
    const badSig = Buffer.from(validEnv.signature, 'base64');
    badSig[0] ^= 0xff;
    ctx.env.APP_MANIFEST_SIGNATURES = JSON.stringify({
      version: 1,
      signatures: { 'prod-app': { payload: validEnv.payload, signature: badSig.toString('base64') } },
    });
    const badSigRes = await callInstall('prod-bad-1');
    expect(badSigRes.status).toBe(403);
    expect(((await badSigRes.json()) as { error: { code: string } }).error.code).toBe(
      'app_manifest_signature_invalid',
    );
    expect(ctx.agent.requests).toHaveLength(0);
  });

  it('浏览器直接传 manifest 正文被拒绝，且不调用 Agent', async () => {
    const { ctx, cookie, nodeId } = await setup();
    const res = await ctx.app.request(
      `/api/v1/nodes/${nodeId}/apps/app-catalog/manifest_install`,
      {
        method: 'POST',
        headers: authHeaders(cookie),
        body: actionBody({ manifest: definition(), values: {} }),
      },
      ctx.env,
    );
    expect(res.status).toBe(400);
    expect(ctx.agent.requests).toHaveLength(0);
  });

  it('不存在的 manifestId 返回 404，不调用 Agent', async () => {
    const { ctx, cookie, nodeId } = await setup();
    const res = await ctx.app.request(
      `/api/v1/nodes/${nodeId}/apps/app-catalog/manifest_install`,
      {
        method: 'POST',
        headers: authHeaders(cookie),
        body: actionBody({ manifestId: 'missing', values: {} }),
      },
      ctx.env,
    );
    expect(res.status).toBe(404);
    expect(ctx.agent.requests).toHaveLength(0);
  });

  it('停用的应用不能发起安装', async () => {
    const { ctx, cookie, nodeId } = await setup();
    await ctx.appManifests.create({ id: 'disabled', manifest: definition(), enabled: false });
    const res = await ctx.app.request(
      `/api/v1/nodes/${nodeId}/apps/app-catalog/manifest_install`,
      {
        method: 'POST',
        headers: authHeaders(cookie),
        body: actionBody({ manifestId: 'disabled', values: {} }),
      },
      ctx.env,
    );
    expect(res.status).toBe(400);
    expect(ctx.agent.requests).toHaveLength(0);
  });

  it('create 模式：凭据随请求下发，且不出现在审计里', async () => {
    const { ctx, cookie, nodeId } = await setup();
    await ctx.appManifests.create({
      id: 'create-mode',
      manifest: definition({ runtime: { mode: 'create', linger: true } }),
      enabled: true,
    });
    const res = await ctx.app.request(
      `/api/v1/nodes/${nodeId}/apps/app-catalog/manifest_install`,
      {
        method: 'POST',
        headers: authHeaders(cookie),
        body: actionBody({
          manifestId: 'create-mode',
          values: {},
          runtimeUser: 'khc-app-new',
          runtimePassword: 's3cret-pass',
        }),
      },
      ctx.env,
    );
    expect(res.status).toBe(200);
    const execReq = ctx.agent.requests.find((r) => r.path.endsWith('/manifest_install'));
    const params = (execReq?.body as { params: Record<string, unknown> }).params;
    expect(params.runtimeUser).toBe('khc-app-new');
    expect(params.runtimePassword).toBe('s3cret-pass');
    const auditText = JSON.stringify(ctx.audit.entries);
    expect(auditText).not.toContain('s3cret-pass');
  });

  it('root 模式传凭据被拒绝', async () => {
    const { ctx, cookie, nodeId } = await setup();
    await ctx.appManifests.create({ id: 'root-mode', manifest: definition(), enabled: true });
    const res = await ctx.app.request(
      `/api/v1/nodes/${nodeId}/apps/app-catalog/manifest_install`,
      {
        method: 'POST',
        headers: authHeaders(cookie),
        body: actionBody({
          manifestId: 'root-mode',
          values: {},
          runtimeUser: 'khc-app-x',
          runtimePassword: 'p',
        }),
      },
      ctx.env,
    );
    expect(res.status).toBe(400);
    expect(ctx.agent.requests).toHaveLength(0);
  });

  it('安装时选的运行身份覆盖 manifest 默认值，并显式转发给节点', async () => {
    const { ctx, cookie, nodeId } = await setup();
    await ctx.appManifests.create({ id: 'pick-root', manifest: createDefinition(), enabled: true });
    const res = await ctx.app.request(
      `/api/v1/nodes/${nodeId}/apps/app-catalog/manifest_install`,
      {
        method: 'POST',
        headers: authHeaders(cookie),
        body: actionBody({ manifestId: 'pick-root', values: {}, runtimeMode: 'root' }),
      },
      ctx.env,
    );
    expect(res.status).toBe(200);
    const execReq = ctx.agent.requests.find((r) => r.path.endsWith('/manifest_install'));
    const params = (execReq?.body as { params: Record<string, unknown> }).params;
    expect(params.runtimeMode).toBe('root');
  });

  it('root 安装写审计，记下运行身份', async () => {
    const { ctx, cookie, nodeId } = await setup();
    await ctx.appManifests.create({ id: 'audit-root', manifest: definition(), enabled: true });
    const res = await ctx.app.request(
      `/api/v1/nodes/${nodeId}/apps/app-catalog/manifest_install`,
      {
        method: 'POST',
        headers: authHeaders(cookie),
        body: actionBody({ manifestId: 'audit-root', values: {}, instance: 'a', runtimeMode: 'root' }),
      },
      ctx.env,
    );
    expect(res.status).toBe(200);
    const entry = ctx.audit.entries.find((item) => item.action === 'app-catalog.manifest_install');
    expect(entry?.detail).toMatchObject({
      manifestId: 'audit-root',
      instance: 'a',
      runtimeMode: 'root',
      runtimeUser: 'root',
    });
  });

  it('create 模式填 root 用户名被拒绝（不能借「新建用户」拿到 root）', async () => {
    const { ctx, cookie, nodeId } = await setup();
    await ctx.appManifests.create({ id: 'create-root', manifest: createDefinition(), enabled: true });
    const res = await ctx.app.request(
      `/api/v1/nodes/${nodeId}/apps/app-catalog/manifest_install`,
      {
        method: 'POST',
        headers: authHeaders(cookie),
        body: actionBody({
          manifestId: 'create-root',
          values: {},
          runtimeUser: 'root',
          runtimePassword: 'p',
        }),
      },
      ctx.env,
    );
    expect(res.status).toBe(400);
    expect(ctx.agent.requests).toHaveLength(0);
  });

  it('未选运行身份时不替节点做主（卸载由节点沿用安装时的身份）', async () => {
    const { ctx, cookie, nodeId } = await setup();
    await ctx.appManifests.create({ id: 'no-pick', manifest: definition(), enabled: true });
    const res = await ctx.app.request(
      `/api/v1/nodes/${nodeId}/apps/app-catalog/manifest_uninstall`,
      {
        method: 'POST',
        headers: authHeaders(cookie),
        body: actionBody({ manifestId: 'no-pick', values: {} }),
      },
      ctx.env,
    );
    expect(res.status).toBe(200);
    const execReq = ctx.agent.requests.find((r) => r.path.endsWith('/manifest_uninstall'));
    const params = (execReq?.body as { params: Record<string, unknown> }).params;
    expect(params.runtimeMode).toBeUndefined();
  });

  it('create 模式允许免密码仅传用户名；只给密码不给用户名时被拒绝', async () => {
    const { ctx, cookie, nodeId } = await setup();
    await ctx.appManifests.create({
      id: 'create-partial',
      manifest: definition({ runtime: { mode: 'create', linger: true } }),
      enabled: true,
    });
    const okRes = await ctx.app.request(
      `/api/v1/nodes/${nodeId}/apps/app-catalog/manifest_install`,
      {
        method: 'POST',
        headers: authHeaders(cookie),
        body: actionBody({ manifestId: 'create-partial', values: {}, runtimeUser: 'khc-app-x' }, 'k1'),
      },
      ctx.env,
    );
    expect(okRes.status).toBe(200);
    expect(ctx.agent.requests.filter((r) => r.path.endsWith('/manifest_install'))).toHaveLength(1);

    const badRes = await ctx.app.request(
      `/api/v1/nodes/${nodeId}/apps/app-catalog/manifest_install`,
      {
        method: 'POST',
        headers: authHeaders(cookie),
        body: actionBody({ manifestId: 'create-partial', values: {}, runtimePassword: 'only-password' }, 'k2'),
      },
      ctx.env,
    );
    expect(badRes.status).toBe(400);
    expect(ctx.agent.requests.filter((r) => r.path.endsWith('/manifest_install'))).toHaveLength(1);
  });

  it('不带 manifestId 的普通动作完全不受影响（通用透传）', async () => {
    const { ctx, cookie, nodeId } = await setup();
    const res = await ctx.app.request(
      `/api/v1/nodes/${nodeId}/apps/wireguard/rotate_peer`,
      {
        method: 'POST',
        headers: authHeaders(cookie),
        body: actionBody({ peer: 'phone' }),
      },
      ctx.env,
    );
    expect(res.status).toBe(200);
    const params = (ctx.agent.requests[0]?.body as { params: Record<string, unknown> }).params;
    expect(params).toEqual({ peer: 'phone' });
  });
});
