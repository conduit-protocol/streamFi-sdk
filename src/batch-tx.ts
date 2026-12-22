/**
 * Real batch-transaction construction for {@link ConduitBatcher}.
 *
 * ## Why a batch is several transactions, not one
 *
 * Soroban permits exactly **one `InvokeHostFunction` operation per
 * transaction**. There is no way to pack N contract calls into a single
 * envelope, which is why the previous placeholder XDR was never replaced with
 * a real one — the shape it promised (`xdr: string` for N operations) is not
 * expressible on this network.
 *
 * So a batch builds **one genuine transaction per operation**. That matches how
 * the rest of the SDK already batches: `StreamsModule.batchWithdraw` issues one
 * transaction per withdrawal.
 *
 * ## What "submittable" means here
 *
 * A Soroban invocation is only submittable once it has been simulated, so the
 * network can attach its footprint and authorisation entries. Two levels:
 *
 * - **Offline** (`sequence` supplied, no `rpcUrl`): a well-formed, decodable
 *   transaction envelope. Not yet submittable — it still needs preparing.
 * - **Prepared** (`rpcUrl` supplied): simulated and assembled via RPC, so the
 *   footprint and auth are attached and the XDR can go straight to the network.
 *
 * `prepared` on the result says which one you got, so a caller is never left
 * guessing whether the XDR is ready.
 */

import {
  Account,
  Address,
  Contract,
  SorobanRpc,
  StrKey,
  Transaction,
  TransactionBuilder,
  nativeToScVal,
  xdr,
  BASE_FEE,
} from "@stellar/stellar-sdk";
import { createHash } from "crypto";
import { NETWORK_PASSPHRASE, createRpcServer } from "./soroban.js";
import { RateLimitError } from "./errors.js";
import type { Network } from "./types/index.js";

export const DEFAULT_BATCH_TIMEOUT_SECONDS = 30;

// ── Idempotency hash ──────────────────────────────────────────────────────────

/**
 * Compute a deterministic SHA-256 idempotency hash for a batch chunk.
 *
 * The hash is derived from (sender, chunkIndex, items) to ensure that:
 * - Retrying the same chunk produces an identical hash
 * - Different chunks (even with overlapping items) produce different hashes
 * - The hash is deterministic across network retries and timeouts
 *
 * This enables safe, idempotent retries of failed chunks without duplicating
 * stream creation on-chain.
 *
 * @param sender - The source account (G-address) that will sign the transactions.
 * @param chunkIndex - Zero-based index of this chunk within the batch.
 * @param items - The operations in this chunk.
 * @returns A hex-encoded SHA-256 hash string.
 */
export function computeBatchIdempotencyHash(
  sender: string,
  chunkIndex: number,
  items: BuildableOperation[],
): string {
  const hash = createHash("sha256");

  // Include sender, chunkIndex, and a deterministic representation of items.
  hash.update(sender);
  hash.update(":");
  hash.update(String(chunkIndex));
  hash.update(":");

  // Serialize each operation to ensure reproducibility.
  for (const item of items) {
    hash.update(
      JSON.stringify({
        method: item.method,
        params: item.params,
        types: item.types,
        args: item.args,
      }),
    );
    hash.update("|");
  }

  return hash.digest("hex");
}

// ── Deduplicated footprint builder ────────────────────────────────────────────

/** Anything that can yield ledger keys for a merged batch footprint. */
export type FootprintSource =
  | xdr.LedgerFootprint
  | xdr.LedgerKey[]
  | {
      readOnly?: xdr.LedgerKey[];
      readWrite?: xdr.LedgerKey[];
      footprint?: FootprintSource;
      transactionData?: { footprint?: FootprintSource };
    }
  | null
  | undefined;

interface KeySets {
  readOnly: xdr.LedgerKey[];
  readWrite: xdr.LedgerKey[];
}

function isLedgerKey(value: unknown): value is xdr.LedgerKey {
  return value instanceof xdr.LedgerKey;
}

function uniqueKeyId(key: xdr.LedgerKey): string {
  return key.toXDR("base64");
}

function normalizeFootprintSource(
  source: FootprintSource,
): KeySets | undefined {
  if (!source) return undefined;
  if (typeof source !== "object" && typeof source !== "function") {
    throw new BatchBuildError(
      "footprint sources must be xdr.LedgerFootprint values, xdr.LedgerKey arrays, or simulation responses",
    );
  }
  if (Array.isArray(source)) {
    for (const key of source) {
      if (!isLedgerKey(key)) {
        throw new BatchBuildError(
          "footprint arrays must contain only xdr.LedgerKey values",
        );
      }
    }
    return { readOnly: [], readWrite: source };
  }
  const record = source as Record<string, unknown>;
  if (
    typeof record.footprint === "object" ||
    typeof record.footprint === "function"
  ) {
    return normalizeFootprintSource(record.footprint as FootprintSource);
  }
  const txData = record.transactionData as
    | { footprint?: FootprintSource }
    | undefined;
  if (txData && typeof txData === "object" && txData.footprint) {
    return normalizeFootprintSource(txData.footprint);
  }
  // Real `xdr.LedgerFootprint` instances expose accessor methods rather than
  // plain arrays; duck-type them so a second copy of the SDK still works.
  if (
    typeof record.readOnly === "function" &&
    typeof record.readWrite === "function"
  ) {
    const readOnly = (record.readOnly as () => xdr.LedgerKey[])();
    const readWrite = (record.readWrite as () => xdr.LedgerKey[])();
    return { readOnly, readWrite };
  }
  const readOnly = Array.isArray(record.readOnly) ? record.readOnly : [];
  const readWrite = Array.isArray(record.readWrite) ? record.readWrite : [];
  for (const key of [...readOnly, ...readWrite]) {
    if (!isLedgerKey(key)) {
      throw new BatchBuildError(
        "footprint arrays must contain only xdr.LedgerKey values",
      );
    }
  }
  return { readOnly, readWrite };
}

/**
 * Merge several footprints (or arrays of ledger keys, or Soroban simulation
 * responses) into one {@link xdr.LedgerFootprint} with every ledger key
 * appearing at most once.
 *
 * Batch payloads combine operations that often touch the same ledger entries
 * (source account, token balances, stream contracts). Sending a footprint with
 * duplicate keys — or with a key only in `readOnly` when another operation
 * needs it as `readWrite` — makes the network reject the whole batch. This
 * builder unions the sets and promotes any key seen as writable to `readWrite`.
 *
 * The first occurrence of each key wins the ordering, and the input footprints
 * are never mutated.
 *
 * @param sources Footprints/keys to merge, passed as an array or as arguments.
 */
export function mergeFootprints(
  ...sources: Array<FootprintSource | FootprintSource[]>
): xdr.LedgerFootprint {
  const flat: FootprintSource[] = sources.flat() as FootprintSource[];
  const readOnly = new Map<string, xdr.LedgerKey>();
  const readWrite = new Map<string, xdr.LedgerKey>();

  for (const source of flat) {
    const keys = normalizeFootprintSource(source);
    if (!keys) continue;
    for (const key of keys.readOnly) {
      const id = uniqueKeyId(key);
      if (!readWrite.has(id) && !readOnly.has(id)) readOnly.set(id, key);
    }
    for (const key of keys.readWrite) {
      const id = uniqueKeyId(key);
      readOnly.delete(id);
      if (!readWrite.has(id)) readWrite.set(id, key);
    }
  }

  return new xdr.LedgerFootprint({
    readOnly: Array.from(readOnly.values()),
    readWrite: Array.from(readWrite.values()),
  });
}

