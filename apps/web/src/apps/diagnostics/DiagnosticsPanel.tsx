import { toErrorText } from '../../i18n/errors';
import { useMemo, useState } from 'react';
import type {
  DiagnosticCheck,
  DiagnosticHint,
  DiagnosticHintFix,
} from '@khc/contracts';
import { runAppAction } from '../../data/apps';
import { runCaddyAction } from '../../data/sites';
import { runWireGuardAction } from '../../data/wireguard';
import {
  action,
  actionLabel,
  actions,
  type ActionId,
  type ActionRef,
} from '../../registry/actions';
import {
  Badge,
  Banner,
  Button,
  CodeBlock,
  InlineError,
  KeyValue,
  Link,
  Row,
  Stack,
  useToast,
} from '../../ui';
import { zh, fmt } from '../../i18n/zh';
import { formatAbsoluteTime } from '../../i18n/format';
import { severityTone } from '../../data/diagnostics';
import {
  extractAppsFromCheck,
  formatPendingAppsTitle,
  formatPendingDetail,
  resolveDiagnosticPlaybook,
  resolveHubRoute,
  type DiagnosticPlaybook,
  type PlaybookLink,
} from './playbooks';

/* ------------------------------------------------------- 修复动作（共享） */

interface FixPlan {
  ref: ActionRef;
  label: string;
  key: string;
  run: () => Promise<void>;
}

function isActionId(value: string | undefined): ActionId | null {
  if (!value) return null;
  return Object.prototype.hasOwnProperty.call(actions, value) ? (value as ActionId) : null;
}

function envelopeError(
  error: { code?: string; message?: string } | null | undefined,
  fallback: string,
): Error {
  const code = error?.code ?? 'E_UNKNOWN';
  return new Error(`${code}: ${error?.message ?? fallback}`);
}

/** 应用归属：适配器问题带 `app`；核心码从 evidence.apps 里取第一个应用名。 */
function appForCheck(check: DiagnosticCheck): string | null {
  return extractAppsFromCheck(check)[0] ?? null;
}

function buildPlan(
  hubId: string,
  check: DiagnosticCheck,
  actionId: string,
  label: string,
  params: Record<string, string | number | boolean> = {},
  overrideApp?: string,
): FixPlan | null {
  const id = isActionId(actionId);
  if (!id) return null;
  const ref = { id };
  if (id === 'app.apply') {
    const app = overrideApp ?? appForCheck(check);
    if (!app) return null;
    const key = `${id}:${app}:${JSON.stringify(params)}`;
    return {
      ref,
      label,
      key,
      run: async () => {
        const envelope = await runAppAction(hubId, app, 'apply');
        if (!envelope.ok) throw envelopeError(envelope.error, zh.diagnostics.fixFailed);
      },
    };
  }
  const key = `${id}:${JSON.stringify(params)}`;
  if (id === 'wg.apply') {
    return {
      ref,
      label,
      key,
      run: async () => {
        const envelope = await runWireGuardAction(hubId, 'apply');
        if (!envelope.ok) throw envelopeError(envelope.error, zh.diagnostics.fixFailed);
      },
    };
  }
  if (id === 'caddy.reload' || id === 'caddy.service') {
    return {
      ref,
      label,
      key,
      run: async () => {
        const envelope = await runCaddyAction(
          hubId,
          id === 'caddy.reload' ? 'caddy_reload' : 'caddy_service',
        );
        if (!envelope.ok) throw envelopeError(envelope.error, zh.diagnostics.fixFailed);
      },
    };
  }
  if (id === 'peer.cancelRotation') {
    const peer = typeof params.peer === 'string' ? params.peer : '';
    if (!peer) return null;
    return {
      ref,
      label,
      key,
      run: async () => {
        const envelope = await runAppAction(hubId, 'wireguard', 'cancel_rotation', { peer });
        if (!envelope.ok) throw envelopeError(envelope.error, zh.diagnostics.fixFailed);
      },
    };
  }
  return null;
}

function buildFixPlans(
  hubId: string,
  check: DiagnosticCheck,
  fix: DiagnosticHintFix,
): FixPlan[] {
  if (fix.mode !== 'action' || !fix.actionId) return [];
  const id = isActionId(fix.actionId);
  if (!id) return [];
  const baseLabel = fix.label || actionLabel({ id });
  if (id === 'app.apply' && check.code === 'khc.config.pending_apply') {
    const apps = extractAppsFromCheck(check);
    if (apps.length > 1) {
      return apps
        .map((app) =>
          buildPlan(
            hubId,
            check,
            fix.actionId!,
            `${baseLabel}（${PENDING_APP_LABELS[app] ?? app}）`,
            {},
            app,
          ),
        )
        .filter((plan): plan is FixPlan => plan !== null);
    }
    if (apps.length === 1) {
      const single = buildPlan(hubId, check, fix.actionId, baseLabel, {}, apps[0]);
      return single ? [single] : [];
    }
  }
  const plan = buildPlan(hubId, check, fix.actionId, baseLabel);
  return plan ? [plan] : [];
}

