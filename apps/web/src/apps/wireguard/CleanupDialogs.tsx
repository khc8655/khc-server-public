import { toErrorText } from '../../i18n/errors';
import { useEffect, useState, type ReactNode } from 'react';
import { ConfirmAction } from '../../patterns';
import { action, type ActionRef } from '../../registry/actions';
import {
  Badge,
  Banner,
  Button,
  Checkbox,
  CodeBlock,
  Dialog,
  InlineError,
  Row,
  Segmented,
  Stack,
  downloadTextFile,
  useToast,
} from '../../ui';
import { fmt, zh } from '../../i18n/zh';
import { forwardTarget, type ForwardRule } from '../../data/forwards';
import type { CaddySite } from '../../data/sites';
import type { WgConfig, WgPeer } from '../../data/wireguard';
import {
  issuePeerUninstallBootstrapCommand,
  scanPeerDeleteImpact,
  scanWgUninstallImpact,
  type CleanupExecutionSummary,
  type CleanupOptions,
  type PeerDeleteImpact,
  type PeerUninstallScriptItem,
  type SiteCleanupMode,
  type WgUninstallImpact,
} from '../../data/wireguardCleanup';

function formatForwardSummary(rule: ForwardRule): string {
  const proto = rule.protocol.toUpperCase();
  const state = rule.enabled ? '' : '（已停用）';
  return `${rule.name} · ${proto} :${rule.listenPort} → ${forwardTarget(rule)}${state}`;
}

function formatSiteSummary(site: CaddySite): string {
  const domains = site.domains.length > 0 ? site.domains.join(', ') : '—';
  const upstream = site.upstreams[0] ?? site.upstream ?? '';
  const state = site.enabled ? '' : '（已停用）';
  return `${site.name} · ${domains}${upstream ? ` → ${upstream}` : ''}${state}`;
}

export function formatCleanupSummaryParts(summary: CleanupExecutionSummary | null): string[] {
  if (!summary) return [];
  const parts: string[] = [];
  if (summary.deletedForwards > 0) parts.push(`删除 ${summary.deletedForwards} 条端口转发`);
  if (summary.deletedSites > 0) parts.push(`删除 ${summary.deletedSites} 个已发布应用/站点`);
  if (summary.disabledSites > 0) parts.push(`停用 ${summary.disabledSites} 个已发布应用/站点`);
  if (summary.removedHostOpsPeers > 0) {
    parts.push(`清理 ${summary.removedHostOpsPeers} 条主机运维记录`);
  }
  return parts;
}

/* ----------------------------------------------------- 通用影响勾选块 */

