import { useEffect, useRef, useState } from 'react';
import { useQuery, useQueryClient } from '@tanstack/react-query';
import { useNavigate } from '@tanstack/react-router';
import type { TaskResponse } from '@khc/contracts';
import { fetchTask, pollNodeTask } from '../../data/apps';
import { toErrorText } from '../../i18n/errors';
import { CADDY_SITE_APP, envelopeErrorText, parseCaddyStatus, runCaddyAction } from '../../data/sites';
import {
  WIREGUARD_APP,
  deleteWireGuardConfig,
  isSandboxRefreshScheduled,
  parseWireGuardStatus,
  runWireGuardAction,
  waitForSandboxRefresh,
} from '../../data/wireguard';
import {
  PORT_FORWARD_APP,
  deleteForwardConfig,
  normalizeForwardStatus,
  runForwardAction,
} from '../../data/forwards';
import { hubAppsQueryOptions, refreshHubRuntime } from '../../data/queries';
import { useHubChannelsContext } from '../../app/HubChannelsProvider';
import { action, type ActionRef } from '../../registry/actions';
import { paths } from '../../registry/routes';
import { ConfirmAction } from '../../patterns';
import {
  Banner,
  InlineError,
  Button,
  Card,
  Row,
  Stack,
  Table,
  useToast,
  type ColumnDef,
  type Tone,
} from '../../ui';
import { fmt, zh } from '../../i18n/zh';
import { installTaskText } from '../installTaskText';
import { AppsSegment } from '../caddy/AppsSegment';
import {
  PeerUninstallResultDialog,
  WgUninstallConfirmDialog,
  type PeerUninstallResultState,
} from '../wireguard/CleanupDialogs';
import {
  executeDependencyCleanup,
  prefetchWgUninstallPeerItems,
  type CleanupOptions,
  type WgUninstallImpact,
} from '../../data/wireguardCleanup';

type ComponentKey = 'caddy-site' | 'wireguard' | 'port-forward';

interface BuiltinRow {
  key: ComponentKey;
  name: string;
  desc: string;
  installed: boolean | null;
  running: boolean | null;
  canInstall: boolean;
  canUninstall: boolean;
  to: string;
  toLabel: string;
}

function componentBadge(installed: boolean | null, running: boolean | null): { tone: Tone; label: string } {
  if (installed === false) return { tone: 'neutral', label: zh.nodeSettings.componentNotInstalled };
  if (running === true) return { tone: 'ok', label: zh.nodeSettings.componentRunning };
  if (installed === true) return { tone: 'neutral', label: zh.nodeSettings.componentInstalled };
  return { tone: 'neutral', label: zh.nodeSettings.componentUnread };
}

