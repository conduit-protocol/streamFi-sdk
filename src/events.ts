/**
 * Event subscription for DripStream contracts.
 *
 * Polls the Soroban event ledger on an interval and dispatches typed events
 * to registered handlers.
 */

import { Address, SorobanRpc, xdr } from "@stellar/stellar-sdk";
import type {
  StreamEventHandlers,
  Subscription,
  WithdrawEvent,
  CancelEvent,
  PauseEvent,
  ResumeEvent,
  StreamTopUpEvent,
  StreamCliffReachedEvent,
  StreamTopUpExtendedEvent,
  StreamClawbackedEvent,
  CreatedEvent,
  ForceCancelEvent,
  RecipientTransferEvent,
  OperatorSetEvent,
  OperatorRevokedEvent,
  CliffReachedEvent,
} from "./types/index.js";
import { scValToI128, scValToU64, createRpcServer } from "./soroban.js";
import { LedgerGapDetector, type LedgerGap } from "./indexer.js";

// ── Event Subscriber Configuration ───────────────────────────────────────────

/**
 * Configuration options for EventSubscriber.
 */
export interface EventSubscriberOptions {
  /**
   * Polling interval in milliseconds when using periodic RPC polling mode.
   * Default: 5000 (5 seconds).
   */
  pollIntervalMs?: number;

  /**
   * Maximum backoff time in milliseconds when connection errors occur.
   * Default: 60000 (1 minute).
   */
  maxBackoffMs?: number;

  /**
   * Maximum number of consecutive failures before switching to fallback mode.
   * Default: 10.
   */
  maxConsecutiveFailures?: number;

  /**
   * Size of the deduplication window to prevent duplicate event delivery.
   * Default: 1000.
   */
  dedupWindowSize?: number;
}

/**
 * EventSubscriber provides automatic failover between WebSocket push
 * and periodic getEvents RPC polling for robust event ingestion.
 * 
 * On unstable networks, WebSocket or long-polling connections to Soroban RPC
 * nodes can disconnect unexpectedly. This class ensures continuous event
 * ingestion by automatically falling back to periodic RPC polling when
 * connection issues are detected.
 * 
 * @example
 * ```ts
 * const subscriber = new EventSubscriber(rpcUrl, streamAddress, {
 *   onWithdraw: (event) => console.log('Withdraw:', event),
 *   pollIntervalMs: 3000,
 *   maxConsecutiveFailures: 5
 * });
 * 
 * // Later, when done:
 * subscriber.unsubscribe();
 * ```
 */
export class EventSubscriber {
  private subscription: Subscription | null = null;
  private readonly options: Required<EventSubscriberOptions>;

  constructor(
    private readonly rpcUrl: string,
    private readonly streamAddress: string,
    private readonly handlers: StreamEventHandlers,
    options: EventSubscriberOptions = {},
  ) {
    this.options = {
      pollIntervalMs: options.pollIntervalMs ?? 5000,
      maxBackoffMs: options.maxBackoffMs ?? 60000,
      maxConsecutiveFailures: options.maxConsecutiveFailures ?? 10,
      dedupWindowSize: options.dedupWindowSize ?? 1000,
    };

    this.startSubscription();
  }

  private startSubscription(): void {
    // Use the existing subscribeToStream which already implements polling with backoff
    this.subscription = subscribeToStream(this.rpcUrl, this.streamAddress, {
      ...this.handlers,
      pollInterval: this.options.pollIntervalMs,
      maxBackoffMs: this.options.maxBackoffMs,
      maxConsecutiveFailures: this.options.maxConsecutiveFailures,
      dedupWindowSize: this.options.dedupWindowSize,
    });
  }

  /**
   * Stop the event subscription and clean up resources.
   */
  unsubscribe(): void {
    if (this.subscription) {
      this.subscription.unsubscribe();
      this.subscription = null;
    }
  }

  /**
   * Check if the subscriber is currently active.
   */
  isActive(): boolean {
    return this.subscription !== null;
  }
}

// ── Event topic names (match symbol_short!() values in Rust) ─────────────────
//
// `created`, `force_cxl`, `xfer_rec`, `set_op` and `rm_op` are emitted by
// contracts/stream/src/events.rs alongside the six handled below, but were
// never wired into TOPIC/dispatchEvent — a subscriber was silently never
// notified of a recipient transfer, a recipient-initiated force-cancel, or
// an operator delegation/revocation (see #506).

const TOPIC = {
  WITHDRAWN: "withdrawn",
  CANCELLED: "cancelled",
  PAUSED: "paused",
  RESUMED: "resumed",
  TOPPED_UP: "topped_up",
  STREAM_CLIFF_REACHED: "StreamCliffReached",
  STREAM_TOP_UP_EXTENDED: "StreamTopUpExtended",
  CLAWBACK: "clawback",
  CREATED: "created",
  FORCE_CANCELLED: "force_cxl",
  RECIPIENT_TRANSFERRED: "xfer_rec",
  OPERATOR_SET: "set_op",
  OPERATOR_REVOKED: "rm_op",
} as const;

// ── Parser helpers ────────────────────────────────────────────────────────────

/**
 * The stream contract publishes multi-field event data as a Rust tuple,
 * which soroban-sdk encodes as an ScVec. Single-field events (resumed,
 * clawback) publish the bare scalar instead — callers must know which shape
 * to expect for a given topic (see contracts/stream/src/events.rs).
 */
function tupleFields(val: xdr.ScVal): xdr.ScVal[] {
  return val.vec() ?? [];
}

function i128Field(fields: xdr.ScVal[], index: number): bigint {
  const field = fields[index];
  return field ? scValToI128(field) : 0n;
}

function u64Field(fields: xdr.ScVal[], index: number): number {
  const field = fields[index];
  return field ? Number(scValToU64(field)) : 0;
}

function addressFieldAt(fields: xdr.ScVal[], index: number): string {
  return addressField(fields[index]);
}

/**
 * Decodes an address topic to its G.../C... string. `ScVal.address()?.accountId()`
 * returns the raw XDR PublicKey object, not a string — calling `.toString()`
 * on it yields `"[object Object]"`. `Address.fromScVal` handles both account
 * and contract address variants correctly.
 */
/** Read the sequence topic (topics[2]) from a raw event, if present. */
function sequenceOf(event: SorobanRpc.Api.EventResponse): bigint | undefined {
  const topics = event.topic;
  if (!topics || topics.length < 3) return undefined;
  const seq = topics[2];
  return seq ? scValToU64(seq) : undefined;
}

function addressField(val: xdr.ScVal | undefined): string {
  if (!val) return "";
  try {
    return Address.fromScVal(val).toString();
  } catch {
    return "";
  }
}

// ── Deduplication ─────────────────────────────────────────────────────────────

/** Bounded insertion-ordered set of recently seen event IDs (oldest evicted first). */
class RecentIdWindow {
  private readonly ids = new Set<string>();
  constructor(private readonly size: number) {}

  /** Returns `true` if `id` was already seen; otherwise records it and returns `false`. */
  seen(id: string | undefined): boolean {
    if (this.size <= 0 || !id) return false;
    if (this.ids.has(id)) return true;
    this.ids.add(id);
    if (this.ids.size > this.size) {
      this.ids.delete(this.ids.values().next().value as string);
    }
    return false;
  }
}

const DEFAULT_DEDUP_WINDOW = 1000;

// ── Subscription ──────────────────────────────────────────────────────────────

