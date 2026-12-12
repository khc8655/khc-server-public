import type {
  AppConfigRecord,
  AppConfigRepo,
  AppConfigSummaryRow,
  AppSummaryRow,
  AuditEntry,
  PutAppConfigInput,
  RevisionRecord,
} from '../../domain/repos';
import { decryptSecret, encryptSecret } from '../../lib/crypto';
import { conflict, misconfigured } from '../../lib/errors';
import { nowSec } from '../../lib/ids';
import { summarizeAppConfig, type AppSummaryCounts } from '../../lib/node-summary';
import { MAX_AUDIT_ROWS } from './audit';
import { mapAppConfig, mapRevision, type AppConfigRow, type RevisionRow } from './rows';

const CONFIG_COLUMNS =
  'node_id, app, schema_version, config_json, secrets_enc, rev, applied_rev, last_apply_error, updated_at';
/** 历史 v1 包装前缀（A-11 前的密文行）；新行直接带 crypto 层 enc:v2:<keyId>: 前缀 */
const ENC_V1_PREFIX = 'enc:v1:';
/** 每个 `(node_id, app)` 最多保留的历史配置版本条数（与 listRevisions LIMIT 50 一致）。 */
export const MAX_REVISIONS_PER_APP = 50;

/**
 * D1 实现：app_configs.config_json / revisions.config_json 在库里以 AES-GCM 密文保存，
 * 读出时解密（兼容历史明文行）。Worker 本身不解析 config，只做搬运。
 */
export class D1AppConfigRepo implements AppConfigRepo {
  readonly supportsAtomicPutAudit = true;

  constructor(
    private readonly db: D1Database,
    private readonly encKey?: string,
    private readonly enc?: { keyId?: string; previousKey?: string },
  ) {}

  private aad(nodeId: string, app: string): string {
    return `app_configs.config_json|${nodeId}|${app}`;
  }

  private async encryptConfig(
    nodeId: string,
    app: string,
    config: Record<string, unknown>,
  ): Promise<string> {
    if (!this.encKey) throw misconfigured('MASTER_ENC_KEY 未配置，无法保存应用配置');
    return encryptSecret(this.encKey, JSON.stringify(config), {
      keyId: this.enc?.keyId,
      aad: this.aad(nodeId, app),
    });
  }

  private async decryptConfig(
    nodeId: string,
    app: string,
    raw: string,
  ): Promise<Record<string, unknown>> {
    if (!raw.startsWith('enc:')) {
      throw misconfigured('应用配置密文格式非法（拒绝未加密明文行）');
    }
    if (!this.encKey) throw misconfigured('MASTER_ENC_KEY 未配置，无法读取应用配置');
    const body = raw.startsWith(ENC_V1_PREFIX) ? raw.slice(ENC_V1_PREFIX.length) : raw;
    return JSON.parse(
      await decryptSecret(this.encKey, body, {
        previousKey: this.enc?.previousKey,
        aad: this.aad(nodeId, app),
      }),
    ) as Record<string, unknown>;
  }

  private async decryptRow(row: AppConfigRow): Promise<AppConfigRow> {
    return {
      ...row,
      config_json: JSON.stringify(await this.decryptConfig(row.node_id, row.app, row.config_json)),
    };
  }

  private async decryptRevision(row: RevisionRow): Promise<RevisionRow> {
    return {
      ...row,
      config_json: JSON.stringify(await this.decryptConfig(row.node_id, row.app, row.config_json)),
    };
  }

  async listByNode(nodeId: string): Promise<AppConfigRecord[]> {
    const result = await this.db
      .prepare(`SELECT ${CONFIG_COLUMNS} FROM app_configs WHERE node_id = ? ORDER BY app ASC`)
      .bind(nodeId)
      .all<AppConfigRow>();
    const rows = await Promise.all((result.results ?? []).map((row) => this.decryptRow(row)));
    return rows.map(mapAppConfig);
  }

  /**
   * 摘要派生专用：分页读全量配置行，规避 D1 单次 1000 行上限的静默截断。
   *
   * 计数只能从 config_json 里算，而它在库里是 AES-GCM 密文（D1 无法对密文做 SQL 聚合，
   * 因此在 0012 增加 summary_json 明文摘要列），所以本方法仍要解密；但只投影
   * node_id/app/config_json 三列、不读 secrets_enc，解密结果只活在本次派生里、不出路由。
   * 自 0.8.1 起仅作 summary_json 为 NULL 时的兜底。
   */
  async listForSummary(): Promise<AppConfigSummaryRow[]> {
    const pageSize = 200;
    const rows: AppConfigSummaryRow[] = [];
    for (let offset = 0; ; offset += pageSize) {
      const result = await this.db
        .prepare(
          'SELECT node_id, app, config_json FROM app_configs ORDER BY node_id, app LIMIT ? OFFSET ?',
        )
        .bind(pageSize, offset)
        .all<{ node_id: string; app: string; config_json: string }>();
      const page = result.results ?? [];
      const configs = await Promise.all(
        page.map((row) => this.decryptConfig(row.node_id, row.app, row.config_json)),
      );
      page.forEach((row, index) => {
        rows.push({ nodeId: row.node_id, app: row.app, config: configs[index]! });
      });
      if (page.length < pageSize) break;
    }
    return rows;
  }

