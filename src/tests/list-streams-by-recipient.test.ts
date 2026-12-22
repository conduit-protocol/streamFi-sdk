/**
 * Tests for FactoryModule.listStreamsByRecipient (#1347).
 */
import { describe, it, expect, vi, beforeEach } from 'vitest';
import { xdr as _xdr } from '@stellar/stellar-sdk';
import type { ConduitConfig } from '../types/index.js';
import { StreamStatus } from '../types/index.js';

// ── Mocks ─────────────────────────────────────────────────────────────────────

const { mockBuildTx, mockSimulate, mockGetLedgerEntries } = vi.hoisted(() => ({
  mockBuildTx:           vi.fn().mockResolvedValue({ _stub: 'tx' }),
  mockSimulate:          vi.fn(),
  mockGetLedgerEntries:  vi.fn(),
}));

vi.mock('../soroban.js', () => ({
  buildContractCallTx:   mockBuildTx,
  simulateReadOnly:      mockSimulate,
  createRpcServer:       () => ({ getLedgerEntries: mockGetLedgerEntries }),
  resolveFee:            () => '100',
  scValToU64: (v: any) => BigInt(v.u64().toString()),
  scValToI128: (_v: any) => 0n,
  scValToU32: (v: any) => v.u32(),
  scValToString: (_v: any) => '',
  NETWORK_PASSPHRASE: {
    testnet:  'Test SDF Network ; September 2015',
    mainnet:  'Public Global Stellar Network ; September 2015',
    local:    'Standalone Network ; February 2017',
  },
  DEFAULT_RPC: {
    testnet:  'https://soroban-testnet.stellar.org',
    mainnet:  'https://mainnet.sorobanrpc.com',
    local:    'http://localhost:8000/soroban/rpc',
  },
  DEFAULT_HORIZON: {
    testnet:  'https://horizon-testnet.stellar.org',
    mainnet:  'https://horizon.stellar.org',
    local:    'http://localhost:8000',
  },
  catchNetworkError: (_label: string, fn: () => any) => fn(),
}));

vi.mock('@stellar/stellar-sdk', async () => {
  const actual = await vi.importActual<typeof import('@stellar/stellar-sdk')>('@stellar/stellar-sdk');
  class MockAddress {
    constructor(private readonly addr: string) {}
    toScVal() { return actual.xdr.ScVal.scvVoid(); }
    toScAddress() {
      const h = actual.hash(Buffer.from(this.addr));
      return actual.xdr.ScAddress.scAddressTypeContract(h.subarray(0, 32));
    }
    toString() { return this.addr; }
    static fromScVal(_v: unknown) { return new MockAddress(''); }
    static fromString(s: string)  { return new MockAddress(s); }
  }
  return { ...actual, Address: MockAddress };
});

// ── Helpers ───────────────────────────────────────────────────────────────────

const FACTORY_ADDR   = 'CD6OFYBVE56UP6SEX6U6V2URNXY6D5HTQJXXM6AQWTYYTFEKTJV33VOW';
const RECIPIENT_ADDR = 'GBBD47IF6LWK7P7MDEVSCWR7DPUWV3NY3DTQEVFL4NAT4AQH3ZLLFLA5';

function cfg(): ConduitConfig {
  return {
    network:        'testnet',
    factoryAddress: FACTORY_ADDR,
  };
}

function makeU64ScVal(n: bigint) {
  return _xdr.ScVal.scvU64(_xdr.Uint64.fromString(n.toString()));
}

function makeVoidScVal() {
  return _xdr.ScVal.scvVoid();
}

/** Minimal StreamInfo fixture */
function makeStreamInfo(overrides: Partial<import('../types/index.js').StreamInfo> = {}): import('../types/index.js').StreamInfo {
  return {
    id: 1n,
    address: 'CAAQCAIBAEAQCAIBAEAQCAIBAEAQCAIBAEAQCAIBAEAQCAIBAEAQC526',
    sender:   RECIPIENT_ADDR,
    recipient: RECIPIENT_ADDR,
    token:    'CAAQCAIBAEAQCAIBAEAQCAIBAEAQCAIBAEAQCAIBAEAQCAIBAEAQC526',
    ratePerSecond: 100n,
    startTime:   1_000_000,
    endTime:     2_000_000,
    withdrawn:   0n,
    paused:      false,
    pausedAt:    0,
    cancelled:   false,
    clawbackEnabled: false,
    ...overrides,
  };
}

// ── Tests ─────────────────────────────────────────────────────────────────────

