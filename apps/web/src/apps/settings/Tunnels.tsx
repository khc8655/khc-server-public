import { useEffect, useRef, useState } from 'react';
import { useQuery, useQueryClient } from '@tanstack/react-query';
import type { Tunnel } from '@khc/contracts';
import {
  createTunnel,
  deleteTunnel,
  importTunnel,
  listRemoteTunnels,
  provisionTunnel,
  tunnelsQueryOptions,
  updateTunnel,
} from '../../data/tunnels';
import { fetchCfDnsAccounts, fetchCfDnsZones } from '../../data/cfDns';
import { action, actionLabel, type ActionRef } from '../../registry/actions';
import { ConfirmAction } from '../../patterns';
import {
  Banner,
  Button,
  Checkbox,
  Drawer,
  Field,
  InlineError,
  Row,
  Segmented,
  Select,
  Stack,
  Table,
  TextInput,
  usePreservedValue,
  useToast,
  type ColumnDef,
} from '../../ui';
import { zh, fmt } from '../../i18n/zh';
import { toErrorText } from '../../i18n/errors';
import { formatAbsoluteTime } from '../../i18n/format';

const HOSTNAME_RE = /^([A-Za-z0-9]([A-Za-z0-9-]{0,61}[A-Za-z0-9])?\.)+[A-Za-z]{2,}$/;
const SUBDOMAIN_RE = /^[a-z0-9]([a-z0-9-]{0,61}[a-z0-9])?$/;

/** 新增隧道的三种方式（ADR-0026）：经 Cloudflare 新建 / 导入已有 / 手工粘 Token。 */
type AddSource = 'provision' | 'import' | 'manual';

interface TunnelForm {
  mode: 'create' | 'edit';
  source: AddSource;
  id: string | null;
  /** 编辑托管隧道时只允许改名称 */
  managed: boolean;
  name: string;
  hostname: string;
  originPort: string;
  token: string;
  /** provision：Zone（凭据由 Zone 推出）与子域名 */
  zoneId: string;
  subdomain: string;
  /** import：凭据与远端隧道（`<cfAccountId>/<cfTunnelId>`） */
  credentialId: string;
  remoteKey: string;
  busy: boolean;
  error: string | null;
}

export function tunnelSourceLabel(tunnel: Pick<Tunnel, 'managed' | 'hasDnsRecord'>): string {
  if (!tunnel.managed) return zh.tunnels.sourceManual;
  return tunnel.hasDnsRecord ? zh.tunnels.sourceProvisioned : zh.tunnels.sourceImported;
}

const errorText = toErrorText;

function portValid(value: string): boolean {
  const port = Number(value.trim());
  return Number.isInteger(port) && port >= 1 && port <= 65535;
}

/**
 * 设置页「隧道」分段（B 列表对象）：一行一条全局隧道配置，
 * 单抽屉新增/编辑，删除走 L2 确认；Token 只写不读。
 */
