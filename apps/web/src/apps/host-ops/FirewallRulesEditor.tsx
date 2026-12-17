import type { HostOpsFirewallRule } from '../../data/hostOps';
import { Badge, Banner, Button, ComboInput, Field, InlineError, Row, Select, Stack, TextInput } from '../../ui';

const FIREWALL_SOURCE_OPTIONS = [
  { value: '0.0.0.0/0', label: '0.0.0.0/0', description: '全部 IPv4 来源' },
  { value: '::/0', label: '::/0', description: '全部 IPv6 来源' },
  { value: '10.99.0.0/24', label: '10.99.0.0/24', description: 'WireGuard 内网段' },
];
import { zh, fmt } from '../../i18n/zh';
import { portError, sourceError, type FirewallFieldErrors } from './firewallPreview';

/* ------------------------------------------------------- 草稿工具（共享） */

export const CONFIRM_SECONDS = 60;

export function cloneRules(rules: HostOpsFirewallRule[]): HostOpsFirewallRule[] {
  return rules.map((rule) => ({ ...rule }));
}

/** 只返回第一条错误（Peer 抽屉沿用）；Hub 编辑抽屉用 firewallPreview.validateRuleFields 做字段级红字。 */
export function validateRules(rules: HostOpsFirewallRule[]): string | null {
  for (const rule of rules) {
    if (rule.locked) continue;
    const error = portError(rule.port) ?? sourceError(rule.source);
    if (error) return error;
  }
  return null;
}

/* ------------------------------------------------------------- 规则编辑器 */

/**
 * 防火墙草稿编辑器（ui-redesign §4）：从 FirewallDrawer 提取，
 * 供 Peer 运维抽屉与主机运维页的 fw-edit 抽屉共用。
 */
