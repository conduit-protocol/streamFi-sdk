/**
 * GovernorModule — DripGovernor config reads.
 */

import { Address, SorobanRpc, Transaction, nativeToScVal, xdr } from '@stellar/stellar-sdk';
import type { ConduitConfig, GovernorConfig } from './types/index.js';
import type { Signer } from './signer.js';
import { ZERO_ADDR } from './constants.js';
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
} from './soroban.js';
import { SUPPORTED_NETWORKS, UnsupportedChainError } from './errors.js';

export class GovernorModule {
  private readonly rpcUrl:      string;
  private readonly passphrase:  string;
  private readonly governorId: string | undefined;
  private readonly callerAddr:  string;
  private readonly network:     ConduitConfig['network'];
  private readonly cfg:         ConduitConfig;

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
    this.rpcUrl     = cfg.rpcUrl ?? DEFAULT_RPC[cfg.network];
    this.passphrase = NETWORK_PASSPHRASE[cfg.network];
    this.governorId = cfg.governorAddress;
    this.callerAddr = cfg.keypair?.publicKey() ?? ZERO_ADDR;
    this.network    = cfg.network;
    this.cfg        = cfg;
  }

  /** Fetch the current protocol config from the DripGovernor contract. */
  async getConfig(): Promise<GovernorConfig> {
    if (!this.governorId) {
      throw new Error(
        `ConduitConfig.governorAddress is required (no default DripGovernor is known for network "${this.network}").`,
      );
    }
    const tx  = await buildContractCallTx(
      this.rpcUrl, this.passphrase, this.callerAddr,
      this.governorId, 'config', [],
    );
    const val = await simulateReadOnly(this.rpcUrl, this.passphrase, tx);
    return parseGovernorConfig(val);
  }

  /**
   * Create a new governance proposal (#1352).
   *
   * Submits a proposal to the DripGovernor contract with the specified
   * description and target configuration. The proposal will enter the Pending
   * state and transition to Active after the voting delay period.
   *
   * @param description - Human-readable proposal description.
   * @param targetConfig - Configuration changes to apply if the proposal passes.
   * @param signal - Abort signal, checked before submission.
   * @returns Transaction hash of the submitted proposal creation.
   * @throws {Error} If no signer is configured or no governor address is set.
   */
  async createProposal(
    description: string,
    targetConfig: Record<string, unknown>,
    signal?: AbortSignal,
  ): Promise<string> {
    if (signal?.aborted) throw new DOMException('Aborted', 'AbortError');
    if (!this.governorId) {
      throw new Error(
        `ConduitConfig.governorAddress is required (no default DripGovernor is known for network "${this.network}").`,
      );
    }

    const signer = this.resolveSigner();
    const caller = await this.resolveCaller();
    const fee = resolveFee(this.cfg);
    const polling = {
      ...(this.cfg.confirmationPollIntervalMs !== undefined && { pollIntervalMs: this.cfg.confirmationPollIntervalMs }),
      ...(this.cfg.confirmationMaxAttempts !== undefined && { maxAttempts: this.cfg.confirmationMaxAttempts }),
    };

    // Convert targetConfig to ScVal map
    const configEntries = Object.entries(targetConfig).map(([key, value]) => {
      let scVal: xdr.ScVal;
      if (typeof value === 'number') {
        scVal = nativeToScVal(value, { type: 'u32' });
      } else if (typeof value === 'bigint') {
        scVal = nativeToScVal(value, { type: 'i128' });
      } else if (typeof value === 'string') {
        // Try to parse as address first
        try {
          scVal = Address.fromString(value).toScVal();
        } catch {
          scVal = nativeToScVal(value, { type: 'string' });
        }
      } else {
        scVal = nativeToScVal(value);
      }
      return new xdr.ScMapEntry({
        key: nativeToScVal(key, { type: 'symbol' }),
        val: scVal,
      });
    });

    const tx = await buildContractCallTx(
      this.rpcUrl,
      this.passphrase,
      caller,
      this.governorId,
      'propose',
      [
        nativeToScVal(description, { type: 'string' }),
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
    if (signal?.aborted) throw new DOMException('Aborted', 'AbortError');
    if (!this.governorId) {
      throw new Error(
        `ConduitConfig.governorAddress is required (no default DripGovernor is known for network "${this.network}").`,
      );
    }
    if (!Number.isSafeInteger(proposalId) || proposalId < 0) {
      throw new Error(`Invalid proposal id ${String(proposalId)}: must be a non-negative integer`);
    }
    if (![VoteType.For, VoteType.Against, VoteType.Abstain].includes(vote)) {
      throw new Error(`Invalid vote type ${vote}: must be VoteType.For, Against, or Abstain`);
    }

    const signer = this.resolveSigner();
    const caller = await this.resolveCaller();
    const fee = resolveFee(this.cfg);
    const polling = {
      ...(this.cfg.confirmationPollIntervalMs !== undefined && { pollIntervalMs: this.cfg.confirmationPollIntervalMs }),
      ...(this.cfg.confirmationMaxAttempts !== undefined && { maxAttempts: this.cfg.confirmationMaxAttempts }),
    };

    const tx = await buildContractCallTx(
      this.rpcUrl,
      this.passphrase,
      caller,
      this.governorId,
      'castVote',
      [
        nativeToScVal(BigInt(proposalId), { type: 'u64' }),
        nativeToScVal(vote, { type: 'u32' }),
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
  async queueProposal(proposalId: number, signal?: AbortSignal): Promise<string> {
    if (signal?.aborted) throw new DOMException('Aborted', 'AbortError');
    if (!this.governorId) {
      throw new Error(
        `ConduitConfig.governorAddress is required (no default DripGovernor is known for network "${this.network}").`,
      );
    }
    if (!Number.isSafeInteger(proposalId) || proposalId < 0) {
      throw new Error(`Invalid proposal id ${String(proposalId)}: must be a non-negative integer`);
    }

    const signer = this.resolveSigner();
    const caller = await this.resolveCaller();
    const fee = resolveFee(this.cfg);
    const polling = {
      ...(this.cfg.confirmationPollIntervalMs !== undefined && { pollIntervalMs: this.cfg.confirmationPollIntervalMs }),
      ...(this.cfg.confirmationMaxAttempts !== undefined && { maxAttempts: this.cfg.confirmationMaxAttempts }),
    };

    const tx = await buildContractCallTx(
      this.rpcUrl,
      this.passphrase,
      caller,
      this.governorId,
      'queue',
      [nativeToScVal(BigInt(proposalId), { type: 'u64' })],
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
  async executeProposal(proposalId: number, signal?: AbortSignal): Promise<string> {
    if (signal?.aborted) throw new DOMException('Aborted', 'AbortError');
    if (!this.governorId) {
      throw new Error(
        `ConduitConfig.governorAddress is required (no default DripGovernor is known for network "${this.network}").`,
      );
    }
    if (!Number.isSafeInteger(proposalId) || proposalId < 0) {
      throw new Error(`Invalid proposal id ${String(proposalId)}: must be a non-negative integer`);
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
      ...(this.cfg.confirmationPollIntervalMs !== undefined && { pollIntervalMs: this.cfg.confirmationPollIntervalMs }),
      ...(this.cfg.confirmationMaxAttempts !== undefined && { maxAttempts: this.cfg.confirmationMaxAttempts }),
    };

    const tx = await buildContractCallTx(
      this.rpcUrl,
      this.passphrase,
      caller,
      this.governorId,
      'execute',
      [nativeToScVal(BigInt(proposalId), { type: 'u64' })],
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
      throw new Error(`Invalid proposal id ${String(proposalId)}: must be a non-negative integer`);
    }

    try {
      const tx = await buildContractCallTx(
        this.rpcUrl,
        this.passphrase,
        this.callerAddr,
        this.governorId,
        'isReadyForExecution',
        [nativeToScVal(BigInt(proposalId), { type: 'u64' })],
      );
      const val = await simulateReadOnly(this.rpcUrl, this.passphrase, tx);
      return val.switch().name === 'scvBool' ? val.b() : false;
    } catch {
      // If the method doesn't exist on the contract, fall back to false
      return false;
    }
  }

  private resolveSigner(): Signer {
    const { wallet, signer, keypair } = this.cfg;
    if (wallet) {
      const passphrase = this.passphrase;
      return {
        publicKey: () => { throw new Error('use wallet.getPublicKey()'); },
        sign: async (tx) => {
          const signed = await wallet.signTransaction(tx, { networkPassphrase: passphrase });
          if (signed == null) throw new Error('Wallet adapter signTransaction returned null or undefined');
          return typeof signed === 'string' ? new Transaction(signed, passphrase) : signed;
        },
      };
    }
    if (signer) return signer;
    if (keypair) {
      return { publicKey: () => keypair.publicKey(), sign: (tx) => { tx.sign(keypair); } };
    }
    throw new Error('keypair, wallet adapter, or signer is required for mutating operations');
  }

  private async resolveCaller(): Promise<string> {
    const { wallet, signer, keypair } = this.cfg;
    if (wallet) return wallet.getPublicKey();
    if (signer) return signer.publicKey();
    if (keypair) return keypair.publicKey();
    throw new Error('keypair, wallet adapter, or signer is required for mutating operations');
  }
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
    const k = e.key().sym()?.toString('utf8') ?? e.key().str()?.toString('utf8') ?? '';
    m[k] = e.val();
  }
  return {
    feeBps:             m['fee_bps'] ? scValToU32(m['fee_bps']) : 0,
    minDurationSeconds: m['min_duration_seconds'] ? Number(scValToU64(m['min_duration_seconds'])) : 0,
    maxDurationSeconds: m['max_duration_seconds'] ? Number(scValToU64(m['max_duration_seconds'])) : 0,
    maxRatePerSecond:   m['max_rate_per_second'] ? scValToI128(m['max_rate_per_second']) : 0n,
    // exactOptionalPropertyTypes forbids assigning `undefined` to an optional
    // key directly — the key must be entirely absent instead, hence the
    // conditional spreads rather than `feeRecipient: ... ? ... : undefined`.
    ...(m['fee_recipient'] ? { feeRecipient: Address.fromScVal(m['fee_recipient']).toString() } : {}),
    ...(m['factory_address'] ? { factoryAddress: Address.fromScVal(m['factory_address']).toString() } : {}),
  };
}