/* --------------------------------------------------------------- 文案工具 */

const PENDING_APP_LABELS: Record<string, string> = {
  'caddy-site': '应用站点',
  wireguard: '内网穿透',
  'port-forward': '端口转发',
};

export function formatCheckTitle(check: DiagnosticCheck): string {
  if (check.code !== 'khc.config.pending_apply') return check.title;
  const fromApps = formatPendingAppsTitle(check);
  if (fromApps !== check.title) return fromApps;
  const source = String(check.detail ?? '');
  const matched = Object.keys(PENDING_APP_LABELS).filter((key) =>
    new RegExp(`\\b${key}\\b`).test(source),
  );
  if (matched.length === 0) return check.title;
  const labels = matched.map((key) => PENDING_APP_LABELS[key] ?? key).join('、');
  return `${labels}：${check.title}`;
}

function formatCheckDetail(check: DiagnosticCheck): string {
  return formatPendingDetail(check);
}

function severityText(check: DiagnosticCheck): string {
  const map: Record<DiagnosticCheck['severity'], string> = {
    info: zh.diagnostics.severityInfo,
    warn: zh.diagnostics.severityWarn,
    error: zh.diagnostics.severityError,
  };
  return map[check.severity];
}

function buildReport(
  check: DiagnosticCheck,
  playbook: DiagnosticPlaybook,
  supportedFixes: FixPlan[],
  links: PlaybookLink[],
  manualFixes: string[],
): string {
  const lines: string[] = [
    zh.diagnostics.reportTitle,
    `${zh.diagnostics.checkItem}: ${formatCheckTitle(check)}`,
    `${zh.diagnostics.status}: ${severityText(check)}`,
    `${zh.diagnostics.rootCause}: ${playbook.rootCause}`,
  ];
  if (!playbook.isUnknownAdapter) {
    if (playbook.impact) lines.push(`${zh.diagnostics.impact}: ${playbook.impact}`);
    if (playbook.causes.length > 0) {
      lines.push(`${zh.diagnostics.causes}: ${playbook.causes.join('；')}`);
    }
    if (playbook.steps.length > 0) {
      lines.push(`${zh.diagnostics.steps}:`);
      for (const item of playbook.steps) {
        lines.push(`- ${item.text}${item.command ? `：${item.command}` : ''}`);
      }
    }
  }
  const fixLines: string[] = [
    ...supportedFixes.map((plan) => `- [操作] ${plan.label}`),
    ...links.map((link) => `- [跳转] ${link.label} (${link.to})`),
    ...manualFixes.map((text) => `- [人工] ${text}`),
  ];
  if (fixLines.length > 0) {
    lines.push(`${zh.diagnostics.fixes}:`, ...fixLines);
  }
  const evidence = Object.entries(check.evidence ?? {});
  if (evidence.length > 0) {
    lines.push(`${zh.diagnostics.evidence}:`);
    for (const [key, value] of evidence) lines.push(`- ${key}: ${String(value)}`);
  }
  lines.push(`code: ${check.code}`);
  return lines.join('\n');
}

/* ------------------------------------------------------------- 诊断问题列表 */

/**
 * 诊断列表（ui-redesign §4）：渲染在页面级唯一抽屉内；
 * 行点击切换到详情内容（不再各自开抽屉）。
 */
