/**
 * FactoryModule — DripFactory read queries.
 */

import { nativeToScVal, xdr, Address, hash, StrKey } from '@stellar/stellar-sdk';
import type { ConduitConfig, FactoryConfig, FactoryMetrics, ProtocolFeeConfig, StreamData, StreamInfo } from './types/index.js';
import type { WalletAdapter } from './adapters/types.js';
import { KeypairWalletAdapter } from './adapters/keypair.js';
import { ZERO_ADDR, DEFAULT_LIST_LIMIT, clampListLimit, clampOffset } from './constants.js';
import {
  buildContractCallTx,
  simulateReadOnly,
  scValToU64,
  scValToU32,
  scValToString,
  createRpcServer,
  catchNetworkError,
  NETWORK_PASSPHRASE,
  DEFAULT_RPC,
  DEFAULT_HORIZON,
} from './soroban.js';
import { parseStreamData, parseStreamInfo } from './streams.js';
import { SUPPORTED_NETWORKS, UnsupportedChainError } from './errors.js';
import {
  contractInstanceLedgerKey,
  contractIdFromInstanceLedgerKey,
  instanceConfigValue,
} from './ledger-keys.js';
import { mapWithConcurrency, DEFAULT_LIST_CONCURRENCY } from './map-with-concurrency.js';
import { coalesceAsync } from './coalesce-async.js';

/**
 * A `null` (not-found) `streamAddress` result is cached only briefly — a
 * stream id that is pending or whose `StreamAddr` registry entry is archived
 * (streamFi-contracts #407) may become resolvable later without a
 * `clearAddressCache()` (#568). A *found* address is immutable and cached
 * for the module's lifetime.
 */
const NEGATIVE_ADDRESS_CACHE_TTL_MS = 30_000;

/**
 * How long a {@link FactoryModule.getFactoryConfig} read is reused before
 * re-simulating (#958). Factory protocol parameters (fee bps, fee
 * recipient) only change through a governance action, so the window is a
 * staleness budget rather than a correctness requirement. 5 minutes trades
 * a little staleness for avoiding a simulation on every stream-creation
 * call. Override with `ConduitConfig.factoryConfigCacheTtlMs`, or set `0`
 * to disable caching.
 */
const FACTORY_CONFIG_CACHE_TTL_MS = 300_000;
const MAX_LEDGER_KEYS_PER_REQUEST = 200;

export interface FactoryStreamListResult {
  ids: bigint[];
  hasMore: boolean;
}

/**
 * Page of stream IDs returned by {@link FactoryModule.getStreamsBySenderPaginated}.
 *
 * `cursor` is an opaque token for the next page — pass it back in as the
 * `cursor` argument to continue. `null` means there is no next page.
 */
export interface PaginatedStreamIdsResult {
  ids: bigint[];
  /** Opaque cursor for the next page, or `null` when `ids` is the last page. */
  cursor: string | null;
  hasMore: boolean;
}

/**
 * Options for {@link FactoryModule.listStreamsByRecipient}.
 */
export interface ListStreamsByRecipientOptions {
  /** Opaque cursor from the previous page, or `undefined` for the first page. */
  cursor?: string;
  /** Page size; clamped to `[1, MAX_LIST_LIMIT]`. Defaults to `DEFAULT_LIST_LIMIT`. */
  limit?: number;
  /** When set, only streams matching this status are included in `items`. */
  status?: StreamStatus;
  /** AbortSignal; rejects with `AbortError` if already aborted. */
  signal?: AbortSignal;
}

/**
 * Result page returned by {@link FactoryModule.listStreamsByRecipient}.
 */
export interface ListStreamsByRecipientResult {
  /** Stream infos for this page (filtered by `status` when supplied). */
  items: StreamInfo[];
  /** Opaque cursor for the next page, or `null` when there is no next page. */
  nextCursor: string | null;
  /** `true` when at least one more page exists beyond this one. */
  hasMore: boolean;
}

/**
 * Encode an offset as the opaque cursor handed to callers of
 * {@link FactoryModule.getStreamsBySenderPaginated} (#957). The contract's
 * `streams_by_sender` only understands offset/limit, so the cursor is just
 * that offset, base64-encoded so callers treat it as opaque rather than
 * depending on (or hand-editing) the underlying integer.
 */
function encodeStreamCursor(offset: number): string {
  return Buffer.from(String(offset), 'utf8').toString('base64');
}

/**
 * Decode a cursor produced by {@link encodeStreamCursor}. `undefined` (no
 * cursor supplied, i.e. the first page) decodes to offset `0`. Throws on a
 * malformed cursor rather than silently restarting from the first page,
 * which would resurface already-seen ids to the caller.
 */
function decodeStreamCursor(cursor: string | undefined): number {
  if (cursor === undefined) return 0;
  const decoded = Buffer.from(cursor, 'base64').toString('utf8');
  const offset = Number(decoded);
  if (!Number.isInteger(offset) || offset < 0) {
    throw new Error(`getStreamsBySenderPaginated: invalid cursor "${cursor}"`);
  }
  return offset;
}

/** Options for {@link FactoryModule.streamAddresses}. */
export interface StreamAddressesOptions {
  /**
   * Maximum number of `stream_address` simulations in flight at once.
   * Defaults to 8 — the number of preflight workers a default `stellar-rpc`
   * serves `simulateTransaction` from. Values below 1 are treated as 1.
   */
  maxConcurrency?: number;
}

