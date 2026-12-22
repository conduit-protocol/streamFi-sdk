/**
 * Tests for StreamsModule.topUpStreamWithAllowance (#1345).
 */
import { describe, it, expect, vi, beforeEach } from 'vitest';
import { Keypair } from '@stellar/stellar-sdk';
import type { ConduitConfig } from '../types/index.js';

// ── Mocks ─────────────────────────────────────────────────────────────────────

const { mockStreamAddress, mockSimulate, mockSend, mockGetTransaction, mockAssemble, mockSign } = vi.hoisted(() => ({
  mockStreamAddress:  vi.fn(),
  mockSimulate:       vi.fn(),
  mockSend:           vi.fn(),
  mockGetTransaction: vi.fn(),
  mockAssemble:       vi.fn(),
  mockSign:           vi.fn(),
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
const TOKEN_ADDR   = 'CCAQCAIBAEAQCAIBAEAQCAIBAEAQCAIBAEAQCAIBAEAQCAIBAEAQCAIBAE';

function makeConfig(): ConduitConfig {
  return {
    network:        'testnet',
    factoryAddress: FACTORY_ADDR,
    keypair:        Keypair.random(),
  };
}

// ── Tests ─────────────────────────────────────────────────────────────────────

describe('StreamsModule.topUpStreamWithAllowance (#1345)', () => {
  beforeEach(() => {
    mockStreamAddress.mockReset().mockResolvedValue(STREAM_ADDR);
    mockSend.mockReset().mockResolvedValue({ status: 'PENDING', hash: 'txhash-topup' });
    mockGetTransaction.mockReset().mockResolvedValue({ status: 'SUCCESS' });
    mockAssemble.mockReset().mockReturnValue({ build: () => ({ sign: mockSign }) });
    mockSign.mockReset();
  });

  it('rejects amount <= 0n synchronously', async () => {
    const { StreamsModule } = await import('../streams.js');
    const sdk = new StreamsModule(makeConfig());

    await expect(sdk.topUpStreamWithAllowance('1', 0n)).rejects.toThrow(/invalid amount/i);
    await expect(sdk.topUpStreamWithAllowance('1', -5n)).rejects.toThrow(/invalid amount/i);
  });

  it('calls topUp directly when autoApprove is false (default)', async () => {
    const { StreamsModule } = await import('../streams.js');
    const sdk = new StreamsModule(makeConfig());
    const topUpSpy = vi.spyOn(sdk, 'topUp').mockResolvedValue('txhash-topup');

    const result = await sdk.topUpStreamWithAllowance('1', 500n);
    expect(result).toBe('txhash-topup');
    expect(topUpSpy).toHaveBeenCalledWith('1', 500n, undefined);
  });

  it('checks allowance and approves when autoApprove is true and allowance is insufficient', async () => {
    const mockAllowance = vi.fn().mockResolvedValue(100n);
    const mockApprove   = vi.fn().mockResolvedValue('approve-hash');
    vi.doMock('../token.js', () => ({
      TokenModule: class {
        allowance = mockAllowance;
        approve   = mockApprove;
      },
    }));

    const { StreamsModule } = await import('../streams.js');
    const sdk = new StreamsModule(makeConfig());
    vi.spyOn(sdk, 'get').mockResolvedValue({
      id: 1n, address: STREAM_ADDR, token: TOKEN_ADDR,
      sender: '', recipient: '', ratePerSecond: 0n,
      startTime: 0, endTime: 0, withdrawn: 0n,
      paused: false, pausedAt: 0, cancelled: false, clawbackEnabled: false,
    });
    vi.spyOn(sdk, 'topUp').mockResolvedValue('txhash-topup');
    vi.spyOn(sdk as any, '_getSenderAddress').mockResolvedValue('GAAZI4TCR3TY5OJHCTJC2A4QSY6CJWJH5IAJTGKIN2ER7LBNVKOCCWN');

    const result = await sdk.topUpStreamWithAllowance('1', 500n, { autoApprove: true });
    expect(result).toBe('txhash-topup');
  });

  it('skips approve when allowance is already sufficient', async () => {
    const mockAllowance = vi.fn().mockResolvedValue(1000n);
    const mockApprove   = vi.fn();
    vi.doMock('../token.js', () => ({
      TokenModule: class {
        allowance = mockAllowance;
        approve   = mockApprove;
      },
    }));

    const { StreamsModule } = await import('../streams.js');
    const sdk = new StreamsModule(makeConfig());
    vi.spyOn(sdk, 'get').mockResolvedValue({
      id: 1n, address: STREAM_ADDR, token: TOKEN_ADDR,
      sender: '', recipient: '', ratePerSecond: 0n,
      startTime: 0, endTime: 0, withdrawn: 0n,
      paused: false, pausedAt: 0, cancelled: false, clawbackEnabled: false,
    });
    vi.spyOn(sdk, 'topUp').mockResolvedValue('txhash-topup');
    vi.spyOn(sdk as any, '_getSenderAddress').mockResolvedValue('GAAZI4TCR3TY5OJHCTJC2A4QSY6CJWJH5IAJTGKIN2ER7LBNVKOCCWN');

    await sdk.topUpStreamWithAllowance('1', 500n, { autoApprove: true });
    expect(mockApprove).not.toHaveBeenCalled();
  });
});
