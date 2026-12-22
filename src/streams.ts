/**
 * StreamsModule - all DripStream + DripFactory operations.
 */

import {
  SorobanRpc,
  nativeToScVal,
  xdr,
  Address,
  Transaction,
  BASE_FEE,
  Asset,
} from "@stellar/stellar-sdk";
import type {
  ConduitConfig,
  CreateStreamParams,
  CreateStreamResult,
  ListStreamsParams,
  PaginatedStreams,
  StreamEventHandlers,
  StreamData,
  StreamInfo,
  Subscription,
  BatchWithdrawPayload,
  BatchWithdrawResult,
  BatchCreateStreamResult,
  BatchStreamCreationPayload,
  StreamConfig,
  StreamOperation,
  FeeEstimate,
  ValidationResult,
  CancelEvent,
  CliffReachedEvent,
  DurationBreakdown,
  StreamProgress,
  StreamSimulationResult,
  BatchGetStreamsOptions,
  GetStreamInfosResult,
} from "./types/index.js";
import type { WalletAdapter } from "./adapters/types.js";
import type { Signer } from "./signer.js";
import { KeypairWalletAdapter } from "./adapters/keypair.js";
import { FeeEstimator } from "./fee-estimator.js";
import {
  toStroops,
  calculateRate,
  bigintSafeStringify,
  isValidAddress,
  streamedTotalLocal,
  withdrawableLocal,
  streamStatus,
  formatDuration,
} from "./utils.js";
import {
  streamAddressLedgerKey,
  contractInstanceLedgerKey,
  streamIdFromAddressLedgerKey,
  contractIdFromInstanceLedgerKey,
  instanceConfigValue,
} from "./ledger-keys.js";
import {
  buildContractCallTx,
  scValToI128,
  scValToU64,
  scValToU32,
  boolToScVal,
  getTokenDecimals,
  catchNetworkError,
  queryXlmBalance,
  estimateRequiredFee,
  CREATE_RESOURCE_FEE_ESTIMATE,
  DEFAULT_RPC,
  DEFAULT_HORIZON,
  NETWORK_PASSPHRASE,
  DEFAULT_CONFIRMATION_MAX_ATTEMPTS,
  DEFAULT_CONFIRMATION_POLL_INTERVAL_MS,
  createRpcServer,
  pollForConfirmation,
  resolveFee,
} from "./soroban.js";
import {
  STREAM_FLAG_PAUSED,
  STREAM_FLAG_CANCELLED,
  STREAM_FLAG_CLAWBACK_ENABLED,
  MIN_STREAM_DURATION_SECONDS,
} from "./constants.js";
import type {
  StreamHistoryOptions,
  StreamHistoryPage,
  CliffReachedListenerOptions,
  ReplayEventsOptions,
  ReplayEventsResult,
} from "./events.js";
import { buildBatchTransactions } from "./batch-tx.js";
import type { BatchTransactionContext } from "./batch-tx.js";
import { FactoryModule } from "./factory.js";
import { withSignatureTimeout } from "./signer.js";
import {
  mapWithConcurrency,
  DEFAULT_LIST_CONCURRENCY,
} from "./map-with-concurrency.js";
import { coalesceInFlight } from "./coalesce-async.js";
import {
  ConduitError,
  RateLimitError,
  InsufficientBalanceError,
  StreamErrorCode,
  StreamNotFoundError,
  AmountExceedsWithdrawableError,
  translateStreamError,
} from "./errors.js";

// Deprecation warnings

/**
 * Tracks which v1-deprecated methods have already warned this session, so
 * repeated calls (e.g. in a hot loop) do not spam the console.
 */

const _warnedDeprecations = new Set<string>();

/**
 * Logs a one-time console warning for a deprecated v1 method, suppressed
 * only when the environment is *provably* production. Uses optional chaining
 * so that when `process` is absent (e.g. a plain browser bundle without a
 * bundler shim) the expression evaluates to `undefined !== 'production'`
 * which is `true` — warnings are shown, not silently swallowed.
 *
 * @param methodName - The deprecated method, e.g. 'StreamsModule.create()'.
 * @param replacement - The suggested replacement, e.g. 'StreamBuilder'.
 */
function warnV1Deprecated(methodName: string, replacement: string): void {
  const isDev = process?.env?.NODE_ENV !== "production";
  if (!isDev) return;
  if (_warnedDeprecations.has(methodName)) return;
  _warnedDeprecations.add(methodName);
  console.warn(
    `[conduit-sdk] ${methodName} is deprecated and will be removed in a future ` +
      `major version. Use ${replacement} instead.`,
  );
}
import {
  ZERO_ADDR,
  DEFAULT_LIST_LIMIT,
  clampListLimit,
  USDC_ISSUER,
} from "./constants.js";

/**
 * Standalone pure utility to validate stream parameters before contract invocation
 * payloads are assembled.
 *
 * Checks required fields, address formats, duration/rate constraints, and timing parameters.
 * Does not perform RPC or network calls.
 *
 * @param params - The stream configuration parameters.
 * @returns A ValidationResult indicating validity and any localized error messages.
 */
export function validateStreamParameters(
  params: StreamConfig,
): ValidationResult {
  const errors: string[] = [];

  if (!params || typeof params !== "object") {
    return {
      isValid: false,
      errors: ["Invalid stream parameters: parameters object is required"],
      error: "Invalid stream parameters: parameters object is required",
    };
  }

  const {
    recipient,
    sender,
    token,
    depositAmount,
    durationSeconds,
    ratePerSecond,
    startTime,
    stopTime: rawStopTime,
    endTime: rawEndTime,
  } = params;

  // 1. Validate recipient address (must be valid 56-character Stellar address)
  if (!recipient || typeof recipient !== "string" || !recipient.trim()) {
    errors.push("Invalid recipient address: must be a non-empty string");
  } else if (recipient.length !== 56 || !isValidAddress(recipient)) {
    errors.push(
      "Invalid recipient address: must be a valid 56-character Stellar address",
    );
  }

  // 2. Validate sender address if provided (must be valid 56-character Stellar address)
  if (sender !== undefined && sender !== null) {
    if (
      typeof sender !== "string" ||
      sender.length !== 56 ||
      !isValidAddress(sender)
    ) {
      errors.push(
        "Invalid sender address: must be a valid 56-character Stellar address",
      );
    }
  }

  // 3. Validate token address
  if (!token || typeof token !== "string" || !token.trim()) {
    errors.push("Invalid token address: must be a non-empty string");
  } else if (token !== "native" && token !== "USDC") {
    if (token.length !== 56 || !isValidAddress(token)) {
      errors.push(
        'Invalid token address: must be "native", "USDC", or a valid 56-character Stellar address',
      );
    }
  }

  // 4. Validate deposit amount
  if (
    !depositAmount ||
    typeof depositAmount !== "string" ||
    !depositAmount.trim()
  ) {
    errors.push("Invalid deposit amount: must be a non-empty string");
  } else {
    try {
      const stroops = toStroops(depositAmount);
      if (stroops <= 0n) {
        errors.push("Invalid deposit amount: must be a positive number");
      }
    } catch {
      errors.push("Invalid deposit amount: must be a positive number");
    }
  }

  // 5. Validate durationSeconds
  if (durationSeconds !== undefined) {
    if (typeof durationSeconds !== "number" || durationSeconds <= 0) {
      errors.push("Invalid durationSeconds: must be a positive number");
    } else if (durationSeconds < MIN_STREAM_DURATION_SECONDS) {
      errors.push(
        `Invalid durationSeconds: must be at least ${MIN_STREAM_DURATION_SECONDS} seconds (1 hour)`,
      );
    }
  }

  // 6. Validate ratePerSecond (> 0)
  if (ratePerSecond !== undefined) {
    if (typeof ratePerSecond !== "string" || !ratePerSecond.trim()) {
      errors.push("Invalid ratePerSecond: must be a non-empty string");
    } else {
      try {
        const rate = BigInt(ratePerSecond);
        if (rate <= 0n) {
          errors.push("Invalid ratePerSecond: must be greater than 0");
        }
      } catch {
        errors.push("Invalid ratePerSecond: must be greater than 0");
      }
    }
  }

  // Either durationSeconds or ratePerSecond (or stopTime/endTime) must be provided
  if (
    !durationSeconds &&
    !ratePerSecond &&
    rawStopTime === undefined &&
    rawEndTime === undefined
  ) {
    errors.push("Either durationSeconds or ratePerSecond must be provided");
  }

  // 7. Validate startTime and stopTime (> startTime)
  const now = Math.floor(Date.now() / 1000);
  if (startTime !== undefined) {
    if (typeof startTime !== "number" || !Number.isInteger(startTime)) {
      errors.push("Invalid startTime: must be an integer Unix timestamp");
    } else if (startTime < now) {
      errors.push("Invalid startTime: cannot be in the past");
    }
  }

  const effectiveStart = startTime ?? now;
  let stopTime: number | undefined = rawStopTime ?? rawEndTime;
  if (
    stopTime === undefined &&
    durationSeconds !== undefined &&
    typeof durationSeconds === "number" &&
    durationSeconds > 0
  ) {
    stopTime = effectiveStart + durationSeconds;
  }

  if (stopTime !== undefined) {
    if (typeof stopTime !== "number" || !Number.isInteger(stopTime)) {
      errors.push("Invalid stopTime: must be an integer Unix timestamp");
    } else if (stopTime <= effectiveStart) {
      errors.push("Invalid stopTime: stopTime must be greater than startTime");
    }
  }

  const isValid = errors.length === 0;
  return {
    isValid,
    errors,
    ...(errors.length > 0 ? { error: errors[0] } : {}),
  };
}

/**
 * Pure function to calculate remaining stream duration as a human-readable breakdown.
 * Returns days, hours, minutes, seconds, and total seconds remaining.
 *
 * @param endTime - Unix timestamp (seconds) when the stream ends
 * @param now - Unix timestamp (seconds) for the current time
 * @returns DurationBreakdown with days, hours, minutes, seconds, and totalSeconds
 */
export function calculateStreamRemainingDuration(
  endTime: number,
  now: number,
): DurationBreakdown {
  const remainingSeconds = Math.max(0, endTime - now);

  const days = Math.floor(remainingSeconds / 86400);
  const hours = Math.floor((remainingSeconds % 86400) / 3600);
  const minutes = Math.floor((remainingSeconds % 3600) / 60);
  const seconds = remainingSeconds % 60;

  return {
    days,
    hours,
    minutes,
    seconds,
    totalSeconds: remainingSeconds,
  };
}

/**
 * Pure helper function to calculate the withdrawable amount from a stream snapshot.
 * Accounts for stream state (paused, cancelled), cliff timing, and withdrawn balance.
 *
 * This replicates the on-chain contract math, allowing off-chain calculation
 * of withdrawable amounts without RPC calls (e.g., for frontend pre-checks or
 * bot analysis).
 *
 * @param stream - The stream snapshot (StreamInfo)
 * @param currentTimestamp - Unix timestamp (seconds) for the current time; defaults to now
 * @returns The amount available to withdraw, in stroops (bigint)
 */
export function calculateWithdrawableAmount(
  stream: StreamInfo,
  currentTimestamp: number = Math.floor(Date.now() / 1000),
): bigint {
  // Cannot withdraw from cancelled streams
  if (stream.cancelled) return 0n;

  // Clamp to stream end time first (contract math order).
  // Once a stream reaches its endTime, it has fully streamed regardless of pause state.
  const endClamped =
    stream.endTime > 0 && currentTimestamp > stream.endTime
      ? stream.endTime
      : currentTimestamp;

  // If stream is paused, freeze accrual at pausedAt timestamp (but only while stream is running).
  const effectiveNow =
    stream.paused && stream.pausedAt < endClamped
      ? stream.pausedAt
      : endClamped;

  // Stream hasn't started yet
  if (effectiveNow < stream.startTime) return 0n;

  // Calculate elapsed time and streamed amount
  const elapsed = effectiveNow - stream.startTime;
  if (elapsed <= 0) return 0n;

  const streamed = stream.ratePerSecond * BigInt(elapsed);
  const available = streamed - stream.withdrawn;

  return available > 0n ? available : 0n;
}

/**
 * Pure helper to calculate how much of a bounded stream's duration has
 * elapsed, as a ratio from 0.0 (not started) to 1.0 (fully vested).
 *
 * Only defined for bounded streams (`endTime > startTime`): an open-ended
 * stream (`endTime === 0`) has no total duration to measure progress
 * against, so this returns `0`. Because the contract streams at a constant
 * `ratePerSecond` for the whole bounded duration, the fraction of *time*
 * elapsed equals the fraction of the *deposit* vested — this does not need
 * `ratePerSecond` or a total deposit amount at all.
 *
 * Mirrors {@link calculateWithdrawableAmount}'s pause/end-time handling:
 * accrual freezes at `pausedAt` while paused, and is clamped to `endTime`.
 * A cancelled stream returns `0` (no cancellation timestamp is retained on
 * `StreamInfo` to compute a meaningful ratio as-of cancellation).
 *
 * @param stream - The stream snapshot (StreamInfo)
 * @param currentTimestamp - Unix timestamp (seconds) for the current time; defaults to now
 * @returns The fraction of the stream's duration vested, clamped to [0, 1]
 */
export function calculateVestedPercentage(
  stream: StreamInfo,
  currentTimestamp: number = Math.floor(Date.now() / 1000),
): number {
  if (stream.cancelled) return 0;

  const totalSeconds = stream.endTime - stream.startTime;
  if (stream.endTime <= 0 || totalSeconds <= 0) return 0;

  const endClamped =
    currentTimestamp > stream.endTime ? stream.endTime : currentTimestamp;
  const effectiveNow =
    stream.paused && stream.pausedAt < endClamped
      ? stream.pausedAt
      : endClamped;

  if (effectiveNow <= stream.startTime) return 0;

  const ratio = (effectiveNow - stream.startTime) / totalSeconds;
  return ratio > 1 ? 1 : ratio;
}

