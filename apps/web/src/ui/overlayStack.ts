import { useEffect, useRef } from 'react';

/**
 * 最小浮层栈（DS-03）：Drawer / Dialog / Menu / 命令面板打开时入栈，
 * Esc 只交给栈顶处理，焦点陷阱也只在栈顶生效。
 * 组件内部自己处理过 Esc 的控件（SearchInput 清空、行内确认取消）调用 stopPropagation，
 * 事件就不会到达这里的 document 监听。
 */
interface Layer {
  id: number;
  onEscape: () => void;
}

const stack: Layer[] = [];
let nextId = 1;
let listening = false;

function onKeyDown(event: KeyboardEvent) {
  if (event.key !== 'Escape' || event.defaultPrevented) return;
  const top = stack[stack.length - 1];
  if (!top) return;
  event.preventDefault();
  top.onEscape();
}

function ensureListener() {
  if (listening || typeof document === 'undefined') return;
  document.addEventListener('keydown', onKeyDown);
  listening = true;
}

export function isTopLayer(id: number): boolean {
  return stack.length > 0 && stack[stack.length - 1]!.id === id;
}

/** 测试/调试用：当前栈深。 */
export function overlayDepth(): number {
  return stack.length;
}

/**
 * 打开期间把浮层压栈；返回本层 id（用于 isTopLayer 判断焦点陷阱是否生效）。
 * onEscape 每次渲染都取最新值，不需要 useCallback。
 */
export function useOverlayLayer(open: boolean, onEscape: () => void): { current: number } {
  const idRef = useRef(0);
  const escRef = useRef(onEscape);
  escRef.current = onEscape;
  useEffect(() => {
    if (!open) return;
    ensureListener();
    const layer: Layer = { id: nextId++, onEscape: () => escRef.current() };
    idRef.current = layer.id;
    stack.push(layer);
    return () => {
      const index = stack.indexOf(layer);
      if (index >= 0) stack.splice(index, 1);
    };
  }, [open]);
  return idRef;
}
