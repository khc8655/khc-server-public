import { useEffect, useRef, useState } from 'react';
import { useQuery, useQueryClient } from '@tanstack/react-query';
import type {
  Certificate,
  CfDnsAccount,
  CfDnsRecordCreateForZoneRequest,
  CfDnsRecordUpdateRequest,
  CfDnsZoneRecord,
  CfDnsZoneRef,
  Node,
} from '@khc/contracts';
import {
  checkCfDnsResolve,
  createCfDnsAccount,
  createCfDnsRecord,
  deleteCfDnsAccount,
  deleteCfDnsRecord,
  fetchCfDnsAccounts,
  fetchCfDnsRecords,
  refreshCfDnsAccount,
  updateCfDnsAccount,
  updateCfDnsRecord,
} from '../../data/cfDns';
import { certCoversDomain, fetchCertificates, findCoveringCert, issueCfDnsCertificate } from '../../data/certs';
import { fetchHubs } from '../../data/hubs';
import { tunnelsQueryOptions } from '../../data/tunnels';
import { Tunnels } from './Tunnels';
import { ApiError } from '../../data/client';
import { nodeByDomain } from '../../data/endpoint';
import { action, actionLabel, type ActionRef } from '../../registry/actions';
import { ConfirmAction } from '../../patterns';
import {
  Badge,
  Banner,
  Button,
  Card,
  Checkbox,
  Drawer,
  EmptyState,
  Field,
  HelpTip,
  InlineError,
  Row,
  Segmented,
  Select,
  Stack,
  Table,
  Tag,
  TextInput,
  useToast,
  type ColumnDef,
} from '../../ui';
import { zh, fmt } from '../../i18n/zh';
import { toErrorText } from '../../i18n/errors';
import { formatClock, formatDate } from '../../i18n/format';

type DrawerState = {
  mode: 'create' | 'edit';
  account: CfDnsAccount | null;
  name: string;
  token: string;
  enabled: boolean;
  zones: CfDnsZoneRef[];
  selectedZoneIds: string[];
  busy: boolean;
  error: string | null;
};

const errorText = toErrorText;

/** 解析记录读取失败的统一文案（权限/鉴权/网络分别提示）。 */
function recordsError(error: unknown): string {
  if (error instanceof ApiError) {
    if (error.code === 'cf_dns_permission') return zh.hubs.cfDnsReadFailedPermission;
    if (error.code === 'cf_dns_auth') return zh.hubs.cfDnsReadFailedAuth;
    if (error.code === 'cf_dns_network') return zh.hubs.cfDnsReadFailedNetwork;
  }
  return fmt(zh.hubs.cfDnsReadFailedOther, {
    error: toErrorText(error, zh.cfDns.recordsFailedHint),
  });
}

interface RecordFormState {
  mode: 'create' | 'edit';
  /** 编辑时为原记录 id；新建为 null */
  recordId: string | null;
  type: 'A' | 'AAAA' | 'CNAME';
  name: string;
  content: string;
  proxied: boolean;
  ttl: string;
  issueCert: boolean;
  certScope: 'wildcard' | 'exact';
  busy: boolean;
  error: string | null;
}

/** 单条记录的解析检测状态（点一次查一次，不轮询）。 */
type ResolveCheckState =
  | { status: 'checking' }
  | { status: 'done'; resolved: boolean; answers: string[]; dnsStatus: number; checkedAt: number }
  | { status: 'error'; message: string };

function normalizeDnsValue(value: string): string {
  return value.trim().toLowerCase().replace(/\.$/, '');
}

/** 新建时允许只填子域标签（自动补当前 Zone），也允许填完整记录名。 */
function resolveRecordName(input: string, zoneName: string): string | null {
  const name = input.trim().replace(/\.+$/, '');
  if (!name) return null;
  if (name === '@' || name === zoneName) return zoneName;
  if (name.endsWith(`.${zoneName}`)) return name;
  if (!name.includes('.')) return `${name}.${zoneName}`;
  return null;
}

/**
 * 单个已勾选 Zone 下的解析记录（展开时才请求，避免打开抽屉就 N 个请求）。
 * 行内新增/编辑/行内二次确认删除单条 A/AAAA/CNAME，不关抽屉且只刷新当前 Zone。
 */
