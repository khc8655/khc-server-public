import { useContext, type ReactNode } from 'react';
import { QueryClientContext } from '@tanstack/react-query';
import { useRouter } from '@tanstack/react-router';
import { preloadHrefIntent, useIntentPreload } from '../data/intentPreload';
import { hubNotInstalled, hubStatusView, type HubProbePhase, type HubView } from '../data/useHubProbe';
import { zh } from '../i18n/zh';
import { paths } from '../registry/routes';
import { StatusDot, Truncate } from '../ui';
import {
  NodeAccessLine,
  formatCertMetric,
  formatRatioMetric,
  type RatioMetric,
} from './NodePresentation';
import { isExpiringSoon } from '../registry/thresholds';

interface HubCardProps {
  hub: HubView;
  phase: HubProbePhase;
  onOpen: () => void;
  /** U4：节点到期标签插槽（未设置时不传，不占空间） */
  expirySlot?: ReactNode;
  /** #254：可升级提示标签插槽（仅在线且落后最新版本时传入） */
  upgradeSlot?: ReactNode;
  /** U4：节点是否处于临期/已过期告警状态，用于卡片边框高亮 */
  hasWarn?: boolean;
}

function RatioValue({ metric }: { metric: RatioMetric }) {
  if (metric.kind === 'all-offline') {
    return <span className="ui-node-stat-val is-danger">{metric.text}</span>;
  }
  if (metric.kind === 'total-only') {
    return <span className="ui-node-stat-val num">{metric.text}</span>;
  }
  return (
    <span className={`ui-node-stat-val num${metric.tone === 'warn' ? ' is-warn' : ''}`}>
      {metric.online}
      <small className="ui-node-stat-den">/{metric.total}</small>
    </span>
  );
}

/**
 * 首页三行紧凑节点卡片（R2/R3/R5 口径与节点概况页完全同源）：
 * 1. 身份行：状态点 + 节点名 + 服务商/位置 + 可选到期标签 + 仅在非健康在线时展示的状态徽标；
 * 2. 接入行（R5）：20px 接入方式标签 + 等宽主机 + 仅异常/临期/明文时显式安全提示；
 * 3. 承载底栏（R2/R3）：单行紧凑计数胶囊（应用 / Peer / 转发 / 证书）。
 */