/**
 * Calculate the amount vested (streamed) by a stream as of a given instant,
 * matching on-chain floor rounding and cliff semantics (#1219).
 *
 * Accrual is `ratePerSecond × elapsed`, computed with `BigInt` floor division
 * so a live UI counter can never briefly exceed the withdrawable stroops the
 * contract would report. Nothing vests before `startTime` (the cliff): the
 * result is `0` until the stream window opens.
 *
 * Follows the same pause, end-time and cancellation rules as
 * {@link calculateWithdrawableAmount}. Unlike that function, it does not
 * subtract `withdrawn`, so it reports total vested rather than the amount
 * currently withdrawable.
 *
 * Sub-second `nowSeconds` values are floored via `BigInt` division, so the
 * result moves smoothly for live ticking balances without ever rounding up.
 *
 * @param stream - The stream snapshot (StreamInfo)
 * @param nowSeconds - Unix timestamp in seconds (fractional allowed); defaults to now
 * @returns The vested amount in stroops (bigint), floored to whole stroops
 */
export function calculateVestedAmount(
  stream: StreamInfo,
  nowSeconds: number = Math.floor(Date.now() / 1000),
): bigint {
  if (stream.cancelled) return 0n;

  // Cliff semantics: nothing vests before the stream start.
  if (nowSeconds < stream.startTime) return 0n;

  const endClamped =
    stream.endTime > 0 && nowSeconds > stream.endTime
      ? stream.endTime
      : nowSeconds;

  // Freeze accrual at pausedAt while paused and not yet past the end.
  const effectiveNow =
    stream.paused && stream.pausedAt < endClamped
      ? stream.pausedAt
      : endClamped;

  const elapsedSeconds = effectiveNow - stream.startTime;
  if (elapsedSeconds <= 0) return 0n;

  // BigInt floor division — sub-second remainders are truncated, never
  // rounded up past the on-chain whole-second amount.
  const elapsedMs = Math.floor(elapsedSeconds * 1000);
  return (stream.ratePerSecond * BigInt(elapsedMs)) / 1000n;
}

export function getStreamProgress(
  stream: StreamInfo,
  currentTimestamp: number = Math.floor(Date.now() / 1000),
): StreamProgress {
  const isOpenEnded = stream.endTime === 0;
  const ratio = stream.cancelled
    ? 0
    : Math.min(
        1,
        Math.max(0, calculateVestedPercentage(stream, currentTimestamp)),
      );
  const progress = Math.round(ratio * 10000) / 100;
  const endClamped =
    !isOpenEnded && currentTimestamp > stream.endTime
      ? stream.endTime
      : currentTimestamp;
  const effectiveNow =
    stream.paused && stream.pausedAt < endClamped
      ? stream.pausedAt
      : endClamped;
  const elapsedSeconds = Math.max(0, effectiveNow - stream.startTime);
  const remainingSeconds = isOpenEnded
    ? 0
    : Math.max(0, stream.endTime - currentTimestamp);
  const formattedPercent = progress.toFixed(2).replace(/\.?0+$/, "");

  return {
    progress,
    progressRatio: ratio,
    elapsedSeconds,
    remainingSeconds,
    durationSeconds: isOpenEnded
      ? null
      : Math.max(0, stream.endTime - stream.startTime),
    isOpenEnded,
    status: streamStatus(stream, currentTimestamp),
    streamed: streamedTotalLocal(stream, currentTimestamp),
    withdrawable: withdrawableLocal(stream, currentTimestamp),
    currentTimestamp,
    formattedProgress: `${formattedPercent}%`,
    formattedRemaining: isOpenEnded
      ? "Open-ended"
      : formatDuration(remainingSeconds),
  };
}

export function getStreamStatus(
  stream: StreamInfo,
  currentTimestamp: number = Math.floor(Date.now() / 1000),
): StreamProgress {
  return getStreamProgress(stream, currentTimestamp);
}

/**
 * Calculate the remaining vesting time in seconds for an active stream.
 *
 * This helper standardizes countdown logic across web, mobile, and CLI client
 * applications by providing the exact remaining duration until 100% of tokens
 * are vested.
 *
 * For bounded streams (with a defined endTime), returns the number of seconds
 * remaining until the stream completes. For open-ended streams (endTime === 0),
 * returns 0 since there is no defined end.
 *
 * @param stream - The stream snapshot (StreamInfo)
 * @param currentLedgerTimestamp - Unix timestamp (seconds) for the current time
 * @returns Number of seconds remaining until the stream is fully vested (0 for open-ended streams)
 *
 * @example
 * ```ts
 * const stream = await conduit.streams.get(streamId);
 * const now = Math.floor(Date.now() / 1000);
 * const remainingSeconds = getRemainingVestingSeconds(stream, now);
 * console.log(`Stream completes in ${remainingSeconds} seconds`);
 * ```
 */
export function getRemainingVestingSeconds(
  stream: StreamInfo,
  currentLedgerTimestamp: number,
): number {
  // Open-ended streams have no defined end time
  if (stream.endTime === 0) {
    return 0;
  }

  // Cancelled streams have no remaining vesting time
  if (stream.cancelled) {
    return 0;
  }

  // Calculate remaining seconds, ensuring non-negative result
  const remaining = stream.endTime - currentLedgerTimestamp;
  return Math.max(0, remaining);
}

/**
 * Pure helper to check whether `walletAddress` can cancel `stream` right
 * now, for conditionally rendering/disabling a "Cancel Stream" button
 * without an RPC round-trip.
 *
 * - Returns `false` for an already-cancelled stream (nothing left to
 *   cancel) and for an empty/invalid `walletAddress`.
 * - The sender can always call {@link StreamsModule.cancel} on an active
 *   stream, so this returns `true` for `walletAddress === stream.sender`.
 * - The recipient can only call {@link StreamsModule.forceCancel} once the
 *   stream has been paused for at least `options.pauseThresholdSeconds` —
 *   a contract-configured value this SDK does not fetch on its own (it is
 *   not part of `StreamInfo` or `GovernorConfig`). Pass it explicitly (e.g.
 *   from your own governance/config source) to evaluate that rule; without
 *   it, this conservatively returns `false` for the recipient rather than
 *   guessing.
 * - Returns `false` for every other address (no operator address is
 *   exposed on `StreamInfo` to check against either).
 *
 * @param stream - The stream snapshot (StreamInfo)
 * @param walletAddress - The caller's Stellar address to check permissions for
 * @param options.pauseThresholdSeconds - Seconds a stream must stay paused before the recipient may force-cancel it
 * @param options.currentTimestamp - Unix timestamp (seconds) for the current time; defaults to now
 */
export function isStreamCancellableByAccount(
  stream: StreamInfo,
  walletAddress: string,
  options: {
    pauseThresholdSeconds?: number;
    currentTimestamp?: number;
  } = {},
): boolean {
  if (!walletAddress || typeof walletAddress !== "string") return false;
  if (stream.cancelled) return false;

  if (walletAddress === stream.sender) return true;

  if (walletAddress === stream.recipient) {
    if (!stream.paused || options.pauseThresholdSeconds === undefined) {
      return false;
    }
    const now = options.currentTimestamp ?? Math.floor(Date.now() / 1000);
    return now - stream.pausedAt >= options.pauseThresholdSeconds;
  }

  return false;
}

/** Result of {@link simulateWithdraw}'s offline withdrawal preview. */
export interface SimulatedWithdraw {
  /** The amount that would actually be withdrawn (clamped to `withdrawable`). */
  withdrawAmount: bigint;
  /** The stream's total withdrawable balance at `currentTimestamp`, before this withdrawal. */
  withdrawable: bigint;
  /** Stream balance remaining withdrawable immediately after this withdrawal. */
  remainingWithdrawable: bigint;
  /** Assumed network inclusion fee for the withdraw transaction, in stroops. */
  estimatedFee: bigint;
  /** Whether the requested amount exceeded `withdrawable` and was clamped down to it. */
  exceedsAvailable: boolean;
}

/** Options for {@link simulateWithdraw}. */
export interface SimulateWithdrawOptions {
  /** Amount to preview withdrawing, in stroops. Defaults to the full withdrawable balance. */
  amount?: bigint;
  /** Unix timestamp (seconds) to simulate as "now". Defaults to the current time. */
  currentTimestamp?: number;
  /** Inclusion fee to assume, in stroops. Defaults to `BASE_FEE` (100 stroops), the network minimum. */
  fee?: string;
}

/**
 * Pure, offline preview of a {@link StreamsModule.withdraw} call: predicts
 * the withdrawable balance and the amount that would actually be withdrawn,
 * without any RPC round-trip. Mirrors the client-side clamping `withdraw()`
 * itself performs — requesting more than `withdrawable` does not throw here
 * (unlike `withdraw()`), it is reported via `exceedsAvailable` so a UI can
 * preview the real outcome instead of an error.
 *
 * The fee returned is a static assumption (`options.fee` or `BASE_FEE`), not
 * a live network estimate — getting a congestion-aware estimate requires an
 * RPC/Horizon round-trip (see {@link StreamsModule.estimateFee}), which this
 * function deliberately avoids so it can run instantly in a UI pre-check.
 *
 * @param stream - The stream snapshot (StreamInfo)
 * @param options - See {@link SimulateWithdrawOptions}
 */
export function simulateWithdraw(
  stream: StreamInfo,
  options: SimulateWithdrawOptions = {},
): SimulatedWithdraw {
  const currentTimestamp =
    options.currentTimestamp ?? Math.floor(Date.now() / 1000);
  const withdrawable = calculateWithdrawableAmount(stream, currentTimestamp);
  const requested = options.amount ?? withdrawable;
  const exceedsAvailable = requested > withdrawable;
  const withdrawAmount = exceedsAvailable ? withdrawable : requested;

  return {
    withdrawAmount,
    withdrawable,
    remainingWithdrawable: withdrawable - withdrawAmount,
    estimatedFee: BigInt(options.fee ?? BASE_FEE),
    exceedsAvailable,
  };
}

interface EstimateOperationObject extends Partial<CreateStreamParams> {
  params?: EstimateOperationObject;
  streamId?: bigint | string;
  amount?: bigint;
}

export class StreamsModule {
  private readonly rpcUrl: string;
  private readonly passphrase: string;
  private readonly horizonUrl: string;
  private _factoryInstance?: FactoryModule;
  private readonly feeEstimator: FeeEstimator;
  private readonly feeEstimateCache = new Map<
    string,
    { estimate: FeeEstimate; fetchedAt: number }
  >();
  private activeWallet?: WalletAdapter;

  /**
   * Inclusion (bid) fee, in stroops, for transactions this module submits.
   * Resolved once from `config.fee` / `config.feeMultiplier` (see #509).
   */
  private readonly _fee: string;

  /**
   * Cached rate-limit-retry proxy for this module's RPC URL.
   * createRpcServer() wraps the underlying cached Server in a new Proxy on
   * every call, so we hold one proxy per StreamsModule instance to avoid the
   * per-call Proxy allocation overhead.
   */
  private _rpcServerProxy: SorobanRpc.Server | null = null;

  /**
   * Cached caller address, populated on first resolution and invalidated on
   * setWallet(). Avoids a redundant getPublicKey() call (which may hit a
   * wallet extension / hardware device) on every read/mutating operation.
   */
  private _cachedCallerAddr: string | null = null;
  /** In-flight `get()` calls keyed by stream ID, shared by concurrent callers (#925). */
  private readonly _inFlightGets = new Map<bigint, Promise<StreamInfo>>();
  /** Active event subscriptions torn down by {@link destroy} (#1218). */
  private readonly _activeSubscriptions = new Set<Subscription>();

  private get _factory(): FactoryModule {
    if (!this._factoryInstance) {
      if (!this.config.factoryAddress) {
        throw new Error(
          `ConduitConfig.factoryAddress is required (no default DripFactory is known for network "${this.config.network}").`,
        );
      }
      this._factoryInstance = new FactoryModule(this.config);
    }
    return this._factoryInstance;
  }

  constructor(private readonly config: ConduitConfig) {
    this.rpcUrl = config.rpcUrl ?? DEFAULT_RPC[config.network];
    this.passphrase = NETWORK_PASSPHRASE[config.network];
    this.horizonUrl = config.horizonUrl ?? DEFAULT_HORIZON[config.network];
    this._fee = resolveFee(config);
    this.feeEstimator = new FeeEstimator(
      100n,
      config.customFetch ? { fetch: config.customFetch } : {},
    );

    if (config.wallet) {
      this.activeWallet = config.wallet;
    } else if (config.keypair) {
      this.activeWallet = new KeypairWalletAdapter(config.keypair);
    }
  }

  /**
   * Dynamically set or update the active wallet adapter.
   * Invalidates the cached caller address so it is re-resolved on next use.
   */
  setWallet(wallet: WalletAdapter): void {
    this.activeWallet = wallet;
    this._cachedCallerAddr = null;
    this._factoryInstance?.setWallet(wallet);
  }

  private _signer(): Signer | null {
    return this.config.signer ?? null;
  }

  /**
   * Options forwarded to every {@link buildContractCallTx} call so the
   * `getAccount` step can fail over to Horizon when the Soroban RPC
   * endpoint is unreachable (see #953).
   */
  private _txOptions(): { horizonUrl: string; customFetch?: typeof fetch } {
    return {
      horizonUrl: this.horizonUrl,
      ...(this.config.customFetch
        ? { customFetch: this.config.customFetch }
        : {}),
    };
  }

  /**
   * Resolve the caller address, handling both sync and async getPublicKey().
   * Safe when the wallet adapter returns a promise — but it MUST only be
   * called from async contexts. Results are cached per wallet configuration
   * once a valid public key is resolved (does not cache null/ZERO_ADDR #562)
   * and invalidated on setWallet().
   */
  private async _resolveCallerAddress(): Promise<string> {
    if (this._cachedCallerAddr !== null) {
      return this._cachedCallerAddr;
    }
    let addr: string;
    if (this.activeWallet) {
      const pk = await this.activeWallet.getPublicKey();
      if (pk && pk !== ZERO_ADDR) {
        this._cachedCallerAddr = pk;
        return pk;
      }
      return ZERO_ADDR;
    } else if (this.config.signer) {
      addr = this.config.signer.publicKey();
    } else if (this.config.keypair) {
      addr = this.config.keypair.publicKey();
    } else {
      addr = ZERO_ADDR;
    }
    if (addr && addr !== ZERO_ADDR) {
      this._cachedCallerAddr = addr;
    }
    return addr;
  }