function ZoneRecords({
  zone,
  accountId,
  nodes,
  certs,
}: {
  zone: CfDnsZoneRef;
  accountId: string;
  nodes: Node[];
  certs: Certificate[];
}) {
  const queryClient = useQueryClient();
  const toast = useToast();
  const [form, setForm] = useState<RecordFormState | null>(null);
  const [confirmDeleteId, setConfirmDeleteId] = useState<string | null>(null);
  const [deleteBusy, setDeleteBusy] = useState(false);
  const [deleteError, setDeleteError] = useState<string | null>(null);
  const [certBanner, setCertBanner] = useState<{ domain: string; error: string } | null>(null);
  const [certRetryBusy, setCertRetryBusy] = useState(false);
  const [issuingRecordId, setIssuingRecordId] = useState<string | null>(null);
  /** 解析检测结果：按记录 id 存，点一次查一次，不自动轮询。 */
  const [checks, setChecks] = useState<Record<string, ResolveCheckState>>({});
  const query = useQuery({
    queryKey: ['cfDns', 'records', zone.id],
    queryFn: () => fetchCfDnsRecords(zone.id),
    retry: false,
  });

  const runCheck = async (record: CfDnsZoneRecord) => {
    setChecks((prev) => ({ ...prev, [record.id]: { status: 'checking' } }));
    try {
      const result = await checkCfDnsResolve({ name: record.name, type: record.type });
      const rawTs = typeof result.checkedAt === 'number' && result.checkedAt > 1000 ? result.checkedAt : Math.floor(Date.now() / 1000);
      const checkedAt = rawTs > 1e12 ? Math.floor(rawTs / 1000) : rawTs;
      setChecks((prev) => ({
        ...prev,
        [record.id]: {
          status: 'done',
          resolved: result.resolved,
          answers: result.answers,
          dnsStatus: result.status,
          checkedAt,
        },
      }));
    } catch (error) {
      setChecks((prev) => ({
        ...prev,
        [record.id]: {
          status: 'error',
          message: toErrorText(error, zh.cfDns.resolveFailed),
        },
      }));
    }
  };

  const confirmDeleteRecord = async (record: CfDnsZoneRecord) => {
    setDeleteBusy(true);
    setDeleteError(null);
    try {
      await deleteCfDnsRecord(zone.id, record.id);
      await queryClient.invalidateQueries({ queryKey: ['cfDns', 'records', zone.id] });
      setConfirmDeleteId(null);
      toast.show({ message: zh.cfDns.recordDeletedToast });
    } catch (error) {
      setDeleteError(errorText(error, zh.cfDns.recordDeleteError));
    } finally {
      setDeleteBusy(false);
    }
  };

  const openCreate = () => {
    setCertBanner(null);
    setForm({
      mode: 'create',
      recordId: null,
      type: 'A',
      name: '',
      content: '',
      proxied: false,
      ttl: '',
      issueCert: true,
      certScope: 'wildcard',
      busy: false,
      error: null,
    });
  };

  const openEdit = (record: CfDnsZoneRecord) => {
    setForm({
      mode: 'edit',
      recordId: record.id,
      type: record.type,
      name: record.name,
      content: record.content,
      proxied: record.proxied,
      ttl: '',
      issueCert: false,
      certScope: 'wildcard',
      busy: false,
      error: null,
    });
  };

  const runCertIssue = async (domain: string): Promise<boolean> => {
    try {
      await issueCfDnsCertificate({
        name: domain,
        accountId,
        domains: [domain],
        ca: 'letsencrypt',
      });
      await queryClient.invalidateQueries({ queryKey: ['certs'] });
      setCertBanner(null);
      toast.show({ message: fmt(zh.cfDns.recordCertIssuedToast, { domain }) });
      return true;
    } catch (certErr) {
      setCertBanner({
        domain,
        error: errorText(certErr, zh.certs.actionFailed),
      });
      return false;
    }
  };

  const retryCertIssue = async () => {
    if (!certBanner) return;
    setCertRetryBusy(true);
    try {
      await runCertIssue(certBanner.domain);
    } finally {
      setCertRetryBusy(false);
    }
  };

  const issueForRecord = async (record: CfDnsZoneRecord) => {
    setIssuingRecordId(record.id);
    try {
      const wildcardTarget = `*.${zone.name}`;
      const certDomain = certCoversDomain([wildcardTarget], record.name)
        ? wildcardTarget
        : record.name;
      await runCertIssue(certDomain);
    } finally {
      setIssuingRecordId(null);
    }
  };

  const saveRecord = async () => {
    if (!form) return;
    const name = form.mode === 'create' ? resolveRecordName(form.name, zone.name) : form.name.trim();
    if (!name) {
      setForm((prev) =>
        prev
          ? {
              ...prev,
              error:
                prev.mode === 'create'
                  ? fmt(zh.cfDns.recordNameZoneInvalid, { zone: zone.name })
                  : zh.cfDns.recordNameInvalid,
            }
          : prev,
      );
      return;
    }
    if (!form.content.trim()) {
      setForm((prev) => (prev ? { ...prev, error: zh.cfDns.recordContentInvalid } : prev));
      return;
    }
    let ttl: number | undefined;
    if (form.ttl.trim()) {
      const parsed = Number(form.ttl.trim());
      if (!Number.isInteger(parsed) || parsed < 1 || parsed > 86400) {
        setForm((prev) => (prev ? { ...prev, error: zh.cfDns.recordTtlInvalid } : prev));
        return;
      }
      ttl = parsed;
    }
    setForm((prev) => (prev ? { ...prev, busy: true, error: null } : prev));
    try {
      if (form.mode === 'create') {
        const payload: CfDnsRecordCreateForZoneRequest = {
          type: form.type,
          name,
          content: form.content.trim(),
          proxied: form.proxied,
          ...(ttl === undefined ? {} : { ttl }),
        };
        await createCfDnsRecord(zone.id, payload);
        toast.show({ message: zh.cfDns.recordCreatedToast });
        await queryClient.invalidateQueries({ queryKey: ['cfDns', 'records', zone.id] });
        const covering = form.type !== 'CNAME' ? findCoveringCert(certs, name) : null;
        if (form.type !== 'CNAME' && form.issueCert && !covering) {
          const wildcardTarget = `*.${zone.name}`;
          const canWildcard = certCoversDomain([wildcardTarget], name);
          const certDomain = form.certScope === 'wildcard' && canWildcard ? wildcardTarget : name;
          await runCertIssue(certDomain);
        }
        setForm(null);
        return;
      }
      const patch: CfDnsRecordUpdateRequest = {
        type: form.type,
        name,
        content: form.content.trim(),
        proxied: form.proxied,
        ...(ttl === undefined ? {} : { ttl }),
      };
      await updateCfDnsRecord(zone.id, form.recordId!, patch);
      toast.show({ message: zh.cfDns.recordUpdatedToast });
      await queryClient.invalidateQueries({ queryKey: ['cfDns', 'records', zone.id] });
      setForm(null);
    } catch (error) {
      setForm((prev) =>
        prev
          ? {
              ...prev,
              busy: false,
              error:
                error instanceof Error && error.message
                  ? error.message
                  : form.mode === 'create'
                    ? zh.cfDns.recordCreateError
                    : zh.cfDns.recordSaveError,
            }
          : prev,
      );
    }
  };

  const formPanel = (prefix: string) => {
    if (!form) return null;
    const isAddressCreate = form.mode === 'create' && form.type !== 'CNAME';
    const resolvedPreview = isAddressCreate ? resolveRecordName(form.name, zone.name) : null;
    const wildcardTarget = `*.${zone.name}`;
    const wildcardCovers = !resolvedPreview || certCoversDomain([wildcardTarget], resolvedPreview);
    const coveringCert = isAddressCreate
      ? findCoveringCert(certs, resolvedPreview ?? wildcardTarget)
      : null;
    const effectiveScope = wildcardCovers ? form.certScope : 'exact';
    return (
      <div className="ui-record-panel">
        <Stack gap={3}>
          <Field id={`record-type-${prefix}`} label={zh.cfDns.recordTypeLabel}>
            <Select
              id={`record-type-${prefix}`}
              value={form.type}
              options={[
                { value: 'A', label: 'A' },
                { value: 'AAAA', label: 'AAAA' },
                { value: 'CNAME', label: 'CNAME' },
              ]}
              onChange={(value) =>
                setForm((prev) =>
                  prev ? { ...prev, type: value as RecordFormState['type'] } : prev,
                )
              }
            />
          </Field>
          <Field
            id={`record-name-${prefix}`}
            label={zh.cfDns.recordNameLabel}
            required
            help={
              form.mode === 'create'
                ? fmt(zh.cfDns.recordNameHelp, { zone: zone.name })
                : undefined
            }
          >
            <TextInput
              id={`record-name-${prefix}`}
              value={form.name}
              mono
              placeholder={form.mode === 'create' ? `app.${zone.name}` : undefined}
              onChange={(value) => setForm((prev) => (prev ? { ...prev, name: value } : prev))}
            />
          </Field>
          <Field
            id={`record-content-${prefix}`}
            label={zh.cfDns.recordContentLabel}
            required
          >
            <TextInput
              id={`record-content-${prefix}`}
              value={form.content}
              mono
              onChange={(value) => setForm((prev) => (prev ? { ...prev, content: value } : prev))}
            />
          </Field>
          <Checkbox
            checked={form.proxied}
            onChange={(checked) =>
              setForm((prev) => (prev ? { ...prev, proxied: checked } : prev))
            }
            label={zh.cfDns.recordProxiedLabel}
          />
          <Field
            id={`record-ttl-${prefix}`}
            label={zh.cfDns.recordTtlLabel}
            optional
            help={
              form.mode === 'create' ? zh.cfDns.recordTtlCreateHelp : zh.cfDns.recordTtlHelp
            }
          >
            <TextInput
              id={`record-ttl-${prefix}`}
              value={form.ttl}
              mono
              inputMode="numeric"
              placeholder="自动"
              onChange={(value) => setForm((prev) => (prev ? { ...prev, ttl: value } : prev))}
            />
          </Field>
          {isAddressCreate ? (
            coveringCert ? (
              <Banner
                tone="info"
                title={fmt(zh.cfDns.recordCertCovered, {
                  domain: coveringCert.domains[0] ?? coveringCert.name,
                })}
              />
            ) : (
              <Stack gap={2}>
                <Checkbox
                  checked={form.issueCert}
                  onChange={(checked) =>
                    setForm((prev) => (prev ? { ...prev, issueCert: checked } : prev))
                  }
                  label={zh.cfDns.recordIssueCertLabel}
                />
                {form.issueCert ? (
                  <Field
                    id={`record-cert-scope-${prefix}`}
                    label={zh.cfDns.recordCertScopeLabel}
                    help={zh.cfDns.recordIssueCertHelp}
                  >
                    <Select
                      id={`record-cert-scope-${prefix}`}
                      value={effectiveScope}
                      options={[
                        ...(wildcardCovers
                          ? [
                              {
                                value: 'wildcard',
                                label: fmt(zh.cfDns.recordCertScopeWildcard, { zone: zone.name }),
                              },
                            ]
                          : []),
                        {
                          value: 'exact',
                          label: fmt(zh.cfDns.recordCertScopeExact, {
                            name: resolvedPreview ?? zone.name,
                          }),
                        },
                      ]}
                      onChange={(value) =>
                        setForm((prev) =>
                          prev
                            ? { ...prev, certScope: value === 'exact' ? 'exact' : 'wildcard' }
                            : prev,
                        )
                      }
                    />
                  </Field>
                ) : null}
              </Stack>
            )
          ) : null}
          {form.error ? <InlineError message={form.error} /> : null}
          <Row gap={2}>
            <Button label={zh.common.cancel} size="sm" onClick={() => setForm(null)} />
            <Button
              label={form.mode === 'create' ? zh.cfDns.recordAddButton : zh.cfDns.recordSaveButton}
              variant="primary"
              size="sm"
              loading={form.busy}
              onClick={() => void saveRecord()}
            />
          </Row>
        </Stack>
      </div>
    );
  };

  if (query.isLoading) {
    return <span className="ui-muted">{zh.cfDns.recordsLoading}</span>;
  }

  if (query.error) {
    return (
      <Banner
        tone="danger"
        title={zh.cfDns.recordsFailedTitle}
        description={recordsError(query.error)}
        action={
          <Button label={zh.common.retry} size="sm" onClick={() => void query.refetch()} />
        }
      />
    );
  }

  const records: CfDnsZoneRecord[] = query.data?.records ?? [];

  return (
    <Stack gap={1}>
      <Row justify="between" gap={2}>
        <span className="ui-muted">{fmt(zh.cfDns.recordsCount, { count: records.length })}</span>
        <Button
          label={zh.cfDns.recordAdd}
          variant="ghost"
          size="sm"
          icon="plus"
          disabled={form?.mode === 'create'}
          onClick={openCreate}
        />
      </Row>
      {certBanner ? (
        <Banner
          tone="warn"
          title={fmt(zh.cfDns.recordCertIssueFailed, { error: certBanner.error })}
          action={
            <Button
              label={zh.cfDns.recordCertRetryBtn}
              size="sm"
              loading={certRetryBusy}
              onClick={() => void retryCertIssue()}
            />
          }
        />
      ) : null}
      {form?.mode === 'create' ? formPanel('new') : null}
      {records.length === 0 ? (
        <span className="ui-muted">{zh.cfDns.recordsEmpty}</span>
      ) : (
        <div className="ui-record-list">
          {records.map((record) => {
            const bound = nodeByDomain(nodes, record.name);
            const isAddressRecord = record.type === 'A' || record.type === 'AAAA';
            const coveringCert = isAddressRecord ? findCoveringCert(certs, record.name) : null;
            const editing = form?.mode === 'edit' && form.recordId === record.id;
            const check = checks[record.id];
            return (
              <div className="ui-record" key={record.id}>
                <Row justify="between" gap={2}>
                  <div className="ui-record-head">
                    <span className="ui-record-name" title={record.name}>
                      {record.name}
                    </span>
                    <Tag label={record.type} />
                    <Tag label={record.proxied ? zh.cfDns.recordProxied : zh.cfDns.recordUnproxied} />
                  </div>
                  <Row gap={1}>
                    {isAddressRecord && !coveringCert ? (
                      <Button
                        label={zh.cfDns.recordCertIssueBtn}
                        variant="ghost"
                        size="sm"
                        loading={issuingRecordId === record.id}
                        disabled={editing || issuingRecordId !== null}
                        onClick={() => void issueForRecord(record)}
                      />
                    ) : null}
                    <Button
                      label={zh.cfDns.resolveCheck}
                      variant="ghost"
                      size="sm"
                      loading={checks[record.id]?.status === 'checking'}
                      disabled={editing}
                      onClick={() => void runCheck(record)}
                    />
                    <Button
                      label={zh.cfDns.recordEdit}
                      variant="ghost"
                      size="sm"
                      disabled={editing}
                      onClick={() => openEdit(record)}
                    />
                    <Button
                      label={zh.cfDns.recordDelete}
                      variant="ghost"
                      size="sm"
                      disabled={editing || deleteBusy}
                      onClick={() => {
                        setForm(null);
                        setConfirmDeleteId(record.id);
                        setDeleteError(null);
                      }}
                    />
                  </Row>
                </Row>
                <div className="ui-record-content" title={record.content}>
                  {record.content}
                </div>
                {bound || record.managed || isAddressRecord ? (
                  <div className="ui-record-tags">
                    {bound ? <Tag label={fmt(zh.cfDns.recordBound, { name: bound.name })} /> : null}
                    {record.managed ? <Tag label={zh.cfDns.recordManaged} /> : null}
                    {isAddressRecord ? (
                      coveringCert ? (
                        <Badge
                          tone="ok"
                          label={fmt(zh.cfDns.recordCertOk, {
                            domain: coveringCert.domains[0] ?? coveringCert.name,
                          })}
                        />
                      ) : (
                        <Badge tone="warn" label={zh.cfDns.recordCertMissing} />
                      )
                    ) : null}
                  </div>
                ) : null}
                {check?.status === 'done' ? (
                  <Stack gap={1}>
                    <div className="ui-record-tags">
                      {!check.resolved || check.answers.length === 0 ? (
                        <Badge tone="danger" label="尚未解析生效（NXDOMAIN）" />
                      ) : record.proxied && (record.type === 'A' || record.type === 'AAAA') ? (
                        <Badge
                          tone="ok"
                          label={`解析已生效（CF 代理：${check.answers.join('、')}）`}
                        />
                      ) : check.answers.some(
                          (ans) => normalizeDnsValue(ans) === normalizeDnsValue(record.content),
                        ) ? (
                        <Badge tone="ok" label="解析已生效 · 与记录一致" />
                      ) : (
                        <Badge
                          tone="warn"
                          label={`已解析（与记录值不同：${check.answers.join('、')}）`}
                        />
                      )}
                    </div>
                    <span className="ui-text-caption">
                      检测时间 {formatClock(check.checkedAt)} · 基于公共 DoH 递归解析，修改后可能有短暂缓存
                    </span>
                  </Stack>
                ) : check?.status === 'error' ? (
                  <div className="ui-record-tags">
                    <Badge tone="danger" label={`${zh.cfDns.resolveFailed}：${check.message}`} />
                  </div>
                ) : null}
                {confirmDeleteId === record.id ? (
                  <div className="ui-record-panel">
                    <Stack gap={2}>
                      <span className="ui-text-caption">
                        {fmt(zh.cfDns.recordDeleteTitle, { name: record.name })}（{zh.cfDns.recordDeleteBody}）
                      </span>
                      {deleteError ? <InlineError message={deleteError} /> : null}
                      <Row gap={2}>
                        <Button
                          label={zh.common.cancel}
                          size="sm"
                          disabled={deleteBusy}
                          onClick={() => {
                            setConfirmDeleteId(null);
                            setDeleteError(null);
                          }}
                        />
                        <Button
                          label={zh.cfDns.recordDeleteConfirm}
                          variant="danger"
                          size="sm"
                          loading={deleteBusy}
                          onClick={() => void confirmDeleteRecord(record)}
                        />
                      </Row>
                    </Stack>
                  </div>
                ) : null}
                {editing ? formPanel(record.id) : null}
              </div>
            );
          })}
        </div>
      )}
    </Stack>
  );
}

