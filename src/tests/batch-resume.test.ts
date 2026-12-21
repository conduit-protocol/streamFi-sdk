/**
 * Tests for resumable batch execution (#1355).
 *
 * When a batch submission fails partway through, users can pass the previous
 * result back to submitBatch via options.resumeFrom to retry only the
 * SKIPPED and ERROR transactions, preserving SUCCESS and FAILED outcomes.
 */

import { describe, it, expect, vi, beforeEach } from 'vitest';
import { SorobanRpc } from '@stellar/stellar-sdk';

const { mockSendTransaction, mockGetTransaction } = vi.hoisted(() => ({
  mockSendTransaction: vi.fn(),
  mockGetTransaction:  vi.fn(),
}));

vi.mock('@stellar/stellar-sdk', async () => {
  const actual = await vi.importActual('@stellar/stellar-sdk');
  return {
    ...actual,
    Transaction: vi.fn().mockImplementation(function MockTransaction(xdr: string) {
      return { _xdr: xdr, toXDR: () => xdr };
    }),
    SorobanRpc: {
      ...(actual as any).SorobanRpc,
      Server: vi.fn().mockImplementation(function MockServer() {
        return {
          sendTransaction: mockSendTransaction,
          getTransaction:  mockGetTransaction,
        };
      }),
      Api: (actual as any).SorobanRpc.Api,
    },
  };
});

import {
  submitBatch,
  type BuiltBatchTransaction,
  type BatchSubmitOptions,
  type BatchSubmitResult,
} from '../batch-tx.js';
import { clearServerCache } from '../soroban.js';

// ── Helpers ───────────────────────────────────────────────────────────────────

const RPC_URL = 'http://localhost:8000/soroban/rpc';

function makeTx(index: number, method = 'op'): BuiltBatchTransaction {
  return { index, method, xdr: `XDR_${index}`, prepared: true };
}

function sendOk(index: number) {
  return { status: 'PENDING', hash: `HASH_${index}` };
}

function statusOk() {
  return { status: SorobanRpc.Api.GetTransactionStatus.SUCCESS };
}

const OPTS: BatchSubmitOptions = {
  pollIntervalMs:  0,
  maxPollAttempts: 3,
  networkPassphrase: 'Test SDF Network ; September 2015',
};

beforeEach(() => {
  clearServerCache();
  mockSendTransaction.mockReset();
  mockGetTransaction.mockReset();
});

// ── Tests ─────────────────────────────────────────────────────────────────────