export function HubCard({
  hub,
  phase,
  onOpen,
  expirySlot,
  upgradeSlot,
  hasWarn = false,
}: HubCardProps) {
  const status = hubStatusView(hub, phase);
  const reachable = hub.probed ? hub.status === 'online' : null;
  const projection = hub.projection;
  const summary = hub.summary;

  const appsMetric = formatRatioMetric({
    online: projection ? projection.apps.online : null,
    total: projection ? projection.apps.total : (summary?.sites?.total ?? 0),
    reachable,
  });

  const peersMetric = formatRatioMetric({
    online: projection ? projection.peers.online : null,
    total: projection
      ? projection.peers.enabled
        ? projection.peers.total
        : 0
      : (summary?.peers ?? 0),
    reachable,
  });

  const forwardsTotal = projection ? projection.forwards.total : (summary?.forwards ?? 0);
  const certMetric = projection ? formatCertMetric(projection.certs) : null;

  const stats: Array<{ key: string; label: string; tone?: 'warn' | 'danger'; content: ReactNode }> = [];
  if (appsMetric) {
    stats.push({
      key: 'apps',
      label: zh.overview.pillApps,
      tone:
        appsMetric.kind === 'all-offline'
          ? 'danger'
          : appsMetric.kind === 'ratio' && appsMetric.tone === 'warn'
            ? 'warn'
            : undefined,
      content: <RatioValue metric={appsMetric} />,
    });
  }
  if (peersMetric) {
    stats.push({
      key: 'peers',
      label: zh.overview.pillPeers,
      tone:
        peersMetric.kind === 'all-offline'
          ? 'danger'
          : peersMetric.kind === 'ratio' && peersMetric.tone === 'warn'
            ? 'warn'
            : undefined,
      content: <RatioValue metric={peersMetric} />,
    });
  }
  if (forwardsTotal > 0) {
    stats.push({
      key: 'forwards',
      label: zh.overview.pillForwards,
      content: <span className="ui-node-stat-val num">{forwardsTotal}</span>,
    });
  }
  if (certMetric) {
    stats.push({
      key: 'certs',
      label: zh.overview.pillCerts,
      tone: certMetric.tone === 'danger' ? 'danger' : certMetric.tone === 'warn' ? 'warn' : undefined,
      content: (
        <span
          className={`ui-node-stat-val num${
            certMetric.tone === 'danger'
              ? ' is-danger'
              : certMetric.tone === 'warn'
                ? ' is-warn'
                : ''
          }`}
        >
          {certMetric.count}
          <small className="ui-node-stat-den">
            {' 张'}
            {certMetric.daysText ? ` · ${certMetric.daysText}` : ''}
          </small>
        </span>
      ),
    });
  }

  const notInstalled = hubNotInstalled(hub);
  const isOffline = hub.probed && hub.status === 'offline' && !notInstalled;
  const isHealthyOnline = !notInstalled && reachable === true && status.tone === 'ok';
  const accessCert = projection?.accessCert;
  const hasNodeWarn =
    !isOffline &&
    (hasWarn ||
      (reachable === true &&
        ((projection?.apps.issues.length ?? 0) > 0 ||
          (projection?.peers.offline.length ?? 0) > 0 ||
          (projection?.certs.expiring.length ?? 0) > 0 ||
          accessCert?.tlsState === 'failed' ||
          isExpiringSoon(accessCert?.daysLeft))));

  const cardClass = [
    'ui-node-card',
    isOffline ? 'ui-node-card--offline' : hasNodeWarn ? 'ui-node-card--warn' : '',
  ]
    .filter(Boolean)
    .join(' ');

  const targetHref = notInstalled
    ? `${paths.hubSection(hub.id, 'settings')}?action=install`
    : paths.hub(hub.id);
  const router = useRouter({ warn: false }) as
    | { preloadRoute?: (opts: { href: string }) => Promise<unknown> }
    | null
    | undefined;
  const queryClient = useContext(QueryClientContext) ?? null;
  const intent = useIntentPreload(() => {
    preloadHrefIntent(targetHref, {
      preloadRoute:
        typeof router?.preloadRoute === 'function'
          ? (opts) => router.preloadRoute!(opts)
          : undefined,
      queryClient,
      allowLiveHubPrefetch: !notInstalled && hub.status !== 'offline',
    });
  });

  const metaLine = [hub.provider?.trim(), hub.location?.trim()].filter(Boolean).join(' · ');

  return (
    <a
      className={cardClass}
      href={targetHref}
      onPointerEnter={intent.onPointerEnter}
      onPointerLeave={intent.onPointerLeave}
      onPointerDown={intent.onPointerDown}
      onFocus={intent.onFocus}
      onBlur={intent.onBlur}
      onClick={(event) => {
        if (event.metaKey || event.ctrlKey || event.shiftKey || event.altKey) return;
        event.preventDefault();
        onOpen();
      }}
    >
      <div className="ui-node-card-body">
        <div className="ui-node-card-main">
          <div className="ui-node-card-identity">
            <StatusDot tone={status.tone} pulse={phase === 'probing' && !hub.probed && !notInstalled} />
            <span className="ui-node-card-name">
              <Truncate text={hub.name} />
            </span>
            {metaLine ? (
              <span className="ui-node-card-location" title={metaLine}>
                {metaLine}
              </span>
            ) : null}
            {expirySlot || upgradeSlot || !isHealthyOnline ? (
              <div className="ui-node-card-badges">
                {expirySlot}
                {upgradeSlot}
                {isHealthyOnline ? (
                  <span className="sr-only">{status.label}</span>
                ) : (
                  <span className={`ui-node-card-status is-${status.tone}`}>
                    <span>{status.label}</span>
                  </span>
                )}
              </div>
            ) : (
              <span className="sr-only">{status.label}</span>
            )}
          </div>
          <NodeAccessLine hub={hub} accessCert={accessCert} compact />
        </div>

        <div className="ui-node-card-stats">
          {notInstalled ? (
            <span className="ui-muted ui-node-stat-empty">{zh.overview.nodeCardInstallAgent}</span>
          ) : stats.length > 0 ? (
            stats.map((stat) => (
              <div
                className={`ui-node-stat${stat.tone === 'danger' ? ' is-danger' : stat.tone === 'warn' ? ' is-warn' : ''}`}
                key={stat.key}
              >
                <span className="ui-node-stat-label">{stat.label}</span>
                {stat.content}
              </div>
            ))
          ) : (
            <span className="ui-muted ui-node-stat-empty">{zh.overview.nodeCardNoServices}</span>
          )}
        </div>
      </div>
    </a>
  );
}