export class FactoryModule {
  private readonly rpcUrl:      string;
  private readonly passphrase:  string;
  private readonly horizonUrl:  string;
  private readonly factoryId:   string;

  /**
   * Active wallet adapter, if the client was configured with `wallet` (or a
   * `keypair`, wrapped). Used to resolve the read-simulation source address
   * lazily — see {@link _resolveCallerAddress} (#570).
   */
  private activeWallet?: WalletAdapter;

  /**
   * Cached caller address, populated on first resolution and invalidated on
   * {@link setWallet}. Mirrors `StreamsModule._resolveCallerAddress` so the
   * same logical "who is calling" resolves identically across modules.
   */
  private _cachedCallerAddr: string | null = null;

  // streamId -> contract address. A resolved (non-null) address is immutable
  // and cached for the module's lifetime; a `null` result is cached with a
  // short TTL (see NEGATIVE_ADDRESS_CACHE_TTL_MS) so a dashboard polling
  // list() over a page with a few archived/pending ids does not re-issue a
  // stream_address simulation for each of them on every refresh (#568).
  private readonly addressCache = new Map<string, string | null>();
  private readonly negativeCacheExpiry = new Map<string, number>();
  private readonly _negativeCacheTtlMs: number;
  private _cacheHits = 0;
  private _cacheMisses = 0;

  /**
   * Cached `getFactoryConfig()` read and the timestamp it goes stale at
   * (#958). A single entry is enough: a `FactoryModule` reads exactly one
   * factory contract, so there is only ever one key.
   */
  private factoryConfigCache: { value: FactoryConfig; expiresAt: number } | undefined;
  private readonly factoryConfigCacheTtlMs: number;
  /**
   * In-flight `getFactoryConfig()` fetch, keyed by the constant `'config'`.
   * Coalesces the burst of calls a TTL cache produces the moment its entry
   * expires — mirrors `GovernorModule`'s `inFlightConfig`.
   */
  private readonly inFlightFactoryConfig = new Map<string, Promise<FactoryConfig>>();

  constructor(private readonly config: ConduitConfig) {
    // Guard against direct construction with an unsupported network, which
    // would bypass the ConduitClient validation gate and produce a confusing
    // StrKey error deep inside stellar-sdk (fixes #157).
    if (!(SUPPORTED_NETWORKS as readonly string[]).includes(config.network)) {
      throw new UnsupportedChainError(config.network);
    }
    this.rpcUrl     = config.rpcUrl     ?? DEFAULT_RPC[config.network];
    this.passphrase = NETWORK_PASSPHRASE[config.network];
    this.horizonUrl = config.horizonUrl ?? DEFAULT_HORIZON[config.network];
    // There is no known default DripFactory deployment for any network —
    // shipping a placeholder string here means callers who forget to set
    // this fail deep inside @stellar/stellar-sdk with a confusing StrKey
    // error instead of a clear one at construction time.
    if (!config.factoryAddress) {
      throw new Error(
        `ConduitConfig.factoryAddress is required (no default DripFactory is known for network "${config.network}").`,
      );
    }
    this.factoryId  = config.factoryAddress;
    this._negativeCacheTtlMs = config.negativeCacheTtlMs ?? NEGATIVE_ADDRESS_CACHE_TTL_MS;
    this.factoryConfigCacheTtlMs = config.factoryConfigCacheTtlMs ?? FACTORY_CONFIG_CACHE_TTL_MS;

    if (config.wallet) {
      this.activeWallet = config.wallet;
    } else if (config.keypair) {
      this.activeWallet = new KeypairWalletAdapter(config.keypair);
    }
  }

  /**
   * Dynamically set or update the active wallet adapter, invalidating the
   * cached caller address so it is re-resolved on next use (#570). Mirrors
   * `StreamsModule.setWallet`.
   */
  setWallet(wallet: WalletAdapter): void {
    this.activeWallet = wallet;
    this._cachedCallerAddr = null;
  }

  /**
   * Options forwarded to every {@link buildContractCallTx} call so the
   * `getAccount` step can fail over to Horizon when the Soroban RPC
   * endpoint is unreachable (see #953).
   */
  private _txOptions(): { horizonUrl: string; customFetch?: typeof fetch } {
    return {
      horizonUrl: this.horizonUrl,
      ...(this.config.customFetch ? { customFetch: this.config.customFetch } : {}),
    };
  }

  /**
   * Resolve the read-simulation source address, consulting the wallet
   * adapter (which may be async, e.g. a browser extension or hardware
   * device) rather than pinning `keypair?.publicKey() ?? ZERO_ADDR` at
   * construction time (#570). Cached after first resolution once a valid
   * public key is resolved; does not cache null/ZERO_ADDR (#562);
   * invalidated by {@link setWallet}. Falls back to `ZERO_ADDR` — Soroban
   * does not require a real source account for a read-only simulation.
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

  /** Drop all cached stream-address resolutions (positive and negative). */
  clearAddressCache(): void {
    this.addressCache.clear();
    this.negativeCacheExpiry.clear();
  }

  /** Cache performance counters so consumers can tune cache size / TTL. */
  getCacheMetrics(): { hits: number; misses: number; size: number } {
    return {
      hits: this._cacheHits,
      misses: this._cacheMisses,
      size: this.addressCache.size,
    };
  }

  resetCacheStats(): void {
    this._cacheHits = 0;
    this._cacheMisses = 0;
  }