describe('submitBatch — resumable batch execution', () => {
  it('resumes from a previous partial failure, preserving SUCCESS outcomes', async () => {
    // First run: tx0 succeeds, tx1 fails, tx2 is skipped
    const txs = [makeTx(0), makeTx(1), makeTx(2)];
    
    mockSendTransaction
      .mockResolvedValueOnce(sendOk(0))
      .mockResolvedValueOnce({ status: 'ERROR', errorResult: 'submit error' });
    
    mockGetTransaction.mockResolvedValue(statusOk());

    const firstRun = await submitBatch(txs, RPC_URL, OPTS);
    
    expect(firstRun.allSucceeded).toBe(false);
    expect(firstRun.firstFailureIndex).toBe(1);
    expect(firstRun.outcomes).toHaveLength(3);
    expect(firstRun.outcomes[0].status).toBe('SUCCESS');
    expect(firstRun.outcomes[1].status).toBe('FAILED');
    expect(firstRun.outcomes[2].status).toBe('SKIPPED');

    // Second run: resume from firstRun
    // tx0 should be preserved (not resubmitted)
    // tx1 should be preserved (FAILED state kept)
    // tx2 should be retried
    mockSendTransaction.mockReset();
    mockGetTransaction.mockReset();
    
    mockSendTransaction.mockResolvedValueOnce(sendOk(2));
    mockGetTransaction.mockResolvedValue(statusOk());

    const secondRun = await submitBatch(txs, RPC_URL, { ...OPTS, resumeFrom: firstRun });
    
    expect(secondRun.allSucceeded).toBe(false); // Still has tx1 FAILED
    expect(secondRun.firstFailureIndex).toBe(1);
    expect(secondRun.outcomes).toHaveLength(3);
    expect(secondRun.outcomes[0].status).toBe('SUCCESS');
    expect(secondRun.outcomes[0].txHash).toBe('HASH_0'); // Preserved from first run
    expect(secondRun.outcomes[1].status).toBe('FAILED'); // Preserved from first run
    expect(secondRun.outcomes[2].status).toBe('SUCCESS'); // Retried and succeeded
    expect(secondRun.outcomes[2].txHash).toBe('HASH_2');
    
    // sendTransaction should only be called once (for tx2)
    expect(mockSendTransaction).toHaveBeenCalledTimes(1);
  });

  it('retries ERROR transactions when resuming', async () => {
    // First run: tx0 succeeds, tx1 has a signing error, tx2 is skipped
    const txs = [makeTx(0), makeTx(1), makeTx(2)];
    
    mockSendTransaction.mockResolvedValueOnce(sendOk(0));
    mockGetTransaction.mockResolvedValue(statusOk());

    const signFail = vi.fn()
      .mockResolvedValueOnce('SIGNED_XDR_0')
      .mockRejectedValueOnce(new Error('Hardware wallet disconnected'));

    const firstRun = await submitBatch(txs, RPC_URL, { ...OPTS, sign: signFail });
    
    expect(firstRun.allSucceeded).toBe(false);
    expect(firstRun.firstFailureIndex).toBe(1);
    expect(firstRun.outcomes[0].status).toBe('SUCCESS');
    expect(firstRun.outcomes[1].status).toBe('ERROR');
    expect(firstRun.outcomes[1].error).toContain('Sign failed');
    expect(firstRun.outcomes[2].status).toBe('SKIPPED');

    // Second run: sign succeeds for tx1 this time
    mockSendTransaction.mockReset();
    mockGetTransaction.mockReset();
    
    mockSendTransaction
      .mockResolvedValueOnce(sendOk(1))
      .mockResolvedValueOnce(sendOk(2));
    mockGetTransaction.mockResolvedValue(statusOk());

    const signSuccess = vi.fn()
      .mockResolvedValue('SIGNED_XDR');

    const secondRun = await submitBatch(txs, RPC_URL, { ...OPTS, resumeFrom: firstRun, sign: signSuccess });
    
    expect(secondRun.allSucceeded).toBe(true);
    expect(secondRun.firstFailureIndex).toBe(-1);
    expect(secondRun.outcomes).toHaveLength(3);
    expect(secondRun.outcomes[0].status).toBe('SUCCESS');
    expect(secondRun.outcomes[1].status).toBe('SUCCESS'); // Retried and succeeded
    expect(secondRun.outcomes[2].status).toBe('SUCCESS'); // Retried and succeeded
    
    // sendTransaction called twice (tx1 and tx2)
    expect(mockSendTransaction).toHaveBeenCalledTimes(2);
  });

  it('preserves FAILED outcomes when resuming (does not retry failed txs)', async () => {
    // First run: tx0 fails on-chain
    const txs = [makeTx(0), makeTx(1)];
    
    mockSendTransaction.mockResolvedValueOnce({ status: 'ERROR', errorResult: 'contract error' });

    const firstRun = await submitBatch(txs, RPC_URL, OPTS);
    
    expect(firstRun.outcomes[0].status).toBe('FAILED');
    expect(firstRun.outcomes[1].status).toBe('SKIPPED');

    // Second run: tx0 should NOT be retried (FAILED is preserved)
    mockSendTransaction.mockReset();
    mockGetTransaction.mockReset();
    
    mockSendTransaction.mockResolvedValueOnce(sendOk(1));
    mockGetTransaction.mockResolvedValue(statusOk());

    const secondRun = await submitBatch(txs, RPC_URL, { ...OPTS, resumeFrom: firstRun });
    
    expect(secondRun.outcomes[0].status).toBe('FAILED');
    expect(secondRun.outcomes[1].status).toBe('SUCCESS');
    
    // sendTransaction called only once (for tx1, not tx0)
    expect(mockSendTransaction).toHaveBeenCalledTimes(1);
  });

  it('invokes onProgress callback with resumed transaction states', async () => {
    // First run: tx0 succeeds, tx1 is skipped due to abort
    const txs = [makeTx(0), makeTx(1)];
    
    mockSendTransaction.mockResolvedValueOnce(sendOk(0));
    mockGetTransaction.mockResolvedValue(statusOk());

    const abortController = new AbortController();
    const firstProgress = vi.fn();
    
    // Abort after first transaction succeeds
    mockGetTransaction.mockImplementationOnce(async () => {
      abortController.abort();
      return statusOk();
    });

    const firstRun = await submitBatch(txs, RPC_URL, { 
      ...OPTS, 
      signal: abortController.signal,
      onProgress: firstProgress,
    });
    
    expect(firstRun.outcomes[0].status).toBe('SUCCESS');
    expect(firstRun.outcomes[1].status).toBe('SKIPPED');
    expect(firstProgress).toHaveBeenCalledTimes(2);

    // Second run: resume and complete tx1
    mockSendTransaction.mockReset();
    mockGetTransaction.mockReset();
    
    mockSendTransaction.mockResolvedValueOnce(sendOk(1));
    mockGetTransaction.mockResolvedValue(statusOk());

    const secondProgress = vi.fn();

    const secondRun = await submitBatch(txs, RPC_URL, { 
      ...OPTS, 
      resumeFrom: firstRun,
      onProgress: secondProgress,
    });
    
    expect(secondRun.allSucceeded).toBe(true);
    expect(secondRun.outcomes[0].status).toBe('SUCCESS');
    expect(secondRun.outcomes[1].status).toBe('SUCCESS');
    
    // onProgress should only be called for the retried transaction (tx1)
    expect(secondProgress).toHaveBeenCalledTimes(1);
    expect(secondProgress).toHaveBeenCalledWith({
      index: 1,
      method: 'op',
      status: 'SUCCESS',
    });
  });

  it('works with an empty resumeFrom (no previous run)', async () => {
    const txs = [makeTx(0)];
    
    mockSendTransaction.mockResolvedValueOnce(sendOk(0));
    mockGetTransaction.mockResolvedValue(statusOk());

    // Pass undefined resumeFrom (same as no resume)
    const result = await submitBatch(txs, RPC_URL, { ...OPTS, resumeFrom: undefined });
    
    expect(result.allSucceeded).toBe(true);
    expect(result.outcomes[0].status).toBe('SUCCESS');
  });

  it('handles full success on resume when all previous were skipped', async () => {
    // Simulate a batch where everything was skipped (e.g., early abort)
    const txs = [makeTx(0), makeTx(1), makeTx(2)];
    
    const mockPreviousResult: BatchSubmitResult = {
      allSucceeded: false,
      firstFailureIndex: 0,
      outcomes: [
        { index: 0, method: 'op', status: 'SKIPPED', error: 'Aborted' },
        { index: 1, method: 'op', status: 'SKIPPED', error: 'Skipped because transaction 0 failed' },
        { index: 2, method: 'op', status: 'SKIPPED', error: 'Skipped because transaction 0 failed' },
      ],
    };

    mockSendTransaction
      .mockResolvedValueOnce(sendOk(0))
      .mockResolvedValueOnce(sendOk(1))
      .mockResolvedValueOnce(sendOk(2));
    mockGetTransaction.mockResolvedValue(statusOk());

    const result = await submitBatch(txs, RPC_URL, { ...OPTS, resumeFrom: mockPreviousResult });
    
    expect(result.allSucceeded).toBe(true);
    expect(result.firstFailureIndex).toBe(-1);
    expect(result.outcomes).toHaveLength(3);
    expect(result.outcomes.every(o => o.status === 'SUCCESS')).toBe(true);
    
    // All three should be retried
    expect(mockSendTransaction).toHaveBeenCalledTimes(3);
  });
});
