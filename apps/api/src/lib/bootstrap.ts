import type {
  BootstrapTicketRepo,
  CreatedBootstrapTicket,
  NewBootstrapTicket,
  RedeemedBootstrapTicket,
} from '../domain/repos';
import type { AppDeps } from '../types';
import { shellQuote } from './agent-commands';
import { bytesToB64Url, stringToBytes } from './encoding';
import { newId, nowSec } from './ids';

export const BOOTSTRAP_TICKET_TTL_SEC = 7200;
export const BOOTSTRAP_TICKET_MAX_USES = 10;
export const BOOTSTRAP_TOKEN_RE = /^bt_[A-Za-z0-9_-]{20,80}$/;

export function newBootstrapToken(): string {
  const bytes = crypto.getRandomValues(new Uint8Array(32));
  return `bt_${bytesToB64Url(bytes)}`;
}

export async function hashBootstrapToken(ticket: string): Promise<string> {
  const digest = await crypto.subtle.digest('SHA-256', stringToBytes(ticket) as unknown as BufferSource);
  return [...new Uint8Array(digest)].map((byte) => byte.toString(16).padStart(2, '0')).join('');
}

function isWorkersDevHostname(hostname: string): boolean {
  return hostname.toLowerCase().endsWith('.workers.dev');
}

function parseLiveOrigins(raw: string | undefined): URL[] {
  const urls: URL[] = [];
  for (const part of (raw ?? '').split(',')) {
    const value = part.trim();
    if (!value) continue;
    try {
      const url = new URL(value);
      if (url.protocol === 'http:' || url.protocol === 'https:') {
        urls.push(url);
      }
    } catch {
      // 忽略非法配置项
    }
  }
  return urls;
}

/**
 * 解析对外可达的面板 origin（供目标机器执行引导/拉取证书反连控制面）：
 * 第三方边缘回源会把请求 URL 的 Host 改写成 *.workers.dev（部分 VM 无法直连），
 * 因此优先取非 *.workers.dev 的可信 Origin 或 LIVE_ORIGINS 公开入口，再回退请求 URL。
 */
export function resolvePublicPanelOrigin(
  reqUrl: string,
  originHeader: string | undefined,
  liveOriginsRaw: string | undefined,
): string {
  const requestUrl = new URL(reqUrl);
  const liveOrigins = parseLiveOrigins(liveOriginsRaw);
  const allowedSet = new Set(liveOrigins.map((url) => url.origin.toLowerCase()));

  if (originHeader) {
    try {
      const parsed = new URL(originHeader);
      const allowed = parsed.host === requestUrl.host || allowedSet.has(parsed.origin.toLowerCase());
      if (
        allowed &&
        (parsed.protocol === 'http:' || parsed.protocol === 'https:') &&
        !isWorkersDevHostname(parsed.hostname)
      ) {
        return parsed.origin;
      }
    } catch {
      // 忽略非法 Origin 头
    }
  }

  const primaryPublic = liveOrigins.find((url) => !isWorkersDevHostname(url.hostname));
  if (primaryPublic) return primaryPublic.origin;

  return requestUrl.origin;
}

/**
 * 把任意 shell 脚本用 `main() { ... }; main "$@"` 包裹，保证在 `curl ... | sudo bash`
 * 管道执行时，bash 在执行任何子命令前先完成整段脚本解析，防止子进程吞掉管道后续行。
 */
export function wrapPipeSafeScript(rawScript: string): string {
  const normalized = rawScript.replace(/\r\n/g, '\n').trimEnd();
  if (/^#!.*\nmain\(\)\s*\{[\s\S]*\n\}\nmain "\$@"$/m.test(normalized)) {
    return `${normalized}\n`;
  }
  const lines = normalized.split('\n');
  const shebang = lines[0]?.startsWith('#!') ? lines.shift()! : '#!/usr/bin/env bash';
  const body = lines.join('\n').replace(/^\n+/, '');
  return `${shebang}\nmain() {\n${body}\n}\nmain "$@"\n`;
}

