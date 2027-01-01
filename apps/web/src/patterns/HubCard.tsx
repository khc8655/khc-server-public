import { useContext, type ReactNode } from 'react';
import { QueryClientContext } from '@tanstack/react-query';
import { useRouter } from '@tanstack/react-router';
import { preloadHrefIntent, useIntentPreload } from '../data/intentPreload';
import { hubNotInstalled, hubStatusView, type HubProbePhase, type HubView } from '../data/useHubProbe';
import { fmt, zh } from '../i18n/zh';
import { paths } from '../registry/routes';
import { StatusDot, Truncate } from '../ui';
import {
  NodeAccessLine,
  formatCertMetric,
  formatRatioMetric,
  type RatioMetric,
} from './NodePresentation';

interface HubCardProps {
  hub: HubView;
  phase: HubProbePhase;
  onOpen: () => void;
  /** U4：节点到期标签插槽（未设置时不传，不占空间） */
  expirySlot?: ReactNode;
  /** #254：可升级提示标签插槽（仅在线且落后最新版本时传入） */
  upgradeSlot?: ReactNode;
  /** U4：节点是否处于临期/已过期状态；为 true 时到期标签参与右上徽标的挑选 */
  hasWarn?: boolean;
  /** 到期剩余天数：右上徽标被别的问题占用时，退到底部微指标里 */
  expiryDaysLeft?: number | null;
}

function ratioContent(metric: RatioMetric): ReactNode {
  if (metric.kind !== 'ratio') return metric.text;
  return `${metric.online}/${metric.total}`;
}

/**
 * 首页节点卡（方案 C，两段式纯白）：
 * 1. 上段：连通性状态点 + 节点名 + 右侧地区/厂商；有问题时右侧换成唯一一个徽标；接入地址一行。
 * 2. 下段：小标签在上、数值在下的微指标列，颜色一律中性（红色只给徽标）。
 */
export function HubCard({
  hub,
  phase,
  onOpen,
  expirySlot,
  upgradeSlot,
  hasWarn = false,
  expiryDaysLeft = null,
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

  const notInstalled = hubNotInstalled(hub);
  const isHealthyOnline = !notInstalled && reachable === true && status.tone === 'ok';
  const accessCert = projection?.accessCert;

  // 右上角只放一个徽标，按严重程度挑第一个；接入证书的问题由地址下方那一行表达，不占徽标。
  const badge = ((): { tone: 'neutral' | 'warn' | 'danger' | 'slot'; node: ReactNode; kind: string } | null => {
    if (!isHealthyOnline) return { kind: 'status', tone: 'neutral', node: status.label };
    if ((projection?.apps.issues.length ?? 0) > 0 || appsMetric?.kind === 'all-offline') {
      return { kind: 'app', tone: 'danger', node: zh.overview.todoAppIssueBadge };
    }
    if ((projection?.peers.offline.length ?? 0) > 0 || peersMetric?.kind === 'all-offline') {
      return { kind: 'peer', tone: 'warn', node: zh.overview.nodeCardPeerOffline };
    }
    if (hasWarn && expirySlot) return { kind: 'expiry', tone: 'slot', node: expirySlot };
    if (certMetric && certMetric.tone !== 'neutral') {
      return {
        kind: 'cert',
        tone: certMetric.tone,
        node: fmt(zh.overview.nodeCardCertBadge, { days: certMetric.daysText ?? '' }),
      };
    }
    if (upgradeSlot) return { kind: 'upgrade', tone: 'slot', node: upgradeSlot };
    return null;
  })();

  const stats: Array<{ key: string; label: string; value: ReactNode }> = [];
  if (appsMetric) stats.push({ key: 'apps', label: zh.overview.pillApps, value: ratioContent(appsMetric) });
  if (peersMetric) stats.push({ key: 'peers', label: zh.overview.pillPeers, value: ratioContent(peersMetric) });
  if (forwardsTotal > 0) stats.push({ key: 'forwards', label: zh.overview.pillForwards, value: forwardsTotal });
  if (certMetric) {
    stats.push({
      key: 'certs',
      label: zh.overview.pillCerts,
      value: fmt(zh.overview.certMetricCount, { count: certMetric.count }),
    });
  }
  // 到期徽标被离线、应用异常等占位时，临期信息退到微指标里，避免丢失。
  if (hasWarn && expiryDaysLeft !== null && badge?.kind !== 'expiry') {
    stats.push({
      key: 'expiry',
      label: zh.overview.nodeCardExpiryLabel,
      value:
        expiryDaysLeft < 0
          ? fmt(zh.overview.nodeCardExpiredDays, { days: Math.abs(expiryDaysLeft) })
          : fmt(zh.overview.nodeCardDays, { days: expiryDaysLeft }),
    });
  }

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
  const state = !isHealthyOnline
    ? 'inactive'
    : badge && badge.kind !== 'upgrade'
      ? 'attention'
      : 'ok';

  return (
    <a
      className="ui-node-card"
      data-state={hub.probed && hub.status === 'offline' && !notInstalled ? 'offline' : state}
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
      <div className="ui-node-card-main">
        <div className="ui-node-card-identity">
          <StatusDot tone={status.tone} pulse={phase === 'probing' && !hub.probed && !notInstalled} />
          <span className="ui-node-card-name">
            <Truncate text={hub.name} />
          </span>
          <span className="ui-node-card-side">
            {badge === null ? (
              metaLine ? (
                <span className="ui-node-card-location" title={metaLine}>
                  {metaLine}
                </span>
              ) : null
            ) : badge.tone === 'slot' ? (
              badge.node
            ) : (
              <span className={`ui-node-card-badge is-${badge.tone}`}>{badge.node}</span>
            )}
          </span>
          {badge?.kind === 'status' ? null : <span className="sr-only">{status.label}</span>}
        </div>
        <NodeAccessLine hub={hub} accessCert={accessCert} compact />
      </div>

      <div className="ui-node-card-stats">
        {notInstalled ? (
          <span className="ui-node-stat-empty">{zh.overview.nodeCardInstallAgent}</span>
        ) : stats.length > 0 ? (
          stats.map((stat) => (
            <div className="ui-node-stat" key={stat.key}>
              <span className="ui-node-stat-label">{stat.label}</span>
              <span className="ui-node-stat-val num">{stat.value}</span>
            </div>
          ))
        ) : (
          <span className="ui-node-stat-empty">{zh.overview.nodeCardNoServices}</span>
        )}
      </div>
    </a>
  );
}
