import { describe, expect, it } from 'vitest';
import { ApiError } from '../data/client';
import { toErrorText } from './errors';

describe('toErrorText (#253)', () => {
  it('将网络错误、5xx unavailable 与 ACME 子请求预算错误转为中文引导', () => {
    expect(toErrorText(new ApiError(0, 'network', 'raw'), '兜底')).toContain('网络连接异常');
    expect(
      toErrorText(new ApiError(502, 'upstream_unavailable', ''), '兜底'),
    ).toContain('服务暂时不可用（HTTP 502）');
    expect(
      toErrorText(new ApiError(429, 'acme_budget_exhausted', ''), '兜底'),
    ).toContain('子请求预算');
    expect(toErrorText(new TypeError('Failed to fetch'), '兜底')).toContain('网络连接异常');
  });
});
