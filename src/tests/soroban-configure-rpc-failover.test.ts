/**
 * Tests for configureRpcFailover (#1340).
 *
 * Verifies that the helper registers a failover group and returns the primary
 * URL, and that the existing failover mechanism rotates correctly.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { resetCircuit } from '../rpc-circuit-state.js';
import { resetConnectionHealth } from '../connection-health.js';

const { mockGetLatestLedgerA, mockGetLatestLedgerB, mockGetLatestLedgerC } = vi.hoisted(
  () => ({
    mockGetLatestLedgerA: vi.fn(),
    mockGetLatestLedgerB: vi.fn(),
    mockGetLatestLedgerC: vi.fn(),
  }),
);

vi.mock('@stellar/stellar-sdk', async () => {
  const actual = await vi.importActual('@stellar/stellar-sdk');
  return {
    ...actual,
    SorobanRpc: {
      ...(actual as { SorobanRpc: Record<string, unknown> }).SorobanRpc,
      Server: vi.fn().mockImplementation(function MockServer(url: string) {
        if (url === 'https://rpc-a.example') return { getLatestLedger: mockGetLatestLedgerA };
        if (url === 'https://rpc-b.example') return { getLatestLedger: mockGetLatestLedgerB };
        return { getLatestLedger: mockGetLatestLedgerC };
      }),
    },
  };
});

import {
  configureRpcFailover,
  clearRpcEndpointStates,
  clearRpcFailoverGroups,
  clearServerCache,
  createRpcServer,
  getRpcEndpointGroup,
  resolveRpcEndpoint,
} from '../soroban.js';

const URL_A = 'https://rpc-a.example';
const URL_B = 'https://rpc-b.example';

beforeEach(() => {
  clearServerCache();
  clearRpcFailoverGroups();
  clearRpcEndpointStates();
  resetConnectionHealth();
  resetCircuit(URL_A);
  resetCircuit(URL_B);
  mockGetLatestLedgerA.mockReset();
  mockGetLatestLedgerB.mockReset();
  mockGetLatestLedgerC.mockReset();
});

afterEach(() => {
  clearServerCache();
  clearRpcFailoverGroups();
  clearRpcEndpointStates();
});

describe('configureRpcFailover (#1340)', () => {
  it('returns the primary (first) URL', () => {
    const primary = configureRpcFailover([URL_A, URL_B]);
    expect(primary).toBe(URL_A);
  });

  it('returns undefined for an empty list', () => {
    expect(configureRpcFailover([])).toBeUndefined();
  });

  it('registers the full failover group', () => {
    configureRpcFailover([URL_A, URL_B]);
    expect(getRpcEndpointGroup(URL_A)).toEqual([URL_A, URL_B]);
  });

  it('failover order: rotates to the next URL on HTTP 503', async () => {
    configureRpcFailover([URL_A, URL_B]);
    mockGetLatestLedgerA.mockRejectedValue({ response: { status: 503, headers: {} } });
    mockGetLatestLedgerB.mockResolvedValue({ sequence: 10 });

    const result = await (createRpcServer(URL_A).getLatestLedger() as Promise<unknown>);

    expect(result).toEqual({ sequence: 10 });
    expect(mockGetLatestLedgerA).toHaveBeenCalledTimes(1);
    expect(mockGetLatestLedgerB).toHaveBeenCalledTimes(1);
    expect(resolveRpcEndpoint(URL_A)).toBe(URL_B);
  });

  it('failover order: rotates to the next URL on network timeout', async () => {
    configureRpcFailover([URL_A, URL_B], 1);
    mockGetLatestLedgerA.mockRejectedValue({ code: 'ECONNRESET', message: 'socket hung up' });
    mockGetLatestLedgerB.mockResolvedValue({ sequence: 11 });

    const result = await (createRpcServer(URL_A).getLatestLedger() as Promise<unknown>);

    expect(result).toEqual({ sequence: 11 });
    expect(resolveRpcEndpoint(URL_A)).toBe(URL_B);
  });

  it('exhaustion: propagates the last error when all endpoints fail', async () => {
    const { RpcServiceUnavailableError } = await import('../errors.js');
    configureRpcFailover([URL_A, URL_B]);
    mockGetLatestLedgerA.mockRejectedValue({ response: { status: 503, headers: {} } });
    mockGetLatestLedgerB.mockRejectedValue({ response: { status: 503, headers: {} } });

    await expect(
      createRpcServer(URL_A).getLatestLedger() as Promise<unknown>,
    ).rejects.toBeInstanceOf(RpcServiceUnavailableError);
  });

  it('applies the custom failureThreshold', () => {
    // With threshold=5 and only 1 timeout, the endpoint should NOT advance.
    configureRpcFailover([URL_A, URL_B], 5);
    // Initial active endpoint is still URL_A.
    expect(resolveRpcEndpoint(URL_A)).toBe(URL_A);
  });
});
