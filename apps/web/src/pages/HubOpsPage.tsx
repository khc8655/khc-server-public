import { toErrorText } from '../i18n/errors';
import { useEffect, useMemo, useState } from 'react';
import { useQuery, useQueryClient } from '@tanstack/react-query';
import type { DiagnosticCheck } from '@khc/contracts';
import { useNavigate, useParams, useSearch } from '@tanstack/react-router';
import { hubQueryOptions } from '../data/queries';
import {
  diagnosticCounts,
  diagnosticHintFor,
  diagnosticHintsQueryOptions,
  diagnosticIssueChecks,
  indexDiagnosticHints,
  nodeDiagnosticsQueryOptions,
} from '../data/diagnostics';
import {
  HOST_OPS_TARGET_SELF,
  hostOpsQueryKey,
  hostOpsQueryOptions,
  normalizeCatalog,
  normalizeFirewallShow,
  normalizeKeysList,
  normalizeSlimServices,
  type HostOpsCatalogService,
  type HostOpsCronEntry,
  type HostOpsProcess,
} from '../data/hostOps';
import { lookupProcessGuide } from '../apps/host-ops/serviceGuide';
import { endpointHost } from '../data/endpoint';
import { useHubChannelsContext } from '../app/HubChannelsProvider';
import { StatusBar, type StatusTile } from '../apps/host-ops/StatusBar';
import { pickFailedUnits } from '../data/failedUnits';
import { splitFailedUnits } from '../data/managedUnits';
import { OpsFrameContext } from '../apps/host-ops/Common';
import { servicesTile } from '../apps/host-ops/serviceStatus';
import { parseListeningItems } from '../data/services';
import {
  CronEntryForm,
  CronSegment,
  KeyAddForm,
  KeysSegment,
  ProcessesSegment,
  ServicesSegment,
  SvcLogsPanel,
  processStartTime,
} from '../apps/host-ops/OpsSegments';
import {
  findServiceByPid,
  serviceKey,
  viewForGroup,
  type CatalogCommand,
  type ServiceView,
} from '../apps/host-ops/ServiceCatalog';
import { ServiceDrawer } from '../apps/host-ops/ServiceDrawer';
import { useFirewallState, FirewallSegment } from '../apps/host-ops/FirewallSegment';
import { PortsEditDrawer, PortsSegment } from '../apps/host-ops/PortsSegment';
import { FirewallRulesEditor } from '../apps/host-ops/FirewallRulesEditor';
import { SwapTuneDrawerBody, TuneSegment } from '../apps/host-ops/TuneSegment';
import { collectListeningItems } from '../data/openPorts';
import {
  DiagnosticsCheckDetail,
  DiagnosticsIssueList,
  formatCheckTitle,
} from '../apps/diagnostics/DiagnosticsPanel';
import { SaveBar } from '../patterns';
import { action, actionLabel } from '../registry/actions';
import {
  Banner,
  Button,
  CodeBlock,
  Drawer,
  KeyValue,
  PageHeader,
  Row,
  Skeleton,
  Stack,
} from '../ui';
import { zh, fmt } from '../i18n/zh';
import { formatBytes, formatDuration, formatPercent } from '../i18n/format';
import { resourceTone } from '../registry/thresholds';

type Segment = 'services' | 'processes' | 'ports' | 'firewall' | 'keys' | 'cron' | 'tune';

type OpsDrawer =
  | { kind: 'process'; process: HostOpsProcess; hostUptime: number | null }
  | { kind: 'ports-edit' }
  | { kind: 'fw-edit' }
  | { kind: 'key-add' }
  | { kind: 'svc-logs'; unit: string; user?: string | null }
  | { kind: 'service'; unit: string; user?: string | null }
  | { kind: 'cron-edit'; entry: HostOpsCronEntry | null }
  | { kind: 'tune-swap' }
  | { kind: 'diag' }
  | { kind: 'diag-check'; check: DiagnosticCheck };

/**
 * 主机运维页：左侧分组目录 + 右侧健康卡、分段工作区卡与折叠卡 + 页面级唯一抽屉；
 * 诊断降级为状态带右侧入口；svc / cron 经 khc-host 白名单动词实时读写（#E1/E2）。
 */
