import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import type { ListStreamsParams, StreamInfo } from '@conduit-protocol/sdk';
import { useStreamFiClient } from '../context/useStreamFiClient.js';

export interface UseStreamListFilters {
  /** Filter loaded streams by lifecycle status (active, paused, cancelled or ended). */
  status?: string;
  /** Filter loaded streams by token address or `native`, case-insensitively. */
  token?: string;
}

export interface UseStreamListResult {
  streams: StreamInfo[];
  isLoading: boolean;
  error: Error | null;
  hasMore: boolean;
  loadMore: () => void;
}

/**
 * Load streams and optionally filter the loaded pages by lifecycle status or
 * token. The filtered array is memoized and retains its reference until the
 * source streams or filter values change.
 */
export function useStreamList(
  params: ListStreamsParams,
  filters: UseStreamListFilters = {},
): UseStreamListResult {
  const { client, isReady } = useStreamFiClient();
  const [streams, setStreams] = useState<StreamInfo[]>([]);
  const [isLoading, setIsLoading] = useState(false);
  const [error, setError] = useState<Error | null>(null);
  const [cursor, setCursor] = useState<string | undefined>();
  const [hasMore, setHasMore] = useState(false);
  const requestId = useRef(0);
  const statusFilter = filters.status?.toLowerCase();
  const tokenFilter = filters.token?.toLowerCase();

  useEffect(() => {
    const id = ++requestId.current;
    setStreams([]);
    setCursor(undefined);
    setHasMore(false);
    if (!isReady || !client) return;
    setIsLoading(true);
    setError(null);
    client.streams.list(params).then((page) => {
      if (requestId.current !== id) return;
      setStreams(page.streams);
      setCursor(page.nextCursor);
      setHasMore(page.hasNextPage);
      setIsLoading(false);
    }).catch((err: unknown) => {
      if (requestId.current !== id) return;
      setError(err instanceof Error ? err : new Error(String(err)));
      setIsLoading(false);
    });
  }, [client, isReady, params]);

  const loadMore = useCallback(() => {
    if (!client || !isReady || !hasMore || !cursor || isLoading) return;
    const id = ++requestId.current;
    setIsLoading(true);
    client.streams.list({ ...params, cursor }).then((page) => {
      if (requestId.current !== id) return;
      setStreams((current) => [...current, ...page.streams]);
      setCursor(page.nextCursor);
      setHasMore(page.hasNextPage);
      setIsLoading(false);
    }).catch((err: unknown) => {
      if (requestId.current !== id) return;
      setError(err instanceof Error ? err : new Error(String(err)));
      setIsLoading(false);
    });
  }, [client, cursor, hasMore, isLoading, isReady, params]);

  const filteredStreams = useMemo(() => {
    if (!statusFilter && !tokenFilter) return streams;

    const now = Math.floor(Date.now() / 1000);
    return streams.filter((stream) => {
      if (tokenFilter && stream.token.toLowerCase() !== tokenFilter) return false;
      if (!statusFilter) return true;

      const status = stream.cancelled
        ? 'cancelled'
        : stream.paused
          ? 'paused'
          : stream.endTime > 0 && stream.endTime <= now
            ? 'ended'
            : 'active';
      return status === statusFilter;
    });
  }, [streams, statusFilter, tokenFilter]);

  return { streams: filteredStreams, isLoading, error, hasMore, loadMore };
}