  /** Total number of streams ever created through this factory. */
  async streamCount(signal?: AbortSignal): Promise<bigint> {
    if (signal?.aborted) throw new DOMException("Aborted", "AbortError");
    this._cacheMisses++;
    const caller = await this._resolveCallerAddress();
    const tx  = await buildContractCallTx(
      this.rpcUrl, this.passphrase, caller,
      this.factoryId, 'stream_count', [],
      undefined, undefined, this._txOptions(),
    );
    const val = await simulateReadOnly(this.rpcUrl, this.passphrase, tx);
    return scValToU64(val);
  }

  /** Total number of streams created with `address` as the sender. */
  async streamCountBySender(address: string, signal?: AbortSignal): Promise<bigint> {
    if (signal?.aborted) throw new DOMException("Aborted", "AbortError");
    this._cacheMisses++;
    const caller = await this._resolveCallerAddress();
    const tx  = await buildContractCallTx(
      this.rpcUrl, this.passphrase, caller,
      this.factoryId, 'stream_count_by_sender',
      [new Address(address).toScVal()],
      undefined, undefined, this._txOptions(),
    );
    const val = await simulateReadOnly(this.rpcUrl, this.passphrase, tx);
    return scValToU64(val);
  }

  /** Total number of streams created with `address` as the recipient. */
  async streamCountByRecipient(address: string, signal?: AbortSignal): Promise<bigint> {
    if (signal?.aborted) throw new DOMException("Aborted", "AbortError");
    this._cacheMisses++;
    const caller = await this._resolveCallerAddress();
    const tx  = await buildContractCallTx(
      this.rpcUrl, this.passphrase, caller,
      this.factoryId, 'stream_count_by_recipient',
      [new Address(address).toScVal()],
      undefined, undefined, this._txOptions(),
    );
    const val = await simulateReadOnly(this.rpcUrl, this.passphrase, tx);
    return scValToU64(val);
  }

  /** Resolve a stream ID to its deployed contract address. Returns null if not found. */
  async streamAddress(streamId: bigint | string, signal?: AbortSignal): Promise<string | null> {
    const id  = BigInt(streamId);
    const key = id.toString();
    if (signal?.aborted) throw new DOMException("Aborted", "AbortError");

    const cached = this.addressCache.get(key);
    if (cached !== undefined) {
      this._cacheHits++;
      if (cached !== null) return cached;
      // Negative hit — honour it only while its TTL is live (#568).
      const expiresAt = this.negativeCacheExpiry.get(key) ?? 0;
      if (Date.now() < expiresAt) return null;
      this.addressCache.delete(key);
      this.negativeCacheExpiry.delete(key);
    }

    this._cacheMisses++;
    const caller = await this._resolveCallerAddress();
    const tx  = await buildContractCallTx(
      this.rpcUrl, this.passphrase, caller,
      this.factoryId, 'stream_address',
      [nativeToScVal(id, { type: 'u64' })],
      undefined, undefined, this._txOptions(),
    );
    const val = await simulateReadOnly(this.rpcUrl, this.passphrase, tx);

    // Contract returns Option<Address> — void = None
    if (val.switch().name === 'scvVoid') {
      this._cacheNegative(key);
      return null;
    }
    try {
      const addr = Address.fromScVal(val).toString();
      this.addressCache.set(key, addr);
      return addr;
    } catch {
      this._cacheNegative(key);
      return null;
    }
  }

  private _cacheNegative(key: string): void {
    this.addressCache.set(key, null);
    this.negativeCacheExpiry.set(key, Date.now() + this._negativeCacheTtlMs);
  }

  /**
   * Resolve many stream IDs to their contract addresses in one call (#783).
   *
   * {@link streamAddress} costs one simulated RPC call per id, so rendering a
   * page of `streamsBySender()` results costs one round trip per row on a
   * cold cache. This resolves a whole page at once: the already-cached ids
   * (positive hits, and negative hits still inside their
   * `negativeCacheTtlMs` window) are served from memory and only the
   * cache-miss subset is fetched, with at most `maxConcurrency` simulations
   * in flight so the client does not outrun the RPC's preflight workers.
   *
   * Ids may be `bigint` or `string`, and duplicates (including the same id
   * in both forms) are fetched once. The returned `Map` is keyed by the
   * decimal id string and preserves first-seen input order; an id the
   * contract reports as `None` maps to `null`, exactly as
   * {@link streamAddress} returns.
   *
   * Because each id is resolved through {@link streamAddress}, the address
   * cache, its hit/miss counters and the negative-cache TTL are shared with
   * single-id lookups in both directions.
   *
   * @param ids - Stream IDs to resolve.
   * @param signal - Abort signal; rejects with an `AbortError` if aborted
   *   before or during resolution.
   * @param options - See {@link StreamAddressesOptions}.
   * @returns A `Map` of decimal stream-id string to contract address, or
   *   `null` for ids that do not resolve to a deployed stream.
   * @throws If any single resolution fails. Ids that did resolve stay
   *   cached, so a retry only re-fetches the ones that failed. A failed
   *   resolution is never recorded as a not-found result.
   *
   * @example
   * ```typescript
   * const { ids } = await client.factory.streamsBySender(sender, 0, 50);
   * const addresses = await client.factory.streamAddresses(ids);
   * for (const [id, address] of addresses) {
   *   console.log(id, address ?? 'not found');
   * }
   * ```
   */
  async streamAddresses(
    ids: (bigint | string)[],
    signal?: AbortSignal,
    options: StreamAddressesOptions = {},
  ): Promise<Map<string, string | null>> {
    if (signal?.aborted) throw new DOMException("Aborted", "AbortError");

    // De-duplicate first so a page that repeats an id (or mixes the string
    // and bigint forms of one) never schedules two simulations for it.
    const keys: string[] = [];
    const seen = new Set<string>();
    for (const id of ids) {
      const key = BigInt(id).toString();
      if (!seen.has(key)) {
        seen.add(key);
        keys.push(key);
      }
    }

    // Cached ids resolve without a network call, so they simply occupy a
    // slot in the pool for no RPC cost; keeping one code path means the
    // batch method can never drift from the single-id one.
    const resolved = await mapWithConcurrency(
      keys,
      options.maxConcurrency ?? DEFAULT_LIST_CONCURRENCY,
      (key) => this.streamAddress(key, signal),
    );

    const out = new Map<string, string | null>();
    keys.forEach((key, i) => {
      out.set(key, resolved[i] ?? null);
    });
    return out;
  }