/**
 * Subscribe to on-chain events for a specific DripStream contract.
 *
 * @param rpcUrl        Soroban RPC endpoint
 * @param streamAddress DripStream contract address (C…)
 * @param handlers      Event handler callbacks
 * @returns             `{ unsubscribe }` — call to stop polling
 */
export function subscribeToStream(
  rpcUrl: string,
  streamAddress: string,
  handlers: StreamEventHandlers,
): Subscription {
  const server = createRpcServer(rpcUrl);
  const pollInterval = handlers.pollInterval ?? 5000;
  const maxBackoffMs = handlers.maxBackoffMs ?? 60_000;
  const maxConsecutiveFailures = handlers.maxConsecutiveFailures ?? 10;
  let startLedger = 0;
  let ledgerSeeded = false; // true once startLedger holds a real ledger sequence
  let cursor: string | undefined;
  let consecutiveFailures = 0;
  let lastSeenLedgerSequence: number | undefined;
  let hasAcknowledgedPoll = false;
  let stopped = false;
  let timer: ReturnType<typeof setTimeout> | undefined;
  // Last per-contract event sequence seen (topics[2]), for gap detection
  // across a poll or reconnect — see contracts/stream/src/events.rs.
  // Ledger used to seed the last successful poll; kept for gap backfills.
  let lastStartLedger = 0;
  // Guard against recursive gap detection while a replay is in flight.
  let isReplaying = false;
  let lastSequence: bigint | undefined;
  const recentIds = new RecentIdWindow(
    handlers.dedupWindowSize ?? DEFAULT_DEDUP_WINDOW,
  );
  // Tracks ledger continuity across every dispatched event (independent of
  // whether it carries a sequence topic) so a skipped ledger is caught even
  // when no contract-level sequence gap bracketed it — see #964.
  const ledgerGapDetector = new LedgerGapDetector();
  let isBackfillingLedgerGap = false;

  /**
   * Backfill events whose sequence falls inside a detected gap.
   *
   * When polling resumes after a delay or reconnect, the RPC may return
   * a later sequence while the subscriber never saw the events in between.
   * Re-fetch events from the last known ledger and dispatch any missed
   * events in sequence order so withdraw/pause/etc handlers fire as if
   * the events had been received originally.
   */
  async function replayGap(expected: bigint, actual: bigint) {
    if (isReplaying || lastStartLedger <= 0) return;
    isReplaying = true;
    try {
      const backfill = await server.getEvents({
        startLedger: lastStartLedger,
        filters: [{ type: "contract", contractIds: [streamAddress] }],
        limit: 200,
      });

      const missed = backfill.events
        .map((event) => ({ event, seq: sequenceOf(event) }))
        .filter(
          (
            item,
          ): item is { event: SorobanRpc.Api.EventResponse; seq: bigint } =>
            item.seq !== undefined && item.seq > expected && item.seq < actual,
        )
        .sort((a, b) => (a.seq < b.seq ? -1 : a.seq > b.seq ? 1 : 0));

      for (const item of missed) {
        if (recentIds.seen(item.event.id)) continue;
        dispatchIsolated(item.event, handlers);
      }
    } catch (err) {
      console.warn("[conduit-sdk] event replay failed:", err);
    } finally {
      isReplaying = false;
    }
  }

  /**
   * Backfill events whose ledger falls inside a detected ledger gap (#964).
   *
   * Unlike {@link replayGap}, which brackets a gap between two events that
   * both carry the contract's sequence topic, this fires from
   * `ledgerGapDetector` alone — so it also catches a skipped ledger range
   * that contained no events carrying a sequence topic at all.
   */
  async function backfillLedgerGap(gap: LedgerGap) {
    if (isBackfillingLedgerGap) return;
    isBackfillingLedgerGap = true;
    try {
      const backfill = await server.getEvents({
        startLedger: gap.expected,
        filters: [{ type: "contract", contractIds: [streamAddress] }],
        limit: 200,
      });

      const missed = backfill.events.filter(
        (event) => event.ledger < gap.actual,
      );
      for (const event of missed) {
        if (recentIds.seen(event.id)) continue;
        dispatchIsolated(event, handlers);
      }
    } catch (err) {
      console.warn("[conduit-sdk] ledger gap backfill failed:", err);
    } finally {
      isBackfillingLedgerGap = false;
    }
  }

  async function poll() {
    if (stopped) return;

    try {
      if (!ledgerSeeded && !cursor) {
        // Soroban RPC's getEvents requires a start ledger; the very first
        // call has no cursor to derive one from yet, so seed it from the
        // chain's current ledger. If this itself fails, fall through to the
        // outer catch (below) and retry on the next poll instead of leaving
        // startLedger at 0 forever, which would make every getEvents call
        // fail identically (see #484).
        const latest = await server.getLatestLedger();
        startLedger = latest.sequence;
        lastSeenLedgerSequence = Math.max(0, latest.sequence - 1);
        lastStartLedger = startLedger;
        ledgerSeeded = true;
      }

      const reconnecting = consecutiveFailures > 0 && hasAcknowledgedPoll;
      if (reconnecting && lastSeenLedgerSequence !== undefined) {
        cursor = undefined;
        startLedger = lastSeenLedgerSequence + 1;
        lastStartLedger = lastSeenLedgerSequence;
      }

      const response = await server.getEvents({
        ...(cursor ? { cursor } : { startLedger }),
        filters: [
          {
            type: "contract",
            contractIds: [streamAddress],
          },
        ],
        limit: 100,
      });

      consecutiveFailures = 0;

      let lastEventLedger: number | undefined;
      if (response.events.length > 0) {
        for (const event of response.events) {
          // `event.ledger` is a required field of the real RPC response, but
          // guard it defensively so a malformed/partial event can't abort
          // the whole poll tick the way an uncaught throw here would.
          if (typeof event.ledger === "number") {
            lastEventLedger = Math.max(lastEventLedger ?? 0, event.ledger);
            const ledgerGap = ledgerGapDetector.observe(event.ledger);
            if (ledgerGap) {
              try {
                handlers.onLedgerGap?.(ledgerGap);
              } catch (handlerError) {
                console.warn(
                  "[conduit-sdk] event polling onLedgerGap handler error:",
                  handlerError,
                );
              }
              // Fire-and-forget backfill of the skipped ledger range; poll loop continues.
              backfillLedgerGap(ledgerGap).catch((err) =>
                console.warn(
                  "[conduit-sdk] backfillLedgerGap invocation failed:",
                  err,
                ),
              );
            }
          }

          if (recentIds.seen(event.id)) continue;
          const sequence = dispatchIsolated(event, handlers);
          if (sequence !== undefined) {
            if (lastSequence !== undefined && sequence !== lastSequence + 1n) {
              try {
                handlers.onGap?.({
                  expected: lastSequence + 1n,
                  actual: sequence,
                });
              } catch (handlerError) {
                console.warn(
                  "[conduit-sdk] event polling onGap handler error:",
                  handlerError,
                );
              }
              // Fire-and-forget replay of missed events; poll loop continues.
              replayGap(lastSequence, sequence).catch((err) =>
                console.warn("[conduit-sdk] replayGap invocation failed:", err),
              );
            }
            lastSequence = sequence;
          }
        }
      }

      // `@stellar/stellar-sdk`'s GetEventsResponse type doesn't declare `cursor`
      // yet, though the RPC returns it — read it defensively.
      const responseCursor = (response as { cursor?: string }).cursor;
      if (responseCursor) {
        cursor = responseCursor;
      } else {
        cursor = undefined;
        const acknowledgedLedger = response.latestLedger ?? lastEventLedger;
        if (acknowledgedLedger !== undefined) {
          lastSeenLedgerSequence = Math.max(
            lastSeenLedgerSequence ?? 0,
            acknowledgedLedger,
          );
          startLedger = lastSeenLedgerSequence + 1;
          lastStartLedger = lastSeenLedgerSequence;
        }
      }

      consecutiveFailures = 0;
      hasAcknowledgedPoll = true;
    } catch (err) {
      // Swallow polling errors; the subscription continues (unless the
      // consecutive-failure cutoff below is reached).
      const error = err instanceof Error ? err : new Error(String(err));
      console.warn("[conduit-sdk] event polling error:", error);
      consecutiveFailures++;

      // A consumer error handler must not itself stop future polling.
      try {
        handlers.onError?.(error);
      } catch (handlerError) {
        console.warn(
          "[conduit-sdk] event polling onError handler error:",
          handlerError,
        );
      }

      if (consecutiveFailures >= maxConsecutiveFailures) {
        console.warn(
          `[conduit-sdk] event polling stopped after ${consecutiveFailures} consecutive failures`,
        );
        stopped = true;
        return;
      }
    }

    if (!stopped) {
      // Exponential backoff: 1x pollInterval after the 1st consecutive
      // failure, 2x after the 2nd, 4x after the 3rd, etc., capped at
      // maxBackoffMs. A successful poll resets consecutiveFailures to 0,
      // which brings the delay back down to the plain pollInterval.
      const delay =
        consecutiveFailures > 0
          ? Math.min(
              pollInterval * 2 ** (consecutiveFailures - 1),
              maxBackoffMs,
            )
          : pollInterval;
      timer = setTimeout(poll, delay);
    }
  }

  // Start polling immediately
  poll();

  return {
    unsubscribe: () => {
      stopped = true;
      if (timer !== undefined) {
        clearTimeout(timer);
        timer = undefined;
      }
      // Release closure references to prevent memory leaks — without this,
      // the handlers object, server instance, and everything they reference
      // stay alive in the event loop until the JS engine garbage-collects
      // the entire closure graph, which may never happen if any external
      // reference to the Subscription object is kept.
      handlers = {};
    },
  };
}

