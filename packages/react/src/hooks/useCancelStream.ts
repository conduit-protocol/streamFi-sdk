import { useCallback, useMemo, useState } from 'react';
import { useStreamMutation, type StreamMutationId, type UseStreamMutationState } from './useStreamMutation.js';
import { useStream, type UseStreamResult } from './useStream.js';
import { useStreamFiClient } from '../context/useStreamFiClient.js';

export interface CancelSettlement {
  senderRefund: string;
  recipientPayout: string;
  senderRefundAmount: bigint;
  recipientPayoutAmount: bigint;
  /** Protocol penalty fee deducted when the stream is cancelled early (#999). */
  cancellationFee?: string;
  /** Raw stroop amount of the cancellation fee; undefined means no fee applies. */
  cancellationFeeAmount?: bigint;
}

/** Settled amounts returned after a successful cancellation (#1279). */
export interface CancelStreamSuccess {
  txHash: string;
  settlement: CancelSettlement;
}

export type CancelStreamFn = () => Promise<CancelStreamSuccess | void>;

export interface UseCancelStreamResult extends UseStreamMutationState {
  /** Opens the in-app confirmation flow; does not contact the wallet. */
  cancel: CancelStreamFn;
  /** Invokes the contract after the user confirms the settlement breakdown. */
  confirmCancel: () => Promise<CancelStreamSuccess>;
  dismissCancel: () => void;
  isConfirming: boolean;
  isCancelling: boolean;
  settlement: CancelSettlement | null;
  /** Settled recipient payout / sender refund parsed from the confirmed tx; null until success. */
  settled: CancelSettlement | null;
  /** Unstreamed balance the sender would get back if cancelled now; null when unknown (e.g. open-ended streams). */
  estimatedRefund: bigint | null;
  reset: () => void;
}

function settlementFor(stream: {
  ratePerSecond: bigint;
  startTime: number;
  endTime: number;
  withdrawn: bigint;
}): CancelSettlement | null {
  // A finite stream's configured deposit is rate × duration. Open-ended
  // streams do not expose their funded balance in StreamInfo, so do not guess.
  if (!stream.endTime || stream.endTime <= stream.startTime) return null;
  const now = Math.floor(Date.now() / 1000);
  const elapsed = Math.max(0, Math.min(now, stream.endTime) - stream.startTime);
  const accrued = stream.ratePerSecond * BigInt(elapsed);
  const total = stream.ratePerSecond * BigInt(stream.endTime - stream.startTime);
  const payout = accrued > stream.withdrawn ? accrued - stream.withdrawn : 0n;
  const refund = total > accrued ? total - accrued : 0n;
  return {
    senderRefundAmount: refund,
    recipientPayoutAmount: payout,
    senderRefund: refund.toString(),
    recipientPayout: payout.toString(),
  };
}

function toBigint(value: unknown): bigint | null {
  if (typeof value === 'bigint') return value;
  if (typeof value === 'number' && Number.isFinite(value)) return BigInt(Math.trunc(value));
  if (typeof value === 'string' && value.trim() !== '') {
    try {
      return BigInt(value);
    } catch {
      return null;
    }
  }
  return null;
}

function settlementFromAmounts(refund: unknown, payout: unknown, fee?: unknown): CancelSettlement | null {
  const senderRefundAmount = toBigint(refund);
  const recipientPayoutAmount = toBigint(payout);
  if (senderRefundAmount === null || recipientPayoutAmount === null) return null;
  const feeAmount = fee === undefined || fee === null ? null : toBigint(fee);
  const base: CancelSettlement = {
    senderRefundAmount,
    recipientPayoutAmount,
    senderRefund: senderRefundAmount.toString(),
    recipientPayout: recipientPayoutAmount.toString(),
  };
  if (feeAmount !== null) {
    base.cancellationFeeAmount = feeAmount;
    base.cancellationFee = feeAmount.toString();
  }
  return base;
}

/**
 * Parse the cancellation event from a confirmed transaction result (#1279).
 * Accepts common result shapes: event lists, flattened fields, or tuple returns.
 */