function DependencySections({
  forwards,
  totalForwardsCount,
  sites,
  deleteForwards,
  onDeleteForwardsChange,
  siteMode,
  onSiteModeChange,
  hostOpsNote,
  showEmptyHint,
}: {
  forwards: readonly ForwardRule[];
  totalForwardsCount?: number;
  sites: readonly CaddySite[];
  deleteForwards: boolean;
  onDeleteForwardsChange: (checked: boolean) => void;
  siteMode: SiteCleanupMode;
  onSiteModeChange: (mode: SiteCleanupMode) => void;
  hostOpsNote: string | null;
  showEmptyHint: boolean;
}) {
  const willClearAllForwards =
    deleteForwards &&
    forwards.length > 0 &&
    totalForwardsCount !== undefined &&
    totalForwardsCount <= forwards.length;

  const hasAny = forwards.length > 0 || sites.length > 0 || Boolean(hostOpsNote);

  if (!hasAny) {
    return showEmptyHint ? (
      <p className="ui-dialog-text">{zh.wireguard.cleanupNoDepsHint}</p>
    ) : null;
  }

  return (
    <Stack gap={2}>
      {forwards.length > 0 ? (
        <div className="ui-cleanup-section">
          <div className="ui-cleanup-section-head">
            <span>{fmt(zh.wireguard.cleanupForwardsTitle, { count: forwards.length })}</span>
          </div>
          <ul className="ui-cleanup-list">
            {forwards.map((rule) => (
              <li key={rule.name}>{formatForwardSummary(rule)}</li>
            ))}
          </ul>
          <Checkbox
            checked={deleteForwards}
            onChange={onDeleteForwardsChange}
            label={fmt(zh.wireguard.cleanupDeleteForwardsLabel, { count: forwards.length })}
            description={willClearAllForwards ? zh.wireguard.cleanupForwardsSocatHint : undefined}
          />
        </div>
      ) : null}

      {sites.length > 0 ? (
        <div className="ui-cleanup-section">
          <div className="ui-cleanup-section-head">
            <span>{fmt(zh.wireguard.cleanupSitesTitle, { count: sites.length })}</span>
          </div>
          <ul className="ui-cleanup-list">
            {sites.map((site) => (
              <li key={site.name}>{formatSiteSummary(site)}</li>
            ))}
          </ul>
          <Segmented
            ariaLabel={zh.wireguard.cleanupSitesModeLabel}
            value={siteMode}
            onChange={(value) => onSiteModeChange(value as SiteCleanupMode)}
            options={[
              { value: 'delete', label: zh.wireguard.cleanupSitesModeDelete },
              { value: 'disable', label: zh.wireguard.cleanupSitesModeDisable },
              { value: 'keep', label: zh.wireguard.cleanupSitesModeKeep },
            ]}
          />
        </div>
      ) : null}

      {hostOpsNote ? (
        <div className="ui-cleanup-section">
          <div className="ui-cleanup-section-head">
            <span>{zh.wireguard.cleanupHostOpsTitle}</span>
          </div>
          <p className="ui-dialog-text">{hostOpsNote}</p>
        </div>
      ) : null}
    </Stack>
  );
}

/* -------------------------------------------------- Peer 删除闭环确认框 */

export function PeerDeleteConfirmDialog({
  open,
  hubId,
  peer,
  onCancel,
  onConfirm,
}: {
  open: boolean;
  hubId: string;
  peer: WgPeer;
  onCancel: () => void;
  onConfirm: (input: {
    impact: PeerDeleteImpact | null;
    options: CleanupOptions;
  }) => Promise<void>;
}) {
  const [scanning, setScanning] = useState(true);
  const [impact, setImpact] = useState<PeerDeleteImpact | null>(null);
  const [deleteForwards, setDeleteForwards] = useState(true);
  const [siteMode, setSiteMode] = useState<SiteCleanupMode>('delete');

  useEffect(() => {
    if (!open) return;
    let cancelled = false;
    setScanning(true);
    setImpact(null);
    setDeleteForwards(true);
    setSiteMode('delete');
    void scanPeerDeleteImpact(hubId, peer).then((result) => {
      if (cancelled) return;
      setImpact(result);
      setScanning(false);
    });
    return () => {
      cancelled = true;
    };
  }, [open, hubId, peer]);

  return (
    <ConfirmAction
      open={open}
      size="wide"
      action={action('peer.delete')}
      title={fmt(zh.wireguard.deleteTitle, { name: peer.name })}
      body={zh.wireguard.deleteBody}
      confirmLabel={zh.wireguard.deleteConfirm}
      targetName={peer.name}
      confirmDisabled={scanning}
      onCancel={onCancel}
      onConfirm={() =>
        onConfirm({
          impact,
          options: {
            deleteForwards,
            siteMode,
            cleanHostOps: Boolean(impact?.hostOpsPeer),
          },
        })
      }
    >
      <Stack gap={2}>
        {scanning ? (
          <p className="ui-dialog-text">{zh.wireguard.cleanupScanning}</p>
        ) : (
          <>
            {impact && impact.warnings.length > 0 ? (
              <Banner
                tone="warn"
                title={zh.wireguard.cleanupScanWarnTitle}
                description={impact.warnings.join('；')}
              />
            ) : null}
            <DependencySections
              forwards={impact?.forwards ?? []}
              totalForwardsCount={impact?.forwardConfig?.forwards.length}
              sites={impact?.sites ?? []}
              deleteForwards={deleteForwards}
              onDeleteForwardsChange={setDeleteForwards}
              siteMode={siteMode}
              onSiteModeChange={setSiteMode}
              hostOpsNote={impact?.hostOpsPeer ? zh.wireguard.cleanupHostOpsPeerNote : null}
              showEmptyHint
            />
            <Banner
              tone="info"
              title={zh.wireguard.cleanupPeerUninstallTitle}
              description={zh.wireguard.cleanupPeerUninstallHint}
            />
          </>
        )}
      </Stack>
    </ConfirmAction>
  );
}

