import { useCallback, useRef } from 'react';
import { useStreamMutation, type StreamMutationId, type UseStreamMutationState } from './useStreamMutation.js';

export type WithdrawStreamFn = (amount?: bigint | string) => Promise<string>;

export interface UseWithdrawStreamResult extends UseStreamMutationState {
  withdraw: WithdrawStreamFn;
  isWithdrawing: boolean;
  reset: () => void;
}

export function useWithdrawStream(streamId: StreamMutationId): UseWithdrawStreamResult {
  const { mutate, isPending, error, txHash, reset } = useStreamMutation(
    streamId,
    (client, id, amount?: bigint | string) =>
      client.streams.withdraw(id, amount === undefined ? undefined : BigInt(amount)),
  );

  // Ignore overlapping withdraw calls until the in-flight claim settles (#1278).
  const inFlightRef = useRef<Promise<string> | null>(null);

  const withdraw = useCallback<WithdrawStreamFn>((amount) => {
    if (inFlightRef.current) return inFlightRef.current;
    const pending = mutate(amount).finally(() => {
      inFlightRef.current = null;
    });
    inFlightRef.current = pending;
    return pending;
  }, [mutate]);

  return { withdraw, isWithdrawing: isPending, isPending, error, txHash, reset };
}
