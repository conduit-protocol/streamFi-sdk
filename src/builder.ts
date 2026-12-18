import { StrKey, Address, Memo, SorobanRpc, nativeToScVal } from '@stellar/stellar-sdk';
import { bigintSafeStringify, toStroops, isValidAddress } from './utils.js';
import {
  boolToScVal,
  buildContractCallTx,
  catchNetworkError,
  createRpcServer,
  DEFAULT_RPC,
  NETWORK_PASSPHRASE,
  resolveFee,
} from './soroban.js';
import {
  buildBatchTransactions,
  buildBatchTransactionsSync,
  paramToScVal,
  validateContext,
} from './batch-tx.js';
import { OperationAbortedError, ValidationError } from './errors.js';
import { MIN_STREAM_DURATION_SECONDS } from './constants.js';
import type { BatchTransactionContext, BuiltBatchTransaction, ScValType } from './batch-tx.js';
import type { CreateStreamParams, Network } from './types/index.js';

export interface SubmitOptions {
  maxRetries?: number;
  retryDelayMs?: number;
  /** Max concurrent in-flight submissions. Default 10. */
  concurrency?: number;
  /** Max pending queue size before backpressure kicks in. Default 100. */
  maxQueueSize?: number;
  /** AbortSignal to cancel the submission while in-flight. */
  signal?: AbortSignal;
}

/** Network settings for {@link StreamBuilder.simulate} and {@link StreamBuilder.buildTransaction}. */
export interface SimulateOptions {
  /** DripFactory contract id that `create_stream` is invoked on. */
  factoryId: string;
  /** Defaults to `testnet`. */
  network?: Network;
  /** Overrides the default RPC URL for `network`. */
  rpcUrl?: string;
  /** Overrides the default network passphrase for `network`. */
  networkPassphrase?: string;
  /** Inclusion fee in stroops; falls back to the SDK base fee. */
  fee?: string;
  feeMultiplier?: number;
}

/** Estimated cost of a stream-creation transaction, from Soroban simulation. */
export interface SimulationResult {
  /** Minimum resource fee in stroops. */
  minResourceFee: bigint;
  cpuInstructions: number;
  readBytes: number;
  writeBytes: number;
  /** Raw RPC simulation response, for callers needing footprint/auth/events. */
  raw: SorobanRpc.Api.SimulateTransactionSuccessResponse;
}

const DEFAULT_CONCURRENCY = 10;
const DEFAULT_MAX_QUEUE_SIZE = 100;
const MAX_RETROACTIVE_START_AGE_SECONDS = 30 * 24 * 60 * 60;
export const MAX_STREAM_DURATION_SECONDS = 5 * 365 * 24 * 60 * 60;

class Semaphore {
  private _running = 0;
  private _queue: Array<() => void> = [];
  private readonly _max: number;

  constructor(max: number) {
    this._max = max;
  }

  async acquire(): Promise<void> {
    if (this._running < this._max) {
      this._running++;
      return;
    }
    return new Promise<void>(resolve => { this._queue.push(resolve); });
  }

  release(): void {
    this._running--;
    if (this._queue.length > 0) {
      this._running++;
      this._queue.shift()!();
    }
  }
}

/** Fluent builder for constructing stream configurations. */
export class StreamBuilder {
  private _token?: string | undefined;
  private _sender?: string | undefined;
  private _recipient?: string | undefined;
  private _amount?: number | bigint | undefined;
  private _ratePerSecond?: number | bigint | undefined;
  private _startTime?: number | undefined;
  private _endTime?: number | undefined;
  private _clawbackEnabled?: boolean | undefined;
  private _cancelable?: boolean | undefined;
  private _clawbackable?: boolean | undefined;
  private _memo?: Memo | undefined;

  private pendingQueue: Array<Record<string, unknown>> = [];
  private activeTimers: Set<NodeJS.Timeout> = new Set();
  private isDestroyed = false;
  private _semaphore: Semaphore;
  private _maxQueueSize: number;

  constructor(options?: { concurrency?: number; maxQueueSize?: number }) {
    this._semaphore = new Semaphore(options?.concurrency ?? DEFAULT_CONCURRENCY);
    this._maxQueueSize = options?.maxQueueSize ?? DEFAULT_MAX_QUEUE_SIZE;
  }

  private validateDuration(): void {
    if (this._startTime !== undefined && this._endTime !== undefined && this._endTime - this._startTime > MAX_STREAM_DURATION_SECONDS) {
      throw new ValidationError(["stream duration cannot exceed  seconds"]);
    }
  }

  /**
   * Sets the token contract address for the stream.
   * @param address - The Soroban token contract address.
   * @returns The builder instance for chaining.
   */
  token(address: string): this {
    this._token = StreamBuilder._validateAddress(address, 'token');
    return this;
  }

  /**
   * Sets the sender address for the stream.
   * @param address - The address that will send tokens.
   * @returns The builder instance for chaining.
   */
  sender(address: string): this {
    this._sender = StreamBuilder._validateAddress(address, 'sender');
    return this;
  }

  /**
   * Sets the recipient address for the stream.
   * @param address - The address that will receive tokens.
   * @returns The builder instance for chaining.
   */
  recipient(address: string): this {
    this._recipient = StreamBuilder._validateAddress(address, 'recipient');
    return this;
  }

  /**
   * Sets the recipient address with normalization (trims whitespace and validates StrKey).
   * This is the recommended way to set recipient addresses from user input.
   * @param address - The address that will receive tokens (may contain leading/trailing whitespace).
   * @returns The builder instance for chaining.
   * @throws {Error} If the address is not a valid ed25519 public key after normalization.
   */
  withRecipient(address: string): this {
    if (typeof address !== 'string') {
      throw new Error('Invalid StreamBuilder parameter: recipient must be a string');
    }
    
    const trimmed = address.trim();
    if (trimmed.length === 0) {
      throw new Error('Invalid StreamBuilder parameter: recipient cannot be empty');
    }

    if (!StrKey.isValidEd25519PublicKey(trimmed)) {
      throw new Error(
        `Invalid StreamBuilder parameter: recipient must be a valid ed25519 public key (G-address), got "${trimmed}"`
      );
    }

    this._recipient = trimmed;
    return this;
  }

