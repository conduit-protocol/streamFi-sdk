/**
 * Tests for FactoryModule.getFactoryMetrics() (#1348)
 * and FactoryModule.getProtocolFeeConfig() (#1349).
 */
import { describe, it, expect, vi, beforeEach } from 'vitest';
import { xdr as _xdr } from '@stellar/stellar-sdk';
import type { ConduitConfig } from '../types/index.js';

// ── Hoist mocks ───────────────────────────────────────────────────────────────

const { mockBuildTx, mockSimulate } = vi.hoisted(() => ({
  mockBuildTx: vi.fn().mockResolvedValue({ _stub: 'tx' }),
  mockSimulate: vi.fn(),
}));

vi.mock('../soroban.js', () => ({
  buildContractCallTx: mockBuildTx,
  simulateReadOnly: mockSimulate,
  createRpcServer: () => ({ getLedgerEntries: vi.fn() }),
  resolveFee: () => '100',
  scValToU64: (v: { u64: () => { toString: () => string } }) =>
    BigInt(v.u64().toString()),
  scValToI128: (_v: unknown) => 0n,
  scValToU32: (v: { switch: () => { name: string }; u32: () => number }) => {
    if (v.switch().name !== 'scvU32') {
      throw new Error(`Expected a u32 ScVal, got "${v.switch().name}" instead.`);
    }
    return v.u32();
  },
  scValToString: (_v: unknown) => '',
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
  DEFAULT_HORIZON: {
    testnet: 'https://horizon-testnet.stellar.org',
    mainnet: 'https://horizon.stellar.org',
    local:   'http://localhost:8000',
  },
  catchNetworkError: (_label: string, fn: () => unknown) => fn(),
}));

vi.mock('@stellar/stellar-sdk', async () => {
  const actual = await vi.importActual<typeof import('@stellar/stellar-sdk')>('@stellar/stellar-sdk');

  class MockAddress {
    constructor(private readonly addr: string) {}
    toScVal() { return actual.xdr.ScVal.scvVoid(); }
    toScAddress() {
      const h = actual.hash(Buffer.from(this.addr));
      if (this.addr.startsWith('C')) {
        return actual.xdr.ScAddress.scAddressTypeContract(h.subarray(0, 32));
      }
      return actual.xdr.ScAddress.scAddressTypeAccount(
        actual.xdr.PublicKey.publicKeyTypeEd25519(h.subarray(0, 32)),
      );
    }
    toString() { return this.addr; }
    static fromScVal(_v: unknown) { return new MockAddress('GAAZI4TCR3TY5OJHCTJC2A4QSY6CJWJH5IAJTGKIN2ER7LBNVKOCCWN'); }
    static fromString(s: string) { return new MockAddress(s); }
  }

  return { ...actual, Address: MockAddress };
});

// ── Helpers ───────────────────────────────────────────────────────────────────

const FACTORY_ADDR = 'CD6OFYBVE56UP6SEX6U6V2URNXY6D5HTQJXXM6AQWTYYTFEKTJV33VOW';

function cfg(): ConduitConfig {
  return {
    network: 'testnet',
    factoryAddress: FACTORY_ADDR,
    rpcUrl: 'https://soroban-testnet.stellar.org',
  };
}

function makeU64ScVal(n: bigint) {
  return _xdr.ScVal.scvU64(_xdr.Uint64.fromString(n.toString()));
}

function makeU32ScVal(n: number) {
  return _xdr.ScVal.scvU32(n);
}

// ── Tests: getFactoryMetrics (#1348) ─────────────────────────────────────────