  /**
   * 摘要读取：优先读 0012 的明文 summary_json（零解密）；只要存在 NULL 行
   * （旧版本 Worker 写入、尚未回填），整批回退到解密派生，保证结果不缺项。
   * 分页读取同样规避 D1 单次 1000 行上限。
   */
  async listSummaries(nodeId?: string): Promise<AppSummaryRow[]> {
    const pageSize = 200;
    const rows: AppSummaryRow[] = [];
    let missing = false;
    for (let offset = 0; ; offset += pageSize) {
      const statement = this.db.prepare(
        nodeId
          ? 'SELECT node_id, app, summary_json FROM app_configs WHERE node_id = ? ORDER BY app LIMIT ? OFFSET ?'
          : 'SELECT node_id, app, summary_json FROM app_configs ORDER BY node_id, app LIMIT ? OFFSET ?',
      );
      const bound = nodeId ? statement.bind(nodeId, pageSize, offset) : statement.bind(pageSize, offset);
      const result = await bound.all<{
        node_id: string;
        app: string;
        summary_json: string | null;
      }>();
      const page = result.results ?? [];
      for (const row of page) {
        if (row.summary_json === null) {
          missing = true;
          continue;
        }
        rows.push({
          nodeId: row.node_id,
          app: row.app,
          summary: JSON.parse(row.summary_json) as AppSummaryCounts,
        });
      }
      if (page.length < pageSize) break;
    }
    if (!missing) return rows;

    const configs = nodeId ? await this.listByNode(nodeId) : await this.listForSummary();
    return configs.map((config) => ({
      nodeId: config.nodeId,
      app: config.app,
      summary: summarizeAppConfig(config.app, config.config),
    }));
  }

  async get(nodeId: string, app: string): Promise<AppConfigRecord | null> {
    const row = await this.db
      .prepare(`SELECT ${CONFIG_COLUMNS} FROM app_configs WHERE node_id = ? AND app = ?`)
      .bind(nodeId, app)
      .first<AppConfigRow>();
    if (!row) return null;
    return mapAppConfig(await this.decryptRow(row));
  }

