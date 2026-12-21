/**
 * Tests for StreamsModule.withdrawFromStream (#1342).
 */
import { describe, it, expect, vi, beforeEach } from 'vitest';
import { Keypair, xdr } from '@stellar/stellar-sdk';
import type { ConduitConfig } from '../types/index.js';

// ── Mocks ─────────────────────────────────────────────────────────────────────

const { mockStreamAddress, mockWithdrawable, mockInvoke, mockSimulate, mockSend, mockGetTransaction, mockAssemble, mockSign } = vi.hoisted(() => ({
  mockStreamAddress: vi.fn(),
  mockWithdrawable:  vi.fn(),
  mockInvoke:        vi.fn().mockResolvedValue('txhash-withdraw'),
  mockSimulate:      vi.fn(),
  mockSend:          vi.fn(),
  mockGetTransaction: vi.fn(),
  mockAssemble:      vi.fn(),
  mockSign:          vi.fn(),
}));

vi.mock('../factory.js', () => ({
  FactoryModule: class {
    streamAddress = mockStreamAddress;
  },
}));

vi.mock('../soroban.js', async () => {
  const actual = await vi.importActual<typeof import('../soroban.js')>('../soroban.js');
  return {
    ...actual,
    buildContractCallTx: vi.fn().mockResolvedValue({ _stub: 'tx' }),
    catchNetworkError:   <T>(_label: string, promise: Promise<T>) => promise,
  };
});

vi.mock('@stellar/stellar-sdk', async () => {
  const actual = await vi.importActual<typeof import('@stellar/stellar-sdk')>('@stellar/stellar-sdk');
  return {
    ...actual,
    SorobanRpc: {
      ...actual.SorobanRpc,
      Server: class {
        simulateTransaction = mockSimulate;
        sendTransaction     = mockSend;
        getTransaction      = mockGetTransaction;
      },
      assembleTransaction: mockAssemble,
    },
  };
});

// ── Helpers ───────────────────────────────────────────────────────────────────

const FACTORY_ADDR = 'CAAQCAIBAEAQCAIBAEAQCAIBAEAQCAIBAEAQCAIBAEAQCAIBAEAQC526';
const STREAM_ADDR  = 'CBAQCAIBAEAQCAIBAEAQCAIBAEAQCAIBAEAQCAIBAEAQCAIBAEAQCAIBAE';

function makeConfig(): ConduitConfig {
  return {
    network:        'testnet',
    factoryAddress: FACTORY_ADDR,
    keypair:        Keypair.random(),
  };
}

function i128Scv(n: bigint) {
  const lo = n & 0xffffffffffffffffn;
  const hi = n >> 64n;
  return xdr.ScVal.scvI128(
    new xdr.Int128Parts({ hi: xdr.Int64.fromString(hi.toString()), lo: xdr.Uint64.fromString(lo.toString()) }),
  );
}

// ── Tests ─────────────────────────────────────────────────────────────────────

describe('StreamsModule.withdrawFromStream (#1342)', () => {
  beforeEach(() => {
    mockStreamAddress.mockReset().mockResolvedValue(STREAM_ADDR);
    mockSimulate.mockReset().mockResolvedValue({
      result: { retval: i128Scv(500n) },
      transactionData: {},
    });
    mockSend.mockReset().mockResolvedValue({ status: 'PENDING', hash: 'txhash-withdraw' });
    mockGetTransaction.mockReset().mockResolvedValue({ status: 'SUCCESS' });
    mockAssemble.mockReset().mockReturnValue({ build: () => ({ sign: mockSign }) });
    mockSign.mockReset();
  });

  it('defaults to full withdrawable balance when no amount is given', async () => {
    // Patch the prototype's withdrawable method to return a known balance
    const { StreamsModule } = await import('../streams.js');
    const sdk = new StreamsModule(makeConfig());
    vi.spyOn(sdk, 'withdrawable').mockResolvedValue(500n);
    vi.spyOn(sdk as any, '_invoke').mockResolvedValue('txhash-withdraw');

    const result = await sdk.withdrawFromStream('1');
    expect(result).toBe('txhash-withdraw');
    expect(sdk.withdrawable).toHaveBeenCalledWith(1n, undefined);
  });

  it('uses explicit amount when provided and within balance', async () => {
    const { StreamsModule } = await import('../streams.js');
    const sdk = new StreamsModule(makeConfig());
    vi.spyOn(sdk, 'withdrawable').mockResolvedValue(1000n);
    vi.spyOn(sdk as any, '_invoke').mockResolvedValue('txhash-withdraw');

    const result = await sdk.withdrawFromStream('1', 400n);
    expect(result).toBe('txhash-withdraw');
  });

  it('throws ConduitError when withdrawable balance is zero', async () => {
    const { StreamsModule } = await import('../streams.js');
    const sdk = new StreamsModule(makeConfig());
    vi.spyOn(sdk, 'withdrawable').mockResolvedValue(0n);

    await expect(sdk.withdrawFromStream('1')).rejects.toThrow(
      /nothing to withdraw/i,
    );
  });

  it('throws AmountExceedsWithdrawableError when amount > available', async () => {
    const { StreamsModule } = await import('../streams.js');
    const sdk = new StreamsModule(makeConfig());
    vi.spyOn(sdk, 'withdrawable').mockResolvedValue(100n);

    await expect(sdk.withdrawFromStream('1', 999n)).rejects.toThrow(
      /exceeds the withdrawable balance/i,
    );
  });

  it('rejects amount <= 0n synchronously', async () => {
    const { StreamsModule } = await import('../streams.js');
    const sdk = new StreamsModule(makeConfig());
    vi.spyOn(sdk, 'withdrawable').mockResolvedValue(100n);

    await expect(sdk.withdrawFromStream('1', 0n)).rejects.toThrow(
      /invalid amount/i,
    );
    await expect(sdk.withdrawFromStream('1', -1n)).rejects.toThrow(
      /invalid amount/i,
    );
  });
});
