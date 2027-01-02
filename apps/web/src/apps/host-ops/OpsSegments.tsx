import { toErrorText } from '../../i18n/errors';
import { useEffect, useMemo, useState } from 'react';
import { useQuery, useQueryClient } from '@tanstack/react-query';
import type { SshKey } from '@khc/contracts';
import { AdvancedSection, ConfirmAction } from '../../patterns';
import { useHubChannelsContext } from '../../app/HubChannelsProvider';
import { fetchSshKeys, shortFingerprint } from '../../data/sshKeys';
import { action, actionLabel, type ActionRef } from '../../registry/actions';
import {
  HOST_OPS_TARGET_SELF,
  HostOpsQueryError,
  callHostOps,
  callHostOpsTask,
  hostOpsQueryKey,
  hostOpsQueryOptions,
  normalizeCronList,
  normalizeKeysList,
  normalizeLogErrors,
  normalizeProcesses,
  normalizeCatalog,
  normalizePackageStatus,
  normalizeVendorComponents,
  normalizeServices,
  isCatalogUnsupported,
  normalizeSlimServices,
  normalizeSvcLogs,
  normalizeStatus,
  normalizeVersion,
  validateCronName,
  validateServiceUnit,
  type HostOpsCatalogService,
  type HostOpsCronEntry,
  type HostOpsError,
  type HostOpsKey,
  type HostOpsLogEntry,
  type HostOpsPackageStatus,
  type HostOpsProcess,
  type HostOpsResult,
  type HostOpsService,
  type HostOpsSlimService,
} from '../../data/hostOps';
import {
  Badge,
  Banner,
  Button,
  Card,
  CodeBlock,
  Field,
  Row,
  Segmented,
  Select,
  Skeleton,
  Stack,
  Table,
  Textarea,
  TextInput,
  Truncate,
  useToast,
  type ColumnDef,
} from '../../ui';
import { zh, fmt } from '../../i18n/zh';
import { formatAbsoluteTime, formatBytes, formatPercent } from '../../i18n/format';
import { businessProcesses, countSystemProcesses } from './processFilter';
import { lookupProcessGuide, lookupSlimServiceGuide } from './serviceGuide';
import {
  HostOpsErrorBanner,
  OfflineCacheNote,
  OpsConfirm,
  hostOpsErrorTitle,
  hostOpsOfflineEmpty,
  offlineRows,
  OpsPanel,
  OpsSection,
  OpsTabs,
} from './Common';
import { refreshAfterServiceWrite } from './refreshAfterWrite';
import { isManagedUnit } from '../../data/managedUnits';
import { serviceRowTone } from './serviceStatus';
import {
  ServiceCatalogTable,
  serviceKey,
  type CatalogCommand,
  type ServiceView,
} from './ServiceCatalog';
import { VendorComponentsTable } from './VendorComponents';

function queryHostOpsError(err: unknown): HostOpsError | null {
  if (!err) return null;
  if (err instanceof HostOpsQueryError) return err.hostOpsError;
  return {
    code: 'request_failed',
    message: toErrorText(err, zh.errors.loadHint),
    details: null,
  };
}

/** 一次抓取的进程条数上限（够覆盖业务视图，又不至于让快照过重）。 */
const PROCESS_FETCH_LIMIT = 200;
/** 表格实际展示条数。 */
const PROCESS_DISPLAY_LIMIT = 20;

/**
 * 四个可复用分段（服务/进程/公钥/优化）在 Peer 抽屉里的共同开关（2026-11-30 Peer 精简运维）：
 * - hideRefresh：分段自带「刷新」隐藏，由宿主顶部唯一的刷新统一失效该 target 的查询；
 * - writeDisabledReason：写按钮禁用并给出原因（离线/无 root/脚本过旧），读查询照常；
 * - confirmInline：L2 确认渲染为抽屉内面板，不在抽屉上再叠 Dialog（ui-guidelines §8.3）；
 * - onAfterWrite：写成功后通知宿主刷新它自己的状态带（Peer 不触发 Hub 的 live.refresh）。
 * Hub 运维页不传这些参数，行为不变。
 */
export interface OpsSegmentHostProps {
  hideRefresh?: boolean;
  writeDisabledReason?: string;
  confirmInline?: boolean;
  onAfterWrite?: () => void;
}

function writeBlockReason(disabled: boolean, writeDisabledReason?: string): string | undefined {
  return writeDisabledReason ?? (disabled ? zh.channels.controlFailed : undefined);
}

/* ------------------------------------------------------------------ 服务段 */

/** 行内写操作只需要这几项，`svc.list` 与 `svc.catalog` 两种行都满足。 */
type ServiceRef = { unit: string; active: string; user?: string | null };

/** 控制通道单元延迟重启后，等它回来再刷新（Agent 侧延迟 2 秒执行）。 */
const DELAYED_RESTART_REFRESH_MS = 8_000;

/** 装包加服务核对的上限，略长于适配器给 pkg.upgrade 的 660s。 */
const PKG_TASK_TIMEOUT_MS = 720_000;

/** 服务分段里直接显示节点原因的错误码。 */
const SERVICE_REASON_CODES = new Set(['E_INVALID', 'E_PROTECTED', 'E_UNSUPPORTED']);

function serviceVerbParams(service: ServiceRef): { unit: string; user?: string } {
  return service.user ? { unit: service.unit, user: service.user } : { unit: service.unit };
}

/**
 * 服务段（#E1 / ADR-0027）：进入分段时经 svc.catalog（30s React Query 缓存）读取服务目录，
 * 旧 Agent 不认识该动词时回落到 svc.list（仅 running/failed）。
 * 「停止」「重启」L2 确认（危险操作级别不降低）、「日志」进页面级抽屉（svc.logs 尾读）。
 */