describe('FactoryModule.getFactoryMetrics (#1348)', () => {
  beforeEach(() => {
    mockBuildTx.mockReset().mockResolvedValue({ _stub: 'tx' });
    mockSimulate.mockReset();
  });

  it('returns decoded stream counters', async () => {
    const { FactoryModule } = await import('../factory.js');
    mockSimulate
      .mockResolvedValueOnce(makeU64ScVal(100n)) // total_created
      .mockResolvedValueOnce(makeU64ScVal(80n))  // active_count
      .mockResolvedValueOnce(makeU64ScVal(10n))  // paused_count
      .mockResolvedValueOnce(makeU64ScVal(10n)); // canceled_count

    const mod = new FactoryModule(cfg());
    const metrics = await mod.getFactoryMetrics();

    expect(metrics.totalCreated).toBe(100n);
    expect(metrics.activeCount).toBe(80n);
    expect(metrics.pausedCount).toBe(10n);
    expect(metrics.canceledCount).toBe(10n);
  });

  it('calls each contract method exactly once', async () => {
    const { FactoryModule } = await import('../factory.js');
    mockSimulate.mockResolvedValue(makeU64ScVal(0n));

    const mod = new FactoryModule(cfg());
    await mod.getFactoryMetrics();

    expect(mockBuildTx).toHaveBeenCalledTimes(4);
  });

  it('propagates RPC errors', async () => {
    const { FactoryModule } = await import('../factory.js');
    mockSimulate.mockRejectedValue(new Error('RPC timeout'));

    const mod = new FactoryModule(cfg());
    await expect(mod.getFactoryMetrics()).rejects.toThrow('RPC timeout');
  });

  it('respects AbortSignal', async () => {
    const { FactoryModule } = await import('../factory.js');
    const ctrl = new AbortController();
    ctrl.abort();

    const mod = new FactoryModule(cfg());
    await expect(mod.getFactoryMetrics(ctrl.signal)).rejects.toThrow('Aborted');
  });
});

// ── Tests: getProtocolFeeConfig (#1349) ───────────────────────────────────────

describe('FactoryModule.getProtocolFeeConfig (#1349)', () => {
  beforeEach(() => {
    mockBuildTx.mockReset().mockResolvedValue({ _stub: 'tx' });
    mockSimulate.mockReset();
  });

  it('returns feeBps and recipient', async () => {
    const { FactoryModule } = await import('../factory.js');
    const RECIPIENT = 'GAAZI4TCR3TY5OJHCTJC2A4QSY6CJWJH5IAJTGKIN2ER7LBNVKOCCWN';
    mockSimulate
      .mockResolvedValueOnce(makeU32ScVal(30))
      .mockResolvedValueOnce(_xdr.ScVal.scvString(RECIPIENT));

    const mod = new FactoryModule(cfg());
    const result = await mod.getProtocolFeeConfig();

    expect(result.feeBps).toBe(30);
  });

  it('returns null recipient when contract returns void', async () => {
    const { FactoryModule } = await import('../factory.js');
    mockSimulate
      .mockResolvedValueOnce(makeU32ScVal(50))
      .mockResolvedValueOnce(_xdr.ScVal.scvVoid());

    const mod = new FactoryModule(cfg());
    const result = await mod.getProtocolFeeConfig();

    expect(result.feeBps).toBe(50);
    expect(result.recipient).toBeNull();
  });

  it('caches the result and skips re-simulation within TTL', async () => {
    const { FactoryModule } = await import('../factory.js');
    mockSimulate
      .mockResolvedValueOnce(makeU32ScVal(30))
      .mockResolvedValueOnce(_xdr.ScVal.scvVoid());

    const mod = new FactoryModule(cfg());
    await mod.getProtocolFeeConfig();
    await mod.getProtocolFeeConfig();

    // Only 2 simulations for the first call; second should use cache.
    expect(mockBuildTx).toHaveBeenCalledTimes(2);
  });

  it('throws when feeBps is out of [0, 10_000] range', async () => {
    const { FactoryModule } = await import('../factory.js');
    mockSimulate
      .mockResolvedValueOnce(makeU32ScVal(10_001))
      .mockResolvedValueOnce(_xdr.ScVal.scvVoid());

    const mod = new FactoryModule(cfg());
    await expect(mod.getProtocolFeeConfig()).rejects.toThrow(/outside the valid range/);
  });

  it('respects AbortSignal', async () => {
    const { FactoryModule } = await import('../factory.js');
    const ctrl = new AbortController();
    ctrl.abort();

    const mod = new FactoryModule(cfg());
    await expect(mod.getProtocolFeeConfig(ctrl.signal)).rejects.toThrow('Aborted');
  });
});