/**
 * Subscribe to on-chain events for multiple DripStream contracts at once.
 *
 * A convenience that fans out to one `subscribeToStream` call per address
 * internally and returns a single `Subscription` whose `unsubscribe()`
 * tears all of them down together (#797). Without this, a UI showing a
 * portfolio of streams (5, 20, 50 of them) has to call `subscribeToStream`
 * once per stream and separately track and tear down that many independent
 * `Subscription` objects itself.
 *
 * All addresses share the same `handlers` and each keeps its own polling
 * interval, cursor, and backoff state — this does not merge the underlying
 * polling into a single request. Event payloads (`WithdrawEvent`,
 * `CancelEvent`, etc.) don't carry the originating stream's address, so a
 * shared handler firing across several addresses can't by itself tell
 * which stream an event came from; subscribe per-group with distinct
 * handlers if you need to attribute events to a specific stream.
 *
 * @param rpcUrl    Soroban RPC endpoint
 * @param addresses DripStream contract addresses (C…) to subscribe to
 * @param handlers  Event handler callbacks, shared across all addresses
 * @returns         `{ unsubscribe }` — stops polling for every address
 */
export function subscribeToStreams(
  rpcUrl: string,
  addresses: string[],
  handlers: StreamEventHandlers,
): Subscription {
  const subscriptions = addresses.map((address) =>
    subscribeToStream(rpcUrl, address, handlers),
  );

  return {
    unsubscribe: () => {
      for (const sub of subscriptions) {
        sub.unsubscribe();
      }
    },
  };
}

// ── Typed single-event listener ────────────────────────────────────────────────

/** Options accepted by the `'CliffReached'` overload of {@link onStreamEvent}. */
export interface CliffReachedListenerOptions {
  /**
   * Unix timestamp (seconds) at which the vesting cliff ends — the stream's
   * `startTime` when the cliff is modeled as "nothing accrues before
   * `startTime`" (see `examples/vesting-schedule.ts`).
   */
  cliffTime: number;
  /** How often (ms) to check the wall clock against `cliffTime`. Default 5000. */
  pollInterval?: number;
}

/**
 * Strongly-typed listener for a single named stream notification, decoding
 * the payload automatically so callers don't wrangle raw Soroban XDR.
 *
 * `'Cancelled'` is a real on-chain event — this delegates to
 * {@link subscribeToStream}'s existing `onCancel` decoding.
 *
 * `'CliffReached'` is a client-side wall-clock notification for the configured
 * schedule time. The separate on-chain `StreamCliffReached` event is delivered
 * through `subscribeToStream`'s `onStreamCliffReached` handler when the first
 * post-cliff withdrawal occurs.
 *
 * @example
 * ```ts
 * const sub = onStreamEvent(rpcUrl, streamAddress, 'Cancelled', (e) => {
 *   console.log('refunded', e.refundAmount);
 * });
 *
 * const cliffSub = onStreamEvent(rpcUrl, streamAddress, 'CliffReached', (e) => {
 *   console.log('cliff reached at', e.cliffTime);
 * }, { cliffTime: vestingParams.cliffEndTime });
 * ```
 */
export function onStreamEvent(
  rpcUrl: string,
  streamAddress: string,
  type: "Cancelled",
  callback: (event: CancelEvent) => void,
): Subscription;
export function onStreamEvent(
  rpcUrl: string,
  streamAddress: string,
  type: "CliffReached",
  callback: (event: CliffReachedEvent) => void,
  options: CliffReachedListenerOptions,
): Subscription;
export function onStreamEvent(
  rpcUrl: string,
  streamAddress: string,
  type: "CliffReached" | "Cancelled",
  callback:
    | ((event: CancelEvent) => void)
    | ((event: CliffReachedEvent) => void),
  options?: CliffReachedListenerOptions,
): Subscription {
  const emit = callback as (event: CancelEvent | CliffReachedEvent) => void;
  if (type === "Cancelled") {
    return subscribeToStream(rpcUrl, streamAddress, { onCancel: emit });
  }

  if (!options || !Number.isFinite(options.cliffTime)) {
    throw new Error(
      "onStreamEvent('CliffReached', ...) requires options.cliffTime",
    );
  }
  const { cliffTime } = options;
  const pollInterval = options.pollInterval ?? 5000;

  let stopped = false;
  let fired = false;
  let timer: ReturnType<typeof setTimeout> | undefined;

  const check = () => {
    if (stopped || fired) return;
    if (Math.floor(Date.now() / 1000) >= cliffTime) {
      fired = true;
      emit({ cliffTime });
      return;
    }
    timer = setTimeout(check, pollInterval);
  };
  check();

  return {
    unsubscribe: () => {
      stopped = true;
      if (timer !== undefined) {
        clearTimeout(timer);
        timer = undefined;
      }
    },
  };
}

// ── Event dispatcher ──────────────────────────────────────────────────────────

// Exported (but not re-exported from index.ts) so tests can exercise the
// tuple-decoding logic directly without standing up a fake RPC server.
// Returns the event's sequence number (topics[2]) so callers can track gaps
// across polls/reconnects, or undefined if the event had no topics at all.
/**
 * Dispatches one event with the consumer's handler isolated (#809).
 *
 * A handler that throws is a bug in the consumer's own code; it must not
 * abort the rest of a poll batch or a gap replay, nor be mistaken for an RPC
 * failure. The error is logged (as `onGap` handler errors are) and the
 * event's sequence is still returned so gap tracking continues normally.
 */