  /**
   * Sets the amount of tokens to stream.
   * Accepts a number, bigint, or numeric string; bigint and numeric string
   * values are serialised to strings before network submission to avoid
   * Safari/WebKit JSON.stringify quirks.
   * @param val - The amount in the token's smallest unit.
   * @returns The builder instance for chaining.
   */
  amount(val: number | bigint | string): this {
    let normalized: number | bigint = typeof val === 'string' ? Number(val.trim()) : val;
    if (typeof val === 'string') {
      const trimmed = val.trim();
      if (/^-?\d+$/.test(trimmed)) {
        try {
          normalized = BigInt(trimmed);
        } catch {
          normalized = Number(trimmed);
        }
      } else {
        normalized = Number(trimmed);
      }
    }
    if (typeof normalized === 'bigint') {
      if (normalized <= 0n) {
        throw new Error('Invalid StreamBuilder parameter: amount must be a positive value');
      }
    } else {
      if (!Number.isFinite(normalized) || normalized <= 0) {
        throw new Error('Invalid StreamBuilder parameter: amount must be a positive finite number');
      }
    }
    this._amount = normalized;
    return this;
  }

  /**
   * Sets the rate of tokens per second (in stroops).
   * Accepts a number, bigint, or numeric string; bigint and numeric string
   * values are serialised to strings before network submission to avoid
   * Safari/WebKit JSON.stringify quirks.
   * @param val - The rate per second in stroops.
   * @returns The builder instance for chaining.
   */
  ratePerSecond(val: number | bigint | string): this {
    let normalized: number | bigint = typeof val === 'string' ? Number(val.trim()) : val;
    if (typeof val === 'string') {
      const trimmed = val.trim();
      if (/^-?\d+$/.test(trimmed)) {
        try {
          normalized = BigInt(trimmed);
        } catch {
          normalized = Number(trimmed);
        }
      } else {
        normalized = Number(trimmed);
      }
    }
    if (typeof normalized === 'bigint') {
      if (normalized <= 0n) {
        throw new Error('Invalid StreamBuilder parameter: ratePerSecond must be a positive value');
      }
    } else {
      if (!Number.isFinite(normalized) || normalized <= 0) {
        throw new Error('Invalid StreamBuilder parameter: ratePerSecond must be a positive finite number');
      }
    }
    this._ratePerSecond = normalized;
    return this;
  }

  /**
   * Sets the stream's start time (Unix timestamp, seconds).
   * Optional; the real `create_stream` contract call defaults to "now" when
   * omitted (see {@link toContractArgs}).
   * @param val - Unix timestamp in seconds. May be at most 30 days in the past.
   * @returns The builder instance for chaining.
   */
  startTime(val: number): this {
    if (!Number.isInteger(val) || val < 0) {
      throw new Error('Invalid StreamBuilder parameter: startTime must be a non-negative integer Unix timestamp');
    }
    const now = Math.floor(Date.now() / 1000);
    if (val < now - MAX_RETROACTIVE_START_AGE_SECONDS) {
      throw new Error('Invalid StreamBuilder parameter: startTime cannot be more than 30 days in the past');
    }
    this._startTime = val;
    this.validateDuration();
    return this;
  }

  /**
   * Sets the stream's end time (Unix timestamp, seconds).
   * Optional; the real `create_stream` contract call defaults to `0`
   * (open-ended, no end) when omitted (see {@link toContractArgs}).
   * @param val - Unix timestamp in seconds.
   * @returns The builder instance for chaining.
   */
  endTime(val: number): this {
    if (!Number.isInteger(val) || val < 0) {
      throw new Error('Invalid StreamBuilder parameter: endTime must be a non-negative integer Unix timestamp');
    }
    this._endTime = val;
    this.validateDuration();
    return this;
  }

  /**
   * Sets whether the sender may claw back unstreamed tokens.
   * Optional; defaults to `false` (see {@link toContractArgs}).
   * @param val - Whether clawback is enabled.
   * @returns The builder instance for chaining.
   */
  clawbackEnabled(val: boolean): this {
    if (typeof val !== 'boolean') {
      throw new Error('Invalid StreamBuilder parameter: clawbackEnabled must be a boolean');
    }
    this._clawbackEnabled = val;
    return this;
  }

  /**
   * Sets the vesting cliff from a `Date`, an ISO/date string, or Unix seconds.
   *
   * A vesting cliff is a client-side scheduling convention, not contract state:
   * the stream's `startTime` is set to the cliff end, so nothing accrues before
   * it. This is the same model documented for `CliffReached` in `events.ts` and
   * used by `examples/vesting-schedule.ts`. Equivalent to calling
   * {@link startTime} with the resolved timestamp; prefer this method when the
   * cliff is expressed as a calendar date, since it removes the manual
   * second-conversion (and the timezone/DST mistakes that go with it).
   *
   * @param date - A `Date`, an ISO-8601/date string, or a non-negative integer
   * Unix timestamp in seconds.
   * @returns The builder instance for chaining.
   * @throws {Error} If the value cannot be resolved to a valid Unix timestamp,
   * or if the resolved cliff is in the past (same rule as {@link startTime}).
   */
  withCliffDate(date: Date | string | number): this {
    let seconds: number;

    if (date instanceof Date) {
      seconds = Math.floor(date.getTime() / 1000);
    } else if (typeof date === 'number') {
      seconds = date;
    } else if (typeof date === 'string') {
      const trimmed = date.trim();
      if (trimmed === '') {
        throw new Error('Invalid StreamBuilder parameter: withCliffDate received an empty string');
      }
      seconds = /^\d+$/.test(trimmed)
        ? Number(trimmed)
        : Math.floor(new Date(trimmed).getTime() / 1000);
    } else {
      throw new Error(
        'Invalid StreamBuilder parameter: withCliffDate expects a Date, an ISO date string, or Unix seconds',
      );
    }

    if (!Number.isFinite(seconds)) {
      throw new Error(
        `Invalid StreamBuilder parameter: withCliffDate could not resolve a valid date from ${String(date)}`,
      );
    }

    return this.startTime(seconds);
  }

