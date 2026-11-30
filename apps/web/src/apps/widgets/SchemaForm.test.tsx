// @vitest-environment jsdom
import { afterEach, describe, expect, it } from 'vitest';
import { cleanup, fireEvent, render, screen } from '@testing-library/react';
import { useState } from 'react';
import { SchemaForm } from './SchemaForm';

function Harness({ initial }: { initial: Record<string, unknown> }) {
  const [value, setValue] = useState<Record<string, unknown>>(initial);
  return (
    <>
      <SchemaForm schema={null} value={value} onChange={setValue} />
      <button type="button" onClick={() => setValue({ sites: [{ name: 'loaded' }] })}>
        load
      </button>
      <button type="button" onClick={() => setValue({ discarded: true })}>
        discard
      </button>
      <output data-testid="value">{JSON.stringify(value)}</output>
    </>
  );
}

const textarea = () => screen.getByLabelText('JSON') as HTMLTextAreaElement;

describe('SchemaForm JSON 兜底（render.md #1）', () => {
  afterEach(cleanup);

  it('首帧是 {}、之后才拿到配置：文本框跟随外部 value 同步，而不是一直显示 {}', () => {
    render(<Harness initial={{}} />);
    expect(textarea().value).toBe('{}');
    fireEvent.click(screen.getByText('load'));
    expect(JSON.parse(textarea().value)).toEqual({ sites: [{ name: 'loaded' }] });
  });

  it('用户编辑中不被自身回传覆盖排版；外部放弃修改时恢复为外部值', () => {
    render(<Harness initial={{ a: 1 }} />);
    const typed = '{"a":2,   "b":3}';
    fireEvent.change(textarea(), { target: { value: typed } });
    expect(textarea().value).toBe(typed);
    expect(JSON.parse(screen.getByTestId('value').textContent!)).toEqual({ a: 2, b: 3 });
    // 非法 JSON：保留用户输入并报错，不回传
    fireEvent.change(textarea(), { target: { value: '{"a":' } });
    expect(textarea().value).toBe('{"a":');
    expect(screen.getByText('JSON 格式不合法')).toBeTruthy();
    fireEvent.click(screen.getByText('discard'));
    expect(JSON.parse(textarea().value)).toEqual({ discarded: true });
    expect(screen.queryByText('JSON 格式不合法')).toBeNull();
  });

  it('字段标签不再重复「配置」', () => {
    render(<Harness initial={{}} />);
    expect(screen.queryByText('配置')).toBeNull();
  });
});