export function ComponentsCard({ hubId, offline }: { hubId: string; offline: boolean }) {
  const navigate = useNavigate();
  const queryClient = useQueryClient();
  const toast = useToast();
  // 安装/卸载失败的就地错误（DS-05）
  const [actionError, setActionError] = useState<string | null>(null);
  const appsQuery = useQuery(hubAppsQueryOptions(hubId));
  const { channels, overviewQuery, stateQuery } = useHubChannelsContext();
  const adapters = (stateQuery.data?.state?.adapters ?? []) as {
    name: string;
    status?: Record<string, unknown>;
  }[];
  const unreachable = offline || !channels.canApply;

  const caddyStatus = stateQuery.data?.state ? parseCaddyStatus(adapters) : null;
  const wgStatus = stateQuery.data?.state ? parseWireGuardStatus(adapters) : null;
  const pfStatus = stateQuery.data?.state ? normalizeForwardStatus(adapters) : null;

  const hasPkgInstall = (name: string) =>
    Boolean(
      (
        appsQuery.data?.adapters.find((item) => item.name === name)?.capabilities as
          | Record<string, boolean>
          | undefined
      )?.pkgInstall,
    );

  const hasWgConfig = (appsQuery.data?.apps ?? []).some((item) => item.app === WIREGUARD_APP);
  const hasPfConfig = (appsQuery.data?.apps ?? []).some((item) => item.app === PORT_FORWARD_APP);
  const wgInstalled = wgStatus ? wgStatus.installed : null;
  const pfInstalled = pfStatus ? (pfStatus.socatAvailable ?? pfStatus.installed) : null;

  const rows: BuiltinRow[] = [
    {
      key: CADDY_SITE_APP,
      name: zh.nodeSettings.componentCaddyName,
      desc: zh.nodeSettings.componentCaddyDesc,
      installed: caddyStatus ? caddyStatus.installed : null,
      running: caddyStatus ? caddyStatus.running : null,
      canInstall: hasPkgInstall(CADDY_SITE_APP),
      canUninstall: false,
      to: paths.hubSection(hubId, 'sites'),
      toLabel: zh.nodeSettings.componentOpenSites,
    },
    {
      key: WIREGUARD_APP,
      name: zh.nodeSettings.componentWgName,
      desc: zh.nodeSettings.componentWgDesc,
      installed: wgInstalled,
      running: wgStatus ? wgStatus.running : null,
      canInstall: hasPkgInstall(WIREGUARD_APP),
      canUninstall:
        wgInstalled === true ||
        Boolean(wgStatus?.interface) ||
        (wgInstalled !== false && hasWgConfig),
      to: paths.hubSection(hubId, 'wireguard'),
      toLabel: zh.nodeSettings.componentOpenNetwork,
    },
    {
      key: PORT_FORWARD_APP,
      name: zh.nodeSettings.componentForwardName,
      desc: zh.nodeSettings.componentForwardDesc,
      installed: pfInstalled,
      running: pfStatus ? pfStatus.running : null,
      canInstall: hasPkgInstall(PORT_FORWARD_APP),
      canUninstall:
        pfInstalled === true ||
        Boolean(pfStatus?.rules?.length) ||
        (pfInstalled !== false && hasPfConfig),
      to: paths.hubSection(hubId, 'wireguard'),
      toLabel: zh.nodeSettings.componentOpenNetwork,
    },
  ];

  const [installTarget, setInstallTarget] = useState<BuiltinRow | null>(null);
  const [uninstallTarget, setUninstallTarget] = useState<BuiltinRow | null>(null);
  const [componentBusy, setComponentBusy] = useState(false);
  const [componentTask, setComponentTask] = useState<{
    hubId: string;
    key: ComponentKey;
    name: string;
    kind: 'install' | 'uninstall';
    task: TaskResponse;
    peerUninstallResult?: PeerUninstallResultState | null;
  } | null>(null);
  const [wgUninstallResult, setWgUninstallResult] = useState<PeerUninstallResultState | null>(null);
  const [wgUninstallResultOpen, setWgUninstallResultOpen] = useState(false);
  const handledTaskIdsRef = useRef<Set<string>>(new Set());

  // 切换节点时立即清空上一节点的组件任务，防止旧 taskId 打到新节点（#226）
  useEffect(() => {
    setComponentTask((prev) => (prev && prev.hubId === hubId ? prev : null));
    setWgUninstallResult((prev) => (prev && prev.hubId === hubId ? prev : null));
    setWgUninstallResultOpen(false);
    setActionError(null);
  }, [hubId]);

  const refreshComponentState = async () => {
    await refreshHubRuntime(queryClient, hubId, {
      force: true,
      apps: [WIREGUARD_APP, PORT_FORWARD_APP],
    });
  };

  const cleanupPanelConfig = async (key: ComponentKey) => {
    try {
      if (key === WIREGUARD_APP) await deleteWireGuardConfig(hubId);
      else if (key === PORT_FORWARD_APP) await deleteForwardConfig(hubId);
    } catch {
      // D1 配置原本为空或已被清理时不阻断状态刷新
    }
  };

  const activeTaskHubId = componentTask?.hubId ?? null;
  const activeTaskId = componentTask?.task.task.id ?? null;
  const activeTaskState = componentTask?.task.task.state ?? null;
  const activeTaskKind = componentTask?.kind ?? null;
  const activeTaskKey = componentTask?.key ?? null;
  const activeTaskName = componentTask?.name ?? '';
  const taskRunning =
    activeTaskHubId === hubId &&
    (activeTaskState === 'pending' || activeTaskState === 'running');

  // 自动轮询后台安装/卸载任务：绑定发起时的 hubId、遇 404/永久错误立即停止、瞬态错指数退避（#226）。
  useEffect(() => {
    if (
      !activeTaskId ||
      activeTaskHubId !== hubId ||
      (activeTaskState !== 'pending' && activeTaskState !== 'running')
    ) {
      return;
    }
    const controller = new AbortController();
    const targetHubId = activeTaskHubId;
    const targetKind = activeTaskKind;
    const targetKey = activeTaskKey;
    const targetName = activeTaskName;
    void (async () => {
      try {
        const res = await pollNodeTask(targetHubId, activeTaskId, {
          initialDelayMs: 1_500,
          pollIntervalMs: 1_500,
          timeoutMs: 10 * 60_000,
          backoffMode: 'transient-error',
          signal: controller.signal,
          onUpdate: (next) => {
            setComponentTask((prev) =>
              prev && prev.hubId === targetHubId && prev.task.task.id === activeTaskId
                ? { ...prev, task: next }
                : prev,
            );
          },
        });
        if (res.timedOut) {
          setComponentTask((prev) =>
            prev && prev.task.task.id === activeTaskId ? null : prev,
          );
          setActionError(
            targetKind === 'uninstall'
              ? fmt(zh.nodeSettings.componentUninstallFailed, { name: targetName })
              : zh.sites.installFailed,
          );
        }
      } catch (error) {
        if (error instanceof Error && error.name === 'AbortError') return;
        setComponentTask((prev) =>
          prev && prev.task.task.id === activeTaskId ? null : prev,
        );
        setActionError(
          toErrorText(
            error,
            targetKind === 'uninstall'
              ? fmt(zh.nodeSettings.componentUninstallFailed, { name: targetName })
              : zh.sites.installFailed,
          ),
        );
      }
    })();
    return () => {
      // 卸载任务进行中切走设置分段时，在后台继续等待完成并补齐 D1 清理（#226）
      controller.abort();
      if (targetKind === 'uninstall' && targetKey && !handledTaskIdsRef.current.has(activeTaskId)) {
        void (async () => {
          try {
            const res = await pollNodeTask(targetHubId, activeTaskId, {
              initialDelayMs: 1_500,
              pollIntervalMs: 1_500,
              timeoutMs: 10 * 60_000,
              backoffMode: 'transient-error',
            });
            if (res.task?.task.state === 'done' && !handledTaskIdsRef.current.has(activeTaskId)) {
              handledTaskIdsRef.current.add(activeTaskId);
              try {
                if (targetKey === WIREGUARD_APP) await deleteWireGuardConfig(targetHubId);
                else if (targetKey === PORT_FORWARD_APP) await deleteForwardConfig(targetHubId);
              } catch {
                // D1 配置为空或已清理时忽略
              }
              await Promise.all([
                refreshHubRuntime(queryClient, targetHubId),
                queryClient.invalidateQueries({ queryKey: ['hubs', targetHubId, 'apps'] }),
              ]);
            }
          } catch {
            // 后台收尾静默结束
          }
        })();
      }
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [hubId, activeTaskHubId, activeTaskId, activeTaskState]);

  // 任务完成后自动清理面板配置、刷新全部状态并给出明确成功提示。
  useEffect(() => {
    if (!activeTaskId || !activeTaskKind || !activeTaskKey) return;
    if (activeTaskState !== 'done') return;
    if (handledTaskIdsRef.current.has(activeTaskId)) return;
    handledTaskIdsRef.current.add(activeTaskId);

    void (async () => {
      try {
        if (activeTaskKind === 'uninstall') {
          await cleanupPanelConfig(activeTaskKey);
        }
        const pendingResult = componentTask?.peerUninstallResult ?? null;
        const needsSandboxWait =
          activeTaskKind === 'install' &&
          activeTaskKey === WIREGUARD_APP &&
          isSandboxRefreshScheduled(componentTask?.task.task.result);
        setComponentTask(null);
        if (needsSandboxWait) {
          toast.show({ message: zh.wireguard.sandboxRefreshingToast });
          await waitForSandboxRefresh(refreshComponentState, () => {
            const fresh = queryClient.getQueryData<{
              state?: { adapters?: { name: string; status?: Record<string, unknown> }[] } | null;
            }>(['hubs', hubId, 'state']);
            const parsed = fresh?.state ? parseWireGuardStatus(fresh.state.adapters ?? []) : null;
            return parsed?.confDirWritable !== false;
          });
        } else {
          await refreshComponentState();
        }
        toast.show({
          message: fmt(
            activeTaskKind === 'uninstall'
              ? zh.nodeSettings.componentUninstallDone
              : zh.nodeSettings.componentInstallDone,
            { name: activeTaskName },
          ),
        });
        if (pendingResult) {
          setWgUninstallResult(pendingResult);
          setWgUninstallResultOpen(true);
        }
      } catch (error) {
        setActionError(
          toErrorText(
            error,
            activeTaskKind === 'uninstall'
              ? fmt(zh.nodeSettings.componentUninstallFailed, { name: activeTaskName })
              : zh.sites.installFailed,
          ),
        );
      }
    })();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [hubId, activeTaskId, activeTaskState, activeTaskKind, activeTaskKey, activeTaskName]);

  const refreshTask = async () => {
    if (!componentTask) return;
    setComponentBusy(true);
    try {
      const next = await fetchTask(hubId, componentTask.task.task.id);
      setComponentTask({ ...componentTask, task: next });
    } catch (error) {
      setActionError(
        toErrorText(
          error,
          componentTask.kind === 'uninstall'
            ? fmt(zh.nodeSettings.componentUninstallFailed, { name: componentTask.name })
            : zh.sites.installFailed,
        ),
      );
    } finally {
      setComponentBusy(false);
    }
  };

  const runInstall = async (row: BuiltinRow) => {
    setInstallTarget(null);
    setActionError(null);
    setComponentBusy(true);
    try {
      const envelope =
        row.key === CADDY_SITE_APP
          ? await runCaddyAction(hubId, 'install')
          : row.key === WIREGUARD_APP
            ? await runWireGuardAction(hubId, 'install')
            : await runForwardAction(hubId, 'install');
      if (row.key !== PORT_FORWARD_APP && 'ok' in envelope && !envelope.ok) {
        throw new Error(envelopeErrorText(envelope) ?? zh.sites.installFailed);
      }
      if (envelope.taskId) {
        const task = await fetchTask(hubId, envelope.taskId);
        setComponentTask({ hubId, key: row.key, name: row.name, kind: 'install', task });
        toast.show({ message: zh.sites.installSubmitted });
      } else {
        if (row.key === WIREGUARD_APP && 'result' in envelope && isSandboxRefreshScheduled(envelope.result)) {
          toast.show({ message: zh.wireguard.sandboxRefreshingToast });
          await waitForSandboxRefresh(refreshComponentState, () => {
            const fresh = queryClient.getQueryData<{
              state?: { adapters?: { name: string; status?: Record<string, unknown> }[] } | null;
            }>(['hubs', hubId, 'state']);
            const parsed = fresh?.state ? parseWireGuardStatus(fresh.state.adapters ?? []) : null;
            return parsed?.confDirWritable !== false;
          });
        } else {
          await refreshComponentState();
        }
        toast.show({ message: fmt(zh.nodeSettings.componentInstallDone, { name: row.name }) });
      }
    } catch (error) {
      setActionError(toErrorText(error, zh.sites.installFailed));
    } finally {
      setComponentBusy(false);
    }
  };

  const runComponentUninstall = async (
    row: BuiltinRow,
    wgCleanup?: { impact: WgUninstallImpact | null; options: CleanupOptions },
  ) => {
    setActionError(null);
    setComponentBusy(true);
    const uninstallFailed = fmt(zh.nodeSettings.componentUninstallFailed, { name: row.name });
    try {
      let peerUninstallResult: PeerUninstallResultState | null = null;
      if (row.key === WIREGUARD_APP) {
        const targetPeers = wgCleanup?.impact?.peers ?? [];
        const peerItems = await prefetchWgUninstallPeerItems(
          hubId,
          targetPeers,
          wgCleanup?.impact?.hostOpsConfig ?? null,
        );
        const summary = wgCleanup?.impact
          ? await executeDependencyCleanup(
              hubId,
              queryClient,
              {
                forwards: wgCleanup.impact.forwards,
                sites: wgCleanup.impact.sites,
                hostOpsPeerNames: wgCleanup.impact.hostOpsPeers,
                forwardConfig: wgCleanup.impact.forwardConfig,
                caddyConfig: wgCleanup.impact.caddyConfig,
                hostOpsConfig: wgCleanup.impact.hostOpsConfig,
              },
              wgCleanup.options,
            )
          : null;
        summary?.fwMessages.forEach((message) => toast.show({ message }));
        if (peerItems.length > 0 || (summary && summary.errors.length > 0)) {
          peerUninstallResult = {
            hubId,
            kind: 'wireguard',
            subjectName: hubId,
            items: peerItems,
            summary,
          };
        }
      }

      const envelope =
        row.key === WIREGUARD_APP
          ? await runWireGuardAction(hubId, 'uninstall', { purge: true, purgePackages: true })
          : await runForwardAction(hubId, 'uninstall', { purge: true, purgePackages: true });
      if ('ok' in envelope && !envelope.ok) {
        throw new Error(envelopeErrorText(envelope) ?? uninstallFailed);
      }
      setUninstallTarget(null);
      if (envelope.taskId) {
        const task = await fetchTask(hubId, envelope.taskId);
        setComponentTask({
          hubId,
          key: row.key,
          name: row.name,
          kind: 'uninstall',
          task,
          peerUninstallResult,
        });
        toast.show({ message: zh.nodeSettings.componentUninstallSubmitted });
      } else {
        await cleanupPanelConfig(row.key);
        await refreshComponentState();
        toast.show({ message: fmt(zh.nodeSettings.componentUninstallDone, { name: row.name }) });
        if (peerUninstallResult) {
          setWgUninstallResult(peerUninstallResult);
          setWgUninstallResultOpen(true);
        }
      }
    } catch (error) {
      const msg = toErrorText(error, uninstallFailed);
      setActionError(msg);
      throw new Error(msg);
    } finally {
      setComponentBusy(false);
    }
  };

  const columns: ColumnDef<BuiltinRow>[] = [
    {
      key: 'name',
      type: 'name',
      header: zh.nodeSettings.colComponent,
      width: '26%',
      value: (row) => row.name,
      dot: (row) => (row.running === true ? 'ok' : 'neutral'),
    },
    {
      key: 'status',
      type: 'status',
      header: zh.fields.status,
      width: '18%',
      status: (row) => componentBadge(row.installed, row.running),
    },
    {
      key: 'desc',
      type: 'text',
      header: zh.nodeSettings.colDesc,
      value: (row) => row.desc,
    },
    {
      key: 'actions',
      type: 'actions',
      header: '',
      width: '184px',
      render: (row) => (
        <span className="ui-cell-actions" onClick={(event) => event.stopPropagation()}>
          <Row gap={1}>
            {row.installed === false && row.canInstall && !row.canUninstall ? (
              <Button
                label={zh.nodeSettings.componentInstall}
                size="sm"
                variant="default"
                loading={componentBusy}
                disabled={unreachable || taskRunning}
                disabledReason={taskRunning ? zh.common.saving : zh.channels.unknownWriteReason}
                onClick={() => setInstallTarget(row)}
              />
            ) : null}
            {row.canUninstall ? (
              <Button
                label={zh.nodeSettings.componentUninstall}
                size="sm"
                variant="ghost"
                loading={componentBusy}
                disabled={unreachable || taskRunning}
                disabledReason={taskRunning ? zh.common.saving : zh.channels.unknownWriteReason}
                onClick={() => setUninstallTarget(row)}
              />
            ) : null}
            <Button
              label={row.toLabel}
              size="sm"
              variant="ghost"
              onClick={() => void navigate({ href: row.to })}
            />
          </Row>
        </span>
      ),
    },
  ];

  return (
    <>
      <Stack gap={4}>
        {actionError ? <InlineError message={actionError} onDismiss={() => setActionError(null)} /> : null}
        {componentTask ? (() => {
          const t = componentTask.task.task;
          const isErr = t.state === 'error';
          const isCanceled = t.state === 'canceled';
          const isTerminal = isErr || isCanceled;
          const isUninstall = componentTask.kind === 'uninstall';
          const lastLog = t.logs?.at(-1);
          return (
            <Banner
              tone={isErr ? 'danger' : isCanceled ? 'warn' : 'info'}
              title={
                isErr
                  ? isUninstall
                    ? fmt(zh.nodeSettings.componentUninstallFailed, { name: componentTask.name })
                    : zh.sites.installFailed
                  : `${componentTask.name} · ${installTaskText(
                      componentTask.task,
                      isUninstall ? zh.wireguard.uninstallTaskState : zh.sites.installTaskState,
                    )}`
              }
              description={isErr ? (t.error?.message ?? lastLog) : lastLog}
              action={
                isTerminal ? (
                  <Button
                    label={zh.common.close}
                    size="sm"
                    onClick={() => setComponentTask(null)}
                  />
                ) : (
                  <Button
                    label={zh.sites.installRefresh}
                    size="sm"
                    loading={componentBusy}
                    onClick={() => void refreshTask()}
                  />
                )
              }
            />
          );
        })() : null}

        {wgUninstallResult && !wgUninstallResultOpen && wgUninstallResult.hubId === hubId ? (
          <Banner
            tone="info"
            title={fmt(zh.wireguard.cleanupResultBannerWgTitle, {
              count: wgUninstallResult.items.length,
            })}
            action={
              <Row gap={2}>
                <Button
                  label={zh.wireguard.cleanupResultBannerAction}
                  size="sm"
                  onClick={() => setWgUninstallResultOpen(true)}
                />
                <Button
                  label={zh.common.close}
                  size="sm"
                  variant="ghost"
                  onClick={() => setWgUninstallResult(null)}
                />
              </Row>
            }
          />
        ) : null}

        <Card title={zh.nodeSettings.builtinComponentsTitle} padded={false}>
          <Table
            rows={overviewQuery.isPending && !stateQuery.data ? undefined : rows}
            columns={columns}
            rowKey={(row) => row.key}
            onRowOpen={(row) => void navigate({ href: row.to })}
            rowActions={(row) => {
              const items: ActionRef[] = [];
              if (row.installed === false && row.canInstall && !row.canUninstall) {
                items.push(action('app.install'));
              }
              if (row.canUninstall) items.push(action('app.uninstall'));
              return items;
            }}
            onRowAction={(ref, row) => {
              if (ref.id === 'app.uninstall') {
                setUninstallTarget(row);
                return;
              }
              setInstallTarget(row);
            }}
            rowActionDisabled={() => (unreachable ? zh.channels.unknownWriteReason : undefined)}
            objectLabel={zh.nodeSettings.builtinComponentsTitle}
            empty={{
              icon: 'box',
              title: zh.nodeSettings.builtinComponentsTitle,
            }}
          />
        </Card>

        <AppsSegment hubId={hubId} />
      </Stack>

      {installTarget ? (
        <ConfirmAction
          open
          action={action('app.install')}
          title={fmt(zh.nodeSettings.componentInstallTitle, { name: installTarget.name })}
          body={
            installTarget.key === CADDY_SITE_APP
              ? zh.sites.installCaddyBody
              : zh.wireguard.installBody
          }
          confirmLabel={fmt(zh.nodeSettings.componentInstallConfirm, {
            name: installTarget.name,
          })}
          onCancel={() => setInstallTarget(null)}
          onConfirm={() => runInstall(installTarget)}
        />
      ) : null}

      {uninstallTarget && uninstallTarget.key === WIREGUARD_APP ? (
        <WgUninstallConfirmDialog
          open
          hubId={hubId}
          actionRef={action('app.uninstall')}
          title={zh.nodeSettings.componentWgUninstallTitle}
          body={zh.nodeSettings.componentWgUninstallBody}
          confirmLabel={zh.nodeSettings.componentWgUninstallConfirm}
          onNavigateFirewall={() =>
            void navigate({ to: '/hubs/$hubId/ops', params: { hubId }, search: { seg: 'firewall' } })
          }
          onCancel={() => setUninstallTarget(null)}
          onConfirm={(cleanup) => runComponentUninstall(uninstallTarget, cleanup)}
        />
      ) : null}

      {uninstallTarget && uninstallTarget.key !== WIREGUARD_APP ? (
        <ConfirmAction
          open
          action={action('app.uninstall')}
          title={zh.nodeSettings.componentPfUninstallTitle}
          body={zh.nodeSettings.componentPfUninstallBody}
          confirmLabel={zh.nodeSettings.componentPfUninstallConfirm}
          onCancel={() => setUninstallTarget(null)}
          onConfirm={() => runComponentUninstall(uninstallTarget)}
        />
      ) : null}

      <PeerUninstallResultDialog
        open={wgUninstallResultOpen && Boolean(wgUninstallResult)}
        result={wgUninstallResult}
        onClose={() => setWgUninstallResultOpen(false)}
        onUpdateItemCommand={(peerName, command) =>
          setWgUninstallResult((prev) =>
            prev
              ? {
                  ...prev,
                  items: prev.items.map((item) =>
                    item.peerName === peerName ? { ...item, command } : item,
                  ),
                }
              : prev,
          )
        }
      />
    </>
  );
}
