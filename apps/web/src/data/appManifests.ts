/** R1 / B3：只读内置应用清单与凭据状态查询（运行时从 Worker 读取）。 */
import { queryOptions } from '@tanstack/react-query';
import {
  appManifestListResponseSchema,
  appManifestSecretsResponseSchema,
  type AppManifest,
  type AppManifestSecretStatus,
} from '@khc/contracts';
import { apiRequest } from './client';

export async function fetchAppManifests(): Promise<AppManifest[]> {
  const body = await apiRequest('/api/v1/app-manifests');
  return appManifestListResponseSchema.parse(body).appManifests;
}

export async function fetchAppManifestSecrets(id: string): Promise<AppManifestSecretStatus[]> {
  const body = await apiRequest(`/api/v1/app-manifests/${encodeURIComponent(id)}/secrets`);
  return appManifestSecretsResponseSchema.parse(body).secrets;
}

export const appManifestsQueryOptions = () =>
  queryOptions({
    queryKey: ['appManifests'],
    queryFn: fetchAppManifests,
    staleTime: 5 * 60_000,
  });

export const appManifestSecretsQueryOptions = (id: string) =>
  queryOptions({
    queryKey: ['appManifestSecrets', id],
    queryFn: () => fetchAppManifestSecrets(id),
    enabled: Boolean(id),
    staleTime: 5 * 60_000,
  });
