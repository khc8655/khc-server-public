import { useState } from 'react';
import { Badge, Icon } from '../ui';
import { fmt, zh } from '../i18n/zh';

export interface TodoChip {
  id: string;
  tone: 'warn' | 'danger';
  /** 徽标文案（问题类别，如「证书」「服务失败」） */
  badge: string;
  /** 对象名（证书名 / 服务名 / Peer 名） */
  name: string;
  /** 补充说明（到期天数等） */
  desc?: string;
  to: string;
}

const MAX_VISIBLE_TODOS = 4;

/**
 * 「需要处理」分诊面板（首页与节点概况复用）：
 * 左侧 3px 语义色条 + 紧凑可点击条目；超出 4 条自动折叠，0 待办时不占空间。
 */
export function TodoChips({ items, onOpen }: { items: TodoChip[]; onOpen: (to: string) => void }) {
  const [expanded, setExpanded] = useState(false);
  if (items.length === 0) return null;

  const hasDanger = items.some((item) => item.tone === 'danger');
  const hasOverflow = items.length > MAX_VISIBLE_TODOS;
  const visibleItems = hasOverflow && !expanded ? items.slice(0, MAX_VISIBLE_TODOS) : items;

  return (
    <div
      className={`ui-triage-strip${hasDanger ? ' ui-triage-strip--danger' : ''}`}
      role="region"
      aria-label={zh.overview.attention}
    >
      <div className="ui-triage-strip-head">
        <span className="ui-triage-strip-title">{zh.overview.attention}</span>
        <span className="ui-triage-strip-count">{items.length}</span>
        {hasOverflow ? (
          <button
            type="button"
            className="ui-triage-strip-toggle"
            aria-expanded={expanded}
            onClick={() => setExpanded((prev) => !prev)}
          >
            {expanded
              ? zh.overview.todoCollapse
              : fmt(zh.overview.todoExpandMore, { count: items.length - MAX_VISIBLE_TODOS })}
          </button>
        ) : null}
      </div>
      <div className="ui-triage-strip-items" role="list" aria-label={zh.overview.attention}>
        {visibleItems.map((chip) => (
          <button
            key={chip.id}
            type="button"
            role="listitem"
            data-tone={chip.tone}
            className="ui-triage-chip"
            onClick={() => onOpen(chip.to)}
          >
            <Badge tone={chip.tone} label={chip.badge} dot />
            <span className="ui-triage-name" title={chip.name}>
              {chip.name}
            </span>
            {chip.desc ? <span className="ui-triage-desc">{chip.desc}</span> : null}
            <span className="ui-triage-arrow" aria-hidden="true">
              <Icon name="arrow" size={14} />
            </span>
          </button>
        ))}
      </div>
    </div>
  );
}
