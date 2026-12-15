import { useEffect, useMemo, useRef, useState, type ReactNode } from 'react';
import { useQuery, useQueryClient } from '@tanstack/react-query';
import type { AgentState, AppConfig, Node, TaskResponse } from '@khc/contracts';
import { useNavigate, useParams, useSearch } from '@tanstack/react-router';
import { ApiError } from '../../data/client';
import { createBootstrapCommand } from '../../data/agent';
import { fetchAppConfig, fetchTask, hostFwMessages, pollNodeTask } from '../../data/apps';
import { nodeModeQueryOptions, saveWireGuardEnabled } from '../../data/mode';
import {
  CADDY_SITE_APP,
  envelopeErrorText,
  findSitesImpactedByPeer,
  normalizeCaddyConfig,
  runCaddyAction,
  saveCaddyConfig,
  syncSitesToPeer,
  type CaddyConfig,
  type PeerSiteImpact,
} from '../../data/sites';
import { useHubChannelsContext } from '../../app/HubChannelsProvider';
import {
  hubAppsQueryOptions,
  hubQueryOptions,
  hubsQueryOptions,
  markAppConfigApplied,
  refreshHubRuntime,
  writeBackAppConfig,
} from '../../data/queries';
import {
  WIREGUARD_APP,
  clientConfigText,
  clientPrivateKey,
  deleteWireGuardConfig,
  deriveDefaultPublicEndpoint,
  isSandboxRefreshScheduled,
  isValidCidr,
  migrationPeer,
  nextPeerAddress,
  normalizeWgConfig,
  removePeer,
  runWireGuardAction,
  saveWireGuardConfig,
  parseWireGuardStatus,
  setPeerEnabled,
  splitAllowedIps,
  syncPublicEndpointPort,
  upsertPeer,
  waitForSandboxRefresh,
  wireGuardConfigQueryOptions,
  type WgConfig,
  type WgInterface,
  type WgPeer,
  type WgPeerEgress,
  type WgPeerReach,
  type WgPeerRuntime,
  type WgRotation,
} from '../../data/wireguard';
import {
  DEFAULT_NEW_PEER_POLICY,
  egressLabel,
  reachLabel,
  resolvePeerPolicy,
} from '../../data/peerNetwork';
import { action, actionLabel, type ActionRef } from '../../registry/actions';
import { paths } from '../../registry/routes';
import { AdvancedSection, ConfirmAction, InlineConfirm } from '../../patterns';
import {
  Banner,
  Button,
  Checkbox,
  CodeBlock,
  Tabs,
  Drawer,
  Field,
  InlineError,
  KeyValue,
  Link,
  NumberInput,
  PageHeader,
  Row,
  SecretField,
  Select,
  Skeleton,
  Stack,
  Table,
  TextInput,
  Toggle,
  downloadTextFile,
  useToast,
  type ColumnDef,
  type SyncStatusProps,
  type Tone,
} from '../../ui';
import { zh, fmt } from '../../i18n/zh';
import { formatAbsoluteTime, formatRelativeTime, shortFingerprint } from '../../i18n/format';
import { toErrorText } from '../../i18n/errors';
import { PeerOpsPanel } from '../host-ops/PeerOpsPanel';
import { installTaskText } from '../installTaskText';
import { ForwardsCard } from './ForwardsCard';
import {
  PeerDeleteConfirmDialog,
  PeerUninstallResultDialog,
  WgUninstallConfirmDialog,
  type PeerUninstallResultState,
} from './CleanupDialogs';
import {
  executeDependencyCleanup,
  prefetchPeerUninstallItem,
  prefetchWgUninstallPeerItems,
  type CleanupOptions,
  type PeerDeleteImpact,
  type WgUninstallImpact,
} from '../../data/wireguardCleanup';

const EMPTY_CONFIG = normalizeWgConfig(null);
const PEER_NAME_RE = /^[A-Za-z0-9_.@-]{1,32}$/;

const KEY_RE = /^[A-Za-z0-9+/]{43}=$/;
const IFACE_NAME_RE = /^[A-Za-z0-9_=+.-]{1,15}$/;
const IFACE_ADDRESS_RE = /^\d{1,3}(\.\d{1,3}){3}\/\d{1,2}$/;
const EXT_IFACE_RE = /^[A-Za-z0-9_.:-]{1,32}$/;
const ENDPOINT_RE = /^(\[[0-9A-Fa-f:.%]+\]|[A-Za-z0-9_.-]+):\d{1,5}$/;

function errorMessage(error: unknown, fallback: string): string {
  return toErrorText(error, fallback);
}

function primaryPeerIp(peer: { allowedIps: string[] }): string {
  return (peer.allowedIps[0] ?? '').split('/')[0] ?? '';
}

interface PeerSiteSyncPrompt {
  nextConfig: WgConfig;
  peer: WgPeer;
  existing: WgPeer;
  form: PeerFormState;
  isCreate: boolean;
  apply: boolean;
  caddyConfig: CaddyConfig;
  impacts: PeerSiteImpact[];
}

type PeerField = 'name' | 'allowedIps' | 'keepalive' | 'publicKey';
type PeerErrors = Partial<Record<PeerField, string>>;

interface PeerFormState {
  mode: 'create' | 'edit';
  originalName?: string;
  name: string;
  allowedIps: string;
  keepalive: number | null;
  publicKey: string;
  enabled: boolean;
  /** 网络策略（2026-11-16 U3）：可达范围与出网方式。 */
  reach: WgPeerReach;
  reachPeers: string[];
  egress: WgPeerEgress;
  initial: string;
}

type IfaceField = 'name' | 'address' | 'listenPort' | 'mtu' | 'extIface' | 'publicEndpoint';
type IfaceErrors = Partial<Record<IfaceField, string>>;

interface IfaceFormState {
  name: string;
  address: string;
  listenPort: number | null;
  mtu: number | null;
  extIface: string;
  publicEndpoint: string;
  savedSignature: string;
  openedSignature: string;
  endpointAuto: boolean;
  endpointAutoSource: 'ip' | 'domain' | null;
  endpointAutoHost: string;
}

interface PeerRow {
  peer: WgPeer;
  runtime: WgPeerRuntime | null;
  rotation: WgRotation | null;
}

interface LifecycleTaskState {
  hubId: string;
  kind: 'install' | 'uninstall';
  purge?: boolean;
  response: TaskResponse;
  peerUninstallResult?: PeerUninstallResultState | null;
}

interface ExportState {
  peer: WgPeer;
  publicKey: string;
  loading: boolean;
  text: string;
  error: string | null;
  tab: 'conf' | 'script' | 'uninstall';
  script: string;
  scriptCommand: string;
  scriptError: string | null;
  uninstall: string;
  uninstallCommand: string;
  uninstallError: string | null;
  /** B-1：暂存态（有未应用的改动）——Peer 尚未下发到节点，导出走引导而不是报"peer 不存在" */
  staged: boolean;
}

interface RotationState {
  peerName: string;
  text: string;
  privateKey: string;
  rotation: WgRotation;
  error: string | null;
  saving: boolean;
  busy: boolean;
}

type ConfirmTarget = { kind: 'delete'; peer: WgPeer } | { kind: 'rotate'; peer: WgPeer };

type ApplyConfirm =
  | { kind: 'interface'; config: WgConfig; form: IfaceFormState }
  | { kind: 'page' };

function peerSignature(form: PeerFormState): string {
  return JSON.stringify([
    form.name,
    form.allowedIps,
    form.keepalive,
    form.publicKey,
    form.enabled,
    form.reach,
    form.reachPeers,
    form.egress,
  ]);
}

function createPeerForm(config: WgConfig): PeerFormState {
  const form: PeerFormState = {
    mode: 'create',
    name: '',
    allowedIps: nextPeerAddress(config),
    keepalive: 25,
    publicKey: '',
    enabled: true,
    // 新建 Peer 的默认策略：只与 Hub 通、出网保持原状（N-6 只对存量放宽）
    reach: DEFAULT_NEW_PEER_POLICY.reach,
    reachPeers: [...DEFAULT_NEW_PEER_POLICY.reachPeers],
    egress: DEFAULT_NEW_PEER_POLICY.egress,
    initial: '',
  };
  return { ...form, initial: peerSignature(form) };
}

function editPeerForm(peer: WgPeer): PeerFormState {
  const form: PeerFormState = {
    mode: 'edit',
    originalName: peer.name,
    name: peer.name,
    allowedIps: peer.allowedIps.join(', '),
    keepalive: peer.keepalive,
    publicKey: peer.publicKey,
    enabled: peer.enabled,
    // 存量 Peer 缺字段时解析成 all（保持原有连通性），不能当成仅 Hub
    reach: resolvePeerPolicy(peer).reach,
    reachPeers: [...resolvePeerPolicy(peer).reachPeers],
    egress: resolvePeerPolicy(peer).egress,
    initial: '',
  };
  return { ...form, initial: peerSignature(form) };
}

function interfaceForm(
  config: WgConfig,
  hub?: Pick<Node, 'accessMode' | 'endpoint' | 'domain'> | null,
  probedPublicIp?: string | null,
): IfaceFormState {
  const savedEndpoint = config.interface.publicEndpoint;
  const saved: IfaceFormState = {
    name: config.interface.name,
    address: config.interface.address,
    listenPort: config.interface.listenPort,
    mtu: config.interface.mtu,
    extIface: config.interface.extIface,
    publicEndpoint: savedEndpoint,
    savedSignature: '',
    openedSignature: '',
    endpointAuto: false,
    endpointAutoSource: null,
    endpointAutoHost: '',
  };
  const savedSignature = interfaceSignature(saved);

  let publicEndpoint = savedEndpoint;
  let endpointAuto = false;
  let endpointAutoSource: 'ip' | 'domain' | null = null;
  let endpointAutoHost = '';
  if (!savedEndpoint.trim()) {
    const derived = deriveDefaultPublicEndpoint(hub, config.interface.listenPort, probedPublicIp);
    if (derived.value) {
      publicEndpoint = derived.value;
      endpointAuto = true;
      endpointAutoSource = derived.source;
      endpointAutoHost = derived.host;
    }
  }

  const form: IfaceFormState = {
    ...saved,
    publicEndpoint,
    savedSignature,
    openedSignature: '',
    endpointAuto,
    endpointAutoSource,
    endpointAutoHost,
  };
  return { ...form, openedSignature: interfaceSignature(form) };
}

function interfaceSignature(form: IfaceFormState): string {
  return JSON.stringify([form.name, form.address, form.listenPort, form.mtu, form.extIface, form.publicEndpoint]);
}

function derivePeerFromForm(form: PeerFormState, existing: WgPeer | undefined): WgPeer {
  const publicKey = form.publicKey.trim();
  const privateKey = publicKey === (existing?.publicKey ?? '') ? (existing?.privateKey ?? '') : '';
  return {
    name: form.name.trim(),
    publicKey,
    privateKey,
    allowedIps: splitAllowedIps(form.allowedIps),
    keepalive: form.keepalive ?? 25,
    endpoint: existing?.endpoint ?? null,
    enabled: form.enabled,
    reach: form.reach,
    // reach 不是 peers 时清空，避免切换范围后脏数据还在配置里
    reachPeers: form.reach === 'peers' ? form.reachPeers : [],
    egress: form.egress,
  };
}

function peerBadge(row: PeerRow, unapplied: boolean): { tone: Tone; label: string } {
  if (row.rotation?.state === 'cutover') {
    const grace = (row.rotation.graceUntil ?? 0) * 1000 > Date.now();
    return {
      tone: 'warn',
      label: grace ? zh.wireguard.rotateBadgeGrace : zh.wireguard.rotateBadgeCutover,
    };
  }
  if (row.rotation?.state === 'pending') return { tone: 'info', label: zh.wireguard.rotateBadgePending };
  if (!row.peer.enabled) return { tone: 'neutral', label: zh.wireguard.statusDisabled };
  if (!row.runtime) {
    return { tone: 'neutral', label: unapplied ? zh.wireguard.statusPendingApply : zh.wireguard.statusUnknown };
  }
  return row.runtime.online
    ? { tone: 'ok', label: zh.wireguard.statusOnline }
    : { tone: 'neutral', label: zh.wireguard.statusOffline };
}

function peerTone(row: PeerRow): Tone {
  if (row.rotation?.state === 'cutover') return 'warn';
  if (row.rotation?.state === 'pending') return 'info';
  if (!row.peer.enabled) return 'neutral';
  return row.runtime?.online ? 'ok' : 'neutral';
}

