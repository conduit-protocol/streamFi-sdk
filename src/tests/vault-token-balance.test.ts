/**
 * Tests for VaultModule.getVaultTokenBalance (#1338).
 */
import { describe, it, expect, vi, beforeEach } from 'vitest';
import { xdr, Address } from '@stellar/stellar-sdk';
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

import { VaultModule } from '../vault.js';

const VAULT_ADDR = 'CBQHNAXSI55GX2GN6D67GK7BHVPSLJUGZQEU7WJ5LKR5PNUCGLIMAO4K';
// A valid C-prefixed contract address for a token.
const TOKEN_ADDR = 'CAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA';

function cfg(): ConduitConfig {
  return {
    network: 'testnet',
    rpcUrl: 'https://soroban-testnet.stellar.org',
    vaultAddress: VAULT_ADDR,
  } as ConduitConfig;
}

function makeScMap(entries: Array<[string, bigint]>): xdr.ScVal {
  const mapEntries = entries.map(([k, v]) => {
    const hi = Number(v >> 64n);
    const lo = Number(v & 0xFFFFFFFFFFFFFFFFn);
    return new xdr.ScMapEntry({
      key: xdr.ScVal.scvSymbol(k),
      val: xdr.ScVal.scvI128(
        new xdr.Int128Parts({ hi: xdr.Int64.fromNumber(hi), lo: xdr.Uint64.fromNumber(lo) }),
      ),
    });
  });
  return xdr.ScVal.scvMap(mapEntries);
}

describe('VaultModule.getVaultTokenBalance (#1338)', () => {
  let vault: VaultModule;

  beforeEach(() => {
    vault = new VaultModule(cfg());
    mockBuildTx.mockClear();
    mockSimulate.mockClear();
  });

  it('returns zero balances when both fields are 0', async () => {
    mockSimulate.mockResolvedValue(makeScMap([['reserved', 0n], ['available', 0n]]));

    const result = await vault.getVaultTokenBalance(TOKEN_ADDR);

    expect(result).toEqual({ reserved: 0n, available: 0n });
  });

  it('returns correct reserved and available values', async () => {
    mockSimulate.mockResolvedValue(
      makeScMap([['reserved', 500n], ['available', 1500n]]),
    );

    const result = await vault.getVaultTokenBalance(TOKEN_ADDR);

    expect(result.reserved).toBe(500n);
    expect(result.available).toBe(1500n);
  });

  it('calls the vault contract with the get_token_balance method', async () => {
    mockSimulate.mockResolvedValue(makeScMap([['reserved', 0n], ['available', 0n]]));

    await vault.getVaultTokenBalance(TOKEN_ADDR);

    expect(mockBuildTx).toHaveBeenCalledWith(
      expect.any(String),
      expect.any(String),
      expect.any(String),
      VAULT_ADDR,
      'get_token_balance',
      [expect.anything()],
    );
  });

  it('throws TypeError for an empty tokenAddress', async () => {
    await expect(vault.getVaultTokenBalance('')).rejects.toThrow(TypeError);
  });

  it('throws TypeError for a non-C-prefixed address', async () => {
    await expect(
      vault.getVaultTokenBalance('GAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAWHF'),
    ).rejects.toThrow(TypeError);
  });

  it('throws when vaultAddress is not configured', async () => {
    const noVault = new VaultModule({
      network: 'testnet',
      rpcUrl: 'https://soroban-testnet.stellar.org',
    } as ConduitConfig);

    await expect(noVault.getVaultTokenBalance(TOKEN_ADDR)).rejects.toThrow(
      /vaultAddress is required/,
    );
  });

  it('rejects with AbortError when signal is already aborted', async () => {
    const ctrl = new AbortController();
    ctrl.abort();

    await expect(
      vault.getVaultTokenBalance(TOKEN_ADDR, ctrl.signal),
    ).rejects.toMatchObject({ name: 'AbortError' });

    expect(mockBuildTx).not.toHaveBeenCalled();
  });
});
