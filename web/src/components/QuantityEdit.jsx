import { useState } from 'react';
import { toast } from 'react-toastify';
import { api } from '../api.js';
import { CancelButton, Field, Modal, SubmitButton, inputCls } from './ui.jsx';

// Change a product's qty at a location from the Inventory list: type the new count, see the difference,
// pick a reason and say why. Saved as a stock adjustment (server routes/stock.js /adjust), which needs
// the Stock adjustments right and never takes a location below zero.
const REASONS = ['Count correction', 'Damaged', 'Expired', 'Theft', 'Other'];
const signed = (n) => (n > 0 ? `+${n}` : String(n).replace('-', '−'));

// locations: [{ id, name, quantity }], the places this user may change it; one = no choice.
export default function QuantityEdit({ product, locations, onClose, onDone }) {
  const [form, setForm] = useState({ locationId: locations[0]?.id || '', count: '', reason: REASONS[0], note: '' });
  const [errors, setErrors] = useState({});
  const [saving, setSaving] = useState(false);
  const set = (k) => (e) => {
    setForm((f) => ({ ...f, [k]: e.target.value }));
    setErrors(({ [k]: _, ...rest }) => rest);
  };
  const at = locations.find((l) => l.id === form.locationId);
  const current = at?.quantity ?? 0;
  const count = /^\d+$/.test(form.count.trim()) ? Number(form.count) : null;
  const change = count === null ? null : count - current;

  const submit = async (e) => {
    e.preventDefault();
    const problems = {};
    if (count === null) problems.count = 'Type the count as a whole number';
    else if (change === 0) problems.count = `${at?.name || 'It'} already has ${current}`;
    if (!form.note.trim()) problems.note = 'Say why the count changes';
    setErrors(problems);
    if (Object.keys(problems).length) return;
    setSaving(true);
    try {
      const r = await api.post('/stock/adjust', { productId: product.id, locationId: form.locationId, change, reason: `${form.reason}: ${form.note.trim()}` });
      toast.success(r.message);
      onDone();
      onClose();
    } catch (err) {
      // the server speaks of the change: show it under the count
      const { change: onChange, reason, ...rest } = err.errors || {};
      setErrors({ ...rest, ...(onChange ? { count: onChange } : {}), ...(reason ? { note: reason } : {}) });
      toast.error(err.message);
    } finally {
      setSaving(false);
    }
  };

  return (
    <Modal isOpen onClose={onClose} title={`Change qty: ${product.name}`} size="md">
      <form onSubmit={submit} className="space-y-3" data-testid="qty-form">
        {locations.length > 1 ? (
          <Field label="Location" required htmlFor="qty-location" error={errors.locationId}>
            <select id="qty-location" value={form.locationId} onChange={set('locationId')} className={`${inputCls} bg-white`}>
              {locations.map((l) => <option key={l.id} value={l.id}>{l.name} ({l.quantity})</option>)}
            </select>
          </Field>
        ) : (
          <p className="text-sm text-gray-700">At <b className="text-gray-950">{at?.name}</b>: {current} now</p>
        )}
        <Field label="New count" required htmlFor="qty-count" error={errors.count}>
          <input id="qty-count" type="number" min="0" step="1" autoFocus value={form.count} onChange={set('count')} className={inputCls} />
        </Field>
        {change !== null && change !== 0 && (
          <p className="text-sm text-gray-700" data-testid="qty-preview">
            {current} → <b className="text-gray-950">{count}</b> <span className={change < 0 ? 'text-red-700' : 'text-green-700'}>({signed(change)})</span>
          </p>
        )}
        <Field label="Reason" required htmlFor="qty-reason">
          <select id="qty-reason" value={form.reason} onChange={set('reason')} className={`${inputCls} bg-white`}>
            {REASONS.map((x) => <option key={x} value={x}>{x}</option>)}
          </select>
        </Field>
        <Field label="Note" required htmlFor="qty-note" error={errors.note}>
          <input id="qty-note" maxLength={400} value={form.note} onChange={set('note')} className={inputCls} placeholder="e.g. counted on the shelf, 3 broken" />
        </Field>
        <div className="flex justify-end gap-2">
          <CancelButton onClick={onClose} />
          <SubmitButton isLoading={saving}>Save Count</SubmitButton>
        </div>
      </form>
    </Modal>
  );
}