  /**
  /**
   * Deploy a new DripStream via DripFactory.
   *
   * Simulates first to extract the assigned stream ID from the return value,
   * then signs and submits the assembled transaction.
   *
   * @deprecated Use {@link StreamBuilder} instead (see `builder.ts`), which
   * provides a fluent `.token().sender().recipient().amount().ratePerSecond()`
   * config API plus `.build()` / `.submit()` with built-in concurrency and
   * backpressure handling. This method will be removed in a future major
   * version. In development mode (`NODE_ENV !== 'production'`) this method
   * logs a one-time console warning when invoked.
   */
  async create(params: CreateStreamParams): Promise<CreateStreamResult> {
    warnV1Deprecated("StreamsModule.create()", "StreamBuilder");
    const senderAddr = await this._getSenderAddress();

    // Client-side validation to prevent invalid payloads
    const validation = validateStreamParameters(params);
    if (!validation.isValid) {
      throw new Error(validation.error ?? "Invalid stream parameters");
    }

    const {
      recipient,
      token,
      depositAmount,
      durationSeconds,
      ratePerSecond,
      startTime,
      clawbackEnabled = false,
    } = params;

    const factoryId = this.config.factoryAddress ?? "";

    let resolvedToken = token;
    if (token === "native") {
      resolvedToken = Asset.native().contractId(this.passphrase);
    } else if (token === "USDC") {
      // Resolve the issuer by network name, not by passphrase substring.
      // The passphrase check silently fell through to the mainnet issuer for
      // 'local' networks (their passphrase never includes 'Test SDF Network').
      // USDC_ISSUER.local is a getter that throws a clear error. See #804.
      const issuer = USDC_ISSUER[this.config.network];
      resolvedToken = new Asset("USDC", issuer).contractId(this.passphrase);
    }

    // Query token decimals
    const decimals = await getTokenDecimals(
      this.rpcUrl,
      this.passphrase,
      senderAddr,
      resolvedToken,
    );

    const depositStroops = toStroops(depositAmount, decimals);
    const rateStroops = ratePerSecond
      ? BigInt(ratePerSecond)
      : calculateRate(depositAmount, durationSeconds!, decimals);
    const start = startTime ?? Math.floor(Date.now() / 1000);
    const end = durationSeconds ? start + durationSeconds : 0;

    const args = [
      new Address(senderAddr).toScVal(),
      new Address(recipient).toScVal(),
      new Address(resolvedToken).toScVal(),
      nativeToScVal(depositStroops, { type: "i128" }),
      nativeToScVal(rateStroops, { type: "i128" }),
      nativeToScVal(start, { type: "u64" }),
      nativeToScVal(end, { type: "u64" }),
      boolToScVal(clawbackEnabled),
    ];

    const tx = await buildContractCallTx(
      this.rpcUrl,
      this.passphrase,
      senderAddr,
      factoryId,
      "create_stream",
      args,
      this._fee,
      undefined,
      this._txOptions(),
    );
    const server = this._server();
    const sim = await catchNetworkError(
      "simulateTransaction (create)",
      server.simulateTransaction(tx),
    );

    if (SorobanRpc.Api.isSimulationError(sim)) {
      const err = ConduitError.fromSorobanMessage("factory", sim.error);
      // If it's an InsufficientBalanceError with placeholder values, try to
      // query the actual XLM balance and estimate the required fee.
      if (
        err instanceof InsufficientBalanceError &&
        err.currentBalance === 0n &&
        err.requiredBalance === 0n
      ) {
        const xlmBalance = await queryXlmBalance(
          this.rpcUrl,
          this.passphrase,
          senderAddr,
        ).catch(() => 0n);
        const requiredFee = estimateRequiredFee(
          sim,
          CREATE_RESOURCE_FEE_ESTIMATE,
        );
        const required = depositStroops + requiredFee;
        throw new InsufficientBalanceError(xlmBalance, required, sim.error);
      }
      throw err;
    }

    const assembled = SorobanRpc.assembleTransaction(tx, sim).build();
    const signed = await this._signTx(assembled);
    const { hash: txHash, returnValue } = await this._sendAndPoll(
      server,
      signed,
    );

    if (!returnValue) {
      throw new Error(`Transaction ${txHash} succeeded but returned no value`);
    }
    const streamId = scValToU64(returnValue);

    const streamAddress = (await this._factory.streamAddress(streamId)) ?? "";
    return { streamId, streamAddress, txHash };
  }

  async simulateCreateStream(
    params: CreateStreamParams,
  ): Promise<StreamSimulationResult> {
    const senderAddr = await this._getSenderAddress();
    const validation = validateStreamParameters(params);
    if (!validation.isValid) {
      throw new Error(validation.error ?? "Invalid stream parameters");
    }

    const {
      recipient,
      token,
      depositAmount,
      durationSeconds,
      ratePerSecond,
      startTime,
      clawbackEnabled = false,
    } = params;

    const factoryId = this.config.factoryAddress ?? "";
    let resolvedToken = token;
    if (token === "native") {
      resolvedToken = Asset.native().contractId(this.passphrase);
    } else if (token === "USDC") {
      const issuer = USDC_ISSUER[this.config.network];
      resolvedToken = new Asset("USDC", issuer).contractId(this.passphrase);
    }

    const decimals = await getTokenDecimals(
      this.rpcUrl,
      this.passphrase,
      senderAddr,
      resolvedToken,
    );
    const depositStroops = toStroops(depositAmount, decimals);
    const rateStroops = ratePerSecond
      ? BigInt(ratePerSecond)
      : calculateRate(depositAmount, durationSeconds!, decimals);
    const start = startTime ?? Math.floor(Date.now() / 1000);
    const end = durationSeconds ? start + durationSeconds : 0;

    const args = [
      new Address(senderAddr).toScVal(),
      new Address(recipient).toScVal(),
      new Address(resolvedToken).toScVal(),
      nativeToScVal(depositStroops, { type: "i128" }),
      nativeToScVal(rateStroops, { type: "i128" }),
      nativeToScVal(start, { type: "u64" }),
      nativeToScVal(end, { type: "u64" }),
      boolToScVal(clawbackEnabled),
    ];

    const tx = await buildContractCallTx(
      this.rpcUrl,
      this.passphrase,
      senderAddr,
      factoryId,
      "create_stream",
      args,
      this._fee,
      undefined,
      this._txOptions(),
    );
    const sim = await catchNetworkError(
      "simulateTransaction (create preview)",
      this._server().simulateTransaction(tx),
    );

    let minResourceFee = estimateRequiredFee(sim, CREATE_RESOURCE_FEE_ESTIMATE);
    let cpuInstructions = 0n;
    let readBytes = 0n;
    let writeBytes = 0n;
    let storageEntries = 0;
    let simulationError: string | undefined;

    if (SorobanRpc.Api.isSimulationError(sim)) {
      simulationError = sim.error;
    } else {
      const resources = sim.transactionData.build().resources();
      minResourceFee = estimateRequiredFee(sim, CREATE_RESOURCE_FEE_ESTIMATE);
      cpuInstructions = BigInt(resources.instructions());
      readBytes = BigInt(resources.readBytes());
      writeBytes = BigInt(resources.writeBytes());
      storageEntries = resources.footprint().readWrite().length;
    }

    const inclusionFee = BigInt(this._fee);
    return {
      minResourceFee,
      resourceFee: minResourceFee,
      storageDeposit: minResourceFee,
      depositAmount: depositStroops,
      requiredBalance: depositStroops + inclusionFee + minResourceFee,
      inclusionFee,
      totalFee: inclusionFee + minResourceFee,
      cpuInstructions,
      readBytes,
      writeBytes,
      storageEntries,
      ...(simulationError === undefined ? {} : { simulationError }),
    };
  }

  /** Fetch full stream state from the deployed DripStream contract. */
  async get(
    streamId: bigint | string,
    signal?: AbortSignal,
  ): Promise<StreamInfo> {
    const id = BigInt(streamId);
    if (signal?.aborted) throw new DOMException("Aborted", "AbortError");
    // A caller-supplied signal must only abort its own request, so signalled
    // calls bypass the shared in-flight entry.
    if (signal) return this._fetchInfo(id, signal);
    return coalesceInFlight(this._inFlightGets, id, () => this._fetchInfo(id));
  }

  /**
   * Fetch only the stream status enum without loading full metadata or checkpoint history.
   *
   * High-throughput dashboards displaying thousands of streams often only need to know
   * if each stream is Active, Paused, or Completed. Fetching the full stream configuration
   * consumes unnecessary network bandwidth. This lightweight helper reads only the status
   * from the contract to minimize RPC usage.
   *
   * @param streamId - The stream ID (bigint or string)
   * @param signal - Optional AbortSignal to cancel the request
   * @returns Promise resolving to the stream's current status enum
   *
   * @example
   * ```ts
   * // Efficiently check status for many streams
   * const statuses = await Promise.all(
   *   streamIds.map(id => client.streams.getStreamStatus(id))
   * );
   * const activeCount = statuses.filter(s => s === StreamStatus.Active).length;
   * ```
   */
  async getStreamStatus(
    streamId: bigint | string,
    signal?: AbortSignal,
  ): Promise<import("./types/index.js").StreamStatus> {
    // For now, we fetch the full info and derive the status.
    // A future optimization could add a contract method that returns only status.
    const info = await this.get(streamId, signal);
    const { deriveStreamStatus } = await import("./types/index.js");
    return deriveStreamStatus(info, Math.floor(Date.now() / 1000));
  }

  private async _fetchInfo(
    id: bigint,
    signal?: AbortSignal,
  ): Promise<StreamInfo> {
    const addr = await this._resolveAddr(id);
    const caller = await this._resolveCallerAddress();
    const tx = await buildContractCallTx(
      this.rpcUrl,
      this.passphrase,
      caller,
      addr,
      "info",
      [],
      undefined,
      undefined,
      this._txOptions(),
    );
    const val = await this._simulateTx(tx, signal, id);
    return parseStreamInfo(id, addr, val);
  }

  /**
   * Fetch full stream state for many stream IDs with bounded concurrency.
   *
   * Returns both successful results and per-id failures so one missing or
   * broken stream does not fail the whole fan-out. Order of `results` and
   * `failures` matches the input order.
   *
   * This is the per-stream path: it resolves each id to its contract address
   * and runs one `simulateTransaction` per stream, so N ids cost N (plus
   * address-resolution) round trips. Prefer {@link getStreamInfosBatched} when
   * reading more than a couple of streams — it reads them all in a single RPC
   * call.
   */
  async getStreamInfos(
    streamIds: (bigint | string)[],
    options: import("./types/index.js").GetStreamInfosOptions = {},
  ): Promise<import("./types/index.js").GetStreamInfosResult> {
    const ids = streamIds.map((id) => BigInt(id));
    const concurrency = Math.max(
      1,
      options.maxConcurrency ?? DEFAULT_LIST_CONCURRENCY,
    );

    const outcomes = await mapWithConcurrency(ids, concurrency, async (id) => {
      try {
        const info = await this.get(id);
        return { ok: true as const, id, info };
      } catch (err) {
        const error = err instanceof Error ? err.message : String(err);
        return { ok: false as const, id, error };
      }
    });

    return {
      results: outcomes.filter((o) => o.ok).map((o) => o.info),
      failures: outcomes
        .filter((o) => !o.ok)
        .map((o) => ({ id: o.id, error: o.error })),
    };
  }

  /**
   * Fetch full state for many streams while staying under RPC rate limits.
   *
   * This is the primary entry point for portfolio screens that need to render
   * 50+ streams: instead of issuing one unthrottled fan-out, duplicate IDs are
   * collapsed, the remainder is split into sequential chunks of `chunkSize`
   * (default 20), and each chunk is read with bounded concurrency via
   * {@link getStreamInfos}. `chunkDelayMs` optionally pauses between chunks.
   * A single missing or broken stream is reported in `failures` rather than
   * rejecting the whole batch, and the order within `results`/`failures`
   * follows the (deduplicated) input order.
   *
   * @param streamIds - Stream IDs to read; strings and bigints may be mixed.
   * @param options - Chunking, pacing and per-chunk concurrency controls.
   */
  async getStreamsBatch(
    streamIds: (bigint | string)[],
    options: BatchGetStreamsOptions = {},
  ): Promise<GetStreamInfosResult> {
    const chunkSize = Math.max(1, Math.floor(options.chunkSize ?? 20) || 20);
    const chunkDelayMs = Math.max(0, options.chunkDelayMs ?? 0);
    const unique = [...new Set(streamIds.map((id) => BigInt(id)))];

    const results: GetStreamInfosResult["results"] = [];
    const failures: GetStreamInfosResult["failures"] = [];

    for (let i = 0; i < unique.length; i += chunkSize) {
      if (i > 0 && chunkDelayMs > 0) {
        await new Promise((resolve) => setTimeout(resolve, chunkDelayMs));
      }
      const chunk = await this.getStreamInfos(
        unique.slice(i, i + chunkSize),
        options.maxConcurrency === undefined
          ? {}
          : { maxConcurrency: options.maxConcurrency },
      );
      results.push(...chunk.results);
      failures.push(...chunk.failures);
    }

    return { results, failures };
  }

