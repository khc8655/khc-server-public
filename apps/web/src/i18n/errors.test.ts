import { describe, expect, it } from 'vitest';
import { ApiError } from '../data/client';
import { safeReturnUrl } from '../apps/certificates/page';
import { toErrorText } from './errors';

describe('toErrorText (#253 / #262)', () => {
  it('将网络错误、5xx unavailable、ACME 子请求预算与 Zod 报错转为中文引导', () => {
    expect(toErrorText(new ApiError(0, 'network', 'raw'), '兜底')).toContain('网络连接异常');
    expect(
      toErrorText(new ApiError(502, 'upstream_unavailable', ''), '兜底'),
    ).toContain('服务暂时不可用（HTTP 502）');
    expect(
      toErrorText(new ApiError(429, 'acme_budget_exhausted', ''), '兜底'),
    ).toContain('子请求预算');
    expect(toErrorText(new TypeError('Failed to fetch'), '兜底')).toContain('网络连接异常');

    const zodErr = new Error('raw zod');
    zodErr.name = 'ZodError';
    expect(toErrorText(zodErr, '兜底')).toBe('服务端响应格式异常');

    const fakeZodDump = new Error('[{"expected":"string","code":"invalid_type","path":["id"]}]');
    expect(toErrorText(fakeZodDump, '兜底')).toBe('服务端响应格式异常');
  });
});

describe('safeReturnUrl (#257 / #262)', () => {
  const origin = 'https://panel.example.com';

  it('允许同源相对路径并附加 certId', () => {
    expect(safeReturnUrl('/hubs/node-1/sites?drawer=site%3Anew', 'cert-1', origin)).toBe(
      '/hubs/node-1/sites?drawer=site%3Anew&certId=cert-1',
    );
  });

  it('拦截 /..//evil.com、/%2F%2Fevil.com、/\\evil.com 等绕过', () => {
    expect(safeReturnUrl('/..//evil.com', 'cert-1', origin)).toBeNull();
    expect(safeReturnUrl('/%2F%2Fevil.com', 'cert-1', origin)).toBeNull();
    expect(safeReturnUrl('/\\evil.com', 'cert-1', origin)).toBeNull();
    expect(safeReturnUrl('//evil.com', 'cert-1', origin)).toBeNull();
    expect(safeReturnUrl('https://evil.com/x', 'cert-1', origin)).toBeNull();
  });
});
