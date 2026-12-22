/**
 * GovernorModule — DripGovernor config reads.
 */

import {
  Address,
  SorobanRpc,
  Transaction,
  nativeToScVal,
  xdr,
} from "@stellar/stellar-sdk";
import type { ConduitConfig, GovernorConfig } from "./types/index.js";
import type { Signer } from "./signer.js";
import type { SimulationResult } from "./builder.js";
import { ZERO_ADDR } from "./constants.js";
import { coalesceAsync } from "./coalesce-async.js";
import {
  buildContractCallTx,
  getServer,
  invokeContract,
  resolveFee,
  simulateReadOnly,
  scValToI128,
  scValToU32,
  scValToU64,
  NETWORK_PASSPHRASE,
  DEFAULT_RPC,
} from "./soroban.js";
import { SUPPORTED_NETWORKS, UnsupportedChainError } from "./errors.js";
import { isValidAddress } from "./utils.js";

/**
 * How long a `config` read is reused before re-simulating (#785).
 *
 * Governance parameters change only when a proposal passes, so the window
 * is a staleness budget rather than a correctness requirement. 30s is ~6
 * Stellar ledgers at the 5s close cadence, and matches the default
 * `negativeCacheTtlMs` so the two caches in this SDK fail fresh at the same
 * time. Override it with `ConduitConfig.governorConfigCacheTtlMs`, or set
 * `0` to disable caching.
 */
const GOVERNOR_CONFIG_CACHE_TTL_MS = 30_000;

/**
 * Validates proposal actions (targetConfig) before signing and submission.
 * Catches malformed governance payloads early to avoid wasting proposer fees.
 *
 * @throws {Error} If validation fails with a descriptive message.
 */
function validateProposalConfig(config: Record<string, unknown>): void {
  const errors: string[] = [];

  // Check that config is not empty
  if (!config || typeof config !== "object" || Array.isArray(config)) {
    throw new Error("Proposal targetConfig must be a non-empty object");
  }

  const entries = Object.entries(config);
  if (entries.length === 0) {
    throw new Error(
      "Proposal targetConfig must contain at least one parameter",
    );
  }

  // Validate each key-value pair
  for (const [key, value] of entries) {
    // Validate key is a non-empty string
    if (typeof key !== "string" || key.trim().length === 0) {
      errors.push(`Config key must be a non-empty string, got: ${String(key)}`);
      continue;
    }

    // Validate value is a serializable type
    if (value === null || value === undefined) {
      errors.push(`Config key "${key}": value cannot be null or undefined`);
      continue;
    }

    // Type checking for supported value types
    const valueType = typeof value;
    if (valueType === "number") {
      if (!Number.isFinite(value) || !Number.isSafeInteger(value)) {
        errors.push(
          `Config key "${key}": number value must be a safe integer, got: ${String(value)}`,
        );
      }
    } else if (valueType === "bigint") {
      // BigInts are valid, used for i128 encoding
    } else if (valueType === "string") {
      // Strings can be addresses or plain strings — try to validate as address
      if (value.length > 0) {
        // If it looks like a Stellar address (G or C prefix, 56 chars), validate it
        if (
          (value.startsWith("G") || value.startsWith("C")) &&
          value.length === 56
        ) {
          if (!isValidAddress(value)) {
            errors.push(
              `Config key "${key}": invalid Stellar address format, got: "${value}"`,
            );
          }
        }
        // Otherwise accept any non-empty string
      } else {
        errors.push(`Config key "${key}": string value cannot be empty`);
      }
    } else if (valueType === "boolean") {
      // Booleans are valid, nativeToScVal handles them
    } else if (valueType === "object") {
      // Objects (like xdr.ScVal) will be validated by nativeToScVal
      // but catch obviously wrong types
      if (
        !value ||
        (typeof value.constructor !== "undefined" &&
          value.constructor.name !== "Object")
      ) {
        // Allow xdr.ScVal or plain objects
        const constructorName = value?.constructor?.name ?? "unknown";
        if (
          !constructorName.includes("ScVal") &&
          constructorName !== "Object"
        ) {
          errors.push(
            `Config key "${key}": value is an unsupported type (${constructorName})`,
          );
        }
      }
    } else {
      errors.push(
        `Config key "${key}": value type "${valueType}" is not supported`,
      );
    }
  }

  if (errors.length > 0) {
    throw new Error(
      `Proposal targetConfig validation failed:\n  • ${errors.join("\n  • ")}`,
    );
  }
}

