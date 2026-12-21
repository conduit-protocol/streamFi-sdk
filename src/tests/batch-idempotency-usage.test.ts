import {
  computeBatchIdempotencyHash,
  buildBatchTransactionsSync,
  type BuiltBatchTransaction,
  type BuildableOperation,
  type BatchTransactionContext,
} from "../batch-tx.js";
import { describe, it, expect } from "vitest";
import { Networks } from "@stellar/stellar-sdk";

describe("Batch idempotency hash usage for safe retries", () => {
  const context: BatchTransactionContext = {
    contractId: "CAAQCAIBAEAQCAIBAEAQCAIBAEAQCAIBAEAQCAIBAEAQCAIBAEAQC526",
    sourceAccount: "GAAQCAIBAEAQCAIBAEAQCAIBAEAQCAIBAEAQCAIBAEAQCAIBAEAQDZ7H",
    network: "testnet",
    sequence: "100",
  };

  const payrollChunk: BuildableOperation[] = [
    {
      method: "create_stream",
      params: {
        recipient: "GCZST3XVCDTUJ76ZAV2HA72KYBAAZXUUFNYHGNYRVF4GYLJJYV7W7Q7P",
        start_time: "1704067200",
        end_time: "1704153600",
        amount: "10000",
      },
    },
    {
      method: "create_stream",
      params: {
        recipient: "GDQQ3ZQRQ3JU5MLPBDHSZ5VHSQ7QFV6J5VHSZ5VHSZ5VHSZ5VHS",
        start_time: "1704067200",
        end_time: "1704153600",
        amount: "20000",
      },
    },
  ];

  it("should attach the same idempotency hash to all transactions in a chunk", () => {
    const built = buildBatchTransactionsSync(payrollChunk, context, 0);

    expect(built).toHaveLength(2);
    expect(built[0]?.idempotencyHash).toBeDefined();
    expect(built[1]?.idempotencyHash).toBeDefined();

    // All transactions in the same chunk should have the same hash
    expect(built[0]?.idempotencyHash).toBe(built[1]?.idempotencyHash);
  });

  it("should produce the same hash for identical retries", () => {
    const firstAttempt = buildBatchTransactionsSync(payrollChunk, context, 0);
    const secondAttempt = buildBatchTransactionsSync(payrollChunk, context, 0);

    expect(firstAttempt[0]?.idempotencyHash).toBe(
      secondAttempt[0]?.idempotencyHash,
    );
    expect(firstAttempt[1]?.idempotencyHash).toBe(
      secondAttempt[1]?.idempotencyHash,
    );
  });

  it("should produce different hashes for different chunk indices", () => {
    const chunk0 = buildBatchTransactionsSync(payrollChunk, context, 0);
    const chunk1 = buildBatchTransactionsSync(payrollChunk, context, 1);

    expect(chunk0[0]?.idempotencyHash).not.toBe(chunk1[0]?.idempotencyHash);
  });

  it("should produce different hashes when chunk content changes", () => {
    const originalChunk = buildBatchTransactionsSync(payrollChunk, context, 0);

    const modifiedPayload: BuildableOperation[] = [
      {
        method: "create_stream",
        params: {
          recipient: "GCZST3XVCDTUJ76ZAV2HA72KYBAAZXUUFNYHGNYRVF4GYLJJYV7W7Q7P",
          start_time: "1704067200",
          end_time: "1704153600",
          amount: "15000", // Changed from 10000
        },
      },
      ...payrollChunk.slice(1),
    ];

    const modifiedChunk = buildBatchTransactionsSync(
      modifiedPayload,
      context,
      0,
    );

    expect(originalChunk[0]?.idempotencyHash).not.toBe(
      modifiedChunk[0]?.idempotencyHash,
    );
  });

  it("enables safe retry workflow without duplicate creation", () => {
    // Simulate initial batch building for a payroll run
    const batch1 = buildBatchTransactionsSync(payrollChunk, context, 0);
    const idempotencyHash1 = batch1[0]?.idempotencyHash;

    // Network timeout occurs, operation must be retried
    // Rebuilding the same chunk produces the same hash
    const batch2 = buildBatchTransactionsSync(payrollChunk, context, 0);
    const idempotencyHash2 = batch2[0]?.idempotencyHash;

    expect(idempotencyHash1).toBe(idempotencyHash2);

    // With the same idempotency hash:
    // - First submission creates streams if not yet on-chain
    // - Retry submission with same hash is recognized as duplicate
    // - No duplicate streams are created (safe idempotent retry)
  });

  it("provides deterministic hashes for large payroll batches", () => {
    const largePayroll: BuildableOperation[] = Array.from(
      { length: 100 },
      (_, i) => ({
        method: "create_stream",
        params: {
          recipient: `GA${i.toString().padStart(55, "0")}`,
          start_time: "1704067200",
          end_time: "1704153600",
          amount: String(1000 * (i + 1)),
        },
      }),
    );

    const batch1 = buildBatchTransactionsSync(largePayroll, context, 0);
    const batch2 = buildBatchTransactionsSync(largePayroll, context, 0);

    expect(batch1).toHaveLength(100);
    expect(batch2).toHaveLength(100);

    // All transactions in both batches should have matching hashes
    for (let i = 0; i < 100; i++) {
      expect(batch1[i]?.idempotencyHash).toBe(batch2[i]?.idempotencyHash);
    }

    // All transactions within a batch have the same hash
    const firstHash = batch1[0]?.idempotencyHash;
    for (let i = 1; i < 100; i++) {
      expect(batch1[i]?.idempotencyHash).toBe(firstHash);
    }
  });
});