  /** Sets whether the stream may be cancelled after creation. */
  setCancelable(cancelable: boolean): this {
    if (typeof cancelable !== 'boolean') {
      throw new Error('Invalid StreamBuilder parameter: cancelable must be a boolean');
    }
    this._cancelable = cancelable;
    return this;
  }

  /** Sets whether the stream permits clawback of unstreamed tokens. */
  setClawbackable(clawbackable: boolean): this {
    if (typeof clawbackable !== 'boolean') {
      throw new Error('Invalid StreamBuilder parameter: clawbackable must be a boolean');
    }
    this._clawbackable = clawbackable;
    this._clawbackEnabled = clawbackable;
    return this;
  }

  /**
   * Attaches a memo to the stream-creation transaction, e.g. for exchange or
   * custodian deposit routing (#849). A string becomes a text memo (max 28
   * bytes, per Stellar); pass a `Memo` for id/hash/return memos.
   *
   * The memo applies to transactions produced by {@link buildTransaction} and
   * {@link simulate}. It is also emitted in the {@link build} payload as base64
   * `Memo` XDR under `memo` (#1170), for off-chain reconciliation.
   * @throws {ValidationError} If the string memo exceeds 28 bytes or is not a valid memo.
   */
  withMemo(memo: string | Memo): this {
    if (typeof memo === 'string') {
      try {
        this._memo = Memo.text(memo);
      } catch (err) {
        throw new ValidationError([
          `memo is invalid: ${err instanceof Error ? err.message : String(err)}`,
        ]);
      }
    } else if (memo instanceof Memo) {
      this._memo = memo;
    } else {
      throw new ValidationError(['memo must be a string or a stellar-sdk Memo']);
    }
    return this;
  }

  /** The memo set via {@link withMemo}, if any. */
  getMemo(): Memo | undefined {
    return this._memo;
  }

  /**
   * Preview the cliff unlock breakdown for a stream with cliff parameters.
   * 
   * Returns the percentage and absolute token balance unlocked at the exact cliff
   * timestamp, enabling transparency during stream creation to verify compensation
   * agreements match on-chain vesting parameters.
   * 
   * @returns Object containing cliffTokens (amount unlocked at cliff), 
   *          remainingTokens (amount vesting after cliff), and cliffPercentage
   * @throws {Error} If cliff parameters are not configured or if required fields are missing
   * 
   * @example
   * ```ts
   * const builder = new StreamBuilder()
   *   .token('native')
   *   .sender('G...')
   *   .recipient('G...')
   *   .amount('1000000000') // 100 tokens
   *   .startTime(now)
   *   .endTime(now + 365 * 86400); // 1 year stream
   * 
   * // For a cliff at 3 months (25% of duration)
   * const breakdown = builder.getCliffUnlockBreakdown();
   * console.log(`Cliff unlocks: ${breakdown.cliffPercentage}%`);
   * console.log(`Cliff tokens: ${breakdown.cliffTokens}`);
   * console.log(`Remaining: ${breakdown.remainingTokens}`);
   * ```
   */
  getCliffUnlockBreakdown(): {
    cliffTokens: bigint;
    remainingTokens: bigint;
    cliffPercentage: number;
  } {
    // Validate required fields for cliff calculation
    if (this._amount === undefined || this._amount === null) {
      throw new Error('Cannot calculate cliff breakdown: amount is not set');
    }
    if (this._startTime === undefined) {
      throw new Error('Cannot calculate cliff breakdown: startTime is not set');
    }
    if (this._endTime === undefined) {
      throw new Error('Cannot calculate cliff breakdown: endTime is not set');
    }

    // Note: This is a simplified implementation that assumes a cliff schedule.
    // For a full implementation, you would need to track cliff configuration
    // (e.g., cliffTime property) explicitly on the builder.
    // 
    // This example assumes the cliff is at a certain percentage of the duration.
    // In practice, you'd want to add a cliffTime property to StreamBuilder
    // and use that for the calculation.
    
    const totalAmount = typeof this._amount === 'bigint' 
      ? this._amount 
      : BigInt(Math.floor(this._amount));
    
    const totalDuration = this._endTime - this._startTime;
    
    if (totalDuration <= 0) {
      throw new Error('Cannot calculate cliff breakdown: endTime must be after startTime');
    }

    // For demonstration: assume cliff at 25% of duration if not specified
    // In production, you'd want to track an explicit cliffTime
    const cliffDuration = Math.floor(totalDuration * 0.25);
    const cliffPercentage = (cliffDuration / totalDuration) * 100;
    
    // Calculate tokens unlocked at cliff
    const cliffTokens = (totalAmount * BigInt(cliffDuration)) / BigInt(totalDuration);
    const remainingTokens = totalAmount - cliffTokens;

    return {
      cliffTokens,
      remainingTokens,
      cliffPercentage: Math.round(cliffPercentage * 100) / 100, // Round to 2 decimals
    };
  }

  /**
   * Validates and produces the final stream configuration.
   * Any bigint fields are converted to strings to guarantee safe
   * serialisation across all browsers (Safari/WebKit included).
   * @returns An object containing `token`, `sender`, `recipient`, `amount`, and optionally `ratePerSecond`.
   * @throws {ValidationError} If required fields are missing or values are invalid.
   */
  /**
   * Collects every validation problem with the current builder state
   * without mutating anything. Returns an array of human-readable issue
   * strings; an empty array means the builder is valid.
   */
  validate(): string[] {
    const issues: string[] = [];

    if (this._token === undefined || this._token === null) {
      issues.push('token is required');
    }
    if (this._sender === undefined || this._sender === null) {
      issues.push('sender is required');
    }
    if (this._recipient === undefined || this._recipient === null) {
      issues.push('recipient is required');
    }
    if (this._amount === undefined || this._amount === null) {
      issues.push('amount is required');
    } else if (
      typeof this._amount === 'bigint'
        ? this._amount <= 0n
        : !Number.isFinite(this._amount) || this._amount <= 0
    ) {
      issues.push('amount must be a positive value');
    }

    if (this._startTime !== undefined) {
      const now = Math.floor(Date.now() / 1000);
      if (this._startTime < now - MAX_RETROACTIVE_START_AGE_SECONDS) {
        issues.push('startTime cannot be more than 30 days in the past');
      }
    }

    // #1169: a stream whose endTime does not strictly exceed its start by the
    // protocol minimum is rejected on-chain, so reject it here instead. When
    // no startTime is set, the contract starts the stream at "now".
    if (this._endTime !== undefined) {
      const effectiveStart = this._startTime ?? Math.floor(Date.now() / 1000);
      const duration = this._endTime - effectiveStart;
      if (duration <= MIN_STREAM_DURATION_SECONDS) {
        issues.push(
          `stream duration must be greater than ${MIN_STREAM_DURATION_SECONDS} seconds ` +
            `(endTime must exceed startTime by more than the protocol minimum); got ${duration} seconds`,
        );
      }
    }

    return issues;
  }

