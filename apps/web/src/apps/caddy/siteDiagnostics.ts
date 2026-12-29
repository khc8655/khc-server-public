import { classifyBackend, parseListeningItems, type BackendContext } from '../../data/services';
import { splitUpstreamHostPort, type CaddySite, type CaddySiteHealth } from '../../data/sites';
import { fmt, zh } from '../../i18n/zh';

export type SiteDiagnosticCode =
  | 'local_port_not_listening'
  | 'peer_offline'
  | 'peer_missing'
  | 'upstream_unreachable'
  | 'caddy_upstream_unhealthy'
  | 'site_unreachable';

export interface SiteDiagnosticItem {
  site: CaddySite;
  code: SiteDiagnosticCode;
  statusLabel: string;
  summary: string;
  linkTarget?: 'ops' | 'wireguard';
}

export function diagnoseSiteIssues({
  rows,
  ops,
  backendContext,
}: {
  rows: readonly { site: CaddySite; health: CaddySiteHealth | null }[];
  ops: unknown;
  backendContext: BackendContext;
}): SiteDiagnosticItem[] {
  const listeningItems = parseListeningItems(ops);
  const listeningTcpPorts = new Set<number>();
  for (const item of listeningItems) {
    if (item.proto === 'tcp' || item.proto === 'tcp6') listeningTcpPorts.add(item.port);
  }
  const hasListeningSnapshot = listeningItems.length > 0;

  const issues: SiteDiagnosticItem[] = [];
  for (const row of rows) {
    if (!row.site.enabled || row.site.kind !== 'proxy') continue;
    const status = row.health?.status ?? null;
    const failed = row.health?.state === 'down' || (status !== null && status >= 500);
    // 多上游时站点仍可访问，但 Caddy 已摘掉其中一个，也要列出来。
    const down = row.health?.unhealthyUpstreams ?? [];
    if (!failed && down.length === 0) continue;

    const statusLabel = !failed
      ? zh.sites.diagUpstreamLabel
      : status !== null
        ? `HTTP ${status}`
        : zh.overview.todoAppUnreachable;
    const rawUpstream = row.site.upstreams[0] ?? '';
    const parsed = splitUpstreamHostPort(rawUpstream);
    const classified = classifyBackend(rawUpstream, backendContext);

    if (
      failed &&
      classified.kind === 'local' &&
      parsed.port !== null &&
      hasListeningSnapshot &&
      !listeningTcpPorts.has(parsed.port)
    ) {
      issues.push({
        site: row.site,
        code: 'local_port_not_listening',
        statusLabel,
        summary: fmt(zh.sites.diagLocalNotListening, { upstream: rawUpstream }),
        linkTarget: 'ops',
      });
      continue;
    }

    if (failed && classified.kind === 'vm' && classified.peerOnline === false) {
      issues.push({
        site: row.site,
        code: 'peer_offline',
        statusLabel,
        summary: fmt(zh.sites.diagPeerOffline, {
          peer: classified.peerName ?? parsed.host,
          host: parsed.host,
        }),
        linkTarget: 'wireguard',
      });
      continue;
    }

    if (failed && classified.kind === 'internal' && backendContext.wireguard?.installed === true) {
      issues.push({
        site: row.site,
        code: 'peer_missing',
        statusLabel,
        summary: fmt(zh.sites.diagPeerMissing, { host: parsed.host }),
        linkTarget: 'wireguard',
      });
      continue;
    }

    if (down.length > 0) {
      issues.push({
        site: row.site,
        code: 'caddy_upstream_unhealthy',
        statusLabel,
        summary: fmt(zh.sites.diagCaddyUnhealthy, { upstream: down.join('、') }),
      });
      continue;
    }

    // 没有任何 HTTP 响应时探测没走到上游，给节点的原始错误，不归咎于后端。
    if (status === null) {
      issues.push({
        site: row.site,
        code: 'site_unreachable',
        statusLabel,
        summary: fmt(zh.sites.diagSiteNoResponse, { error: row.health?.error || '—' }),
      });
      continue;
    }

    issues.push({
      site: row.site,
      code: 'upstream_unreachable',
      statusLabel,
      summary: fmt(zh.sites.diagHttpError, {
        upstream: rawUpstream || '—',
        status: String(status),
      }),
    });
  }
  return issues;
}
