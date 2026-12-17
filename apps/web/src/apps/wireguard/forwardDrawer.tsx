/**
 * 端口转发抽屉（B4 抽取）：内网穿透页与「对外服务」页共用同一表单与状态口径。
 */
import type { NodeOpenPortItem } from '@khc/contracts';
import {
  DEFAULT_LISTEN_HOST,
  FORWARD_HOST_RE,
  FORWARD_NAME_RE,
  type ForwardConfig,
  type ForwardError,
  type ForwardProtocol,
  type ForwardRule,
  type ForwardStatus,
  type ForwardStatusRule,
} from '../../data/forwards';
import { listOpenPortOptions } from '../../data/openPorts';
import { paths } from '../../registry/routes';
import { AdvancedSection } from '../../patterns';
import {
  Button,
  CodeBlock,
  ComboInput,
  Drawer,
  Field,
  HostPortRow,
  InlineError,
  Link,
  PortComboInput,
  Row,
  Segmented,
  Stack,
  TextInput,
  Toggle,
  type ComboOption,
  type Tone,
} from '../../ui';
import { zh, fmt } from '../../i18n/zh';

export type ForwardField = 'name' | 'listenHost' | 'listenPort' | 'targetHost' | 'targetPort';
export type ForwardErrors = Partial<Record<ForwardField, string>>;

export interface ForwardFormState {
  mode: 'create' | 'edit';
  originalName?: string;
  name: string;
  protocol: ForwardProtocol;
  listenHost: string;
  listenPort: number | null;
  targetHost: string;
  targetPort: number | null;
  enabled: boolean;
  note: string;
  initial: string;
}

export interface ForwardRow {
  forward: ForwardRule;
  status: ForwardStatusRule | null;
}

export function forwardSignature(form: ForwardFormState): string {
  return JSON.stringify([
    form.name,
    form.protocol,
    form.listenHost,
    form.listenPort,
    form.targetHost,
    form.targetPort,
    form.enabled,
    form.note,
  ]);
}

export function createForwardForm(defaultListenPort: number | null = null): ForwardFormState {
  const form: ForwardFormState = {
    mode: 'create',
    name: '',
    protocol: 'tcp',
    listenHost: DEFAULT_LISTEN_HOST,
    listenPort: defaultListenPort,
    targetHost: '127.0.0.1',
    targetPort: null,
    enabled: true,
    note: '',
    initial: '',
  };
  return { ...form, initial: forwardSignature(form) };
}

export function editForwardForm(forward: ForwardRule): ForwardFormState {
  const form: ForwardFormState = {
    mode: 'edit',
    originalName: forward.name,
    name: forward.name,
    protocol: forward.protocol,
    listenHost: forward.listenHost,
    listenPort: forward.listenPort,
    targetHost: forward.targetHost,
    targetPort: forward.targetPort,
    enabled: forward.enabled,
    note: forward.note,
    initial: '',
  };
  return { ...form, initial: forwardSignature(form) };
}

export function forwardStatusBadge(
  row: ForwardRow,
  unapplied: boolean,
  runtimeStatus: ForwardStatus | null,
): { tone: Tone; label: string } {
  if (!row.forward.enabled) return { tone: 'neutral', label: zh.forwards.statusDisabled };
  if (row.status?.error) return { tone: 'danger', label: zh.forwards.statusFailed };
  if (runtimeStatus?.error) return { tone: 'danger', label: zh.forwards.statusFailed };
  if (unapplied) return { tone: 'neutral', label: zh.forwards.statusPending };
  if (!runtimeStatus) return { tone: 'neutral', label: zh.forwards.statusPending };
  if (runtimeStatus.installed === false) {
    return { tone: 'danger', label: zh.forwards.statusFailed };
  }
  if (!row.status) return { tone: 'neutral', label: zh.forwards.statusPending };
  if (row.status.active === true) return { tone: 'ok', label: zh.forwards.statusActive };
  if (row.status.active === false) return { tone: 'danger', label: zh.forwards.statusFailed };
  return { tone: 'neutral', label: zh.forwards.statusPending };
}

/** 与 Agent 适配器保持一致：SSH/Caddy/Agent 自身端口不允许被转发监听占用。 */
const RESERVED_LISTEN_PORTS = new Set([22, 80, 443, 8880]);

/** 目标是否指向本机（与后端 _host_is_local 同口径）。 */
function isLocalForwardTarget(targetHost: string, listenHost: string): boolean {
  const host = targetHost.trim().replace(/^\[(.*)\]$/, '$1').toLowerCase();
  if (host === 'localhost' || host === 'localhost.') return true;
  if (host === '0.0.0.0' || host === '::') return true;
  if (/^127\./.test(host) || host === '::1') return true;
  return host === listenHost.trim().replace(/^\[(.*)\]$/, '$1').toLowerCase();
}

