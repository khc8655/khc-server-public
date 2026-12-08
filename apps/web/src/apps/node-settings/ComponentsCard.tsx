import { useEffect, useRef, useState } from 'react';
import { useQuery, useQueryClient } from '@tanstack/react-query';
import { useNavigate } from '@tanstack/react-router';
import type { TaskResponse } from '@khc/contracts';
import { fetchTask } from '../../data/apps';
import { toErrorText } from '../../i18n/errors';
import { CADDY_SITE_APP, envelopeErrorText, parseCaddyStatus, runCaddyAction } from '../../data/sites';
import {
  WIREGUARD_APP,
  deleteWireGuardConfig,
  parseWireGuardStatus,
  runWireGuardAction,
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
    key: ComponentKey;
    name: string;
    kind: 'install' | 'uninstall';
    task: TaskResponse;
  } | null>(null);
  const handledTaskIdsRef = useRef<Set<string>>(new Set());

  const refreshComponentState = async () => {
    await Promise.all([
      refreshHubRuntime(queryClient, hubId),
      queryClient.invalidateQueries({ queryKey: ['hubs', hubId, 'overview'] }),
      queryClient.invalidateQueries({ queryKey: ['hubs', hubId, 'apps'] }),
      queryClient.invalidateQueries({ queryKey: ['hubs', hubId, 'mode'] }),
      queryClient.invalidateQueries({ queryKey: ['hubs', hubId, 'apps', WIREGUARD_APP] }),
      queryClient.invalidateQueries({ queryKey: ['hubs', hubId, 'apps', PORT_FORWARD_APP] }),
    ]);
  };

  const cleanupPanelConfig = async (key: ComponentKey) => {
    try {
      if (key === WIREGUARD_APP) await deleteWireGuardConfig(hubId);
      else if (key === PORT_FORWARD_APP) await deleteForwardConfig(hubId);
    } catch {
      // D1 配置原本为空或已被清理时不阻断状态刷新
    }
  };

  const activeTaskId = componentTask?.task.task.id ?? null;
  const activeTaskState = componentTask?.task.task.state ?? null;
  const activeTaskKind = componentTask?.kind ?? null;
  const activeTaskKey = componentTask?.key ?? null;
  const activeTaskName = componentTask?.name ?? '';

  // 自动轮询后台安装/卸载任务，避免横幅停留在「排队中/执行中」。
  useEffect(() => {
    if (!activeTaskId || (activeTaskState !== 'pending' && activeTaskState !== 'running')) {
      return;
    }
    let cancelled = false;
    const timer = window.setInterval(() => {
      void (async () => {
        try {
          const next = await fetchTask(hubId, activeTaskId);
          if (cancelled) return;
          setComponentTask((prev) =>
            prev && prev.task.task.id === activeTaskId ? { ...prev, task: next } : prev,
          );
        } catch {
          // 轮询遇到短暂抖动时等下个周期重试
        }
      })();
    }, 1_500);
    return () => {
      cancelled = true;
      window.clearInterval(timer);
    };
  }, [hubId, activeTaskId, activeTaskState]);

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
        setComponentTask(null);
        await refreshComponentState();
        toast.show({
          message: fmt(
            activeTaskKind === 'uninstall'
              ? zh.nodeSettings.componentUninstallDone
              : zh.nodeSettings.componentInstallDone,
            { name: activeTaskName },
          ),
        });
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
        setComponentTask({ key: row.key, name: row.name, kind: 'install', task });
        toast.show({ message: zh.sites.installSubmitted });
      } else {
        await refreshComponentState();
        toast.show({ message: fmt(zh.nodeSettings.componentInstallDone, { name: row.name }) });
      }
    } catch (error) {
      setActionError(toErrorText(error, zh.sites.installFailed));
    } finally {
      setComponentBusy(false);
    }
  };

  const runComponentUninstall = async (row: BuiltinRow) => {
    setUninstallTarget(null);
    setActionError(null);
    setComponentBusy(true);
    const uninstallFailed = fmt(zh.nodeSettings.componentUninstallFailed, { name: row.name });
    try {
      const envelope =
        row.key === WIREGUARD_APP
          ? await runWireGuardAction(hubId, 'uninstall', { purge: true, purgePackages: true })
          : await runForwardAction(hubId, 'uninstall', { purge: true, purgePackages: true });
      if ('ok' in envelope && !envelope.ok) {
        throw new Error(envelopeErrorText(envelope) ?? uninstallFailed);
      }
      if (envelope.taskId) {
        const task = await fetchTask(hubId, envelope.taskId);
        setComponentTask({ key: row.key, name: row.name, kind: 'uninstall', task });
        toast.show({ message: zh.nodeSettings.componentUninstallSubmitted });
      } else {
        await cleanupPanelConfig(row.key);
        await refreshComponentState();
        toast.show({ message: fmt(zh.nodeSettings.componentUninstallDone, { name: row.name }) });
      }
    } catch (error) {
      setActionError(toErrorText(error, uninstallFailed));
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
                disabled={unreachable}
                disabledReason={zh.channels.unknownWriteReason}
                onClick={() => setInstallTarget(row)}
              />
            ) : null}
            {row.canUninstall ? (
              <Button
                label={zh.nodeSettings.componentUninstall}
                size="sm"
                variant="ghost"
                loading={componentBusy}
                disabled={unreachable}
                disabledReason={zh.channels.unknownWriteReason}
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
          const isUninstall = componentTask.kind === 'uninstall';
          const lastLog = t.logs?.at(-1);
          return (
            <Banner
              tone={isErr ? 'danger' : 'info'}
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
                isErr ? (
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

      {uninstallTarget ? (
        <ConfirmAction
          open
          action={action('app.uninstall')}
          title={
            uninstallTarget.key === WIREGUARD_APP
              ? zh.nodeSettings.componentWgUninstallTitle
              : zh.nodeSettings.componentPfUninstallTitle
          }
          body={
            uninstallTarget.key === WIREGUARD_APP
              ? zh.nodeSettings.componentWgUninstallBody
              : zh.nodeSettings.componentPfUninstallBody
          }
          confirmLabel={
            uninstallTarget.key === WIREGUARD_APP
              ? zh.nodeSettings.componentWgUninstallConfirm
              : zh.nodeSettings.componentPfUninstallConfirm
          }
          onCancel={() => setUninstallTarget(null)}
          onConfirm={() => runComponentUninstall(uninstallTarget)}
        />
      ) : null}
    </>
  );
}