  /**
   * Fetch the stored state for multiple stream contracts in one ledger query.
   *
   * The returned values follow the input order, including repeated addresses.
   * Soroban RPC accepts at most 200 ledger keys per request, so larger inputs
   * are split into sequential requests.
   */
  async getMultipleStreams(streamAddresses: string[]): Promise<StreamData[]> {
    if (streamAddresses.length === 0) return [];

    const addressesByKey = new Map<string, string>();
    const inputKeyIds: string[] = [];
    const ledgerKeys: xdr.LedgerKey[] = [];

    for (const address of streamAddresses) {
      const contractAddress = new Address(address).toScAddress();
      if (contractAddress.switch().name !== 'scAddressTypeContract') {
        throw new Error(`getMultipleStreams: "${address}" is not a contract address`);
      }

      const key = xdr.LedgerKey.contractData(new xdr.LedgerKeyContractData({
        contract: contractAddress,
        key: xdr.ScVal.scvLedgerKeyContractInstance(),
        durability: xdr.ContractDataDurability.persistent(),
      }));
      const keyId = key.toXDR('base64');
      inputKeyIds.push(keyId);
      if (!addressesByKey.has(keyId)) {
        addressesByKey.set(keyId, address);
        ledgerKeys.push(key);
      }
    }

    const dataByKey = new Map<string, StreamData>();
    const server = createRpcServer(this.rpcUrl);
    for (let i = 0; i < ledgerKeys.length; i += MAX_LEDGER_KEYS_PER_REQUEST) {
      const response = await server.getLedgerEntries(
        ...ledgerKeys.slice(i, i + MAX_LEDGER_KEYS_PER_REQUEST),
      );
      for (const entry of response.entries) {
        const keyId = entry.key.toXDR('base64');
        const address = addressesByKey.get(keyId);
        if (address === undefined) continue;

        const contractData = entry.val.contractData() as unknown as {
          val: xdr.ScVal | (() => xdr.ScVal);
        };
        const value = typeof contractData.val === 'function'
          ? contractData.val()
          : contractData.val;
        if (value.switch().name !== 'scvContractInstance') {
          throw new Error(`getMultipleStreams: invalid contract instance for "${address}"`);
        }
        const config = value.instance().storage()?.find((item) => {
          const storageKey = item.key();
          return storageKey.switch().name === 'scvSymbol' &&
            storageKey.sym().toString('utf8') === 'Config';
        });
        if (!config) {
          throw new Error(`getMultipleStreams: stream data not found for "${address}"`);
        }

        dataByKey.set(keyId, parseStreamData(address, config.val()));
      }
    }

    return inputKeyIds.map((keyId) => {
      const data = dataByKey.get(keyId);
      if (!data) {
        const address = addressesByKey.get(keyId);
        throw new Error(`getMultipleStreams: stream data not found for "${address}"`);
      }
      return data;
    });
  }

  /**
   * Whether `streamId` resolves to a deployed stream contract (#794).
   *
   * Thin wrapper over `streamAddress()` so callers can ask "does stream #42
   * exist" directly instead of repeating the `!== null` idiom everywhere.
   * Shares `streamAddress()`'s cache, TTL and abort semantics.
   */
  async hasStream(streamId: bigint | string, signal?: AbortSignal): Promise<boolean> {
    return (await this.streamAddress(streamId, signal)) !== null;
  }