export class GovernorModule {
  private readonly rpcUrl: string;
  private readonly passphrase: string;
  private readonly governorId: string | undefined;
  private readonly callerAddr: string;
  private readonly network: ConduitConfig["network"];
  private readonly cfg: ConduitConfig;
  /**
   * Cached `config` read and the timestamp it goes stale at (#785). A single
   * entry is enough: a `GovernorModule` reads exactly one contract, so there
   * is only ever one key.
   */
  private configCache: { value: GovernorConfig; expiresAt: number } | undefined;
  private readonly configCacheTtlMs: number;
  /**
   * In-flight `config` fetches, keyed by the constant `'config'`. Coalesces
   * the burst of calls a TTL cache produces the moment its entry expires —
   * without it, N concurrent callers all miss at once and N simulations go
   * out. Reuses {@link coalesceAsync} (the same helper `soroban.ts` uses for
   * token decimals), which evicts a rejection so the next caller retries.
   *
   * Entries are released as soon as the shared fetch settles, because
   * `coalesceAsync` only evicts on rejection and a retained *fulfilled*
   * promise would pin the first result past its TTL. An in-flight entry is
   * therefore always a fetch that has not completed yet.
   */
  private readonly inFlightConfig = new Map<string, Promise<GovernorConfig>>();

  // Unlike FactoryModule (a hard prerequisite for virtually all StreamsModule
  // methods), GovernorModule is orthogonal to stream operations — a caller
  // using only client.streams shouldn't be forced to supply a
  // governorAddress they'll never touch. ConduitClient constructs this
  // module unconditionally, so the missing-address check has to be deferred
  // to first actual use (getConfig()) rather than thrown in the constructor.
  constructor(cfg: ConduitConfig) {
    // Guard against direct construction with an unsupported network, which
    // would bypass the ConduitClient validation gate (fixes #157).
    if (!(SUPPORTED_NETWORKS as readonly string[]).includes(cfg.network)) {
      throw new UnsupportedChainError(cfg.network);
    }
    this.rpcUrl = cfg.rpcUrl ?? DEFAULT_RPC[cfg.network];
    this.passphrase = NETWORK_PASSPHRASE[cfg.network];
    this.governorId = cfg.governorAddress;
    this.callerAddr = cfg.keypair?.publicKey() ?? ZERO_ADDR;
    this.network = cfg.network;
    this.cfg = cfg;
    this.configCacheTtlMs =
      cfg.governorConfigCacheTtlMs ?? GOVERNOR_CONFIG_CACHE_TTL_MS;
  }

  /**
   * Fetch the current protocol config from the DripGovernor contract.
   *
   * The result is cached for `governorConfigCacheTtlMs` (default 30s) —
   * governance parameters only change when a proposal passes, so a polling
   * dashboard should not pay a simulation per tick for data that is almost
   * always unchanged (#785). Concurrent misses share a single simulation,
   * and a failed one is never cached.
   *
   * Each caller receives its own object, so mutating a result (e.g. holding
   * a locally-adjusted copy) cannot change what the next caller sees. Call
   * {@link clearConfigCache} to force the next call to re-simulate, or set
   * `governorConfigCacheTtlMs: 0` to disable caching outright.
   *
   * @param signal - Abort signal; rejects with an `AbortError` if already
   *   aborted. The signal gates *this* call only — it never aborts an
   *   in-flight simulation that other concurrent callers are also awaiting.
   */
  async getConfig(signal?: AbortSignal): Promise<GovernorConfig> {
    if (signal?.aborted) throw new DOMException("Aborted", "AbortError");
    if (!this.governorId) {
      throw new Error(
        `ConduitConfig.governorAddress is required (no default DripGovernor is known for network "${this.network}").`,
      );
    }

    const cached = this.configCache;
    if (cached && Date.now() < cached.expiresAt) {
      return { ...cached.value };
    }

    const value = await coalesceAsync(
      this.inFlightConfig,
      "config",
      async () => {
        const tx = await buildContractCallTx(
          this.rpcUrl,
          this.passphrase,
          this.callerAddr,
          this.governorId!,
          "config",
          [],
        );
        const val = await simulateReadOnly(this.rpcUrl, this.passphrase, tx);
        const parsed = parseGovernorConfig(val);
        // Stamped on completion, so the TTL bounds staleness from the moment
        // the data was actually read rather than from when the call started.
        // A TTL of 0 (or less) yields an entry that is never fresh again, so
        // caching is effectively off without a separate code path.
        this.configCache = {
          value: parsed,
          expiresAt: Date.now() + this.configCacheTtlMs,
        };
        return parsed;
      },
    );

    // `coalesceAsync` holds on to a *fulfilled* promise, which would pin the
    // first result forever and defeat the TTL. Release the entry once the
    // shared fetch has settled (callers already awaiting it keep their
    // reference); a rejection was already evicted by `coalesceAsync` itself.
    this.inFlightConfig.delete("config");

    return { ...value };
  }