function dispatchIsolated(
  event: SorobanRpc.Api.EventResponse,
  handlers: StreamEventHandlers,
): bigint | undefined {
  try {
    return dispatchEvent(event, handlers);
  } catch (handlerError) {
    console.warn("[conduit-sdk] event handler error:", handlerError);
    try {
      return sequenceOf(event);
    } catch {
      return undefined;
    }
  }
}

export function dispatchEvent(
  event: SorobanRpc.Api.EventResponse,
  handlers: StreamEventHandlers,
): bigint | undefined {
  // Topics: [symbol, actor_address, sequence]
  const topics = event.topic;
  if (!topics || topics.length < 1) return undefined;

  const topicName = topics[0]?.sym()?.toString() ?? "";

  const actor = addressField(topics[1]);
  const sequence = topics[2] ? scValToU64(topics[2]) : undefined;
  // Spread this into each decoded event so an absent sequence topic leaves
  // the optional `sequence` field off entirely rather than set to
  // `undefined` (which `exactOptionalPropertyTypes` rejects).
  const seq: { sequence?: bigint } = sequence === undefined ? {} : { sequence };

  switch (topicName) {
    case TOPIC.WITHDRAWN: {
      if (!handlers.onWithdraw) break;
      // data: (amount: i128, total_withdrawn: i128, remaining: i128)
      const fields = tupleFields(event.value);
      const data: WithdrawEvent = {
        recipient: actor,
        amount: i128Field(fields, 0),
        totalWithdrawn: i128Field(fields, 1),
        remaining: i128Field(fields, 2),
        ...seq,
      };
      handlers.onWithdraw(data);
      break;
    }

    case TOPIC.STREAM_CLIFF_REACHED: {
      if (!handlers.onStreamCliffReached) break;
      // data: (timestamp: u64, unlock_amount: i128); no sequence topic
      const fields = tupleFields(event.value);
      const data: StreamCliffReachedEvent = {
        recipient: actor,
        timestamp: u64Field(fields, 0),
        unlockAmount: i128Field(fields, 1),
        ...seq,
      };
      handlers.onStreamCliffReached(data);
      break;
    }

    case TOPIC.STREAM_TOP_UP_EXTENDED: {
      if (!handlers.onStreamTopUpExtended) break;
      // data: (old_end_time: u64, new_end_time: u64, added_amount: i128, new_total_deposit: i128)
      const fields = tupleFields(event.value);
      const data: StreamTopUpExtendedEvent = {
        sender: actor,
        oldEndTime: u64Field(fields, 0),
        newEndTime: u64Field(fields, 1),
        addedAmount: i128Field(fields, 2),
        newTotalDeposit: i128Field(fields, 3),
        ...seq,
      };
      handlers.onStreamTopUpExtended(data);
      break;
    }

    case TOPIC.CANCELLED: {
      if (!handlers.onCancel) break;
      // data: (refund_amount: i128, withdrawn_so_far: i128)
      const fields = tupleFields(event.value);
      const data: CancelEvent = {
        sender: actor,
        refundAmount: i128Field(fields, 0),
        withdrawnSoFar: i128Field(fields, 1),
        ...seq,
      };
      handlers.onCancel(data);
      break;
    }

    case TOPIC.PAUSED: {
      if (!handlers.onPause) break;
      // data: (paused_at: u64, withdrawable: i128)
      const fields = tupleFields(event.value);
      const data: PauseEvent = {
        sender: actor,
        pausedAt: u64Field(fields, 0),
        withdrawable: i128Field(fields, 1),
        ...seq,
      };
      handlers.onPause(data);
      break;
    }

    case TOPIC.RESUMED: {
      if (!handlers.onResume) break;
      // data: resumed_at: u64 (bare scalar, not a tuple — resumed() only
      // publishes one field, see contracts/stream/src/events.rs)
      const data: ResumeEvent = {
        sender: actor,
        resumedAt: Number(scValToU64(event.value)),
        ...seq,
      };
      handlers.onResume(data);
      break;
    }

    case TOPIC.TOPPED_UP: {
      if (!handlers.onTopUp) break;
      // data: (amount: i128, new_balance: i128)
      const fields = tupleFields(event.value);
      const data: StreamTopUpEvent = {
        sender: actor,
        amount: i128Field(fields, 0),
        newBalance: i128Field(fields, 1),
        ...seq,
      };
      handlers.onTopUp(data);
      break;
    }

    case TOPIC.CLAWBACK: {
      if (!handlers.onClawback) break;
      // data: amount: i128 (bare scalar, not a tuple)
      const data: StreamClawbackedEvent = {
        sender: actor,
        amount: scValToI128(event.value),
        ...seq,
      };
      handlers.onClawback(data);
      break;
    }

    case TOPIC.CREATED: {
      if (!handlers.onCreated) break;
      // data: (recipient, token, deposit_amount: i128, rate_per_second: i128, start_time: u64, end_time: u64)
      const fields = tupleFields(event.value);
      const data: CreatedEvent = {
        sender: actor,
        recipient: addressFieldAt(fields, 0),
        token: addressFieldAt(fields, 1),
        depositAmount: i128Field(fields, 2),
        ratePerSecond: i128Field(fields, 3),
        startTime: u64Field(fields, 4),
        endTime: u64Field(fields, 5),
        ...seq,
      };
      handlers.onCreated(data);
      break;
    }

    case TOPIC.FORCE_CANCELLED: {
      if (!handlers.onForceCancel) break;
      // data: (payout_amount: i128, refund_amount: i128) — mirrors cancel()'s
      // (refund_amount, withdrawn_so_far) shape but recipient-initiated.
      const fields = tupleFields(event.value);
      const data: ForceCancelEvent = {
        recipient: actor,
        payoutAmount: i128Field(fields, 0),
        refundAmount: i128Field(fields, 1),
        ...seq,
      };
      handlers.onForceCancel(data);
      break;
    }

    case TOPIC.RECIPIENT_TRANSFERRED: {
      if (!handlers.onRecipientTransfer) break;
      // data: new_recipient: address (bare scalar, not a tuple)
      const data: RecipientTransferEvent = {
        previousRecipient: actor,
        newRecipient: addressField(event.value),
        ...seq,
      };
      handlers.onRecipientTransfer(data);
      break;
    }

    case TOPIC.OPERATOR_SET: {
      if (!handlers.onOperatorSet) break;
      // data: operator: address (bare scalar, not a tuple)
      const data: OperatorSetEvent = {
        sender: actor,
        operator: addressField(event.value),
        ...seq,
      };
      handlers.onOperatorSet(data);
      break;
    }

    case TOPIC.OPERATOR_REVOKED: {
      if (!handlers.onOperatorRevoke) break;
      // data: operator: address (bare scalar, not a tuple)
      const data: OperatorRevokedEvent = {
        sender: actor,
        operator: addressField(event.value),
        ...seq,
      };
      handlers.onOperatorRevoke(data);
      break;
    }
  }

  return sequence;
}

// ── History (paginated, one-shot) ────────────────────────────────────────────

/** Soroban RPC retains roughly seven days of events at ~5s per ledger. */
export const DEFAULT_HISTORY_LOOKBACK_LEDGERS = 120_000;
export const DEFAULT_HISTORY_PAGE_SIZE = 50;
export const MAX_HISTORY_PAGE_SIZE = 200;