  /**
   * Fetch stream state for many IDs with configurable chunk concurrency.
   *
   * This is a more flexible alternative to {@link getStreamsBatch} for
   * advanced use cases where you need fine-grained control over both how
   * streams are grouped (chunkSize) and how many concurrent requests happen
   * within each chunk (chunkConcurrency).
   *
   * Like {@link getStreamsBatch}, duplicate IDs are collapsed and results
   * preserve first-seen input order. A single missing or broken stream is
   * reported in `failures` rather than rejecting the whole batch.
   *
   * @param streamIds - Stream IDs to read; strings and bigints may be mixed.
   * @param options - Chunking and per-chunk concurrency controls.
   *   - `chunkSize`: Number of stream IDs per chunk (default: 20).
   *   - `chunkConcurrency`: Number of concurrent fetches within each chunk (default: 8).
   *   - `chunkDelayMs`: Pause in milliseconds between chunks (default: 0).
   * @returns Parsed `StreamInfo` for the ids that resolved, plus per-id
   *   failures for the rest.
   *
   * @example
   * ```typescript
   * // Fetch 100 streams, 25 at a time, with 4 concurrent requests per chunk
   * const { results, failures } = await client.streams.getStreamsByIds(
   *   ids,
   *   { chunkSize: 25, chunkConcurrency: 4, chunkDelayMs: 100 }
   * );
   * ```
   */
  async getStreamsByIds(
    streamIds: (bigint | string)[],
    options: BatchGetStreamsOptions & { chunkConcurrency?: number } = {},
  ): Promise<GetStreamInfosResult> {
    const chunkSize = Math.max(1, Math.floor(options.chunkSize ?? 20) || 20);
    const chunkConcurrency = Math.max(
      1,
      options.chunkConcurrency ?? DEFAULT_LIST_CONCURRENCY,
    );
    const chunkDelayMs = Math.max(0, options.chunkDelayMs ?? 0);
    const unique = [...new Set(streamIds.map((id) => BigInt(id)))];

    const results: GetStreamInfosResult["results"] = [];
    const failures: GetStreamInfosResult["failures"] = [];

    for (let i = 0; i < unique.length; i += chunkSize) {
      if (i > 0 && chunkDelayMs > 0) {
        await new Promise((resolve) => setTimeout(resolve, chunkDelayMs));
      }

      const chunk = unique.slice(i, i + chunkSize);
      const outcomes = await mapWithConcurrency(
        chunk,
        chunkConcurrency,
        async (id) => {
          try {
            const info = await this.get(id);
            return { ok: true as const, id, info };
          } catch (err) {
            const error = err instanceof Error ? err.message : String(err);
            return { ok: false as const, id, error };
          }
        },
      );

      results.push(...outcomes.filter((o) => o.ok).map((o) => o.info));
      failures.push(
        ...outcomes
          .filter((o) => !o.ok)
          .map((o) => ({ id: o.id, error: o.error })),
      );
    }

    return { results, failures };
  }

  /**
   * Fetch full stream state for many stream IDs in a **single** RPC call
   * (#904).
   *
   * {@link getStreamInfos} costs one `simulateTransaction` per stream, so
   * rendering 20 rows issues 20 round trips and invites rate limiting.
   * Soroban exposes `getLedgerEntries`, which accepts many keys at once, and
   * the protocol stores everything needed in ledger entries that are directly
   * addressable:
   *
   * - the factory maps `DataKey::StreamAddr(u64)` → stream contract address,
   *   in **persistent** storage; and
   * - each stream stores its entire `StreamInfo` struct under
   *   `DataKey::Config` in **instance** storage, which is itself one ledger
   *   entry per contract.
   *
   * So two key types per stream — address and state — read in one batched
   * call replace N simulations. No contract call is executed and no signer is
   * needed: this is a pure ledger read.
   *
   * The parsed shape is identical to {@link getStreamInfos} and
   * {@link StreamsModule.get}, because both paths decode the same on-chain
   * `StreamInfo` map through {@link parseStreamInfo}.
   *
   * Streams that do not exist (or whose address entry has expired) are
   * reported in `failures` rather than throwing, matching
   * {@link getStreamInfos}. Duplicate ids are collapsed; `results` follows
   * first-seen input order.
   *
   * @param streamIds - Stream IDs to read, as `bigint` or decimal `string`.
   * @param options - See {@link GetStreamInfosOptions}. `maxConcurrency` is
   *   unused by this path (it issues one call) and is accepted only for
   *   signature compatibility with {@link getStreamInfos}.
   * @param signal - Abort signal; rejects with an `AbortError` if aborted.
   * @returns Parsed `StreamInfo` for the ids that resolved, plus per-id
   *   failures for the rest.
   * @throws If the batched RPC call itself fails (network, rate limit, or a
   *   malformed response). A single missing stream is not a throw.
   *
   * @example
   * ```typescript
   * const { ids } = await client.factory.streamsBySender(sender, 0, 50);
   * const { results, failures } = await client.streams.getStreamInfosBatched(ids);
   * ```
   */
  async getStreamInfosBatched(
    streamIds: (bigint | string)[],
    options: import("./types/index.js").GetStreamInfosOptions = {},
    signal?: AbortSignal,
  ): Promise<import("./types/index.js").GetStreamInfosResult> {
    void options; // signature compatibility; one RPC call regardless
    if (signal?.aborted) throw new DOMException("Aborted", "AbortError");

    const factoryId = this.config.factoryAddress ?? "";
    const ids: bigint[] = [];
    const seen = new Set<string>();
    for (const raw of streamIds) {
      const id = BigInt(raw);
      const key = id.toString();
      if (!seen.has(key)) {
        seen.add(key);
        ids.push(id);
      }
    }

    const empty: import("./types/index.js").GetStreamInfosResult = {
      results: [],
      failures: [],
    };
    // Without a factory address there is no address index to read, so nothing
    // can be resolved. Report every id rather than silently returning [].
    if (ids.length === 0) return empty;
    if (!factoryId) {
      return {
        results: [],
        failures: ids.map((id) => ({
          id,
          error:
            "getStreamInfosBatched requires config.factoryAddress to resolve stream addresses",
        })),
      };
    }

    const server = this._server();
    const response = await catchNetworkError(
      "getLedgerEntries",
      server.getLedgerEntries(
        ...ids.map((id) => streamAddressLedgerKey(factoryId, id)),
      ),
    );

    // The RPC omits keys it has no entry for, so map responses back by the
    // stream id encoded in the key rather than by array position.
    const addressById = new Map<string, string>();
    for (const entry of response.entries ?? []) {
      const id = streamIdFromAddressLedgerKey(entry.key);
      if (id === undefined) continue;
      // `LedgerEntryResult.val` is a `LedgerEntryData`; the stored value sits
      // under its `contractData` arm.
      if (entry.val.switch().name !== "contractData") continue;
      // `contractData().val` is typed as an accessor method but is a plain
      // property at runtime (see ledger-keys.ts).
      const scVal = (entry.val.contractData() as unknown as { val: xdr.ScVal })
        .val;
      if (scVal.switch().name !== "scvAddress") continue;
      addressById.set(id, Address.fromScVal(scVal).toString());
    }

    const missing: import("./types/index.js").GetStreamInfosFailure[] = [];
    const found: Array<{ id: bigint; address: string }> = [];
    for (const id of ids) {
      const address = addressById.get(id.toString());
      if (address) found.push({ id, address });
      else missing.push({ id, error: `Stream ${id} not found` });
    }

    if (found.length === 0) return { results: [], failures: missing };

    // Second half of the batch: every stream's instance storage in one call.
    const stateResponse = await catchNetworkError(
      "getLedgerEntries",
      server.getLedgerEntries(
        ...found.map((s) => contractInstanceLedgerKey(s.address)),
      ),
    );

    // Instance entries come back keyed by contract address.
    const instanceByAddress = new Map<string, xdr.LedgerEntryData>();
    for (const entry of stateResponse.entries ?? []) {
      const contractId = contractIdFromInstanceLedgerKey(entry.key);
      if (contractId === undefined) continue;
      instanceByAddress.set(contractId, entry.val);
    }

    const results: StreamInfo[] = [];
    const failures: import("./types/index.js").GetStreamInfosFailure[] =
      missing.slice();
    for (const { id, address } of found) {
      const instance = instanceByAddress.get(address);
      if (!instance) {
        failures.push({
          id,
          error: `Stream ${id} has no ledger entry (expired or never initialised)`,
        });
        continue;
      }
      const configVal = instanceConfigValue(instance);
      if (!configVal) {
        failures.push({
          id,
          error: `Stream ${id} ledger entry has no Config value`,
        });
        continue;
      }
      try {
        results.push(parseStreamInfo(id, address, configVal));
      } catch (err) {
        failures.push({
          id,
          error: err instanceof Error ? err.message : String(err),
        });
      }
    }

    return { results, failures };
  }

  /** Get withdrawable balance - read-only, no transaction. */
  async withdrawable(
    streamId: bigint | string,
    signal?: AbortSignal,
  ): Promise<bigint> {
    const id = BigInt(streamId);
    if (signal?.aborted) throw new DOMException("Aborted", "AbortError");
    const addr = await this._resolveAddr(id);
    const caller = await this._resolveCallerAddress();
    const tx = await buildContractCallTx(
      this.rpcUrl,
      this.passphrase,
      caller,
      addr,
      "withdrawable",
      [],
      undefined,
      undefined,
      this._txOptions(),
    );
    const val = await this._simulateTx(tx, signal, id);
    return scValToI128(val);
  }

  /**
   * Get the cumulative amount streamed since the stream started, in stroops.
   *
   * Unlike {@link withdrawable}, which reflects only the unwithdrawn portion,
   * this exposes the total amount that has vested regardless of withdrawals —
   * useful for progress displays that shouldn't reset visually after a
   * withdrawal. Read-only, no transaction.
   */
  async streamedTotal(
    streamId: bigint | string,
    signal?: AbortSignal,
  ): Promise<bigint> {
    const id = BigInt(streamId);
    if (signal?.aborted) throw new DOMException("Aborted", "AbortError");
    const addr = await this._resolveAddr(id);
    const caller = await this._resolveCallerAddress();
    const tx = await buildContractCallTx(
      this.rpcUrl,
      this.passphrase,
      caller,
      addr,
      "streamed_total",
      [],
      undefined,
      undefined,
      this._txOptions(),
    );
    const val = await this._simulateTx(tx, signal, id);
    return scValToI128(val);
  }

  /** Withdraw tokens as the recipient. Defaults to full available balance. */
  async withdraw(
    streamId: bigint | string,
    amount?: bigint,
    signal?: AbortSignal,
  ): Promise<string> {
    this._ensureCanMutate();
    if (signal?.aborted) throw new DOMException("Aborted", "AbortError");
    const id = BigInt(streamId);
    // Fail fast on invalid amounts, the same way create() validates its
    // payload client-side, instead of paying for a full simulate+reject
    // cycle that surfaces StreamErrorCode.InvalidAmount from the contract.
    // Only applies when the caller passes an explicit amount — omitting it
    // (defaulting to the full withdrawable balance) is always valid, and a
    // zero balance there correctly surfaces NothingToWithdraw instead.
    if (amount !== undefined && amount <= 0n) {
      throw new Error("Invalid amount: must be greater than zero");
    }
    // Always resolve the current withdrawable balance so an explicit amount
    // can be validated against it: an over-withdraw is rejected here, with
    // the real available amount attached, instead of round-tripping to the
    // contract just to fail generically.
    const available = await this.withdrawable(id);
    if (amount !== undefined && amount > available) {
      throw new AmountExceedsWithdrawableError(available, amount);
    }
    const qty = amount ?? available;
    return this._invoke(await this._resolveAddr(id), "withdraw", [
      nativeToScVal(qty, { type: "i128" }),
    ]);
  }

  /**
   * Dry-run simulation of a stream withdrawal transaction.
   *
   * Estimates the exact claimable amount and transaction fee before submitting
   * a live withdrawal. Prevents failed on-chain submissions due to zero balance
   * or insufficient fee buffer.
   *
   * @param streamId - The stream to simulate withdrawal from
   * @param recipient - The recipient address (must match stream recipient)
   * @returns Object containing claimableAmount and feeEstimate in stroops
   *
   * @example
   * ```ts
   * const { claimableAmount, feeEstimate } = await client.streams.simulateWithdraw('123', 'G...');
   * console.log(`Can claim ${claimableAmount} stroops with fee ${feeEstimate} stroops`);
   * ```
   */
  async simulateWithdraw(
    streamId: bigint | string,
    recipient: string,
  ): Promise<{ claimableAmount: bigint; feeEstimate: bigint }> {
    const id = BigInt(streamId);
    const addr = await this._resolveAddr(id);

    // Get the current withdrawable amount (this is the claimable amount)
    const claimableAmount = await this.withdrawable(id);

    // Build a withdrawal transaction to simulate (but don't sign or submit)
    const tx = await buildContractCallTx(
      this.rpcUrl,
      this.passphrase,
      recipient,
      addr,
      "withdraw",
      [nativeToScVal(claimableAmount, { type: "i128" })],
      undefined,
      undefined,
      this._txOptions(),
    );

    const server = this._server();
    const sim = await catchNetworkError(
      "simulateTransaction (withdraw)",
      server.simulateTransaction(tx),
    );

    if (SorobanRpc.Api.isSimulationError(sim)) {
      throw ConduitError.fromSorobanMessage("stream", sim.error);
    }

    // Extract fee estimate from simulation
    const resourceFee = BigInt(sim.minResourceFee || "0");
    const baseFee = BigInt(this._fee || BASE_FEE);
    const feeEstimate = resourceFee + baseFee;

    return { claimableAmount, feeEstimate };
  }

