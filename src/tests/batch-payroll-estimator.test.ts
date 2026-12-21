/**
 * Tests for estimateBatchPayrollCost() (#1354).
 */
import { describe, it, expect } from 'vitest';
import {
  estimateBatchPayrollCost,
  type PayrollItem,
  DEFAULT_CHUNK_SIZE,
} from '../batch-tx.js';

function makeItems(count: number): PayrollItem[] {
  return Array.from({ length: count }, (_, i) => ({
    contractId: `C${String(i).padStart(55, '0')}`,
    amount: BigInt((i + 1) * 100),
  }));
}

// ── Single-chunk payroll ───────────────────────────────────────────────────────

describe('estimateBatchPayrollCost — single chunk', () => {
  it('returns one chunk for a small payroll', async () => {
    const items = makeItems(3);
    const result = await estimateBatchPayrollCost(items);

    expect(result.chunks).toHaveLength(1);
    expect(result.chunks[0]!.chunkIndex).toBe(0);
    expect(result.chunks[0]!.itemCount).toBe(3);
    expect(result.chunks[0]!.error).toBeNull();
  });

  it('computes totalFeeStroops as baseFeeStroops * itemCount', async () => {
    const items = makeItems(5);
    const result = await estimateBatchPayrollCost(items, { baseFeeStroops: 200n });

    expect(result.totalFeeStroops).toBe(1_000n); // 200n * 5
    expect(result.chunks[0]!.estimatedFeeStroops).toBe(1_000n);
  });

  it('returns empty chunks and zero fee for an empty input', async () => {
    const result = await estimateBatchPayrollCost([]);
    expect(result.chunks).toHaveLength(0);
    expect(result.totalFeeStroops).toBe(0n);
  });
});

// ── Multi-chunk payroll ────────────────────────────────────────────────────────

describe('estimateBatchPayrollCost — multi-chunk', () => {
  it('splits items into the correct number of chunks', async () => {
    const items = makeItems(DEFAULT_CHUNK_SIZE + 10);
    const result = await estimateBatchPayrollCost(items);

    expect(result.chunks).toHaveLength(2);
    expect(result.chunks[0]!.itemCount).toBe(DEFAULT_CHUNK_SIZE);
    expect(result.chunks[1]!.itemCount).toBe(10);
  });

  it('accumulates totalFeeStroops across all chunks', async () => {
    const items = makeItems(60);
    const result = await estimateBatchPayrollCost(items, {
      chunkSize: 50,
      baseFeeStroops: 100n,
    });

    // chunk 0: 50 items × 100 = 5_000, chunk 1: 10 items × 100 = 1_000
    expect(result.totalFeeStroops).toBe(6_000n);
    expect(result.chunks).toHaveLength(2);
  });

  it('assigns sequential chunkIndex values', async () => {
    const items = makeItems(DEFAULT_CHUNK_SIZE * 3);
    const result = await estimateBatchPayrollCost(items);

    result.chunks.forEach((chunk, i) => {
      expect(chunk.chunkIndex).toBe(i);
    });
  });
});

// ── Validation ────────────────────────────────────────────────────────────────

describe('estimateBatchPayrollCost — validation', () => {
  it('throws RangeError for a non-positive chunkSize', async () => {
    await expect(estimateBatchPayrollCost(makeItems(1), { chunkSize: 0 })).rejects.toThrow(
      RangeError,
    );
    await expect(estimateBatchPayrollCost(makeItems(1), { chunkSize: -1 })).rejects.toThrow(
      RangeError,
    );
  });

  it('reports no errors on the successful chunks', async () => {
    const items = makeItems(10);
    const result = await estimateBatchPayrollCost(items);
    result.chunks.forEach((chunk) => {
      expect(chunk.error).toBeNull();
      expect(chunk.estimatedFeeStroops).not.toBeNull();
    });
  });
});