/* ---------------------------------------------- WireGuard 卸载闭环确认框 */

export function WgUninstallConfirmDialog({
  open,
  hubId,
  actionRef,
  title,
  body,
  confirmLabel,
  targetName,
  wgConfig,
  extraOptions,
  onNavigateFirewall,
  onCancel,
  onConfirm,
}: {
  open: boolean;
  hubId: string;
  actionRef: ActionRef;
  title: string;
  body: string;
  confirmLabel: string;
  targetName?: string;
  wgConfig?: WgConfig | null;
  extraOptions?: ReactNode;
  onNavigateFirewall?: () => void;
  onCancel: () => void;
  onConfirm: (input: {
    impact: WgUninstallImpact | null;
    options: CleanupOptions;
  }) => Promise<void>;
}) {
  const [scanning, setScanning] = useState(true);
  const [impact, setImpact] = useState<WgUninstallImpact | null>(null);
  const [deleteForwards, setDeleteForwards] = useState(true);
  const [siteMode, setSiteMode] = useState<SiteCleanupMode>('delete');

  useEffect(() => {
    if (!open) return;
    let cancelled = false;
    setScanning(true);
    setImpact(null);
    setDeleteForwards(true);
    setSiteMode('delete');
    void scanWgUninstallImpact(hubId, wgConfig).then((result) => {
      if (cancelled) return;
      setImpact(result);
      setScanning(false);
    });
    return () => {
      cancelled = true;
    };
  }, [open, hubId, wgConfig]);

  const blockedByFirewall = Boolean(impact?.firewallLockout);

  return (
    <ConfirmAction
      open={open}
      size="wide"
      action={actionRef}
      title={title}
      body={body}
      confirmLabel={confirmLabel}
      targetName={targetName}
      confirmDisabled={scanning || blockedByFirewall}
      onCancel={onCancel}
      onConfirm={() =>
        onConfirm({
          impact,
          options: {
            deleteForwards,
            siteMode,
            cleanHostOps: (impact?.hostOpsPeers.length ?? 0) > 0,
          },
        })
      }
    >
      <Stack gap={2}>
        {scanning ? (
          <p className="ui-dialog-text">{zh.wireguard.cleanupScanning}</p>
        ) : (
          <>
            {blockedByFirewall ? (
              <Banner
                tone="danger"
                title={zh.wireguard.cleanupFirewallLockoutTitle}
                description={zh.wireguard.cleanupFirewallLockoutDesc}
                action={
                  onNavigateFirewall ? (
                    <Button
                      label={zh.wireguard.cleanupFirewallLockoutAction}
                      size="sm"
                      onClick={() => {
                        onCancel();
                        onNavigateFirewall();
                      }}
                    />
                  ) : undefined
                }
              />
            ) : null}

            {impact && impact.warnings.length > 0 ? (
              <Banner
                tone="warn"
                title={zh.wireguard.cleanupScanWarnTitle}
                description={impact.warnings.join('；')}
              />
            ) : null}

            {impact && impact.peers.length > 0 ? (
              <div className="ui-cleanup-section">
                <div className="ui-cleanup-section-head">
                  <span>{fmt(zh.wireguard.cleanupPeersTitle, { count: impact.peers.length })}</span>
                </div>
                <ul className="ui-cleanup-list">
                  {impact.peers.map((peer) => (
                    <li key={peer.name}>
                      {peer.name}
                      {peer.allowedIps.length > 0 ? ` · ${peer.allowedIps.join(', ')}` : ''}
                    </li>
                  ))}
                </ul>
                <p className="ui-dialog-text">{zh.wireguard.cleanupPeersNote}</p>
              </div>
            ) : null}

            <DependencySections
              forwards={impact?.forwards ?? []}
              totalForwardsCount={impact?.totalForwardsCount}
              sites={impact?.sites ?? []}
              deleteForwards={deleteForwards}
              onDeleteForwardsChange={setDeleteForwards}
              siteMode={siteMode}
              onSiteModeChange={setSiteMode}
              hostOpsNote={
                impact && impact.hostOpsPeers.length > 0
                  ? fmt(zh.wireguard.cleanupHostOpsWgNote, {
                      count: impact.hostOpsPeers.length,
                      peers: impact.hostOpsPeers.join('、'),
                    })
                  : null
              }
              showEmptyHint={!impact || impact.peers.length === 0}
            />
          </>
        )}
        {extraOptions}
      </Stack>
    </ConfirmAction>
  );
}

