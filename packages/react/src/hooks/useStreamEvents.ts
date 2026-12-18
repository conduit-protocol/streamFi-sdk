import { useEffect, useRef } from "react";
import { useStreamFiClient } from "../context/useStreamFiClient.js";
import type { StreamEventHandlers, Subscription } from "@conduit-protocol/sdk";

/**
 * Hook to subscribe to stream-specific events with automatic lifecycle management.
 *
 * Automatically subscribes to the stream on mount and unsubscribes on unmount or
 * when streamId/callbacks change. Handles all cleanup internally.
 *
 * @param streamId - The stream ID to subscribe to (bigint or string)
 * @param callbacks - Event handler callbacks (see StreamEventHandlers)
 *
 * @example
 * ```tsx
 * useStreamEvents(streamId, {
 *   onWithdraw: (e) => console.log('Withdrawn:', e.amount),
 *   onPause: (e) => console.log('Stream paused at:', e.pausedAt),
 *   onError: (err) => console.error(err),
 * });
 * ```
 */
export function useStreamEvents(
  streamId: bigint | string | null | undefined,
  callbacks: StreamEventHandlers,
): void {
  const { client, isReady } = useStreamFiClient();
  const subscriptionRef = useRef<Subscription | null>(null);
  const seenEventsRef = useRef<Set<string>>(new Set());

  const dedupeHandlers = (
    handlers: StreamEventHandlers,
  ): StreamEventHandlers => {
    const wrap = <T>(
      handler: ((event: T) => void) | undefined,
      kind: string,
    ) =>
      handler
        ? (event: T) => {
            const value = event as T & Record<string, unknown>;
            const id =
              value.eventId ?? value.id ?? value.ledgerSequence ?? value.ledger;
            const key =
              id === undefined
                ? `${kind}:${JSON.stringify(event)}`
                : `${kind}:${String(id)}`;
            if (seenEventsRef.current.has(key)) return;
            seenEventsRef.current.add(key);
            // Keep the bounded cache from growing forever on long-lived pages.
            if (seenEventsRef.current.size > 2_000) {
              const first = seenEventsRef.current.values().next().value;
              if (first) seenEventsRef.current.delete(first);
            }
            handler(event);
          }
        : undefined;
    return {
      ...handlers,
      onWithdraw: wrap(handlers.onWithdraw, "withdraw"),
      onCancel: wrap(handlers.onCancel, "cancel"),
      onPause: wrap(handlers.onPause, "pause"),
      onResume: wrap(handlers.onResume, "resume"),
      onTopUp: wrap(handlers.onTopUp, "top_up"),
      onCreated: wrap(handlers.onCreated, "created"),
      onClawback: wrap(handlers.onClawback, "clawback"),
      onForceCancel: wrap(handlers.onForceCancel, "force_cancel"),
      onRecipientTransfer: wrap(
        handlers.onRecipientTransfer,
        "recipient_transfer",
      ),
      onOperatorSet: wrap(handlers.onOperatorSet, "operator_set"),
      onOperatorRevoke: wrap(handlers.onOperatorRevoke, "operator_revoke"),
    };
  };

  useEffect(() => {
    // Unsubscribe from previous subscription if it exists
    if (subscriptionRef.current) {
      subscriptionRef.current.unsubscribe();
      subscriptionRef.current = null;
    }

    // Only subscribe if we have a ready client, valid streamId, and at least one callback
    if (
      !isReady ||
      !client ||
      streamId == null ||
      typeof client.streams?.subscribe !== "function"
    ) {
      return;
    }

    // Check if there's at least one callback defined
    const hasCallbacks =
      callbacks.onWithdraw ||
      callbacks.onCancel ||
      callbacks.onPause ||
      callbacks.onResume ||
      callbacks.onTopUp ||
      callbacks.onClawback ||
      callbacks.onCreated ||
      callbacks.onForceCancel ||
      callbacks.onRecipientTransfer ||
      callbacks.onOperatorSet ||
      callbacks.onOperatorRevoke ||
      callbacks.onError ||
      callbacks.onGap;

    if (!hasCallbacks) {
      return;
    }

    // Subscribe to stream events
    subscriptionRef.current = client.streams.subscribe(
      streamId,
      dedupeHandlers(callbacks),
    );

    // Cleanup: unsubscribe on unmount or when dependencies change
    return () => {
      if (subscriptionRef.current) {
        subscriptionRef.current.unsubscribe();
        subscriptionRef.current = null;
      }
    };
  }, [client, isReady, streamId, callbacks]);
}