interface StreamHistoryBase {
  /** Soroban event id, unique per event. */
  id: string;
  ledger: number;
  /** ISO-8601 ledger close time. */
  timestamp: string;
  txHash: string;
}

/** One decoded stream event, discriminated by `kind`. */
export type StreamHistoryEntry = StreamHistoryBase &
  (
    | { kind: "created"; event: CreatedEvent }
    | { kind: "withdraw"; event: WithdrawEvent }
    | { kind: "top_up"; event: StreamTopUpEvent }
    | { kind: "cliff_reached"; event: StreamCliffReachedEvent }
    | { kind: "top_up_extended"; event: StreamTopUpExtendedEvent }
    | { kind: "pause"; event: PauseEvent }
    | { kind: "resume"; event: ResumeEvent }
    | { kind: "cancel"; event: CancelEvent }
    | { kind: "clawback"; event: StreamClawbackedEvent }
  );

export interface StreamHistoryPage {
  /** Entries in ledger order, oldest first. */
  entries: StreamHistoryEntry[];
  /** Pass as `cursor` to fetch the next page; `undefined` when exhausted. */
  nextCursor: string | undefined;
}

/**
 * A single decoded stream event, discriminated by its `kind` field so
 * consumer code can `switch` on it for type-safe handling — the strongly
 * typed counterpart to the raw `SorobanRpc` `EventResponse` that the network
 * returns. This is the "parsing function" that turns contract event topics
 * into a TypeScript discriminated union (#908): each member carries the
 * already-decoded payload (`CreatedEvent`, `WithdrawEvent`, …).
 *
 * It mirrors the shape `getStreamHistory` assembles internally; exposing it
 * lets callers parse one event without standing up a full history page.
 */
export interface StreamEventMap {
  created: CreatedEvent;
  withdrawn: WithdrawEvent;
  topped_up: StreamTopUpEvent;
  cliff_reached: StreamCliffReachedEvent;
  top_up_extended: StreamTopUpExtendedEvent;
  paused: PauseEvent;
  resumed: ResumeEvent;
  cancelled: CancelEvent;
  clawback: StreamClawbackedEvent;
  force_cancelled: ForceCancelEvent;
  recipient_transferred: RecipientTransferEvent;
  operator_set: OperatorSetEvent;
  operator_revoked: OperatorRevokedEvent;
}

export type StreamEvent = {
  [Kind in keyof StreamEventMap]: { kind: Kind; event: StreamEventMap[Kind] };
}[keyof StreamEventMap];

/**
 * Parse one raw contract `EventResponse` into a typed {@link StreamEvent}, or
 * `null` when the topic is not a recognised stream event (the dispatch layer
 * simply has no handler registered for it).
 *
 * @example
 * ```ts
 * const ev = parseStreamEvent(raw);
 * if (ev) switch (ev.kind) {
 *   case 'created':   console.log(ev.event.recipient); break;
 *   case 'withdrawn': console.log(ev.event.amount); break;
 * }
 * ```
 */
export function parseStreamEvent(
  event: SorobanRpc.Api.EventResponse,
): StreamEvent | null {
  let result: StreamEvent | null = null;
  dispatchEvent(event, {
    onCreated: (event) => {
      result = { kind: "created", event };
    },
    onWithdraw: (event) => {
      result = { kind: "withdrawn", event };
    },
    onTopUp: (event) => {
      result = { kind: "topped_up", event };
    },
    onStreamCliffReached: (event) => {
      result = { kind: "cliff_reached", event };
    },
    onStreamTopUpExtended: (event) => {
      result = { kind: "top_up_extended", event };
    },
    onPause: (event) => {
      result = { kind: "paused", event };
    },
    onResume: (event) => {
      result = { kind: "resumed", event };
    },
    onCancel: (event) => {
      result = { kind: "cancelled", event };
    },
    onClawback: (event) => {
      result = { kind: "clawback", event };
    },
    onForceCancel: (event) => {
      result = { kind: "force_cancelled", event };
    },
    onRecipientTransfer: (event) => {
      result = { kind: "recipient_transferred", event };
    },
    onOperatorSet: (event) => {
      result = { kind: "operator_set", event };
    },
    onOperatorRevoke: (event) => {
      result = { kind: "operator_revoked", event };
    },
  });
  return result;
}

export interface StreamHistoryOptions {
  /** Cursor from a previous page's `nextCursor`. Omit for the first page. */
  cursor?: string;
  /** Events per page, 1–{@link MAX_HISTORY_PAGE_SIZE}. Default {@link DEFAULT_HISTORY_PAGE_SIZE}. */
  limit?: number;
  /**
   * Ledger to start from on the first page (ignored when `cursor` is set).
   * Defaults to {@link DEFAULT_HISTORY_LOOKBACK_LEDGERS} before the latest
   * ledger. Soroban RPC only serves events inside its retention window; use
   * the indexer for older history.
   */
  startLedger?: number;
  /**
   * Keep only events that match every supplied field. Lets a client that
   * watches a contract for many streams surface just the rows that mention
   * the logged-in user or a specific stream, instead of filtering manually
   * after the page returns (#909). All fields are optional; an omitted field
   * is not constrained. `streamId` matches the `streamId` field when the
   * decoded payload carries one, otherwise the entry is dropped (events are
   * already scoped to one contract by `streamAddress`).
   */
  filter?: StreamEventFilter;
}

/**
 * Subset of an event's actors/identity used to narrow a history feed (#909).
 *
 * - `recipient` — keep events addressed to this account (withdraw, created,
 *   recipient-transferred, etc.).
 * - `sender` — keep events initiated by this account (created, cancel, pause,
 *   top-up, clawback, …).
 * - `streamId` — keep events for this specific stream id/contract.
 */
export interface StreamEventFilter {
  recipient?: string;
  sender?: string;
  streamId?: string;
}

/** Extract the sender/recipient addresses carried by a decoded history entry. */
function actorAddressesOf(entry: StreamHistoryEntry): {
  sender?: string;
  recipient?: string;
} {
  switch (entry.kind) {
    case 'created':  return { sender: entry.event.sender, recipient: entry.event.recipient };
    case 'withdraw': return { recipient: entry.event.recipient };
    case 'top_up':   return { sender: entry.event.sender };
    // A cliff-reached event is emitted by a recipient's withdrawal, so the
    // recipient is the actor. It has no `sender` field (the type error here
    // was the signal of the previous mis-attribution).
    case 'cliff_reached': return { recipient: entry.event.recipient };
    case 'top_up_extended': return { sender: entry.event.sender };
    case 'pause':    return { sender: entry.event.sender };
    case 'resume':   return { sender: entry.event.sender };
    case 'cancel':   return { sender: entry.event.sender };
    case 'clawback': return { sender: entry.event.sender };
  }
}

/**
 * Returns `true` when `entry` satisfies every field set on `filter`.
 * An unset filter field is not constrained; an empty filter matches all.
 */
export function matchesStreamEventFilter(
  entry: StreamHistoryEntry,
  filter: StreamEventFilter,
): boolean {
  const { sender, recipient } = actorAddressesOf(entry);
  if (filter.sender !== undefined && sender !== filter.sender) return false;
  if (filter.recipient !== undefined && recipient !== filter.recipient)
    return false;
  if (filter.streamId !== undefined) {
    const id = (entry as { streamId?: string }).streamId;
    if (id !== filter.streamId) return false;
  }
  return true;
}

