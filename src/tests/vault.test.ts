import { describe, it, expect, vi, beforeEach } from 'vitest';
import { Address, Keypair, xdr as _xdr } from '@stellar/stellar-sdk';
import type { ConduitConfig } from '../types/index.js';

// ── Hoist mocks ───────────────────────────────────────────────────────────────

const { mockBuildTx, mockSimulate } = vi.hoisted(() => ({
  mockBuildTx: vi.fn().mockResolvedValue({ _stub: 'tx' }),
  mockSimulate: vi.fn(),
}));

vi.mock('../soroban.js', () => ({
  buildContractCallTx: mockBuildTx,
  simulateReadOnly: mockSimulate,
  NETWORK_PASSPHRASE: {
    testnet: 'Test SDF Network ; September 2015',
    mainnet: 'Public Global Stellar Network ; September 2015',
    local: 'Standalone Network ; February 2017',
  },
  DEFAULT_RPC: {
    testnet: 'https://soroban-testnet.stellar.org',
    mainnet: 'https://mainnet.sorobanrpc.com',
    local: 'http://localhost:8000/soroban/rpc',
  },
}));

// ── Helpers ───────────────────────────────────────────────────────────────────

const VAULT_ADDR = 'CBQHNAXSI55GX2GN6D67GK7BHVPSLJUGZQEU7WJ5LKR5PNUCGLIMAO4K';
const TOKEN_ADDR = Keypair.random().publicKey();

function cfg(withVaultAddress = true): ConduitConfig {
  const base: ConduitConfig = {
    network: 'testnet',
    rpcUrl: 'https://soroban-testnet.stellar.org',
  };
  if (withVaultAddress) {
    (base as any).vaultAddress = VAULT_ADDR;
  }
  return base;
}

// ── Tests ─────────────────────────────────────────────────────────────────────

beforeEach(() => {
  mockBuildTx.mockReset().mockResolvedValue({ _stub: 'tx' });
  mockSimulate.mockReset();
});

describe('VaultModule — construction', () => {
  it('does not throw when vaultAddress is missing (lazy check)', async () => {
    const { VaultModule } = await import('../vault.js');
    expect(() => new VaultModule(cfg(false))).not.toThrow();
  });

  it('isTokenAllowlisted() throws a clear error when vaultAddress was never set', async () => {
    const { VaultModule } = await import('../vault.js');
    const mod = new VaultModule(cfg(false));
    await expect(mod.isTokenAllowlisted(TOKEN_ADDR)).rejects.toThrow(
      /vaultAddress is required/i,
    );
  });
});

describe('VaultModule — isTokenAllowlisted', () => {
  it('returns true when token is allowlisted', async () => {
    const { VaultModule } = await import('../vault.js');
    mockSimulate.mockResolvedValueOnce(_xdr.ScVal.scvBool(true));

    const mod = new VaultModule(cfg());
    const result = await mod.isTokenAllowlisted(TOKEN_ADDR);
    expect(result).toBe(true);
    expect(mockBuildTx).toHaveBeenCalledOnce();
  });

  it('returns false when token is not allowlisted', async () => {
    const { VaultModule } = await import('../vault.js');
    mockSimulate.mockResolvedValueOnce(_xdr.ScVal.scvBool(false));

    const mod = new VaultModule(cfg());
    const result = await mod.isTokenAllowlisted(TOKEN_ADDR);
    expect(result).toBe(false);
  });

  it('caches the result and does not re-simulate within TTL', async () => {
    const { VaultModule } = await import('../vault.js');
    mockSimulate.mockResolvedValue(_xdr.ScVal.scvBool(true));

    const mod = new VaultModule(cfg());
    await mod.isTokenAllowlisted(TOKEN_ADDR);
    await mod.isTokenAllowlisted(TOKEN_ADDR);
    expect(mockBuildTx).toHaveBeenCalledOnce();
  });

  it('clearAllowlistCache forces re-simulation', async () => {
    const { VaultModule } = await import('../vault.js');
    mockSimulate.mockResolvedValue(_xdr.ScVal.scvBool(true));

    const mod = new VaultModule(cfg());
    await mod.isTokenAllowlisted(TOKEN_ADDR);
    mod.clearAllowlistCache(TOKEN_ADDR);
    await mod.isTokenAllowlisted(TOKEN_ADDR);
    expect(mockBuildTx).toHaveBeenCalledTimes(2);
  });

  it('respects AbortSignal', async () => {
    const { VaultModule } = await import('../vault.js');
    const abortController = new AbortController();
    abortController.abort();

    const mod = new VaultModule(cfg());
    await expect(
      mod.isTokenAllowlisted(TOKEN_ADDR, abortController.signal),
    ).rejects.toThrow('Aborted');
  });
});