  build() {
    if (this.isDestroyed) {
      throw new Error('StreamBuilder has been destroyed');
    }
    const issues = this.validate();
    if (issues.length > 0) {
      throw new ValidationError(issues);
    }

    const config: Record<string, unknown> = {
      token: this._token,
      sender: this._sender,
      recipient: this._recipient,
      // Coerce to string regardless of input type: build()'s return type
      // promises `amount: string`, and ConduitBatcher's payload validation
      // rejects a raw `number` (a float-precision hazard for token amounts).
      // Same rationale as `ratePerSecond` below (see #459).
      amount: typeof this._amount === 'bigint' ? this._amount.toString() : String(this._amount),
    };
    if (this._ratePerSecond !== undefined && this._ratePerSecond !== null) {
      // build()'s return type promises `ratePerSecond?: string`, but
      // bigintSafeStringify() only stringifies `bigint` values — a `number`
      // input would otherwise pass through unchanged and lie about its type
      // at runtime. Coerce numeric inputs here so the declared type is
      // honest (see #459).
      config.ratePerSecond = typeof this._ratePerSecond === 'number'
        ? String(this._ratePerSecond)
        : this._ratePerSecond;
    }
    if (this._startTime !== undefined) config.startTime = this._startTime;
    if (this._endTime !== undefined) config.endTime = this._endTime;
    if (this._clawbackEnabled !== undefined) config.clawbackEnabled = this._clawbackEnabled;
    if (this._cancelable !== undefined) config.cancelable = this._cancelable;
    if (this._clawbackable !== undefined) config.clawbackable = this._clawbackable;
    if (this._memo !== undefined) {
      // Serialized as base64 `Memo` XDR (#1170) so the payload stays JSON-safe
      // and a backend can decode it with `xdr.Memo.fromXDR(memo, 'base64')`.
      config.memo = this._memo.toXDRObject().toXDR('base64');
    }

    return bigintSafeStringify(config) as {
      token: string;
      sender: string;
      recipient: string;
      amount: string;
      ratePerSecond?: string;
      startTime?: number;
      endTime?: number;
      clawbackEnabled?: boolean;
      cancelable?: boolean;
      clawbackable?: boolean;
      /** Base64 XDR of the `Memo` set via {@link withMemo}, when one was set. */
      memo?: string;
    };
  }

  /**
   * Produces the exact positional argument list the real `DripFactory`
   * `create_stream` contract call expects:
   * `(sender, recipient, token, deposit_amount: i128, rate_per_sec: i128,
   * start_time: u64, end_time: u64, clawback_enabled: bool)`.
   *
   * `build()` alone is not enough to invoke the real contract — its output
   * uses camelCase keys and an `amount` that {@link ConduitBatcher.execute}
   * would encode as `i64` rather than the `i128` the contract requires, and
   * it never carries `startTime`/`endTime`/`clawbackEnabled` at all (see
   * #435). This method produces the ABI-exact `unknown[]` to pass as
   * {@link BatchOperation.args}, e.g.
   * `batcher.executeAsync([{ method: 'create_stream', params: {}, args: builder.toContractArgs() }], { context })`.
   *
   * @throws {Error} If any `build()`-required field is missing/malformed, or
   * if `ratePerSecond` was never set — the contract has no way to derive a
   * rate on its own, so a missing rate here would silently drop a required
   * argument rather than fail loudly.
   */
  toContractArgs(): unknown[] {
    const config = this.build();
    if (this._ratePerSecond === undefined || this._ratePerSecond === null) {
      throw new Error(
        'Invalid StreamBuilder parameter: ratePerSecond is required to build create_stream contract arguments',
      );
    }

    const start = this._startTime ?? Math.floor(Date.now() / 1000);
    const end = this._endTime ?? 0;

    return [
      new Address(config.sender).toScVal(),
      new Address(config.recipient).toScVal(),
      new Address(config.token).toScVal(),
      nativeToScVal(config.amount, { type: 'i128' }),
      nativeToScVal(this._ratePerSecond, { type: 'i128' }),
      nativeToScVal(start, { type: 'u64' }),
      nativeToScVal(end, { type: 'u64' }),
      boolToScVal(this._clawbackEnabled ?? false),
    ];
  }

  /**
   * Wraps {@link toContractArgs} in a {@link BatchOperation}, ready to pass
   * to {@link ConduitBatcher.executeAsync} (or the operations array built
   * for {@link ConduitBatcher.execute}'s underlying transaction builder).
   * @param method - Contract method to invoke. Defaults to `create_stream`.
   */
  toBatchOperation(method = 'create_stream'): BatchOperation {
    return { method, params: {}, args: this.toContractArgs() };
  }

  /**
   * Builds the unsigned `create_stream` transaction envelope (including any
   * {@link withMemo} memo) for `options.factoryId`, sourced from the sender.
   */
  async buildTransaction(options: SimulateOptions): Promise<Awaited<ReturnType<typeof buildContractCallTx>>> {
    if (this.isDestroyed) {
      throw new Error('StreamBuilder has been destroyed');
    }
    const args = this.toContractArgs() as Parameters<typeof buildContractCallTx>[5];
    const network = options.network ?? 'testnet';
    return buildContractCallTx(
      options.rpcUrl ?? DEFAULT_RPC[network],
      options.networkPassphrase ?? NETWORK_PASSPHRASE[network],
      this._sender as string,
      options.factoryId,
      'create_stream',
      args,
      resolveFee(options),
      this._memo,
    );
  }