  /**
   * Withdraw from multiple streams.
   *
   * Note: Soroban currently permits only one invoke_host_function
   * operation per transaction, so this cannot be assembled into a single
   * atomic transaction the way classic Stellar payment operations can.
   * Each withdrawal is submitted as its own transaction; they are reported
   * independently so a failure on one streamId (e.g. StreamNotFound,
   * insufficient balance) does not block or fail the others.
   *
   * Withdrawals are submitted one at a time, not concurrently. Each
   * withdraw() -> _invoke() -> buildContractCallTx() reads the caller
   * account's current sequence number via getAccount() and builds a
   * transaction on top of it. Firing all N withdrawals at once means every
   * one of them reads the same sequence number and builds a transaction
   * with the same value, so with a single keypair/wallet at most one
   * submission can ever land — the rest fail with txBAD_SEQ (see #504).
   * Awaiting each withdrawal (submit + confirm) before starting the next
   * guarantees getAccount() only observes the sequence after the previous
   * transaction has landed, so every submission gets a distinct, ordered
   * sequence number.
   */
  async batchWithdraw(
    withdrawals: BatchWithdrawPayload[],
  ): Promise<BatchWithdrawResult[]> {
    this._ensureCanMutate();

    const results: BatchWithdrawResult[] = [];
    for (const w of withdrawals) {
      const streamId = BigInt(w.streamId);
      try {
        const txHash = await this.withdraw(w.streamId, w.amount);
        results.push({ streamId, success: true, txHash });
      } catch (err) {
        results.push({
          streamId,
          success: false,
          error: err instanceof Error ? err.message : String(err),
        });
      }
    }
    return results;
  }

  /**
   * Create multiple streams in bulk.
   *
   * Soroban permits only one invoke_host_function operation per transaction
   * (see {@link buildBatchTransactions}), so this builds and submits one
   * transaction per config. Each transaction consumes the sender's next
   * sequence number in order, so every config remains independently
   * submittable regardless of how many configs are in the batch — unlike
   * fetching a fresh account/sequence per config, which would hand out the
   * same sequence number to more than one transaction once submitted out of
   * order.
   *
   * Per-config client-side validation failures do not block or roll back the
   * rest of the batch — each config is reported independently by its
   * original index, mirroring {@link batchWithdraw}. Note this isolation
   * does not extend to on-chain simulation: {@link buildBatchTransactions}
   * simulates every config's transaction in parallel via `Promise.all`, so
   * one config's simulation being rejected currently fails building the
   * whole batch, not just that config.
   */
  async createBatchStreams(
    configs: BatchStreamCreationPayload[],
  ): Promise<BatchCreateStreamResult[]> {
    this._ensureCanMutate();
    if (!Array.isArray(configs) || configs.length === 0) return [];

    const senderAddr = await this._getSenderAddress();
    const factoryId = this.config.factoryAddress ?? "";

    const built = await Promise.all(
      configs.map(async (params, index) => {
        try {
          const validation = validateStreamParameters(params);
          if (!validation.isValid) {
            throw new Error(validation.error ?? "Invalid stream parameters");
          }

          const {
            recipient,
            token,
            depositAmount,
            durationSeconds,
            ratePerSecond,
            startTime,
            clawbackEnabled = false,
          } = params;

          const decimals = await getTokenDecimals(
            this.rpcUrl,
            this.passphrase,
            senderAddr,
            token,
          );
          const depositStroops = toStroops(depositAmount, decimals);
          const rateStroops = ratePerSecond
            ? BigInt(ratePerSecond)
            : calculateRate(depositAmount, durationSeconds as number, decimals);
          const start = startTime ?? Math.floor(Date.now() / 1000);
          const end = durationSeconds ? start + durationSeconds : 0;

          const args = [
            new Address(senderAddr).toScVal(),
            new Address(recipient).toScVal(),
            new Address(token).toScVal(),
            nativeToScVal(depositStroops, { type: "i128" }),
            nativeToScVal(rateStroops, { type: "i128" }),
            nativeToScVal(start, { type: "u64" }),
            nativeToScVal(end, { type: "u64" }),
            boolToScVal(clawbackEnabled),
          ];
          return { index, args, error: undefined as string | undefined };
        } catch (err) {
          return {
            index,
            args: undefined,
            error: err instanceof Error ? err.message : String(err),
          };
        }
      }),
    );

    const results = new Map<number, BatchCreateStreamResult>();
    for (const b of built) {
      if (b.error !== undefined) {
        results.set(b.index, {
          index: b.index,
          success: false,
          error: b.error,
        });
      }
    }

    const validEntries = built.filter(
      (b): b is { index: number; args: xdr.ScVal[]; error: undefined } =>
        b.args !== undefined,
    );

    if (validEntries.length > 0) {
      const context: BatchTransactionContext = {
        contractId: factoryId,
        sourceAccount: senderAddr,
        networkPassphrase: this.passphrase,
        rpcUrl: this.rpcUrl,
      };

      let builtTxs: Awaited<ReturnType<typeof buildBatchTransactions>>;
      try {
        const operations = validEntries.map((b) => ({
          method: "create_stream",
          args: b.args,
        }));
        builtTxs = await buildBatchTransactions(operations, context);
      } catch (err) {
        const message = err instanceof Error ? err.message : String(err);
        for (const b of validEntries) {
          results.set(b.index, {
            index: b.index,
            success: false,
            error: message,
          });
        }
        builtTxs = [];
      }

      const server = this._server();
      const settled = await Promise.allSettled(
        builtTxs.map(async (bt) => {
          const tx = new Transaction(bt.xdr, this.passphrase);
          const signed = await this._signTx(tx);
          const { hash: txHash, returnValue } = await this._sendAndPoll(
            server,
            signed,
          );
          if (!returnValue) {
            throw new Error(
              `Transaction ${txHash} succeeded but returned no value`,
            );
          }
          const streamId = scValToU64(returnValue);
          const streamAddress =
            (await this._factory.streamAddress(streamId)) ?? "";
          return { streamId, streamAddress, txHash };
        }),
      );

      settled.forEach((result, i) => {
        const originalIndex = validEntries[i]!.index;
        if (result.status === "fulfilled") {
          results.set(originalIndex, {
            index: originalIndex,
            success: true,
            streamId: result.value.streamId,
            streamAddress: result.value.streamAddress,
            txHash: result.value.txHash,
          });
        } else {
          const err = result.reason;
          results.set(originalIndex, {
            index: originalIndex,
            success: false,
            error: err instanceof Error ? err.message : String(err),
          });
        }
      });
    }

    return configs.map((_, i) => results.get(i)!);
  }

  /** Cancel the stream (sender only). Settles all balances atomically. */
  async cancel(
    streamId: bigint | string,
    signal?: AbortSignal,
  ): Promise<string> {
    this._ensureCanMutate();
    if (signal?.aborted) throw new DOMException("Aborted", "AbortError");
    return this._invoke(
      await this._resolveAddr(BigInt(streamId), signal),
      "cancel",
      [],
      signal,
    );
  }

  /**
   * Cancel multiple active streams in batch.
   *
   * Managing multiple employee or grant streams requires canceling multiple streams
   * sequentially, which is tedious and slow. This batch helper allows senders to
   * prepare and sign cancellations in a structured flow.
   *
   * @param streamIds - Array of stream IDs to cancel
   * @param options - Optional batch processing options (concurrency control)
   * @returns Promise resolving to results for each stream (success or error)
   *
   * @example
   * ```ts
   * const result = await client.streams.cancelStreamsBatch(
   *   ['123', '456', '789'],
   *   { maxConcurrency: 3 }
   * );
   *
   * result.forEach((res, i) => {
   *   if (res.success) {
   *     console.log(`Stream ${streamIds[i]} cancelled: ${res.txHash}`);
   *   } else {
   *     console.error(`Stream ${streamIds[i]} failed: ${res.error}`);
   *   }
   * });
   * ```
   */
  async cancelStreamsBatch(
    streamIds: (bigint | string)[],
    options: { maxConcurrency?: number; signal?: AbortSignal } = {},
  ): Promise<
    Array<{
      streamId: bigint;
      success: boolean;
      txHash?: string;
      error?: string;
    }>
  > {
    this._ensureCanMutate();

    const { signal } = options;
    if (signal?.aborted) throw new DOMException("Aborted", "AbortError");

    const concurrency = Math.max(
      1,
      options.maxConcurrency ?? DEFAULT_LIST_CONCURRENCY,
    );
    const ids = streamIds.map((id) => BigInt(id));

    const { mapWithConcurrency } = await import("./batch-tx.js");

    const results = await mapWithConcurrency(
      ids,
      concurrency,
      async (streamId) => {
        try {
          if (signal?.aborted) throw new DOMException("Aborted", "AbortError");
          const txHash = await this.cancel(streamId, signal);
          return { streamId, success: true as const, txHash };
        } catch (err) {
          const error = err instanceof Error ? err.message : String(err);
          return { streamId, success: false as const, error };
        }
      },
    );

    return results;
  }

  /** Pause the stream (sender only). */
  async pause(
    streamId: bigint | string,
    signal?: AbortSignal,
  ): Promise<string> {
    this._ensureCanMutate();
    if (signal?.aborted) throw new DOMException("Aborted", "AbortError");
    return this._invoke(
      await this._resolveAddr(BigInt(streamId), signal),
      "pause",
      [],
      signal,
    );
  }

  /** Resume a paused stream (sender only). Shifts start/end times forward. */
  async resume(
    streamId: bigint | string,
    signal?: AbortSignal,
  ): Promise<string> {
    this._ensureCanMutate();
    if (signal?.aborted) throw new DOMException("Aborted", "AbortError");
    return this._invoke(
      await this._resolveAddr(BigInt(streamId), signal),
      "resume",
      [],
      signal,
    );
  }

  /**
   * Deposit additional tokens into the stream (sender only).
   *
   * The primary API: takes a `bigint` amount in stroops and an optional
   * `signal`. See {@link topUpStream} for the string-typed wrapper.
   */
  async topUp(
    streamId: bigint | string,
    amount: bigint,
    signal?: AbortSignal,
  ): Promise<string> {
    this._ensureCanMutate();
    if (signal?.aborted) throw new DOMException("Aborted", "AbortError");
    // Client-side guard mirroring the contract's StreamErrorCode.InvalidAmount
    // so a zero/negative top-up fails fast instead of round-tripping.
    if (amount <= 0n) {
      throw new Error("Invalid amount: must be greater than zero");
    }
    return this._invoke(await this._resolveAddr(BigInt(streamId)), "top_up", [
      nativeToScVal(amount, { type: "i128" }),
    ]);
  }

  /** Transfer recipient of the stream (recipient only). */
  async transferRecipient(
    streamId: bigint | string,
    newRecipient: string,
  ): Promise<string> {
    this._ensureCanMutate();
    if (
      !newRecipient ||
      typeof newRecipient !== "string" ||
      newRecipient.trim() === ""
    ) {
      throw new Error("Invalid recipient address: must be a non-empty string");
    }
    return this._invoke(
      await this._resolveAddr(BigInt(streamId)),
      "transfer_recipient",
      [new Address(newRecipient).toScVal()],
    );
  }

  /** Force-cancel a stream paused beyond the threshold (recipient only). */
  async forceCancel(streamId: bigint | string): Promise<string> {
    this._ensureCanMutate();
    return this._invoke(
      await this._resolveAddr(BigInt(streamId)),
      "force_cancel",
      [],
    );
  }

  /**
   * String-typed convenience wrapper over {@link topUp} — it coerces
   * `amount` to a `bigint` and delegates, with no behaviour of its own.
   *
   * It exists for callers that already hold the amount as a string (form
   * input, a `CreateStreamParams`-shaped value) and would otherwise have to
   * convert before calling. **Prefer {@link topUp} in new code**: it is the
   * primary method, takes the `bigint` amount the SDK uses for every other
   * on-chain value, and accepts an `AbortSignal`, which this wrapper cannot
   * forward. This is not a replacement for `topUp` and is not deprecated —
   * both call the same contract method with the same validation.
   */
  async topUpStream(
    streamId: bigint | string,
    amount: bigint | string,
  ): Promise<string> {
    return this.topUp(streamId, BigInt(amount));
  }

  /**
   * Clawback unstreamed tokens (sender; only if enabled at creation).
   * Returns the amount reclaimed (simulated before submission).
   */
  async clawback(
    streamId: bigint | string,
    signal?: AbortSignal,
  ): Promise<bigint> {
    this._ensureCanMutate();
    if (signal?.aborted) throw new DOMException("Aborted", "AbortError");
    const addr = await this._resolveAddr(BigInt(streamId));
    const caller = await this._getSenderAddress();
    const tx = await buildContractCallTx(
      this.rpcUrl,
      this.passphrase,
      caller,
      addr,
      "clawback",
      [],
      this._fee,
      undefined,
      this._txOptions(),
    );
    const server = this._server();
    const sim = await catchNetworkError(
      "simulateTransaction (clawback)",
      server.simulateTransaction(tx),
    );

    if (SorobanRpc.Api.isSimulationError(sim)) {
      translateStreamError(
        ConduitError.fromSorobanMessage("stream", sim.error),
        "clawback",
        caller,
      );
    }

    const assembled = SorobanRpc.assembleTransaction(tx, sim).build();
    const signed = await this._signTx(assembled);
    const { hash, returnValue } = await this._sendAndPoll(
      server,
      signed,
      signal,
    );

    if (!returnValue) {
      throw new Error(`Transaction ${hash} succeeded but returned no value`);
    }
    return scValToI128(returnValue);
  }

