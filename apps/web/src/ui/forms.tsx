import {
  useEffect,
  useId,
  useLayoutEffect,
  useRef,
  useState,
  type ReactNode,
  type WheelEvent,
} from 'react';
import { createPortal } from 'react-dom';
import type { IconName } from './icons';
import { Icon } from './primitives';
import { useOverlayLayer } from './overlayStack';
import { zh } from '../i18n/zh';

function blurFocusedNumberInput(element: Element | null) {
  if (
    element instanceof HTMLInputElement &&
    element.type === 'number' &&
    document.activeElement === element
  ) {
    element.blur();
  }
}

function blurNumberInputOnWheel(event: WheelEvent<HTMLInputElement>) {
  blurFocusedNumberInput(event.currentTarget);
}

/** 禁止鼠标滚轮误改任何聚焦状态的数字输入框（如端口），同时保持页面/抽屉正常滚动。 */
export function installNumberWheelGuard(doc: Document = document): () => void {
  const onWheel = () => {
    blurFocusedNumberInput(doc.activeElement);
  };
  doc.addEventListener('wheel', onWheel, { capture: true, passive: true });
  return () => doc.removeEventListener('wheel', onWheel, { capture: true });
}

/* ---------------------------------------------------------------- Field */

export interface FieldProps {
  id: string;
  label: string;
  optional?: boolean;
  required?: boolean;
  help?: string;
  error?: string;
  variant?: 'stack' | 'row';
  children: ReactNode;
}

/** 字段容器：Label → 控件 → 帮助或错误（错误优先，ui-spec §4.16）。 */
export function Field({
  id,
  label,
  optional = false,
  required = false,
  help,
  error,
  variant = 'stack',
  children,
}: FieldProps) {
  if (variant === 'row') {
    return (
      <div className="ui-field-row">
        <div className="ui-field-row-text">
          <span className="ui-field-label">{label}</span>
          {help ? <span className="ui-field-help">{help}</span> : null}
          {error ? (
            <span className="ui-field-error" role="alert">
              {error}
            </span>
          ) : null}
        </div>
        <div className="ui-field-row-control">{children}</div>
      </div>
    );
  }
  return (
    <div className="ui-field">
      <label className={`ui-field-label${required ? ' is-required' : ''}`} htmlFor={id}>
        {label}
        {optional ? <span className="ui-field-optional">{zh.common.optional}</span> : null}
      </label>
      {children}
      {error ? (
        <span className="ui-field-error" id={`${id}-error`} role="alert">
          {error}
        </span>
      ) : help ? (
        <span className="ui-field-help" id={`${id}-help`}>
          {help}
        </span>
      ) : null}
    </div>
  );
}

/* ------------------------------------------------------------ TextInput */

export interface TextInputProps {
  id: string;
  value: string;
  onChange: (value: string) => void;
  type?: 'text' | 'password' | 'email' | 'url' | 'date';
  mono?: boolean;
  suffix?: string;
  suffixIcon?: IconName;
  placeholder?: string;
  readOnly?: boolean;
  disabled?: boolean;
  disabledReason?: string;
  invalid?: boolean;
  autoComplete?: string;
  inputMode?: 'text' | 'numeric' | 'decimal' | 'url';
  list?: string;
  name?: string;
  ariaLabel?: string;
  onBlur?: () => void;
}

