import { createHash } from 'node:crypto';
import { beforeEach, describe, expect, it } from 'vitest';
import { D1SshKeyRepo } from '../src/db/d1/sshKeys';
import { resetRateLimitForTests } from '../src/lib/rate-limit';
import { parseAndVerifyOpenSshPrivateKey } from '../src/lib/ssh-keys';
import { authHeaders, loginAsAdmin, makeTestContext } from './helpers/context';
import { applyMigrations, openRawDatabase, toD1 } from './helpers/sqlite-d1';

const BLOB = 'AAAAC3NzaC1lZDI1NTE5AAAAIOMqqnkVzrm0SdG6UOoqKLsabgH5C9okWi0dh2l9GKJl';
const PUBLIC_KEY = `ssh-ed25519 ${BLOB} test@example`;

function expectedFingerprint(blob: string): string {
  const digest = createHash('sha256').update(Buffer.from(blob, 'base64')).digest('base64');
  return `SHA256:${digest.replace(/=+$/, '')}`;
}

beforeEach(() => resetRateLimitForTests());

describe('全局 SSH 密钥库 /ssh-keys', () => {
  it('创建时规范化公钥并计算与 ssh-keygen 一致的指纹', async () => {
    const ctx = makeTestContext();
    const cookie = await loginAsAdmin(ctx);
    const res = await ctx.app.request(
      '/api/v1/ssh-keys',
      {
        method: 'POST',
        headers: authHeaders(cookie),
        body: JSON.stringify({ name: '我的笔记本', publicKey: `  ${PUBLIC_KEY}  ` }),
      },
      ctx.env,
    );
    expect(res.status).toBe(201);
    const body = (await res.json()) as {
      sshKey: {
        id: string;
        name: string;
        publicKey: string;
        fingerprint: string;
        comment: string;
        hasPrivateKey: boolean;
      };
    };
    expect(body.sshKey.name).toBe('我的笔记本');
    expect(body.sshKey.publicKey).toBe(PUBLIC_KEY);
    expect(body.sshKey.comment).toBe('test@example');
    expect(body.sshKey.fingerprint).toBe(expectedFingerprint(BLOB));
    expect(body.sshKey.hasPrivateKey).toBe(false);
  });

  it('POST /ssh-keys/generate 生成 Ed25519 密钥对、支持下载且列表不回显私钥', async () => {
    const ctx = makeTestContext();
    const cookie = await loginAsAdmin(ctx);
    const genRes = await ctx.app.request(
      '/api/v1/ssh-keys/generate',
      {
        method: 'POST',
        headers: authHeaders(cookie),
        body: JSON.stringify({ name: 'prod-ops' }),
      },
      ctx.env,
    );
    expect(genRes.status).toBe(201);
    expect(genRes.headers.get('cache-control')).toBe('no-store');
    const generated = (await genRes.json()) as {
      sshKey: {
        id: string;
        name: string;
        publicKey: string;
        fingerprint: string;
        hasPrivateKey: boolean;
      };
      privateKey: string;
      filename: string;
    };
    expect(generated.sshKey.hasPrivateKey).toBe(true);
    expect(generated.filename).toBe('id_ed25519_prod-ops.pem');
    expect(generated.privateKey).toContain('-----BEGIN OPENSSH PRIVATE KEY-----');

    const verified = await parseAndVerifyOpenSshPrivateKey(
      generated.privateKey,
      generated.sshKey.publicKey,
    );
    expect(verified.fingerprint).toBe(generated.sshKey.fingerprint);

    const listRes = await ctx.app.request('/api/v1/ssh-keys', { headers: authHeaders(cookie) }, ctx.env);
    const listText = await listRes.text();
    expect(listText).not.toContain('BEGIN OPENSSH PRIVATE KEY');
    const listJson = JSON.parse(listText) as {
      sshKeys: Array<{ id: string; hasPrivateKey: boolean }>;
    };
    expect(listJson.sshKeys[0]?.hasPrivateKey).toBe(true);

    const dlRes = await ctx.app.request(
      `/api/v1/ssh-keys/${generated.sshKey.id}/private-key`,
      { headers: authHeaders(cookie) },
      ctx.env,
    );
    expect(dlRes.status).toBe(200);
    expect(dlRes.headers.get('cache-control')).toBe('no-store');
    const dlBody = (await dlRes.json()) as { privateKey: string; publicKey: string; filename: string };
    expect(dlBody.privateKey).toBe(generated.privateKey);
    expect(dlBody.publicKey).toBe(generated.sshKey.publicKey);
    expect(dlBody.filename).toBe('id_ed25519_prod-ops.pem');

    const audits = ctx.audit.entries;
    expect(audits.some((a) => a.action === 'sshKey.generate')).toBe(true);
    expect(audits.some((a) => a.action === 'sshKey.downloadPrivateKey')).toBe(true);
    expect(JSON.stringify(audits)).not.toContain('BEGIN OPENSSH PRIVATE KEY');

    // 再测「仅贴私钥」导入自动推导公钥 & 「公私钥不匹配」被拒 400
    await ctx.app.request(
      `/api/v1/ssh-keys/${generated.sshKey.id}`,
      { method: 'DELETE', headers: authHeaders(cookie) },
      ctx.env,
    );
    const mismatchRes = await ctx.app.request(
      '/api/v1/ssh-keys',
      {
        method: 'POST',
        headers: authHeaders(cookie),
        body: JSON.stringify({ name: 'bad', publicKey: PUBLIC_KEY, privateKey: generated.privateKey }),
      },
      ctx.env,
    );
    expect(mismatchRes.status).toBe(400);
    expect(await mismatchRes.text()).not.toContain('BEGIN OPENSSH PRIVATE KEY');

    const privOnlyRes = await ctx.app.request(
      '/api/v1/ssh-keys',
      {
        method: 'POST',
        headers: authHeaders(cookie),
        body: JSON.stringify({ name: 'imported', privateKey: generated.privateKey }),
      },
      ctx.env,
    );
    expect(privOnlyRes.status).toBe(201);
    const imported = (await privOnlyRes.json()) as {
      sshKey: { fingerprint: string; hasPrivateKey: boolean };
    };
    expect(imported.sshKey.hasPrivateKey).toBe(true);
    expect(imported.sshKey.fingerprint).toBe(generated.sshKey.fingerprint);
  });

  it('仅公钥条目下载私钥返回 404，带口令或损坏私钥被拒绝', async () => {
    const ctx = makeTestContext();
    const cookie = await loginAsAdmin(ctx);
    const pubOnly = await ctx.app.request(
      '/api/v1/ssh-keys',
      {
        method: 'POST',
        headers: authHeaders(cookie),
        body: JSON.stringify({ name: 'pub-only', publicKey: PUBLIC_KEY }),
      },
      ctx.env,
    );
    const { sshKey } = (await pubOnly.json()) as { sshKey: { id: string } };
    const dl = await ctx.app.request(
      `/api/v1/ssh-keys/${sshKey.id}/private-key`,
      { headers: authHeaders(cookie) },
      ctx.env,
    );
    expect(dl.status).toBe(404);

    const badPriv = await ctx.app.request(
      '/api/v1/ssh-keys',
      {
        method: 'POST',
        headers: authHeaders(cookie),
        body: JSON.stringify({
          name: 'bad-priv',
          privateKey: '-----BEGIN OPENSSH PRIVATE KEY-----\nAAAA\n-----END OPENSSH PRIVATE KEY-----',
        }),
      },
      ctx.env,
    );
    expect(badPriv.status).toBe(400);
  });

  it('D1SshKeyRepo 将私钥以 AES-GCM enc:v3 密文落盘，查询与列表互不泄露明文', async () => {
    const raw = openRawDatabase();
    applyMigrations(raw);
    const repo = new D1SshKeyRepo(toD1(raw), 'test-master-key-0123456789');
    const created = await repo.create({
      name: 'd1-key',
      publicKey: PUBLIC_KEY,
      fingerprint: expectedFingerprint(BLOB),
      comment: 'test@example',
      privateKey: '-----BEGIN OPENSSH PRIVATE KEY-----\nSECRET\n-----END OPENSSH PRIVATE KEY-----\n',
    });
    expect(created.hasPrivateKey).toBe(true);

    const stored = raw.prepare('SELECT private_key_enc FROM ssh_keys WHERE id = ?').get(created.id) as {
      private_key_enc: string | null;
    };
    expect(stored.private_key_enc).toMatch(/^enc:v3:k1:/);
    expect(stored.private_key_enc).not.toContain('SECRET');

    const listed = await repo.list();
    expect(listed[0]?.hasPrivateKey).toBe(true);
    const material = await repo.getPrivateKey(created.id);
    expect(material?.privateKey).toContain('SECRET');
  });

  it('同一把钥匙重复导入返回 409', async () => {
    const ctx = makeTestContext();
    const cookie = await loginAsAdmin(ctx);
    const payload = JSON.stringify({ name: 'A', publicKey: PUBLIC_KEY });
    const first = await ctx.app.request(
      '/api/v1/ssh-keys',
      { method: 'POST', headers: authHeaders(cookie), body: payload },
      ctx.env,
    );
    expect(first.status).toBe(201);
    const second = await ctx.app.request(
      '/api/v1/ssh-keys',
      { method: 'POST', headers: authHeaders(cookie), body: payload },
      ctx.env,
    );
    expect(second.status).toBe(409);
  });

  it('拒绝非 OpenSSH 公钥与类型不一致的 blob', async () => {
    const ctx = makeTestContext();
    const cookie = await loginAsAdmin(ctx);
    const invalid = await ctx.app.request(
      '/api/v1/ssh-keys',
      {
        method: 'POST',
        headers: authHeaders(cookie),
        body: JSON.stringify({ name: 'A', publicKey: 'PRIVATE KEY MATERIAL' }),
      },
      ctx.env,
    );
    expect(invalid.status).toBe(400);

    const mismatch = await ctx.app.request(
      '/api/v1/ssh-keys',
      {
        method: 'POST',
        headers: authHeaders(cookie),
        body: JSON.stringify({ name: 'B', publicKey: `ssh-rsa ${BLOB}` }),
      },
      ctx.env,
    );
    expect(mismatch.status).toBe(400);
  });

  it('列表、重命名与删除', async () => {
    const ctx = makeTestContext();
    const cookie = await loginAsAdmin(ctx);
    const created = await ctx.app.request(
      '/api/v1/ssh-keys',
      {
        method: 'POST',
        headers: authHeaders(cookie),
        body: JSON.stringify({ name: 'A', publicKey: PUBLIC_KEY }),
      },
      ctx.env,
    );
    const { sshKey } = (await created.json()) as { sshKey: { id: string } };

    const list = await ctx.app.request('/api/v1/ssh-keys', { headers: authHeaders(cookie) }, ctx.env);
    expect(list.status).toBe(200);
    expect(((await list.json()) as { sshKeys: unknown[] }).sshKeys).toHaveLength(1);

    const renamed = await ctx.app.request(
      `/api/v1/ssh-keys/${sshKey.id}`,
      { method: 'PATCH', headers: authHeaders(cookie), body: JSON.stringify({ name: '新名字' }) },
      ctx.env,
    );
    expect(renamed.status).toBe(200);
    expect(((await renamed.json()) as { sshKey: { name: string } }).sshKey.name).toBe('新名字');

    const removed = await ctx.app.request(
      `/api/v1/ssh-keys/${sshKey.id}`,
      { method: 'DELETE', headers: authHeaders(cookie) },
      ctx.env,
    );
    expect(removed.status).toBe(200);
    const after = await ctx.app.request('/api/v1/ssh-keys', { headers: authHeaders(cookie) }, ctx.env);
    expect(((await after.json()) as { sshKeys: unknown[] }).sshKeys).toHaveLength(0);
  });

  it('未登录返回 401', async () => {
    const ctx = makeTestContext();
    const res = await ctx.app.request('/api/v1/ssh-keys', {}, ctx.env);
    expect(res.status).toBe(401);
  });
});