  /**
   * Fetch several streams' details in a single RPC round-trip (#904).
   *
   * Takes stream **contract addresses** (as the issue specifies) and resolves
   * them through one batched `getLedgerEntries` call instead of one simulation
   * per stream. N streams previously meant N+1 round-trips, which made list
   * pages slow and tripped RPC rate limits.
   *
   * Each stream keeps its whole `StreamInfo` under `DataKey::Config` in
   * instance storage, and instance storage is one ledger entry per contract,
   * so every address contributes exactly one key to the batch.
   *
   * Addresses that have no ledger entry (expired, never initialised, or not a
   * stream) are omitted from the result rather than throwing, so one bad
   * address cannot fail the whole page. Duplicates collapse to one read.
   *
   * @example
   * const streams = await client.factory.getMultipleStreamInfos(addresses);
   */
  async getMultipleStreamInfos(
    streamAddresses: string[],
    signal?: AbortSignal,
  ): Promise<StreamInfo[]> {
    if (signal?.aborted) throw new DOMException("Aborted", "AbortError");

    // De-duplicate so a page that repeats an address never schedules two reads.
    const unique: string[] = [];
    const seen = new Set<string>();
    for (const address of streamAddresses) {
      const key = address.trim();
      if (!key || seen.has(key)) continue;
      seen.add(key);
      unique.push(key);
    }
    if (unique.length === 0) return [];

    const server = createRpcServer(this.rpcUrl);
    const response = await catchNetworkError(
      "getLedgerEntries",
      server.getLedgerEntries(
        ...unique.map((address) => contractInstanceLedgerKey(address)),
      ),
    );

    // Instance entries come back keyed by contract address.
    const instanceByAddress = new Map<string, xdr.LedgerEntryData>();
    for (const entry of response.entries ?? []) {
      const contractId = contractIdFromInstanceLedgerKey(entry.key);
      if (contractId === undefined) continue;
      instanceByAddress.set(contractId, entry.val);
    }

    const results: StreamInfo[] = [];
    for (const address of unique) {
      const instance = instanceByAddress.get(address);
      if (!instance) continue;
      const configVal = instanceConfigValue(instance);
      if (!configVal) continue;
      try {
        // The stream id is not part of the address, so it is read back from
        // the decoded state rather than guessed from the batch position.
        results.push(parseStreamInfo(0n, address, configVal));
      } catch {
        // A malformed entry must not fail its neighbours.
        continue;
      }
    }
    return results;
  }

  /**
   * List stream IDs where `address` is the sender, paginated.
   * `limit` is clamped to `[0, 100]` (see README) — the contract does not
   * enforce this itself, so an out-of-range value is silently clamped rather
   * than sent through as-is (see #489).
   *
   * Returns `{ ids, hasMore }` where `hasMore` indicates whether the returned
   * count equals the clamped limit (truncation metadata, see #780).
   */
  async streamsBySender(
    address: string,
    offset = 0,
    limit = DEFAULT_LIST_LIMIT,
    signal?: AbortSignal,
  ): Promise<FactoryStreamListResult> {
    if (signal?.aborted) throw new DOMException("Aborted", "AbortError");
    this._cacheMisses++;
    const clampedLimit = clampListLimit(limit);
    const caller = await this._resolveCallerAddress();
    const tx  = await buildContractCallTx(
      this.rpcUrl, this.passphrase, caller,
      this.factoryId, 'streams_by_sender',
      [
        new Address(address).toScVal(),
        nativeToScVal(clampOffset(offset), { type: 'u32' }),
        nativeToScVal(clampedLimit, { type: 'u32' }),
      ],
      undefined, undefined, this._txOptions(),
    );
    const val = await simulateReadOnly(this.rpcUrl, this.passphrase, tx);
    const ids = this.parseU64Vec(val);
    const hasMore = ids.length === clampedLimit;
    return { ids, hasMore };
  }

  /**
   * Cursor-paginated variant of {@link streamsBySender} (#957).
   *
   * `streamsBySender`'s offset/limit works, but a caller fetching heavy
   * senders page-by-page has to track the running offset itself. This hands
   * back an opaque `cursor` instead: pass `undefined` (or omit it) for the
   * first page, then feed the previous page's `cursor` back in for the
   * next one, until it comes back `null`.
   *
   * Internally this is still offset/limit against the contract — the
   * cursor is just that offset, opaque-encoded — so it shares
   * `streamsBySender`'s `limit` clamping and `hasMore` semantics.
   *
   * @param address - Sender address to list streams for.
   * @param cursor - Previous page's cursor, or `undefined` for the first page.
   * @param limit - Page size; clamped to `[0, 100]` (see README).
   * @param signal - Abort signal; rejects with an `AbortError` if aborted.
   * @throws If `cursor` is not a value this method produced.
   */
  async getStreamsBySenderPaginated(
    address: string,
    cursor?: string,
    limit = DEFAULT_LIST_LIMIT,
    signal?: AbortSignal,
  ): Promise<PaginatedStreamIdsResult> {
    const offset = decodeStreamCursor(cursor);
    const { ids, hasMore } = await this.streamsBySender(address, offset, limit, signal);
    return {
      ids,
      hasMore,
      cursor: hasMore ? encodeStreamCursor(offset + ids.length) : null,
    };
  }

  /**
   * List stream IDs where `address` is the recipient, paginated.
   * `limit` is clamped to `[0, 100]` (see README) — the contract does not
   * enforce this itself, so an out-of-range value is silently clamped rather
   * than sent through as-is (see #489).
   *
   * Returns `{ ids, hasMore }` where `hasMore` indicates whether the returned
   * count equals the clamped limit (truncation metadata, see #780).
   */
  async streamsByRecipient(
    address: string,
    offset = 0,
    limit = DEFAULT_LIST_LIMIT,
    signal?: AbortSignal,
  ): Promise<FactoryStreamListResult> {
    if (signal?.aborted) throw new DOMException("Aborted", "AbortError");
    this._cacheMisses++;
    const clampedLimit = clampListLimit(limit);
    const caller = await this._resolveCallerAddress();
    const tx  = await buildContractCallTx(
      this.rpcUrl, this.passphrase, caller,
      this.factoryId, 'streams_by_recipient',
      [
        new Address(address).toScVal(),
        nativeToScVal(clampOffset(offset), { type: 'u32' }),
        nativeToScVal(clampedLimit, { type: 'u32' }),
      ],
      undefined, undefined, this._txOptions(),
    );
    const val = await simulateReadOnly(this.rpcUrl, this.passphrase, tx);
    const ids = this.parseU64Vec(val);
    const hasMore = ids.length === clampedLimit;
    return { ids, hasMore };
  }

