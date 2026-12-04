import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';
import { appManifestDefinitionV2Schema } from '../../packages/contracts/src/index';
import {
  buildAppManifestSignPayload,
  canonical,
  rawPublicKeyFrom,
  verifyAppManifestSignature,
} from '../lib/agent-manifest.mjs';
import { buildSignedAppManifestsBundle } from '../sign-app-manifests.mjs';

/**
 * apps/manifests/<id>/manifest.json 与 index.json 的 schema + 离线签名契约测试。
 */
const BASE = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../../apps/manifests');
const ids = fs
  .readdirSync(BASE, { withFileTypes: true })
  .filter((e) => e.isDirectory() && !e.name.startsWith('.'))
  .map((e) => e.name)
  .sort();

describe('apps/manifests 清单与离线签名契约', () => {
  it('至少有一份清单，且与 apps/manifests/index.json 一致', () => {
    expect(ids.length).toBeGreaterThan(0);
    const index = JSON.parse(fs.readFileSync(path.join(BASE, 'index.json'), 'utf8')) as Array<{
      id: string;
      enabled: boolean;
      manifest: unknown;
    }>;
    expect(index.map((item) => item.id)).toEqual(ids);
  });

  for (const id of ids) {
    it(`${id}：仅允许 schema=2 且符合契约`, () => {
      const root = JSON.parse(fs.readFileSync(path.join(BASE, id, 'manifest.json'), 'utf8')) as {
        id: string;
        enabled?: boolean;
        manifest: { schema?: unknown };
      };
      expect(root.id).toBe(id);
      expect(root.manifest.schema).toBe(2);
      const parsed = appManifestDefinitionV2Schema.safeParse(root.manifest);
      expect(
        parsed.success ? [] : parsed.error.issues.map((i) => `${i.path.join('.')}: ${i.message}`),
      ).toEqual([]);
    });

    it(`${id}：uninstall-fixture.json 存在且是合法 JSON`, () => {
      const file = path.join(BASE, id, 'uninstall-fixture.json');
      expect(fs.existsSync(file)).toBe(true);
      expect(() => JSON.parse(fs.readFileSync(file, 'utf8'))).not.toThrow();
    });
  }

  it('sign-app-manifests.mjs 对内置清单生成可验证的 Ed25519 签名并拒绝篡改', () => {
    const { privateKey } = crypto.generateKeyPairSync('ed25519');
    const privatePem = privateKey.export({ format: 'pem', type: 'pkcs8' });
    const pubkeyB64 = rawPublicKeyFrom(privatePem);
    const index = JSON.parse(fs.readFileSync(path.join(BASE, 'index.json'), 'utf8')) as Array<{
      id: string;
      enabled: boolean;
      manifest: Record<string, unknown>;
    }>;

    const bundle = buildSignedAppManifestsBundle(index, privatePem, { now: 1_796_380_000_000 });
    expect(bundle.version).toBe(1);
    expect(Object.keys(bundle.signatures)).toEqual(ids);

    for (const entry of index) {
      const envelope = bundle.signatures[entry.id];
      expect(envelope.payload).toEqual(buildAppManifestSignPayload(entry.id, entry.manifest));
      expect(canonical(envelope.payload)).toContain('"kind":"khc-app-manifest-v1"');
      expect(verifyAppManifestSignature(envelope, pubkeyB64, entry.id, entry.manifest)).toBe(true);

      // 篡改 runtime.mode 或 version 必须验签失败
      const tampered = structuredClone(entry.manifest) as { runtime: { mode: string } };
      tampered.runtime.mode = tampered.runtime.mode === 'root' ? 'create' : 'root';
      expect(verifyAppManifestSignature(envelope, pubkeyB64, entry.id, tampered)).toBe(false);
    }
  });
});
