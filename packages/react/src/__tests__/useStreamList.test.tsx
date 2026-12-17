import { act, renderHook, waitFor } from '@testing-library/react';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { StreamInfo } from '@conduit-protocol/sdk';
import { useStreamList } from '../hooks/useStreamList.js';

const mockList = vi.fn();
const mockClient = { streams: { list: mockList } };

vi.mock('../context/useStreamFiClient.js', () => ({
  useStreamFiClient: () => ({ client: mockClient, isReady: true }),
}));

const streams: StreamInfo[] = [
  {
    id: 1n, address: 'C1', sender: 'G1', recipient: 'G2', token: 'native',
    ratePerSecond: 1n, startTime: 1, endTime: 4_000_000_000, withdrawn: 0n,
    paused: false, pausedAt: 0, cancelled: false, clawbackEnabled: false,
  },
  {
    id: 2n, address: 'C2', sender: 'G1', recipient: 'G2', token: 'USDC',
    ratePerSecond: 1n, startTime: 1, endTime: 4_000_000_000, withdrawn: 0n,
    paused: true, pausedAt: 0, cancelled: false, clawbackEnabled: false,
  },
  {
    id: 3n, address: 'C3', sender: 'G1', recipient: 'G2', token: 'USDC',
    ratePerSecond: 1n, startTime: 1, endTime: 4_000_000_000, withdrawn: 0n,
    paused: false, pausedAt: 0, cancelled: true, clawbackEnabled: false,
  },
];

describe('useStreamList filters', () => {
  beforeEach(() => {
    mockList.mockReset();
    mockList.mockResolvedValue({
      streams,
      nextCursor: undefined,
      hasNextPage: false,
    });
  });

  it('filters by lifecycle status and token and keeps equivalent filter results stable', async () => {
    const params = {};
    const { result, rerender } = renderHook(
      ({ filters }) => useStreamList(params, filters),
      { initialProps: { filters: { status: 'ACTIVE', token: 'NATIVE' } } },
    );

    await waitFor(() => expect(result.current.isLoading).toBe(false));
    expect(result.current.streams.map((stream) => stream.id)).toEqual([1n]);

    const filtered = result.current.streams;
    rerender({ filters: { status: 'active', token: 'native' } });
    expect(result.current.streams).toBe(filtered);
  });

  it('filters paused and cancelled streams without changing the source list', async () => {
    const params = {};
    const { result, rerender } = renderHook(
      ({ status }: { status: string }) => useStreamList(params, { status }),
      { initialProps: { status: 'paused' } },
    );

    await waitFor(() => expect(result.current.isLoading).toBe(false));
    expect(result.current.streams.map((stream) => stream.id)).toEqual([2n]);

    act(() => rerender({ status: 'cancelled' }));
    expect(result.current.streams.map((stream) => stream.id)).toEqual([3n]);
    expect(streams).toHaveLength(3);
  });
});
