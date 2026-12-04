import { useState, type FormEvent } from 'react';
import { Button, Field, InlineError, Stack, TextInput } from '../../ui';
import { zh } from '../../i18n/zh';

export interface LoginFormProps {
  onSubmit: (password: string, totp?: string) => void;
  pending?: boolean;
  error?: string | null;
}

/** 登录表单：全部由 ui/ 组件组合，文案来自字典；单步支持可选 6 位 TOTP 验证码（P-3=A）。 */
export function LoginForm({ onSubmit, pending = false, error = null }: LoginFormProps) {
  const [password, setPassword] = useState('');
  const [totp, setTotp] = useState('');

  function handleSubmit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    const value = password.trim();
    if (!value || pending) return;
    const code = totp.replace(/\s+/g, '');
    if (code) {
      onSubmit(value, code);
    } else {
      onSubmit(value);
    }
  }

  return (
    <form onSubmit={handleSubmit} noValidate>
      <Stack gap={4}>
        <Field id="password" label={zh.login.password}>
          <TextInput
            id="password"
            name="password"
            type="password"
            value={password}
            autoComplete="current-password"
            onChange={setPassword}
          />
        </Field>
        <Field id="totp" label="动态验证码（选填）" help="未启用两步验证可留空">
          <TextInput
            id="totp"
            name="totp"
            type="text"
            value={totp}
            placeholder="6 位数字"
            autoComplete="one-time-code"
            mono
            onChange={(next) => setTotp(next.replace(/[^\d]/g, '').slice(0, 6))}
          />
        </Field>
        {error ? <InlineError message={error} /> : null}
        <Button
          label={pending ? zh.login.pending : zh.login.submit}
          variant="primary"
          type="submit"
          loading={pending}
          loadingLabel={zh.login.pending}
          disabled={!password.trim()}
          disabledReason={zh.login.password}
          fullWidth
          onClick={() => {
            /* 提交由 form onSubmit 处理，Enter 与点击行为一致 */
          }}
        />
      </Stack>
    </form>
  );
}
