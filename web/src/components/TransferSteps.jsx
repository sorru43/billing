import { useState } from 'react';
import { toast } from 'react-toastify';
import { PackageCheck } from 'lucide-react';
import { api } from '../api.js';
import { refreshReminders } from './Reminders.jsx';
import { CancelButton, Field, Modal, SubmitButton, inputCls } from './ui.jsx';

// The steps of a two-step transfer after it is dispatched (server routes/transferSteps.js): the receiver
// counts what arrived, and the admin decides what happens to units that did not.
const units = (n) => `${n} unit${n === 1 ? '' : 's'}`;

const STATUS = {
  draft: ['Draft', 'bg-gray-100 text-gray-700 border border-gray-300'],
  dispatched: ['In transit', 'bg-amber-100 text-amber-800'],
  received: ['Received', 'bg-green-100 text-green-800'],
  completed: ['Completed', 'bg-green-100 text-green-800'],
  cancelled: ['Cancelled', 'bg-gray-100 text-gray-500'],
};
const DISCREPANCY = {
  open: (n) => [`${n} short`, 'bg-red-100 text-red-700'],
  returned: (n) => [`${n} sent back`, 'bg-gray-100 text-gray-600'],
  written_off: (n) => [`${n} written off`, 'bg-gray-100 text-gray-600'],
};
const badge = 'inline-flex px-2 py-0.5 rounded-sm text-xs font-medium whitespace-nowrap';

// A transfer's status, with what a short receipt left: still to resolve, sent back or written off.
export function TransferStatus({ transfer }) {
  const [label, cls] = STATUS[transfer.status] || [transfer.status, 'bg-gray-100 text-gray-700'];
  const short = transfer.discrepancy ? DISCREPANCY[transfer.discrepancy](transfer.shortQty) : null;
  return (
    <span className="inline-flex flex-wrap gap-1">
      <span data-testid="transfer-status" className={`${badge} ${cls}`}>{label}</span>
      {short && <span data-testid="transfer-short" className={`${badge} ${short[1]}`}>{short[0]}</span>}
    </span>
  );
}