export function DiagnosticsIssueList({
  issues,
  counts,
  hints,
  truncated,
  staleMinutes,
  offline,
  generatedAt,
  onOpenCheck,
}: {
  issues: DiagnosticCheck[];
  counts: { error: number; warn: number; info: number };
  hints: Map<string, DiagnosticHint>;
  truncated: boolean;
  staleMinutes: number;
  offline: boolean;
  generatedAt: number | null;
  onOpenCheck: (check: DiagnosticCheck) => void;
}) {
  // 计数只按严重度一种口径（render #9）：每档一枚 Badge，不再另加总括
  const countBadges = [
    counts.error > 0
      ? { tone: 'danger' as const, label: fmt(zh.diagnostics.summaryIssues, { count: String(counts.error) }) }
      : null,
    counts.warn > 0
      ? { tone: 'warn' as const, label: fmt(zh.diagnostics.summaryWarn, { count: String(counts.warn) }) }
      : null,
    counts.info > 0
      ? { tone: 'info' as const, label: fmt(zh.diagnostics.summaryInfo, { count: String(counts.info) }) }
      : null,
  ].filter((badge): badge is { tone: 'danger' | 'warn' | 'info'; label: string } => badge !== null);

  return (
    <Stack gap={3}>
      {offline ? (
        <Banner tone="neutral" title={zh.diagnostics.offlineTitle} description={zh.diagnostics.offlineHint} />
      ) : null}
      {staleMinutes >= 5 ? (
        <Banner tone="neutral" title={fmt(zh.diagnostics.stale, { minutes: String(staleMinutes) })} />
      ) : null}
      {truncated ? <Banner tone="neutral" title={zh.diagnostics.truncated} /> : null}
      {generatedAt !== null ? (
        <Banner
          tone="neutral"
          title={fmt(zh.diagnostics.lastChecked, { time: formatAbsoluteTime(generatedAt) })}
        />
      ) : null}
      <Row gap={2} wrap>
        {countBadges.length > 0 ? (
          countBadges.map((badge) => <Badge key={badge.tone} tone={badge.tone} label={badge.label} />)
        ) : (
          <Badge tone="ok" label={zh.diagnostics.summaryOk} />
        )}
      </Row>
      {issues.length === 0 ? (
        <Banner tone="ok" title={zh.diagnostics.summaryOk} description={zh.diagnostics.noIssuesHint} />
      ) : (
        // 抽屉宽度有限：单列列表（标题 + 严重度 Badge + 一行说明），不再塞三列表格（render #9）
        <ul className="ui-issue-list" aria-label={zh.diagnostics.title}>
          {issues.map((check) => {
            const description = formatCheckDetail(check) || hints.get(check.code)?.impact || '';
            return (
              <li key={check.id}>
                <button type="button" className="ui-issue-row" onClick={() => onOpenCheck(check)}>
                  <span className="ui-issue-head">
                    <span className="ui-issue-title">{formatCheckTitle(check)}</span>
                    <Badge tone={severityTone(check.severity)} label={severityText(check)} />
                  </span>
                  {description ? <span className="ui-issue-desc">{description}</span> : null}
                </button>
              </li>
            );
          })}
        </ul>
      )}
    </Stack>
  );
}

/* ------------------------------------------------------------- 诊断详情内容 */

/**
 * 诊断详情（ui-redesign §4）：渲染在页面级唯一抽屉内；
 * 修复动作直接执行（与应用页“保存并生效”同级，无二级确认弹窗）。
 */