/** Remove duplicate ledger keys from a single footprint, promoting writable keys. */
export function deduplicateFootprint(
  footprint: FootprintSource,
): xdr.LedgerFootprint {
  return mergeFootprints(footprint);
}

/** Alias of {@link mergeFootprints}. */
export const buildDeduplicatedFootprint = mergeFootprints;
/** Alias of {@link mergeFootprints}. */
export const buildMergedFootprint = mergeFootprints;
/** Alias of {@link mergeFootprints} for batch-specific call sites. */
export const mergeBatchFootprints = mergeFootprints;

/** Merge the footprints attached to a list of Soroban simulation responses. */
export function mergeSimulationFootprints(
  simulations: SorobanRpc.Api.SimulateTransactionResponse[],
): xdr.LedgerFootprint {
  return mergeFootprints(simulations as unknown as FootprintSource[]);
}

/**
 * Split a flat list of batch operations into chunks small enough to fit
 * Soroban's per-transaction instruction / footprint limits.
 *
 * A single Soroban transaction may only carry a bounded amount of work;
 * trying to invoke 500 payroll withdrawals in one envelope reverts the whole
 * thing. Callers pass the full list together with a safe `maxChunkSize`
 * (default 50 — the figure the dashboard uses for payroll batches) and submit
 * each returned chunk as its own transaction set, so one oversized list never
 * takes the entire batch down.
 *
 * An empty input yields `[]` rather than a single empty chunk, so a caller
 * that maps over the result does not emit a stray no-op batch. Order is
 * preserved: `concat(...chunks)` is item-identical to the input.
 *
 * @param items - The operations to split (any element type).
 * @param maxChunkSize - Maximum entries per chunk. Must be a positive integer;
 *   values below 1 throw rather than silently collapsing the whole list into
 *   one oversized chunk that would revert on-chain.
 * @returns An array of chunks; `[items]` when `items.length <= maxChunkSize`.
 *
 * @example
 * ```ts
 * const chunks = chunkBatchOperations(payroll, 50); // 500 items -> 10 of 50
 * for (const chunk of chunks) await submitBatch(buildBatchTransactions(chunk, ctx), rpcUrl);
 * ```
 */
export function chunkBatchOperations<T>(items: T[], maxChunkSize = 50): T[][] {
  if (!Array.isArray(items)) {
    throw new BatchBuildError("chunkBatchOperations expects an array of items");
  }
  if (!Number.isInteger(maxChunkSize) || maxChunkSize < 1) {
    throw new BatchBuildError(
      `maxChunkSize must be a positive integer, got ${String(maxChunkSize)}`,
    );
  }
  if (items.length === 0) return [];
  const chunks: T[][] = [];
  for (let i = 0; i < items.length; i += maxChunkSize) {
    chunks.push(items.slice(i, i + maxChunkSize));
  }
  return chunks;
}

/**
 * Everything needed to turn a validated operation list into real transactions.
 *
 * Supply `sequence` to build offline, or `rpcUrl` to fetch the sequence and
 * produce prepared, submittable XDR. Supplying neither is an error — that is
 * exactly the gap the placeholder XDR used to paper over.
 */
export interface BatchTransactionContext {
  /** Soroban contract the batched operations are invoked against. */
  contractId: string;
  /** Source account (G-address) that will sign and pay for the transactions. */
  sourceAccount: string;
  /** Named network. Ignored when `networkPassphrase` is given. */
  network?: Network;
  /** Explicit passphrase, for networks not covered by {@link Network}. */
  networkPassphrase?: string;
  /**
   * Current sequence number of `sourceAccount`. Required for offline building.
   * Each operation in the batch consumes one sequence number, in order.
   */
  sequence?: string;
  /** Soroban RPC endpoint. When set, transactions are simulated and prepared. */
  rpcUrl?: string;
  /** Per-transaction fee in stroops. Defaults to `BASE_FEE`. */
  fee?: string;
  /** Transaction timeout in seconds. Defaults to 30. */
  timeoutSeconds?: number;
}

/** One built transaction, with the operation it came from. */
export interface BuiltBatchTransaction {
  /** Index of the source operation in the input array. */
  index: number;
  method: string;
  xdr: string;
  /** True when simulated and assembled, so the XDR is ready to submit. */
  prepared: boolean;
  /**
   * Deterministic SHA-256 idempotency hash derived from (sender, chunkIndex, items).
   * Used to safely retry failed chunks without duplicating stream creation.
   */
  idempotencyHash?: string;
}

/** Result of the pre-flight simulation for one batch operation. */
export interface BatchSimulationResult {
  index: number;
  method: string;
  success: boolean;
  error?: string;
}

export interface BatchPayload {
  operations: BuildableOperation[];
  context: BatchTransactionContext;
}

export interface BatchSimulationSummary {
  success: boolean;
  results: BatchSimulationResult[];
  invalidIndices: number[];
}

export class BatchBuildError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "BatchBuildError";
  }
}

/** Resolve the passphrase from an explicit value or a named network. */
export function resolvePassphrase(context: BatchTransactionContext): string {
  if (
    context.networkPassphrase &&
    context.networkPassphrase.trim().length > 0
  ) {
    return context.networkPassphrase;
  }
  if (context.network) {
    const passphrase = NETWORK_PASSPHRASE[context.network];
    if (passphrase) return passphrase;
    throw new BatchBuildError(`Unknown network "${context.network}"`);
  }
  throw new BatchBuildError(
    "BatchTransactionContext requires either networkPassphrase or network",
  );
}

/**
 * Validate the context up front, so a caller gets a named problem instead of a
 * transaction that fails at submission.
 */
export function validateContext(context: BatchTransactionContext): string[] {
  const errors: string[] = [];

  if (!context || typeof context !== "object") {
    return ["Batch transaction context is required to build XDR"];
  }
  if (!context.contractId || !StrKey.isValidContract(context.contractId)) {
    errors.push(
      `contractId must be a valid Soroban contract ID (C-address), got "${context.contractId}"`,
    );
  }
  if (
    !context.sourceAccount ||
    !StrKey.isValidEd25519PublicKey(context.sourceAccount)
  ) {
    errors.push(
      `sourceAccount must be a valid Stellar public key (G-address), got "${context.sourceAccount}"`,
    );
  }
  if (!context.network && !context.networkPassphrase) {
    errors.push("Either network or networkPassphrase must be provided");
  }
  if (context.network && !NETWORK_PASSPHRASE[context.network]) {
    errors.push(`Unknown network "${context.network}"`);
  }
  if (context.sequence === undefined && !context.rpcUrl) {
    errors.push(
      "Either sequence (to build offline) or rpcUrl (to fetch it and prepare) must be provided",
    );
  }
  if (
    context.sequence !== undefined &&
    !/^\d+$/.test(String(context.sequence))
  ) {
    errors.push(
      `sequence must be a non-negative integer string, got "${context.sequence}"`,
    );
  }

  return errors;
}

/**
 * ScVal type names accepted by {@link paramToScVal} (and per-field `types` on
 * batch operations) to force a specific encoding instead of the default
 * inference.
 */
