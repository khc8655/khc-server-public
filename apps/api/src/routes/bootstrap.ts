import { Hono } from 'hono';
import { bootstrapCreateRequestSchema, bootstrapCreateResponseSchema } from '@khc/contracts';
import type { AppBindings, AppDeps } from '../types';
import { requireAuth } from '../middleware/auth';
import { parseJsonBody } from '../lib/validate';
import { allowRequest } from '../lib/rate-limit';
import { misconfigured } from '../lib/errors';
import { nowSec } from '../lib/ids';
import {
  BOOTSTRAP_TOKEN_RE,
  bootstrapRepoFor,
  hashBootstrapToken,
  issueBootstrapCommand,
} from '../lib/bootstrap';

const NO_STORE = { 'Cache-Control': 'no-store' } as const;
const SCRIPT_HEADERS = {
  'Content-Type': 'text/x-shellscript; charset=utf-8',
  'Cache-Control': 'no-store',
} as const;

const INVALID_TICKET_SCRIPT =
  "#!/usr/bin/env bash\necho '[khc] 引导链接无效或已过期，请回到面板重新生成命令' >&2\nexit 1\n";

function clientIpFromRequest(c: { req: { header: (name: string) => string | undefined } }): string {
  return (
    c.req.header('cf-connecting-ip') ??
    c.req.header('x-real-ip') ??
    c.req.header('x-forwarded-for')?.split(',')[0]?.trim() ??
    'unknown'
  );
}

/** 公开拉取路由：在 /api/v1/* 默认鉴权白名单放行（依赖 256-bit 随机票据与 IP 限流）。 */
export function bootstrapPublicRoutes(deps: AppDeps): Hono<AppBindings> {
  const router = new Hono<AppBindings>();
  const repo = bootstrapRepoFor(deps);

  router.get('/bootstrap/:ticket', async (c) => {
    const ipAllowed = await allowRequest(
      { db: c.env.DB },
      `bootstrap-redeem-ip:${clientIpFromRequest(c)}`,
      60,
      60,
    );
    if (!ipAllowed) {
      return c.text("# 请求过于频繁，请稍后重试\nexit 1\n", 429, SCRIPT_HEADERS);
    }

    const ticket = c.req.param('ticket');
    if (!BOOTSTRAP_TOKEN_RE.test(ticket)) {
      return c.text(INVALID_TICKET_SCRIPT, 404, SCRIPT_HEADERS);
    }

    const tokenHash = await hashBootstrapToken(ticket);
    const redeemed = await repo.redeem(tokenHash, nowSec());
    if (!redeemed) {
      return c.text(INVALID_TICKET_SCRIPT, 404, SCRIPT_HEADERS);
    }

    await deps.audit.log({
      actor: redeemed.nodeId ? `node:${redeemed.nodeId}` : 'bootstrap',
      nodeId: redeemed.nodeId ?? null,
      action: 'bootstrap.redeem',
      detail: {
        ticketId: redeemed.id,
        kind: redeemed.kind,
        usedCount: redeemed.usedCount,
      },
    });

    return c.text(redeemed.script, 200, SCRIPT_HEADERS);
  });

  return router;
}

/** 受管理员会话鉴权的引导创建路由。 */
export function bootstrapAuthRoutes(deps: AppDeps): Hono<AppBindings> {
  const router = new Hono<AppBindings>();
  const repo = bootstrapRepoFor(deps);

  router.use('/bootstrap', requireAuth);

  router.post('/bootstrap', async (c) => {
    if (!c.env.MASTER_ENC_KEY) {
      throw misconfigured('MASTER_ENC_KEY 未配置');
    }
    const body = await parseJsonBody(c, bootstrapCreateRequestSchema);
    const issued = await issueBootstrapCommand({
      repo,
      reqUrl: c.req.url,
      originHeader: c.req.header('origin'),
      liveOriginsRaw: c.env.LIVE_ORIGINS,
      kind: body.kind,
      nodeId: body.nodeId ?? null,
      script: body.script,
      sudo: body.sudo,
    });

    await deps.audit.log({
      actor: c.get('user').name,
      nodeId: body.nodeId ?? null,
      action: 'bootstrap.create',
      detail: {
        ticketId: issued.id,
        kind: body.kind,
        bytes: new TextEncoder().encode(issued.script).byteLength,
      },
    });

    return c.json(
      bootstrapCreateResponseSchema.parse({
        url: issued.url,
        command: issued.command,
        expiresAt: issued.expiresAt,
      }),
      200,
      NO_STORE,
    );
  });

  return router;
}
