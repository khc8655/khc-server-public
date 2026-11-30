// @vitest-environment jsdom
import { afterEach, describe, expect, it, vi } from 'vitest';
import { act, cleanup, fireEvent, render, screen } from '@testing-library/react';
import { ErrorNoticeHost, pushErrorNotice, type ErrorNoticeItem } from './feedback';
import { errorNoticeFrom, useErrorNotice } from './primitives';

afterEach(() => {
  cleanup();
  vi.useRealTimers();
});

describe('全局错误提示（S-04）', () => {
  it('errorNoticeFrom：原始 JSON / ZodError 归为「服务端响应格式异常」，原文进详情', () => {
    const zod = new Error('[{"expected":"object","code":"invalid_type"}]');
    expect(errorNoticeFrom(zod, '续期失败')).toEqual({
      title: '续期失败',
      detail: '服务端响应格式异常\n[{"expected":"object","code":"invalid_type"}]',
    });
    expect(errorNoticeFrom(new Error('HTTP 502'), '安装失败')).toEqual({ title: '安装失败', detail: 'HTTP 502' });
    expect(errorNoticeFrom(new Error('安装失败'), '安装失败')).toEqual({ title: '安装失败' });
    expect(errorNoticeFrom(null, '安装失败')).toEqual({ title: '安装失败' });
  });

  it('pushErrorNotice：去重、最多 3 条', () => {
    let list: ErrorNoticeItem[] = [];
    list = pushErrorNotice(list, { title: 'a' }, 1);
    list = pushErrorNotice(list, { title: 'a' }, 2);
    expect(list.map((item) => item.id)).toEqual([2]);
    list = pushErrorNotice(list, { title: 'b' }, 3);
    list = pushErrorNotice(list, { title: 'c' }, 4);
    list = pushErrorNotice(list, { title: 'd' }, 5);
    expect(list.map((item) => item.title)).toEqual(['b', 'c', 'd']);
  });

  it('错误提示不会自动消失，只能手动关闭；详情默认折叠', () => {
    vi.useFakeTimers();
    const onDismiss = vi.fn();
    render(<ErrorNoticeHost notices={[{ id: 7, title: 'DNS 记录删除失败', detail: 'HTTP 502' }]} onDismiss={onDismiss} />);
    act(() => {
      vi.advanceTimersByTime(30_000);
    });
    expect(screen.getByRole('alert').textContent).toContain('DNS 记录删除失败');
    expect(screen.getByText('详情')).toBeTruthy();
    expect((screen.getByText('HTTP 502').closest('details') as HTMLDetailsElement).open).toBe(false);
    expect(onDismiss).not.toHaveBeenCalled();
    fireEvent.click(screen.getByRole('button', { name: '关闭' }));
    expect(onDismiss).toHaveBeenCalledWith(7);
  });

  it('没有 Provider 时 useErrorNotice 退化为空操作', () => {
    function Probe() {
      const notice = useErrorNotice();
      notice.show({ title: 'x' });
      notice.showError(new Error('y'), 'x');
      return <span>ok</span>;
    }
    render(<Probe />);
    expect(screen.getByText('ok')).toBeTruthy();
  });
});