// The receiver checks the goods against the list: each line starts at what was sent.
export function ReceiveModal({ transfer, onClose, onDone }) {
  const [got, setGot] = useState(() => Object.fromEntries(transfer.items.map((it) => [it.productId, String(it.quantity)])));
  const [note, setNote] = useState('');
  const [errors, setErrors] = useState({});
  const [saving, setSaving] = useState(false);
  const count = (it) => (/^\d+$/.test(got[it.productId].trim()) ? Number(got[it.productId]) : null);
  const short = transfer.items.reduce((a, it) => a + Math.max(it.quantity - (count(it) ?? it.quantity), 0), 0);
  const submit = async (e) => {
    e.preventDefault();
    const problems = {};
    transfer.items.forEach((it, i) => {
      const n = count(it);
      if (n === null) problems[`lines.${i}.received`] = 'Type how many arrived';
      else if (n > it.quantity) problems[`lines.${i}.received`] = `Only ${it.quantity} were sent`;
    });
    if (short > 0 && !note.trim()) problems.note = `${units(short)} short: say what is missing`;
    setErrors(problems);
    if (Object.keys(problems).length) return;
    setSaving(true);
    try {
      const r = await api.post(`/transfers/${transfer.id}/receive`, { lines: transfer.items.map((it) => ({ productId: it.productId, received: count(it) })), note: note.trim() });
      toast.success(r.message, { autoClose: 6000 });
      refreshReminders();
      onDone();
      onClose();
    } catch (err) {
      setErrors(err.errors || {});
      toast.error(err.message, { autoClose: 8000 });
    } finally {
      setSaving(false);
    }
  };
  return (
    <Modal isOpen onClose={onClose} title={`Receive ${transfer.transferNumber} at ${transfer.toName}`} size="2xl">
      <form onSubmit={submit} className="space-y-3" data-testid="receive-form">
        <p className="text-sm text-gray-600">Count what arrived. Anything missing is flagged for the admin, who sends it back to {transfer.fromName} or writes it off.</p>
        <div className="overflow-x-auto">
          <table className="w-full min-w-[420px]">
            <thead>
              <tr className="bg-gray-50 text-left text-xs font-semibold text-gray-600 uppercase">
                <th className="px-3 py-2">Item</th>
                <th className="px-3 py-2 text-right w-20">Sent</th>
                <th className="px-3 py-2 w-32">Arrived</th>
              </tr>
            </thead>
            <tbody>
              {transfer.items.map((it, i) => (
                <tr key={it.productId} className="border-b border-gray-100 text-sm text-gray-700 align-top" data-testid="receive-line">
                  <td className="px-3 py-2 text-gray-950">{it.name}{it.barcode && <span className="block text-xs text-gray-500">{it.barcode}</span>}</td>
                  <td className="px-3 py-2 text-right font-semibold">{it.quantity}</td>
                  <td className="px-3 py-2">
                    <input
                      type="number" min="0" step="1" max={it.quantity} aria-label={`Arrived of ${it.name}`}
                      value={got[it.productId]}
                      onChange={(e) => setGot((g) => ({ ...g, [it.productId]: e.target.value }))}
                      className={`${inputCls} ${count(it) !== null && count(it) < it.quantity ? 'border-amber-500' : ''}`}
                    />
                    {errors[`lines.${i}.received`] && <p className="text-xs text-red-600 mt-1">{errors[`lines.${i}.received`]}</p>}
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
        {short > 0 && <p className="text-sm font-semibold text-amber-800" data-testid="receive-short">{units(short)} short</p>}
        <Field label={short > 0 ? 'What is missing' : 'Note'} required={short > 0} htmlFor="receive-note" error={errors.note}>
          <input id="receive-note" maxLength={500} value={note} onChange={(e) => setNote(e.target.value)} className={inputCls} placeholder={short > 0 ? 'e.g. one box crushed, 2 not on the van' : 'Optional'} />
        </Field>
        <div className="flex justify-end gap-2">
          <CancelButton onClick={onClose} />
          <SubmitButton isLoading={saving} icon={<PackageCheck size={16} />}>Mark Received</SubmitButton>
        </div>
      </form>
    </Modal>
  );
}

// Admin only: the units a short receipt left missing go back into the sender's stock, or are written off.
export function ResolveModal({ transfer, onClose, onDone }) {
  const [action, setAction] = useState('return');
  const [note, setNote] = useState('');
  const [errors, setErrors] = useState({});
  const [saving, setSaving] = useState(false);
  const submit = async (e) => {
    e.preventDefault();
    if (!note.trim()) return setErrors({ note: 'Say what was decided' });
    setSaving(true);
    try {
      const r = await api.post(`/transfers/${transfer.id}/resolve`, { action, note: note.trim() });
      toast.success(r.message);
      refreshReminders();
      onDone();
      onClose();
    } catch (err) {
      setErrors(err.errors || {});
      toast.error(err.message, { autoClose: 8000 });
    } finally {
      setSaving(false);
    }
  };
  const choice = (value, title, text) => (
    <label className={`flex items-start gap-2 rounded-md border p-3 cursor-pointer ${action === value ? 'border-purple-600 bg-purple-50/50' : 'border-gray-200'}`}>
      <input type="radio" name="resolve-action" value={value} checked={action === value} onChange={() => setAction(value)} className="mt-1" />
      <span className="text-sm text-gray-700"><b className="block text-gray-950">{title}</b>{text}</span>
    </label>
  );
  return (
    <Modal isOpen onClose={onClose} title={`${transfer.transferNumber}: ${units(transfer.shortQty)} short`} size="md">
      <form onSubmit={submit} className="space-y-3" data-testid="resolve-form">
        {transfer.receiveNote && <p className="text-sm text-gray-600">{transfer.toName} said: <i>{transfer.receiveNote}</i></p>}
        {choice('return', `Send back to ${transfer.fromName}`, `The ${units(transfer.shortQty)} go back into its stock.`)}
        {choice('write_off', 'Write off', 'They are lost: no stock comes back, and the history says so.')}
        <Field label="Note" required htmlFor="resolve-note" error={errors.note}>
          <input id="resolve-note" maxLength={500} value={note} onChange={(e) => setNote(e.target.value)} className={inputCls} placeholder="e.g. found on the van" />
        </Field>
        <div className="flex justify-end gap-2">
          <CancelButton onClick={onClose} />
          <SubmitButton isLoading={saving}>Resolve</SubmitButton>
        </div>
      </form>
    </Modal>
  );
}