/** 域名表中的解析记录数单元格：按需拉取，未就绪时显示「—」，不假装 0。 */
function DomainRecordsCell({ zoneId }: { zoneId: string }) {
  const recordsQuery = useQuery({
    queryKey: ['cfDns', 'records', zoneId],
    queryFn: () => fetchCfDnsRecords(zoneId),
    retry: false,
  });
  if (recordsQuery.isLoading) return <span className="ui-muted">加载中…</span>;
  if (!recordsQuery.data) return <span className="ui-muted">—</span>;
  return (
    <span className="num">
      {fmt(zh.cfDns.recordsCount, { count: recordsQuery.data.records.length })}
    </span>
  );
}

interface DomainTableRow {
  account: CfDnsAccount;
  zone: CfDnsZoneRef;
  certSummary: string;
  boundNodesText: string;
}

function buildDomainRow(
  account: CfDnsAccount,
  zone: CfDnsZoneRef,
  nodes: Node[],
  certs: Certificate[],
): DomainTableRow {
  const zoneName = zone.name.toLowerCase();
  const matches = (domain: string) => {
    const value = domain.toLowerCase();
    return value === zoneName || value.endsWith(`.${zoneName}`);
  };
  const boundNodes = nodes.filter((node) => node.domain && matches(node.domain));
  const cert = certs.find((item) => item.domains.some(matches));
  const certValidUntil = cert?.notAfter ? formatDate(cert.notAfter) : null;
  const hasAutoNodeCert = boundNodes.some((node) => node.accessMode === 'domain');
  const certSummary = cert
    ? certValidUntil
      ? fmt(zh.cfDns.domainCertUntil, { date: certValidUntil })
      : zh.cfDns.domainCertPresent
    : hasAutoNodeCert
      ? '节点 Caddy 自动签发'
      : '无全局证书';
  return {
    account,
    zone,
    certSummary,
    boundNodesText: boundNodes.length > 0 ? boundNodes.map((node) => node.name).join('、') : '—',
  };
}

