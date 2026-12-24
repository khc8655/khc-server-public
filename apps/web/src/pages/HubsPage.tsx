import { useEffect, useState } from 'react';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { useNavigate, useSearch } from '@tanstack/react-router';
import type { Node } from '@khc/contracts';
import { ApiError } from '../data/client';
import { createHub, deleteHub } from '../data/hubs';
import { removeHubFromCache, writeBackHub } from '../data/queries';
import { generateAgentCommand, type AgentCommandResult } from '../data/agent';
import { deleteCfDnsRecordsForNode, createCfDnsRecordForNode, fetchCfDnsZones } from '../data/cfDns';
import { deleteTunnel, tunnelsQueryOptions } from '../data/tunnels';
import {
  hubConfirmedOffline,
  hubOutageDays,
  hubOutageLabel,
  hubStatusView,
  useHubProbe,
  type HubView,
} from '../data/useHubProbe';
import { useAutoRenewCerts } from '../data/useAutoRenewCerts';
import { action, type ActionRef } from '../registry/actions';
import { AdvancedSection, ConfirmAction } from '../patterns';
import { paths } from '../registry/routes';
import {
  AccessForm,
  accessDraftDirty,
  accessDraftIssue,
  initialAccessDraft,
  materializeTunnelDraft,
  toCreatePayload,
  type NodeAccessDraft,
} from '../apps/node-settings/AccessForm';
import { NodeInstallPanel } from '../apps/node-settings/NodeInstallPanel';
import {
  Badge,
  Banner,
  Button,
  Checkbox,
  CodeBlock,
  Drawer,
  InlineError,
  PageHeader,
  ProgressBar,
  Row,
  Stack,
  Table,
  downloadTextFile,
  useToast,
  type ColumnDef,
} from '../ui';
import { zh, fmt } from '../i18n/zh';
import { toErrorText } from '../i18n/errors';

