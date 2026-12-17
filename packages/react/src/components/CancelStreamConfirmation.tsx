import { useEffect, useRef } from 'react';
import type { CancelSettlement } from '../hooks/useCancelStream.js';

export interface CancelStreamConfirmationProps {
  open: boolean;
  settlement: CancelSettlement | null;
  onConfirm: () => void;
  onCancel: () => void;
  /** When true the confirm button shows a loading state (e.g. TX in flight). */
  isPending?: boolean;
}

const FOCUSABLE_SELECTOR =
  'button, [href], input, select, textarea, [tabindex]:not([tabindex="-1"])';

/**
 * Unstyled, accessible confirmation dialog for irreversible stream cancellation.
 * Renders nothing when `open` is false so it can be mounted unconditionally.
 * Export as both `CancelStreamConfirmation` and `CancelStreamConfirmationModal`
 * (#945) so consuming apps can use whichever name fits their conventions.
 */
export function CancelStreamConfirmation({
  open,
  settlement,
  onConfirm,
  onCancel,
  isPending = false,
}: CancelStreamConfirmationProps) {
  const dialogRef = useRef<HTMLDivElement>(null);

  useEffect(() => {
    if (!open) return;

    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key === 'Escape') {
        event.preventDefault();
        onCancel();
        return;
      }
      if (event.key !== 'Tab') return;
      const el = dialogRef.current;
      if (!el) return;
      const focusable = Array.from(el.querySelectorAll<HTMLElement>(FOCUSABLE_SELECTOR));
      if (focusable.length === 0) return;
      const first = focusable[0];
      const last = focusable[focusable.length - 1];
      const active = document.activeElement as HTMLElement | null;
      if (event.shiftKey && (active === first || active === el)) {
        event.preventDefault();
        last.focus();
      } else if (!event.shiftKey && active === last) {
        event.preventDefault();
        first.focus();
      }
    };

    document.addEventListener('keydown', onKeyDown);
    const el = dialogRef.current;
    const initial = el?.querySelector<HTMLElement>(FOCUSABLE_SELECTOR) ?? el;
    initial?.focus();

    return () => {
      document.removeEventListener('keydown', onKeyDown);
    };
  }, [open, onCancel]);

  if (!open) return null;

  return (
    <div
      ref={dialogRef}
      role="dialog"
      aria-modal="true"
      aria-labelledby="cancel-stream-title"
      aria-describedby="cancel-stream-desc"
      tabIndex={-1}
    >
      <h2 id="cancel-stream-title">Cancel stream?</h2>
      <p id="cancel-stream-desc">This action is irreversible and settles the stream immediately.</p>
      <dl>
        <dt>Sender refund</dt>
        <dd>{settlement?.senderRefund ?? 'Calculating…'}</dd>
        <dt>Recipient payout</dt>
        <dd>{settlement?.recipientPayout ?? 'Calculating…'}</dd>
      </dl>
      <button type="button" onClick={onCancel} disabled={isPending}>Keep stream</button>
      <button type="button" onClick={onConfirm} disabled={!settlement || isPending} aria-busy={isPending}>
        {isPending ? 'Cancelling…' : 'Confirm cancellation'}
      </button>
    </div>
  );
}

/** Alias exported for apps that prefer a `*Modal` naming convention (#945). */
export const CancelStreamConfirmationModal = CancelStreamConfirmation;
