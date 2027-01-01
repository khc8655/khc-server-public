import { toErrorText } from '../../i18n/errors';
import { useEffect, useRef, useState } from 'react';
import { useQueryClient } from '@tanstack/react-query';
import { AdvancedSection, ConfirmAction } from '../../patterns';
import { action, actionLabel } from '../../registry/actions';
import {
  callHostOps,
  callHostOpsTask,
  installHostOpsNftables,
  isHostOpsAbortError,
  normalizeFirewallApply,
  normalizeFirewallShow,
  normalizeVersion,
  type HostOpsError,
  type HostOpsFirewallAppPort,
  type HostOpsFirewallMode,
  type HostOpsFirewallProtectedPorts,
  type HostOpsFirewallRule,
  type HostOpsFirewallShow,
  type HostOpsSshdStatus,
  type HostOpsTaskProgress,
  type HostOpsVersion,
} from '../../data/hostOps';
import {
  Badge,
  Banner,
  Button,
  Card,
  Checkbox,
  CodeBlock,
  HelpTip,
  InlineError,
  Row,
  Segmented,
  Skeleton,
  Stack,
  Table,
  useToast,
  type ColumnDef,
} from '../../ui';
import { zh, fmt } from '../../i18n/zh';
import {
  HostOpsErrorBanner,
  OfflineCacheNote,
  TaskRunningNote,
  hostOpsOfflineEmpty,
  isHostOpsTaskUnknown,
  OpsPanel,
  OpsSection,
} from './Common';
import { CONFIRM_SECONDS, cloneRules, validateRules } from './FirewallRulesEditor';
import {
  blockedListeningPorts,
  confirmDeadline,
  fieldErrorCount,
  firewallChangeSummary,
  secondsUntil,
  validateRuleFields,
  type FirewallFieldErrors,
} from './firewallPreview';
import type { ListeningPort } from '../../data/services';

type Phase =
  | 'idle'
  | 'waiting'
  | 'verifying'
  | 'confirmed'
  | 'confirmedElsewhere'
  | 'rolledback'
  | 'verifyFailed';
type RollbackReason = 'timeout' | 'confirmExpired';
type ErrorSource = 'load' | 'apply' | 'confirm' | 'install';

/** apply 失败后重试也必然失败的错误码：不给「重试」，引导用户改规则或放弃修改。 */
const APPLY_NO_RETRY = new Set([
  'E_CONFLICT',
  'E_LOCKOUT',
  'E_INVALID',
  'E_BAD_REQUEST',
  'E_PROTECTED',
  'E_NO_PRIV',
  'E_PEER_FORBIDDEN',
  'E_UNSUPPORTED',
]);
/** 倒计时归零后回读：服务端仍显示 pending（回滚尚在执行）时，最多再读几次。 */
const VERIFY_ATTEMPTS = 4;
const VERIFY_RETRY_MS = 1500;

function wait(ms: number): Promise<void> {
  return new Promise((resolve) => window.setTimeout(resolve, ms));
}

/**
 * 防火墙状态机（ui-redesign §4）：状态提升到页面级 hook，
 * 只读表格/待生效横幅/倒计时确认留在分段内，草稿编辑进入页面级唯一抽屉（fw-edit）。
 * active 由分段激活控制：进入防火墙分段才按需连接主机。
 *
 * 审计 apps-ops #04/#05：
 * - 本地有未应用修改时，回读只刷新服务端只读部分（版本、应用端口、服务端规则），不覆盖草稿；
 * - 确认倒计时以服务端 pending.secondsLeft 为准，归零后先回读再下「已回滚」结论。
 */
