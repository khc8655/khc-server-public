import { useEffect, useRef, useState } from 'react';
import { useQuery, useQueryClient } from '@tanstack/react-query';
import { fetchTask, hostFwMessages, pollNodeTask } from '../../data/apps';
import type { AppConfig, TaskResponse } from '@khc/contracts';
import {
  forceRefetchHubApps,
  hubQueryOptions,
  markAppConfigApplied,
  refreshHubRuntime,
  writeBackAppConfig,
} from '../../data/queries';
import {
  PORT_FORWARD_APP,
  emptyForwardConfig,
  findForwardStatus,
  forwardApiError,
  forwardConfigQueryOptions,
  forwardEnvelopeError,
  forwardTarget,
  normalizeForwardStatus,
  normalizeForwardConfig,
  removeForward,
  runForwardAction,
  saveForwardConfig,
  setForwardEnabled,
  upsertForward,
  type ForwardConfig,
  type ForwardError,
  type ForwardRule,
  type ForwardStatus,
} from '../../data/forwards';
import { toErrorText } from '../../i18n/errors';
import { action, actionLabel, type ActionRef } from '../../registry/actions';
import { ConfirmAction } from '../../patterns';
import {
  Banner,
  Button,
  Card,
  CodeBlock,
  InlineError,
  Row,
  Stack,
  Table,
  usePreservedValue,
  useToast,
  type ColumnDef,
  type Tone,
} from '../../ui';
import { zh, fmt } from '../../i18n/zh';
import { useHubChannelsContext, useNodeAppsSummary } from '../../app/HubChannelsProvider';
import { installTaskText } from '../installTaskText';
import { listAvailableOpenPorts } from '../../data/openPorts';
import { CADDY_SITE_APP, caddyConfigQueryOptions } from '../../data/sites';
import {
  ForwardDrawer,
  buildForward,
  createForwardForm,
  editForwardForm,
  forwardStatusBadge,
  validateForward,
  type ForwardErrors,
  type ForwardFormState,
  type ForwardRow,
} from './forwardDrawer';

type ApplyConfirm = { kind: 'forward'; config: ForwardConfig; name: string } | { kind: 'page' };

function parseIpv4(ip: string): number | null {
  const parts = ip.trim().split('.');
  if (parts.length !== 4) return null;
  let value = 0;
  for (const part of parts) {
    if (!/^\d{1,3}$/.test(part)) return null;
    const octet = Number(part);
    if (octet < 0 || octet > 255) return null;
    value = ((value << 8) | octet) >>> 0;
  }
  return value;
}

/**
 * 判断转发目标是否落在当前节点 WireGuard 网段内但没有对应的已配置 Peer（孤儿目标）。
 * 跳过 Hub 自身接口 IP、合法已接入 Peer 及网段外目标。
 */
export function isOrphanPeerTarget(
  targetHost: string,
  peers: readonly { host: string }[],
  wgSubnet?: string,
): boolean {
  if (!wgSubnet) return false;
  const [hubIpRaw, prefixRaw] = wgSubnet.trim().split('/');
  if (!hubIpRaw || prefixRaw === undefined || !/^\d{1,2}$/.test(prefixRaw)) return false;
  const prefix = Number(prefixRaw);
  if (prefix < 0 || prefix > 32) return false;
  const hubIpInt = parseIpv4(hubIpRaw);
  const targetInt = parseIpv4(targetHost);
  if (hubIpInt === null || targetInt === null) return false;
  if (targetHost.trim() === hubIpRaw.trim()) return false;
  const mask = prefix === 0 ? 0 : (~0 << (32 - prefix)) >>> 0;
  if (((targetInt & mask) >>> 0) !== ((hubIpInt & mask) >>> 0)) return false;
  return !peers.some((peer) => peer.host.trim() === targetHost.trim());
}

/**
 * 内网穿透页的「端口转发」卡（ui-redesign §2.4）：
 * 原 /hubs/:id/forwards 整页（apps/forward/page.tsx）原样收敛为页内卡。
 * 抽屉状态为组件内部状态，不进 URL；peerDrawerActive 为真时让位给 Peer 抽屉。
 */
