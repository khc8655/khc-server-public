import { afterEach, describe, expect, it } from 'vitest';
import { D1AppConfigRepo, MAX_REVISIONS_PER_APP } from '../src/db/d1/apps';
import { D1AuditRepo, MAX_AUDIT_ROWS } from '../src/db/d1/audit';
import { D1NodeRepo } from '../src/db/d1/nodes';
import { applyMigrations, openRawDatabase, toD1, type RawDatabase } from './helpers/sqlite-d1';

const MASTER_KEY = 'retention-test-master-key-0123456789abcdef';

let raw: RawDatabase | null = null;

afterEach(() => {
  raw?.close();
  raw = null;
});

function bootSqlite() {
  raw = openRawDatabase();
  applyMigrations(raw);
  return { raw, db: toD1(raw) };
}

describe('D1 retention pruning：revisions 与 audit 保留上限', () => {
  it(`D1AppConfigRepo.put 按 (node_id, app) 仅保留最近 ${MAX_REVISIONS_PER_APP} 条修订`, async () => {
    const { raw, db } = bootSqlite();
    const nodes = new D1NodeRepo(db);
    const apps = new D1AppConfigRepo(db, MASTER_KEY);
    const node = await nodes.create({
      name: 'n1',
      endpoint: 'https://203.0.113.10:8880',
      tokenEnc: 'placeholder-token-enc',
    });

    const total = MAX_REVISIONS_PER_APP + 5;
    for (let i = 1; i <= total; i += 1) {
      await apps.put(node.id, 'wireguard', {
        schemaVersion: 1,
        config: { enabled: true, revMarker: i },
        actor: 'admin',
      });
    }
    // 另一应用的修订互不影响
    await apps.put(node.id, 'caddy-site', {
      schemaVersion: 1,
      config: { sites: [] },
      actor: 'admin',
    });

    const rows = raw
      .prepare('SELECT rev FROM revisions WHERE node_id = ? AND app = ? ORDER BY rev ASC')
      .all(node.id, 'wireguard') as Array<{ rev: number }>;
    expect(rows).toHaveLength(MAX_REVISIONS_PER_APP);
    expect(rows[0]?.rev).toBe(6);
    expect(rows.at(-1)?.rev).toBe(total);

    const caddyRows = raw
      .prepare('SELECT rev FROM revisions WHERE node_id = ? AND app = ?')
      .all(node.id, 'caddy-site') as Array<{ rev: number }>;
    expect(caddyRows).toHaveLength(1);
  });

  it(`D1AuditRepo.log 仅保留最近 ${MAX_AUDIT_ROWS} 条审计记录`, async () => {
    const { raw, db } = bootSqlite();
    const audit = new D1AuditRepo(db);
    // 先快速预填 1002 条再调一次 log，验证增量裁剪准确回到 MAX_AUDIT_ROWS
    raw.exec('BEGIN');
    const insert = raw.prepare(
      'INSERT INTO audit (at, actor, node_id, app, action, detail_json) VALUES (?, ?, ?, ?, ?, ?)',
    );
    for (let i = 1; i <= MAX_AUDIT_ROWS + 4; i += 1) {
      insert.run(i, 'admin', null, null, 'seed', JSON.stringify({ seq: i }));
    }
    raw.exec('COMMIT');

    await audit.log({ actor: 'admin', action: 'latest.action', detail: { seq: 'last' } });

    const countRow = raw.prepare('SELECT COUNT(*) AS cnt FROM audit').get() as { cnt: number };
    expect(countRow.cnt).toBe(MAX_AUDIT_ROWS);
    const oldest = raw.prepare('SELECT id, action FROM audit ORDER BY id ASC LIMIT 1').get() as {
      id: number;
      action: string;
    };
    const newest = raw.prepare('SELECT action FROM audit ORDER BY id DESC LIMIT 1').get() as {
      action: string;
    };
    expect(oldest.id).toBe(6);
    expect(newest.action).toBe('latest.action');
  });
});
