// @vitest-environment jsdom
import { afterEach, describe, expect, it, vi } from 'vitest';
import { cleanup, fireEvent, render } from '@testing-library/react';
import { installNumberWheelGuard, NumberInput, PortInput, TextInput } from './forms';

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
