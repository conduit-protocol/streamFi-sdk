import { useCallback, useState } from 'react';
import { useStreamMutation, type StreamMutationId, type UseStreamMutationState } from './useStreamMutation.js';

export type ForceCancelStreamFn = (reason: string) => Promise<string>;

export interface UseForceCancelStreamResult extends UseStreamMutationState {
  forceCancel: ForceCancelStreamFn;
  /** Validated operational reason from the last forceCancel call, for logging/UI confirmation. */
  reason: string | null;
  reset: () => void;
}

function validateReason(reason: string): string {
  const trimmed = typeof reason === 'string' ? reason.trim() : '';
  if (!trimmed) {
    throw new Error('reason is required for force-cancel.');
  }
  return trimmed;
}

export function useForceCancelStream(streamId: StreamMutationId): UseForceCancelStreamResult {
  const { mutate, isPending, error, txHash, reset } = useStreamMutation<[string], string>(
    streamId,
    async (client, id, reason: string) => {
      validateReason(reason);
      return client.streams.forceCancel(id);
    },
  );
  const [reason, setReason] = useState<string | null>(null);

  const forceCancel = useCallback<ForceCancelStreamFn>(
    async (reason: string) => {
      const validated = validateReason(reason);
      setReason(validated);
      return mutate(validated);
    },
    [mutate],
  );

  const resetAll = useCallback(() => {
    setReason(null);
    reset();
  }, [reset]);

  return { forceCancel, isPending, error, txHash, reason, reset: resetAll };
}