  async put(nodeId: string, app: string, input: PutAppConfigInput): Promise<AppConfigRecord> {
    const now = nowSec();
    const configJson = await this.encryptConfig(nodeId, app, input.config);
    // 明文摘要只含模式与计数，供 GET /nodes 零解密派生；与 config 同一次写入落库。
    const summaryJson = JSON.stringify(summarizeAppConfig(app, input.config));

    // #233 O5：带 baseRev 时在单次 db.batch 事务内完成乐观锁校验、app_configs 更新、revisions 写入、裁剪与审计，
    // 消除旧的先 get 再 put 的竞态，并把 4–6 次串行 D1 往返压缩为 1 次。
    if (input.baseRev !== undefined) {
      const baseRev = input.baseRev;
      const nextRev = baseRev + 1;
      const upsertStmt =
        baseRev === 0
          ? this.db
              .prepare(
                `INSERT INTO app_configs (${CONFIG_COLUMNS}, summary_json)
                 VALUES (?, ?, ?, ?, NULL, 1, NULL, NULL, ?, ?)
                 ON CONFLICT(node_id, app) DO NOTHING
                 RETURNING rev, applied_rev`,
              )
              .bind(nodeId, app, input.schemaVersion, configJson, now, summaryJson)
          : this.db
              .prepare(
                `UPDATE app_configs
                    SET schema_version = ?,
                        config_json = ?,
                        rev = ?,
                        last_apply_error = NULL,
                        updated_at = ?,
                        summary_json = ?
                  WHERE node_id = ? AND app = ? AND rev = ?
                 RETURNING rev, applied_rev`,
              )
              .bind(input.schemaVersion, configJson, nextRev, now, summaryJson, nodeId, app, baseRev);

      const stmts: D1PreparedStatement[] = [
        upsertStmt,
        // 仅当 app_configs 确实落成了本次唯一密文 (nextRev, configJson) 时才插入 revision（409 返回 0 行不落脏数据）
        this.db
          .prepare(
            `INSERT OR IGNORE INTO revisions (node_id, app, rev, config_json, note, created_at)
             SELECT ?, ?, rev, ?, ?, ?
               FROM app_configs
              WHERE node_id = ? AND app = ? AND rev = ? AND config_json = ?`,
          )
          .bind(nodeId, app, configJson, input.note ?? null, now, nodeId, app, nextRev, configJson),
      ];
      if (nextRev > MAX_REVISIONS_PER_APP) {
        stmts.push(
          this.db
            .prepare('DELETE FROM revisions WHERE node_id = ? AND app = ? AND rev <= ?')
            .bind(nodeId, app, nextRev - MAX_REVISIONS_PER_APP),
        );
      }
      if (input.audit) {
        const auditDetail = JSON.stringify({ ...(input.audit.detail ?? {}), rev: nextRev });
        stmts.push(
          this.db
            .prepare(
              `INSERT INTO audit (at, actor, node_id, app, action, detail_json)
               SELECT ?, ?, ?, ?, ?, ?
                 FROM app_configs
                WHERE node_id = ? AND app = ? AND rev = ? AND config_json = ?`,
            )
            .bind(
              now,
              input.audit.actor,
              input.audit.nodeId ?? nodeId,
              input.audit.app ?? app,
              input.audit.action,
              auditDetail,
              nodeId,
              app,
              nextRev,
              configJson,
            ),
          this.db
            .prepare(
              'DELETE FROM audit WHERE id <= COALESCE((SELECT id FROM audit ORDER BY id DESC LIMIT 1 OFFSET ?), 0)',
            )
            .bind(MAX_AUDIT_ROWS),
        );
      }

      const results = await this.db.batch(stmts);
      const rows = (results[0]?.results ?? []) as Array<{ rev: number; applied_rev: number | null }>;
      const updated = rows[0];
      if (!updated?.rev) {
        const existing = await this.db
          .prepare('SELECT rev FROM app_configs WHERE node_id = ? AND app = ?')
          .bind(nodeId, app)
          .first<{ rev: number }>();
        const currentRev = existing?.rev ?? 0;
        throw conflict(`配置版本已变更（期望 rev=${baseRev}，当前 rev=${currentRev}），请刷新后重试`);
      }
      return {
        nodeId,
        app,
        schemaVersion: input.schemaVersion,
        config: input.config,
        secretsEnc: null,
        rev: updated.rev,
        appliedRev: updated.applied_rev ?? null,
        lastApplyError: null,
        updatedAt: now,
      };
    }

    // 无 baseRev：单次 db.batch 事务完成 revisions 原子分配 rev + app_configs 单调 UPSERT + 裁剪 + 审计（#233 O5）
    const stmts: D1PreparedStatement[] = [
      this.db
        .prepare(
          `INSERT INTO revisions (node_id, app, rev, config_json, note, created_at)
           VALUES (?, ?, (SELECT COALESCE(MAX(rev), 0) + 1 FROM revisions WHERE node_id = ? AND app = ?), ?, ?, ?)
           RETURNING rev`,
        )
        .bind(nodeId, app, nodeId, app, configJson, input.note ?? null, now),
      this.db
        .prepare(
          `INSERT INTO app_configs (${CONFIG_COLUMNS}, summary_json)
           VALUES (?, ?, ?, ?, NULL, (SELECT MAX(rev) FROM revisions WHERE node_id = ? AND app = ?), NULL, NULL, ?, ?)
           ON CONFLICT(node_id, app) DO UPDATE SET
             schema_version = excluded.schema_version,
             config_json = excluded.config_json,
             rev = excluded.rev,
             applied_rev = app_configs.applied_rev,
             last_apply_error = NULL,
             updated_at = excluded.updated_at,
             summary_json = excluded.summary_json
           WHERE excluded.rev > app_configs.rev
           RETURNING rev, applied_rev`,
        )
        .bind(nodeId, app, input.schemaVersion, configJson, nodeId, app, now, summaryJson),
      this.db
        .prepare(
          `DELETE FROM revisions
            WHERE node_id = ? AND app = ?
              AND rev <= COALESCE((SELECT MAX(rev) - ? FROM revisions WHERE node_id = ? AND app = ?), 0)`,
        )
        .bind(nodeId, app, MAX_REVISIONS_PER_APP, nodeId, app),
    ];
    if (input.audit) {
      stmts.push(
        this.db
          .prepare(
            `INSERT INTO audit (at, actor, node_id, app, action, detail_json)
             SELECT ?, ?, ?, ?, ?, json_object('rev', MAX(rev))
               FROM revisions
              WHERE node_id = ? AND app = ?`,
          )
          .bind(
            now,
            input.audit.actor,
            input.audit.nodeId ?? nodeId,
            input.audit.app ?? app,
            input.audit.action,
            nodeId,
            app,
          ),
        this.db
          .prepare(
            'DELETE FROM audit WHERE id <= COALESCE((SELECT id FROM audit ORDER BY id DESC LIMIT 1 OFFSET ?), 0)',
          )
          .bind(MAX_AUDIT_ROWS),
      );
    }

    const results = await this.db.batch(stmts);
    const revRows = (results[0]?.results ?? []) as Array<{ rev: number }>;
    const rev = revRows[0]?.rev;
    if (!rev) throw new Error('rev 分配失败（revisions INSERT 未返回 rev）');

    const upsertRows = (results[1]?.results ?? []) as Array<{ rev: number; applied_rev: number | null }>;
    const upsert = upsertRows[0];
    if (!upsert?.rev) {
      const current = await this.get(nodeId, app);
      if (!current) throw new Error('app_configs 写入后无法回读');
      return current;
    }

    return {
      nodeId,
      app,
      schemaVersion: input.schemaVersion,
      config: input.config,
      secretsEnc: null,
      rev: upsert.rev,
      appliedRev: upsert.applied_rev ?? null,
      lastApplyError: null,
      updatedAt: now,
    };
  }

