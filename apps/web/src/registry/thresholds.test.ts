import { describe, expect, it } from 'vitest';
import {
  expiryTone,
  isExpiringSoon,
  isNodeExpiringSoon,
  nodeExpiryTone,
  resourceTone,
} from './thresholds';

describe('统一阈值（DS-07）', () => {
  it('到期：>14 天健康、1–14 天提醒、≤0 天危险、未设置中性', () => {
    expect(expiryTone(30)).toBe('ok');
    expect(expiryTone(30, 'neutral')).toBe('neutral');
    expect(expiryTone(14)).toBe('warn');
    expect(expiryTone(1)).toBe('warn');
    expect(expiryTone(0)).toBe('danger');
    expect(expiryTone(-3)).toBe('danger');
    expect(expiryTone(null)).toBe('neutral');
    expect(isExpiringSoon(15)).toBe(false);
    expect(isExpiringSoon(14)).toBe(true);
    expect(isExpiringSoon(null)).toBe(false);
  });

  it('节点到期（B2）：>30 天中性、1–30 天提醒、≤0 天危险、未设置中性', () => {
    expect(nodeExpiryTone(45)).toBe('neutral');
    expect(nodeExpiryTone(31)).toBe('neutral');
    expect(nodeExpiryTone(30)).toBe('warn');
    expect(nodeExpiryTone(1)).toBe('warn');
    expect(nodeExpiryTone(0)).toBe('danger');
    expect(nodeExpiryTone(-3)).toBe('danger');
    expect(nodeExpiryTone(null)).toBe('neutral');
    expect(isNodeExpiringSoon(31)).toBe(false);
    expect(isNodeExpiringSoon(30)).toBe(true);
    expect(isNodeExpiringSoon(0)).toBe(true);
    expect(isNodeExpiringSoon(null)).toBe(false);
  });

  it('资源：CPU/内存 ≥90 危险，磁盘 ≥85 提醒，同一数值各页一致', () => {
    expect(resourceTone('cpu', 89.9)).toBe('neutral');
    expect(resourceTone('cpu', 90)).toBe('danger');
    expect(resourceTone('mem', 95)).toBe('danger');
    expect(resourceTone('disk', 80)).toBe('neutral');
    expect(resourceTone('disk', 85)).toBe('warn');
    expect(resourceTone('disk', 99)).toBe('warn');
    expect(resourceTone('cpu', null)).toBe('neutral');
  });
});
