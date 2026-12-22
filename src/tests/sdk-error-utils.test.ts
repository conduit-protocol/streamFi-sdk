import { describe, it, expect } from 'vitest';
import {
  ConduitError,
  ContractError,
  ValidationError,
  RateLimitError,
  RpcServiceUnavailableError,
  IndexerTimeoutError,
  StreamFiNetworkError,
  MissingTrustlineError,
  UserCancelledError,
  AlbedoCancelError,
  OperationAbortedError,
  StreamErrorCode,
  isRetryableSdkError,
  serializeSdkError,
} from '../errors.js';

describe('isRetryableSdkError', () => {
  it('classifies transient RPC timeouts, 429 rate limits, and 5xx/network errors as retryable', () => {
    expect(isRetryableSdkError(new RateLimitError('rate limited'))).toBe(true);
    expect(isRetryableSdkError(new RpcServiceUnavailableError('rpc down'))).toBe(true);
    expect(isRetryableSdkError(new IndexerTimeoutError('timed out'))).toBe(true);
    expect(isRetryableSdkError(new StreamFiNetworkError('network glitch'))).toBe(true);
    expect(isRetryableSdkError(Object.assign(new Error('Too Many Requests'), { status: 429 }))).toBe(true);
    expect(isRetryableSdkError(Object.assign(new Error('Bad Gateway'), { statusCode: 502 }))).toBe(true);
    expect(isRetryableSdkError(Object.assign(new Error('Socket timeout'), { code: 'ETIMEDOUT' }))).toBe(true);
  });

  it('treats contract, validation, trustline, and cancellation errors as non-retryable', () => {
    expect(isRetryableSdkError(new ConduitError('stream', StreamErrorCode.NotAuthorized))).toBe(false);
    expect(isRetryableSdkError(new ContractError('reverted', 'stream', 999))).toBe(false);
    expect(isRetryableSdkError(new ValidationError(['invalid recipient']))).toBe(false);
    expect(
      isRetryableSdkError(
        new MissingTrustlineError({ account: 'GABC', token: 'USDC', assetCode: 'USDC' }),
      ),
    ).toBe(false);
    expect(isRetryableSdkError(new UserCancelledError())).toBe(false);
    expect(isRetryableSdkError(new AlbedoCancelError())).toBe(false);
    expect(isRetryableSdkError(new OperationAbortedError())).toBe(false);
    expect(isRetryableSdkError(Object.assign(new Error('Bad Request'), { status: 400 }))).toBe(false);
  });
});

describe('serializeSdkError', () => {
  it('serializes SDK error subclasses with structured metadata', () => {
    const conduitErr = new ConduitError('stream', StreamErrorCode.StreamNotFound);
    expect(serializeSdkError(conduitErr)).toMatchObject({
      name: 'ConduitError',
      contract: 'stream',
      code: StreamErrorCode.StreamNotFound,
      retryable: false,
    });

    const validationErr = new ValidationError(['amount must be positive', 'invalid stop']);
    expect(serializeSdkError(validationErr)).toMatchObject({
      name: 'ValidationError',
      retryable: false,
      issues: ['amount must be positive', 'invalid stop'],
    });
  });

  it('strips sensitive headers and redacts bearer/api-key tokens during serialization', () => {
    const err = Object.assign(
      new Error('RPC failed with Bearer super-secret-jwt-123 and api_key=my-secret-key'),
      {
        status: 503,
        headers: {
          authorization: 'Bearer top-secret',
          'x-api-key': 'secret-key-value',
          'content-type': 'application/json',
        },
        request: {
          token: 'secret-token',
          endpoint: 'https://soroban-testnet.stellar.org',
        },
      },
    );

    const serialized = serializeSdkError(err);
    expect(serialized.retryable).toBe(true);
    expect(serialized.status).toBe(503);
    expect(serialized.message).not.toContain('super-secret-jwt-123');
    expect(serialized.message).not.toContain('my-secret-key');
    expect(serialized.message).toContain('[REDACTED]');

    const headers = serialized.details?.headers as Record<string, unknown>;
    expect(headers).toEqual({ 'content-type': 'application/json' });
    const req = serialized.details?.request as Record<string, unknown>;
    expect(req).toEqual({ endpoint: 'https://soroban-testnet.stellar.org' });
  });
});
