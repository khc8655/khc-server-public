import { useEffect, useState } from 'react';
import type { TotpSetupResponse } from '@khc/contracts';
import { disableTotp, enableTotp, setupTotp } from '../data/auth';
import { ApiError } from '../data/client';
import {
  Badge,
  Banner,
  Button,
  Drawer,
  Field,
  InlineError,
  Row,
  SecretField,
  Stack,
  TextInput,
} from '../ui';

export interface TotpDrawerProps {
  open: boolean;
  enabled: boolean;
  onClose: () => void;
  /** 启用或关闭成功后服务端会递增会话纪元，调用方清空缓存并跳回登录页。 */
  onSessionRevoked: (message: string) => void;
}

/** 管理员两步验证（TOTP）管理抽屉：全页唯一抽屉范式，不嵌套 Dialog。 */
export function TotpDrawer({ open, enabled, onClose, onSessionRevoked }: TotpDrawerProps) {
  const [setup, setSetup] = useState<TotpSetupResponse | null>(null);
  const [code, setCode] = useState('');
  const [loadingSetup, setLoadingSetup] = useState(false);
  const [submitting, setSubmitting] = useState(false);
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    if (!open) {
      setSetup(null);
      setCode('');
      setError(null);
      setLoadingSetup(false);
      setSubmitting(false);
    }
  }, [open]);

  async function handleStartSetup() {
    setError(null);
    setLoadingSetup(true);
    try {
      const next = await setupTotp();
      setSetup(next);
    } catch (err) {
      setError(err instanceof ApiError ? err.message : '生成 TOTP 密钥失败');
    } finally {
      setLoadingSetup(false);
    }
  }

  async function handleEnable() {
    if (code.length !== 6 || submitting) return;
    setError(null);
    setSubmitting(true);
    try {
      await enableTotp(code);
      onSessionRevoked('已启用两步验证，请重新登录');
    } catch (err) {
      setError(err instanceof ApiError ? err.message : '启用两步验证失败');
    } finally {
      setSubmitting(false);
    }
  }

  async function handleDisable() {
    if (code.length !== 6 || submitting) return;
    setError(null);
    setSubmitting(true);
    try {
      await disableTotp(code);
      onSessionRevoked('已关闭两步验证，请重新登录');
    } catch (err) {
      setError(err instanceof ApiError ? err.message : '关闭两步验证失败');
    } finally {
      setSubmitting(false);
    }
  }

  return (
    <Drawer
      open={open}
      title="两步验证（TOTP）"
      onClose={onClose}
      footer={
        <Row justify="between">
          <Button label="关闭" variant="ghost" onClick={onClose} />
          {enabled ? (
            <Button
              label="确认关闭两步验证"
              variant="danger"
              loading={submitting}
              disabled={code.length !== 6}
              disabledReason="请输入当前 6 位动态验证码"
              onClick={() => void handleDisable()}
            />
          ) : setup ? (
            <Button
              label="确认启用两步验证"
              variant="primary"
              loading={submitting}
              disabled={code.length !== 6}
              disabledReason="请输入认证器显示的 6 位验证码"
              onClick={() => void handleEnable()}
            />
          ) : (
            <Button
              label="生成绑定密钥"
              variant="primary"
              loading={loadingSetup}
              onClick={() => void handleStartSetup()}
            />
          )}
        </Row>
      }
    >
      <Stack gap={4}>
        <Row justify="between">
          <span>当前状态</span>
          <Badge tone={enabled ? 'ok' : 'neutral'} label={enabled ? '已启用' : '未启用'} dot />
        </Row>

        {enabled ? (
          <>
            <Banner
              tone="warn"
              title="关闭两步验证"
              description="输入当前认证器生成的 6 位动态验证码以关闭；关闭后所有设备会话立即失效。"
            />
            <Field id="totp-disable-code" label="当前 6 位验证码">
              <TextInput
                id="totp-disable-code"
                value={code}
                placeholder="6 位数字"
                mono
                autoComplete="one-time-code"
                onChange={(next) => setCode(next.replace(/[^\d]/g, '').slice(0, 6))}
              />
            </Field>
          </>
        ) : setup ? (
          <>
            <Banner
              tone="neutral"
              title="添加到身份验证器（仅本次显示）"
              description="将下方密钥或 otpauth 链接录入 Google Authenticator / 1Password / Bitwarden 后，输入当前 6 位验证码完成绑定。"
            />
            <Field id="totp-secret-once" label="Base32 密钥">
              <SecretField kind="once" text={setup.secret} />
            </Field>
            <Field id="totp-uri-once" label="otpauth 链接">
              <SecretField kind="once" text={setup.otpauthUri} />
            </Field>
            <Field id="totp-enable-code" label="验证 6 位动态码">
              <TextInput
                id="totp-enable-code"
                value={code}
                placeholder="6 位数字"
                mono
                autoComplete="one-time-code"
                onChange={(next) => setCode(next.replace(/[^\d]/g, '').slice(0, 6))}
              />
            </Field>
          </>
        ) : (
          <Banner
            tone="neutral"
            title="保护管理员登录"
            description="点击「生成绑定密钥」创建一次性 TOTP 密钥；绑定后每次登录需同时提供管理员口令与 6 位动态验证码。"
          />
        )}

        {error ? <InlineError message={error} /> : null}
      </Stack>
    </Drawer>
  );
}
