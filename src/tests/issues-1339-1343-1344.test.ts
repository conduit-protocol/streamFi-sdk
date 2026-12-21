/**
 * Tests for issues:
 *  #1339 – estimateWithdrawableBalance
 *  #1343 – cancelStream
 *  #1344 – pauseStream / resumeStream
 */

import { describe, it, expect, vi, beforeEach } from 'vitest';
import type { StreamInfo } from '../types/index.js';
import {
  estimateWithdrawableBalance,
  cancelStream,
  pauseStream,
  resumeStream,
} from '../streams.js';

// ── StreamInfo fixture ────────────────────────────────────────────────────────

function makeStream(overrides: Partial<StreamInfo> = {}): StreamInfo {
  return {
    id: 1n,
    address: 'CSTREAM',
    sender: 'GSENDER',
    recipient: 'GRECIPIENT',
    token: 'CTOKEN',
    ratePerSecond: 100n,   // 100 stroops/s
    startTime: 1000,
    endTime: 2000,
    withdrawn: 0n,
    paused: false,
    pausedAt: 0,
    cancelled: false,
    clawbackEnabled: false,
    ...overrides,
  };
}

// ── #1339: estimateWithdrawableBalance ────────────────────────────────────────

describe('estimateWithdrawableBalance', () => {
  it('returns 0 before cliff (startTime)', () => {
    const stream = makeStream({ startTime: 1000, endTime: 2000 });
    expect(estimateWithdrawableBalance(stream, 999)).toBe(0n);
  });

  it('returns 0 for cancelled streams', () => {
    const stream = makeStream({ cancelled: true });
    expect(estimateWithdrawableBalance(stream, 1500)).toBe(0n);
  });

  it('computes correct balance mid-stream', () => {
    // 500s elapsed × 100 stroops/s = 50 000 stroops vested; 0 withdrawn
    const stream = makeStream();
    expect(estimateWithdrawableBalance(stream, 1500)).toBe(50_000n);
  });

  it('subtracts already-withdrawn amount', () => {
    const stream = makeStream({ withdrawn: 10_000n });
    // 500s × 100 = 50 000, minus 10 000 withdrawn = 40 000
    expect(estimateWithdrawableBalance(stream, 1500)).toBe(40_000n);
  });

  it('clamps to 0 when withdrawn >= vested', () => {
    const stream = makeStream({ withdrawn: 999_999n });
    expect(estimateWithdrawableBalance(stream, 1001)).toBe(0n);
  });

  it('freezes accrual at endTime for bounded streams', () => {
    const stream = makeStream();
    // After stream ends, same as at endTime: (2000-1000) × 100 = 100 000
    expect(estimateWithdrawableBalance(stream, 9999)).toBe(100_000n);
  });

  it('freezes accrual at pausedAt while paused', () => {
    // Paused at t=1200 (200s elapsed = 20 000 stroops vested)
    const stream = makeStream({ paused: true, pausedAt: 1200 });
    expect(estimateWithdrawableBalance(stream, 1800)).toBe(20_000n);
  });

  it('handles open-ended stream (endTime === 0)', () => {
    const stream = makeStream({ endTime: 0 });
    // 300s elapsed × 100 = 30 000
    expect(estimateWithdrawableBalance(stream, 1300)).toBe(30_000n);
  });
});

// ── #1343: cancelStream ───────────────────────────────────────────────────────

function makeModule(streamOverrides: Partial<StreamInfo> = {}) {
  const stream = makeStream(streamOverrides);
  const module = {
    get: vi.fn().mockResolvedValue(stream),
    cancel: vi.fn().mockResolvedValue('tx-cancel-hash'),
  } as unknown as import('../streams.js').StreamsModule;
  return { module, stream };
}

describe('cancelStream', () => {
  it('returns txHash, vestedAmount, and refundedAmount for an active stream', async () => {
    const { module } = makeModule();
    const result = await cancelStream(module, 1n);
    expect(result.txHash).toBe('tx-cancel-hash');
    expect(typeof result.vestedAmount).toBe('bigint');
    expect(typeof result.refundedAmount).toBe('bigint');
  });

  it('throws for an already-cancelled stream', async () => {
    const { module } = makeModule({ cancelled: true });
    await expect(cancelStream(module, 1n)).rejects.toThrow();
  });

  it('calls module.cancel with the numeric stream id', async () => {
    const { module } = makeModule();
    await cancelStream(module, '42');
    expect(module.cancel).toHaveBeenCalledWith(42n);
  });

  it('vestedAmount + refundedAmount equals total deposit for a bounded active stream', async () => {
    // Stream: 100 stroops/s, 1000s duration = 100 000 stroops total
    // At mid-stream (t=1500): 500s × 100 = 50 000 vested
    const stream = makeStream();
    // Freeze "now" so the math is deterministic
    vi.useFakeTimers();
    vi.setSystemTime(1500 * 1000); // t=1500
    const { module } = makeModule();
    module.get = vi.fn().mockResolvedValue(stream);

    const result = await cancelStream(module, 1n);
    expect(result.vestedAmount + result.refundedAmount).toBe(100_000n);
    vi.useRealTimers();
  });
});

// ── #1344: pauseStream / resumeStream ─────────────────────────────────────────

function makeToggleModule(streamOverrides: Partial<StreamInfo> = {}) {
  const stream = makeStream(streamOverrides);
  const module = {
    get: vi.fn().mockResolvedValue(stream),
    pause: vi.fn().mockResolvedValue('tx-pause-hash'),
    resume: vi.fn().mockResolvedValue('tx-resume-hash'),
  } as unknown as import('../streams.js').StreamsModule;
  return { module };
}

describe('pauseStream', () => {
  it('pauses an active stream and returns txHash + paused:true', async () => {
    const { module } = makeToggleModule({ paused: false });
    const result = await pauseStream(module, 1n);
    expect(result.txHash).toBe('tx-pause-hash');
    expect(result.paused).toBe(true);
  });

  it('rejects pausing an already-paused stream before signing', async () => {
    const { module } = makeToggleModule({ paused: true });
    await expect(pauseStream(module, 1n)).rejects.toThrow();
    expect(module.pause).not.toHaveBeenCalled();
  });

  it('rejects pausing a cancelled stream before signing', async () => {
    const { module } = makeToggleModule({ cancelled: true });
    await expect(pauseStream(module, 1n)).rejects.toThrow();
    expect(module.pause).not.toHaveBeenCalled();
  });
});

describe('resumeStream', () => {
  it('resumes a paused stream and returns txHash + paused:false', async () => {
    const { module } = makeToggleModule({ paused: true });
    const result = await resumeStream(module, 1n);
    expect(result.txHash).toBe('tx-resume-hash');
    expect(result.paused).toBe(false);
  });

  it('rejects resuming an active (non-paused) stream before signing', async () => {
    const { module } = makeToggleModule({ paused: false });
    await expect(resumeStream(module, 1n)).rejects.toThrow();
    expect(module.resume).not.toHaveBeenCalled();
  });

  it('rejects resuming a cancelled stream before signing', async () => {
    const { module } = makeToggleModule({ cancelled: true });
    await expect(resumeStream(module, 1n)).rejects.toThrow();
    expect(module.resume).not.toHaveBeenCalled();
  });
});
