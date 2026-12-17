import { describe, it, expect } from 'vitest';
import {
  isRetryableError, RateLimitError, RpcServiceUnavailableError, StreamFiNetworkError,
  IndexerTimeoutError, ConfirmationTimeoutError, CircuitOpenError, OperationAbortedError,
  SignatureTimeoutError, ValidationError, HorizonTransactionError, StreamNotFoundError,
} from '../errors.js';

describe('isRetryableError', () => {
  it('accepts transient SDK errors (429, 5xx, timeouts)', () => {
    expect(isRetryableError(new RateLimitError('slow down'))).toBe(true);
    expect(isRetryableError(new RpcServiceUnavailableError('down'))).toBe(true);
    expect(isRetryableError(new StreamFiNetworkError('net'))).toBe(true);
    expect(isRetryableError(new IndexerTimeoutError('http://x', 10))).toBe(true);
    expect(isRetryableError(new ConfirmationTimeoutError('h', 3, 100))).toBe(true);
    expect(isRetryableError(new CircuitOpenError('http://x', null))).toBe(true);
  });

  it('accepts raw HTTP status and socket codes', () => {
    expect(isRetryableError({ status: 429 })).toBe(true);
    expect(isRetryableError({ status: 500 })).toBe(true);
    expect(isRetryableError({ status: 503 })).toBe(true);
    expect(isRetryableError({ response: { status: 429 } })).toBe(true);
    expect(isRetryableError({ code: 'ECONNRESET' })).toBe(true);
    expect(isRetryableError({ code: 'ETIMEDOUT' })).toBe(true);
  });

  it('accepts Stellar sequence mismatches', () => {
    expect(isRetryableError(new HorizonTransactionError({ transaction: 'tx_bad_seq' }))).toBe(true);
    expect(isRetryableError({ code: 'tx_bad_seq' })).toBe(true);
    expect(isRetryableError(new Error('submit failed: tx_bad_seq'))).toBe(true);
    expect(isRetryableError(new Error('wrapped', { cause: { resultCodes: { transaction: 'tx_bad_seq' } } }))).toBe(true);
  });

  it('rejects deterministic failures', () => {
    expect(isRetryableError(new OperationAbortedError('op'))).toBe(false);
    expect(isRetryableError(new SignatureTimeoutError(1))).toBe(false);
    expect(isRetryableError(new ValidationError(['bad']))).toBe(false);
    expect(isRetryableError(new StreamNotFoundError('1'))).toBe(false);
    expect(isRetryableError(new HorizonTransactionError({ transaction: 'tx_bad_auth' }))).toBe(false);
    expect(isRetryableError({ response: { status: 400 } })).toBe(false);
  });

  it('returns false for unknown values', () => {
    expect(isRetryableError(null)).toBe(false);
    expect(isRetryableError('boom')).toBe(false);
    expect(isRetryableError(new Error('generic'))).toBe(false);
  });
});
