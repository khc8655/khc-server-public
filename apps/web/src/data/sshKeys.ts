/** P4 / ADR-0024：全局 SSH 密钥库（支持公钥、生成密钥对与加密托管私钥）。 */
import { queryOptions } from '@tanstack/react-query';
import {
  generateSshKeyResponseSchema,
  sshKeyListResponseSchema,
  sshKeyMaterialResponseSchema,
  sshKeyResponseSchema,
  type CreateSshKeyRequest,
  type GenerateSshKeyRequest,
  type GenerateSshKeyResponse,
  type SshKey,
  type SshKeyMaterialResponse,
  type UpdateSshKeyRequest,
} from '@khc/contracts';
import { apiRequest } from './client';

/** SSH 指纹中段省略：保留算法前缀与前后摘要，完整值走复制按钮。 */
export function shortFingerprint(fingerprint: string): string {
  const sep = fingerprint.indexOf(':');
  const prefix = sep >= 0 ? fingerprint.slice(0, sep + 1) : '';
  const hash = sep >= 0 ? fingerprint.slice(sep + 1) : fingerprint;
  if (hash.length <= 8 + 6 + 1) return fingerprint;
  return `${prefix}${hash.slice(0, 8)}…${hash.slice(-6)}`;
}

export async function fetchSshKeys(): Promise<SshKey[]> {
  const body = await apiRequest('/api/v1/ssh-keys');
  return sshKeyListResponseSchema.parse(body).sshKeys;
}

export async function createSshKey(input: CreateSshKeyRequest): Promise<SshKey> {
  const body = await apiRequest('/api/v1/ssh-keys', {
    method: 'POST',
    body: JSON.stringify(input),
  });
  return sshKeyResponseSchema.parse(body).sshKey;
}

export async function generateSshKey(input: GenerateSshKeyRequest): Promise<GenerateSshKeyResponse> {
  const body = await apiRequest('/api/v1/ssh-keys/generate', {
    method: 'POST',
    body: JSON.stringify(input),
  });
  return generateSshKeyResponseSchema.parse(body);
}

export async function fetchSshPrivateKey(id: string): Promise<SshKeyMaterialResponse> {
  const body = await apiRequest(`/api/v1/ssh-keys/${encodeURIComponent(id)}/private-key`);
  return sshKeyMaterialResponseSchema.parse(body);
}

export async function updateSshKey(id: string, input: UpdateSshKeyRequest): Promise<SshKey> {
  const body = await apiRequest(`/api/v1/ssh-keys/${encodeURIComponent(id)}`, {
    method: 'PATCH',
    body: JSON.stringify(input),
  });
  return sshKeyResponseSchema.parse(body).sshKey;
}

export async function deleteSshKey(id: string): Promise<void> {
  await apiRequest(`/api/v1/ssh-keys/${encodeURIComponent(id)}`, { method: 'DELETE' });
}

export const sshKeysQueryOptions = () =>
  queryOptions({
    queryKey: ['sshKeys'],
    queryFn: fetchSshKeys,
    staleTime: 2 * 60_000,
  });