  /** Current protocol fee in basis points (e.g. 30 = 0.3%). */
  async protocolFeeBps(signal?: AbortSignal): Promise<number> {
    if (signal?.aborted) throw new DOMException("Aborted", "AbortError");
    this._cacheMisses++;
    const caller = await this._resolveCallerAddress();
    const tx  = await buildContractCallTx(
      this.rpcUrl, this.passphrase, caller,
      this.factoryId, 'protocol_fee_bps', [],
      undefined, undefined, this._txOptions(),
    );
    const val = await simulateReadOnly(this.rpcUrl, this.passphrase, tx);
    return scValToU32(val);
  }

  /**
   * Fetch the current factory configuration (`feeBps`, `feeRecipient`) from
   * the DripFactory contract (#958).
   *
   * Every stream creation re-reading these from contract storage costs a
   * simulation for data that only changes through a governance action, so
   * the result is cached for `factoryConfigCacheTtlMs` (default 5 minutes).
   * Concurrent misses share a single simulation pair, and a failed fetch is
   * never cached. Mirrors `GovernorModule.getConfig()`.
   *
   * Call {@link clearFactoryConfigCache} to force the next call to
   * re-simulate, or set `factoryConfigCacheTtlMs: 0` to disable caching.
   *
   * @param signal - Abort signal; rejects with an `AbortError` if already
   *   aborted. Gates *this* call only — it never aborts an in-flight fetch
   *   that other concurrent callers are also awaiting.
   */
  async getFactoryConfig(signal?: AbortSignal): Promise<FactoryConfig> {
    if (signal?.aborted) throw new DOMException("Aborted", "AbortError");

    const cached = this.factoryConfigCache;
    if (cached && Date.now() < cached.expiresAt) {
      return { ...cached.value };
    }

    const value = await coalesceAsync(this.inFlightFactoryConfig, 'config', async () => {
      this._cacheMisses++;
      const caller = await this._resolveCallerAddress();

      const feeBpsTx = await buildContractCallTx(
        this.rpcUrl, this.passphrase, caller,
        this.factoryId, 'protocol_fee_bps', [],
      );
      const feeBpsVal = await simulateReadOnly(this.rpcUrl, this.passphrase, feeBpsTx);
      const feeBps = scValToU32(feeBpsVal);

      const feeRecipientTx = await buildContractCallTx(
        this.rpcUrl, this.passphrase, caller,
        this.factoryId, 'fee_recipient', [],
      );
      const feeRecipientVal = await simulateReadOnly(this.rpcUrl, this.passphrase, feeRecipientTx);
      // Contract returns Option<Address> — void = None, matching streamAddress().
      const feeRecipient = feeRecipientVal.switch().name === 'scvVoid'
        ? undefined
        : Address.fromScVal(feeRecipientVal).toString();

      const parsed: FactoryConfig = feeRecipient !== undefined ? { feeBps, feeRecipient } : { feeBps };
      // Stamped on completion, so the TTL bounds staleness from the moment
      // the data was actually read rather than from when the call started.
      this.factoryConfigCache = { value: parsed, expiresAt: Date.now() + this.factoryConfigCacheTtlMs };
      return parsed;
    });

    // `coalesceAsync` holds on to a *fulfilled* promise, which would pin the
    // first result forever and defeat the TTL. Release the entry once the
    // shared fetch has settled; a rejection was already evicted by
    // `coalesceAsync` itself.
    this.inFlightFactoryConfig.delete('config');

    return { ...value };
  }

  /** Drop the cached `getFactoryConfig()` read so the next call re-simulates. */
  clearFactoryConfigCache(): void {
    this.factoryConfigCache = undefined;
  }

  /**
   * Fetch aggregate stream counters from the DripFactory contract (#1348).
   *
   * Returns `{ totalCreated, activeCount, pausedCount, canceledCount }` as
   * `bigint` values decoded from the contract's storage. RPC errors are
   * surfaced as typed {@link StreamFiError} instances.
   *
   * @param signal - Abort signal; rejects with an `AbortError` if already
   *   aborted.
   */
  async getFactoryMetrics(signal?: AbortSignal): Promise<FactoryMetrics> {
    if (signal?.aborted) throw new DOMException('Aborted', 'AbortError');
    const caller = await this._resolveCallerAddress();

    const readU64 = async (method: string): Promise<bigint> => {
      const tx = await buildContractCallTx(
        this.rpcUrl, this.passphrase, caller,
        this.factoryId, method, [],
        undefined, undefined, this._txOptions(),
      );
      const val = await simulateReadOnly(this.rpcUrl, this.passphrase, tx);
      return scValToU64(val);
    };

    const [totalCreated, activeCount, pausedCount, canceledCount] = await Promise.all([
      readU64('total_created'),
      readU64('active_count'),
      readU64('paused_count'),
      readU64('canceled_count'),
    ]);

    return { totalCreated, activeCount, pausedCount, canceledCount };
  }