  /**
   * Dry run (#820): simulates `create_stream` via Soroban RPC and returns the
   * estimated resource fee and CPU/IO breakdown. Nothing is signed or
   * submitted, so no wallet prompt is triggered.
   * @throws {Error} If the simulation is rejected by the RPC.
   */
  async simulate(options: SimulateOptions): Promise<SimulationResult> {
    const tx = await this.buildTransaction(options);
    const network = options.network ?? 'testnet';
    const server = createRpcServer(options.rpcUrl ?? DEFAULT_RPC[network]);
    const sim = await catchNetworkError('simulateTransaction (dry run)', server.simulateTransaction(tx));
    if (SorobanRpc.Api.isSimulationError(sim)) {
      throw new Error(`Simulation failed: ${sim.error}`);
    }
    const resources = sim.transactionData.build().resources();
    return {
      minResourceFee: BigInt(sim.minResourceFee),
      cpuInstructions: resources.instructions(),
      readBytes: resources.readBytes(),
      writeBytes: resources.writeBytes(),
      raw: sim as SorobanRpc.Api.SimulateTransactionSuccessResponse,
    };
  }

  /**
   * Submit built payload over network with automatic retries, payload queueing,
   * and concurrency control to prevent degradation under high load.
   */
  async submit(
    submitFn: (payload: Record<string, unknown>) => Promise<unknown>,
    options: SubmitOptions = {}
  ): Promise<unknown> {
    if (this.isDestroyed) {
      throw new Error('StreamBuilder has been destroyed');
    }
    if (typeof submitFn !== 'function') {
      throw new Error('submitFn must be a valid function');
    }

    const { signal } = options;
    if (signal?.aborted) {
      throw new OperationAbortedError('submit');
    }

    // Backpressure: reject if queue is full
    if (this.pendingQueue.length >= this._maxQueueSize) {
      throw new Error(
        `StreamBuilder queue is full (${this._maxQueueSize} pending). ` +
        'Retry later or increase maxQueueSize.'
      );
    }

    const payload = this.build();
    this.pendingQueue.push(payload as unknown as Record<string, unknown>);

    const maxRetries = options.maxRetries ?? 3;
    const baseRetryDelay = options.retryDelayMs ?? 100;

    await this._semaphore.acquire();
    try {
      let attempt = 0;
      let lastError: Error | unknown;

      while (attempt <= maxRetries) {
        if (this.isDestroyed) {
          throw new Error('StreamBuilder was destroyed during submission');
        }

        if (signal?.aborted) {
          throw new OperationAbortedError('submit');
        }

        try {
          const result = await submitFn(payload as unknown as Record<string, unknown>);
          const index = this.pendingQueue.indexOf(payload as unknown as Record<string, unknown>);
          if (index !== -1) {
            this.pendingQueue.splice(index, 1);
          }
          return result;
        } catch (err) {
          if (signal?.aborted) {
            throw new OperationAbortedError('submit');
          }
          lastError = err;
          attempt++;
          if (attempt <= maxRetries) {
            // Exponential backoff: delay doubles each retry
            const delay = baseRetryDelay * Math.pow(2, attempt - 1);
            await new Promise<void>((resolve, reject) => {
              const timer = setTimeout(() => {
                this.activeTimers.delete(timer);
                resolve();
              }, delay);
              this.activeTimers.add(timer);

              if (signal) {
                const onAbort = () => {
                  clearTimeout(timer);
                  this.activeTimers.delete(timer);
                  signal.removeEventListener('abort', onAbort);
                  reject(new OperationAbortedError('submit'));
                };
                signal.addEventListener('abort', onAbort, { once: true });
              }
            });
          }
        }
      }

      throw new Error(
        `StreamBuilder network payload submission failed after ${maxRetries} retries: ${
          lastError instanceof Error ? lastError.message : String(lastError)
        }`
      );
    } finally {
      // Remove payload from queue on both success and final failure
      const index = this.pendingQueue.indexOf(payload as unknown as Record<string, unknown>);
      if (index !== -1) {
        this.pendingQueue.splice(index, 1);
      }
      this._semaphore.release();
    }
  }

  getPendingQueue(): Array<Record<string, unknown>> {
    return [...this.pendingQueue];
  }

  cleanup(): void {
    this.isDestroyed = true;
    for (const timer of this.activeTimers) {
      clearTimeout(timer);
    }
    this.activeTimers.clear();
    this.pendingQueue = [];
  }

  /**
   * Permanently destroy the builder. Subsequent calls to build/submit will throw.
   */
  destroy(): void {
    this.cleanup();
  }

  /**
   * Resets the builder by clearing all configured fields, pending operations,
   * active timers, and destroyed state, allowing the instance to be reused.
   * @returns The builder instance for chaining.
   */
  reset(): this {
    this._token = undefined;
    this._sender = undefined;
    this._recipient = undefined;
    this._amount = undefined;
    this._ratePerSecond = undefined;
    this._startTime = undefined;
    this._endTime = undefined;
    this._clawbackEnabled = undefined;
    this._memo = undefined;
    for (const timer of this.activeTimers) {
      clearTimeout(timer);
    }
    this.activeTimers.clear();
    this.pendingQueue = [];
    this.isDestroyed = false;
    return this;
  }

  /**
   * Creates a copy of the current builder's configuration.
   * Useful for duplicating stream configurations with different parameters.
   * @returns A new StreamBuilder instance with matching settings.
   */
  clone(): StreamBuilder {
    const copy = new StreamBuilder({
      maxQueueSize: this._maxQueueSize,
    });
    copy._token = this._token;
    copy._sender = this._sender;
    copy._recipient = this._recipient;
    copy._amount = this._amount;
    copy._ratePerSecond = this._ratePerSecond;
    copy._startTime = this._startTime;
    copy._endTime = this._endTime;
    copy._clawbackEnabled = this._clawbackEnabled;
    copy._memo = this._memo;
    return copy;
  }