function parseCancellationEvent(result: unknown): CancelSettlement | null {
  if (result === null || result === undefined) return null;

  if (typeof result === 'object') {
    const record = result as Record<string, unknown>;

    const direct = settlementFromAmounts(
      record.senderRefund ?? record.refund,
      record.recipientPayout ?? record.payout,
      record.cancellationFee ?? record.fee,
    );
    if (direct) return direct;

    const nested = record.settlement;
    if (nested && typeof nested === 'object') {
      const n = nested as Record<string, unknown>;
      const fromNested = settlementFromAmounts(
        n.senderRefund ?? n.refund,
        n.recipientPayout ?? n.payout,
        n.cancellationFee ?? n.fee,
      );
      if (fromNested) return fromNested;
    }

    const events = (record.events ?? (record.result as Record<string, unknown> | undefined)?.events) as unknown;
    if (Array.isArray(events)) {
      for (const raw of events) {
        if (!raw || typeof raw !== 'object') continue;
        const ev = raw as Record<string, unknown>;
        const topic = ev.topic ?? ev.topics ?? ev.type ?? ev.name;
        const topicText = Array.isArray(topic) ? topic.map(String).join(' ') : String(topic ?? '');
        if (!/cancel/i.test(topicText)) continue;
        const data = (ev.data ?? ev.body ?? ev.args ?? ev.values) as unknown;
        if (data && typeof data === 'object' && !Array.isArray(data)) {
          const d = data as Record<string, unknown>;
          const fromEvent = settlementFromAmounts(
            d.senderRefund ?? d.refund ?? d[0],
            d.recipientPayout ?? d.payout ?? d[1],
            d.cancellationFee ?? d.fee ?? d[2],
          );
          if (fromEvent) return fromEvent;
        }
        if (Array.isArray(data)) {
          const fromTuple = settlementFromAmounts(data[0], data[1], data[2]);
          if (fromTuple) return fromTuple;
        }
      }
    }

    const returnValue = record.returnValue ?? record.ret ?? record.value;
    if (Array.isArray(returnValue) && returnValue.length >= 2) {
      const fromReturn = settlementFromAmounts(returnValue[0], returnValue[1], returnValue[2]);
      if (fromReturn) return fromReturn;
    }
  }

  if (Array.isArray(result) && result.length >= 2) {
    return settlementFromAmounts(result[0], result[1], result[2]);
  }

  return null;
}

function extractTxHash(result: unknown): string {
  if (typeof result === 'string') return result;
  if (result && typeof result === 'object') {
    const record = result as Record<string, unknown>;
    const hash = record.txHash ?? record.hash ?? record.transactionHash ?? record.id;
    if (typeof hash === 'string') return hash;
  }
  return '';
}

function resolveSettlement(raw: unknown, fallback: CancelSettlement | null): CancelSettlement {
  return parseCancellationEvent(raw) ?? fallback ?? {
    senderRefundAmount: 0n,
    recipientPayoutAmount: 0n,
    senderRefund: '0',
    recipientPayout: '0',
  };
}

export function useCancelStream(streamId: StreamMutationId): UseCancelStreamResult {
  const { client } = useStreamFiClient();
  const { stream, setStream } = useStream(streamId) as UseStreamResult;
  const mutation = useStreamMutation(streamId, (client, id) => client.streams.cancel(id));
  const [isConfirming, setIsConfirming] = useState(false);
  const [settled, setSettled] = useState<CancelSettlement | null>(null);
  const settlement = useMemo(() => stream ? settlementFor(stream) : null, [stream]);

  const cancel = useCallback<CancelStreamFn>(async () => {
    // Keep the hook usable with minimal/mock clients that only implement
    // mutations. A real ConduitClient always exposes streams.get, so browser
    // callers follow the confirmation path above.
    if (typeof client?.streams?.get !== 'function') {
      const previous = stream;
      if (stream) {
        setStream((current) => current ? { ...current, cancelled: true, paused: false, pausedAt: 0 } : current);
      }
      try {
        const raw = await mutation.mutate();
        const parsed = resolveSettlement(raw, settlement);
        setSettled(parsed);
        return { txHash: extractTxHash(raw), settlement: parsed };
      } catch (error) {
        if (previous) setStream(previous);
        throw error;
      }
    }
    setIsConfirming(true);
  }, [client, mutation, setStream, settlement, stream]);
  const dismissCancel = useCallback(() => setIsConfirming(false), []);
  const confirmCancel = useCallback(async (): Promise<CancelStreamSuccess> => {
    if (!settlement) throw new Error('Stream settlement is not available yet.');
    const previous = stream;
    if (stream) {
      setStream((current) => current ? { ...current, cancelled: true, paused: false, pausedAt: 0 } : current);
    }
    setIsConfirming(false);
    try {
      const raw = await mutation.mutate();
      const parsed = resolveSettlement(raw, settlement);
      setSettled(parsed);
      return { txHash: extractTxHash(raw), settlement: parsed };
    } catch (error) {
      if (previous) setStream(previous);
      throw error;
    }
  }, [mutation, setStream, settlement, stream]);
  const reset = useCallback(() => {
    setIsConfirming(false);
    setSettled(null);
    mutation.reset();
  }, [mutation.reset]);

  return {
    ...mutation,
    cancel,
    confirmCancel,
    dismissCancel,
    isConfirming,
    isCancelling: mutation.isPending,
    settlement,
    settled,
    estimatedRefund: settlement?.senderRefundAmount ?? null,
    reset,
  };
}
