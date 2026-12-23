import { createContext, useCallback, useContext, useMemo, useRef, useState, type ReactNode } from 'react';
import { useQueryClient } from '@tanstack/react-query';
import type { AgentRelease } from '../data/agent';
import {
  runSerialAgentUpgrade,
  type BatchUpgradeProgress,
  type BatchUpgradeTarget,
} from '../data/batchAgentUpgrade';
import { fmt, zh } from '../i18n/zh';
import { useToast } from '../ui';

export interface BatchAgentUpgradeContextValue {
  progress: BatchUpgradeProgress | null;
  stopRequested: boolean;
  start: (targets: readonly BatchUpgradeTarget[], release: AgentRelease) => Promise<BatchUpgradeProgress | null>;
  stop: () => void;
  clear: () => void;
}

const BatchAgentUpgradeContext = createContext<BatchAgentUpgradeContextValue | null>(null);

export function BatchAgentUpgradeProvider({ children }: { children: ReactNode }) {
  const queryClient = useQueryClient();
  const toast = useToast();
  const [progress, setProgress] = useState<BatchUpgradeProgress | null>(null);
  const [stopRequested, setStopRequested] = useState(false);
  const runningRef = useRef(false);
  const stopRef = useRef(false);

  const start = useCallback(
    async (targets: readonly BatchUpgradeTarget[], release: AgentRelease) => {
      if (runningRef.current || targets.length === 0) return null;
      runningRef.current = true;
      stopRef.current = false;
      setStopRequested(false);
      try {
        const outcome = await runSerialAgentUpgrade({
          targets: [...targets],
          release,
          isStopRequested: () => stopRef.current,
          onProgress: (next) => setProgress(next),
        });
        await queryClient.invalidateQueries({ queryKey: ['hubs'] });
        if (outcome.state === 'done') {
          toast.show({ message: fmt(zh.overview.batchUpgradeDone, { total: outcome.total }) });
        }
        return outcome;
      } finally {
        runningRef.current = false;
        stopRef.current = false;
        setStopRequested(false);
      }
    },
    [queryClient, toast],
  );

  const stop = useCallback(() => {
    if (!runningRef.current) return;
    stopRef.current = true;
    setStopRequested(true);
  }, []);

  const clear = useCallback(() => {
    if (runningRef.current) return;
    setProgress(null);
  }, []);

  const value = useMemo<BatchAgentUpgradeContextValue>(
    () => ({ progress, stopRequested, start, stop, clear }),
    [progress, stopRequested, start, stop, clear],
  );

  return (
    <BatchAgentUpgradeContext.Provider value={value}>
      {children}
    </BatchAgentUpgradeContext.Provider>
  );
}

export function useOptionalBatchAgentUpgrade(): BatchAgentUpgradeContextValue | null {
  return useContext(BatchAgentUpgradeContext);
}

export function useBatchAgentUpgrade(): BatchAgentUpgradeContextValue {
  const ctx = useContext(BatchAgentUpgradeContext);
  if (!ctx) throw new Error('useBatchAgentUpgrade 必须在 BatchAgentUpgradeProvider 内使用');
  return ctx;
}
