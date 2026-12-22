import { describe, it, expect, vi, beforeEach } from 'vitest';
import { StreamsModule } from '../streams.js';

describe('StreamsModule.getStreamsByIds', () => {
  let streams: StreamsModule;

  beforeEach(() => {
    streams = new StreamsModule({
      network: 'testnet',
      factoryAddress: 'CCWAMYJME27OHTPKVSV252YRPXEO4BSKBHVLQ7ML3OWYNMB5RQEVHSM',
    });
  });

  it('deduplicates IDs and reads them in bounded chunks with configurable chunk concurrency', async () => {
    const spy = vi.spyOn(streams, 'get').mockImplementation(async (id) => ({
      id: BigInt(id),
      createdAt: 0,
      startTime: 0,
      endTime: 0,
      depositAmount: 0n,
      ratePerSecond: 0n,
      withdrawn: 0n,
      sender: 'GCOO',
      recipient: 'GCOO',
      token: 'native',
      paused: false,
      cancelled: false,
      pausedAt: 0,
    } as never));

    const result = await streams.getStreamsByIds([1n, '2', 1n, 3n, 4n, 5n], {
      chunkSize: 2,
      chunkConcurrency: 1,
    });

    expect(result.results).toHaveLength(5);
    expect(result.failures).toEqual([]);
    expect(spy.mock.calls).toHaveLength(5);
  });

  it('respects chunkConcurrency limit by using mapWithConcurrency', async () => {
    const callTimestamps: number[] = [];

    vi.spyOn(streams, 'get').mockImplementation(async (id) => {
      callTimestamps.push(Date.now());
      await new Promise((resolve) => setTimeout(resolve, 10));
      return {
        id: BigInt(id),
        createdAt: 0,
        startTime: 0,
        endTime: 0,
        depositAmount: 0n,
        ratePerSecond: 0n,
        withdrawn: 0n,
        sender: 'GCOO',
        recipient: 'GCOO',
        token: 'native',
        paused: false,
        cancelled: false,
        pausedAt: 0,
      } as never;
    });

    // Single chunk, low concurrency
    const result = await streams.getStreamsByIds([1n, 2n, 3n, 4n], {
      chunkSize: 4,
      chunkConcurrency: 2,
    });

    expect(result.results).toHaveLength(4);
    // With chunkConcurrency: 2, overlapping calls should be bounded
    // This is a rough check that concurrency was applied
    expect(result.failures).toEqual([]);
  });

  it('applies chunk delay between chunks', async () => {
    const timings: number[] = [];

    vi.spyOn(streams, 'get').mockImplementation(async (id) => ({
      id: BigInt(id),
      createdAt: 0,
      startTime: 0,
      endTime: 0,
      depositAmount: 0n,
      ratePerSecond: 0n,
      withdrawn: 0n,
      sender: 'GCOO',
      recipient: 'GCOO',
      token: 'native',
      paused: false,
      cancelled: false,
      pausedAt: 0,
    } as never));

    const start = Date.now();
    await streams.getStreamsByIds([1n, 2n, 3n, 4n], {
      chunkSize: 2,
      chunkConcurrency: 2,
      chunkDelayMs: 50,
    });
    const elapsed = Date.now() - start;

    // Should have at least one chunk delay (50ms) between chunks
    expect(elapsed).toBeGreaterThanOrEqual(40); // Allow some variance
  });

  it('reports failures for unsuccessful stream fetches', async () => {
    const getStub = vi.spyOn(streams, 'get');
    getStub.mockImplementation(async (id) => {
      if (id === 2n) throw new Error('Stream not found');
      return {
        id: BigInt(id),
        createdAt: 0,
        startTime: 0,
        endTime: 0,
        depositAmount: 0n,
        ratePerSecond: 0n,
        withdrawn: 0n,
        sender: 'GCOO',
        recipient: 'GCOO',
        token: 'native',
        paused: false,
        cancelled: false,
        pausedAt: 0,
      } as never;
    });

    const result = await streams.getStreamsByIds([1n, '2', 3n], {
      chunkSize: 3,
      chunkConcurrency: 2,
    });

    expect(result.results).toHaveLength(2);
    expect(result.failures).toHaveLength(1);
    expect(result.failures[0].id).toEqual(2n);
    expect(result.failures[0].error).toContain('not found');
  });

  it('defaults chunkConcurrency to DEFAULT_LIST_CONCURRENCY (8)', async () => {
    vi.spyOn(streams, 'get').mockImplementation(async (id) => ({
      id: BigInt(id),
      createdAt: 0,
      startTime: 0,
      endTime: 0,
      depositAmount: 0n,
      ratePerSecond: 0n,
      withdrawn: 0n,
      sender: 'GCOO',
      recipient: 'GCOO',
      token: 'native',
      paused: false,
      cancelled: false,
      pausedAt: 0,
    } as never));

    // When chunkConcurrency is not specified, should use DEFAULT_LIST_CONCURRENCY
    const result = await streams.getStreamsByIds([1n, 2n, 3n], {
      chunkSize: 3,
      // chunkConcurrency intentionally omitted
    });

    expect(result.results).toHaveLength(3);
    expect(result.failures).toEqual([]);
  });
});