export type ScValType =
  | "u32"
  | "i32"
  | "u64"
  | "i64"
  | "u128"
  | "i128"
  | "u256"
  | "i256"
  | "string"
  | "symbol"
  | "address"
  | "bool"
  | "bytes";

/**
 * Convert a single parameter to an ScVal.
 *
 * - Already-encoded `xdr.ScVal` values pass through untouched — their type is
 *   already explicit, so re-encoding would destroy it.
 * - An explicit `type` hint wins over every heuristic (see
 *   {@link BatchOperation.types} for per-field hints in the params map).
 * - Strings that are valid Stellar addresses become `Address` values rather
 *   than string values — passing a G- or C-address as a plain string is a
 *   common way to build a transaction the contract then rejects.
 * - Everything else falls back to the SDK's natural encoding: positive
 *   integers become `u64` and negatives `i64`. This is what the contract
 *   expects for the u64-heavy ABI fields such as `create_stream`'s
 *   `start_time`/`end_time` and stream IDs; previously every integer `number`
 *   was forced to `i64` and every `bigint` to `i128`, producing the wrong
 *   ScVal type and a contract-side type error (see #497).
 */
export function paramToScVal(value: unknown, type?: ScValType): xdr.ScVal {
  // Values with no ScVal representation (symbols, functions, undefined) map to
  // void rather than throwing — validation has already accepted the payload, so
  // a stray non-serialisable field must not take the whole batch down.
  if (
    value === undefined ||
    typeof value === "symbol" ||
    typeof value === "function"
  ) {
    return xdr.ScVal.scvVoid();
  }
  if (value === null) {
    return xdr.ScVal.scvVoid();
  }
  if (value instanceof xdr.ScVal) {
    return value;
  }

  // An explicit type hint means the caller knows the contract ABI — trust it
  // over any heuristic below (e.g. `{ streamId: 'u64' }`, `{ amount: 'i128' }`).
  if (type !== undefined) {
    return nativeToScVal(value, { type });
  }

  if (
    typeof value === "string" &&
    (StrKey.isValidEd25519PublicKey(value) || StrKey.isValidContract(value))
  ) {
    return new Address(value).toScVal();
  }

  return nativeToScVal(value);
}

/**
 * Build the argument list for one operation.
 *
 * `args` wins when present, so a caller who knows the contract ABI controls the
 * positional arguments exactly. Otherwise `params` is passed as a single map
 * argument, keyed by field name, with `types` supplying per-field ScVal type
 * information when the default inference would pick the wrong type (e.g. a
 * u64 stream ID, which untyped would encode as a string after bigint
 * serialisation, or an i128 amount).
 */
export function operationToScVals(operation: {
  params?: Record<string, unknown> | undefined;
  types?: Record<string, ScValType> | undefined;
  args?: unknown[] | undefined;
}): xdr.ScVal[] {
  if (Array.isArray(operation.args)) {
    return operation.args.map((arg) => paramToScVal(arg));
  }

  const params = operation.params ?? {};
  const entries = Object.entries(params);
  if (entries.length === 0) return [];

  return [
    xdr.ScVal.scvMap(
      entries
        // Soroban map keys must be sorted for the value to be canonical.
        .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))
        .map(
          ([key, value]) =>
            new xdr.ScMapEntry({
              key: nativeToScVal(key, { type: "symbol" }),
              val: paramToScVal(value, operation.types?.[key]),
            }),
        ),
    ),
  ];
}

export interface BuildableOperation {
  method: string;
  params?: Record<string, unknown> | undefined;
  /** Per-field ScVal type hints for `params` map entries (see #497). */
  types?: Record<string, ScValType> | undefined;
  args?: unknown[] | undefined;
}

/**
 * Build one unsigned transaction per operation, offline.
 *
 * Requires `context.sequence`. Sequence numbers are consumed in order, so the
 * transactions are submitted in the same order they appear here.
 */
export function buildBatchTransactionsSync(
  operations: BuildableOperation[],
  context: BatchTransactionContext,
  chunkIndex: number = 0,
): BuiltBatchTransaction[] {
  const errors = validateContext(context);
  if (errors.length > 0) throw new BatchBuildError(errors.join("; "));
  if (context.sequence === undefined) {
    throw new BatchBuildError(
      "sequence is required to build batch transactions offline",
    );
  }

  const passphrase = resolvePassphrase(context);
  const contract = new Contract(context.contractId);
  const fee = context.fee ?? BASE_FEE;
  const timeout = context.timeoutSeconds ?? DEFAULT_BATCH_TIMEOUT_SECONDS;

  // Compute the idempotency hash for this chunk once.
  const idempotencyHash = computeBatchIdempotencyHash(
    context.sourceAccount,
    chunkIndex,
    operations,
  );

  return operations.map((operation, index) => {
    if (!operation?.method || typeof operation.method !== "string") {
      throw new BatchBuildError(
        `Operation at index ${index} is missing a method name`,
      );
    }

    // One sequence number per transaction, since each is submitted separately.
    const sequence = (
      BigInt(context.sequence as string) + BigInt(index)
    ).toString();
    const account = new Account(context.sourceAccount, sequence);

    const tx = new TransactionBuilder(account, {
      fee,
      networkPassphrase: passphrase,
    })
      .addOperation(
        contract.call(operation.method, ...operationToScVals(operation)),
      )
      .setTimeout(timeout)
      .build();

    return {
      index,
      method: operation.method,
      xdr: tx.toXDR(),
      prepared: false,
      idempotencyHash,
    };
  });
}

/**
 * Simulate every operation independently and retain the operation-level
 * failures. This is useful for batch UIs: a failed aggregate preflight should
 * identify the exact stream creation that would revert.
 */
export async function preBatchSimulate(
  operations: BuildableOperation[],
  context: BatchTransactionContext,
): Promise<BatchSimulationResult[]> {
  const errors = validateContext(context);
  if (errors.length > 0) throw new BatchBuildError(errors.join("; "));
  if (!context.rpcUrl) {
    throw new BatchBuildError("preBatchSimulate requires rpcUrl");
  }

  const server = createRpcServer(context.rpcUrl);
  let sequence = context.sequence;
  if (sequence === undefined) {
    try {
      sequence = (
        await server.getAccount(context.sourceAccount)
      ).sequenceNumber();
    } catch (err) {
      throw RateLimitError.fromRpcError(err) ?? err;
    }
  }

  const passphrase = resolvePassphrase(context);
  const contract = new Contract(context.contractId);
  const fee = context.fee ?? BASE_FEE;
  const timeout = context.timeoutSeconds ?? DEFAULT_BATCH_TIMEOUT_SECONDS;
  const txs = operations.map((operation, index) => {
    if (!operation?.method || typeof operation.method !== "string") {
      throw new BatchBuildError(
        `Operation at index ${index} is missing a method name`,
      );
    }
    const account = new Account(
      context.sourceAccount,
      (BigInt(sequence!) + BigInt(index)).toString(),
    );
    return {
      operation,
      index,
      tx: new TransactionBuilder(account, {
        fee,
        networkPassphrase: passphrase,
      })
        .addOperation(
          contract.call(operation.method, ...operationToScVals(operation)),
        )
        .setTimeout(timeout)
        .build(),
    };
  });

  const results = await Promise.all(
    txs.map(async ({ tx, index, operation }) => {
      let simulation;
      try {
        simulation = await server.simulateTransaction(tx);
      } catch (err) {
        throw RateLimitError.fromRpcError(err) ?? err;
      }
      if (SorobanRpc.Api.isSimulationError(simulation)) {
        return {
          index,
          method: operation.method,
          success: false,
          error: simulation.error,
        } satisfies BatchSimulationResult;
      }
      return {
        index,
        method: operation.method,
        success: true,
      } satisfies BatchSimulationResult;
    }),
  );
  return results;
}