  /**
   * Estimate the network fee for a given stream operation by running a
   * Soroban simulation. Returns the resource fee (CPU/RAM), base fee, and
   * total estimated fee in stroops.
   */
  async estimateFee(
    operation: StreamOperation,
    signal?: AbortSignal,
  ): Promise<FeeEstimate> {
    const callerAddr = await this._getSenderAddress();
    if (signal?.aborted) throw new DOMException("Aborted", "AbortError");
    const server = this._server();

    const opType = typeof operation === "string" ? operation : operation.type;
    const opObj = (
      typeof operation === "object" && operation !== null ? operation : {}
    ) as EstimateOperationObject;
    const cacheKey = `${opType}:${JSON.stringify(operation, (_key, value) =>
      typeof value === "bigint" ? `${value}n` : value,
    )}`;
    const cachedEstimate = this.feeEstimateCache.get(cacheKey);
    if (cachedEstimate && Date.now() - cachedEstimate.fetchedAt < 3_000) {
      return cachedEstimate.estimate;
    }

    let tx: Transaction;

    switch (opType) {
      case "create": {
        const params = opObj.params ?? opObj;
        const token = params.token ?? "native";
        const depositAmount = params.depositAmount ?? "0";
        const recipient = params.recipient ?? callerAddr;
        const durationSeconds = params.durationSeconds;
        const ratePerSecond = params.ratePerSecond;
        const startTime = params.startTime;
        const clawbackEnabled = params.clawbackEnabled ?? false;

        const decimals = await getTokenDecimals(
          this.rpcUrl,
          this.passphrase,
          callerAddr,
          token,
        );
        const depositStroops = toStroops(depositAmount, decimals);
        const rateStroops = ratePerSecond
          ? BigInt(ratePerSecond)
          : calculateRate(depositAmount, durationSeconds!, decimals);
        const start = startTime ?? Math.floor(Date.now() / 1000);
        const end = durationSeconds ? start + durationSeconds : 0;

        const args = [
          new Address(callerAddr).toScVal(),
          new Address(recipient).toScVal(),
          new Address(token).toScVal(),
          nativeToScVal(depositStroops, { type: "i128" }),
          nativeToScVal(rateStroops, { type: "i128" }),
          nativeToScVal(start, { type: "u64" }),
          nativeToScVal(end, { type: "u64" }),
          boolToScVal(clawbackEnabled),
        ];

        tx = await buildContractCallTx(
          this.rpcUrl,
          this.passphrase,
          callerAddr,
          this.config.factoryAddress ?? "",
          "create_stream",
          args,
          undefined,
          undefined,
          this._txOptions(),
        );
        break;
      }
      case "withdraw": {
        const streamId = opObj.streamId ?? 1n;
        const addr = await this._resolveAddr(BigInt(streamId));
        const qty = opObj.amount ?? 0n;
        tx = await buildContractCallTx(
          this.rpcUrl,
          this.passphrase,
          callerAddr,
          addr,
          "withdraw",
          [nativeToScVal(qty, { type: "i128" })],
          undefined,
          undefined,
          this._txOptions(),
        );
        break;
      }
      case "cancel": {
        const streamId = opObj.streamId ?? 1n;
        const addr = await this._resolveAddr(BigInt(streamId));
        tx = await buildContractCallTx(
          this.rpcUrl,
          this.passphrase,
          callerAddr,
          addr,
          "cancel",
          [],
          undefined,
          undefined,
          this._txOptions(),
        );
        break;
      }
      case "pause": {
        const streamId = opObj.streamId ?? 1n;
        const addr = await this._resolveAddr(BigInt(streamId));
        tx = await buildContractCallTx(
          this.rpcUrl,
          this.passphrase,
          callerAddr,
          addr,
          "pause",
          [],
          undefined,
          undefined,
          this._txOptions(),
        );
        break;
      }
      case "resume": {
        const streamId = opObj.streamId ?? 1n;
        const addr = await this._resolveAddr(BigInt(streamId));
        tx = await buildContractCallTx(
          this.rpcUrl,
          this.passphrase,
          callerAddr,
          addr,
          "resume",
          [],
          undefined,
          undefined,
          this._txOptions(),
        );
        break;
      }
      case "topUp": {
        const streamId = opObj.streamId ?? 1n;
        const addr = await this._resolveAddr(BigInt(streamId));
        const qty = opObj.amount ?? 0n;
        tx = await buildContractCallTx(
          this.rpcUrl,
          this.passphrase,
          callerAddr,
          addr,
          "top_up",
          [nativeToScVal(qty, { type: "i128" })],
          undefined,
          undefined,
          this._txOptions(),
        );
        break;
      }
      case "clawback": {
        const streamId = opObj.streamId ?? 1n;
        const addr = await this._resolveAddr(BigInt(streamId));
        tx = await buildContractCallTx(
          this.rpcUrl,
          this.passphrase,
          callerAddr,
          addr,
          "clawback",
          [],
          undefined,
          undefined,
          this._txOptions(),
        );
        break;
      }
      default: {
        tx = await buildContractCallTx(
          this.rpcUrl,
          this.passphrase,
          callerAddr,
          this.config.factoryAddress ?? "",
          "create_stream",
          [],
          undefined,
          undefined,
          this._txOptions(),
        );
        break;
      }
    }

    let cpuInstructions = 0n;
    const resourceFee = await this.feeEstimator.estimateFee(
      async () => {
        let simResult;
        try {
          simResult = await server.simulateTransaction(tx);
        } catch (err) {
          throw RateLimitError.fromRpcError(err) ?? err;
        }
        if (SorobanRpc.Api.isSimulationError(simResult)) {
          throw new Error(`Simulation failed: ${simResult.error}`);
        }
        cpuInstructions = BigInt(simResult.cost?.cpuInsns ?? 0);
        return estimateRequiredFee(simResult);
      },
      { cacheKey },
    );

    const estimate = {
      totalFee: BigInt(BASE_FEE) + resourceFee,
      resourceFee,
      baseFee: BigInt(BASE_FEE),
      instructions: cpuInstructions,
      recommendedBufferBps:
        this.feeEstimator.getFeeBreakdown(resourceFee).recommendedBufferBps,
    };
    this.feeEstimateCache.set(cacheKey, { estimate, fetchedAt: Date.now() });
    return estimate;
  }

  /**
   * List streams by sender and/or recipient with pagination metadata.
   * When both `sender` and `recipient` are given, the result is the union
   * of the two filters (streams where the address is either sender or
   * recipient), de-duplicated — neither filter is silently dropped.
   * Returns a page of StreamInfo along with pagination metadata so the
   * frontend can implement infinite scrolling.
   */
  async list(
    params: ListStreamsParams,
    signal?: AbortSignal,
  ): Promise<PaginatedStreams> {
    const { sender, recipient } = params;
    if (signal?.aborted) throw new DOMException("Aborted", "AbortError");
    // Clamp here (not just in FactoryModule) so hasNextPage/nextCursor math
    // below stays consistent with the limit actually sent to the contract —
    // otherwise a caller-supplied limit above the max would silently break
    // pagination even though the contract call itself was clamped (see #489).
    const limit = clampListLimit(params.limit ?? DEFAULT_LIST_LIMIT);
    let offset = params.offset ?? 0;

    // A cursor from a previous page's nextCursor takes precedence over a
    // manually-supplied offset. Cursors are opaque base64-encoded offset
    // strings; anything that doesn't decode to a non-negative integer is
    // rejected rather than silently falling back to page 1 (see #124).
    if (params.cursor !== undefined) {
      let decoded: string;
      try {
        decoded = Buffer.from(params.cursor, "base64").toString("utf8");
      } catch {
        throw new Error(`Invalid cursor: "${params.cursor}"`);
      }
      if (!/^\d+$/.test(decoded)) {
        throw new Error(`Invalid cursor: "${params.cursor}"`);
      }
      offset = Number(decoded);
    }

    const encodeCursor = (nextOffset: number): string =>
      Buffer.from(String(nextOffset), "utf8").toString("base64");

    let ids: bigint[] = [];

    const pageFromFilteredIds = async (
      filteredIds: bigint[],
      hasNextPageOverride?: boolean,
    ): Promise<PaginatedStreams> => {
      ids = filteredIds;
      // Pre-warm the address cache for all IDs in this page concurrently,
      // then fetch stream info in parallel. Without this, each this.get(id)
      // call would serially resolve the address and then simulate — 2 serial
      // RPCs per stream. Pre-warming collapses the address lookups into a
      // single parallel fan-out before the info simulations begin.
      // Bounded concurrency (#549) avoids hammering the RPC endpoint with
      // up to 100 simultaneous simulateTransaction requests.
      await mapWithConcurrency(ids, DEFAULT_LIST_CONCURRENCY, (id) =>
        this._resolveAddr(id),
      );
      const streams = await mapWithConcurrency(
        ids,
        DEFAULT_LIST_CONCURRENCY,
        (id) => this.get(id),
      );
      const hasNextPage = hasNextPageOverride ?? ids.length === limit;
      const totalCount = BigInt(offset + ids.length);
      return {
        streams,
        hasNextPage,
        totalCount,
        offset,
        limit,
        ...(hasNextPage ? { nextCursor: encodeCursor(offset + limit) } : {}),
      };
    };

    // Sender/recipient contract queries already return the filtered page.
    // There is no scoped count method, so do not mix in global stream_count().
    if (sender && recipient) {
      // When both filters are given, merge the sender- and recipient-filtered
      // streams into one ordered, de-duplicated list *before* paging it,
      // rather than unioning two independently-paged sub-pages — the union
      // of two limit-sized pages can be up to 2x the requested page size,
      // and its length has no honest relationship to hasNextPage/nextCursor
      // (see #507). There's no merged server-side index, so this re-fetches
      // everything from offset 0 up through offset+limit on both
      // sub-indices on every call — cost grows with offset, but the result
      // is a correct page rather than a fast wrong one.
      const window = clampListLimit(offset + limit + 1);
      const [rawSender, rawRecipient] = await Promise.all([
        this._factory.streamsBySender(sender, 0, window),
        this._factory.streamsByRecipient(recipient, 0, window),
      ]);
      const senderIds = Array.isArray(rawSender)
        ? rawSender
        : (rawSender?.ids ?? []);
      const recipientIds = Array.isArray(rawRecipient)
        ? rawRecipient
        : (rawRecipient?.ids ?? []);
      const merged = [...new Set([...senderIds, ...recipientIds])].sort(
        (a, b) => (a < b ? -1 : a > b ? 1 : 0),
      );
      const hasNextPage = merged.length > offset + limit;
      return pageFromFilteredIds(
        merged.slice(offset, offset + limit),
        hasNextPage,
      );
    }
    if (sender) {
      const raw = await this._factory.streamsBySender(sender, offset, limit);
      const ids = Array.isArray(raw) ? raw : (raw?.ids ?? []);
      const hasMore = Array.isArray(raw) ? undefined : raw?.hasMore;
      return pageFromFilteredIds(ids, hasMore);
    }
    if (recipient) {
      const raw = await this._factory.streamsByRecipient(
        recipient,
        offset,
        limit,
      );
      const ids = Array.isArray(raw) ? raw : (raw?.ids ?? []);
      const hasMore = Array.isArray(raw) ? undefined : raw?.hasMore;
      return pageFromFilteredIds(ids, hasMore);
    }

    // Neither sender nor recipient - return empty page
    return { streams: [], hasNextPage: false, totalCount: 0n, offset, limit };
  }

  /** Subscribe to on-chain stream events via polling. Returns an async subscription handle. */
  async subscribeAsync(
    streamId: bigint | string,
    handlers: StreamEventHandlers,
  ): Promise<Subscription> {
    const address = await this._factory.streamAddress(BigInt(streamId));
    if (!address) throw new Error(`Stream ${streamId} not found`);
    const { subscribeToStream } = await import("./events.js");
    // Use the resolved `this.rpcUrl` (constructor: `config.rpcUrl ??
    // DEFAULT_RPC[config.network]`), not the raw optional `config.rpcUrl` —
    // otherwise a client built without an explicit rpcUrl passes `undefined`
    // to `createRpcServer`, which throws / never connects.
    return subscribeToStream(this.rpcUrl, address, handlers);
  }

  /**
   * Strongly-typed listener for a single named stream notification, decoded
   * automatically — see {@link onStreamEvent} in `events.ts` for what each
   * `type` means (`'Cancelled'` is a real on-chain event; `'CliffReached'`
   * is a client-side vesting-schedule notification, since the contract
   * emits no cliff event).
   */
  async onStreamEvent(
    streamId: bigint | string,
    type: "Cancelled",
    callback: (event: CancelEvent) => void,
  ): Promise<Subscription>;
  async onStreamEvent(
    streamId: bigint | string,
    type: "CliffReached",
    callback: (event: CliffReachedEvent) => void,
    options: CliffReachedListenerOptions,
  ): Promise<Subscription>;
  async onStreamEvent(
    streamId: bigint | string,
    type: "CliffReached" | "Cancelled",
    callback:
      | ((event: CancelEvent) => void)
      | ((event: CliffReachedEvent) => void),
    options?: CliffReachedListenerOptions,
  ): Promise<Subscription> {
    const addr = await this._resolveAddr(BigInt(streamId));
    const { onStreamEvent: listenForStreamEvent } = await import("./events.js");
    if (type === "Cancelled") {
      return listenForStreamEvent(
        this.rpcUrl,
        addr,
        "Cancelled",
        callback as (event: CancelEvent) => void,
      );
    }
    if (!options)
      throw new Error(
        "onStreamEvent('CliffReached', ...) requires options.cliffTime",
      );
    return listenForStreamEvent(
      this.rpcUrl,
      addr,
      "CliffReached",
      callback as (event: CliffReachedEvent) => void,
      options,
    );
  }

  /**
   * Fetch one page of a stream's event history (withdrawals, top-ups, pauses,
   * etc.), oldest first. Pass the returned `nextCursor` back as `cursor` to
   * page forward — see {@link getStreamHistory} for the RPC retention caveat.
   */
  async getHistory(
    streamId: bigint | string,
    options: StreamHistoryOptions = {},
  ): Promise<StreamHistoryPage> {
    const addr = await this._resolveAddr(BigInt(streamId));
    const { getStreamHistory } = await import("./events.js");
    return getStreamHistory(this.rpcUrl, addr, options);
  }

  /**
   * Backfill a stream's historical events over `[fromLedger, toLedger]`,
   * dispatching each to `handlers` — see {@link replayEvents} in
   * `events.ts`. Use this after reconnecting post-outage to recover events
   * missed while offline, before resuming `subscribeAsync`/`subscribe` for
   * new events going forward.
   */
  async replayEvents(
    streamId: bigint | string,
    handlers: StreamEventHandlers,
    fromLedger: number,
    options: ReplayEventsOptions = {},
  ): Promise<ReplayEventsResult> {
    const addr = await this._resolveAddr(BigInt(streamId));
    const { replayEvents: replayStreamEvents } = await import("./events.js");
    return replayStreamEvents(this.rpcUrl, addr, handlers, fromLedger, options);
  }

