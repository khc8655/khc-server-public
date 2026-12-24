/**
 * 全局隧道配置 API 封装：手工隧道只存域名/源站端口/Token；
 * 托管隧道由 Worker 经 Cloudflare API 新建或导入（ADR-0026），Token 不经浏览器。
 */
import { queryOptions } from '@tanstack/react-query';
import {
  createTunnelRequestSchema,
  deleteTunnelResponseSchema,
  importTunnelRequestSchema,
  provisionTunnelRequestSchema,
  remoteTunnelListResponseSchema,
  tunnelListResponseSchema,
  tunnelResponseSchema,
  updateTunnelRequestSchema,
  type CreateTunnelRequest,
  type ImportTunnelRequest,
  type ProvisionTunnelRequest,
  type RemoteTunnel,
  type Tunnel,
  type UpdateTunnelRequest,
} from '@khc/contracts';
import { apiRequest } from './client';

export async function listTunnels(): Promise<Tunnel[]> {
  const body = await apiRequest<unknown>('/api/v1/tunnels');
  return tunnelListResponseSchema.parse(body).tunnels;
}

export const tunnelsQueryOptions = () =>
  queryOptions({
    queryKey: ['tunnels'],
    queryFn: listTunnels,
    staleTime: 2 * 60_000,
  });

export async function createTunnel(input: CreateTunnelRequest): Promise<Tunnel> {
  const payload = createTunnelRequestSchema.parse(input);
  const body = await apiRequest<unknown>('/api/v1/tunnels', {
    method: 'POST',
    body: JSON.stringify(payload),
  });
  return tunnelResponseSchema.parse(body).tunnel;
}

export async function updateTunnel(id: string, patch: UpdateTunnelRequest): Promise<Tunnel> {
  const payload = updateTunnelRequestSchema.parse(patch);
  const body = await apiRequest<unknown>(`/api/v1/tunnels/${encodeURIComponent(id)}`, {
    method: 'PATCH',
    body: JSON.stringify(payload),
  });
  return tunnelResponseSchema.parse(body).tunnel;
}

/** cleanup=true 时托管隧道连同 Cloudflare 侧隧道与面板代建 CNAME 一起删除。 */
export async function deleteTunnel(id: string, options: { cleanup?: boolean } = {}): Promise<boolean> {
  const query = options.cleanup ? '?cleanup=1' : '';
  const body = await apiRequest<unknown>(`/api/v1/tunnels/${encodeURIComponent(id)}${query}`, {
    method: 'DELETE',
  });
  return deleteTunnelResponseSchema.parse(body).cleaned;
}

/** 一键建隧道：Cloudflare 侧建隧道 + 回环路由 + 代理 CNAME，Token 由 Worker 落库。 */
export async function provisionTunnel(input: ProvisionTunnelRequest): Promise<Tunnel> {
  const payload = provisionTunnelRequestSchema.parse(input);
  const body = await apiRequest<unknown>('/api/v1/tunnels/provision', {
    method: 'POST',
    body: JSON.stringify(payload),
  });
  return tunnelResponseSchema.parse(body).tunnel;
}

export async function listRemoteTunnels(credentialId: string): Promise<RemoteTunnel[]> {
  const body = await apiRequest<unknown>(
    `/api/v1/tunnels/remote?credentialId=${encodeURIComponent(credentialId)}`,
  );
  return remoteTunnelListResponseSchema.parse(body).tunnels;
}

export async function importTunnel(input: ImportTunnelRequest): Promise<Tunnel> {
  const payload = importTunnelRequestSchema.parse(input);
  const body = await apiRequest<unknown>('/api/v1/tunnels/import', {
    method: 'POST',
    body: JSON.stringify(payload),
  });
  return tunnelResponseSchema.parse(body).tunnel;
}