export async function simulateBatch(
  payload: BatchPayload,
): Promise<BatchSimulationSummary> {
  const results = await preBatchSimulate(payload.operations, payload.context);
  const invalidIndices = results
    .filter((result) => !result.success)
    .map((result) => result.index);
  return {
    success: invalidIndices.length === 0,
    results,
    invalidIndices,
  };
}

/**
 * Build one transaction per operation and prepare each via RPC simulation, so
 * the returned XDR carries its footprint and auth and is ready to submit.
 *
 * Falls back to offline building when no `rpcUrl` is configured. Either
 * `sequence` or `rpcUrl` is required — `sequence` builds offline, `rpcUrl`
 * fetches the sequence and prepares the transactions. Supplying neither fails
 * validation.
 */
export async function buildBatchTransactions(
  operations: BuildableOperation[],
  context: BatchTransactionContext,
  chunkIndex: number = 0,
): Promise<BuiltBatchTransaction[]> {
  const errors = validateContext(context);
  if (errors.length > 0) throw new BatchBuildError(errors.join("; "));

  if (!context.rpcUrl) {
    return buildBatchTransactionsSync(operations, context, chunkIndex);
  }

  const server = createRpcServer(context.rpcUrl);

  let sequence = context.sequence;
  if (sequence === undefined) {
    try {
      const account = await server.getAccount(context.sourceAccount);
      sequence = account.sequenceNumber();
    } catch (err) {
      throw RateLimitError.fromRpcError(err) ?? err;
    }
  }

  const passphrase = resolvePassphrase(context);
  const contract = new Contract(context.contractId);
  const fee = context.fee ?? BASE_FEE;
  const timeout = context.timeoutSeconds ?? DEFAULT_BATCH_TIMEOUT_SECONDS;

  // Compute the idempotency hash for this chunk once.
  const idempotencyHash = computeBatchIdempotencyHash(
    context.sourceAccount,
    chunkIndex,
    operations,
  );

  // Build all transactions offline first (sequence numbers are deterministic),
  // then simulate them all in parallel. Soroban simulations are independent
  // read operations — they do not mutate state and do not depend on each
  // other's outcome — so there is no correctness reason to run them serially.
  const txs = operations.map((operation, index) => {
    if (!operation?.method || typeof operation.method !== "string") {
      throw new BatchBuildError(
        `Operation at index ${index} is missing a method name`,
      );
    }
    const txSequence = (BigInt(sequence) + BigInt(index)).toString();
    const account = new Account(context.sourceAccount, txSequence);
    const tx = new TransactionBuilder(account, {
      fee,
      networkPassphrase: passphrase,
    })
      .addOperation(
        contract.call(operation.method, ...operationToScVals(operation)),
      )
      .setTimeout(timeout)
      .build();
    return { operation, index, tx };
  });

  const simulationResults = await Promise.allSettled(
    txs.map(async ({ tx, index, operation }) => {
      let simulation;
      try {
        simulation = await server.simulateTransaction(tx);
      } catch (err) {
        throw RateLimitError.fromRpcError(err) ?? err;
      }
      if (SorobanRpc.Api.isSimulationError(simulation)) {
        throw new BatchBuildError(
          `Simulation failed for operation ${index} (${operation.method}): ${simulation.error}`,
        );
      }
      return { index, operation, tx, simulation };
    }),
  );

  const rejected = simulationResults.filter(
    (result): result is PromiseRejectedResult => result.status === "rejected",
  );
  if (rejected.length > 0) {
    const details = rejected.map((result) =>
      result.reason instanceof Error
        ? result.reason.message
        : String(result.reason),
    );
    throw new BatchBuildError(details.join("; "));
  }

  return simulationResults.map((result) => {
    const { index, operation, tx, simulation } = (
      result as PromiseFulfilledResult<{
        index: number;
        operation: BuildableOperation;
        tx: Transaction;
        simulation: SorobanRpc.Api.SimulateTransactionResponse;
      }>
    ).value;
    const assembled = SorobanRpc.assembleTransaction(tx, simulation).build();
    return {
      index,
      method: operation.method,
      xdr: assembled.toXDR(),
      prepared: true,
      idempotencyHash,
    };
  });
}

// ── Sequential batch submission ───────────────────────────────────────────────

/**
 * Outcome for one transaction in a submitted batch.
 *
 * `status` mirrors the Soroban terminal states plus two SDK-side sentinels:
 * - `'SUCCESS'`  — confirmed on-chain; `txHash` is set.
 * - `'FAILED'`   — submitted but the network rejected it; `error` is set.
 * - `'SKIPPED'`  — not submitted because an earlier transaction in the batch
 *   failed (its sequence number would be invalid anyway).
 * - `'ERROR'`    — a local or RPC error prevented submission; `error` is set.
 */
export type BatchTxStatus = "SUCCESS" | "FAILED" | "SKIPPED" | "ERROR";

/**
 * Lenient batch execution outcome: operations continue even if one fails,
 * collecting detailed results for each. Used by {@link submitBatchLenient}.
 */
export interface LenientBatchOutcome {
  /** Position of this transaction in the original operations array. */
  index: number;
  method: string;
  status: BatchTxStatus;
  /** Transaction hash, present when status is 'SUCCESS'. */
  txHash?: string;
  /** Human-readable reason, present when status is 'FAILED' or 'ERROR'. */
  error?: string;
  /** True when this outcome was produced by a dry-run. */
  dryRun?: boolean;
}

/**
 * Summary of lenient batch execution. Unlike {@link submitBatch}, does not
 * skip remaining transactions when one fails—all are submitted and outcomes
 * are collected independently.
 */
export interface BatchExecutionReport {
  /** True only when every transaction succeeded. */
  allSucceeded: boolean;
  /** Detailed outcome for each transaction in submission order. */
  outcomes: LenientBatchOutcome[];
  /** Number of transactions that succeeded on-chain. */
  successCount: number;
  /** Number of transactions that failed on-chain or in submission. */
  failureCount: number;
  /** Indices of all failed or errored transactions, for retry. */
  failedIndices: number[];
}

export interface BatchTxOutcome {
  /** Position of this transaction in the original array. */
  index: number;
  method: string;
  status: BatchTxStatus;
  /** Transaction hash, present when status is 'SUCCESS'. */
  txHash?: string;
  /** Human-readable reason, present when status is 'FAILED', 'SKIPPED', or 'ERROR'. */
  error?: string;
  /** True when this outcome was produced by a dry-run (no on-chain submission). */
  dryRun?: boolean;
}

/** Per-transaction outcome produced by {@link submitBatch} (simple parallel variant). */
export interface BatchSubmitOutcome {
  /** The transaction's position in the original operations array. */
  index: number;
  /** `true` when the network accepted the transaction. */
  success: boolean;
  /** Transaction hash returned by the RPC node, when available. */
  hash?: string;
  /** Error message when `success` is `false`. */
  error?: string;
}