  /** Drop the cached `config` read so the next {@link getConfig} re-simulates. */
  clearConfigCache(): void {
    this.configCache = undefined;
  }

  /** Fetch active governance proposals from the DripGovernor contract. */
  async getProposals(): Promise<GovernorProposal[]> {
    if (!this.governorId) {
      throw new Error(
        `ConduitConfig.governorAddress is required (no default DripGovernor is known for network "${this.network}").`,
      );
    }
    const tx = await buildContractCallTx(
      this.rpcUrl,
      this.passphrase,
      this.callerAddr,
      this.governorId,
      "getProposals",
      [],
    );
    const val = await simulateReadOnly(this.rpcUrl, this.passphrase, tx);
    return parseGovernorProposals(val);
  }

  /**
   * Execute several approved proposals, e.g. to apply a multi-step parameter
   * change (pause threshold and fee bps) in one call.
   *
   * Soroban allows only one `invoke_host_function` operation per transaction,
   * so this cannot be a single atomic transaction: each proposal is submitted
   * as its own transaction, one at a time, in the order given. Submitting
   * sequentially also keeps the caller's sequence numbers valid (the same
   * reason `StreamsModule.batchWithdraw` is sequential). Results are reported
   * per proposal, so a failure does not hide the outcome of the others.
   *
   * Because later proposals may depend on earlier ones, pass
   * `{ stopOnError: true }` to halt at the first failure; the remaining
   * proposals are then reported as skipped rather than submitted.
   *
   * @param proposalIds - Proposal ids to execute. Duplicates are rejected.
   * @param options.signal - Abort signal, checked before each submission.
   * @throws if no signer is configured, `proposalIds` is empty, or an id is
   *   not a non-negative safe integer / is duplicated.
   */
  async executeMultipleProposals(
    proposalIds: number[],
    options: ExecuteProposalsOptions = {},
  ): Promise<ExecuteProposalResult[]> {
    if (!this.governorId) {
      throw new Error(
        `ConduitConfig.governorAddress is required (no default DripGovernor is known for network "${this.network}").`,
      );
    }
    if (!Array.isArray(proposalIds) || proposalIds.length === 0) {
      throw new Error("proposalIds must be a non-empty array");
    }
    const seen = new Set<number>();
    for (const id of proposalIds) {
      if (!Number.isSafeInteger(id) || id < 0) {
        throw new Error(
          `Invalid proposal id ${String(id)}: must be a non-negative integer`,
        );
      }
      if (seen.has(id)) throw new Error(`Duplicate proposal id ${id}`);
      seen.add(id);
    }

    const signer = this.resolveSigner();
    const caller = await this.resolveCaller();
    const fee = resolveFee(this.cfg);
    const polling = {
      ...(this.cfg.confirmationPollIntervalMs !== undefined && {
        pollIntervalMs: this.cfg.confirmationPollIntervalMs,
      }),
      ...(this.cfg.confirmationMaxAttempts !== undefined && {
        maxAttempts: this.cfg.confirmationMaxAttempts,
      }),
    };

    const results: ExecuteProposalResult[] = [];
    let halted = false;
    for (const proposalId of proposalIds) {
      if (halted) {
        results.push({
          proposalId,
          success: false,
          skipped: true,
          error: new Error("Skipped after an earlier proposal failed"),
        });
        continue;
      }
      try {
        if (options.signal?.aborted)
          throw new DOMException("Aborted", "AbortError");
        const tx = await buildContractCallTx(
          this.rpcUrl,
          this.passphrase,
          caller,
          this.governorId,
          "execute",
          [nativeToScVal(BigInt(proposalId), { type: "u64" })],
          fee,
        );
        const txHash = await invokeContract(
          this.rpcUrl,
          this.passphrase,
          signer,
          tx,
          polling,
        );
        results.push({ proposalId, success: true, txHash });
      } catch (err) {
        // DOMException (AbortError) is not an `Error` subclass in every runtime.
        const error =
          err instanceof Error ||
          (typeof err === "object" && err !== null && "message" in err)
            ? (err as Error)
            : new Error(String(err));
        results.push({ proposalId, success: false, error });
        if (options.stopOnError) halted = true;
      }
    }
    return results;
  }

