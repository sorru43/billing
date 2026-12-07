import { useState } from 'react';
import { Link } from 'react-router';
import { toast } from 'react-toastify';
import { Ban, CircleCheckBig, Landmark, RotateCcw, Undo2 } from 'lucide-react';
import { api } from '../api.js';
import { useAuth, useMoney, formatDate } from '../auth.jsx';
import { CancelButton, DateInput, Field, Modal, StatusBadge, inputCls } from './ui.jsx';
import { refreshReminders } from './Reminders.jsx';

// Cheques we gave vendors (server vendorCheques.js): the status badge, the row actions and the dialog that
// changes a status. A cheque counts as paid from the day it is handed over; Bounced or Cancelled puts
// what it paid back as owed. Changing a status needs Payment clearance edit; taking back a cleared cheque
// is the admin's.
const today = () => new Date().toLocaleDateString('en-CA');

const STEPS = {
  deposited: { title: 'Mark Deposited', dateLabel: 'Deposited on', help: 'The vendor has banked the cheque. It is not through yet: mark it cleared when it leaves our account.' },
  cleared: { title: 'Mark Cleared', dateLabel: 'Cleared on', help: 'The money has left our account.' },
  bounced: { title: 'Mark Bounced', dateLabel: 'Bounced on', help: 'The bank returned the cheque. What it paid is owed to the vendor again.', reason: 'e.g. Insufficient funds' },
  cancelled: { title: 'Cancel Cheque', dateLabel: 'Cancelled on', help: 'The cheque was entered by mistake or taken back. What it paid is owed to the vendor again.', reason: 'e.g. Entered by mistake' },
};

// The status with the day it was reached and, when the cheque's date has come, that it can be banked.
export function ChequeStatus({ cheque }) {
  const on = { deposited: cheque.depositedAt, cleared: cheque.clearedAt, bounced: cheque.bouncedAt, cancelled: cheque.bouncedAt }[cheque.status];
  return (
    <span className="inline-flex flex-col items-start gap-0.5" data-testid="cheque-status">
      <StatusBadge status={cheque.status} />
      {on && <span className="text-[11px] text-gray-500 whitespace-nowrap">{formatDate(on)}{cheque.changedBy ? ` · ${cheque.changedBy}` : ''}</span>}
      {cheque.due && cheque.status === 'pending' && <span className="text-[11px] font-semibold text-amber-800 whitespace-nowrap">can be deposited</span>}
    </span>
  );
}

function ChequeStatusModal({ cheque, to, onClose, onDone }) {
  const money = useMoney();
  const step = STEPS[to];
  const [date, setDate] = useState(today);
  const [note, setNote] = useState('');
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState('');

  const submit = async (e) => {
    e.preventDefault();
    setSaving(true);
    setError('');
    try {
      const r = await api.post(`/vendor-cheques/${cheque.id}/status`, { status: to, date, note });
      toast.success(r.message, { autoClose: 7000 });
      onDone();
      onClose();
    } catch (err) {
      setError(err.message);
    } finally {
      setSaving(false);
    }
  };

  const reverses = to === 'bounced' || to === 'cancelled';
  return (
    <Modal isOpen onClose={onClose} size="md" title={`${step.title} · ${cheque.paymentNumber}`}>
      <form onSubmit={submit} className="space-y-3" data-testid="cheque-status-modal">
        <p className="text-sm text-gray-700">
          {cheque.vendorName} · <b>{money(cheque.amount)}</b>{cheque.reference ? ` · #${cheque.reference}` : ''}
        </p>
        <p className={`text-xs ${reverses ? 'text-red-800 bg-red-50 border border-red-200 rounded-md p-2' : 'text-gray-500'}`}>{step.help}</p>
        {error && <p className="text-sm font-medium text-red-600 bg-red-50 p-2 rounded border border-red-200">{error}</p>}
        <Field label={step.dateLabel} required>
          <DateInput value={date} onChange={setDate} required min={cheque.paymentDate} max={today()} aria-label={step.dateLabel} />
        </Field>
        <Field label={reverses ? 'Reason' : 'Note (optional)'}>
          <input type="text" maxLength={500} value={note} onChange={(e) => setNote(e.target.value)} className={inputCls} placeholder={step.reason || ''} aria-label={reverses ? 'Reason' : 'Note'} />
        </Field>
        <div className="flex justify-end gap-2 pt-2 border-t border-gray-100">
          <CancelButton onClick={onClose} />
          <button
            type="submit"
            disabled={saving || !date}
            className={`px-4 py-2 text-sm font-bold text-white rounded-md cursor-pointer disabled:opacity-60 ${reverses ? 'bg-red-600 hover:bg-red-700' : 'bg-purple-600 hover:bg-gray-950'}`}
          >
            {saving ? 'Saving...' : step.title}
          </button>
        </div>
      </form>
    </Modal>
  );
}