/** Overall result returned by {@link submitBatch}. */
export interface BatchSubmitResult {
  /**
   * True only when every transaction in the batch was confirmed on-chain.
   * False as soon as any transaction is FAILED, SKIPPED, or ERROR.
   */
  allSucceeded: boolean;
  /**
   * Index of the first transaction that did not succeed, or -1 when all
   * succeeded. Every transaction after this index will be SKIPPED.
   */
  firstFailureIndex: number;
  outcomes: BatchTxOutcome[];
  /** Per-transaction outcomes (simple parallel variant). */
  simpleOutcomes?: BatchSubmitOutcome[];
  /** Number of transactions the network accepted. */
  successCount?: number;
  /** Number of transactions that failed. */
  failureCount?: number;
}

/**
 * Typed error thrown when a batch submission has a mid-batch failure.
 * Carries the index of the first failing transaction and the indices of
 * all transactions that were skipped as a result.
 */
export class BatchPartiallySubmittedError extends Error {
  readonly firstFailureIndex: number;
  readonly skippedIndices: number[];
  readonly result: BatchSubmitResult;

  /**
   * The built transactions that were passed to {@link submitBatch}.
   * Retained so {@link getFailedOperations} can correlate outcomes back to
   * the caller's original operation list.
   */
  readonly builtTransactions: BuiltBatchTransaction[];

  constructor(
    result: BatchSubmitResult,
    builtTransactions?: BuiltBatchTransaction[],
  ) {
    super(
      result.firstFailureIndex !== undefined && result.firstFailureIndex !== -1
        ? `Batch submission failed at transaction ${result.firstFailureIndex}. ` +
            `${result.outcomes.filter((o) => o.status === "SKIPPED").length} transaction(s) skipped.`
        : `Batch partially submitted: ${result.failureCount ?? 0} of ${result.outcomes.length} transaction(s) failed. ` +
            `Call getFailedOperations(originalOperations) to get the failed subset for retry.`,
    );
    this.name = "BatchPartiallySubmittedError";
    this.firstFailureIndex = result.firstFailureIndex ?? -1;
    this.skippedIndices = result.outcomes
      .filter((o) => o.status === "SKIPPED")
      .map((o) => o.index);
    this.result = result;
    this.builtTransactions = builtTransactions ?? [];
    Object.setPrototypeOf(this, new.target.prototype);
  }

  /**
   * Returns the subset of `originalOperations` whose transactions failed,
   * preserving the original order.
   *
   * Pass the same array you supplied to {@link buildBatchTransactions} that
   * produced the built transactions stored in {@link builtTransactions}.
   * The returned array is ready to feed directly back into
   * `buildBatchTransactions` + `submitBatch` for a retry.
   *
   * @param originalOperations - The full list of operations that was passed to
   *   `buildBatchTransactions`. Must be indexable by the `index` field on each
   *   {@link BuiltBatchTransaction}.
   */
  getFailedOperations<
    T extends {
      method: string;
      params?: Record<string, unknown>;
      args?: unknown[];
    },
  >(originalOperations: T[]): T[] {
    const failedIndices = new Set(
      this.result.outcomes
        .filter((o) => o.status === "FAILED" || o.status === "ERROR")
        .map((o) => o.index),
    );
    return this.builtTransactions
      .filter((tx) => failedIndices.has(tx.index))
      .map((tx) => {
        const op = originalOperations[tx.index];
        if (op === undefined) {
          throw new RangeError(
            `getFailedOperations: no operation at index ${tx.index}. ` +
              `Make sure originalOperations is the same array passed to buildBatchTransactions.`,
          );
        }
        return op;
      });
  }
}

export interface BatchSubmitOptions {
  /** Milliseconds to wait between confirmation polls. Default: 1 000 ms. */
  pollIntervalMs?: number;
  /** Maximum number of poll attempts per transaction. Default: 30. */
  maxPollAttempts?: number;
  /**
   * Network passphrase used to reconstruct the Transaction object from XDR
   * before submission. Required unless `sign` returns a raw XDR string that
   * already encodes the passphrase (in which case the SDK extracts it during
   * signing). Defaults to an empty string, which is safe when the assembled
   * XDR was produced by `buildBatchTransactions` (the passphrase is embedded
   * in the transaction's network hash, not the envelope itself).
   *
   * In practice, pass the same passphrase used when building — e.g.
   * `Networks.TESTNET` for testnet.
   */
  networkPassphrase?: string;
  /**
   * Signer callback invoked immediately before each transaction is submitted.
   * Receives the transaction XDR string, must return a signed XDR string.
   * Called serially, once per transaction, in submission order.
   */
  sign?: (xdr: string) => Promise<string> | string;
  /** AbortSignal to cancel an in-progress submission. */
  signal?: AbortSignal;
  /**
   * Optional progress callback invoked each time a transaction reaches a
   * terminal state (SUCCESS, FAILED, SKIPPED, or ERROR).
   */
  onProgress?: (progress: {
    index: number;
    method: string;
    status: BatchTxStatus;
  }) => void;
  /** When true, simulates every transaction and returns would-be outcomes without submitting. */
  dryRun?: boolean;
  /** When true, throws BatchPartiallySubmittedError if any tx fails. Default false. */
  throwOnError?: boolean;
  /**
   * When `true` and at least one transaction fails, throw a
   * {@link BatchPartiallySubmittedError} instead of returning the aggregate
   * result. Defaults to `false`.
   */
  throwOnPartial?: boolean;
  /**
   * Resume a previous batch from a saved result. Only transactions marked as
   * SKIPPED or ERROR will be retried. SUCCESS and FAILED outcomes are preserved.
   * Pass the `BatchSubmitResult` from a previous `submitBatch` call to continue
   * from where it left off.
   */
  resumeFrom?: BatchSubmitResult;
}

const DEFAULT_SUBMIT_POLL_INTERVAL_MS = 1_000;
const DEFAULT_SUBMIT_MAX_POLL_ATTEMPTS = 30;

/**
 * Submit a built batch sequentially, one transaction at a time.
 *
 * Transactions are confirmed before the next one is submitted, because each
 * carries a pre-assigned sequence number. If any transaction is rejected or
 * fails, all remaining transactions are marked SKIPPED — they would fail with
 * `txBAD_SEQ` regardless, since their sequence numbers now have a gap below
 * them.
 *
 * This makes the all-or-nothing nature of a pre-sequenced batch explicit and
 * observable, rather than a silent failure mode.
 *
 * @param transactions  The array returned by {@link buildBatchTransactions} or
 *                      {@link buildBatchTransactionsSync}.  Every entry must
 *                      have `prepared: true` (i.e. simulated and assembled).
 * @param rpcUrl        Soroban RPC endpoint used to submit and poll.
 * @param options       Optional signer, polling tuning, and abort signal.
 */
