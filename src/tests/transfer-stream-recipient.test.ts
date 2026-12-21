/**
 * Tests for StreamsModule.proposeStreamRecipient / acceptStreamRecipient (#1346).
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

const FACTORY_ADDR  = 'CAAQCAIBAEAQCAIBAEAQCAIBAEAQCAIBAEAQCAIBAEAQCAIBAEAQC526';
const STREAM_ADDR   = 'CBAQCAIBAEAQCAIBAEAQCAIBAEAQCAIBAEAQCAIBAEAQCAIBAEAQCAIBAE';
const VALID_G_ADDR  = Keypair.random().publicKey();
const VALID_C_ADDR  = 'CAAQCAIBAEAQCAIBAEAQCAIBAEAQCAIBAEAQCAIBAEAQCAIBAEAQC526';

function makeConfig(): ConduitConfig {
  return {
    network:        'testnet',
    factoryAddress: FACTORY_ADDR,
    keypair:        Keypair.random(),
  };
}

// ── Tests ─────────────────────────────────────────────────────────────────────

describe('StreamsModule.proposeStreamRecipient (#1346)', () => {
  beforeEach(() => {
    mockStreamAddress.mockReset().mockResolvedValue(STREAM_ADDR);
    mockSend.mockReset().mockResolvedValue({ status: 'PENDING', hash: 'txhash-propose' });
    mockGetTransaction.mockReset().mockResolvedValue({ status: 'SUCCESS' });
    mockAssemble.mockReset().mockReturnValue({ build: () => ({ sign: mockSign }) });
    mockSign.mockReset();
  });

  it('returns txHash and pendingRecipient on success with G-address', async () => {
    const { StreamsModule } = await import('../streams.js');
    const sdk = new StreamsModule(makeConfig());
    vi.spyOn(sdk as any, '_invoke').mockResolvedValue('txhash-propose');

    const result = await sdk.proposeStreamRecipient('1', VALID_G_ADDR);
    expect(result.txHash).toBe('txhash-propose');
    expect(result.pendingRecipient).toBe(VALID_G_ADDR);
  });

  it('accepts valid C-address', async () => {
    const { StreamsModule } = await import('../streams.js');
    const sdk = new StreamsModule(makeConfig());
    vi.spyOn(sdk as any, '_invoke').mockResolvedValue('txhash-propose');

    const result = await sdk.proposeStreamRecipient('1', VALID_C_ADDR);
    expect(result.pendingRecipient).toBe(VALID_C_ADDR);
  });

  it('throws for a malformed address', async () => {
    const { StreamsModule } = await import('../streams.js');
    const sdk = new StreamsModule(makeConfig());

    await expect(sdk.proposeStreamRecipient('1', 'not-an-address')).rejects.toThrow(
      /invalid recipient address/i,
    );
  });

  it('throws for an empty string', async () => {
    const { StreamsModule } = await import('../streams.js');
    const sdk = new StreamsModule(makeConfig());

    await expect(sdk.proposeStreamRecipient('1', '')).rejects.toThrow(
      /invalid recipient address/i,
    );
  });
});

describe('StreamsModule.acceptStreamRecipient (#1346)', () => {
  beforeEach(() => {
    mockStreamAddress.mockReset().mockResolvedValue(STREAM_ADDR);
    mockSend.mockReset().mockResolvedValue({ status: 'PENDING', hash: 'txhash-accept' });
    mockGetTransaction.mockReset().mockResolvedValue({ status: 'SUCCESS' });
    mockAssemble.mockReset().mockReturnValue({ build: () => ({ sign: mockSign }) });
    mockSign.mockReset();
  });

  it('returns transaction hash on success with valid caller', async () => {
    const { StreamsModule } = await import('../streams.js');
    const sdk = new StreamsModule(makeConfig());
    vi.spyOn(sdk as any, '_invoke').mockResolvedValue('txhash-accept');

    const result = await sdk.acceptStreamRecipient('1', VALID_G_ADDR);
    expect(result).toBe('txhash-accept');
  });

  it('throws for a malformed caller address', async () => {
    const { StreamsModule } = await import('../streams.js');
    const sdk = new StreamsModule(makeConfig());

    await expect(sdk.acceptStreamRecipient('1', 'bad-addr')).rejects.toThrow(
      /invalid caller address/i,
    );
  });
});
