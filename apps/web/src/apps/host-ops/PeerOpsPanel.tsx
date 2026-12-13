import { useEffect, useMemo, useState } from 'react';
import { useQuery, useQueryClient } from '@tanstack/react-query';
import type { AgentState } from '@khc/contracts';
import { useHubChannelsContext } from '../../app/HubChannelsProvider';
import { createBootstrapCommand } from '../../data/agent';
import { refreshHubRuntime } from '../../data/queries';
import {
  clientConfigText,
  parseWireGuardStatus,
  runWireGuardAction,
  type WgPeer,
} from '../../data/wireguard';
import {
  HostOpsQueryError,
  MIN_PEER_SELF_UPGRADE_VERSION,
  applyHostOpsConfig,
  cachedHostOpsStatus,
  callHostOps,
  compareVersions,
  hostOpsConfigQueryOptions,
  hostOpsQueryKey,
  normalizeHubKey,
  normalizeOnboard,
  normalizeProbe,
  normalizeStatus,
  normalizeVersion,
  onboardHostOps,
  peerHostAddress,
  probeHostOps,
  resolvePublishedKhcHostAsset,
  upgradePeerScript,
  type HostOpsError,
  type HostOpsHubKey,
  type HostOpsOnboard,
  type HostOpsProbe,
  type HostOpsProcess,
  type HostOpsResult,
} from '../../data/hostOps';
import { action, actionLabel } from '../../registry/actions';
import { AdvancedSection } from '../../patterns';
import {
  Banner,
  Button,
  Card,
  Checkbox,
  CodeBlock,
  Drawer,
  KeyValue,
  Row,
  Segmented,
  Skeleton,
  Stack,
  Steps,
  downloadTextFile,
  useToast,
  type StepItem,
} from '../../ui';
import { zh, fmt } from '../../i18n/zh';
import { formatBytes, formatDuration, formatPercent, formatRelativeTime } from '../../i18n/format';
import { StatusBar, type StatusTile } from './StatusBar';
import { servicesTile } from './serviceStatus';
import { pickFailedUnits } from '../../data/failedUnits';
import {
  KeyAddForm,
  KeysSegment,
  ProcessesSegment,
  ServicesSegment,
  SvcLogsPanel,
  processStartTime,
} from './OpsSegments';
import { SwapTuneDrawerBody, TuneSegment } from './TuneSegment';
import { ListeningSegment } from './ListeningSegment';
import { HostOpsErrorBanner, OpsConfirm, hostOpsErrorTitle } from './Common';
import { lookupProcessGuide } from './serviceGuide';

/** Peer 进程段只看内存占用前 N 个（主人 2026-11-30 定的 Peer 范围：只读、不提供结束进程）。 */
const PEER_PROCESS_TOP = 10;
const CHANNEL_BLOCKED_CODES = new Set([
  'E_HOSTKEY_CHANGED',
  'E_SSH_DENIED',
  'E_SCRIPT_MISSING',
  'E_RUNTIME_MISSING',
  'E_SSH_TIMEOUT',
  'E_UNREACHABLE',
  'E_NOT_ONBOARDED',
]);

/** Peer snapshot 失败时携带完整信封，便于读取 expectedVersion / updateRequired。 */
class PeerSnapshotError extends HostOpsQueryError {
  readonly result: HostOpsResult<unknown>;

  constructor(result: HostOpsResult<unknown>) {
    super(result.error);
    this.result = result;
  }
}

function toHostOpsError(error: unknown): HostOpsError | null {
  if (!error) return null;
  if (error instanceof HostOpsQueryError) return error.hostOpsError;
  return {
    code: 'request_failed',
    message: error instanceof Error ? error.message : String(error),
    details: null,
  };
}

/**
 * WireGuard Peer 抽屉「运维」标签：
 * - 未接入：接入命令 / 检查连接 / 核对指纹 / 保存并 apply；
 * - 已接入：状态带 + 「服务 / 进程 / 清理与优化 / SSH 公钥」四段（复用 Hub 运维组件，target = Peer）。
 *   打开标签只自动拉一次状态（React Query 30s 缓存去重，StrictMode 双挂载不会双发），
 *   之后只有顶部唯一的「刷新」会重拉：状态 + 该 Peer 名下所有 host-ops 查询一起失效。
 *   二级内容（日志、进程详情、加公钥、Swap）叠一层 Drawer；L2 确认在抽屉内原地展开，不叠 Dialog。
 */
