import type { NewTunnel, TunnelPatch, TunnelRecord, TunnelRepo } from '../../domain/repos';
import { newId, nowSec } from '../../lib/ids';

interface TunnelRow {
  id: string;
  name: string;
  hostname: string;
  origin_port: number;
  token_enc: string;
  cf_tunnel_id: string | null;
  cf_account_id: string | null;
  credential_id: string | null;
  zone_id: string | null;
  dns_record_id: string | null;
  created_at: number;
  updated_at: number;
}

const COLUMNS =
  'id, name, hostname, origin_port, token_enc, cf_tunnel_id, cf_account_id, credential_id, zone_id, dns_record_id, created_at, updated_at';

function mapTunnel(row: TunnelRow): TunnelRecord {
  return {
    id: row.id,
    name: row.name,
    hostname: row.hostname,
    originPort: row.origin_port,
    hasToken: Boolean(row.token_enc),
    managed: Boolean(row.cf_tunnel_id),
    cfTunnelId: row.cf_tunnel_id ?? null,
    hasDnsRecord: Boolean(row.dns_record_id),
    tokenEnc: row.token_enc,
    cfAccountId: row.cf_account_id ?? null,
    credentialId: row.credential_id ?? null,
    zoneId: row.zone_id ?? null,
    dnsRecordId: row.dns_record_id ?? null,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
  };
}

export class D1TunnelRepo implements TunnelRepo {
  constructor(private readonly db: D1Database) {}

  async list(): Promise<TunnelRecord[]> {
    const result = await this.db
      .prepare(`SELECT ${COLUMNS} FROM tunnels ORDER BY created_at ASC`)
      .all<TunnelRow>();
    return (result.results ?? []).map(mapTunnel);
  }

  async get(id: string): Promise<TunnelRecord | null> {
    const row = await this.db
      .prepare(`SELECT ${COLUMNS} FROM tunnels WHERE id = ?`)
      .bind(id)
      .first<TunnelRow>();
    return row ? mapTunnel(row) : null;
  }

  async create(input: NewTunnel): Promise<TunnelRecord> {
    const now = nowSec();
    const tunnel: TunnelRecord = {
      id: newId('tn'),
      name: input.name,
      hostname: input.hostname,
      originPort: input.originPort,
      hasToken: true,
      managed: Boolean(input.cfTunnelId),
      cfTunnelId: input.cfTunnelId ?? null,
      hasDnsRecord: Boolean(input.dnsRecordId),
      tokenEnc: input.tokenEnc,
      cfAccountId: input.cfAccountId ?? null,
      credentialId: input.credentialId ?? null,
      zoneId: input.zoneId ?? null,
      dnsRecordId: input.dnsRecordId ?? null,
      createdAt: now,
      updatedAt: now,
    };
    await this.db
      .prepare(`INSERT INTO tunnels (${COLUMNS}) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`)
      .bind(
        tunnel.id,
        tunnel.name,
        tunnel.hostname,
        tunnel.originPort,
        tunnel.tokenEnc,
        tunnel.cfTunnelId,
        tunnel.cfAccountId,
        tunnel.credentialId,
        tunnel.zoneId,
        tunnel.dnsRecordId,
        tunnel.createdAt,
        tunnel.updatedAt,
      )
      .run();
    return tunnel;
  }

  async update(id: string, patch: TunnelPatch): Promise<TunnelRecord | null> {
    const sets: string[] = [];
    const values: unknown[] = [];
    const set = (column: string, value: unknown) => {
      sets.push(`${column} = ?`);
      values.push(value);
    };
    if (patch.name !== undefined) set('name', patch.name);
    if (patch.hostname !== undefined) set('hostname', patch.hostname);
    if (patch.originPort !== undefined) set('origin_port', patch.originPort);
    if (patch.tokenEnc !== undefined) set('token_enc', patch.tokenEnc);
    if (sets.length === 0) return this.get(id);
    set('updated_at', nowSec());
    const result = await this.db
      .prepare(`UPDATE tunnels SET ${sets.join(', ')} WHERE id = ?`)
      .bind(...values, id)
      .run();
    if (!result.meta.changes) return null;
    return this.get(id);
  }

  async remove(id: string): Promise<boolean> {
    const result = await this.db.prepare('DELETE FROM tunnels WHERE id = ?').bind(id).run();
    return Boolean(result.meta.changes);
  }
}