export function TextInput({
  id,
  value,
  onChange,
  type = 'text',
  mono = false,
  suffix,
  suffixIcon,
  placeholder,
  readOnly = false,
  disabled = false,
  disabledReason,
  invalid = false,
  autoComplete,
  inputMode,
  list,
  name,
  ariaLabel,
  onBlur,
}: TextInputProps) {
  return (
    <div
      className={[
        'ui-input-wrap',
        mono ? 'is-mono' : '',
        invalid ? 'is-invalid' : '',
        readOnly ? 'is-readonly' : '',
        disabled ? 'is-disabled' : '',
      ]
        .filter(Boolean)
        .join(' ')}
      title={disabled && disabledReason ? disabledReason : undefined}
    >
      <input
        id={id}
        name={name}
        className="ui-input"
        type={type}
        value={value}
        placeholder={placeholder}
        readOnly={readOnly}
        disabled={disabled}
        autoComplete={autoComplete}
        inputMode={inputMode}
        list={list}
        aria-label={ariaLabel}
        aria-invalid={invalid || undefined}
        aria-describedby={invalid ? `${id}-error` : undefined}
        onChange={(event) => onChange(event.target.value)}
        onWheel={blurNumberInputOnWheel}
        onBlur={onBlur}
      />
      {suffix ? <span className="ui-input-suffix">{suffix}</span> : null}
      {suffixIcon ? (
        <span className="ui-input-suffix">
          <Icon name={suffixIcon} size={14} />
        </span>
      ) : null}
    </div>
  );
}

/* ---------------------------------------------------------- NumberInput */

export interface NumberInputProps {
  id: string;
  value: number | null;
  onChange: (value: number | null) => void;
  min?: number;
  max?: number;
  step?: number;
  suffix?: string;
  placeholder?: string;
  disabled?: boolean;
  disabledReason?: string;
  invalid?: boolean;
}

export function NumberInput({
  id,
  value,
  onChange,
  min,
  max,
  step,
  suffix,
  placeholder,
  disabled = false,
  disabledReason,
  invalid = false,
}: NumberInputProps) {
  return (
    <div
      className={[
        'ui-input-wrap',
        invalid ? 'is-invalid' : '',
        disabled ? 'is-disabled' : '',
      ]
        .filter(Boolean)
        .join(' ')}
      title={disabled && disabledReason ? disabledReason : undefined}
    >
      <input
        id={id}
        className="ui-input ui-input-number"
        type="number"
        value={value === null ? '' : String(value)}
        min={min}
        max={max}
        step={step}
        placeholder={placeholder}
        disabled={disabled}
        aria-invalid={invalid || undefined}
        onChange={(event) => {
          const raw = event.target.value;
          onChange(raw === '' ? null : Number(raw));
        }}
        onWheel={blurNumberInputOnWheel}
        onBlur={() => {
          if (value === null) return;
          if (min !== undefined && value < min) onChange(min);
          if (max !== undefined && value > max) onChange(max);
        }}
      />
      {suffix ? <span className="ui-input-suffix">{suffix}</span> : null}
    </div>
  );
}

/* ------------------------------------------------------------ PortInput */

export interface PortInputProps {
  id: string;
  value: number | null;
  protocol: 'tcp' | 'udp';
  onChange: (value: number | null) => void;
  onProtocolChange: (protocol: 'tcp' | 'udp') => void;
  placeholder?: string;
  invalid?: boolean;
  disabled?: boolean;
}

export function PortInput({
  id,
  value,
  protocol,
  onChange,
  onProtocolChange,
  placeholder,
  invalid = false,
  disabled = false,
}: PortInputProps) {
  return (
    <div className={`ui-input-wrap${invalid ? ' is-invalid' : ''}`}>
      <input
        id={id}
        className="ui-input ui-input-number"
        type="number"
        min={1}
        max={65535}
        value={value === null ? '' : String(value)}
        placeholder={placeholder}
        disabled={disabled}
        aria-invalid={invalid || undefined}
        onChange={(event) => {
          const raw = event.target.value;
          onChange(raw === '' ? null : Number(raw));
        }}
        onWheel={blurNumberInputOnWheel}
      />
      <select
        className="ui-input-protocol"
        aria-label="协议"
        value={protocol}
        disabled={disabled}
        onChange={(event) => onProtocolChange(event.target.value === 'udp' ? 'udp' : 'tcp')}
      >
        <option value="tcp">tcp</option>
        <option value="udp">udp</option>
      </select>
    </div>
  );
}

/* --------------------------------------------------------------- Select */

export interface SelectOption {
  value: string;
  label: string;
  description?: string;
  disabled?: boolean;
}

