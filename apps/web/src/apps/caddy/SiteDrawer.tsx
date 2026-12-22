/**
 * 站点抽屉（B4 抽取）：站点页与「对外服务」页共用同一表单与交互范式。
 * 只做展示与本地校验提示；保存/应用/删除由页面控制器注入。
 */
import { useContext, useEffect, useState, type ReactNode } from 'react';
import { QueryClientContext } from '@tanstack/react-query';
import type { Node, NodeStateResponse } from '@khc/contracts';
import { DEFAULT_REDIRECT_CODE, parseList, type CaddySite } from '../../data/sites';
import { pickPreferredCertId } from '../../data/certs';
import { hubStateQueryOptions } from '../../data/queries';
import { listOpenPortOptions, normalizeListeningProto } from '../../data/openPorts';
import { MIN_PUBLISH_PORT, RESERVED_PUBLISH_PORTS } from '../../data/services';
import { paths } from '../../registry/routes';
import { AdvancedSection } from '../../patterns';
import {
  Banner,
  Button,
  CodeBlock,
  ComboInput,
  Drawer,
  Field,
  HostPortRow,
  InlineError,
  Link,
  NumberInput,
  PortComboInput,
  Row,
  Segmented,
  Select,
  Stack,
  TextInput,
  Toggle,
  type ComboOption,
  type Tone,
} from '../../ui';
import { zh, fmt } from '../../i18n/zh';
import { formatExpiry } from '../../i18n/format';
import { HostFirewallPortAlert } from './HostFirewallPortAlert';
import {
  advancedSectionHasError,
  isLocalUpstreamHost,
  isNonPublicDomain,
  joinUpstream,
  parseEndpointPort,
  pickRecommendedListenPort,
  siteAccessUrl,
  siteSignature,
  splitUpstream,
  REDIRECT_CODES,
  type HeaderRow,
  type PathRouteRow,
  type SiteErrors,
  type SiteFormState,
} from './siteForm';

export function GroupCard({ title, children }: { title: string; children: ReactNode }) {
  return (
    <section className="ui-drawer-section">
      <h3 className="ui-drawer-section-title">{title}</h3>
      <Stack gap={4}>{children}</Stack>
    </section>
  );
}

export function HeaderRows({
  rows,
  onChange,
}: {
  rows: HeaderRow[];
  onChange: (rows: HeaderRow[]) => void;
}) {
  return (
    <Stack gap={3}>
      {rows.map((row, index) => (
        <div className="ui-drawer-item" key={`header-${index}`}>
          <div className="ui-drawer-item-head">
            <span className="ui-drawer-item-title">{`#${index + 1}`}</span>
            <Button
              label={zh.sites.removeRow}
              icon="x"
              variant="ghost"
              size="sm"
              iconOnly
              onClick={() => onChange(rows.filter((_, i) => i !== index))}
            />
          </div>
          <div className="ui-drawer-grid-2">
            <Field id={`site-header-key-${index}`} label={zh.sites.headerKey}>
              <TextInput
                id={`site-header-key-${index}`}
                ariaLabel={zh.sites.headerKey}
                placeholder={zh.sites.headerKey}
                value={row.key}
                mono
                onChange={(value) =>
                  onChange(rows.map((item, i) => (i === index ? { ...item, key: value } : item)))
                }
              />
            </Field>
            <Field id={`site-header-value-${index}`} label={zh.sites.headerValue}>
              <TextInput
                id={`site-header-value-${index}`}
                ariaLabel={zh.sites.headerValue}
                placeholder={zh.sites.headerValue}
                value={row.value}
                mono
                onChange={(value) =>
                  onChange(rows.map((item, i) => (i === index ? { ...item, value } : item)))
                }
              />
            </Field>
          </div>
        </div>
      ))}
      <Row gap={2}>
        <Button
          label={zh.sites.addHeader}
          icon="plus"
          size="sm"
          onClick={() => onChange([...rows, { key: '', value: '' }])}
        />
      </Row>
    </Stack>
  );
}