export function buildBootstrapCurlCommand(url: string, sudo: boolean): string {
  return `curl -fsSL ${shellQuote(url)} | ${sudo ? 'sudo bash' : 'bash'}`;
}

export async function issueBootstrapCommand(input: {
  repo: BootstrapTicketRepo;
  reqUrl: string;
  originHeader?: string;
  liveOriginsRaw?: string;
  kind: string;
  nodeId?: string | null;
  script: string;
  sudo: boolean;
  ttlSec?: number;
  maxUses?: number;
}): Promise<{
  id: string;
  url: string;
  command: string;
  script: string;
  expiresAt: number;
}> {
  const ticket = newBootstrapToken();
  const tokenHash = await hashBootstrapToken(ticket);
  const now = nowSec();
  const expiresAt = now + (input.ttlSec ?? BOOTSTRAP_TICKET_TTL_SEC);
  const safeScript = wrapPipeSafeScript(input.script);
  const created = await input.repo.create({
    tokenHash,
    nodeId: input.nodeId ?? null,
    kind: input.kind,
    script: safeScript,
    expiresAt,
    maxUses: input.maxUses ?? BOOTSTRAP_TICKET_MAX_USES,
  });
  const origin = resolvePublicPanelOrigin(input.reqUrl, input.originHeader, input.liveOriginsRaw);
  const url = `${origin}/api/v1/bootstrap/${ticket}`;
  return {
    id: created.id,
    url,
    command: buildBootstrapCurlCommand(url, input.sudo),
    script: safeScript,
    expiresAt: created.expiresAt,
  };
}

interface StoredMemoryTicket {
  id: string;
  tokenHash: string;
  nodeId: string | null;
  kind: string;
  script: string;
  expiresAt: number;
  maxUses: number;
  usedCount: number;
}

export class MemoryBootstrapTicketRepo implements BootstrapTicketRepo {
  readonly rows = new Map<string, StoredMemoryTicket>();

  async create(input: NewBootstrapTicket): Promise<CreatedBootstrapTicket> {
    const now = nowSec();
    await this.purgeExpired(now);
    const id = newId('bt');
    const maxUses = Math.max(1, Math.trunc(input.maxUses ?? BOOTSTRAP_TICKET_MAX_USES));
    this.rows.set(input.tokenHash, {
      id,
      tokenHash: input.tokenHash,
      nodeId: input.nodeId ?? null,
      kind: input.kind,
      script: input.script,
      expiresAt: input.expiresAt,
      maxUses,
      usedCount: 0,
    });
    return { id, expiresAt: input.expiresAt };
  }

  async redeem(tokenHash: string, nowSecValue: number): Promise<RedeemedBootstrapTicket | null> {
    const row = this.rows.get(tokenHash);
    if (!row) return null;
    if (row.expiresAt <= nowSecValue || row.usedCount >= row.maxUses) return null;
    row.usedCount += 1;
    return {
      id: row.id,
      nodeId: row.nodeId,
      kind: row.kind,
      script: row.script,
      expiresAt: row.expiresAt,
      maxUses: row.maxUses,
      usedCount: row.usedCount,
    };
  }

  async revokeByNode(nodeId: string, kinds?: readonly string[]): Promise<number> {
    const allowed = kinds && kinds.length > 0 ? new Set(kinds) : null;
    let count = 0;
    for (const [hash, row] of this.rows) {
      if (row.nodeId !== nodeId) continue;
      if (allowed && !allowed.has(row.kind)) continue;
      this.rows.delete(hash);
      count += 1;
    }
    return count;
  }

  async purgeExpired(nowSecValue: number): Promise<void> {
    for (const [hash, row] of this.rows) {
      if (row.expiresAt <= nowSecValue) {
        this.rows.delete(hash);
      }
    }
  }
}

const fallbackRepos = new WeakMap<object, BootstrapTicketRepo>();

export function bootstrapRepoFor(deps: AppDeps): BootstrapTicketRepo {
  if (deps.bootstrap) return deps.bootstrap;
  let repo = fallbackRepos.get(deps);
  if (!repo) {
    repo = new MemoryBootstrapTicketRepo();
    fallbackRepos.set(deps, repo);
  }
  return repo;
}