describe('FactoryModule.listStreamsByRecipient (#1347)', () => {
  beforeEach(() => {
    mockBuildTx.mockReset().mockResolvedValue({ _stub: 'tx' });
    mockSimulate.mockReset();
    mockGetLedgerEntries.mockReset();
  });

  it('returns empty items and no nextCursor for an empty result set', async () => {
    // streamsByRecipient returns empty list
    mockSimulate.mockResolvedValue(_xdr.ScVal.scvVec([]));

    const { FactoryModule } = await import('../factory.js');
    const factory = new FactoryModule(cfg());

    vi.spyOn(factory, 'streamsByRecipient').mockResolvedValue({ ids: [], hasMore: false });
    vi.spyOn(factory, 'getMultipleStreamInfos').mockResolvedValue([]);

    const result = await factory.listStreamsByRecipient(RECIPIENT_ADDR);
    expect(result.items).toHaveLength(0);
    expect(result.nextCursor).toBeNull();
    expect(result.hasMore).toBe(false);
  });

  it('returns items and nextCursor when there are more pages', async () => {
    const { FactoryModule } = await import('../factory.js');
    const factory = new FactoryModule(cfg());

    const ids = Array.from({ length: 20 }, (_, i) => BigInt(i + 1));
    vi.spyOn(factory, 'streamsByRecipient').mockResolvedValue({ ids, hasMore: true });
    vi.spyOn(factory, 'streamAddress').mockResolvedValue('CAAQCAIBAEAQCAIBAEAQCAIBAEAQCAIBAEAQCAIBAEAQCAIBAEAQC526');
    vi.spyOn(factory, 'getMultipleStreamInfos').mockResolvedValue(ids.map(() => makeStreamInfo()));

    const result = await factory.listStreamsByRecipient(RECIPIENT_ADDR, { limit: 20 });
    expect(result.items).toHaveLength(20);
    expect(result.hasMore).toBe(true);
    expect(result.nextCursor).not.toBeNull();
    // Cursor encodes the offset (20)
    expect(Buffer.from(result.nextCursor!, 'base64').toString('utf8')).toBe('20');
  });

  it('filters by StreamStatus.Active when status option is set', async () => {
    const { FactoryModule } = await import('../factory.js');
    const factory = new FactoryModule(cfg());

    const now = Math.floor(Date.now() / 1000);
    const activeStream  = makeStreamInfo({ startTime: now - 100, endTime: now + 100, paused: false, cancelled: false });
    const pausedStream  = makeStreamInfo({ startTime: now - 100, endTime: now + 100, paused: true,  cancelled: false });

    vi.spyOn(factory, 'streamsByRecipient').mockResolvedValue({ ids: [1n, 2n], hasMore: false });
    vi.spyOn(factory, 'streamAddress').mockResolvedValue('CAAQCAIBAEAQCAIBAEAQCAIBAEAQCAIBAEAQCAIBAEAQCAIBAEAQC526');
    vi.spyOn(factory, 'getMultipleStreamInfos').mockResolvedValue([activeStream, pausedStream]);

    const result = await factory.listStreamsByRecipient(RECIPIENT_ADDR, { status: StreamStatus.Active });
    expect(result.items).toHaveLength(1);
    expect(result.items[0].paused).toBe(false);
  });

  it('advances cursor over full pages even when status filter removes all items', async () => {
    const { FactoryModule } = await import('../factory.js');
    const factory = new FactoryModule(cfg());

    const now = Math.floor(Date.now() / 1000);
    const cancelledStream = makeStreamInfo({ cancelled: true, startTime: now - 200, endTime: now - 100 });

    vi.spyOn(factory, 'streamsByRecipient').mockResolvedValue({ ids: [1n], hasMore: true });
    vi.spyOn(factory, 'streamAddress').mockResolvedValue('CAAQCAIBAEAQCAIBAEAQCAIBAEAQCAIBAEAQCAIBAEAQCAIBAEAQC526');
    vi.spyOn(factory, 'getMultipleStreamInfos').mockResolvedValue([cancelledStream]);

    const result = await factory.listStreamsByRecipient(RECIPIENT_ADDR, { status: StreamStatus.Active });
    // No active items, but hasMore is still true and cursor advances
    expect(result.items).toHaveLength(0);
    expect(result.hasMore).toBe(true);
    expect(result.nextCursor).not.toBeNull();
  });

  it('passes cursor through to streamsByRecipient as the correct offset', async () => {
    const { FactoryModule } = await import('../factory.js');
    const factory = new FactoryModule(cfg());

    const spyByRecipient = vi.spyOn(factory, 'streamsByRecipient').mockResolvedValue({ ids: [], hasMore: false });
    vi.spyOn(factory, 'getMultipleStreamInfos').mockResolvedValue([]);

    const cursor = Buffer.from('40', 'utf8').toString('base64');
    await factory.listStreamsByRecipient(RECIPIENT_ADDR, { cursor, limit: 10 });

    expect(spyByRecipient).toHaveBeenCalledWith(RECIPIENT_ADDR, 40, 10, undefined);
  });
});