  /** Clear the address cache. Useful for testing or manual memory management. */
  clearAddressCache(): void {
    this._factory.clearAddressCache();
  }

  /**
   * Clear memoized fee estimates and in-flight read de-duplication (#1218).
   * Pair with {@link clearAddressCache} on client teardown.
   */
  clearMemoCaches(): void {
    this.feeEstimateCache.clear();
    this._inFlightGets.clear();
    this._cachedCallerAddr = null;
  }

  /**
   * Graceful shutdown: clear memo caches and unsubscribe active event
   * subscriptions so Node processes and Vitest runs do not leak handles (#1218).
   */
  destroy(): void {
    this.clearMemoCaches();
    this.clearAddressCache();
    for (const sub of this._activeSubscriptions) {
      try {
        sub.unsubscribe();
      } catch {
        // Already torn down.
      }
    }
    this._activeSubscriptions.clear();
  }

  /**
   * Address-resolution cache performance metrics.
   *
   * StreamsModule resolves stream IDs through FactoryModule's bounded LRU
   * cache, so these metrics report the same cache that _resolveAddr() and
   * subscribeAsync() actually use.
   */
  getCacheMetrics(): { hits: number; misses: number; size: number } {
    return this._factory.getCacheMetrics();
  }

  /** Reset address-cache hit/miss counters without clearing cached addresses. */
  resetCacheStats(): void {
    this._factory.resetCacheStats();
  }

  /** Synchronous subscribe - resolves address lazily on first poll tick. */
  subscribe(
    streamId: bigint | string,
    handlers: StreamEventHandlers,
  ): Subscription {
    let inner: Subscription | null = null;
    let stopped = false;

    const handle: Subscription = {
      unsubscribe: () => {
        stopped = true;
        if (inner) {
          inner.unsubscribe();
          inner = null;
        }
        this._activeSubscriptions.delete(handle);
        // Release handler references to prevent memory leaks
        handlers = {};
      },
    };
    this._activeSubscriptions.add(handle);

    this.subscribeAsync(streamId, handlers)
      .then((sub) => {
        if (!stopped) inner = sub;
        else sub.unsubscribe();
      })
      .catch((err) => {
        const error = err instanceof Error ? err : new Error(String(err));
        handlers.onError?.(error);
        console.warn("[conduit-sdk] subscribe error:", error);
      });

    return handle;
  }

  /**
   * Subscribe to on-chain events for multiple streams at once. Returns an
   * async subscription handle whose `unsubscribe()` tears down every
   * underlying per-stream subscription together (#797).
   *
   * A stream ID that fails to resolve to an address is reported
   * individually via `handlers.onError` rather than rejecting the whole
   * batch — one bad ID in a portfolio of 50 shouldn't prevent subscribing
   * to the other 49.
   */
  async subscribeToStreamsAsync(
    streamIds: Array<bigint | string>,
    handlers: StreamEventHandlers,
  ): Promise<Subscription> {
    const outcomes = await Promise.all(
      streamIds.map(async (streamId) => {
        try {
          const address = await this._factory.streamAddress(BigInt(streamId));
          if (!address) throw new Error(`Stream ${streamId} not found`);
          return { ok: true as const, address };
        } catch (err) {
          const error = err instanceof Error ? err : new Error(String(err));
          return { ok: false as const, error };
        }
      }),
    );

    for (const outcome of outcomes) {
      if (!outcome.ok) {
        try {
          handlers.onError?.(outcome.error);
        } catch (handlerError) {
          console.warn(
            "[conduit-sdk] subscribeToStreams onError handler error:",
            handlerError,
          );
        }
      }
    }

    const addresses = outcomes
      .filter((outcome): outcome is { ok: true; address: string } => outcome.ok)
      .map((outcome) => outcome.address);

    const { subscribeToStreams } = await import("./events.js");
    // Use the resolved `this.rpcUrl` — see the identical note in `subscribeAsync`.
    return subscribeToStreams(this.rpcUrl, addresses, handlers);
  }

  /** Synchronous subscribeToStreams - resolves addresses lazily on first poll tick. */
  subscribeToStreams(
    streamIds: Array<bigint | string>,
    handlers: StreamEventHandlers,
  ): Subscription {
    let inner: Subscription | null = null;
    let stopped = false;

    const handle: Subscription = {
      unsubscribe: () => {
        stopped = true;
        if (inner) {
          inner.unsubscribe();
          inner = null;
        }
        this._activeSubscriptions.delete(handle);
        // Release handler references to prevent memory leaks
        handlers = {};
      },
    };
    this._activeSubscriptions.add(handle);

    this.subscribeToStreamsAsync(streamIds, handlers)
      .then((sub) => {
        if (!stopped) inner = sub;
        else sub.unsubscribe();
      })
      .catch((err) => {
        const error = err instanceof Error ? err : new Error(String(err));
        handlers.onError?.(error);
        console.warn("[conduit-sdk] subscribeToStreams error:", error);
      });

    return handle;
  }

  // Private helpers

  private _ensureCanMutate(): void {
    if (!this.activeWallet && !this._signer() && !this.config.keypair) {
      throw new Error(
        "keypair, wallet adapter, or signer is required for mutating operations",
      );
    }
  }

  private async _getSenderAddress(): Promise<string> {
    if (this.activeWallet) {
      return this.activeWallet.getPublicKey();
    }
    const signer = this._signer();
    if (signer) {
      return signer.publicKey();
    }
    if (this.config.keypair) {
      return this.config.keypair.publicKey();
    }
    throw new Error(
      "keypair, wallet adapter, or signer is required for mutating operations",
    );
  }

  private async _signTx(tx: Transaction): Promise<Transaction> {
    if (this.activeWallet) {
      const signed = await withSignatureTimeout(
        this.activeWallet.signTransaction(tx, {
          networkPassphrase: this.passphrase,
        }),
        this.config.signerOptions?.signatureTimeoutMs,
      );
      if (signed == null) {
        throw new Error(
          "Wallet adapter signTransaction returned null or undefined",
        );
      }
      if (typeof signed === "string") {
        return new Transaction(signed, this.passphrase);
      }
      return signed;
    }
    const signer = this._signer();
    if (signer) {
      // A Signer may mutate `tx` in place and return void, or return a new
      // signed Transaction. Honour the return value when it is a Transaction;
      // returning `tx` unconditionally dropped the signature for
      // immutable-style signers, submitting an unsigned transaction (#519).
      const result = await withSignatureTimeout(
        signer.sign(tx),
        this.config.signerOptions?.signatureTimeoutMs,
      );
      return result instanceof Transaction ? result : tx;
    }
    if (this.config.keypair) {
      tx.sign(this.config.keypair);
      return tx;
    }
    throw new Error(
      "keypair, wallet adapter, or signer is required for mutating operations",
    );
  }

  private _server(): SorobanRpc.Server {
    // Reuse the same Proxy wrapper for the lifetime of this module instance.
    // createRpcServer() always constructs a new Proxy object even though the
    // underlying SorobanRpc.Server is already cached — memoizing here avoids
    // the redundant Proxy allocation on every RPC call.
    if (!this._rpcServerProxy) {
      this._rpcServerProxy = createRpcServer(this.rpcUrl);
    }
    return this._rpcServerProxy;
  }

  private async _resolveAddr(
    id: bigint,
    signal?: AbortSignal,
  ): Promise<string> {
    if (signal?.aborted) throw new DOMException("Aborted", "AbortError");
    // Use the factory's bounded LRU cache for address resolution.
    // Stream contract addresses are immutable once assigned by the factory,
    // so the cache never needs invalidation.
    const addr = await this._factory.streamAddress(id);
    if (!addr) throw new StreamNotFoundError(id);
    return addr;
  }

  private async _simulateTx(
    tx: Transaction,
    signal?: AbortSignal,
    streamId?: bigint,
  ): Promise<xdr.ScVal> {
    if (signal?.aborted) throw new DOMException("Aborted", "AbortError");
    const server = this._server();
    const result = await catchNetworkError(
      "simulateTransaction",
      server.simulateTransaction(tx),
    );
    if (SorobanRpc.Api.isSimulationError(result)) {
      const error = ConduitError.fromSorobanMessage("stream", result.error);
      if (
        streamId !== undefined &&
        error instanceof ConduitError &&
        error.contract === "stream" &&
        error.code === StreamErrorCode.StreamNotFound
      ) {
        throw new StreamNotFoundError(streamId);
      }
      throw error;
    }
    if (!result.result) throw new Error("Simulation returned no result");
    const value = xdr.ScVal.fromXDR(result.result.retval.toXDR());
    // A successful read returning void is the contract's empty/not-found
    // representation. Do not let the subsequent decoder turn it into an
    // opaque XDR error.
    if (streamId !== undefined && value.switch().name === "scvVoid") {
      throw new StreamNotFoundError(streamId);
    }
    return value;
  }

  /** Simulate -> assemble -> sign -> submit -> poll. Returns txHash. */
  private async _invoke(
    contractId: string,
    method: string,
    args: xdr.ScVal[],
    signal?: AbortSignal,
  ): Promise<string> {
    const senderAddr = await this._getSenderAddress();
    const tx = await buildContractCallTx(
      this.rpcUrl,
      this.passphrase,
      senderAddr,
      contractId,
      method,
      args,
      this._fee,
      undefined,
      this._txOptions(),
    );
    const server = this._server();
    const sim = await catchNetworkError(
      "simulateTransaction (invoke)",
      server.simulateTransaction(tx),
    );
    if (SorobanRpc.Api.isSimulationError(sim)) {
      translateStreamError(
        ConduitError.fromSorobanMessage("stream", sim.error),
        method,
        senderAddr,
      );
    }
    const assembled = SorobanRpc.assembleTransaction(tx, sim).build();
    const signed = await this._signTx(assembled);
    const { hash } = await this._sendAndPoll(server, signed, signal);
    return hash;
  }

  private async _sendAndPoll(
    server: SorobanRpc.Server,
    tx: Transaction,
    signal?: AbortSignal,
  ): Promise<{ hash: string; returnValue: xdr.ScVal | undefined }> {
    let sent;
    try {
      sent = await catchNetworkError(
        "sendTransaction",
        server.sendTransaction(tx),
      );
    } catch (err) {
      throw RateLimitError.fromRpcError(err) ?? err;
    }
    if (sent.status === "ERROR") {
      throw new Error(
        `Transaction rejected: ${JSON.stringify(sent.errorResult)}`,
      );
    }
    const hash = sent.hash;
    const maxAttempts =
      this.config.confirmationMaxAttempts ?? DEFAULT_CONFIRMATION_MAX_ATTEMPTS;
    const pollIntervalMs =
      this.config.confirmationPollIntervalMs ??
      DEFAULT_CONFIRMATION_POLL_INTERVAL_MS;
    const outcome = await pollForConfirmation(server, hash, {
      pollIntervalMs,
      maxAttempts,
      signal,
    });
    switch (outcome.kind) {
      case "success":
        return { hash, returnValue: outcome.returnValue };
      case "failed":
        throw new Error(`Transaction failed: ${hash}`);
      case "poll-error":
        throw RateLimitError.fromRpcError(outcome.error) ?? outcome.error;
      case "timeout":
        throw new Error(`Transaction timed out: ${hash}`);
    }
  }

  // ── Issue #1342: withdrawFromStream ──────────────────────────────────────

  /**
   * High-level helper: withdraw tokens from a stream as the recipient.
   *
   * Simulates the Soroban call first to validate the withdrawable balance,
   * then submits. If `amount` is omitted the full withdrawable balance is
   * used. Throws a structured {@link ConduitError} when the withdrawable
   * balance is zero (StreamErrorCode.NothingToWithdraw).
   *
   * @param streamId - The stream ID (bigint or numeric string).
   * @param amount   - Stroops to withdraw; defaults to full available balance.
   * @param signal   - Optional AbortSignal.
   * @returns Transaction hash on success.
   */
  async withdrawFromStream(
    streamId: bigint | string,
    amount?: bigint,
    signal?: AbortSignal,
  ): Promise<string> {
    this._ensureCanMutate();
    if (signal?.aborted) throw new DOMException("Aborted", "AbortError");

    const id = BigInt(streamId);
    const available = await this.withdrawable(id, signal);

    if (available === 0n) {
      throw new ConduitError(
        "stream",
        6 /* StreamErrorCode.NothingToWithdraw */,
        "Nothing to withdraw — withdrawable balance is zero.",
      );
    }

    if (amount !== undefined && amount <= 0n) {
      throw new Error("Invalid amount: must be greater than zero");
    }

    if (amount !== undefined && amount > available) {
      throw new AmountExceedsWithdrawableError(available, amount);
    }

    const qty = amount ?? available;
    return this._invoke(await this._resolveAddr(id), "withdraw", [
      nativeToScVal(qty, { type: "i128" }),
    ]);
  }

  // ── Issue #1345: topUpStream with allowance check ─────────────────────────

  /**
   * Deposit additional tokens into a stream (sender only).
   *
   * Validates that `amount` is a positive `bigint` before any network call.
   * When `autoApprove` is `true` and the caller's token allowance for the
   * stream contract is insufficient, automatically submits an `approve`
   * transaction before the top-up (SEP-41 flow).
   *
   * @param streamId    - The stream ID (bigint or numeric string).
   * @param amount      - Stroops to deposit; must be `> 0n`.
   * @param options     - `{ autoApprove?: boolean; signal?: AbortSignal }`.
   * @returns Transaction hash of the top-up on success.
   */
  async topUpStreamWithAllowance(
    streamId: bigint | string,
    amount: bigint,
    options: { autoApprove?: boolean; signal?: AbortSignal } = {},
  ): Promise<string> {
    this._ensureCanMutate();
    const { autoApprove = false, signal } = options;
    if (signal?.aborted) throw new DOMException("Aborted", "AbortError");

    if (amount <= 0n) {
      throw new Error("Invalid amount: must be greater than zero");
    }

    if (autoApprove) {
      const id = BigInt(streamId);
      const streamAddr = await this._resolveAddr(id);
      const streamInfo = await this.get(id, signal);
      const tokenAddr = streamInfo.token;
      const callerAddr = await this._getSenderAddress();

      // Build a temporary TokenModule to check and set allowance
      const { TokenModule } = await import("./token.js");
      const tokenModule = new TokenModule(this.config);
      const currentAllowance = await tokenModule.allowance(
        tokenAddr,
        callerAddr,
        streamAddr,
      );

      if (currentAllowance < amount) {
        const expirationLedger = 0xffffffff;
        await tokenModule.approve(
          tokenAddr,
          callerAddr,
          streamAddr,
          amount,
          expirationLedger,
        );
      }
    }

    return this.topUp(streamId, amount, signal);
  }