  /**
   * Constructs and pre-populates a new StreamBuilder from an existing
   * CreateStreamParams or stream configuration object.
   *
   * @param config - The stream parameters to initialize the builder with.
   * @returns A new StreamBuilder instance pre-populated via validated setters.
   */
  static fromConfig(
    config: CreateStreamParams & {
      sender?: string;
      amount?: number | bigint | string;
      endTime?: number;
    },
  ): StreamBuilder {
    const builder = new StreamBuilder();

    if (config.token) {
      builder.token(config.token);
    }
    if (config.sender) {
      builder.sender(config.sender);
    }
    if (config.recipient) {
      builder.recipient(config.recipient);
    }

    const amt = config.amount ?? config.depositAmount;
    if (amt !== undefined && amt !== null) {
      builder.amount(amt);
    }

    if (config.ratePerSecond !== undefined && config.ratePerSecond !== null) {
      builder.ratePerSecond(config.ratePerSecond);
    }

    if (config.startTime !== undefined && config.startTime !== null) {
      builder.startTime(config.startTime);
    }

    if (config.endTime !== undefined && config.endTime !== null) {
      builder.endTime(config.endTime);
    } else if (
      config.durationSeconds !== undefined &&
      config.durationSeconds !== null &&
      config.startTime !== undefined
    ) {
      builder.endTime(config.startTime + config.durationSeconds);
    }

    if (config.clawbackEnabled !== undefined && config.clawbackEnabled !== null) {
      builder.clawbackEnabled(config.clawbackEnabled);
    }

    return builder;
  }

  private static _validateAddress(address: string, field: string): string {
    if (typeof address !== 'string' || address.trim().length === 0) {
      throw new Error(`Invalid StreamBuilder parameter: ${field} must be a non-empty string`);
    }

    if (field === 'token') {
      if (!StrKey.isValidContract(address)) {
        throw new Error(
          `Invalid StreamBuilder parameter: ${field} must be a valid Soroban contract ID (C-address), got "${address}"`,
        );
      }
    } else {
      // sender / recipient — must be valid Stellar addresses (G-address or C-address)
      if (!isValidAddress(address)) {
        throw new Error(
          `Invalid StreamBuilder parameter: ${field} must be a valid Stellar public key or contract address (G-address or C-address), got "${address}"`,
        );
      }
    }

    return address;
  }
}

export interface BatchOperation {
  method: string;
  params: Record<string, unknown>;
  /**
   * Positional contract arguments. When present these are used verbatim,
   * giving exact control over the ABI. Otherwise `params` is passed as a
   * single map argument.
   */
  args?: unknown[];
  /**
   * Per-field ScVal type hints for the `params` map, keyed by field name
   * (e.g. `{ streamId: 'u64' }` for a u64 stream ID, `{ amount: 'i128' }`
   * for an i128 amount). Without a hint the default inference applies —
   * positive integers encode as `u64`, negatives as `i64` (see #497).
   */
  types?: Record<string, ScValType>;
}

export interface BatchExecuteOptions {
  maxBatchSize?: number;
  /**
   * Chain context used to build real transactions. Without it no XDR can be
   * produced and the call reports failure rather than returning a placeholder.
   */
  context?: BatchTransactionContext;
  /** Contract method invoked for each stream. Defaults to `create_stream`. */
  method?: string;
}

export interface BatchResult {
  success: boolean;
  operations: number;
  /**
   * First transaction's XDR, kept for backwards compatibility.
   *
   * A batch is several transactions (see `xdrs`), so prefer that field. Empty
   * string when nothing was built.
   */
  xdr: string;
  /**
   * One genuine, decodable transaction XDR per operation.
   *
   * Soroban allows a single `InvokeHostFunction` operation per transaction, so
   * N operations produce N transactions, to be submitted in this order.
   */
  xdrs?: string[];
  /** Per-transaction detail: source operation index, method, prepared flag. */
  transactions?: BuiltBatchTransaction[];
  /**
   * True when every transaction was simulated and assembled via RPC and is
   * ready to submit. False when built offline and still needing preparation.
   */
  prepared?: boolean;
  chunks?: number;
  errors?: string[];
}

const MISSING_CONTEXT_ERROR =
  'ConduitBatcher cannot build transaction XDR without a BatchTransactionContext ' +
  '(contractId, sourceAccount, network/networkPassphrase, and either sequence or rpcUrl). ' +
  'Pass one via options.context.';

/** Shape a successful build into a BatchResult. */
function toBatchResult(
  built: BuiltBatchTransaction[],
  chunks?: number,
): BatchResult {
  const xdrs = built.map(t => t.xdr);
  const result: BatchResult = {
    success: true,
    operations: built.length,
    xdr: xdrs[0] ?? '',
    xdrs,
    transactions: built,
    prepared: built.length > 0 && built.every(t => t.prepared),
  };
  if (chunks !== undefined) result.chunks = chunks;
  return result;
}

function toFailure(errors: string[], chunks?: number): BatchResult {
  const result: BatchResult = { success: false, operations: 0, xdr: '', xdrs: [], errors };
  if (chunks !== undefined) result.chunks = chunks;
  return result;
}

const DEFAULT_MAX_BATCH_SIZE = 50;

/**
 * Validate that the input is a non-null, non-empty array of objects.
 * Also validates individual fields (token, sender, recipient) for address format correctness.
 * Returns an array of error messages, or an empty array if valid.
 * Mandatory client-side validation prevents invalid payloads from reaching the smart contract.
 */