export interface SelectProps {
  id: string;
  value: string;
  options: SelectOption[];
  onChange: (value: string) => void;
  placeholder?: string;
  disabled?: boolean;
  invalid?: boolean;
  ariaLabel?: string;
}

export function Select({
  id,
  value,
  options,
  onChange,
  placeholder,
  disabled = false,
  invalid = false,
  ariaLabel,
}: SelectProps) {
  return (
    <div className={`ui-input-wrap ui-select-wrap${invalid ? ' is-invalid' : ''}`}>
      <select
        id={id}
        className="ui-input ui-select"
        value={value}
        disabled={disabled}
        aria-label={ariaLabel}
        aria-invalid={invalid || undefined}
        onChange={(event) => onChange(event.target.value)}
      >
        {placeholder ? <option value="">{placeholder}</option> : null}
        {options.map((option) => (
          <option key={option.value} value={option.value} disabled={option.disabled} title={option.description}>
            {option.label}
          </option>
        ))}
      </select>
      <span className="ui-select-caret" aria-hidden="true">
        <Icon name="arrow" size={14} />
      </span>
    </div>
  );
}

/* ----------------------------------------------------------- ComboInput */

export interface ComboOption {
  value: string;
  label?: string;
  description?: string;
}

export interface ComboInputProps {
  id: string;
  value: string;
  options: readonly ComboOption[];
  onChange: (value: string) => void;
  placeholder?: string;
  mono?: boolean;
  inputMode?: 'text' | 'numeric' | 'decimal' | 'url';
  disabled?: boolean;
  disabledReason?: string;
  readOnly?: boolean;
  invalid?: boolean;
  autoComplete?: string;
  ariaLabel?: string;
  toggleAriaLabel?: string;
  emptyText?: string;
  onBlur?: () => void;
}

/**
 * 可直接输入 + 可点击下拉选择的轻量组合输入框（ui-spec §4）：
 * 不依赖浏览器原生 datalist，确保存在默认值时点下拉仍能看到全部可选项。
 */