export default function HubOpsPage() {
  const { hubId } = useParams({ from: '/hubs/$hubId/ops' });
  const navigate = useNavigate();
  const search = useSearch({ strict: false }) as { unit?: string; user?: string; seg?: string };
  const queryClient = useQueryClient();
  const hubQuery = useQuery({ ...hubQueryOptions(hubId), enabled: false });
  const { live, channels, stateQuery, overviewQuery } = useHubChannelsContext();
  // 指标走 10s 快照；服务/进程等重数据来自进入工作区时的一次性 /overview 回填（不周期轮询）。
  const state = stateQuery.data?.state;
  const metrics = live.snapshot?.ops ?? state?.ops ?? null;
  const uptime = live.snapshot?.host?.uptime ?? state?.host?.uptime ?? null;
  const hubName = hubQuery.data?.name ?? hubId;
  const opsDisabled = !channels.canApply;
  // 快照拉取失败（fallback）且节点并非明确离线时，给出手动重试入口。
  const snapshotMissing = live.status === 'fallback' && channels.control.reachable !== false;

  const [segment, setSegment] = useState<Segment>('services');
  const [serviceView, setServiceView] = useState<ServiceView>('managed');
  // 服务详情抽屉里点下的操作，交给「服务」分段在页面级确认。
  const [serviceCommand, setServiceCommand] = useState<CatalogCommand | null>(null);
  const [processSort, setProcessSort] = useState<'cpu' | 'mem'>('cpu');
  const [keysUser, setKeysUser] = useState<string>('');
  const [drawer, setDrawer] = useState<OpsDrawer | null>(null);
  const connectHost =
    overviewQuery.data?.overview.publicIp ||
    (hubQuery.data && hubQuery.data.accessMode !== 'tunnel' && !hubQuery.data.tunnelId
      ? endpointHost(hubQuery.data.endpoint)
      : '') ||
    null;
  useEffect(() => {
    const unit = search.unit?.trim();
    if (unit) {
      const validUnit = /^[a-zA-Z0-9@_.:-]{1,128}$/.test(unit) ? unit : null;
      const rawUser = search.user?.trim();
      const validUser = rawUser && /^[a-z_][a-z0-9_-]{0,31}$/i.test(rawUser) ? rawUser : null;
      if (validUnit) {
        setSegment('services');
        setDrawer({ kind: 'svc-logs', unit: validUnit, user: validUser });
      }
      void navigate({ to: '/hubs/$hubId/ops', params: { hubId }, search: {}, replace: true });
      return;
    }
    const seg = search.seg?.trim();
    if (
      seg === 'services' ||
      seg === 'processes' ||
      seg === 'ports' ||
      seg === 'firewall' ||
      seg === 'keys' ||
      seg === 'cron' ||
      seg === 'tune'
    ) {
      setSegment(seg);
      setDrawer(null);
      void navigate({ to: '/hubs/$hubId/ops', params: { hubId }, search: {}, replace: true });
    }
  }, [search.unit, search.user, search.seg, hubId, navigate]);
  const fw = useFirewallState(hubId, opsDisabled, segment === 'firewall');
  // 兼容旧版未在 fw.show 携带 sshd 的 Agent：切换到防火墙分段时按需兜底读 keys.list 展示 sshd 密码登录状态。
  const fwSshdFallbackQuery = useQuery({
    ...hostOpsQueryOptions(hubId, HOST_OPS_TARGET_SELF, 'keys.list', {}),
    enabled: segment === 'firewall' && !opsDisabled && fw.loadedAt > 0 && !fw.sshd,
  });
  const fwSshdFallback = useMemo(
    () => (fwSshdFallbackQuery.data ? normalizeKeysList(fwSshdFallbackQuery.data.data).sshd : null),
    [fwSshdFallbackQuery.data],
  );
  // 独立进入「SSH 访问」分段时走 30s 查询缓存读取 fw.show，避免未先点防火墙时缺失公网拦截状态，且不重复请求 version。
  const keysFwQuery = useQuery({
    ...hostOpsQueryOptions(hubId, HOST_OPS_TARGET_SELF, 'fw.show', {}),
    enabled: segment === 'keys' && !opsDisabled && fw.loadedAt === 0,
  });
  const keysFwFallback = useMemo(
    () => (keysFwQuery.data?.ok ? normalizeFirewallShow(keysFwQuery.data.data) : null),
    [keysFwQuery.data],
  );
  // allowlist 影响预览（#06）：最近快照里的监听端口；快照没上报 listening 时为 null（无法估算）。
  const listening = useMemo(() => {
    const items = parseListeningItems(metrics);
    return items.length > 0 ? items : null;
  }, [metrics]);
  const mergedListening = useMemo(
    () => collectListeningItems(state?.ports ?? [], listening ?? []),
    [state?.ports, listening],
  );
  // Agent 入口端口（节点 endpoint 上的端口）在 allowlist 下始终保留，不算「将被拦截」。
  const agentPorts = useMemo(() => {
    const endpoint = hubQuery.data?.endpoint;
    if (!endpoint) return [];
    try {
      const url = new URL(endpoint);
      const port = Number(url.port || (url.protocol === 'https:' ? 443 : 80));
      return Number.isInteger(port) && port > 0 ? [port] : [];
    } catch {
      return [];
    }
  }, [hubQuery.data?.endpoint]);

  // 节点接入端口：监听它的单元由 Agent 拒绝停止。Tunnel 接入走回环规则，不传。
  const controlPort =
    hubQuery.data && hubQuery.data.accessMode !== 'tunnel' && !hubQuery.data.tunnelId
      ? agentPorts[0]
      : undefined;
  // 进程详情与监听端口行要知道「属于哪个服务」，用到时才读目录；旧 Agent 读不到就不显示入口。
  const catalogLookupQuery = useQuery({
    ...hostOpsQueryOptions(
      hubId,
      HOST_OPS_TARGET_SELF,
      'svc.catalog',
      controlPort ? { controlPort } : {},
    ),
    enabled: !opsDisabled && (drawer?.kind === 'process' || segment === 'ports'),
  });
  const catalogServices = useMemo(
    () => (catalogLookupQuery.data ? normalizeCatalog(catalogLookupQuery.data.data) : []),
    [catalogLookupQuery.data],
  );
  const openService = (service: HostOpsCatalogService) => {
    setSegment('services');
    setServiceView(viewForGroup(service.group));
    setDrawer({ kind: 'service', unit: service.unit, user: service.user });
  };

  const activeProcessGuide = drawer?.kind === 'process' ? lookupProcessGuide(drawer.process) : null;
  const slimForProcessQuery = useQuery({
    ...hostOpsQueryOptions(hubId, HOST_OPS_TARGET_SELF, 'svc.slim-list', {}),
    enabled: Boolean(activeProcessGuide?.slimUnit) && !opsDisabled,
  });
  const matchedSlimService = useMemo(() => {
    const targetUnit = activeProcessGuide?.slimUnit;
    if (!targetUnit || !slimForProcessQuery.data) return null;
    const list = normalizeSlimServices(slimForProcessQuery.data.data);
    return (
      list.find((item) => item.unit === targetUnit || item.units.includes(targetUnit)) ?? null
    );
  }, [activeProcessGuide?.slimUnit, slimForProcessQuery.data]);

  // 诊断是控制面动作：只在用户打开诊断抽屉时请求一次，打开运维页不自动拉取。
  const diagOpen = drawer?.kind === 'diag' || drawer?.kind === 'diag-check';
  const diagnosticsQuery = useQuery({
    ...nodeDiagnosticsQueryOptions(hubId),
    enabled: diagOpen,
  });
  const hintsQuery = useQuery({ ...diagnosticHintsQueryOptions(), enabled: diagOpen });
  const hints = useMemo(() => indexDiagnosticHints(hintsQuery.data?.hints), [hintsQuery.data]);

  const diagnosticsData = diagnosticsQuery.data;
  const diagnosticsOffline = opsDisabled || diagnosticsData?.reachable === false;
  const issues = diagnosticIssueChecks(diagnosticsData);
  const counts = diagnosticCounts(issues);

  /* ------------------------------------------------------------- 状态带 */

  const tiles = useMemo<StatusTile[]>(() => {
    const ops = metrics;
    // 失败单元取快照优先（2026-11-16 U2）：只读 /state 会让计数冻在打开页面那一刻，
    // 用户重启修好服务后状态带还显示旧数字。null 表示读不到，不谎报 0。
    const failedUnits = pickFailedUnits(ops, state?.ops?.services);
    // 服务瓦片只把面板受管的失败算成「异常」（口径见 apps/host-ops/serviceStatus.ts）：
    // Ubuntu 云镜像自带 fwupd / apt-daily-upgrade / cloud-final 这类单元的失败与面板无关，
    // 全算进来就是一块永远消不掉的红色告警，用户很快学会无视它。
    const diskPercent = ops?.disks?.[0]?.percent ?? null;
    const memTotal = ops?.mem?.total ?? 0;
    const swapTotal = typeof ops?.swap?.total === 'number' ? ops.swap.total : 0;
    const lowMemNoSwap = memTotal > 0 && memTotal <= 2 * 1024 * 1024 * 1024 && swapTotal <= 0;
    const list: StatusTile[] = [
      {
        key: 'cpu',
        label: zh.ops.cpu,
        value: formatPercent(ops?.cpu?.usagePercent),
        tone: resourceTone('cpu', ops?.cpu?.usagePercent),
        onClick: () => {
          setProcessSort('cpu');
          setSegment('processes');
        },
      },
      {
        key: 'mem',
        label: zh.ops.mem,
        value: formatPercent(ops?.mem?.percent),
        tone: resourceTone('mem', ops?.mem?.percent),
        hint: lowMemNoSwap ? zh.hostOps.tune.noSwapHint : undefined,
        onClick: () => {
          if (lowMemNoSwap) {
            setSegment('tune');
            return;
          }
          setProcessSort('mem');
          setSegment('processes');
        },
      },
      {
        key: 'disk',
        label: zh.ops.disk,
        value: formatPercent(diskPercent),
        tone: resourceTone('disk', diskPercent),
      },
      {
        key: 'services',
        label: zh.hostOps.services,
        // 受管失败才算异常；系统自带单元降级为中性文字；读不到显示「未知」而不是「正常」。
        ...servicesTile(failedUnits),
        onClick: () => setSegment('services'),
      },
      {
        key: 'uptime',
        label: zh.hostOps.uptimeTile,
        value: uptime ? formatDuration(uptime) : '—',
        tone: state?.ops?.rebootRequired ? 'warn' : 'neutral',
      },
    ];
    return list;
  }, [metrics, uptime, state]);

  /* --------------------------------------------------------------- 渲染 */

  const pendingIssues = counts.error + counts.warn;
  const managedFailedCount = splitFailedUnits(
    pickFailedUnits(metrics, state?.ops?.services) ?? [],
  ).managed.length;
  const navGroups: ReadonlyArray<{
    label: string;
    items: ReadonlyArray<{ value: Segment; label: string; count?: number }>;
  }> = [
    {
      label: zh.hostOps.navRuntime,
      items: [
        { value: 'services', label: zh.hostOps.services, count: managedFailedCount },
        { value: 'processes', label: zh.hostOps.processes },
        { value: 'ports', label: zh.hostOps.ports },
      ],
    },
    {
      label: zh.hostOps.navSecurity,
      items: [
        { value: 'firewall', label: zh.hostOps.firewall },
        { value: 'keys', label: zh.hostOps.sshKeys },
      ],
    },
    {
      label: zh.hostOps.navMaintenance,
      items: [
        { value: 'cron', label: zh.hostOps.cron.title },
        { value: 'tune', label: zh.hostOps.tune.title },
      ],
    },
  ];

  const drawerContext = hubName;
  const diagRefetch = async () => {
    await diagnosticsQuery.refetch();
  };

  const renderDrawerContent = () => {
    if (!drawer) return null;
    switch (drawer.kind) {
      case 'process': {
        const proc = drawer.process;
        const canGoSlim = Boolean(
          matchedSlimService && matchedSlimService.running && !matchedSlimService.blocked,
        );
        const owningService = findServiceByPid(catalogServices, proc.pid);
        return (
          <Drawer
            open
            title={fmt(zh.hostOps.process.detailTitle, {
              name: proc.name,
              pid: String(proc.pid),
            })}
            context={drawerContext}
            onClose={() => setDrawer(null)}
            footer={
              <Row gap={2} wrap>
                <Button label={zh.common.close} onClick={() => setDrawer(null)} />
                {owningService ? (
                  <Button
                    label={actionLabel(action('hostOps.svcManage'))}
                    variant="primary"
                    onClick={() => openService(owningService)}
                  />
                ) : null}
                {canGoSlim ? (
                  <Button
                    label={zh.hostOps.process.goSlimService}
                    variant="default"
                    onClick={() => {
                      setDrawer(null);
                      setServiceView('slim');
                      setSegment('services');
                    }}
                  />
                ) : null}
              </Row>
            }
          >
            <Stack gap={3}>
              <KeyValue
                items={[
                  { key: zh.hostOps.process.name, value: proc.name },
                  { key: zh.hostOps.process.pid, value: String(proc.pid), mono: true },
                  { key: zh.hostOps.process.user, value: proc.user, mono: true },
                  { key: zh.hostOps.process.cpu, value: formatPercent(proc.cpu) },
                  {
                    key: zh.hostOps.process.mem,
                    value: proc.mem === null ? '—' : formatBytes(proc.mem * 1024 * 1024),
                  },
                  {
                    key: zh.hostOps.process.start,
                    value: processStartTime(proc.startTime, drawer.hostUptime),
                  },
                  ...(activeProcessGuide
                    ? [
                        {
                          key: zh.hostOps.process.purpose,
                          value: activeProcessGuide.purpose,
                          wrap: true,
                        },
                        {
                          key: zh.hostOps.process.advice,
                          value: activeProcessGuide.advice,
                          wrap: true,
                        },
                      ]
                    : []),
                ]}
              />
              <CodeBlock code={proc.cmdline} label={zh.hostOps.process.cmd} />
            </Stack>
          </Drawer>
        );
      }
      case 'ports-edit':
        return (
          <PortsEditDrawer
            key={hubId}
            open
            hubId={hubId}
            hubName={hubName}
            openPorts={hubQuery.data?.openPorts ?? []}
            onClose={() => setDrawer(null)}
          />
        );
      case 'fw-edit':
        return (
          <Drawer
            open
            title={zh.hostOps.fwEditTitle}
            context={drawerContext}
            dirty={fw.dirtyDraft}
            onClose={() => setDrawer(null)}
            footer={
              <SaveBar
                note={
                  fw.changedCount > 0
                    ? fmt(zh.hostOps.firewallRules.draftNoteCount, {
                        count: String(fw.changedCount),
                      })
                    : zh.hostOps.firewallRules.draftNote
                }
                dirty={fw.dirtyDraft}
                saving={fw.applying}
                onDiscard={() => {
                  fw.discardDraft();
                  setDrawer(null);
                }}
                onSave={() => {
                  if (fw.saveDraft()) setDrawer(null);
                }}
              />
            }
          >
            <FirewallRulesEditor
              draft={fw.draft}
              onUpdate={fw.updateRule}
              onRemove={fw.removeRule}
              onAdd={fw.addRule}
              fieldErrors={fw.fieldErrors}
              formError={fw.draftError}
            />
          </Drawer>
        );
      case 'key-add':
        return (
          <Drawer
            open
            title={zh.hostOps.keys.addTitle}
            context={drawerContext}
            onClose={() => setDrawer(null)}
            footer={<Button label={zh.common.close} onClick={() => setDrawer(null)} />}
          >
            <KeyAddForm
              hubId={hubId}
              keysUser={keysUser || undefined}
              onAdded={() => {
                setDrawer(null);
                void queryClient.invalidateQueries({
                  queryKey: ['hubs', hubId, 'host-ops', HOST_OPS_TARGET_SELF, 'keys.list'],
                });
              }}
            />
          </Drawer>
        );
      case 'svc-logs':
        return (
          <Drawer
            open
            title={fmt(zh.hostOps.svc.logsTitle, { unit: drawer.unit })}
            context={drawerContext}
            onClose={() => setDrawer(null)}
            footer={<Button label={zh.common.close} onClick={() => setDrawer(null)} />}
          >
            <SvcLogsPanel hubId={hubId} unit={drawer.unit} user={drawer.user} />
          </Drawer>
        );
      case 'service':
        return (
          <ServiceDrawer
            key={serviceKey(drawer)}
            hubId={hubId}
            unit={drawer.unit}
            user={drawer.user}
            context={drawerContext}
            controlPort={controlPort}
            writeBlock={opsDisabled ? zh.channels.controlFailed : undefined}
            onClose={() => setDrawer(null)}
            onCommand={setServiceCommand}
          />
        );
      case 'cron-edit':
        return (
          <Drawer
            open
            title={drawer.entry ? zh.hostOps.cron.editTitle : zh.hostOps.cron.addTitle}
            context={drawerContext}
            onClose={() => setDrawer(null)}
            footer={<Button label={zh.common.close} onClick={() => setDrawer(null)} />}
          >
            <CronEntryForm
              hubId={hubId}
              entry={drawer.entry}
              onSaved={() => {
                setDrawer(null);
                void queryClient.invalidateQueries({
                  queryKey: hostOpsQueryKey(hubId, HOST_OPS_TARGET_SELF, 'cron.list', {}),
                });
              }}
            />
          </Drawer>
        );
      case 'tune-swap':
        return (
          <Drawer
            open
            title={zh.hostOps.tune.swapDrawerTitle}
            context={drawerContext}
            onClose={() => setDrawer(null)}
            footer={<Button label={zh.common.close} onClick={() => setDrawer(null)} />}
          >
            <SwapTuneDrawerBody
              hubId={hubId}
              disabled={opsDisabled}
              onDone={() => setDrawer(null)}
            />
          </Drawer>
        );
      case 'diag': {
        const ageSeconds = diagnosticsData
          ? Math.max(0, Math.floor(Date.now() / 1000 - diagnosticsData.generatedAt))
          : 0;
        return (
          <Drawer
            open
            title={zh.diagnostics.title}
            context={drawerContext}
            onClose={() => setDrawer(null)}
            footer={
              <Row gap={2} wrap>
                <Button label={zh.common.close} onClick={() => setDrawer(null)} />
                <Button
                  label={actionLabel(action('node.diagnostics.check'))}
                  icon="refresh"
                  size="sm"
                  loading={diagnosticsQuery.isFetching}
                  onClick={() => void diagRefetch()}
                />
              </Row>
            }
          >
            {diagnosticsQuery.isLoading && !diagnosticsData ? (
              <Stack gap={2}>
                <Skeleton height={10} width="45%" />
                <Skeleton height={10} />
                <Skeleton height={10} width="70%" />
              </Stack>
            ) : null}
            {diagnosticsQuery.error ? (
              <Banner
                tone="danger"
                title={zh.diagnostics.loadError}
                description={toErrorText(diagnosticsQuery.error, zh.diagnostics.loadErrorHint)}
                action={
                  <Button label={zh.common.retry} size="sm" onClick={() => void diagRefetch()} />
                }
              />
            ) : null}
            {diagnosticsData ? (
              <DiagnosticsIssueList
                issues={issues}
                counts={counts}
                hints={hints}
                truncated={Boolean(diagnosticsData.truncated)}
                staleMinutes={Math.floor(ageSeconds / 60)}
                offline={diagnosticsOffline}
                generatedAt={diagnosticsData.generatedAt}
                onOpenCheck={(check) => setDrawer({ kind: 'diag-check', check })}
              />
            ) : null}
          </Drawer>
        );
      }
      case 'diag-check': {
        const check = drawer.check;
        const hint = diagnosticHintFor(hints, check);
        return (
          <Drawer
            open
            title={
              check.code === 'khc.config.pending_apply'
                ? formatCheckTitle(check)
                : (hint?.title ?? check.title)
            }
            context={drawerContext}
            onClose={() => setDrawer({ kind: 'diag' })}
            footer={
              <Row gap={2} wrap>
                <Button label={zh.hostOps.backToList} onClick={() => setDrawer({ kind: 'diag' })} />
              </Row>
            }
          >
            <DiagnosticsCheckDetail
              hubId={hubId}
              check={check}
              hint={hint}
              offline={diagnosticsOffline}
              onRefetch={diagRefetch}
            />
          </Drawer>
        );
      }
    }
  };

  return (
    <Stack gap={4}>
      <PageHeader title={zh.nav.ops} titleInNav />
      {snapshotMissing ? (
        <Banner
          tone="warn"
          title={zh.hostOps.liveDisconnectedTitle}
          description={zh.hostOps.liveDisconnectedDesc}
          action={<Button label={zh.hostOps.liveReconnect} size="sm" onClick={live.reconnect} />}
        />
      ) : null}
      {/* S-05：离线只由外壳 HubReadOnlyNotice 渲染一条横幅，本页不再叠加。 */}

      <div className="ui-ops-layout">
        <nav className="ui-ops-nav" aria-label={zh.hostOps.title}>
          {navGroups.map((group) => (
            <div className="ui-ops-nav-group" key={group.label}>
              <p className="ui-ops-nav-label">{group.label}</p>
              {group.items.map((item) => (
                <button
                  key={item.value}
                  type="button"
                  className={`ui-ops-nav-item${segment === item.value ? ' is-active' : ''}`}
                  aria-pressed={segment === item.value}
                  onClick={() => setSegment(item.value)}
                >
                  {item.label}
                  {item.count ? <span className="ui-ops-nav-count num">{item.count}</span> : null}
                </button>
              ))}
            </div>
          ))}
          <div className="ui-ops-nav-group ui-ops-nav-diag">
            <button type="button" className="ui-ops-nav-item" onClick={() => setDrawer({ kind: 'diag' })}>
              {diagnosticsQuery.error ? zh.hostOps.diagEntryError : zh.hostOps.diagNav}
              {!diagnosticsQuery.error && diagnosticsQuery.data && pendingIssues > 0 ? (
                <span className="ui-ops-nav-count num">{pendingIssues}</span>
              ) : null}
            </button>
          </div>
        </nav>

        <div className="ui-ops-main">
          <StatusBar tiles={tiles} />
          <OpsFrameContext.Provider value={true}>
                {segment === 'services' ? (
                  <ServicesSegment
                    hubId={hubId}
                    disabled={opsDisabled}
                    view={serviceView}
                    onViewChange={setServiceView}
                    onOpenLogs={(unit, user) => setDrawer({ kind: 'svc-logs', unit, user })}
                    controlPort={controlPort}
                    command={serviceCommand}
                    onCommandHandled={() => setServiceCommand(null)}
                    onOpenService={openService}
                    openServiceKey={drawer?.kind === 'service' ? serviceKey(drawer) : undefined}
                  />
                ) : null}
                {segment === 'processes' ? (
                  <ProcessesSegment
                    hubId={hubId}
                    disabled={opsDisabled}
                    sort={processSort}
                    onSortChange={setProcessSort}
                    onOpenProcess={(process, hostUptime) => setDrawer({ kind: 'process', process, hostUptime })}
                  />
                ) : null}
                {segment === 'ports' ? (
                  <PortsSegment
                    hubId={hubId}
                    listening={mergedListening}
                    disabled={opsDisabled}
                    onOpenEdit={() => setDrawer({ kind: 'ports-edit' })}
                    owningService={(pid) => findServiceByPid(catalogServices, pid)}
                    onManageService={openService}
                  />
                ) : null}
                {segment === 'firewall' ? (
                  <FirewallSegment
                    fw={fw}
                    hubName={hubName}
                    disabled={opsDisabled}
                    onOpenEdit={() => setDrawer({ kind: 'fw-edit' })}
                    listening={listening}
                    keepPorts={agentPorts}
                    sshdFallback={fwSshdFallback}
                    onOpenSshAccess={() => setSegment('keys')}
                  />
                ) : null}
                {segment === 'keys' ? (
                  <KeysSegment
                    hubId={hubId}
                    disabled={opsDisabled}
                    keysUser={keysUser || undefined}
                    onKeysUserChange={setKeysUser}
                    connectHost={connectHost}
                    publicSshClosed={
                      fw.loadedAt > 0
                        ? fw.serverMode === 'allowlist' && fw.serverClosePublicSsh
                        : keysFwFallback
                          ? keysFwFallback.mode === 'allowlist' && keysFwFallback.closePublicSsh
                          : null
                    }
                    onOpenFirewall={() => setSegment('firewall')}
                    onAdd={() => setDrawer({ kind: 'key-add' })}
                  />
                ) : null}
                {segment === 'cron' ? (
                  <CronSegment
                    hubId={hubId}
                    disabled={opsDisabled}
                    onEdit={(entry) => setDrawer({ kind: 'cron-edit', entry })}
                  />
                ) : null}
                {segment === 'tune' ? (
                  <TuneSegment
                    hubId={hubId}
                    disabled={opsDisabled}
                    onOpenSwapDrawer={() => setDrawer({ kind: 'tune-swap' })}
                  />
                ) : null}
          </OpsFrameContext.Provider>
        </div>
      </div>

      {renderDrawerContent()}
    </Stack>
  );
}