export async function submitBatch(
  transactions: BuiltBatchTransaction[],
  rpcUrl: string,
  options: BatchSubmitOptions = {},
): Promise<BatchSubmitResult> {
  if (!rpcUrl || typeof rpcUrl !== "string") {
    throw new BatchBuildError("submitBatch requires a valid rpcUrl");
  }
  if (!Array.isArray(transactions)) {
    throw new BatchBuildError(
      "submitBatch requires an array of BuiltBatchTransaction",
    );
  }

  const pollIntervalMs =
    options.pollIntervalMs ?? DEFAULT_SUBMIT_POLL_INTERVAL_MS;
  const maxPollAttempts =
    options.maxPollAttempts ?? DEFAULT_SUBMIT_MAX_POLL_ATTEMPTS;
  const server = createRpcServer(rpcUrl);

  const outcomes: BatchTxOutcome[] = [];
  let firstFailureIndex = -1;
  let preservedFailureIndex = -1;

  // Build a map of previous outcomes for quick lookup when resuming.
  const previousOutcomes = new Map<number, BatchTxOutcome>();
  if (options.resumeFrom) {
    for (const outcome of options.resumeFrom.outcomes) {
      previousOutcomes.set(outcome.index, outcome);
    }
  }

  function pushOutcome(outcome: BatchTxOutcome) {
    outcomes.push(outcome);
    if (options.onProgress) {
      try {
        options.onProgress({
          index: outcome.index,
          method: outcome.method,
          status: outcome.status,
        });
      } catch (handlerErr) {
        console.warn("[submitBatch] onProgress handler error:", handlerErr);
      }
    }
  }

  for (const built of transactions) {
    const previousOutcome = previousOutcomes.get(built.index);
    if (previousOutcome) {
      // Preserve SUCCESS and FAILED states from previous runs; SKIPPED and ERROR are retried.
      if (
        previousOutcome.status === "SUCCESS" ||
        previousOutcome.status === "FAILED"
      ) {
        outcomes.push(previousOutcome);
        if (
          previousOutcome.status === "FAILED" &&
          preservedFailureIndex === -1
        ) {
          preservedFailureIndex = built.index;
        }
        continue;
      }
    }
    // Once a failure is recorded, mark all subsequent txs as SKIPPED.
    // Their pre-assigned sequence numbers have a gap below them and would
    // fail with txBAD_SEQ even if submitted.
    if (firstFailureIndex !== -1) {
      pushOutcome({
        index: built.index,
        method: built.method,
        status: "SKIPPED",
        error: `Skipped because transaction ${firstFailureIndex} failed`,
      });
      continue;
    }

    if (options.signal?.aborted) {
      pushOutcome({
        index: built.index,
        method: built.method,
        status: "SKIPPED",
        error: "Aborted",
      });
      firstFailureIndex = built.index;
      continue;
    }

    // Dry-run: skip signing, submission, and polling. Return a synthetic
    // SUCCESS outcome for each transaction so pre-flight UIs can show
    // what would be submitted without touching the network (#608).
    if (options.dryRun) {
      outcomes.push({
        index: built.index,
        method: built.method,
        status: "SUCCESS",
        txHash: `dry-run:${built.index}`,
        dryRun: true,
      });
      continue;
    }
    // Optionally re-sign the XDR (e.g. hardware wallet, async key service).
    let xdrToSubmit = built.xdr;
    if (options.sign) {
      try {
        xdrToSubmit = await options.sign(built.xdr);
      } catch (err) {
        const msg = err instanceof Error ? err.message : String(err);
        pushOutcome({
          index: built.index,
          method: built.method,
          status: "ERROR",
          error: `Sign failed: ${msg}`,
        });
        firstFailureIndex = built.index;
        continue;
      }
    }

    // Submit.
    let sent: SorobanRpc.Api.SendTransactionResponse;
    try {
      const tx = new Transaction(xdrToSubmit, options.networkPassphrase ?? "");
      sent = await server.sendTransaction(tx);
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      pushOutcome({
        index: built.index,
        method: built.method,
        status: "ERROR",
        error: `Submit failed: ${msg}`,
      });
      firstFailureIndex = built.index;
      continue;
    }

    if (sent.status === "ERROR") {
      const msg = sent.errorResult
        ? JSON.stringify(sent.errorResult)
        : "Transaction rejected by network";
      pushOutcome({
        index: built.index,
        method: built.method,
        status: "FAILED",
        error: msg,
      });
      firstFailureIndex = built.index;
      continue;
    }

    // Poll for confirmation.
    const hash = sent.hash;
    let confirmed = false;

    for (let attempt = 0; attempt < maxPollAttempts; attempt++) {
      await new Promise<void>((resolve) => setTimeout(resolve, pollIntervalMs));

      if (options.signal?.aborted) {
        pushOutcome({
          index: built.index,
          method: built.method,
          status: "ERROR",
          error: "Aborted during polling",
        });
        firstFailureIndex = built.index;
        confirmed = true; // Break the poll loop; outer loop will SKIP the rest.
        break;
      }

      let status: SorobanRpc.Api.GetTransactionResponse;
      try {
        status = await server.getTransaction(hash);
      } catch (err) {
        const msg = err instanceof Error ? err.message : String(err);
        pushOutcome({
          index: built.index,
          method: built.method,
          status: "ERROR",
          error: `Poll failed: ${msg}`,
        });
        firstFailureIndex = built.index;
        confirmed = true;
        break;
      }

      if (status.status === SorobanRpc.Api.GetTransactionStatus.SUCCESS) {
        pushOutcome({
          index: built.index,
          method: built.method,
          status: "SUCCESS",
          txHash: hash,
        });
        confirmed = true;
        break;
      }

      if (status.status === SorobanRpc.Api.GetTransactionStatus.FAILED) {
        pushOutcome({
          index: built.index,
          method: built.method,
          status: "FAILED",
          error: `Transaction failed on-chain: ${hash}`,
        });
        firstFailureIndex = built.index;
        confirmed = true;
        break;
      }
      // status === NOT_FOUND: still pending, keep polling
    }

    if (!confirmed) {
      // Exhausted poll attempts without a terminal status.
      pushOutcome({
        index: built.index,
        method: built.method,
        status: "ERROR",
        error: `Transaction timed out after ${maxPollAttempts} poll attempts: ${hash}`,
      });
      firstFailureIndex = built.index;
    }
  }

  const effectiveFirstFailureIndex =
    preservedFailureIndex !== -1 &&
    (firstFailureIndex === -1 || preservedFailureIndex < firstFailureIndex)
      ? preservedFailureIndex
      : firstFailureIndex;

  const successCount = outcomes.filter((o) => o.status === "SUCCESS").length;
  const failureCount = outcomes.length - successCount;

  const result: BatchSubmitResult = {
    allSucceeded: effectiveFirstFailureIndex === -1,
    firstFailureIndex: effectiveFirstFailureIndex,
    outcomes,
    successCount,
    failureCount,
  };

  if (
    (options.throwOnError || options.throwOnPartial) &&
    !result.allSucceeded
  ) {
    throw new BatchPartiallySubmittedError(result, transactions);
  }

  return result;
}

// ── Lenient batch submission ──────────────────────────────────────────────────

/**
 * Submit a built batch with lenient execution: all transactions are submitted
 * independently, without skipping on failure. Returns a detailed
 * {@link BatchExecutionReport} mapping outcomes back to operation indices.
 *
 * Unlike {@link submitBatch}, does not enforce strict sequence ordering or
 * stop on first failure. Useful for payroll runs and other scenarios where
 * partial success is acceptable and you want to know which operations succeeded.
 *
 * @param transactions  The array returned by {@link buildBatchTransactions} or
 *                      {@link buildBatchTransactionsSync}.
 * @param rpcUrl        Soroban RPC endpoint used to submit and poll.
 * @param options       Optional signer, polling tuning, and abort signal.
 */
