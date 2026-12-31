import { useQuery } from '@tanstack/react-query';
import { useNavigate, useParams } from '@tanstack/react-router';
import type { OverviewInstalledService } from '@khc/contracts';
import { useHubChannelsContext } from '../app/HubChannelsProvider';
import { isAuthErrorText } from '../data/channels';
import { agentReleasesQueryOptions, latestNewerAgentRelease } from '../data/agent';
import { ApiError } from '../data/client';
import { pickFailedUnits } from '../data/failedUnits';
import { splitFailedUnits } from '../data/managedUnits';
import { formatBytes, formatDuration, formatPercent, formatRelativeTime } from '../i18n/format';
import { toErrorText } from '../i18n/errors';
import { fmt, zh } from '../i18n/zh';
import {
  NodeAccessLine,
  daysLeftFromDate,
  formatCertMetric,
  formatRatioMetric,
} from '../patterns/NodePresentation';
import { TodoChips, type TodoChip } from '../patterns/TodoChips';
import { paths } from '../registry/routes';
import {
  Banner,
  Button,
  Card,
  CopyButton,
  Grid,
  Link,
  PageHeader,
  Row,
  Skeleton,
  Stack,
  StatusDot,
} from '../ui';
import {
  NODE_EXPIRY_WARN_DAYS,
  isNodeExpiringSoon,
  nodeExpiryTone,
  resourceTone,
} from '../registry/thresholds';

function meterTone(kind: string, pct: number): 'normal' | 'warn' | 'danger' {
  if (kind !== 'cpu' && kind !== 'mem' && kind !== 'disk') return 'normal';
  const tone = resourceTone(kind, pct);
  return tone === 'neutral' ? 'normal' : tone;
}

