// @vitest-environment jsdom
import { afterEach, describe, expect, it, vi } from 'vitest';
import { act, cleanup, render, screen } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { ConfirmDialog, Dialog, Drawer } from './overlays';

afterEach(() => {
  vi.useRealTimers();
  cleanup();
});

describe('L3 确认框复用统一输入框', () => {
  it('输入对象名之前禁用确认，完全匹配后放行', async () => {
    const onConfirm = vi.fn(async () => undefined);
    render(
      <ConfirmDialog
        open
        level="L3"
        title="删除节点 node-1？"
        body="此操作不可恢复。"
        confirmLabel="删除节点"
        confirmName="node-1"
        nameLabel="输入节点名 node-1 以确认"
        onCancel={() => undefined}
        onConfirm={onConfirm}
      />,
    );

    const input = screen.getByLabelText('输入节点名 node-1 以确认') as HTMLInputElement;
    expect(input.className).toBe('ui-input');

    const confirm = screen.getByRole('button', { name: '删除节点' }) as HTMLButtonElement;
    expect(confirm.disabled).toBe(true);

    await userEvent.type(input, 'node-1');
    expect(confirm.disabled).toBe(false);

    await userEvent.click(confirm);
    expect(onConfirm).toHaveBeenCalledTimes(1);
  });

  it('省略 nameLabel 时自动生成包含目标名的提示与 placeholder，并忽略首尾空格与大小写', async () => {
    const onConfirm = vi.fn(async () => undefined);
    render(
      <ConfirmDialog
        open
        level="L3"
        title="删除节点 tyo-Edge?"
        body="此操作不可恢复。"
        confirmLabel="删除节点"
        confirmName="tyo-Edge"
        onCancel={() => undefined}
        onConfirm={onConfirm}
      />,
    );

    const input = screen.getByLabelText('请输入「tyo-Edge」以确认') as HTMLInputElement;
    expect(input.getAttribute('placeholder')).toBe('tyo-Edge');
    const confirm = screen.getByRole('button', { name: '删除节点' }) as HTMLButtonElement;
    expect(confirm.disabled).toBe(true);

    await userEvent.type(input, '  TYO-edge ');
    expect(confirm.disabled).toBe(false);
    await userEvent.click(confirm);
    expect(onConfirm).toHaveBeenCalledTimes(1);
  });
});

describe('Drawer / Dialog 关闭退出动画', () => {
  it('Drawer 关闭期间保留 .is-closing 快照，到期卸载；中途重开立即恢复', () => {
    vi.useFakeTimers();
    const { rerender } = render(
      <Drawer open title="编辑规则" onClose={() => undefined} exitDurationMs={120}>
        <p>规则表单内容</p>
      </Drawer>,
    );

    expect(screen.getByRole('dialog', { name: '编辑规则' })).toBeTruthy();

    // 关闭：立即进入 .is-closing，冻结内容并移出无障碍对话框角色
    rerender(
      <Drawer open={false} title="已清空" onClose={() => undefined} exitDurationMs={120}>
        <p>空内容</p>
      </Drawer>,
    );
    expect(screen.queryByRole('dialog')).toBeNull();
    const closingDrawer = document.body.querySelector('.ui-drawer.is-closing');
    expect(closingDrawer).toBeTruthy();
    expect(closingDrawer?.getAttribute('aria-hidden')).toBe('true');
    expect(closingDrawer?.textContent).toContain('规则表单内容');

    // 中途于 60ms 重开：取消退出并立刻恢复交互态
    act(() => {
      vi.advanceTimersByTime(60);
    });
    rerender(
      <Drawer open title="重新打开" onClose={() => undefined} exitDurationMs={120}>
        <p>新内容</p>
      </Drawer>,
    );
    expect(document.body.querySelector('.ui-drawer.is-closing')).toBeNull();
    expect(screen.getByRole('dialog', { name: '重新打开' }).textContent).toContain('新内容');

    // 再次关闭并走完 120ms：彻底卸载
    rerender(
      <Drawer open={false} title="重新打开" onClose={() => undefined} exitDurationMs={120}>
        <p>新内容</p>
      </Drawer>,
    );
    expect(document.body.querySelector('.ui-drawer.is-closing')).toBeTruthy();
    act(() => {
      vi.advanceTimersByTime(120);
    });
    expect(document.body.querySelector('.ui-drawer')).toBeNull();
  });

  it('Dialog 关闭期间保留 .is-closing 状态并于到期后卸载', () => {
    vi.useFakeTimers();
    const { rerender } = render(
      <Dialog open title="确认" onClose={() => undefined} footer={<button type="button">确定</button>} exitDurationMs={120}>
        <p>操作不可撤销</p>
      </Dialog>,
    );

    rerender(
      <Dialog open={false} title="确认" onClose={() => undefined} footer={<button type="button">确定</button>} exitDurationMs={120}>
        <p>操作不可撤销</p>
      </Dialog>,
    );
    expect(screen.queryByRole('dialog')).toBeNull();
    const closingDialog = document.body.querySelector('.ui-dialog.is-closing');
    expect(closingDialog).toBeTruthy();
    expect(closingDialog?.textContent).toContain('操作不可撤销');

    act(() => {
      vi.advanceTimersByTime(120);
    });
    expect(document.body.querySelector('.ui-dialog')).toBeNull();
  });
});
