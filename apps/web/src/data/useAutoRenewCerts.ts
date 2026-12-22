/**
 * 按需证书自动续期 Hook（零 Cron）：
 * 仅在打开首页/节点列表并收到 probe 返回的临期证书列表时触发；
 * 同一会话内按证书 ID 去重，避免重复调用 POST /api/v1/certs/:id/renew。
 */
import { useEffect, useRef } from 'react';
import { useQueryClient } from '@tanstack/react-query';
import type { ExpiringCertSummary } from '@khc/contracts';
import { renewCertificate, syncCertificateTargets } from './certs';
import { useToast } from '../ui';
import { toErrorText } from '../i18n/errors';
import { fmt, zh } from '../i18n/zh';

const attemptedCertIds = new Set<string>();

export function resetAutoRenewAttemptedForTests(): void {
  attemptedCertIds.clear();
}

export function useAutoRenewCerts(
  expiringCerts?: readonly ExpiringCertSummary[],
  options: { enabled?: boolean } = {},
): void {
  const queryClient = useQueryClient();
  const toast = useToast();
  const runningRef = useRef(false);
  const enabled = options.enabled ?? true;

  useEffect(() => {
    if (!enabled || !expiringCerts || expiringCerts.length === 0 || runningRef.current) return;
    const due = expiringCerts.filter(
      (cert) =>
        cert.daysLeft <= 15 &&
        cert.renewable === true &&
        cert.autoSync === true &&
        !attemptedCertIds.has(cert.id),
    );
    if (due.length === 0) return;

    runningRef.current = true;
    let cancelled = false;
    let renewedAny = false;
    void (async () => {
      try {
        for (const cert of due) {
          if (cancelled) break;
          if (attemptedCertIds.has(cert.id)) continue;
          // 仅在真正发起续期前标记已尝试，避免 effect cleanup 提前把剩余证书烧进 attemptedCertIds
          attemptedCertIds.add(cert.id);
          renewedAny = true;
          try {
            const res = await renewCertificate(cert.id, { auto: true });
            const syncResults =
              res.syncResults && res.syncResults.length > 0
                ? res.syncResults
                : res.syncTargets && res.syncTargets.length > 0
                  ? await syncCertificateTargets(cert.id, res.syncTargets)
                  : [];
            const syncedCount = syncResults.filter(
              (item) => item.status === 'synced',
            ).length;
            toast.show({
              message:
                syncedCount > 0
                  ? fmt(zh.certs.autoRenewSynced, { name: cert.name, count: syncedCount })
                  : fmt(zh.certs.autoRenewSuccess, { name: cert.name }),
            });
          } catch (error) {
            toast.show({
              message: fmt(zh.certs.autoRenewFailed, {
                name: cert.name,
                error: toErrorText(error, zh.certs.renewFailed),
              }),
            });
          }
        }
        if (renewedAny) {
          await Promise.all([
            queryClient.invalidateQueries({ queryKey: ['certs'] }),
            queryClient.invalidateQueries({ queryKey: ['hubs'] }),
          ]);
        }
      } finally {
        runningRef.current = false;
      }
    })();

    return () => {
      cancelled = true;
    };
  }, [enabled, expiringCerts, queryClient, toast]);
}
