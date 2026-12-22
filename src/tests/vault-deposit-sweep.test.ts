/**
 * Tests for VaultModule.depositToVault() and VaultModule.sweepDust() (#1350).
 */
import { describe, it, expect, vi, beforeEach } from 'vitest';
import { Keypair, xdr as _xdr } from '@stellar/stellar-sdk';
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
    local:   'Standalone Network ; February 2017',
  },
  DEFAULT_RPC: {
    testnet: 'https://soroban-testnet.stellar.org',
    mainnet: 'https://mainnet.sorobanrpc.com',
    local:   'http://localhost:8000/soroban/rpc',
  },
}));

// ── Helpers ───────────────────────────────────────────────────────────────────

const VAULT_ADDR  = 'CBQHNAXSI55GX2GN6D67GK7BHVPSLJUGZQEU7WJ5LKR5PNUCGLIMAO4K';
const TOKEN_ADDR  = Keypair.random().publicKey();
const RECIP_ADDR  = Keypair.random().publicKey();

function cfg(): ConduitConfig {
  return {
    network: 'testnet',
    rpcUrl: 'https://soroban-testnet.stellar.org',
    vaultAddress: VAULT_ADDR,
  } as ConduitConfig & { vaultAddress: string };
}

// ── Tests: depositToVault (#1350) ─────────────────────────────────────────────

describe('VaultModule.depositToVault (#1350)', () => {
  beforeEach(() => {
    mockBuildTx.mockReset().mockResolvedValue({ _stub: 'tx' });
    mockSimulate.mockReset().mockResolvedValue(_xdr.ScVal.scvVoid());
  });

  it('returns a DepositReceipt for a valid call', async () => {
    const { VaultModule } = await import('../vault.js');
    const mod = new VaultModule(cfg());
    const receipt = await mod.depositToVault(TOKEN_ADDR, RECIP_ADDR, 1_000n);

    expect(receipt.token).toBe(TOKEN_ADDR);
    expect(receipt.amount).toBe(1_000n);
    expect(receipt.recipient).toBe(RECIP_ADDR);
    expect(mockBuildTx).toHaveBeenCalledOnce();
  });

  it('throws when vaultAddress is missing', async () => {
    const { VaultModule } = await import('../vault.js');
    const mod = new VaultModule({ network: 'testnet', rpcUrl: 'https://soroban-testnet.stellar.org' });
    await expect(mod.depositToVault(TOKEN_ADDR, RECIP_ADDR, 1n)).rejects.toThrow(
      /vaultAddress is required/i,
    );
  });

  it('throws for a zero amount', async () => {
    const { VaultModule } = await import('../vault.js');
    const mod = new VaultModule(cfg());
    await expect(mod.depositToVault(TOKEN_ADDR, RECIP_ADDR, 0n)).rejects.toThrow(
      /positive bigint/i,
    );
  });

  it('throws for a negative amount', async () => {
    const { VaultModule } = await import('../vault.js');
    const mod = new VaultModule(cfg());
    await expect(mod.depositToVault(TOKEN_ADDR, RECIP_ADDR, -5n)).rejects.toThrow(
      /positive bigint/i,
    );
  });

  it('throws for an invalid token address', async () => {
    const { VaultModule } = await import('../vault.js');
    const mod = new VaultModule(cfg());
    await expect(mod.depositToVault('not-an-address', RECIP_ADDR, 100n)).rejects.toThrow(
      /invalid token address/i,
    );
  });

  it('throws for an invalid recipient address', async () => {
    const { VaultModule } = await import('../vault.js');
    const mod = new VaultModule(cfg());
    await expect(mod.depositToVault(TOKEN_ADDR, 'bad-addr', 100n)).rejects.toThrow(
      /invalid recipient address/i,
    );
  });

  it('respects AbortSignal', async () => {
    const { VaultModule } = await import('../vault.js');
    const ctrl = new AbortController();
    ctrl.abort();
    const mod = new VaultModule(cfg());
    await expect(mod.depositToVault(TOKEN_ADDR, RECIP_ADDR, 1n, ctrl.signal)).rejects.toThrow('Aborted');
  });
});

// ── Tests: sweepDust (#1350) ──────────────────────────────────────────────────

describe('VaultModule.sweepDust (#1350)', () => {
  beforeEach(() => {
    mockBuildTx.mockReset().mockResolvedValue({ _stub: 'tx' });
    mockSimulate.mockReset().mockResolvedValue(_xdr.ScVal.scvVoid());
  });

  it('returns a SweepReceipt for a valid call', async () => {
    const { VaultModule } = await import('../vault.js');
    const mod = new VaultModule(cfg());
    const receipt = await mod.sweepDust(TOKEN_ADDR, RECIP_ADDR, 50n);

    expect(receipt.token).toBe(TOKEN_ADDR);
    expect(receipt.amount).toBe(50n);
    expect(receipt.destination).toBe(RECIP_ADDR);
    expect(mockBuildTx).toHaveBeenCalledOnce();
  });

  it('throws when vaultAddress is missing', async () => {
    const { VaultModule } = await import('../vault.js');
    const mod = new VaultModule({ network: 'testnet', rpcUrl: 'https://soroban-testnet.stellar.org' });
    await expect(mod.sweepDust(TOKEN_ADDR, RECIP_ADDR, 1n)).rejects.toThrow(
      /vaultAddress is required/i,
    );
  });

  it('throws for a zero amount', async () => {
    const { VaultModule } = await import('../vault.js');
    const mod = new VaultModule(cfg());
    await expect(mod.sweepDust(TOKEN_ADDR, RECIP_ADDR, 0n)).rejects.toThrow(
      /positive bigint/i,
    );
  });

  it('throws for an invalid token address', async () => {
    const { VaultModule } = await import('../vault.js');
    const mod = new VaultModule(cfg());
    await expect(mod.sweepDust('bad', RECIP_ADDR, 1n)).rejects.toThrow(
      /invalid token address/i,
    );
  });

  it('throws for an invalid destination address', async () => {
    const { VaultModule } = await import('../vault.js');
    const mod = new VaultModule(cfg());
    await expect(mod.sweepDust(TOKEN_ADDR, 'bad', 1n)).rejects.toThrow(
      /invalid destination address/i,
    );
  });

  it('respects AbortSignal', async () => {
    const { VaultModule } = await import('../vault.js');
    const ctrl = new AbortController();
    ctrl.abort();
    const mod = new VaultModule(cfg());
    await expect(mod.sweepDust(TOKEN_ADDR, RECIP_ADDR, 1n, ctrl.signal)).rejects.toThrow('Aborted');
  });
});