export function DiagnosticsCheckDetail({
  hubId,
  check,
  hint,
  offline,
  onRefetch,
}: {
  hubId: string;
  check: DiagnosticCheck;
  hint: DiagnosticHint | null;
  offline: boolean;
  onRefetch: () => Promise<void>;
}) {
  const toast = useToast();
  const [fixingKey, setFixingKey] = useState<string | null>(null);
  const [fixDone, setFixDone] = useState(false);
  const [fixError, setFixError] = useState<string | null>(null);

  const playbook = useMemo(
    () => resolveDiagnosticPlaybook(hubId, check, hint),
    [hubId, check, hint],
  );

  const { supportedFixes, linkFixes, manualFixes } = useMemo(() => {
    const supported: FixPlan[] = [];
    const links: PlaybookLink[] = [];
    const seenLinkTos = new Set<string>();
    const manual: string[] = [];
    const seen = new Set<string>();
    const addPlan = (plan: FixPlan | null, fallback: string) => {
      if (!plan) {
        manual.push(fallback);
        return;
      }
      if (seen.has(plan.key)) return;
      seen.add(plan.key);
      supported.push(plan);
    };
    const addLink = (link: PlaybookLink) => {
      if (!link.to || seenLinkTos.has(link.to)) return;
      seenLinkTos.add(link.to);
      links.push(link);
    };
    for (const link of playbook.links) addLink(link);
    // 核心码的知识库修复；适配器问题则由 check.actions 自带动作。
    for (const fix of hint?.fixes ?? []) {
      if (fix.route) {
        addLink({ label: fix.label, to: resolveHubRoute(fix.route, hubId) });
      }
      if (fix.mode === 'config' && fix.route) {
        continue;
      }
      if (fix.mode === 'manual') {
        manual.push(fix.label);
        continue;
      }
      const plans = buildFixPlans(hubId, check, fix);
      if (plans.length === 0) {
        manual.push(fix.label);
      } else {
        for (const plan of plans) addPlan(plan, fix.label);
      }
    }
    for (const actionRef of check.actions ?? []) {
      addPlan(
        buildPlan(hubId, check, actionRef.id, actionRef.label ?? actionRef.id, actionRef.params ?? {}),
        actionRef.label ?? actionRef.id,
      );
    }
    return { supportedFixes: supported, linkFixes: links, manualFixes: manual };
  }, [check, hint, hubId, playbook.links]);

  const copyReport = async () => {
    const text = buildReport(check, playbook, supportedFixes, linkFixes, manualFixes);
    const clipboard = navigator.clipboard;
    if (!clipboard?.writeText) return;
    try {
      await clipboard.writeText(text);
      toast.show({ message: zh.diagnostics.reportCopied });
    } catch {
      /* 剪贴板不可用时保持静默，避免伪装成功 */
    }
  };

  const runFix = async (plan: FixPlan) => {
    setFixingKey(plan.key);
    setFixError(null);
    try {
      await plan.run();
      setFixDone(true);
      toast.show({ message: zh.diagnostics.fixSuccess });
      await onRefetch().catch(() => undefined);
    } catch (error) {
      setFixError(toErrorText(error, zh.diagnostics.fixFailed));
    } finally {
      setFixingKey(null);
    }
  };

  const evidence = Object.entries(check.evidence ?? {});

  return (
    <Stack gap={3}>
      {offline ? (
        <Banner tone="neutral" title={zh.diagnostics.offlineTitle} description={zh.diagnostics.offlineHint} />
      ) : null}
      <Row gap={2} wrap>
        <Badge tone={severityTone(check.severity)} label={severityText(check)} />
      </Row>
      <Banner
        tone="neutral"
        title={zh.diagnostics.rootCause}
        description={playbook.rootCause}
      />
      <KeyValue
        items={[
          { key: zh.diagnostics.impact, value: playbook.impact },
          { key: zh.diagnostics.status, value: severityText(check) },
        ]}
      />
      {!playbook.isUnknownAdapter ? (
        <>
          {playbook.causes.length > 0 ? (
            <>
              <Banner tone="neutral" title={zh.diagnostics.causes} />
              {playbook.causes.map((cause, index) => (
                <KeyValue
                  key={`${cause}-${index}`}
                  items={[{ key: `${zh.diagnostics.causes} ${index + 1}`, value: cause }]}
                />
              ))}
            </>
          ) : null}
          {playbook.steps.length > 0 ? (
            <>
              <Banner
                tone="neutral"
                title={zh.diagnostics.steps}
                description={zh.diagnostics.readonlyHint}
              />
              {playbook.steps.map((step, index) => (
                <Stack gap={2} key={`${step.text}-${index}`}>
                  <KeyValue items={[{ key: `${zh.diagnostics.steps} ${index + 1}`, value: step.text }]} />
                  {step.command ? (
                    <CodeBlock code={step.command} label={zh.diagnostics.commandLabel} />
                  ) : null}
                </Stack>
              ))}
            </>
          ) : null}
        </>
      ) : (
        <Banner tone="neutral" title={zh.diagnostics.unknownHint} />
      )}

      <Banner tone="neutral" title={zh.diagnostics.evidence} />
      {evidence.length > 0 ? (
        <KeyValue
          items={evidence.map(([key, value]) => ({
            key,
            value: String(value),
            mono: true,
          }))}
        />
      ) : (
        <Banner tone="neutral" title={zh.diagnostics.noEvidence} />
      )}

      <Banner tone="neutral" title={zh.diagnostics.fixes} />
      {supportedFixes.length > 0 ? (
        <Row gap={2} wrap>
          {supportedFixes.map((plan) => (
            <Button
              key={plan.key}
              label={plan.label}
              variant="primary"
              size="sm"
              loading={fixingKey === plan.key}
              disabled={offline || fixingKey !== null}
              disabledReason={offline ? zh.diagnostics.disabledOffline : undefined}
              onClick={() => void runFix(plan)}
            />
          ))}
        </Row>
      ) : null}
      {linkFixes.length > 0 ? (
        <Row gap={2} wrap>
          {linkFixes.map((link) => (
            <Link key={link.to} to={link.to} label={link.label} />
          ))}
        </Row>
      ) : null}
      {manualFixes.length > 0 ? (
        <Banner tone="neutral" title={zh.diagnostics.manual} description={manualFixes.join('；')} />
      ) : null}
      {supportedFixes.length === 0 && linkFixes.length === 0 && manualFixes.length === 0 ? (
        <Banner tone="neutral" title={zh.diagnostics.noFix} />
      ) : null}

      {fixDone ? <Banner tone="info" title={zh.diagnostics.fixDone} /> : null}
      {fixError ? <InlineError message={`${zh.diagnostics.fixFailed}：${fixError}`} /> : null}

      <Row gap={2}>
        <Button
          label={actionLabel(action('node.diagnostics.copyReport'))}
          icon="copy"
          size="sm"
          onClick={() => void copyReport()}
        />
      </Row>
    </Stack>
  );
}
