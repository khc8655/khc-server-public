import { Hono } from 'hono';
import {
  createSshKeyRequestSchema,
  generateSshKeyRequestSchema,
  generateSshKeyResponseSchema,
  sshKeyListResponseSchema,
  sshKeyMaterialResponseSchema,
  sshKeyResponseSchema,
  updateSshKeyRequestSchema,
} from '@khc/contracts';
import type { AppBindings, AppDeps } from '../types';
import { badRequest, conflict, notFound } from '../lib/errors';
import {
  generateEd25519SshKeyPair,
  normalizeSshPublicKey,
  parseAndVerifyOpenSshPrivateKey,
  safeSshKeyFilename,
} from '../lib/ssh-keys';
import { parseJsonBody } from '../lib/validate';
import { requireAuth } from '../middleware/auth';

/**
 * 全局 SSH 密钥库（P4 / ADR-0024）。
 *
 * - 支持生成 OpenSSH Ed25519 公私钥对、导入公钥及可选加密托管私钥；
 * - 指纹在 Worker 侧规范化计算，重复指纹直接 409（同一把钥匙不重复入库）；
 * - 列表与日志永不回显私钥，私钥仅在 GET /:id/private-key 与 POST /generate 返回（no-store + 审计）。
 */
export function sshKeyRoutes(deps: AppDeps): Hono<AppBindings> {
  const router = new Hono<AppBindings>();
  router.use('/ssh-keys', requireAuth);
  router.use('/ssh-keys/*', requireAuth);

  router.get('/ssh-keys', async (c) => {
    return c.json(sshKeyListResponseSchema.parse({ sshKeys: await deps.sshKeys.list() }));
  });

  router.post('/ssh-keys/generate', async (c) => {
    const body = await parseJsonBody(c, generateSshKeyRequestSchema);
    const pair = await generateEd25519SshKeyPair(body.name);
    const sshKey = await deps.sshKeys.create({
      name: body.name,
      publicKey: pair.publicKey,
      fingerprint: pair.fingerprint,
      comment: pair.comment,
      privateKey: pair.privateKey,
    });
    await deps.audit.log({
      actor: c.get('user').name,
      action: 'sshKey.generate',
      detail: { id: sshKey.id, name: sshKey.name, fingerprint: sshKey.fingerprint },
    });
    c.header('Cache-Control', 'no-store');
    return c.json(
      generateSshKeyResponseSchema.parse({
        sshKey,
        privateKey: pair.privateKey,
        filename: pair.filename,
      }),
      201,
    );
  });

  router.post('/ssh-keys', async (c) => {
    const body = await parseJsonBody(c, createSshKeyRequestSchema);
    let normalized;
    let verifiedPrivateKey: string | null = null;
    try {
      if (body.privateKey) {
        const parsed = await parseAndVerifyOpenSshPrivateKey(body.privateKey, body.publicKey);
        normalized = {
          publicKey: parsed.publicKey,
          fingerprint: parsed.fingerprint,
          comment: parsed.comment,
        };
        verifiedPrivateKey = parsed.privateKey;
      } else {
        normalized = await normalizeSshPublicKey(body.publicKey ?? '');
      }
    } catch (error) {
      throw badRequest(error instanceof Error ? error.message : '密钥格式非法');
    }
    const existing = await deps.sshKeys.findByFingerprint(normalized.fingerprint);
    if (existing) throw conflict(`该公钥已在库中（${existing.name}）`);

    const sshKey = await deps.sshKeys.create({
      name: body.name,
      publicKey: normalized.publicKey,
      fingerprint: normalized.fingerprint,
      comment: normalized.comment,
      privateKey: verifiedPrivateKey,
    });
    await deps.audit.log({
      actor: c.get('user').name,
      action: 'sshKey.create',
      detail: {
        name: sshKey.name,
        fingerprint: sshKey.fingerprint,
        hasPrivateKey: sshKey.hasPrivateKey,
      },
    });
    return c.json(sshKeyResponseSchema.parse({ sshKey }), 201);
  });

  router.get('/ssh-keys/:id/private-key', async (c) => {
    const id = c.req.param('id');
    const existing = await deps.sshKeys.get(id);
    if (!existing) throw notFound('密钥不存在');
    const material = await deps.sshKeys.getPrivateKey(id);
    if (!material) throw notFound('该密钥仅保存了公钥，无托管私钥');
    await deps.audit.log({
      actor: c.get('user').name,
      action: 'sshKey.downloadPrivateKey',
      detail: { id: material.sshKey.id, name: material.sshKey.name, fingerprint: material.sshKey.fingerprint },
    });
    c.header('Cache-Control', 'no-store');
    return c.json(
      sshKeyMaterialResponseSchema.parse({
        id: material.sshKey.id,
        name: material.sshKey.name,
        filename: safeSshKeyFilename(material.sshKey.name),
        publicKey: material.sshKey.publicKey,
        privateKey: material.privateKey,
        fingerprint: material.sshKey.fingerprint,
      }),
    );
  });

  router.patch('/ssh-keys/:id', async (c) => {
    const body = await parseJsonBody(c, updateSshKeyRequestSchema);
    const sshKey = await deps.sshKeys.rename(c.req.param('id'), body.name);
    if (!sshKey) throw notFound('公钥不存在');
    await deps.audit.log({
      actor: c.get('user').name,
      action: 'sshKey.update',
      detail: { name: sshKey.name, fingerprint: sshKey.fingerprint },
    });
    return c.json(sshKeyResponseSchema.parse({ sshKey }));
  });

  router.delete('/ssh-keys/:id', async (c) => {
    const removed = await deps.sshKeys.remove(c.req.param('id'));
    if (!removed) throw notFound('公钥不存在');
    await deps.audit.log({
      actor: c.get('user').name,
      action: 'sshKey.delete',
      detail: { id: c.req.param('id') },
    });
    return c.json({ ok: true });
  });

  return router;
}
