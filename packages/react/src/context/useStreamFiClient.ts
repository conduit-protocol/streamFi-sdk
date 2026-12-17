import { useContext } from 'react';
import { StreamFiContext } from './StreamFiProvider.js';
import type { StreamFiContextValue } from './StreamFiProvider.js';

export function useStreamFiClient(): StreamFiContextValue;
export function useStreamFiClient(options: { optional: true }): StreamFiContextValue | null;
export function useStreamFiClient(options: { optional?: boolean }): StreamFiContextValue | null;
export function useStreamFiClient(options?: { optional?: boolean }): StreamFiContextValue | null {
  const ctx = useContext(StreamFiContext);
  if (!ctx) {
    if (options?.optional) {
      return null;
    }
    throw new Error(
      'useStreamFiClient must be used within a <StreamFiProvider>. ' +
      'Wrap your component tree with <StreamFiProvider> to provide a ConduitClient instance.',
    );
  }
  return ctx;
}