export function ForwardsCard({
  hubId,
  hubName,
  peers,
  wgSubnet,
  peerDrawerActive,
  onOpen,
}: {
  hubId: string;
  hubName: string;
  /** 当前节点的 Peer 列表，供「目标来源」下拉选择 */
  peers: { name: string; host: string }[];
  /** 当前节点 WireGuard 接口地址/CIDR（如 10.99.0.1/24），用于识别孤儿转发目标 */
  wgSubnet?: string;
  /** Peer 抽屉打开时关闭转发抽屉，保证全页同一时刻只有一个抽屉 */
  peerDrawerActive: boolean;
  /** 打开转发抽屉前回调（页面侧关闭 Peer 抽屉） */
  onOpen: () => void;
}) {
  const queryClient = useQueryClient();
  const toast = useToast();

  const { channels, stateQuery } = useHubChannelsContext();
  const { appsQuery, appConfigs, hasAppsError, presenceOf } = useNodeAppsSummary();
  const hubQuery = useQuery({ ...hubQueryOptions(hubId), enabled: false });
  // 未配置 port-forward 时不预取配置（避免每次打开内网穿透页产生 404 噪音）；
  // 已配置或应用清单读取失败时才按需拉取。
  const forwardConfigured = appConfigs.some((item) => item.app === PORT_FORWARD_APP);
  const caddyConfigured = appConfigs.some((item) => item.app === CADDY_SITE_APP);
  const configQuery = useQuery({
    ...forwardConfigQueryOptions(hubId),
    enabled: hasAppsError ? true : Boolean(forwardConfigured),
  });
  const caddyQuery = useQuery({
    ...caddyConfigQueryOptions(hubId),
    enabled: hasAppsError ? true : Boolean(caddyConfigured),
  });
  const liveState = stateQuery.data?.state as
    | {
        adapters?: { name: string; status?: Record<string, unknown> }[];
      }
    | undefined;
  const hubWgIp = wgSubnet ? wgSubnet.split('/')[0]?.trim() || undefined : undefined;
  const caddySites = (caddyQuery.data?.config.sites ?? [])
    .filter((site) => site.enabled && Number.isInteger(site.listenPort) && site.listenPort > 0)
    .map((site) => ({
      name: site.name,
      domain: site.domain || site.domains[0] || '',
      listenPort: site.listenPort,
    }));
  const runtime = liveState
    ? { reachable: true, error: null, status: normalizeForwardStatus(liveState.adapters ?? []) }
    : null;
  const status = runtime?.status ?? null;

  const configState = configQuery.data;
  const config = configState?.config ?? emptyForwardConfig();
  const nodeOffline = !channels.canApply;
  const writeDisabledReason = nodeOffline ? zh.forwards.offlineWriteReason : undefined;
  const { adapterMissing, adaptersLoadError } = presenceOf(PORT_FORWARD_APP);
  const unapplied =
    configState !== undefined &&
    configState.rev !== null &&
    configState.appliedRev !== configState.rev;

  const rows: ForwardRow[] = config.forwards.map((forward) => ({
    forward,
    status: findForwardStatus(status, forward),
  }));
  const orphanForwards = config.forwards.filter((rule) =>
    isOrphanPeerTarget(rule.targetHost, peers, wgSubnet),
  );
  const enabledOrphanForwards = orphanForwards.filter((rule) => rule.enabled);

  const [form, setForm] = useState<ForwardFormState | null>(null);
  const activeForm = usePreservedValue(form);
  const [errors, setErrors] = useState<ForwardErrors>({});
  const [saveError, setSaveError] = useState<ForwardError | null>(null);
  const [saving, setSaving] = useState(false);
  const [pageError, setPageError] = useState<string | null>(null);
  const [togglingForwards, setTogglingForwards] = useState<Set<string>>(() => new Set());
  const [applyError, setApplyError] = useState<ForwardError | null>(null);
  const [confirmDelete, setConfirmDelete] = useState<ForwardRule | null>(null);
  const [confirmDeleteOrphans, setConfirmDeleteOrphans] = useState(false);
  const [orphanBusy, setOrphanBusy] = useState(false);
  const [applyConfirm, setApplyConfirm] = useState<ApplyConfirm | null>(null);
  // socat 缺失时的安装任务回执（提交后自动轮询并在完成后解锁添加入口，仍保留手动刷新）
  const [socatTask, setSocatTask] = useState<{ hubId: string; response: TaskResponse } | null>(null);
  const [socatBusy, setSocatBusy] = useState(false);
  const handledSocatTasksRef = useRef<Set<string>>(new Set());

  // 切换节点时清空上一节点的 socat 安装任务（#226）
  useEffect(() => {
    setSocatTask((prev) => (prev && prev.hubId === hubId ? prev : null));
  }, [hubId]);

  const socatMissing = status?.socatAvailable === false;
  const forwardBlockedReason =
    writeDisabledReason ??
    (adapterMissing
      ? zh.forwards.adapterMissingDesc
      : socatMissing
        ? zh.forwards.socatMissingActionReason
        : undefined);
  const hideEmptyForwards = rows.length === 0 && (socatMissing || adapterMissing);

  // Peer 抽屉打开时让位（全页唯一抽屉）
  useEffect(() => {
    if (peerDrawerActive) {
      setForm(null);
      setSaveError(null);
    }
  }, [peerDrawerActive]);

  const installSocat = async () => {
    setPageError(null);
    setSocatBusy(true);
    try {
      const envelope = await runForwardAction(hubId, 'install');
      if (envelope.taskId) {
        setSocatTask({ hubId, response: await fetchTask(hubId, envelope.taskId) });
      } else {
        await refreshHubRuntime(queryClient, hubId, { force: true, apps: [PORT_FORWARD_APP] });
      }
      toast.show({ message: zh.forwards.installSocatSubmitted });
    } catch (error) {
      setPageError(`${zh.forwards.installSocatFailed}：${forwardApiError(error, zh.forwards.installSocatFailed).message}`);
    } finally {
      setSocatBusy(false);
    }
  };

  const refreshSocat = async () => {
    if (!socatTask || socatTask.hubId !== hubId) return;
    setSocatBusy(true);
    try {
      const task = await fetchTask(hubId, socatTask.response.task.id);
      setSocatTask({ hubId, response: task });
    } catch (error) {
      setPageError(`${zh.forwards.installSocatFailed}：${forwardApiError(error, zh.forwards.installSocatFailed).message}`);
    } finally {
      setSocatBusy(false);
    }
  };

  const activeSocatHubId = socatTask?.hubId ?? null;
  const activeSocatTaskId = socatTask?.response.task.id ?? null;
  const activeSocatTaskState = socatTask?.response.task.state ?? null;

  useEffect(() => {
    if (
      !activeSocatTaskId ||
      activeSocatHubId !== hubId ||
      (activeSocatTaskState !== 'pending' && activeSocatTaskState !== 'running')
    ) {
      return;
    }
    const controller = new AbortController();
    const targetHubId = activeSocatHubId;
    void (async () => {
      try {
        const res = await pollNodeTask(targetHubId, activeSocatTaskId, {
          initialDelayMs: 1_500,
          pollIntervalMs: 1_500,
          timeoutMs: 10 * 60_000,
          backoffMode: 'transient-error',
          signal: controller.signal,
          onUpdate: (next) => {
            setSocatTask((prev) =>
              prev && prev.hubId === targetHubId && prev.response.task.id === activeSocatTaskId
                ? { hubId: targetHubId, response: next }
                : prev,
            );
          },
        });
        if (res.timedOut) {
          setSocatTask(null);
          setPageError(zh.forwards.installSocatFailed);
        }
      } catch (error) {
        if (error instanceof Error && error.name === 'AbortError') return;
        setSocatTask(null);
        setPageError(
          `${zh.forwards.installSocatFailed}：${forwardApiError(error, zh.forwards.installSocatFailed).message}`,
        );
      }
    })();
    return () => {
      controller.abort();
    };
  }, [hubId, activeSocatHubId, activeSocatTaskId, activeSocatTaskState]);

  useEffect(() => {
    if (!activeSocatTaskId || activeSocatHubId !== hubId) return;
    if (activeSocatTaskState !== 'done' && activeSocatTaskState !== 'error') return;
    if (handledSocatTasksRef.current.has(activeSocatTaskId)) return;
    handledSocatTasksRef.current.add(activeSocatTaskId);

    if (activeSocatTaskState === 'error') {
      const msg = socatTask?.response.task.error?.message ?? zh.forwards.installSocatFailed;
      setSocatTask(null);
      setPageError(`${zh.forwards.installSocatFailed}：${msg}`);
      return;
    }

    void (async () => {
      setSocatTask(null);
      await refreshHubRuntime(queryClient, hubId, { force: true, apps: [PORT_FORWARD_APP] });
      toast.show({ message: zh.forwards.installSocatDoneToast });
    })();
  }, [activeSocatTaskId, activeSocatTaskState, hubId, queryClient, socatTask, toast]);

  const openCreate = () => {
    onOpen();
    const usedTcp = [
      22,
      80,
      443,
      8880,
      ...config.forwards.filter((item) => item.protocol === 'tcp').map((item) => item.listenPort),
      ...(stateQuery.data?.state?.ports ?? [])
        .filter((p) => p.proto.toLowerCase().startsWith('tcp'))
        .map((p) => p.port),
    ];
    const defaultPort =
      listAvailableOpenPorts({
        openPorts: hubQuery.data?.openPorts,
        proto: 'tcp',
        usedPorts: usedTcp,
        limit: 1,
      })[0] ?? null;
    setForm(createForwardForm(defaultPort));
    setErrors({});
    setSaveError(null);
  };

  const openEdit = (forward: ForwardRule) => {
    onOpen();
    setForm(editForwardForm(forward));
    setErrors({});
    setSaveError(null);
  };

  const closeDrawer = () => {
    setForm(null);
    setSaveError(null);
  };

  const invalidateConfig = async () => {
    await Promise.all([
      queryClient.invalidateQueries({ queryKey: ['hubs', hubId, 'apps'] }),
      queryClient.invalidateQueries({ queryKey: ['hubs', hubId, 'apps', PORT_FORWARD_APP] }),
    ]);
  };

  const invalidateState = async () => {
    await refreshHubRuntime(queryClient, hubId, { force: true, apps: [PORT_FORWARD_APP] });
  };

  const applyConfig = async (nextConfig?: ForwardConfig) => {
    let failure: ForwardError | null = null;
    try {
      if (nextConfig) {
        const saved = await saveForwardConfig(hubId, nextConfig);
        writeBackAppConfig(queryClient, hubId, saved);
      }
      // #233 O9：port-forward apply 经 Agent 内核在落盘前执行 render + validate，去掉冗余前置 plan（省 1 次 Worker+Agent 往返）
      const apply = await runForwardAction(hubId, 'apply');
      const applyFailure = forwardEnvelopeError(apply, zh.forwards.applyFailed);
      if (applyFailure) {
        failure = applyFailure;
        throw new Error(applyFailure.message);
      }
      // 回显主机 iptables 自动放行结果（“已自动放行 …”，批次 S）。
      hostFwMessages(apply).forEach((message) => toast.show({ message }));
      setApplyError(null);
      markAppConfigApplied(queryClient, hubId, PORT_FORWARD_APP);
      void invalidateState();
    } catch (error) {
      const next = failure ?? forwardApiError(error, zh.forwards.applyFailed);
      setApplyError(next);
      throw new Error(next.message);
    }
  };

  const save = async (apply: boolean) => {
    if (!form) return;
    const nextErrors = validateForward(form, config);
    setErrors(nextErrors);
    if (Object.keys(nextErrors).length > 0) return;
    setSaving(true);
    setSaveError(null);
    try {
      const forward = buildForward(form);
      const nextConfig = upsertForward(config, forward, form.originalName);
      if (apply) {
        // 先落草稿，再关闭抽屉走页面级确认；取消确认时至少保留已保存的改动。
        const saved = await saveForwardConfig(hubId, nextConfig);
        writeBackAppConfig(queryClient, hubId, saved);
        setApplyError(null);
        const pending = { kind: 'forward' as const, config: nextConfig, name: forward.name };
        closeDrawer();
        setApplyConfirm(pending);
        setSaving(false);
        return;
      }
      const saved = await saveForwardConfig(hubId, nextConfig);
      writeBackAppConfig(queryClient, hubId, saved);
      setApplyError(null);
      toast.show({ message: zh.forwards.savedToast });
      closeDrawer();
    } catch (error) {
      setSaveError(forwardApiError(error, zh.forwards.createFailed));
    } finally {
      setSaving(false);
    }
  };

  const toggle = async (forward: ForwardRule) => {
    if (nodeOffline || togglingForwards.size > 0) return;
    setPageError(null);
    setTogglingForwards((prev) => {
      const next = new Set(prev);
      next.add(forward.name);
      return next;
    });
    const appKey = ['hubs', hubId, 'apps', PORT_FORWARD_APP] as const;
    await queryClient.cancelQueries({ queryKey: appKey });
    const prevApp = queryClient.getQueryData<AppConfig | null>(appKey);
    const prevEnabled = forward.enabled;
    const nextEnabled = !prevEnabled;
    const baseConfig = prevApp?.config ? normalizeForwardConfig(prevApp.config) : config;
    const nextConfig = setForwardEnabled(baseConfig, forward.name, nextEnabled);
    if (prevApp) {
      const nextRev = prevApp.rev + 1;
      queryClient.setQueryData<AppConfig>(appKey, {
        ...prevApp,
        config: nextConfig as unknown as Record<string, unknown>,
        rev: nextRev,
        appliedRev: nextRev,
        lastApplyError: null,
      });
    }
    let d1Saved = false;
    try {
      const saved = await saveForwardConfig(
        hubId,
        nextConfig,
        prevApp ? { baseRev: prevApp.rev } : undefined,
      );
      writeBackAppConfig(queryClient, hubId, saved);
      d1Saved = true;
      await applyConfig();
      toast.show({
        message: fmt(prevEnabled ? zh.forwards.disabledToast : zh.forwards.enabledToast, {
          name: forward.name,
        }),
      });
    } catch (error) {
      const latestApp = queryClient.getQueryData<AppConfig | null>(appKey);
      const latestConfig = latestApp?.config ? normalizeForwardConfig(latestApp.config) : baseConfig;
      const revertedConfig = setForwardEnabled(latestConfig, forward.name, prevEnabled);
      if (d1Saved) {
        try {
          const rolledBack = await saveForwardConfig(
            hubId,
            revertedConfig,
            latestApp ? { baseRev: latestApp.rev } : undefined,
          );
          writeBackAppConfig(queryClient, hubId, rolledBack);
        } catch {
          queryClient.setQueryData<AppConfig | null | undefined>(appKey, (old) =>
            old ? { ...old, config: revertedConfig as unknown as Record<string, unknown> } : prevApp,
          );
        }
      } else {
        queryClient.setQueryData<AppConfig | null | undefined>(appKey, (old) =>
          old
            ? {
                ...old,
                config: revertedConfig as unknown as Record<string, unknown>,
                rev: prevApp?.rev ?? old.rev,
                appliedRev: prevApp?.appliedRev ?? old.appliedRev,
              }
            : prevApp,
        );
      }
      setPageError(forwardApiError(error, zh.forwards.applyFailed).message);
    } finally {
      setTogglingForwards((prev) => {
        if (!prev.has(forward.name)) return prev;
        const next = new Set(prev);
        next.delete(forward.name);
        return next;
      });
    }
  };

  const remove = async (forward: ForwardRule) => {
    try {
      const nextConfig = removeForward(config, forward.name);
      await applyConfig(nextConfig);
      setConfirmDelete(null);
      toast.show({ message: fmt(zh.forwards.deletedToast, { name: forward.name }) });
    } catch (error) {
      throw error instanceof Error ? error : new Error(zh.forwards.createFailed);
    }
  };

  const removeOrphanForwards = async () => {
    if (orphanForwards.length === 0) {
      setConfirmDeleteOrphans(false);
      return;
    }
    const dropSet = new Set(orphanForwards.map((rule) => rule.name));
    const count = orphanForwards.length;
    try {
      const nextConfig: ForwardConfig = {
        forwards: config.forwards.filter((rule) => !dropSet.has(rule.name)),
      };
      await applyConfig(nextConfig);
      setConfirmDeleteOrphans(false);
      toast.show({ message: fmt(zh.forwards.orphanDeletedToast, { count }) });
    } catch (error) {
      throw error instanceof Error ? error : new Error(zh.forwards.createFailed);
    }
  };

  const disableOrphanForwards = async () => {
    if (nodeOffline || orphanBusy || enabledOrphanForwards.length === 0) return;
    setPageError(null);
    setOrphanBusy(true);
    const disableSet = new Set(enabledOrphanForwards.map((rule) => rule.name));
    const count = enabledOrphanForwards.length;
    try {
      const nextConfig: ForwardConfig = {
        forwards: config.forwards.map((rule) =>
          disableSet.has(rule.name) ? { ...rule, enabled: false } : rule,
        ),
      };
      await applyConfig(nextConfig);
      toast.show({ message: fmt(zh.forwards.orphanDisabledToast, { count }) });
    } catch (error) {
      setPageError(forwardApiError(error, zh.forwards.applyFailed).message);
    } finally {
      setOrphanBusy(false);
    }
  };

  const columns: ColumnDef<ForwardRow>[] = [
    {
      key: 'name',
      type: 'name',
      width: '20%',
      header: zh.forwards.colName,
      value: (row) => row.forward.name,
      dot: (row) => forwardStatusBadge(row, unapplied, status).tone,
      dotPulse: (row) => togglingForwards.has(row.forward.name),
    },
    {
      key: 'listen',
      type: 'text',
      width: '160px',
      header: zh.forwards.colListen,
      value: (row) => `${row.forward.listenHost}:${row.forward.listenPort}`,
    },
    {
      key: 'target',
      type: 'mono',
      header: zh.forwards.colTarget,
      value: (row) => forwardTarget(row.forward),
    },
    {
      key: 'protocol',
      type: 'text',
      width: '84px',
      header: zh.forwards.colProtocol,
      value: (row) =>
        row.forward.protocol === 'udp' ? zh.forwards.protocolUdp : zh.forwards.protocolTcp,
    },
    {
      key: 'status',
      type: 'status',
      width: '128px',
      header: zh.forwards.colStatus,
      status: (row) => ({
        ...forwardStatusBadge(row, unapplied, status),
        pulse: togglingForwards.has(row.forward.name),
      }),
    },
    { key: 'actions', type: 'actions', header: '' },
  ];

  const rowActions = (): ActionRef[] => [
    action('forward.update'),
    action('forward.toggle'),
    action('forward.delete'),
  ];

  const rowActionDisabled = (ref: ActionRef): string | undefined => {
    if (ref.id === 'forward.toggle' || ref.id === 'forward.delete') {
      if (nodeOffline) return writeDisabledReason;
      if (togglingForwards.size > 0) return zh.common.saving;
    }
    return undefined;
  };

  const handleRowAction = (ref: ActionRef, row: ForwardRow) => {
    if (ref.id === 'forward.update') {
      openEdit(row.forward);
      return;
    }
    if (ref.id === 'forward.toggle') {
      void toggle(row.forward);
      return;
    }
    if (ref.id === 'forward.delete') {
      setConfirmDelete(row.forward);
    }
  };

  const showAdapterNotice = channels.presence === 'managed-online' && (adapterMissing || Boolean(adaptersLoadError));
  const hasNotices = Boolean(
    configQuery.error ||
      pageError ||
      showAdapterNotice ||
      status?.error ||
      status?.socatAvailable === false ||
      unapplied ||
      applyError ||
      orphanForwards.length > 0,
  );

  return (
    <Card
      title={zh.wireguard.forwardsCard}
      padded={false}
      action={
        hideEmptyForwards ? undefined : (
          <Button
            label={actionLabel(action('forward.create'))}
            size="sm"
            icon="plus"
            disabled={!channels.canApply || Boolean(forwardBlockedReason)}
            disabledReason={forwardBlockedReason ?? zh.channels.controlUnavailableDesc}
            onClick={openCreate}
          />
        )
      }
    >
      {hasNotices ? (
        <div className="ui-card-notices">
          {configQuery.error ? (
            <Banner
              tone="danger"
              title={zh.forwards.loadError}
              description={toErrorText(configQuery.error, zh.errors.loadHint)}
              action={
                <Button label={zh.common.retry} size="sm" onClick={() => void configQuery.refetch()} />
              }
            />
          ) : null}
          {pageError ? (
            <Banner
              tone="danger"
              title={zh.forwards.applyFailed}
              description={pageError}
              action={<Button label={zh.common.close} size="sm" onClick={() => setPageError(null)} />}
            />
          ) : null}
          {channels.presence === 'managed-online' && (adapterMissing || adaptersLoadError) ? (
            <Banner
              tone="warn"
              title={adapterMissing ? zh.forwards.adapterMissing : zh.hub.adaptersError}
              description={
                adapterMissing
                  ? zh.forwards.adapterMissingDesc
                  : (adaptersLoadError ?? undefined)
              }
              action={
                adaptersLoadError ? (
                  <Button
                    label={zh.common.retry}
                    size="sm"
                    loading={appsQuery.isFetching}
                    onClick={() =>
                      void forceRefetchHubApps(queryClient, hubId).catch(() => undefined)
                    }
                  />
                ) : undefined
              }
            />
          ) : null}
          {status?.error ? (
            <Banner tone="danger" title={zh.forwards.statusError} description={status.error} />
          ) : null}
          {status?.socatAvailable === false ? (
            <Banner
              tone="neutral"
              title={zh.forwards.socatMissing}
              description={
                socatTask
                  ? installTaskText(socatTask.response, zh.forwards.installSocatTaskState)
                  : zh.forwards.socatMissingDesc
              }
              action={
                socatTask ? (
                  <Button
                    label={zh.forwards.installSocatRefresh}
                    size="sm"
                    loading={socatBusy}
                    onClick={() => void refreshSocat()}
                  />
                ) : (
                  <Button
                    label={zh.forwards.installSocat}
                    size="sm"
                    loading={socatBusy}
                    disabled={nodeOffline}
                    disabledReason={writeDisabledReason}
                    onClick={() => void installSocat()}
                  />
                )
              }
            />
          ) : null}
          {unapplied ? (
            <Banner
              tone="info"
              title={zh.forwards.unapplied}
              description={zh.forwards.unappliedDesc}
              action={
                <Button
                  label={actionLabel(action('app.apply'))}
                  size="sm"
                  disabled={nodeOffline || !channels.canApply || Boolean(forwardBlockedReason)}
                  disabledReason={forwardBlockedReason ?? zh.channels.controlUnavailableDesc}
                  onClick={() => setApplyConfirm({ kind: 'page' })}
                />
              }
            />
          ) : null}
          {applyError ? (
            <Stack gap={2}>
              <InlineError message={applyError.message} />
              {applyError.details ? (
                <CodeBlock code={applyError.details} label={zh.forwards.detailsTitle} />
              ) : null}
            </Stack>
          ) : null}
          {orphanForwards.length > 0 ? (
            <Banner
              tone="warn"
              title={fmt(zh.forwards.orphanPeerTitle, { count: String(orphanForwards.length) })}
              description={fmt(zh.forwards.orphanPeerDesc, {
                list: orphanForwards.map((rule) => `${rule.name} (${forwardTarget(rule)})`).join('、'),
              })}
              action={
                <Row gap={2}>
                  <Button
                    label={zh.forwards.orphanDeleteAction}
                    variant="danger"
                    size="sm"
                    disabled={nodeOffline || orphanBusy}
                    disabledReason={writeDisabledReason}
                    onClick={() => setConfirmDeleteOrphans(true)}
                  />
                  {enabledOrphanForwards.length > 0 ? (
                    <Button
                      label={zh.forwards.orphanDisableAction}
                      size="sm"
                      loading={orphanBusy}
                      disabled={nodeOffline}
                      disabledReason={writeDisabledReason}
                      onClick={() => void disableOrphanForwards()}
                    />
                  ) : null}
                </Row>
              }
            />
          ) : null}
        </div>
      ) : null}

      {!hideEmptyForwards ? (
        <Table
          rows={configQuery.isLoading ? undefined : rows}
          columns={columns}
          rowKey={(row) => row.forward.name}
          objectLabel={zh.wireguard.forwardsCard}
          empty={{
            icon: 'arrow',
            title: zh.forwards.emptyTitle,
            description: zh.forwards.emptyHint,
          }}
          rowActions={rowActions}
          rowActionDisabled={rowActionDisabled}
          onRowAction={handleRowAction}
          onRowOpen={(row) => openEdit(row.forward)}
        />
      ) : null}

      {activeForm ? (
        <ForwardDrawer
          key={`${activeForm.mode}:${activeForm.originalName ?? 'new'}`}
          open={Boolean(form)}
          form={activeForm}
          errors={errors}
          saveError={saveError}
          saving={saving}
          hubId={hubId}
          hubName={hubName}
          hubWgIp={hubWgIp}
          offlineReason={writeDisabledReason}
          peers={peers}
          openPorts={hubQuery.data?.openPorts}
          caddySites={caddySites}
          usedPorts={(() => {
            const editingRule =
              activeForm.mode === 'edit'
                ? config.forwards.find((item) => item.name === activeForm.originalName) ?? null
                : null;
            return [
              ...config.forwards
                .filter(
                  (item) =>
                    item.name !== activeForm.originalName &&
                    item.protocol === activeForm.protocol,
                )
                .map((item) => item.listenPort),
              ...(stateQuery.data?.state?.ports ?? [])
                .filter(
                  (p) =>
                    p.proto.toLowerCase().startsWith(activeForm.protocol) &&
                    !(
                      editingRule &&
                      editingRule.protocol === activeForm.protocol &&
                      p.port === editingRule.listenPort
                    ),
                )
                .map((p) => p.port),
            ];
          })()}
          onChange={(patch) => setForm((prev) => (prev ? { ...prev, ...patch } : prev))}
          onClose={closeDrawer}
          onSave={(apply) => void save(apply)}
        />
      ) : null}

      {applyConfirm ? (
        <ConfirmAction
          open
          action={action('app.apply')}
          title={zh.forwards.applyConfirmTitle}
          body={zh.forwards.applyConfirmBody}
          confirmLabel={actionLabel(action('app.apply'))}
          onCancel={() => setApplyConfirm(null)}
          onConfirm={async () => {
            try {
              if (applyConfirm.kind === 'forward') {
                await applyConfig(applyConfirm.config);
                closeDrawer();
              } else {
                await applyConfig();
              }
              setApplyConfirm(null);
              toast.show({ message: zh.forwards.appliedToast });
            } catch {
              setApplyConfirm(null);
            }
          }}
        />
      ) : null}

      {confirmDeleteOrphans ? (
        <ConfirmAction
          open
          action={action('forward.delete')}
          title={fmt(zh.forwards.orphanDeleteTitle, { count: orphanForwards.length })}
          body={fmt(zh.forwards.orphanDeleteBody, {
            list: orphanForwards.map((rule) => `${rule.name} (${forwardTarget(rule)})`).join('、'),
          })}
          confirmLabel={zh.forwards.orphanDeleteConfirm}
          onCancel={() => setConfirmDeleteOrphans(false)}
          onConfirm={removeOrphanForwards}
        />
      ) : null}

      {confirmDelete ? (
        <ConfirmAction
          open
          action={action('forward.delete')}
          title={fmt(zh.forwards.deleteTitle, { name: confirmDelete.name })}
          body={zh.forwards.deleteBody}
          confirmLabel={zh.forwards.deleteConfirm}
          targetName={confirmDelete.name}
          onCancel={() => setConfirmDelete(null)}
          onConfirm={() => remove(confirmDelete)}
        />
      ) : null}
    </Card>
  );
}