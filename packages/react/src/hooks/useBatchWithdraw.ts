import { useState, useCallback } from 'react';
import { useStreamFiClient } from '../context/useStreamFiClient.js';
import type { BatchWithdrawItem, BatchWithdrawResult } from '@conduit-protocol/sdk';

export interface BatchWithdrawProgress {
  completed: number;
  total: number;
  succeededIds: bigint[];
  failedItems: BatchWithdrawResult[];
}

export interface UseBatchWithdrawState {
  loading: boolean;
  error: Error | null;
  results: BatchWithdrawResult[];
  progress: BatchWithdrawProgress;
}

export type BatchWithdrawFn = (withdrawals: BatchWithdrawItem[]) => Promise<BatchWithdrawResult[]>;

export interface UseBatchWithdrawResult extends UseBatchWithdrawState {
  batchWithdraw: BatchWithdrawFn;
  reset: () => void;
}

const initialProgress = (total = 0): BatchWithdrawProgress => ({
  completed: 0,
  total,
  succeededIds: [],
  failedItems: [],
});

export function useBatchWithdraw(): UseBatchWithdrawResult {
  const { client, isReady } = useStreamFiClient();
  const [state, setState] = useState<UseBatchWithdrawState>({
    loading: false,
    error: null,
    results: [],
    progress: initialProgress(),
  });

  const reset = useCallback(() => {
    setState({ loading: false, error: null, results: [], progress: initialProgress() });
  }, []);

  const batchWithdraw = useCallback(
    async (withdrawals: BatchWithdrawItem[]): Promise<BatchWithdrawResult[]> => {
      if (!isReady || !client) {
        const err = new Error('ConduitClient is not connected. Wrap your component with <StreamFiProvider>.');
        setState({ loading: false, error: err, results: [], progress: initialProgress() });
        throw err;
      }

      const total = withdrawals.length;
      setState({ loading: true, error: null, results: [], progress: initialProgress(total) });

      try {
        const results: BatchWithdrawResult[] = [];
        const chunkSize = 10;
        for (let index = 0; index < withdrawals.length; index += chunkSize) {
          const chunk = withdrawals.slice(index, index + chunkSize);
          const chunkResults = await client.streams.batchWithdraw(chunk);
          results.push(...chunkResults);

          const succeededIds = results.filter((r) => r.success).map((r) => r.streamId);
          const failedItems = results.filter((r) => !r.success);
          setState({
            loading: true,
            error: null,
            results: [...results],
            progress: {
              completed: results.length,
              total,
              succeededIds,
              failedItems,
            },
          });
        }

        const succeededIds = results.filter((r) => r.success).map((r) => r.streamId);
        const failedItems = results.filter((r) => !r.success);
        setState({
          loading: false,
          error: null,
          results,
          progress: {
            completed: results.length,
            total,
            succeededIds,
            failedItems,
          },
        });
        return results;
      } catch (err: unknown) {
        const typed = err instanceof Error ? err : new Error(String(err));
        setState((s) => ({ loading: false, error: typed, results: s.results, progress: s.progress }));
        throw typed;
      }
    },
    [client, isReady],
  );

  return { ...state, batchWithdraw, reset };
}
