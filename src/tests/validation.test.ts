import { describe, it, expect } from 'vitest';
import { Keypair, StrKey } from '@stellar/stellar-sdk';
import { ValidationError } from '../errors.js';
import {
  AddressValidationError,
  AmountValidationError,
  TimestampRangeValidationError,
  validateStellarAccountAddress,
  validateStellarContractId,
  validateStellarAddress,
  validatePositiveAmount,
  validateTimestampRange,
} from '../validation.js';

const VALID_ACCOUNT = Keypair.random().publicKey();
const VALID_CONTRACT = StrKey.encodeContract(Buffer.alloc(32, 7));

describe('src/validation', () => {
  describe('validateStellarAccountAddress', () => {
    it('accepts and trims valid G... account addresses', () => {
      expect(validateStellarAccountAddress(`  ${VALID_ACCOUNT}  `)).toBe(VALID_ACCOUNT);
    });

    it('rejects C... contract IDs, empty strings, and malformed addresses with AddressValidationError', () => {
      expect(() => validateStellarAccountAddress(VALID_CONTRACT)).toThrow(AddressValidationError);
      expect(() => validateStellarAccountAddress('')).toThrow(ValidationError);
      expect(() => validateStellarAccountAddress('GNOTVALID')).toThrow(AddressValidationError);
    });
  });

  describe('validateStellarContractId', () => {
    it('accepts and trims valid C... contract IDs', () => {
      expect(validateStellarContractId(` ${VALID_CONTRACT} `)).toBe(VALID_CONTRACT);
    });

    it('rejects G... accounts, empty strings, and invalid contract IDs', () => {
      expect(() => validateStellarContractId(VALID_ACCOUNT)).toThrow(AddressValidationError);
      expect(() => validateStellarContractId('')).toThrow(ValidationError);
      expect(() => validateStellarContractId('CNOTVALID')).toThrow(AddressValidationError);
    });
  });

  describe('validateStellarAddress', () => {
    it('accepts both G... account and C... contract addresses', () => {
      expect(validateStellarAddress(VALID_ACCOUNT)).toBe(VALID_ACCOUNT);
      expect(validateStellarAddress(VALID_CONTRACT)).toBe(VALID_CONTRACT);
    });

    it('rejects invalid addresses', () => {
      expect(() => validateStellarAddress('invalid')).toThrow(AddressValidationError);
    });
  });

  describe('validatePositiveAmount', () => {
    it('accepts positive bigint amounts', () => {
      expect(validatePositiveAmount(1n)).toBe(1n);
      expect(validatePositiveAmount(1_000_000_000_000n)).toBe(1_000_000_000_000n);
    });

    it('rejects zero, negative, and non-bigint values with AmountValidationError', () => {
      expect(() => validatePositiveAmount(0n)).toThrow(AmountValidationError);
      expect(() => validatePositiveAmount(-5n)).toThrow(AmountValidationError);
      expect(() => validatePositiveAmount(100 as unknown as bigint)).toThrow(ValidationError);
    });
  });

  describe('validateTimestampRange', () => {
    it('accepts valid start < stop and start <= cliff <= stop', () => {
      expect(validateTimestampRange({ start: 100, stop: 200 })).toEqual({ start: 100, stop: 200 });
      expect(validateTimestampRange({ start: 100, cliff: 100, stop: 200 })).toEqual({
        start: 100,
        cliff: 100,
        stop: 200,
      });
      expect(validateTimestampRange({ start: 100, cliff: 200, stop: 200 })).toEqual({
        start: 100,
        cliff: 200,
        stop: 200,
      });
      expect(validateTimestampRange({ start: 0, cliff: 50, stop: 200 })).toEqual({
        start: 0,
        cliff: 50,
        stop: 200,
      });
    });

    it('rejects start >= stop, out-of-bounds cliff, and negative/non-integer timestamps', () => {
      expect(() => validateTimestampRange({ start: 200, stop: 200 })).toThrow(
        TimestampRangeValidationError,
      );
      expect(() => validateTimestampRange({ start: 250, stop: 200 })).toThrow(
        TimestampRangeValidationError,
      );
      expect(() => validateTimestampRange({ start: 100, cliff: 99, stop: 200 })).toThrow(
        TimestampRangeValidationError,
      );
      expect(() => validateTimestampRange({ start: 100, cliff: 201, stop: 200 })).toThrow(
        TimestampRangeValidationError,
      );
      expect(() => validateTimestampRange({ start: -1, stop: 200 })).toThrow(ValidationError);
      expect(() => validateTimestampRange({ start: 1.5, stop: 200 })).toThrow(
        TimestampRangeValidationError,
      );
    });
  });
});
