/**
 * 已装应用详情抽屉（V4）：概要、单元启停重启、按需日志、升级、卸载（含强制跳过 hook）。
 *
 * 约定：
 * - 所有确认采用抽屉内行内确认（不叠 Dialog）；卸载为 L3（输入应用标识解锁），关联站点默认保留；
 * - 升级/卸载任务最长等 {@link TASK_WAIT_MS}；超时不判失败，提示「仍在进行」并可继续等待，
 *   关闭抽屉后重新打开会接回进行中的任务。
 * - 前端不传 `instance` 字段；
 * - 旧版 recipe（`source !== 'manifest'`）只读展示。
 */
import { useEffect, useRef, useState } from 'react';
import { useQuery, useQueryClient } from '@tanstack/react-query';
import type { AgentState, TaskResponse } from '@khc/contracts';
import { compareSemver } from '../../data/agent';
import {
  fetchTask,
  friendlyAgentError,
  isTransientTaskPollError,
  runAppAction,
  taskPollBackoffMs,
} from '../../data/apps';
import {
  appStatus,
  effectiveSchema,
  installedTime,
  nodeAppCapabilities,
  normalizeResultCards,
  uninstallActionForSchema,
  unitStatusView,
  validateManifestValues,
  type AppCatalogStatusState,
  type AppView,
  type InstalledApp,
  type ResultCardView,
} from '../../data/manifestApps';
import type { CaddySite } from '../../data/sites';
import { siteAccessUrl } from '../caddy/siteForm';
import { refreshHubRuntime } from '../../data/queries';
import { fmt, zh } from '../../i18n/zh';
import { ApiError } from '../../data/client';
import {
  Badge,
  Banner,
  Button,
  Card,
  Checkbox,
  Drawer,
  Field,
  KeyValue,
  Link,
  LogViewer,
  Row,
  Select,
  Skeleton,
  Stack,
  TextInput,
  useToast,
  type KeyValueItem,
} from '../../ui';
import { paths } from '../../registry/routes';
import { ManifestErrorAlert } from './ManifestErrorAlert';
import { ResultCardsView } from './ResultCardsView';
import { UpgradeParamsForm, type UpgradeValues } from './UpgradeParamsForm';

/** 升级/卸载任务的等待上限：与安装向导（920 秒）对齐，清单脚本最长可跑 900 秒。 */
export const TASK_WAIT_MS = 920_000;

type LifecycleKind = 'upgrade' | 'uninstall';

interface PendingLifecycleTask {
  kind: LifecycleKind;
  taskId: string;
  skipHooks?: boolean;
  deleteSite?: boolean;
}

/**
 * 进行中的升级/卸载任务（按 节点:清单:实例）。模块级保存，抽屉关闭再打开时可接回进度，
 * 避免主人以为没在跑而重复点击（ui-audit A-03）。
 */
const runningLifecycleTasks = new Map<string, PendingLifecycleTask>();

/** 仅供测试：清空进行中任务表。 */
export function __resetRunningLifecycleTasks(): void {
  runningLifecycleTasks.clear();
}

interface PollOutcome {
  task: TaskResponse;
  /** 等待上限到了任务仍在 pending/running：不是失败。 */
  timedOut: boolean;
}

type InlineConfirm =
  | { kind: 'stop'; unit: string }
  | { kind: 'upgrade' }
  | { kind: 'uninstall' }
  | { kind: 'force-uninstall' };

export interface InstalledAppDrawerProps {
  hubId: string;
  hubName: string;
  entry: InstalledApp;
  view?: AppView;
  state?: AgentState | null;
  catalogState?: Pick<AppCatalogStatusState, 'stale' | 'pending'>;
  offlineReason?: string;
  pollIntervalMs?: number;
  /** 升级/卸载任务等待上限，默认 {@link TASK_WAIT_MS}（测试可调小）。 */
  taskWaitMs?: number;
  linkedSite?: CaddySite | null;
  onEditSite?: (site: CaddySite) => void;
  onDeleteLinkedSite?: (site: CaddySite) => Promise<void>;
  onPublish?: (entry: InstalledApp) => void;
  onClose: () => void;
}