export function ServicesSegment({
  hubId,
  target = HOST_OPS_TARGET_SELF,
  disabled,
  view,
  onViewChange,
  onOpenLogs,
  hideRefresh = false,
  writeDisabledReason,
  confirmInline = false,
  onAfterWrite,
  controlPort,
  command,
  onCommandHandled,
  onOpenService,
  openServiceKey,
}: {
  hubId: string;
  target?: string;
  disabled: boolean;
  view?: ServiceView;
  onViewChange?: (view: ServiceView) => void;
  onOpenLogs: (unit: string, user?: string | null) => void;
  /** 节点接入端口：监听它的单元由 Agent 拒绝停止（Tunnel 节点不传）。 */
  controlPort?: number;
  /** 服务详情抽屉里点下的操作：抽屉先关闭，确认框在页面级弹出（ui-guidelines §8.3）。 */
  command?: CatalogCommand | null;
  onCommandHandled?: () => void;
  onOpenService?: (service: HostOpsCatalogService) => void;
  openServiceKey?: string;
} & OpsSegmentHostProps) {
  const isSelf = target === HOST_OPS_TARGET_SELF;
  const writeBlock = writeBlockReason(disabled, writeDisabledReason);
  const [internalView, setInternalView] = useState<ServiceView>('managed');
  const requestedView = view ?? internalView;
  const requestedViewIsVendor = requestedView === 'vendor';
  const setActiveView = onViewChange ?? setInternalView;

  const [actionError, setActionError] = useState<HostOpsError | null>(null);
  const [restartTarget, setRestartTarget] = useState<ServiceRef | null>(null);
  // 清除失败状态的目标（U2）。与重启分开：两个确认框文案和后果完全不同。
  const [resetTarget, setResetTarget] = useState<ServiceRef | null>(null);
  const [stopTarget, setStopTarget] = useState<ServiceRef | null>(null);
  const [busyServiceKey, setBusyServiceKey] = useState<string | null>(null);
  const [upgradeTarget, setUpgradeTarget] = useState<{
    service: ServiceRef;
    pkg: HostOpsPackageStatus;
  } | null>(null);
  const [repoTarget, setRepoTarget] = useState<ServiceRef | null>(null);
  const [disableTarget, setDisableTarget] = useState<HostOpsSlimService | null>(null);
  const [busySlimUnit, setBusySlimUnit] = useState<string | null>(null);
  const toast = useToast();
  const queryClient = useQueryClient();
  const { live } = useHubChannelsContext();

  const portParams = controlPort ? { controlPort } : {};
  const catalogQuery = useQuery({
    ...hostOpsQueryOptions(hubId, target, 'svc.catalog', portParams),
    enabled: !disabled,
  });
  const legacy = isCatalogUnsupported(queryHostOpsError(catalogQuery.error));
  const svcQuery = useQuery({
    ...hostOpsQueryOptions(hubId, target, 'svc.list', {}),
    enabled: !disabled && legacy,
  });
  const slimQuery = useQuery({
    ...hostOpsQueryOptions(hubId, target, 'svc.slim-list', {}),
    enabled: !disabled && isSelf,
  });

  const vendorQuery = useQuery({
    ...hostOpsQueryOptions(hubId, target, 'vendor.list', {}),
    enabled: !disabled && isSelf,
  });
  const vendorComponents = useMemo(
    () => (vendorQuery.data ? normalizeVendorComponents(vendorQuery.data.data) : undefined),
    [vendorQuery.data],
  );
  const hasVendor = isSelf && ((vendorComponents?.length ?? 0) > 0 || requestedViewIsVendor);
  const services = useMemo(
    () => (svcQuery.data ? normalizeServices(svcQuery.data.data) : undefined),
    [svcQuery.data],
  );
  const slimServices = useMemo(
    () => (slimQuery.data ? normalizeSlimServices(slimQuery.data.data) : undefined),
    [slimQuery.data],
  );
  const catalog = useMemo(
    () => (catalogQuery.data ? normalizeCatalog(catalogQuery.data.data) : undefined),
    [catalogQuery.data],
  );
  const hasCommon = !legacy && (catalog?.some((service) => service.group === 'common') ?? false);
  // 旧 Agent 没有分组；目录里没有常见服务时不停在空分段上。
  const activeView: ServiceView =
    requestedView === 'common' && (legacy || (catalog !== undefined && !hasCommon))
      ? 'managed'
      : requestedView;
  const hasSlimServices = isSelf && ((slimServices?.length ?? 0) > 0 || activeView === 'slim');
  const listQuery = legacy ? svcQuery : catalogQuery;
  const activeQuery =
    activeView === 'slim' ? slimQuery : activeView === 'vendor' ? vendorQuery : listQuery;
  const error = actionError ?? queryHostOpsError(activeQuery.error);
  const loading = activeQuery.isFetching;
  const catalogRows = useMemo(
    () =>
      catalog?.filter((service) =>
        activeView === 'common' ? service.group === 'common' : service.group !== 'common',
      ),
    [catalog, activeView],
  );

  const reload = async () => {
    if (disabled) return;
    setActionError(null);
    // 回落状态下也重读目录：节点 Agent 升级后点一次刷新就能换到新表。
    if ((activeView === 'managed' || activeView === 'common') && legacy) await catalogQuery.refetch();
    await activeQuery.refetch();
  };

  // 写后刷新按 target 精确失效；只有 Hub 本机才需要刷新 Hub 的轻量快照（live.refresh）。
  const afterServiceWrite = async () => {
    if (isSelf) {
      await refreshAfterServiceWrite(queryClient, hubId, live);
    } else {
      await queryClient.invalidateQueries({ queryKey: ['hubs', hubId, 'host-ops', target, 'svc.catalog'] });
      await queryClient.invalidateQueries({
        queryKey: hostOpsQueryKey(hubId, target, 'svc.list', {}),
      });
    }
    onAfterWrite?.();
  };

  const toggleSlim = async (service: HostOpsSlimService, enable: boolean) => {
    setBusySlimUnit(service.unit);
    try {
      const result = await callHostOps(
        hubId,
        target,
        enable ? 'svc.enable' : 'svc.disable',
        { unit: service.unit },
      );
      if (!result.ok) {
        if (result.error) setActionError(result.error);
        throw new Error(result.error?.message || hostOpsErrorTitle(result.error));
      }
      setActionError(null);
      if (!enable) setDisableTarget(null);
      toast.show({
        message: fmt(enable ? zh.hostOps.svc.enabled : zh.hostOps.svc.disabled, {
          unit: service.unit,
        }),
      });
      await queryClient.invalidateQueries({
        queryKey: hostOpsQueryKey(hubId, target, 'svc.slim-list', {}),
      });
      await afterServiceWrite();
    } finally {
      setBusySlimUnit(null);
    }
  };

  const restart = async (service: ServiceRef) => {
    const result = await callHostOps(hubId, target, 'svc.restart', {
      ...serviceVerbParams(service),
      ...(legacy ? {} : portParams),
    });
    if (!result.ok) {
      if (result.error) setActionError(result.error);
      throw new Error(hostOpsErrorTitle(result.error));
    }
    setActionError(null);
    setRestartTarget(null);
    const data = result.data as { delayed?: boolean; note?: string } | undefined;
    if (data?.delayed) {
      // 控制通道单元：此刻还没重启，先说明，等它回来再刷新。
      toast.show({ message: data.note || fmt(zh.hostOps.svc.restarted, { unit: service.unit }) });
      setTimeout(() => void afterServiceWrite(), DELAYED_RESTART_REFRESH_MS);
      return;
    }
    toast.show({ message: fmt(zh.hostOps.svc.restarted, { unit: service.unit }) });
    // 写成功后只刷新服务清单与轻量快照失败计数（避开 Worker 2s 去重），不重拉整份 /state。
    await afterServiceWrite();
  };

  const start = async (service: ServiceRef) => {
    setBusyServiceKey(serviceKey(service));
    try {
      const result = await callHostOps(hubId, target, 'svc.start', serviceVerbParams(service));
      if (!result.ok) {
        if (result.error) setActionError(result.error);
        return;
      }
      setActionError(null);
      const started = (result.data as { active?: boolean } | undefined)?.active !== false;
      toast.show({
        message: fmt(started ? zh.hostOps.svc.started : zh.hostOps.svc.startedNotActive, {
          unit: service.unit,
        }),
      });
      await afterServiceWrite();
    } finally {
      setBusyServiceKey(null);
    }
  };

  const stop = async (service: ServiceRef) => {
    const result = await callHostOps(hubId, target, 'svc.stop', {
      ...serviceVerbParams(service),
      ...portParams,
    });
    if (!result.ok) {
      if (result.error) setActionError(result.error);
      throw new Error(result.error?.message || hostOpsErrorTitle(result.error));
    }
    setActionError(null);
    setStopTarget(null);
    const stillActive = (result.data as { active?: boolean } | undefined)?.active === true;
    toast.show({
      message: fmt(stillActive ? zh.hostOps.svc.stillActive : zh.hostOps.svc.stopped, {
        unit: service.unit,
      }),
    });
    await afterServiceWrite();
  };

  // 装包要几分钟：确认框立即关闭，行内显示「操作中」，结束后给结果。
  const runPackageTask = async (service: ServiceRef, version: string | null) => {
    setBusyServiceKey(serviceKey(service));
    setActionError(null);
    toast.show({ message: zh.hostOps.pkg.started });
    try {
      const result = await callHostOpsTask(
        hubId,
        target,
        version ? 'pkg.upgrade' : 'pkg.add-repo',
        version ? { unit: service.unit, version, ...portParams } : { unit: service.unit },
        { timeoutMs: PKG_TASK_TIMEOUT_MS },
      );
      if (!result.ok) {
        if (result.error) setActionError(result.error);
        return;
      }
      if (!version) {
        toast.show({ message: zh.hostOps.pkg.addRepoDone });
        return;
      }
      const pkg = normalizePackageStatus(result.data);
      const state = pkg.lastUpgrade?.state;
      if (!pkg.delayed && (state === 'restored' || state === 'failed')) {
        setActionError({
          code: 'E_INVALID',
          message: fmt(state === 'restored' ? zh.hostOps.pkg.restored : zh.hostOps.pkg.failed, {
            version,
          }),
          details: null,
        });
        return;
      }
      toast.show({
        message: fmt(pkg.delayed ? zh.hostOps.pkg.restarting : zh.hostOps.pkg.upgraded, { version }),
      });
    } finally {
      setBusyServiceKey(null);
      // 结果以节点为准：丢掉旧版本信息，下次打开详情重新读，避免先闪出旧版本和升级按钮。
      queryClient.removeQueries({ queryKey: ['hubs', hubId, 'host-ops', target, 'pkg.status'] });
      await afterServiceWrite();
    }
  };

  const runCommand = (next: CatalogCommand) => {
    const { verb, service } = next;
    if (next.verb === 'upgrade') setUpgradeTarget({ service, pkg: next.pkg });
    else if (verb === 'add-repo') setRepoTarget(service);
    else if (verb === 'start') void start(service);
    else if (verb === 'stop') setStopTarget(service);
    else if (verb === 'restart') setRestartTarget(service);
    else setResetTarget(service);
  };

  useEffect(() => {
    if (!command) return;
    onCommandHandled?.();
    runCommand(command);
    // 只在收到新指令时执行一次。
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [command]);

  const resetFailed = async (service: ServiceRef) => {
    const result = await callHostOps(hubId, target, 'svc.reset-failed', serviceVerbParams(service));
    if (!result.ok) {
      if (result.error) setActionError(result.error);
      throw new Error(hostOpsErrorTitle(result.error));
    }
    setActionError(null);
    setResetTarget(null);
    const stillFailed = (result.data as { stillFailed?: boolean } | undefined)?.stillFailed === true;
    // 单元仍在失败循环时要说清楚：清了标记不等于修好了，别让用户以为万事大吉。
    toast.show({
      message: stillFailed
        ? fmt(zh.hostOps.svc.resetFailedStill, { unit: service.unit })
        : fmt(zh.hostOps.svc.resetFailedDone, { unit: service.unit }),
    });
    await afterServiceWrite();
  };

  // 失败单元里有多少是发行版自带的（面板不管启动逻辑，只提示不改色）。
  const systemFailedCount = (legacy ? (services ?? []) : (catalogRows ?? [])).filter(
    (service) => service.active === 'failed' && !isManagedUnit(service.unit),
  ).length;

  const columns: ColumnDef<HostOpsService>[] = [
    {
      key: 'unit',
      type: 'name',
      width: '24%',
      header: zh.hostOps.svc.unit,
      value: (service) => service.unit,
    },
    {
      key: 'state',
      type: 'status',
      width: '168px',
      header: zh.fields.status,
      status: (service) => ({
        tone: serviceRowTone(service.unit, service.active),
        label: `${service.active} (${service.sub})`,
      }),
    },
    {
      key: 'description',
      type: 'text',
      header: zh.hostOps.svc.description,
      value: (service) => service.description || '—',
    },
    { key: 'actions', type: 'actions', header: '' },
  ];

  const slimColumns: ColumnDef<HostOpsSlimService>[] = [
    {
      key: 'unit',
      type: 'name',
      width: '28%',
      header: zh.hostOps.svc.unit,
      value: (service) => service.unit,
      render: (service) => {
        const guide = lookupSlimServiceGuide(service.id) ?? lookupSlimServiceGuide(service.unit);
        return (
          <span className="ui-cell-stack">
            <span className="ui-cell-main">
              <span className="ui-cell-name">
                <Truncate text={service.unit} />
              </span>
            </span>
            {guide ? <span className="ui-cell-sub">{guide.shortLabel}</span> : null}
          </span>
        );
      },
    },
    {
      key: 'memory',
      type: 'mono',
      header: zh.hostOps.svc.colMemory,
      value: (service) =>
        service.running && service.memoryBytes !== null ? formatBytes(service.memoryBytes) : '—',
    },
    {
      key: 'status',
      type: 'status',
      header: zh.fields.status,
      status: (service) => ({
        tone: service.running ? 'ok' : 'neutral',
        label: service.running ? zh.hostOps.svc.stateRunning : zh.hostOps.svc.stateStopped,
      }),
    },
    {
      key: 'actions',
      type: 'actions',
      header: '',
      width: '164px',
      render: (service) => (
        <span className="ui-cell-actions" onClick={(event) => event.stopPropagation()}>
          <Row gap={1}>
            {service.running ? (
              <Button
                label={zh.hostOps.svc.disable}
                size="sm"
                variant="danger"
                loading={busySlimUnit === service.unit}
                disabled={disabled || service.blocked || (busySlimUnit !== null && busySlimUnit !== service.unit)}
                disabledReason={
                  disabled
                    ? zh.channels.controlFailed
                    : service.blockedReason ?? undefined
                }
                onClick={() => setDisableTarget(service)}
              />
            ) : (
              <Button
                label={zh.hostOps.svc.enable}
                size="sm"
                variant="default"
                loading={busySlimUnit === service.unit}
                disabled={disabled || (busySlimUnit !== null && busySlimUnit !== service.unit)}
                disabledReason={disabled ? zh.channels.controlFailed : undefined}
                onClick={() => void toggleSlim(service, true)}
              />
            )}
            {/* 没有日志的行也占同样宽度，停用/启用按钮才能上下对齐 */}
            <span className={service.canLogs ? undefined : 'is-invisible'}>
              <Button
                label={actionLabel(action('hostOps.svcLogs'))}
                size="sm"
                variant="ghost"
                onClick={() => onOpenLogs(service.unit)}
              />
            </span>
          </Row>
        </span>
      ),
    },
  ];

  const viewTabs =
    hasSlimServices || hasCommon || hasVendor ? (
      <OpsTabs
        value={activeView}
        ariaLabel={zh.hostOps.services}
        options={[
          { value: 'managed', label: legacy ? zh.hostOps.svc.tabManaged : zh.hostOps.svc.tabOurs },
          ...(hasCommon ? [{ value: 'common', label: zh.hostOps.svc.tabCommon }] : []),
          ...(hasVendor ? [{ value: 'vendor', label: zh.hostOps.vendor.tab }] : []),
          ...(hasSlimServices ? [{ value: 'slim', label: zh.hostOps.svc.tabSlim }] : []),
        ]}
        onChange={(next) => {
          if (next === 'managed' || next === 'common' || next === 'vendor' || next === 'slim') {
            setActionError(null);
            setActiveView(next);
          }
        }}
      />
    ) : undefined;

  return (
    <Stack gap={4}>
      <OpsPanel
        title={zh.hostOps.services}
        lead={viewTabs}
        actions={
          hideRefresh ? undefined : (
            <Button
              label={zh.common.refresh}
              icon="refresh"
              size="sm"
              loading={loading}
              disabled={disabled}
              disabledReason={disabled ? zh.channels.controlFailed : undefined}
              onClick={() => void reload()}
            />
          )
        }
      >
      {error ? (
        <HostOpsErrorBanner
          error={error}
          onRetry={() => void reload()}
          // 这些错误码的通用文案是防火墙语境；服务操作直接显示节点给的原因。
          title={SERVICE_REASON_CODES.has(error.code) ? error.message : undefined}
        />
      ) : null}
      <OfflineCacheNote
        disabled={disabled}
        updatedAt={activeQuery.dataUpdatedAt}
      />
      {activeView === 'vendor' ? (
        <VendorComponentsTable
          hubId={hubId}
          rows={offlineRows(disabled, vendorComponents)}
          disabled={disabled}
          writeBlock={writeBlock}
          onError={setActionError}
          onChanged={afterServiceWrite}
          empty={
            disabled && vendorComponents === undefined
              ? hostOpsOfflineEmpty(zh.hostOps.vendor.tab)
              : { icon: 'shield', title: zh.hostOps.vendor.empty }
          }
        />
      ) : activeView === 'slim' ? (
        <Table
          rows={offlineRows(disabled, slimServices)}
          columns={slimColumns}
          rowKey={(service) => service.id}
          objectLabel={zh.hostOps.svc.tabSlim}
          rowActions={(service) => [
            ...(service.canLogs ? [action('hostOps.svcLogs')] : []),
            service.running ? action('hostOps.svcDisable') : action('hostOps.svcEnable'),
          ]}
          rowActionDisabled={(ref, service) => {
            if (ref.id === 'hostOps.svcLogs') return undefined;
            if (disabled) return zh.channels.controlFailed;
            if (ref.id === 'hostOps.svcDisable' && service.blocked) {
              return service.blockedReason ?? zh.hostOps.svc.protectedUnit;
            }
            return undefined;
          }}
          onRowAction={(ref, service) => {
            if (ref.id === 'hostOps.svcLogs') onOpenLogs(service.unit);
            else if (ref.id === 'hostOps.svcDisable') setDisableTarget(service);
            else void toggleSlim(service, true);
          }}
          empty={
            disabled && slimServices === undefined
              ? hostOpsOfflineEmpty(zh.hostOps.svc.tabSlim)
              : {
                  icon: 'shield',
                  title: zh.ops.noData,
                }
          }
        />
      ) : (
        <>
          {/* 系统单元失败单独解释一次：行还在（透明），但不假装是面板该处理的事。 */}
          {systemFailedCount > 0 ? (
            <p className="ui-field-help">{fmt(zh.hostOps.svc.systemUnitsHint, { count: String(systemFailedCount) })}</p>
          ) : null}
          {legacy ? (
            <Banner
              tone="info"
              title={isSelf ? zh.hostOps.svc.legacyAgent : zh.hostOps.svc.legacyScript}
            />
          ) : null}
          {!legacy ? (
            <ServiceCatalogTable
              rows={offlineRows(disabled, catalogRows)}
              isSelf={isSelf}
              disabled={disabled}
              writeBlock={writeBlock}
              busyKey={busyServiceKey}
              openRowKey={openServiceKey}
              onOpen={onOpenService}
              onLogs={(service) => onOpenLogs(service.unit, service.user)}
              onCommand={runCommand}
              empty={
                disabled && catalog === undefined
                  ? hostOpsOfflineEmpty(zh.hostOps.services)
                  : { icon: 'shield', title: zh.hostOps.svc.catalogEmpty }
              }
            />
          ) : (
          <Table
            rows={offlineRows(disabled, services)}
            columns={columns}
            rowKey={(service) => (service.user ? `${service.user}:${service.unit}` : service.unit)}
            objectLabel={zh.hostOps.services}
            rowActions={() => [
              action('hostOps.svcLogs'),
              action('hostOps.svcRestart'),
              // 清除失败状态只对 Hub 本机开放（Agent PEER_SAFE_WRITE_VERBS 不含 svc.reset-failed）。
              ...(isSelf ? [action('hostOps.svcResetFailed')] : []),
            ]}
            rowActionDisabled={(ref, service) => {
              if (disabled) return zh.channels.controlFailed;
              if (ref.id !== 'hostOps.svcLogs' && writeBlock) return writeBlock;
              if (validateServiceUnit(service.unit) === 'protected') return zh.hostOps.svc.protectedUnit;
              // 清除失败状态只对「当前确实 failed」的单元有意义；对 active 单元点了什么也不会发生。
              if (ref.id === 'hostOps.svcResetFailed' && service.active !== 'failed') {
                return zh.hostOps.svc.resetFailedNotFailed;
              }
              return undefined;
            }}
            onRowAction={(ref, service) => {
              if (ref.id === 'hostOps.svcLogs') onOpenLogs(service.unit, service.user);
              else if (ref.id === 'hostOps.svcResetFailed') setResetTarget(service);
              else setRestartTarget(service);
            }}
            empty={
              disabled && services === undefined
                ? hostOpsOfflineEmpty(zh.hostOps.services)
                : {
                    icon: 'shield',
                    title: zh.ops.noData,
                  }
            }
          />
          )}
        </>
      )}
      </OpsPanel>
      {activeView === 'managed' ? (
        <AdvancedSection title={zh.hostOps.logsErrors.sectionTitle}>
          <p className="ui-field-help">{zh.hostOps.logsErrors.sectionHint}</p>
          <SystemErrorsSegment hubId={hubId} target={target} disabled={disabled} hideRefresh={hideRefresh} />
        </AdvancedSection>
      ) : null}

      {restartTarget ? (
        <OpsConfirm
          inline={confirmInline}
          action={action('hostOps.svcRestart')}
          title={fmt(zh.hostOps.svc.restartTitle, { unit: restartTarget.unit })}
          body={fmt(zh.hostOps.svc.restartBody, { unit: restartTarget.unit })}
          confirmLabel={zh.hostOps.svc.restart}
          targetName={restartTarget.unit}
          onCancel={() => setRestartTarget(null)}
          onConfirm={() => restart(restartTarget)}
        />
      ) : null}

      {upgradeTarget ? (
        <OpsConfirm
          inline={confirmInline}
          action={action('hostOps.pkgUpgrade')}
          title={fmt(zh.hostOps.pkg.upgradeTitle, {
            name: upgradeTarget.pkg.package,
            version: upgradeTarget.pkg.candidate,
          })}
          body={fmt(zh.hostOps.pkg.upgradeBody, {
            from: upgradeTarget.pkg.installed,
            version: upgradeTarget.pkg.candidate,
          })}
          confirmLabel={actionLabel(action('hostOps.pkgUpgrade'))}
          targetName={upgradeTarget.service.unit}
          onCancel={() => setUpgradeTarget(null)}
          onConfirm={async () => {
            const { service, pkg } = upgradeTarget;
            setUpgradeTarget(null);
            void runPackageTask(service, pkg.candidate);
          }}
        />
      ) : null}

      {repoTarget ? (
        <OpsConfirm
          inline={confirmInline}
          action={action('hostOps.pkgAddRepo')}
          title={zh.hostOps.pkg.addRepoTitle}
          body={zh.hostOps.pkg.addRepoBody}
          confirmLabel={zh.hostOps.pkg.addRepo}
          targetName={repoTarget.unit}
          onCancel={() => setRepoTarget(null)}
          onConfirm={async () => {
            const service = repoTarget;
            setRepoTarget(null);
            void runPackageTask(service, null);
          }}
        />
      ) : null}

      {stopTarget ? (
        <OpsConfirm
          inline={confirmInline}
          action={action('hostOps.svcStop')}
          title={fmt(zh.hostOps.svc.stopTitle, { unit: stopTarget.unit })}
          body={stopConfirmBody(stopTarget.unit)}
          confirmLabel={zh.hostOps.svc.stop}
          targetName={stopTarget.unit}
          onCancel={() => setStopTarget(null)}
          onConfirm={() => stop(stopTarget)}
        />
      ) : null}

      {resetTarget ? (
        <OpsConfirm
          inline={confirmInline}
          action={action('hostOps.svcResetFailed')}
          title={fmt(zh.hostOps.svc.resetFailedTitle, { unit: resetTarget.unit })}
          body={fmt(zh.hostOps.svc.resetFailedBody, { unit: resetTarget.unit })}
          confirmLabel={zh.hostOps.svc.resetFailedConfirm}
          targetName={resetTarget.unit}
          onCancel={() => setResetTarget(null)}
          onConfirm={() => resetFailed(resetTarget)}
        />
      ) : null}

      {disableTarget ? (
        <ConfirmAction
          open
          action={action('hostOps.svcDisable')}
          title={fmt(zh.hostOps.svc.disableTitle, { unit: disableTarget.unit })}
          body={fmt(zh.hostOps.svc.disableBody, { units: disableTarget.units.join('、') })}
          confirmLabel={zh.hostOps.svc.disable}
          targetName={disableTarget.unit}
          onCancel={() => setDisableTarget(null)}
          onConfirm={() => toggleSlim(disableTarget, false)}
        />
      ) : null}
    </Stack>
  );
}

/** 停止确认文案：断开 Peer、容器一起停这类连带后果要写明。 */
function stopConfirmBody(unit: string): string {
  const consequence = unit.startsWith('wg-quick@')
    ? zh.hostOps.svc.stopBodyWireguard
    : unit === 'docker.service'
      ? zh.hostOps.svc.stopBodyDocker
      : '';
  return `${fmt(zh.hostOps.svc.stopBody, { unit })}${consequence}`;
}

/* ------------------------------------------------------------------ cron 段 */

/**
 * 定时任务段（#E2）：只管理 /etc/cron.d/khc-* 白名单条目；
 * 面板外文件只读展示计数；新增/编辑进页面级抽屉，删除 L2 确认。
 */
export function CronSegment({
  hubId,
  disabled,
  onEdit,
}: {
  hubId: string;
  disabled: boolean;
  onEdit: (entry: HostOpsCronEntry | null) => void;
}) {
  const [actionError, setActionError] = useState<HostOpsError | null>(null);
  const [removeTarget, setRemoveTarget] = useState<HostOpsCronEntry | null>(null);
  const [togglingCrons, setTogglingCrons] = useState<Set<string>>(() => new Set());
  const toast = useToast();
  const queryClient = useQueryClient();

  const cronQuery = useQuery({
    ...hostOpsQueryOptions(hubId, HOST_OPS_TARGET_SELF, 'cron.list', {}),
    enabled: !disabled,
  });
  const list = useMemo(
    () => (cronQuery.data ? normalizeCronList(cronQuery.data.data) : undefined),
    [cronQuery.data],
  );
  const error = actionError ?? queryHostOpsError(cronQuery.error);
  const loading = cronQuery.isFetching;
  const showSkeleton = cronQuery.isPending && cronQuery.isFetching && list === undefined;

  const reload = async () => {
    if (disabled) return;
    setActionError(null);
    await cronQuery.refetch();
  };

  const invalidateCronList = () =>
    queryClient.invalidateQueries({
      queryKey: hostOpsQueryKey(hubId, HOST_OPS_TARGET_SELF, 'cron.list', {}),
    });

  const remove = async (entry: HostOpsCronEntry) => {
    const result = await callHostOps(hubId, 'self', 'cron.set', {
      name: entry.name,
      remove: true,
    });
    if (!result.ok) {
      if (result.error) setActionError(result.error);
      throw new Error(hostOpsErrorTitle(result.error));
    }
    setActionError(null);
    setRemoveTarget(null);
    toast.show({ message: fmt(zh.hostOps.cron.removed, { name: entry.name }) });
    await invalidateCronList();
  };

  const toggle = async (entry: HostOpsCronEntry) => {
    if (togglingCrons.has(entry.name)) return;
    setTogglingCrons((prev) => {
      const next = new Set(prev);
      next.add(entry.name);
      return next;
    });
    const cronKey = hostOpsQueryKey(hubId, HOST_OPS_TARGET_SELF, 'cron.list', {});
    await queryClient.cancelQueries({ queryKey: cronKey });
    const prevEnabled = entry.enabled;
    const nextEnabled = !prevEnabled;
    const patchEntry = (enabled: boolean) => {
      queryClient.setQueryData<HostOpsResult<unknown> | undefined>(cronKey, (old) => {
        if (!old?.data || typeof old.data !== 'object') return old;
        const record = old.data as Record<string, unknown>;
        if (!Array.isArray(record.managed)) return old;
        return {
          ...old,
          data: {
            ...record,
            managed: record.managed.map((item) =>
              item && typeof item === 'object' && (item as { name?: unknown }).name === entry.name
                ? { ...(item as Record<string, unknown>), enabled }
                : item,
            ),
          },
        };
      });
    };
    patchEntry(nextEnabled);
    try {
      const result = await callHostOps(hubId, 'self', 'cron.set', {
        name: entry.name,
        enabled: nextEnabled,
      });
      if (!result.ok) {
        patchEntry(prevEnabled);
        if (result.error) setActionError(result.error);
        return;
      }
      setActionError(null);
      toast.show({
        message: fmt(nextEnabled ? zh.hostOps.cron.enabled : zh.hostOps.cron.disabled, {
          name: entry.name,
        }),
      });
      void invalidateCronList();
    } catch (error) {
      patchEntry(prevEnabled);
      setActionError({
        code: 'E_UNKNOWN',
        message: toErrorText(error, zh.errors.loadHint),
        details: null,
      });
    } finally {
      setTogglingCrons((prev) => {
        if (!prev.has(entry.name)) return prev;
        const next = new Set(prev);
        next.delete(entry.name);
        return next;
      });
    }
  };

  const columns: ColumnDef<HostOpsCronEntry>[] = [
    {
      key: 'name',
      type: 'name',
      width: '22%',
      header: zh.fields.name,
      value: (entry) => entry.name,
      dot: (entry) => (entry.enabled ? 'ok' : 'neutral'),
      dotPulse: (entry) => togglingCrons.has(entry.name),
    },
    {
      key: 'enabled',
      type: 'status',
      width: '112px',
      header: zh.fields.status,
      status: (entry) => ({
        tone: entry.enabled ? 'ok' : 'neutral',
        label: entry.enabled ? zh.hostOps.cron.stateEnabled : zh.hostOps.cron.stateDisabled,
        pulse: togglingCrons.has(entry.name),
      }),
    },
    {
      key: 'schedule',
      type: 'mono',
      header: zh.hostOps.cron.firstLine,
      value: (entry) => entry.lines.find((line) => !line.trim().startsWith('#')) || '—',
    },
    { key: 'actions', type: 'actions', header: '' },
  ];

  return (
    <Stack gap={4}>
      <OpsPanel
        title={zh.hostOps.cron.title}
        actions={
          <>
        <Button
          label={zh.common.refresh}
          icon="refresh"
          size="sm"
          loading={loading}
          disabled={disabled}
          disabledReason={disabled ? zh.channels.controlFailed : undefined}
          onClick={() => void reload()}
        />
        <Button
          label={zh.actions['hostOps.cronAdd']}
          icon="plus"
          size="sm"
          variant="primary"
          disabled={disabled || (list ? !list.available : false)}
          disabledReason={
            disabled
              ? zh.channels.controlFailed
              : list && !list.available
                ? zh.hostOps.cron.unavailableShort
                : undefined
          }
          onClick={() => onEdit(null)}
        />
          </>
        }
      >
      {list && !list.available ? (
        <Banner tone="warn" title={fmt(zh.hostOps.cron.unavailable, { dir: list.dir })} />
      ) : null}
      {list && list.available && !list.writable ? (
        <Banner tone="warn" title={zh.hostOps.cron.readOnly} />
      ) : null}
      {list && list.unmanaged.length > 0 ? (
        <Banner
          tone="neutral"
          title={fmt(zh.hostOps.cron.foreignFiles, { count: String(list.unmanaged.length) })}
          description={list.unmanaged.join('、')}
        />
      ) : null}
      {error ? <HostOpsErrorBanner error={error} onRetry={() => void reload()} /> : null}
      <OfflineCacheNote disabled={disabled} updatedAt={cronQuery.dataUpdatedAt} />
      <Table
        rows={offlineRows(disabled, showSkeleton ? undefined : list?.managed)}
        columns={columns}
        rowKey={(entry) => entry.name}
        objectLabel={zh.hostOps.cron.title}
        rowActions={() => [action('hostOps.cronToggle'), action('hostOps.cronEdit'), action('hostOps.cronRemove')]}
        rowActionDisabled={(_ref, entry) => {
          if (disabled) return zh.channels.controlFailed;
          if (list && !list.available) return zh.hostOps.cron.unavailableShort;
          if (togglingCrons.has(entry.name)) return zh.common.saving;
          return undefined;
        }}
        onRowAction={(ref, entry) => {
          if (ref.id === 'hostOps.cronToggle') void toggle(entry);
          else if (ref.id === 'hostOps.cronEdit') onEdit(entry);
          else setRemoveTarget(entry);
        }}
        empty={
          disabled && list === undefined
            ? hostOpsOfflineEmpty(zh.hostOps.cron.title)
            : {
                icon: 'refresh',
                title: zh.hostOps.cron.empty,
              }
        }
      />

      </OpsPanel>

      {removeTarget ? (
        <ConfirmAction
          open
          action={action('hostOps.cronRemove')}
          title={fmt(zh.hostOps.cron.removeTitle, { name: removeTarget.name })}
          body={fmt(zh.hostOps.cron.removeBody, { file: removeTarget.file })}
          confirmLabel={zh.hostOps.cron.remove}
          targetName={removeTarget.name}
          onCancel={() => setRemoveTarget(null)}
          onConfirm={() => remove(removeTarget)}
        />
      ) : null}
    </Stack>
  );
}

/* ------------------------------------------------------------- cron 编辑表单 */

/** cron 条目表单：渲染在页面级唯一抽屉内；新建/编辑共用（#E2）。 */
export function CronEntryForm({
  hubId,
  entry,
  onSaved,
}: {
  hubId: string;
  entry: HostOpsCronEntry | null;
  onSaved: () => void;
}) {
  const toast = useToast();
  const [name, setName] = useState(entry?.name ?? '');
  const [content, setContent] = useState(entry ? entry.lines.join('\n') : '');
  const [enabled, setEnabled] = useState(entry?.enabled ?? true);
  const [error, setError] = useState<HostOpsError | null>(null);
  const [fieldError, setFieldError] = useState<string | null>(null);
  const [saving, setSaving] = useState(false);

  const save = async () => {
    const trimmedName = name.trim();
    const nameError = validateCronName(trimmedName);
    if (nameError) {
      setFieldError(zh.hostOps.cron.invalidName);
      return;
    }
    setSaving(true);
    setError(null);
    try {
      const result = await callHostOps(hubId, 'self', 'cron.set', {
        name: trimmedName,
        content,
        enabled,
      });
      if (!result.ok) {
        if (result.error) setError(result.error);
        return;
      }
      toast.show({ message: zh.hostOps.cron.saved });
      onSaved();
    } finally {
      setSaving(false);
    }
  };

  return (
    <Stack gap={3}>
      <span className="ui-field-help">{zh.hostOps.cron.formHint}</span>
      <Field
        id="hostops-cron-name"
        label={zh.fields.name}
        help={zh.hostOps.cron.nameHelp}
        error={fieldError ?? undefined}
      >
        <TextInput
          id="hostops-cron-name"
          value={name}
          onChange={setName}
          disabled={entry !== null}
        />
      </Field>
      <Field
        id="hostops-cron-content"
        label={zh.hostOps.cron.contentLabel}
        help={zh.hostOps.cron.contentHelp}
        error={undefined}
      >
        <Textarea
          id="hostops-cron-content"
          value={content}
          mono
          rows={6}
          placeholder={'*/5 * * * * root /usr/local/bin/job\n'}
          onChange={setContent}
        />
      </Field>
      <Field id="hostops-cron-enabled" label={zh.hostOps.cron.enabledLabel}>
        <Segmented
          value={enabled ? 'on' : 'off'}
          ariaLabel={zh.hostOps.cron.enabledLabel}
          options={[
            { value: 'on', label: zh.hostOps.cron.stateEnabled },
            { value: 'off', label: zh.hostOps.cron.stateDisabled },
          ]}
          onChange={(value) => setEnabled(value === 'on')}
        />
      </Field>
      {error ? <HostOpsErrorBanner error={error} /> : null}
      <Row gap={2}>
        <Button
          label={zh.common.save}
          variant="primary"
          loading={saving}
          onClick={() => void save()}
        />
      </Row>
    </Stack>
  );
}

/* ------------------------------------------------------------ svc 日志抽屉 */

/** 服务日志面板（#E1）：挂载即经 svc.logs（30s React Query 缓存）尾读 200 行（journalctl short-iso）。 */
export function SvcLogsPanel({
  hubId,
  target = HOST_OPS_TARGET_SELF,
  unit,
  user,
  lines = 200,
}: {
  hubId: string;
  target?: string;
  unit: string;
  user?: string | null;
  lines?: number;
}) {
  const logsQuery = useQuery(
    hostOpsQueryOptions(
      hubId,
      target,
      'svc.logs',
      user ? { unit, user, lines } : { unit, lines },
    ),
  );
  const logs = useMemo(
    () => (logsQuery.data ? normalizeSvcLogs(logsQuery.data.data) : undefined),
    [logsQuery.data],
  );
  const error = queryHostOpsError(logsQuery.error);
  const loading = logsQuery.isFetching;
  const showSkeleton = logsQuery.isPending && logsQuery.isFetching && logs === undefined;

  return (
    <Stack gap={3}>
      {error ? <HostOpsErrorBanner error={error} onRetry={() => void logsQuery.refetch()} /> : null}
      {showSkeleton ? (
        <Stack gap={2}>
          <Skeleton height={10} />
          <Skeleton height={10} />
          <Skeleton height={10} width="70%" />
        </Stack>
      ) : null}
      {logs ? (
        <CodeBlock
          code={logs.lines.join('\n') || zh.hostOps.svc.noLogs}
          label={fmt(zh.hostOps.svc.logsLabel, { unit: logs.unit })}
        />
      ) : null}
      <Row gap={2}>
        <Button
          label={zh.common.refresh}
          icon="refresh"
          size="sm"
          loading={loading}
          onClick={() => void logsQuery.refetch()}
        />
      </Row>
    </Stack>
  );
}

/* ------------------------------------------------------------------ 进程段 */

/** /proc 的 startTime 是开机后的 clock ticks；有 uptime 时换算为墙钟时间。 */
export function processStartTime(startTime: number | null, hostUptime: number | null): string {
  if (startTime === null) return '—';
  if (startTime > 1_000_000_000) return formatAbsoluteTime(startTime);
  if (hostUptime === null) return '—';
  const boot = Math.floor(Date.now() / 1000 - hostUptime);
  return formatAbsoluteTime(Math.floor(boot + startTime / 100));
}

/**
 * 进程段（ui-redesign §4）：进入分段时按需 snapshot；排序受控（状态带 CPU/内存下钻）；
 * 行点击由页面级唯一抽屉展示详情（不再弹二级 Dialog）。
 */
export function ProcessesSegment({
  hubId,
  target = HOST_OPS_TARGET_SELF,
  disabled,
  sort: sortProp = 'cpu',
  onSortChange,
  onOpenProcess,
  topByMemory,
  hideRefresh = false,
}: {
  hubId: string;
  target?: string;
  disabled: boolean;
  sort?: 'cpu' | 'mem';
  onSortChange?: (sort: 'cpu' | 'mem') => void;
  onOpenProcess: (process: HostOpsProcess, hostUptime: number | null) => void;
  /**
   * Peer 精简形态：只取内存占用前 N 个进程（固定按内存排序，不做业务/系统过滤，
   * 不显示排序与范围切换），一次 SSH 只拉 N 条。
   */
  topByMemory?: number;
  hideRefresh?: boolean;
}) {
  const [scope, setScope] = useState<'business' | 'all'>('business');
  const compact = topByMemory !== undefined && topByMemory > 0;
  const sort = compact ? 'mem' : sortProp;

  const snapQuery = useQuery({
    ...hostOpsQueryOptions(hubId, target, 'snapshot', {
      processes: true,
      sort,
      // 取比展示上限更多的进程：先按 CPU/内存排序再去掉系统进程，
      // 若只取 20 条，满载机器上业务进程（如 caddy，CPU≈0）会被内核线程挤掉，
      // 「只看业务进程」于是显示「当前没有业务进程」——2026-11-20 走查在 aws-hui-us 复现。
      // Peer 精简形态不过滤系统进程，按内存前 N 直接取 N 条即可。
      limit: compact ? topByMemory : PROCESS_FETCH_LIMIT,
    }),
    enabled: !disabled,
  });

  const snapshotData = snapQuery.data?.data;
  const processes = useMemo(
    () => (snapshotData !== undefined ? normalizeProcesses(snapshotData) : undefined),
    [snapshotData],
  );
  const hostUptime = useMemo(
    () => (snapshotData !== undefined ? normalizeStatus(snapshotData).uptime : null),
    [snapshotData],
  );
  const readOnly = useMemo(
    () => (snapshotData !== undefined ? normalizeVersion(snapshotData).root === false : false),
    [snapshotData],
  );
  const error = queryHostOpsError(snapQuery.error);
  const loading = snapQuery.isFetching;
  const showSkeleton = snapQuery.isPending && snapQuery.isFetching && processes === undefined;

  // 系统进程数是真实计数：业务视图下即真实隐藏数；「显示全部」时隐藏数为 0。
  const systemCount = processes ? countSystemProcesses(processes) : 0;
  const scopedProcesses = processes
    ? compact
      ? processes
      : scope === 'business'
        ? businessProcesses(processes)
        : processes
    : undefined;
  const visibleProcesses = scopedProcesses?.slice(0, compact ? topByMemory : PROCESS_DISPLAY_LIMIT);

  const columns: ColumnDef<HostOpsProcess>[] = [
    {
      key: 'name',
      type: 'name',
      width: '20%',
      header: zh.hostOps.process.name,
      value: (process) => process.name,
      render: (process) => {
        const guide = lookupProcessGuide(process);
        return (
          <span className="ui-cell-stack">
            <span className="ui-cell-main">
              <span className="ui-cell-name">
                <Truncate text={process.name} />
              </span>
            </span>
            {guide ? <span className="ui-cell-sub">{guide.shortLabel}</span> : null}
          </span>
        );
      },
    },
    {
      key: 'pid',
      type: 'text',
      width: '80px',
      header: zh.hostOps.process.pid,
      priority: 'low',
      value: (process) => String(process.pid),
    },
    {
      key: 'cpu',
      type: 'number',
      width: '84px',
      header: zh.hostOps.process.cpu,
      value: (process) => formatPercent(process.cpu),
    },
    {
      key: 'cmd',
      type: 'mono',
      header: zh.hostOps.process.cmd,
      value: (process) => process.cmdline,
      // 命令行尾部省略：保留可执行文件与开头参数（render #8）
      truncate: 'end',
    },
    {
      key: 'user',
      type: 'text',
      width: '104px',
      header: zh.hostOps.process.user,
      value: (process) => process.user,
    },
    {
      key: 'mem',
      type: 'number',
      width: '96px',
      header: zh.hostOps.process.mem,
      value: (process) =>
        process.mem === null ? '—' : formatBytes(process.mem * 1024 * 1024),
    },
    {
      key: 'start',
      type: 'text',
      width: '104px',
      header: zh.hostOps.process.start,
      value: (process) => processStartTime(process.startTime, hostUptime),
    },
  ];

  return (
    <OpsPanel
      title={zh.hostOps.processes}
      lead={
        compact ? undefined : (
          <OpsTabs
            value={scope}
            ariaLabel={zh.hostOps.process.filterLabel}
            options={[
              { value: 'business', label: zh.hostOps.process.filterBusiness },
              { value: 'all', label: zh.hostOps.process.filterAll },
            ]}
            onChange={(value) => setScope(value === 'all' ? 'all' : 'business')}
          />
        )
      }
      actions={
        compact ? undefined : (
          <>
            <OpsTabs
              value={sort}
              ariaLabel={zh.hostOps.processesTitle}
              options={[
                { value: 'cpu', label: zh.hostOps.process.sortCpu },
                { value: 'mem', label: zh.hostOps.process.sortMem },
              ]}
              onChange={(value) => onSortChange?.(value === 'mem' ? 'mem' : 'cpu')}
            />
            {hideRefresh ? null : (
              <Button
                label={zh.common.refresh}
                icon="refresh"
                size="sm"
                loading={loading}
                disabled={disabled}
                disabledReason={disabled ? zh.channels.controlFailed : undefined}
                onClick={() => void snapQuery.refetch()}
              />
            )}
          </>
        )
      }
    >
      {readOnly ? <Banner tone="neutral" title={zh.hostOps.process.readOnly} /> : null}
      {error ? <HostOpsErrorBanner error={error} onRetry={() => void snapQuery.refetch()} /> : null}
      {compact && processes ? (
        <p className="ui-field-help">
          {fmt(zh.hostOps.process.topMemHint, { count: String(topByMemory) })}
        </p>
      ) : null}
      {processes && !compact ? (
        <p className="ui-field-help">
          {scope === 'business'
            ? fmt(zh.hostOps.process.filteredHint, { count: String(systemCount) })
            : fmt(zh.hostOps.process.filterAllHint, { count: String(systemCount) })}
        </p>
      ) : null}
      <OfflineCacheNote disabled={disabled} updatedAt={snapQuery.dataUpdatedAt} />
      <Table
        rows={offlineRows(disabled, showSkeleton ? undefined : visibleProcesses)}
        columns={columns}
        rowKey={(process) => String(process.pid)}
        objectLabel={zh.hostOps.processes}
        onRowOpen={(process) => onOpenProcess(process, hostUptime)}
        empty={
          disabled && processes === undefined
            ? hostOpsOfflineEmpty(zh.hostOps.processes)
            : {
                icon: 'activity',
                title:
                  scope === 'business' && processes && !compact
                    ? zh.hostOps.process.emptyBusiness
                    : zh.hostOps.process.empty,
                action: disabled ? undefined : (
                  <Button label={zh.common.retry} size="sm" onClick={() => void snapQuery.refetch()} />
                ),
              }
        }
      />
    </OpsPanel>
  );
}

/* ---------------------------------------------------------------- 公钥段 */

export { shortFingerprint };

export function KeysSegment({
  hubId,
  target = HOST_OPS_TARGET_SELF,
  disabled,
  onAdd,
  keysUser,
  userOptions,
  onKeysUserChange,
  connectHost,
  hideRefresh = false,
  writeDisabledReason,
  confirmInline = false,
  onAfterWrite,
  publicSshClosed = null,
  onOpenFirewall,
}: {
  hubId: string;
  target?: string;
  disabled: boolean;
  onAdd: () => void;
  keysUser?: string;
  userOptions?: Array<{ value: string; label: string }>;
  onKeysUserChange?: (user: string) => void;
  connectHost?: string | null;
  publicSshClosed?: boolean | null;
  onOpenFirewall?: () => void;
} & OpsSegmentHostProps) {
  const [actionError, setActionError] = useState<HostOpsError | null>(null);
  const [removeTarget, setRemoveTarget] = useState<HostOpsKey | null>(null);
  const [authActionTarget, setAuthActionTarget] = useState<
    'disablePassword' | 'enablePassword' | 'enablePubkey' | null
  >(null);
  const toast = useToast();
  const queryClient = useQueryClient();
  const keyParams = useMemo(() => (keysUser ? { user: keysUser } : {}), [keysUser]);

  const versionQuery = useQuery({
    ...hostOpsQueryOptions(hubId, target, 'version', {}),
    enabled: !disabled,
  });
  const keysQuery = useQuery({
    ...hostOpsQueryOptions(hubId, target, 'keys.list', keyParams),
    enabled: !disabled,
  });

  const version = useMemo(
    () => (versionQuery.data ? normalizeVersion(versionQuery.data.data) : null),
    [versionQuery.data],
  );
  const keysMeta = useMemo(
    () => (keysQuery.data ? normalizeKeysList(keysQuery.data.data) : undefined),
    [keysQuery.data],
  );
  const keys = keysMeta?.keys;
  const effectiveUser = keysMeta?.user || keysUser || 'root';
  const effectivePath =
    keysMeta?.path ||
    (effectiveUser === 'root'
      ? '/root/.ssh/authorized_keys'
      : `~${effectiveUser}/.ssh/authorized_keys`);
  const error = actionError ?? queryHostOpsError(keysQuery.error);
  const loading = keysQuery.isFetching || versionQuery.isFetching;
  const showSkeleton = keysQuery.isPending && keysQuery.isFetching && keys === undefined;
  const readOnly = version?.root === false;

  const discoveredOptions = useMemo(() => {
    const list = keysMeta?.users ?? [];
    if (list.length === 0) return null;
    return list.map((u) => ({
      value: u.user,
      label: u.role === 'channel' ? fmt(zh.hostOps.keys.userChannel, { user: u.user }) : u.user,
    }));
  }, [keysMeta?.users]);
  const effectiveUserOptions = discoveredOptions ?? userOptions;
  const currentUserRole =
    keysMeta?.users.find((u) => u.user === effectiveUser)?.role ??
    (effectiveUser === 'khcops' ? 'channel' : 'login');

  const reload = async () => {
    if (disabled) return;
    setActionError(null);
    await Promise.all([versionQuery.refetch(), keysQuery.refetch()]);
  };

  const remove = async (key: HostOpsKey) => {
    const result = await callHostOps(hubId, target, 'keys.remove', {
      fingerprint: key.fingerprint,
      ...(keysUser ? { user: keysUser } : {}),
    });
    if (!result.ok) {
      if (result.error) setActionError(result.error);
      throw new Error(hostOpsErrorTitle(result.error));
    }
    setActionError(null);
    setRemoveTarget(null);
    toast.show({ message: zh.hostOps.keys.removed });
    await queryClient.invalidateQueries({
      queryKey: ['hubs', hubId, 'host-ops', target, 'keys.list'],
    });
    onAfterWrite?.();
  };

  const applyAuthChange = async (
    targetAction: 'disablePassword' | 'enablePassword' | 'enablePubkey',
  ) => {
    const nextPasswordAuth =
      targetAction === 'enablePubkey'
        ? (keysMeta?.sshd?.passwordAuthentication ?? true)
        : targetAction === 'enablePassword';
    const result = await callHostOps(hubId, target, 'ssh.set-auth', {
      passwordAuthentication: nextPasswordAuth,
      user: effectiveUser,
    });
    if (!result.ok) {
      if (result.error) setActionError(result.error);
      throw new Error(hostOpsErrorTitle(result.error));
    }
    setActionError(null);
    setAuthActionTarget(null);
    toast.show({
      message:
        targetAction === 'enablePubkey'
          ? zh.hostOps.keys.pubkeyEnabledToast
          : nextPasswordAuth
            ? zh.hostOps.keys.passwordEnabledToast
            : zh.hostOps.keys.passwordDisabledToast,
    });
    await Promise.all([
      queryClient.invalidateQueries({
        queryKey: ['hubs', hubId, 'host-ops', target, 'keys.list'],
      }),
      queryClient.invalidateQueries({
        queryKey: ['hubs', hubId, 'host-ops', target, 'fw.show'],
      }),
    ]);
    onAfterWrite?.();
  };

  const addBlock = writeBlockReason(disabled, writeDisabledReason) ?? (readOnly ? zh.hostOps.noPriv : undefined);

  const columns: ColumnDef<HostOpsKey>[] = [
    {
      key: 'fingerprint',
      type: 'name',
      width: '24%',
      header: zh.hostOps.keys.fingerprint,
      value: (key) => shortFingerprint(key.fingerprint),
      copy: (key) => key.fingerprint,
    },
    {
      key: 'type',
      type: 'text',
      width: '124px',
      header: zh.hostOps.keys.type,
      value: (key) => key.type,
    },
    {
      key: 'comment',
      type: 'text',
      header: zh.hostOps.keys.comment,
      value: (key) => key.comment || '—',
    },
    {
      key: 'source',
      type: 'text',
      width: '176px',
      header: zh.hostOps.keys.source,
      value: (key) => {
        const source = key.managed ? zh.hostOps.keys.managed : zh.hostOps.keys.manual;
        if (key.hubKey) return `${source} · ${zh.hostOps.keys.protected}`;
        if (key.restricted) return `${source} · ${zh.hostOps.keys.restrictedLabel}`;
        return source;
      },
    },
    { key: 'actions', type: 'actions', header: '' },
  ];

  const rowActionDisabled = (_ref: ActionRef, key: HostOpsKey): string | undefined => {
    const block = writeBlockReason(disabled, writeDisabledReason);
    if (block) return block;
    if (readOnly) return zh.hostOps.noPriv;
    if (key.hubKey) return zh.hostOps.keys.protected;
    if (!key.managed) return zh.hostOps.keys.managedOnly;
    return undefined;
  };

  const handleUserChange = (next: string) => {
    setActionError(null);
    setRemoveTarget(null);
    setAuthActionTarget(null);
    onKeysUserChange?.(next);
  };

  const sshd = keysMeta?.sshd ?? null;
  const loginKeyCount = keysMeta?.loginKeyCount ?? 0;
  const sshPortSuffix = sshd && sshd.port !== 22 ? ` -p ${sshd.port}` : '';
  const sshCommand =
    connectHost && currentUserRole !== 'channel'
      ? `ssh -i ~/.ssh/<私钥.pem>${sshPortSuffix} ${effectiveUser}@${connectHost}`
      : null;
  const canTogglePassword = Boolean(sshd && currentUserRole !== 'channel');
  const disablePwdBlockedReason =
    addBlock ?? (loginKeyCount === 0 ? zh.hostOps.keys.needKeyBeforeDisablePwd : undefined);

  return (
    <Stack gap={4}>
      <OpsPanel
        title={zh.hostOps.sshKeys}
        actions={
          <>
        {effectiveUserOptions && effectiveUserOptions.length > 1 && onKeysUserChange ? (
          effectiveUserOptions.length <= 4 ? (
            <OpsTabs
              value={effectiveUserOptions.some((o) => o.value === effectiveUser) ? effectiveUser : effectiveUserOptions[0]!.value}
              ariaLabel={zh.hostOps.keys.targetUserAria}
              options={effectiveUserOptions}
              onChange={handleUserChange}
            />
          ) : (
            <Select
              id="hostops-key-user"
              value={effectiveUserOptions.some((o) => o.value === effectiveUser) ? effectiveUser : effectiveUserOptions[0]!.value}
              ariaLabel={zh.hostOps.keys.targetUserAria}
              options={effectiveUserOptions}
              onChange={handleUserChange}
            />
          )
        ) : null}
        {hideRefresh ? null : (
          <Button
            label={zh.common.refresh}
            icon="refresh"
            size="sm"
            loading={loading}
            disabled={disabled}
            disabledReason={disabled ? zh.channels.controlFailed : undefined}
            onClick={() => void reload()}
          />
        )}
        <Button
          label={zh.actions['hostOps.keyAdd']}
          icon="plus"
          size="sm"
          variant="primary"
          disabled={Boolean(addBlock)}
          disabledReason={addBlock}
          onClick={onAdd}
        />
          </>
        }
      >
      {readOnly ? <Banner tone="warn" title={zh.hostOps.keys.noPriv} /> : null}
      {error ? <HostOpsErrorBanner error={error} onRetry={() => void reload()} /> : null}
      <span className="ui-muted">
        {fmt(zh.hostOps.keys.targetFileHint, { path: effectivePath, user: effectiveUser })}
      </span>

      {keysMeta && sshd ? (
        <OpsSection
          title={zh.hostOps.keys.accessCardTitle}
          action={
            canTogglePassword ? (
              sshd.passwordAuthentication ? (
                <Button
                  label={zh.hostOps.keys.disablePasswordBtn}
                  size="sm"
                  disabled={Boolean(disablePwdBlockedReason)}
                  disabledReason={disablePwdBlockedReason}
                  onClick={() => {
                    setActionError(null);
                    setAuthActionTarget('disablePassword');
                  }}
                />
              ) : (
                <Button
                  label={zh.hostOps.keys.enablePasswordBtn}
                  size="sm"
                  disabled={Boolean(addBlock)}
                  disabledReason={addBlock}
                  onClick={() => {
                    setActionError(null);
                    setAuthActionTarget('enablePassword');
                  }}
                />
              )
            ) : undefined
          }
        >
            <dl className="ui-kv">
              <div className="ui-kv-row">
                <dt className="ui-kv-key">{zh.hostOps.keys.kvLoginUser}</dt>
                <dd className="ui-kv-value mono">{effectiveUser}</dd>
              </div>
              <div className="ui-kv-row is-wrap">
                <dt className="ui-kv-key">{zh.hostOps.keys.kvPasswordAuth}</dt>
                <dd className="ui-kv-value is-wrap">
                  <Badge
                    tone={sshd.passwordAuthentication ? 'warn' : 'info'}
                    label={
                      sshd.passwordAuthentication
                        ? zh.hostOps.keys.passwordEnabled
                        : zh.hostOps.keys.passwordDisabled
                    }
                  />
                </dd>
              </div>
              <div className="ui-kv-row is-wrap">
                <dt className="ui-kv-key">{zh.hostOps.keys.kvPubkeyAuth}</dt>
                <dd className="ui-kv-value is-wrap">
                  <Row gap={2} wrap align="center">
                    <Badge
                      tone={sshd.pubkeyAuthentication ? 'ok' : 'danger'}
                      label={
                        sshd.pubkeyAuthentication
                          ? zh.hostOps.keys.pubkeyEnabled
                          : zh.hostOps.keys.pubkeyDisabled
                      }
                    />
                    {!sshd.pubkeyAuthentication && canTogglePassword ? (
                      <Button
                        label={zh.hostOps.keys.enablePubkeyBtn}
                        size="sm"
                        variant="primary"
                        disabled={Boolean(addBlock)}
                        disabledReason={addBlock}
                        onClick={() => {
                          setActionError(null);
                          setAuthActionTarget('enablePubkey');
                        }}
                      />
                    ) : null}
                  </Row>
                </dd>
              </div>
              <div className="ui-kv-row">
                <dt className="ui-kv-key">{zh.hostOps.keys.kvPort}</dt>
                <dd className="ui-kv-value mono">
                  {sshd.ports.length > 1 ? sshd.ports.join(', ') : String(sshd.port)}
                </dd>
              </div>
              {target === HOST_OPS_TARGET_SELF ? (
                <div className="ui-kv-row is-wrap">
                  <dt className="ui-kv-key">{zh.hostOps.keys.kvPublicPort}</dt>
                  <dd className="ui-kv-value is-wrap">
                    <Row gap={2} wrap align="center">
                      {publicSshClosed === null ? (
                        onOpenFirewall ? (
                          <Button
                            size="sm"
                            variant="ghost"
                            label={zh.hostOps.keys.goFirewallCheck}
                            onClick={onOpenFirewall}
                          />
                        ) : (
                          <span className="ui-muted">—</span>
                        )
                      ) : (
                        <>
                          <Badge
                            tone={publicSshClosed ? 'warn' : 'ok'}
                            label={
                              publicSshClosed
                                ? zh.hostOps.keys.publicPortClosedBadge
                                : zh.hostOps.keys.publicPortOpenBadge
                            }
                          />
                          {onOpenFirewall ? (
                            <Button
                              size="sm"
                              variant="ghost"
                              label={zh.hostOps.keys.goFirewallCheck}
                              onClick={onOpenFirewall}
                            />
                          ) : null}
                        </>
                      )}
                    </Row>
                  </dd>
                </div>
              ) : null}
              {effectiveUser === 'root' &&
              (sshd.permitRootLogin === 'no' || sshd.permitRootLogin === 'forced-commands-only') ? (
                <div className="ui-kv-row is-wrap">
                  <dt className="ui-kv-key">{zh.hostOps.keys.kvRootPolicy}</dt>
                  <dd className="ui-kv-value is-wrap">
                    <span className="ui-kv-text">{zh.hostOps.keys.rootPolicyNoHint}</span>
                  </dd>
                </div>
              ) : null}
            </dl>
            {!sshd.pubkeyAuthentication ? (
              <Banner tone="warn" title={zh.hostOps.keys.pubkeyDisabledHint} />
            ) : null}
            {loginKeyCount === 0 &&
            keysMeta.defaultLoginUser &&
            keysMeta.defaultLoginUser !== effectiveUser ? (
              <p className="ui-field-help">
                {fmt(zh.hostOps.keys.recommendUserHint, { user: keysMeta.defaultLoginUser })}
              </p>
            ) : null}
            {sshCommand ? (
              <CodeBlock label={zh.hostOps.keys.connectCmdLabel} code={sshCommand} />
            ) : null}
            {authActionTarget !== null ? (
              <OpsConfirm
                inline={confirmInline}
                action={action('hostOps.sshSetAuth')}
                danger={false}
                title={
                  authActionTarget === 'enablePubkey'
                    ? zh.hostOps.keys.enablePubkeyTitle
                    : authActionTarget === 'enablePassword'
                      ? zh.hostOps.keys.enablePasswordTitle
                      : zh.hostOps.keys.disablePasswordTitle
                }
                body={
                  authActionTarget === 'enablePubkey'
                    ? zh.hostOps.keys.enablePubkeyBody
                    : authActionTarget === 'enablePassword'
                      ? zh.hostOps.keys.enablePasswordBody
                      : fmt(zh.hostOps.keys.disablePasswordBody, { user: effectiveUser })
                }
                confirmLabel={
                  authActionTarget === 'enablePubkey'
                    ? zh.hostOps.keys.enablePubkeyBtn
                    : authActionTarget === 'enablePassword'
                      ? zh.hostOps.keys.enablePasswordBtn
                      : zh.hostOps.keys.disablePasswordBtn
                }
                onCancel={() => setAuthActionTarget(null)}
                onConfirm={() => applyAuthChange(authActionTarget)}
              />
            ) : null}
        </OpsSection>
      ) : keysMeta && !sshd ? (
        <OpsSection title={zh.hostOps.keys.accessCardTitle}>
            {sshCommand ? (
              <CodeBlock label={zh.hostOps.keys.connectCmdLabel} code={sshCommand} />
            ) : null}
            <p className="ui-field-help">{zh.hostOps.keys.legacySshdHint}</p>
        </OpsSection>
      ) : null}

      {showSkeleton ? (
        <Stack gap={2}>
          <Skeleton height={10} />
          <Skeleton height={10} />
          <Skeleton height={10} width="70%" />
        </Stack>
      ) : null}
      <OfflineCacheNote disabled={disabled} updatedAt={keysQuery.dataUpdatedAt} />
      <Table
        rows={offlineRows(disabled, keys)}
        columns={columns}
        rowKey={(key) => key.fingerprint}
        objectLabel={zh.hostOps.sshKeys}
        rowActions={() => [action('hostOps.keyRemove')]}
        rowActionDisabled={rowActionDisabled}
        onRowAction={(_ref, key) => setRemoveTarget(key)}
        empty={
          disabled && keys === undefined
            ? hostOpsOfflineEmpty(zh.hostOps.sshKeys)
            : {
                icon: 'key',
                title: zh.hostOps.keys.empty,
                action: addBlock ? undefined : (
                  <Button label={zh.actions['hostOps.keyAdd']} size="sm" variant="primary" onClick={onAdd} />
                ),
              }
        }
      />

      </OpsPanel>

      {removeTarget ? (
        <OpsConfirm
          inline={confirmInline}
          action={action('hostOps.keyRemove')}
          title={fmt(zh.hostOps.keys.removeTitle, { fingerprint: removeTarget.fingerprint })}
          body={zh.hostOps.keys.removeBody}
          confirmLabel={zh.hostOps.keys.remove}
          targetName={removeTarget.fingerprint}
          onCancel={() => setRemoveTarget(null)}
          onConfirm={() => remove(removeTarget)}
        />
      ) : null}
    </Stack>
  );
}

/* ------------------------------------------------------------- 公钥添加表单 */

const PUBLIC_KEY_RE =
  /^(ssh-(ed25519|rsa)|ecdsa-sha2-nistp(256|384|521)|sk-(ssh-ed25519|ecdsa-sha2-nistp256)@openssh\.com) [A-Za-z0-9+/]+={0,2}( .*)?$/;

/** 添加公钥表单：渲染在页面级唯一抽屉内（ui-redesign §4，原 Dialog 改抽屉）。 */
export function KeyAddForm({
  hubId,
  target = HOST_OPS_TARGET_SELF,
  keysUser,
  onAdded,
}: {
  hubId: string;
  target?: string;
  keysUser?: string;
  onAdded: () => void;
}) {
  const toast = useToast();
  const queryClient = useQueryClient();
  const [publicKey, setPublicKey] = useState('');
  const [label, setLabel] = useState('');
  const [addError, setAddError] = useState<HostOpsError | null>(null);
  const [addFieldError, setAddFieldError] = useState<string | null>(null);
  const [adding, setAdding] = useState(false);
  // 全局公钥库：抽屉打开时按需读取一次；失败不阻塞手动粘贴。
  const [library, setLibrary] = useState<SshKey[] | null>(null);
  const [libraryLoading, setLibraryLoading] = useState(true);
  const [selectedKeyId, setSelectedKeyId] = useState('');
  const effectiveUser = keysUser || 'root';
  const effectivePath =
    effectiveUser === 'root'
      ? '/root/.ssh/authorized_keys'
      : `~${effectiveUser}/.ssh/authorized_keys`;

  useEffect(() => {
    let cancelled = false;
    fetchSshKeys()
      .then((keys) => {
        if (!cancelled) setLibrary(keys);
      })
      .catch(() => {
        if (!cancelled) setLibrary([]);
      })
      .finally(() => {
        if (!cancelled) setLibraryLoading(false);
      });
    return () => {
      cancelled = true;
    };
  }, []);

  const pickFromLibrary = (id: string) => {
    const key = (library ?? []).find((item) => item.id === id);
    if (key) {
      setPublicKey(key.publicKey);
      setLabel(key.name);
    }
  };

  const add = async () => {
    const text = publicKey.trim();
    if (!PUBLIC_KEY_RE.test(text)) {
      setAddFieldError(zh.hostOps.keys.invalidPublicKey);
      return;
    }
    setAdding(true);
    setAddError(null);
    try {
      const result = await callHostOps(hubId, target, 'keys.add', {
        publicKey: text,
        label: label.trim(),
        ...(keysUser ? { user: keysUser } : {}),
      });
      if (!result.ok) {
        if (result.error) setAddError(result.error);
        return;
      }
      toast.show({ message: zh.hostOps.keys.added });
      // 按 target 失效公钥列表：Peer 抽屉加完公钥回到列表即可见（不依赖宿主再刷新）。
      void queryClient.invalidateQueries({
        queryKey: ['hubs', hubId, 'host-ops', target, 'keys.list'],
      });
      onAdded();
    } finally {
      setAdding(false);
    }
  };

  return (
    <Stack gap={3}>
      <span className="ui-muted">
        {fmt(zh.hostOps.keys.addTargetHint, { user: effectiveUser, path: effectivePath })}
      </span>
      <Field
        id="hostops-key-library"
        label={zh.hostOps.keys.fromLibrary}
        help={
          library !== null && library.length === 0
            ? zh.hostOps.keys.libraryEmpty
            : zh.hostOps.keys.fromLibraryHelp
        }
      >
        <Select
          id="hostops-key-library"
          value={selectedKeyId}
          disabled={libraryLoading || library === null || library.length === 0}
          placeholder={libraryLoading ? zh.common.loading : zh.hostOps.keys.fromLibraryPlaceholder}
          options={(library ?? []).map((key) => ({
            value: key.id,
            label: `${key.name} · ${shortFingerprint(key.fingerprint)}`,
          }))}
          onChange={(id) => {
            setSelectedKeyId(id);
            pickFromLibrary(id);
          }}
        />
      </Field>
      <Field
        id="hostops-key-public"
        label={zh.hostOps.keys.publicKey}
        help={zh.hostOps.keys.publicKeyHelp}
        error={addFieldError ?? undefined}
      >
        <Textarea
          id="hostops-key-public"
          value={publicKey}
          mono
          rows={5}
          placeholder="ssh-ed25519 AAAA..."
          onChange={setPublicKey}
        />
      </Field>
      <Field id="hostops-key-label" label={zh.hostOps.keys.label} optional>
        <TextInput id="hostops-key-label" value={label} onChange={setLabel} />
      </Field>
      {addError ? <HostOpsErrorBanner error={addError} /> : null}
      <Row gap={2}>
        <Button
          label={zh.actions['hostOps.keyAdd']}
          variant="primary"
          loading={adding}
          onClick={() => void add()}
        />
      </Row>
    </Stack>
  );
}

/* -------------------------------------------------------- 日志错误折叠区 */

const LOG_LEVEL_LABELS: Record<string, string> = {
  '0': zh.hostOps.logsErrors.levelEmergency,
  '1': zh.hostOps.logsErrors.levelAlert,
  '2': zh.hostOps.logsErrors.levelCritical,
  '3': zh.hostOps.logsErrors.levelError,
};

function logLevelLabel(entry: HostOpsLogEntry): string {
  if (entry.oom) return zh.hostOps.logsErrors.levelOom;
  return LOG_LEVEL_LABELS[entry.priority] ?? zh.hostOps.logsErrors.levelOther;
}

/**
 * 日志错误折叠区（§3.5）：挂在服务分段内，由 AdvancedSection 按需挂载，
 * 只有用户展开时才调用只读动词 logs.errors，不自动轮询。
 * 四态沿用 ServicesSegment；错误日志与 OOM 合并成一张对象表，不新增详情入口。
 */
function SystemErrorsSegment({
  hubId,
  target = HOST_OPS_TARGET_SELF,
  disabled,
  hideRefresh = false,
}: {
  hubId: string;
  target?: string;
  disabled: boolean;
  hideRefresh?: boolean;
}) {
  const logsQuery = useQuery({
    ...hostOpsQueryOptions(hubId, target, 'logs.errors', {}),
    enabled: !disabled,
  });
  const logs = useMemo(
    () => (logsQuery.data ? normalizeLogErrors(logsQuery.data.data) : undefined),
    [logsQuery.data],
  );
  const error = queryHostOpsError(logsQuery.error);
  const loading = logsQuery.isFetching;
  const showSkeleton = logsQuery.isPending && logsQuery.isFetching && logs === undefined && !error;

  const reload = async () => {
    if (disabled) return;
    await logsQuery.refetch();
  };

  const columns: ColumnDef<HostOpsLogEntry>[] = [
    {
      key: 'message',
      type: 'name',
      header: zh.hostOps.logsErrors.message,
      value: (entry) => entry.message,
      dot: (entry) => (entry.oom ? 'danger' : undefined),
      narrow: (entry) => `${logLevelLabel(entry)} · ${formatAbsoluteTime(entry.time)}`,
    },
    {
      key: 'level',
      type: 'text',
      header: zh.hostOps.logsErrors.level,
      priority: 'low',
      value: (entry) => logLevelLabel(entry),
    },
    {
      key: 'time',
      type: 'time',
      header: zh.hostOps.logsErrors.time,
      priority: 'low',
      value: (entry) => entry.time,
    },
  ];

  return (
    <Stack gap={3}>
      {error ? <HostOpsErrorBanner error={error} onRetry={() => void reload()} /> : null}
      {showSkeleton ? (
        <Stack gap={2}>
          <Skeleton height={10} />
          <Skeleton height={10} />
          <Skeleton height={10} width="70%" />
        </Stack>
      ) : null}
      {logs ? (
        <p className="ui-field-help">
          {fmt(zh.hostOps.logsErrors.summary, {
            hours: logs.windowHours,
            count: logs.count,
            oom: logs.oomCount,
          })}
        </p>
      ) : null}
      {error && logs === undefined ? null : (
        <Table
          rows={offlineRows(disabled, logs?.entries)}
          columns={columns}
          rowKey={(entry) => entry.id}
          objectLabel={zh.hostOps.logsErrors.title}
          empty={
            disabled && logs === undefined
              ? hostOpsOfflineEmpty(zh.hostOps.logsErrors.title)
              : {
                  icon: 'alert',
                  title: zh.hostOps.logsErrors.empty,
                  description: zh.hostOps.logsErrors.emptyDesc,
                }
          }
        />
      )}
      {hideRefresh ? null : (
        <Row gap={2}>
          <Button
            label={zh.common.refresh}
            icon="refresh"
            size="sm"
            loading={loading}
            disabled={disabled}
            disabledReason={disabled ? zh.channels.controlFailed : undefined}
            onClick={() => void reload()}
          />
        </Row>
      )}
    </Stack>
  );
}
