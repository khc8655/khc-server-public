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
  accessModeShortLabel,
  accessSecurityInfo,
  endpointHost,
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
  Link,
  PageHeader,
  Row,
  Skeleton,
  Stack,
  StatusDot,
  Truncate,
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
        <PageHeader title={hubId} titleInNav />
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

  // 离线时在线数没有意义，只显示总数并标注缓存时间（节点最近一次上线）。
  const cachedHint =
    !reachable && node.lastSeenAt
      ? fmt(zh.overview.kpiCachedAgo, { time: formatRelativeTime(node.lastSeenAt) })
      : null;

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

  // 工作负载顶部计数带：只列非零项，颜色中性（异常在下面对应行里标一次）。
  const counters: Array<{ key: string; label: string; value: string; title?: string }> = [];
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
    counters.push({
      key: 'apps',
      label: zh.overview.pillApps,
      value: appsMetric.text,
      title: appHint || undefined,
    });
  }
  if (installedServices.length > 0) {
    counters.push({
      key: 'services',
      label: zh.hub.servicesSection,
      value: String(installedServices.length),
    });
  }
  if (peersMetric) {
    const peerHint = [
      overview.peers.interfaceName,
      overview.peers.listenPort ? `:${overview.peers.listenPort}` : null,
    ]
      .filter(Boolean)
      .join(' · ');
    counters.push({
      key: 'peers',
      label: zh.overview.pillPeers,
      value: peersMetric.text,
      title: peerHint || undefined,
    });
  }
  if (overview.forwards.total > 0) {
    const forwardHint = [
      overview.forwards.tcpCount > 0 ? `TCP ${overview.forwards.tcpCount}` : null,
      overview.forwards.udpCount > 0 ? `UDP ${overview.forwards.udpCount}` : null,
    ]
      .filter(Boolean)
      .join(' · ');
    counters.push({
      key: 'forwards',
      label: zh.hub.forwardsSection,
      value: String(overview.forwards.total),
      title: forwardHint || undefined,
    });
  }
  if (certMetric) {
    counters.push({
      key: 'certs',
      label: zh.overview.pillCerts,
      value: certMetric.daysText
        ? `${certMetric.countText} · ${certMetric.daysText}`
        : certMetric.countText,
      title: zh.overview.certsHintLibrary,
    });
  }

  const hostRows: Array<{ key: string; label: string; value: React.ReactNode }> = [];
  if (sysInfo) hostRows.push({ key: 'os', label: zh.hub.hostOs, value: sysInfo });
  if (uptimeText) hostRows.push({ key: 'uptime', label: zh.hub.hostUptime, value: uptimeText });
  const ipValue = (ip: string) => (
    <>
      <span className="ui-kv-text num">{ip}</span>
      <CopyButton value={ip} label={zh.secret.copy} />
    </>
  );
  const accessHost = endpointHost(node.endpoint) || node.domain || '';
  const accessSec = accessSecurityInfo(node, overview.accessCert);
  if (accessHost) {
    hostRows.push({
      key: 'access',
      label: zh.hub.accessAddress,
      value: (
        <>
          {node.accessMode === 'tunnel' ? (
            <span className="ui-node-card-access-chip">{accessModeShortLabel(node.accessMode)}</span>
          ) : null}
          <span className="ui-kv-text num">
            <Truncate text={accessHost} mode="middle" />
          </span>
          <CopyButton value={accessHost} label={zh.secret.copy} ariaLabel={zh.hub.copyAccessAddress} />
          {node.accessMode === 'ip' ? (
            <span className={`ui-access-sec ui-access-sec--${accessSec.tone}`}>{accessSec.text}</span>
          ) : null}
        </>
      ),
    });
  }
  // 明文接入没有证书；其余按接入方式显示接入证书状态。
  if (node.accessMode !== 'ip') {
    hostRows.push({
      key: 'access-cert',
      label: zh.hub.accessCert,
      value: <span className={`ui-access-sec ui-access-sec--${accessSec.tone}`}>{accessSec.text}</span>,
    });
  }
  hostRows.push({
    key: 'ipv4',
    label: zh.hub.ipAddress,
    value: publicIp ? ipValue(publicIp) : <span className="ui-muted">{zh.hub.ipUnprobed}</span>,
  });
  if (publicIpv6 && publicIpv6 !== publicIp) {
    hostRows.push({ key: 'ipv6', label: zh.hub.ipv6Address, value: ipValue(publicIpv6) });
  }
  if (agentVersion) {
    hostRows.push({
      key: 'agent',
      label: zh.hub.agentLabel,
      value: <span className="ui-kv-text num">v{agentVersion}</span>,
    });
  }
  hostRows.push({
    key: 'provider',
    label: zh.hub.provider,
    value: node.provider?.trim() || <span className="ui-muted">{zh.hub.notSet}</span>,
  });
  if (node.location?.trim()) {
    hostRows.push({ key: 'location', label: zh.hub.locationLabel, value: node.location.trim() });
  }
  hostRows.push({ key: 'expiry', label: zh.hub.expiresAt, value: expiryNode });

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

        <dl className="ui-kv ui-host-kv">
          {hostRows.map((row) => (
            <div className="ui-kv-row" key={row.key}>
              <dt className="ui-kv-key">{row.label}</dt>
              <dd className="ui-kv-value">{row.value}</dd>
            </div>
          ))}
        </dl>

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

  const chevron = (
    <span className="ui-overview-chevron" aria-hidden="true">
      ›
    </span>
  );

  return (
    <Stack gap={4}>
      <PageHeader title={node.name} titleInNav />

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

      <TodoChips items={todos} onOpen={goTo} />

      <div className="ui-bento">
        <Card title={zh.hub.servicesAndAppsTitle} padded={false}>
          {counters.length > 0 || cachedHint ? (
            <div className="ui-workload-band">
              {counters.map((item) => (
                <span className="ui-workload-count" key={item.key} title={item.title}>
                  <span className="ui-workload-label">{item.label}</span>
                  <span className="ui-workload-value num">{item.value}</span>
                </span>
              ))}
              {cachedHint ? <span className="ui-workload-cached">{cachedHint}</span> : null}
            </div>
          ) : null}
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
                      <div className="ui-overview-row is-linked" key={item.name}>
                        <button
                          type="button"
                          className="ui-overview-hit"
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
                        </button>
                        {item.url ? (
                          <span className="ui-overview-address">
                            <a
                              className="ui-overview-url num"
                              href={item.url}
                              target="_blank"
                              rel="noopener noreferrer"
                              title={item.url}
                            >
                              {item.url.replace(/^https:\/\//, '')} ↗
                            </a>
                            <CopyButton
                              value={item.url}
                              label={zh.secret.copy}
                              ariaLabel={fmt(zh.hub.copyAddressOf, { name: label })}
                              iconOnly
                            />
                          </span>
                        ) : null}
                        <span
                          className={
                            item.verdict === 'issue'
                              ? 'ui-overview-meta is-danger num'
                              : 'ui-overview-meta ui-muted'
                          }
                        >
                          {statusText}
                        </span>
                        {chevron}
                      </div>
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
                <Link to={paths.hubSection(hubId, 'ops')} label={zh.hub.goHost} />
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
            {overview.forwards.items.length > 0 ? (
              <div className="ui-overview-group">
                <div className="ui-overview-subhead">
                  <span>{zh.hub.forwardsSection}</span>
                  <Link to={paths.hubSection(hubId, 'wireguard')} label={zh.hub.enterNetwork} />
                </div>
                <div className="ui-overview-list">
                  {overview.forwards.items.map((forward) => {
                    // 用公网 IP 而不是节点域名：域名可能走 Cloudflare 代理，转发端口穿不过去。
                    const address = publicIp
                      ? `${publicIp.includes(':') ? `[${publicIp}]` : publicIp}:${forward.listenPort}`
                      : null;
                    return (
                      <div className="ui-overview-row is-linked" key={`forward:${forward.name}`}>
                        <button
                          type="button"
                          className="ui-overview-hit"
                          onClick={() => goTo(paths.hubSection(hubId, 'wireguard'))}
                        >
                          <StatusDot tone={reachable && forward.active === true ? 'ok' : 'neutral'} />
                          <span className="ui-overview-name">{forward.name}</span>
                        </button>
                        {address ? (
                          <span className="ui-overview-address">
                            <span className="ui-overview-url num">{address}</span>
                            <CopyButton
                              value={address}
                              label={zh.secret.copy}
                              ariaLabel={fmt(zh.hub.copyAddressOf, { name: forward.name })}
                              iconOnly
                            />
                          </span>
                        ) : null}
                        <span className="ui-overview-meta ui-muted num">
                          {`${forward.protocol.toUpperCase()}${address ? '' : ` ${forward.listenPort}`} → ${forward.targetHost}:${forward.targetPort}`}
                        </span>
                        {chevron}
                      </div>
                    );
                  })}
                </div>
              </div>
            ) : null}
        </Card>
        {hostCard}
      </div>
    </Stack>
  );
}
