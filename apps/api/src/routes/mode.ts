/**
 * 双模式预检路由（docs/dual-mode.md §6）。
 *
 * GET /api/v1/nodes/:id/mode —— 只读：D1 配置 + Agent `/state`（3s）派生 3 态。
 * 不写 D1 / 不更新 last_seen_at / 不写 audit；节点不可达仍 200（mode=unknown）。
 *
 * 与 GET /nodes/:id/overview 共用 lib/mode.ts#buildNodeMode，工作区打开优先由 /overview 回填。
 */
import { Hono } from 'hono';
import { agentStateSchema, type AgentState } from '@khc/contracts';
import type { AppBindings, AppDeps } from '../types';
import { requireAuth } from '../middleware/auth';
import { getNodeCached, nodeToken } from './helpers';
import { nowSec } from '../lib/ids';
import { buildNodeMode } from '../lib/mode';

const AGENT_TIMEOUT_MS = 8_000;

export function modeRoutes(deps: AppDeps): Hono<AppBindings> {
  const router = new Hono<AppBindings>();

  router.use('/nodes', requireAuth);
  router.use('/nodes/*', requireAuth);

  router.get('/nodes/:id/mode', async (c) => {
    const node = await getNodeCached(deps, c.req.param('id'));
    const token = await nodeToken(c.env, node);

    let state: AgentState | null = null;
    let reachable = false;
    try {
      const response = await deps.agent.call(node, token, 'GET', '/state', undefined, {
        timeoutMs: AGENT_TIMEOUT_MS,
        bypassCooldown: true,
      });
      if (response.status < 400) {
        reachable = true;
        const parsed = agentStateSchema.safeParse(response.body);
        state = parsed.success ? parsed.data : null;
      }
    } catch {
      // 节点不可达：仍返回 200，mode=unknown，由 UI 展示离线态。
      reachable = false;
    }

    const configs = await deps.apps.listByNode(node.id);

    c.header('Cache-Control', 'no-store');
    return c.json(
      buildNodeMode({
        nodeId: node.id,
        configs,
        reachable,
        state,
        checkedAt: nowSec(),
      }),
    );
  });

  return router;
}
