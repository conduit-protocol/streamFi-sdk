import { useCallback } from 'react';
import type { StreamInfo } from '@conduit-protocol/sdk';
import { useStream, type UseStreamResult } from './useStream.js';
import { useStreamMutation, type StreamMutationId, type UseStreamMutationState } from './useStreamMutation.js';

export interface ResumeStreamResult {
  txHash: string;
  stream: StreamInfo | null;
}

export type ResumeStreamFn = () => Promise<ResumeStreamResult>;

export interface UseResumeStreamResult extends UseStreamMutationState {
  mutate: ResumeStreamFn;
  resume: ResumeStreamFn;
  reset: () => void;
}

/**
 * Raised when a resume is attempted on a stream that is not paused (already
 * active or cancelled). Carries a stable `code` for UI mapping.
 */
export class StreamNotResumableError extends Error {
  readonly code = 'STREAM_NOT_RESUMABLE' as const;
  readonly reason: 'cancelled' | 'active';

  constructor(reason: 'cancelled' | 'active') {
    super(
      reason === 'cancelled'
        ? 'Stream is cancelled and cannot be resumed.'
        : 'Stream is not paused and cannot be resumed.',
    );
    this.name = 'StreamNotResumableError';
    this.reason = reason;
  }
}

/**
 * Rejects resume when the loaded snapshot shows the stream cannot be resumed,
 * so no transaction is submitted. Only a known state is checked: an unloaded
 * or partial snapshot is passed through and the contract decides.
 */
function assertResumable(stream: StreamInfo | null): void {
  if (stream && (stream.cancelled || stream.paused === false)) {
    throw new StreamNotResumableError(stream.cancelled ? 'cancelled' : 'active');
  }
}

/** Maps contract rejections on resume to the structured non-resumable error when they match. */
function mapResumeContractError(err: unknown): Error {
  if (err instanceof StreamNotResumableError) return err;
  const message = err instanceof Error ? err.message : String(err);
  if (/cancel/i.test(message) && /resume|paused/i.test(message)) {
    return new StreamNotResumableError('cancelled');
  }
  if (/not\s*paused|already\s*(active|running)|cannot\s*resume/i.test(message)) {
    return new StreamNotResumableError('active');
  }
  return err instanceof Error ? err : new Error(message);
}

export function useResumeStream(streamId: StreamMutationId): UseResumeStreamResult {
  const { stream, setStream } = useStream(streamId) as UseStreamResult;
  const mutation = useStreamMutation(streamId, async (client, id) => {
    try {
      const txHash = await client.streams.resume(id);
      const nextStream = typeof client.streams?.get === 'function'
        ? await client.streams.get(id).catch(() => null)
        : null;
      return { txHash, stream: nextStream };
    } catch (err) {
      throw mapResumeContractError(err);
    }
  });

  const resume = useCallback<ResumeStreamFn>(async () => {
    assertResumable(stream);
    const previous = stream;
    if (stream) {
      setStream((current) => current ? { ...current, paused: false, pausedAt: 0 } : current);
    }

    try {
      return await mutation.mutate();
    } catch (error) {
      if (previous) setStream(previous);
      throw mapResumeContractError(error);
    }
  }, [mutation, setStream, stream]);

  return { ...mutation, mutate: resume, resume };
}
