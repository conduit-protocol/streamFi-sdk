import { useCallback } from 'react';
import { useStreamFiClient } from '../context/useStreamFiClient.js';
import { useStream, type UseStreamResult } from './useStream.js';
import { useStreamMutation, type StreamMutationId, type UseStreamMutationState } from './useStreamMutation.js';

export type PauseStreamFn = () => Promise<string>;

export interface UsePauseStreamResult extends UseStreamMutationState {
  mutate: PauseStreamFn;
  pause: PauseStreamFn;
  /** True only while the pause transaction is in flight; lets UIs show "Pausing Stream...". */
  isPausing: boolean;
  reset: () => void;
}

export function usePauseStream(streamId: StreamMutationId): UsePauseStreamResult {
  const { queryClient } = useStreamFiClient();
  const { stream, setStream, refetch } = useStream(streamId) as UseStreamResult;
  const mutation = useStreamMutation(streamId, (client, id) => client.streams.pause(id));

  const pause = useCallback<PauseStreamFn>(async () => {
    const previous = stream;
    if (stream) {
      setStream((current) => current ? { ...current, paused: true, pausedAt: Math.floor(Date.now() / 1000), cancelled: false } : current);
    }

    try {
      const hash = await mutation.mutate();
      // Keep detail and list views consistent after a successful pause.
      refetch();
      if (queryClient) {
        const idKey = streamId == null ? undefined : String(streamId);
        void queryClient.invalidateQueries({ queryKey: ['streamfi', 'stream', idKey] });
        void queryClient.invalidateQueries({ queryKey: ['streamfi', 'streams'] });
        void queryClient.invalidateQueries({ queryKey: ['streamfi', 'streamsBySender'] });
        void queryClient.invalidateQueries({ queryKey: ['streamfi', 'streamsByRecipient'] });
      }
      return hash;
    } catch (error) {
      if (previous) setStream(previous);
      throw error;
    }
  }, [mutation, queryClient, refetch, setStream, stream, streamId]);

  return { ...mutation, mutate: pause, pause, isPausing: mutation.isPending };
}