export function ComboInput({
  id,
  value,
  options,
  onChange,
  placeholder,
  mono = false,
  inputMode,
  disabled = false,
  disabledReason,
  readOnly = false,
  invalid = false,
  autoComplete = 'off',
  ariaLabel,
  toggleAriaLabel,
  emptyText,
  onBlur,
}: ComboInputProps) {
  const [open, setOpen] = useState(false);
  const [filterOnType, setFilterOnType] = useState(false);
  const [activeIndex, setActiveIndex] = useState(-1);
  const [pos, setPos] = useState<{ top: number; left: number; width: number } | null>(null);
  const anchorRef = useRef<HTMLDivElement | null>(null);
  const inputRef = useRef<HTMLInputElement | null>(null);
  const menuRef = useRef<HTMLDivElement | null>(null);
  const listboxId = useId();

  const hasDropdown = !disabled && !readOnly && (options.length > 0 || Boolean(emptyText));
  const query = filterOnType ? value.trim().toLowerCase() : '';
  const visibleOptions = query
    ? options.filter((opt) => {
        const hay = `${opt.value} ${opt.label ?? ''} ${opt.description ?? ''}`.toLowerCase();
        return hay.includes(query);
      })
    : options;

  useEffect(() => {
    if (!open) {
      setFilterOnType(false);
      setActiveIndex(-1);
      return;
    }
    const onPointerDown = (event: MouseEvent) => {
      const target = event.target as Node | null;
      if (!target) return;
      if (anchorRef.current?.contains(target) || menuRef.current?.contains(target)) return;
      setOpen(false);
    };
    document.addEventListener('mousedown', onPointerDown);
    return () => document.removeEventListener('mousedown', onPointerDown);
  }, [open]);

  useLayoutEffect(() => {
    if (!open || !anchorRef.current || !menuRef.current) return;
    const updatePos = () => {
      const anchor = anchorRef.current;
      const menu = menuRef.current;
      if (!anchor || !menu) return;
      const rect = anchor.getBoundingClientRect();
      const width = Math.max(rect.width, 180);
      const height = menu.offsetHeight || 220;
      const gap = 4;
      const margin = 8;
      const left = Math.min(Math.max(margin, rect.left), window.innerWidth - width - margin);
      let top = rect.bottom + gap;
      if (top + height > window.innerHeight - margin) {
        top = Math.max(margin, rect.top - height - gap);
      }
      setPos({ top, left, width });
    };
    updatePos();
    const onViewportChange = (event: Event) => {
      if (event.target instanceof Node && menuRef.current?.contains(event.target)) return;
      setOpen(false);
    };
    window.addEventListener('scroll', onViewportChange, true);
    window.addEventListener('resize', onViewportChange);
    return () => {
      window.removeEventListener('scroll', onViewportChange, true);
      window.removeEventListener('resize', onViewportChange);
    };
  }, [open, visibleOptions.length]);

  useOverlayLayer(open, () => setOpen(false));

  const pickOption = (option: ComboOption) => {
    onChange(option.value);
    setOpen(false);
    setFilterOnType(false);
    setActiveIndex(-1);
    inputRef.current?.focus();
  };

  return (
    <div
      ref={anchorRef}
      className={[
        'ui-input-wrap',
        'ui-combo-wrap',
        mono ? 'is-mono' : '',
        invalid ? 'is-invalid' : '',
        readOnly ? 'is-readonly' : '',
        disabled ? 'is-disabled' : '',
      ]
        .filter(Boolean)
        .join(' ')}
      title={disabled && disabledReason ? disabledReason : undefined}
    >
      <input
        ref={inputRef}
        id={id}
        className="ui-input"
        type="text"
        role="combobox"
        aria-autocomplete="list"
        aria-expanded={open}
        aria-controls={open ? listboxId : undefined}
        value={value}
        placeholder={placeholder}
        readOnly={readOnly}
        disabled={disabled}
        autoComplete={autoComplete}
        inputMode={inputMode}
        aria-label={ariaLabel}
        aria-invalid={invalid || undefined}
        aria-describedby={invalid ? `${id}-error` : undefined}
        onFocus={() => {
          if (hasDropdown && options.length > 0) setOpen(true);
        }}
        onClick={() => {
          if (hasDropdown && options.length > 0 && !open) setOpen(true);
        }}
        onChange={(event) => {
          onChange(event.target.value);
          setFilterOnType(true);
          setActiveIndex(-1);
          if (hasDropdown) setOpen(true);
        }}
        onKeyDown={(event) => {
          if (!open) {
            if (event.key === 'ArrowDown' && hasDropdown) {
              event.preventDefault();
              setFilterOnType(false);
              setOpen(true);
            }
            return;
          }
          if (event.key === 'ArrowDown') {
            event.preventDefault();
            if (visibleOptions.length > 0) {
              setActiveIndex((prev) => (prev + 1) % visibleOptions.length);
            }
          } else if (event.key === 'ArrowUp') {
            event.preventDefault();
            if (visibleOptions.length > 0) {
              setActiveIndex((prev) => (prev <= 0 ? visibleOptions.length - 1 : prev - 1));
            }
          } else if (event.key === 'Enter' && activeIndex >= 0 && visibleOptions[activeIndex]) {
            event.preventDefault();
            pickOption(visibleOptions[activeIndex]!);
          } else if (event.key === 'Tab') {
            setOpen(false);
          }
        }}
        onBlur={() => {
          onBlur?.();
        }}
      />
      {hasDropdown ? (
        <button
          type="button"
          className="ui-combo-toggle"
          aria-label={toggleAriaLabel ?? (ariaLabel ? `${ariaLabel}候选项` : '展开可选项')}
          aria-expanded={open}
          tabIndex={-1}
          onMouseDown={(event) => event.preventDefault()}
          onClick={() => {
            setFilterOnType(false);
            setOpen((prev) => !prev);
            inputRef.current?.focus();
          }}
        >
          <span className="ui-combo-caret" aria-hidden="true">
            <Icon name="arrow" size={14} />
          </span>
        </button>
      ) : null}
      {open && hasDropdown
        ? createPortal(
            <div
              ref={menuRef}
              id={listboxId}
              role="listbox"
              aria-label={ariaLabel ?? toggleAriaLabel ?? '可选项'}
              className="ui-combo-menu"
              style={
                pos
                  ? { top: pos.top, left: pos.left, minWidth: pos.width }
                  : { top: -9999, left: -9999 }
              }
            >
              {visibleOptions.length === 0 ? (
                <div className="ui-combo-empty">{emptyText || '没有匹配的可选项，可直接输入'}</div>
              ) : (
                visibleOptions.map((option, index) => {
                  const selected = option.value === value;
                  const active = index === activeIndex;
                  return (
                    <button
                      key={`${option.value}:${index}`}
                      type="button"
                      role="option"
                      aria-selected={selected}
                      className={`ui-combo-item${selected ? ' is-selected' : ''}${active ? ' is-active' : ''}`}
                      onMouseDown={(event) => event.preventDefault()}
                      onClick={() => pickOption(option)}
                    >
                      <span className="ui-combo-item-label mono">
                        {option.label ?? option.value}
                      </span>
                      {option.description ? (
                        <span className="ui-combo-item-desc">{option.description}</span>
                      ) : null}
                    </button>
                  );
                })
              )}
            </div>,
            document.body,
          )
        : null}
    </div>
  );
}

