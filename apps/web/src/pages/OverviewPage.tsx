import { useState, type ReactNode } from 'react';
import { useQuery } from '@tanstack/react-query';
import { useNavigate } from '@tanstack/react-router';
import { useOptionalBatchAgentUpgrade } from '../app/BatchAgentUpgradeProvider';
import { agentReleasesQueryOptions, latestNewerAgentRelease } from '../data/agent';
import type { BatchUpgradeTarget } from '../data/batchAgentUpgrade';
import { hubNotInstalled, hubOutageDays, useHubProbe, type HubView } from '../data/useHubProbe';
import { useAutoRenewCerts } from '../data/useAutoRenewCerts';
import { formatRelativeTime } from '../i18n/format';
import { fmt, zh } from '../i18n/zh';
import { ConfirmAction } from '../patterns';
import { NodeExpiryChip, daysLeftFromDate, formatRatioMetric } from '../patterns/NodePresentation';
import { HubCard } from '../patterns/HubCard';
import { TodoChips, type TodoChip } from '../patterns/TodoChips';
import { action } from '../registry/actions';
import { paths } from '../registry/routes';
import { PANEL_VERSION_LABEL } from '../version';
import {
  Badge,
  Banner,
  Button,
  Card,
  EmptyState,
  Grid,
  PageHeader,
  ProgressBar,
  Row,
  SearchInput,
  Skeleton,
  Stack,
  InlineError,
} from '../ui';
import { isExpiringSoon, isNodeExpiringSoon, nodeExpiryTone } from '../registry/thresholds';

type HubFilterMode = 'all' | 'attention' | 'online' | 'offline';

function hubNeedsAttention(hub: HubView, expiryWarn: boolean): boolean {
  if (hubNotInstalled(hub)) return false;
  if (hub.probed && hub.status === 'offline') return true;
  if (expiryWarn) return true;
  if (hub.probed && hub.status === 'online' && hub.projection) {
    const p = hub.projection;
    return (
      p.apps.issues.length > 0 ||
      p.peers.offline.length > 0 ||
      p.certs.expiring.length > 0 ||
      p.accessCert?.tlsState === 'failed' ||
      isExpiringSoon(p.accessCert?.daysLeft)
    );
  }
  return false;
}

interface KpiItem {
  key: string;
  label: string;
  value: ReactNode;
  hint: string;
  tone?: 'warn' | 'danger' | 'neutral';
}