export function validateForward(form: ForwardFormState, config: ForwardConfig): ForwardErrors {
  const next: ForwardErrors = {};
  const name = form.name.trim();
  if (!FORWARD_NAME_RE.test(name)) next.name = zh.forwards.invalidName;
  else if (config.forwards.some((item) => item.name === name && item.name !== form.originalName)) {
    next.name = zh.forwards.duplicateName;
  }
  if (
    form.listenPort === null ||
    !Number.isInteger(form.listenPort) ||
    form.listenPort < 1 ||
    form.listenPort > 65535
  ) {
    next.listenPort = zh.forwards.invalidListenPort;
  } else if (RESERVED_LISTEN_PORTS.has(form.listenPort)) {
    next.listenPort = zh.forwards.reservedListen;
  }
  const listenHost = form.listenHost.trim();
  if (!/^[0-9a-fA-F:.]+$/.test(listenHost)) next.listenHost = zh.forwards.invalidListenHost;
  const targetHost = form.targetHost.trim();
  if (!FORWARD_HOST_RE.test(targetHost)) next.targetHost = zh.forwards.invalidTargetHost;
  if (
    form.targetPort === null ||
    !Number.isInteger(form.targetPort) ||
    form.targetPort < 1 ||
    form.targetPort > 65535
  ) {
    next.targetPort = zh.forwards.invalidTargetPort;
  }
  if (
    !next.targetPort &&
    form.listenPort !== null &&
    form.targetPort === form.listenPort &&
    isLocalForwardTarget(targetHost, listenHost)
  ) {
    next.targetPort = zh.forwards.selfLoop;
  }
  const duplicate = config.forwards.some(
    (item) =>
      item.name !== form.originalName &&
      item.protocol === form.protocol &&
      item.listenPort === form.listenPort,
  );
  if (duplicate) next.listenPort = zh.forwards.duplicateListen;
  return next;
}

export function buildForward(form: ForwardFormState): ForwardRule {
  return {
    name: form.name.trim(),
    protocol: form.protocol,
    listenHost: form.listenHost.trim() || DEFAULT_LISTEN_HOST,
    listenPort: form.listenPort ?? 0,
    targetHost: form.targetHost.trim(),
    targetPort: form.targetPort ?? 0,
    enabled: form.enabled,
    note: form.note.trim(),
  };
}

export interface ForwardCaddySiteOption {
  name: string;
  domain?: string;
  listenPort: number;
}