function validatePayload(streams: unknown): string[] {
  const errors: string[] = [];

  if (streams === null || streams === undefined) {
    errors.push('Batch payload cannot be null or undefined');
    return errors;
  }

  if (!Array.isArray(streams)) {
    errors.push('Batch payload must be an array');
    return errors;
  }

  for (let i = 0; i < streams.length; i++) {
    const item = streams[i];
    if (item === null || item === undefined) {
      errors.push(`Batch item at index ${i} cannot be null or undefined`);
    } else if (typeof item !== 'object') {
      errors.push(`Batch item at index ${i} must be an object, got ${typeof item}`);
    } else {
      // Field-level validation for known address-type fields
      const obj = item as Record<string, unknown>;

      // Validate token field — must be a valid Soroban contract ID (C-address)
      if (obj.token !== undefined && obj.token !== null) {
        const token = String(obj.token);
        if (!StrKey.isValidContract(token)) {
          errors.push(`Batch item at index ${i}: token must be a valid Soroban contract ID (C-address), got "${token}"`);
        }
      }

      // Validate sender field — must be a valid Stellar public key (G-address) or contract ID (C-address)
      if (obj.sender !== undefined && obj.sender !== null) {
        const sender = String(obj.sender);
        if (!isValidAddress(sender)) {
          errors.push(`Batch item at index ${i}: sender must be a valid Stellar public key or contract address (G-address or C-address), got "${sender}"`);
        }
      }

      // Validate recipient field — must be a valid Stellar public key (G-address) or contract ID (C-address)
      if (obj.recipient !== undefined && obj.recipient !== null) {
        const recipient = String(obj.recipient);
        if (!isValidAddress(recipient)) {
          errors.push(`Batch item at index ${i}: recipient must be a valid Stellar public key or contract address (G-address or C-address), got "${recipient}"`);
        }
      }

      // Validate amount field — must be a bigint or a decimal string parseable by toStroops
      if (obj.amount !== undefined && obj.amount !== null) {
        const amt = obj.amount;
        if (typeof amt === 'bigint') {
          if (amt <= 0n) {
            errors.push(`Batch item at index ${i}: amount must be a positive bigint, got ${amt.toString()}`);
          }
        } else if (typeof amt === 'string') {
          try {
            const stroops = toStroops(amt);
            if (stroops <= 0n) {
              errors.push(`Batch item at index ${i}: amount must be a positive value, got "${amt}"`);
            }
          } catch {
            errors.push(`Batch item at index ${i}: amount must be a valid decimal string (e.g. "1000" or "1.5"), got "${amt}"`);
          }
        } else {
          errors.push(`Batch item at index ${i}: amount must be a bigint or decimal string, got ${typeof amt}`);
        }
      }
    }
  }

  return errors;
}

interface PendingBatch {
  operations: BatchOperation[];
  signal?: AbortSignal | undefined;
  context?: BatchTransactionContext | undefined;
  onProgress?: ((info: BatchChunkProgress) => void) | undefined;
  resolve: (result: BatchResult) => void;
}

/** Progress info delivered to {@link BatchExecuteAsyncOptions.onProgress} after each chunk. */
export interface BatchChunkProgress {
  /** Number of chunks whose transactions have been built and submitted so far. */
  completedChunks: number;
  /** Total number of chunks the batch was split into. */
  totalChunks: number;
}

export interface BatchExecuteAsyncOptions {
  signal?: AbortSignal;
  /** Chain context used to build real transactions. Required to produce XDR. */
  context?: BatchTransactionContext;
  /**
   * Called after each chunk's transactions are built and submitted.
   * Useful for rendering progress in a UI, e.g. "chunk 3 of 7 submitted".
   *
   * @example
   * ```ts
   * await batcher.executeAsync(operations, {
   *   context,
   *   onProgress: ({ completedChunks, totalChunks }) => {
   *     setProgress(completedChunks / totalChunks);
   *   },
   * });
   * ```
   */
  onProgress?: (info: BatchChunkProgress) => void;
}

/**
 * Batches multiple stream operations into a single transaction.
 * Maintains independent state per instance (not a global singleton).
 * Each instance has its own queue, destroy flag, and processing state,
 * allowing multiple independent batchers to run side-by-side without interference.
 */
export class ConduitBatcher {
  private activeCallbacks: Set<() => void> = new Set();
  private isDestroyed = false;
  private batchQueue: PendingBatch[] = [];
  private processingBatch = false;