  async setAppliedRev(nodeId: string, app: string, rev: number | null): Promise<void> {
    await this.db
      .prepare('UPDATE app_configs SET applied_rev = ? WHERE node_id = ? AND app = ?')
      .bind(rev, nodeId, app)
      .run();
  }

  async markApplied(nodeId: string, app: string, rev: number): Promise<void> {
    await this.db
      .prepare('UPDATE app_configs SET applied_rev = ?, last_apply_error = NULL WHERE node_id = ? AND app = ?')
      .bind(rev, nodeId, app)
      .run();
  }

  async markAppliedWithAudit(nodeId: string, app: string, rev: number, audit: AuditEntry): Promise<void> {
    await this.db.batch([
      this.db
        .prepare('UPDATE app_configs SET applied_rev = ?, last_apply_error = NULL WHERE node_id = ? AND app = ?')
        .bind(rev, nodeId, app),
      this.db
        .prepare(
          'INSERT INTO audit (at, actor, node_id, app, action, detail_json) VALUES (?, ?, ?, ?, ?, ?)',
        )
        .bind(
          nowSec(),
          audit.actor,
          audit.nodeId ?? nodeId,
          audit.app ?? app,
          audit.action,
          audit.detail ? JSON.stringify(audit.detail) : null,
        ),
      this.db
        .prepare(
          'DELETE FROM audit WHERE id <= COALESCE((SELECT id FROM audit ORDER BY id DESC LIMIT 1 OFFSET ?), 0)',
        )
        .bind(MAX_AUDIT_ROWS),
    ]);
  }

  async delete(nodeId: string, app: string): Promise<boolean> {
    const [res] = await this.db.batch([
      this.db.prepare('DELETE FROM app_configs WHERE node_id = ? AND app = ?').bind(nodeId, app),
      this.db.prepare('DELETE FROM revisions WHERE node_id = ? AND app = ?').bind(nodeId, app),
    ]);
    return (res?.meta?.changes ?? 0) > 0;
  }

  async setLastApplyError(
    nodeId: string,
    app: string,
    error: import('@khc/contracts').AppApplyError | null,
  ): Promise<void> {
    await this.db
      .prepare('UPDATE app_configs SET last_apply_error = ? WHERE node_id = ? AND app = ?')
      .bind(error ? JSON.stringify(error) : null, nodeId, app)
      .run();
  }

  async listRevisions(nodeId: string, app: string): Promise<RevisionRecord[]> {
    const result = await this.db
      .prepare(
        'SELECT node_id, app, rev, config_json, note, created_at FROM revisions WHERE node_id = ? AND app = ? ORDER BY rev DESC LIMIT 50',
      )
      .bind(nodeId, app)
      .all<RevisionRow>();
    const rows = await Promise.all((result.results ?? []).map((row) => this.decryptRevision(row)));
    return rows.map(mapRevision);
  }

  async getRevision(nodeId: string, app: string, rev: number): Promise<RevisionRecord | null> {
    const row = await this.db
      .prepare(
        'SELECT node_id, app, rev, config_json, note, created_at FROM revisions WHERE node_id = ? AND app = ? AND rev = ?',
      )
      .bind(nodeId, app, rev)
      .first<RevisionRow>();
    if (!row) return null;
    return mapRevision(await this.decryptRevision(row));
  }
}