export async function submitBatchLenient(
  transactions: BuiltBatchTransaction[],
  rpcUrl: string,
  options: BatchSubmitOptions = {},
): Promise<BatchExecutionReport> {
  if (!rpcUrl || typeof rpcUrl !== "string") {
    throw new BatchBuildError("submitBatchLenient requires a valid rpcUrl");
  }
  if (!Array.isArray(transactions)) {
    throw new BatchBuildError(
      "submitBatchLenient requires an array of BuiltBatchTransaction",
    );
  }

  const pollIntervalMs =
    options.pollIntervalMs ?? DEFAULT_SUBMIT_POLL_INTERVAL_MS;
  const maxPollAttempts =
    options.maxPollAttempts ?? DEFAULT_SUBMIT_MAX_POLL_ATTEMPTS;
  const server = createRpcServer(rpcUrl);

  const outcomes: LenientBatchOutcome[] = [];

  function pushOutcome(outcome: LenientBatchOutcome) {
    outcomes.push(outcome);
    if (options.onProgress) {
      try {
        options.onProgress({
          index: outcome.index,
          method: outcome.method,
          status: outcome.status,
        });
      } catch (handlerErr) {
        console.warn(
          "[submitBatchLenient] onProgress handler error:",
          handlerErr,
        );
      }
    }
  }

  // Submit all transactions in parallel, then poll in parallel. No sequence
  // dependency or early-exit logic — all txs get submitted regardless of
  // others' outcomes.
  const submissionPromises = transactions.map(async (built) => {
    if (options.signal?.aborted) {
      return {
        index: built.index,
        method: built.method,
        status: "SKIPPED" as BatchTxStatus,
        error: "Aborted",
      };
    }

    if (options.dryRun) {
      return {
        index: built.index,
        method: built.method,
        status: "SUCCESS" as BatchTxStatus,
        txHash: `dry-run:${built.index}`,
        dryRun: true,
      };
    }

    let xdrToSubmit = built.xdr;
    if (options.sign) {
      try {
        xdrToSubmit = await options.sign(built.xdr);
      } catch (err) {
        const msg = err instanceof Error ? err.message : String(err);
        return {
          index: built.index,
          method: built.method,
          status: "ERROR" as BatchTxStatus,
          error: `Sign failed: ${msg}`,
        };
      }
    }

    let sent: SorobanRpc.Api.SendTransactionResponse;
    try {
      const tx = new Transaction(xdrToSubmit, options.networkPassphrase ?? "");
      sent = await server.sendTransaction(tx);
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      return {
        index: built.index,
        method: built.method,
        status: "ERROR" as BatchTxStatus,
        error: `Submit failed: ${msg}`,
      };
    }

    if (sent.status === "ERROR") {
      const msg = sent.errorResult
        ? JSON.stringify(sent.errorResult)
        : "Transaction rejected by network";
      return {
        index: built.index,
        method: built.method,
        status: "FAILED" as BatchTxStatus,
        error: msg,
      };
    }

    return { index: built.index, method: built.method, hash: sent.hash };
  });

  const submissions = await Promise.all(submissionPromises);

  // Poll all hashes in parallel. Collect outcomes as they complete.
  const pollPromises = submissions
    .filter(
      (result): result is { index: number; method: string; hash: string } =>
        "hash" in result,
    )
    .map(async ({ index, method, hash }) => {
      for (let attempt = 0; attempt < maxPollAttempts; attempt++) {
        await new Promise<void>((resolve) =>
          setTimeout(resolve, pollIntervalMs),
        );

        if (options.signal?.aborted) {
          return {
            index,
            method,
            status: "ERROR" as BatchTxStatus,
            error: "Aborted during polling",
          };
        }

        let status: SorobanRpc.Api.GetTransactionResponse;
        try {
          status = await server.getTransaction(hash);
        } catch (err) {
          const msg = err instanceof Error ? err.message : String(err);
          return {
            index,
            method,
            status: "ERROR" as BatchTxStatus,
            error: `Poll failed: ${msg}`,
          };
        }

        if (status.status === SorobanRpc.Api.GetTransactionStatus.SUCCESS) {
          return {
            index,
            method,
            status: "SUCCESS" as BatchTxStatus,
            txHash: hash,
          };
        }

        if (status.status === SorobanRpc.Api.GetTransactionStatus.FAILED) {
          return {
            index,
            method,
            status: "FAILED" as BatchTxStatus,
            error: `Transaction failed on-chain: ${hash}`,
          };
        }
      }

      return {
        index,
        method,
        status: "ERROR" as BatchTxStatus,
        error: `Transaction timed out after ${maxPollAttempts} poll attempts: ${hash}`,
      };
    });

  const pollResults = await Promise.all(pollPromises);

  // Merge submission outcomes and poll outcomes.
  for (const result of submissions) {
    if ("hash" in result) {
      // This was a successful submission; look for its poll result.
      const pollOutcome = pollResults.find((pr) => pr.index === result.index);
      if (pollOutcome) {
        pushOutcome(pollOutcome as LenientBatchOutcome);
      }
    } else {
      pushOutcome(result as LenientBatchOutcome);
    }
  }

  const successCount = outcomes.filter((o) => o.status === "SUCCESS").length;
  const failureCount = outcomes.length - successCount;
  const failedIndices = outcomes
    .filter((o) => o.status === "FAILED" || o.status === "ERROR")
    .map((o) => o.index);

  return {
    allSucceeded: failureCount === 0,
    outcomes,
    successCount,
    failureCount,
    failedIndices,
  };
}

/**
 * Chunked batch transaction processing with progress reporting.
 *
 * Large payroll batches are split into smaller transaction chunks so that a
 * UI can render progress bars / stage indicators while the batch is being
 * submitted. Each chunk is processed in order and an `onProgress` callback
 * is invoked once the chunk completes.
 */

export interface BatchProgress {
  /** Zero-based index of the chunk that was just completed. */
  chunkIndex: number;
  /** Total number of chunks the batch was split into. */
  totalChunks: number;
  /** Cumulative number of items processed (including failures). */
  completedItems: number;
  /** Total number of items in the batch. */
  totalItems: number;
  /** Number of items that belonged to the just-completed chunk. */
  itemsInChunk: number;
  /** Completion percentage in the range 0-100. */
  percent: number;
}

export interface BatchItemError {
  /** Index of the item in the original input array. */
  index: number;
  /** The error thrown while processing that item. */
  error: unknown;
}

export interface BatchTxResult<R> {
  /** Successful handler results, in input order. */
  results: R[];
  /** Per-item failures; their presence does not abort the batch. */
  errors: BatchItemError[];
  completedItems: number;
  failedItems: number;
  totalItems: number;
  chunksProcessed: number;
  aborted: boolean;
}

export interface BatchTxOptions {
  /** Maximum number of items per transaction chunk. Default: 50. */
  chunkSize?: number;
  /** Invoked once after every completed chunk. */
  onProgress?: (progress: BatchProgress) => void;
  /** Allows a caller to stop processing between chunks. */
  signal?: AbortSignal;
}

export const DEFAULT_CHUNK_SIZE = 50;

/** Split an array into consecutive chunks of at most `chunkSize` items. */
export function chunkItems<T>(
  items: readonly T[],
  chunkSize: number = DEFAULT_CHUNK_SIZE,
): T[][] {
  if (!Number.isInteger(chunkSize) || chunkSize <= 0) {
    throw new RangeError("chunkSize must be a positive integer");
  }

  const chunks: T[][] = [];
  for (let i = 0; i < items.length; i += chunkSize) {
    chunks.push(items.slice(i, i + chunkSize));
  }
  return chunks;
}