export function PathRouteRows({
  rows,
  onChange,
}: {
  rows: PathRouteRow[];
  onChange: (rows: PathRouteRow[]) => void;
}) {
  return (
    <Stack gap={3}>
      {rows.map((row, index) => (
        <div className="ui-drawer-item" key={`route-${index}`}>
          <div className="ui-drawer-item-head">
            <span className="ui-drawer-item-title">{`#${index + 1}`}</span>
            <Button
              label={zh.sites.removeRow}
              icon="x"
              variant="ghost"
              size="sm"
              iconOnly
              onClick={() => onChange(rows.filter((_, i) => i !== index))}
            />
          </div>
          <div className="ui-drawer-grid-2">
            <Field id={`site-route-path-${index}`} label={zh.sites.pathPlaceholder}>
              <TextInput
                id={`site-route-path-${index}`}
                ariaLabel={zh.sites.pathPlaceholder}
                placeholder={zh.sites.pathPlaceholder}
                value={row.path}
                mono
                onChange={(value) =>
                  onChange(rows.map((item, i) => (i === index ? { ...item, path: value } : item)))
                }
              />
            </Field>
            <Field id={`site-route-upstreams-${index}`} label={zh.sites.upstreamPlaceholder}>
              <TextInput
                id={`site-route-upstreams-${index}`}
                ariaLabel={zh.sites.upstreamPlaceholder}
                placeholder={zh.sites.upstreamPlaceholder}
                value={row.upstreams}
                mono
                onChange={(value) =>
                  onChange(rows.map((item, i) => (i === index ? { ...item, upstreams: value } : item)))
                }
              />
            </Field>
          </div>
        </div>
      ))}
      <Row gap={2}>
        <Button
          label={zh.sites.addRoute}
          icon="plus"
          size="sm"
          onClick={() => onChange([...rows, { path: '', upstreams: '' }])}
        />
      </Row>
    </Stack>
  );
}

/** 滚动到抽屉内第一个字段错误并聚焦其控件（jsdom 无 scrollIntoView 时只聚焦）。 */
function focusFirstFieldError(): void {
  const first = document.querySelector<HTMLElement>('[role="dialog"] .ui-field-error');
  if (!first) return;
  first.scrollIntoView?.({ block: 'center', behavior: 'smooth' });
  const control = first
    .closest('.ui-field, .ui-field-row')
    ?.querySelector<HTMLElement>('input, textarea, select');
  control?.focus({ preventScroll: true });
}