/* ------------------------------------------------------- PortComboInput */

export interface PortComboInputProps {
  id: string;
  value: number | null;
  options: readonly ComboOption[];
  onChange: (value: number | null) => void;
  min?: number;
  max?: number;
  placeholder?: string;
  disabled?: boolean;
  disabledReason?: string;
  invalid?: boolean;
  ariaLabel?: string;
  toggleAriaLabel?: string;
  emptyText?: string;
}

/** 端口组合输入框：直接输数字 + 点下拉挑开放空闲/活跃端口。 */
export function PortComboInput({
  id,
  value,
  options,
  onChange,
  min = 1,
  max = 65535,
  placeholder,
  disabled = false,
  disabledReason,
  invalid = false,
  ariaLabel,
  toggleAriaLabel,
  emptyText,
}: PortComboInputProps) {
  return (
    <ComboInput
      id={id}
      value={value === null ? '' : String(value)}
      options={options}
      mono
      inputMode="numeric"
      placeholder={placeholder}
      disabled={disabled}
      disabledReason={disabledReason}
      invalid={invalid}
      ariaLabel={ariaLabel}
      toggleAriaLabel={toggleAriaLabel}
      emptyText={emptyText}
      onChange={(raw) => {
        const trimmed = raw.trim();
        if (!trimmed) {
          onChange(null);
          return;
        }
        if (/^\d+$/.test(trimmed)) {
          onChange(Number(trimmed));
        }
      }}
      onBlur={() => {
        if (value === null) return;
        if (value < min) onChange(min);
        else if (value > max) onChange(max);
      }}
    />
  );
}

/* ---------------------------------------------------------- HostPortRow */

/**
 * 统一「地址 + 端口」同行两栏布局（左宽右窄；≤639px 自动单列堆叠）。
 */
export function HostPortRow({
  host,
  port,
  footer,
}: {
  host: ReactNode;
  port: ReactNode;
  footer?: ReactNode;
}) {
  return (
    <div className="ui-host-port-group">
      <div className="ui-host-port-row">
        <div className="ui-host-port-host">{host}</div>
        <div className="ui-host-port-port">{port}</div>
      </div>
      {footer ? <div className="ui-host-port-footer">{footer}</div> : null}
    </div>
  );
}

/* ------------------------------------------------------------ Segmented */

export interface SegmentedOption {
  value: string;
  label: string;
}

export function Segmented({
  value,
  options,
  onChange,
  ariaLabel,
}: {
  value: string;
  options: SegmentedOption[];
  onChange: (value: string) => void;
  ariaLabel: string;
}) {
  return (
    <div className="ui-seg" role="group" aria-label={ariaLabel}>
      {options.map((option) => (
        <button
          key={option.value}
          type="button"
          className={`ui-seg-item${option.value === value ? ' is-active' : ''}`}
          aria-pressed={option.value === value}
          onClick={() => onChange(option.value)}
        >
          {option.label}
        </button>
      ))}
    </div>
  );
}

