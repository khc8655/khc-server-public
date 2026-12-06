import type {
  BootstrapTicketRepo,
  CreatedBootstrapTicket,
  NewBootstrapTicket,
  RedeemedBootstrapTicket,
} from '../../domain/repos';
import { decryptSecret, encryptSecret } from '../../lib/crypto';
import { misconfigured } from '../../lib/errors';
import { newId, nowSec } from '../../lib/ids';

const CHUNK_SIZE = 48_000;
const CHUNKED_MARKER = '__chunked__';
const CHUNK_BATCH_SIZE = 4;

interface BootstrapTicketRow {
  id: string;
  token_hash: string;
  node_id: string | null;
  kind: string;
  script_enc: string;
  expires_at: number;
  max_uses: number;
  used_count: number;
  created_at: number;
}

export class D1BootstrapTicketRepo implements BootstrapTicketRepo {
  constructor(
    private readonly db: D1Database,
    private readonly encKey?: string,
    private readonly enc?: { keyId?: string; previousKey?: string },
  ) {}

  private requireEncKey(): string {
    if (!this.encKey) throw misconfigured('MASTER_ENC_KEY 未配置，无法加解密引导脚本');
    return this.encKey;
  }

  async create(input: NewBootstrapTicket): Promise<CreatedBootstrapTicket> {
    const id = newId('bt');
    const createdAt = nowSec();
    const maxUses = Math.max(1, Math.trunc(input.maxUses ?? 10));
    const encrypted = await encryptSecret(this.requireEncKey(), input.script, {
      keyId: this.enc?.keyId,
      aad: `bootstrap_tickets.script_enc|${id}`,
    });

    await this.purgeExpired(createdAt).catch(() => undefined);

    if (encrypted.length <= CHUNK_SIZE) {
      await this.db
        .prepare(
          'INSERT INTO bootstrap_tickets (id, token_hash, node_id, kind, script_enc, expires_at, max_uses, used_count, created_at) ' +
            'VALUES (?, ?, ?, ?, ?, ?, ?, 0, ?)',
        )
        .bind(id, input.tokenHash, input.nodeId ?? null, input.kind, encrypted, input.expiresAt, maxUses, createdAt)
        .run();
      return { id, expiresAt: input.expiresAt };
    }

    const chunks: string[] = [];
    for (let offset = 0; offset < encrypted.length; offset += CHUNK_SIZE) {
      chunks.push(encrypted.slice(offset, offset + CHUNK_SIZE));
    }

    const parentStmt = this.db
      .prepare(
        'INSERT INTO bootstrap_tickets (id, token_hash, node_id, kind, script_enc, expires_at, max_uses, used_count, created_at) ' +
          'VALUES (?, ?, ?, ?, ?, ?, ?, 0, ?)',
      )
      .bind(id, input.tokenHash, input.nodeId ?? null, input.kind, CHUNKED_MARKER, input.expiresAt, maxUses, createdAt);

    const partStmts = chunks.map((chunk, idx) =>
      this.db
        .prepare('INSERT INTO bootstrap_ticket_parts (ticket_id, part_idx, part_text) VALUES (?, ?, ?)')
        .bind(id, idx, chunk),
    );

    const firstStmts = [parentStmt, ...partStmts.slice(0, CHUNK_BATCH_SIZE - 1)];
    await this.db.batch(firstStmts);
    for (let idx = CHUNK_BATCH_SIZE - 1; idx < partStmts.length; idx += CHUNK_BATCH_SIZE) {
      await this.db.batch(partStmts.slice(idx, idx + CHUNK_BATCH_SIZE));
    }
    return { id, expiresAt: input.expiresAt };
  }

  async redeem(tokenHash: string, nowSecValue: number): Promise<RedeemedBootstrapTicket | null> {
    const row = await this.db
      .prepare(
        'UPDATE bootstrap_tickets SET used_count = used_count + 1 ' +
          'WHERE token_hash = ? AND expires_at > ? AND used_count < max_uses ' +
          'RETURNING id, token_hash, node_id, kind, script_enc, expires_at, max_uses, used_count, created_at',
      )
      .bind(tokenHash, nowSecValue)
      .first<BootstrapTicketRow>();
    if (!row) return null;

    let cipherText = row.script_enc;
    if (cipherText === CHUNKED_MARKER) {
      const parts = await this.db
        .prepare('SELECT part_text FROM bootstrap_ticket_parts WHERE ticket_id = ? ORDER BY part_idx ASC')
        .bind(row.id)
        .all<{ part_text: string }>();
      cipherText = (parts.results ?? []).map((item) => item.part_text).join('');
      if (!cipherText) return null;
    }

    const script = await decryptSecret(this.requireEncKey(), cipherText, {
      previousKey: this.enc?.previousKey,
      aad: `bootstrap_tickets.script_enc|${row.id}`,
    });

    return {
      id: row.id,
      nodeId: row.node_id,
      kind: row.kind,
      script,
      expiresAt: row.expires_at,
      maxUses: row.max_uses,
      usedCount: row.used_count,
    };
  }

  async revokeByNode(nodeId: string, kinds?: readonly string[]): Promise<number> {
    const cleanKinds = (kinds ?? []).filter((kind) => kind.length > 0);
    if (cleanKinds.length > 0) {
      const placeholders = cleanKinds.map(() => '?').join(', ');
      await this.db
        .prepare(
          `DELETE FROM bootstrap_ticket_parts WHERE ticket_id IN ` +
            `(SELECT id FROM bootstrap_tickets WHERE node_id = ? AND kind IN (${placeholders}))`,
        )
        .bind(nodeId, ...cleanKinds)
        .run();
      const deleted = await this.db
        .prepare(`DELETE FROM bootstrap_tickets WHERE node_id = ? AND kind IN (${placeholders}) RETURNING id`)
        .bind(nodeId, ...cleanKinds)
        .all<{ id: string }>();
      return deleted.results?.length ?? 0;
    }

    await this.db
      .prepare('DELETE FROM bootstrap_ticket_parts WHERE ticket_id IN (SELECT id FROM bootstrap_tickets WHERE node_id = ?)')
      .bind(nodeId)
      .run();
    const deleted = await this.db
      .prepare('DELETE FROM bootstrap_tickets WHERE node_id = ? RETURNING id')
      .bind(nodeId)
      .all<{ id: string }>();
    return deleted.results?.length ?? 0;
  }

  async purgeExpired(nowSecValue: number): Promise<void> {
    await this.db
      .prepare('DELETE FROM bootstrap_ticket_parts WHERE ticket_id IN (SELECT id FROM bootstrap_tickets WHERE expires_at <= ?)')
      .bind(nowSecValue)
      .run();
    await this.db
      .prepare('DELETE FROM bootstrap_tickets WHERE expires_at <= ?')
      .bind(nowSecValue)
      .run();
  }
}