export function SiteDrawer({
  form,
  errors,
  saveError,
  saving,
  hubId,
  hubName,
  node,
  hasHostOps = false,
  offlineReason,
  certificates,
  peers,
  existingDomains,
  existingSites = [],
  onChange,
  onClose,
  onSave,
  onDelete: _onDelete,
  linkedInstalledApp,
}: {
  form: SiteFormState;
  errors: SiteErrors;
  saveError: string | { message: string; details?: string | null; hint?: string | null } | null;
  saving: boolean;
  /** 保留可选签名，兼容旧调用方（实际安装走独立「安装并发布应用」向导） */
  hubId?: string;
  hubName: string;
  node?: Node | undefined;
  hasHostOps?: boolean;
  offlineReason?: string;
  certificates: { id: string; name: string; domains: string[]; notAfter: number | null }[];
  peers: { name: string; host: string }[];
  existingDomains: string[];
  existingSites?: CaddySite[];
  onChange: (patch: Partial<SiteFormState>) => void;
  onClose: () => void;
  onSave: (apply: boolean) => void;
  onDelete?: () => Promise<void>;
  linkedInstalledApp?: {
    name: string;
    statusLabel: string;
    statusTone: Tone;
    onManage: () => void;
  };
}) {
  const dirty = siteSignature(form) !== form.initial;
  const errorCount = Object.values(errors).filter(Boolean).length;
  const advancedError = advancedSectionHasError(errors);

  // 保存校验失败：展开含错的区域后滚动并聚焦第一个错误字段（ui-audit A-04）。
  // errors 只在保存/打开时整体替换，按引用触发即可；延后一帧等「高级」区展开渲染。
  useEffect(() => {
    if (errorCount === 0) return;
    const timer = window.setTimeout(() => focusFirstFieldError(), 0);
    return () => window.clearTimeout(timer);
  }, [errors, errorCount]);
  const parsedUpstream = splitUpstream(form.upstreams);
  const upstreamHost = parsedUpstream.host;
  const upstreamPort = parsedUpstream.port;
  const sourcePeerHost = peers.find((peer) => peer.name === form.sourcePeer)?.host ?? '';
  const sourcePeerMismatch = Boolean(
    form.sourcePeer && sourcePeerHost && upstreamHost && upstreamHost !== sourcePeerHost,
  );
  const isComplexUpstream =
    parseList(form.upstreams).length > 1 || /^(https?:\/\/|unix:)/i.test(form.upstreams.trim());
  const [forceFullUpstream, setForceFullUpstream] = useState(false);
  const useFullUpstream = isComplexUpstream || forceFullUpstream;
  const selectedCert = certificates.find((cert) => cert.id === form.certId) ?? null;
  const siteDomains = parseList(form.domains);
  // 证书跟着域名走：手动模式只列覆盖当前站点域名的证书；还没填域名时保持完整列表。
  const matchingCertificates =
    siteDomains.length === 0
      ? certificates
      : certificates.filter((cert) =>
          siteDomains.every((domain) =>
            cert.domains.some(
              (certDomain) =>
                certDomain === domain ||
                (certDomain.startsWith('*.') && domain.endsWith(certDomain.slice(1))),
            ),
          ),
        );
  const certMismatch =
    form.tlsMode === 'manual' &&
    selectedCert !== null &&
    parseList(form.domains).some(
      (domain) =>
        !selectedCert.domains.some(
          (certDomain) =>
            certDomain === domain ||
            (certDomain.startsWith('*.') && domain.endsWith(certDomain.slice(1))),
        ),
    );
  const domainOptions = [
    ...new Set(
      [
        ...(node?.domain ? [node.domain] : []),
        ...certificates.flatMap((cert) => cert.domains),
        ...existingDomains,
      ].filter((domain) => domain.trim().length > 0),
    ),
  ];
  const nodeAgentPort = parseEndpointPort(node?.endpoint);
  const queryClient = useContext(QueryClientContext) ?? null;
  const cachedState = hubId
    ? queryClient?.getQueryData<NodeStateResponse>(hubStateQueryOptions(hubId).queryKey)?.state
    : undefined;
  const usedTcpPorts: number[] = [];
  if (nodeAgentPort !== null) usedTcpPorts.push(nodeAgentPort);
  if (upstreamPort !== null && isLocalUpstreamHost(upstreamHost)) usedTcpPorts.push(upstreamPort);
  for (const entry of cachedState?.ports ?? []) {
    if (entry.app !== 'caddy' && entry.proto.toLowerCase().startsWith('tcp')) {
      usedTcpPorts.push(entry.port);
    }
  }
  const recommendedPort = pickRecommendedListenPort({
    agentPort: nodeAgentPort,
    localPort: isLocalUpstreamHost(upstreamHost) ? upstreamPort : null,
    domain: siteDomains[0] || node?.domain || undefined,
    existingSites,
    excludeSiteName: form.originalName,
  });
  const livePortConflict =
    form.kind === 'proxy' && form.listenPort !== null
      ? nodeAgentPort !== null && form.listenPort === nodeAgentPort
        ? fmt(zh.sites.portSameAsAgent, { port: String(nodeAgentPort) })
        : upstreamPort !== null &&
            isLocalUpstreamHost(upstreamHost) &&
            form.listenPort === upstreamPort
          ? fmt(zh.sites.portSameAsUpstream, { port: String(upstreamPort) })
          : undefined
      : undefined;
  const portFieldError = errors.listenPort ?? livePortConflict;
  const previewDomain = siteDomains[0] || '';
  const previewUrl =
    previewDomain && form.listenPort !== null
      ? siteAccessUrl({
          domains: [previewDomain],
          listenPort: form.listenPort,
          tls: { mode: form.tlsMode },
        })
      : '';
  const previewTarget =
    form.kind === 'proxy'
      ? (isComplexUpstream || (upstreamHost.trim().length > 0 && upstreamPort !== null)
          ? form.upstreams.trim()
          : zh.sites.previewNoTarget)
      : form.kind === 'static'
        ? form.root.trim() || zh.sites.previewNoTarget
        : form.redirectTo.trim() || zh.sites.previewNoTarget;
  const nonPublicDomains = siteDomains.filter(isNonPublicDomain);
  const nodeDomainIsPublic = Boolean(node?.domain && !isNonPublicDomain(node.domain));
  const tcpPortOptions = listOpenPortOptions({
    openPorts: node?.openPorts,
    proto: 'tcp',
    usedPorts: usedTcpPorts,
  });
  const targetHostOptions: ComboOption[] = [
    { value: '127.0.0.1', label: '127.0.0.1', description: '本机（默认）' },
    ...peers.map((peer) => ({
      value: peer.host,
      label: peer.host,
      description: peer.name,
    })),
  ];
  const opsPortsPath = hubId ? `${paths.hubs}/${encodeURIComponent(hubId)}/ops?seg=ports` : null;
  const localListeningItems =
    ((cachedState as unknown as {
      ops?: { network?: { listening?: { items?: { proto: string; port: number; process?: string }[] } } };
    })?.ops?.network?.listening?.items ?? []);
  const cachedPorts = cachedState?.ports ?? [];
  const excludedUpstreamPorts = new Set<number>([
    ...RESERVED_PUBLISH_PORTS,
    ...(nodeAgentPort !== null ? [nodeAgentPort] : []),
    ...existingSites.map((site) => site.listenPort).filter((port) => Number.isInteger(port) && port > 0),
    ...cachedPorts
      .filter((entry) =>
        ['caddy', 'caddy-site', 'port-forward', 'khc-agent'].includes(entry.app),
      )
      .map((entry) => entry.port),
  ]);
  const isFilteredInfraProcess = (processName?: string): boolean => {
    const clean = (processName ?? '').trim().toLowerCase();
    if (!clean) return false;
    return (
      clean === 'caddy' ||
      clean === 'socat' ||
      clean === 'sshd' ||
      clean.startsWith('systemd') ||
      clean.startsWith('khc')
    );
  };
  const targetPortOptions: ComboOption[] = isLocalUpstreamHost(upstreamHost || '127.0.0.1')
    ? localListeningItems
        .filter((item) => normalizeListeningProto(item.proto) === 'tcp')
        .filter(
          (item) =>
            item.port >= MIN_PUBLISH_PORT &&
            !excludedUpstreamPorts.has(item.port) &&
            !isFilteredInfraProcess(item.process),
        )
        .filter(
          (item, index, arr) =>
            arr.findIndex((other) => other.port === item.port) === index,
        )
        .sort((a, b) => a.port - b.port)
        .map((item) => ({
          value: String(item.port),
          label: String(item.port),
          description: item.process ? `应用监听 · ${item.process}` : '应用监听',
        }))
    : [];
  const handleDomainsChange = (value: string) => {
    const patch: Partial<SiteFormState> = { domains: value };
    const nextDomains = parseList(value);
    const primary = nextDomains[0] ?? '';
    if (primary) {
      const preferred = pickPreferredCertId(certificates, primary, form.certId || node?.tlsCertId);
      if (preferred) {
        if (form.mode === 'create' && form.tlsMode === 'auto') {
          patch.tlsMode = 'manual';
          patch.certId = preferred;
        } else if (form.tlsMode === 'manual') {
          const currentCert = certificates.find((cert) => cert.id === form.certId);
          const coversAll =
            currentCert !== undefined &&
            nextDomains.every((domain) =>
              currentCert.domains.some(
                (certDomain) =>
                  certDomain === domain ||
                  (certDomain.startsWith('*.') && domain.endsWith(certDomain.slice(1))),
              ),
            );
          if (!form.certId || !coversAll) {
            patch.certId = preferred;
          }
        }
      }
    }
    onChange(patch);
  };
  const resolvedSaveError =
    typeof saveError === 'string'
      ? { message: saveError, details: null, hint: null }
      : saveError;
  return (
    <Drawer
      open
      title={form.mode === 'create' ? zh.sites.addTitle : zh.sites.editTitle}
      context={fmt(zh.sites.context, { hub: hubName })}
      dirty={dirty}
      onClose={onClose}
      footer={
        <Row gap={2}>
          <Button label={zh.common.cancel} onClick={onClose} />
          <Button
            label={zh.common.save}
            loading={saving}
            disabled={!dirty || saving || (Boolean(offlineReason) && form.basicPassword.length > 0)}
            disabledReason={
              Boolean(offlineReason) && form.basicPassword.length > 0
                ? offlineReason
                : zh.common.noChanges
            }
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
      }
    >
      <Stack gap={4}>
        <div className="ui-route-preview">
          <span className="ui-route-preview-label">{zh.sites.previewLabel}</span>
          <div className="ui-route-preview-flow mono">
            <span className={previewUrl ? 'ui-route-preview-url' : 'ui-text-caption'}>
              {previewUrl || zh.sites.previewEmptyUrl}
            </span>
            <span className="ui-route-preview-arrow" aria-hidden="true">
              {zh.sites.previewArrow}
            </span>
            <span className="ui-route-preview-target">{previewTarget}</span>
          </div>
        </div>

        {linkedInstalledApp ? (
          <Banner
            tone={linkedInstalledApp.statusTone === 'danger' ? 'danger' : 'info'}
            title={`托管应用 · ${linkedInstalledApp.name}（${linkedInstalledApp.statusLabel}）`}
            description="可在应用详情里启停服务、查看日志、更新或读取登录凭据。"
            action={
              <Button
                label="管理服务与登录凭据"
                size="sm"
                onClick={linkedInstalledApp.onManage}
              />
            }
          />
        ) : null}

        <GroupCard title={zh.sites.groupBasic}>
          <Field
            id="site-name"
            label={zh.sites.appName}
            help={zh.sites.appNameHelp}
            error={errors.name}
            required
          >
            <TextInput
              id="site-name"
              value={form.name}
              placeholder={zh.sites.appNamePlaceholder}
              onChange={(value) => onChange({ name: value })}
            />
          </Field>
          <Field id="site-kind" label={zh.sites.kind} help={zh.sites.kindHelp}>
            <Segmented
              ariaLabel={zh.sites.kind}
              value={form.kind}
              options={[
                { value: 'proxy', label: zh.sites.kindProxy },
                { value: 'static', label: zh.sites.kindStatic },
                { value: 'redirect', label: zh.sites.kindRedirect },
              ]}
              onChange={(value) =>
                onChange({ kind: value === 'static' ? 'static' : value === 'redirect' ? 'redirect' : 'proxy' })
              }
            />
          </Field>
          <HostPortRow
            host={
              <Field id="site-domains" label={zh.fields.domains} help={zh.sites.domainsHelp} error={errors.domains} required>
                <ComboInput
                  id="site-domains"
                  value={form.domains}
                  options={domainOptions.map((domain) => ({ value: domain, label: domain }))}
                  mono
                  placeholder={node?.domain || 'app.example.com'}
                  toggleAriaLabel="选择域名"
                  invalid={Boolean(errors.domains)}
                  onChange={handleDomainsChange}
                />
              </Field>
            }
            port={
              <Field
                id="site-port"
                label={zh.sites.listenPort}
                help={zh.sites.listenPortHelp}
                error={portFieldError}
                required
              >
                <PortComboInput
                  id="site-port"
                  value={form.listenPort}
                  options={tcpPortOptions}
                  layout="grid"
                  summary={
                    tcpPortOptions.length > 0
                      ? `空闲端口（${tcpPortOptions.length}）· 输入可筛选`
                      : undefined
                  }
                  placeholder={String(recommendedPort)}
                  toggleAriaLabel="选择对外端口"
                  invalid={Boolean(portFieldError)}
                  emptyText={
                    node?.openPorts && node.openPorts.length > 0
                      ? fmt(zh.sites.openPortPickerNoFree, { proto: 'TCP' })
                      : zh.sites.openPortPickerEmpty
                  }
                  onChange={(value) => onChange({ listenPort: value })}
                />
              </Field>
            }
            footer={
              <>
                {opsPortsPath && (!node?.openPorts || node.openPorts.length === 0) ? (
                  <Row gap={2} wrap align="center">
                    <span className="ui-field-help">{zh.sites.openPortPickerEmpty}</span>
                    <Link to={opsPortsPath} label={zh.sites.openPortPickerManage} muted />
                  </Row>
                ) : null}
                {portFieldError ? (
                  <Row gap={2}>
                    <Button
                      label={fmt(zh.sites.useRecommendedPort, { port: String(recommendedPort) })}
                      size="sm"
                      onClick={() => onChange({ listenPort: recommendedPort })}
                    />
                  </Row>
                ) : null}
              </>
            }
          />
          <HostFirewallPortAlert
            hubId={hubId ?? ''}
            port={form.listenPort}
            enabled={Boolean(
              hubId &&
                hasHostOps &&
                !offlineReason &&
                node?.accessMode !== 'tunnel' &&
                !portFieldError &&
                form.listenPort !== null,
            )}
            appLabel={form.name.trim() || undefined}
          />
          {form.mode === 'edit' ? (
            <Field id="site-enabled" label={zh.sites.enabled} variant="row">
              <Toggle
                checked={form.enabled}
                label={zh.sites.enabled}
                onChange={(checked) => onChange({ enabled: checked })}
              />
            </Field>
          ) : null}
        </GroupCard>

        {form.kind === 'proxy' ? (
          <GroupCard title={zh.sites.groupProxy}>
            {form.sourcePeer ? (
              <Field
                id="site-source-peer"
                label={zh.sites.sourcePeerLabel}
                help={sourcePeerMismatch ? zh.sites.sourcePeerMismatch : zh.sites.sourcePeerHelp}
              >
                <div className="ui-readonly-field mono">
                  {form.sourcePeer}
                  {sourcePeerHost ? ` · ${sourcePeerHost}` : ''}
                </div>
              </Field>
            ) : null}
            {!useFullUpstream ? (
              <HostPortRow
                host={
                  <Field
                    id="site-target-host"
                    label={zh.forwards.targetHost}
                    help={peers.length > 0 ? zh.sites.targetHelp : zh.sites.targetHelpNoPeers}
                    error={errors.upstreams}
                    required
                  >
                    <ComboInput
                      id="site-target-host"
                      value={upstreamHost}
                      options={targetHostOptions}
                      mono
                      placeholder="127.0.0.1"
                      toggleAriaLabel="选择目标主机"
                      invalid={Boolean(errors.upstreams)}
                      onChange={(nextHost) => {
                        const trimmed = nextHost.trim();
                        if (/^(https?:\/\/|unix:)/i.test(trimmed) || trimmed.includes(',')) {
                          onChange({ upstreams: nextHost });
                          return;
                        }
                        onChange({ upstreams: joinUpstream(nextHost, upstreamPort) });
                      }}
                    />
                  </Field>
                }
                port={
                  <Field
                    id="site-target-port"
                    label={zh.sites.targetPort}
                    help={
                      isLocalUpstreamHost(upstreamHost || '127.0.0.1')
                        ? zh.sites.localListenPortHelp
                        : zh.sites.targetPortHelpNoPeers
                    }
                    required
                  >
                    <PortComboInput
                      id="site-target-port"
                      value={upstreamPort}
                      options={targetPortOptions}
                      placeholder="8080"
                      toggleAriaLabel="选择目标端口"
                      invalid={Boolean(errors.upstreams)}
                      onChange={(value) => onChange({ upstreams: joinUpstream(upstreamHost, value) })}
                    />
                  </Field>
                }
                footer={
                  <Row gap={2} justify="start">
                    <Button
                      label="多上游 / HTTPS 上游格式"
                      size="sm"
                      variant="ghost"
                      onClick={() => setForceFullUpstream(true)}
                    />
                  </Row>
                }
              />
            ) : (
              <Stack gap={2}>
                <Field
                  id="site-upstreams"
                  label={zh.sites.upstreams}
                  help={zh.sites.upstreamsHelp}
                  error={errors.upstreams}
                  required
                >
                  <TextInput
                    id="site-upstreams"
                    value={form.upstreams}
                    mono
                    onChange={(value) => onChange({ upstreams: value })}
                  />
                </Field>
                {!isComplexUpstream ? (
                  <Row gap={2} justify="start">
                    <Button
                      label="切回地址 + 端口输入"
                      size="sm"
                      variant="ghost"
                      onClick={() => setForceFullUpstream(false)}
                    />
                  </Row>
                ) : null}
              </Stack>
            )}
          </GroupCard>
        ) : null}

        {form.kind === 'static' ? (
          <GroupCard title={zh.sites.groupStatic}>
            <Field id="site-root" label={zh.sites.root} help={zh.sites.rootHelp} error={errors.root}>
              <TextInput
                id="site-root"
                value={form.root}
                mono
                onChange={(value) => onChange({ root: value })}
              />
            </Field>
            <Field id="site-browse" label={zh.sites.browse} variant="row">
              <Toggle
                checked={form.browse}
                label={zh.sites.browse}
                onChange={(checked) => onChange({ browse: checked })}
              />
            </Field>
            <Field id="site-spa" label={zh.sites.spa} variant="row">
              <Toggle
                checked={form.spa}
                label={zh.sites.spa}
                onChange={(checked) => onChange({ spa: checked })}
              />
            </Field>
            <Field id="site-index" label={zh.sites.index} help={zh.sites.indexHelp} optional>
              <TextInput
                id="site-index"
                value={form.index}
                mono
                onChange={(value) => onChange({ index: value })}
              />
            </Field>
            <Field id="site-tryfiles" label={zh.sites.tryFiles} help={zh.sites.tryFilesHelp} optional>
              <TextInput
                id="site-tryfiles"
                value={form.tryFiles}
                mono
                onChange={(value) => onChange({ tryFiles: value })}
              />
            </Field>
          </GroupCard>
        ) : null}

        {form.kind === 'redirect' ? (
          <GroupCard title={zh.sites.groupRedirect}>
            <Field
              id="site-redirect-to"
              label={zh.sites.redirectTo}
              help={zh.sites.redirectToHelp}
              error={errors.redirectTo}
              required
            >
              <TextInput
                id="site-redirect-to"
                value={form.redirectTo}
                mono
                onChange={(value) => onChange({ redirectTo: value })}
              />
            </Field>
            <Field id="site-redirect-code" label={zh.sites.redirectCode}>
              <Select
                id="site-redirect-code"
                value={String(form.redirectCode)}
                options={REDIRECT_CODES.map((code) => ({
                  value: String(code),
                  label: String(code),
                }))}
                onChange={(value) => onChange({ redirectCode: Number(value) || DEFAULT_REDIRECT_CODE })}
              />
            </Field>
          </GroupCard>
        ) : null}

        <GroupCard title={zh.sites.groupTls}>
          <Field id="site-tls" label={zh.fields.tls} help={zh.sites.tlsHelp}>
            <Select
              id="site-tls"
              value={form.tlsMode}
              options={[
                { value: 'auto', label: zh.sites.tlsAuto },
                { value: 'manual', label: zh.sites.tlsManual },
                { value: 'internal', label: zh.sites.tlsInternal },
                { value: 'off', label: zh.sites.tlsOff },
              ]}
              onChange={(value) =>
                onChange({
                  tlsMode:
                    value === 'manual' || value === 'internal' || value === 'off'
                      ? value
                      : 'auto',
                })
              }
            />
          </Field>
          {form.tlsMode === 'manual' ? (
            <>
              <Field
                id="site-cert"
                label={zh.sites.cert}
                help={zh.sites.certHelp}
                error={errors.cert}
              >
                <Select
                  id="site-cert"
                  value={form.certId}
                  options={matchingCertificates.map((cert) => ({
                    value: cert.id,
                    label: `${cert.domains[0] ?? cert.name} · ${formatExpiry(cert.notAfter)}`,
                  }))}
                  placeholder={zh.form.choose}
                  onChange={(value) => onChange({ certId: value })}
                />
              </Field>
              {(() => {
                const drawerParam =
                  form.mode === 'edit' && form.originalName
                    ? `site:${encodeURIComponent(form.originalName)}`
                    : 'site:new';
                const query = new URLSearchParams({ tab: 'certs', drawer: 'issue' });
                if (siteDomains.length > 0) query.set('domains', siteDomains.join(','));
                if (hubId) {
                  query.set(
                    'return',
                    `${paths.hubSection(hubId, 'sites')}?drawer=${drawerParam}`,
                  );
                }
                const issueCertTo = `${paths.settings}?${query.toString()}`;
                const issueCertLabel = siteDomains[0]
                  ? fmt(zh.sites.issueCertForDomain, { domain: siteDomains[0] })
                  : zh.sites.issueCertLink;
                const saveDraft = () => {
                  if (!hubId) return;
                  try {
                    window.sessionStorage.setItem(
                      `khc:site-drawer-draft:${hubId}`,
                      JSON.stringify(form),
                    );
                  } catch {
                    // 忽略无痕模式或存储受限
                  }
                };
                if (certificates.length === 0) {
                  return (
                    <Banner
                      tone="warn"
                      title={zh.sites.certMissing}
                      action={<Link to={issueCertTo} label={issueCertLabel} onClick={saveDraft} />}
                    />
                  );
                }
                if (siteDomains.length > 0 && matchingCertificates.length === 0) {
                  return (
                    <Banner
                      tone="warn"
                      title={zh.sites.certNoMatch}
                      action={<Link to={issueCertTo} label={issueCertLabel} onClick={saveDraft} />}
                    />
                  );
                }
                if (certMismatch) {
                  return <Banner tone="warn" title={zh.sites.certMismatch} />;
                }
                return null;
              })()}
            </>
          ) : null}
          {form.tlsMode === 'auto' && nonPublicDomains.length > 0 ? (
            <Banner
              tone="warn"
              title={zh.sites.nonPublicDomainAutoTlsTitle}
              description={fmt(zh.sites.nonPublicDomainAutoTlsDesc, {
                domain: nonPublicDomains[0]!,
              })}
              action={
                nodeDomainIsPublic && node?.domain ? (
                  <Button
                    label={fmt(zh.sites.useNodeDomain, { domain: node.domain })}
                    size="sm"
                    onClick={() => onChange({ domains: node.domain! })}
                  />
                ) : undefined
              }
            />
          ) : null}
        </GroupCard>

        <AdvancedSection title={zh.common.advancedSection} forceOpen={advancedError}>
          <Stack gap={4}>
            {form.kind === 'proxy' ? (
              <section className="ui-drawer-section">
                <Field
                  id="site-path-routes"
                  label={zh.sites.pathRoutes}
                  help={zh.sites.pathRoutesHelp}
                  error={errors.pathRoutes}
                  optional
                >
                  <PathRouteRows
                    rows={form.pathRoutes}
                    onChange={(pathRoutes) => onChange({ pathRoutes })}
                  />
                </Field>
              </section>
            ) : null}
            <GroupCard title={zh.sites.groupSecurity}>
          <Field
            id="site-basic-user"
            label={zh.sites.username}
            help={form.existingHash ? zh.sites.basicAuthSet : zh.sites.basicAuthHelp}
            error={errors.basic}
            optional
          >
            <TextInput
              id="site-basic-user"
              value={form.basicUser}
              autoComplete="off"
              onChange={(value) => onChange({ basicUser: value })}
            />
          </Field>
          <Field id="site-basic-password" label={zh.sites.password} optional>
            <TextInput
              id="site-basic-password"
              type="password"
              value={form.basicPassword}
              autoComplete="new-password"
              onChange={(value) => onChange({ basicPassword: value })}
            />
          </Field>
          <Field
            id="site-headers"
            label={zh.sites.headers}
            help={zh.sites.headersHelp}
            error={errors.headers}
            optional
          >
            <HeaderRows rows={form.headers} onChange={(headers) => onChange({ headers })} />
          </Field>
          <Field id="site-hsts" label={zh.sites.hsts} variant="row">
            <Toggle
              checked={form.hsts}
              label={zh.sites.hsts}
              onChange={(checked) => onChange({ hsts: checked })}
            />
          </Field>
          <Field id="site-security-headers" label={zh.sites.securityHeaders} variant="row">
            <Toggle
              checked={form.securityHeaders}
              label={zh.sites.securityHeaders}
              onChange={(checked) => onChange({ securityHeaders: checked })}
            />
          </Field>
          <Field
            id="site-compression"
            label={zh.sites.compression}
            help={zh.sites.compressionHelp}
            variant="row"
          >
            <Toggle
              checked={form.compression}
              label={zh.sites.compression}
              onChange={(checked) => onChange({ compression: checked })}
            />
          </Field>
          <Field
            id="site-allowed-ips"
            label={zh.sites.allowedIps}
            help={zh.sites.ipListHelp}
            error={errors.ips}
            optional
          >
            <TextInput
              id="site-allowed-ips"
              value={form.allowedIps}
              mono
              onChange={(value) => onChange({ allowedIps: value })}
            />
          </Field>
          <Field
            id="site-denied-ips"
            label={zh.sites.deniedIps}
            help={zh.sites.ipListHelp}
            error={errors.ips}
            optional
          >
            <TextInput
              id="site-denied-ips"
              value={form.deniedIps}
              mono
              onChange={(value) => onChange({ deniedIps: value })}
            />
          </Field>
        </GroupCard>
          </Stack>
        </AdvancedSection>

        {errorCount > 0 ? (
          <InlineError message={fmt(zh.sites.formErrorSummary, { count: errorCount })} />
        ) : null}

        {resolvedSaveError ? (
          <Stack gap={2}>
            <InlineError message={resolvedSaveError.message} />
            {resolvedSaveError.hint ? <Banner tone="warn" title={resolvedSaveError.hint} /> : null}
            {resolvedSaveError.details ? (
              <CodeBlock code={resolvedSaveError.details} label={zh.sites.detailsTitle} />
            ) : null}
          </Stack>
        ) : null}
      </Stack>
    </Drawer>
  );
}
