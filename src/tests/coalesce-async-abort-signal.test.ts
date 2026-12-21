/**
 * Tests for coalesceInFlightWithSignal (#1245).
 *
 * Verifies that one caller aborting does not cancel the shared in-flight
 * promise for other active subscribers.
 */
import { describe, it, expect, vi } from 'vitest';
import { coalesceInFlightWithSignal } from '../coalesce-async.js';

describe('coalesceInFlightWithSignal (#1245)', () => {
  it('shares one underlying fetch among concurrent callers', async () => {
    const inFlight = new Map<string, Promise<number>>();
    const fn = vi.fn(async (_signal: AbortSignal) => 42);

    const [a, b] = await Promise.all([
      coalesceInFlightWithSignal(inFlight, 'k', fn),
      coalesceInFlightWithSignal(inFlight, 'k', fn),
    ]);

    expect(a).toBe(42);
    expect(b).toBe(42);
    expect(fn).toHaveBeenCalledTimes(1);
  });

  it('resolves sibling callers when one caller aborts', async () => {
    const inFlight = new Map<string, Promise<number>>();

    let resolveShared!: (v: number) => void;
    const shared = new Promise<number>((res) => { resolveShared = res; });
    const fn = vi.fn(async (_signal: AbortSignal) => shared);

    const ctrl = new AbortController();

    // Start two callers — one will abort, the other should still resolve.
    const siblingPromise = coalesceInFlightWithSignal(inFlight, 'k', fn);
    const abortingPromise = coalesceInFlightWithSignal(inFlight, 'k', fn, ctrl.signal);

    ctrl.abort();

    // Aborting caller rejects with AbortError.
    await expect(abortingPromise).rejects.toMatchObject({ name: 'AbortError' });

    // Underlying fetch resolves normally.
    resolveShared(99);
    await expect(siblingPromise).resolves.toBe(99);

    // fn was started exactly once.
    expect(fn).toHaveBeenCalledTimes(1);
  });

  it('aborts the underlying fetch only when all callers abort', async () => {
    const inFlight = new Map<string, Promise<number>>();
    let capturedSignal!: AbortSignal;

    const fn = vi.fn(async (signal: AbortSignal) => {
      capturedSignal = signal;
      return new Promise<number>(() => { /* never resolves */ });
    });

    const ctrl1 = new AbortController();
    const ctrl2 = new AbortController();

    coalesceInFlightWithSignal(inFlight, 'k', fn, ctrl1.signal);
    coalesceInFlightWithSignal(inFlight, 'k', fn, ctrl2.signal);

    // Abort only the first caller — shared signal must still be live.
    ctrl1.abort();
    await Promise.resolve(); // flush microtasks
    expect(capturedSignal.aborted).toBe(false);

    // Abort the second caller — now all subscribers are gone.
    ctrl2.abort();
    await Promise.resolve();
    expect(capturedSignal.aborted).toBe(true);
  });

  it('rejects immediately when the caller signal is already aborted', async () => {
    const inFlight = new Map<string, Promise<number>>();
    const ctrl = new AbortController();
    ctrl.abort();

    const fn = vi.fn(async (_s: AbortSignal) => 1);

    await expect(
      coalesceInFlightWithSignal(inFlight, 'k', fn, ctrl.signal),
    ).rejects.toMatchObject({ name: 'AbortError' });

    expect(fn).not.toHaveBeenCalled();
  });

  it('calls fn for distinct keys', async () => {
    const inFlight = new Map<string, Promise<number>>();
    const fn = vi.fn(async (_s: AbortSignal) => 7);

    const [a, b] = await Promise.all([
      coalesceInFlightWithSignal(inFlight, 'x', fn),
      coalesceInFlightWithSignal(inFlight, 'y', fn),
    ]);

    expect(a).toBe(7);
    expect(b).toBe(7);
    expect(fn).toHaveBeenCalledTimes(2);
  });

  it('evicts the entry after the shared promise settles', async () => {
    const inFlight = new Map<string, Promise<number>>();
    const fn = vi.fn(async (_s: AbortSignal) => 5);

    await coalesceInFlightWithSignal(inFlight, 'k', fn);
    // After settlement, a new call starts a fresh fetch.
    await coalesceInFlightWithSignal(inFlight, 'k', fn);

    expect(fn).toHaveBeenCalledTimes(2);
  });
});
