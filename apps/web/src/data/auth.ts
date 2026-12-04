/** 认证 API 封装：页面不得直接 fetch，只通过 data/ 调用。 */
import { queryOptions } from '@tanstack/react-query';
import {
  loginResponseSchema,
  meResponseSchema,
  okResponseSchema,
  totpSetupResponseSchema,
  type TotpSetupResponse,
} from '@khc/contracts';
import { apiRequest } from './client';

export interface LoginInput {
  password: string;
  totp?: string;
}

export async function login(input: string | LoginInput): Promise<void> {
  const payload =
    typeof input === 'string'
      ? { password: input }
      : { password: input.password, ...(input.totp ? { totp: input.totp } : {}) };
  loginResponseSchema.parse(
    await apiRequest('/api/v1/auth/login', {
      method: 'POST',
      body: JSON.stringify(payload),
    }),
  );
}

export async function logout(): Promise<void> {
  await apiRequest('/api/v1/auth/logout', { method: 'POST' });
}

export async function logoutAll(): Promise<void> {
  okResponseSchema.parse(await apiRequest('/api/v1/auth/logout-all', { method: 'POST' }));
}

export async function setupTotp(): Promise<TotpSetupResponse> {
  return totpSetupResponseSchema.parse(await apiRequest('/api/v1/auth/totp/setup'));
}

export async function enableTotp(code: string): Promise<void> {
  okResponseSchema.parse(
    await apiRequest('/api/v1/auth/totp/enable', {
      method: 'POST',
      body: JSON.stringify({ code }),
    }),
  );
}

export async function disableTotp(code: string): Promise<void> {
  okResponseSchema.parse(
    await apiRequest('/api/v1/auth/totp/disable', {
      method: 'POST',
      body: JSON.stringify({ code }),
    }),
  );
}

export const meQueryOptions = () =>
  queryOptions({
    queryKey: ['auth', 'me'],
    queryFn: async () => meResponseSchema.parse(await apiRequest('/api/v1/auth/me')),
    retry: false,
    staleTime: 60_000,
  });