export default function HubOverviewPage() {
  const { hubId } = useParams({ from: '/hubs/$hubId' });
  const navigate = useNavigate();
  const goTo = (href: string) => void navigate({ href });
  const { overviewQuery, live } = useHubChannelsContext();
  const releasesQuery = useQuery(agentReleasesQueryOptions());

  if (overviewQuery.isLoading && !overviewQuery.data) {
    return (
      <Stack gap={4}>
        <PageHeader title={hubId} />
        <Skeleton height={84} />
        <Skeleton height={220} />
      </Stack>
    );
  }

  if (overviewQuery.error && !overviewQuery.data) {
    const notFound =
      overviewQuery.error instanceof ApiError && overviewQuery.error.status === 404;
    return (
      <Stack gap={4}>
        <PageHeader title={zh.hub.notFound} />
        <Banner
          tone={notFound ? 'neutral' : 'danger'}
          title={fmt(zh.errors.loadTitle, { page: zh.nav.hubOverview })}
          description={toErrorText(overviewQuery.error, zh.errors.loadHint)}
          action={
            notFound ? undefined : (
              <Button
                label={zh.common.retry}
                size="sm"
                onClick={() => void overviewQuery.refetch()}
              />
            )
          }
        />
      </Stack>
    );
  }

  const data = overviewQuery.data;
  if (!data) {
    return (
      <Stack gap={4}>
        <PageHeader title={zh.hub.notFound} />
      </Stack>
    );
  }

  const { node, reachable, state, overview } = data;
  const snapshot = live.snapshot;
  const ops = snapshot?.ops ?? state?.ops ?? null;
  const hostMetrics = snapshot?.host ?? state?.host ?? null;
  const hostStatic = snapshot?.host ?? state?.host ?? overview.host;
  const agentVersion = snapshot?.agent?.version ?? overview.host?.agentVersion ?? null;
  const newerAgent = latestNewerAgentRelease(releasesQuery.data, agentVersion);

  const authError = isAuthErrorText(data.error);

  // 「需要处理」只收面板受管 failed 单元；系统自带单元仅在主机卡保留灰色入口（PR #96/#97）。
  const failedUnitsOrNull =
    pickFailedUnits(snapshot?.ops, state?.ops?.services) ?? overview.failedUnits;
  const { managed: managedFailedUnits, system: systemFailedUnits } = splitFailedUnits(
    failedUnitsOrNull ?? [],
  );

  const todos: TodoChip[] = [];
  for (const unit of managedFailedUnits) {
    todos.push({
      id: `unit:${unit}`,
      tone: 'danger',
      badge: zh.hub.todoFailedUnitBadge,
      name: unit,
      to: paths.hubSection(hubId, 'ops'),
    });
  }
  if (reachable) {
    for (const issue of overview.apps.issues) {
      todos.push({
        id: `app:${issue.name}`,
        tone: 'danger',
        badge: zh.overview.todoAppIssueBadge,
        name: issue.name,
        desc:
          issue.status !== null
            ? `HTTP ${issue.status}`
            : zh.overview.todoAppUnreachable,
        to: paths.hubSection(hubId, 'sites'),
      });
    }
    if (overview.peers.enabled) {
      for (const peerName of overview.peers.offline) {
        todos.push({
          id: `peer:${peerName}`,
          tone: 'warn',
          badge: zh.hub.todoPeerBadge,
          name: peerName,
          to: paths.hubSection(hubId, 'wireguard'),
        });
      }
    }
  }
  for (const cert of overview.certs.expiring) {
    todos.push({
      id: `cert:${cert.id}`,
      tone: cert.daysLeft <= 0 ? 'danger' : 'warn',
      badge:
        cert.daysLeft <= 0 ? zh.overview.todoCertExpiredBadge : zh.hub.todoCertBadge,
      name: cert.name,
      desc:
        cert.daysLeft < 0
          ? zh.overview.todoCertExpired
          : cert.daysLeft === 0
            ? zh.overview.todoCertToday
            : fmt(zh.overview.todoCertExpiring, { days: cert.daysLeft }),
      to: `${paths.settings}?tab=certs&drawer=${encodeURIComponent(`cert:${cert.id}`)}`,
    });
  }

  const expiryDaysLeft = overview.expiresDaysLeft ?? daysLeftFromDate(node.expiresAt);
  if (isNodeExpiringSoon(expiryDaysLeft)) {
    todos.push({
      id: `node-expiry:${node.id}`,
      tone: nodeExpiryTone(expiryDaysLeft) === 'danger' ? 'danger' : 'warn',
      badge:
        expiryDaysLeft <= 0 ? zh.overview.todoNodeExpiredBadge : zh.overview.todoNodeExpiringBadge,
      name: node.name,
      desc:
        expiryDaysLeft < 0
          ? fmt(zh.overview.todoNodeExpiredDays, { days: Math.abs(expiryDaysLeft) })
          : expiryDaysLeft === 0
            ? zh.overview.todoNodeToday
            : fmt(zh.overview.todoNodeExpiring, { days: expiryDaysLeft }),
      to: paths.hubSection(hubId, 'settings'),
    });
  }
  if (newerAgent && agentVersion) {
    todos.push({
      id: `agent-upgrade:${hubId}`,
      tone: 'warn',
      badge: zh.agent.todoUpgradeBadge,
      name: `Agent v${newerAgent.version}`,
      desc: fmt(zh.agent.todoUpgradeDesc, {
        current: agentVersion,
        latest: newerAgent.version,
      }),
      to: paths.hubSection(hubId, 'settings'),
    });
  }

  // R2/R3 指标带：与首页节点卡片完全同源，只展示非零项。
  const appsMetric = formatRatioMetric({
    online: overview.apps.online,
    total: overview.apps.total,
    reachable,
  });
  const peersMetric =
    overview.peers.enabled
      ? formatRatioMetric({
          online: overview.peers.online,
          total: overview.peers.total,
          reachable,
        })
      : null;
  const certMetric = formatCertMetric(overview.certs);

  // render #5：离线时在线数没有意义，只显示总数并标注缓存时间（节点最近一次上线）。
  const cachedHint =
    !reachable && node.lastSeenAt
      ? fmt(zh.overview.kpiCachedAgo, { time: formatRelativeTime(node.lastSeenAt) })
      : null;

  const kpis: Array<{
    key: string;
    label: string;
    value: React.ReactNode;
    hint?: string;
    tone?: 'ok' | 'warn' | 'danger' | 'neutral';
  }> = [];

  if (appsMetric) {
    const appHint = [
      overview.apps.staticCount > 0
        ? fmt(zh.overview.kpiStaticSites, { count: overview.apps.staticCount })
        : null,
      overview.apps.redirectCount > 0
        ? fmt(zh.overview.kpiRedirectSites, { count: overview.apps.redirectCount })
        : null,
    ]
      .filter(Boolean)
      .join(' · ');
    kpis.push({
      key: 'apps',
      label: appsMetric.kind === 'total-only' ? zh.overview.kpiAppsTotal : zh.overview.metricApps,
      value: <span className="num">{appsMetric.text}</span>,
      hint: [appHint, cachedHint].filter(Boolean).join(' · ') || undefined,
      tone: appsMetric.tone === 'ok' ? 'neutral' : appsMetric.tone,
    });
  }

  if (peersMetric) {
    const peerHint = [
      overview.peers.interfaceName,
      overview.peers.listenPort ? `:${overview.peers.listenPort}` : null,
    ]
      .filter(Boolean)
      .join(' · ');
    kpis.push({
      key: 'peers',
      label: peersMetric.kind === 'total-only' ? zh.overview.metricPeersTotal : zh.overview.metricPeers,
      value: <span className="num">{peersMetric.text}</span>,
      hint: [peerHint, cachedHint].filter(Boolean).join(' · ') || undefined,
      tone: peersMetric.tone === 'ok' ? 'neutral' : peersMetric.tone,
    });
  }

  if (overview.forwards.total > 0) {
    const forwardHint = [
      overview.forwards.tcpCount > 0 ? `TCP ${overview.forwards.tcpCount}` : null,
      overview.forwards.udpCount > 0 ? `UDP ${overview.forwards.udpCount}` : null,
    ]
      .filter(Boolean)
      .join(' · ');
    kpis.push({
      key: 'forwards',
      label: zh.overview.metricForwards,
      value: (
        <span className="num">
          {fmt(zh.overview.metricForwardsValue, { count: overview.forwards.total })}
        </span>
      ),
      hint: forwardHint || undefined,
    });
  }

  if (certMetric) {
    kpis.push({
      key: 'certs',
      label: zh.overview.metricCerts,
      value: <span className="num">{certMetric.text}</span>,
      hint: zh.overview.certsHintLibrary,
      tone: certMetric.tone,
    });
  }

  const hasPeers = overview.peers.enabled && overview.peers.items.length > 0;
  const publicIp = snapshot?.host?.publicIp ?? overview.publicIp ?? null;
  const publicIpv6 = snapshot?.host?.publicIpv6 ?? overview.publicIpv6 ?? null;

  const snapshotServicesByUnit = new Map<string, OverviewInstalledService['state']>();
  for (const s of snapshot?.ops?.services?.services ?? []) {
    const rawState = String(s.state ?? '').toLowerCase();
    const mapped: OverviewInstalledService['state'] =
      rawState === 'active' || rawState === 'running'
        ? 'running'
        : rawState === 'failed'
          ? 'failed'
          : rawState === 'inactive' || rawState === 'dead' || rawState === 'stopped'
            ? 'stopped'
            : 'unknown';
    const bare = s.name.replace(/\.service$/, '');
    snapshotServicesByUnit.set(s.name, mapped);
    snapshotServicesByUnit.set(bare, mapped);
    snapshotServicesByUnit.set(`${bare}.service`, mapped);
  }

  const installedServices: OverviewInstalledService[] = (overview.installedServices ?? []).map(
    (svc) => {
      if (svc.target.kind === 'systemd') {
        const liveState = snapshotServicesByUnit.get(svc.target.unit);
        if (liveState) {
          return { ...svc, state: liveState };
        }
      }
      return svc;
    },
  );

  const serviceStateLabel = (state: OverviewInstalledService['state']): string => {
    switch (state) {
      case 'running':
        return zh.hub.serviceRunning;
      case 'failed':
        return zh.hub.serviceFailed;
      case 'stopped':
        return zh.hub.serviceStopped;
      default:
        return zh.hub.serviceUnknown;
    }
  };

  const serviceDotTone = (state: OverviewInstalledService['state']): 'ok' | 'danger' | 'neutral' => {
    if (state === 'running') return 'ok';
    if (state === 'failed') return 'danger';
    return 'neutral';
  };

  const openServiceTarget = (svc: OverviewInstalledService) => {
    const { target } = svc;
    if (target.kind === 'systemd') {
      void navigate({
        to: '/hubs/$hubId/ops',
        params: { hubId },
        search: { unit: target.unit, ...(target.user ? { user: target.user } : {}) },
      });
      return;
    }
    if (target.kind === 'manifest') {
      void navigate({
        to: '/hubs/$hubId/sites',
        params: { hubId },
        search: { installed: `${target.manifestId}::${target.instance}` },
      });
      return;
    }
    if (target.app === 'caddy-site') {
      void navigate({ to: '/hubs/$hubId/sites', params: { hubId } });
      return;
    }
    if (target.app === 'wireguard') {
      void navigate({ to: '/hubs/$hubId/wireguard', params: { hubId } });
      return;
    }
    void navigate({
      to: '/hubs/$hubId/apps/$app',
      params: { hubId, app: target.app },
    });
  };

  // 主机卡实时资源条（仅在读到百分比数值时展示，离线时不造 0% / —）。
  const cpuPct = ops?.cpu?.usagePercent ?? null;
  const memPct = ops?.mem?.percent ?? null;
  const memUsed = ops?.mem?.used ?? null;
  const memTotal = ops?.mem?.total ?? null;
  const diskPct = ops?.disks?.[0]?.percent ?? null;
  const loadAvg = hostMetrics?.load?.[0] ?? ops?.cpu?.load?.[0] ?? null;

  const meters: Array<{ key: string; label: string; pct: number; detail?: string }> = [];
  if (typeof cpuPct === 'number' && Number.isFinite(cpuPct)) {
    meters.push({
      key: 'cpu',
      label: zh.hub.meterCpu,
      pct: Math.max(0, Math.min(100, cpuPct)),
      detail: loadAvg !== null ? fmt(zh.hub.meterLoad, { load: loadAvg.toFixed(2) }) : undefined,
    });
  }
  if (typeof memPct === 'number' && Number.isFinite(memPct)) {
    meters.push({
      key: 'mem',
      label: zh.hub.meterMem,
      pct: Math.max(0, Math.min(100, memPct)),
      detail:
        memUsed !== null && memTotal !== null
          ? `${formatBytes(memUsed)} / ${formatBytes(memTotal)}`
          : undefined,
    });
  }
  if (typeof diskPct === 'number' && Number.isFinite(diskPct)) {
    meters.push({
      key: 'disk',
      label: zh.hub.meterDisk,
      pct: Math.max(0, Math.min(100, diskPct)),
    });
  }

  const sysInfo = [hostStatic?.hostname, hostStatic?.os, hostStatic?.kernel]
    .filter((item): item is string => Boolean(item && item.trim()))
    .join(' · ');
  const uptimeText =
    hostStatic?.uptime && hostStatic.uptime > 0 ? formatDuration(hostStatic.uptime, { precision: 2 }) : null;

  const expiryNode = (() => {
    if (!node.expiresAt) {
      return <span className="ui-muted">{zh.hub.expiryUnset}</span>;
    }
    if (expiryDaysLeft === null || expiryDaysLeft > NODE_EXPIRY_WARN_DAYS) {
      return <span className="num">{node.expiresAt}</span>;
    }
    if (expiryDaysLeft > 0) {
      return (
        <span className="ui-host-expiry is-warn num">
          {fmt(zh.hub.expiresInDays, { date: node.expiresAt, days: expiryDaysLeft })}
        </span>
      );
    }
    if (expiryDaysLeft === 0) {
      return (
        <span className="ui-host-expiry is-danger num">
          {fmt(zh.hub.expiresTodayWithDate, { date: node.expiresAt })}
        </span>
      );
    }
    return (
      <span className="ui-host-expiry is-danger num">
        {fmt(zh.hub.expiresExpiredDays, {
          date: node.expiresAt,
          days: Math.abs(expiryDaysLeft),
        })}
      </span>
    );
  })();

  const hostCard = (
    <Card
      title={zh.hub.hostTitle}
      action={<Link to={paths.hubSection(hubId, 'ops')} label={zh.hub.enterHost} />}
    >
      <Stack gap={3}>
        {meters.length > 0 ? (
          <div className="ui-host-meters">
            {meters.map((meter) => {
              const tone = meterTone(meter.key, meter.pct);
              const pctText = formatPercent(meter.pct);
              return (
                <div className="ui-meter" key={meter.key}>
                  <div className="ui-meter-head">
                    <span className="ui-meter-label">{meter.label}</span>
                    <span className="ui-meter-val num">
                      {pctText}
                      {meter.detail ? (
                        <span className="ui-meter-detail"> · {meter.detail}</span>
                      ) : null}
                    </span>
                  </div>
                  <div className="ui-meter-track">
                    <div
                      className={`ui-meter-fill${tone === 'normal' ? '' : ` is-${tone}`}`}
                      style={{ width: `${meter.pct}%` }}
                    />
                  </div>
                </div>
              );
            })}
          </div>
        ) : !reachable ? (
          <p className="ui-muted">{zh.hub.hostOfflineMetrics}</p>
        ) : null}

        {sysInfo ? (
          <Row justify="between" gap={3} wrap>
            <span className="ui-muted">{zh.hub.hostOs}</span>
            <span>{sysInfo}</span>
          </Row>
        ) : null}

        {uptimeText ? (
          <Row justify="between" gap={3} wrap>
            <span className="ui-muted">{zh.hub.hostUptime}</span>
            <span>{uptimeText}</span>
          </Row>
        ) : null}

        <Row justify="between" gap={3} wrap>
          <span className="ui-muted">{zh.hub.ipAddress}</span>
          {publicIp ? (
            <Row gap={2} align="center">
              <span className="mono">{publicIp}</span>
              <CopyButton value={publicIp} label={zh.secret.copy} />
            </Row>
          ) : (
            <span className="ui-muted">{zh.hub.ipUnprobed}</span>
          )}
        </Row>

        {publicIpv6 && publicIpv6 !== publicIp ? (
          <Row justify="between" gap={3} wrap>
            <span className="ui-muted">{zh.hub.ipv6Address}</span>
            <Row gap={2} align="center">
              <span className="mono">{publicIpv6}</span>
              <CopyButton value={publicIpv6} label={zh.secret.copy} />
            </Row>
          </Row>
        ) : null}

        <Row justify="between" gap={3} wrap>
          <span className="ui-muted">{zh.hub.provider}</span>
          <span className={node.provider?.trim() ? undefined : 'ui-muted'}>
            {node.provider?.trim() || zh.hub.notSet}
          </span>
        </Row>

        {node.location?.trim() ? (
          <Row justify="between" gap={3} wrap>
            <span className="ui-muted">{zh.hub.locationLabel}</span>
            <span>{node.location.trim()}</span>
          </Row>
        ) : null}

        <Row justify="between" gap={3} wrap>
          <span className="ui-muted">{zh.hub.expiresAt}</span>
          {expiryNode}
        </Row>

        {systemFailedUnits.length > 0 ? (
          <button
            type="button"
            className="ui-service-row is-more"
            onClick={() => goTo(paths.hubSection(hubId, 'ops'))}
          >
            <span className="ui-service-name ui-muted">
              {fmt(zh.hub.systemUnitsFailed, { count: systemFailedUnits.length })}
            </span>
            <span className="ui-service-chevron" aria-hidden="true">
              ›
            </span>
          </button>
        ) : null}
      </Stack>
    </Card>
  );

  return (
    <Stack gap={4}>
      <PageHeader title={node.name} titleInNav>
        <NodeAccessLine
          hub={node}
          accessCert={overview.accessCert}
          trailing={agentVersion ? `Agent v${agentVersion}` : undefined}
        />
      </PageHeader>

      {authError ? (
        <Banner
          tone="danger"
          title={zh.hub.authFailedTitle}
          description={zh.hub.authFailedHint}
          action={
            <Button
              label={zh.hub.authFailedAction}
              size="sm"
              onClick={() => goTo(paths.hubSection(hubId, 'settings'))}
            />
          }
        />
      ) : !reachable && node.lastSeenAt === null ? (
        <Banner
          tone="info"
          title={zh.hub.notInstalledTitle}
          description={zh.hub.notInstalledHint}
          action={
            <Button
              label={zh.hub.notInstalledAction}
              size="sm"
              variant="primary"
              onClick={() => goTo(`${paths.hubSection(hubId, 'settings')}?action=install`)}
            />
          }
        />
      ) : null}

      {kpis.length > 0 ? (
        <div
          className="ui-kpi-strip"
          // 栅格固定 4 列（窄屏 2 列）：离线 / 指标少时也不让一张卡占满整行（render #5）。
          data-cols={4}
          role="region"
          aria-label={zh.nav.hubOverview}
        >
          {kpis.map((item) => (
            <div
              className={`ui-stat${
                item.tone === 'danger'
                  ? ' ui-stat--danger'
                  : item.tone === 'warn'
                    ? ' ui-stat--warn'
                    : ''
              }`}
              key={item.key}
            >
              <div className="ui-stat-head">
                <span className="ui-stat-label">{item.label}</span>
              </div>
              <div className="ui-stat-value">{item.value}</div>
              {item.hint ? <div className="ui-stat-hint">{item.hint}</div> : null}
            </div>
          ))}
        </div>
      ) : null}

      <TodoChips items={todos} onOpen={goTo} />

      <Grid cols={2}>
        <Card title={zh.hub.servicesAndAppsTitle}>
          <Stack gap={3}>
            <div className="ui-overview-group">
              <div className="ui-overview-subhead">
                <span>{zh.hub.appsSection}</span>
                <Link to={paths.hubSection(hubId, 'sites')} label={zh.hub.enterSites} />
              </div>
              {overview.apps.items.length > 0 ? (
                <div className="ui-overview-list">
                  {overview.apps.items.map((item) => {
                    const label = item.name || item.domain;
                    const dotTone =
                      item.verdict === 'online'
                        ? 'ok'
                        : item.verdict === 'issue'
                          ? 'danger'
                          : 'neutral';
                    const statusText =
                      item.verdict === 'online'
                        ? zh.hub.appNormal
                        : item.verdict === 'issue'
                          ? item.status !== null
                            ? `HTTP ${item.status}`
                            : zh.overview.todoAppUnreachable
                          : zh.hub.appUnknown;
                    return (
                      <button
                        type="button"
                        key={item.name}
                        className="ui-overview-row"
                        onClick={() =>
                          void navigate({
                            to: '/hubs/$hubId/sites',
                            params: { hubId },
                            search: { drawer: `site:${encodeURIComponent(item.name)}` },
                          })
                        }
                      >
                        <StatusDot tone={dotTone} />
                        <span className="ui-overview-name">{label}</span>
                        <span
                          className={
                            item.verdict === 'issue'
                              ? 'ui-overview-meta is-danger num'
                              : 'ui-overview-meta ui-muted'
                          }
                        >
                          {statusText}
                        </span>
                        <span className="ui-overview-chevron" aria-hidden="true">
                          ›
                        </span>
                      </button>
                    );
                  })}
                </div>
              ) : (
                <p className="ui-overview-empty">{zh.hub.noPublishedApps}</p>
              )}
            </div>

            <div className="ui-overview-group">
              <div className="ui-overview-subhead">
                <span>{zh.hub.servicesSection}</span>
                <Link to={paths.hubSection(hubId, 'ops')} label={zh.nav.ops} />
              </div>
              {installedServices.length > 0 ? (
                <div className="ui-overview-list">
                  {installedServices.map((svc) => (
                    <button
                      type="button"
                      key={svc.key}
                      className="ui-overview-row"
                      onClick={() => openServiceTarget(svc)}
                    >
                      <StatusDot tone={serviceDotTone(svc.state)} />
                      <span className="ui-overview-name">{svc.name}</span>
                      <span
                        className={
                          svc.state === 'failed'
                            ? 'ui-overview-meta is-danger'
                            : 'ui-overview-meta ui-muted'
                        }
                      >
                        {serviceStateLabel(svc.state)}
                      </span>
                      <span className="ui-overview-chevron" aria-hidden="true">
                        ›
                      </span>
                    </button>
                  ))}
                </div>
              ) : (
                <p className="ui-overview-empty">{zh.hub.noInstalledServices}</p>
              )}
            </div>

            {hasPeers ? (
              <div className="ui-overview-group">
                <div className="ui-overview-subhead">
                  <span>{zh.hub.tunnelNodesSection}</span>
                  <Link
                    to={paths.hubSection(hubId, 'wireguard')}
                    label={zh.hub.enterNetwork}
                  />
                </div>
                <div className="ui-overview-list">
                  {overview.peers.items.map((peer) => (
                    <button
                      type="button"
                      key={`peer:${peer.name}`}
                      className="ui-overview-row"
                      onClick={() =>
                        void navigate({
                          to: '/hubs/$hubId/wireguard',
                          params: { hubId },
                          search: { drawer: `peer:${encodeURIComponent(peer.name)}` },
                        })
                      }
                    >
                      <StatusDot tone={peer.online === true ? 'ok' : 'neutral'} />
                      <span className="ui-overview-name">{peer.name}</span>
                      <span className="ui-overview-meta ui-muted">
                        {peer.online === true ? zh.hub.peerOnline : zh.hub.peerOffline}
                      </span>
                      <span className="ui-overview-chevron" aria-hidden="true">
                        ›
                      </span>
                    </button>
                  ))}
                </div>
              </div>
            ) : null}
          </Stack>
        </Card>
        {hostCard}
      </Grid>
    </Stack>
  );
}
