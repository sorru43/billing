import { useState } from 'react';
import { toast } from 'react-toastify';
import { Ban, CircleCheckBig, Landmark, TriangleAlert, Undo2 } from 'lucide-react';
import { api } from '../api.js';
import { useAuth, useMoney } from '../auth.jsx';
import { useI18n } from '../i18n.jsx';
import { CancelButton, DateInput, Field, Modal, inputCls } from './ui.jsx';
import { isWaiting, useClearanceNoun } from './PaymentMethods.jsx';
import { refreshReminders } from './Reminders.jsx';

const today = () => new Date().toLocaleDateString('en-CA');

// Mark one or more pending payments cleared (one clear date for all: used after the bank statement comes in).
export function ClearPaymentModal({ payments, onClose, onDone }) {
  const money = useMoney();
  const { t } = useI18n();
  const [date, setDate] = useState(today);
  const [note, setNote] = useState('');
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState('');
  if (!payments?.length) return null;
  const bulk = payments.length > 1;
  const total = payments.reduce((a, p) => a + Number(p.amount), 0);

  const submit = async (e) => {
    e.preventDefault();
    setSaving(true);
    setError('');
    try {
      const r = bulk
        ? await api.post('/payments/clear-bulk', { ids: payments.map((p) => p.id), clearedAt: date, note })
        : await api.post(`/payments/${payments[0].id}/clear`, { clearedAt: date, note });
      if (bulk && r.data.failed?.length) {
        toast.warn(`${r.message}. ${r.data.failed.map((f) => f.message).join('; ')}`, { autoClose: 8000 });
      } else {
        toast.success(r.message, { autoClose: 6000 });
      }
      onDone?.();
      onClose();
    } catch (err) {
      setError(err.message);
    } finally {
      setSaving(false);
    }
  };

  return (
    <Modal isOpen onClose={onClose} size="md" title={bulk ? `${t('pay.mark_cleared', 'Mark Cleared')} · ${payments.length}` : `${t('pay.mark_cleared', 'Mark Cleared')} · ${payments[0].paymentNumber}`}>
      <form onSubmit={submit} className="space-y-3" data-testid="clear-modal">
        <p className="text-sm text-gray-700">
          {bulk
            ? `${payments.length} ${t('pay.payments_lc', 'payments')} · ${money(total)}`
            : `${payments[0].customerName || ''} · ${money(total)}${payments[0].reference ? ` · #${payments[0].reference}` : ''}`}
        </p>
        <p className="text-xs text-gray-500">
          {t('pay.clear_help', 'The money now counts: it pays the invoice it was taken for first, then the customer\'s oldest unpaid invoices; anything left becomes credit.')}
        </p>
        {error && <p className="text-sm font-medium text-red-600 bg-red-50 p-2 rounded border border-red-200">{error}</p>}
        <Field label={t('pay.cleared_on', 'Cleared on')} required>
          <DateInput value={date} onChange={setDate} required max={today()} aria-label="Cleared on" />
        </Field>
        <Field label={t('pay.note', 'Note (optional)')}>
          <input type="text" maxLength={500} value={note} onChange={(e) => setNote(e.target.value)} className={inputCls} placeholder="e.g. Bank statement 30 Nov" />
        </Field>
        <div className="flex justify-end gap-2 pt-2 border-t border-gray-100">
          <CancelButton onClick={onClose} />
          <button type="submit" disabled={saving || !date} className="px-4 py-2 text-sm font-bold text-white bg-emerald-600 hover:bg-emerald-700 rounded-md cursor-pointer disabled:opacity-60 flex items-center gap-1.5">
            <CircleCheckBig size={16} /> {saving ? t('action.saving', 'Saving...') : t('pay.mark_cleared', 'Mark Cleared')}
          </button>
        </div>
      </form>
    </Modal>
  );
}

// The day a pending cheque went to the bank: it becomes Deposited, and stays unpaid until marked cleared.
export function DepositPaymentModal({ payment, onClose, onDone }) {
  const money = useMoney();
  const { t } = useI18n();
  const [date, setDate] = useState(payment.depositedAt || today());
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState('');

  const send = async (depositedAt) => {
    setSaving(true);
    setError('');
    try {
      const r = await api.post(`/payments/${payment.id}/deposited`, { depositedAt });
      toast.success(r.message);
      onDone?.();
      onClose();
    } catch (err) {
      setError(err.message);
    } finally {
      setSaving(false);
    }
  };

  return (
    <Modal isOpen onClose={onClose} size="md" title={`${t('pay.mark_deposited', 'Mark Deposited')} · ${payment.paymentNumber}`}>
      <form onSubmit={(e) => (e.preventDefault(), send(date))} className="space-y-3" data-testid="deposit-modal">
        <p className="text-sm text-gray-700">
          {payment.customerName || ''} · {money(payment.amount)}{payment.reference ? ` · #${payment.reference}` : ''}
        </p>
        <p className="text-xs text-gray-500">{t('pay.deposit_help', 'Only a note for you: the payment still counts as unpaid until it is marked cleared.')}</p>
        {error && <p className="text-sm font-medium text-red-600 bg-red-50 p-2 rounded border border-red-200">{error}</p>}
        <Field label={t('pay.deposited_on', 'Deposited on')} required>
          <DateInput value={date} onChange={setDate} required min={payment.paymentDate} max={today()} aria-label="Deposited on" />
        </Field>
        <div className="flex justify-end gap-2 pt-2 border-t border-gray-100">
          {payment.depositedAt && (
            <button type="button" disabled={saving} onClick={() => send(null)} className="mr-auto px-3 py-2 text-sm text-gray-600 hover:text-red-600 cursor-pointer">
              {t('pay.remove_deposit', 'Remove date')}
            </button>
          )}
          <CancelButton onClick={onClose} />
          <button type="submit" disabled={saving || !date} className="px-4 py-2 text-sm font-bold text-white bg-purple-600 hover:bg-gray-950 rounded-md cursor-pointer disabled:opacity-60 flex items-center gap-1.5">
            <Landmark size={16} /> {saving ? t('action.saving', 'Saving...') : t('pay.mark_deposited', 'Mark Deposited')}
          </button>
        </div>
      </form>
    </Modal>
  );
}

// Mark a payment bounced (cheque returned / wire rejected) or cancel it (entered by mistake).
// A payment that already cleared can only be taken back by an admin; the dialog says what that does.
export function BouncePaymentModal({ payment, mode = 'bounce', onClose, onDone }) {
  const money = useMoney();
  const { t } = useI18n();
  const noun = useClearanceNoun();
  const [date, setDate] = useState(today);
  const [reason, setReason] = useState('');
  const [charge, setCharge] = useState('');
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState('');
  if (!payment) return null;
  const bounce = mode === 'bounce';
  const wasCleared = payment.status === 'cleared';

  const submit = async (e) => {
    e.preventDefault();
    setSaving(true);
    setError('');
    try {
      const r = bounce
        ? await api.post(`/payments/${payment.id}/bounce`, { bouncedAt: date, reason, bounceCharge: charge === '' ? 0 : Number(charge) })
        : await api.post(`/payments/${payment.id}/cancel`, { cancelledAt: date, reason });
      toast.success(r.message, { autoClose: 8000 });
      onDone?.();
      onClose();
    } catch (err) {
      setError(err.message);
    } finally {
      setSaving(false);
    }
  };

  const title = bounce ? t('pay.mark_bounced', 'Mark Bounced') : t('pay.cancel_payment', 'Cancel Payment');
  return (
    <Modal isOpen onClose={onClose} size="md" title={`${title} · ${payment.paymentNumber}`}>
      <form onSubmit={submit} className="space-y-3" data-testid="bounce-modal">
        <p className="text-sm text-gray-700">
          {noun(payment.method)} · {payment.customerName || ''} · <b>{money(payment.amount)}</b>
          {payment.reference ? ` · #${payment.reference}` : ''}
        </p>
        {wasCleared ? (
          <p className="text-xs text-red-800 bg-red-50 border border-red-200 rounded-md p-2 flex gap-1.5">
            <TriangleAlert size={14} className="shrink-0 mt-0.5" />
            <span>
              {t('pay.reverse_cleared_help', 'This payment has already cleared. It will be taken back: the invoices it paid owe it again, credit it left is removed, and anything that can\'t go back on an invoice (archived) is added to the customer\'s balance.')}
            </span>
          </p>
        ) : (
          <p className="text-xs text-gray-500">{t('pay.reverse_pending_help', 'It was never counted, so the invoice stays as it is.')}</p>
        )}
        {error && <p className="text-sm font-medium text-red-600 bg-red-50 p-2 rounded border border-red-200">{error}</p>}
        <Field label={bounce ? t('pay.bounced_on', 'Bounced on') : t('pay.cancelled_on', 'Cancelled on')} required>
          <DateInput value={date} onChange={setDate} required max={today()} aria-label={bounce ? 'Bounced on' : 'Cancelled on'} />
        </Field>
        <Field label={t('pay.reason', 'Reason')}>
          <input
            type="text"
            maxLength={500}
            value={reason}
            onChange={(e) => setReason(e.target.value)}
            className={inputCls}
            placeholder={bounce ? 'e.g. Insufficient funds (NSF)' : 'e.g. Entered by mistake'}
          />
        </Field>
        {bounce && payment.customerId && (
          <Field label={t('pay.bounce_charge', 'Add bounce charge ($, optional)')}>
            <input
              type="number"
              step="0.01"
              min="0"
              value={charge}
              onChange={(e) => setCharge(e.target.value)}
              className={inputCls}
              placeholder="0.00"
              aria-label="Bounce charge"
            />
          </Field>
        )}
        <div className="flex justify-end gap-2 pt-2 border-t border-gray-100">
          <CancelButton onClick={onClose} />
          <button type="submit" disabled={saving || !date} className="px-4 py-2 text-sm font-bold text-white bg-red-600 hover:bg-red-700 rounded-md cursor-pointer disabled:opacity-60 flex items-center gap-1.5">
            {bounce ? <Undo2 size={16} /> : <Ban size={16} />} {saving ? t('action.saving', 'Saving...') : title}
          </button>
        </div>
      </form>
    </Modal>
  );
}

// Row actions + the dialogs for one list of payments. `onDone` reloads the list.
// Pending or deposited: "Payment clearance" edit may clear / bounce / cancel. Cleared: admin only may
// bounce / cancel. The bell's count follows each change.
export function usePaymentActions(reload) {
  const onDone = () => {
    refreshReminders();
    reload?.();
  };
  const { can, user } = useAuth();
  const { t } = useI18n();
  const [clearing, setClearing] = useState(null); // array of payments
  const [reversing, setReversing] = useState(null); // { payment, mode }
  const [depositing, setDepositing] = useState(null);
  const isAdmin = user?.user_type === 1;
  const mayEdit = can('payment_clearance', 'edit');

  const actionsFor = (p) => {
    if (Number(p.amount) <= 0) return [];
    if (isWaiting(p.status) && mayEdit) {
      return [
        { label: t('pay.mark_cleared', 'Mark Cleared'), icon: <CircleCheckBig size={14} className="text-emerald-600" />, onClick: () => setClearing([p]) },
        {
          label: p.depositedAt ? t('pay.change_deposit', 'Change deposit date') : t('pay.mark_deposited', 'Mark Deposited'),
          icon: <Landmark size={14} className="text-purple-600" />,
          onClick: () => setDepositing(p),
        },
        { label: t('pay.mark_bounced', 'Mark Bounced'), icon: <Undo2 size={14} className="text-red-500" />, onClick: () => setReversing({ payment: p, mode: 'bounce' }) },
        { label: t('pay.cancel_payment', 'Cancel Payment'), icon: <Ban size={14} className="text-gray-500" />, onClick: () => setReversing({ payment: p, mode: 'cancel' }) },
      ];
    }
    if (p.status === 'cleared' && isAdmin) {
      return [
        { label: t('pay.mark_bounced_admin', 'Mark Bounced (Admin)'), icon: <Undo2 size={14} className="text-red-500" />, onClick: () => setReversing({ payment: p, mode: 'bounce' }) },
        { label: t('pay.cancel_payment_admin', 'Cancel Payment (Admin)'), icon: <Ban size={14} className="text-gray-500" />, onClick: () => setReversing({ payment: p, mode: 'cancel' }) },
      ];
    }
    return [];
  };

  const modals = (
    <>
      {clearing && <ClearPaymentModal payments={clearing} onClose={() => setClearing(null)} onDone={onDone} />}
      {depositing && <DepositPaymentModal payment={depositing} onClose={() => setDepositing(null)} onDone={onDone} />}
      {reversing && (
        <BouncePaymentModal payment={reversing.payment} mode={reversing.mode} onClose={() => setReversing(null)} onDone={onDone} />
      )}
    </>
  );
  return { actionsFor, modals, clearMany: setClearing, mayEdit };
}