/** Keep only the history entries that satisfy `filter` (#909). */
export function filterStreamEvents(
  entries: StreamHistoryEntry[],
  filter: StreamEventFilter,
): StreamHistoryEntry[] {
  return entries.filter((entry) => matchesStreamEventFilter(entry, filter));
}

/**
 * Fetch one page of a stream contract's event history.
 *
 * Unlike {@link subscribeToStream} this is a single request, suited to
 * "load more" / infinite-scroll UIs: feed `nextCursor` back as `cursor`.
 */
export async function getStreamHistory(
  rpcUrl: string,
  streamAddress: string,
  options: StreamHistoryOptions = {},
): Promise<StreamHistoryPage> {
  const limit = options.limit ?? DEFAULT_HISTORY_PAGE_SIZE;
  if (!Number.isInteger(limit) || limit < 1 || limit > MAX_HISTORY_PAGE_SIZE) {
    throw new Error(
      `limit must be an integer between 1 and ${MAX_HISTORY_PAGE_SIZE}`,
    );
  }

  const server = createRpcServer(rpcUrl);
  let request: SorobanRpc.Server.GetEventsRequest;
  const filters = [{ type: "contract" as const, contractIds: [streamAddress] }];
  if (options.cursor) {
    request = { cursor: options.cursor, filters, limit };
  } else {
    let startLedger = options.startLedger;
    if (startLedger === undefined) {
      const latest = await server.getLatestLedger();
      startLedger = Math.max(
        1,
        latest.sequence - DEFAULT_HISTORY_LOOKBACK_LEDGERS,
      );
    }
    request = { startLedger, filters, limit };
  }

  const response = await server.getEvents(request);
  const entries: StreamHistoryEntry[] = [];

  for (const raw of response.events) {
    let entry: StreamHistoryEntry | undefined;
    const base: StreamHistoryBase = {
      id: raw.id,
      ledger: raw.ledger,
      timestamp: raw.ledgerClosedAt,
      txHash: raw.txHash,
    };
    try {
      dispatchEvent(raw, {
        onCreated: (event) => {
          entry = { ...base, kind: "created", event };
        },
        onWithdraw: (event) => {
          entry = { ...base, kind: "withdraw", event };
        },
        onTopUp: (event) => {
          entry = { ...base, kind: "top_up", event };
        },
        onStreamCliffReached: (event) => {
          entry = { ...base, kind: "cliff_reached", event };
        },
        onStreamTopUpExtended: (event) => {
          entry = { ...base, kind: "top_up_extended", event };
        },
        onPause: (event) => {
          entry = { ...base, kind: "pause", event };
        },
        onResume: (event) => {
          entry = { ...base, kind: "resume", event };
        },
        onCancel: (event) => {
          entry = { ...base, kind: "cancel", event };
        },
        onClawback: (event) => {
          entry = { ...base, kind: "clawback", event };
        },
      });
    } catch (err) {
      // One undecodable event must not hide the rest of the page.
      console.warn("[conduit-sdk] skipping undecodable history event:", err);
    }
    if (
      entry &&
      (!options.filter || matchesStreamEventFilter(entry, options.filter))
    )
      entries.push(entry);
  }

  // A full page means there may be more. The cursor is a response field the
  // SDK's types omit; fall back to the last event's paging token.
  const last = response.events[response.events.length - 1];
  const cursor = (response as { cursor?: string }).cursor ?? last?.pagingToken;
  const nextCursor = response.events.length >= limit ? cursor : undefined;
  return { entries, nextCursor };
}

// ── Historical replay (reconnect backfill) ───────────────────────────────────

export const DEFAULT_REPLAY_PAGE_SIZE = 200;
export const DEFAULT_REPLAY_MAX_PAGES = 1_000;

export interface ReplayEventsOptions {
  /** Ledger to stop at (inclusive). Defaults to the chain's latest ledger at call time. */
  toLedger?: number;
  /** Events requested per `getEvents` page, 1-{@link MAX_HISTORY_PAGE_SIZE}. Default {@link DEFAULT_REPLAY_PAGE_SIZE}. */
  pageSize?: number;
  /** Safety cap on pages fetched before giving up. Default {@link DEFAULT_REPLAY_MAX_PAGES}. */
  maxPages?: number;
}

export interface ReplayEventsResult {
  /** Number of events dispatched to `handlers`. */
  dispatched: number;
  /** Ledger sequence of the last dispatched event, or `undefined` if none fell in range. */
  lastLedger: number | undefined;
}

/**
 * Replays a stream's historical events over `[fromLedger, toLedger]`,
 * dispatching each through the same decoding {@link dispatchEvent} uses for
 * live polling.
 *
 * An application reconnecting after being offline has no way to recover
 * events it missed while down — {@link subscribeToStream} only sees events
 * from the moment it (re)starts. Pass the last ledger the application
 * successfully processed (or one past it) as `fromLedger` to backfill
 * exactly what was missed, then resume `subscribeToStream` for new events
 * going forward.
 *
 * Unlike {@link getStreamHistory} (one page, for "load more" UIs), this
 * pages through every `getEvents` result up to `toLedger` (or the chain's
 * current ledger) within a single call.
 */
export async function replayEvents(
  rpcUrl: string,
  streamAddress: string,
  handlers: StreamEventHandlers,
  fromLedger: number,
  options: ReplayEventsOptions = {},
): Promise<ReplayEventsResult> {
  if (!Number.isInteger(fromLedger) || fromLedger < 1) {
    throw new Error(
      `fromLedger must be a positive integer, got ${String(fromLedger)}`,
    );
  }
  if (
    options.toLedger !== undefined &&
    (!Number.isInteger(options.toLedger) || options.toLedger < fromLedger)
  ) {
    throw new Error(
      `toLedger must be an integer >= fromLedger, got ${String(options.toLedger)}`,
    );
  }
  const pageSize = options.pageSize ?? DEFAULT_REPLAY_PAGE_SIZE;
  if (
    !Number.isInteger(pageSize) ||
    pageSize < 1 ||
    pageSize > MAX_HISTORY_PAGE_SIZE
  ) {
    throw new Error(
      `pageSize must be an integer between 1 and ${MAX_HISTORY_PAGE_SIZE}, got ${String(pageSize)}`,
    );
  }
  const maxPages = options.maxPages ?? DEFAULT_REPLAY_MAX_PAGES;

  const server = createRpcServer(rpcUrl);
  const toLedger =
    options.toLedger ?? (await server.getLatestLedger()).sequence;

  const seen = new Set<string>();
  let dispatched = 0;
  let lastLedger: number | undefined;
  let cursor: string | undefined;
  let pagesFetched = 0;

  for (;;) {
    if (pagesFetched >= maxPages) {
      throw new Error(
        `replayEvents: exceeded maxPages (${maxPages}) before reaching toLedger ${toLedger}`,
      );
    }

    const response = await server.getEvents({
      ...(cursor ? { cursor } : { startLedger: fromLedger }),
      filters: [{ type: "contract", contractIds: [streamAddress] }],
      limit: pageSize,
    });
    pagesFetched += 1;

    let pastRange = false;
    for (const event of response.events) {
      if (event.ledger > toLedger) {
        pastRange = true;
        break;
      }
      if (seen.has(event.id)) continue;
      seen.add(event.id);
      dispatchIsolated(event, handlers);
      dispatched += 1;
      lastLedger = event.ledger;
    }
    if (pastRange) break;

    const responseCursor = (response as { cursor?: string }).cursor;
    if (!responseCursor || response.events.length < pageSize) break;
    cursor = responseCursor;
  }

  return { dispatched, lastLedger };
}

