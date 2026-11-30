import { useEffect, useRef, useState, type KeyboardEvent, type ReactNode } from 'react';
import { Button, Icon, InlineError, Row, Stack } from '../ui';
import { toErrorText } from '../i18n/errors';
import { zh } from '../i18n/zh';

export interface InlineConfirmProps {
  /** 一句完整的话说清楚要做什么 */
  title: string;
  /** 后果说明，每行一句 */
  body?: string | string[];
  confirmLabel: string;
  cancelLabel?: string;
  /** danger：删除/断连等不可逆；warn：可恢复但有影响 */
  tone?: 'danger' | 'warn';
  confirmDisabled?: boolean;
  /** 额外内容（例如「我已了解」勾选） */
  children?: ReactNode;
  onCancel: () => void;
  /** 抛错时错误留在确认区内，不关闭 */
  onConfirm: () => Promise<void> | void;
}

/**
 * 抽屉内的行内二次确认（ui-guidelines §8.3 / §8.11：抽屉内不弹 Dialog）。
 * 打开时聚焦「取消」；Esc 只取消本确认、不关抽屉。
 */
export function InlineConfirm({
  title,
  body,
  confirmLabel,
  cancelLabel,
  tone = 'danger',
  confirmDisabled = false,
  children,
  onCancel,
  onConfirm,
}: InlineConfirmProps) {
  const [pending, setPending] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const rootRef = useRef<HTMLDivElement>(null);
  const lines = body === undefined ? [] : Array.isArray(body) ? body : [body];

  useEffect(() => {
    rootRef.current?.querySelector<HTMLButtonElement>('button')?.focus();
  }, []);

  const confirm = async () => {
    setPending(true);
    setError(null);
    try {
      await onConfirm();
    } catch (err) {
      setError(toErrorText(err, zh.common.actionFailed));
    } finally {
      setPending(false);
    }
  };

  const onKeyDown = (event: KeyboardEvent<HTMLDivElement>) => {
    if (event.key !== 'Escape') return;
    event.stopPropagation();
    event.nativeEvent.stopImmediatePropagation();
    if (!pending) onCancel();
  };

  return (
    <div
      ref={rootRef}
      className={`ui-inline-confirm ui-inline-confirm-${tone}`}
      role="group"
      aria-label={title}
      onKeyDown={onKeyDown}
    >
      <Stack gap={2}>
        <Row gap={2} align="start">
          <span className="ui-inline-confirm-icon">
            <Icon name="alert" size={16} />
          </span>
          <Stack gap={1}>
            <span className="ui-inline-confirm-title">{title}</span>
            {lines.map((line) => (
              <span className="ui-inline-confirm-desc" key={line}>
                {line}
              </span>
            ))}
          </Stack>
        </Row>
        {children}
        {error ? <InlineError message={error} /> : null}
        <Row gap={2} justify="end">
          <Button label={cancelLabel ?? zh.common.cancel} size="sm" disabled={pending} onClick={onCancel} />
          <Button
            label={confirmLabel}
            size="sm"
            variant={tone === 'danger' ? 'danger' : 'primary'}
            loading={pending}
            disabled={confirmDisabled || pending}
            onClick={() => void confirm()}
          />
        </Row>
      </Stack>
    </div>
  );
}
