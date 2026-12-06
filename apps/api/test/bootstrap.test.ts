import { beforeEach, describe, expect, it } from 'vitest';
import { bootstrapCreateResponseSchema } from '@khc/contracts';
import { D1BootstrapTicketRepo } from '../src/db/d1/bootstrap';
import {
  BOOTSTRAP_TICKET_MAX_USES,
  hashBootstrapToken,
  newBootstrapToken,
  wrapPipeSafeScript,
} from '../src/lib/bootstrap';
import { resetRateLimitForTests } from '../src/lib/rate-limit';
import { authHeaders, createNode, loginAsAdmin, makeTestContext } from './helpers/context';
import { applyMigrations, openRawDatabase, toD1 } from './helpers/sqlite-d1';

const MASTER_KEY = 'test-bootstrap-master-key-0123456789';

async function runBash(args: string[], input?: string): Promise<{ status: number | null; stdout: string; stderr: string }> {
  const specifier = ['node', 'child_process'].join(':');
  const childProcess = (await import(specifier)) as {
    spawnSync: (
      command: string,
      args: string[],
      options: { input?: string; encoding: 'utf8' },
    ) => { status: number | null; stdout: string; stderr: string };
  };
  return childProcess.spawnSync('bash', args, { input, encoding: 'utf8' });
}

beforeEach(() => resetRateLimitForTests());

