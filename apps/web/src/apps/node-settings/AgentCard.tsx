/**
 * 节点设置 · Agent 卡片（C5 + E3）：上报信息展示 + 安装/卸载命令（复制粘贴）
 * + 远程升级（发布清单 → POST /agent/upgrade，Agent 拉取式自重启，替换升级命令）。
 */
import { useEffect, useState } from 'react';
import {
  dispatchCooldownSeconds,
  readAgentDispatch,
  writeAgentDispatch,
  type AgentDispatch,
} from './agentDispatch';
import { useQuery, useQueryClient } from '@tanstack/react-query';
import { useHubChannelsContext } from '../../app/HubChannelsProvider';
import {
  agentReleasesQueryOptions,
  latestNewerAgentRelease,
  rollbackTarget,
  rotateNodeToken,
  upgradeAgentRemote,
} from '../../data/agent';
import { action, actionLabel, type ActionRef } from '../../registry/actions';
import { ConfirmAction } from '../../patterns';
import {
  Badge,
  Banner,
  Button,
  Card,
  Drawer,
  KeyValue,
  Row,
  Skeleton,
  Stack,
  useToast,
} from '../../ui';
import { zh, fmt } from '../../i18n/zh';
import { formatAbsoluteTime } from '../../i18n/format';
import { parseWireGuardStatus } from '../../data/wireguard';
import { parseCaddyStatus } from '../../data/sites';
import { ApiError } from '../../data/client';
import { AgentCommandDrawer } from './AgentCommandDrawer';

function agentModeLabel(
  mode: 'wg' | 'caddy' | undefined,
  adapters?: readonly { name: string; status?: Record<string, unknown> }[],
): string {
  if (mode === 'wg') return zh.agent.agentModeWg;
  if (mode === 'caddy') return zh.agent.agentModeCaddy;
  if (adapters) {
    const wgStatus = parseWireGuardStatus(adapters);
    const caddyStatus = parseCaddyStatus(adapters);
    if (wgStatus?.installed === false) {
      return caddyStatus?.installed ? zh.agent.agentModeCaddyNoWgPkg : zh.agent.agentModeBasicNoWgPkg;
    }
    return caddyStatus?.installed ? zh.agent.agentModeCaddyNoWgCfg : zh.agent.agentModeBasicNoWgCfg;
  }
  return zh.agent.agentModeUnknown;
}