  /**
   * Fetch the active protocol fee configuration from the DripFactory contract
   * (#1349).
   *
   * Validates that the returned basis points fall within `[0, 10_000]`.
   * The result is cached for `factoryConfigCacheTtlMs` (default 5 minutes);
   * pass `ttlOverrideMs` to use a different TTL for this call. Concurrent
   * cache misses share a single simulation pair.
   *
   * @param signal - Abort signal; rejects with an `AbortError` if already
   *   aborted.
   * @param ttlOverrideMs - Optional TTL override for this lookup's cache
   *   entry. Defaults to `factoryConfigCacheTtlMs`.
   */
  async getProtocolFeeConfig(signal?: AbortSignal, ttlOverrideMs?: number): Promise<ProtocolFeeConfig> {
    if (signal?.aborted) throw new DOMException('Aborted', 'AbortError');

    const ttl = ttlOverrideMs ?? this.factoryConfigCacheTtlMs;

    const cached = this.factoryConfigCache;
    if (cached && Date.now() < cached.expiresAt) {
      const { feeBps, feeRecipient } = cached.value;
      return { feeBps, recipient: feeRecipient ?? null };
    }

    const value = await coalesceAsync(this.inFlightFactoryConfig, 'config', async () => {
      this._cacheMisses++;
      const caller = await this._resolveCallerAddress();

      const feeBpsTx = await buildContractCallTx(
        this.rpcUrl, this.passphrase, caller,
        this.factoryId, 'protocol_fee_bps', [],
      );
      const feeBpsVal = await simulateReadOnly(this.rpcUrl, this.passphrase, feeBpsTx);
      const feeBps = scValToU32(feeBpsVal);

      if (feeBps < 0 || feeBps > 10_000) {
        throw new Error(`getProtocolFeeConfig: feeBps ${feeBps} is outside the valid range [0, 10_000].`);
      }

      const feeRecipientTx = await buildContractCallTx(
        this.rpcUrl, this.passphrase, caller,
        this.factoryId, 'fee_recipient', [],
      );
      const feeRecipientVal = await simulateReadOnly(this.rpcUrl, this.passphrase, feeRecipientTx);
      const feeRecipient = feeRecipientVal.switch().name === 'scvVoid'
        ? undefined
        : Address.fromScVal(feeRecipientVal).toString();

      const parsed: FactoryConfig = feeRecipient !== undefined ? { feeBps, feeRecipient } : { feeBps };
      this.factoryConfigCache = { value: parsed, expiresAt: Date.now() + ttl };
      return parsed;
    });

    this.inFlightFactoryConfig.delete('config');

    return { feeBps: value.feeBps, recipient: value.feeRecipient ?? null };
  }

  /**
   * Check if the factory is paused by governance.
   * When paused, stream creation will fail.
   *
   * Reads the `paused` storage key from the factory contract.
   */
  async factoryPaused(signal?: AbortSignal): Promise<boolean> {
    if (signal?.aborted) throw new DOMException("Aborted", "AbortError");
    this._cacheMisses++;
    const caller = await this._resolveCallerAddress();
    const tx  = await buildContractCallTx(
      this.rpcUrl, this.passphrase, caller,
      this.factoryId, 'paused', [],
      undefined, undefined, this._txOptions(),
    );
    const val = await simulateReadOnly(this.rpcUrl, this.passphrase, tx);
    // Contract returns a boolean (scvBool)
    if (val.switch().name !== 'scvBool') {
      throw new Error(`Expected a bool ScVal, got "${val.switch().name}" instead.`);
    }
    // TypeScript doesn't narrow the return type of .value() after switch check,
    // so we assert it as boolean since we've verified the variant.
    return val.value() as boolean;
  }

  /**
   * Pause metadata (timestamp and reason) reported by the factory.
   * Fields the contract does not expose resolve to `null`.
   */
  async factoryPauseInfo(signal?: AbortSignal): Promise<{ pausedAt: number | null; reason: string | null }> {
    if (signal?.aborted) throw new DOMException("Aborted", "AbortError");
    const caller = await this._resolveCallerAddress();

    let pausedAt: number | null = null;
    try {
      const tx = await buildContractCallTx(
        this.rpcUrl, this.passphrase, caller,
        this.factoryId, 'paused_at', [],
        undefined, undefined, this._txOptions(),
      );
      const val = await simulateReadOnly(this.rpcUrl, this.passphrase, tx);
      pausedAt = Number(scValToU64(val));
    } catch {
      pausedAt = null;
    }

    let reason: string | null = null;
    try {
      const tx = await buildContractCallTx(
        this.rpcUrl, this.passphrase, caller,
        this.factoryId, 'pause_reason', [],
        undefined, undefined, this._txOptions(),
      );
      const val = await simulateReadOnly(this.rpcUrl, this.passphrase, tx);
      reason = scValToString(val);
    } catch {
      reason = null;
    }

    return { pausedAt, reason };
  }

  private parseU64Vec(val: xdr.ScVal): bigint[] {
    const items = val.vec();
    if (!items) return [];
    return items.map(v => scValToU64(v));
  }

  // ── Issue #1347: listStreamsByRecipient ───────────────────────────────────

