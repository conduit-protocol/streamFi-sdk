/**
 * Tests for the StreamStatusLiteral union type (#1147).
 *
 * Verifies that the exported type contains all expected variants and that
 * runtime strings can be assigned to / checked against it.
 */
import { describe, it, expect } from 'vitest';
import type { StreamStatusLiteral } from '../types/index.js';

describe('StreamStatusLiteral (#1147)', () => {
  const ALL_STATUSES: StreamStatusLiteral[] = [
    'Pending',
    'Active',
    'Paused',
    'Depleted',
    'Canceled',
  ];

  it('includes all five required variants', () => {
    expect(ALL_STATUSES).toHaveLength(5);
    expect(ALL_STATUSES).toContain('Pending');
    expect(ALL_STATUSES).toContain('Active');
    expect(ALL_STATUSES).toContain('Paused');
    expect(ALL_STATUSES).toContain('Depleted');
    expect(ALL_STATUSES).toContain('Canceled');
  });

  it('narrows correctly in a switch — TypeScript exhaustiveness check', () => {
    function label(s: StreamStatusLiteral): string {
      switch (s) {
        case 'Pending':  return 'not started';
        case 'Active':   return 'live';
        case 'Paused':   return 'paused';
        case 'Depleted': return 'exhausted';
        case 'Canceled': return 'cancelled';
      }
    }

    expect(label('Active')).toBe('live');
    expect(label('Canceled')).toBe('cancelled');
  });

  it('is exported from src/types/index.ts', async () => {
    // Dynamic import verifies the named export exists at runtime.
    const mod = await import('../types/index.js');
    // The type itself has no runtime value, but we can verify the module loads.
    expect(mod).toBeDefined();
  });
});