/** 账户卡片（账号 Tab）：只管 DNS API Token 凭据与服务商信息，不混放域名记录。 */
function AccountCard({
  account,
  onEdit,
  onDelete,
}: {
  account: CfDnsAccount;
  onEdit: () => void;
  onDelete: () => void;
}) {
  const enabledCount = account.zones.filter((zone) =>
    account.enabledZoneIds.includes(zone.id),
  ).length;
  return (
    <Card>
      <Row justify="between" gap={2} wrap>
        <div className="ui-record-head">
          <span className="ui-record-name">{account.name}</span>
          <Tag label={zh.cfDns.providerCloudflare} />
          {account.accountName ? <Tag label={account.accountName} /> : null}
          <Tag label={account.hasToken ? zh.cfDns.tokenOk : zh.cfDns.tokenMissing} />
          <Tag label={fmt(zh.cfDns.enabledZonesCount, { count: enabledCount })} />
          {account.tunnelCapable ? <Tag label={zh.cfDns.tunnelCapableTag} /> : null}
          {account.enabled ? null : <Tag label={zh.cfDns.statusDisabled} />}
          <HelpTip label={zh.cfDns.noticeTitle} content={zh.cfDns.notice} />
        </div>
        <Row gap={1} wrap>
          <Button
            label={actionLabel(action('cfDns.account.update'))}
            variant="ghost"
            size="sm"
            onClick={onEdit}
          />
          <Button
            label={actionLabel(action('cfDns.account.delete'))}
            variant="ghost"
            size="sm"
            onClick={onDelete}
          />
        </Row>
      </Row>
    </Card>
  );
}

