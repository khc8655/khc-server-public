import type { SshKey } from '@khc/contracts';
import type { NewSshKey, SshKeyRepo } from '../../domain/repos';
import { decryptSecret, encryptSecret } from '../../lib/crypto';
import { misconfigured } from '../../lib/errors';
import { newId, nowSec } from '../../lib/ids';

interface SshKeyRow {
  id: string;
  name: string;
  public_key: string;
  fingerprint: string;
  comment: string | null;
  has_private_key?: number | null;
  private_key_enc?: string | null;
  created_at: number;
  updated_at: number;
}

const LIST_COLUMNS =
  'id, name, public_key, fingerprint, comment, ' +
  "CASE WHEN private_key_enc IS NOT NULL AND private_key_enc != '' THEN 1 ELSE 0 END AS has_private_key, " +
  'created_at, updated_at';

function mapSshKey(row: SshKeyRow): SshKey {
  return {
    id: row.id,
    name: row.name,
    publicKey: row.public_key,
    fingerprint: row.fingerprint,
    comment: row.comment,
    hasPrivateKey: Boolean(row.has_private_key || (row.private_key_enc && row.private_key_enc.length > 0)),
    createdAt: row.created_at,
    updatedAt: row.updated_at,
  };
}

export class D1SshKeyRepo implements SshKeyRepo {
  constructor(
    private readonly db: D1Database,
    private readonly encKey?: string,
    private readonly enc?: { keyId?: string; previousKey?: string },
  ) {}

  private requireEncKey(): string {
    if (!this.encKey) throw misconfigured('MASTER_ENC_KEY 未配置，无法加解密 SSH 私钥');
    return this.encKey;
  }

  async list(): Promise<SshKey[]> {
    const result = await this.db
      .prepare(`SELECT ${LIST_COLUMNS} FROM ssh_keys ORDER BY created_at DESC`)
      .all<SshKeyRow>();
    return (result.results ?? []).map(mapSshKey);
  }

  async get(id: string): Promise<SshKey | null> {
    const row = await this.db
      .prepare(`SELECT ${LIST_COLUMNS} FROM ssh_keys WHERE id = ?`)
      .bind(id)
      .first<SshKeyRow>();
    return row ? mapSshKey(row) : null;
  }

  async findByFingerprint(fingerprint: string): Promise<SshKey | null> {
    const row = await this.db
      .prepare(`SELECT ${LIST_COLUMNS} FROM ssh_keys WHERE fingerprint = ?`)
      .bind(fingerprint)
      .first<SshKeyRow>();
    return row ? mapSshKey(row) : null;
  }

  async create(input: NewSshKey): Promise<SshKey> {
    const now = nowSec();
    const id = newId('sshkey');
    const privateKeyPlain = input.privateKey?.trim() ? input.privateKey : null;
    const privateKeyEnc = privateKeyPlain
      ? await encryptSecret(this.requireEncKey(), privateKeyPlain, {
          keyId: this.enc?.keyId,
          aad: `ssh_keys.private_key_enc|${id}`,
        })
      : null;

    const key: SshKey = {
      id,
      name: input.name,
      publicKey: input.publicKey,
      fingerprint: input.fingerprint,
      comment: input.comment,
      hasPrivateKey: Boolean(privateKeyEnc),
      createdAt: now,
      updatedAt: now,
    };
    await this.db
      .prepare(
        'INSERT INTO ssh_keys (id, name, public_key, fingerprint, comment, private_key_enc, created_at, updated_at) ' +
          'VALUES (?, ?, ?, ?, ?, ?, ?, ?)',
      )
      .bind(
        key.id,
        key.name,
        key.publicKey,
        key.fingerprint,
        key.comment,
        privateKeyEnc,
        key.createdAt,
        key.updatedAt,
      )
      .run();
    return key;
  }

  async getPrivateKey(id: string): Promise<{ sshKey: SshKey; privateKey: string } | null> {
    const row = await this.db
      .prepare(
        'SELECT id, name, public_key, fingerprint, comment, private_key_enc, created_at, updated_at ' +
          'FROM ssh_keys WHERE id = ?',
      )
      .bind(id)
      .first<SshKeyRow>();
    if (!row || !row.private_key_enc) return null;
    const privateKey = await decryptSecret(this.requireEncKey(), row.private_key_enc, {
      previousKey: this.enc?.previousKey,
      aad: `ssh_keys.private_key_enc|${id}`,
    });
    return { sshKey: mapSshKey(row), privateKey };
  }

  async rename(id: string, name: string): Promise<SshKey | null> {
    const now = nowSec();
    const result = await this.db
      .prepare('UPDATE ssh_keys SET name = ?, updated_at = ? WHERE id = ?')
      .bind(name, now, id)
      .run();
    if (!result.meta.changes) return null;
    return this.get(id);
  }

  async remove(id: string): Promise<boolean> {
    const result = await this.db.prepare('DELETE FROM ssh_keys WHERE id = ?').bind(id).run();
    return Boolean(result.meta.changes);
  }
}