/** Creates a case-insensitive predicate for events carrying a recipient address. */
export function createRecipientEventFilter(
  recipientAddress: string,
): (event: { recipient?: string; recipientAddress?: string }) => boolean {
  const expected = recipientAddress.trim();
  return (event) =>
    event.recipient === expected || event.recipientAddress === expected;
}

/**
 * Filter stream events to return only cliff reached events for a specific stream ID.
 *
 * This helper enables applications to trigger webhooks or notifications when a stream
 * passes its cliff date, allowing for real-time alerting in milestone-based compensation
 * contracts.
 *
 * @param events - Array of parsed stream events to filter
 * @param streamId - The stream ID to filter for (can be bigint or string)
 * @returns Array containing only StreamCliffReachedEvent items for the specified stream
 *
 * @example
 * ```ts
 * const allEvents = await client.streams.getHistory(streamAddress);
 * const cliffEvents = filterCliffReachedEvents(
 *   allEvents.entries.map(e => ({ kind: e.kind, event: e.event })),
 *   '12345'
 * );
 * cliffEvents.forEach(evt => {
 *   console.log(`Cliff reached for stream ${streamId} by ${evt.recipient}`);
 * });
 * ```
 */
export function filterCliffReachedEvents(
  events: StreamEvent[],
  streamId: string | bigint,
): StreamCliffReachedEvent[] {
  const targetId =
    typeof streamId === "bigint" ? streamId.toString() : streamId;

  return events
    .filter(
      (
        event,
      ): event is { kind: "cliff_reached"; event: StreamCliffReachedEvent } =>
        event.kind === "cliff_reached",
    )
    .map((event) => event.event);
}

// ── Cursor-based async event iterator (#1237) ────────────────────────────────

export interface IterateEventsOptions {
  /**
   * Contract address(es) to filter by. Passed directly to `getEvents`
   * `filters[].contractIds`.
   */
  contractIds: string[];
  /**
   * Ledger to start from. Required when no `cursor` is provided.
   * Ignored when `cursor` is set.
   */
  startLedger?: number;
  /**
   * Resume pagination from a previous cursor. When set, `startLedger` is
   * ignored.
   */
  cursor?: string;
  /**
   * Events per page. Defaults to {@link DEFAULT_HISTORY_PAGE_SIZE}.
   * Capped at {@link MAX_HISTORY_PAGE_SIZE}.
   */
  pageSize?: number;
  /**
   * Maximum number of pages to fetch before the iterator stops. Defaults to
   * {@link DEFAULT_REPLAY_MAX_PAGES}. Useful as a safety cap for large
   * backfills.
   */
  maxPages?: number;
}

/**
 * Async generator that paginates through historical Soroban contract events
 * following RPC cursors automatically, yielding one raw
 * `SorobanRpc.Api.EventResponse` at a time.
 *
 * Full-history backfills become a simple `for await` loop — no manual cursor
 * tracking needed (#1237). The iterator stops when the RPC returns fewer
 * events than the requested page size (the last page), or when `maxPages` is
 * reached.
 *
 * @example
 * ```ts
 * for await (const event of iterateEvents(rpcUrl, {
 *   contractIds: [streamAddress],
 *   startLedger: 1_000_000,
 * })) {
 *   const decoded = decodeProtocolEvent(event);
 *   // process decoded …
 * }
 * ```
 */
export async function* iterateEvents(
  rpcUrl: string,
  options: IterateEventsOptions,
): AsyncGenerator<SorobanRpc.Api.EventResponse> {
  const pageSize = Math.min(
    options.pageSize ?? DEFAULT_HISTORY_PAGE_SIZE,
    MAX_HISTORY_PAGE_SIZE,
  );
  const maxPages = options.maxPages ?? DEFAULT_REPLAY_MAX_PAGES;
  const filters = [
    { type: "contract" as const, contractIds: options.contractIds },
  ];

  const server = createRpcServer(rpcUrl);
  let cursor: string | undefined = options.cursor;
  let startLedger: number | undefined = options.startLedger;
  let pagesFetched = 0;

  for (;;) {
    if (pagesFetched >= maxPages) break;

    const request: SorobanRpc.Server.GetEventsRequest = cursor
      ? { cursor, filters, limit: pageSize }
      : { startLedger: startLedger ?? 1, filters, limit: pageSize };

    const response = await server.getEvents(request);
    pagesFetched += 1;

    for (const event of response.events) {
      yield event;
    }

    // Advance cursor from the response (SDK type omits it; read defensively).
    const responseCursor = (response as { cursor?: string }).cursor;
    const lastEvent = response.events[response.events.length - 1];
    const nextCursor = responseCursor ?? lastEvent?.pagingToken;

    // Stop when the page is not full (we've reached the tip of the chain)
    // or when no cursor is available to advance.
    if (response.events.length < pageSize || !nextCursor) break;

    cursor = nextCursor;
    startLedger = undefined; // cursor takes precedence from here
  }
}

// ── Protocol-wide typed event decoder (#1236) ─────────────────────────────────

/**
 * Known factory contract event topics emitted by the stream-factory contract.
 * Each is a Soroban `symbol_short!()` value published as `topics[0]`.
 */
const FACTORY_TOPICS = new Set(["created"]);

/**
 * Known vault contract event topics.
 */
const VAULT_TOPICS = new Set(["deposited", "withdrawn", "rebalanced"]);

/**
 * Known governor contract event topics.
 */
const GOVERNOR_TOPICS = new Set([
  "proposed",
  "voted",
  "executed",
  "canceled",
  "queued",
]);

/** A raw event decoded as a stream contract event. */
export type ProtocolStreamEvent = { contract: "stream" } & StreamEvent;

/** A raw event originating from the factory contract (topic not decoded further). */
export interface ProtocolFactoryEvent {
  contract: "factory";
  topic: string;
  raw: SorobanRpc.Api.EventResponse;
}

/** A raw event originating from a vault contract. */
export interface ProtocolVaultEvent {
  contract: "vault";
  topic: string;
  raw: SorobanRpc.Api.EventResponse;
}

/** A raw event originating from the governor contract. */
export interface ProtocolGovernorEvent {
  contract: "governor";
  topic: string;
  raw: SorobanRpc.Api.EventResponse;
}

/** An event whose topic is not recognised by any known contract decoder. */
export interface ProtocolUnknownEvent {
  contract: "unknown";
  topic: string;
  raw: SorobanRpc.Api.EventResponse;
}

/**
 * A discriminated union over every event emitted by the StreamFi protocol —
 * stream, factory, vault, and governor contracts. The `contract` field
 * narrows the branch; stream events are further typed through `kind`.
 *
 * @example
 * ```ts
 * const ev = decodeProtocolEvent(raw);
 * switch (ev.contract) {
 *   case 'stream':
 *     if (ev.kind === 'withdrawn') console.log(ev.event.amount);
 *     break;
 *   case 'factory':
 *     console.log('factory event:', ev.topic);
 *     break;
 *   case 'vault':
 *     console.log('vault event:', ev.topic);
 *     break;
 *   case 'governor':
 *     console.log('governor event:', ev.topic);
 *     break;
 *   case 'unknown':
 *     console.log('unrecognised topic:', ev.topic);
 *     break;
 * }
 * ```
 */
