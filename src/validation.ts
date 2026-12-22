import { StrKey } from '@stellar/stellar-sdk';
import { ValidationError } from './errors.js';

/** Typed validation error thrown when a Stellar StrKey account or contract ID is invalid. */
export class AddressValidationError extends ValidationError {
  readonly field: string;

  constructor(field: string, message: string) {
    super([`${field}: ${message}`]);
    this.name = 'AddressValidationError';
    this.field = field;
    Object.setPrototypeOf(this, new.target.prototype);
  }
}

/** Typed validation error thrown when a bigint amount is not strictly positive. */
export class AmountValidationError extends ValidationError {
  readonly field: string;

  constructor(field: string, message: string) {
    super([`${field}: ${message}`]);
    this.name = 'AmountValidationError';
    this.field = field;
    Object.setPrototypeOf(this, new.target.prototype);
  }
}

/** Typed validation error thrown when `[start, cliff, stop]` timestamps are invalid or out of order. */
export class TimestampRangeValidationError extends ValidationError {
  constructor(message: string) {
    super([message]);
    this.name = 'TimestampRangeValidationError';
    Object.setPrototypeOf(this, new.target.prototype);
  }
}

export interface TimestampRangeInput {
  start: number;
  stop: number;
  cliff?: number;
}

/**
 * Validates that `address` is a valid Stellar Ed25519 public key (`G...` StrKey)
 * and returns the trimmed address.
 *
 * @throws {AddressValidationError} When `address` is empty or fails StrKey checksum/format validation.
 */
export function validateStellarAccountAddress(address: string, field = 'account'): string {
  if (typeof address !== 'string') {
    throw new AddressValidationError(field, 'must be a string');
  }
  const trimmed = address.trim();
  if (!trimmed || !StrKey.isValidEd25519PublicKey(trimmed)) {
    throw new AddressValidationError(field, 'must be a valid Stellar account address (G...)');
  }
  return trimmed;
}

/**
 * Validates that `contractId` is a valid Stellar Soroban contract ID (`C...` StrKey)
 * and returns the trimmed contract ID.
 *
 * @throws {AddressValidationError} When `contractId` is empty or fails StrKey checksum/format validation.
 */
export function validateStellarContractId(contractId: string, field = 'contractId'): string {
  if (typeof contractId !== 'string') {
    throw new AddressValidationError(field, 'must be a string');
  }
  const trimmed = contractId.trim();
  if (!trimmed || !StrKey.isValidContract(trimmed)) {
    throw new AddressValidationError(field, 'must be a valid Stellar contract ID (C...)');
  }
  return trimmed;
}

/**
 * Validates that `address` is either a valid Stellar account (`G...`) or contract ID (`C...`)
 * and returns the trimmed address.
 *
 * @throws {AddressValidationError} When `address` is neither a valid `G...` nor `C...` StrKey.
 */
export function validateStellarAddress(address: string, field = 'address'): string {
  if (typeof address !== 'string') {
    throw new AddressValidationError(field, 'must be a string');
  }
  const trimmed = address.trim();
  if (!trimmed || (!StrKey.isValidEd25519PublicKey(trimmed) && !StrKey.isValidContract(trimmed))) {
    throw new AddressValidationError(
      field,
      'must be a valid Stellar account (G...) or contract (C...) address',
    );
  }
  return trimmed;
}

/**
 * Validates that `amount` is a strictly positive `bigint` (`> 0n`) and returns it.
 *
 * @throws {AmountValidationError} When `amount` is not a `bigint` or is `<= 0n`.
 */
export function validatePositiveAmount(amount: bigint, field = 'amount'): bigint {
  if (typeof amount !== 'bigint') {
    throw new AmountValidationError(field, 'must be a bigint');
  }
  if (amount <= 0n) {
    throw new AmountValidationError(field, 'must be greater than 0');
  }
  return amount;
}

/**
 * Validates `[start, cliff, stop]` timestamp ordering:
 * - All provided timestamps must be finite, non-negative safe integers.
 * - `start < stop` is strictly required.
 * - When `cliff` is provided (`cliff !== undefined`), `start <= cliff <= stop` is required.
 *
 * @throws {TimestampRangeValidationError} When any timestamp is invalid or out of order.
 */
export function validateTimestampRange(range: TimestampRangeInput): TimestampRangeInput {
  const { start, stop, cliff } = range;

  if (!Number.isSafeInteger(start) || start < 0) {
    throw new TimestampRangeValidationError('start must be a non-negative integer timestamp');
  }
  if (!Number.isSafeInteger(stop) || stop < 0) {
    throw new TimestampRangeValidationError('stop must be a non-negative integer timestamp');
  }
  if (start >= stop) {
    throw new TimestampRangeValidationError('start must be strictly less than stop');
  }

  if (cliff !== undefined) {
    if (!Number.isSafeInteger(cliff) || cliff < 0) {
      throw new TimestampRangeValidationError('cliff must be a non-negative integer timestamp');
    }
    if (cliff < start || cliff > stop) {
      throw new TimestampRangeValidationError('cliff must satisfy start <= cliff <= stop');
    }
  }

  return cliff !== undefined ? { start, cliff, stop } : { start, stop };
}