export function OverviewPage() {
  const routerNavigate = useNavigate();
  const batchUpgrade = useOptionalBatchAgentUpgrade();
  const goTo = (to: string) => void routerNavigate({ href: to });
  const [filterMode, setFilterMode] = useState<HubFilterMode>('all');
  const [searchQuery, setSearchQuery] = useState('');
  const [batchUpgradeConfirmOpen, setBatchUpgradeConfirmOpen] = useState(false);
  const batchProgress = batchUpgrade?.progress ?? null;

  const releasesQuery = useQuery(agentReleasesQueryOptions());
  const latestRelease = releasesQuery.data?.[0] ?? null;

  // 首页并发发起 GET /nodes + GET /certs/expiring，随后按节点并发 POST /nodes/:id/probe（快的先显示）。
  const {
    hubs,
    hubsQuery,
    phase,
    error: probeError,
    probe,
    counts,
    probedAt,
    expiringCerts,
    expiringCertsFresh,
  } = useHubProbe();
  useAutoRenewCerts(expiringCerts, { enabled: expiringCertsFresh });
  const visibleExpiringCerts = expiringCerts.filter((cert) => isExpiringSoon(cert.daysLeft));
  const probing = phase === 'probing';
  const refreshing = probing || hubsQuery.isFetching;
  const runProbe = () => void probe({ force: true });

  const upgradeableTargets: BatchUpgradeTarget[] = hubs
    .filter(
      (hub) =>
        hub.probed &&
        hub.status === 'online' &&
        latestNewerAgentRelease(releasesQuery.data, hub.agentVersion) !== null,
    )
    .map((hub) => ({
      id: hub.id,
      name: hub.name,
      currentVersion: hub.agentVersion ?? '',
    }));

  const startBatchUpgrade = async () => {
    if (!latestRelease || upgradeableTargets.length === 0 || !batchUpgrade) return;
    const snapshotTargets = [...upgradeableTargets];
    setBatchUpgradeConfirmOpen(false);
    await batchUpgrade.start(snapshotTargets, latestRelease);
    await probe({ force: true });
  };

  // 聚合「需要处理」分诊列表（R3：离线节点只报节点离线，不重复拆成应用/Peer 离线）。
  const todos: TodoChip[] = [];

  for (const hub of hubs) {
    // S-03：待接入（未安装 Agent）是中性状态，不进「需要处理」，卡片上给安装入口。
    if (hubNotInstalled(hub)) continue;
    if (hub.probed && hub.status === 'offline') {
      const outageDays = hubOutageDays(hub);
      todos.push({
        id: `node:${hub.id}`,
        tone: 'danger',
        badge: zh.overview.todoOfflineBadge,
        name: hub.name,
        desc:
          outageDays !== null && outageDays >= 1
            ? fmt(zh.status.staleDays, { days: outageDays })
            : zh.overview.todoOfflineControlUnreachable,
        to: paths.hub(hub.id),
      });
      continue;
    }

    if (hub.probed && hub.status === 'online' && hub.projection) {
      for (const issue of hub.projection.apps.issues) {
        const siteLabel =
          issue.domain && issue.domain !== issue.name
            ? `${issue.domain}（${issue.name}）`
            : issue.domain || issue.name;
        todos.push({
          id: `app:${hub.id}:${issue.name}`,
          tone: 'danger',
          badge: zh.overview.todoAppIssueBadge,
          name: `${hub.name} · ${siteLabel}`,
          desc:
            issue.status !== null
              ? `HTTP ${issue.status}`
              : zh.overview.todoAppUnreachable,
          to: paths.hubSection(hub.id, 'sites'),
        });
      }
      for (const peerName of hub.projection.peers.offline) {
        todos.push({
          id: `peer:${hub.id}:${peerName}`,
          tone: 'warn',
          badge: zh.hub.todoPeerBadge,
          name: `${hub.name} · ${peerName}`,
          to: paths.hubSection(hub.id, 'wireguard'),
        });
      }
    }
  }

  for (const cert of visibleExpiringCerts) {
    todos.push({
      id: `cert:${cert.id}`,
      tone: cert.daysLeft <= 0 ? 'danger' : 'warn',
      badge: zh.hub.todoCertBadge,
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

  for (const hub of hubs) {
    const expiryDaysLeft = hub.projection?.expiresDaysLeft ?? daysLeftFromDate(hub.expiresAt);
    if (!isNodeExpiringSoon(expiryDaysLeft)) continue;
    todos.push({
      id: `node-expiry:${hub.id}`,
      tone: nodeExpiryTone(expiryDaysLeft) === 'danger' ? 'danger' : 'warn',
      badge:
        expiryDaysLeft <= 0 ? zh.overview.todoNodeExpiredBadge : zh.overview.todoNodeExpiringBadge,
      name: hub.name,
      desc:
        expiryDaysLeft < 0
          ? fmt(zh.overview.todoNodeExpiredDays, { days: Math.abs(expiryDaysLeft) })
          : expiryDaysLeft === 0
            ? zh.overview.todoNodeToday
            : fmt(zh.overview.todoNodeExpiring, { days: expiryDaysLeft }),
      to: paths.hubSection(hub.id, 'settings'),
    });
  }

  // 状态标题 + 一行内联摘要（v3）：合计为 0 的项不显示；没有实测值时只给总数，不伪造「0 在线」。
  const probedCount = hubs.filter((hub) => hub.probed).length;
  const managedTotal = hubs.length - counts.notInstalled;
  const pageTitle = (() => {
    if (hubsQuery.isError && !hubsQuery.data) return zh.overview.title;
    if (hubsQuery.isLoading) return zh.overview.summaryProbing;
    if (hubs.length === 0) return zh.overview.summaryEmpty;
    // 待接入节点不计入在线/离线，否则新建节点会让首页报「全部离线」。
    if (managedTotal === 0) return fmt(zh.overview.titleAllPending, { count: hubs.length });
    if (counts.offline > 0) {
      return fmt(zh.overview.titlePartial, { online: counts.online, offline: counts.offline });
    }
    if (counts.online === managedTotal) return fmt(zh.overview.titleAllOnline, { count: managedTotal });
    // 有任何一条结论就按结论写标题，未返回的数量放在摘要里。
    if (probedCount === 0 && phase === 'probing') return zh.overview.summaryProbing;
    return fmt(zh.overview.titleSomeOnline, { online: counts.online, total: managedTotal });
  })();

  const pendingCount = phase === 'probing' && probedCount > 0 ? hubs.length - probedCount : 0;

  let appsTotal = 0;
  let appsKnownTotal = 0;
  let appsKnownOnline = 0;
  let peersTotal = 0;
  let peersKnownTotal = 0;
  let peersKnownOnline = 0;
  let forwardsTotal = 0;
  let certsTotal = 0;
  for (const hub of hubs) {
    const p = hub.projection;
    const live = hub.probed && hub.status === 'online';
    appsTotal += p ? p.apps.total : (hub.summary?.sites?.total ?? 0);
    if (live && p && p.apps.online !== null) {
      appsKnownTotal += p.apps.total;
      appsKnownOnline += p.apps.online;
    }
    peersTotal += p ? (p.peers.enabled ? p.peers.total : 0) : (hub.summary?.peers ?? 0);
    if (live && p?.peers.enabled && p.peers.online !== null) {
      peersKnownTotal += p.peers.total;
      peersKnownOnline += p.peers.online;
    }
    forwardsTotal += p ? p.forwards.total : (hub.summary?.forwards ?? 0);
    certsTotal += p?.certs.count ?? 0;
  }

  const ratioSummary = (label: string, knownOnline: number, knownTotal: number, total: number) => {
    if (total <= 0) return null;
    return knownTotal > 0 ? `${label} ${knownOnline}/${knownTotal}` : `${label} ${total}`;
  };
  const summaryParts =
    hubs.length === 0
      ? []
      : [
          pendingCount > 0 ? fmt(zh.overview.summaryPendingProbe, { count: pendingCount }) : null,
          ratioSummary(zh.overview.pillApps, appsKnownOnline, appsKnownTotal, appsTotal),
          ratioSummary(zh.overview.pillPeers, peersKnownOnline, peersKnownTotal, peersTotal),
          forwardsTotal > 0 ? `${zh.overview.pillForwards} ${forwardsTotal}` : null,
          certsTotal > 0
            ? `${zh.overview.pillCerts} ${fmt(zh.overview.certMetricCount, { count: certsTotal })}`
            : null,
          probedAt ? fmt(zh.overview.summaryRecentProbe, { time: formatRelativeTime(probedAt) }) : null,
        ].filter(Boolean);

  const nodeEntries = hubs.map((hub) => {
    const expiryDaysLeft = hub.projection?.expiresDaysLeft ?? daysLeftFromDate(hub.expiresAt);
    const expiryWarn = isNodeExpiringSoon(expiryDaysLeft);
    const notInstalled = hubNotInstalled(hub);
    const isOffline = !notInstalled && hub.probed && hub.status === 'offline';
    const isOnline = !notInstalled && hub.probed && hub.status === 'online';
    const attention = hubNeedsAttention(hub, expiryWarn);
    return { hub, expiryDaysLeft, expiryWarn, notInstalled, isOffline, isOnline, attention };
  });

  const attentionCount = nodeEntries.filter((e) => e.attention).length;
  const normalizedQuery = searchQuery.trim().toLowerCase();
  const filteredEntries = nodeEntries.filter((entry) => {
    if (filterMode === 'attention' && !entry.attention) return false;
    if (filterMode === 'online' && !entry.isOnline) return false;
    if (filterMode === 'offline' && !entry.isOffline) return false;
    if (!normalizedQuery) return true;
    const h = entry.hub;
    const haystack = [h.name, h.provider, h.location, h.domain, h.endpoint]
      .filter(Boolean)
      .join(' ')
      .toLowerCase();
    return haystack.includes(normalizedQuery);
  });

  const filterOptions: ReadonlyArray<{ value: HubFilterMode; label: string; count: number }> = [
    { value: 'all', label: zh.overview.filterAll, count: hubs.length },
    { value: 'attention', label: zh.overview.filterAttention, count: attentionCount },
    { value: 'online', label: zh.overview.filterOnline, count: counts.online },
    { value: 'offline', label: zh.overview.filterOffline, count: counts.offline },
  ];

  return (
    <Stack gap={5}>
      <PageHeader
        title={pageTitle}
        summary={summaryParts.length > 0 ? summaryParts.join(' · ') : undefined}
        meta={
          <span className="ui-panel-version">
            {fmt(zh.overview.panelVersion, { label: PANEL_VERSION_LABEL })}
          </span>
        }
        actions={
          hubs.length > 0 ? (
            <Button
              variant="default"
              size="md"
              icon="refresh"
              label={zh.overview.refreshStatus}
              loading={refreshing}
              onClick={() => void runProbe()}
            />
          ) : undefined
        }
      />

      {hubsQuery.isError ? (
        // S-02：出错只显示 InlineError + [重试]；没有旧数据时它就占据节点区位置，不再接「还没有节点」空态。
        <InlineError
          message={zh.hubs.loadError}
          onRetry={() => void hubsQuery.refetch()}
        />
      ) : null}

      {probeError ? (
        <Banner
          tone="warn"
          title={zh.overview.probeFailedTitle}
          description={`${probeError} ${zh.overview.probeFailedHint}`}
          action={
            <Button
              variant="default"
              size="sm"
              label={zh.overview.refreshStatus}
              loading={refreshing}
              onClick={() => void runProbe()}
            />
          }
        />
      ) : null}

      <TodoChips items={todos} onOpen={goTo} />

      {batchProgress?.state === 'running' ? (
        <Card title={zh.overview.batchUpgradeAction}>
          <Stack gap={2}>
            <ProgressBar
              value={(batchProgress.done / Math.max(1, batchProgress.total)) * 100}
              label={fmt(zh.overview.batchUpgradeRunning, {
                current: batchProgress.currentName,
                done: Math.min(
                  batchProgress.total,
                  batchProgress.done + (batchProgress.phase === 'cooldown' ? 0 : 1),
                ),
                total: batchProgress.total,
                phase:
                  batchProgress.phase === 'dispatching'
                    ? zh.overview.batchUpgradePhaseDispatching
                    : batchProgress.phase === 'verifying'
                      ? zh.overview.batchUpgradePhaseVerifying
                      : zh.overview.batchUpgradePhaseCooldown,
              })}
            />
            {batchUpgrade ? (
              <Row gap={2}>
                <Button
                  size="sm"
                  label={
                    batchUpgrade.stopRequested
                      ? zh.overview.batchUpgradeStoppingHint
                      : zh.overview.batchUpgradeStopBtn
                  }
                  disabled={batchUpgrade.stopRequested}
                  onClick={batchUpgrade.stop}
                />
              </Row>
            ) : null}
          </Stack>
        </Card>
      ) : batchProgress?.state === 'stopped' ? (
        <Banner
          tone="warn"
          title={fmt(zh.overview.batchUpgradeStoppedTitle, {
            done: batchProgress.done,
            total: batchProgress.total,
          })}
          description={
            batchProgress.stoppedBeforeName
              ? fmt(zh.overview.batchUpgradeStoppedDesc, { next: batchProgress.stoppedBeforeName })
              : undefined
          }
          action={
            <Button label={zh.common.close} size="sm" onClick={() => batchUpgrade?.clear()} />
          }
        />
      ) : batchProgress?.state === 'failed' ? (
        <Banner
          tone="danger"
          title={fmt(zh.overview.batchUpgradeFailedTitle, {
            name: batchProgress.failedName,
            done: batchProgress.done,
            total: batchProgress.total,
          })}
          description={batchProgress.reason}
          action={
            <Button label={zh.common.close} size="sm" onClick={() => batchUpgrade?.clear()} />
          }
        />
      ) : batchProgress?.state === 'done' ? (
        <Banner
          tone="ok"
          title={fmt(zh.overview.batchUpgradeDone, { total: batchProgress.total })}
          action={
            <Button label={zh.common.close} size="sm" onClick={() => batchUpgrade?.clear()} />
          }
        />
      ) : upgradeableTargets.length > 0 && latestRelease ? (
        <Banner
          tone="info"
          title={fmt(zh.overview.batchUpgradeTitle, {
            count: upgradeableTargets.length,
            version: latestRelease.version,
          })}
          description={zh.overview.batchUpgradeDesc}
          action={
            <Button
              label={zh.overview.batchUpgradeAction}
              size="sm"
              variant="primary"
              onClick={() => setBatchUpgradeConfirmOpen(true)}
            />
          }
        />
      ) : null}

      {hubsQuery.isLoading ? (
        <div className="ui-hub-grid">
          <Skeleton height={148} />
          <Skeleton height={148} />
          <Skeleton height={148} />
        </div>
      ) : hubsQuery.isError && !hubsQuery.data ? null : hubs.length === 0 ? (
        <Card>
          <EmptyState
            icon="server"
            title={zh.overview.noHubs}
            description={zh.overview.noHubsHint}
            action={
              <Button
                variant="primary"
                icon="plus"
                label={zh.overview.addFirstNodeGuide}
                onClick={() => goTo(`${paths.hubs}?create=1`)}
              />
            }
          />
        </Card>
      ) : (
        <Stack gap={3}>
          <div className="ui-overview-toolbar">
            <div className="ui-overview-filters" role="group" aria-label={zh.overview.sectionNodesTitle}>
              {filterOptions.map((option) => (
                <button
                  key={option.value}
                  type="button"
                  className={`ui-overview-filter${filterMode === option.value ? ' is-active' : ''}`}
                  aria-pressed={filterMode === option.value}
                  onClick={() => setFilterMode(option.value)}
                >
                  {option.label} <span className="num">{option.count}</span>
                </button>
              ))}
            </div>
            <div className="ui-overview-toolbar-right">
              <SearchInput
                value={searchQuery}
                onChange={setSearchQuery}
                placeholder={zh.overview.searchPlaceholder}
              />
              <button type="button" className="ui-overview-manage" onClick={() => goTo(paths.hubs)}>
                {zh.overview.manageNodes} →
              </button>
            </div>
          </div>
          {filteredEntries.length === 0 ? (
            <div className="ui-overview-empty">
              <span>{zh.overview.filterEmpty}</span>
              <Button
                variant="default"
                size="sm"
                label={zh.common.clearFilter}
                onClick={() => {
                  setFilterMode('all');
                  setSearchQuery('');
                }}
              />
            </div>
          ) : (
            <div className="ui-hub-grid">
              {filteredEntries.map(({ hub, expiryDaysLeft, expiryWarn, notInstalled }) => {
                const newerRelease =
                  hub.probed && hub.status === 'online'
                    ? latestNewerAgentRelease(releasesQuery.data, hub.agentVersion)
                    : null;
                return (
                  <HubCard
                    key={hub.id}
                    hub={hub}
                    phase={phase}
                    hasWarn={expiryWarn || undefined}
                    expiryDaysLeft={expiryDaysLeft}
                    expirySlot={
                      hub.expiresAt ? (
                        <NodeExpiryChip expiresAt={hub.expiresAt} daysLeft={expiryDaysLeft} />
                      ) : undefined
                    }
                    upgradeSlot={
                      newerRelease && hub.agentVersion ? (
                        <Badge
                          tone="info"
                          label={zh.overview.agentUpgradeableBadge}
                        />
                      ) : undefined
                    }
                    onOpen={() =>
                      goTo(
                        notInstalled
                          ? `${paths.hubSection(hub.id, 'settings')}?action=install`
                          : paths.hub(hub.id),
                      )
                    }
                  />
                );
              })}
            </div>
          )}
        </Stack>
      )}
      {batchUpgradeConfirmOpen && latestRelease ? (
        <ConfirmAction
          open
          action={action('agent.remoteUpgrade')}
          title={fmt(zh.overview.batchUpgradeConfirmTitle, {
            count: upgradeableTargets.length,
            version: latestRelease.version,
          })}
          body={fmt(zh.overview.batchUpgradeConfirmBody, {
            names: upgradeableTargets.map((item) => item.name).join('、'),
          })}
          confirmLabel={zh.overview.batchUpgradeConfirmBtn}
          onCancel={() => setBatchUpgradeConfirmOpen(false)}
          onConfirm={startBatchUpgrade}
        />
      ) : null}
    </Stack>
  );
}

export default OverviewPage;
