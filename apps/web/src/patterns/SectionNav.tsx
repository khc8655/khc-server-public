import type { ReactNode } from 'react';

/** 页内分区：左侧目录 + 右侧内容，样式与主机页目录一致；窄屏折成顶部换行分段。 */
export function SectionNav<T extends string>({
  label,
  items,
  value,
  onChange,
  children,
}: {
  label: string;
  items: ReadonlyArray<{ value: T; label: string }>;
  value: T;
  onChange: (value: T) => void;
  children: ReactNode;
}) {
  return (
    <div className="ui-ops-layout">
      <nav className="ui-ops-nav" aria-label={label}>
        <div className="ui-ops-nav-group">
          {items.map((item) => (
            <button
              key={item.value}
              type="button"
              className={`ui-ops-nav-item${value === item.value ? ' is-active' : ''}`}
              aria-pressed={value === item.value}
              onClick={() => onChange(item.value)}
            >
              {item.label}
            </button>
          ))}
        </div>
      </nav>
      <div className="ui-ops-main">{children}</div>
    </div>
  );
}