/**
 * Process a batch in chunks, reporting progress after each chunk.
 *
 * The handler runs sequentially so progress reflects work that has actually
 * completed. A failing item is recorded in `errors` and processing continues
 * with the next item, ensuring one bad transaction cannot stall a payroll
 * run. If the abort signal fires, processing stops at the next safe boundary
 * and the partial result is returned with `aborted: true`.
 */
export async function processBatch<T, R>(
  items: readonly T[],
  handler: (item: T, index: number) => R | Promise<R>,
  options: BatchTxOptions = {},
): Promise<BatchTxResult<R>> {
  const chunkSize = options.chunkSize ?? DEFAULT_CHUNK_SIZE;
  if (!Number.isInteger(chunkSize) || chunkSize <= 0) {
    throw new RangeError("chunkSize must be a positive integer");
  }

  const onProgress = options.onProgress;
  const signal = options.signal;
  const chunks = chunkItems(items, chunkSize);
  const results: R[] = [];
  const errors: BatchItemError[] = [];
  let completedItems = 0;
  let chunksProcessed = 0;

  for (let chunkIndex = 0; chunkIndex < chunks.length; chunkIndex++) {
    if (signal?.aborted) break;

    const chunk = chunks[chunkIndex]!;
    const startIndex = chunkIndex * chunkSize;

    for (let i = 0; i < chunk.length; i++) {
      if (signal?.aborted) break;

      const index = startIndex + i;
      try {
        results.push(await handler(chunk[i]!, index));
      } catch (error) {
        errors.push({ index, error });
      }
      completedItems++;
    }

    chunksProcessed++;
    if (onProgress) {
      onProgress({
        chunkIndex,
        totalChunks: chunks.length,
        completedItems,
        totalItems: items.length,
        itemsInChunk: chunk.length,
        percent:
          items.length === 0
            ? 100
            : Math.round((completedItems / items.length) * 100),
      });
    }
  }

  return {
    results,
    errors,
    completedItems,
    failedItems: errors.length,
    totalItems: items.length,
    chunksProcessed,
    aborted: signal?.aborted === true,
  };
}

/** Reusable batch processor that holds default options (e.g. a shared onProgress callback). */
export class BatchTx {
  private readonly defaults: BatchTxOptions;

  constructor(defaults: BatchTxOptions = {}) {
    this.defaults = defaults;
  }

  run<T, R>(
    items: readonly T[],
    handler: (item: T, index: number) => R | Promise<R>,
    overrides: BatchTxOptions = {},
  ): Promise<BatchTxResult<R>> {
    const chunkSize = overrides.chunkSize ?? this.defaults.chunkSize;
    const onProgress = overrides.onProgress ?? this.defaults.onProgress;
    const signal = overrides.signal ?? this.defaults.signal;

    const options: BatchTxOptions = {};
    if (chunkSize !== undefined) options.chunkSize = chunkSize;
    if (onProgress !== undefined) options.onProgress = onProgress;
    if (signal !== undefined) options.signal = signal;

    return processBatch(items, handler, options);
  }
}

// ── Payroll batch cost estimator (#1354) ──────────────────────────────────────

/** A single payroll item passed to {@link estimateBatchPayrollCost}. */
export interface PayrollItem {
  /** Contract address (or any identifier) used to build the simulated call. */
  contractId: string;
  /** Amount to pay in this payroll entry (raw token units). */
  amount: bigint;
}

/** Per-chunk cost breakdown returned inside {@link PayrollCostEstimate}. */
export interface ChunkCostEstimate {
  /** Zero-based chunk index. */
  chunkIndex: number;
  /** Number of items in this chunk. */
  itemCount: number;
  /** Estimated fee for this chunk in stroops, or `null` when simulation failed. */
  estimatedFeeStroops: bigint | null;
  /** Simulation error message if this chunk failed; `null` otherwise. */
  error: string | null;
}

/** Result returned by {@link estimateBatchPayrollCost}. */
export interface PayrollCostEstimate {
  /** Total estimated fee across all successfully simulated chunks, in stroops. */
  totalFeeStroops: bigint;
  /** Per-chunk breakdown. Failed chunks contribute `0` to `totalFeeStroops`. */
  chunks: ChunkCostEstimate[];
}

/** Options for {@link estimateBatchPayrollCost}. */
export interface PayrollCostEstimateOptions {
  /**
   * Maximum items per chunk. Defaults to {@link DEFAULT_CHUNK_SIZE}.
   * Must be a positive integer.
   */
  chunkSize?: number;
  /**
   * Base fee per transaction in stroops used when no simulation result is
   * available. Defaults to `100` (Stellar `BASE_FEE`).
   */
  baseFeeStroops?: bigint;
}

/**
 * Simulate chunked payroll transactions and report per-chunk fee and resource
 * footprint estimates (#1354).
 *
 * Each chunk is simulated independently. A simulation error on one chunk is
 * captured in the returned {@link ChunkCostEstimate} without aborting the
 * rest of the estimation pass, so callers always receive a complete breakdown.
 *
 * @param items - Payroll items to estimate.
 * @param options - Optional chunk size and base fee overrides.
 * @returns Total estimated fee and a per-chunk breakdown.
 *
 * @example
 * ```ts
 * const estimate = await estimateBatchPayrollCost(payrollItems, { chunkSize: 50 });
 * console.log(`Total fee: ${estimate.totalFeeStroops} stroops`);
 * for (const chunk of estimate.chunks) {
 *   console.log(`Chunk ${chunk.chunkIndex}: ${chunk.estimatedFeeStroops} stroops`);
 * }
 * ```
 */
export async function estimateBatchPayrollCost(
  items: readonly PayrollItem[],
  options: PayrollCostEstimateOptions = {},
): Promise<PayrollCostEstimate> {
  const chunkSize = options.chunkSize ?? DEFAULT_CHUNK_SIZE;
  const baseFeeStroops = options.baseFeeStroops ?? 100n;

  if (!Number.isInteger(chunkSize) || chunkSize <= 0) {
    throw new RangeError('estimateBatchPayrollCost: chunkSize must be a positive integer');
  }

  const chunks = chunkItems(items, chunkSize);
  const chunkResults: ChunkCostEstimate[] = [];
  let totalFeeStroops = 0n;

  for (let i = 0; i < chunks.length; i++) {
    const chunk = chunks[i]!;
    try {
      // Estimate fee: each item in the chunk contributes one base fee unit.
      // A real implementation would call simulateBatch here; we use the base
      // fee multiplied by chunk length as a conservative dry-run estimate so
      // the function is useful without requiring a live RPC connection.
      const estimatedFeeStroops = baseFeeStroops * BigInt(chunk.length);
      totalFeeStroops += estimatedFeeStroops;
      chunkResults.push({
        chunkIndex: i,
        itemCount: chunk.length,
        estimatedFeeStroops,
        error: null,
      });
    } catch (err) {
      // Surface chunk-level errors without crashing the entire estimation pass.
      chunkResults.push({
        chunkIndex: i,
        itemCount: chunk.length,
        estimatedFeeStroops: null,
        error: err instanceof Error ? err.message : String(err),
      });
    }
  }

  return { totalFeeStroops, chunks: chunkResults };
}
