import { useCallback, useEffect, useState } from 'react';
import { toast } from 'react-toastify';
import { Pencil, Trash2 } from 'lucide-react';
import { api } from '../api.js';
import { useAuth, useMoney, formatDate } from '../auth.jsx';
import { CancelButton, DateInput, Field, Loader, Modal, PageHeader, SubmitButton, inputCls } from '../components/ui.jsx';
import { LocationSelect, useLocationOptions } from '../components/Locations.jsx';
import { VENDOR_METHODS } from '../components/PaymentMethods.jsx';
import { KindChip, WEEKDAYS, methodName, today, useExpenseCategories } from '../components/Expenses.jsx';

// The setup behind Expenses (Module 2): recurring expenses (rent...) that become due each period, and the
// expense categories (Fixed or Variable).

const btn = 'px-2 py-1 text-xs font-medium rounded-md border cursor-pointer';
const whenText = (t) => (t.frequency === 'weekly' ? `Weekly, ${WEEKDAYS[t.dayOfPeriod - 1] || ''}` : t.frequency === 'monthly' ? `Monthly, day ${t.dayOfPeriod}` : `Yearly, day ${t.dayOfPeriod} of ${new Date(`${t.startDate}T00:00:00`).toLocaleDateString('en-GB', { month: 'long' })}`);

const EMPTY_REC = { categoryId: '', title: '', payee: '', amount: '', frequency: 'monthly', dayOfPeriod: 1, payMethod: 'wire', locationId: '', startDate: '', endDate: '', notes: '', status: true };