export function useFirewallState(hubId: string, disabled: boolean, active: boolean) {
  const toast = useToast();
  const [rules, setRules] = useState<HostOpsFirewallRule[]>([]);
  const [serverRules, setServerRules] = useState<HostOpsFirewallRule[]>([]);
  const [draft, setDraft] = useState<HostOpsFirewallRule[]>([]);
  const [baseRev, setBaseRev] = useState<string | null>(null);
  const [serverRev, setServerRev] = useState<string | null>(null);
  const [mode, setMode] = useState<HostOpsFirewallMode>('open');
  const [serverMode, setServerMode] = useState<HostOpsFirewallMode>('open');
  const [closePublicSsh, setClosePublicSshState] = useState(false);
  const [serverClosePublicSsh, setServerClosePublicSsh] = useState(false);
  const [appPorts, setAppPorts] = useState<HostOpsFirewallAppPort[]>([]);
  const [wgInterfaces, setWgInterfaces] = useState<string[]>([]);
  const [wgSubnets, setWgSubnets] = useState<string[]>([]);
  const [protectedPorts, setProtectedPorts] = useState<HostOpsFirewallProtectedPorts>({
    sshPorts: [],
    wgPorts: [],
    fixedPorts: [],
  });
  const [sshd, setSshd] = useState<HostOpsSshdStatus | null>(null);
  const [liveRuleset, setLiveRuleset] = useState<string | null>(null);
  const [confirmedAt, setConfirmedAt] = useState<number | null>(null);
  const [rolledBackAt, setRolledBackAt] = useState<number | null>(null);
  const [version, setVersion] = useState<HostOpsVersion | null>(null);
  const [loading, setLoading] = useState(false);
  const [loadedAt, setLoadedAt] = useState(0);
  const [installingNft, setInstallingNft] = useState(false);
  const [error, setErrorState] = useState<HostOpsError | null>(null);
  const [errorSource, setErrorSource] = useState<ErrorSource>('load');
  const [phase, setPhaseState] = useState<Phase>('idle');
  const [rollbackReason, setRollbackReason] = useState<RollbackReason>('timeout');
  const [deadline, setDeadline] = useState<number | null>(null);
  const [countdown, setCountdown] = useState(CONFIRM_SECONDS);
  const [token, setTokenState] = useState<string | null>(null);
  const [applying, setApplying] = useState(false);
  const [confirming, setConfirming] = useState(false);
  const [taskProgress, setTaskProgress] = useState<HostOpsTaskProgress | null>(null);
  const [validationError, setValidationError] = useState<string | null>(null);
  const [draftError, setDraftError] = useState<string | null>(null);
  const [fieldErrors, setFieldErrors] = useState<Record<string, FirewallFieldErrors>>({});
  const applyAbort = useRef<AbortController | null>(null);
  // 异步回调里读最新值（避免闭包拿到旧 state）。
  const phaseRef = useRef<Phase>('idle');
  const tokenRef = useRef<string | null>(null);
  const appliedRevRef = useRef<string | null>(null);
  const localChangesRef = useRef(false);
  const verifyingRef = useRef(false);

  const setPhase = (next: Phase) => {
    phaseRef.current = next;
    setPhaseState(next);
  };
  const setToken = (next: string | null) => {
    tokenRef.current = next;
    setTokenState(next);
  };
  const setError = (next: HostOpsError | null, source: ErrorSource = 'load') => {
    setErrorState(next);
    if (next) setErrorSource(source);
  };

  useEffect(
    () => () => {
      applyAbort.current?.abort();
    },
    [],
  );

  const dirtyDraft = JSON.stringify(draft) !== JSON.stringify(rules);
  const pendingApply =
    JSON.stringify(rules) !== JSON.stringify(serverRules) ||
    mode !== serverMode ||
    closePublicSsh !== serverClosePublicSsh;
  localChangesRef.current = dirtyDraft || pendingApply;

  /** 写入服务端回读结果；preserveLocal 时不动本地规则/草稿/模式（#04）。 */
  const applyServerData = (data: HostOpsFirewallShow, preserveLocal: boolean) => {
    setServerRules(cloneRules(data.rules));
    setServerMode(data.mode);
    setServerClosePublicSsh(data.closePublicSsh);
    setServerRev(data.baseRev);
    setAppPorts(data.appPorts);
    setWgInterfaces(data.wgInterfaces);
    setWgSubnets(data.wgSubnets);
    setProtectedPorts(data.protected ?? { sshPorts: [], wgPorts: [], fixedPorts: [] });
    setSshd(data.sshd ?? null);
    setLiveRuleset(data.liveRuleset ?? null);
    setConfirmedAt(data.confirmedAt ?? null);
    setRolledBackAt(data.rolledBackAt ?? null);
    setLoadedAt(Date.now());
    if (!preserveLocal) {
      setRules(data.rules);
      setDraft(cloneRules(data.rules));
      setBaseRev(data.baseRev);
      setMode(data.mode);
      setClosePublicSshState(data.closePublicSsh);
    }
  };

  const queryClient = useQueryClient();
  const invalidateFirewallCaches = () =>
    void queryClient.invalidateQueries({ queryKey: ['hubs', hubId, 'host-ops'] });

  /** 回读后的结论：同一个 token 已不在等待 → 被确认（rev 一致）或已回滚（#05）。 */
  const settleWithoutPending = (data: HostOpsFirewallShow, reason: RollbackReason) => {
    setToken(null);
    setDeadline(null);
    // 回滚后服务端回到旧版本：草稿基于旧版本，baseRev 跟随服务端；本地修改保留为草稿。
    setBaseRev(data.baseRev);
    invalidateFirewallCaches();
    if (appliedRevRef.current && data.baseRev === appliedRevRef.current) {
      setPhase('confirmedElsewhere');
      return;
    }
    setRollbackReason(reason);
    setPhase('rolledback');
  };

  const load = async (options: { preserveLocal?: boolean } = {}) => {
    if (disabled) return;
    const preserveLocal = options.preserveLocal ?? localChangesRef.current;
    setLoading(true);
    setError(null);
    try {
      // 两个调用互不依赖，并行发出去（串行时总耗时是两者之和）。
      const [versionResult, showResult] = await Promise.all([
        callHostOps(hubId, 'self', 'version'),
        callHostOps(hubId, 'self', 'fw.show', {}),
      ]);
      if (versionResult.ok) setVersion(normalizeVersion(versionResult.data));
      if (!showResult.ok) {
        setError(showResult.error, 'load');
        return;
      }
      const data = normalizeFirewallShow(showResult.data);
      applyServerData(data, preserveLocal);
      if (data.pending?.token) {
        if (tokenRef.current !== data.pending.token) appliedRevRef.current = data.baseRev;
        setToken(data.pending.token);
        setDeadline(
          Date.now() + Math.max(0, data.pending.secondsLeft ?? CONFIRM_SECONDS) * 1000,
        );
        setPhase('waiting');
      } else if (phaseRef.current === 'waiting' && tokenRef.current) {
        // 离开分段期间倒计时已过：按回读结果下结论，而不是继续显示倒计时。
        settleWithoutPending(data, 'timeout');
      }
    } finally {
      setLoading(false);
    }
  };

  const prevHubIdRef = useRef(hubId);
  useEffect(() => {
    const hubChanged = prevHubIdRef.current !== hubId;
    if (hubChanged) {
      prevHubIdRef.current = hubId;
      applyAbort.current?.abort();
      setToken(null);
      setDeadline(null);
      setPhase('idle');
      setError(null);
      setValidationError(null);
      setRules([]);
      setDraft([]);
      setServerRules([]);
      setBaseRev('none');
      setServerRev('none');
    }
    if (active) void load({ preserveLocal: hubChanged ? false : undefined });
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [hubId, active, disabled]);

  /** 倒计时归零（或确认被拒）后先回读主机状态，再判定「已回滚」（#05）。 */
  const verifyAfterExpiry = async (reason: RollbackReason) => {
    if (verifyingRef.current) return;
    verifyingRef.current = true;
    setPhase('verifying');
    setError(null);
    try {
      for (let attempt = 0; attempt < VERIFY_ATTEMPTS; attempt += 1) {
        const result = await callHostOps(hubId, 'self', 'fw.show', {});
        if (!result.ok) {
          setError(result.error, 'load');
          setPhase('verifyFailed');
          return;
        }
        const data = normalizeFirewallShow(result.data);
        const samePending = Boolean(data.pending?.token) && data.pending?.token === tokenRef.current;
        if (!samePending) {
          applyServerData(data, true);
          settleWithoutPending(data, reason);
          return;
        }
        const left = data.pending?.secondsLeft ?? 0;
        if (reason === 'timeout' && left > 0) {
          // 服务端还没到期（本地时钟偏快）：按服务端剩余时间继续等待。
          setDeadline(Date.now() + left * 1000);
          setPhase('waiting');
          return;
        }
        await wait(VERIFY_RETRY_MS);
      }
      setPhase('verifyFailed');
    } catch (err) {
      setError(
        {
          code: 'E_UNKNOWN',
          message: toErrorText(err, zh.hostOps.firewallRules.verifyFailed),
          details: null,
        },
        'load',
      );
      setPhase('verifyFailed');
    } finally {
      verifyingRef.current = false;
    }
  };

  useEffect(() => {
    if (phase !== 'waiting' || deadline === null) return;
    const tick = () => {
      const left = secondsUntil(deadline);
      setCountdown(left);
      if (left <= 0) void verifyAfterExpiry('timeout');
    };
    tick();
    const timer = window.setInterval(tick, 500);
    return () => window.clearInterval(timer);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [phase, deadline]);

  const readOnly = version?.root === false;
  const unsupported = error?.code === 'E_UNSUPPORTED' || version?.nft === false;
  const awaiting = phase === 'waiting' || phase === 'verifying';
  const canEdit = !readOnly && !unsupported && !awaiting;
  const changedCount = (() => {
    const current = new Map(rules.map((rule) => [rule.id, JSON.stringify(rule)]));
    let count = 0;
    for (const rule of draft) {
      if (current.get(rule.id) !== JSON.stringify(rule)) count += 1;
    }
    for (const rule of rules) {
      if (!draft.some((item) => item.id === rule.id)) count += 1;
    }
    return count;
  })();
  const summary = firewallChangeSummary({
    serverRules,
    rules,
    serverMode,
    mode,
    serverClosePublicSsh,
    closePublicSsh,
  });

  const changeMode = (nextMode: HostOpsFirewallMode) => {
    setMode(nextMode);
    if (nextMode !== 'allowlist') setClosePublicSshState(false);
    setError(null);
  };

  const setClosePublicSsh = (checked: boolean) => {
    if (checked && mode !== 'allowlist') setMode('allowlist');
    setClosePublicSshState(checked);
    setError(null);
  };

  const updateRule = (id: string, patch: Partial<HostOpsFirewallRule>) => {
    setValidationError(null);
    setDraftError(null);
    setFieldErrors((current) => {
      const existing = current[id];
      if (!existing) return current;
      const next: FirewallFieldErrors = { ...existing };
      if ('port' in patch) delete next.port;
      if ('source' in patch) delete next.source;
      const copy = { ...current };
      if (next.port || next.source) copy[id] = next;
      else delete copy[id];
      return copy;
    });
    setDraft((current) =>
      current.map((rule) => (rule.id === id ? { ...rule, ...patch } : rule)),
    );
  };

  const addRule = () => {
    setDraft((current) => [
      ...current,
      {
        id: `new-${Date.now()}-${current.length}`,
        action: 'allow',
        proto: 'tcp',
        port: '',
        source: '0.0.0.0/0',
        note: '',
        locked: false,
        lockReason: null,
      },
    ]);
  };

  const removeRule = (id: string) => {
    setValidationError(null);
    setDraftError(null);
    setFieldErrors((current) => {
      if (!current[id]) return current;
      const copy = { ...current };
      delete copy[id];
      return copy;
    });
    setDraft((current) => current.filter((item) => item.id !== id));
  };

  /** 保存草稿：逐条逐字段校验，错误留在抽屉内显示（#03）。 */
  const saveDraft = () => {
    const errors = validateRuleFields(draft);
    const count = fieldErrorCount(errors);
    if (count > 0) {
      setFieldErrors(errors);
      setDraftError(fmt(zh.hostOps.firewallRules.draftSaveFailed, { count: String(count) }));
      return false;
    }
    setFieldErrors({});
    setDraftError(null);
    setValidationError(null);
    setRules(cloneRules(draft));
    setError(null);
    return true;
  };

  const discardDraft = () => {
    setDraft(cloneRules(rules));
    setValidationError(null);
    setDraftError(null);
    setFieldErrors({});
  };

  /** 放弃全部未应用修改：回到服务端最新规则与版本（唯一会丢弃草稿的入口）。 */
  const discardServer = () => {
    setRules(cloneRules(serverRules));
    setDraft(cloneRules(serverRules));
    setMode(serverMode);
    setClosePublicSshState(serverClosePublicSsh);
    setBaseRev(serverRev);
    setError(null);
    setFieldErrors({});
    setDraftError(null);
    if (phaseRef.current === 'rolledback' || phaseRef.current === 'verifyFailed') setPhase('idle');
  };

  const installNftables = async () => {
    if (disabled) return false;
    setInstallingNft(true);
    setTaskProgress(null);
    setError(null);
    const controller = new AbortController();
    applyAbort.current = controller;
    try {
      const result = await installHostOpsNftables(hubId, {
        signal: controller.signal,
        onProgress: setTaskProgress,
      });
      if (controller.signal.aborted) return false;
      if (!result.ok) {
        setError(
          result.error ?? {
            code: 'pkg_install_failed',
            message: zh.hostOps.errors.pkg_install_failed,
            details: null,
          },
          'install',
        );
        return false;
      }
      toast.show({ message: zh.hostOps.firewallRules.installedNft });
      invalidateFirewallCaches();
      await load({ preserveLocal: false });
      return true;
    } catch (err) {
      if (!isHostOpsAbortError(err)) {
        setError(
          {
            code: 'pkg_install_failed',
            message: toErrorText(err, zh.hostOps.errors.pkg_install_failed),
            details: null,
          },
          'install',
        );
      }
      return false;
    } finally {
      if (applyAbort.current === controller) applyAbort.current = null;
      setInstallingNft(false);
      setTaskProgress(null);
    }
  };

  const apply = async () => {
    const invalid = validateRules(rules);
    if (invalid) {
      setValidationError(invalid);
      return;
    }
    setValidationError(null);
    setApplying(true);
    setTaskProgress(null);
    setError(null);
    if (phaseRef.current !== 'idle') setPhase('idle');
    const controller = new AbortController();
    applyAbort.current = controller;
    const startedAt = Date.now();
    try {
      const result = await callHostOpsTask(
        hubId,
        'self',
        'fw.apply',
        {
          rules: rules.map((rule) => ({
            id: rule.id,
            action: rule.action,
            proto: rule.proto,
            port: rule.port.trim(),
            source: rule.source.trim(),
            note: rule.note.trim(),
          })),
          mode,
          closePublicSsh: mode === 'allowlist' ? closePublicSsh : false,
          baseRev,
        },
        { signal: controller.signal, onProgress: setTaskProgress },
      );
      if (controller.signal.aborted) return;
      if (!result.ok) {
        if (result.error) setError(result.error, 'apply');
        return;
      }
      const applied = normalizeFirewallApply(result.data);
      if (!applied) {
        setError(
          {
            code: 'E_UNKNOWN',
            message: zh.hostOps.firewallRules.applyFailed,
            details: null,
          },
          'apply',
        );
        return;
      }
      setToken(applied.token);
      appliedRevRef.current = applied.rev;
      // 服务端回滚计时在 apply 期间就已开始：立即回读 pending.secondsLeft 作为倒计时起点（#05）。
      let serverSecondsLeft: number | null = null;
      try {
        const show = await callHostOps(hubId, 'self', 'fw.show', {});
        if (show.ok) {
          const data = normalizeFirewallShow(show.data);
          if (data.pending?.token === applied.token) {
            serverSecondsLeft = data.pending.secondsLeft;
            if (!appliedRevRef.current) appliedRevRef.current = data.baseRev;
          }
          applyServerData(data, true);
          setBaseRev(appliedRevRef.current ?? data.baseRev);
        }
      } catch {
        // 回读失败时按 apply 发起时刻保守估计，下面统一处理。
      }
      setDeadline(
        confirmDeadline({
          nowMs: Date.now(),
          applyStartedAtMs: startedAt,
          serverSecondsLeft,
          expiresInSeconds: applied.expiresInSeconds,
          fallbackSeconds: CONFIRM_SECONDS,
        }),
      );
      setPhase('waiting');
      invalidateFirewallCaches();
    } catch (err) {
      if (!isHostOpsAbortError(err)) {
        setError(
          {
            code: 'E_UNKNOWN',
            message: toErrorText(err, zh.hostOps.firewallRules.applyFailed),
            details: null,
          },
          'apply',
        );
      }
    } finally {
      if (applyAbort.current === controller) applyAbort.current = null;
      setApplying(false);
      setTaskProgress(null);
    }
  };

  const confirm = async () => {
    if (!tokenRef.current) return;
    setConfirming(true);
    setError(null);
    try {
      const result = await callHostOps(hubId, 'self', 'fw.confirm', { token: tokenRef.current });
      if (!result.ok) {
        // 过期确认：服务端已没有这次 pending（多半已回滚）。回读核实后给明确结论（#05）。
        if (result.error?.code === 'E_CONFLICT') {
          await verifyAfterExpiry('confirmExpired');
          return;
        }
        if (result.error) setError(result.error, 'confirm');
        return;
      }
      setPhase('confirmed');
      setToken(null);
      setDeadline(null);
      toast.show({ message: zh.hostOps.firewallRules.confirmed });
      invalidateFirewallCaches();
      await load({ preserveLocal: false });
    } finally {
      setConfirming(false);
    }
  };

  /** 错误横幅的「重试」：失败的是什么就重试什么；结果未知的长任务只回读，不重复提交（#04/#07）。 */
  const errorRetry: { onRetry?: () => void; label?: string; title?: string } = (() => {
    if (!error) return {};
    if (errorSource === 'apply') {
      if (isHostOpsTaskUnknown(error)) {
        return {
          onRetry: () => void load(),
          label: zh.hostOps.firewallRules.applyTimeoutRefresh,
        };
      }
      if (error.code === 'E_CONFLICT') {
        return { title: zh.hostOps.firewallRules.applyConflict };
      }
      if (APPLY_NO_RETRY.has(error.code)) return {};
      return { onRetry: () => void apply() };
    }
    if (errorSource === 'confirm') return { onRetry: () => void confirm() };
    return { onRetry: () => void load() };
  })();

  return {
    rules, draft, version, loading, loadedAt, installingNft, error, phase, countdown,
    rollbackReason,
    mode, serverMode, closePublicSsh, serverClosePublicSsh, appPorts, wgInterfaces, wgSubnets,
    protectedPorts, sshd, liveRuleset, confirmedAt, rolledBackAt,
    applying, confirming, taskProgress, validationError, draftError, fieldErrors,
    readOnly, unsupported, canEdit, awaiting, dirtyDraft, pendingApply, changedCount, summary,
    errorRetry,
    load, changeMode, setClosePublicSsh, installNftables,
    updateRule, addRule, removeRule, saveDraft, discardDraft, discardServer,
    apply, confirm,
  };
}

export type FirewallState = ReturnType<typeof useFirewallState>;

function modeName(mode: HostOpsFirewallMode): string {
  return mode === 'allowlist'
    ? zh.hostOps.firewallRules.modeAllowlist
    : zh.hostOps.firewallRules.modeOpen;
}

function formatSshPortsText(ports: readonly number[]): string {
  const unique = Array.from(
    new Set(ports.filter((port) => Number.isInteger(port) && port >= 1 && port <= 65535)),
  );
  return unique.length > 0 ? unique.join(' / ') : '22';
}

/**
 * 应用前的变更摘要（#06）：模式变化、规则增删改、公网 SSH 变化；
 * 从宽松切到「仅开面板应用」时，列出按最近快照会被拦截的 TCP 监听端口。
 */
function FirewallApplySummary({
  fw,
  listening,
  keepPorts,
}: {
  fw: FirewallState;
  listening: readonly ListeningPort[] | null;
  keepPorts: readonly number[];
}) {
  const { summary } = fw;
  const lines: string[] = [];
  if (summary.modeFrom !== summary.modeTo) {
    lines.push(
      fmt(zh.hostOps.firewallRules.summaryMode, {
        from: modeName(summary.modeFrom),
        to: modeName(summary.modeTo),
      }),
    );
  }
  lines.push(
    summary.added + summary.changed + summary.removed > 0
      ? fmt(zh.hostOps.firewallRules.summaryRules, {
          added: String(summary.added),
          changed: String(summary.changed),
          removed: String(summary.removed),
        })
      : zh.hostOps.firewallRules.summaryNoRuleChange,
  );
  if (summary.closeSshTo !== summary.closeSshFrom) {
    const sshPortsText = formatSshPortsText(fw.protectedPorts.sshPorts);
    lines.push(
      summary.closeSshTo
        ? fmt(zh.hostOps.firewallRules.summaryCloseSsh, { ports: sshPortsText })
        : fmt(zh.hostOps.firewallRules.summaryOpenSsh, { ports: sshPortsText }),
    );
  }
  const toAllowlist = summary.modeTo === 'allowlist' && summary.modeFrom !== 'allowlist';
  if (
    fw.protectedPorts.sshPorts.length > 0 &&
    (toAllowlist || summary.closeSshTo !== summary.closeSshFrom)
  ) {
    const sshText = fw.protectedPorts.sshPorts.join('、');
    lines.push(
      fw.mode === 'allowlist' && fw.closePublicSsh
        ? fmt(zh.hostOps.firewallRules.protectedSshSummaryClose, { ports: sshText })
        : fmt(zh.hostOps.firewallRules.protectedSshSummary, { ports: sshText }),
    );
  }
  const blocked =
    toAllowlist && listening
      ? blockedListeningPorts({
          listening,
          appPorts: fw.appPorts,
          rules: fw.rules,
          closePublicSsh: fw.closePublicSsh,
          keepPorts,
          sshPorts: fw.protectedPorts.sshPorts,
        })
      : [];
  return (
    <Stack gap={2}>
      <span className="ui-field-label">{zh.hostOps.firewallRules.summaryTitle}</span>
      <ul className="ui-field-help" aria-label={zh.hostOps.firewallRules.summaryTitle}>
        {lines.map((line) => (
          <li key={line}>{line}</li>
        ))}
      </ul>
      {toAllowlist ? (
        listening === null ? (
          <Banner tone="warn" title={zh.hostOps.firewallRules.blockedUnknown} />
        ) : blocked.length > 0 ? (
          <Banner
            tone="warn"
            title={zh.hostOps.firewallRules.blockedTitle}
            description={zh.hostOps.firewallRules.blockedHint}
          />
        ) : (
          <span className="ui-field-help">{zh.hostOps.firewallRules.blockedNone}</span>
        )
      ) : null}
      {blocked.length > 0 ? (
        <Row gap={2} wrap>
          {blocked.map((item) => (
            <Badge
              key={item.port}
              tone="warn"
              label={fmt(zh.hostOps.firewallRules.blockedItem, {
                port: String(item.port),
                process: item.process ? ` · ${item.process}` : '',
              })}
            />
          ))}
        </Row>
      ) : null}
    </Stack>
  );
}

/** 防火墙分段：只读表格 + 模式与待生效横幅 + 倒计时确认；编辑进入页面级唯一抽屉。 */
export function FirewallSegment({
  fw,
  hubName,
  disabled,
  onOpenEdit,
  listening = null,
  keepPorts = [],
  sshdFallback = null,
  onOpenSshAccess,
}: {
  fw: FirewallState;
  hubName: string;
  disabled: boolean;
  onOpenEdit: () => void;
  /** 最近一次 /state 快照里的监听端口；读不到为 null（预览里说明无法估算）。 */
  listening?: readonly ListeningPort[] | null;
  /** 已知会被保留的端口（Agent 入口等）。 */
  keepPorts?: readonly number[];
  /** 旧 Agent 的 fw.show 未携带 sshd 时，由外层 keys.list 回退传入。 */
  sshdFallback?: HostOpsSshdStatus | null;
  onOpenSshAccess?: () => void;
}) {
  const [installConfirmOpen, setInstallConfirmOpen] = useState(false);
  const [applyConfirmOpen, setApplyConfirmOpen] = useState(false);
  const [closeSshConfirmOpen, setCloseSshConfirmOpen] = useState(false);
  const [quickAllowlistRevert, setQuickAllowlistRevert] = useState(false);
  const [vncConfirmed, setVncConfirmed] = useState(false);
  const waitingBannerRef = useRef<HTMLDivElement | null>(null);

  useEffect(() => {
    if (
      fw.phase === 'waiting' &&
      typeof waitingBannerRef.current?.scrollIntoView === 'function'
    ) {
      waitingBannerRef.current.scrollIntoView({ behavior: 'smooth', block: 'center' });
    }
  }, [fw.phase]);

  const reason = fw.version?.nftUnavailableReason;
  const canInstallNft = fw.version?.nftInstallable === true || reason === 'missing_pkg';
  const wgTargetLabel = [...fw.wgInterfaces, ...fw.wgSubnets].join(' / ');
  const effectiveSshd = fw.sshd ?? sshdFallback ?? null;
  const effectiveSshPorts =
    fw.protectedPorts.sshPorts.length > 0
      ? fw.protectedPorts.sshPorts
      : (effectiveSshd?.ports ?? []);
  const sshPortsText = formatSshPortsText(effectiveSshPorts);
  const publicSshServerClosed = fw.serverMode === 'allowlist' && fw.serverClosePublicSsh;
  const showLastRollbackNote =
    fw.phase === 'idle' &&
    fw.rolledBackAt !== null &&
    (fw.confirmedAt === null || fw.rolledBackAt > fw.confirmedAt);
  // 离线且本次会话从未读到防火墙：不展示默认的「宽松放行 / 没有规则」假状态（#08）。
  const offlineNoCache = disabled && !fw.loadedAt;
  const awaitingFirstLoad = !offlineNoCache && !fw.unsupported && fw.loadedAt === 0 && !fw.error;

  const columns: ColumnDef<HostOpsFirewallRule>[] = [
    {
      key: 'action',
      type: 'name',
      width: '80px',
      header: zh.hostOps.firewallRules.action,
      value: (rule) =>
        rule.action === 'allow' ? zh.hostOps.firewallRules.allow : zh.hostOps.firewallRules.deny,
    },
    {
      key: 'proto',
      type: 'mono',
      width: '76px',
      header: zh.hostOps.firewallRules.proto,
      value: (rule) => rule.proto || '—',
    },
    {
      key: 'port',
      type: 'mono',
      width: '104px',
      header: zh.hostOps.firewallRules.port,
      value: (rule) => rule.port || '—',
    },
    {
      key: 'source',
      type: 'mono',
      width: '176px',
      header: zh.hostOps.firewallRules.source,
      value: (rule) =>
        rule.source === '0.0.0.0/0' || rule.source === '::/0' || rule.source === '*'
          ? zh.hostOps.firewallRules.anySource
          : rule.source,
    },
    {
      key: 'note',
      type: 'text',
      header: zh.hostOps.firewallRules.note,
      value: (rule) => rule.note || '—',
    },
    {
      key: 'locked',
      type: 'status',
      width: '112px',
      header: zh.hostOps.firewallRules.lockedColHeader,
      status: (rule) =>
        rule.locked
          ? { tone: 'neutral', label: zh.hostOps.firewallRules.locked }
          : { tone: 'neutral', label: '—' },
    },
  ];

  const summaryNode = <FirewallApplySummary fw={fw} listening={listening} keepPorts={keepPorts} />;

  return (
    <Stack gap={4}>
      <OpsPanel
        title={zh.hostOps.firewallTitle}
        actions={
          <>
        <Button
          label={zh.common.refresh}
          icon="refresh"
          loading={fw.loading}
          disabled={disabled}
          disabledReason={disabled ? zh.channels.controlFailed : undefined}
          onClick={() => void fw.load()}
        />
        <Button
          label={zh.hostOps.firewallRules.edit}
          disabled={disabled || !fw.canEdit}
          disabledReason={
            disabled
              ? zh.channels.controlFailed
              : fw.readOnly
                ? zh.hostOps.noPriv
                : fw.unsupported
                  ? zh.hostOps.firewallRules.unsupported
                  : zh.hostOps.firewallRules.waitConfirmFirst
          }
          onClick={onOpenEdit}
        />
        <Button
          label={zh.common.discard}
          variant="ghost"
          disabled={disabled || !fw.pendingApply || fw.awaiting}
          disabledReason={
            fw.awaiting ? zh.hostOps.firewallRules.waitConfirmFirst : zh.common.noChanges
          }
          onClick={fw.discardServer}
        />
        {fw.phase === 'waiting' ? (
          <Button
            label={fmt(zh.hostOps.firewallRules.confirmConnectionWithSeconds, {
              seconds: String(fw.countdown),
            })}
            variant="primary"
            loading={fw.confirming}
            disabled={disabled}
            disabledReason={disabled ? zh.channels.controlFailed : undefined}
            onClick={() => void fw.confirm()}
          />
        ) : (
          <Button
            label={fw.applying ? zh.hostOps.firewallRules.applying : zh.hostOps.firewallRules.applyNow}
            variant="primary"
            loading={fw.applying}
            disabled={disabled || !fw.pendingApply || !fw.canEdit || fw.applying}
            disabledReason={
              disabled
                ? zh.channels.controlFailed
                : !fw.pendingApply
                  ? zh.common.noChanges
                  : fw.readOnly
                    ? zh.hostOps.noPriv
                    : zh.hostOps.firewallRules.waitConfirmFirst
            }
            onClick={() => {
              if (fw.closePublicSsh && !fw.serverClosePublicSsh) {
                setVncConfirmed(false);
                setCloseSshConfirmOpen(true);
                return;
              }
              // 注册表 hostOps.fwApply = L2：应用前先确认变更摘要（#06）。
              setApplyConfirmOpen(true);
            }}
          />
        )}
        {fw.rules.some((rule) => rule.locked) ? (
          <HelpTip
            content={zh.hostOps.firewallRules.lockedHint}
            label={`${zh.hostOps.firewallRules.locked}${zh.common.help}`}
          />
        ) : null}
          </>
        }
      >
      {fw.phase === 'waiting' ? (
        <div ref={waitingBannerRef}>
          <Banner
            tone="warn"
            title={fmt(zh.hostOps.firewallRules.waitingTitle, {
              seconds: String(fw.countdown),
            })}
            description={zh.hostOps.firewallRules.waitingDesc}
            action={
              <Button
                label={actionLabel(action('hostOps.fwConfirm'))}
                size="sm"
                variant="primary"
                loading={fw.confirming}
                onClick={() => void fw.confirm()}
              />
            }
          />
        </div>
      ) : null}
      {fw.phase === 'verifying' ? (
        <Banner tone="info" title={zh.hostOps.firewallRules.verifying} />
      ) : null}
      {fw.phase === 'confirmed' ? (
        <Banner tone="info" title={zh.hostOps.firewallRules.confirmed} />
      ) : null}
      {fw.phase === 'confirmedElsewhere' ? (
        <Banner tone="info" title={zh.hostOps.firewallRules.confirmedElsewhere} />
      ) : null}
      {fw.phase === 'rolledback' ? (
        fw.rollbackReason === 'confirmExpired' ? (
          <Banner
            tone="danger"
            title={zh.hostOps.firewallRules.confirmExpired}
            description={zh.hostOps.firewallRules.confirmExpiredDesc}
          />
        ) : (
          <Banner
            tone="danger"
            title={zh.hostOps.firewallRules.rolledBack}
            description={zh.hostOps.firewallRules.rolledBackDesc}
          />
        )
      ) : null}
      {fw.phase === 'verifyFailed' ? (
        <Banner
          tone="warn"
          title={zh.hostOps.firewallRules.verifyFailed}
          description={zh.hostOps.firewallRules.verifyFailedDesc}
        />
      ) : null}
      {fw.readOnly ? <Banner tone="warn" title={zh.hostOps.noPriv} /> : null}
      {showLastRollbackNote ? (
        <Banner tone="info" title={zh.hostOps.firewallRules.lastChangeRolledBackBanner} />
      ) : null}
      <OfflineCacheNote disabled={disabled} updatedAt={fw.loadedAt} />
      {fw.unsupported ? (
        <Banner
          tone="warn"
          title={
            canInstallNft
              ? zh.hostOps.firewallRules.unsupportedMissingPkgTitle
              : reason === 'no_kernel'
                ? zh.hostOps.firewallRules.unsupportedNoKernelTitle
                : zh.hostOps.firewallRules.unsupported
          }
          description={
            canInstallNft
              ? zh.hostOps.firewallRules.unsupportedMissingPkgDesc
              : reason === 'no_kernel'
                ? zh.hostOps.firewallRules.unsupportedNoKernelDesc
                : undefined
          }
          action={
            <Row gap={2} wrap>
              {canInstallNft ? (
                <Button
                  label={
                    fw.installingNft
                      ? zh.hostOps.firewallRules.installingNft
                      : actionLabel(action('hostOps.fwInstallNft'))
                  }
                  variant="primary"
                  size="sm"
                  loading={fw.installingNft}
                  disabled={disabled || fw.installingNft}
                  onClick={() => setInstallConfirmOpen(true)}
                />
              ) : null}
              <Button
                label={zh.common.retry}
                size="sm"
                loading={fw.loading}
                disabled={disabled || fw.installingNft}
                onClick={() => void fw.load()}
              />
            </Row>
          }
        />
      ) : null}
      <TaskRunningNote running={fw.applying || fw.installingNft} progress={fw.taskProgress} />
      {fw.validationError ? <InlineError message={fw.validationError} /> : null}
      {fw.error && fw.error.code !== 'E_UNSUPPORTED' ? (
        <HostOpsErrorBanner
          error={fw.error}
          title={fw.errorRetry.title}
          onRetry={fw.errorRetry.onRetry}
          retryLabel={fw.errorRetry.label}
        />
      ) : null}

      {awaitingFirstLoad ? (
        <Card>
          <Stack gap={2}>
            <Skeleton height={16} width="40%" />
            <Skeleton height={10} />
            <Skeleton height={10} width="70%" />
          </Stack>
        </Card>
      ) : null}

      {!fw.unsupported && !offlineNoCache && fw.loadedAt > 0 ? (
        <OpsSection
          title={zh.hostOps.firewallRules.modeTitle}
          help={`${fw.mode === 'allowlist' ? zh.hostOps.firewallRules.modeAllowlistHint : zh.hostOps.firewallRules.modeOpenHint} ${zh.hostOps.firewallRules.allowHint}`}
          action={
            fw.mode === 'open' && fw.serverMode === 'open' ? (
              <Button
                label={zh.hostOps.firewallRules.quickAllowlistLabel}
                icon="shield"
                variant="primary"
                size="sm"
                loading={fw.applying}
                disabled={disabled || !fw.canEdit || fw.applying}
                disabledReason={
                  disabled
                    ? zh.channels.controlFailed
                    : fw.readOnly
                      ? zh.hostOps.noPriv
                      : fw.awaiting
                        ? zh.hostOps.firewallRules.waitConfirmFirst
                        : zh.hostOps.firewallRules.unsupported
                }
                onClick={() => {
                  setQuickAllowlistRevert(true);
                  fw.changeMode('allowlist');
                  setApplyConfirmOpen(true);
                }}
              />
            ) : undefined
          }
        >
            <Row gap={3} wrap align="center" justify="between">
              <Segmented
                value={fw.mode}
                ariaLabel={zh.hostOps.firewallRules.modeTitle}
                options={[
                  { value: 'open', label: zh.hostOps.firewallRules.modeOpen },
                  { value: 'allowlist', label: zh.hostOps.firewallRules.modeAllowlist },
                ]}
                onChange={(value) => {
                  if (disabled || !fw.canEdit) return;
                  fw.changeMode(value === 'allowlist' ? 'allowlist' : 'open');
                }}
              />
              {fw.protectedPorts.sshPorts.length > 0 ? (
                <Row gap={2} wrap align="center">
                  <span className="ui-field-label">{zh.hostOps.firewallRules.protectedSshLabel}</span>
                  {fw.protectedPorts.sshPorts.map((port) => (
                    <Badge key={port} tone="info" label={`TCP/${port}`} />
                  ))}
                </Row>
              ) : null}
            </Row>
            <Stack gap={2}>
              <Row gap={2} wrap align="center" justify="between">
                <Row gap={1} align="center">
                  <span className="ui-field-label">{zh.hostOps.firewallRules.sshAccessSummaryTitle}</span>
                  <HelpTip
                    content={
                      publicSshServerClosed
                        ? zh.hostOps.firewallRules.sshPublicClosedHint
                        : zh.hostOps.firewallRules.sshPublicOpenHint
                    }
                    label={`${zh.hostOps.firewallRules.sshAccessSummaryTitle}${zh.common.help}`}
                  />
                </Row>
                {onOpenSshAccess ? (
                  <Button
                    size="sm"
                    variant="ghost"
                    label={zh.hostOps.firewallRules.sshManageAction}
                    onClick={onOpenSshAccess}
                  />
                ) : null}
              </Row>
              <dl className="ui-kv">
                <div className="ui-kv-row is-wrap">
                  <dt className="ui-kv-key">{zh.hostOps.firewallRules.sshPortLabel}</dt>
                  <dd className="ui-kv-value is-wrap">
                    <Row gap={2} wrap align="center">
                      <Badge
                        tone={publicSshServerClosed ? 'warn' : 'ok'}
                        label={
                          publicSshServerClosed
                            ? zh.hostOps.firewallRules.sshPublicClosedBadge
                            : zh.hostOps.firewallRules.sshPublicOpenBadge
                        }
                      />
                      <span className="ui-muted mono">{`端口 ${sshPortsText}`}</span>
                      {fw.closePublicSsh !== fw.serverClosePublicSsh ? (
                        <Badge tone="info" label={zh.hostOps.firewallRules.sshPendingTag} />
                      ) : null}
                    </Row>
                  </dd>
                </div>
                <div className="ui-kv-row is-wrap">
                  <dt className="ui-kv-key">{zh.hostOps.firewallRules.sshPasswordLabel}</dt>
                  <dd className="ui-kv-value is-wrap">
                    {effectiveSshd ? (
                      <Badge
                        tone={effectiveSshd.passwordAuthentication ? 'warn' : 'info'}
                        label={
                          effectiveSshd.passwordAuthentication
                            ? zh.hostOps.firewallRules.sshPasswordOpenBadge
                            : zh.hostOps.firewallRules.sshPasswordClosedBadge
                        }
                      />
                    ) : (
                      <span className="ui-muted">{zh.hostOps.firewallRules.sshPasswordUnknown}</span>
                    )}
                  </dd>
                </div>
              </dl>
            </Stack>
            {fw.mode === 'allowlist' ? (
              <Stack gap={2}>
                <Row gap={2} wrap align="center">
                  <Row gap={1} align="center">
                    <span className="ui-field-label">{zh.hostOps.firewallRules.appPortsTitle}</span>
                    <HelpTip
                      content={zh.hostOps.firewallRules.allowlistAutoSyncHint}
                      label={`${zh.hostOps.firewallRules.appPortsTitle}${zh.common.help}`}
                    />
                  </Row>
                  {fw.appPorts.length > 0 ? (
                    fw.appPorts.map((item) => (
                      <Badge
                        key={`${item.proto}-${item.port}`}
                        tone="neutral"
                        label={`${item.proto.toUpperCase()}/${item.port} · ${item.app}`}
                      />
                    ))
                  ) : (
                    <span className="ui-field-help">{zh.hostOps.firewallRules.appPortsEmpty}</span>
                  )}
                </Row>
                <Checkbox
                  checked={fw.closePublicSsh}
                  disabled={disabled || !fw.canEdit}
                  label={fmt(zh.hostOps.firewallRules.closePublicSshLabel, { ports: sshPortsText })}
                  description={
                    wgTargetLabel
                      ? `WireGuard：${wgTargetLabel}`
                      : fmt(zh.hostOps.firewallRules.closePublicSshDescNoWg, { ports: sshPortsText })
                  }
                  onChange={(checked) => fw.setClosePublicSsh(checked)}
                />
              </Stack>
            ) : null}
        </OpsSection>
      ) : null}

      {fw.pendingApply && fw.phase !== 'waiting' && fw.phase !== 'verifying' ? (
        <Banner
          tone="info"
          title={zh.hostOps.firewallRules.pendingApply}
          description={zh.hostOps.firewallRules.pendingApplyDesc}
        />
      ) : null}
      {fw.loading && fw.rules.length === 0 && !offlineNoCache ? (
        <Stack gap={2}>
          <Skeleton height={10} />
          <Skeleton height={10} />
          <Skeleton height={10} width="70%" />
        </Stack>
      ) : null}

      <Table
        rows={offlineNoCache ? [] : fw.loading && fw.rules.length === 0 ? undefined : fw.rules}
        columns={columns}
        rowKey={(rule) => rule.id}
        objectLabel={zh.hostOps.firewallTitle}
        empty={
          offlineNoCache
            ? hostOpsOfflineEmpty(zh.hostOps.firewallTitle)
            : {
                icon: 'shield',
                title: zh.hostOps.firewallRules.empty,
                description: zh.hostOps.firewallRules.noRulesHint,
              }
        }
      />

      </OpsPanel>

      {!offlineNoCache && fw.liveRuleset ? (
        <AdvancedSection title={zh.hostOps.firewallRules.liveRulesetTitle}>
          <CodeBlock
            label={zh.hostOps.firewallRules.liveRulesetLabel}
            code={fw.liveRuleset}
          />
        </AdvancedSection>
      ) : null}

      <ConfirmAction
        open={installConfirmOpen}
        action={action('hostOps.fwInstallNft')}
        title={zh.hostOps.firewallRules.installNftTitle}
        body={zh.hostOps.firewallRules.installNftBody}
        confirmLabel={zh.hostOps.firewallRules.installNftConfirm}
        onCancel={() => setInstallConfirmOpen(false)}
        onConfirm={async () => {
          setInstallConfirmOpen(false);
          await fw.installNftables();
        }}
      />

      <ConfirmAction
        open={applyConfirmOpen}
        action={action('hostOps.fwApply')}
        title={fmt(zh.hostOps.firewallRules.applyConfirmTitle, { name: hubName })}
        body={zh.hostOps.firewallRules.applyConfirmBody}
        confirmLabel={zh.hostOps.firewallRules.applyConfirmLabel}
        onCancel={() => {
          setApplyConfirmOpen(false);
          if (quickAllowlistRevert) {
            fw.changeMode('open');
            setQuickAllowlistRevert(false);
          }
        }}
        onConfirm={async () => {
          setQuickAllowlistRevert(false);
          setApplyConfirmOpen(false);
          await fw.apply();
        }}
      >
        {applyConfirmOpen ? summaryNode : null}
      </ConfirmAction>

      <ConfirmAction
        open={closeSshConfirmOpen}
        action={action('hostOps.fwClosePublicSsh')}
        title={fmt(zh.hostOps.firewallRules.closePublicSshTitle, {
          name: hubName,
          ports: sshPortsText,
        })}
        body={
          fw.wgInterfaces.length > 0 || fw.wgSubnets.length > 0
            ? fmt(zh.hostOps.firewallRules.closePublicSshBody, { ports: sshPortsText })
            : fmt(zh.hostOps.firewallRules.closePublicSshBodyNoWg, { ports: sshPortsText })
        }
        confirmLabel={zh.hostOps.firewallRules.closePublicSshConfirm}
        confirmDisabled={!vncConfirmed}
        onCancel={() => {
          setCloseSshConfirmOpen(false);
          setVncConfirmed(false);
        }}
        onConfirm={async () => {
          setCloseSshConfirmOpen(false);
          setVncConfirmed(false);
          await fw.apply();
        }}
      >
        {closeSshConfirmOpen ? summaryNode : null}
        <Checkbox
          checked={vncConfirmed}
          label={zh.hostOps.firewallRules.closePublicSshVncCheck}
          onChange={setVncConfirmed}
        />
      </ConfirmAction>
    </Stack>
  );
}
