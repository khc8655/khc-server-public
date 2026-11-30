import type { HostOpsFirewallRule } from '../../data/hostOps';
import { Badge, Banner, Button, Card, InlineError, Row, Select, Stack, TextInput } from '../../ui';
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
  return (
    <Stack gap={3}>
      <Banner tone="info" title={zh.hostOps.firewallRules.applyNote} />
      {formError ? <InlineError message={formError} /> : null}
      {draft.some((rule) => rule.locked) ? (
        <Banner
          tone="neutral"
          title={zh.hostOps.firewallRules.lockedHint}
          description={zh.hostOps.firewallRules.lockedOnly}
        />
      ) : null}
      {draft.length === 0 ? (
        <Banner
          tone="neutral"
          title={zh.hostOps.firewallRules.empty}
          description={zh.hostOps.firewallRules.noRulesHint}
        />
      ) : null}
      {draft.map((rule, index) => {
        const errors = fieldErrors?.[rule.id];
        return (
        <Card key={rule.id}>
          <Stack gap={2}>
            <Row gap={2} wrap>
              <Select
                id={`hostops-fw-action-${index}`}
                ariaLabel={zh.hostOps.firewallRules.action}
                value={rule.action}
                options={[
                  { value: 'allow', label: zh.hostOps.firewallRules.allow },
                  { value: 'deny', label: zh.hostOps.firewallRules.deny },
                ]}
                disabled={rule.locked}
                onChange={(value) =>
                  onUpdate(rule.id, {
                    action: value === 'deny' ? 'deny' : 'allow',
                  })
                }
              />
              <Select
                id={`hostops-fw-proto-${index}`}
                ariaLabel={zh.hostOps.firewallRules.proto}
                value={rule.proto === 'udp' ? 'udp' : 'tcp'}
                options={[
                  { value: 'tcp', label: 'TCP' },
                  { value: 'udp', label: 'UDP' },
                ]}
                disabled={rule.locked}
                onChange={(value) => onUpdate(rule.id, { proto: value })}
              />
              <TextInput
                id={`hostops-fw-port-${index}`}
                ariaLabel={zh.hostOps.firewallRules.port}
                placeholder={zh.hostOps.firewallRules.port}
                mono
                value={rule.port}
                invalid={Boolean(errors?.port)}
                disabled={rule.locked}
                disabledReason={zh.hostOps.firewallRules.lockedHint}
                onChange={(value) => onUpdate(rule.id, { port: value })}
              />
            </Row>
            <Row gap={2} wrap>
              <TextInput
                id={`hostops-fw-source-${index}`}
                ariaLabel={zh.hostOps.firewallRules.source}
                placeholder={zh.hostOps.firewallRules.source}
                mono
                value={rule.source}
                invalid={Boolean(errors?.source)}
                disabled={rule.locked}
                disabledReason={zh.hostOps.firewallRules.lockedHint}
                onChange={(value) => onUpdate(rule.id, { source: value })}
              />
              <TextInput
                id={`hostops-fw-note-${index}`}
                ariaLabel={zh.hostOps.firewallRules.note}
                placeholder={zh.hostOps.firewallRules.note}
                value={rule.note}
                disabled={rule.locked}
                disabledReason={zh.hostOps.firewallRules.lockedHint}
                onChange={(value) => onUpdate(rule.id, { note: value })}
              />
              <Button
                label={zh.hostOps.firewallRules.deleteRule}
                icon="x"
                size="sm"
                variant="ghost"
                disabled={rule.locked}
                disabledReason={zh.hostOps.firewallRules.lockedHint}
                onClick={() => onRemove(rule.id)}
              />
            </Row>
            {errors?.port ? (
              <span className="ui-field-error" role="alert">
                {fmt(zh.hostOps.firewallRules.fieldError, { field: zh.hostOps.firewallRules.port, message: errors.port })}
              </span>
            ) : null}
            {errors?.source ? (
              <span className="ui-field-error" role="alert">
                {fmt(zh.hostOps.firewallRules.fieldError, { field: zh.hostOps.firewallRules.source, message: errors.source })}
              </span>
            ) : null}
            {rule.locked ? <Badge tone="neutral" label={zh.hostOps.firewallRules.locked} /> : null}
          </Stack>
        </Card>
        );
      })}
      <Row gap={2}>
        <Button label={zh.hostOps.firewallRules.addRule} icon="plus" size="sm" onClick={onAdd} />
      </Row>
    </Stack>
  );
}