export function InstalledAppDrawer({
  hubId,
  hubName,
  entry,
  view,
  state,
  catalogState,
  offlineReason,
  pollIntervalMs = 800,
  taskWaitMs = TASK_WAIT_MS,
  linkedSite,
  onEditSite,
  onDeleteLinkedSite,
  onPublish,
  onClose,
}: InstalledAppDrawerProps) {
  const toast = useToast();
  const queryClient = useQueryClient();

  const [confirm, setConfirm] = useState<InlineConfirm | null>(null);
  const [busy, setBusy] = useState(false);
  const [unitBusy, setUnitBusy] = useState<string | null>(null);
  const [lingerDisabled, setLingerDisabled] = useState(false);
  const [actionError, setActionError] = useState<unknown>(null);
  const [failedAction, setFailedAction] = useState<'upgrade' | 'uninstall' | null>(null);
  const [task, setTask] = useState<TaskResponse | null>(null);

  // 升级时可选修改的参数：只保存用户改动过的键（含 secret 值，仅存于本组件状态）。
  const [upgradeParamsOpen, setUpgradeParamsOpen] = useState(false);
  const [upgradeValues, setUpgradeValues] = useState<UpgradeValues>({});
  const [upgradeErrors, setUpgradeErrors] = useState<Record<string, string>>({});
  const [upgradeNeedsFill, setUpgradeNeedsFill] = useState(false);

  const [logsOpen, setLogsOpen] = useState(false);
  const [selectedUnit, setSelectedUnit] = useState(() => entry.units[0]?.name ?? '');
  const [accessCards, setAccessCards] = useState<ResultCardView[] | null>(null);
  const [accessLoading, setAccessLoading] = useState(false);
  const [accessError, setAccessError] = useState<unknown>(null);
  const [alsoDeleteSite, setAlsoDeleteSite] = useState(false);
  const [uninstallTyped, setUninstallTyped] = useState('');
  const taskKey = `${hubId}:${entry.manifestId}:${entry.instance}`;
  const [stillRunning, setStillRunning] = useState<PendingLifecycleTask | null>(null);

  const mountedRef = useRef(true);
  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
    };
  }, []);

  useEffect(() => {
    setAccessCards(null);
    setAccessError(null);
    setAlsoDeleteSite(false);
    setUninstallTyped('');
  }, [entry.manifestId, entry.instance]);

  useEffect(() => {
    setSelectedUnit((prev) =>
      entry.units.some((u) => u.name === prev) ? prev : (entry.units[0]?.name ?? ''),
    );
  }, [entry.units]);

  const logsQuery = useQuery({
    queryKey: ['hubs', hubId, 'manifestLogs', entry.manifestId, entry.instance, selectedUnit],
    enabled: logsOpen && Boolean(selectedUnit) && !offlineReason && entry.source === 'manifest',
    staleTime: 0,
    retry: false,
    queryFn: async () => {
      const env = await runAppAction(hubId, 'app-catalog', 'manifest_logs', {
        manifestId: entry.manifestId,
        unit: selectedUnit,
        lines: 200,
      });
      if (!env.ok) {
        throw new Error(friendlyAgentError(env.error?.message) ?? '读取日志失败');
      }
      const record = env as unknown as {
        logs?: unknown;
        truncated?: unknown;
        mayContainSecrets?: unknown;
      };
      return {
        logs: typeof record.logs === 'string' ? record.logs : '',
        truncated: Boolean(record.truncated),
        mayContainSecrets: Boolean(record.mayContainSecrets ?? true),
      };
    },
  });

  const displayName =
    (!view?.invalid && view?.def.name ? view.def.name : entry.manifestId) +
    (entry.instance && entry.instance !== entry.manifestId ? ` (${entry.instance})` : '');
  const status = appStatus(entry, catalogState);
  const isManifest = entry.source === 'manifest';
  const schema = effectiveSchema(view, entry);
  const isV2 = isManifest && schema === 2;
  const upgradeable = Boolean(
    view &&
      !view.invalid &&
      isV2 &&
      (!state || nodeAppCapabilities(state)?.features.includes('upgrade')),
  );
  const hasPreUpgradeHook = Boolean(view && !view.invalid && view.def.hooks?.preUpgrade);
  const actionDisabled =
    Boolean(offlineReason) || busy || unitBusy !== null || stillRunning !== null;
  /** L3 卸载需要输入的标识：非默认实例输入实例名，否则输入清单 id。 */
  const uninstallConfirmName =
    entry.instance && entry.instance !== entry.manifestId ? entry.instance : entry.manifestId;
  const agentVersion = state?.agent?.version;
  // 0.8.1 起 Agent 才保存安装参数值；版本无法解析时不提示。
  const agentForgetsInstallValues = Boolean(
    agentVersion && compareSemver('0.8.1', agentVersion) > 0,
  );

  const pollTask = async (taskId: string): Promise<PollOutcome> => {
    const maxPolls = Math.ceil(taskWaitMs / Math.max(pollIntervalMs, 5));
    let current: TaskResponse | null = null;
    let consecutivePollErrors = 0;
    let lastError: unknown = null;

    for (let attempt = 0; attempt <= maxPolls; attempt += 1) {
      if (attempt > 0) {
        const delay = taskPollBackoffMs(pollIntervalMs, consecutivePollErrors);
        await new Promise((resolve) => setTimeout(resolve, delay));
        if (!mountedRef.current) {
          if (current) return { task: current, timedOut: false };
          throw lastError instanceof Error ? lastError : new Error('任务查询已取消');
        }
      }

      try {
        const next = await fetchTask(hubId, taskId);
        if (!mountedRef.current) return { task: next, timedOut: false };
        consecutivePollErrors = 0;
        lastError = null;
        current = next;
        setTask(next);
        if (current.task.state !== 'pending' && current.task.state !== 'running') {
          return { task: current, timedOut: false };
        }
      } catch (pollErr) {
        if (!mountedRef.current) {
          if (current) return { task: current, timedOut: false };
          throw pollErr;
        }
        if (!isTransientTaskPollError(pollErr)) {
          throw pollErr;
        }
        consecutivePollErrors += 1;
        lastError = pollErr;
      }
    }

    if (current && (current.task.state === 'pending' || current.task.state === 'running')) {
      // 等待上限到了任务仍在跑：交给调用方提示「仍在进行」，不要判失败。
      return { task: current, timedOut: true };
    }
    if (lastError !== null) {
      throw lastError;
    }
    return { task: current!, timedOut: false };
  };

  const controlUnit = async (unitName: string, op: 'start' | 'stop' | 'restart') => {
    setConfirm(null);
    setActionError(null);
    setUnitBusy(`${unitName}:${op}`);
    try {
      const env = await runAppAction(hubId, 'app-catalog', 'manifest_control', {
        manifestId: entry.manifestId,
        unit: unitName,
        op,
      });
      if (!mountedRef.current) return;
      if (!env.ok) {
        throw env.error ?? new Error('单元操作失败');
      }
      const record = env as unknown as { lingerDisabled?: unknown };
      if (record.lingerDisabled === true) {
        setLingerDisabled(true);
      }
      toast.show({
        message: `${unitName} 已${op === 'start' ? '启动' : op === 'stop' ? '停止' : '重启'}`,
      });
      await refreshHubRuntime(queryClient, hubId, { force: true });
    } catch (cause) {
      if (mountedRef.current) setActionError(cause);
    } finally {
      if (mountedRef.current) setUnitBusy(null);
    }
  };

  const errorField = (cause: unknown): string | undefined => {
    const details = (cause as { details?: unknown } | null)?.details;
    const field =
      details && typeof details === 'object' ? (details as { field?: unknown }).field : undefined;
    return typeof field === 'string' && field ? field : undefined;
  };

  const setUpgradeValue = (key: string, value: unknown | undefined) => {
    setUpgradeValues((prev) => {
      const next = { ...prev };
      if (value === undefined) delete next[key];
      else next[key] = value;
      return next;
    });
    setUpgradeErrors((prev) => {
      if (!(key in prev)) return prev;
      const next = { ...prev };
      delete next[key];
      return next;
    });
  };

  const resetUpgradeForm = () => {
    setUpgradeParamsOpen(false);
    setUpgradeValues({});
    setUpgradeErrors({});
    setUpgradeNeedsFill(false);
  };

  const runUpgrade = async () => {
    // 只校验用户填了的键；缺失由 Agent 判定。
    if (view && !view.invalid) {
      const all = validateManifestValues(view.def, upgradeValues);
      const errs = Object.fromEntries(Object.entries(all).filter(([key]) => key in upgradeValues));
      if (Object.keys(errs).length > 0) {
        setUpgradeErrors(errs);
        setUpgradeParamsOpen(true);
        return;
      }
    }
    setConfirm(null);
    setBusy(true);
    setActionError(null);
    setFailedAction(null);
    setTask(null);
    setUpgradeErrors({});
    setUpgradeNeedsFill(false);
    try {
      const env = await runAppAction(hubId, 'app-catalog', 'manifest_upgrade', {
        manifestId: entry.manifestId,
        values: upgradeValues,
      });
      if (!mountedRef.current) return;
      if (!env.ok || !env.taskId) {
        throw env.error ?? new Error('升级失败');
      }
      await waitUpgrade({ kind: 'upgrade', taskId: env.taskId });
    } catch (cause) {
      handleUpgradeError(cause);
    } finally {
      if (mountedRef.current) setBusy(false);
    }
  };

  /** 轮询升级任务直到结束；超时转为「仍在进行」，失败抛出由调用方处理。 */
  const waitUpgrade = async (pending: PendingLifecycleTask) => {
    runningLifecycleTasks.set(taskKey, pending);
    setStillRunning(null);
    const outcome = await pollTask(pending.taskId);
    if (!mountedRef.current) return;
    if (outcome.timedOut) {
      setStillRunning(pending);
      return;
    }
    runningLifecycleTasks.delete(taskKey);
    const finalTask = outcome.task;
    if (finalTask.task.state !== 'done') {
      throw finalTask.task.error ?? new Error(zh.catalog.upgradeTaskFailed);
    }
    toast.show({ message: `${displayName} 更新完成` });
    const freshCards = normalizeResultCards(
      schema,
      (finalTask.task.result as { cards?: unknown } | null | undefined)?.cards,
    );
    if (freshCards.length > 0) {
      setAccessCards(freshCards);
    }
    resetUpgradeForm();
    await refreshHubRuntime(queryClient, hubId, { force: true });
  };

  const handleUpgradeError = (cause: unknown) => {
    runningLifecycleTasks.delete(taskKey);
    if (!mountedRef.current) return;
    setActionError(cause);
    setFailedAction('upgrade');
    // 0.8.0 的「缺少参数」错误 code 是 internal_error：只认 details.field，不看 code 与文本。
    // 任务失败（Agent）与同步错误（Worker 的 param_invalid ApiError）走同一段定位逻辑。
    const field = errorField(cause);
    if (
      field !== undefined &&
      view &&
      !view.invalid &&
      view.def.params.some((param) => param.key === field)
    ) {
      const message =
        cause instanceof Error && cause.message
          ? cause.message
          : typeof (cause as { message?: unknown }).message === 'string'
            ? String((cause as { message: string }).message)
            : '该参数缺失，请补填';
      setUpgradeErrors({ [field]: message });
      setUpgradeParamsOpen(true);
      setUpgradeNeedsFill(true);
      setConfirm({ kind: 'upgrade' });
    }
  };

  const runUninstall = async (skipHooks: boolean) => {
    const deleteSite = alsoDeleteSite;
    setConfirm(null);
    setUninstallTyped('');
    setBusy(true);
    setActionError(null);
    setFailedAction(null);
    setTask(null);
    try {
      const actionName = uninstallActionForSchema(schema);
      const env = await runAppAction(hubId, 'app-catalog', actionName, {
        manifestId: entry.manifestId,
        values: {},
        ...(skipHooks ? { skipHooks: true } : {}),
      });
      if (!mountedRef.current) return;
      if (!env.ok || !env.taskId) {
        throw env.error ?? new Error(zh.catalog.uninstallFailed);
      }
      await waitUninstall({ kind: 'uninstall', taskId: env.taskId, skipHooks, deleteSite });
    } catch (cause) {
      handleUninstallError(cause, skipHooks);
    } finally {
      if (mountedRef.current) setBusy(false);
    }
  };

  const waitUninstall = async (pending: PendingLifecycleTask) => {
    runningLifecycleTasks.set(taskKey, pending);
    setStillRunning(null);
    const outcome = await pollTask(pending.taskId);
    if (!mountedRef.current) return;
    if (outcome.timedOut) {
      setStillRunning(pending);
      return;
    }
    runningLifecycleTasks.delete(taskKey);
    const finalTask = outcome.task;
    if (finalTask.task.state !== 'done') {
      throw finalTask.task.error ?? new Error(zh.catalog.uninstallFailed);
    }
    toast.show({ message: zh.catalog.uninstallSubmitted });
    let siteDeleteFailed = false;
    if (pending.deleteSite && linkedSite && onDeleteLinkedSite) {
      try {
        await onDeleteLinkedSite(linkedSite);
      } catch {
        siteDeleteFailed = true;
      }
    }
    await refreshHubRuntime(queryClient, hubId, { force: true });
    if (!mountedRef.current) return;
    if (siteDeleteFailed && linkedSite) {
      // 部分失败留在抽屉里，不随 Toast 消失（DS-05）
      setActionError(new Error(fmt(zh.catalog.uninstallSiteDeleteFailed, { name: linkedSite.name })));
      return;
    }
    onClose();
  };

  const handleUninstallError = (cause: unknown, skipHooks: boolean) => {
    runningLifecycleTasks.delete(taskKey);
    if (!mountedRef.current) return;
    setActionError(cause);
    setFailedAction('uninstall');
    if (
      !skipHooks &&
      schema === 2 &&
      cause instanceof ApiError &&
      (cause.code === 'hook_failed' || cause.code === 'hook_extract_failed')
    ) {
      setConfirm({ kind: 'force-uninstall' });
    }
  };

  /** 继续等待（超时后主人点击，或重新打开抽屉时自动接回进行中的任务）。 */
  const resumeWaiting = async (pending: PendingLifecycleTask) => {
    setBusy(true);
    setActionError(null);
    setFailedAction(null);
    try {
      if (pending.kind === 'upgrade') await waitUpgrade(pending);
      else await waitUninstall(pending);
    } catch (cause) {
      if (pending.kind === 'upgrade') handleUpgradeError(cause);
      else handleUninstallError(cause, pending.skipHooks ?? false);
    } finally {
      if (mountedRef.current) setBusy(false);
    }
  };

  // 重新打开抽屉：接回该应用进行中的升级/卸载任务。
  useEffect(() => {
    const pending = runningLifecycleTasks.get(taskKey);
    if (pending) void resumeWaiting(pending);
    // 只在打开（或切换到另一条应用）时接回一次。
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [taskKey]);

  const loadAccessCards = async () => {
    setAccessLoading(true);
    setAccessError(null);
    try {
      const env = await runAppAction(hubId, 'app-catalog', 'manifest_access', {
        manifestId: entry.manifestId,
      });
      if (!mountedRef.current) return;
      if (!env.ok) {
        throw env.error ?? new Error('读取访问凭据失败');
      }
      const cards = normalizeResultCards(
        schema,
        (env.result as { cards?: unknown } | null | undefined)?.cards,
      );
      setAccessCards(cards);
    } catch (cause) {
      if (mountedRef.current) setAccessError(cause);
    } finally {
      if (mountedRef.current) setAccessLoading(false);
    }
  };

  const summaryItems: KeyValueItem[] = [
    {
      key: '版本',
      value: entry.version,
      mono: true,
    },
    { key: '安装时间', value: installedTime(entry.installedAt) },
    ...(entry.upgradedAt ? [{ key: '升级时间', value: installedTime(entry.upgradedAt) }] : []),
    {
      key: '运行身份',
      value: entry.mode === 'root' ? 'root' : (entry.user ?? '新建用户'),
      mono: true,
    },
    ...(entry.lastHealth
      ? [
          {
            key: '最近健康检查',
            value: [
              entry.lastHealth.ok ? '通过' : '失败',
              entry.lastHealth.version ? `v${entry.lastHealth.version}` : '',
              entry.lastHealth.checkedAt ? installedTime(entry.lastHealth.checkedAt) : '',
            ]
              .filter(Boolean)
              .join(' · '),
          },
          ...(entry.lastHealth.error
            ? [{ key: '健康错误', value: entry.lastHealth.error }]
            : []),
        ]
      : []),
  ];

  const factItems: KeyValueItem[] = entry.facts
    ? Object.entries(entry.facts).map(([k, v]) => ({
        key: k,
        value: String(v),
        mono: true,
        copyValue: String(v),
      }))
    : [];

  const resultCards = normalizeResultCards(
    schema,
    (task?.task.result as { cards?: unknown } | null | undefined)?.cards,
  );

  return (
    <Drawer
      open
      title={displayName}
      context={`节点 ${hubName}`}
      dirty={busy || unitBusy !== null}
      onClose={onClose}
      footer={<Button label={zh.common.close} onClick={onClose} />}
    >
      <Stack gap={4}>
        <Row gap={2} align="center" wrap>
          <Badge dot tone={status.tone} label={status.label} />
          <Badge tone="neutral" label={isManifest ? `v${schema}` : '旧版目录'} />
        </Row>

        {offlineReason ? (
          <Banner tone="warn" title={zh.sites.offlineTitle} description={offlineReason} />
        ) : null}

        {!isManifest ? (
          <Banner
            tone="neutral"
            title="旧版目录应用（只读）"
            description="该条记录来自旧版目录，暂不提供生命周期操作。"
          />
        ) : null}

        {actionError ? (
          <ManifestErrorAlert
            error={actionError}
            hubId={hubId}
            manifestId={entry.manifestId}
            onNavigate={onClose}
          />
        ) : null}

        {actionError && failedAction === 'uninstall' && errorField(actionError) ? (
          <Banner
            tone="warn"
            title={`该应用清单的卸载步骤缺少参数 ${errorField(actionError)}`}
            description="到「设置 → 应用管理」为它设置默认值后重试。"
            action={
              <Link
                to={`${paths.settings}?tab=manifests&manifest=${encodeURIComponent(entry.manifestId)}`}
                label="去应用管理设置默认值"
              />
            }
          />
        ) : null}

        {stillRunning ? (
          <Banner
            tone="info"
            title={fmt(zh.catalog.taskStillRunningTitle, {
              action:
                stillRunning.kind === 'upgrade'
                  ? zh.catalog.taskActionUpgrade
                  : zh.catalog.taskActionUninstall,
            })}
            description={fmt(zh.catalog.taskStillRunningDesc, {
              minutes: Math.max(1, Math.round(taskWaitMs / 60_000)),
            })}
            action={
              <Button
                label={zh.catalog.taskContinueWaiting}
                size="sm"
                loading={busy}
                disabled={busy}
                onClick={() => void resumeWaiting(stillRunning)}
              />
            }
          />
        ) : null}

        {confirm?.kind === 'force-uninstall' ? (
          <Banner
            tone="warn"
            title="跳过控制面步骤强制卸载"
            description="控制面步骤调用失败；跳过后第三方资源需人工清理。"
            action={
              <Row gap={2}>
                <Button label={zh.common.cancel} size="sm" onClick={() => setConfirm(null)} />
                <Button
                  label="跳过控制面步骤强制卸载"
                  variant="danger"
                  size="sm"
                  disabled={actionDisabled}
                  onClick={() => void runUninstall(true)}
                />
              </Row>
            }
          />
        ) : null}

        <Card title="概要">
          <KeyValue items={summaryItems} />
        </Card>

        {linkedSite || onPublish ? (
          <Card title="对外发布">
            {linkedSite ? (
              <div className="ui-row-between">
                <Link
                  to={siteAccessUrl(linkedSite) || '#'}
                  label={siteAccessUrl(linkedSite) || linkedSite.domains.join(', ')}
                  external={Boolean(siteAccessUrl(linkedSite))}
                />
                {onEditSite ? (
                  <Button label="编辑发布设置" size="sm" onClick={() => onEditSite(linkedSite)} />
                ) : null}
              </div>
            ) : (
              <div className="ui-row-between">
                <span className="ui-text-caption">仅在本机运行，尚未配置域名或端口对外发布。</span>
                {onPublish ? (
                  <Button
                    label="对外发布"
                    size="sm"
                    variant="primary"
                    disabled={Boolean(offlineReason)}
                    disabledReason={offlineReason}
                    onClick={() => onPublish(entry)}
                  />
                ) : null}
              </div>
            )}
          </Card>
        ) : null}

        {isManifest ? (
          <Card
            title="访问凭据"
            action={
              <Button
                label={accessCards ? '刷新凭据' : '查看访问凭据'}
                size="sm"
                loading={accessLoading}
                disabled={actionDisabled}
                disabledReason={offlineReason}
                onClick={() => void loadAccessCards()}
              />
            }
          >
            <Stack gap={3}>
              {accessError ? (
                <ManifestErrorAlert
                  error={accessError}
                  hubId={hubId}
                  manifestId={entry.manifestId}
                />
              ) : accessCards === null ? (
                <p className="ui-text-caption">
                  按需从节点读取安装时保存的登录密钥与访问地址（不在常驻状态中广播）。
                </p>
              ) : accessCards.length === 0 ? (
                <p className="ui-text-caption">
                  暂无已保存的访问凭据；点击下方「更新 / 重装」后将自动保存。
                </p>
              ) : (
                <ResultCardsView bare cards={accessCards} title="访问凭据" />
              )}
            </Stack>
          </Card>
        ) : null}

        {factItems.length > 0 ? (
          <Card title="安装信息">
            <KeyValue items={factItems} />
          </Card>
        ) : null}

        {entry.endpoints.length > 0 ? (
          <Card title="端点">
            <Stack gap={2}>
              {entry.endpoints.map((ep) => (
                <div key={ep.id} className="ui-row-between">
                  <span>{ep.label ?? ep.id}</span>
                  <span className="ui-text-mono">
                    {ep.protocol.toUpperCase()} · {ep.bind === 'any' ? '0.0.0.0' : '127.0.0.1'}
                    {ep.port !== undefined ? `:${ep.port}` : ''}
                    {ep.paths && ep.paths.length > 0 ? ` (${ep.paths.join(', ')})` : ''}
                  </span>
                </div>
              ))}
            </Stack>
          </Card>
        ) : null}

        {isV2 && entry.units.length > 0 ? (
          <Card title="单元">
            <Stack gap={3}>
              {lingerDisabled ? (
                <Banner
                  tone="warn"
                  title="该用户未开启 linger，退出登录后服务会停"
                />
              ) : null}
              {entry.units.map((unit) => {
                const unitStatus = unitStatusView(unit);
                return (
                  <Stack key={unit.name} gap={2}>
                    <div className="ui-row-between">
                      <Row gap={2} align="center" wrap>
                        <span className="ui-text-mono">{unit.name}</span>
                        <Badge tone="neutral" label={unit.scope} />
                        <Badge tone={unitStatus.tone} label={unitStatus.label} />
                      </Row>
                      <Row gap={1} wrap>
                        <Button
                          label="启动"
                          size="sm"
                          loading={unitBusy === `${unit.name}:start`}
                          disabled={actionDisabled}
                          disabledReason={offlineReason}
                          onClick={() => void controlUnit(unit.name, 'start')}
                        />
                        <Button
                          label="停止"
                          size="sm"
                          loading={unitBusy === `${unit.name}:stop`}
                          disabled={actionDisabled}
                          disabledReason={offlineReason}
                          onClick={() => setConfirm({ kind: 'stop', unit: unit.name })}
                        />
                        <Button
                          label="重启"
                          size="sm"
                          loading={unitBusy === `${unit.name}:restart`}
                          disabled={actionDisabled}
                          disabledReason={offlineReason}
                          onClick={() => void controlUnit(unit.name, 'restart')}
                        />
                      </Row>
                    </div>
                    {confirm?.kind === 'stop' && confirm.unit === unit.name ? (
                      <Banner
                        tone="warn"
                        title={`确认停止 ${unit.name}？`}
                        description="停止后应用将无法响应请求，可随时重新启动。"
                        action={
                          <Row gap={2}>
                            <Button
                              label="确认停止"
                              variant="danger"
                              size="sm"
                              onClick={() => void controlUnit(unit.name, 'stop')}
                            />
                            <Button label="取消" size="sm" onClick={() => setConfirm(null)} />
                          </Row>
                        }
                      />
                    ) : null}
                  </Stack>
                );
              })}
            </Stack>
          </Card>
        ) : null}

        {isV2 && entry.units.length > 0 ? (
          <Card
            title="日志"
            action={
              <Button
                label={logsOpen ? '收起' : '查看日志'}
                size="sm"
                onClick={() => setLogsOpen((prev) => !prev)}
              />
            }
          >
            {logsOpen ? (
              <Stack gap={3}>
                <Banner tone="info" title="日志可能包含应用自己打印的敏感信息" />
                {entry.units.length > 1 ? (
                  <Row gap={2} align="center">
                    <div style={{ flex: 1, minWidth: 0 }}>
                      <Select
                        id="installed-app-log-unit"
                        value={selectedUnit}
                        options={entry.units.map((u) => ({ value: u.name, label: u.name }))}
                        onChange={setSelectedUnit}
                        ariaLabel="选择单元"
                      />
                    </div>
                    <Button
                      label="刷新"
                      size="sm"
                      disabled={Boolean(offlineReason) || logsQuery.isFetching}
                      onClick={() => void logsQuery.refetch()}
                    />
                  </Row>
                ) : (
                  <Row justify="end">
                    <Button
                      label="刷新"
                      size="sm"
                      disabled={Boolean(offlineReason) || logsQuery.isFetching}
                      onClick={() => void logsQuery.refetch()}
                    />
                  </Row>
                )}
                {logsQuery.isLoading ? (
                  <Skeleton height={80} />
                ) : logsQuery.error ? (
                  <ManifestErrorAlert error={logsQuery.error} hubId={hubId} />
                ) : (
                  <>
                    {logsQuery.data?.truncated ? (
                      <Banner tone="warn" title="日志已截断（仅展示末尾 ≤64KB）" />
                    ) : null}
                    <LogViewer
                      lines={(logsQuery.data?.logs ?? '')
                        .split('\n')
                        .filter((line, idx, arr) => line !== '' || idx < arr.length - 1)
                        .map((text) => ({ text }))}
                      title={selectedUnit}
                      autoscroll={false}
                    />
                  </>
                )}
              </Stack>
            ) : (
              <p className="ui-text-caption">点击「查看日志」按需拉取最近 200 行单元日志。</p>
            )}
          </Card>
        ) : null}

        {task ? (
          <Stack gap={2}>
            <LogViewer
              lines={(task.task.logs ?? []).map((text) => ({ text }))}
              title="任务日志"
            />
            <ResultCardsView cards={resultCards} title="执行结果" />
          </Stack>
        ) : null}

        {isManifest ? (
          <Card title="生命周期操作">
            <Stack gap={3}>
              <Row gap={2} wrap>
                {upgradeable && view ? (
                  <Button
                    label="更新 / 重装"
                    variant="primary"
                    size="sm"
                    disabled={actionDisabled}
                    disabledReason={offlineReason}
                    onClick={() => setConfirm({ kind: 'upgrade' })}
                  />
                ) : null}
                <Button
                  label={zh.catalog.uninstall}
                  variant="danger-text"
                  size="sm"
                  disabled={actionDisabled}
                  disabledReason={offlineReason}
                  onClick={() => {
                    setAlsoDeleteSite(false);
                    setUninstallTyped('');
                    setConfirm({ kind: 'uninstall' });
                  }}
                />
              </Row>

              {confirm?.kind === 'upgrade' && view ? (
                <Stack gap={3}>
                  <Banner
                    tone="info"
                    title={`确认更新 / 重装 ${displayName}？`}
                    description={
                      '将拉取最新版并重启服务（可选在下方修改参数）' +
                      (hasPreUpgradeHook ? '；将执行控制面步骤 preUpgrade' : '')
                    }
                  />
                  <Row gap={2}>
                    <Button
                      label={upgradeNeedsFill ? zh.catalog.upgradeRetryAfterFill : '确认更新'}
                      variant="primary"
                      size="sm"
                      onClick={() => void runUpgrade()}
                    />
                    <Button
                      label="取消"
                      size="sm"
                      onClick={() => {
                        resetUpgradeForm();
                        setConfirm(null);
                      }}
                    />
                  </Row>
                  {agentForgetsInstallValues ? (
                    <Banner
                      tone="warn"
                      title={zh.catalog.upgradeOldAgentTitle}
                      description={zh.catalog.upgradeOldAgentHint}
                    />
                  ) : null}
                  {!view.invalid ? (
                    <Stack gap={3}>
                      <Row gap={2}>
                        <Button
                          label={
                            upgradeParamsOpen
                              ? zh.catalog.upgradeParamsHide
                              : zh.catalog.upgradeParamsToggle
                          }
                          size="sm"
                          variant="ghost"
                          onClick={() => setUpgradeParamsOpen((prev) => !prev)}
                        />
                      </Row>
                      {upgradeParamsOpen ? (
                        <UpgradeParamsForm
                          def={view.def}
                          values={upgradeValues}
                          errors={upgradeErrors}
                          onChange={setUpgradeValue}
                        />
                      ) : null}
                    </Stack>
                  ) : null}
                </Stack>
              ) : null}

              {confirm?.kind === 'uninstall' ? (
                <Stack gap={3}>
                  <Banner
                    tone="warn"
                    title={fmt(zh.catalog.uninstallConfirmTitle, { name: displayName })}
                    description={zh.catalog.uninstallConfirmDesc}
                  />
                  {/* L3：输入应用标识才解锁（registry app.uninstall = L3；抽屉内不叠 Dialog，行内完成）。 */}
                  <Field
                    id="installed-app-uninstall-name"
                    label={fmt(zh.catalog.uninstallNameLabel, { name: uninstallConfirmName })}
                  >
                    <TextInput
                      id="installed-app-uninstall-name"
                      value={uninstallTyped}
                      mono
                      autoComplete="off"
                      onChange={setUninstallTyped}
                    />
                  </Field>
                  {linkedSite && onDeleteLinkedSite ? (
                    <Stack gap={1}>
                      <Checkbox
                        checked={alsoDeleteSite}
                        onChange={setAlsoDeleteSite}
                        label={zh.catalog.uninstallAlsoDeleteSite}
                      />
                      <p className="ui-text-caption">
                        {fmt(zh.catalog.uninstallAffectedSite, {
                          name: linkedSite.name,
                          domains: linkedSite.domains.join('、') || '—',
                        })}
                      </p>
                    </Stack>
                  ) : null}
                  <Row gap={2} justify="end">
                    <Button
                      label={zh.common.cancel}
                      size="sm"
                      onClick={() => {
                        setUninstallTyped('');
                        setConfirm(null);
                      }}
                    />
                    <Button
                      label={zh.catalog.uninstall}
                      variant="danger"
                      size="sm"
                      disabled={actionDisabled || uninstallTyped.trim() !== uninstallConfirmName}
                      disabledReason={fmt(zh.catalog.uninstallNameLabel, {
                        name: uninstallConfirmName,
                      })}
                      onClick={() => void runUninstall(false)}
                    />
                  </Row>
                </Stack>
              ) : null}
            </Stack>
          </Card>
        ) : null}
      </Stack>
    </Drawer>
  );
}
