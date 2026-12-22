/**
 * VaultModule — Token allowlist queries for DripVault.
 */

import { Address, nativeToScVal, xdr } from '@stellar/stellar-sdk';
import type { ConduitConfig } from './types/index.js';
import { ZERO_ADDR } from './constants.js';
import { coalesceAsync } from './coalesce-async.js';
import {
  buildContractCallTx,
  simulateReadOnly,
  NETWORK_PASSPHRASE,
  DEFAULT_RPC,
} from './soroban.js';
import { SUPPORTED_NETWORKS, UnsupportedChainError } from './errors.js';

/** Receipt returned by {@link VaultModule.depositToVault} (#1350). */
export interface DepositReceipt {
  /** Token contract address that was deposited. */
  token: string;
  /** Amount deposited (in stroops / raw token units). */
  amount: bigint;
  /** Contract address the deposit was credited to. */
  recipient: string;
}

/** Receipt returned by {@link VaultModule.sweepDust} (#1350). */
export interface SweepReceipt {
  /** Token contract address that was swept. */
  token: string;
  /** Amount swept from the vault (in stroops / raw token units). */
  amount: bigint;
  /** Destination address the dust was sent to. */
  destination: string;
}

/**
 * How long an `isTokenAllowlisted` read is reused before re-simulating.
 *
 * Token allowlist changes are infrequent governance events, so a staleness
 * window is a performance optimization rather than a correctness risk. 60s
 * provides a reasonable balance between RPC load and freshness. Override it
 * with `ConduitConfig.vaultAllowlistCacheTtlMs`, or set `0` to disable caching.
 */
const VAULT_ALLOWLIST_CACHE_TTL_MS = 60_000;

export class VaultModule {
  private readonly rpcUrl: string;
  private readonly passphrase: string;
  private readonly vaultId: string | undefined;
  private readonly callerAddr: string;
  private readonly network: ConduitConfig['network'];
  private readonly cfg: ConduitConfig;

  /**
   * Cached `isTokenAllowlisted` reads, keyed by token address.
   * Each entry stores the boolean result and the timestamp it expires at.
   */
  private allowlistCache = new Map<string, { value: boolean; expiresAt: number }>();
  private readonly allowlistCacheTtlMs: number;

  /**
   * In-flight `isTokenAllowlisted` fetches, keyed by token address.
   * Coalesces concurrent calls for the same token so N misses produce only
   * one simulation. Entries are released on settlement so fulfilled promises
   * don't pin stale results past their TTL.
   */
  private readonly inFlightAllowlist = new Map<string, Promise<boolean>>();

  constructor(cfg: ConduitConfig) {
    // Guard against direct construction with an unsupported network.
    if (!(SUPPORTED_NETWORKS as readonly string[]).includes(cfg.network)) {
      throw new UnsupportedChainError(cfg.network);
    }
    this.rpcUrl = cfg.rpcUrl ?? DEFAULT_RPC[cfg.network];
    this.passphrase = NETWORK_PASSPHRASE[cfg.network];
    this.vaultId = cfg.vaultAddress;
    this.callerAddr = cfg.keypair?.publicKey() ?? ZERO_ADDR;
    this.network = cfg.network;
    this.cfg = cfg;
    this.allowlistCacheTtlMs = (cfg as any).vaultAllowlistCacheTtlMs ?? VAULT_ALLOWLIST_CACHE_TTL_MS;
  }