export default function WireGuardPage() {
  const { hubId } = useParams({ from: '/hubs/$hubId/wireguard' });
  const navigate = useNavigate();
  const queryClient = useQueryClient();
  const toast = useToast();
  // 动作失败的就地错误（DS-05）：不自动消失，下次操作或手动关闭时清除
  const [actionError, setActionError] = useState<string | null>(null);
  const search = useSearch({ strict: false }) as { drawer?: string };

  const hubQuery = useQuery({ ...hubQueryOptions(hubId), enabled: false });
  const appsQuery = useQuery(hubAppsQueryOptions(hubId));
  const configQuery = useQuery(wireGuardConfigQueryOptions(hubId));
  const { channels, stateQuery, overviewQuery, notifyTaskStarted } = useHubChannelsContext();
  const probedPublicIp = overviewQuery.data?.overview.publicIp ?? null;
  const modeQuery = useQuery({
    ...nodeModeQueryOptions(hubId),
    enabled: Boolean(hubId) && !overviewQuery.isPending && !overviewQuery.data?.mode,
  });
  const caddyMode = (overviewQuery.data?.mode?.mode ?? modeQuery.data?.mode) === 'caddy';

  const configState = configQuery.data;
  const config = configState?.config ?? EMPTY_CONFIG;
  const hidePeers = caddyMode && config.peers.length === 0;
  // 适配器运行态来自打开页面时的 /state 一次性探测（不随 10s 快照轮询）。
  const liveState = stateQuery.data?.state as AgentState | undefined;
  const runtime = liveState
    ? { reachable: true, error: null, status: parseWireGuardStatus(liveState.adapters ?? []) }
    : null;
  const status = runtime?.status ?? null;
  const hubName = hubQuery.data?.name ?? hubId;
  // 以控制面探测结果为准：节点列表状态可能是旧缓存，不能单独判定离线。
  const nodeOffline = channels.presence === 'offline';
  const unreachable = nodeOffline || !channels.canApply;
  const writeDisabledReason = unreachable
    ? nodeOffline
      ? zh.wireguard.offlineWriteReason
      : zh.channels.unknownWriteReason
    : undefined;
  const adapterMissing = Boolean(
    appsQuery.data && !appsQuery.data.adapters.some((adapter) => adapter.name === WIREGUARD_APP),
  );
  // 能力驱动：仅新 Agent 声明 pkgInstall 时展示「安装 wireguard-tools」。
  const canPkgInstall = Boolean(
    (appsQuery.data?.adapters.find((adapter) => adapter.name === WIREGUARD_APP)?.capabilities as
      | Record<string, boolean>
      | undefined)?.pkgInstall,
  );
  const unapplied =
    configState !== undefined &&
    configState.rev !== null &&
    configState.appliedRev !== configState.rev;

  const rotations = status?.rotations ?? [];
  const rows: PeerRow[] = useMemo(
    () =>
      config.peers.map((peer) => {
        const rotation = rotations.find((item) => item.peer === peer.name) ?? null;
        const runtime =
          status?.peers.find(
            (item) =>
              item.name === peer.name &&
              (!peer.publicKey ||
                item.publicKey === peer.publicKey ||
                item.publicKey === rotation?.oldPublicKey),
          ) ?? null;
        return { peer, runtime, rotation };
      }),
    [config.peers, rotations, status],
  );

  const [searchText, setSearchText] = useState('');
  const [peerForm, setPeerForm] = useState<PeerFormState | null>(null);
  const [peerErrors, setPeerErrors] = useState<PeerErrors>({});
  const [peerError, setPeerError] = useState<string | null>(null);
  const [peerSaving, setPeerSaving] = useState(false);
  const [peerSiteSync, setPeerSiteSync] = useState<PeerSiteSyncPrompt | null>(null);
  const [syncSitesChecked, setSyncSitesChecked] = useState(true);
  const [ifaceForm, setIfaceForm] = useState<IfaceFormState | null>(null);
  const [ifaceErrors, setIfaceErrors] = useState<IfaceErrors>({});
  const [ifaceError, setIfaceError] = useState<string | null>(null);
  const [ifaceSaving, setIfaceSaving] = useState(false);
  const [exportState, setExportState] = useState<ExportState | null>(null);
  const [rotationState, setRotationState] = useState<RotationState | null>(null);
  const [migrationSource, setMigrationSource] = useState<WgPeer | null>(null);
  const [confirmTarget, setConfirmTarget] = useState<ConfirmTarget | null>(null);
  const [applyConfirm, setApplyConfirm] = useState<ApplyConfirm | null>(null);
  const [pageError, setPageError] = useState<string | null>(null);
  const [busy, setBusy] = useState<string | null>(null);
  // 运行环境安装/修复、停用/启用与卸载全生命周期状态
  const [reinstallConfirm, setReinstallConfirm] = useState(false);
  const [toggleServiceConfirm, setToggleServiceConfirm] = useState<'disable' | 'enable' | null>(null);
  const [uninstallConfirm, setUninstallConfirm] = useState(false);
  const [uninstallPurge, setUninstallPurge] = useState(true);
  const [uninstallPurgePackages, setUninstallPurgePackages] = useState(true);
  const [lifecycleBusy, setLifecycleBusy] = useState(false);
  const [lifecycleTask, setLifecycleTask] = useState<LifecycleTaskState | null>(null);
  const [uninstallResult, setUninstallResult] = useState<PeerUninstallResultState | null>(null);
  const [uninstallResultOpen, setUninstallResultOpen] = useState(false);
  const handledTaskIdsRef = useRef<Set<string>>(new Set());

  // 切换节点时清空上一节点的安装/卸载任务与卸载结果，防止旧 taskId 轮询新节点（#226）
  useEffect(() => {
    setLifecycleTask((prev) => (prev && prev.hubId === hubId ? prev : null));
    setUninstallResult((prev) => (prev && prev.hubId === hubId ? prev : null));
    setUninstallResultOpen(false);
  }, [hubId]);

  const liveRotation = rotationState
    ? (rotations.find((item) => item.peer === rotationState.peerName) ?? rotationState.rotation)
    : null;

  useEffect(() => {
    if (!caddyMode) return;
    setPeerForm(null);
    setIfaceForm(null);
    setExportState(null);
    setRotationState(null);
    setMigrationSource(null);
    setConfirmTarget(null);
    setApplyConfirm(null);
    setDrawerSearch(undefined);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [caddyMode]);

  const invalidateConfig = async () => {
    await Promise.all([
      queryClient.invalidateQueries({ queryKey: ['hubs', hubId, 'apps'] }),
      queryClient.invalidateQueries({ queryKey: ['hubs', hubId, 'apps', WIREGUARD_APP] }),
    ]);
  };

  const invalidateState = async () => {
    await refreshHubRuntime(queryClient, hubId, { force: true, apps: [WIREGUARD_APP] });
  };

  const applyNow = async () => {
    const envelope = await runWireGuardAction(hubId, 'apply');
    if (!envelope.ok) throw new Error(envelope.error?.message ?? zh.wireguard.applyFailed);
    // 回显主机 iptables 自动放行结果（“已自动放行 …”，批次 S）。
    hostFwMessages(envelope).forEach((message) => toast.show({ message }));
    markAppConfigApplied(queryClient, hubId, WIREGUARD_APP);
    // #232 O4：只做一次带范围的 force 刷新，去掉并发重叠的第二次 force /overview
    void invalidateState();
  };

  const submitInstall = async () => {
    setReinstallConfirm(false);
    setActionError(null);
    setLifecycleBusy(true);
    try {
      const envelope = await runWireGuardAction(hubId, 'install');
      if (!envelope.ok) {
        throw new Error(envelopeErrorText(envelope) ?? envelope.error?.message ?? zh.wireguard.installFailed);
      }
      if (envelope.taskId) {
        notifyTaskStarted();
        const task = await fetchTask(hubId, envelope.taskId);
        setLifecycleTask({ hubId, kind: 'install', response: task });
        toast.show({ message: zh.wireguard.installSubmitted });
      } else {
        if (isSandboxRefreshScheduled(envelope.result)) {
          toast.show({ message: zh.wireguard.sandboxRefreshingToast });
          await waitForSandboxRefresh(
            () => Promise.all([invalidateConfig(), invalidateState()]),
            () => {
              const fresh = queryClient.getQueryData<{
                state?: { adapters?: { name: string; status?: Record<string, unknown> }[] } | null;
              }>(['hubs', hubId, 'state']);
              const parsed = fresh?.state ? parseWireGuardStatus(fresh.state.adapters ?? []) : null;
              return parsed?.confDirWritable !== false;
            },
          );
        } else {
          await Promise.all([invalidateConfig(), invalidateState()]);
        }
        if (configState?.exists && !caddyMode) {
          await applyNow();
          toast.show({ message: zh.wireguard.reinstallAppliedToast });
        } else {
          toast.show({ message: zh.wireguard.reinstallDoneToast });
        }
      }
    } catch (error) {
      setActionError(errorMessage(error, zh.wireguard.installFailed));
    } finally {
      setLifecycleBusy(false);
    }
  };

  const submitUninstall = async ({
    impact,
    options,
  }: {
    impact: WgUninstallImpact | null;
    options: CleanupOptions;
  }) => {
    const purge = uninstallPurge;
    const purgePackages = canPkgInstall && uninstallPurgePackages;
    setActionError(null);
    setLifecycleBusy(true);
    try {
      const targetPeers = impact?.peers ?? config.peers;
      // 1) 卸载前先预取所有受影响 Peer 的一键卸载脚本（含 host-ops 合并）
      const peerItems = await prefetchWgUninstallPeerItems(
        hubId,
        targetPeers,
        impact?.hostOpsConfig ?? null,
      );
      // 2) 执行勾选的联动清理（端口转发、已发布应用/站点、host-ops）
      const summary = impact
        ? await executeDependencyCleanup(
            hubId,
            queryClient,
            {
              forwards: impact.forwards,
              sites: impact.sites,
              hostOpsPeerNames: impact.hostOpsPeers,
              forwardConfig: impact.forwardConfig,
              caddyConfig: impact.caddyConfig,
              hostOpsConfig: impact.hostOpsConfig,
            },
            options,
          )
        : null;
      summary?.fwMessages.forEach((message) => toast.show({ message }));

      // 3) 卸载节点 WireGuard 服务
      const envelope = await runWireGuardAction(hubId, 'uninstall', { purge, purgePackages });
      if (!envelope.ok) {
        throw new Error(
          envelopeErrorText(envelope) ?? envelope.error?.message ?? zh.wireguard.uninstallFailed,
        );
      }
      const nextResult: PeerUninstallResultState | null =
        peerItems.length > 0 || (summary && summary.errors.length > 0)
          ? {
              hubId,
              kind: 'wireguard',
              subjectName: hubName,
              items: peerItems,
              summary,
            }
          : null;

      setUninstallConfirm(false);
      if (envelope.taskId) {
        const task = await fetchTask(hubId, envelope.taskId);
        setLifecycleTask({
          hubId,
          kind: 'uninstall',
          purge,
          response: task,
          peerUninstallResult: nextResult,
        });
        toast.show({ message: zh.wireguard.uninstallSubmitted });
      } else {
        if (purge) {
          try {
            await deleteWireGuardConfig(hubId);
          } catch {
            // 配置原本不存在时忽略
          }
        }
        await Promise.all([
          invalidateConfig(),
          invalidateState(),
          queryClient.invalidateQueries({ queryKey: ['hubs', hubId, 'overview'] }),
          queryClient.invalidateQueries({ queryKey: ['hubs', hubId, 'mode'] }),
        ]);
        toast.show({
          message: purge ? zh.wireguard.uninstalledPurgeToast : zh.wireguard.uninstalledToast,
        });
        if (nextResult) {
          setUninstallResult(nextResult);
          setUninstallResultOpen(true);
        }
      }
    } catch (error) {
      const msg = errorMessage(error, zh.wireguard.uninstallFailed);
      setActionError(msg);
      throw new Error(msg);
    } finally {
      setLifecycleBusy(false);
    }
  };

  const submitToggleService = async () => {
    if (!toggleServiceConfirm) return;
    const nextEnabled = toggleServiceConfirm === 'enable';
    setToggleServiceConfirm(null);
    setActionError(null);
    setBusy(nextEnabled ? 'wg.enable' : 'wg.disable');
    try {
      await saveWireGuardEnabled(hubId, nextEnabled);
      await applyNow();
      await queryClient.invalidateQueries({ queryKey: ['hubs', hubId, 'mode'] });
      toast.show({
        message: nextEnabled ? zh.wireguard.enabledServiceToast : zh.wireguard.disabledServiceToast,
      });
    } catch (error) {
      setActionError(errorMessage(error, zh.wireguard.applyFailed));
    } finally {
      setBusy(null);
    }
  };

  const refreshLifecycleTask = async () => {
    if (!lifecycleTask) return;
    setLifecycleBusy(true);
    try {
      const task = await fetchTask(hubId, lifecycleTask.response.task.id);
      setLifecycleTask((prev) => (prev && prev.response.task.id === task.task.id ? { ...prev, response: task } : prev));
    } catch (error) {
      setActionError(errorMessage(error, zh.wireguard.installFailed));
    } finally {
      setLifecycleBusy(false);
    }
  };

  const activeTaskHubId = lifecycleTask?.hubId ?? null;
  const activeTaskId = lifecycleTask?.response.task.id ?? null;
  const activeTaskState = lifecycleTask?.response.task.state ?? null;
  const activeTaskKind = lifecycleTask?.kind ?? null;
  const activeTaskPurge = Boolean(lifecycleTask?.purge);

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
    void (async () => {
      try {
        const res = await pollNodeTask(targetHubId, activeTaskId, {
          initialDelayMs: 1_500,
          pollIntervalMs: 1_500,
          timeoutMs: 10 * 60_000,
          backoffMode: 'transient-error',
          signal: controller.signal,
          onUpdate: (next) => {
            setLifecycleTask((prev) =>
              prev && prev.hubId === targetHubId && prev.response.task.id === activeTaskId
                ? { ...prev, response: next }
                : prev,
            );
          },
        });
        if (res.timedOut) {
          setLifecycleTask((prev) =>
            prev && prev.response.task.id === activeTaskId ? null : prev,
          );
          setActionError(
            targetKind === 'uninstall' ? zh.wireguard.uninstallFailed : zh.wireguard.installFailed,
          );
        }
      } catch (error) {
        if (error instanceof Error && error.name === 'AbortError') return;
        setLifecycleTask((prev) =>
          prev && prev.response.task.id === activeTaskId ? null : prev,
        );
        setActionError(
          errorMessage(
            error,
            targetKind === 'uninstall' ? zh.wireguard.uninstallFailed : zh.wireguard.installFailed,
          ),
        );
      }
    })();
    return () => {
      controller.abort();
    };
  }, [hubId, activeTaskHubId, activeTaskId, activeTaskState, activeTaskKind]);

  useEffect(() => {
    if (!activeTaskId || !activeTaskKind || activeTaskHubId !== hubId) return;
    if (activeTaskState !== 'done' && activeTaskState !== 'error') return;
    if (handledTaskIdsRef.current.has(activeTaskId)) return;
    handledTaskIdsRef.current.add(activeTaskId);

    if (activeTaskState === 'error') return;

    void (async () => {
      try {
        if (activeTaskKind === 'install') {
          const needsSandboxWait = isSandboxRefreshScheduled(lifecycleTask?.response.task.result);
          setLifecycleTask(null);
          if (needsSandboxWait) {
            toast.show({ message: zh.wireguard.sandboxRefreshingToast });
            await waitForSandboxRefresh(
              () => Promise.all([invalidateConfig(), invalidateState()]),
              () => {
                const fresh = queryClient.getQueryData<{
                  state?: { adapters?: { name: string; status?: Record<string, unknown> }[] } | null;
                }>(['hubs', hubId, 'state']);
                const parsed = fresh?.state ? parseWireGuardStatus(fresh.state.adapters ?? []) : null;
                return parsed?.confDirWritable !== false;
              },
            );
          } else {
            await Promise.all([invalidateConfig(), invalidateState()]);
          }
          const latestConfig = await fetchAppConfig(hubId, WIREGUARD_APP);
          const enabled = latestConfig && latestConfig.config.enabled !== false;
          if (latestConfig && enabled) {
            await applyNow();
            toast.show({ message: zh.wireguard.reinstallAppliedToast });
          } else {
            toast.show({ message: zh.wireguard.reinstallDoneToast });
          }
          return;
        }
        if (activeTaskPurge) {
          try {
            await deleteWireGuardConfig(hubId);
          } catch {
            // 配置原本不存在时忽略
          }
        }
        const pendingResult = lifecycleTask?.peerUninstallResult ?? null;
        setLifecycleTask(null);
        await Promise.all([
          invalidateConfig(),
          invalidateState(),
          queryClient.invalidateQueries({ queryKey: ['hubs', hubId, 'overview'] }),
          queryClient.invalidateQueries({ queryKey: ['hubs', hubId, 'mode'] }),
        ]);
        toast.show({
          message: activeTaskPurge ? zh.wireguard.uninstalledPurgeToast : zh.wireguard.uninstalledToast,
        });
        if (pendingResult) {
          setUninstallResult(pendingResult);
          setUninstallResultOpen(true);
        }
      } catch (error) {
        setActionError(
          errorMessage(
            error,
            activeTaskKind === 'install' ? zh.wireguard.applyFailed : zh.wireguard.uninstallFailed,
          ),
        );
      }
    })();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [hubId, activeTaskId, activeTaskState, activeTaskKind, activeTaskPurge]);

  const setDrawerSearch = (drawer?: string, replace = true) => {
    void navigate({
      to: '/hubs/$hubId/wireguard',
      params: { hubId },
      search: { drawer },
      replace,
    });
  };

  const openPeerCreate = () => {
    if (caddyMode) return;
    setExportState(null);
    setPeerForm(createPeerForm(config));
    setPeerErrors({});
    setPeerError(null);
    setDrawerSearch('new', false);
  };

  const openPeerEdit = (peer: WgPeer) => {
    if (caddyMode) return;
    setExportState(null);
    setPeerForm(editPeerForm(peer));
    setPeerErrors({});
    setPeerError(null);
    setDrawerSearch(`peer:${encodeURIComponent(peer.name)}`, false);
  };

  const closePeerDrawer = () => {
    setPeerForm(null);
    setPeerError(null);
    setDrawerSearch(undefined);
  };

  const openInterface = () => {
    if (caddyMode) return;
    setPeerForm(null);
    setExportState(null);
    setIfaceForm(interfaceForm(config, hubQuery.data, probedPublicIp));
    setIfaceErrors({});
    setIfaceError(null);
  };

  // 无损换钥入口在 Peer 抽屉「高级」区（ui-redesign §2.4）：先回列表再全局 L2 确认
  const requestRotate = (peer: WgPeer) => {
    if (caddyMode) return;
    closePeerDrawer();
    setConfirmTarget({ kind: 'rotate', peer });
  };

  // 跨节点迁移同样从抽屉「高级」区进入：关闭 Peer 抽屉，改开唯一迁移抽屉。
  const requestMigrate = (peer: WgPeer) => {
    if (caddyMode) return;
    closePeerDrawer();
    setMigrationSource(peer);
  };

  // 重新部署同样从抽屉「高级」区进入：统一复用部署抽屉展示一键命令与 .conf 配置。
  const requestRedeploy = (peer: WgPeer) => {
    if (caddyMode) return;
    closePeerDrawer();
    void openExport(peer);
  };

  // 抽屉状态写入查询串（变更单 §2：?drawer=new / ?drawer=peer:<name>）
  useEffect(() => {
    if (caddyMode) {
      setPeerForm(null);
      return;
    }
    const drawer = search.drawer;
    if (!drawer) {
      setPeerForm(null);
      return;
    }
    if (drawer === 'new') {
      if (peerForm) return;
      const form = createPeerForm(configState?.config ?? EMPTY_CONFIG);
      setPeerForm(form);
      return;
    }
    if (drawer.startsWith('peer:')) {
      let name = '';
      try {
        name = decodeURIComponent(drawer.slice(5));
      } catch {
        name = drawer.slice(5);
      }
      if (peerForm?.mode === 'edit' && peerForm.originalName === name) return;
      const peer = (configState?.config ?? EMPTY_CONFIG).peers.find((item) => item.name === name);
      if (peer) setPeerForm(editPeerForm(peer));
    }
    // 仅在抽屉参数或配置加载状态变化时同步；表单编辑不触发
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [search.drawer, configQuery.isSuccess, caddyMode]);

  async function savePeer(apply: boolean) {
    if (!peerForm) return;
    const errors: PeerErrors = {};
    const name = peerForm.name.trim();
    if (!PEER_NAME_RE.test(name)) errors.name = zh.wireguard.invalidName;
    else if (
      config.peers.some((peer) => peer.name === name && peer.name !== peerForm.originalName)
    ) {
      errors.name = zh.wireguard.duplicateName;
    }
    const allowedIps = splitAllowedIps(peerForm.allowedIps);
    if (allowedIps.length === 0 || allowedIps.some((item) => !isValidCidr(item))) {
      errors.allowedIps = zh.wireguard.invalidAddress;
    }
    if (
      peerForm.keepalive === null ||
      !Number.isInteger(peerForm.keepalive) ||
      peerForm.keepalive < 0 ||
      peerForm.keepalive > 65535
    ) {
      errors.keepalive = zh.wireguard.invalidKeepalive;
    }
    const publicKey = peerForm.publicKey.trim();
    if (publicKey && !KEY_RE.test(publicKey)) errors.publicKey = zh.wireguard.invalidPublicKey;
    setPeerErrors(errors);
    if (Object.keys(errors).length > 0) return;

    const existing = config.peers.find((peer) => peer.name === peerForm.originalName);
    const peer = derivePeerFromForm(peerForm, existing);
    const nextConfig = upsertPeer(config, peer, peerForm.originalName);
    const isCreate = peerForm.mode === 'create';

    // D-09：改 Peer 地址前先看有没有站点上游仍指向旧地址；有则先确认再保存。
    if (!isCreate && existing) {
      const oldIp = primaryPeerIp(existing);
      const newIp = primaryPeerIp(peer);
      if (oldIp && newIp && oldIp !== newIp) {
        let caddyConfig: CaddyConfig | null = null;
        try {
          const app = await fetchAppConfig(hubId, CADDY_SITE_APP);
          caddyConfig = normalizeCaddyConfig((app?.config ?? {}) as Record<string, unknown>);
        } catch {
          setActionError(zh.wireguard.syncSitesReadFailed);
        }
        const impacts = caddyConfig ? findSitesImpactedByPeer(caddyConfig, existing) : [];
        if (caddyConfig && impacts.length > 0) {
          setPeerSiteSync({
            nextConfig,
            peer,
            existing,
            form: { ...peerForm },
            isCreate,
            apply,
            caddyConfig,
            impacts,
          });
          setSyncSitesChecked(true);
          setPeerError(null);
          // 抽屉内不叠 Dialog：先收起抽屉，确认框取消时再恢复。
          setPeerForm(null);
          setDrawerSearch(undefined);
          return;
        }
      }
    }
    await commitPeer({ nextConfig, peer, isCreate, apply });
  }

  async function commitPeer(input: {
    nextConfig: WgConfig;
    peer: WgPeer;
    isCreate: boolean;
    apply: boolean;
    /** 从同步确认框进入时抽屉已收起；保存失败要恢复抽屉才能看到错误。 */
    form?: PeerFormState;
    siteSync?: { caddyConfig: CaddyConfig; existing: WgPeer; newIp: string };
  }) {
    setPeerSaving(true);
    setPeerError(null);
    let configToSave = input.nextConfig;
    if (!configToSave.interface.publicEndpoint.trim()) {
      const derived = deriveDefaultPublicEndpoint(
        hubQuery.data,
        configToSave.interface.listenPort,
        probedPublicIp,
      );
      if (derived.value) {
        configToSave = {
          ...configToSave,
          interface: { ...configToSave.interface, publicEndpoint: derived.value },
        };
      }
    }
    try {
      const saved = await saveWireGuardConfig(hubId, configToSave);
      writeBackAppConfig(queryClient, hubId, saved);
    } catch (error) {
      setPeerError(errorMessage(error, zh.wireguard.saveFailed));
      if (input.form) {
        setPeerForm(input.form);
        setDrawerSearch(
          `peer:${encodeURIComponent(input.form.originalName ?? input.form.name)}`,
        );
      }
      setPeerSaving(false);
      return;
    }
    // 配置已入库：后续是「应用」。失败不能留在抽屉里重试——同名 Peer 已经存在，
    // 「添加」模式的表单再保存会被名称占用拦住（P0：提示重试却无法重试）。
    if (input.siteSync) {
      try {
        const result = syncSitesToPeer(
          input.siteSync.caddyConfig,
          input.siteSync.existing,
          input.siteSync.newIp,
        );
        if (result.updated.length > 0) {
          const savedCaddy = await saveCaddyConfig(hubId, result.config);
          writeBackAppConfig(queryClient, hubId, savedCaddy);
          if (input.apply) {
            const envelope = await runCaddyAction(hubId, 'apply');
            if (!envelope.ok) {
              throw new Error(envelopeErrorText(envelope) ?? zh.wireguard.applyFailed);
            }
            markAppConfigApplied(queryClient, hubId, CADDY_SITE_APP);
          }
          toast.show({
            message: fmt(zh.wireguard.syncSitesUpdated, { count: result.updated.length }),
          });
        }
        if (result.skipped.length > 0) {
          setActionError(fmt(zh.wireguard.syncSitesSkipped, { count: result.skipped.length }));
        }
      } catch (error) {
        setActionError(
          fmt(zh.wireguard.syncSitesFailed, {
            error: errorMessage(error, zh.wireguard.applyFailed),
          }),
        );
      }
    }
    if (input.apply) {
      try {
        await applyNow();
      } catch (error) {
        closePeerDrawer();
        setPageError(errorMessage(error, zh.wireguard.applyFailed));
        setPeerSaving(false);
        return;
      }
      toast.show({ message: zh.wireguard.appliedToast });
    } else {
      toast.show({ message: zh.wireguard.savedToast });
    }
    setPeerSaving(false);
    closePeerDrawer();
    // 新建成功后在同一抽屉同屏展示 .conf（ui-redesign §2.4）
    if (input.isCreate) await openExport(input.peer, configToSave.interface.publicEndpoint);
  }

  async function saveInterface(apply: boolean) {
    if (!ifaceForm) return;
    const errors: IfaceErrors = {};
    const name = ifaceForm.name.trim();
    if (!IFACE_NAME_RE.test(name)) errors.name = zh.wireguard.invalidIfaceName;
    const address = ifaceForm.address.trim();
    if (!IFACE_ADDRESS_RE.test(address)) errors.address = zh.wireguard.invalidIfaceAddress;
    if (
      ifaceForm.listenPort === null ||
      !Number.isInteger(ifaceForm.listenPort) ||
      ifaceForm.listenPort < 1 ||
      ifaceForm.listenPort > 65535
    ) {
      errors.listenPort = zh.wireguard.invalidPort;
    }
    if (
      ifaceForm.mtu === null ||
      !Number.isInteger(ifaceForm.mtu) ||
      ifaceForm.mtu < 576 ||
      ifaceForm.mtu > 9000
    ) {
      errors.mtu = zh.wireguard.invalidMtu;
    }
    const extIface = ifaceForm.extIface.trim();
    if (extIface && !EXT_IFACE_RE.test(extIface)) errors.extIface = zh.wireguard.invalidExtIface;
    const publicEndpoint = ifaceForm.publicEndpoint.trim();
    if (publicEndpoint && !ENDPOINT_RE.test(publicEndpoint)) {
      errors.publicEndpoint = zh.wireguard.invalidEndpoint;
    }
    setIfaceErrors(errors);
    if (Object.keys(errors).length > 0) return;

    const nextInterface: WgInterface = {
      ...config.interface,
      name,
      address,
      listenPort: ifaceForm.listenPort ?? 51820,
      mtu: ifaceForm.mtu ?? 1420,
      extIface,
      publicEndpoint,
    };
    const nextConfig: WgConfig = { ...config, interface: nextInterface };
    if (apply) {
      // 接口级改动会重启服务：ui-guidelines §8.3 保存变更 → 关闭抽屉 → 页面级确认。
      // 暂存表单，取消确认时恢复抽屉与未保存内容。
      setIfaceForm(null);
      setApplyConfirm({ kind: 'interface', config: nextConfig, form: ifaceForm });
      return;
    }
    setIfaceSaving(true);
    setIfaceError(null);
    try {
      const saved = await saveWireGuardConfig(hubId, nextConfig);
      writeBackAppConfig(queryClient, hubId, saved);
      toast.show({ message: zh.wireguard.savedToast });
      setIfaceForm(null);
    } catch (error) {
      setIfaceError(errorMessage(error, zh.wireguard.saveFailed));
    } finally {
      setIfaceSaving(false);
    }
  }

  const openExport = async (peer: WgPeer, overridePublicEndpoint?: string) => {
    // 重新部署 / 客户端配置在抽屉内展示（默认「一键部署」，也可切换 .conf / 卸载脚本）
    setPeerForm(null);
    const activePublicKey =
      status?.peers.find((item) => item.name === peer.name)?.publicKey || peer.publicKey || '';
    // B-1：暂存态（rev ≠ appliedRev）不走 Agent——D1 侧无私钥、Agent 侧还没有
    // 这个 Peer，硬调只会报"peer 不存在"；改为明确引导先「应用配置」。
    // 注意保存后本函数闭包里的 unapplied 是保存前渲染的旧值（新建后必为 true 的场景
    // 会被误判为 false），这里从 queryClient 读最新配置态。
    const fresh = queryClient.getQueryData(wireGuardConfigQueryOptions(hubId).queryKey) as
      | { rev: number | null; appliedRev: number | null; config?: { interface?: { publicEndpoint?: string } } }
      | undefined;
    const stagedNow =
      fresh == null ? unapplied : fresh.rev !== null && fresh.appliedRev !== fresh.rev;
    const effectivePublicEndpoint = (
      overridePublicEndpoint ??
      fresh?.config?.interface?.publicEndpoint ??
      config.interface.publicEndpoint
    ).trim();
    // 没有公网地址时不打 Agent：客户端配置必然生成失败，直接把可操作的原因摆出来
    // （否则用户看到的是 Agent 的原始报错，还得自己猜要去「接口设置」填）。
    if (!effectivePublicEndpoint) {
      setExportState({
        peer,
        publicKey: activePublicKey,
        loading: false,
        text: '',
        error: zh.wireguard.exportNeedsEndpoint,
        tab: 'script',
        script: '',
        scriptCommand: '',
        scriptError: zh.wireguard.exportNeedsEndpoint,
        uninstall: '',
        uninstallCommand: '',
        uninstallError: null,
        staged: false,
      });
      return;
    }
    if (stagedNow) {
      setExportState({
        peer,
        publicKey: activePublicKey,
        loading: false,
        text: '',
        error: null,
        tab: 'script',
        script: '',
        scriptCommand: '',
        scriptError: null,
        uninstall: '',
        uninstallCommand: '',
        uninstallError: null,
        staged: true,
      });
      return;
    }
    setExportState({
      peer,
      publicKey: activePublicKey,
      loading: true,
      text: '',
      error: null,
      tab: 'script',
      script: '',
      scriptCommand: '',
      scriptError: null,
      uninstall: '',
      uninstallCommand: '',
      uninstallError: null,
      staged: false,
    });
    // 兜底转译：已应用态下 Peer 若被并发删除/未 apply，Agent 会报
    // "peer 不存在 / 尚未 apply"——转成可操作引导，不允许原始文案直出。
    const translateExportError = (message: string) =>
      message.includes('peer 不存在') || message.includes('尚未 apply')
        ? zh.wireguard.exportStagedDesc
        : message;
    // 一键安装/卸载脚本独立加载：失败不影响 .conf 展示（如设备自持私钥的 peer 无脚本可用）
    void runWireGuardAction(hubId, 'peer_install_script', { peer: peer.name })
      .then(async (scriptEnvelope) => {
        const script = scriptEnvelope.ok ? clientConfigText(scriptEnvelope) : '';
        let scriptCommand = '';
        if (script) {
          try {
            scriptCommand = (
              await createBootstrapCommand({
                script,
                kind: 'wg-peer',
                nodeId: hubId,
                sudo: true,
              })
            ).command;
          } catch {
            // 引导票据不可用时保留完整脚本展示
          }
        }
        setExportState((prev) =>
          prev
            ? {
                ...prev,
                script,
                scriptCommand,
                scriptError: scriptEnvelope.ok
                  ? null
                  : translateExportError(scriptEnvelope.error?.message ?? ''),
              }
            : prev,
        );
      })
      .catch((error: unknown) => {
        setExportState((prev) =>
          prev
            ? {
                ...prev,
                script: '',
                scriptCommand: '',
                scriptError: translateExportError(errorMessage(error, zh.wireguard.scriptUnavailable)),
              }
            : prev,
        );
      });
    void runWireGuardAction(hubId, 'peer_uninstall_script', { peer: peer.name })
      .then(async (uninstallEnvelope) => {
        const uninstall = uninstallEnvelope.ok ? clientConfigText(uninstallEnvelope) : '';
        let uninstallCommand = '';
        if (uninstall) {
          try {
            uninstallCommand = (
              await createBootstrapCommand({
                script: uninstall,
                kind: 'wg-peer',
                nodeId: hubId,
                sudo: true,
              })
            ).command;
          } catch {
            // 引导票据不可用时保留完整脚本展示
          }
        }
        setExportState((prev) =>
          prev
            ? {
                ...prev,
                uninstall,
                uninstallCommand,
                uninstallError: uninstallEnvelope.ok
                  ? null
                  : translateExportError(uninstallEnvelope.error?.message ?? ''),
              }
            : prev,
        );
      })
      .catch((error: unknown) => {
        setExportState((prev) =>
          prev
            ? {
                ...prev,
                uninstall: '',
                uninstallCommand: '',
                uninstallError: translateExportError(
                  errorMessage(error, zh.wireguard.uninstallUnavailable),
                ),
              }
            : prev,
        );
      });
    try {
      const envelope = await runWireGuardAction(hubId, 'client_config', { peer: peer.name });
      if (!envelope.ok) throw new Error(envelope.error?.message ?? zh.wireguard.exportFailed);
      const text = clientConfigText(envelope);
      if (!text) throw new Error(zh.wireguard.exportNeedApply);
      setExportState((prev) => (prev ? { ...prev, loading: false, text } : prev));
    } catch (error) {
      setExportState((prev) =>
        prev
          ? {
              ...prev,
              loading: false,
              error: translateExportError(errorMessage(error, zh.wireguard.exportFailed)),
            }
          : prev,
      );
    }
  };

  const writeBackRotation = async (
    peerName: string,
    rotation: WgRotation,
    privateKey: string,
  ) => {
    const base = configQuery.data?.config ?? EMPTY_CONFIG;
    const peer = base.peers.find((item) => item.name === peerName);
    if (!peer) return;
    const nextConfig = upsertPeer(base, {
      ...peer,
      publicKey: rotation.newPublicKey,
      privateKey,
    });
    const saved = await saveWireGuardConfig(hubId, nextConfig);
    writeBackAppConfig(queryClient, hubId, saved);
  };

  const startRotation = async (peer: WgPeer) => {
    setBusy(`rotate:${peer.name}`);
    setPageError(null);
    try {
      const envelope = await runWireGuardAction(hubId, 'rotate_peer', { peer: peer.name });
      if (!envelope.ok) throw new Error(envelope.error?.message ?? zh.wireguard.rotateFailed);
      const rotation = envelope.rotation;
      const text = clientConfigText(envelope);
      const privateKey = clientPrivateKey(envelope);
      if (!rotation || !text) throw new Error(zh.wireguard.rotateFailed);
      setConfirmTarget(null);
      setRotationState({
        peerName: peer.name,
        text,
        privateKey,
        rotation,
        error: null,
        saving: true,
        busy: false,
      });
      try {
        await writeBackRotation(peer.name, rotation, privateKey);
        setRotationState((prev) => (prev ? { ...prev, saving: false } : prev));
        toast.show({ message: zh.wireguard.rotationConfigSaved });
      } catch (error) {
        setRotationState((prev) =>
          prev
            ? { ...prev, saving: false, error: errorMessage(error, zh.wireguard.rotationConfigSaveFailed) }
            : prev,
        );
      }
    } catch (error) {
      setConfirmTarget(null);
      setPageError(errorMessage(error, zh.wireguard.rotateFailed));
    } finally {
      setBusy(null);
    }
  };

  const retryRotationSave = async () => {
    if (!rotationState) return;
    setRotationState((prev) => (prev ? { ...prev, saving: true, error: null } : prev));
    try {
      await writeBackRotation(rotationState.peerName, rotationState.rotation, rotationState.privateKey);
      setRotationState((prev) => (prev ? { ...prev, saving: false } : prev));
      toast.show({ message: zh.wireguard.rotationConfigSaved });
    } catch (error) {
      setRotationState((prev) =>
        prev
          ? { ...prev, saving: false, error: errorMessage(error, zh.wireguard.rotationConfigSaveFailed) }
          : prev,
      );
    }
  };

  const ensureRotationSaved = async (peerName: string, rotation: WgRotation) => {
    let loaded = configQuery.data?.config;
    if (!loaded) {
      const result = await configQuery.refetch();
      loaded = result.data?.config;
    }
    const base = loaded ?? EMPTY_CONFIG;
    const peer = base.peers.find((item) => item.name === peerName);
    if (peer?.publicKey === rotation.newPublicKey) return;
    if (
      rotationState &&
      rotationState.rotation.newPublicKey === rotation.newPublicKey &&
      rotationState.privateKey
    ) {
      await writeBackRotation(peerName, rotation, rotationState.privateKey);
      return;
    }
    throw new Error(zh.wireguard.rotationNeedSave);
  };

  const confirmRotation = async (peerName: string) => {
    setRotationState((prev) => (prev ? { ...prev, busy: true, error: null } : prev));
    setBusy(`confirm:${peerName}`);
    setPageError(null);
    try {
      const rotation = rotations.find((item) => item.peer === peerName) ?? rotationState?.rotation;
      if (!rotation) throw new Error(zh.wireguard.confirmFailed);
      await ensureRotationSaved(peerName, rotation);
      const envelope = await runWireGuardAction(hubId, 'confirm_rotation', { peer: peerName });
      if (!envelope.ok) throw new Error(envelope.error?.message ?? zh.wireguard.confirmFailed);
      setRotationState(null);
      await invalidateState();
      await invalidateConfig();
      try {
        await applyNow();
        toast.show({ message: zh.wireguard.rotateConfirmedToast });
      } catch (error) {
        setPageError(errorMessage(error, zh.wireguard.applyFailed));
      }
    } catch (error) {
      setPageError(errorMessage(error, zh.wireguard.confirmFailed));
      setRotationState((prev) => (prev ? { ...prev, busy: false } : prev));
    } finally {
      setBusy(null);
    }
  };

  const cancelRotation = async (peerName: string) => {
    setRotationState((prev) => (prev ? { ...prev, busy: true, error: null } : prev));
    setBusy(`cancel:${peerName}`);
    setPageError(null);
    try {
      const envelope = await runWireGuardAction(hubId, 'cancel_rotation', { peer: peerName });
      if (!envelope.ok) throw new Error(envelope.error?.message ?? zh.wireguard.cancelFailed);
      const oldRotation =
        rotations.find((item) => item.peer === peerName) ?? rotationState?.rotation ?? null;
      // 回滚 D1：仅当 D1 仍是新钥对（rotate 时的立即写回）时才需要恢复旧钥；
      // 旧私钥来自取消响应（Agent 在轮换记录中留存），设备自持私钥时为空。
      const oldPublicKey = oldRotation?.oldPublicKey ?? '';
      const oldPrivateKey = envelope.client?.privateKey ?? '';
      try {
        const base = configQuery.data?.config ?? EMPTY_CONFIG;
        const peer = base.peers.find((item) => item.name === peerName);
        if (peer && oldPublicKey && oldRotation && peer.publicKey === oldRotation.newPublicKey) {
          const nextConfig = upsertPeer(base, {
            ...peer,
            publicKey: oldPublicKey,
            privateKey: oldPrivateKey,
          });
          const saved = await saveWireGuardConfig(hubId, nextConfig);
          writeBackAppConfig(queryClient, hubId, saved);
        }
      } catch {
        /* D1 回滚失败不阻断取消；下一次保存/应用会重新对齐 */
      }
      setRotationState(null);
      await invalidateState();
      toast.show({ message: zh.wireguard.rotateCanceledToast });
    } catch (error) {
      setPageError(errorMessage(error, zh.wireguard.cancelFailed));
      setRotationState((prev) => (prev ? { ...prev, busy: false } : prev));
    } finally {
      setBusy(null);
    }
  };

  const togglePeer = async (row: PeerRow) => {
    if (unreachable || busy !== null) return;
    setBusy(`toggle:${row.peer.name}`);
    setPageError(null);
    const appKey = ['hubs', hubId, 'apps', WIREGUARD_APP] as const;
    await queryClient.cancelQueries({ queryKey: appKey });
    const prevApp = queryClient.getQueryData<AppConfig | null>(appKey);
    const prevEnabled = row.peer.enabled;
    const nextEnabled = !prevEnabled;
    const baseConfig = prevApp?.config ? normalizeWgConfig(prevApp.config) : config;
    const nextConfig = setPeerEnabled(baseConfig, row.peer.name, nextEnabled);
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
      const saved = await saveWireGuardConfig(
        hubId,
        nextConfig,
        prevApp ? { baseRev: prevApp.rev } : undefined,
      );
      writeBackAppConfig(queryClient, hubId, saved);
      d1Saved = true;
      await applyNow();
      toast.show({
        message: fmt(prevEnabled ? zh.wireguard.disabledToast : zh.wireguard.enabledToast, {
          name: row.peer.name,
        }),
      });
    } catch (error) {
      const latestApp = queryClient.getQueryData<AppConfig | null>(appKey);
      const latestConfig = latestApp?.config ? normalizeWgConfig(latestApp.config) : baseConfig;
      const revertedConfig = setPeerEnabled(latestConfig, row.peer.name, prevEnabled);
      if (d1Saved) {
        try {
          const rolledBack = await saveWireGuardConfig(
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
      setPageError(errorMessage(error, zh.wireguard.saveFailed));
    } finally {
      setBusy(null);
    }
  };

  const deletePeer = async (
    peer: WgPeer,
    cleanup?: { impact: PeerDeleteImpact | null; options: CleanupOptions },
  ) => {
    setBusy(`delete:${peer.name}`);
    setPageError(null);
    try {
      // 1) 删除前先预取对端一键卸载脚本（含 host-ops 合并），删完后入口消失仍可直接复制
      const peerUninstallItem = await prefetchPeerUninstallItem(
        hubId,
        peer,
        cleanup?.impact?.hostOpsPeer ?? null,
      );
      // 2) 执行勾选的联动清理（端口转发、已发布应用/站点、host-ops）
      const summary = cleanup?.impact
        ? await executeDependencyCleanup(
            hubId,
            queryClient,
            {
              forwards: cleanup.impact.forwards,
              sites: cleanup.impact.sites,
              hostOpsPeerNames: cleanup.impact.hostOpsPeer ? [peer.name] : [],
              forwardConfig: cleanup.impact.forwardConfig,
              caddyConfig: cleanup.impact.caddyConfig,
              hostOpsConfig: cleanup.impact.hostOpsConfig,
            },
            cleanup.options,
          )
        : null;
      summary?.fwMessages.forEach((message) => toast.show({ message }));

      // 3) 删除 Peer 并下发 WireGuard
      const saved = await saveWireGuardConfig(hubId, removePeer(config, peer.name));
      writeBackAppConfig(queryClient, hubId, saved);
      await applyNow();
      setConfirmTarget(null);
      toast.show({ message: fmt(zh.wireguard.deletedToast, { name: peer.name }) });
      setUninstallResult({
        hubId,
        kind: 'peer',
        subjectName: peer.name,
        items: [peerUninstallItem],
        summary,
      });
      setUninstallResultOpen(true);
    } catch (error) {
      throw new Error(errorMessage(error, zh.wireguard.saveFailed));
    } finally {
      setBusy(null);
    }
  };

  const handleRowAction = (ref: ActionRef, row: PeerRow) => {
    if (ref.id === 'peer.update') {
      openPeerEdit(row.peer);
      return;
    }
    if (ref.id === 'peer.publishSite') {
      const peerIp = (row.peer.allowedIps[0] ?? '').split('/')[0] ?? '';
      void navigate({
        to: '/hubs/$hubId/sites',
        params: { hubId },
        search: {
          drawer: 'site:new',
          upstream: peerIp ? `${peerIp}:80` : undefined,
          peer: row.peer.name,
        },
      });
      return;
    }
    if (ref.id === 'peer.exportConfig') {
      void openExport(row.peer);
      return;
    }
    if (ref.id === 'peer.disable' || ref.id === 'peer.enable') {
      void togglePeer(row);
      return;
    }
    if (ref.id === 'peer.delete') {
      setConfirmTarget({ kind: 'delete', peer: row.peer });
    }
  };

  const handlePageAction = (ref: ActionRef) => {
    if (!channels.canApply) {
      setActionError(zh.channels.controlUnavailableDesc);
      return;
    }
    if (ref.id === 'wg.reinstall') {
      setReinstallConfirm(true);
      return;
    }
    if (ref.id === 'wg.disable' || ref.id === 'wg.enable') {
      setToggleServiceConfirm(ref.id === 'wg.enable' ? 'enable' : 'disable');
      return;
    }
    if (ref.id === 'wg.uninstall') {
      setUninstallPurge(true);
      setUninstallPurgePackages(canPkgInstall);
      setUninstallConfirm(true);
      return;
    }
    if (caddyMode) return;
    if (ref.id === 'peer.create') {
      openPeerCreate();
      return;
    }
    if (ref.id === 'wg.interface.update') {
      openInterface();
      return;
    }
    if (ref.id === 'wg.apply') {
      setApplyConfirm({ kind: 'page' });
    }
  };

  const columns: ColumnDef<PeerRow>[] = [
    {
      key: 'name',
      type: 'name',
      width: '22%',
      header: zh.wireguard.colName,
      value: (row) => row.peer.name,
      dot: (row) => peerTone(row),
      dotPulse: (row) => busy === `toggle:${row.peer.name}`,
    },
    {
      key: 'address',
      type: 'mono',
      header: zh.wireguard.colAddress,
      value: (row) => row.peer.allowedIps.join(', ') || '—',
    },
    {
      key: 'status',
      type: 'status',
      width: '136px',
      header: zh.wireguard.colStatus,
      status: (row) => ({
        ...peerBadge(row, unapplied),
        pulse: busy === `toggle:${row.peer.name}`,
      }),
    },
    {
      key: 'handshake',
      type: 'time',
      width: '128px',
      header: zh.wireguard.colHandshake,
      value: (row) => (row.runtime?.latestHandshake ? row.runtime.latestHandshake : 0),
    },
    { key: 'actions', type: 'actions', header: '' },
  ];

  const rowActions = (row: PeerRow): ActionRef[] => {
    const items: ActionRef[] = [action('peer.update'), action('peer.publishSite')];
    items.push(row.peer.enabled ? action('peer.disable') : action('peer.enable'));
    items.push(action('peer.delete'));
    return items;
  };

  const rowActionDisabled = (ref: ActionRef): string | undefined => {
    if (caddyMode) return zh.mode.wireguardReadOnly;
    const nodeWrite =
      ref.id === 'peer.disable' || ref.id === 'peer.enable' || ref.id === 'peer.delete';
    if (unreachable && nodeWrite) return writeDisabledReason;
    if (busy !== null && nodeWrite) return zh.common.saving;
    return undefined;
  };

  const sync: SyncStatusProps = unreachable
    ? { state: 'queued', label: zh.status.queued, offlineHint: zh.wireguard.offlineDesc }
    : unapplied
      ? { state: 'pending', rev: configState?.rev ?? undefined, label: zh.wireguard.unapplied }
      : { state: 'synced' };

  interface PageBanner {
    key: string;
    tone: Tone;
    title: string;
    description?: string;
    action?: ReactNode;
    priority: number;
  }

  const wireguardMissing = Boolean(status && !status.installed);

  const banners: PageBanner[] = [];
  if (caddyMode && !hidePeers) {
    banners.push({
      key: 'caddy-mode',
      tone: 'neutral',
      title: zh.mode.wireguardDisabledTitle,
      description: zh.mode.wireguardDisabledDesc,
      priority: -1,
    });
  }
  if (pageError) {
    banners.push({
      key: 'page-error',
      tone: 'danger',
      title: zh.wireguard.actionFailed,
      description: pageError,
      action: <Button label={zh.common.close} size="sm" onClick={() => setPageError(null)} />,
      priority: 0,
    });
  }
  if (lifecycleTask) {
    const t = lifecycleTask.response.task;
    const isErr = t.state === 'error';
    const isInstall = lifecycleTask.kind === 'install';
    const lastLog = t.logs?.at(-1);
    banners.push({
      key: 'lifecycle-task',
      tone: isErr ? 'danger' : 'info',
      title: isErr
        ? isInstall
          ? zh.wireguard.installFailed
          : zh.wireguard.uninstallFailed
        : installTaskText(
            lifecycleTask.response,
            isInstall ? zh.wireguard.installTaskState : zh.wireguard.uninstallTaskState,
          ),
      description: isErr ? (t.error?.message ?? lastLog) : lastLog,
      action: isErr ? (
        <Button label={zh.common.close} size="sm" onClick={() => setLifecycleTask(null)} />
      ) : (
        <Button
          label={zh.wireguard.installRefresh}
          size="sm"
          loading={lifecycleBusy}
          onClick={() => void refreshLifecycleTask()}
        />
      ),
      priority: 1,
    });
  }
  // S-05：离线横幅只由外壳 HubReadOnlyNotice 渲染一条（原始错误折进详情），页面不再重复。
  if (!hidePeers) {
    for (const rotation of rotations) {
      if (rotation.state === 'finalized') continue; // 等待下一次 apply 自动清理，无需提示
      if (rotation.state === 'expired') {
        // 超时已自动取消（R2）：Agent 侧新 peer 已删，D1 仍是新公钥，需要一键恢复旧钥。
        banners.push({
          key: `rotation-expired:${rotation.peer}`,
          tone: 'warn',
          title: zh.wireguard.rotationExpiredTitle,
          description: `${rotation.peer}：${zh.wireguard.rotationExpiredDesc}`,
          action: (
            <Button
              label={zh.wireguard.rotationRestoreKey}
              size="sm"
              disabled={unreachable}
              disabledReason={writeDisabledReason}
              onClick={() => void cancelRotation(rotation.peer)}
            />
          ),
          priority: 2,
        });
        continue;
      }
      banners.push({
        key: `rotation:${rotation.peer}`,
        tone: rotation.state === 'cutover' ? 'warn' : 'info',
        title: fmt(
          rotation.state === 'cutover'
            ? zh.wireguard.rotationCutoverTitle
            : zh.wireguard.rotationPendingTitle,
          {},
        ),
        description:
          rotation.state === 'cutover'
            ? fmt(zh.wireguard.rotationCutoverDesc, {
                time: formatAbsoluteTime(rotation.graceUntil),
              })
            : `${rotation.peer}：${zh.wireguard.rotationPendingDesc}`,
        action: (
          <Row gap={2}>
            <Button
              label={actionLabel(action('peer.cancelRotation'))}
              size="sm"
              onClick={() => void cancelRotation(rotation.peer)}
            />
            <Button
              label={actionLabel(action('peer.confirmRotation'))}
              variant="primary"
              size="sm"
              disabled={rotation.state !== 'cutover' || unreachable}
              disabledReason={
                unreachable ? writeDisabledReason : zh.wireguard.confirmDisabledPending
              }
              onClick={() => void confirmRotation(rotation.peer)}
            />
          </Row>
        ),
        priority: rotation.state === 'cutover' ? 2 : 3,
      });
    }
    // 适配器缺失 / 列表不可用只在节点确认在线时判定：离线时 Agent 读不到，不能据此说「未安装」。
    if (channels.presence === 'managed-online' && (adapterMissing || appsQuery.error)) {
      banners.push({
        key: 'adapter',
        tone: 'warn',
        title: zh.wireguard.adapterMissing,
        description:
          appsQuery.error instanceof Error
            ? appsQuery.error.message
            : zh.wireguard.adapterMissingDesc,
        priority: 4,
      });
    }
    const activeInstallTask = lifecycleTask?.kind === 'install' ? lifecycleTask.response : null;
    const confDirMissing = Boolean(status && status.installed && status.confDirPresent === false);
    const confDirReadonly = Boolean(
      status && status.installed && status.confDirPresent !== false && status.confDirWritable === false,
    );
    const confDirBlocked = confDirMissing || confDirReadonly;
    if (!configQuery.isLoading && !appsQuery.isLoading && confDirBlocked && !activeInstallTask) {
      banners.push({
        key: confDirMissing ? 'conf-dir-missing' : 'conf-dir-readonly',
        tone: 'danger',
        title: confDirMissing ? zh.wireguard.confDirMissingTitle : zh.wireguard.confDirReadonlyTitle,
        description: confDirMissing ? zh.wireguard.confDirMissingDesc : zh.wireguard.confDirReadonlyDesc,
        action: canPkgInstall ? (
          <Button
            label={zh.wireguard.installAction}
            size="sm"
            loading={lifecycleBusy}
            disabled={unreachable || caddyMode}
            disabledReason={caddyMode ? zh.mode.wireguardReadOnly : writeDisabledReason}
            onClick={() => setReinstallConfirm(true)}
          />
        ) : undefined,
        priority: 1,
      });
    }
    if (!configQuery.isLoading && !appsQuery.isLoading && (!configState?.exists || wireguardMissing)) {
      const missingDepsText = status?.missingDeps.length ? status.missingDeps.join('、') : '';
      banners.push({
        key: wireguardMissing ? 'not-installed' : 'not-configured',
        // 未安装 = 中性事实（按需安装，不是告警）；只有未配置才是信息提示。
        tone: wireguardMissing ? (missingDepsText ? 'warn' : 'neutral') : 'info',
        title: wireguardMissing
          ? zh.wireguard.notInstalledTitle
          : status?.running
            ? zh.wireguard.notConfiguredRunningTitle
            : zh.wireguard.notConfiguredTitle,
        description: activeInstallTask
          ? installTaskText(activeInstallTask, zh.wireguard.installTaskState)
          : wireguardMissing
            ? missingDepsText
              ? fmt(zh.wireguard.missingDepsDesc, { deps: missingDepsText })
              : zh.wireguard.notInstalledDesc
            : status?.running
              ? zh.wireguard.notConfiguredRunningDesc
              : zh.wireguard.notConfiguredDesc,
        action:
          canPkgInstall && wireguardMissing ? (
            activeInstallTask ? (
              <Button
                label={zh.wireguard.installRefresh}
                size="sm"
                loading={lifecycleBusy}
                onClick={() => void refreshLifecycleTask()}
              />
            ) : (
              <Button
                label={zh.wireguard.installAction}
                size="sm"
                loading={lifecycleBusy}
                disabled={unreachable || caddyMode}
                disabledReason={caddyMode ? zh.mode.wireguardReadOnly : writeDisabledReason}
                onClick={() => setReinstallConfirm(true)}
              />
            )
          ) : !wireguardMissing && !confDirBlocked ? (
            <Button
              label={zh.wireguard.configureInterfaceAction}
              size="sm"
              disabled={caddyMode}
              disabledReason={caddyMode ? zh.mode.wireguardReadOnly : undefined}
              onClick={openInterface}
            />
          ) : undefined,
        priority: 5,
      });
    }
    if (unapplied) {
      banners.push({
        key: 'unapplied',
        tone: 'info',
        title: zh.wireguard.unapplied,
        description: zh.wireguard.unappliedDesc,
        action: (
          <Button
            label={actionLabel(action('wg.apply'))}
            size="sm"
            loading={busy === 'wg.apply'}
            disabled={unreachable || caddyMode || wireguardMissing}
            disabledReason={
              caddyMode
                ? zh.mode.wireguardReadOnly
                : wireguardMissing
                  ? zh.wireguard.installRequiredReason
                  : writeDisabledReason
            }
            onClick={() => handlePageAction(action('wg.apply'))}
          />
        ),
        priority: 6,
      });
    }
    if (uninstallResult && !uninstallResultOpen && uninstallResult.hubId === hubId) {
      banners.push({
        key: 'peer-uninstall-followup',
        tone: 'info',
        title:
          uninstallResult.kind === 'peer'
            ? fmt(zh.wireguard.cleanupResultBannerPeerTitle, {
                name: uninstallResult.subjectName,
              })
            : fmt(zh.wireguard.cleanupResultBannerWgTitle, {
                count: uninstallResult.items.length,
              }),
        action: (
          <Row gap={2}>
            <Button
              label={zh.wireguard.cleanupResultBannerAction}
              size="sm"
              onClick={() => setUninstallResultOpen(true)}
            />
            <Button
              label={zh.common.close}
              size="sm"
              variant="ghost"
              onClick={() => setUninstallResult(null)}
            />
          </Row>
        ),
        priority: 2,
      });
    }
    if (config.peers.length > 0 && !config.interface.publicEndpoint.trim()) {
      banners.push({
        key: 'endpoint',
        tone: 'warn',
        title: zh.wireguard.publicEndpointMissing,
        description: zh.wireguard.publicEndpointMissingDesc,
        priority: 7,
      });
    }
  }
  const visibleBanners = banners.sort((a, b) => a.priority - b.priority).slice(0, 2);

  const drawerPeer =
    peerForm?.mode === 'edit' && peerForm.originalName
      ? (config.peers.find((peer) => peer.name === peerForm.originalName) ?? null)
      : null;
  const drawerPeerRuntime = drawerPeer
    ? (rows.find((row) => row.peer.name === drawerPeer.name)?.runtime ?? null)
    : null;

  // 端口转发卡：目标来源下拉用（节点未安装或已停用 WireGuard 时过滤 Peer 目标）
  const peerTargets =
    caddyMode || wireguardMissing
      ? []
      : config.peers
          .map((peer) => ({ name: peer.name, host: (peer.allowedIps[0] ?? '').split('/')[0] ?? '' }))
          .filter((peer) => peer.host);
  const hideEmptyPeers = !configQuery.isLoading && rows.length === 0 && wireguardMissing;
  const peerDrawerActive = Boolean(peerForm || exportState || ifaceForm);

  return (
    <Stack gap={4}>
      <PageHeader
        title={zh.nav.wireguard}
        scope={hubName}
        summary={
          !hidePeers && config.peers.length > 0
            ? fmt(zh.wireguard.summaryPeers, { count: config.peers.length })
            : undefined
        }
        sync={sync}
        primaryAction={caddyMode ? undefined : action('peer.create')}
        secondaryActions={caddyMode ? undefined : [action('wg.interface.update')]}
        moreActions={
          caddyMode
            ? [
                ...(configState?.exists ? [action('wg.enable')] : []),
                action('wg.uninstall'),
              ]
            : [
                ...(configState?.exists ? [action('wg.disable')] : []),
                action('wg.uninstall'),
              ]
        }
        pendingAction={
          busy === 'wg.apply' || busy === 'wg.enable' || busy === 'wg.disable' ? busy : undefined
        }
        actionsDisabled={!channels.canApply}
        actionsDisabledReason={zh.channels.controlUnavailableDesc}
        actionDisabled={(act) =>
          act.id === 'peer.create' && wireguardMissing
            ? zh.wireguard.installRequiredReason
            : undefined
        }
        onAction={handlePageAction}
      />

      {actionError ? <InlineError message={actionError} onDismiss={() => setActionError(null)} /> : null}

      {!hidePeers && configQuery.error ? (
        <Banner
          tone="danger"
          title={fmt(zh.errors.loadTitle, { page: zh.nav.wireguard })}
          description={(configQuery.error as Error).message}
          action={
            <Button label={zh.common.retry} size="sm" onClick={() => void configQuery.refetch()} />
          }
        />
      ) : null}

      {visibleBanners.map((banner) => (
        <Banner
          key={banner.key}
          tone={banner.tone}
          title={banner.title}
          description={banner.description}
          action={banner.action}
        />
      ))}

      {!hidePeers && !hideEmptyPeers ? (
        <Table
          rows={configQuery.isLoading ? undefined : rows}
          columns={columns}
          rowKey={(row) => row.peer.name}
          objectLabel={zh.nav.wireguard}
          search={
            config.peers.length > 5 || searchText.length > 0
              ? {
                  value: searchText,
                  onChange: setSearchText,
                  placeholder: zh.wireguard.searchPlaceholder,
                }
              : undefined
          }
          empty={{
            icon: 'users',
            title: zh.wireguard.emptyTitle,
            description: zh.wireguard.emptyHint,
            action: (
              <Button
                label={actionLabel(action('peer.create'))}
                variant="primary"
                icon="plus"
                onClick={openPeerCreate}
              />
            ),
          }}
          rowActions={rowActions}
          rowActionDisabled={rowActionDisabled}
          onRowAction={handleRowAction}
          onRowOpen={caddyMode ? undefined : (row) => openPeerEdit(row.peer)}
        />
      ) : null}

      <ForwardsCard
        hubId={hubId}
        hubName={hubName}
        peers={peerTargets}
        wgSubnet={config.interface.address}
        peerDrawerActive={peerDrawerActive}
        onOpen={() => {
          setPeerForm(null);
          setExportState(null);
          setDrawerSearch(undefined);
        }}
      />

      {peerForm ? (
        <PeerDrawer
          form={peerForm}
          errors={peerErrors}
          error={peerError}
          saving={peerSaving}
          offlineReason={writeDisabledReason}
          hubName={hubName}
          hubId={hubId}
          peer={drawerPeer}
          runtimePublicKey={drawerPeerRuntime?.publicKey ?? drawerPeer?.publicKey ?? ''}
          rotationActive={Boolean(
            drawerPeer &&
              rotations.some(
                (item) =>
                  item.peer === drawerPeer.name &&
                  (item.state === 'pending' || item.state === 'cutover'),
              ),
          )}
          peerOptions={(config?.peers ?? [])
            .filter((item) => item.name !== peerForm.name)
            .map((item) => ({ value: item.name, label: item.name }))}
          customPostUp={Boolean(config?.interface.postUp?.trim())}
          onChange={(next) => setPeerForm({ ...peerForm, ...next })}
          onClose={closePeerDrawer}
          onSave={(apply) => void savePeer(apply)}
          onRedeploy={requestRedeploy}
          onRotate={requestRotate}
          onMigrate={requestMigrate}
        />
      ) : null}

      {migrationSource ? (
        <MigrationDrawer
          peer={migrationSource}
          sourceHubId={hubId}
          sourceHubName={hubName}
          onClose={() => setMigrationSource(null)}
          onDone={invalidateConfig}
        />
      ) : null}

      {ifaceForm ? (
        <InterfaceDrawer
          form={ifaceForm}
          errors={ifaceErrors}
          error={ifaceError}
          saving={ifaceSaving}
          offlineReason={writeDisabledReason}
          hubName={hubName}
          publicKey={config.interface.publicKey}
          onChange={(next) => setIfaceForm({ ...ifaceForm, ...next })}
          onClose={() => setIfaceForm(null)}
          onSave={(apply) => void saveInterface(apply)}
          onReinstall={() => {
            setIfaceForm(null);
            setReinstallConfirm(true);
          }}
          onUninstall={() => {
            setIfaceForm(null);
            setUninstallPurge(false);
            setUninstallConfirm(true);
          }}
        />
      ) : null}

      {exportState && !peerForm ? (
        <ExportDrawer
          state={exportState}
          canApply={channels.canApply}
          onClose={() => setExportState(null)}
          onRetry={() => void openExport(exportState.peer)}
          onTabChange={(tab) =>
            setExportState((prev) => (prev && prev.tab !== tab ? { ...prev, tab } : prev))
          }
          onGoApply={() => {
            // B-1：引导直达「应用配置」确认（复用页头同一动作，不新增第二种入口）
            setExportState(null);
            setApplyConfirm({ kind: 'page' });
          }}
        />
      ) : null}

      {rotationState && liveRotation ? (
        <RotationDrawer
          state={rotationState}
          rotation={liveRotation}
          offlineReason={writeDisabledReason}
          onClose={() => setRotationState(null)}
          onRetrySave={() => void retryRotationSave()}
          onConfirm={() => void confirmRotation(rotationState.peerName)}
          onCancel={() => void cancelRotation(rotationState.peerName)}
        />
      ) : null}

      {reinstallConfirm ? (
        <ConfirmAction
          open
          action={action('wg.reinstall')}
          title={zh.wireguard.installTitle}
          body={zh.wireguard.installBody}
          confirmLabel={zh.wireguard.installConfirm}
          onCancel={() => setReinstallConfirm(false)}
          onConfirm={submitInstall}
        />
      ) : null}

      {toggleServiceConfirm ? (
        <ConfirmAction
          open
          action={action(toggleServiceConfirm === 'enable' ? 'wg.enable' : 'wg.disable')}
          title={fmt(
            toggleServiceConfirm === 'enable'
              ? zh.wireguard.enableConfirmTitle
              : zh.wireguard.disableConfirmTitle,
            { hub: hubName },
          )}
          body={
            toggleServiceConfirm === 'enable'
              ? zh.wireguard.enableConfirmBody
              : zh.wireguard.disableConfirmBody
          }
          confirmLabel={
            toggleServiceConfirm === 'enable'
              ? zh.wireguard.enableConfirmLabel
              : zh.wireguard.disableConfirmLabel
          }
          onCancel={() => setToggleServiceConfirm(null)}
          onConfirm={submitToggleService}
        />
      ) : null}

      {uninstallConfirm ? (
        <WgUninstallConfirmDialog
          open
          hubId={hubId}
          actionRef={action('wg.uninstall')}
          title={fmt(zh.wireguard.uninstallTitle, { hub: hubName })}
          body={zh.wireguard.uninstallBody}
          confirmLabel={zh.wireguard.uninstallConfirmLabel}
          wgConfig={config}
          onNavigateFirewall={() =>
            void navigate({ to: '/hubs/$hubId/ops', params: { hubId }, search: { seg: 'firewall' } })
          }
          onCancel={() => setUninstallConfirm(false)}
          onConfirm={submitUninstall}
          extraOptions={
            <Stack gap={2}>
              <Checkbox
                checked={uninstallPurge}
                onChange={setUninstallPurge}
                label={zh.wireguard.uninstallPurgeLabel}
              />
              {canPkgInstall ? (
                <Checkbox
                  checked={uninstallPurgePackages}
                  onChange={setUninstallPurgePackages}
                  label={zh.wireguard.uninstallPurgePackagesLabel}
                />
              ) : null}
            </Stack>
          }
        />
      ) : null}

      {applyConfirm ? (
        <ConfirmAction
          open
          action={action('wg.apply')}
          title={zh.wireguard.applyConfirmTitle}
          body={
            applyConfirm.kind === 'interface'
              ? !status?.running && config.peers.length === 0
                ? zh.wireguard.applyConfirmFirstBody
                : zh.wireguard.applyConfirmBody
              : zh.wireguard.unappliedDesc
          }
          confirmLabel={actionLabel(action('wg.apply'))}
          onCancel={() => {
            const state = applyConfirm;
            setApplyConfirm(null);
            // 恢复抽屉与未保存内容：用户只是取消了「应用」。
            if (state.kind === 'interface') setIfaceForm(state.form);
          }}
          onConfirm={async () => {
            setPageError(null);
            if (applyConfirm.kind === 'interface') {
              const saved = await saveWireGuardConfig(hubId, applyConfirm.config);
              writeBackAppConfig(queryClient, hubId, saved);
            }
            try {
              await applyNow();
            } catch (error) {
              if (applyConfirm.kind === 'interface') {
                // D1 已保存成功，仅下发失败：关闭弹窗避免用户被困在确认框里以为没保存，
                // 错误落在页顶横幅，配合「有未生效的改动 → 立即生效」重试。
                setApplyConfirm(null);
                setPageError(errorMessage(error, zh.wireguard.applyFailed));
                toast.show({ message: zh.wireguard.savedApplyFailedToast });
                return;
              }
              throw error;
            }
            setPageError(null);
            toast.show({ message: zh.wireguard.appliedToast });
            setApplyConfirm(null);
          }}
        />
      ) : null}

      {peerSiteSync ? (
        <ConfirmAction
          open
          action={action('wg.apply')}
          title={zh.wireguard.syncSitesTitle}
          body={fmt(zh.wireguard.syncSitesDesc, {
            peer: peerSiteSync.existing.name,
            oldIp: primaryPeerIp(peerSiteSync.existing),
            newIp: primaryPeerIp(peerSiteSync.peer),
          })}
          confirmLabel={zh.wireguard.syncSitesConfirm}
          onCancel={() => {
            const prompt = peerSiteSync;
            setPeerSiteSync(null);
            if (prompt) {
              setPeerForm(prompt.form);
              setDrawerSearch(`peer:${encodeURIComponent(prompt.existing.name)}`);
            }
          }}
          onConfirm={async () => {
            const prompt = peerSiteSync;
            if (!prompt) return;
            setPeerSiteSync(null);
            await commitPeer({
              nextConfig: prompt.nextConfig,
              peer: prompt.peer,
              isCreate: prompt.isCreate,
              apply: prompt.apply,
              form: prompt.form,
              siteSync: syncSitesChecked
                ? {
                    caddyConfig: prompt.caddyConfig,
                    existing: prompt.existing,
                    newIp: primaryPeerIp(prompt.peer),
                  }
                : undefined,
            });
          }}
        >
          <Stack gap={2}>
            <Checkbox
              checked={syncSitesChecked}
              onChange={setSyncSitesChecked}
              label={zh.wireguard.syncSitesCheckbox}
            />
            {peerSiteSync.impacts.map((impact) => (
              <div key={impact.site.name} className="ui-muted">
                {impact.site.name}
                {impact.site.domains.length > 0 ? ` · ${impact.site.domains.join(', ')}` : ''}
                {` · ${impact.currentHost}:${impact.currentPort ?? 80}`}
                {!impact.hostMatchesOld
                  ? ` · ${fmt(zh.wireguard.syncSitesHostChanged, {
                      host: impact.currentHost,
                    })}`
                  : ''}
                {impact.portManuallyChanged
                  ? ` · ${fmt(zh.wireguard.syncSitesPortChanged, {
                      port: impact.currentPort ?? 80,
                      sourcePort: impact.site.sourcePort ?? 80,
                    })}`
                  : ''}
                {!impact.site.sourcePeer ? ` · ${zh.wireguard.syncSitesLegacy}` : ''}
              </div>
            ))}
          </Stack>
        </ConfirmAction>
      ) : null}

      {confirmTarget && confirmTarget.kind === 'delete' ? (
        <PeerDeleteConfirmDialog
          open
          hubId={hubId}
          peer={confirmTarget.peer}
          onCancel={() => setConfirmTarget(null)}
          onConfirm={(cleanup) => deletePeer(confirmTarget.peer, cleanup)}
        />
      ) : null}

      {confirmTarget && confirmTarget.kind === 'rotate' ? (
        <ConfirmAction
          open
          action={action('peer.rotate')}
          title={fmt(zh.wireguard.rotateConfirmTitle, { name: confirmTarget.peer.name })}
          body={zh.wireguard.rotateConfirmBody}
          confirmLabel={actionLabel(action('peer.rotate'))}
          targetName={confirmTarget.peer.name}
          onCancel={() => setConfirmTarget(null)}
          onConfirm={() => startRotation(confirmTarget.peer)}
        />
      ) : null}

      <PeerUninstallResultDialog
        open={uninstallResultOpen && Boolean(uninstallResult)}
        result={uninstallResult}
        onClose={() => setUninstallResultOpen(false)}
        onUpdateItemCommand={(peerName, command) =>
          setUninstallResult((prev) =>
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
    </Stack>
  );
}

/* -------------------------------------------------------------- PeerDrawer */

function PeerDrawer({
  form,
  errors,
  error,
  saving,
  offlineReason,
  hubName,
  hubId,
  peer,
  runtimePublicKey,
  rotationActive,
  peerOptions,
  customPostUp,
  onChange,
  onClose,
  onSave,
  onRedeploy,
  onRotate,
  onMigrate,
}: {
  form: PeerFormState;
  errors: PeerErrors;
  error: string | null;
  saving: boolean;
  offlineReason?: string;
  hubName: string;
  hubId: string;
  peer: WgPeer | null;
  runtimePublicKey: string;
  rotationActive: boolean;
  /** 可选为互通对象的其它 Peer（排除自己）。 */
  peerOptions: { value: string; label: string }[];
  /** 接口是否设置了自定义 PostUp（N-5）：为真时网络策略不生效。 */
  customPostUp: boolean;
  onChange: (patch: Partial<PeerFormState>) => void;
  onClose: () => void;
  onSave: (apply: boolean) => void;
  onRedeploy: (peer: WgPeer) => void;
  onRotate: (peer: WgPeer) => void;
  onMigrate: (peer: WgPeer) => void;
}) {
  const [tab, setTab] = useState<'config' | 'ops'>('config');
  // 「全部流量走 Hub」的风险确认（U3）：唯一会让 VM 当场失联的选项，必须二次确认。
  const [egressWarning, setEgressWarning] = useState(false);
  const [riskAcknowledged, setRiskAcknowledged] = useState(false);
  useEffect(() => {
    if (form.mode === 'create' || !peer) setTab('config');
  }, [form.mode, peer]);
  const dirty = peerSignature(form) !== form.initial;
  const showTabs = form.mode === 'edit' && Boolean(peer);
  return (
    <Drawer
      size={tab === 'ops' ? 'wide' : 'default'}
      open
      title={form.mode === 'create' ? zh.wireguard.addTitle : (peer?.name ?? zh.wireguard.editTitle)}
      context={fmt(zh.wireguard.peerContext, { hub: hubName })}
      dirty={dirty}
      onClose={onClose}
      footer={
        tab === 'config' ? (
          <Row gap={2}>
            <Button label={zh.common.cancel} onClick={onClose} />
            <Button
              label={zh.common.save}
              loading={saving}
              disabled={!dirty || saving}
              disabledReason={zh.common.noChanges}
              onClick={() => onSave(false)}
            />
            <Button
              label={zh.common.saveAndApply}
              variant="primary"
              loading={saving}
              disabled={!dirty || saving || Boolean(offlineReason)}
              disabledReason={offlineReason ?? zh.common.noChanges}
              onClick={() => onSave(true)}
            />
          </Row>
        ) : (
          <Row gap={2}>
            <Button label={zh.common.close} onClick={onClose} />
          </Row>
        )
      }
    >
      <Stack gap={4}>
        {showTabs ? (
          <Tabs
            items={[
              { key: 'config', label: zh.hostOps.tabConfig },
              { key: 'ops', label: zh.hostOps.tab },
            ]}
            active={tab}
            onChange={(key) => setTab(key === 'ops' ? 'ops' : 'config')}
          />
        ) : null}
        {tab === 'ops' && peer ? (
          <PeerOpsPanel hubId={hubId} peer={peer} offlineReason={offlineReason} />
        ) : (
          <>
            <Field id="peer-name" label={zh.wireguard.colName} help={zh.wireguard.nameHelp} error={errors.name}>
              <TextInput
                id="peer-name"
                value={form.name}
                autoComplete="off"
                onChange={(value) => onChange({ name: value })}
              />
            </Field>
            <Field
              id="peer-allowed-ips"
              label={zh.wireguard.allowedIps}
              help={zh.wireguard.allowedIpsHelp}
              error={errors.allowedIps}
            >
              <TextInput
                id="peer-allowed-ips"
                value={form.allowedIps}
                mono
                onChange={(value) => onChange({ allowedIps: value })}
              />
            </Field>
            <Field id="peer-enabled" label={zh.wireguard.enabled} help={zh.wireguard.enabledHelp} variant="row">
              <Toggle
                checked={form.enabled}
                label={zh.wireguard.enabled}
                onChange={(checked) => onChange({ enabled: checked })}
              />
            </Field>

            {/*
              网络策略（2026-11-16 U3）。两项都是服务端强制执行（渲染 wg0→wg0 的 FORWARD
              规则），不完全依赖客户端 AllowedIPs —— 后者用户随时能改。
            */}
            {customPostUp ? <Banner tone="warn" title={zh.wireguard.network.customPostUpWarn} /> : null}
            <Field
              id="peer-reach"
              label={zh.wireguard.network.reach}
              help={zh.wireguard.network.reachHelp}
            >
              <Select
                id="peer-reach"
                value={form.reach}
                options={[
                  { value: 'hub', label: zh.wireguard.network.reachHub },
                  { value: 'peers', label: zh.wireguard.network.reachPeers },
                  { value: 'all', label: zh.wireguard.network.reachAll },
                ]}
                onChange={(value) => onChange({ reach: value as WgPeerReach })}
              />
            </Field>
            {form.reach === 'peers' ? (
              <Field
                id="peer-reach-peers"
                label={zh.wireguard.network.reachPeersLabel}
                help={zh.wireguard.network.reachPeersHelp}
                error={errors.allowedIps}
              >
                <div className="ui-check-list" id="peer-reach-peers">
                  {peerOptions.length === 0 ? (
                    <p className="ui-field-help">{zh.wireguard.network.noOtherPeers}</p>
                  ) : (
                    peerOptions.map((option) => (
                      <Checkbox
                        key={option.value}
                        checked={form.reachPeers.includes(option.value)}
                        label={option.label}
                        onChange={(checked) => {
                          const next = checked
                            ? [...form.reachPeers, option.value]
                            : form.reachPeers.filter((item) => item !== option.value);
                          onChange({ reachPeers: next });
                        }}
                      />
                    ))
                  )}
                </div>
              </Field>
            ) : null}
            <Field
              id="peer-egress"
              label={zh.wireguard.network.egress}
              help={zh.wireguard.network.egressHelp}
            >
              <Select
                id="peer-egress"
                value={form.egress}
                options={[
                  { value: 'internal', label: zh.wireguard.network.egressInternal },
                  // 2026-11-16 真机验证：经 Hub 出网不通（包出去 9 个、NAT 只命中 4 个，
                  // 回包不返回）。在根因定位并修好之前不放出来 —— 留一个坏选项比没有更糟。
                  {
                    value: 'all',
                    label: zh.wireguard.network.egressAllExperimental,
                    disabled: true,
                    description: zh.wireguard.network.egressAllDisabledReason,
                  },
                ]}
                onChange={(value) => {
                  const next = value as WgPeerEgress;
                  if (next === 'all') return; // 已置灰，双保险
                  onChange({ egress: next });
                }}
              />
            </Field>
            {form.egress === 'all' ? (
              <Banner
                tone="danger"
                title={zh.wireguard.network.egressAllBanner}
                description={zh.wireguard.network.egressAllBannerDesc}
              />
            ) : null}
            {/*
              「全部流量走 Hub」二次确认（U3）：抽屉内行内确认，不再叠 Dialog（§8.3 / §8.11）。
              必须勾选「我已了解」才能继续；取消退回安全值。
            */}
            {egressWarning ? (
              <InlineConfirm
                title={zh.wireguard.network.egressWarnTitle}
                body={[
                  zh.wireguard.network.egressWarnBody1,
                  zh.wireguard.network.egressWarnBody2,
                  zh.wireguard.network.egressWarnBody3,
                  zh.wireguard.network.egressWarnBody4,
                ]}
                confirmLabel={zh.wireguard.network.egressWarnConfirm}
                cancelLabel={zh.wireguard.network.egressWarnCancel}
                confirmDisabled={!riskAcknowledged}
                onCancel={() => {
                  onChange({ egress: 'internal' });
                  setEgressWarning(false);
                  setRiskAcknowledged(false);
                }}
                onConfirm={() => {
                  if (!riskAcknowledged) return;
                  setEgressWarning(false);
                  setRiskAcknowledged(false);
                }}
              >
                <Checkbox
                  checked={riskAcknowledged}
                  onChange={setRiskAcknowledged}
                  label={zh.wireguard.network.egressWarnAck}
                />
              </InlineConfirm>
            ) : null}

            <AdvancedSection title={zh.common.advancedSection}>
              <Stack gap={4}>
                <Field
                  id="peer-keepalive"
                  label={zh.wireguard.keepalive}
                  help={zh.wireguard.keepaliveHelp}
                  error={errors.keepalive}
                >
                  <NumberInput
                    id="peer-keepalive"
                    value={form.keepalive}
                    min={0}
                    max={65535}
                    suffix={zh.common.seconds}
                    onChange={(value) => onChange({ keepalive: value })}
                  />
                </Field>
                <Field
                  id="peer-public-key"
                  label={zh.wireguard.publicKey}
                  help={zh.wireguard.publicKeyHelp}
                  error={errors.publicKey}
                  optional
                >
                  <TextInput
                    id="peer-public-key"
                    value={form.publicKey}
                    mono
                    onChange={(value) => onChange({ publicKey: value })}
                  />
                </Field>
                {form.mode === 'edit' && peer ? (
                  <>
                    <KeyValue
                      items={[
                        {
                          key: zh.wireguard.peerActivePublicKey,
                          value: runtimePublicKey || zh.wireguard.peerActivePublicKeyMissing,
                          mono: Boolean(runtimePublicKey),
                          copyValue: runtimePublicKey || undefined,
                        },
                      ]}
                    />
                    <Row gap={2} wrap>
                      <Button
                        label={actionLabel(action('peer.exportConfig'))}
                        icon="refresh"
                        disabled={Boolean(offlineReason)}
                        disabledReason={offlineReason}
                        onClick={() => onRedeploy(peer)}
                      />
                      <Button
                        label={actionLabel(action('peer.rotate'))}
                        icon="refresh"
                        disabled={rotationActive || Boolean(offlineReason)}
                        disabledReason={offlineReason ?? zh.wireguard.rotateActiveReason}
                        onClick={() => onRotate(peer)}
                      />
                      <Button
                        label={actionLabel(action('peer.migrate'))}
                        icon="arrow"
                        disabled={rotationActive}
                        disabledReason={zh.wireguard.rotateActiveReason}
                        onClick={() => onMigrate(peer)}
                      />
                    </Row>
                  </>
                ) : null}
              </Stack>
            </AdvancedSection>
            <Banner tone="info" title={zh.wireguard.privateKeyNote} />
            {error ? <Banner tone="danger" title={zh.wireguard.saveFailed} description={error} /> : null}
          </>
        )}
      </Stack>
    </Drawer>
  );
}

/* -------------------------------------------------------- MigrationDrawer */

interface MigrationResult {
  nodeName: string;
  peerName: string;
  address: string;
  script: string;
  command?: string;
}

function MigrationDrawer({
  peer,
  sourceHubId,
  sourceHubName,
  onClose,
  onDone,
}: {
  peer: WgPeer;
  sourceHubId: string;
  sourceHubName: string;
  onClose: () => void;
  onDone: () => Promise<void>;
}) {
  const queryClient = useQueryClient();
  const nodesQuery = useQuery(hubsQueryOptions());
  const [targetId, setTargetId] = useState('');
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [result, setResult] = useState<MigrationResult | null>(null);

  const targetConfigQuery = useQuery(wireGuardConfigQueryOptions(targetId));
  const targetModeQuery = useQuery(nodeModeQueryOptions(targetId));

  const nodes = (nodesQuery.data ?? []).filter((node) => node.id !== sourceHubId);
  const options = nodes.map((node) => ({
    value: node.id,
    label: node.status === 'offline' ? `${node.name}（离线）` : node.name,
    disabled: node.status === 'offline',
  }));
  const targetName = nodes.find((node) => node.id === targetId)?.name ?? targetId;
  const targetState = targetConfigQuery.data;
  const targetMissing = Boolean(targetId) && targetConfigQuery.isSuccess && !targetState?.exists;
  const targetCaddy = targetModeQuery.data?.mode === 'caddy';
  const endpointMissing = Boolean(targetState?.exists) && !targetState?.config.interface.publicEndpoint.trim();
  const planned =
    targetState?.exists && targetState.config ? migrationPeer(targetState.config, peer) : null;
  const reason = !targetId
    ? zh.wireguard.migrateTargetPlaceholder
    : targetMissing
      ? zh.wireguard.migrateTargetConfigMissing
      : targetCaddy
        ? zh.wireguard.migrateTargetCaddy
        : endpointMissing
          ? zh.wireguard.migrateTargetEndpointMissing
          : !targetState || !planned
            ? zh.wireguard.migrateTargetPlaceholder
            : undefined;

  async function run() {
    if (!targetId || !targetState?.exists || !planned) return;
    setBusy(true);
    setError(null);
    try {
      const saved = await saveWireGuardConfig(targetId, upsertPeer(targetState.config, planned));
      writeBackAppConfig(queryClient, targetId, saved);
      const applied = await runWireGuardAction(targetId, 'apply');
      if (!applied.ok) throw new Error(applied.error?.message ?? zh.wireguard.applyFailed);
      markAppConfigApplied(queryClient, targetId, WIREGUARD_APP);
      const envelope = await runWireGuardAction(targetId, 'peer_install_script', {
        peer: planned.name,
      });
      if (!envelope.ok) throw new Error(envelope.error?.message ?? zh.wireguard.scriptUnavailable);
      const script = clientConfigText(envelope);
      if (!script) throw new Error(zh.wireguard.scriptUnavailable);
      let command: string | undefined;
      try {
        command = (
          await createBootstrapCommand({
            script,
            kind: 'wg-peer',
            nodeId: targetId,
            sudo: true,
          })
        ).command;
      } catch {
        // 引导票据不可用时保留完整脚本展示
      }
      setResult({
        nodeName: targetName,
        peerName: planned.name,
        address: planned.allowedIps[0] ?? '',
        script,
        command,
      });
      void queryClient.invalidateQueries({ queryKey: ['hubs', targetId] });
      await onDone();
    } catch (err) {
      setError(errorMessage(err, zh.wireguard.migrateFailed));
    } finally {
      setBusy(false);
    }
  }

  return (
    <Drawer
      open
      title={zh.wireguard.migrateTitle}
      context={fmt(zh.wireguard.migrateContext, { name: peer.name })}
      onClose={onClose}
      footer={
        <Row gap={2}>
          <Button label={zh.common.close} onClick={onClose} />
          {result ? (
            <Button
              label={zh.wireguard.downloadScript}
              icon="download"
              variant="primary"
              onClick={() => downloadTextFile(result.script, `${result.peerName}-install.sh`)}
            />
          ) : (
            <Button
              label={zh.wireguard.migrateStart}
              variant="primary"
              loading={busy}
              disabled={Boolean(reason) || busy}
              disabledReason={reason}
              onClick={() => void run()}
            />
          )}
        </Row>
      }
    >
      <Stack gap={4}>
        <Banner
          tone="info"
          title={zh.wireguard.migrateIntro}
          description={fmt(zh.wireguard.migrateSourceNode, { name: sourceHubName })}
        />
        {result ? (
          <>
            <Banner tone="ok" title={zh.wireguard.migrateDoneTitle} description={zh.wireguard.migrateDoneDesc} />
            <KeyValue
              items={[
                { key: zh.wireguard.migrateTarget, value: result.nodeName },
                { key: zh.wireguard.colName, value: result.peerName, mono: true },
                { key: zh.wireguard.colAddress, value: result.address, mono: true },
              ]}
            />
            <CodeBlock
              code={result.command || result.script}
              label={result.command ? zh.hostOps.installCommand : `${result.peerName}-install.sh`}
            />
            {result.command ? (
              <>
                <p className="ui-field-help">{zh.agent.bootstrapTtlHint}</p>
                <AdvancedSection title={zh.agent.viewFullScript}>
                  <CodeBlock code={result.script} label={`${result.peerName}-install.sh`} />
                </AdvancedSection>
              </>
            ) : null}
            <Banner tone="warn" title={zh.wireguard.migrateSourceHint} />
          </>
        ) : (
          <>
            <Field
              id="migrate-target"
              label={zh.wireguard.migrateTarget}
              help={nodesQuery.isSuccess && options.length === 0 ? zh.wireguard.migrateNoTargets : undefined}
            >
              <Select
                id="migrate-target"
                value={targetId}
                options={options}
                placeholder={zh.wireguard.migrateTargetPlaceholder}
                onChange={setTargetId}
              />
            </Field>
            {targetMissing ? (
              <Banner tone="warn" title={zh.wireguard.migrateTargetConfigMissing} />
            ) : null}
            {targetCaddy ? <Banner tone="warn" title={zh.wireguard.migrateTargetCaddy} /> : null}
            {endpointMissing ? (
              <Banner tone="warn" title={zh.wireguard.migrateTargetEndpointMissing} />
            ) : null}
            {targetState?.exists && targetState.appliedRev !== targetState.rev ? (
              <Banner tone="info" title={zh.wireguard.migrateUnappliedHint} />
            ) : null}
            {planned ? (
              <KeyValue
                items={[
                  { key: zh.wireguard.colName, value: planned.name, mono: true },
                  { key: zh.wireguard.colAddress, value: planned.allowedIps[0] ?? '', mono: true },
                ]}
              />
            ) : null}
            {error ? (
              <Banner tone="danger" title={zh.wireguard.migrateFailed} description={error} />
            ) : null}
          </>
        )}
      </Stack>
    </Drawer>
  );
}

/* --------------------------------------------------------- InterfaceDrawer */

function InterfaceDrawer({
  form,
  errors,
  error,
  saving,
  offlineReason,
  hubName,
  publicKey,
  onChange,
  onClose,
  onSave,
  onReinstall,
  onUninstall,
}: {
  form: IfaceFormState;
  errors: IfaceErrors;
  error: string | null;
  saving: boolean;
  offlineReason?: string;
  hubName: string;
  publicKey: string;
  onChange: (patch: Partial<IfaceFormState>) => void;
  onClose: () => void;
  onSave: (apply: boolean) => void;
  onReinstall: () => void;
  onUninstall: () => void;
}) {
  const currentSignature = interfaceSignature(form);
  const hasChanges = currentSignature !== form.savedSignature;
  const userEdited = currentSignature !== form.openedSignature;
  const endpointHelp =
    form.endpointAuto && form.endpointAutoSource === 'ip'
      ? zh.wireguard.publicEndpointAutoIpHelp
      : form.endpointAuto && form.endpointAutoSource === 'domain'
        ? zh.wireguard.publicEndpointAutoDomainHelp
        : zh.wireguard.publicEndpointHelp;
  return (
    <Drawer
      open
      title={zh.wireguard.interfaceTitle}
      context={fmt(zh.wireguard.interfaceContext, { hub: hubName })}
      dirty={userEdited}
      onClose={onClose}
      footer={
        <Row gap={2}>
          <Button label={zh.common.cancel} onClick={onClose} />
          <Button
            label={zh.common.save}
            loading={saving}
            disabled={!hasChanges || saving}
            disabledReason={zh.common.noChanges}
            onClick={() => onSave(false)}
          />
          <Button
            label={zh.common.saveAndApply}
            variant="primary"
            loading={saving}
            disabled={!hasChanges || saving || Boolean(offlineReason)}
            disabledReason={offlineReason ?? zh.common.noChanges}
            onClick={() => onSave(true)}
          />
        </Row>
      }
    >
      <Stack gap={4}>
        <Banner tone="warn" title={zh.wireguard.interfaceHint} />
        <Field
          id="iface-name"
          label={zh.wireguard.ifaceName}
          help={zh.wireguard.ifaceNameFixedHelp}
          error={errors.name}
        >
          <TextInput id="iface-name" value={form.name} mono readOnly onChange={() => undefined} />
        </Field>
        <Field
          id="iface-address"
          label={zh.wireguard.address}
          help={zh.wireguard.ifaceAddressHelp}
          error={errors.address}
        >
          <TextInput
            id="iface-address"
            value={form.address}
            mono
            onChange={(value) => onChange({ address: value })}
          />
        </Field>
        <Field id="iface-port" label={zh.wireguard.listenPort} error={errors.listenPort}>
          <NumberInput
            id="iface-port"
            value={form.listenPort}
            min={1}
            max={65535}
            onChange={(value) => {
              const nextEndpoint = syncPublicEndpointPort(
                form.publicEndpoint,
                form.listenPort,
                value,
                form.endpointAutoHost,
                form.endpointAuto,
              );
              onChange({ listenPort: value, publicEndpoint: nextEndpoint });
            }}
          />
        </Field>
        <Field id="iface-mtu" label={zh.wireguard.mtu} error={errors.mtu}>
          <NumberInput
            id="iface-mtu"
            value={form.mtu}
            min={576}
            max={9000}
            onChange={(value) => onChange({ mtu: value })}
          />
        </Field>
        <Field id="iface-ext" label={zh.wireguard.extIface} help={zh.wireguard.extIfaceHelp} error={errors.extIface}>
          <TextInput
            id="iface-ext"
            value={form.extIface}
            mono
            onChange={(value) => onChange({ extIface: value })}
          />
        </Field>
        <Field
          id="iface-endpoint"
          label={zh.wireguard.publicEndpoint}
          help={endpointHelp}
          error={errors.publicEndpoint}
        >
          <TextInput
            id="iface-endpoint"
            value={form.publicEndpoint}
            mono
            onChange={(value) =>
              onChange({
                publicEndpoint: value,
                endpointAuto: false,
                endpointAutoSource: null,
              })
            }
          />
        </Field>
        <SecretField
          kind="agent"
          nodeName={hubName}
          publicKey={publicKey || '—'}
        />
        <AdvancedSection title={zh.common.advancedSection}>
          <Row gap={2} wrap>
            <Button
              label={actionLabel(action('wg.reinstall'))}
              size="sm"
              disabled={Boolean(offlineReason)}
              disabledReason={offlineReason}
              onClick={onReinstall}
            />
            <Button
              label={actionLabel(action('wg.uninstall'))}
              size="sm"
              variant="danger"
              disabled={Boolean(offlineReason)}
              disabledReason={offlineReason}
              onClick={onUninstall}
            />
          </Row>
        </AdvancedSection>
        {error ? <Banner tone="danger" title={zh.wireguard.saveFailed} description={error} /> : null}
      </Stack>
    </Drawer>
  );
}

/* ------------------------------------------------------------ ExportDrawer */

function ExportDrawer({
  state,
  canApply,
  onClose,
  onRetry,
  onTabChange,
  onGoApply,
}: {
  state: ExportState;
  canApply: boolean;
  onClose: () => void;
  onRetry: () => void;
  onTabChange: (tab: 'conf' | 'script' | 'uninstall') => void;
  onGoApply: () => void;
}) {
  return (
    <Drawer
      open
      title={zh.wireguard.exportTitle}
      context={fmt(zh.wireguard.exportContext, { name: state.peer.name })}
      onClose={onClose}
      footer={
        <Row gap={2}>
          <Button label={zh.common.close} onClick={onClose} />
          {state.staged ? (
            <Button
              label={zh.wireguard.exportStagedAction}
              variant="primary"
              disabled={!canApply}
              disabledReason={zh.wireguard.exportStagedOffline}
              onClick={onGoApply}
            />
          ) : state.tab === 'conf' ? (
            <Button
              label={zh.wireguard.downloadConf}
              icon="download"
              variant="primary"
              disabled={!state.text}
              disabledReason={zh.wireguard.exportFailed}
              onClick={() => downloadTextFile(state.text, `${state.peer.name}.conf`)}
            />
          ) : state.tab === 'script' ? (
            <Button
              label={zh.wireguard.downloadScript}
              icon="download"
              variant="primary"
              disabled={!state.script}
              disabledReason={state.scriptError ?? zh.wireguard.scriptUnavailable}
              onClick={() => downloadTextFile(state.script, `${state.peer.name}-install.sh`)}
            />
          ) : (
            <Button
              label={zh.wireguard.downloadScript}
              icon="download"
              disabled={!state.uninstall}
              disabledReason={state.uninstallError ?? zh.wireguard.uninstallUnavailable}
              onClick={() => downloadTextFile(state.uninstall, `${state.peer.name}-uninstall.sh`)}
            />
          )}
        </Row>
      }
    >
      <Stack gap={3}>
        <KeyValue
          items={[
            { key: zh.fields.name, value: state.peer.name, mode: 'end' },
            ...(state.publicKey
              ? [
                  {
                    key: zh.wireguard.peerActivePublicKey,
                    value: state.publicKey,
                    mono: true,
                    copyValue: state.publicKey,
                  },
                ]
              : []),
          ]}
        />
        <Banner tone="warn" title={zh.wireguard.exportSensitive} />
        {state.staged ? (
          /* B-1：暂存态——明确引导先应用，不再把 Agent 的"peer 不存在"直出 */
          <>
            <Banner tone="info" title={zh.wireguard.exportStagedTitle} description={zh.wireguard.exportStagedDesc} />
          </>
        ) : (
          <>
            <Tabs
          active={state.tab}
          onChange={(key) =>
            onTabChange(key === 'script' ? 'script' : key === 'uninstall' ? 'uninstall' : 'conf')
          }
          items={[
            { key: 'script', label: zh.wireguard.exportTabScript },
            { key: 'conf', label: zh.wireguard.exportTabConf },
            { key: 'uninstall', label: zh.wireguard.exportTabUninstall },
          ]}
        />
        {state.tab === 'conf' ? (
          <>
            {state.loading ? (
              <Stack gap={2}>
                <Skeleton height={10} />
                <Skeleton height={10} />
                <Skeleton height={10} width="70%" />
              </Stack>
            ) : null}
            {state.error ? (
              <Banner
                tone="danger"
                title={zh.wireguard.exportFailed}
                description={state.error}
                action={<Button label={zh.common.retry} size="sm" onClick={onRetry} />}
              />
            ) : null}
            {state.text ? <CodeBlock code={state.text} label={`${state.peer.name}.conf`} /> : null}
            <Banner tone="info" title={zh.wireguard.exportHint} />
          </>
        ) : state.tab === 'uninstall' ? (
          state.uninstall ? (
            <>
              <Banner tone="info" title={zh.wireguard.uninstallUsage} />
              <CodeBlock
                code={state.uninstallCommand || state.uninstall}
                label={state.uninstallCommand ? zh.agent.commandUninstall : `${state.peer.name}-uninstall.sh`}
              />
              {state.uninstallCommand ? (
                <>
                  <p className="ui-field-help">{zh.agent.bootstrapTtlHint}</p>
                  <AdvancedSection title={zh.agent.viewFullScript}>
                    <CodeBlock code={state.uninstall} label={`${state.peer.name}-uninstall.sh`} />
                  </AdvancedSection>
                </>
              ) : null}
            </>
          ) : state.uninstallError ? (
            <Banner tone="warn" title={zh.wireguard.uninstallUnavailable} description={state.uninstallError} />
          ) : (
            <Stack gap={2}>
              <Skeleton height={10} />
              <Skeleton height={10} />
              <Skeleton height={10} width="70%" />
            </Stack>
          )
        ) : state.script ? (
          <>
            <Banner tone="info" title={zh.wireguard.scriptUsage} />
            <CodeBlock
              code={state.scriptCommand || state.script}
              label={state.scriptCommand ? zh.agent.command : `${state.peer.name}-install.sh`}
            />
            {state.scriptCommand ? (
              <>
                <p className="ui-field-help">{zh.agent.bootstrapTtlHint}</p>
                <AdvancedSection title={zh.agent.viewFullScript}>
                  <CodeBlock code={state.script} label={`${state.peer.name}-install.sh`} />
                </AdvancedSection>
              </>
            ) : null}
          </>
        ) : state.scriptError ? (
          <Banner tone="warn" title={zh.wireguard.scriptUnavailable} description={state.scriptError} />
        ) : (
          <Stack gap={2}>
            <Skeleton height={10} />
            <Skeleton height={10} />
            <Skeleton height={10} width="70%" />
          </Stack>
        )}
          </>
        )}
      </Stack>
    </Drawer>
  );
}

/* ---------------------------------------------------------- RotationDrawer */

function RotationDrawer({
  state,
  rotation,
  offlineReason,
  onClose,
  onRetrySave,
  onConfirm,
  onCancel,
}: {
  state: RotationState;
  rotation: WgRotation;
  offlineReason?: string;
  onClose: () => void;
  onRetrySave: () => void;
  onConfirm: () => void;
  onCancel: () => void;
}) {
  const pending = rotation.state !== 'cutover';
  const confirmDisabled = pending || Boolean(offlineReason) || Boolean(state.error) || state.saving;
  return (
    <Drawer
      open
      title={zh.wireguard.rotateTitle}
      context={fmt(zh.wireguard.rotateContext, { name: state.peerName })}
      onClose={onClose}
      footer={
        <Row gap={2}>
          <Button
            label={actionLabel(action('peer.cancelRotation'))}
            variant="danger-text"
            loading={state.busy}
            onClick={onCancel}
          />
          <Button
            label={actionLabel(action('peer.confirmRotation'))}
            variant="primary"
            loading={state.busy}
            disabled={confirmDisabled}
            disabledReason={
              offlineReason ??
              (state.error
                ? zh.wireguard.rotationConfigSaveFailed
                : zh.wireguard.confirmDisabledPending)
            }
            onClick={onConfirm}
          />
        </Row>
      }
    >
      <Stack gap={4}>
        <Banner
          tone={pending ? 'info' : 'warn'}
          title={pending ? zh.wireguard.rotationPendingTitle : zh.wireguard.rotationCutoverTitle}
          description={
            pending
              ? zh.wireguard.rotationPendingDesc
              : fmt(zh.wireguard.rotationCutoverDesc, { time: formatAbsoluteTime(rotation.graceUntil) })
          }
        />
        {pending ? (
          <Banner
            tone="neutral"
            title={fmt(zh.wireguard.rotationExpireHint, {
              time: formatAbsoluteTime(rotation.expiresAt),
            })}
          />
        ) : null}
        {state.error ? (
          <Banner
            tone="danger"
            title={zh.wireguard.rotationConfigSaveFailed}
            description={state.error}
            action={<Button label={zh.wireguard.retrySave} size="sm" onClick={onRetrySave} />}
          />
        ) : null}
        <Banner tone="warn" title={zh.wireguard.exportSensitive} />
        <CodeBlock code={state.text} label={zh.wireguard.rotationNewConfig} />
        <KeyValue
          items={[
            {
              key: zh.wireguard.rotationOldKey,
              value: shortFingerprint(rotation.oldPublicKey),
              mono: true,
              copyValue: rotation.oldPublicKey,
            },
            {
              key: zh.wireguard.rotationNewKey,
              value: shortFingerprint(rotation.newPublicKey),
              mono: true,
              copyValue: rotation.newPublicKey,
            },
            {
              key: zh.wireguard.colHandshake,
              value: formatRelativeTime(rotation.latestHandshake),
            },
            { key: zh.wireguard.rotationStartedAt, value: formatAbsoluteTime(rotation.startedAt) },
            { key: zh.wireguard.rotationGrace, value: formatAbsoluteTime(rotation.graceUntil) },
          ]}
        />
      </Stack>
    </Drawer>
  );
}
