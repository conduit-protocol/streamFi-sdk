import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { withRetry } from '../with-retry.js';
import { RateLimitError } from '../errors.js';

/**
 * Bounds tests for the jitter strategies in withRetry. Math.random is mocked
 * to its extremes (0 and just below 1) so the computed window edges are
 * observable through the onRetry callback's delayMs.
 */
const JUST_BELOW_ONE = 0.999999;

async function collectDelays(
  options: Parameters<typeof withRetry>[1],
  failures: number,
): Promise<number[]> {
  const onRetry = vi.fn();
  const operation = vi.fn();
  for (let i = 0; i < failures; i += 1) {
    operation.mockRejectedValueOnce(new RateLimitError(`slow ${i}`));
  }
  operation.mockResolvedValueOnce('ok');

  const promise = withRetry(operation, { ...options, onRetry });
  promise.catch(() => {});
  await vi.advanceTimersByTimeAsync(10_000_000);
  await expect(promise).resolves.toBe('ok');

  return onRetry.mock.calls.map((call) => call[0].delayMs as number);
}

describe('withRetry jitter bounds', () => {
  beforeEach(() => {
    vi.useFakeTimers();
  });

  afterEach(() => {
    vi.restoreAllMocks();
    vi.useRealTimers();
  });

  describe("jitter 'full'", () => {
    it('yields 0 when Math.random returns 0 (lower bound)', async () => {
      vi.spyOn(Math, 'random').mockReturnValue(0);
      const delays = await collectDelays({ baseDelayMs: 100, jitter: 'full' }, 1);
      expect(delays).toEqual([0]);
    });

    it('yields the full window delay when Math.random approaches 1 (upper bound)', async () => {
      vi.spyOn(Math, 'random').mockReturnValue(JUST_BELOW_ONE);
      const delays = await collectDelays({ baseDelayMs: 100, jitter: 'full' }, 1);
      expect(delays).toEqual([100]);
    });

    it('never exceeds the exponential window across retries', async () => {
      vi.spyOn(Math, 'random').mockReturnValue(JUST_BELOW_ONE);
      const delays = await collectDelays(
        { baseDelayMs: 100, backoffFactor: 2, maxDelayMs: 10_000, jitter: 'full' },
        3,
      );
      // windows: 100, 200, 400
      expect(delays).toEqual([100, 200, 400]);
    });

    it('clamps the window at maxDelayMs', async () => {
      vi.spyOn(Math, 'random').mockReturnValue(JUST_BELOW_ONE);
      const delays = await collectDelays(
        { baseDelayMs: 100, backoffFactor: 10, maxDelayMs: 500, jitter: 'full' },
        3,
      );
      // windows: 100, min(1000, 500)=500, 500
      expect(delays).toEqual([100, 500, 500]);
    });

    it('stays within [0, window] for mid-range random values', async () => {
      vi.spyOn(Math, 'random').mockReturnValue(0.5);
      const delays = await collectDelays({ baseDelayMs: 100, jitter: 'full' }, 1);
      expect(delays[0]).toBeGreaterThanOrEqual(0);
      expect(delays[0]).toBeLessThanOrEqual(100);
    });
  });

  describe("jitter 'equal'", () => {
    it('yields half the window when Math.random returns 0 (lower bound)', async () => {
      vi.spyOn(Math, 'random').mockReturnValue(0);
      const delays = await collectDelays({ baseDelayMs: 100, jitter: 'equal' }, 1);
      expect(delays).toEqual([50]);
    });

    it('stays strictly below the full window when Math.random approaches 1', async () => {
      vi.spyOn(Math, 'random').mockReturnValue(JUST_BELOW_ONE);
      const delays = await collectDelays({ baseDelayMs: 100, jitter: 'equal' }, 1);
      expect(delays[0]).toBeGreaterThanOrEqual(50);
      expect(delays[0]).toBeLessThanOrEqual(99);
    });

    it('keeps every retry within [window/2, window]', async () => {
      vi.spyOn(Math, 'random').mockReturnValue(0);
      const low = await collectDelays(
        { baseDelayMs: 100, backoffFactor: 2, maxDelayMs: 10_000, jitter: 'equal' },
        3,
      );
      expect(low).toEqual([50, 100, 200]);
    });
  });

  describe("jitter 'decorrelated'", () => {
    it('yields 0 when Math.random returns 0 (lower bound)', async () => {
      vi.spyOn(Math, 'random').mockReturnValue(0);
      const delays = await collectDelays({ baseDelayMs: 100, jitter: 'decorrelated' }, 1);
      expect(delays).toEqual([0]);
    });

    it('widens the upper bound using the previous delay', async () => {
      vi.spyOn(Math, 'random').mockReturnValue(JUST_BELOW_ONE);
      const delays = await collectDelays(
        { baseDelayMs: 100, backoffFactor: 2, maxDelayMs: 10_000, jitter: 'decorrelated' },
        2,
      );
      // retry 1: max(100, 100*2)=200 -> 200
      // retry 2: delay=200, prev=200 -> max(200, 400)=400 -> 400
      expect(delays).toEqual([200, 400]);
    });
  });

  describe('Retry-After is not jittered', () => {
    it.each(['full', 'equal', 'decorrelated'] as const)(
      "passes Retry-After through unchanged with jitter '%s'",
      async (jitter) => {
        vi.spyOn(Math, 'random').mockReturnValue(0);
        const onRetry = vi.fn();
        const operation = vi
          .fn()
          .mockRejectedValueOnce(new RateLimitError('slow', 2_000))
          .mockResolvedValueOnce('ok');

        const promise = withRetry(operation, { jitter, baseDelayMs: 100, onRetry });
        promise.catch(() => {});
        await vi.advanceTimersByTimeAsync(2_000);
        await expect(promise).resolves.toBe('ok');
        expect(onRetry).toHaveBeenCalledWith(expect.objectContaining({ delayMs: 2_000 }));
      },
    );
  });
});
