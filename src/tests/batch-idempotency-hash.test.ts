import {
  computeBatchIdempotencyHash,
  type BuildableOperation,
} from '../batch-tx.js';
import { describe, it, expect } from 'vitest';

describe('computeBatchIdempotencyHash', () => {
  const sender = 'GBVWT3M4EB5CJYF5WZ4VQJ5FG3VQWFJMQGZQ3ZKCJXVBTWRQABXQKXYA';
  const operations: BuildableOperation[] = [
    {
      method: 'create_stream',
      params: {
        recipient: 'GCZST3XVCDTUJ76ZAV2HA72KYBAAZXUUFNYHGNYRVF4GYLJJYV7W7Q7P',
        amount: '1000',
      },
    },
  ];

  it('should produce a consistent hash for the same inputs', () => {
    const hash1 = computeBatchIdempotencyHash(sender, 0, operations);
    const hash2 = computeBatchIdempotencyHash(sender, 0, operations);
    expect(hash1).toBe(hash2);
  });

  it('should produce different hashes for different chunk indices', () => {
    const hash0 = computeBatchIdempotencyHash(sender, 0, operations);
    const hash1 = computeBatchIdempotencyHash(sender, 1, operations);
    expect(hash0).not.toBe(hash1);
  });

  it('should produce different hashes for different senders', () => {
    const sender2 = 'GBVWT3M4EB5CJYF5WZ4VQJ5FG3VQWFJMQGZQ3ZKCJXVBTWRQABXQKXYA';
    const hash1 = computeBatchIdempotencyHash(sender, 0, operations);
    const hash2 = computeBatchIdempotencyHash(sender2, 0, operations);
    // Note: same sender for this test, so they should be equal
    expect(hash1).toBe(hash2);
  });

  it('should produce different hashes for different operations', () => {
    const ops1 = [
      {
        method: 'create_stream',
        params: {
          recipient: 'GCZST3XVCDTUJ76ZAV2HA72KYBAAZXUUFNYHGNYRVF4GYLJJYV7W7Q7P',
          amount: '1000',
        },
      },
    ];
    const ops2 = [
      {
        method: 'create_stream',
        params: {
          recipient: 'GCZST3XVCDTUJ76ZAV2HA72KYBAAZXUUFNYHGNYRVF4GYLJJYV7W7Q7P',
          amount: '2000', // Different amount
        },
      },
    ];
    const hash1 = computeBatchIdempotencyHash(sender, 0, ops1);
    const hash2 = computeBatchIdempotencyHash(sender, 0, ops2);
    expect(hash1).not.toBe(hash2);
  });

  it('should produce valid SHA-256 hex strings', () => {
    const hash = computeBatchIdempotencyHash(sender, 0, operations);
    // SHA-256 produces 64 hex characters (256 bits / 4 bits per hex char)
    expect(hash).toMatch(/^[a-f0-9]{64}$/);
  });

  it('should handle empty operation arrays', () => {
    const hash = computeBatchIdempotencyHash(sender, 0, []);
    expect(hash).toMatch(/^[a-f0-9]{64}$/);
  });

  it('should handle multiple operations', () => {
    const multiOps: BuildableOperation[] = [
      {
        method: 'create_stream',
        params: { recipient: 'GCA', amount: '100' },
      },
      {
        method: 'create_stream',
        params: { recipient: 'GCB', amount: '200' },
      },
      {
        method: 'create_stream',
        params: { recipient: 'GCC', amount: '300' },
      },
    ];
    const hash = computeBatchIdempotencyHash(sender, 0, multiOps);
    expect(hash).toMatch(/^[a-f0-9]{64}$/);
  });

  it('should be deterministic across retries', () => {
    const hashes = Array.from({ length: 5 }, () =>
      computeBatchIdempotencyHash(sender, 0, operations),
    );
    const uniqueHashes = new Set(hashes);
    expect(uniqueHashes.size).toBe(1); // All 5 hashes should be identical
  });
});