export type CloudflareView = 'domain' | 'tunnels';

/** 账号选择项：手工隧道（或所属账号已删除的隧道）归到这里。 */
const UNLINKED = '__unlinked__';

/**
 * 设置 → Cloudflare：账号是第一层对象，域名与隧道都归在所选账号下面。
 * 详情与编辑仍走右侧抽屉，不新增导航层级。
 */
export function CloudflarePanel({
  view,
  onViewChange,
  accountCreateSignal = 0,
  tunnelCreateSignal = 0,
}: {
  view: CloudflareView;
  onViewChange: (view: CloudflareView) => void;
  accountCreateSignal?: number;
  tunnelCreateSignal?: number;
}) {
  const queryClient = useQueryClient();
  const toast = useToast();
  // 动作失败的就地错误（DS-05）
  const [actionError, setActionError] = useState<string | null>(null);
  const accountsQuery = useQuery({ queryKey: ['cfDns', 'accounts'], queryFn: fetchCfDnsAccounts });
  const certsQuery = useQuery({ queryKey: ['certs'], queryFn: fetchCertificates, retry: false });
  const [drawer, setDrawer] = useState<DrawerState | null>(null);
  const [showToken, setShowToken] = useState(false);
  /** 记录抽屉：某个账户下的某个域名。 */
  const [domainTarget, setDomainTarget] = useState<{
    account: CfDnsAccount;
    zone: CfDnsZoneRef;
  } | null>(null);
  const [deleteTarget, setDeleteTarget] = useState<CfDnsAccount | null>(null);
  const accounts = accountsQuery.data ?? [];
  const certs = certsQuery.data ?? [];
  const nodesQuery = useQuery({
    queryKey: ['hubs'],
    queryFn: fetchHubs,
    retry: false,
    // 域名行要显示「绑定节点」，账户卡一出现就需要节点列表。
    enabled: accounts.length > 0 || Boolean(drawer),
  });
  const nodes = nodesQuery.data ?? [];
  const tunnelsQuery = useQuery(tunnelsQueryOptions());
  const [selectedId, setSelectedId] = useState<string | null>(null);
  const accountIds = accounts.map((account) => account.id);
  const hasUnlinked =
    accounts.length > 0 &&
    (tunnelsQuery.data ?? []).some(
      (tunnel) => !tunnel.credentialId || !accountIds.includes(tunnel.credentialId),
    );
  const unlinkedSelected = hasUnlinked && selectedId === UNLINKED;
  const selected = unlinkedSelected
    ? null
    : (accounts.find((account) => account.id === selectedId) ?? accounts[0] ?? null);

  const openCreate = () => {
    setShowToken(false);
    setDrawer({
      mode: 'create',
      account: null,
      name: '',
      token: '',
      enabled: true,
      zones: [],
      selectedZoneIds: [],
      busy: false,
      error: null,
    });
  };

  // 只响应页头按钮的新点击；切到别的分区再回来不应自动弹抽屉。
  const lastCreateSignal = useRef(accountCreateSignal);
  useEffect(() => {
    if (accountCreateSignal !== lastCreateSignal.current) {
      lastCreateSignal.current = accountCreateSignal;
      openCreate();
    }
  }, [accountCreateSignal]);

  const openEdit = (account: CfDnsAccount) => {
    setShowToken(false);
    setDrawer({
      mode: 'edit',
      account,
      name: account.name,
      token: '',
      enabled: account.enabled,
      zones: account.zones,
      selectedZoneIds: account.enabledZoneIds,
      busy: false,
      error: null,
    });
  };

  const invalidate = async () => {
    await queryClient.invalidateQueries({ queryKey: ['cfDns'] });
  };

  const submit = async () => {
    if (!drawer) return;
    if (!drawer.name.trim()) {
      setDrawer((prev) => (prev ? { ...prev, error: zh.cfDns.nameRequired } : prev));
      return;
    }
    setDrawer((prev) => (prev ? { ...prev, busy: true, error: null } : prev));
    try {
      if (drawer.mode === 'create') {
        if (!drawer.token.trim()) {
          setDrawer((prev) => (prev ? { ...prev, busy: false, error: zh.cfDns.tokenRequired } : prev));
          return;
        }
        const result = await createCfDnsAccount({ name: drawer.name.trim(), token: drawer.token.trim() });
        await invalidate();
        setSelectedId(result.account.id);
        toast.show({ message: zh.cfDns.createdToast });
        // 仅含 <=1 个 Zone 时直接关闭抽屉；存在多个 Zone 时进入第二步供取消勾选
        if (result.zones.length <= 1) {
          setDrawer(null);
          return;
        }
        setDrawer({
          mode: 'edit',
          account: result.account,
          name: result.account.name,
          token: '',
          enabled: result.account.enabled,
          zones: result.zones,
          selectedZoneIds: result.account.enabledZoneIds,
          busy: false,
          error: null,
        });
        return;
      }
      await updateCfDnsAccount(drawer.account!.id, {
        name: drawer.name.trim(),
        enabled: drawer.enabled,
        enabledZoneIds: drawer.selectedZoneIds,
      });
      await invalidate();
      toast.show({ message: zh.common.saved });
      setDrawer(null);
    } catch (error) {
      setDrawer((prev) =>
        prev ? { ...prev, busy: false, error: errorText(error, zh.cfDns.loadError) } : prev,
      );
    }
  };

  const refresh = async () => {
    if (!drawer?.account) return;
    setDrawer((prev) => (prev ? { ...prev, busy: true, error: null } : prev));
    try {
      const result = await refreshCfDnsAccount(drawer.account.id);
      setDrawer((prev) =>
        prev
          ? {
              ...prev,
              busy: false,
              zones: result.zones,
              selectedZoneIds: result.account.enabledZoneIds,
            }
          : prev,
      );
      await invalidate();
      // 刷新 Zone 时只联动「当前展开」的解析记录（未展开/已关闭的不请求）。
      const activeRecords = queryClient.getQueryCache().findAll({
        queryKey: ['cfDns', 'records'],
        type: 'active',
      });
      if (activeRecords.length > 0) {
        await Promise.all(activeRecords.map((query) => query.fetch().catch(() => undefined)));
      }
      const recordTotal = activeRecords.reduce((sum, query) => {
        const data = query.state.data as { records?: CfDnsZoneRecord[] } | undefined;
        return sum + (data?.records?.length ?? 0);
      }, 0);
      const failed = activeRecords.filter((query) => query.state.status === 'error').length;
      if (failed > 0) {
        // 部分解析记录刷新失败：错误留在抽屉内（DS-05：Toast 只用于成功）
        setDrawer((prev) => (prev ? { ...prev, error: fmt(zh.cfDns.refreshRecordsFailed, { count: failed }) } : prev));
      } else {
        toast.show({
          message:
            recordTotal > 0
              ? fmt(zh.cfDns.refreshWithRecords, { count: recordTotal })
              : fmt(zh.cfDns.refreshZonesOnly, { count: result.zones.length }),
        });
      }
    } catch (error) {
      setDrawer((prev) =>
        prev ? { ...prev, busy: false, error: errorText(error, zh.cfDns.loadError) } : prev,
      );
    }
  };

  const remove = async (account: CfDnsAccount) => {
    await deleteCfDnsAccount(account.id);
    await invalidate();
    toast.show({ message: zh.cfDns.deletedToast });
    setDeleteTarget(null);
  };

  /** 从面板移除一个域名：只取消勾选，不动 Cloudflare 上的记录。 */
  const removeDomain = async (account: CfDnsAccount, zone: CfDnsZoneRef) => {
    setActionError(null);
    try {
      await updateCfDnsAccount(account.id, {
        enabledZoneIds: account.enabledZoneIds.filter((id) => id !== zone.id),
      });
      await invalidate();
      toast.show({ message: fmt(zh.cfDns.domainRemovedToast, { name: zone.name }) });
    } catch (error) {
      setActionError(errorText(error, zh.cfDns.domainRemoveError));
    }
  };

  const domainRows: DomainTableRow[] = selected
    ? selected.zones
        .filter((zone) => selected.enabledZoneIds.includes(zone.id))
        .map((zone) => buildDomainRow(selected, zone, nodes, certs))
    : [];

  const domainColumns: ColumnDef<DomainTableRow>[] = [
    {
      key: 'domain',
      type: 'name',
      header: zh.cfDns.colDomain,
      width: '22%',
      value: (row) => row.zone.name,
    },
    {
      key: 'records',
      type: 'text',
      header: zh.cfDns.colRecords,
      width: '14%',
      priority: 'low',
      render: (row) => <DomainRecordsCell zoneId={row.zone.id} />,
    },
    {
      key: 'cert',
      type: 'text',
      header: zh.cfDns.colCert,
      value: (row) => row.certSummary,
    },
    {
      key: 'nodes',
      type: 'text',
      header: zh.cfDns.colBoundNodes,
      width: '20%',
      priority: 'low',
      value: (row) => row.boundNodesText,
    },
    {
      key: 'actions',
      type: 'actions',
      header: '',
      width: '184px',
      render: (row) => (
        <span className="ui-cell-actions" onClick={(event) => event.stopPropagation()}>
          <Row gap={1}>
            <Button
              label={zh.cfDns.domainManage}
              variant="ghost"
              size="sm"
              onClick={() => setDomainTarget({ account: row.account, zone: row.zone })}
            />
            <Button
              label={zh.cfDns.domainRemove}
              variant="ghost"
              size="sm"
              onClick={() => void removeDomain(row.account, row.zone)}
            />
          </Row>
        </span>
      ),
    },
  ];

  const viewSwitch = (
    <Row gap={2} align="center">
      <Segmented
        value={view}
        ariaLabel={zh.cfDns.viewLabel}
        options={[
          { value: 'domain', label: zh.cfDns.viewDomains },
          { value: 'tunnels', label: zh.cfDns.viewTunnels },
        ]}
        onChange={(value) => onViewChange(value === 'tunnels' ? 'tunnels' : 'domain')}
      />
      <HelpTip
        label={view === 'tunnels' ? zh.cfDns.tunnelsHelp : zh.cfDns.domainsHelp}
        content={view === 'tunnels' ? zh.tunnels.notice : zh.cfDns.domainTabSummary}
      />
    </Row>
  );

  const tunnelsTable = (accountId: string | null) => (
    <Tunnels
      key={accountId ?? UNLINKED}
      accountId={accountId}
      accountIds={accountIds}
      createSignal={tunnelCreateSignal}
      onCreated={(tunnel) => setSelectedId(tunnel.credentialId ?? UNLINKED)}
    />
  );

  const domainTable =
    domainRows.length === 0 ? (
      <EmptyState
        icon="globe"
        title={zh.cfDns.noDomainsEnabledTitle}
        description={zh.cfDns.noDomainsEnabledDesc}
        action={
          selected ? (
            <Button label={zh.cfDns.pickDomains} variant="primary" onClick={() => openEdit(selected)} />
          ) : undefined
        }
      />
    ) : (
      <Card padded={false}>
        <Table
          rows={domainRows}
          columns={domainColumns}
          rowKey={(row) => `${row.account.id}:${row.zone.id}`}
          objectLabel={zh.cfDns.colDomain}
          onRowOpen={(row) => setDomainTarget({ account: row.account, zone: row.zone })}
          empty={{
            icon: 'globe',
            title: zh.cfDns.noDomainsEnabledTitle,
            description: zh.cfDns.noDomainsEnabledDesc,
          }}
        />
      </Card>
    );

  const accountOptions = [
    ...accounts.map((account) => ({ value: account.id, label: account.name })),
    ...(hasUnlinked ? [{ value: UNLINKED, label: zh.cfDns.unlinked }] : []),
  ];

  return (
    <Stack gap={4}>
      {actionError ? <InlineError message={actionError} onDismiss={() => setActionError(null)} /> : null}

      {accountsQuery.error ? (
        <Banner
          tone="danger"
          title={zh.cfDns.loadError}
          description={toErrorText(accountsQuery.error, zh.errors.loadHint)}
          action={
            <Button label={zh.common.retry} size="sm" onClick={() => void accountsQuery.refetch()} />
          }
        />
      ) : null}

      {accountsQuery.isLoading ? (
        <span className="ui-muted">{zh.cfDns.loadingAccounts}</span>
      ) : accounts.length === 0 ? (
        <>
          {viewSwitch}
          {view === 'tunnels' ? (
            tunnelsTable(null)
          ) : (
            <EmptyState icon="globe" title={zh.cfDns.emptyTitle} description={zh.cfDns.emptyHint} />
          )}
        </>
      ) : (
        <>
          {accountOptions.length > 1 || view === 'tunnels' ? (
            <Row justify="between" gap={2} wrap>
              <Segmented
                value={unlinkedSelected ? UNLINKED : (selected?.id ?? '')}
                ariaLabel={zh.cfDns.accountSwitchLabel}
                options={accountOptions}
                onChange={(value) => {
                  setSelectedId(value);
                  if (value === UNLINKED) onViewChange('tunnels');
                }}
              />
              {view === 'tunnels' ? (
                <Button
                  label={actionLabel(action('cfDns.account.create'))}
                  variant="ghost"
                  size="sm"
                  onClick={openCreate}
                />
              ) : null}
            </Row>
          ) : null}

          {selected ? (
            <>
              <AccountCard
                account={selected}
                onEdit={() => openEdit(selected)}
                onDelete={() => setDeleteTarget(selected)}
              />
              {viewSwitch}
              {view === 'tunnels' ? tunnelsTable(selected.id) : domainTable}
            </>
          ) : (
            <>
              <span className="ui-muted">{zh.cfDns.unlinkedHint}</span>
              {tunnelsTable(null)}
            </>
          )}
        </>
      )}

      {drawer ? (
        <Drawer
          open
          title={drawer.mode === 'create' ? zh.cfDns.addTitle : zh.cfDns.editTitle}
          context={zh.cfDns.accountContext}
          dirty={drawer.mode === 'create' ? drawer.name.trim().length > 0 : false}
          onClose={() => setDrawer(null)}
          footer={
            <Row gap={2}>
              {drawer.mode === 'edit' && drawer.account && drawer.account.id !== 'legacy' ? (
                <Button
                  label={zh.cfDns.refresh}
                  size="sm"
                  loading={drawer.busy}
                  onClick={() => void refresh()}
                />
              ) : null}
              <Button label={zh.common.cancel} onClick={() => setDrawer(null)} />
              <Button
                label={drawer.mode === 'create' ? zh.cfDns.add : zh.common.save}
                variant="primary"
                loading={drawer.busy}
                disabled={
                  !drawer.name.trim() || (drawer.mode === 'create' && !drawer.token.trim())
                }
                disabledReason={
                  !drawer.name.trim()
                    ? zh.cfDns.nameRequired
                    : drawer.mode === 'create' && !drawer.token.trim()
                      ? zh.cfDns.tokenRequired
                      : undefined
                }
                onClick={() => void submit()}
              />
            </Row>
          }
        >
          <Stack gap={4}>
            <Field id="cf-account-provider" label={zh.cfDns.providerLabel} help={zh.cfDns.providerHint}>
              <div className="ui-readonly-field">{zh.cfDns.providerCloudflare}</div>
            </Field>

            <Field id="cf-account-name" label={zh.cfDns.nameLabel} help={zh.cfDns.nameHelp}>
              <TextInput
                id="cf-account-name"
                value={drawer.name}
                onChange={(value) => setDrawer((prev) => (prev ? { ...prev, name: value } : prev))}
              />
            </Field>

            {drawer.mode === 'create' ? (
              <Field id="cf-account-token" label={zh.cfDns.tokenLabel} help={zh.cfDns.tokenHint}>
                <Row gap={2} align="center">
                  <div style={{ flex: 1, minWidth: 0 }}>
                    <TextInput
                      id="cf-account-token"
                      value={drawer.token}
                      type={showToken ? 'text' : 'password'}
                      autoComplete="off"
                      mono
                      placeholder="cf-api-token…"
                      onChange={(value) => setDrawer((prev) => (prev ? { ...prev, token: value } : prev))}
                    />
                  </div>
                  <Button
                    label={showToken ? '隐藏' : '显示'}
                    variant="ghost"
                    size="sm"
                    onClick={() => setShowToken((prev) => !prev)}
                  />
                </Row>
              </Field>
            ) : (
              <Field id="cf-account-token" label={zh.cfDns.tokenLabel} help={zh.cfDns.tokenKeepHint}>
                <TextInput id="cf-account-token" value="" mono readOnly placeholder={zh.cfDns.tokenReadonly} onChange={() => {}} />
              </Field>
            )}

            <Checkbox
              checked={drawer.enabled}
              onChange={(checked) => setDrawer((prev) => (prev ? { ...prev, enabled: checked } : prev))}
              label={zh.cfDns.enableLabel}
              description={zh.cfDns.enableHint}
            />

            {drawer.mode === 'edit' || drawer.zones.length > 0 ? (
              <Field id="cf-account-zones" label={zh.cfDns.zoneListLabel} help={zh.cfDns.zoneListHelp}>
                {drawer.zones.length === 0 ? (
                  <span className="ui-muted">{zh.cfDns.zoneListEmpty}</span>
                ) : (
                  <Stack gap={2}>
                    {drawer.zones.map((zone) => {
                      const checked = drawer.selectedZoneIds.includes(zone.id);
                      return (
                        <Checkbox
                          key={zone.id}
                          checked={checked}
                          onChange={(next) =>
                            setDrawer((prev) =>
                              prev
                                ? {
                                    ...prev,
                                    selectedZoneIds: next
                                      ? [...prev.selectedZoneIds, zone.id]
                                      : prev.selectedZoneIds.filter((id) => id !== zone.id),
                                  }
                                : prev,
                            )
                          }
                          label={zone.name}
                        />
                      );
                    })}
                  </Stack>
                )}
              </Field>
            ) : null}

            {drawer.mode === 'create' ? (
              <span className="ui-muted">{zh.cfDns.createHint}</span>
            ) : null}
            {drawer.error ? <InlineError message={drawer.error} /> : null}
          </Stack>
        </Drawer>
      ) : null}

      {domainTarget ? (
        <Drawer
          open
          title={domainTarget.zone.name}
          context={`${zh.cfDns.context} · ${domainTarget.account.name}`}
          onClose={() => setDomainTarget(null)}
          footer={<Button label={zh.common.close} onClick={() => setDomainTarget(null)} />}
        >
          <ZoneRecords
            zone={domainTarget.zone}
            accountId={domainTarget.account.id}
            nodes={nodes}
            certs={certs}
          />
        </Drawer>
      ) : null}

      {deleteTarget ? (
        <ConfirmAction
          open
          action={action('cfDns.account.delete')}
          title={fmt(zh.cfDns.deleteTitle, { name: deleteTarget.name })}
          body={zh.cfDns.deleteBody}
          confirmLabel={zh.cfDns.deleteConfirm}
          onCancel={() => setDeleteTarget(null)}
          onConfirm={() => remove(deleteTarget)}
        />
      ) : null}
    </Stack>
  );
}