/* ------------------------------------------- 删除/卸载后：Peer 一键卸载弹窗 */

export interface PeerUninstallResultState {
  hubId: string;
  kind: 'peer' | 'wireguard';
  subjectName: string;
  items: PeerUninstallScriptItem[];
  summary: CleanupExecutionSummary | null;
}

export function PeerUninstallResultDialog({
  open,
  result,
  onClose,
  onUpdateItemCommand,
}: {
  open: boolean;
  result: PeerUninstallResultState | null;
  onClose: () => void;
  onUpdateItemCommand: (peerName: string, command: string) => void;
}) {
  const toast = useToast();
  const [busyPeer, setBusyPeer] = useState<string | null>(null);
  const [regenError, setRegenError] = useState<string | null>(null);

  useEffect(() => {
    if (!open) {
      setBusyPeer(null);
      setRegenError(null);
    }
  }, [open]);

  if (!result) return null;

  const isSingle = result.kind === 'peer' || result.items.length <= 1;
  const singleItem = result.items[0] ?? null;
  const summaryParts = formatCleanupSummaryParts(result.summary);
  const firstScriptItem = result.items.find((item) => Boolean(item.script)) ?? null;

  const copyText = async (text: string, peerName: string) => {
    try {
      await navigator.clipboard?.writeText(text);
      toast.show({ message: fmt(zh.wireguard.cleanupResultCopied, { name: peerName }) });
    } catch {
      // 浏览器禁用剪贴板时不阻断
    }
  };

  const regenerateCommand = async (
    item: PeerUninstallScriptItem,
    options?: { copyAfter?: boolean },
  ) => {
    if (!item.script) return;
    setBusyPeer(item.peerName);
    setRegenError(null);
    try {
      const cmd = await issuePeerUninstallBootstrapCommand(result.hubId, item.script);
      if (cmd) {
        onUpdateItemCommand(item.peerName, cmd);
        if (options?.copyAfter) await copyText(cmd, item.peerName);
      }
    } catch (error) {
      setRegenError(toErrorText(error, zh.wireguard.uninstallUnavailable));
    } finally {
      setBusyPeer(null);
    }
  };

  const handleMultiPeerCopy = async (item: PeerUninstallScriptItem) => {
    if (item.command) {
      await copyText(item.command, item.peerName);
      return;
    }
    await regenerateCommand(item, { copyAfter: true });
  };

  const title =
    result.kind === 'peer'
      ? fmt(zh.wireguard.cleanupResultPeerTitle, { name: result.subjectName })
      : zh.wireguard.cleanupResultWgTitle;

  return (
    <Dialog
      open={open}
      size="wide"
      title={title}
      onClose={onClose}
      footer={<Button label={zh.common.close} variant="primary" onClick={onClose} />}
    >
      <Stack gap={3}>
        <Banner
          tone="ok"
          title={
            summaryParts.length > 0
              ? zh.wireguard.cleanupResultSummaryTitle
              : zh.wireguard.cleanupResultSummaryNone
          }
          description={
            summaryParts.length > 0
              ? fmt(zh.wireguard.cleanupResultSummaryDone, { items: summaryParts.join('、') })
              : undefined
          }
        />

        {result.summary && result.summary.errors.length > 0 ? (
          <Banner
            tone="warn"
            title={zh.wireguard.cleanupResultPartialWarnTitle}
            description={result.summary.errors.join('；')}
          />
        ) : null}

        {regenError ? <InlineError message={regenError} /> : null}

        {isSingle ? (
          singleItem && singleItem.script ? (
            <Stack gap={2}>
              {singleItem.hostOpsWarning ? (
                <Banner tone="warn" title={singleItem.hostOpsWarning} />
              ) : null}
              <CodeBlock
                code={singleItem.command || singleItem.script}
                label={
                  singleItem.command
                    ? zh.wireguard.cleanupResultOneLineLabel
                    : `${singleItem.peerName}-uninstall.sh`
                }
              />
              <p className="ui-dialog-text">
                {singleItem.includesHostOps
                  ? zh.wireguard.cleanupResultIncludesHostOps
                  : zh.wireguard.cleanupResultWgOnlyNote}
              </p>
              <Row gap={2} wrap>
                <Button
                  label={zh.wireguard.cleanupResultRegen}
                  size="sm"
                  icon="refresh"
                  loading={busyPeer === singleItem.peerName}
                  onClick={() => void regenerateCommand(singleItem)}
                />
                <Button
                  label={zh.wireguard.cleanupResultDownloadScript}
                  size="sm"
                  icon="download"
                  onClick={() =>
                    downloadTextFile(singleItem.script, `${singleItem.peerName}-uninstall.sh`)
                  }
                />
              </Row>
              {singleItem.command ? (
                <details className="ui-cleanup-details">
                  <summary>{zh.wireguard.cleanupResultExpandScript}</summary>
                  <CodeBlock
                    code={singleItem.script}
                    label={`${singleItem.peerName}-uninstall.sh`}
                  />
                </details>
              ) : null}
            </Stack>
          ) : (
            <Banner
              tone="neutral"
              title={singleItem?.unavailableReason ?? zh.wireguard.cleanupResultNoScriptHint}
            />
          )
        ) : (
          <Stack gap={2}>
            <Banner
              tone="info"
              title={zh.wireguard.cleanupResultMultiPeerTitle}
              description={zh.wireguard.cleanupResultMultiPeerHint}
            />
            <Stack gap={2}>
              {result.items.map((item) => (
                <div key={item.peerName} className="ui-cleanup-peer-row">
                  <div className="ui-cleanup-peer-meta">
                    <span>{item.peerName}</span>
                    {item.includesHostOps ? (
                      <Badge tone="info" label={zh.wireguard.cleanupResultHostOpsBadge} />
                    ) : null}
                  </div>
                  {item.script ? (
                    <Row gap={2}>
                      <Button
                        label={zh.wireguard.cleanupResultCopyCmd}
                        size="sm"
                        icon="copy"
                        loading={busyPeer === item.peerName}
                        onClick={() => void handleMultiPeerCopy(item)}
                      />
                      {item.command ? (
                        <Button
                          label={zh.wireguard.cleanupResultRegen}
                          size="sm"
                          variant="ghost"
                          icon="refresh"
                          loading={busyPeer === item.peerName}
                          onClick={() => void regenerateCommand(item)}
                        />
                      ) : null}
                      <Button
                        label={zh.wireguard.downloadScript}
                        size="sm"
                        variant="ghost"
                        icon="download"
                        onClick={() =>
                          downloadTextFile(item.script, `${item.peerName}-uninstall.sh`)
                        }
                      />
                    </Row>
                  ) : (
                    <span className="ui-muted">{zh.wireguard.uninstallUnavailable}</span>
                  )}
                </div>
              ))}
            </Stack>
            {firstScriptItem ? (
              <Stack gap={2}>
                <Row gap={2}>
                  <Button
                    label={zh.wireguard.cleanupResultDownloadGeneric}
                    size="sm"
                    icon="download"
                    onClick={() =>
                      downloadTextFile(firstScriptItem.script, 'khc-peer-uninstall.sh')
                    }
                  />
                </Row>
                <details className="ui-cleanup-details">
                  <summary>{zh.wireguard.cleanupResultExpandScript}</summary>
                  <CodeBlock code={firstScriptItem.script} label="khc-peer-uninstall.sh" />
                </details>
              </Stack>
            ) : null}
          </Stack>
        )}
      </Stack>
    </Dialog>
  );
}
