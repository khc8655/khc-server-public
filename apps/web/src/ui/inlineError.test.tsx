// @vitest-environment jsdom
import { afterEach, describe, expect, it, vi } from 'vitest';
import { cleanup, render, screen } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { InlineError } from './feedback';

afterEach(cleanup);

describe('InlineError = 原因 + [重试]（DS-06）', () => {
  it('只有原因时渲染纯文本', () => {
    render(<InlineError message="读取失败" />);
    expect(screen.getByRole('alert').textContent).toBe('读取失败');
    expect(screen.queryByRole('button')).toBeNull();
  });

  it('给了 onRetry / onDismiss 时出现对应按钮', async () => {
    const onRetry = vi.fn();
    const onDismiss = vi.fn();
    render(<InlineError message="读取失败" code="cf_dns_auth" onRetry={onRetry} onDismiss={onDismiss} />);
    expect(screen.getByText('cf_dns_auth')).toBeTruthy();
    await userEvent.click(screen.getByRole('button', { name: '重试' }));
    expect(onRetry).toHaveBeenCalledTimes(1);
    await userEvent.click(screen.getByRole('button', { name: '关闭' }));
    expect(onDismiss).toHaveBeenCalledTimes(1);
  });
});
