export type { WalletAdapter, SignTransactionOptions, WalletCapabilities } from './types.js';

/** A browser wallet that was detected in the current environment. */
export interface AvailableWallet {
  id: 'freighter' | 'albedo';
  name: 'Freighter' | 'Albedo';
  /** The adapter class to instantiate after the user selects this wallet. */
  adapter: typeof FreighterWalletAdapter | typeof AlbedoWalletAdapter;
}

export { KeypairWalletAdapter } from './keypair.js';
export { DEFAULT_KEYSTORE_ITERATIONS, KEYSTORE_VERSION } from './keystore.js';
export type { Keystore, ExportKeystoreOptions } from './keystore.js';
export {
  WalletConnectAdapter,
  type WalletConnectAdapterOptions,
  type WalletConnectAppMetadata,
  type WalletConnectSessionChange,
  type WalletConnectDisconnectEvent,
  type WalletConnectSignClient,
  DEFAULT_WALLETCONNECT_PING_INTERVAL_MS,
  DEFAULT_WALLETCONNECT_PING_TIMEOUT_MS,
  DEFAULT_WALLETCONNECT_MAX_MISSED_PINGS,
} from './walletconnect.js';
export {
  FreighterWalletAdapter,
  DEFAULT_FREIGHTER_SIGN_TIMEOUT_MS,
  DEFAULT_FREIGHTER_WATCH_INTERVAL_MS,
  type FreighterWalletChange,
  type FreighterAccountChangeListener,
  type FreighterNetworkChangeListener,
  type FreighterWalletAdapterOptions,
  type FreighterApi,
  type FreighterNetworkDetails,
} from './freighter.js';
export {
  AlbedoWalletAdapter,
  AlbedoEnvelopeError,
  resolveAlbedoNetwork,
  verifyEnvelope,
  verifySignedEnvelope,
  validateSignedEnvelope,
  validateEnvelope,
  type AlbedoEnvelopeErrorReason,
  type VerifyEnvelopeOptions,
  type EnvelopeVerificationResult,
  type AlbedoSignOptions,
  type AlbedoWalletAdapterOptions,
  type AlbedoApi,
  type AlbedoPublicKeyResult,
  type AlbedoTxResult,
} from './albedo.js';

import { FreighterWalletAdapter } from './freighter.js';
import { AlbedoWalletAdapter } from './albedo.js';
import type { WalletAdapter } from './types.js';

/**
 * Detect browser wallet APIs without requesting access or opening a prompt.
 *
 * The function is asynchronous so wallet pickers can use it alongside other
 * connection discovery work. It is safe to call during SSR; in that case it
 * resolves to an empty list.
 */
export async function detectAvailableWallets(): Promise<AvailableWallet[]> {
  if (typeof globalThis === 'undefined') return [];

  const scope = globalThis as typeof globalThis & {
    freighter?: unknown;
    stellar?: unknown;
    albedo?: unknown;
  };
  const wallets: AvailableWallet[] = [];

  if (scope.freighter || scope.stellar) {
    wallets.push({ id: 'freighter', name: 'Freighter', adapter: FreighterWalletAdapter });
  }
  if (scope.albedo) {
    wallets.push({ id: 'albedo', name: 'Albedo', adapter: AlbedoWalletAdapter });
  }

  return wallets;
}

/**
 * Detect browser wallets and instantiate an adapter for each, in preference
 * order (Freighter, then Albedo).
 */
export async function detectAvailableAdapters(): Promise<WalletAdapter[]> {
  const wallets = await detectAvailableWallets();
  return wallets.map((wallet) =>
    wallet.id === 'freighter' ? new FreighterWalletAdapter() : new AlbedoWalletAdapter(),
  );
}

/**
 * Instantiate a wallet adapter for the first available browser wallet.
 * Throws when none is detected so quickstarts can surface an install prompt.
 */
export async function createAutoWalletAdapter(): Promise<WalletAdapter> {
  const [adapter] = await detectAvailableAdapters();
  if (!adapter) {
    throw new Error('createAutoWalletAdapter: no supported browser wallet detected');
  }
  return adapter;
}