  /**
   * Check if a token is allowlisted in the DripVault contract.
   *
   * The result is cached for `vaultAllowlistCacheTtlMs` (default 60s) since
   * allowlist changes are infrequent governance events. Concurrent misses
   * share a single simulation, and failed lookups are never cached.
   *
   * Each caller receives its own boolean, so the result cannot be mutated by
   * other callers. Call {@link clearAllowlistCache} to force the next call
   * to re-simulate, or set `vaultAllowlistCacheTtlMs: 0` to disable caching.
   *
   * @param tokenAddress - Token contract address to check.
   * @param signal - Abort signal; rejects with an `AbortError` if already
   *   aborted. The signal gates *this* call only — it never aborts an
   *   in-flight simulation that other concurrent callers are also awaiting.
   */
  async isTokenAllowlisted(tokenAddress: string, signal?: AbortSignal): Promise<boolean> {
    if (signal?.aborted) throw new DOMException('Aborted', 'AbortError');
    if (!this.vaultId) {
      throw new Error(
        `ConduitConfig.vaultAddress is required (no default DripVault is known for network "${this.network}").`,
      );
    }

    const cached = this.allowlistCache.get(tokenAddress);
    if (cached && Date.now() < cached.expiresAt) {
      return cached.value;
    }

    const value = await coalesceAsync(this.inFlightAllowlist, tokenAddress, async () => {
      const tokenAddr = Address.fromString(tokenAddress);
      const tx = await buildContractCallTx(
        this.rpcUrl,
        this.passphrase,
        this.callerAddr,
        this.vaultId!,
        'is_token_allowlisted',
        [tokenAddr.toScVal()],
      );
      const val = await simulateReadOnly(this.rpcUrl, this.passphrase, tx);
      const result = val.switch().name === 'scvBool' ? val.b() : false;

      // Stamp TTL on completion so staleness is measured from when the data
      // was read rather than when the call started.
      this.allowlistCache.set(tokenAddress, {
        value: result,
        expiresAt: Date.now() + this.allowlistCacheTtlMs,
      });
      return result;
    });

    // Release the in-flight entry once settled (callers already awaiting it
    // keep their reference); a rejection was already evicted by coalesceAsync.
    this.inFlightAllowlist.delete(tokenAddress);

    return value;
  }

  /**
   * Drop the cached allowlist result for a specific token so the next
   * {@link isTokenAllowlisted} call for that token re-simulates.
   */
  clearAllowlistCache(tokenAddress?: string): void {
    if (tokenAddress) {
      this.allowlistCache.delete(tokenAddress);
    } else {
      this.allowlistCache.clear();
    }
  }

  /**
   * Query the reserved and available token balances held in the DripVault
   * contract for a given token (#1338).
   *
   * Calls the `get_token_balance` view function on the vault contract, which
   * returns a map/struct with `reserved` (funds locked in active streams) and
   * `available` (funds not yet assigned to any stream). Both values are in the
   * token's smallest denomination (stroops for XLM, raw units for SAC tokens).
   *
   * @param tokenAddress - Token contract address to query.
   * @param signal       - Optional abort signal; rejects with `AbortError` when triggered.
   * @returns `{ reserved: bigint, available: bigint }`
   * @throws {TypeError}  when `tokenAddress` is not a non-empty C-prefixed string.
   * @throws {Error}      when `vaultAddress` is not configured.
   */
  async getVaultTokenBalance(
    tokenAddress: string,
    signal?: AbortSignal,
  ): Promise<{ reserved: bigint; available: bigint }> {
    if (signal?.aborted) throw new DOMException('Aborted', 'AbortError');
    if (typeof tokenAddress !== 'string' || tokenAddress.length === 0) {
      throw new TypeError('tokenAddress must be a non-empty string');
    }
    if (!tokenAddress.startsWith('C')) {
      throw new TypeError(
        `tokenAddress must be a Soroban contract address (starts with "C"); got "${tokenAddress}"`,
      );
    }
    if (!this.vaultId) {
      throw new Error(
        `ConduitConfig.vaultAddress is required (no default DripVault is known for network "${this.network}").`,
      );
    }

    const tokenAddr = Address.fromString(tokenAddress);
    const tx = await buildContractCallTx(
      this.rpcUrl,
      this.passphrase,
      this.callerAddr,
      this.vaultId,
      'get_token_balance',
      [tokenAddr.toScVal()],
    );
    const val = await simulateReadOnly(this.rpcUrl, this.passphrase, tx);

    // The contract returns a map: { reserved: i128, available: i128 }
    let reserved = 0n;
    let available = 0n;

    if (val.switch().name === 'scvMap') {
      for (const entry of val.map() ?? []) {
        const k = entry.key().switch().name === 'scvSymbol'
          ? entry.key().sym().toString()
          : null;
        const rawVal = entry.val();
        const isI128 = rawVal.switch().name === 'scvI128';
        const bigintVal = isI128
          ? (BigInt(rawVal.i128().hi().toString()) << 64n) + BigInt(rawVal.i128().lo().toString())
          : 0n;
        if (k === 'reserved') reserved = bigintVal;
        if (k === 'available') available = bigintVal;
      }
    }

    return { reserved, available };
  }

