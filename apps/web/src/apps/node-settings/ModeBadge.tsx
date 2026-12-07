import type { NodeModeKind } from '../../data/mode';
import { Badge, type Tone } from '../../ui';
import { zh } from '../../i18n/zh';

export interface ModeBadgeView {
  tone: Tone;
  label: string;
}

export function modeBadgeView(
  mode: NodeModeKind,
  opts?: { reachable?: boolean },
): ModeBadgeView {
  if (mode === 'wg') return { tone: 'ok', label: zh.mode.badgeWg };
  if (mode === 'caddy') return { tone: 'info', label: zh.mode.badgeCaddy };
  if (opts?.reachable) return { tone: 'neutral', label: zh.mode.badgeUnconfiguredWg };
  return { tone: 'neutral', label: zh.mode.badgeUnknown };
}

export function modeLabel(mode: NodeModeKind, opts?: { reachable?: boolean }): string {
  return modeBadgeView(mode, opts).label;
}

export function ModeBadge({ mode, reachable }: { mode: NodeModeKind; reachable?: boolean }) {
  const view = modeBadgeView(mode, { reachable });
  if (mode === 'unknown') {
    return (
      <span title={reachable ? zh.mode.unconfiguredWgHint : zh.mode.unknownHint}>
        <Badge tone={view.tone} label={view.label} />
      </span>
    );
  }
  return <Badge tone={view.tone} label={view.label} />;
}
