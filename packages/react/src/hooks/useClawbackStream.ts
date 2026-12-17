import { useCallback, useEffect, useState } from 'react';
import type { ConduitClient } from '@conduit-protocol/sdk';
import { useStreamFiClient } from '../context/useStreamFiClient.js';
import { useStream } from './useStream.js';
import type { StreamMutationId } from './useStreamMutation.js';

/** Options accepted by `useClawbackStream` (#946). */
export interface UseClawbackStreamOptions {
  /**
   * Free-text reason recorded in the compliance audit log (e.g. "AML hold").
   * Not transmitted on-chain — used only for client-side audit trail.
   */
  complianceReason?: string;
  /**
   * Identifier of the compliance officer authorizing the clawback.
   * Stored alongside the result for audit-trail display.
   */
  authorizedBy?: string;
}

export type ClawbackStreamFn = () => Promise<bigint>;

export interface UseClawbackStreamResult {
  isPending: boolean;
  error: Error | null;
  reclaimedAmount: bigint | null;
  txHash: string | null;
  /** Whether the connected account is authorized to claw back this stream. */
  canClawback: boolean;
  /** The `complianceReason` passed in options, surfaced for audit-trail display. */
  complianceReason: string | undefined;
  /** The `authorizedBy` passed in options, surfaced for audit-trail display. */
  authorizedBy: string | undefined;
  clawback: ClawbackStreamFn;
  reset: () => void;
}

async function resolveCallerAddress(client: ConduitClient | null): Promise<string | null> {
  if (!client) return null;
  const cfg = (
    client as unknown as {
      config?: {
        wallet?: { getPublicKey?: () => Promise<string> | string };
        signer?: { publicKey?: () => string };
        keypair?: { publicKey?: () => string };
      };
    }
  ).config;
  try {
    if (cfg?.wallet?.getPublicKey) {
      const pk = await cfg.wallet.getPublicKey();
      return pk || null;
    }
    if (cfg?.signer?.publicKey) return cfg.signer.publicKey() || null;
    if (cfg?.keypair?.publicKey) return cfg.keypair.publicKey() || null;
  } catch {
    return null;
  }
  return null;
}

/**
 * Hook for compliance officers to trigger stream clawback (#946).
 *
 * Unlike other mutation hooks, clawback returns the reclaimed amount
 * (bigint) instead of a transaction hash, so it uses a custom mutation
 * instead of `useStreamMutation`. Pass `complianceReason` and `authorizedBy`
 * options to surface audit-trail metadata in the returned state.
 *
 * `canClawback` is true when the stream allows clawback and the connected
 * account is the stream sender, so UIs can gate the action without scattering
 * permission checks.
 */
export function useClawbackStream(
  streamId: StreamMutationId,
  options: UseClawbackStreamOptions = {},
): UseClawbackStreamResult {
  const { complianceReason, authorizedBy } = options;
  const { client, isReady } = useStreamFiClient();
  const { stream } = useStream(streamId);
  const [callerAddress, setCallerAddress] = useState<string | null>(null);
  const [state, setState] = useState<{
    isPending: boolean;
    error: Error | null;
    reclaimedAmount: bigint | null;
    txHash: string | null;
  }>({ isPending: false, error: null, reclaimedAmount: null, txHash: null });

  useEffect(() => {
    let cancelled = false;
    resolveCallerAddress(client).then((addr) => {
      if (!cancelled) setCallerAddress(addr);
    });
    return () => {
      cancelled = true;
    };
  }, [client]);

  const canClawback =
    stream != null &&
    stream.clawbackEnabled &&
    !stream.cancelled &&
    callerAddress != null &&
    callerAddress === stream.sender;

  const reset = useCallback(() => {
    setState({ isPending: false, error: null, reclaimedAmount: null, txHash: null });
  }, []);

  const clawback = useCallback<ClawbackStreamFn>(async () => {
    if (!isReady || !client) {
      const err = new Error('ConduitClient is not connected. Wrap your component with <StreamFiProvider>.');
      setState((s) => ({ ...s, error: err }));
      throw err;
    }

    if (streamId == null || streamId === '') {
      const err = new Error('streamId is required for clawback.');
      setState((s) => ({ ...s, error: err }));
      throw err;
    }

    setState({ isPending: true, error: null, reclaimedAmount: null, txHash: null });

    try {
      const streamInfo = await client.streams.get(streamId);
      if (streamInfo && !streamInfo.clawbackEnabled) {
        const err = new Error(
          'This stream\'s token does not have the clawback flag enabled. The transaction would revert.',
        );
        setState({ isPending: false, error: err, reclaimedAmount: null, txHash: null });
        throw err;
      }

      const reclaimedAmount = await client.streams.clawback(streamId);
      setState({ isPending: false, error: null, reclaimedAmount, txHash: null });
      return reclaimedAmount;
    } catch (err: unknown) {
      const typed = err instanceof Error ? err : new Error(String(err));
      setState({ isPending: false, error: typed, reclaimedAmount: null, txHash: null });
      throw typed;
    }
  }, [client, isReady, streamId]);

  return { ...state, clawback, canClawback, reset, complianceReason, authorizedBy };
}