export function Tunnels({
  createSignal,
  hideEmptyAction = false,
}: {
  createSignal: number;
  hideEmptyAction?: boolean;
}) {
  const queryClient = useQueryClient();
  const toast = useToast();
  const tunnelsQuery = useQuery(tunnelsQueryOptions());
  const [drawer, setDrawer] = useState<TunnelForm | null>(null);
  const activeDrawer = usePreservedValue(drawer);
  const [deleteTarget, setDeleteTarget] = useState<Tunnel | null>(null);
  const [deleteCleanup, setDeleteCleanup] = useState(true);
  const creating = drawer?.mode === 'create';
  const zonesQuery = useQuery({
    queryKey: ['cfDns', 'zones'],
    queryFn: fetchCfDnsZones,
    retry: false,
    enabled: creating,
  });
  const accountsQuery = useQuery({
    queryKey: ['cfDns', 'accounts'],
    queryFn: fetchCfDnsAccounts,
    retry: false,
    enabled: creating,
  });
  const tunnelZones = (zonesQuery.data ?? []).filter((zone) => zone.tunnelCapable);
  const tunnelAccounts = (accountsQuery.data ?? []).filter((account) => account.enabled && account.tunnelCapable);
  const capable = tunnelZones.length > 0 || tunnelAccounts.length > 0;
  const remoteQuery = useQuery({
    queryKey: ['tunnels', 'remote', drawer?.credentialId ?? ''],
    queryFn: () => listRemoteTunnels(drawer!.credentialId),
    retry: false,
    enabled: Boolean(creating && drawer?.source === 'import' && drawer.credentialId),
  });

  const openCreate = () => {
    setDrawer({
      mode: 'create',
      source: 'provision',
      id: null,
      managed: false,
      name: '',
      hostname: '',
      originPort: '8880',
      token: '',
      zoneId: '',
      subdomain: '',
      credentialId: '',
      remoteKey: '',
      busy: false,
      error: null,
    });
  };

  const lastCreateSignal = useRef(createSignal);
  useEffect(() => {
    if (createSignal !== lastCreateSignal.current) {
      lastCreateSignal.current = createSignal;
      openCreate();
    }
  }, [createSignal]);

  const openEdit = (tunnel: Tunnel) => {
    setDrawer({
      mode: 'edit',
      source: 'manual',
      id: tunnel.id,
      managed: tunnel.managed,
      name: tunnel.name,
      hostname: tunnel.hostname,
      originPort: String(tunnel.originPort),
      token: '',
      zoneId: '',
      subdomain: '',
      credentialId: '',
      remoteKey: '',
      busy: false,
      error: null,
    });
  };

  const invalidate = () => {
    void queryClient.invalidateQueries({ queryKey: ['tunnels'] });
  };

  /** 新建时没有可用凭据就只能手工填写；UI 与校验共用同一判定。 */
  const effectiveSource = (form: TunnelForm): AddSource =>
    form.mode === 'create' && capable ? form.source : 'manual';

  const validate = (form: TunnelForm): string | null => {
    const source = effectiveSource(form);
    if (form.mode === 'create' && source === 'import') {
      if (!form.credentialId) return zh.tunnels.credentialRequired;
      if (!form.remoteKey) return zh.tunnels.remoteRequired;
      return null;
    }
    if (!form.name.trim()) return zh.tunnels.nameRequired;
    if (form.mode === 'create' && source === 'provision') {
      if (!form.zoneId) return zh.tunnels.zoneRequired;
      if (!SUBDOMAIN_RE.test(form.subdomain.trim().toLowerCase())) return zh.tunnels.subdomainInvalid;
      if (!portValid(form.originPort)) return zh.tunnels.originPortInvalid;
      return null;
    }
    if (form.managed) return null;
    if (!HOSTNAME_RE.test(form.hostname.trim())) return zh.tunnels.hostnameInvalid;
    if (!portValid(form.originPort)) return zh.tunnels.originPortInvalid;
    if (form.mode === 'create' && !form.token.trim()) return zh.tunnels.tokenRequired;
    return null;
  };

  const dirtyOf = (form: TunnelForm | null): boolean => {
    if (!form) return false;
    if (form.mode === 'create') {
      return Boolean(
        form.name ||
          form.hostname ||
          form.token ||
          form.subdomain ||
          form.zoneId ||
          form.remoteKey ||
          form.originPort !== '8880',
      );
    }
    const original = (tunnelsQuery.data ?? []).find((item) => item.id === form.id);
    if (!original) return false;
    return (
      form.name !== original.name ||
      form.hostname !== original.hostname ||
      form.originPort !== String(original.originPort) ||
      form.token.length > 0
    );
  };

  const submit = async () => {
    if (!drawer) return;
    const issue = validate(drawer);
    if (issue) {
      setDrawer((prev) => (prev ? { ...prev, error: issue } : prev));
      return;
    }
    setDrawer((prev) => (prev ? { ...prev, busy: true, error: null } : prev));
    try {
      const input = {
        name: drawer.name.trim(),
        hostname: drawer.hostname.trim().toLowerCase(),
        originPort: Number(drawer.originPort),
      };
      const source = effectiveSource(drawer);
      if (drawer.mode === 'create') {
        let created: Tunnel;
        if (source === 'provision') {
          const zone = tunnelZones.find((item) => item.id === drawer.zoneId)!;
          created = await provisionTunnel({
            name: input.name,
            credentialId: zone.accountId,
            zoneId: zone.id,
            subdomain: drawer.subdomain.trim().toLowerCase(),
            originPort: input.originPort,
          });
        } else if (source === 'import') {
          const [cfAccountId, cfTunnelId] = drawer.remoteKey.split('/') as [string, string];
          created = await importTunnel({
            credentialId: drawer.credentialId,
            cfAccountId,
            cfTunnelId,
            ...(input.name ? { name: input.name } : {}),
          });
        } else {
          created = await createTunnel({ ...input, token: drawer.token.trim() });
        }
        queryClient.setQueryData<Tunnel[]>(['tunnels'], (old) => [...(old ?? []), created]);
        toast.show({
          message:
            source === 'provision'
              ? zh.tunnels.provisionedToast
              : source === 'import'
                ? zh.tunnels.importedToast
                : zh.tunnels.createdToast,
        });
      } else {
        const updated = await updateTunnel(
          drawer.id!,
          drawer.managed
            ? { name: input.name }
            : { ...input, ...(drawer.token.trim() ? { token: drawer.token.trim() } : {}) },
        );
        queryClient.setQueryData<Tunnel[]>(['tunnels'], (old) =>
          (old ?? []).map((item) => (item.id === updated.id ? updated : item)),
        );
        toast.show({ message: zh.tunnels.updatedToast });
      }
      invalidate();
      setDrawer(null);
    } catch (error) {
      setDrawer((prev) =>
        prev ? { ...prev, busy: false, error: errorText(error, zh.tunnels.saveError) } : prev,
      );
    }
  };

  const remove = async (tunnel: Tunnel) => {
    try {
      const cleaned = await deleteTunnel(tunnel.id, { cleanup: tunnel.managed && deleteCleanup });
      queryClient.setQueryData<Tunnel[]>(['tunnels'], (old) =>
        (old ?? []).filter((item) => item.id !== tunnel.id),
      );
      invalidate();
      toast.show({ message: cleaned ? zh.tunnels.cleanedToast : zh.tunnels.deletedToast });
      setDeleteTarget(null);
    } catch (error) {
      throw new Error(errorText(error, zh.tunnels.loadError));
    }
  };

  const columns: ColumnDef<Tunnel>[] = [
    { key: 'name', type: 'name', width: '20%', header: zh.tunnels.colName, value: (tunnel) => tunnel.name },
    {
      key: 'hostname',
      type: 'text',
      header: zh.tunnels.colHostname,
      value: (tunnel) => tunnel.hostname,
    },
    {
      key: 'originPort',
      type: 'text',
      width: '108px',
      header: zh.tunnels.colOriginPort,
      value: (tunnel) => String(tunnel.originPort),
    },
    {
      key: 'source',
      type: 'text',
      width: '108px',
      header: zh.tunnels.colSource,
      value: (tunnel) => tunnelSourceLabel(tunnel),
    },
    {
      key: 'token',
      type: 'status',
      width: '128px',
      header: zh.tunnels.colToken,
      status: (tunnel) => ({
        tone: tunnel.hasToken ? 'ok' : 'warn',
        label: tunnel.hasToken ? zh.tunnels.tokenOk : zh.tunnels.tokenMissing,
      }),
    },
    {
      key: 'updatedAt',
      type: 'time',
      width: '148px',
      header: zh.tunnels.colUpdated,
      priority: 'low',
      value: (tunnel) => formatAbsoluteTime(tunnel.updatedAt),
    },
    { key: 'actions', type: 'actions', header: '' },
  ];

  const handleAction = (ref: ActionRef, tunnel: Tunnel) => {
    if (ref.id === 'tunnel.update') openEdit(tunnel);
    if (ref.id === 'tunnel.delete') {
      setDeleteCleanup(true);
      setDeleteTarget(tunnel);
    }
  };

  return (
    <Stack gap={4}>
      <Banner tone="info" title={zh.tunnels.noticeTitle} description={zh.tunnels.notice} />

      {tunnelsQuery.error ? (
        <Banner
          tone="danger"
          title={zh.tunnels.loadError}
          description={toErrorText(tunnelsQuery.error, zh.errors.loadHint)}
          action={
            <Button label={zh.common.retry} size="sm" onClick={() => void tunnelsQuery.refetch()} />
          }
        />
      ) : null}

      <Table
        rows={tunnelsQuery.isLoading ? undefined : (tunnelsQuery.data ?? [])}
        columns={columns}
        rowKey={(tunnel) => tunnel.id}
        objectLabel={zh.tunnels.colName}
        empty={{
          icon: 'globe',
          title: zh.tunnels.emptyTitle,
          description: zh.tunnels.emptyHint,
          ...(hideEmptyAction
            ? {}
            : {
                action: (
                  <Button
                    label={actionLabel(action('tunnel.create'))}
                    variant="primary"
                    icon="plus"
                    onClick={openCreate}
                  />
                ),
              }),
        }}
        rowActions={() => [action('tunnel.update'), action('tunnel.delete')]}
        onRowAction={(ref, tunnel) => handleAction(ref, tunnel)}
        onRowOpen={openEdit}
      />

      {activeDrawer ? (
        <Drawer
          open={Boolean(drawer)}
          title={activeDrawer.mode === 'create' ? zh.tunnels.addTitle : zh.tunnels.editTitle}
          context={zh.tunnels.context}
          dirty={Boolean(drawer && dirtyOf(drawer))}
          onClose={() => setDrawer(null)}
          footer={
            <Row gap={2}>
              <Button label={zh.common.cancel} onClick={() => setDrawer(null)} />
              <Button
                label={zh.common.save}
                variant="primary"
                loading={activeDrawer.busy}
                onClick={() => void submit()}
              />
            </Row>
          }
        >
          <Stack gap={4}>
            {activeDrawer.mode === 'create' && capable ? (
              <Field id="tunnel-add-source" label={zh.tunnels.addSourceLabel}>
                <Segmented
                  ariaLabel={zh.tunnels.addSourceLabel}
                  value={activeDrawer.source}
                  options={[
                    { value: 'provision', label: zh.tunnels.addSourceProvision },
                    { value: 'import', label: zh.tunnels.addSourceImport },
                    { value: 'manual', label: zh.tunnels.addSourceManual },
                  ]}
                  onChange={(value) =>
                    setDrawer((prev) => (prev ? { ...prev, source: value as AddSource, error: null } : prev))
                  }
                />
              </Field>
            ) : null}
            {activeDrawer.mode === 'create' &&
            !capable &&
            !zonesQuery.isLoading &&
            !accountsQuery.isLoading ? (
              <Banner tone="info" title={zh.tunnels.addSourceManual} description={zh.tunnels.noCapableCredential} />
            ) : null}

            {effectiveSource(activeDrawer) === 'import' ? (
              <>
                <Field id="tunnel-credential" label={zh.tunnels.credentialLabel} required>
                  <Select
                    id="tunnel-credential"
                    value={activeDrawer.credentialId}
                    placeholder={zh.tunnels.credentialPlaceholder}
                    options={tunnelAccounts.map((account) => ({
                      value: account.id,
                      label: account.accountName ? `${account.name} · ${account.accountName}` : account.name,
                    }))}
                    onChange={(credentialId) =>
                      setDrawer((prev) => (prev ? { ...prev, credentialId, remoteKey: '', error: null } : prev))
                    }
                  />
                </Field>
                {activeDrawer.credentialId ? (
                  remoteQuery.isLoading ? (
                    <span className="ui-muted">{zh.tunnels.remoteLoading}</span>
                  ) : remoteQuery.error ? (
                    <InlineError
                      message={`${zh.tunnels.remoteFailed}：${toErrorText(remoteQuery.error, zh.common.actionFailed)}`}
                      onRetry={() => void remoteQuery.refetch()}
                    />
                  ) : (remoteQuery.data ?? []).length === 0 ? (
                    <span className="ui-muted">{zh.tunnels.remoteEmpty}</span>
                  ) : (
                    <Field id="tunnel-remote" label={zh.tunnels.remoteLabel} required>
                      <Select
                        id="tunnel-remote"
                        value={activeDrawer.remoteKey}
                        placeholder={zh.tunnels.remoteLabel}
                        options={(remoteQuery.data ?? []).map((remote) => ({
                          value: `${remote.cfAccountId}/${remote.cfTunnelId}`,
                          label: [
                            remote.name,
                            remote.hostname,
                            remote.importable ? null : remote.imported ? zh.tunnels.remoteImported : remote.reason,
                          ]
                            .filter(Boolean)
                            .join(' · '),
                          disabled: !remote.importable,
                        }))}
                        onChange={(remoteKey) =>
                          setDrawer((prev) => (prev ? { ...prev, remoteKey, error: null } : prev))
                        }
                      />
                    </Field>
                  )
                ) : null}
                <Field id="tunnel-name" label={zh.tunnels.nameLabel} help={zh.tunnels.nameHelp}>
                  <TextInput
                    id="tunnel-name"
                    value={activeDrawer.name}
                    placeholder={zh.tunnels.namePlaceholder}
                    onChange={(value) => setDrawer((prev) => (prev ? { ...prev, name: value } : prev))}
                  />
                </Field>
              </>
            ) : (
              <>
                <Field id="tunnel-name" label={zh.tunnels.nameLabel} help={zh.tunnels.nameHelp} required>
                  <TextInput
                    id="tunnel-name"
                    value={activeDrawer.name}
                    placeholder={zh.tunnels.namePlaceholder}
                    onChange={(value) => setDrawer((prev) => (prev ? { ...prev, name: value } : prev))}
                  />
                </Field>
                {effectiveSource(activeDrawer) === 'provision' ? (
                  <>
                    <Field id="tunnel-zone" label={zh.tunnels.zoneLabel} required>
                      <Select
                        id="tunnel-zone"
                        value={activeDrawer.zoneId}
                        placeholder={zh.tunnels.zonePlaceholder}
                        options={tunnelZones.map((zone) => ({
                          value: zone.id,
                          label: `${zone.name} · ${zone.accountName}`,
                        }))}
                        onChange={(zoneId) => setDrawer((prev) => (prev ? { ...prev, zoneId } : prev))}
                      />
                    </Field>
                    <Field
                      id="tunnel-subdomain"
                      label={zh.tunnels.subdomainLabel}
                      help={zh.tunnels.subdomainHelp}
                      required
                    >
                      <TextInput
                        id="tunnel-subdomain"
                        value={activeDrawer.subdomain}
                        mono
                        placeholder="hub-a"
                        onChange={(value) => setDrawer((prev) => (prev ? { ...prev, subdomain: value } : prev))}
                      />
                    </Field>
                  </>
                ) : (
                  <Field
                    id="tunnel-hostname"
                    label={zh.tunnels.hostnameLabel}
                    help={zh.tunnels.hostnameHelp}
                    required={!activeDrawer.managed}
                  >
                    <TextInput
                      id="tunnel-hostname"
                      value={activeDrawer.hostname}
                      mono
                      readOnly={activeDrawer.managed}
                      placeholder="agent.example.com"
                      onChange={(value) =>
                        setDrawer((prev) => (prev ? { ...prev, hostname: value } : prev))
                      }
                    />
                  </Field>
                )}
                <Field
                  id="tunnel-origin-port"
                  label={zh.tunnels.originPortLabel}
                  help={zh.tunnels.originPortHelp}
                  required={!activeDrawer.managed}
                >
                  <TextInput
                    id="tunnel-origin-port"
                    value={activeDrawer.originPort}
                    mono
                    readOnly={activeDrawer.managed}
                    inputMode="numeric"
                    placeholder="8880"
                    onChange={(value) =>
                      setDrawer((prev) => (prev ? { ...prev, originPort: value } : prev))
                    }
                  />
                </Field>
                {effectiveSource(activeDrawer) === 'manual' && !activeDrawer.managed ? (
                  <Field
                    id="tunnel-token"
                    label={zh.tunnels.tokenLabel}
                    help={activeDrawer.mode === 'create' ? zh.tunnels.tokenHint : zh.tunnels.tokenKeepHint}
                    required={activeDrawer.mode === 'create'}
                  >
                    <TextInput
                      id="tunnel-token"
                      value={activeDrawer.token}
                      mono
                      type="password"
                      autoComplete="off"
                      placeholder={activeDrawer.mode === 'edit' ? zh.tunnels.tokenPlaceholder : undefined}
                      onChange={(value) => setDrawer((prev) => (prev ? { ...prev, token: value } : prev))}
                    />
                  </Field>
                ) : null}
                {activeDrawer.managed ? <span className="ui-muted">{zh.tunnels.managedEditHint}</span> : null}
              </>
            )}
            {activeDrawer.error ? <InlineError message={activeDrawer.error} /> : null}
          </Stack>
        </Drawer>
      ) : null}

      {deleteTarget ? (
        <ConfirmAction
          open
          action={action('tunnel.delete')}
          title={fmt(zh.tunnels.deleteTitle, { name: deleteTarget.name })}
          body={zh.tunnels.deleteBody}
          confirmLabel={zh.tunnels.deleteConfirm}
          onCancel={() => setDeleteTarget(null)}
          onConfirm={() => remove(deleteTarget)}
        >
          {deleteTarget.managed ? (
            <Checkbox
              checked={deleteCleanup}
              onChange={setDeleteCleanup}
              label={zh.tunnels.cleanupLabel}
              description={zh.tunnels.cleanupHint}
            />
          ) : null}
        </ConfirmAction>
      ) : null}
    </Stack>
  );
}