export function ForwardDrawer({
  open = true,
  form,
  errors,
  saveError,
  saving,
  hubId,
  hubName,
  hubWgIp,
  offlineReason,
  peers,
  openPorts,
  usedPorts,
  caddySites = [],
  onChange,
  onClose,
  onSave,
}: {
  open?: boolean;
  form: ForwardFormState;
  errors: ForwardErrors;
  saveError: ForwardError | null;
  saving: boolean;
  hubId?: string;
  hubName: string;
  hubWgIp?: string;
  offlineReason?: string;
  peers: { name: string; host: string }[];
  openPorts?: readonly NodeOpenPortItem[];
  usedPorts?: readonly number[];
  caddySites?: readonly ForwardCaddySiteOption[];
  onChange: (patch: Partial<ForwardFormState>) => void;
  onClose: () => void;
  onSave: (apply: boolean) => void;
}) {
  const dirty = forwardSignature(form) !== form.initial;
  const reservedListen = new Set<number>([...RESERVED_LISTEN_PORTS, ...(usedPorts ?? [])]);
  const listenPortOptions = listOpenPortOptions({
    openPorts,
    proto: form.protocol,
    usedPorts: reservedListen,
  });
  const listenHostOptions: ComboOption[] = [
    { value: '0.0.0.0', label: '0.0.0.0', description: '全部地址（默认）' },
    { value: '127.0.0.1', label: '127.0.0.1', description: '仅本机回环' },
    ...(hubWgIp ? [{ value: hubWgIp, label: hubWgIp, description: 'Hub WireGuard IP' }] : []),
  ];
  const targetHostOptions: ComboOption[] = [
    { value: '127.0.0.1', label: '127.0.0.1', description: '本机（默认）' },
    ...peers.map((peer) => ({
      value: peer.host,
      label: peer.host,
      description: peer.name,
    })),
  ];
  const targetIsLocal =
    form.targetHost.trim() === '127.0.0.1' ||
    form.targetHost.trim().toLowerCase() === 'localhost' ||
    form.targetHost.trim() === '::1';
  const targetPortOptions: ComboOption[] = (() => {
    if (!targetIsLocal || form.protocol !== 'tcp') return [];
    const byPort = new Map<number, string[]>();
    for (const site of caddySites) {
      if (!Number.isInteger(site.listenPort) || site.listenPort < 1 || site.listenPort > 65535) continue;
      const list = byPort.get(site.listenPort) ?? [];
      const tag = site.domain ? `${site.name} · ${site.domain}` : site.name;
      if (tag && !list.includes(tag)) list.push(tag);
      byPort.set(site.listenPort, list);
    }
    return Array.from(byPort.entries())
      .sort((a, b) => a[0] - b[0])
      .map(([port, labels]) => ({
        value: String(port),
        label: String(port),
        description: labels.length > 0 ? `Caddy · ${labels.join(' / ')}` : 'Caddy 代理站点',
      }));
  })();
  const opsPortsPath = hubId ? `${paths.hubs}/${encodeURIComponent(hubId)}/ops?seg=ports` : null;
  return (
    <Drawer
      open={open}
      title={form.mode === 'create' ? zh.forwards.addTitle : zh.forwards.editTitle}
      context={fmt(zh.forwards.context, { hub: hubName })}
      dirty={dirty}
      onClose={onClose}
      footer={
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
      }
    >
      <Stack gap={4}>
        <Field id="forward-name" label={zh.forwards.name} help={zh.forwards.nameHelp} error={errors.name} required>
          <TextInput
            id="forward-name"
            value={form.name}
            autoComplete="off"
            onChange={(value) => onChange({ name: value })}
          />
        </Field>
        <Field id="forward-protocol" label={zh.forwards.protocol}>
          <Segmented
            ariaLabel={zh.forwards.protocol}
            value={form.protocol}
            options={[
              { value: 'tcp', label: zh.forwards.protocolTcp },
              { value: 'udp', label: zh.forwards.protocolUdp },
            ]}
            onChange={(value) => onChange({ protocol: value === 'udp' ? 'udp' : 'tcp' })}
          />
        </Field>
        <Field
          id="forward-listen"
          label={zh.forwards.listenPort}
          help={zh.forwards.listenPortHelp}
          error={errors.listenPort}
          required
        >
          <PortComboInput
            id="forward-listen"
            value={form.listenPort}
            options={listenPortOptions}
            layout="grid"
            summary={
              listenPortOptions.length > 0
                ? `空闲端口（${listenPortOptions.length}）· 输入可筛选`
                : undefined
            }
            placeholder="8440"
            toggleAriaLabel="选择对外端口"
            invalid={Boolean(errors.listenPort)}
            emptyText={
              openPorts && openPorts.length > 0
                ? fmt(zh.sites.openPortPickerNoFree, { proto: form.protocol.toUpperCase() })
                : zh.sites.openPortPickerEmpty
            }
            onChange={(value) => onChange({ listenPort: value })}
          />
          {opsPortsPath && (!openPorts || openPorts.length === 0) ? (
            <Row gap={2} align="center" wrap>
              <span className="ui-field-help">{zh.sites.openPortPickerEmpty}</span>
              <Link to={opsPortsPath} label={zh.sites.openPortPickerManage} muted />
            </Row>
          ) : null}
        </Field>
        <HostPortRow
          host={
            <Field
              id="forward-target-host"
              label={zh.forwards.targetHost}
              help={zh.forwards.targetHostHelp}
              error={errors.targetHost}
              required
            >
              <ComboInput
                id="forward-target-host"
                value={form.targetHost}
                options={targetHostOptions}
                mono
                placeholder="127.0.0.1 或 Peer IP / 域名"
                toggleAriaLabel="选择目标主机"
                invalid={Boolean(errors.targetHost)}
                onChange={(value) => onChange({ targetHost: value })}
              />
            </Field>
          }
          port={
            <Field
              id="forward-target-port"
              label={zh.forwards.targetPort}
              help={zh.forwards.targetPortHelp}
              error={errors.targetPort}
              required
            >
              <PortComboInput
                id="forward-target-port"
                value={form.targetPort}
                options={targetPortOptions}
                placeholder="8080"
                toggleAriaLabel="选择目标端口"
                emptyText={
                  targetIsLocal && form.protocol === 'tcp'
                    ? '暂无 Caddy 代理站点端口，可直接输入端口号'
                    : undefined
                }
                invalid={Boolean(errors.targetPort)}
                onChange={(value) => onChange({ targetPort: value })}
              />
            </Field>
          }
        />
        {form.mode === 'edit' ? (
          <Field id="forward-enabled" label={zh.forwards.enabled} help={zh.forwards.enabledHelp} variant="row">
            <Toggle
              checked={form.enabled}
              label={zh.forwards.enabled}
              onChange={(checked) => onChange({ enabled: checked })}
            />
          </Field>
        ) : null}
        <AdvancedSection title={zh.common.advancedSection} forceOpen={Boolean(errors.listenHost)}>
          <Stack gap={3}>
            <Field
              id="forward-listen-host"
              label={zh.forwards.listenHost}
              help={zh.forwards.listenHostHelp}
              error={errors.listenHost}
            >
              <ComboInput
                id="forward-listen-host"
                value={form.listenHost}
                options={listenHostOptions}
                mono
                placeholder="0.0.0.0"
                toggleAriaLabel="选择监听地址"
                invalid={Boolean(errors.listenHost)}
                onChange={(value) => onChange({ listenHost: value })}
              />
            </Field>
            <Field id="forward-note" label={zh.forwards.note} help={zh.forwards.noteHelp} optional>
              <TextInput
                id="forward-note"
                value={form.note}
                onChange={(value) => onChange({ note: value })}
              />
            </Field>
          </Stack>
        </AdvancedSection>
        {saveError ? (
          <Stack gap={2}>
            <InlineError message={saveError.message} />
            {saveError.details ? (
              <CodeBlock code={saveError.details} label={zh.forwards.detailsTitle} />
            ) : null}
          </Stack>
        ) : null}
      </Stack>
    </Drawer>
  );
}