  /**
   * Preview executing `proposalId` before voting on it (#1088).
   *
   * Simulates the governor's `execute` call through Soroban RPC and returns
   * its resource cost and the raw simulation (footprint, auth, events, return
   * value). Nothing is signed or submitted, so no wallet prompt is triggered,
   * and no credentials are required.
   *
   * @throws {Error} If no governor address is configured, the id is invalid,
   *   or the simulation fails — i.e. the execution payload would revert.
   */
  async simulateProposalExecution(
    proposalId: number,
  ): Promise<SimulationResult> {
    if (!this.governorId) {
      throw new Error(
        `ConduitConfig.governorAddress is required (no default DripGovernor is known for network "${this.network}").`,
      );
    }
    if (!Number.isSafeInteger(proposalId) || proposalId < 0) {
      throw new Error(
        `Invalid proposal id ${String(proposalId)}: must be a non-negative integer`,
      );
    }

    const { wallet, signer, keypair } = this.cfg;
    const caller =
      wallet || signer || keypair
        ? await this.resolveCaller()
        : this.callerAddr;
    const tx = await buildContractCallTx(
      this.rpcUrl,
      this.passphrase,
      caller,
      this.governorId,
      "execute",
      [nativeToScVal(BigInt(proposalId), { type: "u64" })],
      resolveFee(this.cfg),
    );
    const sim = await getServer(this.rpcUrl).simulateTransaction(tx);
    if (SorobanRpc.Api.isSimulationError(sim)) {
      throw new Error(
        `Proposal ${proposalId} execution simulation failed: ${sim.error}`,
      );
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
   * Create a new governance proposal (#1352).
   *
   * Submits a proposal to the DripGovernor contract with the specified
   * description and target configuration. The proposal will enter the Pending
   * state and transition to Active after the voting delay period.
   *
   * Validates proposal actions (targetConfig) before signing to catch malformed
   * governance payloads early and avoid wasting proposer fees.
   *
   * @param description - Human-readable proposal description.
   * @param targetConfig - Configuration changes to apply if the proposal passes.
   * @param signal - Abort signal, checked before submission.
   * @returns Transaction hash of the submitted proposal creation.
   * @throws {Error} If no signer is configured, no governor address is set,
   *   or targetConfig validation fails.
   */
  async createProposal(
    description: string,
    targetConfig: Record<string, unknown>,
    signal?: AbortSignal,
  ): Promise<string> {
    if (signal?.aborted) throw new DOMException("Aborted", "AbortError");
    if (!this.governorId) {
      throw new Error(
        `ConduitConfig.governorAddress is required (no default DripGovernor is known for network "${this.network}").`,
      );
    }

    // Validate proposal configuration before wallet prompting
    validateProposalConfig(targetConfig);

    const signer = this.resolveSigner();
    const caller = await this.resolveCaller();
    const fee = resolveFee(this.cfg);
    const polling = {
      ...(this.cfg.confirmationPollIntervalMs !== undefined && {
        pollIntervalMs: this.cfg.confirmationPollIntervalMs,
      }),
      ...(this.cfg.confirmationMaxAttempts !== undefined && {
        maxAttempts: this.cfg.confirmationMaxAttempts,
      }),
    };

    // Convert targetConfig to ScVal map
    const configEntries = Object.entries(targetConfig).map(([key, value]) => {
      let scVal: xdr.ScVal;
      if (typeof value === "number") {
        scVal = nativeToScVal(value, { type: "u32" });
      } else if (typeof value === "bigint") {
        scVal = nativeToScVal(value, { type: "i128" });
      } else if (typeof value === "string") {
        // Try to parse as address first
        try {
          scVal = Address.fromString(value).toScVal();
        } catch {
          scVal = nativeToScVal(value, { type: "string" });
        }
      } else {
        scVal = nativeToScVal(value);
      }
      return new xdr.ScMapEntry({
        key: nativeToScVal(key, { type: "symbol" }),
        val: scVal,
      });
    });

    const tx = await buildContractCallTx(
      this.rpcUrl,
      this.passphrase,
      caller,
      this.governorId,
      "propose",
      [
        nativeToScVal(description, { type: "string" }),
        xdr.ScVal.scvMap(configEntries),
      ],
      fee,
    );

    return invokeContract(this.rpcUrl, this.passphrase, signer, tx, polling);
  }

  /**
   * Cast a vote on a governance proposal (#1352).
   *
   * Submits a vote (For, Against, or Abstain) on an active proposal. The
   * proposal must be in the Active state and within its voting period.
   *
   * @param proposalId - ID of the proposal to vote on.
   * @param vote - Vote type (For, Against, or Abstain).
   * @param signal - Abort signal, checked before submission.
   * @returns Transaction hash of the submitted vote.
   * @throws {Error} If no signer is configured, no governor address is set,
   *   or the proposal ID is invalid.
   */
  async castVote(
    proposalId: number,
    vote: VoteType,
    signal?: AbortSignal,
  ): Promise<string> {
    if (signal?.aborted) throw new DOMException("Aborted", "AbortError");
    if (!this.governorId) {
      throw new Error(
        `ConduitConfig.governorAddress is required (no default DripGovernor is known for network "${this.network}").`,
      );
    }
    if (!Number.isSafeInteger(proposalId) || proposalId < 0) {
      throw new Error(
        `Invalid proposal id ${String(proposalId)}: must be a non-negative integer`,
      );
    }
    if (![VoteType.For, VoteType.Against, VoteType.Abstain].includes(vote)) {
      throw new Error(
        `Invalid vote type ${vote}: must be VoteType.For, Against, or Abstain`,
      );
    }

    const signer = this.resolveSigner();
    const caller = await this.resolveCaller();
    const fee = resolveFee(this.cfg);
    const polling = {
      ...(this.cfg.confirmationPollIntervalMs !== undefined && {
        pollIntervalMs: this.cfg.confirmationPollIntervalMs,
      }),
      ...(this.cfg.confirmationMaxAttempts !== undefined && {
        maxAttempts: this.cfg.confirmationMaxAttempts,
      }),
    };

    const tx = await buildContractCallTx(
      this.rpcUrl,
      this.passphrase,
      caller,
      this.governorId,
      "castVote",
      [
        nativeToScVal(BigInt(proposalId), { type: "u64" }),
        nativeToScVal(vote, { type: "u32" }),
      ],
      fee,
    );

    return invokeContract(this.rpcUrl, this.passphrase, signer, tx, polling);
  }

  /**
   * Queue a succeeded proposal for execution (#1353).
   *
   * Moves a proposal from Succeeded state into the timelock queue. The
   * proposal must have passed and not already be queued. After the timelock
   * delay elapses, the proposal can be executed via {@link executeProposal}.
   *
   * @param proposalId - ID of the proposal to queue.
   * @param signal - Abort signal, checked before submission.
   * @returns Transaction hash of the queue operation.
   * @throws {Error} If no signer is configured, no governor address is set,
   *   or the proposal ID is invalid.
   */
  async queueProposal(
    proposalId: number,
    signal?: AbortSignal,
  ): Promise<string> {
    if (signal?.aborted) throw new DOMException("Aborted", "AbortError");
    if (!this.governorId) {
      throw new Error(
        `ConduitConfig.governorAddress is required (no default DripGovernor is known for network "${this.network}").`,
      );
    }
    if (!Number.isSafeInteger(proposalId) || proposalId < 0) {
      throw new Error(
        `Invalid proposal id ${String(proposalId)}: must be a non-negative integer`,
      );
    }

    const signer = this.resolveSigner();
    const caller = await this.resolveCaller();
    const fee = resolveFee(this.cfg);
    const polling = {
      ...(this.cfg.confirmationPollIntervalMs !== undefined && {
        pollIntervalMs: this.cfg.confirmationPollIntervalMs,
      }),
      ...(this.cfg.confirmationMaxAttempts !== undefined && {
        maxAttempts: this.cfg.confirmationMaxAttempts,
      }),
    };

    const tx = await buildContractCallTx(
      this.rpcUrl,
      this.passphrase,
      caller,
      this.governorId,
      "queue",
      [nativeToScVal(BigInt(proposalId), { type: "u64" })],
      fee,
    );

    return invokeContract(this.rpcUrl, this.passphrase, signer, tx, polling);
  }

  /**
   * Execute a queued proposal after the timelock delay (#1353).
   *
   * Applies the configuration changes specified in the proposal. The proposal
   * must be queued and the timelock delay must have elapsed. This method
   * checks timelock readiness before submission.
   *
   * @param proposalId - ID of the proposal to execute.
   * @param signal - Abort signal, checked before submission.
   * @returns Transaction hash of the execution.
   * @throws {Error} If no signer is configured, no governor address is set,
   *   the proposal ID is invalid, or the timelock delay has not elapsed.
   */
  async executeProposal(
    proposalId: number,
    signal?: AbortSignal,
  ): Promise<string> {
    if (signal?.aborted) throw new DOMException("Aborted", "AbortError");
    if (!this.governorId) {
      throw new Error(
        `ConduitConfig.governorAddress is required (no default DripGovernor is known for network "${this.network}").`,
      );
    }
    if (!Number.isSafeInteger(proposalId) || proposalId < 0) {
      throw new Error(
        `Invalid proposal id ${String(proposalId)}: must be a non-negative integer`,
      );
    }

    // Check timelock readiness before attempting execution
    const isReady = await this.isProposalReadyForExecution(proposalId);
    if (!isReady) {
      throw new Error(
        `Proposal ${proposalId} is not ready for execution. It must be queued and the timelock delay must have elapsed.`,
      );
    }

    const signer = this.resolveSigner();
    const caller = await this.resolveCaller();
    const fee = resolveFee(this.cfg);
    const polling = {
      ...(this.cfg.confirmationPollIntervalMs !== undefined && {
        pollIntervalMs: this.cfg.confirmationPollIntervalMs,
      }),
      ...(this.cfg.confirmationMaxAttempts !== undefined && {
        maxAttempts: this.cfg.confirmationMaxAttempts,
      }),
    };

    const tx = await buildContractCallTx(
      this.rpcUrl,
      this.passphrase,
      caller,
      this.governorId,
      "execute",
      [nativeToScVal(BigInt(proposalId), { type: "u64" })],
      fee,
    );

    return invokeContract(this.rpcUrl, this.passphrase, signer, tx, polling);
  }

  /**
   * Check if a proposal is ready for execution (#1353).
   *
   * Queries the governor contract to determine if a proposal has been queued
   * and its timelock delay has elapsed. This is a read-only check that does
   * not require signing credentials.
   *
   * @param proposalId - ID of the proposal to check.
   * @returns True if the proposal can be executed, false otherwise.
   * @throws {Error} If no governor address is configured or the proposal ID is invalid.
   */
  async isProposalReadyForExecution(proposalId: number): Promise<boolean> {
    if (!this.governorId) {
      throw new Error(
        `ConduitConfig.governorAddress is required (no default DripGovernor is known for network "${this.network}").`,
      );
    }
    if (!Number.isSafeInteger(proposalId) || proposalId < 0) {
      throw new Error(
        `Invalid proposal id ${String(proposalId)}: must be a non-negative integer`,
      );
    }

    try {
      const tx = await buildContractCallTx(
        this.rpcUrl,
        this.passphrase,
        this.callerAddr,
        this.governorId,
        "isReadyForExecution",
        [nativeToScVal(BigInt(proposalId), { type: "u64" })],
      );
      const val = await simulateReadOnly(this.rpcUrl, this.passphrase, tx);
      return val.switch().name === "scvBool" ? val.b() : false;
    } catch {
      // If the method doesn't exist on the contract, fall back to false
      return false;
    }
  }

  /**
   * Compute the execution readiness status for a queued proposal (#1353).
   *
   * Returns detailed timelock information: whether a proposal can be executed
   * now, how many seconds remain until execution is allowed, and the exact
   * Unix timestamp when execution becomes available. This standardizes timelock
   * status across CLI tools and UI dashboards.
   *
   * The computation requires fetching the governor config (to get the timelock
   * delay) and querying the contract for the proposal's queued timestamp.
   * Results are only meaningful for proposals in the queued state; already-executed
   * or pending proposals will return `canExecute: false`.
   *
   * @param proposalId - ID of the proposal to check.
   * @param signal - Abort signal; rejects with an `AbortError` if already aborted.
   * @returns Status object with execution readiness and countdown.
   * @throws {Error} If no governor address is configured, the proposal ID is invalid,
   *   or contract queries fail.
   *
   * @example
   * ```ts
   * const status = await client.governor.getProposalExecutionStatus(42);
   * if (status.canExecute) {
   *   console.log('Ready to execute now');
   * } else {
   *   console.log(`Execute available in ${status.secondsRemaining}s`);
   * }
   * ```
   */
  async getProposalExecutionStatus(
    proposalId: number,
    signal?: AbortSignal,
  ): Promise<ProposalExecutionStatus> {
    if (signal?.aborted) throw new DOMException("Aborted", "AbortError");
    if (!this.governorId) {
      throw new Error(
        `ConduitConfig.governorAddress is required (no default DripGovernor is known for network "${this.network}").`,
      );
    }
    if (!Number.isSafeInteger(proposalId) || proposalId < 0) {
      throw new Error(
        `Invalid proposal id ${String(proposalId)}: must be a non-negative integer`,
      );
    }

    try {
      // Fetch governor config to get timelock delay
      const config = await this.getConfig(signal);
      const timelockDelay = config.timelockDelay ?? 0;

      // Query contract for proposal's queued timestamp
      const tx = await buildContractCallTx(
        this.rpcUrl,
        this.passphrase,
        this.callerAddr,
        this.governorId,
        "getProposalQueuedTime",
        [nativeToScVal(BigInt(proposalId), { type: "u64" })],
      );
      const val = await simulateReadOnly(this.rpcUrl, this.passphrase, tx);

      let queuedTime: number = 0;
      if (val.switch().name === "scvU64") {
        queuedTime = Number(val.u64());
      }

      // Calculate execution readiness
      const now = Math.floor(Date.now() / 1000);
      const expiresAt = queuedTime + timelockDelay;
      const secondsRemaining = Math.max(0, expiresAt - now);
      const canExecute = secondsRemaining === 0;

      return {
        canExecute,
        secondsRemaining,
        expiresAt,
      };
    } catch (err) {
      // If the contract method doesn't exist or proposal is not queued,
      // return a not-ready status
      const now = Math.floor(Date.now() / 1000);
      return {
        canExecute: false,
        secondsRemaining: 0,
        expiresAt: now,
      };
    }
  }

  private resolveSigner(): Signer {
    const { wallet, signer, keypair } = this.cfg;
    if (wallet) {
      const passphrase = this.passphrase;
      return {
        publicKey: () => {
          throw new Error("use wallet.getPublicKey()");
        },
        sign: async (tx) => {
          const signed = await wallet.signTransaction(tx, {
            networkPassphrase: passphrase,
          });
          if (signed == null)
            throw new Error(
              "Wallet adapter signTransaction returned null or undefined",
            );
          return typeof signed === "string"
            ? new Transaction(signed, passphrase)
            : signed;
        },
      };
    }
    if (signer) return signer;
    if (keypair) {
      return {
        publicKey: () => keypair.publicKey(),
        sign: (tx) => {
          tx.sign(keypair);
        },
      };
    }
    throw new Error(
      "keypair, wallet adapter, or signer is required for mutating operations",
    );
  }

  private async resolveCaller(): Promise<string> {
    const { wallet, signer, keypair } = this.cfg;
    if (wallet) return wallet.getPublicKey();
    if (signer) return signer.publicKey();
    if (keypair) return keypair.publicKey();
    throw new Error(
      "keypair, wallet adapter, or signer is required for mutating operations",
    );
  }
}

/**
 * On-chain proposal state as returned by the governor contract (#860).
 *
 * Note: this is the contract's raw state enum. It is distinct from the coarser
 * {@link GovernorProposal.status} string returned by `getProposals()`.
 */
export enum ProposalState {
  Pending = 0,
  Active = 1,
  Defeated = 2,
  Succeeded = 3,
}

const PROPOSAL_STATE_LABELS: Record<ProposalState, string> = {
  [ProposalState.Pending]: "Pending",
  [ProposalState.Active]: "Active",
  [ProposalState.Defeated]: "Defeated",
  [ProposalState.Succeeded]: "Succeeded",
};

/**
 * Narrows a raw contract value (number, bigint, or numeric string) to a
 * {@link ProposalState}. Returns `undefined` for anything that is not a known state.
 */
export function parseProposalState(value: unknown): ProposalState | undefined {
  let n: number;
  if (typeof value === "number") n = value;
  else if (typeof value === "bigint") n = Number(value);
  else if (typeof value === "string" && value.trim() !== "") n = Number(value);
  else return undefined;
  return Number.isInteger(n) && n in PROPOSAL_STATE_LABELS
    ? (n as ProposalState)
    : undefined;
}

/**
 * Human-readable label for a raw proposal state, suitable for UI badges.
 * Unknown values render as `Unknown` rather than throwing.
 */
export function formatProposalState(state: number): string {
  const parsed = parseProposalState(state);
  return parsed === undefined ? "Unknown" : PROPOSAL_STATE_LABELS[parsed];
}

/** A proposal's voting window in ledger sequences, as used by {@link isVotingActive}. */
export interface ProposalDetails {
  /** First ledger on which votes are accepted. */
  startLedger: number;
  /** Last ledger on which votes are accepted (inclusive). */
  endLedger: number;
  /** On-chain state, when known. Anything other than `Active` is never votable. */
  state?: ProposalState;
}

/**
 * Whether `proposal` can receive votes at `currentLedger` (#1087): the ledger
 * is inside `[startLedger, endLedger]` and, when `state` is given, the
 * contract reports the proposal as `Active`. A malformed window (negative or
 * non-integer ledgers, or `endLedger < startLedger`) is never active.
 *
 * @throws {RangeError} If `currentLedger` is not a non-negative integer.
 */
export function isVotingActive(
  proposal: ProposalDetails,
  currentLedger: number,
): boolean {
  if (!Number.isSafeInteger(currentLedger) || currentLedger < 0) {
    throw new RangeError("currentLedger must be a non-negative integer");
  }
  const { startLedger, endLedger, state } = proposal;
  if (
    !Number.isSafeInteger(startLedger) ||
    !Number.isSafeInteger(endLedger) ||
    startLedger < 0 ||
    endLedger < startLedger
  ) {
    return false;
  }
  if (state !== undefined && state !== ProposalState.Active) return false;
  return currentLedger >= startLedger && currentLedger <= endLedger;
}

export interface ExecuteProposalsOptions {
  /** Halt at the first failed proposal; later ones are reported as skipped. Default `false`. */
  stopOnError?: boolean;
  /** Abort signal, checked before each submission. */
  signal?: AbortSignal;
}

export interface ExecuteProposalResult {
  proposalId: number;
  success: boolean;
  /** Transaction hash, present when `success` is true. */
  txHash?: string;
  /** Failure reason, present when `success` is false. */
  error?: Error;
  /** True when not attempted because `stopOnError` halted the run. */
  skipped?: boolean;
}

/**
 * Execution readiness status for a queued proposal.
 * Computed from proposal queued timestamp and governor timelock config.
 */
export interface ProposalExecutionStatus {
  /** True if the proposal can be executed (timelock has elapsed). */
  canExecute: boolean;
  /** Seconds remaining until execution is available; 0 if `canExecute` is true. */
  secondsRemaining: number;
  /** Unix timestamp (seconds) when execution becomes available. */
  expiresAt: number;
}

export interface GovernorProposal {
  id: string;
  description: string;
  targetConfig: Record<string, unknown>;
  status: "active" | "passed" | "failed" | "pending";
  proposer: string;
  startTime: number;
  endTime: number;
  votesFor: bigint;
  votesAgainst: bigint;
}

/**
 * Vote type for casting votes on governance proposals.
 */
export enum VoteType {
  /** Vote in favor of the proposal */
  For = 0,
  /** Vote against the proposal */
  Against = 1,
  /** Abstain from voting (counted for quorum but not for/against) */
  Abstain = 2,
}

function parseGovernorConfig(val: xdr.ScVal): GovernorConfig {
  const entries = val.map() ?? [];
  const m: Record<string, xdr.ScVal> = {};
  for (const e of entries) {
    const k =
      e.key().sym()?.toString("utf8") ?? e.key().str()?.toString("utf8") ?? "";
    m[k] = e.val();
  }
  return {
    feeBps: m["fee_bps"] ? scValToU32(m["fee_bps"]) : 0,
    minDurationSeconds: m["min_duration_seconds"]
      ? Number(scValToU64(m["min_duration_seconds"]))
      : 0,
    maxDurationSeconds: m["max_duration_seconds"]
      ? Number(scValToU64(m["max_duration_seconds"]))
      : 0,
    maxRatePerSecond: m["max_rate_per_second"]
      ? scValToI128(m["max_rate_per_second"])
      : 0n,
    ...(m["fee_recipient"]
      ? { feeRecipient: Address.fromScVal(m["fee_recipient"]).toString() }
      : {}),
    ...(m["factory_address"]
      ? { factoryAddress: Address.fromScVal(m["factory_address"]).toString() }
      : {}),
    ...(m["voting_delay"]
      ? { votingDelay: Number(scValToU64(m["voting_delay"])) }
      : {}),
    ...(m["voting_period"]
      ? { votingPeriod: Number(scValToU64(m["voting_period"])) }
      : {}),
    ...(m["timelock_delay"]
      ? { timelockDelay: Number(scValToU64(m["timelock_delay"])) }
      : {}),
    ...(m["proposal_threshold"]
      ? { proposalThreshold: scValToI128(m["proposal_threshold"]) }
      : {}),
  };
}

function parseGovernorProposals(val: xdr.ScVal): GovernorProposal[] {
  const arr = val.vec() ?? [];
  return arr.map((entry) => {
    const m: Record<string, xdr.ScVal> = {};
    const entries = entry.map() ?? [];
    for (const e of entries) {
      const k =
        e.key().sym()?.toString("utf8") ??
        e.key().str()?.toString("utf8") ??
        "";
      m[k] = e.val();
    }
    const statusVal = m["status"];
    const statusValNum =
      statusVal?.switch().name === "scvU32" ? statusVal.u32() : undefined;
    const status: GovernorProposal["status"] = (() => {
      switch (statusValNum) {
        case 0:
          return "pending";
        case 1:
          return "active";
        case 2:
          return "passed";
        case 3:
          return "failed";
        default:
          return "pending";
      }
    })();
    const descriptionVal = m["description"];
    const description =
      descriptionVal?.switch().name === "scvString"
        ? (descriptionVal.str()?.toString("utf8") ?? "")
        : "";
    return {
      id: m["id"] ? scValToU64(m["id"]).toString() : "0",
      description,
      targetConfig: m["target_config"]
        ? parseGovernorConfig(m["target_config"])
        : {},
      status,
      proposer: m["proposer"]
        ? Address.fromScVal(m["proposer"]).toString()
        : "",
      startTime: m["start_time"] ? Number(scValToU64(m["start_time"])) : 0,
      endTime: m["end_time"] ? Number(scValToU64(m["end_time"])) : 0,
      votesFor: m["votes_for"] ? scValToI128(m["votes_for"]) : 0n,
      votesAgainst: m["votes_against"] ? scValToI128(m["votes_against"]) : 0n,
    };
  });
}
