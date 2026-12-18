import { useState, useEffect, useCallback, useRef } from 'react';
import { useStreamFiClient } from '../context/useStreamFiClient.js';

export interface UseFactoryPauseStatusResult {
  isPaused: boolean | null;
  pausedAt: number | null;
  reason: string | null;
  loading: boolean;
  error: Error | null;
  refetch: () => void;
}

export function useFactoryPauseStatus(): UseFactoryPauseStatusResult {
  const { client, isReady } = useStreamFiClient();
  const [isPaused, setIsPaused] = useState<boolean | null>(null);
  const [pausedAt, setPausedAt] = useState<number | null>(null);
  const [reason, setReason] = useState<string | null>(null);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState<Error | null>(null);
  const requestIdRef = useRef(0);

  const fetch = useCallback(() => {
    const requestId = ++requestIdRef.current;

    if (!isReady || !client) {
      setIsPaused(null);
      setPausedAt(null);
      setReason(null);
      setLoading(false);
      setError(null);
      return;
    }

    if (!client.factory) {
      setIsPaused(null);
      setPausedAt(null);
      setReason(null);
      setLoading(false);
      setError(new Error('factoryAddress is not configured on the ConduitClient.'));
      return;
    }

    setLoading(true);
    setError(null);

    client.factory
      .factoryPaused()
      .then((data) => {
        if (requestIdRef.current !== requestId) return;
        setIsPaused(data);
        return client.factory
          .factoryPauseInfo()
          .then((info) => {
            if (requestIdRef.current !== requestId) return;
            setPausedAt(info.pausedAt);
            setReason(info.reason);
            setLoading(false);
          })
          .catch(() => {
            if (requestIdRef.current !== requestId) return;
            setPausedAt(null);
            setReason(null);
            setLoading(false);
          });
      })
      .catch((err: unknown) => {
        if (requestIdRef.current !== requestId) return;
        setError(err instanceof Error ? err : new Error(String(err)));
        setLoading(false);
      });
  }, [client, isReady]);

  useEffect(() => {
    fetch();
  }, [fetch]);

  return { isPaused, pausedAt, reason, loading, error, refetch: fetch };
}
