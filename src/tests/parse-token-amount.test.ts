import { describe, it, expect } from 'vitest';
import { parseTokenAmount } from '../utils.js';

describe('parseTokenAmount', () => {
  it('converts decimal strings exactly', () => {
    expect(parseTokenAmount('0.1', 7)).toBe(1_000_000n);
    expect(parseTokenAmount('1000000.0000001', 7)).toBe(10_000_000_000_001n);
    expect(parseTokenAmount('1', 7)).toBe(10_000_000n);
    expect(parseTokenAmount('42', 0)).toBe(42n);
    expect(parseTokenAmount('123.4500', 4)).toBe(1_234_500n);
  });

  it('rejects non-decimal formats including scientific notation', () => {
    expect(() => parseTokenAmount('1e3', 7)).toThrow(/Invalid token amount/);
    expect(() => parseTokenAmount('1E3', 7)).toThrow(/Invalid token amount/);
    expect(() => parseTokenAmount('-1', 7)).toThrow(/Invalid token amount/);
    expect(() => parseTokenAmount('+1', 7)).toThrow(/Invalid token amount/);
    expect(() => parseTokenAmount('1.2.3', 7)).toThrow(/Invalid token amount/);
    expect(() => parseTokenAmount(' 1', 7)).toThrow(/Invalid token amount/);
    expect(() => parseTokenAmount('', 7)).toThrow(/Invalid token amount/);
    expect(() => parseTokenAmount('abc', 7)).toThrow(/Invalid token amount/);
  });

  it('rejects more fractional digits than decimals allows', () => {
    expect(() => parseTokenAmount('0.12345678', 7)).toThrow(/Too many decimal places/);
  });

  it('rejects invalid decimals values', () => {
    expect(() => parseTokenAmount('1', -1)).toThrow(RangeError);
    expect(() => parseTokenAmount('1', 1.5)).toThrow(RangeError);
    expect(() => parseTokenAmount('1', 19)).toThrow(RangeError);
  });

  it('rejects amounts that overflow the Stellar i128 range', () => {
    const max = (1n << 127n) - 1n;
    expect(parseTokenAmount(max.toString(), 0)).toBe(max);
    expect(() => parseTokenAmount((max + 1n).toString(), 0)).toThrow(/overflow/);
  });
});
