import { useState } from 'react';
import { useQueryClient } from '@tanstack/react-query';
import { refreshHubRuntime } from '../../data/queries';
import {
  applyWireGuardMode,
  nextModeTarget,
  saveWireGuardEnabled,
  waitForWireGuardMode,
  ModeSwitchError,
  type NodeModeInfo,
  type NodeModeIssue,
} from '../../data/mode';
import { paths } from '../../registry/routes';
import {
  Banner,
  Button,
  Checkbox,
  Drawer,
  InlineError,
  Link,
  Row,
  Stack,
} from '../../ui';
import { zh, fmt } from '../../i18n/zh';
import { formatAbsoluteTime } from '../../i18n/format';
import { ModeBadge, modeLabel } from './ModeBadge';

interface SwitchFailure {
  code: string;
  message: string;
  /** 失败时配置是否已保存（save 成功、apply / 等待生效失败 → 已保存未生效的半状态）。 */
  saved: boolean;
}

function failureFrom(error: unknown, saved: boolean): SwitchFailure {
  if (error instanceof ModeSwitchError) {
    return { code: error.code, message: error.message, saved };
  }
  if (error instanceof Error && error.message) {
    return { code: 'E_MODE_UNKNOWN', message: error.message, saved };
  }
  return { code: 'E_MODE_UNKNOWN', message: zh.mode.errorUnknown, saved };
}

function resolveFixRoute(route: string, hubId: string): string {
  return route.replace(/:hubId/g, encodeURIComponent(hubId));
}

function issueLink(issue: NodeModeIssue, hubId: string) {
  return issue.fixRoute ? (
    <Link to={resolveFixRoute(issue.fixRoute, hubId)} label={zh.mode.blockerFix} />
  ) : undefined;
}

/**
 * 模式切换抽屉：一屏完成「当前模式 → 阻断 → 影响摘要 → 确认 → 切换」。
 * 切换本身是一次 apply，进度由按钮 loading 表达；不再有独立的进度/结果视图。
 */