export function AgentCard({
  hubId,
  hubName,
  lastSeenAt,
  offline,
  initialDrawerKind = null,
}: {
  hubId: string;
  hubName: string;
  lastSeenAt: number | null;
  offline: boolean;
  initialDrawerKind?: 'install' | 'uninstall' | null;
}) {
  const { stateQuery, runtimePending, runtimeError, refreshRuntime } = useHubChannelsContext();
  const queryClient = useQueryClient();
  const releasesQuery = useQuery(agentReleasesQueryOptions());
  const toast = useToast();
  const [drawerKind, setDrawerKind] = useState<'install' | 'uninstall' | null>(initialDrawerKind);
  useEffect(() => {
    if (initialDrawerKind) setDrawerKind(initialDrawerKind);
  }, [initialDrawerKind]);
  const [upgradeOpen, setUpgradeOpen] = useState(false);
  const [upgradeConfirm, setUpgradeConfirm] = useState(false);
  const [rollbackConfirm, setRollbackConfirm] = useState(false);
  const [rotateConfirm, setRotateConfirm] = useState(false);
  // 已下发的升级/回滚（#10）：按 hubId 存 sessionStorage，切页回来仍保持节流与提示。
  const [dispatched, setDispatchedState] = useState<AgentDispatch | null>(() => readAgentDispatch(hubId));
  const [now, setNow] = useState(() => Date.now());
  const [recheckCount, setRecheckCount] = useState(0);
  const [upgradeError, setUpgradeError] = useState<string | null>(null);
  const setDispatched = (next: AgentDispatch | null) => {
    writeAgentDispatch(hubId, next);
    setDispatchedState(next);
    setRecheckCount(0);
  };
  const agent = stateQuery.data?.state?.agent;
  const stateAdapters = (stateQuery.data?.state?.adapters ?? []) as {
    name: string;
    status?: Record<string, unknown>;
  }[];
  const version = agent?.version ?? null;
  const releases = releasesQuery.data ?? null;
  const stateOffline = offline || stateQuery.data?.reachable === false;
  const authFailed = Boolean(
    stateQuery.data?.error && /鉴权失败|HTTP 40[13]|unauthorized|invalid token/i.test(stateQuery.data.error),
  );
  const latest = releases?.[0] ?? null;
  const newerRelease = latestNewerAgentRelease(releases, version);
  // ADR-0019：清单第 2 条是上一版；仅当节点正跑最新版时才提供回滚入口。
  const previous = rollbackTarget(releases, version);
  const cooldownSeconds = dispatchCooldownSeconds(dispatched, now);
  const dispatchDone = Boolean(dispatched && version && dispatched.target === version);

  // 冷却倒计时：只在 60 秒节流窗口内每秒刷新一次显示。
  useEffect(() => {
    if (!dispatched || cooldownSeconds <= 0) return;
    const timer = window.setInterval(() => setNow(Date.now()), 1000);
    return () => window.clearInterval(timer);
  }, [dispatched, cooldownSeconds]);

  // 下发后约 60 秒、120 秒各自动复查一次版本（Agent 自重启需要时间）；到达目标版本后不再复查。
  useEffect(() => {
    if (!dispatched || dispatchDone) return;
    const timers = [60_000, 120_000].map((offset, index) => {
      const delay = Math.max(0, dispatched.at + offset - Date.now());
      return window.setTimeout(() => {
        void refreshRuntime({ force: true }).finally(() =>
          setRecheckCount((count) => Math.max(count, index + 1)),
        );
      }, delay);
    });
    return () => timers.forEach((timer) => window.clearTimeout(timer));
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [dispatched, dispatchDone]);

  const confirmRemoteUpgrade = async () => {
    if (!latest || !newerRelease || dispatchCooldownSeconds(dispatched, Date.now()) > 0) return;
    try {
      await upgradeAgentRemote(hubId, { packageUrl: latest.url, sha256: latest.sha256 });
    } catch (error) {
      const message =
        error instanceof ApiError
          ? error.message
          : error instanceof Error
            ? error.message
            : zh.agent.remoteUpgradeFailed;
      setUpgradeError(message);
      throw error;
    }
    setUpgradeOpen(false);
    setUpgradeError(null);
    setNow(Date.now());
    setDispatched({ kind: 'upgrade', target: latest.version, at: Date.now() });
    toast.show({ message: zh.agent.remoteUpgradeDispatched });
  };

  const confirmRollback = async () => {
    if (!previous || dispatchCooldownSeconds(dispatched, Date.now()) > 0) return;
    try {
      await upgradeAgentRemote(hubId, { packageUrl: previous.url, sha256: previous.sha256 });
    } catch (error) {
      const message =
        error instanceof ApiError
          ? error.message
          : error instanceof Error
            ? error.message
            : zh.agent.remoteUpgradeFailed;
      setUpgradeError(message);
      throw error;
    }
    setUpgradeError(null);
    setNow(Date.now());
    setDispatched({ kind: 'rollback', target: previous.version, at: Date.now() });
    toast.show({ message: zh.agent.rollbackDispatched });
  };

  const confirmRotateToken = async () => {
    try {
      await rotateNodeToken(hubId);
    } catch (error) {
      const message =
        error instanceof ApiError
          ? error.message
          : error instanceof Error
            ? error.message
            : zh.agent.rotateTokenFailed;
      setUpgradeError(message);
      throw error;
    }
    setUpgradeError(null);
    await Promise.all([
      queryClient.invalidateQueries({ queryKey: ['hubs'] }),
      refreshRuntime({ force: true }),
    ]);
    toast.show({ message: zh.agent.rotateTokenSuccess });
    setDrawerKind('install');
  };

  const commandButtons: { kind: 'install' | 'uninstall'; ref: ActionRef }[] = [
    { kind: 'install', ref: action('agent.installCommand') },
    { kind: 'uninstall', ref: action('agent.uninstallCommand') },
  ];

  return (
    <>
      <Card
        title={zh.agent.title}
        action={
          agent ? (
            <Row gap={2} wrap>
              <Badge tone="neutral" label={version ? `v${version}` : zh.agent.notReported} />
              {newerRelease ? (
                <Badge
                  tone="warn"
                  label={fmt(zh.agent.upgradeAvailableBadge, { version: newerRelease.version })}
                  dot
                />
              ) : null}
            </Row>
          ) : undefined
        }
      >
        <Stack gap={3}>
          {runtimePending && !stateQuery.data ? (
            <Stack gap={2}>
              <Skeleton height={10} width="35%" />
              <Skeleton height={10} width="55%" />
            </Stack>
          ) : null}

          {runtimeError ? (
            <Banner
              tone="danger"
              title={zh.agent.loadError}
              description={runtimeError instanceof Error ? runtimeError.message : undefined}
              action={
                <Button
                  label={zh.common.retry}
                  size="sm"
                  onClick={() => void refreshRuntime()}
                />
              }
            />
          ) : null}
          {stateOffline ? (
            <Banner tone="neutral" title={zh.agent.offline} description={zh.agent.offlineHint} />
          ) : null}

          {agent ? (
            <KeyValue
              items={[
                {
                  key: zh.agent.runMode,
                  value: agentModeLabel(agent.mode, stateQuery.data?.state ? stateAdapters : undefined),
                },
                {
                  key: zh.agent.lastSeen,
                  value: lastSeenAt === null ? '—' : formatAbsoluteTime(lastSeenAt),
                },
              ]}
            />
          ) : stateQuery.data ? (
            <Banner tone="neutral" title={zh.agent.noAgentHint} />
          ) : null}

          {dispatched && !dispatchDone ? (
            <Banner
              tone="info"
              title={fmt(
                dispatched.kind === 'rollback' ? zh.agent.rollbackPending : zh.agent.upgradePending,
                { version: dispatched.target },
              )}
              description={
                recheckCount >= 2 && version
                  ? fmt(zh.agent.dispatchStillPending, { current: version })
                  : undefined
              }
            />
          ) : null}
          {dispatched && dispatchDone ? (
            <Banner
              tone="ok"
              title={fmt(
                dispatched.kind === 'rollback' ? zh.agent.rollbackDone : zh.agent.upgradeDone,
                { version: dispatched.target },
              )}
            />
          ) : null}
          {upgradeError ? <Banner tone="danger" title={upgradeError} /> : null}

          <Row gap={2} wrap>
            {commandButtons.map((item) => (
              <Button
                key={item.kind}
                label={actionLabel(item.ref)}
                icon={item.kind === 'install' ? 'download' : 'x'}
                size="sm"
                onClick={() => setDrawerKind(item.kind)}
              />
            ))}
            <Button
              label={actionLabel(action('agent.remoteUpgrade'))}
              icon="refresh"
              size="sm"
              variant={newerRelease ? 'primary' : 'default'}
              disabled={
                stateOffline || !latest || authFailed || !newerRelease || cooldownSeconds > 0
              }
              disabledReason={
                authFailed
                  ? zh.agent.remoteUpgradeAuthFailed
                  : stateOffline
                    ? zh.agent.disabledOffline
                    : !latest
                      ? zh.agent.remoteUpgradeNoRelease
                      : cooldownSeconds > 0
                        ? fmt(zh.agent.upgradeCooldown, { seconds: String(cooldownSeconds) })
                        : !version
                          ? zh.agent.remoteUpgradeVersionUnknown
                          : !newerRelease
                            ? zh.agent.remoteUpgradeUpToDate
                            : undefined
              }
              onClick={() => {
                setUpgradeError(null);
                setUpgradeOpen(true);
              }}
            />
            {previous ? (
              <Button
                label={actionLabel(action('agent.rollback'))}
                icon="refresh"
                size="sm"
                disabled={stateOffline || cooldownSeconds > 0}
                disabledReason={
                  stateOffline
                    ? zh.agent.disabledOffline
                    : cooldownSeconds > 0
                      ? fmt(zh.agent.upgradeCooldown, { seconds: String(cooldownSeconds) })
                      : undefined
                }
                onClick={() => {
                  setUpgradeError(null);
                  setRollbackConfirm(true);
                }}
              />
            ) : null}
            <Button
              label={actionLabel(action('agent.rotateToken'))}
              icon="refresh"
              size="sm"
              onClick={() => {
                setUpgradeError(null);
                setRotateConfirm(true);
              }}
            />
          </Row>
        </Stack>
      </Card>

      {drawerKind ? (
        <AgentCommandDrawer
          open
          kind={drawerKind}
          hubId={hubId}
          hubName={hubName}
          offline={stateOffline}
          onClose={() => setDrawerKind(null)}
        />
      ) : null}

      {upgradeOpen && latest ? (
        <Drawer
          open
          title={zh.agent.remoteUpgradeTitle}
          context={fmt(zh.agent.drawerContext, { hub: hubName })}
          onClose={() => setUpgradeOpen(false)}
          footer={
            <Row gap={2}>
              <Button label={zh.common.close} onClick={() => setUpgradeOpen(false)} />
              <Button
                label={zh.agent.remoteUpgradeConfirm}
                variant="primary"
                disabled={stateOffline || cooldownSeconds > 0 || !newerRelease}
                disabledReason={
                  stateOffline
                    ? zh.agent.disabledOffline
                    : cooldownSeconds > 0
                      ? fmt(zh.agent.upgradeCooldown, { seconds: String(cooldownSeconds) })
                      : !newerRelease
                        ? zh.agent.remoteUpgradeUpToDate
                        : undefined
                }
                onClick={() => {
                  // ui-guidelines §8.3：关闭抽屉 → 页面级 ConfirmAction。
                  setUpgradeOpen(false);
                  setUpgradeConfirm(true);
                }}
              />
            </Row>
          }
        >
          <Stack gap={3}>
            <Banner
              tone="neutral"
              title={zh.agent.remoteUpgradeCadenceTitle}
              description={zh.agent.remoteUpgradeCadence}
            />
            <KeyValue
              items={[
                { key: zh.agent.version, value: version ?? zh.agent.notReported, mono: true },
                { key: zh.agent.remoteUpgradeLatest, value: latest.version, mono: true },
                { key: zh.agent.remoteUpgradePackage, value: latest.url, mono: true },
                { key: zh.agent.remoteUpgradeSha, value: latest.sha256, mono: true, copyValue: latest.sha256 },
              ]}
            />
          </Stack>
        </Drawer>
      ) : null}

      {upgradeConfirm && latest ? (
        <ConfirmAction
          open
          action={action('agent.remoteUpgrade')}
          title={zh.agent.remoteUpgradeTitle}
          body={zh.agent.remoteUpgradeBody}
          confirmLabel={zh.agent.remoteUpgradeConfirm}
          targetName={latest.version}
          nameLabel={fmt(zh.agent.remoteUpgradeNameLabel, { version: latest.version })}
          onCancel={() => setUpgradeConfirm(false)}
          onConfirm={async () => {
            try {
              await confirmRemoteUpgrade();
            } catch {
              // 失败信息由页面级 Banner（upgradeError）展示，确认框直接关闭。
            } finally {
              setUpgradeConfirm(false);
            }
          }}
        />
      ) : null}
      {rollbackConfirm && previous ? (
        <ConfirmAction
          open
          action={action('agent.rollback')}
          title={zh.agent.rollbackTitle}
          body={fmt(zh.agent.rollbackBody, {
            hub: hubName,
            from: version ?? zh.agent.notReported,
            to: previous.version,
          })}
          confirmLabel={zh.agent.rollbackConfirm}
          targetName={previous.version}
          nameLabel={fmt(zh.agent.rollbackNameLabel, { version: previous.version })}
          onCancel={() => setRollbackConfirm(false)}
          onConfirm={async () => {
            try {
              await confirmRollback();
            } catch {
              // 失败信息由页面级 Banner（upgradeError）展示，确认框直接关闭。
            } finally {
              setRollbackConfirm(false);
            }
          }}
        />
      ) : null}
      {rotateConfirm ? (
        <ConfirmAction
          open
          action={action('agent.rotateToken')}
          title={zh.agent.rotateTokenTitle}
          body={zh.agent.rotateTokenBody}
          confirmLabel={zh.agent.rotateTokenConfirm}
          onCancel={() => setRotateConfirm(false)}
          onConfirm={async () => {
            try {
              await confirmRotateToken();
            } catch {
              // 失败信息由页面级 Banner（upgradeError）展示，确认框直接关闭。
            } finally {
              setRotateConfirm(false);
            }
          }}
        />
      ) : null}
    </>
  );
}