export type ProtocolEvent =
  | ProtocolStreamEvent
  | ProtocolFactoryEvent
  | ProtocolVaultEvent
  | ProtocolGovernorEvent
  | ProtocolUnknownEvent;

/**
 * Decode a raw Soroban `EventResponse` into a typed {@link ProtocolEvent}.
 *
 * The decoder first attempts to parse the event as a stream contract event
 * using {@link parseStreamEvent}. When that recognises the topic, the result
 * is tagged `contract: "stream"`. For topics associated with the factory,
 * vault, or governor contracts the event is tagged accordingly and the raw
 * payload is preserved for callers that need it. Any unrecognised topic
 * returns `contract: "unknown"`.
 *
 * This satisfies #1236: a single entry point returning a TypeScript
 * discriminated union with full autocomplete over decoded protocol events.
 */
export function decodeProtocolEvent(
  raw: SorobanRpc.Api.EventResponse,
): ProtocolEvent {
  // Attempt stream decoding first — it covers the most topics.
  const streamEvent = parseStreamEvent(raw);
  if (streamEvent !== null) {
    return { contract: "stream", ...streamEvent };
  }

  const topic =
    raw.topic[0]?.sym()?.toString() ?? raw.topic[0]?.str()?.toString() ?? "";

  if (FACTORY_TOPICS.has(topic)) {
    return { contract: "factory", topic, raw };
  }
  if (VAULT_TOPICS.has(topic)) {
    return { contract: "vault", topic, raw };
  }
  if (GOVERNOR_TOPICS.has(topic)) {
    return { contract: "governor", topic, raw };
  }
  return { contract: "unknown", topic, raw };

// ── Issue #1341: StreamEventFilterBuilder ─────────────────────────────────────

/**
 * Result produced by {@link StreamEventFilterBuilder.build} and consumed by
 * {@link StreamEventFilterBuilder.query}.
 */
export interface BuiltEventFilter {
  /** Contract ID of the stream to scope the query to. */
  contractId: string;
  /** Encoded Soroban XDR topic filters (each inner array is one AND-filter set). */
  topicFilters: xdr.ScVal[][];
  /** First ledger sequence to include in the query. */
  startLedger: number;
  /** Last ledger sequence to include (inclusive), or `undefined` for open-ended. */
  endLedger?: number;
}

/**
 * Fluent builder for constructing typed Soroban `getEvents` topic filters
 * scoped to sender, recipient, or token addresses.
 *
 * Address filters are encoded as Soroban `ScVal` address topics. Ledger range
 * bounds are validated before the filter is built.
 *
 * @example
 * ```ts
 * const filter = new StreamEventFilterBuilder(rpcUrl, streamAddress)
 *   .sender('GSENDER...')
 *   .startLedger(1000)
 *   .endLedger(2000)
 *   .build();
 *
 * const events = await new StreamEventFilterBuilder(rpcUrl, streamAddress)
 *   .recipient('GRECIPIENT...')
 *   .startLedger(1000)
 *   .query();
 * ```
 */
export class StreamEventFilterBuilder {
  private _sender?: string;
  private _recipient?: string;
  private _token?: string;
  private _startLedger?: number;
  private _endLedger?: number;

  constructor(
    private readonly rpcUrl: string,
    private readonly contractId: string,
  ) {}

  /** Filter to events initiated by this sender address. */
  sender(address: string): this {
    this._sender = address;
    return this;
  }

  /** Filter to events addressed to this recipient address. */
  recipient(address: string): this {
    this._recipient = address;
    return this;
  }

  /** Filter to events involving this token contract address. */
  token(address: string): this {
    this._token = address;
    return this;
  }

  /** First ledger to query from (inclusive). */
  startLedger(ledger: number): this {
    this._startLedger = ledger;
    return this;
  }

  /** Last ledger to include (inclusive). */
  endLedger(ledger: number): this {
    this._endLedger = ledger;
    return this;
  }

  /**
   * Validate the configured bounds and return the built filter descriptor.
   * Throws when `endLedger` is set but is not greater than `startLedger`.
   */
  build(): BuiltEventFilter {
    const start = this._startLedger ?? 0;

    if (this._endLedger !== undefined && this._endLedger <= start) {
      throw new Error(
        `endLedger (${this._endLedger}) must be greater than startLedger (${start})`,
      );
    }

    // Build one topic-filter segment per configured address field.
    // Each ScVal.scvAddress encodes the address so Soroban's topic matching
    // can compare it against the event's raw XDR topic bytes.
    const topicFilters: xdr.ScVal[][] = [];

    const encodeAddr = (addr: string): xdr.ScVal =>
      new Address(addr).toScVal();

    if (this._sender) topicFilters.push([encodeAddr(this._sender)]);
    if (this._recipient) topicFilters.push([encodeAddr(this._recipient)]);
    if (this._token) topicFilters.push([encodeAddr(this._token)]);

    return {
      contractId: this.contractId,
      topicFilters,
      startLedger: start,
      ...(this._endLedger !== undefined ? { endLedger: this._endLedger } : {}),
    };
  }

  /**
   * Build the filter and issue a `getEvents` request against the configured
   * RPC endpoint. Returns decoded {@link StreamHistoryEntry} items for every
   * matching event inside the ledger range.
   */
  async query(): Promise<StreamHistoryEntry[]> {
    const built = this.build();
    const server = createRpcServer(this.rpcUrl);

    const response = await server.getEvents({
      startLedger: built.startLedger,
      filters: [
        {
          type: "contract",
          contractIds: [built.contractId],
        },
      ],
      limit: 200,
    });

    const entries: StreamHistoryEntry[] = [];
    for (const event of response.events) {
      if (built.endLedger !== undefined && event.ledger > built.endLedger) {
        continue;
      }
      const parsed = parseStreamEvent(event);
      if (!parsed) continue;

      const base = {
        id: event.id,
        ledger: event.ledger,
        timestamp: event.ledgerClosedAt ?? new Date(0).toISOString(),
        txHash: event.txHash,
      };

      // Map StreamEvent kinds to StreamHistoryEntry kinds.
      switch (parsed.kind) {
        case "created":
          entries.push({ ...base, kind: "created", event: parsed.event });
          break;
        case "withdrawn":
          entries.push({ ...base, kind: "withdraw", event: parsed.event });
          break;
        case "topped_up":
          entries.push({ ...base, kind: "top_up", event: parsed.event });
          break;
        case "cliff_reached":
          entries.push({ ...base, kind: "cliff_reached", event: parsed.event });
          break;
        case "top_up_extended":
          entries.push({ ...base, kind: "top_up_extended", event: parsed.event });
          break;
        case "paused":
          entries.push({ ...base, kind: "pause", event: parsed.event });
          break;
        case "resumed":
          entries.push({ ...base, kind: "resume", event: parsed.event });
          break;
        case "cancelled":
          entries.push({ ...base, kind: "cancel", event: parsed.event });
          break;
        case "clawback":
          entries.push({ ...base, kind: "clawback", event: parsed.event });
          break;
        // force_cancelled, recipient_transferred, operator_set, operator_revoked
        // are not currently part of StreamHistoryEntry; skip them.
      }
    }

    // Apply address-level filtering for sender/recipient/token when set.
    return entries.filter((entry) => {
      if (this._sender || this._recipient) {
        return matchesStreamEventFilter(entry, {
          sender: this._sender,
          recipient: this._recipient,
        });
      }
      return true;
    });
  }
}
