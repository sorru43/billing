import { useEffect, useState } from 'react';
import { toast } from 'react-toastify';
import { api } from '../api.js';
import { useAuth } from '../auth.jsx';
import { Field, Loader, SubmitButton, inputCls } from './ui.jsx';

// The profit a product must make over its cost, in $ on each unit or in % of the cost (server minPrice.js).
// `value`: '' = none set. Used for the whole shop (Settings) and for one category (Categories).
export function ProfitInput({ id, label, kind, value, onChange, error, placeholder }) {
  return (
    <Field label={label} htmlFor={id} error={error}>
      <div className="grid grid-cols-[9rem_minmax(0,1fr)] gap-2">
        <select aria-label={`${label}: $ or %`} value={kind} onChange={(e) => onChange({ kind: e.target.value, value })} className={inputCls}>
          <option value="amount">$ per item</option>
          <option value="percent">% of cost</option>
        </select>
        <input id={id} type="number" min="0" max={kind === 'percent' ? 1000 : 100000} step="0.01" placeholder={placeholder} value={value}
          onChange={(e) => onChange({ kind, value: e.target.value })} className={inputCls} />
      </div>
    </Field>
  );
}

// Settings → Minimum Profit: for every category that has none of its own. Only the admin sets it.
export function MinProfitSettings() {
  const { user, seesCost } = useAuth();
  const admin = user?.user_type === 1;
  const [s, setS] = useState(null);
  const [saving, setSaving] = useState(false);
  const [errors, setErrors] = useState({});
  const show = (d) => setS({ kind: d.kind, value: d.value ?? '' });
  useEffect(() => {
    if (seesCost) api.get('/settings/min-profit').then((r) => show(r.data)).catch((e) => toast.error(e.message));
  }, [seesCost]);
  if (!seesCost) return null;
  const save = async (e) => {
    e.preventDefault();
    setSaving(true);
    setErrors({});
    try {
      const r = await api.put('/settings/min-profit', s);
      show(r.data);
      toast.success(r.message);
    } catch (err) {
      setErrors(err.errors || {});
      toast.error(err.message);
    } finally {
      setSaving(false);
    }
  };
  // a $10.00 item, to show what the setting means
  const n = Number(s?.value) || 0;
  const lowest = s?.kind === 'percent' ? 10 + n / 10 : 10 + n;
  return (
    <div className="bg-white p-6 rounded-lg border border-gray-200" data-testid="min-profit-settings">
      <h3 className="text-xl font-bold text-gray-950 mb-1">Minimum Profit</h3>
      <p className="text-sm text-gray-500 mb-4">
        The least profit staff must make on every item. A price below cost plus this needs an approval, or a role with "Sell below minimum price".
        A category can have its own (Categories → Edit), which is used instead of this one.
      </p>
      {s === null ? (
        <Loader className="h-16" />
      ) : (
        <form onSubmit={save} className="space-y-3">
          <fieldset disabled={!admin || saving} className="max-w-md">
            <ProfitInput id="min-profit" label="Minimum profit" kind={s.kind} value={s.value} onChange={setS} error={errors.value} placeholder="Blank: not below cost" />
          </fieldset>
          <p className="text-sm text-gray-700" data-testid="min-profit-example">An item that costs $10.00 can't be sold below <b>${lowest.toFixed(2)}</b> without an approval.</p>
          {admin ? (
            <div className="flex justify-end">
              <SubmitButton isLoading={saving} mode="edit" />
            </div>
          ) : (
            <p className="text-xs text-gray-500">Only the admin can change this.</p>
          )}
        </form>
      )}
    </div>
  );
}