export default function HubsPage() {
  const navigate = useNavigate();
  const queryClient = useQueryClient();
  const toast = useToast();
  // 动作失败的就地错误（DS-05）
  const [actionError, setActionError] = useState<string | null>(null);
  const search = useSearch({ strict: false }) as { create?: boolean };
  // 打开列表页即并发按节点探测（与概览页共用 useHubProbe：30s 内按节点复用结果）。
  const { hubs, hubsQuery, phase, error: statusError, probe, expiringCerts, expiringCertsFresh } = useHubProbe();
  useAutoRenewCerts(expiringCerts, { enabled: expiringCertsFresh });
  const refreshing = phase === 'probing' || hubsQuery.isFetching;
  const refreshStatuses = () => void probe({ force: true });
  /** 删除节点：L3 确认；删除前总能生成卸载脚本（不依赖节点在线），删除后留在抽屉里。 */
  const [deleteTarget, setDeleteTarget] = useState<Node | null>(null);
  // 默认保留全局 DNS 记录（可复用给其他节点）；仅在主人显式勾选时才顺手清理代建记录。
  const [deleteDns, setDeleteDns] = useState(false);
  // 托管隧道（面板新建 / 导入）默认随节点一起清理 Cloudflare 侧资源（ADR-0026）。
  const [deleteTunnelToo, setDeleteTunnelToo] = useState(true);
  const [tunnelCleanup, setTunnelCleanup] = useState<{
    tunnelId: string;
    busy: boolean;
    error: string | null;
  } | null>(null);
  const tunnelsQuery = useQuery({ ...tunnelsQueryOptions(), enabled: Boolean(deleteTarget?.tunnelId) });
  const deleteTargetTunnel =
    deleteTarget?.tunnelId
      ? (tunnelsQuery.data ?? []).find((tunnel) => tunnel.id === deleteTarget.tunnelId && tunnel.managed)
      : undefined;
  const [uninstallScript, setUninstallScript] = useState<{
    name: string;
    command: AgentCommandResult | null;
    error: string | null;
  } | null>(null);
  const [batchOpen, setBatchOpen] = useState(false);
  const [batchConfirmOpen, setBatchConfirmOpen] = useState(false);
  const [batchSelectedIds, setBatchSelectedIds] = useState<string[]>([]);
  const [batchDeleteDns, setBatchDeleteDns] = useState(false);
  const [batchProgress, setBatchProgress] = useState<{ done: number; total: number; current: string } | null>(null);
  const [batchFailures, setBatchFailures] = useState<Array<{ name: string; error: string }>>([]);
  const [batchLastOkCount, setBatchLastOkCount] = useState(0);

  const [searchText, setSearchText] = useState('');
  const [drawerOpen, setDrawerOpen] = useState(false);
  const [draft, setDraft] = useState<NodeAccessDraft>(() => initialAccessDraft());
  const [formError, setFormError] = useState<string | null>(null);
  const [createdName, setCreatedName] = useState('');
  const [createdEndpoint, setCreatedEndpoint] = useState('');
  const [createdNodeId, setCreatedNodeId] = useState<string | null>(null);
  const [createdDomain, setCreatedDomain] = useState<string | null>(null);
  const [createdAccessMode, setCreatedAccessMode] = useState<Node['accessMode']>('domain');
  const [createdTlsCertId, setCreatedTlsCertId] = useState<string | null>(null);

  const draftIssue = accessDraftIssue(draft, { requireName: true });

  useEffect(() => {
    if (!search.create) return;
    setDrawerOpen(true);
    void navigate({ to: '/hubs', search: { create: undefined }, replace: true });
  }, [navigate, search.create]);

  /**
   * DNS 代建：仅在用户显式选择 Zone 时，为 IP 直连节点按 endpoint 的 IP 类型
   * 建 A/AAAA 记录。未选择（默认「不自动创建」）时不得调用，否则会与文案矛盾
   * 并在多 Zone 时弹出无意义的失败提示。失败不影响节点本身（独立端点），
   * 但必须显式提示——包括未启用、多 Zone 未选择等 409，不再静默吞掉。
   */
  const autoCreateDns = async (
    node: Node,
    selection?: { zoneId: string; subdomain?: string },
  ) => {
    try {
      const result = await createCfDnsRecordForNode(node.id, selection);
      setCreatedDomain(result.domain ?? result.record.name);
      toast.show({ message: fmt(zh.hubs.cfDnsCreated, { name: result.record.name }) });
    } catch (error) {
      setActionError(
        fmt(zh.hubs.cfDnsCreateFailed, {
          error: toErrorText(error, zh.common.actionFailed),
        }),
      );
    }
  };

  const createMutation = useMutation({
    mutationFn: createHub,
    onSuccess: (data) => {
      writeBackHub(queryClient, data.node);
      void queryClient.invalidateQueries({ queryKey: ['hubs'], exact: true });
      setCreatedName(data.node.name);
      setCreatedEndpoint(data.node.endpoint);
      setCreatedNodeId(data.node.id);
      setCreatedDomain(data.node.domain ?? null);
      setCreatedAccessMode(data.node.accessMode);
      setCreatedTlsCertId(data.node.tlsCertId ?? null);
      setDraft(initialAccessDraft());
      setFormError(null);
    },
    onError: (error) => {
      setFormError(toErrorText(error, zh.hubs.createFailed));
    },
  });

  const nowMs = Date.now();
  // 失联超过 1 天的节点：给一条可操作的清理入口（删除仍走既有 L3 确认 + 卸载脚本）。
  const staleHubs = hubs.filter((hub) => (hubOutageDays(hub, nowMs) ?? 0) >= 1);
  // 全部可清理的离线节点：确认离线或失联超过 1 天的节点。
  const offlineHubs = hubs.filter(
    (hub) => hubConfirmedOffline(hub as HubView) || (hubOutageDays(hub, nowMs) ?? 0) >= 1,
  );
  const selectedBatchHubs = offlineHubs.filter((hub) => batchSelectedIds.includes(hub.id));

  const openBatchCleanup = (preselect: Node[]) => {
    setBatchSelectedIds(preselect.map((hub) => hub.id));
    setBatchDeleteDns(false);
    setBatchProgress(null);
    setBatchFailures([]);
    setBatchLastOkCount(0);
    setBatchConfirmOpen(false);
    setBatchOpen(true);
  };

  const columns: ColumnDef<Node>[] = [
    {
      key: 'name',
      type: 'name',
      width: '22%',
      header: zh.hubs.colName,
      value: (node) => node.name,
      dot: (node) => hubStatusView(node as HubView, phase).tone,
    },
    {
      key: 'status',
      type: 'status',
      width: '120px',
      header: zh.hubs.colStatus,
      // 统一口径（useHubProbe.hubStatusView）：探测中… / 在线 / 离线，
      // 只有探测请求整体失败时才显示「未知」，不再出现「未探测」。
      status: (node) => hubStatusView(node as HubView, phase),
    },
    {
      key: 'endpoint',
      type: 'mono',
      header: zh.hubs.colEndpoint,
      value: (node) => node.endpoint,
    },
    {
      key: 'lastSeen',
      type: 'time',
      width: '128px',
      header: zh.hubs.colLastSeen,
      value: (node) => node.lastSeenAt ?? undefined,
    },
    { key: 'actions', type: 'actions', header: '' },
  ];

  const openCreate = () => {
    setDraft(initialAccessDraft());
    setFormError(null);
    setCreatedNodeId(null);
    setCreatedEndpoint('');
    setCreatedDomain(null);
    setCreatedAccessMode('domain');
    setCreatedTlsCertId(null);
    setDrawerOpen(true);
  };

  const closeDrawer = () => {
    setDrawerOpen(false);
    setCreatedNodeId(null);
    setCreatedEndpoint('');
    setCreatedDomain(null);
    setCreatedTlsCertId(null);
    setFormError(null);
  };

  const submitCreate = async () => {
    const issue = accessDraftIssue(draft, { requireName: true });
    if (issue) {
      setFormError(issue);
      return;
    }
    setFormError(null);
    // 先捕获 DNS 选择：onSuccess 会重置草稿，这里用闭包里的提交前状态。
    const dnsSelection =
      draft.accessMode === 'ip' && draft.dnsZoneId
        ? {
            zoneId: draft.dnsZoneId,
            subdomain: draft.dnsSubdomain.trim() || undefined,
          }
        : undefined;
    // 「新建隧道」先在 Cloudflare 落实成一条隧道配置，并写回草稿：建节点失败后重试不会重复建隧道。
    let ready = draft;
    if (draft.accessMode === 'tunnel' && draft.tunnelSource === 'new') {
      try {
        const zones = await queryClient.fetchQuery({ queryKey: ['cfDns', 'zones'], queryFn: fetchCfDnsZones });
        ready = await materializeTunnelDraft(draft, zones);
      } catch (error) {
        setFormError(`${zh.access.tunnelProvisionFailed}：${toErrorText(error, zh.common.actionFailed)}`);
        return;
      }
      setDraft(ready);
      void queryClient.invalidateQueries({ queryKey: ['tunnels'] });
    }
    const data = await createMutation.mutateAsync(toCreatePayload(ready));
    // 只在用户显式选了 Zone 时代建 DNS；默认「不自动创建」不发请求。
    if (data.node.accessMode === 'ip' && dnsSelection) void autoCreateDns(data.node, dnsSelection);
  };

  const handleAction = (ref: ActionRef, node?: Node) => {
    if (ref.id === 'hub.create') {
      openCreate();
      return;
    }
    if (ref.id === 'hub.statusRefresh') {
      void refreshStatuses();
      return;
    }
    if (ref.id === 'hub.batchDelete') {
      openBatchCleanup(staleHubs.length > 0 ? staleHubs : offlineHubs);
      return;
    }
    if (ref.id === 'hub.open' && node) {
      void navigate({ href: paths.hub(node.id) });
      return;
    }
    if (ref.id === 'hub.delete' && node) {
      setDeleteDns(false);
      setDeleteTunnelToo(true);
      setDeleteTarget(node);
    }
  };

  /** L3 删除：先尽力生成卸载脚本（失败也继续删），再删 D1 记录。 */
  const confirmDelete = async () => {
    if (!deleteTarget) return;
    const name = deleteTarget.name;
    let script: AgentCommandResult | null = null;
    let scriptError: string | null = null;
    try {
      script = await generateAgentCommand(deleteTarget.id, 'uninstall', { mode: 'system' });
    } catch (error) {
      scriptError = toErrorText(error, zh.agent.uninstallScriptFailedHint);
    }
    let dnsErrors: string[] = [];
    if (deleteDns) {
      try {
        const result = await deleteCfDnsRecordsForNode(deleteTarget.id);
        dnsErrors = result.errors ?? [];
      } catch (error) {
        dnsErrors = [toErrorText(error, zh.nodeSettings.dnsDeleteFailed)];
      }
    }
    const managedTunnelId = deleteTunnelToo ? deleteTargetTunnel?.id : undefined;
    await deleteHub(deleteTarget.id);
    removeHubFromCache(queryClient, deleteTarget.id);
    void queryClient.invalidateQueries({ queryKey: ['hubs'], exact: true });
    toast.show({ message: zh.nodeSettings.deleted });
    setTunnelCleanup(null);
    if (managedTunnelId) {
      // 节点已删；隧道仍在运行时 Cloudflare 会拒绝，留在卸载抽屉里等主人跑完脚本再清理。
      try {
        await deleteTunnel(managedTunnelId, { cleanup: true });
        void queryClient.invalidateQueries({ queryKey: ['tunnels'] });
        toast.show({ message: zh.hubs.tunnelCleanedToast });
      } catch (error) {
        setTunnelCleanup({
          tunnelId: managedTunnelId,
          busy: false,
          error: error instanceof ApiError && error.code === 'cf_tunnel_active' ? null : toErrorText(error, zh.common.actionFailed),
        });
      }
    }
    // 节点已删、DNS 部分清理失败：错误留在页面上，不随 Toast 消失（DS-05）
    setActionError(
      dnsErrors.length > 0 ? fmt(zh.nodeSettings.dnsDeleteErrors, { items: dnsErrors.join('、') }) : null,
    );
    setDeleteTarget(null);
    setUninstallScript({ name, command: script, error: scriptError });
  };

  const closeUninstallDrawer = () => {
    setUninstallScript(null);
    setTunnelCleanup(null);
  };

  /** 主人在主机上跑完卸载脚本（注销 cloudflared）后，重试清理 Cloudflare 侧隧道。 */
  const retryTunnelCleanup = async () => {
    if (!tunnelCleanup) return;
    const { tunnelId } = tunnelCleanup;
    setTunnelCleanup({ tunnelId, busy: true, error: null });
    try {
      await deleteTunnel(tunnelId, { cleanup: true });
      setTunnelCleanup(null);
      void queryClient.invalidateQueries({ queryKey: ['tunnels'] });
      toast.show({ message: zh.hubs.tunnelCleanedToast });
    } catch (error) {
      setTunnelCleanup({
        tunnelId,
        busy: false,
        error:
          error instanceof ApiError && error.code === 'cf_tunnel_active'
            ? null
            : toErrorText(error, zh.common.actionFailed),
      });
    }
  };

  /** L3 批量清理离线节点：逐台串行删除，保留每节点审计与部分失败汇总。 */
  const confirmBatchDelete = async () => {
    if (selectedBatchHubs.length === 0) return;
    setBatchConfirmOpen(false);
    const total = selectedBatchHubs.length;
    let deleted = 0;
    const failed: Array<{ name: string; error: string }> = [];
    const dnsErrors: string[] = [];

    for (let i = 0; i < selectedBatchHubs.length; i += 1) {
      const target = selectedBatchHubs[i]!;
      setBatchProgress({ done: i, total, current: target.name });
      if (batchDeleteDns) {
        try {
          const result = await deleteCfDnsRecordsForNode(target.id);
          if (result.errors?.length) dnsErrors.push(...result.errors);
        } catch (error) {
          dnsErrors.push(`${target.name}: ${toErrorText(error, zh.nodeSettings.dnsDeleteFailed)}`);
        }
      }
      try {
        await deleteHub(target.id);
        removeHubFromCache(queryClient, target.id);
        deleted += 1;
      } catch (error) {
        failed.push({ name: target.name, error: toErrorText(error, zh.hubs.deleteFailed) });
      }
    }

    setBatchProgress(null);
    void queryClient.invalidateQueries({ queryKey: ['hubs'], exact: true });
    setBatchLastOkCount(deleted);
    setBatchFailures(failed);
    setBatchSelectedIds(failed.map((item) => selectedBatchHubs.find((h) => h.name === item.name)?.id ?? '').filter(Boolean));

    const detailText = failed.map((item) => `${item.name}（${item.error}）`).join('；');
    if (failed.length === 0) {
      setBatchOpen(false);
      toast.show({ message: fmt(zh.hubs.batchDeleteSuccess, { count: deleted }) });
      setActionError(
        dnsErrors.length > 0 ? fmt(zh.nodeSettings.dnsDeleteErrors, { items: dnsErrors.join('、') }) : null,
      );
    } else if (deleted > 0) {
      setActionError(
        fmt(zh.hubs.batchDeletePartial, { ok: deleted, fail: failed.length, details: detailText }),
      );
    } else {
      setActionError(fmt(zh.hubs.batchDeleteAllFailed, { details: detailText }));
    }
  };

  return (
    <Stack gap={4}>
      <PageHeader
        title={zh.hubs.title}
        summary={zh.hubs.summary}
        primaryAction={action('hub.create')}
        secondaryActions={
          offlineHubs.length > 0
            ? [action('hub.statusRefresh'), action('hub.batchDelete')]
            : [action('hub.statusRefresh')]
        }
        pendingAction={refreshing ? 'hub.statusRefresh' : undefined}
        onAction={(ref) => handleAction(ref)}
      />

      {actionError ? <InlineError message={actionError} onDismiss={() => setActionError(null)} /> : null}

      {hubsQuery.error ? (
        // S-02：出错用 InlineError + [重试]；没有旧数据时下方表格不渲染，避免出现「还没有节点」空态。
        <InlineError
          message={`${zh.hubs.loadError}：${toErrorText(hubsQuery.error, zh.errors.loadHint)}`}
          onRetry={() => void hubsQuery.refetch()}
        />
      ) : null}

      {statusError ? (
        <Banner
          tone="warn"
          title={zh.hubs.statusRefreshFailedTitle}
          description={statusError}
          action={
            <Button
              label={zh.hubs.statusRefresh}
              size="sm"
              loading={refreshing}
              onClick={() => void refreshStatuses()}
            />
          }
        />
      ) : null}

      {staleHubs.length > 0 ? (
        <Banner
          tone="warn"
          title={fmt(zh.hubs.staleTitle, { count: staleHubs.length })}
          description={`${staleHubs
            .map((hub) => `${hub.name} · ${hubOutageLabel(hub, nowMs) ?? ''}`)
            .join('；')}。${zh.hubs.staleHint}`}
          action={
            <Button
              label={zh.hubs.deleteStale}
              size="sm"
              onClick={() =>
                staleHubs.length === 1
                  ? handleAction(action('hub.delete'), staleHubs[0])
                  : openBatchCleanup(staleHubs)
              }
            />
          }
        />
      ) : null}

      {hubsQuery.isError && !hubsQuery.data ? null : (
      <Table
        // 首次加载（或切页重新挂载）时 rows 尚未就绪：交给 Table 渲染骨架，
        // 不与「还没有节点」空态共用分支（空态只用于确认为空数据时）。
        rows={hubsQuery.isPending ? undefined : hubs}
        columns={columns}
        rowKey={(node) => node.id}
        objectLabel={zh.nav.hubs}
        search={{
          value: searchText,
          onChange: setSearchText,
          placeholder: zh.hubs.searchPlaceholder,
        }}
        empty={{
          icon: 'server',
          title: zh.hubs.emptyTitle,
          description: zh.hubs.emptyHint,
          action: (
            <Button label={zh.actions['hub.create']} variant="primary" icon="plus" onClick={openCreate} />
          ),
        }}
        rowActions={(node) => [action('hub.open'), action('hub.delete')]}
        onRowAction={(ref, node) => handleAction(ref, node)}
        onRowOpen={(node) => void navigate({ href: paths.hub(node.id) })}
      />
      )}

      <Drawer
        open={drawerOpen}
        title={createdNodeId ? zh.hubs.tokenTitle : zh.hubs.createTitle}
        context={createdNodeId ? zh.hubs.tokenContext : zh.hubs.createContext}
        dirty={!createdNodeId && accessDraftDirty(draft)}
        onClose={closeDrawer}
        footer={
          createdNodeId ? (
            <Row gap={2}>
              <Button
                label={zh.common.finish}
                variant="primary"
                onClick={() => {
                  toast.show({ message: zh.toast.hubCreated });
                  closeDrawer();
                }}
              />
            </Row>
          ) : (
            <Row gap={2}>
              <Button label={zh.common.cancel} variant="default" onClick={closeDrawer} />
              <Button
                label={zh.hubs.add}
                variant="primary"
                icon="plus"
                loading={createMutation.isPending}
                loadingLabel={zh.hubs.creating}
                disabled={Boolean(draftIssue)}
                disabledReason={draftIssue ?? zh.hubs.missingFields}
                onClick={submitCreate}
              />
            </Row>
          )
        }
      >
        {createdNodeId ? (
          <NodeInstallPanel
            hubId={createdNodeId}
            hubName={createdName}
            accessMode={createdAccessMode}
            endpoint={createdEndpoint}
            domain={createdDomain}
            tlsCertId={createdTlsCertId}
            showCreatedSummary
            showNavActions
            onGoToNode={() => {
              const target = createdNodeId;
              closeDrawer();
              void navigate({ href: paths.hub(target) });
            }}
            onGoToSites={() => {
              const target = createdNodeId;
              closeDrawer();
              void navigate({ href: paths.hubSection(target, 'sites') });
            }}
          />
        ) : (
          <Stack gap={4}>
            <AccessForm
              draft={draft}
              onChange={setDraft}
              mode="create"
              nodes={hubsQuery.data ?? []}
            />
            <Banner tone="info" title={zh.hubs.createNote} />
            {formError ? <InlineError message={formError} /> : null}
          </Stack>
        )}
      </Drawer>

      {deleteTarget ? (
        <ConfirmAction
          open
          action={action('hub.delete')}
          title={fmt(zh.hubs.deleteTitle, { name: deleteTarget.name })}
          body={zh.hubs.deleteBody}
          confirmLabel={zh.hubs.deleteConfirm}
          targetName={deleteTarget.name}
          nameLabel={fmt(zh.hubs.deleteNameLabel, { name: deleteTarget.name })}
          onCancel={() => setDeleteTarget(null)}
          onConfirm={confirmDelete}
        >
          <Stack gap={3}>
            <Banner
              tone="info"
              title={zh.hubs.deleteUninstallNote}
              description={zh.hubs.deleteUninstallHint}
            />
            <Checkbox
              checked={deleteDns}
              onChange={setDeleteDns}
              label={zh.nodeSettings.dnsDeleteLabel}
              description={zh.nodeSettings.dnsDeleteHint}
            />
            {deleteTargetTunnel ? (
              <Checkbox
                checked={deleteTunnelToo}
                onChange={setDeleteTunnelToo}
                label={fmt(zh.hubs.deleteTunnelLabel, { hostname: deleteTargetTunnel.hostname })}
                description={zh.hubs.deleteTunnelHint}
              />
            ) : null}
          </Stack>
        </ConfirmAction>
      ) : null}

      <Drawer
        open={Boolean(uninstallScript)}
        title={fmt(zh.agent.uninstallScriptTitle, { name: uninstallScript?.name ?? '' })}
        context={zh.agent.uninstallScriptContext}
        onClose={closeUninstallDrawer}
        footer={
          <Row gap={2} wrap>
            <Button label={zh.common.close} onClick={closeUninstallDrawer} />
            <Button
              label={zh.agent.downloadScript}
              icon="download"
              disabled={!uninstallScript?.command}
              onClick={() => {
                if (!uninstallScript?.command) return;
                downloadTextFile(
                  uninstallScript.command.script || uninstallScript.command.command,
                  `khc-agent-uninstall-${uninstallScript.name}.sh`,
                );
              }}
            />
          </Row>
        }
      >
        {uninstallScript ? (
          <Stack gap={3}>
            <Banner tone="info" title={zh.agent.scriptAfterDeleteTitle} description={zh.agent.scriptAfterDeleteHint} />
            {tunnelCleanup ? (
              <Banner
                tone={tunnelCleanup.error ? 'danger' : 'warn'}
                title={zh.hubs.tunnelCleanupPendingTitle}
                description={
                  tunnelCleanup.error
                    ? fmt(zh.hubs.tunnelCleanupFailed, { error: tunnelCleanup.error })
                    : zh.hubs.tunnelCleanupPendingHint
                }
                action={
                  <Button
                    label={zh.hubs.tunnelCleanupRetry}
                    size="sm"
                    loading={tunnelCleanup.busy}
                    onClick={() => void retryTunnelCleanup()}
                  />
                }
              />
            ) : null}
            {uninstallScript.error ? (
              <Banner
                tone="danger"
                title={zh.agent.uninstallScriptFailedTitle}
                description={`${uninstallScript.error}。${zh.agent.uninstallScriptFailedHint}`}
              />
            ) : null}
            {uninstallScript.command ? (
              <>
                <CodeBlock code={uninstallScript.command.command} label={zh.agent.commandUninstall} />
                <p className="ui-field-help">{zh.agent.bootstrapTtlHint}</p>
                {uninstallScript.command.script ? (
                  <AdvancedSection title={zh.agent.viewFullScript}>
                    <CodeBlock code={uninstallScript.command.script} label={zh.agent.commandUninstall} />
                  </AdvancedSection>
                ) : null}
              </>
            ) : null}
          </Stack>
        ) : null}
      </Drawer>

      <Drawer
        open={batchOpen && !batchConfirmOpen}
        title={zh.hubs.batchDeleteTitle}
        context={fmt(zh.hubs.batchDeleteContext, { count: offlineHubs.length })}
        onClose={() => {
          if (!batchProgress) setBatchOpen(false);
        }}
        footer={
          <Row gap={2}>
            <Button
              label={zh.common.close}
              disabled={Boolean(batchProgress)}
              onClick={() => setBatchOpen(false)}
            />
            <Button
              label={fmt(zh.hubs.batchDeleteSubmit, { count: selectedBatchHubs.length })}
              variant="danger"
              loading={Boolean(batchProgress)}
              disabled={selectedBatchHubs.length === 0 || Boolean(batchProgress)}
              onClick={() => setBatchConfirmOpen(true)}
            />
          </Row>
        }
      >
        <Stack gap={3}>
          <Banner tone="info" title={zh.hubs.batchDeleteTitle} description={zh.hubs.batchDeleteHint} />
          {batchProgress ? (
            <ProgressBar
              value={(batchProgress.done / Math.max(1, batchProgress.total)) * 100}
              label={fmt(zh.hubs.batchDeleteProgress, {
                current: batchProgress.current,
                done: batchProgress.done,
                total: batchProgress.total,
              })}
            />
          ) : null}
          {batchFailures.length > 0 ? (
            <InlineError
              message={fmt(zh.hubs.batchDeletePartial, {
                ok: batchLastOkCount,
                fail: batchFailures.length,
                details: batchFailures.map((f) => `${f.name}（${f.error}）`).join('；'),
              })}
            />
          ) : null}
          <Row justify="between" gap={2}>
            <Button
              size="sm"
              label={
                selectedBatchHubs.length === offlineHubs.length
                  ? zh.hubs.batchDeleteUnselectAll
                  : zh.hubs.batchDeleteSelectAll
              }
              disabled={Boolean(batchProgress)}
              onClick={() =>
                setBatchSelectedIds(
                  selectedBatchHubs.length === offlineHubs.length
                    ? []
                    : offlineHubs.map((hub) => hub.id),
                )
              }
            />
          </Row>
          <Stack gap={2}>
            {offlineHubs.map((hub) => {
              const checked = batchSelectedIds.includes(hub.id);
              const outage = hubOutageLabel(hub, nowMs);
              return (
                <Row key={hub.id} justify="between" gap={2}>
                  <Checkbox
                    checked={checked}
                    disabled={Boolean(batchProgress)}
                    label={hub.name}
                    description={hub.endpoint}
                    onChange={(next) =>
                      setBatchSelectedIds((prev) =>
                        next
                          ? prev.includes(hub.id)
                            ? prev
                            : [...prev, hub.id]
                          : prev.filter((id) => id !== hub.id),
                      )
                    }
                  />
                  <Badge tone="neutral" label={outage ?? zh.hubs.batchDeleteOfflineBadge} />
                </Row>
              );
            })}
          </Stack>
          <Checkbox
            checked={batchDeleteDns}
            disabled={Boolean(batchProgress)}
            onChange={setBatchDeleteDns}
            label={zh.nodeSettings.dnsDeleteLabel}
            description={zh.nodeSettings.dnsDeleteHint}
          />
        </Stack>
      </Drawer>

      {batchConfirmOpen ? (
        <ConfirmAction
          open
          action={action('hub.batchDelete')}
          title={fmt(zh.hubs.batchDeleteConfirmTitle, { count: selectedBatchHubs.length })}
          body={fmt(zh.hubs.batchDeleteConfirmBody, {
            names: selectedBatchHubs.map((hub) => hub.name).join('、'),
          })}
          confirmLabel={fmt(zh.hubs.batchDeleteConfirmBtn, { count: selectedBatchHubs.length })}
          targetName={String(selectedBatchHubs.length)}
          nameLabel={fmt(zh.hubs.batchDeleteCountLabel, { count: selectedBatchHubs.length })}
          onCancel={() => setBatchConfirmOpen(false)}
          onConfirm={confirmBatchDelete}
        />
      ) : null}
    </Stack>
  );
}
