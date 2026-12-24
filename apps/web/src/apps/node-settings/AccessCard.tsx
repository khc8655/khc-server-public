import { toErrorText } from '../../i18n/errors';
import { useState } from 'react';
import { useQuery, useQueryClient } from '@tanstack/react-query';
import type { Node, NodeOverviewResponse } from '@khc/contracts';
import { bindCertificate, certificatesQueryOptions } from '../../data/certs';
import { updateHub } from '../../data/hubs';
import { fetchCfDnsZones } from '../../data/cfDns';
import { refreshHubRuntime, writeBackHub } from '../../data/queries';
import { listTunnels } from '../../data/tunnels';
import { ApiError } from '../../data/client';
import { action, actionLabel } from '../../registry/actions';
import {
  AccessForm,
  accessDraftIssue,
  accessModeLabel,
  initialAccessDraft,
  materializeTunnelDraft,
  toPatchPayload,
  type NodeAccessDraft,
} from './AccessForm';
import { NodeInstallPanel } from './NodeInstallPanel';
import {
  Banner,
  Button,
  Card,
  Drawer,
  InlineError,
  KeyValue,
  Row,
  Stack,
  useToast,
} from '../../ui';
import { zh, fmt } from '../../i18n/zh';

function sameDraft(got: NodeAccessDraft, base: NodeAccessDraft): boolean {
  return (
    got.name.trim() === base.name.trim() &&
    got.accessMode === base.accessMode &&
    got.domain === base.domain &&
    got.domainPort === base.domainPort &&
    got.tlsCertId === base.tlsCertId &&
    got.tunnelId === base.tunnelId &&
    // 选了「新建隧道」一定是改动（提交时才会生成新的 tunnelId）
    !(got.accessMode === 'tunnel' && got.tunnelSource === 'new') &&
    got.ipHost === base.ipHost &&
    got.ipPort === base.ipPort &&
    got.insecureConfirmed === base.insecureConfirmed &&
    got.location.trim() === base.location.trim() &&
    got.provider.trim() === base.provider.trim() &&
    got.expiresAt.trim() === base.expiresAt.trim()
  );
}

interface ReinstallState {
  hub: Node;
  notice: { tone: 'info' | 'warn'; title: string; description?: string };
}

/**
 * 节点设置页「接入方式」卡片（C 单对象详情里的可编辑区块）：
 * 徽章按 node.accessMode 显示域名 / Tunnel / IP 直连；点「修改接入方式」打开唯一抽屉，
 * 复用与添加节点相同的 AccessForm；仅在线更换控制通道证书时直接热重载，其余接入或离线改证留在抽屉生成重装命令。
 */