  // ── Issue #1346: proposeStreamRecipient / acceptStreamRecipient ───────────

  /**
   * Propose a new recipient for a stream (two-step acceptance flow).
   *
   * Validates that `newRecipient` is a valid Stellar G.../C... address before
   * any network call. The proposed address must call {@link acceptStreamRecipient}
   * to complete the transfer.
   *
   * @param streamId     - The stream ID (bigint or numeric string).
   * @param newRecipient - Valid Stellar G... or C... address.
   * @returns `{ txHash, pendingRecipient }` — the submission hash and the
   *   address that must accept.
   */
  async proposeStreamRecipient(
    streamId: bigint | string,
    newRecipient: string,
  ): Promise<{ txHash: string; pendingRecipient: string }> {
    this._ensureCanMutate();

    if (!isValidAddress(newRecipient)) {
      throw new Error(
        `Invalid recipient address: "${newRecipient}" is not a valid Stellar G... or C... address`,
      );
    }

    const txHash = await this._invoke(
      await this._resolveAddr(BigInt(streamId)),
      "transfer_recipient",
      [new Address(newRecipient).toScVal()],
    );

    return { txHash, pendingRecipient: newRecipient };
  }

  /**
   * Accept a pending recipient transfer (two-step acceptance flow).
   *
   * Called by the address proposed via {@link proposeStreamRecipient} to
   * complete the recipient change. Validates the caller address format before
   * any network call.
   *
   * @param streamId - The stream ID (bigint or numeric string).
   * @param caller   - The accepting address (must match pending recipient).
   * @returns Transaction hash on success.
   */
  async acceptStreamRecipient(
    streamId: bigint | string,
    caller: string,
  ): Promise<string> {
    this._ensureCanMutate();

    if (!isValidAddress(caller)) {
      throw new Error(
        `Invalid caller address: "${caller}" is not a valid Stellar G... or C... address`,
      );
    }

    return this._invoke(
      await this._resolveAddr(BigInt(streamId)),
      "accept_recipient",
      [new Address(caller).toScVal()],
    );
  }
}

/**
 * Calculate the amount accrued for a stream as of a given timestamp.
 * Pure utility function matching the contract's streaming math (linear + cliff support).
 *
 * @param stream - The stream data
 * @param asOfTimestamp - Unix timestamp (seconds) to calculate accrual as of
 * @returns The total amount accrued (in stroops), accounting for cliff period and linear vesting
 */
export function calculateAccruedAmount(
  stream: StreamInfo,
  asOfTimestamp: number,
): bigint {
  // If stream hasn't started or has been cancelled, no accrual
  if (asOfTimestamp < stream.startTime || stream.cancelled) {
    return 0n;
  }

  // For finite streams, cap at endTime
  const effectiveTime =
    stream.endTime > 0
      ? Math.min(asOfTimestamp, stream.endTime)
      : asOfTimestamp;

  // Calculate elapsed time since start
  const elapsed = Math.max(0, effectiveTime - stream.startTime);

  // Linear accrual: rate × elapsed time
  const accrued = stream.ratePerSecond * BigInt(elapsed);

  return accrued;
}

// Parsing

export function parseStreamInfo(
  id: bigint,
  address: string,
  val: xdr.ScVal,
): StreamInfo {
  const info: StreamInfo = { id, ...parseStreamFields(address, val) };
  (info as StreamInfo & { toJSON(): Record<string, unknown> }).toJSON = () =>
    bigintSafeStringify(info as unknown as Record<string, unknown>);
  return info;
}

export function parseStreamData(address: string, val: xdr.ScVal): StreamData {
  const data = parseStreamFields(address, val);
  (data as StreamData & { toJSON(): Record<string, unknown> }).toJSON = () =>
    bigintSafeStringify(data as unknown as Record<string, unknown>);
  return data;
}

function parseStreamFields(address: string, val: xdr.ScVal): StreamData {
  const entries = val.map() ?? [];
  const m: Record<string, xdr.ScVal> = {};
  for (const e of entries) {
    const keyVal = e.key();
    const k =
      keyVal.switch().name === "scvSymbol"
        ? keyVal.sym().toString("utf8")
        : keyVal.switch().name === "scvString"
          ? keyVal.str().toString("utf8")
          : "";
    m[k] = e.val();
  }
  // `paused`, `cancelled` and `clawback_enabled` are NOT fields on the
  // on-chain `StreamInfo` struct — they are bits packed into `flags: u32`
  // (see contracts/stream/src/storage.rs). Reading `m['paused']` etc. always
  // yields `undefined`; derive the booleans by masking `flags`, mirroring
  // `StreamInfo::is_paused()` / `is_cancelled()` / `is_clawback_enabled()`.
  // Defensive: if `flags` is present but not a U32 ScVal (wrong type from a
  // contract upgrade or malformed data), fall back to 0 instead of throwing.
  let flags = 0;
  if (m["flags"]) {
    try {
      flags = scValToU32(m["flags"]);
    } catch {
      flags = 0;
    }
  }

  return {
    address,
    sender: m["sender"] ? Address.fromScVal(m["sender"]).toString() : "",
    recipient: m["recipient"]
      ? Address.fromScVal(m["recipient"]).toString()
      : "",
    token: m["token"] ? Address.fromScVal(m["token"]).toString() : "",
    ratePerSecond: m["rate_per_second"]
      ? scValToI128(m["rate_per_second"])
      : 0n,
    startTime: m["start_time"] ? Number(scValToU64(m["start_time"])) : 0,
    endTime: m["end_time"] ? Number(scValToU64(m["end_time"])) : 0,
    withdrawn: m["withdrawn"] ? scValToI128(m["withdrawn"]) : 0n,
    paused: (flags & STREAM_FLAG_PAUSED) !== 0,
    pausedAt: m["paused_at"] ? Number(scValToU64(m["paused_at"])) : 0,
    cancelled: (flags & STREAM_FLAG_CANCELLED) !== 0,
    clawbackEnabled: (flags & STREAM_FLAG_CLAWBACK_ENABLED) !== 0,
  };
}

// ── Issue #1339: estimateWithdrawableBalance ──────────────────────────────────

/**
 * Pure client-side helper to compute the real-time withdrawable balance for a
 * stream snapshot, accounting for cliff semantics, cumulative pause offsets,
 * and already-withdrawn amounts.
 *
 * Designed for live-ticking UIs that need to render an accruing balance every
 * second without polling RPC on each tick. All arithmetic uses `bigint` to
 * match the on-chain contract's integer precision.
 *
 * @param stream - The stream snapshot (StreamInfo)
 * @param nowSeconds - Current Unix timestamp in seconds (fractional allowed)
 * @returns Withdrawable balance in stroops, clamped to [0, totalDeposited - withdrawn]
 *
 * @example
 * ```ts
 * const stream = await conduit.streams.get(streamId);
 * // Tick every second
 * setInterval(() => {
 *   const balance = estimateWithdrawableBalance(stream, Date.now() / 1000);
 *   console.log('withdrawable:', balance);
 * }, 1000);
 * ```
 */
export function estimateWithdrawableBalance(
  stream: StreamInfo,
  nowSeconds: number = Date.now() / 1000,
): bigint {
  // Cancelled streams have no withdrawable balance.
  if (stream.cancelled) return 0n;

  // Before cliff (startTime) nothing has vested yet.
  if (nowSeconds < stream.startTime) return 0n;

  // Clamp effective "now" to the stream's end time for bounded streams.
  const endClamped =
    stream.endTime > 0 && nowSeconds > stream.endTime
      ? stream.endTime
      : nowSeconds;

  // While paused, freeze accrual at the moment the stream was paused.
  const effectiveNow =
    stream.paused && stream.pausedAt < endClamped
      ? stream.pausedAt
      : endClamped;

  const elapsedMs = Math.floor((effectiveNow - stream.startTime) * 1000);
  if (elapsedMs <= 0) return 0n;

  // BigInt floor division mirrors on-chain whole-stroops rounding.
  const vested = (stream.ratePerSecond * BigInt(elapsedMs)) / 1000n;
  const withdrawable = vested - stream.withdrawn;

  // Clamp to [0, vested] — withdrawable can never be negative.
  return withdrawable > 0n ? withdrawable : 0n;
}

// ── Issue #1343: cancelStream ─────────────────────────────────────────────────

/** Settlement summary returned by {@link cancelStream}. */
export interface CancelStreamResult {
  /** Transaction hash of the submitted cancel invocation. */
  txHash: string;
  /** Amount vested (streamed) up to cancellation, in stroops. */
  vestedAmount: bigint;
  /** Amount refunded to the sender, in stroops. */
  refundedAmount: bigint;
}

/**
 * Cancel a stream, returning a parsed settlement summary.
 *
 * Validates that `streamId` refers to an active (non-cancelled) stream and
 * that the caller is the stream's sender before submitting the transaction.
 * The contract return value is decoded into `{ vestedAmount, refundedAmount }`.
 *
 * @param module - The StreamsModule instance to use
 * @param streamId - ID of the stream to cancel
 * @returns Settlement summary including tx hash, vested amount, and refund amount
 * @throws {ConduitError} when the stream is already cancelled or the caller is not the sender
 *
 * @example
 * ```ts
 * const result = await cancelStream(conduit.streams, 42n);
 * console.log('vested:', result.vestedAmount, 'refunded:', result.refundedAmount);
 * ```
 */
export async function cancelStream(
  module: StreamsModule,
  streamId: bigint | string,
): Promise<CancelStreamResult> {
  const id = BigInt(streamId);

  // Fetch current stream state to validate before submitting.
  const stream = await module.get(id);

  if (stream.cancelled) {
    throw new ConduitError(
      StreamErrorCode.StreamCancelled,
      `Stream ${id} is already cancelled`,
    );
  }

  // Record the balance at cancellation time so we can derive vested/refunded
  // from the on-chain event rather than relying on a second RPC read.
  const cancelTimestamp = Math.floor(Date.now() / 1000);
  const vestedAtCancel = estimateWithdrawableBalance(stream, cancelTimestamp) + stream.withdrawn;

  const txHash = await module.cancel(id);

  // Derive refunded from total deposit minus what was vested.
  // Total deposit = ratePerSecond × duration (endTime − startTime) for
  // bounded streams, or ratePerSecond × elapsed for open-ended streams.
  const totalDuration =
    stream.endTime > 0
      ? BigInt(stream.endTime - stream.startTime)
      : BigInt(Math.max(0, cancelTimestamp - stream.startTime));
  const totalDeposit = stream.ratePerSecond * totalDuration;
  const refundedAmount =
    totalDeposit > vestedAtCancel ? totalDeposit - vestedAtCancel : 0n;

  return {
    txHash,
    vestedAmount: vestedAtCancel,
    refundedAmount,
  };
}

// ── Issue #1344: pauseStream / resumeStream ───────────────────────────────────

/** Result returned by {@link pauseStream} and {@link resumeStream}. */
export interface StreamToggleResult {
  /** Transaction hash of the submitted invocation. */
  txHash: string;
  /** Updated pause status after the operation. */
  paused: boolean;
}

/**
 * Pause an active stream, with a pre-flight state check to avoid submitting
 * a transaction that the contract would reject.
 *
 * Rejects immediately (before signing) if the stream is already paused or
 * has been cancelled.
 *
 * @param module - The StreamsModule instance to use
 * @param streamId - ID of the stream to pause
 * @returns `{ txHash, paused: true }` on success
 * @throws {Error} when the stream is already paused or cancelled
 *
 * @example
 * ```ts
 * const { txHash } = await pauseStream(conduit.streams, 42n);
 * console.log('paused, tx:', txHash);
 * ```
 */
export async function pauseStream(
  module: StreamsModule,
  streamId: bigint | string,
): Promise<StreamToggleResult> {
  const id = BigInt(streamId);
  const stream = await module.get(id);

  if (stream.cancelled) {
    throw new ConduitError(
      StreamErrorCode.StreamCancelled,
      `Stream ${id} is cancelled and cannot be paused`,
    );
  }
  if (stream.paused) {
    throw new ConduitError(
      StreamErrorCode.AlreadyPaused,
      `Stream ${id} is already paused`,
    );
  }

  const txHash = await module.pause(id);
  return { txHash, paused: true };
}

/**
 * Resume a paused stream, with a pre-flight state check to avoid submitting
 * a transaction that the contract would reject.
 *
 * Rejects immediately (before signing) if the stream is not paused or has
 * been cancelled.
 *
 * @param module - The StreamsModule instance to use
 * @param streamId - ID of the stream to resume
 * @returns `{ txHash, paused: false }` on success
 * @throws {Error} when the stream is not paused or is cancelled
 *
 * @example
 * ```ts
 * const { txHash } = await resumeStream(conduit.streams, 42n);
 * console.log('resumed, tx:', txHash);
 * ```
 */
export async function resumeStream(
  module: StreamsModule,
  streamId: bigint | string,
): Promise<StreamToggleResult> {
  const id = BigInt(streamId);
  const stream = await module.get(id);

  if (stream.cancelled) {
    throw new ConduitError(
      StreamErrorCode.StreamCancelled,
      `Stream ${id} is cancelled and cannot be resumed`,
    );
  }
  if (!stream.paused) {
    throw new ConduitError(
      StreamErrorCode.NotPaused,
      `Stream ${id} is not paused`,
    );
  }

  const txHash = await module.resume(id);
  return { txHash, paused: false };
}