  /**
   * Simulate a deposit of `amount` tokens into the DripVault (#1350).
   *
   * Validates that `tokenAddress` and `recipientAddress` are valid Stellar
   * addresses and that `amount` is a positive `bigint` before building the
   * simulation. Decodes the contract return value into a typed
   * {@link DepositReceipt}.
   *
   * @param tokenAddress - Token contract address (C...).
   * @param recipientAddress - Stellar address to credit the deposit to.
   * @param amount - Positive amount to deposit in raw token units (stroops).
   * @param signal - Abort signal.
   */
  async depositToVault(
    tokenAddress: string,
    recipientAddress: string,
    amount: bigint,
    signal?: AbortSignal,
  ): Promise<DepositReceipt> {
    if (signal?.aborted) throw new DOMException('Aborted', 'AbortError');
    if (!this.vaultId) {
      throw new Error(
        `ConduitConfig.vaultAddress is required (no default DripVault is known for network "${this.network}").`,
      );
    }

    // Pre-flight validation
    try { Address.fromString(tokenAddress); } catch {
      throw new Error(`depositToVault: invalid token address "${tokenAddress}".`);
    }
    try { Address.fromString(recipientAddress); } catch {
      throw new Error(`depositToVault: invalid recipient address "${recipientAddress}".`);
    }
    if (typeof amount !== 'bigint' || amount <= 0n) {
      throw new Error(`depositToVault: amount must be a positive bigint, got ${amount}.`);
    }

    const tx = await buildContractCallTx(
      this.rpcUrl,
      this.passphrase,
      this.callerAddr,
      this.vaultId,
      'deposit',
      [
        Address.fromString(tokenAddress).toScVal(),
        Address.fromString(recipientAddress).toScVal(),
        nativeToScVal(amount, { type: 'i128' }),
      ],
    );
    await simulateReadOnly(this.rpcUrl, this.passphrase, tx);

    return { token: tokenAddress, amount, recipient: recipientAddress };
  }

  /**
   * Simulate sweeping dust (small residual token amounts) from the DripVault
   * to `destinationAddress` (#1350).
   *
   * Validates addresses and that `amount` is a positive `bigint` before
   * building the simulation. Decodes the contract return value into a typed
   * {@link SweepReceipt}.
   *
   * @param tokenAddress - Token contract address to sweep (C...).
   * @param destinationAddress - Stellar address to send the dust to.
   * @param amount - Positive amount to sweep in raw token units.
   * @param signal - Abort signal.
   */
  async sweepDust(
    tokenAddress: string,
    destinationAddress: string,
    amount: bigint,
    signal?: AbortSignal,
  ): Promise<SweepReceipt> {
    if (signal?.aborted) throw new DOMException('Aborted', 'AbortError');
    if (!this.vaultId) {
      throw new Error(
        `ConduitConfig.vaultAddress is required (no default DripVault is known for network "${this.network}").`,
      );
    }

    // Pre-flight validation
    try { Address.fromString(tokenAddress); } catch {
      throw new Error(`sweepDust: invalid token address "${tokenAddress}".`);
    }
    try { Address.fromString(destinationAddress); } catch {
      throw new Error(`sweepDust: invalid destination address "${destinationAddress}".`);
    }
    if (typeof amount !== 'bigint' || amount <= 0n) {
      throw new Error(`sweepDust: amount must be a positive bigint, got ${amount}.`);
    }

    const tx = await buildContractCallTx(
      this.rpcUrl,
      this.passphrase,
      this.callerAddr,
      this.vaultId,
      'sweep_dust',
      [
        Address.fromString(tokenAddress).toScVal(),
        Address.fromString(destinationAddress).toScVal(),
        nativeToScVal(amount, { type: 'i128' }),
      ],
    );
    await simulateReadOnly(this.rpcUrl, this.passphrase, tx);

    return { token: tokenAddress, amount, destination: destinationAddress };
  }
}