  /**
   * Bundle multiple stream operations into a single transaction (synchronous).
   *
   * Any `bigint` fields inside the stream objects are converted to
   * strings before further processing so that downstream
   * `JSON.stringify` calls produce valid payloads on Safari / WebKit
   * browsers (which serialise bigint as `{}` instead of throwing).
   *
   * Invalid payloads return `{ success: false, errors: [...] }` rather
   * than throwing. Only a destroyed batcher causes a throw.
   */
  execute(
    streams: Record<string, unknown>[],
    options?: BatchExecuteOptions,
  ): BatchResult {
    if (this.isDestroyed) {
      throw new Error('ConduitBatcher has been destroyed');
    }

    const validationErrors = validatePayload(streams);
    if (validationErrors.length > 0) {
      return toFailure(validationErrors);
    }

    const sanitized = streams.map(bigintSafeStringify) as Record<string, unknown>[];
    const resolvedMaxBatchSize = options?.maxBatchSize ?? DEFAULT_MAX_BATCH_SIZE;
    const chunks = sanitized.length === 0 ? 0 : Math.ceil(sanitized.length / resolvedMaxBatchSize);

    // Nothing to build is a legitimate no-op, not a failure.
    if (sanitized.length === 0) {
      return { success: true, operations: 0, xdr: '', xdrs: [], transactions: [], prepared: true, chunks };
    }

    if (!options?.context) {
      return toFailure([MISSING_CONTEXT_ERROR], chunks);
    }

    const contextErrors = validateContext(options.context);
    if (contextErrors.length > 0) {
      return toFailure(contextErrors, chunks);
    }
    if (options.context.sequence === undefined) {
      // execute() is synchronous, so it cannot fetch a sequence number over
      // RPC. Callers who only have an rpcUrl must use executeAsync().
      return toFailure(
        ['execute() is synchronous and cannot fetch a sequence number; ' +
         'supply context.sequence, or use executeAsync() to fetch it via rpcUrl'],
        chunks,
      );
    }

    const method = options.method ?? 'create_stream';
    const operations = sanitized.map(params => {
      if (method === 'create_stream') {
        // ABI-exact create_stream args: (sender, recipient, token,
        // deposit_amount: i128, rate_per_sec: i128, start_time: u64,
        // end_time: u64, clawback_enabled: bool). Previously these raw values
        // were run through paramToScVal's blanket i64/i128 encoding, so
        // start_time/end_time arrived as i64 and amounts as the wrong width;
        // each arg is now typed explicitly (see #497).
        const args = [
          paramToScVal(params.sender),
          paramToScVal(params.recipient),
          paramToScVal(params.token),
          paramToScVal(params.amount, 'i128'),
          paramToScVal(params.ratePerSecond, 'i128'),
          paramToScVal(params.startTime ?? 0, 'u64'),
          paramToScVal(params.endTime ?? 0, 'u64'),
          boolToScVal(params.clawbackEnabled === true),
        ];
        return { method, args };
      }
      return { method, params };
    });

    try {
      return toBatchResult(buildBatchTransactionsSync(operations, options.context), chunks);
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err);
      return toFailure([message], chunks);
    }
  }

  /**
   * Asynchronously execute a batch with lifecycle tracking.
   * Ensures pending callbacks are tracked and can be cleaned up on teardown.
   */
  async executeAsync(
    operations: BatchOperation[],
    signalOrOptions?: AbortSignal | BatchExecuteAsyncOptions,
  ): Promise<BatchResult> {
    if (this.isDestroyed) {
      throw new Error('ConduitBatcher has been destroyed');
    }

    // Accept the original `(operations, signal)` shape alongside the options
    // object, so existing callers keep working.
    const isSignal =
      typeof signalOrOptions === 'object' &&
      signalOrOptions !== null &&
      'aborted' in signalOrOptions;
    const signal = isSignal
      ? (signalOrOptions as AbortSignal)
      : (signalOrOptions as BatchExecuteAsyncOptions | undefined)?.signal;
    const context = isSignal
      ? undefined
      : (signalOrOptions as BatchExecuteAsyncOptions | undefined)?.context;
    const onProgress = isSignal
      ? undefined
      : (signalOrOptions as BatchExecuteAsyncOptions | undefined)?.onProgress;

    return new Promise<BatchResult>((resolve) => {
      const entry: PendingBatch = { operations, signal, context, onProgress, resolve };
      this.batchQueue.push(entry);

      const cleanup = () => {
        this.activeCallbacks.delete(cleanup);
      };
      this.activeCallbacks.add(cleanup);

      if (!this.processingBatch) {
        this.processQueue();
      }

      cleanup();
    });
  }

  private async processQueue(): Promise<void> {
    if (this.processingBatch || this.isDestroyed) return;
    this.processingBatch = true;

    while (this.batchQueue.length > 0 && !this.isDestroyed) {
      const entry = this.batchQueue.shift();
      if (!entry) continue;

      const { operations: ops, signal, context, onProgress, resolve } = entry;

      let cancelled = false;
      const onAbort = () => { cancelled = true; };
      if (signal) {
        if (signal.aborted) {
          cancelled = true;
        } else {
          signal.addEventListener('abort', onAbort);
        }
      }

      try {
        if (cancelled) {
          resolve(toFailure(['Operation aborted']));
          continue;
        }

        const validationErrors = validatePayload(ops);
        if (validationErrors.length > 0) {
          resolve(toFailure(validationErrors));
          continue;
        }

        const sanitized = ops.map(op => ({
          ...op,
          params: bigintSafeStringify(op.params) as Record<string, unknown>,
        }));

        if (sanitized.length === 0) {
          resolve({ success: true, operations: 0, xdr: '', xdrs: [], transactions: [], prepared: true });
          continue;
        }

        if (!context) {
          resolve(toFailure([MISSING_CONTEXT_ERROR]));
          continue;
        }

        const contextErrors = validateContext(context);
        if (contextErrors.length > 0) {
          resolve(toFailure(contextErrors));
          continue;
        }

        try {
          // Split into chunks of DEFAULT_MAX_BATCH_SIZE so we can report
          // progress after each one, matching execute()'s chunking behaviour.
          const totalChunks = Math.ceil(sanitized.length / DEFAULT_MAX_BATCH_SIZE);
          const allBuilt: BuiltBatchTransaction[] = [];

          for (let i = 0; i < totalChunks; i++) {
            if (cancelled) {
              resolve(toFailure(['Operation aborted']));
              break;
            }

            const chunkStart = i * DEFAULT_MAX_BATCH_SIZE;
            const chunk = sanitized.slice(chunkStart, chunkStart + DEFAULT_MAX_BATCH_SIZE);
            const built = await buildBatchTransactions(chunk, context);
            allBuilt.push(...built);

            if (cancelled) {
              resolve(toFailure(['Operation aborted']));
              break;
            }

            try {
              onProgress?.({ completedChunks: i + 1, totalChunks });
            } catch {
              // Never let a caller's onProgress throw abort the batch.
            }
          }

          if (!cancelled) {
            resolve(toBatchResult(allBuilt, totalChunks));
          }
        } catch (err) {
          const message = err instanceof Error ? err.message : String(err);
          resolve(toFailure([message]));
        }
      } finally {
        if (signal && !cancelled) {
          signal.removeEventListener('abort', onAbort);
        }
      }
    }

    this.processingBatch = false;
  }

  /**
   * Clean up all pending callbacks and reset state.
   * Does NOT reset the destroyed flag — use destroy() for permanent teardown.
   */
  cleanup(): void {
    this.processingBatch = false;

    const oldQueue = this.batchQueue;
    this.batchQueue = [];

    oldQueue.forEach((entry) => {
      entry.resolve(toFailure(['ConduitBatcher cleaned up']));
    });

    for (const cb of this.activeCallbacks) {
      cb();
    }
    this.activeCallbacks.clear();
  }

  /**
   * Permanently destroy the batcher. All pending operations are rejected
   * and subsequent calls to execute/executeAsync will throw.
   */
  destroy(): void {
    this.isDestroyed = true;
    this.cleanup();
  }

  /**
   * Full reset: clears destroyed flag and cleans up pending operations.
   * Allows the batcher to be reused after destroy.
   */
  reset(): void {
    this.isDestroyed = false;
    this.cleanup();
  }
}