export function ModeSwitchDrawer({
  open,
  hubId,
  hubName,
  mode,
  offline,
  onClose,
  onRefreshMode,
  onOpenComponents,
}: {
  open: boolean;
  hubId: string;
  hubName: string;
  mode: NodeModeInfo;
  offline: boolean;
  onClose: () => void;
  onRefreshMode: () => Promise<void>;
  onOpenComponents?: () => void;
}) {
  const queryClient = useQueryClient();
  const [accepted, setAccepted] = useState(false);
  const [busy, setBusy] = useState(false);
  const [failure, setFailure] = useState<SwitchFailure | null>(null);
  const [success, setSuccess] = useState<'wg' | 'caddy' | null>(null);

  const target = mode.target ?? nextModeTarget(mode.mode);
  const targetLabel = modeLabel(target);
  // 影响摘要列出全部 warnings，一个勾选覆盖整体（#11）。
  const impacts = mode.warnings;
  const hasImpact = impacts.length > 0;
  const blocked = mode.blockers.length > 0;
  const disabledReason = offline
    ? zh.mode.disabledOffline
    : blocked
      ? zh.mode.blockedReason
      : hasImpact && !accepted
        ? zh.mode.impactUnaccepted
        : undefined;

  const switchMode = async () => {
    if (busy || disabledReason) return;
    setBusy(true);
    setFailure(null);
    setSuccess(null);
    let saved = false;
    try {
      await saveWireGuardEnabled(hubId, target === 'wg');
      saved = true;
      await applyWireGuardMode(hubId);
      await waitForWireGuardMode(hubId, target);
      await queryClient.invalidateQueries({ queryKey: ['hubs', hubId, 'mode'] });
      await queryClient.invalidateQueries({ queryKey: ['hubs', hubId, 'apps'] });
      await refreshHubRuntime(queryClient, hubId);
      await onRefreshMode().catch(() => undefined);
      setSuccess(target);
    } catch (error) {
      setFailure(failureFrom(error, saved));
    } finally {
      setBusy(false);
    }
  };

  const footer = success ? (
    <Button label={zh.common.close} onClick={onClose} />
  ) : (
    <Row gap={2} wrap>
      <Button label={zh.common.cancel} onClick={onClose} disabled={busy} />
      <Button
        label={busy ? zh.mode.switchBusy : `${zh.mode.confirmSwitch} · ${targetLabel}`}
        variant="primary"
        loading={busy}
        loadingLabel={zh.mode.switchBusy}
        disabled={Boolean(disabledReason)}
        disabledReason={disabledReason}
        onClick={() => void switchMode()}
      />
    </Row>
  );

  return (
    <Drawer
      open={open}
      title={zh.mode.title}
      context={fmt(zh.mode.drawerContext, { hub: hubName })}
      onClose={() => {
        // 切换执行中（保存 → 应用 → 等待生效）不允许 Esc / 遮罩关闭（#11）。
        if (!busy) onClose();
      }}
      footer={footer}
    >
      <Stack gap={3}>
        {busy ? <Banner tone="info" title={zh.mode.busyNoClose} /> : null}
        <Row gap={2} wrap>
          <ModeBadge mode={mode.mode} />
          <Banner tone="neutral" title={fmt(zh.mode.modeNow, { label: modeLabel(mode.mode) })} />
        </Row>

        {offline ? (
          <Banner tone="neutral" title={zh.mode.offline} description={zh.mode.offlineHint} />
        ) : null}
        {!offline && mode.mode === 'unknown' ? (
          <Banner tone="info" title={zh.mode.badgeUnknown} description={zh.mode.unknownHint} />
        ) : null}

        {blocked ? (
          <Stack gap={2}>
            <Banner tone="danger" title={zh.mode.blockers} />
            {mode.blockers.map((blocker) => (
              <Banner
                key={blocker.code}
                tone="danger"
                title={blocker.message}
                action={issueLink(blocker, hubId)}
              />
            ))}
          </Stack>
        ) : null}

        {hasImpact ? (
          <Stack gap={2}>
            <Banner tone="warn" title={zh.mode.impactTitle} />
            {impacts.map((item, index) => (
              <Banner
                key={`${item.code}-${index}`}
                tone="warn"
                title={item.message}
                action={issueLink(item, hubId)}
              />
            ))}
            <Checkbox
              checked={accepted}
              label={zh.mode.impactAck}
              onChange={setAccepted}
              disabled={busy}
            />
          </Stack>
        ) : null}

        {failure ? (
          <Stack gap={2}>
            <Banner tone="danger" title={zh.mode.switchFailed} description={failure.message} />
            <InlineError message={fmt(zh.mode.failedCode, { code: failure.code })} />
            <Banner
              tone="neutral"
              title={failure.saved ? zh.mode.savedNotApplied : zh.mode.retryHint}
            />
            <Link to={paths.hub(hubId)} label={zh.mode.viewDiagnostics} />
          </Stack>
        ) : null}

        {success ? (
          <Stack gap={2}>
            <Banner
              tone="ok"
              title={fmt(zh.mode.switchSuccess, { label: modeLabel(success) })}
              description={
                success === 'caddy' ? zh.mode.switchToCaddySuccessDesc : zh.mode.switchToWgSuccessDesc
              }
            />
            {success === 'caddy' ? (
              <Banner
                tone="info"
                title={zh.mode.caddyCleanupTitle}
                description={zh.mode.caddyCleanupDesc}
                action={
                  onOpenComponents ? (
                    <Button
                      label={zh.mode.goComponentsCleanup}
                      size="sm"
                      variant="ghost"
                      onClick={() => {
                        onClose();
                        onOpenComponents();
                      }}
                    />
                  ) : (
                    <Link
                      to={`${paths.hubSection(hubId, 'settings')}?tab=components`}
                      label={zh.mode.goComponentsCleanup}
                    />
                  )
                }
              />
            ) : null}
          </Stack>
        ) : null}

        <Banner
          tone="neutral"
          title={fmt(zh.mode.checkedAt, { time: formatAbsoluteTime(mode.checkedAt) })}
        />
      </Stack>
    </Drawer>
  );
}