export function PeerOpsPanel({
  hubId,
  peer,
  offlineReason,
  channelReadOnly = false,
}: {
  hubId: string;
  peer: WgPeer;
  offlineReason?: string;
  channelReadOnly?: boolean;
}) {
  const queryClient = useQueryClient();
  const toast = useToast();
  const configQuery = useQuery(hostOpsConfigQueryOptions(hubId));
  // 运维缓存状态来自打开页面时的一次性 /state 探测（不随 10s 快照轮询）。
  const { stateQuery } = useHubChannelsContext();
  const liveState = stateQuery.data?.state as unknown as AgentState | undefined;

  const config = configQuery.data?.config ?? { peers: {} };
  const peerConfig = config.peers[peer.name];
  const cached = useMemo(
    () => cachedHostOpsStatus(liveState, peer.name),
    [liveState, peer.name],
  );
  const stateExpectedVersion = useMemo(() => {
    const adapter = liveState?.adapters?.find(
      (item) => item.name === 'host-ops',
    );
    const status = (adapter?.status ?? {}) as Record<string, unknown>;
    const value = status.expectedVersion ?? status.scriptVersion;
    return typeof value === 'string' && value.trim() ? value : null;
  }, [liveState]);

  const [localOnboarded, setLocalOnboarded] = useState(false);
  const [reOnboarding, setReOnboarding] = useState(false);
  const onboarded = localOnboarded || Boolean(peerConfig?.hostKey);
  const wgStatus = useMemo(
    () => parseWireGuardStatus(liveState?.adapters ?? []),
    [liveState],
  );
  const peerWgRuntime = useMemo(
    () => wgStatus?.peers.find((item) => item.name === peer.name) ?? null,
    [wgStatus, peer.name],
  );
  const [withWireGuard, setWithWireGuard] = useState(
    () => peerWgRuntime?.online === false,
  );
  const [wgToggleDirty, setWgToggleDirty] = useState(false);
  useEffect(() => {
    if (!wgToggleDirty && !reOnboarding) {
      setWithWireGuard(peerWgRuntime?.online === false);
    }
  }, [peerWgRuntime?.online, reOnboarding, wgToggleDirty]);
  const host = peerConfig?.host || peerHostAddress(peer.allowedIps);
  const port = peerConfig?.port ?? 22;
  const user = peerConfig?.user ?? 'khcops';
  const context = fmt(zh.hostOps.contextPeer, { peer: peer.name });
  const offline = Boolean(offlineReason) || channelReadOnly;

  // snapshot：一次 SSH 返回 version + status，避免写锁/多次往返（#48）。
  const statusKey = hostOpsQueryKey(hubId, peer.name, 'snapshot', {});
  const statusQuery = useQuery({
    queryKey: statusKey,
    queryFn: async () => {
      const result = await callHostOps(hubId, peer.name, 'snapshot');
      if (!result.ok) throw new PeerSnapshotError(result);
      return result;
    },
    enabled: onboarded && !offline,
    staleTime: 30_000,
  });
  const snapshot = statusQuery.data;
  const failedResult =
    statusQuery.error instanceof PeerSnapshotError ? statusQuery.error.result : null;
  const latestResult = statusQuery.isError ? failedResult : snapshot ?? null;
  const status = snapshot ? normalizeStatus(snapshot.data) : cached?.status ?? null;
  const version = snapshot ? normalizeVersion(snapshot.data) : null;
  const fetchedAt = snapshot ? statusQuery.dataUpdatedAt : cached?.fetchedAt ?? null;
  const statusError = statusQuery.isError ? toHostOpsError(statusQuery.error) : null;
  const statusLoading = statusQuery.isFetching;

  type PeerSeg = 'services' | 'processes' | 'listening' | 'tune' | 'keys';
  const [segment, setSegment] = useState<PeerSeg>('services');
  const [keysUser, setKeysUser] = useState<string>('root');
  const peerKeyUserOptions = useMemo(
    () =>
      user && user !== 'root'
        ? [
            { value: 'root', label: zh.hostOps.keys.userRoot },
            { value: user, label: fmt(zh.hostOps.keys.userChannel, { user }) },
          ]
        : undefined,
    [user],
  );
  const [showAccess, setShowAccess] = useState(false);
  const [sub, setSub] = useState<
    | null
    | { kind: 'logs'; unit: string; user?: string | null }
    | { kind: 'process'; process: HostOpsProcess; hostUptime: number | null }
    | { kind: 'key-add' }
    | { kind: 'swap' }
  >(null);

  const [onboard, setOnboard] = useState<HostOpsOnboard | null>(null);
  const [bootstrapCommands, setBootstrapCommands] = useState<{
    install?: string;
    installScript?: string;
    uninstall?: string;
    uninstallScript?: string;
  }>({});
  const [hubKey, setHubKey] = useState<HostOpsHubKey | null>(null);
  const [onboardLoading, setOnboardLoading] = useState(false);
  const [onboardError, setOnboardError] = useState<HostOpsError | null>(null);
  const [showUninstall, setShowUninstall] = useState(false);
  const [showDisconnectConfirm, setShowDisconnectConfirm] = useState(false);
  const [disconnectError, setDisconnectError] = useState<HostOpsError | null>(null);
  const [showUpdate, setShowUpdate] = useState(false);
  const [showUpgradeConfirm, setShowUpgradeConfirm] = useState(false);
  const [upgradeError, setUpgradeError] = useState<HostOpsError | null>(null);

  const [probe, setProbe] = useState<HostOpsProbe | null>(null);
  const [probeLoading, setProbeLoading] = useState(false);
  const [probeError, setProbeError] = useState<HostOpsError | null>(null);
  const [confirming, setConfirming] = useState(false);
  const [applyError, setApplyError] = useState<HostOpsError | null>(null);

  const readOnly = version?.root === false;
  const versionValue =
    version?.version ??
    latestResult?.scriptVersion ??
    latestResult?.v ??
    status?.version ??
    cached?.version ??
    null;
  const expectedVersion =
    onboard?.scriptVersion ?? latestResult?.expectedVersion ?? stateExpectedVersion;
  const scriptOld =
    latestResult?.updateRequired === true ||
    statusError?.code === 'E_SCRIPT_OLD' ||
    Boolean(
      versionValue &&
        expectedVersion &&
        compareVersions(versionValue, expectedVersion) < 0,
    );
  const supportsSelfUpgrade = Boolean(
    versionValue && compareVersions(versionValue, MIN_PEER_SELF_UPGRADE_VERSION) >= 0,
  );
  const canOneClickUpgrade = Boolean(
    scriptOld && supportsSelfUpgrade && expectedVersion && !offline && !readOnly,
  );

  /** 顶部唯一刷新：重拉状态，并失效该 Peer 名下所有 host-ops 查询（当前分段会立即重读）。 */
  const refreshAll = () => {
    if (offline) return;
    void queryClient.invalidateQueries({ queryKey: ['hubs', hubId, 'host-ops', peer.name] });
  };
  /** 分段写操作成功后只刷新状态带（Peer 不触发 Hub 的 live.refresh）。 */
  const refreshStatus = () => {
    if (offline) return;
    void queryClient.invalidateQueries({ queryKey: statusKey, exact: true });
  };

  const generate = async (options?: { includeWireGuard?: boolean }): Promise<boolean> => {
    if (!host) {
      setOnboardError({
        code: 'E_BAD_REQUEST',
        message: zh.hostOps.commandMissing,
        details: null,
      });
      return false;
    }
    setOnboardLoading(true);
    setOnboardError(null);
    try {
      const targetVersion =
        latestResult?.expectedVersion ?? stateExpectedVersion ?? null;
      const asset = await resolvePublishedKhcHostAsset(targetVersion);
      let onboardResult = await onboardHostOps(hubId, {
        host,
        port,
        user,
        ...(asset ?? {}),
      });
      if (!onboardResult.ok && asset && onboardResult.error?.code === 'E_BAD_REQUEST') {
        onboardResult = await onboardHostOps(hubId, { host, port, user });
      }
      if (!onboardResult.ok) {
        setOnboardError(onboardResult.error);
        return false;
      }
      const normalized = normalizeOnboard(onboardResult.data);
      if (!normalized) {
        setOnboardError({
          code: 'E_UNKNOWN',
          message: zh.hostOps.onboardFailed,
          details: null,
        });
        return false;
      }

      const baseInstall = normalized.installScript || normalized.installCommand;
      const baseUninstall = normalized.uninstallScript || normalized.uninstallCommand;
      let combinedInstall = baseInstall;
      const includeWg =
        options?.includeWireGuard ?? ((!onboarded || reOnboarding) && withWireGuard);
      if (includeWg) {
        const wgEnv = await runWireGuardAction(hubId, 'peer_install_script', {
          peer: peer.name,
        });
        const wgScript = wgEnv.ok ? clientConfigText(wgEnv) : '';
        if (!wgScript) {
          const wgErrCode = wgEnv.error?.code;
          const wgMessage =
            wgErrCode === 'not_applied' || wgErrCode === 'peer_not_found'
              ? zh.hostOps.wgNeedApply
              : wgEnv.error?.message || zh.hostOps.wgScriptMissing;
          setOnboardError({
            code: 'E_WG_SCRIPT',
            message: wgMessage,
            details: wgErrCode ? `wireguard_error: ${wgErrCode}` : null,
          });
          return false;
        }
        const tailBody = baseInstall.replace(/^#![^\n]*\n/, '').trimStart();
        combinedInstall = `${wgScript.trimEnd()}\n\n${tailBody}`;
      }

      const [installBoot, uninstallBoot] = await Promise.allSettled([
        createBootstrapCommand({
          script: combinedInstall,
          kind: 'peer-onboard',
          nodeId: hubId,
          sudo: true,
        }),
        createBootstrapCommand({
          script: baseUninstall,
          kind: 'peer-uninstall',
          nodeId: hubId,
          sudo: true,
        }),
      ]);

      setOnboard(normalized);
      setBootstrapCommands({
        install:
          installBoot.status === 'fulfilled'
            ? installBoot.value.command
            : includeWg
              ? combinedInstall
              : normalized.installCommand,
        installScript: combinedInstall,
        uninstall:
          uninstallBoot.status === 'fulfilled'
            ? uninstallBoot.value.command
            : normalized.uninstallCommand,
        uninstallScript: baseUninstall,
      });
      setHubKey(normalizeHubKey(onboardResult.data));
      return true;
    } finally {
      setOnboardLoading(false);
    }
  };

  const startReOnboard = () => {
    setReOnboarding(true);
    setWgToggleDirty(false);
    setWithWireGuard(true);
    setOnboard(null);
    setBootstrapCommands({});
    setProbe(null);
    setOnboardError(null);
    setProbeError(null);
    setApplyError(null);
    setShowUninstall(false);
    setShowUpdate(false);
  };

  const checkConnection = async () => {
    setProbeLoading(true);
    setProbeError(null);
    try {
      const result = await probeHostOps(hubId, { host, port });
      if (!result.ok) {
        setProbeError(result.error);
        return;
      }
      const normalized = normalizeProbe(result.data);
      if (!normalized) {
        setProbeError({
          code: 'E_UNKNOWN',
          message: zh.hostOps.fingerprintMissing,
          details: null,
        });
        return;
      }
      setProbe(normalized);
    } finally {
      setProbeLoading(false);
    }
  };

  const confirmFingerprint = async () => {
    if (!probe) return;
    setConfirming(true);
    setApplyError(null);
    try {
      const nextConfig = {
        peers: {
          ...config.peers,
          [peer.name]: {
            enabled: true,
            host,
            port,
            user,
            hostKey: probe.hostKey || probe.fingerprint,
          },
        },
      };
      const result = await applyHostOpsConfig(hubId, nextConfig);
      if (!result.ok) {
        setApplyError(result.error);
        return;
      }
      setLocalOnboarded(true);
      setReOnboarding(false);
      setProbe(null);
      toast.show({ message: zh.hostOps.onboardSuccess });
      await refreshHubRuntime(queryClient, hubId, { force: true, apps: ['host-ops'] });
      // 接入后 onboarded 变真，状态查询自动拉一次；这里不再手动重复请求。
      void configQuery.refetch();
    } finally {
      setConfirming(false);
    }
  };

  const toggleUninstall = async () => {
    if (showUninstall) {
      setShowUninstall(false);
      return;
    }
    setShowUninstall(true);
    if (!onboard) await generate({ includeWireGuard: false });
  };

  const toggleUpdate = async () => {
    if (showUpdate) {
      setShowUpdate(false);
      return;
    }
    setShowUpdate(true);
    if (!onboard) await generate({ includeWireGuard: false });
  };

  const runOneClickUpgrade = async () => {
    if (!expectedVersion) {
      const missing: HostOpsError = {
        code: 'E_SIGNATURE_MISSING',
        message: fmt(zh.hostOps.upgradeSignatureMissing, { version: '' }),
        details: null,
      };
      setUpgradeError(missing);
      throw new Error(hostOpsErrorTitle(missing));
    }
    setUpgradeError(null);
    const result = await upgradePeerScript(hubId, peer.name, expectedVersion);
    if (!result.ok) {
      const err = result.error ?? {
        code: 'E_UNKNOWN',
        message: zh.common.actionFailed,
        details: null,
      };
      setUpgradeError(err);
      throw new Error(hostOpsErrorTitle(err));
    }
    const targetVersion = result.data?.toVersion || result.v || expectedVersion;
    setShowUpgradeConfirm(false);
    setShowUpdate(false);
    toast.show({ message: fmt(zh.hostOps.upgradeSuccess, { version: targetVersion }) });
    refreshAll();
  };

  const disconnectPeerHostOps = async () => {
    setDisconnectError(null);
    const { [peer.name]: _removed, ...restPeers } = config.peers;
    const result = await applyHostOpsConfig(hubId, { peers: restPeers });
    if (!result.ok) {
      const err = result.error ?? {
        code: 'E_UNKNOWN',
        message: zh.hostOps.disconnectFailed,
        details: null,
      };
      setDisconnectError(err);
      throw new Error(hostOpsErrorTitle(err));
    }
    setLocalOnboarded(false);
    setReOnboarding(false);
    setShowDisconnectConfirm(false);
    setShowUninstall(false);
    setShowUpdate(false);
    setShowAccess(false);
    setOnboard(null);
    setBootstrapCommands({});
    setProbe(null);
    setOnboardError(null);
    setProbeError(null);
    setApplyError(null);
    queryClient.removeQueries({ queryKey: ['hubs', hubId, 'host-ops', peer.name] });
    toast.show({ message: zh.hostOps.disconnectSuccess });
    await Promise.all([
      configQuery.refetch(),
      refreshHubRuntime(queryClient, hubId, { force: true, apps: ['host-ops'] }),
    ]);
  };

  if (configQuery.isLoading) {
    return (
      <Stack gap={3}>
        <Skeleton height={80} />
        <Skeleton height={160} />
      </Stack>
    );
  }

  if (configQuery.error) {
    return (
      <Banner
        tone="danger"
        title={zh.hostOps.onboardFailed}
        description={(configQuery.error as Error).message}
        action={
          <Button label={zh.common.retry} size="sm" onClick={() => void configQuery.refetch()} />
        }
      />
    );
  }

  if (!onboarded || reOnboarding) {
    const stepItems: StepItem[] = [
      {
        label: zh.hostOps.generateCommand,
        state: onboard ? 'done' : onboardLoading ? 'running' : 'todo',
      },
      {
        label: zh.hostOps.stepRun,
        state: probe ? 'done' : 'todo',
      },
      {
        label: zh.hostOps.stepCheck,
        state: probeLoading || confirming ? 'running' : 'todo',
      },
    ];
    const displayedInstall = bootstrapCommands.install || onboard?.installCommand || '';
    const fullInstall = bootstrapCommands.installScript || onboard?.installCommand || '';
    const displayedUninstall = bootstrapCommands.uninstall || onboard?.uninstallCommand || '';
    const fullUninstall = bootstrapCommands.uninstallScript || onboard?.uninstallCommand || '';
    return (
      <Stack gap={4}>
        <Card title={reOnboarding ? zh.hostOps.reOnboardTitle : zh.hostOps.onboardTitle}>
          <Stack gap={3}>
            <Banner
              tone="info"
              title={reOnboarding ? zh.hostOps.reOnboardIntro : zh.hostOps.intro}
              description={zh.hostOps.onboardNote}
            />
            <Steps items={stepItems} />
            <Checkbox
              checked={withWireGuard}
              onChange={(checked) => {
                setWgToggleDirty(true);
                setWithWireGuard(checked);
                setOnboard(null);
                setBootstrapCommands({});
              }}
              label={zh.hostOps.withWireGuardLabel}
              description={zh.hostOps.withWireGuardHelp}
            />
            {!onboard ? (
              <Row gap={2} wrap>
                <Button
                  label={
                    onboardLoading ? zh.hostOps.generating : zh.hostOps.generateCommand
                  }
                  icon="terminal"
                  variant="primary"
                  loading={onboardLoading}
                  onClick={() => void generate()}
                />
                {onboarded && reOnboarding ? (
                  <Button
                    label={zh.hostOps.cancelReOnboard}
                    variant="ghost"
                    onClick={() => {
                      setReOnboarding(false);
                      setOnboardError(null);
                      setProbeError(null);
                    }}
                  />
                ) : null}
              </Row>
            ) : (
              <>
                <CodeBlock code={displayedInstall} label={zh.hostOps.installCommand} />
                {bootstrapCommands.install && bootstrapCommands.install !== fullInstall ? (
                  <p className="ui-field-help">{zh.agent.bootstrapTtlHint}</p>
                ) : null}
                <KeyValue
                  items={[
                    { key: zh.hostOps.hostAddress, value: `${host}:${port}`, mono: true },
                    { key: zh.hostOps.hostUser, value: user, mono: true },
                    ...(hubKey
                      ? [
                          {
                            key: zh.hostOps.hubKeyFingerprint,
                            value: hubKey.fingerprint || '—',
                            mono: true,
                          },
                          {
                            key: zh.hostOps.hubPublicKey,
                            value: hubKey.publicKey,
                            mono: true,
                            mode: 'middle' as const,
                            copyValue: hubKey.publicKey,
                          },
                        ]
                      : []),
                    ...(onboard.scriptVersion
                      ? [
                          {
                            key: zh.hostOps.scriptVersion,
                            value: onboard.scriptVersion,
                            mono: true,
                          },
                        ]
                      : []),
                  ]}
                />
                <Row gap={2} wrap>
                  <Button
                    label={
                      probeLoading
                        ? zh.hostOps.checking
                        : reOnboarding
                          ? zh.hostOps.checkAndUpdateFingerprint
                          : zh.hostOps.checkConnection
                    }
                    icon="refresh"
                    loading={probeLoading}
                    onClick={() => void checkConnection()}
                  />
                  <Button
                    label={zh.agent.downloadScript}
                    icon="download"
                    variant="ghost"
                    onClick={() =>
                      downloadTextFile(fullInstall, `khc-host-onboard-${peer.name}.sh`)
                    }
                  />
                  <Button
                    label={zh.hostOps.uninstallCommand}
                    variant="ghost"
                    onClick={() => void toggleUninstall()}
                  />
                  {onboarded && reOnboarding ? (
                    <Button
                      label={zh.hostOps.cancelReOnboard}
                      variant="ghost"
                      onClick={() => {
                        setReOnboarding(false);
                        setOnboardError(null);
                        setProbeError(null);
                      }}
                    />
                  ) : null}
                </Row>
                {fullInstall !== displayedInstall ? (
                  <AdvancedSection title={zh.agent.viewFullScript}>
                    <CodeBlock code={fullInstall} label={zh.hostOps.installCommand} />
                  </AdvancedSection>
                ) : null}
              </>
            )}
            {onboardError ? (
              <HostOpsErrorBanner
                error={onboardError}
                title={onboardError.code === 'E_WG_SCRIPT' ? onboardError.message : undefined}
              />
            ) : null}
          </Stack>
        </Card>

        {probe ? (
          <Card title={zh.hostOps.fingerprintTitle}>
            <Stack gap={3}>
              <Banner tone="warn" title={zh.hostOps.fingerprintHint} />
              <KeyValue
                items={[
                  {
                    key: zh.hostOps.hubKeyFingerprint,
                    value: probe.fingerprint || '—',
                    mono: true,
                    copyValue: probe.fingerprint || undefined,
                  },
                  { key: zh.hostOps.algorithm, value: probe.algorithm || '—', mono: true },
                  {
                    key: zh.hostOps.hostKey,
                    value: probe.hostKey || '—',
                    mono: true,
                    mode: 'middle',
                    copyValue: probe.hostKey || undefined,
                  },
                ]}
              />
              <Row gap={2}>
                <Button
                  label={zh.hostOps.confirmFingerprint}
                  variant="primary"
                  loading={confirming}
                  disabled={confirming || Boolean(offlineReason) || !host}
                  disabledReason={
                    !host ? zh.hostOps.commandMissing : offlineReason
                  }
                  onClick={() => void confirmFingerprint()}
                />
              </Row>
            </Stack>
          </Card>
        ) : null}

        {probeError ? <HostOpsErrorBanner error={probeError} /> : null}
        {applyError ? (
          <HostOpsErrorBanner error={applyError} onRetry={() => void confirmFingerprint()} />
        ) : null}
        {showUninstall && onboard ? (
          <Card title={zh.hostOps.uninstallCommand}>
            <Stack gap={3}>
              <Banner tone="warn" title={zh.hostOps.uninstallHint} />
              <CodeBlock
                code={displayedUninstall}
                label={zh.hostOps.uninstallCommand}
              />
              <Row gap={2}>
                <Button
                  label={zh.agent.downloadScript}
                  icon="download"
                  size="sm"
                  onClick={() =>
                    downloadTextFile(fullUninstall, `khc-host-uninstall-${peer.name}.sh`)
                  }
                />
              </Row>
              {fullUninstall !== displayedUninstall ? (
                <AdvancedSection title={zh.agent.viewFullScript}>
                  <CodeBlock code={fullUninstall} label={zh.hostOps.uninstallCommand} />
                </AdvancedSection>
              ) : null}
            </Stack>
          </Card>
        ) : null}
      </Stack>
    );
  }

  const versionText = versionValue ?? zh.hostOps.peer.notRead;
  const dataTime = fetchedAt
    ? formatRelativeTime(Math.floor(fetchedAt / 1000))
    : zh.hostOps.neverFetched;
  // 写按钮统一禁用原因（审计 apps-ops 09）：离线 > 控制面只读 > 无 root > 脚本过旧（Agent 会拒绝）。
  const writeDisabledReason =
    offlineReason ??
    (channelReadOnly ? zh.channels.controlFailed : undefined) ??
    (readOnly ? zh.hostOps.noPriv : undefined) ??
    (scriptOld ? zh.hostOps.scriptOld : undefined);
  const channelBlockedError =
    statusError && CHANNEL_BLOCKED_CODES.has(statusError.code) ? statusError : null;
  const segmentHost = {
    hubId,
    target: peer.name,
    disabled: offline || Boolean(channelBlockedError),
    hideRefresh: true,
    writeDisabledReason,
    confirmInline: true,
    onAfterWrite: refreshStatus,
  };
  const ops = status?.ops ?? null;
  const diskPercent = ops?.disks?.[0]?.percent ?? null;
  const tiles: StatusTile[] = [
    {
      key: 'cpu',
      label: zh.ops.cpu,
      value: formatPercent(ops?.cpu?.usagePercent),
      tone: (ops?.cpu?.usagePercent ?? 0) >= 90 ? 'danger' : 'neutral',
    },
    {
      key: 'mem',
      label: zh.ops.mem,
      value: formatPercent(ops?.mem?.percent),
      tone: (ops?.mem?.percent ?? 0) >= 90 ? 'danger' : 'neutral',
      onClick: () => setSegment('processes'),
    },
    {
      key: 'disk',
      label: zh.ops.disk,
      value: formatPercent(diskPercent),
      tone: (diskPercent ?? 0) >= 85 ? 'warn' : 'neutral',
      onClick: () => setSegment('tune'),
    },
    {
      key: 'services',
      label: zh.hostOps.services,
      ...servicesTile(pickFailedUnits(ops, undefined)),
      onClick: () => setSegment('services'),
    },
    {
      key: 'uptime',
      label: zh.hostOps.uptimeTile,
      value: status?.uptime ? formatDuration(status.uptime) : zh.hostOps.peer.notRead,
      tone: 'neutral',
    },
  ];
  const activeGuide = sub?.kind === 'process' ? lookupProcessGuide(sub.process) : null;

  return (
    <Stack gap={4}>
      <Row gap={2} wrap>
        <span className="ui-text-muted" style={{ fontSize: 13, flex: 1 }}>
          {fmt(zh.hostOps.peer.meta, { version: versionText, time: dataTime })}
        </span>
        <Button
          label={statusLoading ? zh.hostOps.statusFetching : zh.hostOps.peer.refresh}
          icon="refresh"
          size="sm"
          loading={statusLoading}
          disabled={offline}
          disabledReason={offline ? offlineReason ?? zh.channels.controlFailed : undefined}
          onClick={refreshAll}
        />
        <Button
          label={showAccess ? zh.hostOps.peer.accessHide : zh.hostOps.peer.access}
          size="sm"
          variant="ghost"
          onClick={() => setShowAccess((v) => !v)}
        />
      </Row>

      {offline ? (
        <Banner tone="warn" title={offlineReason ?? zh.channels.controlFailed} />
      ) : null}

      {showAccess ? (
        <Card title={zh.hostOps.peer.access}>
          <Stack gap={3}>
            <KeyValue
              items={[
                { key: zh.hostOps.hostAddress, value: `${host}:${port}`, mono: true },
                { key: zh.hostOps.hostUser, value: user, mono: true },
                { key: zh.hostOps.scriptVersion, value: versionText, mono: true },
              ]}
            />
            <Row gap={2} wrap>
              {canOneClickUpgrade ? (
                <>
                  <Button
                    label={zh.hostOps.upgradeScript}
                    size="sm"
                    variant="primary"
                    onClick={() => {
                      setUpgradeError(null);
                      setShowUpgradeConfirm(true);
                    }}
                  />
                  <Button
                    label={zh.hostOps.manualUpdateCommand}
                    size="sm"
                    variant="ghost"
                    onClick={() => void toggleUpdate()}
                  />
                </>
              ) : (
                <Button label={zh.hostOps.updateCommand} size="sm" onClick={() => void toggleUpdate()} />
              )}
              <Button
                label={actionLabel(action('hostOps.peerReonboard'))}
                icon="refresh"
                size="sm"
                onClick={startReOnboard}
              />
              <Button
                label={zh.hostOps.uninstallCommand}
                size="sm"
                variant="ghost"
                onClick={() => void toggleUninstall()}
              />
              <Button
                label={zh.hostOps.disconnectAction}
                size="sm"
                variant="danger-text"
                disabled={offline}
                disabledReason={offlineReason}
                onClick={() => {
                  setDisconnectError(null);
                  setShowDisconnectConfirm(true);
                }}
              />
            </Row>
          </Stack>
        </Card>
      ) : null}

      {readOnly ? <Banner tone="warn" title={zh.hostOps.noPriv} /> : null}
      {onboardError ? <HostOpsErrorBanner error={onboardError} /> : null}
      {scriptOld ? (
        <Banner
          tone="warn"
          title={zh.hostOps.scriptOld}
          description={
            supportsSelfUpgrade
              ? expectedVersion && versionValue
                ? fmt(zh.hostOps.scriptOldUpgradeDesc, {
                    current: versionValue,
                    expected: expectedVersion,
                  })
                : expectedVersion
                  ? fmt(zh.hostOps.expectedVersion, { version: expectedVersion })
                  : undefined
              : versionValue && expectedVersion
                ? fmt(zh.hostOps.scriptOldLegacyDesc, {
                    current: versionValue,
                    expected: expectedVersion,
                  })
                : expectedVersion
                  ? fmt(zh.hostOps.expectedVersion, { version: expectedVersion })
                  : undefined
          }
          action={
            supportsSelfUpgrade ? (
              <Row gap={2} wrap>
                <Button
                  label={zh.hostOps.upgradeScript}
                  size="sm"
                  variant="primary"
                  disabled={!canOneClickUpgrade}
                  disabledReason={
                    offlineReason ??
                    (channelReadOnly ? zh.channels.controlFailed : undefined) ??
                    (readOnly ? zh.hostOps.noPriv : undefined) ??
                    (!expectedVersion
                      ? fmt(zh.hostOps.upgradeSignatureMissing, { version: '' })
                      : undefined)
                  }
                  onClick={() => {
                    setUpgradeError(null);
                    setShowUpgradeConfirm(true);
                  }}
                />
                <Button
                  label={zh.hostOps.manualUpdateCommand}
                  size="sm"
                  variant="ghost"
                  onClick={() => void toggleUpdate()}
                />
              </Row>
            ) : (
              <Button label={zh.hostOps.updateCommand} size="sm" onClick={() => void toggleUpdate()} />
            )
          }
        />
      ) : null}
      {showUpgradeConfirm && scriptOld && supportsSelfUpgrade && expectedVersion ? (
        <OpsConfirm
          inline
          action={action('hostOps.peerUpgradeScript')}
          title={fmt(zh.hostOps.upgradeConfirmTitle, {
            peer: peer.name,
            version: expectedVersion,
          })}
          body={fmt(zh.hostOps.upgradeConfirmBody, {
            current: versionValue ?? '—',
            version: expectedVersion,
          })}
          confirmLabel={zh.hostOps.upgradeConfirmLabel}
          onCancel={() => setShowUpgradeConfirm(false)}
          onConfirm={runOneClickUpgrade}
        />
      ) : null}
      {upgradeError && !showUpgradeConfirm ? (
        <HostOpsErrorBanner
          error={upgradeError}
          onRetry={
            canOneClickUpgrade
              ? () => {
                  setUpgradeError(null);
                  setShowUpgradeConfirm(true);
                }
              : undefined
          }
          retryLabel={zh.hostOps.upgradeScript}
        />
      ) : null}
      {showUpdate && onboard ? (
        <Card title={zh.hostOps.updateCommand}>
          <Stack gap={2}>
            <CodeBlock
              code={bootstrapCommands.install || onboard.installCommand}
              label={zh.hostOps.installCommand}
            />
            <Row gap={2}>
              <Button
                label={zh.agent.downloadScript}
                icon="download"
                size="sm"
                onClick={() =>
                  downloadTextFile(
                    bootstrapCommands.installScript || onboard.installCommand,
                    `khc-host-update-${peer.name}.sh`,
                  )
                }
              />
            </Row>
            {bootstrapCommands.installScript &&
            bootstrapCommands.installScript !== (bootstrapCommands.install || onboard.installCommand) ? (
              <AdvancedSection title={zh.agent.viewFullScript}>
                <CodeBlock code={bootstrapCommands.installScript} label={zh.hostOps.installCommand} />
              </AdvancedSection>
            ) : null}
          </Stack>
        </Card>
      ) : null}
      {showUninstall && onboard ? (
        <Card title={zh.hostOps.uninstallCommand}>
          <Stack gap={3}>
            <Banner tone="warn" title={zh.hostOps.uninstallHint} />
            <CodeBlock
              code={bootstrapCommands.uninstall || onboard.uninstallCommand}
              label={zh.hostOps.uninstallCommand}
            />
            <Row gap={2} wrap>
              <Button
                label={zh.agent.downloadScript}
                icon="download"
                size="sm"
                onClick={() =>
                  downloadTextFile(
                    bootstrapCommands.uninstallScript || onboard.uninstallCommand,
                    `khc-host-uninstall-${peer.name}.sh`,
                  )
                }
              />
              <Button
                label={zh.hostOps.disconnectAfterUninstall}
                size="sm"
                variant="danger"
                disabled={offline}
                disabledReason={offlineReason}
                onClick={() => {
                  setDisconnectError(null);
                  setShowDisconnectConfirm(true);
                }}
              />
            </Row>
            {bootstrapCommands.uninstallScript &&
            bootstrapCommands.uninstallScript !==
              (bootstrapCommands.uninstall || onboard.uninstallCommand) ? (
              <AdvancedSection title={zh.agent.viewFullScript}>
                <CodeBlock
                  code={bootstrapCommands.uninstallScript}
                  label={zh.hostOps.uninstallCommand}
                />
              </AdvancedSection>
            ) : null}
          </Stack>
        </Card>
      ) : null}
      {showDisconnectConfirm ? (
        <OpsConfirm
          inline
          danger
          action={action('hostOps.peerDisconnect')}
          title={fmt(zh.hostOps.disconnectTitle, { peer: peer.name })}
          body={zh.hostOps.disconnectBody}
          confirmLabel={zh.hostOps.disconnectConfirm}
          onCancel={() => setShowDisconnectConfirm(false)}
          onConfirm={disconnectPeerHostOps}
        />
      ) : null}
      {disconnectError && !showDisconnectConfirm ? (
        <HostOpsErrorBanner error={disconnectError} />
      ) : null}
      {statusError && statusError.code !== 'E_SCRIPT_OLD' ? (
        <HostOpsErrorBanner
          error={statusError}
          onRetry={offline ? undefined : refreshAll}
          extraAction={
            channelBlockedError ? (
              <Row gap={2} wrap>
                <Button
                  label={actionLabel(action('hostOps.peerReonboard'))}
                  icon="refresh"
                  size="sm"
                  variant="primary"
                  onClick={startReOnboard}
                />
                <Button
                  label={zh.hostOps.disconnectFromError}
                  size="sm"
                  variant="danger-text"
                  disabled={offline}
                  disabledReason={offlineReason}
                  onClick={() => {
                    setDisconnectError(null);
                    setShowDisconnectConfirm(true);
                  }}
                />
              </Row>
            ) : undefined
          }
        />
      ) : null}

      {statusLoading && !status ? <Skeleton height={64} /> : null}
      {status ? <StatusBar tiles={tiles} /> : null}

      {channelBlockedError ? (
        <Banner tone="neutral" title={zh.hostOps.channelBlockedHint} />
      ) : (
        <>
          <Segmented
            value={segment}
            ariaLabel={zh.hostOps.title}
            options={[
              { value: 'services', label: zh.hostOps.services },
              { value: 'processes', label: zh.hostOps.processes },
              { value: 'listening', label: zh.hostOps.listening.segment },
              { value: 'tune', label: zh.hostOps.peer.tuneSegment },
              { value: 'keys', label: zh.hostOps.sshKeys },
            ]}
            onChange={(value) => setSegment(value as PeerSeg)}
          />

          {segment === 'services' ? (
            <ServicesSegment
              {...segmentHost}
              onOpenLogs={(unit, u) => setSub({ kind: 'logs', unit, user: u })}
            />
          ) : null}
          {segment === 'processes' ? (
            <ProcessesSegment
              hubId={hubId}
              target={peer.name}
              disabled={offline || Boolean(channelBlockedError)}
              hideRefresh
              topByMemory={PEER_PROCESS_TOP}
              onOpenProcess={(process, hostUptime) => setSub({ kind: 'process', process, hostUptime })}
            />
          ) : null}
          {segment === 'listening' ? (
            <ListeningSegment
              hubId={hubId}
              target={peer.name}
              peerHost={host || undefined}
              disabled={offline || Boolean(channelBlockedError)}
              hideRefresh
            />
          ) : null}
          {segment === 'tune' ? (
            <TuneSegment {...segmentHost} onOpenSwapDrawer={() => setSub({ kind: 'swap' })} />
          ) : null}
          {segment === 'keys' ? (
            <KeysSegment
              {...segmentHost}
              keysUser={keysUser}
              userOptions={peerKeyUserOptions}
              onKeysUserChange={setKeysUser}
              connectHost={host || null}
              onAdd={() => setSub({ kind: 'key-add' })}
            />
          ) : null}
        </>
      )}

      {sub?.kind === 'logs' ? (
        <Drawer open title={fmt(zh.hostOps.svc.logsTitle, { unit: sub.unit })} context={context} onClose={() => setSub(null)}
          footer={<Button label={zh.common.close} onClick={() => setSub(null)} />}>
          <SvcLogsPanel hubId={hubId} target={peer.name} unit={sub.unit} user={sub.user} />
        </Drawer>
      ) : null}
      {sub?.kind === 'process' ? (
        <Drawer
          open
          title={fmt(zh.hostOps.process.detailTitle, {
            name: sub.process.name,
            pid: String(sub.process.pid),
          })}
          context={context}
          onClose={() => setSub(null)}
          footer={<Button label={zh.common.close} onClick={() => setSub(null)} />}
        >
          <Stack gap={3}>
            <Banner tone="neutral" title={zh.hostOps.process.readOnly} />
            <KeyValue
              items={[
                { key: zh.hostOps.process.name, value: sub.process.name },
                { key: zh.hostOps.process.pid, value: String(sub.process.pid), mono: true },
                { key: zh.hostOps.process.user, value: sub.process.user, mono: true },
                { key: zh.hostOps.process.cpu, value: formatPercent(sub.process.cpu) },
                ...(sub.process.mem === null
                  ? []
                  : [{ key: zh.hostOps.process.mem, value: formatBytes(sub.process.mem * 1024 * 1024) }]),
                {
                  key: zh.hostOps.process.start,
                  value: processStartTime(sub.process.startTime, sub.hostUptime),
                },
                ...(activeGuide
                  ? [
                      { key: zh.hostOps.process.purpose, value: activeGuide.purpose, wrap: true },
                      { key: zh.hostOps.process.advice, value: activeGuide.advice, wrap: true },
                    ]
                  : []),
              ]}
            />
            <CodeBlock code={sub.process.cmdline} label={zh.hostOps.process.cmd} />
          </Stack>
        </Drawer>
      ) : null}
      {sub?.kind === 'key-add' ? (
        <Drawer open title={zh.hostOps.keys.addTitle} context={context} onClose={() => setSub(null)}
          footer={<Button label={zh.common.close} onClick={() => setSub(null)} />}>
          <KeyAddForm
            hubId={hubId}
            target={peer.name}
            keysUser={keysUser}
            onAdded={() => setSub(null)}
          />
        </Drawer>
      ) : null}
      {sub?.kind === 'swap' ? (
        <Drawer open title={zh.hostOps.tune.swapDrawerTitle} context={context} onClose={() => setSub(null)}
          footer={<Button label={zh.common.close} onClick={() => setSub(null)} />}>
          <SwapTuneDrawerBody
            hubId={hubId}
            target={peer.name}
            disabled={offline}
            writeDisabledReason={writeDisabledReason}
            onAfterWrite={refreshStatus}
            onDone={() => setSub(null)}
          />
        </Drawer>
      ) : null}
    </Stack>
  );
}