/* --------------------------------------------------------------- Toggle */

export function Toggle({
  checked,
  onChange,
  label,
  disabled = false,
  disabledReason,
}: {
  checked: boolean;
  onChange: (checked: boolean) => void;
  label: string;
  disabled?: boolean;
  disabledReason?: string;
}) {
  return (
    <button
      type="button"
      role="switch"
      aria-checked={checked}
      aria-label={label}
      className={`ui-toggle${checked ? ' is-on' : ''}`}
      disabled={disabled}
      title={disabled && disabledReason ? disabledReason : undefined}
      onClick={() => onChange(!checked)}
    >
      <span className="ui-toggle-knob" aria-hidden="true" />
    </button>
  );
}

/* ------------------------------------------------------------- Checkbox */

export function Checkbox({
  checked,
  onChange,
  label,
  description,
  disabled = false,
}: {
  checked: boolean;
  onChange: (checked: boolean) => void;
  label: string;
  description?: string;
  disabled?: boolean;
}) {
  const id = useId();
  return (
    <label className="ui-checkbox" htmlFor={id}>
      <input
        id={id}
        type="checkbox"
        checked={checked}
        disabled={disabled}
        onChange={(event) => onChange(event.target.checked)}
      />
      <span className="ui-checkbox-box" aria-hidden="true">
        {checked ? <Icon name="check" size={14} /> : null}
      </span>
      <span className="ui-checkbox-text">
        <span className="ui-checkbox-label">{label}</span>
        {description ? <span className="ui-checkbox-desc">{description}</span> : null}
      </span>
    </label>
  );
}

/* -------------------------------------------------------------- Textarea */

export interface TextareaProps {
  id: string;
  value: string;
  onChange: (value: string) => void;
  rows?: number;
  mono?: boolean;
  placeholder?: string;
  invalid?: boolean;
  disabled?: boolean;
  readOnly?: boolean;
}

export function Textarea({
  id,
  value,
  onChange,
  rows = 6,
  mono = false,
  placeholder,
  invalid = false,
  disabled = false,
  readOnly = false,
}: TextareaProps) {
  return (
    <textarea
      id={id}
      className={`ui-textarea${mono ? ' is-mono' : ''}${invalid ? ' is-invalid' : ''}`}
      rows={rows}
      value={value}
      placeholder={placeholder}
      disabled={disabled}
      readOnly={readOnly}
      aria-invalid={invalid || undefined}
      onChange={(event) => onChange(event.target.value)}
    />
  );
}

/* ----------------------------------------------------------- SearchInput */

export function SearchInput({
  value,
  onChange,
  placeholder,
  ariaLabel,
}: {
  value: string;
  onChange: (value: string) => void;
  placeholder: string;
  ariaLabel?: string;
}) {
  return (
    <div className="ui-search">
      <input
        className="ui-search-input"
        type="search"
        value={value}
        placeholder={placeholder}
        aria-label={ariaLabel ?? placeholder}
        onChange={(event) => onChange(event.target.value)}
        onKeyDown={(event) => {
          // 有内容时 Esc 只清空，不再冒泡关掉外层抽屉（DS-03）；空时交给外层。
          if (event.key === 'Escape' && value !== '') {
            event.preventDefault();
            event.stopPropagation();
            onChange('');
          }
        }}
      />
    </div>
  );
}

/* ------------------------------------------------------------ FilterChip */

export function FilterChip({
  label,
  active,
  onClick,
}: {
  label: string;
  active: boolean;
  onClick: () => void;
}) {
  return (
    <button
      type="button"
      className={`ui-filter${active ? ' is-on' : ''}`}
      aria-pressed={active}
      onClick={onClick}
    >
      {label}
      {active ? <Icon name="x" size={14} /> : null}
    </button>
  );
}
