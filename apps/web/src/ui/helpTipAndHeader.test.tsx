// @vitest-environment jsdom
import { afterEach, describe, expect, it, vi } from 'vitest';
import { act, cleanup, fireEvent, render, screen } from '@testing-library/react';
import { Card } from './card';
import { HelpTip } from './primitives';
import { PageHeader } from './shell';
import { action } from '../registry/actions';

afterEach(() => {
  vi.useRealTimers();
  cleanup();
});

describe('HelpTip', () => {
  it('supports hover open/close and click pin + Escape/outside dismiss', () => {
    vi.useFakeTimers();
    render(
      <div>
        <HelpTip content="详细说明内容" label="示例说明" />
        <button type="button">外部区域</button>
      </div>,
    );

    const trigger = screen.getByRole('button', { name: '示例说明' });
    expect(screen.queryByRole('tooltip')).toBeNull();

    // Hover opens after 120ms anti-flicker delay, mouseLeave closes when unpinned
    fireEvent.mouseEnter(trigger);
    expect(screen.queryByRole('tooltip')).toBeNull();
    act(() => {
      vi.advanceTimersByTime(130);
    });
    expect(screen.getByRole('tooltip').textContent).toBe('详细说明内容');
    fireEvent.mouseLeave(trigger);
    expect(screen.queryByRole('tooltip')).toBeNull();

    // Click pins tooltip open even after mouseLeave
    fireEvent.click(trigger);
    expect(trigger.getAttribute('aria-expanded')).toBe('true');
    fireEvent.mouseLeave(trigger);
    expect(screen.getByRole('tooltip').textContent).toBe('详细说明内容');

    // Escape closes pinned tooltip
    fireEvent.keyDown(document, { key: 'Escape' });
    expect(screen.queryByRole('tooltip')).toBeNull();
    expect(trigger.getAttribute('aria-expanded')).toBe('false');

    // Outside mousedown closes pinned tooltip
    fireEvent.click(trigger);
    expect(screen.getByRole('tooltip')).toBeTruthy();
    fireEvent.mouseDown(screen.getByRole('button', { name: '外部区域' }));
    expect(screen.queryByRole('tooltip')).toBeNull();
  });

  it('Card renders HelpTip beside title when help prop is provided', () => {
    render(
      <Card title="节点配置" help="节点接入方式与位置在此维护。">
        <span>内容</span>
      </Card>,
    );

    const trigger = screen.getByRole('button', { name: '节点配置说明' });
    expect(screen.queryByText('节点接入方式与位置在此维护。')).toBeNull();
    fireEvent.click(trigger);
    expect(screen.getByRole('tooltip').textContent).toBe('节点接入方式与位置在此维护。');
  });
});

describe('PageHeader button sizing & framing', () => {
  it('renders primary, secondary, and moreActions buttons at uniform md size with bordered more button', () => {
    render(
      <PageHeader
        title="网络"
        primaryAction={action('peer.create')}
        secondaryActions={[action('wg.interface.update')]}
        moreActions={[action('wg.apply')]}
        onAction={() => undefined}
      />,
    );

    const primary = screen.getByRole('button', { name: /添加 Peer/ });
    const secondary = screen.getByRole('button', { name: /接口设置/ });
    const more = screen.getByRole('button', { name: '更多操作' });

    expect(primary.className).toContain('ui-btn-primary');
    expect(primary.className).not.toContain('ui-btn-sm');
    expect(secondary.className).toContain('ui-btn-default');
    expect(secondary.className).not.toContain('ui-btn-sm');
    expect(more.className).toContain('ui-btn-default');
    expect(more.className).not.toContain('ui-btn-ghost');
    expect(more.className).not.toContain('ui-btn-sm');
  });
});

describe('PageHeader titleInNav', () => {
  it('标题只留给读屏且不放节点标签；只有标题时整块移出布局', () => {
    const { container } = render(<PageHeader title="主机" scope="tyo-1" titleInNav />);
    expect(screen.getByRole('heading', { name: '主机' }).classList.contains('sr-only')).toBe(true);
    expect(screen.queryByText('tyo-1')).toBeNull();
    expect(container.querySelector('.ui-page-head')?.classList.contains('sr-only')).toBe(true);
  });

  it('有计数时页头保留，标题仍隐藏', () => {
    const { container } = render(<PageHeader title="应用" summary="3 个应用" titleInNav />);
    expect(screen.getByText('3 个应用')).toBeTruthy();
    expect(container.querySelector('.ui-page-head')?.classList.contains('sr-only')).toBe(false);
  });
});
