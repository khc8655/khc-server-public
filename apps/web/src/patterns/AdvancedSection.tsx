import { useEffect, useState, type ReactNode } from 'react';

/**
 * 折叠卡：抽屉/表单内的「高级」区，以及运维页底部的日志错误、nftables 实况。
 * 默认收起，点开显示低频字段；`forceOpen` 为 true 时自动展开（例如折叠区校验失败）。
 */
export function AdvancedSection({
  title,
  forceOpen = false,
  count,
  children,
}: {
  title: string;
  forceOpen?: boolean;
  /** 收起态右侧计数 */
  count?: number;
  children: ReactNode;
}) {
  const [open, setOpen] = useState(forceOpen);
  useEffect(() => {
    if (forceOpen) setOpen(true);
  }, [forceOpen]);
  return (
    <div className="ui-advanced">
      <button type="button" className="ui-advanced-toggle" aria-expanded={open} onClick={() => setOpen((v) => !v)}>
        <span className="ui-advanced-caret" aria-hidden="true" />
        {title}
        {count === undefined ? null : <span className="ui-advanced-count">{count}</span>}
      </button>
      {open ? <div className="ui-advanced-body">{children}</div> : null}
    </div>
  );
}
