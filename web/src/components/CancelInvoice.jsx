import { useEffect, useMemo, useState } from 'react';
import { toast } from 'react-toastify';
import { api } from '../api.js';
import { ConfirmModal } from './ui.jsx';

// Which of these invoices can still be cancelled. The server sends the seconds left on each
// (`cancelSecondsLeft`, by its own clock; null when it can't be); they are counted down here, and the
// screen is drawn again as each window closes, so the button goes without a reload.
export function useCancelWindows(invoices) {
  const [, redraw] = useState(0);
  const until = useMemo(() => {
    const now = Date.now();
    return new Map(invoices.filter((i) => i.cancelSecondsLeft > 0).map((i) => [i.id, now + i.cancelSecondsLeft * 1000]));
  }, [invoices]);
  useEffect(() => {
    const open = [...until.values()].filter((t) => t > Date.now());
    if (!open.length) return undefined;
    const timer = setTimeout(() => redraw((n) => n + 1), Math.min(...open) - Date.now() + 50);
    return () => clearTimeout(timer);
  });
  return (inv) => (until.get(inv.id) || 0) > Date.now();
}

// Asks before cancelling `invoice` (null = closed). onDone runs after the server answered, either way:
// a refusal (the window just closed, a payment was just taken) changes what the screen should offer.
export function CancelInvoiceModal({ invoice, onClose, onDone }) {
  const [busy, setBusy] = useState(false);
  const confirm = async () => {
    setBusy(true);
    try {
      const r = await api.post(`/invoices/${invoice.id}/cancel`);
      toast.success(r.message);
    } catch (e) {
      toast.error(e.message);
    } finally {
      setBusy(false);
      onClose();
      onDone();
    }
  };
  return (
    <ConfirmModal
      isOpen={Boolean(invoice)}
      onClose={onClose}
      onConfirm={confirm}
      isDeleting={busy}
      title={`Cancel invoice ${invoice?.invoiceNumber || ''}?`}
      message="Its stock goes back and the customer no longer owes it. The invoice stays listed as Cancelled. This can't be undone."
      confirmLabel="Cancel invoice"
      cancelLabel="Keep invoice"
    />
  );
}
