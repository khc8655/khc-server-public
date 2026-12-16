// @vitest-environment jsdom
import { afterEach, describe, expect, it, vi } from 'vitest';
import { cleanup, fireEvent, render, screen } from '@testing-library/react';
import {
  ComboInput,
  HostPortRow,
  installNumberWheelGuard,
  NumberInput,
  PortComboInput,
  PortInput,
  TextInput,
} from './forms';

afterEach(() => {
  cleanup();
});

describe('forms numeric wheel protection', () => {
  it('聚焦中的 NumberInput 触发鼠标滚轮时自动失焦，避免误改数值', () => {
    const { container } = render(
      <NumberInput id="num-port" value={8443} min={1} max={65535} onChange={vi.fn()} />,
    );
    const input = container.querySelector('#num-port') as HTMLInputElement;
    input.focus();
    expect(document.activeElement).toBe(input);

    fireEvent.wheel(input, { deltaY: 120 });
    expect(document.activeElement).not.toBe(input);
  });

  it('聚焦中的 PortInput 触发鼠标滚轮时自动失焦，避免误改端口', () => {
    const { container } = render(
      <PortInput
        id="fwd-port"
        value={51820}
        protocol="udp"
        onChange={vi.fn()}
        onProtocolChange={vi.fn()}
      />,
    );
    const input = container.querySelector('#fwd-port') as HTMLInputElement;
    input.focus();
    expect(document.activeElement).toBe(input);

    fireEvent.wheel(input, { deltaY: -100 });
    expect(document.activeElement).not.toBe(input);
  });

  it('全局兜底监听器会使裸 <input type="number"> 滚轮失焦，普通 TextInput 保留焦点', () => {
    const dispose = installNumberWheelGuard(document);
    try {
      const { container } = render(
        <div>
          <input id="raw-num" type="number" defaultValue="8080" />
          <TextInput id="text-str" type="text" value="example.com" onChange={vi.fn()} />
        </div>,
      );
      const rawNum = container.querySelector('#raw-num') as HTMLInputElement;
      const strInput = container.querySelector('#text-str') as HTMLInputElement;

      rawNum.focus();
      expect(document.activeElement).toBe(rawNum);
      fireEvent.wheel(rawNum, { deltaY: 120 });
      expect(document.activeElement).not.toBe(rawNum);

      strInput.focus();
      expect(document.activeElement).toBe(strInput);
      fireEvent.wheel(strInput, { deltaY: 120 });
      expect(document.activeElement).toBe(strInput);
    } finally {
      dispose();
    }
  });
});

describe('ComboInput / PortComboInput / HostPortRow', () => {
  it('存在默认值时点开下拉仍展示全部候选项，并支持直接输入与选择回填', () => {
    const onHostChange = vi.fn();
    const onPortChange = vi.fn();
    render(
      <HostPortRow
        host={
          <ComboInput
            id="host-input"
            value="0.0.0.0"
            options={[
              { value: '0.0.0.0', label: '0.0.0.0', description: '全部地址' },
              { value: '127.0.0.1', label: '127.0.0.1', description: '仅本机' },
              { value: '10.99.0.2', label: 'peer-1 · 10.99.0.2' },
            ]}
            onChange={onHostChange}
          />
        }
        port={
          <PortComboInput
            id="port-input"
            value={8440}
            options={[
              { value: '8440', label: '8440', description: 'TCP 空闲' },
              { value: '9008', label: '9008', description: 'TCP 空闲' },
            ]}
            onChange={onPortChange}
          />
        }
      />,
    );

    const hostInput = document.querySelector('#host-input') as HTMLInputElement;
    fireEvent.click(hostInput);
    expect(screen.getByRole('option', { name: /127\.0\.0\.1/ })).toBeTruthy();
    expect(screen.getByRole('option', { name: /peer-1 · 10\.99\.0\.2/ })).toBeTruthy();

    fireEvent.click(screen.getByRole('option', { name: /127\.0\.0\.1/ }));
    expect(onHostChange).toHaveBeenCalledWith('127.0.0.1');

    const portInput = document.querySelector('#port-input') as HTMLInputElement;
    fireEvent.change(portInput, { target: { value: '9120' } });
    expect(onPortChange).toHaveBeenCalledWith(9120);
  });
});