  /**
   * List streams where `recipient` is the stream recipient, with cursor
   * pagination and optional {@link StreamStatus} filtering.
   *
   * Page size is clamped to `[1, MAX_LIST_LIMIT]` (default `DEFAULT_LIST_LIMIT`).
   * Pass `options.status` to filter the returned items to a specific stream
   * state; the cursor still advances over the full unfiltered page so
   * multi-page traversal terminates correctly even when many streams are
   * filtered out.
   *
   * @example
   * ```ts
   * // First page of active streams for a recipient
   * const page = await factory.listStreamsByRecipient('G...', { status: StreamStatus.Active });
   * // Next page
   * if (page.hasMore) {
   *   const next = await factory.listStreamsByRecipient('G...', { cursor: page.nextCursor! });
   * }
   * ```
   */
  async listStreamsByRecipient(
    recipient: string,
    options: ListStreamsByRecipientOptions = {},
  ): Promise<ListStreamsByRecipientResult> {
    const { cursor, limit = DEFAULT_LIST_LIMIT, status, signal } = options;
    if (signal?.aborted) throw new DOMException('Aborted', 'AbortError');

    const offset = decodeStreamCursor(cursor);
    const { ids, hasMore } = await this.streamsByRecipient(recipient, offset, limit, signal);

    // Resolve stream infos for status filtering when a filter is requested.
    let items: StreamInfo[];
    if (status !== undefined && ids.length > 0) {
      const addresses = await Promise.all(ids.map(id => this.streamAddress(id, signal)));
      const validAddresses = addresses.filter((a): a is string => a !== null);
      const infos = await this.getMultipleStreamInfos(validAddresses, signal);
      const now = Math.floor(Date.now() / 1000);
      items = infos.filter(info => deriveStreamStatus(info, now) === status);
    } else {
      // No status filter — resolve addresses but skip full info fetch
      const addresses = await Promise.all(ids.map(id => this.streamAddress(id, signal)));
      const validAddresses = addresses.filter((a): a is string => a !== null);
      items = await this.getMultipleStreamInfos(validAddresses, signal);
    }

    const nextCursor = hasMore ? encodeStreamCursor(offset + ids.length) : null;
    return { items, nextCursor, hasMore };
  }
}

/**
 * Parameters for predicting a stream contract address.
 */
export interface PredictStreamAddressParams {
  /** The factory contract address (deployer). */
  factoryAddress: string;
  /** The salt used for deployment (32 bytes). Typically derived from stream ID/sequence. */
  salt: Uint8Array | Buffer | string;
  /** Network passphrase (e.g., Networks.TESTNET, Networks.PUBLIC). */
  networkPassphrase: string;
}

/**
 * Predicts the Soroban contract address that will be deployed by the factory
 * using the given salt. This allows integrators to display the future contract
 * address to users before the transaction is mined.
 *
 * The address is computed as:
 *   contractId = sha256(networkPassphrase + ContractIdPreimageFromAddress(factoryAddress, salt))
 *
 * @example
 * ```ts
 * import { predictStreamAddress } from '@conduit-protocol/sdk';
 * import { Networks } from '@stellar/stellar-sdk';
 *
 * const streamId = 42n;
 * const salt = Buffer.alloc(32);
 * salt.writeBigUInt64BE(streamId); // or use the factory's salt derivation scheme
 *
 * const predictedAddress = predictStreamAddress({
 *   factoryAddress: 'CABC...',
 *   salt,
 *   networkPassphrase: Networks.TESTNET,
 * });
 * // predictedAddress: 'CDEF...'
 * ```
 */
export function predictStreamAddress(params: PredictStreamAddressParams): string {
  const { factoryAddress, salt, networkPassphrase } = params;

  // Normalize salt to 32-byte Buffer
  let saltBytes: Buffer;
  if (typeof salt === 'string') {
    // Assume hex string
    saltBytes = Buffer.from(salt, 'hex');
  } else if (salt instanceof Uint8Array) {
    saltBytes = Buffer.from(salt);
  } else {
    saltBytes = salt;
  }

  if (saltBytes.length !== 32) {
    throw new Error(`Salt must be 32 bytes, got ${saltBytes.length} bytes`);
  }

  // Decode factory address to get the ScAddress
  const factoryScAddress = Address.fromString(factoryAddress).toScAddress();

  // Build ContractIdPreimageFromAddress
  const contractIdPreimage = xdr.ContractIdPreimage.contractIdPreimageFromAddress(
    new xdr.ContractIdPreimageFromAddress({
      address: factoryScAddress,
      salt: xdr.Uint256.fromXDR(saltBytes),
    }),
  );

  // Compute network ID (sha256 of network passphrase)
  const networkId = hash(Buffer.from(networkPassphrase));

  // Build HashIdPreimageContractId
  const hashIdPreimage = xdr.HashIdPreimage.envelopeTypeContractId(
    new xdr.HashIdPreimageContractId({
      networkId: networkId,
      contractIdPreimage: contractIdPreimage,
    }),
  );

  // Hash the preimage to get the contract ID
  const contractIdBytes = hash(hashIdPreimage.toXDR());

  // Encode as StrKey contract address (C...)
  return StrKey.encodeContract(contractIdBytes);
}

/**
 * Convenience function to derive a salt from a stream ID (u64).
 * Pads the 8-byte stream ID to 32 bytes (big-endian).
 *
 * @example
 * ```ts
 * const salt = streamIdToSalt(42n); // 32-byte Buffer with 42 in the last 8 bytes
 * ```
 */
export function streamIdToSalt(streamId: bigint | number): Buffer {
  const salt = Buffer.alloc(32);
  const id = BigInt(streamId);
  // Write as big-endian u64 in the last 8 bytes
  for (let i = 0; i < 8; i++) {
    salt[31 - i] = Number((id >> (8n * BigInt(i))) & 0xffn);
  }
  return salt;
}
