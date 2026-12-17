import React from 'react';

interface ErrorBoundaryProps {
  children: React.ReactNode;
  /** Shown instead of the crashed subtree. Receives the error and a reset fn. */
  fallback?: (error: Error, reset: () => void) => React.ReactNode;
  /** Human label used in the default fallback copy, e.g. "Transaction History". */
  label?: string;
}

interface ErrorBoundaryState {
  error: Error | null;
  showDetails: boolean;
}

const isDevelopment = Boolean(
  (import.meta as ImportMeta & { env?: { DEV?: boolean } }).env?.DEV,
);

/**
 * Defence in depth for #136 / #103.
 *
 * The undefined-state crash itself is fixed at the source (see
 * `src/dashboard/transaction-history.ts` and `useTransactionHistory`), but a
 * render-time throw anywhere in a child previously unmounted the *entire*
 * React tree, leaving the user with a blank page. Wrapping the panel in a
 * boundary keeps the rest of the dashboard interactive and gives the user a
 * way to recover in place, which is the "handle this gracefully without
 * breaking the user experience" requirement from the issue.
 */
export class ErrorBoundary extends React.Component<
  ErrorBoundaryProps,
  ErrorBoundaryState
> {
  state: ErrorBoundaryState = { error: null, showDetails: false };

  static getDerivedStateFromError(error: unknown): ErrorBoundaryState {
    return {
      error: error instanceof Error ? error : new Error(String(error)),
    };
  }

  componentDidCatch(error: unknown, info: React.ErrorInfo): void {
    // Replace with your telemetry sink (Sentry, etc.) in a real app.
    console.error(
      `[ErrorBoundary${this.props.label ? `: ${this.props.label}` : ''}]`,
      error,
      info.componentStack,
    );
  }

  private reset = (): void => this.setState({ error: null, showDetails: false });

  private toggleDetails = (): void => {
    this.setState((state) => ({ showDetails: !state.showDetails }));
  };

  render(): React.ReactNode {
    const { error, showDetails } = this.state;
    if (error === null) return this.props.children;

    if (this.props.fallback) return this.props.fallback(error, this.reset);

    return (
      <div role="alert" style={{ padding: '1.5rem' }}>
        <p style={{ fontWeight: 600, margin: '0 0 0.25rem' }}>
          {this.props.label ?? 'This section'} couldn’t be displayed.
        </p>
        <p style={{ margin: '0 0 0.75rem', color: '#4b5563' }}>{error.message}</p>
        <div style={{ display: 'flex', gap: '0.5rem' }}>
          <button type="button" onClick={this.reset}>
            Try again
          </button>
          {isDevelopment && (
            <button type="button" onClick={this.toggleDetails} aria-expanded={showDetails}>
              {showDetails ? 'Hide details' : 'Show details'}
            </button>
          )}
        </div>
        {isDevelopment && showDetails && (
          <details open style={{ marginTop: '0.75rem' }}>
            <summary>Development error details</summary>
            <pre style={{ whiteSpace: 'pre-wrap', overflowWrap: 'anywhere' }}>
              {error.stack ?? error.message}
            </pre>
          </details>
        )}
      </div>
    );
  }
}