export function FirewallRulesEditor({
  draft,
  onUpdate,
  onRemove,
  onAdd,
  fieldErrors,
  formError,
}: {
  draft: HostOpsFirewallRule[];
  onUpdate: (id: string, patch: Partial<HostOpsFirewallRule>) => void;
  onRemove: (id: string) => void;
  onAdd: () => void;
  /** 字段级校验结果（ruleId → 字段错误），在抽屉内逐条红字显示。 */
  fieldErrors?: Record<string, FirewallFieldErrors>;
  /** 抽屉内的汇总错误（保存失败时），避免错误只出现在被抽屉挡住的页面上。 */
  formError?: string | null;
}) {
  const indexedRules = draft.map((rule, index) => ({ rule, index }));
  const lockedRules = indexedRules.filter((item) => item.rule.locked);
  const customRules = indexedRules.filter((item) => !item.rule.locked);

  return (
    <Stack gap={4}>
      <Banner tone="info" title={zh.hostOps.firewallRules.applyNote} />
      {formError ? <InlineError message={formError} /> : null}

      {lockedRules.length > 0 ? (
        <section className="ui-drawer-section">
          <div className="ui-drawer-section-head">
            <h3 className="ui-drawer-section-title">{zh.hostOps.firewallRules.lockedSectionTitle}</h3>
            <span className="ui-field-help">{lockedRules.length}</span>
          </div>
          <span className="ui-field-help">{zh.hostOps.firewallRules.lockedHint}</span>
          <div className="ui-drawer-list">
            {lockedRules.map(({ rule }) => {
              const target = rule.proto
                ? `${rule.proto.toUpperCase()}/${rule.port || '*'}`
                : rule.port || '*';
              return (
                <div className="ui-drawer-list-row" key={rule.id}>
                  <div className="ui-drawer-list-main">
                    <div className="ui-drawer-list-meta">
                      <Badge
                        tone="neutral"
                        label={
                          rule.action === 'deny'
                            ? zh.hostOps.firewallRules.deny
                            : zh.hostOps.firewallRules.allow
                        }
                      />
                      <span className="mono">{target}</span>
                      <span className="ui-muted mono">
                        ←{' '}
                        {rule.source === '0.0.0.0/0' || rule.source === '::/0' || rule.source === '*'
                          ? zh.hostOps.firewallRules.anySource
                          : rule.source}
                      </span>
                    </div>
                    <Badge tone="neutral" label={zh.hostOps.firewallRules.locked} />
                  </div>
                  {rule.note ? <span className="ui-field-help">{rule.note}</span> : null}
                </div>
              );
            })}
          </div>
        </section>
      ) : null}

      <section className="ui-drawer-section">
        <div className="ui-drawer-section-head">
          <h3 className="ui-drawer-section-title">{zh.hostOps.firewallRules.customSectionTitle}</h3>
        </div>

        {customRules.length === 0 ? (
          <span className="ui-field-help">{zh.hostOps.firewallRules.customEmptyHint}</span>
        ) : (
          <Stack gap={3}>
            {customRules.map(({ rule, index }, customIdx) => {
              const errors = fieldErrors?.[rule.id];
              return (
                <div className="ui-drawer-item" key={rule.id}>
                  <div className="ui-drawer-item-head">
                    <span className="ui-drawer-item-title">
                      {fmt(zh.hostOps.firewallRules.ruleItemTitle, { index: String(customIdx + 1) })}
                    </span>
                    <Button
                      label={zh.hostOps.firewallRules.deleteRule}
                      icon="x"
                      size="sm"
                      variant="ghost"
                      onClick={() => onRemove(rule.id)}
                    />
                  </div>
                  <div className="ui-drawer-grid-3">
                    <Field id={`hostops-fw-action-${index}`} label={zh.hostOps.firewallRules.action}>
                      <Select
                        id={`hostops-fw-action-${index}`}
                        ariaLabel={zh.hostOps.firewallRules.action}
                        value={rule.action}
                        options={[
                          { value: 'allow', label: zh.hostOps.firewallRules.allow },
                          { value: 'deny', label: zh.hostOps.firewallRules.deny },
                        ]}
                        onChange={(value) =>
                          onUpdate(rule.id, {
                            action: value === 'deny' ? 'deny' : 'allow',
                          })
                        }
                      />
                    </Field>
                    <Field id={`hostops-fw-proto-${index}`} label={zh.hostOps.firewallRules.proto}>
                      <Select
                        id={`hostops-fw-proto-${index}`}
                        ariaLabel={zh.hostOps.firewallRules.proto}
                        value={rule.proto === 'udp' ? 'udp' : 'tcp'}
                        options={[
                          { value: 'tcp', label: 'TCP' },
                          { value: 'udp', label: 'UDP' },
                        ]}
                        onChange={(value) => onUpdate(rule.id, { proto: value })}
                      />
                    </Field>
                    <Field
                      id={`hostops-fw-port-${index}`}
                      label={zh.hostOps.firewallRules.port}
                      error={
                        errors?.port
                          ? fmt(zh.hostOps.firewallRules.fieldError, {
                              field: zh.hostOps.firewallRules.port,
                              message: errors.port,
                            })
                          : undefined
                      }
                    >
                      <TextInput
                        id={`hostops-fw-port-${index}`}
                        ariaLabel={zh.hostOps.firewallRules.port}
                        placeholder="8080"
                        mono
                        value={rule.port}
                        invalid={Boolean(errors?.port)}
                        onChange={(value) => onUpdate(rule.id, { port: value })}
                      />
                    </Field>
                  </div>
                  <div className="ui-drawer-grid-2">
                    <Field
                      id={`hostops-fw-source-${index}`}
                      label={zh.hostOps.firewallRules.source}
                      error={
                        errors?.source
                          ? fmt(zh.hostOps.firewallRules.fieldError, {
                              field: zh.hostOps.firewallRules.source,
                              message: errors.source,
                            })
                          : undefined
                      }
                    >
                      <ComboInput
                        id={`hostops-fw-source-${index}`}
                        ariaLabel={zh.hostOps.firewallRules.source}
                        placeholder={zh.hostOps.firewallRules.sourcePlaceholder}
                        mono
                        value={rule.source}
                        options={FIREWALL_SOURCE_OPTIONS}
                        toggleAriaLabel="选择常用来源网段"
                        invalid={Boolean(errors?.source)}
                        onChange={(value) => onUpdate(rule.id, { source: value })}
                      />
                    </Field>
                    <Field id={`hostops-fw-note-${index}`} label={zh.hostOps.firewallRules.note}>
                      <TextInput
                        id={`hostops-fw-note-${index}`}
                        ariaLabel={zh.hostOps.firewallRules.note}
                        placeholder={zh.hostOps.firewallRules.note}
                        value={rule.note}
                        onChange={(value) => onUpdate(rule.id, { note: value })}
                      />
                    </Field>
                  </div>
                </div>
              );
            })}
          </Stack>
        )}
        <Row gap={2}>
          <Button label={zh.hostOps.firewallRules.addRule} icon="plus" size="sm" onClick={onAdd} />
        </Row>
      </section>
    </Stack>
  );
}
