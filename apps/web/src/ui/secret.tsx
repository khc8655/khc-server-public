import { useEffect, useMemo, useState, type ReactNode } from 'react';
import { encode as encodeQr } from 'uqr';

import { Button, Icon, Truncate } from './primitives';
import { zh } from '../i18n/zh';

/* ------------------------------------------------------------- SecretField */

export interface SecretStoredProps {
  kind: 'stored';
  id: string;
  label: string;
  /** 已设置时的掩码，如 ••••3f9a；未设置时为 null */
  maskedValue: string | null;
  editing?: boolean;
  value?: string;
  onChange?: (value: string) => void;
  onReplace?: () => void;
  onCancelEdit?: () => void;
}

export interface SecretOnceProps {
  kind: 'once';
  text: string;
  onDownload?: () => void;
  qrSlot?: ReactNode;
  /** 默认遮挡明文与二维码，点击同一开关同步显隐（#262）。 */
  defaultHidden?: boolean;
}

export interface SecretAgentProps {
  kind: 'agent';
  nodeName: string;
  publicKey: string;
  onCopy?: (value: string) => void;
}

export type SecretFieldProps = SecretStoredProps | SecretOnceProps | SecretAgentProps;

function SecretOnceField({ text, onDownload, qrSlot, defaultHidden = false }: Omit<SecretOnceProps, 'kind'>) {
  const [revealed, setRevealed] = useState(!defaultHidden);
  useEffect(() => {
    setRevealed(!defaultHidden);
  }, [text, defaultHidden]);

  return (
    <div className="ui-secret-once">
      <div className="ui-secret-warning">
        <Icon name="alert" size={14} />
        {zh.secret.onceWarning}
      </div>
      {revealed ? (
        <>
          {qrSlot ? <div className="ui-secret-qr">{qrSlot}</div> : null}
          <div className="ui-secret-code mono">
            <Truncate text={text} mode="none" />
          </div>
        </>
      ) : (
        <div className="ui-secret-code mono ui-muted">••••••••••••••••••••••••</div>
      )}
      <div className="ui-secret-once-actions">
        {defaultHidden ? (
          <Button
            label={revealed ? zh.wireguard.qrHide : zh.wireguard.qrShow}
            size="sm"
            variant="default"
            onClick={() => setRevealed((prev) => !prev)}
          />
        ) : null}
        <CopyButton value={text} label={zh.secret.copy} />
        {onDownload ? (
          <Button label={zh.secret.download} icon="download" size="sm" onClick={onDownload} />
        ) : null}
      </div>
    </div>
  );
}

/** 机密字段三种形态（ui-spec §4.19）：永不在界面回显明文（只显示一次的内容除外）。 */
export function SecretField(props: SecretFieldProps) {
  if (props.kind === 'stored') {
    if (props.editing) {
      return (
        <div className="ui-secret-wrap">
          <input
            id={props.id}
            className="ui-input"
            type="password"
            value={props.value ?? ''}
            autoComplete="new-password"
            aria-label={props.label}
            onChange={(event) => props.onChange?.(event.target.value)}
          />
          <div className="ui-secret-actions">
            <Button
              label={zh.secret.cancelReplace}
              variant="ghost"
              size="sm"
              onClick={() => props.onCancelEdit?.()}
            />
          </div>
        </div>
      );
    }
    return (
      <div className="ui-secret">
        <Icon name="key" size={14} />
        <span className="ui-secret-value">
          {props.maskedValue
            ? `${zh.secret.storedSet} · ${props.maskedValue}`
            : zh.secret.storedSet}
        </span>
        <span className="ui-secret-actions">
          <Button
            label={zh.secret.replace}
            variant="ghost"
            size="sm"
            onClick={() => props.onReplace?.()}
          />
        </span>
      </div>
    );
  }

  if (props.kind === 'once') {
    return (
      <SecretOnceField
        text={props.text}
        onDownload={props.onDownload}
        qrSlot={props.qrSlot}
        defaultHidden={props.defaultHidden}
      />
    );
  }

  return (
    <div className="ui-secret ui-secret-agent">
      <Icon name="shield" size={14} />
      <span className="ui-secret-value">{zh.secret.agentNote.replace('{node}', props.nodeName)}</span>
      <span className="ui-secret-actions">
        <span className="ui-secret-public mono">{zh.secret.publicKey} {props.publicKey}</span>
        <CopyButton value={props.publicKey} label={zh.secret.copy} />
      </span>
    </div>
  );
}

export function CopyButton({
  value,
  label,
  ariaLabel,
  iconOnly = false,
}: {
  value: string;
  label: string;
  iconOnly?: boolean;
  /** 同一区域有多个复制按钮时给读屏区分目标。 */
  ariaLabel?: string;
}) {
  const [copied, setCopied] = useState(false);
  useEffect(() => {
    if (!copied) return;
    const timer = window.setTimeout(() => setCopied(false), 1500);
    return () => window.clearTimeout(timer);
  }, [copied]);
  return (
    <Button
      label={copied ? zh.secret.copied : label}
      ariaLabel={copied ? undefined : ariaLabel}
      icon={copied ? 'check' : 'copy'}
      size="sm"
      variant={iconOnly ? 'ghost' : 'default'}
      iconOnly={iconOnly}
      onClick={() =>
        navigator.clipboard.writeText(value).then(
          () => setCopied(true),
          () => undefined,
        )
      }
    />
  );
}

/** 触发浏览器下载纯文本（.conf 等）。 */
export function downloadTextFile(text: string, filename: string): void {
  const blob = new Blob([text], { type: 'text/plain;charset=utf-8' });
  const url = URL.createObjectURL(blob);
  const anchor = document.createElement('a');
  anchor.href = url;
  anchor.download = filename;
  anchor.click();
  URL.revokeObjectURL(url);
}

/* ---------------------------------------------------------------- CodeBlock */

export function CodeBlock({
  code,
  label,
  copyLabel = zh.secret.codeCopy,
}: {
  code: string;
  label?: string;
  copyLabel?: string;
}) {
  return (
    <div className="ui-code-wrap">
      <div className="ui-code-head">
        {label ? <span className="ui-code-label">{label}</span> : null}
        <CopyButton value={code} label={copyLabel} />
      </div>
      <pre className="ui-code mono">{code}</pre>
    </div>
  );
}

/* ------------------------------------------------------------------- QrCode */

/** 客户端侧 SVG 二维码（零外部请求，固定浅色纯白底保证深色主题也可扫码）。 */
export function QrCode({
  value,
  label,
  size = 196,
}: {
  value: string;
  label: string;
  size?: number;
}) {
  const { viewSize, pathData } = useMemo(() => {
    const matrix = encodeQr(value, { ecc: 'M' });
    const quiet = 2;
    const dim = matrix.size + quiet * 2;
    const segments: string[] = [];
    for (let y = 0; y < matrix.size; y += 1) {
      const row = matrix.data[y];
      if (!row) continue;
      for (let x = 0; x < matrix.size; x += 1) {
        if (row[x]) segments.push(`M${x + quiet} ${y + quiet}h1v1h-1z`);
      }
    }
    return { viewSize: dim, pathData: segments.join('') };
  }, [value]);

  return (
    <div className="ui-qr-frame">
      <svg
        className="ui-qr-svg"
        role="img"
        aria-label={label}
        width={size}
        height={size}
        viewBox={`0 0 ${viewSize} ${viewSize}`}
        shapeRendering="crispEdges"
      >
        <rect fill="var(--qr-bg)" width={viewSize} height={viewSize} />
        <path fill="var(--qr-fg)" d={pathData} />
      </svg>
    </div>
  );
}