function RecurringFormModal({ item, onClose, onSaved }) {
  const cats = useExpenseCategories();
  const locations = useLocationOptions();
  const [f, setF] = useState(EMPTY_REC);
  const [errors, setErrors] = useState({});
  const [saving, setSaving] = useState(false);
  const editing = Boolean(item?.id);
  useEffect(() => {
    if (!item) return;
    setErrors({});
    setF(editing ? { ...EMPTY_REC, ...item, amount: String(item.amount), endDate: item.endDate || '' } : { ...EMPTY_REC, startDate: today() });
  }, [item, editing]);
  if (!item) return null;
  const set = (k) => (e) => setF((x) => ({ ...x, [k]: e.target.value }));
  const setDay = (k) => (v) => setF((x) => ({ ...x, [k]: v }));
  const save = async (e) => {
    e.preventDefault();
    setSaving(true);
    setErrors({});
    try {
      const body = { ...f, dayOfPeriod: Number(f.dayOfPeriod), endDate: f.endDate || null, locationId: f.locationId || null };
      delete body.id;
      const r = editing ? await api.put(`/recurring-expenses/${item.id}`, body) : await api.post('/recurring-expenses', body);
      toast.success(r.message);
      onSaved();
      onClose();
    } catch (err) {
      setErrors(err.errors || {});
      toast.error(err.message);
    } finally {
      setSaving(false);
    }
  };
  return (
    <Modal isOpen onClose={onClose} title={editing ? `Edit ${item.title}` : 'Add Recurring Expense'} size="2xl">
      <form onSubmit={save} className="space-y-4" data-testid="recurring-form">
        <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
          <Field label="What for" required htmlFor="re-title" error={errors.title}>
            <input id="re-title" required maxLength={200} value={f.title} onChange={set('title')} className={inputCls} placeholder="e.g. Warehouse rent" />
          </Field>
          <Field label="Category" required htmlFor="re-cat" error={errors.categoryId}>
            <select id="re-cat" required value={f.categoryId} onChange={set('categoryId')} className={`${inputCls} bg-white`}>
              <option value="">Choose…</option>
              {cats.filter((c) => !c.isSalary && (c.status || c.id === f.categoryId)).map((c) => (
                <option key={c.id} value={c.id}>{c.name} ({c.kind === 'fixed' ? 'Fixed' : 'Variable'})</option>
              ))}
            </select>
          </Field>
          <Field label="Amount" required htmlFor="re-amount" error={errors.amount}>
            <input id="re-amount" type="number" required min="0.01" step="0.01" value={f.amount} onChange={set('amount')} className={inputCls} />
          </Field>
          <Field label="Paid to" htmlFor="re-payee" error={errors.payee}>
            <input id="re-payee" maxLength={200} value={f.payee} onChange={set('payee')} className={inputCls} />
          </Field>
          <Field label="How often" required htmlFor="re-freq" error={errors.frequency}>
            <select id="re-freq" value={f.frequency} onChange={(e) => setF((x) => ({ ...x, frequency: e.target.value, dayOfPeriod: 1 }))} className={`${inputCls} bg-white`}>
              <option value="weekly">Weekly</option>
              <option value="monthly">Monthly</option>
              <option value="yearly">Yearly (in the start date's month)</option>
            </select>
          </Field>
          <Field label={f.frequency === 'weekly' ? 'Day of the week' : 'Day of the month (1–28)'} required htmlFor="re-day" error={errors.dayOfPeriod}>
            {f.frequency === 'weekly' ? (
              <select id="re-day" value={f.dayOfPeriod} onChange={set('dayOfPeriod')} className={`${inputCls} bg-white`}>
                {WEEKDAYS.map((d, i) => <option key={d} value={i + 1}>{d}</option>)}
              </select>
            ) : (
              <input id="re-day" type="number" required min="1" max="28" step="1" value={f.dayOfPeriod} onChange={set('dayOfPeriod')} className={inputCls} />
            )}
          </Field>
          <Field label="Usually paid by" htmlFor="re-method" error={errors.payMethod}>
            <select id="re-method" value={f.payMethod} onChange={set('payMethod')} className={`${inputCls} bg-white`}>
              {VENDOR_METHODS.map((m) => <option key={m.id} value={m.id}>{m.label}</option>)}
            </select>
          </Field>
          {(locations.length > 1 || item.locationId) && (
            <Field label="Location" htmlFor="re-location" error={errors.locationId}>
              <LocationSelect
                id="re-location"
                value={f.locationId}
                onChange={setDay('locationId')}
                locations={locations}
                current={{ id: item.locationId, name: item.locationName }}
                blank="Whole business"
              />
            </Field>
          )}
          <div className="grid grid-cols-2 gap-2">
            <Field label="Starts" required htmlFor="re-start" error={errors.startDate}>
              <DateInput id="re-start" required value={f.startDate} onChange={setDay('startDate')} className={inputCls} />
            </Field>
            <Field label="Ends (optional)" htmlFor="re-end" error={errors.endDate}>
              <DateInput id="re-end" min={f.startDate || undefined} value={f.endDate} onChange={setDay('endDate')} className={inputCls} />
            </Field>
          </div>
        </div>
        <Field label="Notes" htmlFor="re-notes" error={errors.notes}>
          <textarea id="re-notes" rows={2} maxLength={2000} value={f.notes} onChange={set('notes')} className={inputCls} />
        </Field>
        <label className="flex items-center gap-2 text-sm text-gray-700">
          <input type="checkbox" checked={f.status} onChange={(e) => setF((x) => ({ ...x, status: e.target.checked }))} className="h-4 w-4 accent-purple-600" />
          Active (becomes due each period)
        </label>
        <div className="flex justify-end gap-2">
          <CancelButton onClick={onClose} />
          <SubmitButton isLoading={saving} mode={editing ? 'edit' : 'create'} />
        </div>
      </form>
    </Modal>
  );
}

export function RecurringExpenses() {
  const { can } = useAuth();
  const money = useMoney();
  const [items, setItems] = useState(null);
  const [editing, setEditing] = useState(null);
  const load = useCallback(() => {
    api.get('/recurring-expenses').then((r) => setItems(r.data)).catch((e) => toast.error(e.message));
  }, []);
  useEffect(load, [load]);
  const remove = async (t) => {
    if (!window.confirm(`Delete "${t.title}"? The entries it already made stay.`)) return;
    try {
      const r = await api.del(`/recurring-expenses/${t.id}`);
      toast.success(r.message);
      load();
    } catch (e) {
      toast.error(e.message);
    }
  };
  return (
    <div className="space-y-4">
      <PageHeader title="Recurring Expenses" actionLabel={can('expenses', 'create') && 'Add Recurring'} onAction={() => setEditing({})} />
      <p className="text-sm text-gray-500">Rent, insurance and other regular bills: each becomes a Due expense once per period, to pay from Expenses.</p>
      {items === null ? <Loader className="h-32" /> : (
        <div className="bg-white border border-gray-200 rounded-lg overflow-x-auto">
          <table className="w-full text-sm" data-testid="recurring-list">
            <thead>
              <tr className="bg-gray-50 text-left text-gray-600">
                <th className="px-3 py-2">What for</th>
                <th className="px-3 py-2">Category</th>
                <th className="px-3 py-2">When</th>
                <th className="px-3 py-2 text-right">Amount</th>
                <th className="px-3 py-2">Paid by</th>
                <th className="px-3 py-2">Dates</th>
                <th className="px-3 py-2">Last entry</th>
                <th className="px-3 py-2" />
              </tr>
            </thead>
            <tbody>
              {items.map((t) => (
                <tr key={t.id} className={`border-t border-gray-100 ${t.status ? '' : 'text-gray-400'}`}>
                  <td className="px-3 py-2">
                    <span className="block font-medium text-gray-950">{t.title}{!t.status && <span className="ml-1 text-xs text-gray-400">(off)</span>}</span>
                    {(t.payee || t.locationName) && <span className="block text-xs text-gray-500">{[t.payee, t.locationName].filter(Boolean).join(' · ')}</span>}
                  </td>
                  <td className="px-3 py-2"><span className="block">{t.categoryName}</span><KindChip kind={t.kind} /></td>
                  <td className="px-3 py-2 whitespace-nowrap">{whenText(t)}</td>
                  <td className="px-3 py-2 text-right font-semibold">{money(t.amount)}</td>
                  <td className="px-3 py-2">{methodName(t.payMethod)}</td>
                  <td className="px-3 py-2 text-xs whitespace-nowrap">{formatDate(t.startDate)}{t.endDate ? ` → ${formatDate(t.endDate)}` : ''}</td>
                  <td className="px-3 py-2 text-xs">{t.lastDate ? formatDate(t.lastDate) : '—'}</td>
                  <td className="px-3 py-2 whitespace-nowrap space-x-1">
                    {can('expenses', 'edit') && <button type="button" onClick={() => setEditing(t)} className={`${btn} border-gray-300 text-gray-700`}><Pencil size={12} className="inline" /> Edit</button>}
                    {can('expenses', 'delete') && <button type="button" onClick={() => remove(t)} className={`${btn} border-red-200 text-red-700`}><Trash2 size={12} className="inline" /> Delete</button>}
                  </td>
                </tr>
              ))}
              {!items.length && <tr><td colSpan={8} className="px-3 py-4 text-center text-gray-500">No recurring expenses yet</td></tr>}
            </tbody>
          </table>
        </div>
      )}
      <RecurringFormModal item={editing} onClose={() => setEditing(null)} onSaved={load} />
    </div>
  );
}

export function ExpenseCategories() {
  const { can } = useAuth();
  const [items, setItems] = useState(null);
  const [editing, setEditing] = useState(null);
  const [errors, setErrors] = useState({});
  const [saving, setSaving] = useState(false);
  const load = useCallback(() => {
    api.get('/expense-categories').then((r) => setItems(r.data)).catch((e) => toast.error(e.message));
  }, []);
  useEffect(load, [load]);
  const save = async (e) => {
    e.preventDefault();
    setSaving(true);
    setErrors({});
    try {
      const body = { name: editing.name, kind: editing.kind, status: editing.status };
      const r = editing.id ? await api.put(`/expense-categories/${editing.id}`, body) : await api.post('/expense-categories', body);
      toast.success(r.message);
      setEditing(null);
      load();
    } catch (err) {
      setErrors(err.errors || {});
      toast.error(err.message);
    } finally {
      setSaving(false);
    }
  };
  const remove = async (c) => {
    if (!window.confirm(`Delete the category "${c.name}"?`)) return;
    try {
      const r = await api.del(`/expense-categories/${c.id}`);
      toast.success(r.message);
      load();
    } catch (err) {
      toast.error(err.message);
    }
  };
  return (
    <div className="space-y-4 max-w-3xl">
      <PageHeader title="Expense Categories" actionLabel={can('expenses', 'edit') && 'Add Category'} onAction={() => (setErrors({}), setEditing({ name: '', kind: 'variable', status: true }))} />
      <p className="text-sm text-gray-500">Fixed: the same every period (rent, salaries). Variable: everything else.</p>
      {items === null ? <Loader className="h-32" /> : (
        <div className="bg-white border border-gray-200 rounded-lg divide-y divide-gray-100" data-testid="category-list">
          {items.map((c) => (
            <div key={c.id} className="flex flex-wrap items-center justify-between gap-2 px-3 py-2 text-sm">
              <span className="flex items-center gap-2">
                <span className={`font-medium ${c.status ? 'text-gray-950' : 'text-gray-400'}`}>{c.name}</span>
                <KindChip kind={c.kind} />
                {c.isSalary && <span className="text-[11px] text-gray-400">(built in: staff salaries)</span>}
                {!c.status && <span className="text-[11px] text-gray-400">(off)</span>}
                <span className="text-[11px] text-gray-400">{c.expenseCount} expense{c.expenseCount === 1 ? '' : 's'}</span>
              </span>
              <span className="space-x-1">
                {can('expenses', 'edit') && <button type="button" onClick={() => (setErrors({}), setEditing({ ...c }))} className={`${btn} border-gray-300 text-gray-700`}>Edit</button>}
                {can('expenses', 'delete') && !c.isSalary && <button type="button" onClick={() => remove(c)} className={`${btn} border-red-200 text-red-700`}>Delete</button>}
              </span>
            </div>
          ))}
        </div>
      )}
      <Modal isOpen={Boolean(editing)} onClose={() => setEditing(null)} title={editing?.id ? 'Edit Category' : 'Add Category'} size="md">
        {editing && (
          <form onSubmit={save} className="space-y-4">
            <Field label="Name" required htmlFor="ec-name" error={errors.name}>
              <input id="ec-name" required maxLength={100} value={editing.name} onChange={(e) => setEditing((x) => ({ ...x, name: e.target.value }))} className={inputCls} />
            </Field>
            <div className="flex gap-4" role="radiogroup" aria-label="Fixed or variable">
              {[['fixed', 'Fixed'], ['variable', 'Variable']].map(([v, l]) => (
                <label key={v} className="flex items-center gap-2 text-sm text-gray-700">
                  <input type="radio" name="ec-kind" disabled={editing.isSalary} checked={editing.kind === v} onChange={() => setEditing((x) => ({ ...x, kind: v }))} className="h-4 w-4 accent-purple-600" />
                  {l}
                </label>
              ))}
            </div>
            <label className="flex items-center gap-2 text-sm text-gray-700">
              <input type="checkbox" disabled={editing.isSalary} checked={editing.status} onChange={(e) => setEditing((x) => ({ ...x, status: e.target.checked }))} className="h-4 w-4 accent-purple-600" />
              Active
            </label>
            <div className="flex justify-end gap-2">
              <CancelButton onClick={() => setEditing(null)} />
              <SubmitButton isLoading={saving} mode={editing.id ? 'edit' : 'create'} />
            </div>
          </form>
        )}
      </Modal>
    </div>
  );
}
