// @vitest-environment jsdom
import { afterEach, describe, expect, it, vi } from 'vitest';
import { cleanup, fireEvent, render, screen } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { useState } from 'react';
import { Table, type ColumnDef } from './table';
import { Drawer, MenuButton } from './overlays';
import { SearchInput } from './forms';
import { Truncate, placeTooltip } from './primitives';
import { action } from '../registry/actions';

afterEach(cleanup);

interface Row {
  id: string;
  name: string;
}

const columns: ColumnDef<Row>[] = [
  { key: 'name', type: 'name', header: '名称', value: (row) => row.name },
  { key: 'actions', type: 'actions', header: '' },
];

describe('表格行内 ⋯ 的键盘行为（DS-02）', () => {
  it('在 ⋯ 上按 Enter 打开菜单，不触发行抽屉', async () => {
    const onRowOpen = vi.fn();
    render(
      <Table<Row>
        rows={[{ id: 'a', name: 'alpha' }]}
        columns={columns}
        rowKey={(row) => row.id}
        onRowOpen={onRowOpen}
        rowActions={() => [action('hostOps.keyRemove')]}
        objectLabel="对象"
        empty={{ icon: 'key', title: '空' }}
      />,
    );
    const more = screen.getAllByRole('button', { name: '更多操作' })[0]!;
    more.focus();
    await userEvent.keyboard('{Enter}');
    expect(onRowOpen).not.toHaveBeenCalled();
    expect(screen.getByRole('menu')).toBeTruthy();
  });

  it('行本身按 Enter 仍打开行', async () => {
    const onRowOpen = vi.fn();
    const { container } = render(
      <Table<Row>
        rows={[{ id: 'a', name: 'alpha' }]}
        columns={columns}
        rowKey={(row) => row.id}
        onRowOpen={onRowOpen}
        objectLabel="对象"
        empty={{ icon: 'key', title: '空' }}
      />,
    );
    const tr = container.querySelector('tr.ui-tr') as HTMLElement;
    tr.focus();
    fireEvent.keyDown(tr, { key: 'Enter' });
    expect(onRowOpen).toHaveBeenCalledTimes(1);
  });
});

describe('Esc 只关最上层（DS-03）', () => {
  it('抽屉里开着菜单：第一次 Esc 关菜单，第二次才关抽屉', async () => {
    const onClose = vi.fn();
    render(
      <Drawer open title="抽屉" onClose={onClose}>
        <MenuButton label="更多" items={[{ id: 'x', label: '动作' }]} onSelect={() => undefined} />
      </Drawer>,
    );
    await userEvent.click(screen.getByRole('button', { name: '更多' }));
    expect(screen.getByRole('menu')).toBeTruthy();
    await userEvent.keyboard('{Escape}');
    expect(screen.queryByRole('menu')).toBeNull();
    expect(onClose).not.toHaveBeenCalled();
    await userEvent.keyboard('{Escape}');
    expect(onClose).toHaveBeenCalledTimes(1);
  });

  it('抽屉里的搜索框有内容时 Esc 只清空', async () => {
    const onClose = vi.fn();
    function Harness() {
      const [value, setValue] = useState('abc');
      return (
        <Drawer open title="抽屉" onClose={onClose}>
          <SearchInput value={value} onChange={setValue} placeholder="搜索" />
        </Drawer>
      );
    }
    render(<Harness />);
    const input = screen.getByPlaceholderText('搜索') as HTMLInputElement;
    input.focus();
    await userEvent.keyboard('{Escape}');
    expect(input.value).toBe('');
    expect(onClose).not.toHaveBeenCalled();
    await userEvent.keyboard('{Escape}');
    expect(onClose).toHaveBeenCalledTimes(1);
  });
});

describe('Truncate 仅在真正截断时可聚焦（DS-09）', () => {
  it('没截断时不进 Tab 序列', () => {
    const { container } = render(<Truncate text="short" />);
    expect(container.querySelector('.ui-truncate')?.getAttribute('tabindex')).toBeNull();
  });

  it('截断时可聚焦；focusable=false 时不可聚焦', () => {
    const sw = vi.spyOn(HTMLElement.prototype, 'scrollWidth', 'get').mockReturnValue(300);
    const cw = vi.spyOn(HTMLElement.prototype, 'clientWidth', 'get').mockReturnValue(100);
    const { container, rerender } = render(<Truncate text="a very long text" />);
    expect(container.querySelector('.ui-truncate')?.getAttribute('tabindex')).toBe('0');
    rerender(<Truncate text="a very long text" focusable={false} />);
    expect(container.querySelector('.ui-truncate')?.getAttribute('tabindex')).toBeNull();
    sw.mockRestore();
    cw.mockRestore();
  });

  it('提示框贴右边/底边时翻转进视口（render #9）', () => {
    const viewport = { width: 1000, height: 800 };
    expect(placeTooltip({ left: 950, top: 100, bottom: 120 }, { width: 200, height: 30 }, viewport)).toEqual({
      x: 792,
      y: 126,
    });
    expect(placeTooltip({ left: 10, top: 780, bottom: 796 }, { width: 100, height: 40 }, viewport)).toEqual({
      x: 10,
      y: 734,
    });
  });
});
