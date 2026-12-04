import { Hono } from 'hono';
import {
  appManifestListResponseSchema,
  appManifestSecretsResponseSchema,
  appSecretKey,
  appSecretValueSchema,
  toManifestV2,
} from '@khc/contracts';
import type { AppBindings, AppDeps } from '../types';
import { AppError, notFound } from '../lib/errors';
import { requireAuth } from '../middleware/auth';

/**
 * 全局应用清单只读目录（R1 / B3）。
 *
 * - 只返回随仓库代码适配与构建期打包的内置只读清单（不再提供在线增删改）；
 * - 暴露 `GET /app-manifests/:id/secrets` 供面板检查凭据配置状态（绝不返回 value）。
 */
export function appManifestRoutes(deps: AppDeps): Hono<AppBindings> {
  const router = new Hono<AppBindings>();
  router.use('/app-manifests', requireAuth);
  router.use('/app-manifests/*', requireAuth);

  router.get('/app-manifests', async (c) => {
    return c.json(
      appManifestListResponseSchema.parse({
        appManifests: await deps.appManifests.list(),
      }),
    );
  });

  router.get('/app-manifests/:id/secrets', async (c) => {
    const id = c.req.param('id');
    const record = await deps.appManifests.get(id);
    if (!record) throw notFound('应用不存在');
    if (record.invalid || !record.manifest) {
      throw new AppError(400, 'manifest_invalid', record.error ?? '应用清单格式不合法');
    }
    const v2 = toManifestV2(record.manifest);
    const decls = v2.secrets ?? [];
    if (decls.length === 0) {
      return c.json(appManifestSecretsResponseSchema.parse({ secrets: [] }));
    }
    const settingsList = await deps.settings.list();
    const updatedMap = new Map(settingsList.map((item) => [item.key, item.updatedAt]));
    const secrets = await Promise.all(
      decls.map(async (sec) => {
        const key = appSecretKey(id, sec.name);
        const raw = await deps.settings.getValue(key);
        const parsed = appSecretValueSchema.safeParse(raw);
        return {
          name: sec.name,
          label: sec.label,
          ...(sec.hint ? { hint: sec.hint } : {}),
          configured: parsed.success,
          allowHosts: parsed.success ? parsed.data.allowHosts : [],
          updatedAt: parsed.success ? (updatedMap.get(key) ?? null) : null,
        };
      }),
    );
    return c.json(appManifestSecretsResponseSchema.parse({ secrets }));
  });

  return router;
}