// Row actions + the dialog for a list of vendor cheques. `onDone` reloads the list.
export function useChequeActions(onDone) {
  const { can, user } = useAuth();
  const [changing, setChanging] = useState(null); // { cheque, to }
  const mayEdit = can('payment_clearance', 'edit');
  const isAdmin = user?.user_type === 1;
  const done = () => {
    refreshReminders();
    onDone();
  };

  const backToPending = async (cheque) => {
    try {
      const r = await api.post(`/vendor-cheques/${cheque.id}/status`, { status: 'pending' });
      toast.success(r.message);
      done();
    } catch (err) {
      toast.error(err.message);
    }
  };

  const actionsFor = (c) => {
    const go = (to) => () => setChanging({ cheque: c, to });
    const bounce = (suffix = '') => [
      { label: `Mark Bounced${suffix}`, icon: <Undo2 size={14} className="text-red-500" />, onClick: go('bounced') },
      { label: `Cancel Cheque${suffix}`, icon: <Ban size={14} className="text-gray-500" />, onClick: go('cancelled') },
    ];
    if ((c.status === 'pending' || c.status === 'deposited') && mayEdit) {
      return [
        c.status === 'pending'
          ? { label: 'Mark Deposited', icon: <Landmark size={14} className="text-purple-600" />, onClick: go('deposited') }
          : { label: 'Back to Pending', icon: <RotateCcw size={14} className="text-gray-500" />, onClick: () => backToPending(c) },
        { label: 'Mark Cleared', icon: <CircleCheckBig size={14} className="text-emerald-600" />, onClick: go('cleared') },
        ...bounce(),
      ];
    }
    if (c.status === 'cleared' && isAdmin) return bounce(' (Admin)');
    return [];
  };

  const modal = changing && <ChequeStatusModal cheque={changing.cheque} to={changing.to} onClose={() => setChanging(null)} onDone={done} />;
  return { actionsFor, modal, mayEdit };
}

const th = 'text-left px-3 py-2 text-xs font-semibold text-gray-600 uppercase whitespace-nowrap';
const td = 'px-3 py-2 text-sm text-gray-600';

// A table of vendor cheques. `showVendor`: the list across vendors names each one.
export function ChequeTable({ cheques, showVendor = false, actionsFor, emptyText }) {
  const money = useMoney();
  const { can } = useAuth();
  return (
    <table className="w-full" data-testid="vendor-cheques">
      <thead className="bg-gray-50">
        <tr>
          <th className={th}>Cheque</th>{showVendor && <th className={th}>Vendor</th>}<th className={th}>Cheque Date</th><th className={th}>Given</th>
          <th className={th}>For</th><th className={`${th} text-right`}>Amount</th><th className={th}>Status</th><th className={th}>Actions</th>
        </tr>
      </thead>
      <tbody>
        {cheques.map((c) => (
          <tr key={c.id} className="border-t border-gray-100">
            <td className={`${td} font-semibold text-gray-950`}>
              {c.reference ? `#${c.reference}` : '—'}
              <span className="block text-[11px] font-normal text-gray-400">{c.paymentNumber}</span>
            </td>
            {showVendor && (
              <td className={td}>
                {c.vendorId && can('receiving') ? <Link to={`/admin/vendors/${c.vendorId}`} className="text-purple-600 font-semibold">{c.vendorName}</Link> : c.vendorName}
              </td>
            )}
            <td className={`${td} whitespace-nowrap`}>{formatDate(c.chequeDate)}</td>
            <td className={`${td} whitespace-nowrap`}>{formatDate(c.paymentDate)}</td>
            <td className={td}>{c.receivingNumber || 'On account'}</td>
            <td className={`${td} text-right font-semibold text-gray-950`}>{money(c.amount)}</td>
            <td className={td}><ChequeStatus cheque={c} /></td>
            <td className={td}>
              <div className="flex flex-col items-start gap-1">
                {actionsFor(c).map((a) => (
                  <button
                    key={a.label}
                    type="button"
                    onClick={a.onClick}
                    className="inline-flex items-center gap-1 px-2 py-1 text-xs font-semibold rounded border border-gray-300 bg-white hover:bg-gray-50 cursor-pointer whitespace-nowrap"
                  >
                    {a.icon} {a.label}
                  </button>
                ))}
              </div>
            </td>
          </tr>
        ))}
        {!cheques.length && <tr><td colSpan={showVendor ? 8 : 7} className="text-center text-sm text-gray-500 py-6">{emptyText}</td></tr>}
      </tbody>
    </table>
  );
}