export function AccessCard({
  hub,
  online = false,
  probedIp,
}: {
  hub: Node;
  online?: boolean;
  probedIp?: string | null;
}) {
  const queryClient = useQueryClient();
  const effectiveProbedIp =
    probedIp !== undefined
      ? probedIp
      : (queryClient.getQueryData<NodeOverviewResponse>(['hubs', hub.id, 'overview'])?.overview
          .publicIp ?? null);
  const toast = useToast();
  const base = initialAccessDraft(hub);
  const [form, setForm] = useState<NodeAccessDraft | null>(null);
  const [reinstall, setReinstall] = useState<ReinstallState | null>(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const legacyTunnel = hub.accessMode === 'tunnel' && !hub.tunnelId;

  const tunnelsQuery = useQuery({
    queryKey: ['tunnels'],
    queryFn: listTunnels,
    retry: false,
    enabled: hub.accessMode === 'tunnel' && Boolean(hub.tunnelId),
  });
  const certsQuery = useQuery({
    ...certificatesQueryOptions(),
    enabled: hub.accessMode === 'domain' && Boolean(hub.tlsCertId),
  });
  const tunnel = (tunnelsQuery.data ?? []).find((item) => item.id === hub.tunnelId);
  const boundCert = hub.tlsCertId
    ? (certsQuery.data ?? []).find((item) => item.id === hub.tlsCertId)
    : undefined;

  const open = () => {
    setForm(initialAccessDraft(hub));
    setReinstall(null);
    setError(null);
  };

  const close = () => {
    setForm(null);
    setReinstall(null);
    setError(null);
  };

  const issue = form && !reinstall ? accessDraftIssue(form, { requireName: true }) : null;

  const save = async () => {
    if (!form) return;
    const currentIssue = accessDraftIssue(form, { requireName: true });
    if (currentIssue) {
      setError(currentIssue);
      return;
    }
    const snapshotBase = initialAccessDraft(hub);
    if (sameDraft(form, snapshotBase)) {
      toast.show({ message: zh.nodeSettings.accessNoChange });
      close();
      return;
    }
    const sameEndpointParams =
      form.accessMode === snapshotBase.accessMode &&
      form.domain === snapshotBase.domain &&
      form.domainPort === snapshotBase.domainPort &&
      form.tunnelId === snapshotBase.tunnelId &&
      !(form.accessMode === 'tunnel' && form.tunnelSource === 'new') &&
      form.ipHost === snapshotBase.ipHost &&
      form.ipPort === snapshotBase.ipPort &&
      form.insecureConfirmed === snapshotBase.insecureConfirmed;
    const certChanged = form.tlsCertId !== snapshotBase.tlsCertId;

    setBusy(true);
    setError(null);
    try {
      // 「新建隧道」先在 Cloudflare 落实，并写回表单：保存失败后重试不会重复建隧道。
      let ready = form;
      if (form.accessMode === 'tunnel' && form.tunnelSource === 'new') {
        try {
          const zones = await queryClient.fetchQuery({ queryKey: ['cfDns', 'zones'], queryFn: fetchCfDnsZones });
          ready = await materializeTunnelDraft(form, zones);
        } catch (provisionError) {
          setError(`${zh.access.tunnelProvisionFailed}：${toErrorText(provisionError, zh.common.actionFailed)}`);
          return;
        }
        setForm(ready);
        void queryClient.invalidateQueries({ queryKey: ['tunnels'] });
      }
      const patch = toPatchPayload(ready, snapshotBase);
      const name = form.name.trim();
      if (name !== hub.name) patch.name = name;
      const updated = await updateHub(hub.id, patch);
      writeBackHub(queryClient, updated);
      void refreshHubRuntime(queryClient, hub.id);

      if (sameEndpointParams && !certChanged) {
        toast.show({ message: zh.nodeSettings.accessSaved });
        close();
        return;
      }

      if (
        sameEndpointParams &&
        certChanged &&
        form.tlsCertId &&
        online &&
        updated.accessMode === 'domain'
      ) {
        try {
          await bindCertificate(form.tlsCertId, updated.id);
          void refreshHubRuntime(queryClient, hub.id);
          toast.show({ message: zh.nodeSettings.accessCertBoundToast });
          close();
          return;
        } catch (bindErr) {
          setReinstall({
            hub: updated,
            notice: {
              tone: 'warn',
              title: zh.nodeSettings.accessSaved,
              description: fmt(zh.nodeSettings.accessBindFallbackHint, {
                error: toErrorText(bindErr, zh.nodeSettings.accessSaveFailed),
              }),
            },
          });
          return;
        }
      }

      setReinstall({
        hub: updated,
        notice: {
          tone: 'info',
          title: zh.nodeSettings.accessSaved,
          description: zh.nodeSettings.accessReinstallHint,
        },
      });
    } catch (err) {
      setError(toErrorText(err, zh.nodeSettings.accessSaveFailed));
    } finally {
      setBusy(false);
    }
  };

  const items = [
    { key: zh.nodeSettings.accessNodeName, value: hub.name },
    { key: zh.nodeSettings.accessModeRow, value: accessModeLabel(hub.accessMode) },
    { key: zh.nodeSettings.accessCurrent, value: hub.endpoint, mono: true, copyValue: hub.endpoint },
    ...(hub.accessMode === 'domain' && hub.domain
      ? [{ key: zh.nodeSettings.accessDomain, value: hub.domain, mono: true }]
      : []),
    ...(hub.accessMode === 'domain'
      ? [
          {
            key: zh.nodeSettings.accessCert,
            value: boundCert
              ? boundCert.domains.length === 1 &&
                boundCert.domains[0]!.toLowerCase() === boundCert.name.trim().toLowerCase()
                ? boundCert.name
                : `${boundCert.name}（${boundCert.domains.join(', ')}）`
              : hub.tlsCertId
                ? hub.tlsCertId
                : zh.nodeSettings.accessCertUnbound,
            mono: Boolean(hub.tlsCertId && !boundCert),
          },
        ]
      : []),
    ...(hub.accessMode === 'tunnel'
      ? [
          {
            key: zh.access.tunnelLabel,
            value: tunnel ? `${tunnel.name} · ${tunnel.hostname}` : (hub.tunnelId ?? '—'),
            mono: Boolean(!tunnel),
          },
        ]
      : []),
    ...(hub.accessMode === 'ip' && hub.allowInsecure
      ? [{ key: zh.access.insecureBadge, value: zh.access.insecureValue }]
      : []),
    { key: zh.nodeSettings.accessProvider, value: hub.provider?.trim() || zh.hub.notSet },
    { key: zh.nodeSettings.accessLocation, value: hub.location?.trim() || zh.hub.notSet },
    { key: zh.nodeSettings.accessExpiresAt, value: hub.expiresAt?.trim() || zh.hub.expiryUnset, mono: Boolean(hub.expiresAt?.trim()) },
  ];

  return (
    <>
      <Card
        title={zh.nodeSettings.accessTitle}
        help={zh.nodeSettings.accessDesc}
        action={
          <Button label={actionLabel(action('hub.access.update'))} size="sm" onClick={open} />
        }
      >
        <Stack gap={3}>
          {legacyTunnel ? (
            <Banner tone="warn" title={zh.access.legacyTunnel} />
          ) : null}
          <KeyValue items={items} />
        </Stack>
      </Card>

      <Drawer
        open={Boolean(form || reinstall)}
        title={zh.nodeSettings.accessDrawerTitle}
        context={zh.nodeSettings.accessContext.replace('{hub}', hub.name)}
        dirty={Boolean(!reinstall && form && !sameDraft(form, base))}
        onClose={close}
        footer={
          reinstall ? (
            <Button label={zh.common.close} onClick={close} />
          ) : (
            <Row gap={2} wrap>
              <Button label={zh.common.cancel} onClick={close} />
              <Button
                label={zh.common.save}
                variant="primary"
                loading={busy}
                disabled={Boolean(issue)}
                disabledReason={issue ?? undefined}
                onClick={() => void save()}
              />
            </Row>
          )
        }
      >
        {reinstall ? (
          <NodeInstallPanel
            hubId={reinstall.hub.id}
            hubName={reinstall.hub.name}
            accessMode={reinstall.hub.accessMode}
            endpoint={reinstall.hub.endpoint}
            domain={reinstall.hub.domain}
            tlsCertId={reinstall.hub.tlsCertId}
            notice={reinstall.notice}
          />
        ) : form ? (
          <Stack gap={4}>
            <Banner
              tone="info"
              title={zh.nodeSettings.accessWarningTitle}
              description={zh.nodeSettings.accessWarning}
            />
            <AccessForm
              draft={form}
              onChange={setForm}
              mode="edit"
              probedIp={effectiveProbedIp}
            />
            {error ? <InlineError message={error} /> : null}
          </Stack>
        ) : null}
      </Drawer>
    </>
  );
}
