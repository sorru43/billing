import { useEffect, useState } from 'react';
import { toast } from 'react-toastify';
import { api } from '../api.js';
import { useAuth } from '../auth.jsx';
import { CancelButton, Field, Modal, SubmitButton, inputCls } from './ui.jsx';

// Counting stock by hand (server routes/stock.js POST /stock/count): the count box used on Stock by
// Location and the product page, and the pieces the stock take page shares with it.

// The reasons a count picks from, as Settings holds them (null while loading).
export function useAdjustReasons() {
  const [reasons, setReasons] = useState(null);
  useEffect(() => {
    api.get('/settings/adjust-reasons').then((r) => setReasons(r.data.reasons)).catch(() => setReasons([]));
  }, []);
  return reasons;
}

const signed = (n) => (n > 0 ? `+${n}` : String(n).replace('-', '−'));

// A typed count as a number, or null while it is blank or not a whole number of 0 or more.
export const typedCount = (text) => (/^\d+$/.test(String(text).trim()) ? Number(String(text).trim()) : null);

// "12 → 9 (−3)" for a count typed against what is in stock; says so when nothing differs.
export function CountDifference({ inStock, count }) {
  if (count === null) return <span className="text-gray-500">In stock: {inStock}</span>;
  if (count === inStock) return <span className="text-gray-500">Same as in stock: nothing changes</span>;
  const diff = count - inStock;
  return (
    <span className="text-gray-950">
      {inStock} → {count} <b className={diff < 0 ? 'text-red-700' : 'text-green-700'}>({signed(diff)})</b>
    </span>
  );
}

export function ReasonSelect({ id, value, onChange, reasons, blank = 'Choose a reason', className = `${inputCls} bg-white`, ...rest }) {
  return (
    <select id={id} value={value} onChange={(e) => onChange(e.target.value)} className={className} {...rest}>
      <option value="">{blank}</option>
      {(reasons || []).map((x) => <option key={x.key} value={x.key}>{x.name}</option>)}
    </select>
  );
}

// The count box for one product. `locations`: [{ id, name, quantity }], the turned-on ones the caller
// shows; staff tied to a location get theirs alone (the server refuses any other). `locationId` picks the
// one to start at. `onDone` gets the saved line ({ locationId, before, quantity, … }).
export function StockCountModal({ product, locations, locationId, onClose, onDone }) {
  const { ownLocation: own } = useAuth();
  const reasons = useAdjustReasons();
  const open = locations.filter((l) => !own || l.id === own);
  const [at, setAt] = useState(open.some((l) => l.id === locationId) ? locationId : open[0]?.id || '');
  // what each location holds, corrected when the server says it changed meanwhile
  const [held, setHeld] = useState(() => Object.fromEntries(open.map((l) => [l.id, l.quantity])));
  const [count, setCount] = useState('');
  const [reasonKey, setReasonKey] = useState('');
  const [note, setNote] = useState('');
  const [errors, setErrors] = useState({});
  const [changed, setChanged] = useState('');
  const [saving, setSaving] = useState(false);
  const inStock = held[at] ?? 0;
  const typed = typedCount(count);
  const clear = (k) => setErrors(({ [k]: _, ...rest }) => rest);

  const submit = async (e) => {
    e.preventDefault();
    const problems = {};
    if (typed === null) problems.count = 'Type the count: a whole number, 0 or more';
    if (!reasonKey) problems.reasonKey = 'Choose a reason';
    if (!note.trim()) problems.note = 'Add a note: say what happened';
    if (Object.keys(problems).length) return setErrors(problems);
    setErrors({});
    setChanged('');
    setSaving(true);
    try {
      const r = await api.post('/stock/count', { lines: [{ productId: product.id, locationId: at, count: typed, seen: inStock, reasonKey, note }] });
      toast.success(r.message);
      onDone?.(r.data.lines[0]);
      onClose();
    } catch (err) {
      const now = err.body?.changed?.[0];
      if (err.status === 409 && now) {
        setHeld((h) => ({ ...h, [now.locationId]: now.quantity }));
        setChanged(err.message);
      } else {
        // the server names the one line it was sent
        setErrors(Object.fromEntries(Object.entries(err.errors || {}).map(([k, v]) => [k.replace(/^lines\.0\./, ''), v])));
        toast.error(err.message);
      }
    } finally {
      setSaving(false);
    }
  };

  return (
    <Modal isOpen onClose={onClose} title="Count Stock" size="md">
      <form onSubmit={submit} className="space-y-3" data-testid="count-form" noValidate>
        <p className="text-sm font-semibold text-gray-950" data-testid="count-product">{product.name}</p>
        <Field label="Location" required htmlFor="count-location" error={errors.locationId}>
          {own && !open.length ? (
            <p className="text-sm text-red-700" data-testid="count-own-off">Your location is turned off</p>
          ) : (
            <select id="count-location" value={at} onChange={(e) => (setAt(e.target.value), setChanged(''), clear('locationId'))} className={`${inputCls} bg-white`}>
              {open.map((l) => <option key={l.id} value={l.id}>{l.name} ({held[l.id]})</option>)}
            </select>
          )}
        </Field>
        <Field label="Counted" required htmlFor="count-count" error={errors.count}>
          <input id="count-count" type="number" min="0" step="1" inputMode="numeric" autoFocus value={count} onChange={(e) => (setCount(e.target.value), clear('count'))} className={inputCls} placeholder={`In stock: ${inStock}`} />
        </Field>
        <p className="text-sm" data-testid="count-difference"><CountDifference inStock={inStock} count={typed} /></p>
        {changed && <p className="text-sm text-amber-800 bg-amber-50 border border-amber-200 rounded-md px-3 py-2" data-testid="count-changed">{changed}</p>}
        <Field label="Reason" required htmlFor="count-reason" error={errors.reasonKey}>
          <ReasonSelect id="count-reason" value={reasonKey} onChange={(v) => (setReasonKey(v), clear('reasonKey'))} reasons={reasons} />
        </Field>
        <Field label="Note" required htmlFor="count-note" error={errors.note}>
          <input id="count-note" maxLength={500} value={note} onChange={(e) => (setNote(e.target.value), clear('note'))} className={inputCls} placeholder="What happened, e.g. broken in the van" />
        </Field>
        <div className="flex justify-end gap-2">
          <CancelButton onClick={onClose} />
          {open.length > 0 && <SubmitButton isLoading={saving} isDisabled={typed !== null && typed === inStock}>Save Count</SubmitButton>}
        </div>
      </form>
    </Modal>
  );
}