describe('bootstrap tickets（短期一键引导脚手架）', () => {
  it('POST /api/v1/bootstrap 需鉴权，创建后 GET /api/v1/bootstrap/:ticket 可无 Cookie 拉取并计次', async () => {
    const ctx = makeTestContext();
    const cookie = await loginAsAdmin(ctx);

    const anonCreate = await ctx.app.request(
      '/api/v1/bootstrap',
      {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ script: 'echo hello', kind: 'peer-onboard' }),
      },
      ctx.env,
    );
    expect(anonCreate.status).toBe(401);

    const createdRes = await ctx.app.request(
      '/api/v1/bootstrap',
      {
        method: 'POST',
        headers: authHeaders(cookie),
        body: JSON.stringify({
          script: '#!/usr/bin/env bash\nset -eu\necho "ok-from-pipe"\n',
          kind: 'peer-onboard',
          sudo: true,
        }),
      },
      ctx.env,
    );
    expect(createdRes.status).toBe(200);
    expect(createdRes.headers.get('cache-control')).toBe('no-store');
    const created = bootstrapCreateResponseSchema.parse(await createdRes.json());
    expect(created.command).toBe(`curl -fsSL '${created.url}' | sudo bash`);
    const pathname = new URL(created.url).pathname;

    // 多次拉取直到达到 maxUses (10)，第 11 次 404
    let redeemedBody = '';
    for (let i = 0; i < BOOTSTRAP_TICKET_MAX_USES; i += 1) {
      const redeemRes = await ctx.app.request(pathname, { method: 'GET' }, ctx.env);
      expect(redeemRes.status).toBe(200);
      expect(redeemRes.headers.get('cache-control')).toBe('no-store');
      expect(redeemRes.headers.get('content-type')).toContain('text/x-shellscript');
      redeemedBody = await redeemRes.text();
    }

    const exhausted = await ctx.app.request(pathname, { method: 'GET' }, ctx.env);
    expect(exhausted.status).toBe(404);
    expect(await exhausted.text()).toContain('引导链接无效或已过期');

    // 验证返回的脚本通过 bash -n，且真正按管道执行 (`| bash`) 时输出预期且不被子命令吞掉标准输入
    const syntax = await runBash(['-n'], redeemedBody);
    expect(syntax.status).toBe(0);
    const pipeScript = wrapPipeSafeScript(
      [
        '#!/usr/bin/env bash',
        'set -eu',
        'cat >/dev/null <<KHC_TEST',
        'line inside heredoc',
        'KHC_TEST',
        'echo "after-heredoc"',
      ].join('\n'),
    );
    const pipeRun = await runBash([], pipeScript);
    expect(pipeRun.status).toBe(0);
    expect(pipeRun.stdout.trim()).toBe('after-heredoc');
  });

  it('无效 / 非法格式的 ticket 不泄露或被拒绝，审计不落脚本明文与票据原文', async () => {
    const ctx = makeTestContext();
    const cookie = await loginAsAdmin(ctx);
    const secretMarker = 'SUPER_SECRET_PRIVATE_KEY_LINE';

    const createRes = await ctx.app.request(
      '/api/v1/bootstrap',
      {
        method: 'POST',
        headers: authHeaders(cookie),
        body: JSON.stringify({ script: `echo ${secretMarker}`, kind: 'wg-peer', sudo: false }),
      },
      ctx.env,
    );
    const created = bootstrapCreateResponseSchema.parse(await createRes.json());
    expect(created.command).toBe(`curl -fsSL '${created.url}' | bash`);

    const badFormat = await ctx.app.request('/api/v1/bootstrap/not-a-valid-token', { method: 'GET' }, ctx.env);
    expect(badFormat.status).toBe(401);

    const unknownValidShape = await ctx.app.request(
      '/api/v1/bootstrap/bt_aaaaaaaaaaaaaaaaaaaaaaaaaa',
      { method: 'GET' },
      ctx.env,
    );
    expect(unknownValidShape.status).toBe(404);

    await ctx.app.request(new URL(created.url).pathname, { method: 'GET' }, ctx.env);
    const serializedAudit = JSON.stringify(ctx.audit.entries);
    expect(serializedAudit).not.toContain(secretMarker);
    expect(serializedAudit).not.toContain(new URL(created.url).pathname);
  });

  it('节点轮换 token 会吊销旧 agent-install 票据，但不影响删节点前生成的卸载票据', async () => {
    const ctx = makeTestContext();
    const cookie = await loginAsAdmin(ctx);
    const node = await createNode(ctx, cookie);

    const pkg = {
      mode: 'system',
      packageUrl: 'https://releases.example.com/agent/khc-agent-0.1.0.tar.gz',
      sha256: 'a'.repeat(64),
    };
    const installRes = await ctx.app.request(
      `/api/v1/nodes/${node.id}/agent/install-command`,
      { method: 'POST', headers: authHeaders(cookie), body: JSON.stringify(pkg) },
      ctx.env,
    );
    expect(installRes.status).toBe(200);
    const installJson = (await installRes.json()) as { command: string; script?: string };
    const installPath = new URL(installJson.command.match(/https?:\/\/[^']+/)![0]).pathname;

    const uninstallRes = await ctx.app.request(
      `/api/v1/nodes/${node.id}/agent/uninstall-command`,
      { method: 'POST', headers: authHeaders(cookie), body: JSON.stringify(pkg) },
      ctx.env,
    );
    expect(uninstallRes.status).toBe(200);
    const uninstallJson = (await uninstallRes.json()) as { command: string };
    const uninstallPath = new URL(uninstallJson.command.match(/https?:\/\/[^']+/)![0]).pathname;

    // 轮换 token：旧安装票据失效，新卸载票据保留，且能重新生成带新 token 的安装命令
    const rotateRes = await ctx.app.request(
      `/api/v1/nodes/${node.id}/agent/rotate-token`,
      { method: 'POST', headers: authHeaders(cookie) },
      ctx.env,
    );
    expect(rotateRes.status).toBe(200);
    expect((await ctx.app.request(installPath, { method: 'GET' }, ctx.env)).status).toBe(404);
    expect((await ctx.app.request(uninstallPath, { method: 'GET' }, ctx.env)).status).toBe(200);

    const reinstallRes = await ctx.app.request(
      `/api/v1/nodes/${node.id}/agent/install-command`,
      { method: 'POST', headers: authHeaders(cookie), body: JSON.stringify(pkg) },
      ctx.env,
    );
    const reinstallJson = (await reinstallRes.json()) as { command: string };
    const newInstallPath = new URL(reinstallJson.command.match(/https?:\/\/[^']+/)![0]).pathname;
    const newScriptRes = await ctx.app.request(newInstallPath, { method: 'GET' }, ctx.env);
    expect(newScriptRes.status).toBe(200);
    const newScript = await newScriptRes.text();
    // 轮换后的 token 与创建时不同
    expect(newScript).not.toContain(node.token);

    // 删除节点后，之前生成的卸载链接仍可拉取
    const delRes = await ctx.app.request(
      `/api/v1/nodes/${node.id}`,
      { method: 'DELETE', headers: authHeaders(cookie) },
      ctx.env,
    );
    expect(delRes.status).toBe(200);
    expect((await ctx.app.request(uninstallPath, { method: 'GET' }, ctx.env)).status).toBe(200);
  });

  it('D1BootstrapTicketRepo 支持超大脚本自动分片加密存储、过期清理与按节点吊销', async () => {
    const raw = openRawDatabase();
    applyMigrations(raw);
    const d1 = toD1(raw);
    const repo = new D1BootstrapTicketRepo(d1, MASTER_KEY, { keyId: 'k1' });

    const bigScript = '#!/usr/bin/env bash\n' + 'x'.repeat(130_000) + '\necho end\n';
    const token = newBootstrapToken();
    const tokenHash = await hashBootstrapToken(token);
    const now = 2_000_000_000;

    const created = await repo.create({
      tokenHash,
      nodeId: 'nd_1',
      kind: 'agent-install',
      script: bigScript,
      expiresAt: now + 3600,
      maxUses: 2,
    });

    // 确认已走分片表且数据库里没有明文
    const row = raw
      .prepare('SELECT script_enc FROM bootstrap_tickets WHERE id = ?')
      .get(created.id) as { script_enc: string };
    expect(row.script_enc).toBe('__chunked__');
    const parts = raw
      .prepare('SELECT COUNT(*) AS n FROM bootstrap_ticket_parts WHERE ticket_id = ?')
      .get(created.id) as { n: number };
    expect(parts.n).toBeGreaterThanOrEqual(3);

    const redeemed = await repo.redeem(tokenHash, now + 10);
    expect(redeemed?.script).toBe(bigScript);
    expect(redeemed?.usedCount).toBe(1);

    // 未过期第二次可拉取，第三次达上限返回 null
    expect(await repo.redeem(tokenHash, now + 20)).not.toBeNull();
    expect(await repo.redeem(tokenHash, now + 30)).toBeNull();

    // revokeByNode 清理 parent + parts
    const revoked = await repo.revokeByNode('nd_1', ['agent-install']);
    expect(revoked).toBe(1);
    const leftParts = raw
      .prepare('SELECT COUNT(*) AS n FROM bootstrap_ticket_parts WHERE ticket_id = ?')
      .get(created.id) as { n: number };
    expect(leftParts.n).toBe(0);

    // 过期清理
    const expTokenHash = await hashBootstrapToken(newBootstrapToken());
    await repo.create({
      tokenHash: expTokenHash,
      nodeId: 'nd_2',
      kind: 'peer-onboard',
      script: 'echo old',
      expiresAt: now - 10,
      maxUses: 5,
    });
    expect(await repo.redeem(expTokenHash, now)).toBeNull();
    await repo.purgeExpired(now);
    const remaining = raw.prepare('SELECT COUNT(*) AS n FROM bootstrap_tickets').get() as { n: number };
    expect(remaining.n).toBe(0);
    raw.close();
  });
});
