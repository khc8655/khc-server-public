import { afterEach, describe, expect, it } from 'vitest';
import { renderUrlTemplate } from '@khc/contracts';
import { decryptSecret, encryptSecret } from '../src/lib/crypto';
import { HttpAgentClient, verifyAgentRequestSignature } from '../src/lib/node-client';
import { parseHttpResponse, tcpFetch } from '../src/lib/tcp-fetch';
import { resetRateLimitForTests } from '../src/lib/rate-limit';
import { authHeaders, loginAsAdmin, makeTestContext } from './helpers/context';

const SECRET = 'test-master-key-0123456789abcdef';

afterEach(() => resetRateLimitForTests());

describe('B1 安全回归：加密 AAD / 传输防注入 / SSRF / 明文通道 / 响应头', () => {
  it('enc:v3 绑定上下文 AAD：跨表/跨列/跨行替换密文解密必败', async () => {
    const cipher = await encryptSecret(SECRET, 'node-hmac-secret', {
      keyId: 'k1',
      aad: 'nodes.token_enc',
    });
    expect(cipher.startsWith('enc:v3:k1:')).toBe(true);
    expect(await decryptSecret(SECRET, cipher, { aad: 'nodes.token_enc' })).toBe('node-hmac-secret');
    // 拷到 certificates.key_pem_enc 或缺少 AAD 均拒绝解密
    await expect(
      decryptSecret(SECRET, cipher, { aad: 'certificates.key_pem_enc|cert_1' }),
    ).rejects.toThrow(/解密失败/);
    await expect(decryptSecret(SECRET, cipher)).rejects.toThrow(/缺少上下文 AAD/);
  });

  it('renderUrlTemplate：URL 编码查询参数并拦截路径段 ../ 与 ?/# 注入', () => {
    expect(
      renderUrlTemplate('https://api.example.com/zones/{{facts.zone}}/records?name={{params.name}}', {
        facts: { zone: 'z_123' },
        params: { name: 'a&b=1' },
      }),
    ).toBe('https://api.example.com/zones/z_123/records?name=a%26b%3D1');

    expect(() =>
      renderUrlTemplate('https://api.example.com/zones/{{facts.zone}}/records', {
        facts: { zone: '../other-zone' },
      }),
    ).toThrow(/路径穿越/);
    expect(() =>
      renderUrlTemplate('https://api.example.com/zones/{{facts.zone}}/records', {
        facts: { zone: 'z1?admin=1' },
      }),
    ).toThrow(/路径穿越/);
  });

  it('HttpAgentClient：强制 redirect:manual，遇 307 重定向立即拒绝且不回退 TCP', async () => {
    let tcpCalled = false;
    let seenRedirect: string | undefined;
    const client = new HttpAgentClient(
      async (_url, init) => {
        seenRedirect = init?.redirect;
        return new Response('', {
          status: 307,
          headers: { location: 'http://evil.example/steal' },
        });
      },
      async () => {
        tcpCalled = true;
        return new Response('{"ok":true}');
      },
    );
    const node = {
      id: 'nd_1',
      endpoint: 'https://hub.example.com:8443',
      tunnelEndpoint: null,
      preferredRoute: 'direct' as const,
    };
    await expect(client.call(node, 'tok', 'POST', '/apps/caddy-site/apply', {})).rejects.toThrow(
      /按选定方案接入失败/,
    );
    expect(seenRedirect).toBe('manual');
    expect(tcpCalled).toBe(false);
  });

  it('HttpAgentClient：流式限制响应体大小上限（防 Worker 内存打爆）', async () => {
    const big = 'x'.repeat(2 * 1024 * 1024 + 64);
    const client = new HttpAgentClient(async () => new Response(big, { status: 200 }));
    const node = {
      id: 'nd_big',
      endpoint: 'https://hub.example.com:8443',
      tunnelEndpoint: null,
      preferredRoute: 'direct' as const,
    };
    await expect(client.call(node, 'tok', 'GET', '/state')).rejects.toThrow(/超出大小上限/);
  });

  it('tcpFetch 与 appActionRequestSchema：拦截 CRLF 头注入与冲突 Content-Length', async () => {
    await expect(
      tcpFetch('http://203.0.113.1:8880/state', {
        headers: { 'idempotency-key': 'ok\r\nX-Injected: 1' },
      }),
    ).rejects.toThrow(/非法控制字符/);

    expect(() =>
      parseHttpResponse(
        'HTTP/1.1 200 OK\r\nContent-Length: 5\r\nContent-Length: 10\r\n\r\nhello',
      ),
    ).toThrow(/冲突的 Content-Length/);

    const ctx = makeTestContext();
    const cookie = await loginAsAdmin(ctx);
    const created = await ctx.app.request(
      '/api/v1/nodes',
      {
        method: 'POST',
        headers: authHeaders(cookie),
        body: JSON.stringify({ name: 'n1', endpoint: 'https://hub.example.com:8443' }),
      },
      ctx.env,
    );
    const { node } = (await created.json()) as { node: { id: string } };
    const badKey = await ctx.app.request(
      `/api/v1/nodes/${node.id}/apps/host-ops/hub_pubkey`,
      {
        method: 'POST',
        headers: authHeaders(cookie),
        body: JSON.stringify({ idempotencyKey: 'abc\r\nX-Bad: 1', params: {} }),
      },
      ctx.env,
    );
    expect(badKey.status).toBe(400);
  });

  it('生产环境节点入口：拦截回环/私网/云元数据 IP，且 PATCH 单独改明文 tunnelEndpoint 被拒', async () => {
    const ctx = makeTestContext();
    const prodEnv = { ...ctx.env, ENVIRONMENT: 'production' };
    const cookie = await loginAsAdmin(ctx);
    const headers = authHeaders(cookie);

    for (const badEndpoint of [
      'https://127.0.0.1:8443',
      'https://169.254.169.254:8443',
      'https://10.0.0.1:8443',
      'https://[::1]:8443',
      'https://[::ffff:169.254.169.254]:8443',
      'https://user:pass@hub.example.com:8443',
    ]) {
      const res = await ctx.app.request(
        '/api/v1/nodes',
        {
          method: 'POST',
          headers,
          body: JSON.stringify({ name: 'bad', endpoint: badEndpoint }),
        },
        prodEnv,
      );
      expect(res.status).toBe(400);
    }

    const okCreate = await ctx.app.request(
      '/api/v1/nodes',
      {
        method: 'POST',
        headers,
        body: JSON.stringify({ name: 'ok', endpoint: 'https://hub.example.com:8443' }),
      },
      prodEnv,
    );
    expect(okCreate.status).toBe(201);
    const { node } = (await okCreate.json()) as { node: { id: string } };

    // PATCH 仅修改 tunnelEndpoint 为明文 http:// 时同样触发生产 TLS 门禁
    const patchRes = await ctx.app.request(
      `/api/v1/nodes/${node.id}`,
      {
        method: 'PATCH',
        headers,
        body: JSON.stringify({ tunnelEndpoint: 'http://203.0.113.2:8880' }),
      },
      prodEnv,
    );
    expect(patchRes.status).toBe(400);
    const patchBody = (await patchRes.json()) as { error: { code: string } };
    expect(patchBody.error.code).toBe('insecure_endpoint');
  });

  it('明文 HTTP 通道禁止传输 runtimePassword 与私钥类动作（client_config / rotate_peer）', async () => {
    const ctx = makeTestContext();
    const prodEnv = { ...ctx.env, ENVIRONMENT: 'production' };
    const cookie = await loginAsAdmin(ctx);
    const headers = authHeaders(cookie);

    const created = await ctx.app.request(
      '/api/v1/nodes',
      {
        method: 'POST',
        headers,
        body: JSON.stringify({
          name: 'ip-node',
          endpoint: 'http://203.0.113.10:8880',
          accessMode: 'ip',
          allowInsecure: true,
        }),
      },
      prodEnv,
    );
    expect(created.status).toBe(201);
    const { node } = (await created.json()) as { node: { id: string } };

    const wgClient = await ctx.app.request(
      `/api/v1/nodes/${node.id}/apps/wireguard/client_config`,
      {
        method: 'POST',
        headers,
        body: JSON.stringify({ params: { peer: 'phone' } }),
      },
      prodEnv,
    );
    expect(wgClient.status).toBe(400);
    expect(((await wgClient.json()) as { error: { code: string } }).error.code).toBe(
      'insecure_channel_secret',
    );

    const withPwd = await ctx.app.request(
      `/api/v1/nodes/${node.id}/apps/app-catalog/manifest_install`,
      {
        method: 'POST',
        headers,
        body: JSON.stringify({
          params: { manifestId: 'demo', runtimeUser: 'app1', runtimePassword: 'plain-password' },
        }),
      },
      prodEnv,
    );
    expect(withPwd.status).toBe(400);
    expect(((await withPwd.json()) as { error: { code: string } }).error.code).toBe(
      'insecure_channel_secret',
    );
  });

  it('/api/v1/* 响应默认带 private, no-store 与 nosniff；跨协议 Origin 写请求被拒；bootstrap nonce 支持跨实例 claimNonce', async () => {
    const ctx = makeTestContext();
    const cookie = await loginAsAdmin(ctx);

    const meRes = await ctx.app.request('/api/v1/auth/me', { headers: { cookie } }, ctx.env);
    expect(meRes.headers.get('cache-control')).toBe('private, no-store');
    expect(meRes.headers.get('x-content-type-options')).toBe('nosniff');
    expect(meRes.headers.get('server-timing')).toBeNull();

    // 请求 URL 是 http://localhost，跨协议 https://localhost 被 CSRF 拒绝
    const crossScheme = await ctx.app.request(
      '/api/v1/nodes',
      {
        method: 'POST',
        headers: {
          cookie,
          origin: 'https://localhost',
          'content-type': 'application/json',
        },
        body: JSON.stringify({ name: 'bad', endpoint: 'https://hub.example.com:8443' }),
      },
      ctx.env,
    );
    expect(crossScheme.status).toBe(403);

    const seen = new Set<string>();
    const claimNonce = async (key: string) => {
      if (seen.has(key)) return false;
      seen.add(key);
      return true;
    };
    const ts = Math.floor(Date.now() / 1000).toString();
    const { signAgentRequest } = await import('../src/lib/node-client');
    const signed = await signAgentRequest('node-tok', 'GET', '/api/v1/nodes/n1/bootstrap/tls', '');
    const first = await verifyAgentRequestSignature({
      scopeKey: 'bootstrap-tls:n1',
      token: 'node-tok',
      method: 'GET',
      path: '/api/v1/nodes/n1/bootstrap/tls',
      bodyText: '',
      ts: signed['x-khc-ts'] ?? ts,
      nonce: signed['x-khc-nonce'],
      sig: signed['x-khc-sig'],
      claimNonce,
    });
    const replay = await verifyAgentRequestSignature({
      scopeKey: 'bootstrap-tls:n1',
      token: 'node-tok',
      method: 'GET',
      path: '/api/v1/nodes/n1/bootstrap/tls',
      bodyText: '',
      ts: signed['x-khc-ts'] ?? ts,
      nonce: signed['x-khc-nonce'],
      sig: signed['x-khc-sig'],
      claimNonce,
    });
    expect(first).toBe(true);
    expect(replay).toBe(false);
  });
});
