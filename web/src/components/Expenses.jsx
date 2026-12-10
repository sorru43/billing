import { useEffect, useState } from 'react';
import { toast } from 'react-toastify';
import { api } from '../api.js';
import { useAuth, useMoney } from '../auth.jsx';
import { LocationSelect, useLocationOptions } from './Locations.jsx';
import { BANK_ACCOUNT, BANK_TYPE_ERROR, VENDOR_METHODS, MethodButtons } from './PaymentMethods.jsx';
import { CancelButton, DateInput, Field, Modal, SubmitButton, inputCls } from './ui.jsx';

// Expenses (Module 2, server routes/expenses.js): money going out, Fixed or Variable, paid or not paid yet
// (due, with the day it should be paid by), with how it was paid (the Pay Vendor methods) and an optional
// bill / receipt.

export const today = () => new Date().toLocaleDateString('en-CA');
export const methodName = (id) => VENDOR_METHODS.find((m) => m.id === id)?.label || (id ? id : '');
export const WEEKDAYS = ['Monday', 'Tuesday', 'Wednesday', 'Thursday', 'Friday', 'Saturday', 'Sunday']; // 1..7

export function KindChip({ kind }) {
  return (
    <span className={`inline-flex items-center px-2 py-0.5 rounded-sm text-[11px] font-medium ${kind === 'fixed' ? 'bg-indigo-50 text-indigo-700' : 'bg-teal-50 text-teal-700'}`}>
      {kind === 'fixed' ? 'Fixed' : 'Variable'}
    </span>
  );
}

const STATUS = {
  due: 'bg-amber-100 text-amber-800',
  paid: 'bg-green-100 text-green-800',
  cancelled: 'bg-gray-100 text-gray-500 line-through',
};
// A due expense past its due date reads "overdue".
export function ExpenseStatus({ status, overdue = false }) {
  const cls = overdue ? 'bg-red-100 text-red-700' : STATUS[status] || '';
  return <span className={`inline-flex items-center px-2 py-0.5 rounded-sm text-xs font-medium capitalize ${cls}`} data-testid="expense-status">{overdue ? 'overdue' : status}</span>;
}

// The expense categories (for forms and filters).
export function useExpenseCategories() {
  const [cats, setCats] = useState([]);
  useEffect(() => {
    api.get('/expense-categories').then((r) => setCats(r.data)).catch(() => setCats([]));
  }, []);
  return cats;
}

// The reference box's label follows the method (e.g. "Check Number").
const refOf = (method) => VENDOR_METHODS.find((m) => m.id === method) || { ref: 'Reference #', ph: '' };

// A photo or PDF of the bill, sent after the expense is saved.
export async function uploadReceipt(expenseId, file) {
  const r = await fetch(`/api/expenses/${expenseId}/attachment`, {
    method: 'PUT',
    credentials: 'same-origin',
    headers: { 'X-Requested-With': 'XMLHttpRequest', 'Content-Type': file.type || 'application/octet-stream', 'X-File-Name': file.name.replace(/[^\w.\- ]/g, '_') },
    body: file,
  });
  const json = await r.json().catch(() => ({}));
  if (!r.ok || json.success === false) throw new Error(json.message || 'The receipt was not saved');
  return json;
}

const EMPTY = {
  categoryId: '', title: '', payee: '', amount: '', expenseDate: '', status: 'paid', dueDate: '', paidDate: '', payMethod: 'cash', reference: '', notes: '', staffId: '',
  locationId: '',
};

// Add or edit an expense. `expense`: null (closed), {} (new) or the expense to edit. `onSaved(expense)`.
export function ExpenseFormModal({ expense, onClose, onSaved }) {
  const { can } = useAuth();
  const cats = useExpenseCategories();
  const locations = useLocationOptions();
  const [f, setF] = useState(EMPTY);
  const [file, setFile] = useState(null);
  const [staff, setStaff] = useState([]);
  const [errors, setErrors] = useState({});
  const [saving, setSaving] = useState(false);
  const editing = Boolean(expense?.id);
  useEffect(() => {
    if (!expense) return;
    setErrors({});
    setFile(null);
    setF(editing
      ? {
        categoryId: expense.categoryId, title: expense.title, payee: expense.payee, amount: String(expense.amount), expenseDate: expense.expenseDate,
        status: expense.status === 'paid' ? 'paid' : 'due', dueDate: expense.dueDate || '', paidDate: expense.paidDate || '', payMethod: expense.payMethod || 'cash',
        reference: expense.reference, notes: expense.notes, staffId: expense.staffId || '', locationId: expense.locationId || '',
      }
      : { ...EMPTY, expenseDate: today(), paidDate: today() });
  }, [expense, editing]);
  useEffect(() => {
    if (expense && can('staff')) api.get('/staff', { limit: 100, status: 'active' }).then((r) => setStaff(r.data.staff)).catch(() => setStaff([]));
  }, [expense, can]);
  if (!expense) return null;
  const cat = cats.find((c) => c.id === f.categoryId);
  const set = (k) => (e) => setF((x) => ({ ...x, [k]: e.target.value }));
  const setDay = (k) => (v) => setF((x) => ({ ...x, [k]: v }));
  const shown = cats.filter((c) => (c.status || c.id === f.categoryId) && (!c.isSalary || can('staff')));
  const ref = refOf(f.payMethod);

  const save = async (e) => {
    e.preventDefault();
    if (f.status === 'paid' && f.payMethod === BANK_ACCOUNT) return toast.error(BANK_TYPE_ERROR);
    setSaving(true);
    setErrors({});
    try {
      // a not-paid expense with no due date typed is due on its own date
      const body = { ...f, dueDate: f.status === 'due' ? f.dueDate || f.expenseDate : '', payMethod: f.status === 'paid' ? f.payMethod : f.payMethod === BANK_ACCOUNT ? '' : f.payMethod, staffId: cat?.isSalary ? f.staffId || null : null };
      const r = editing ? await api.put(`/expenses/${expense.id}`, body) : await api.post('/expenses', body);
      if (file) {
        try {
          await uploadReceipt(r.data.id, file);
        } catch (err) {
          toast.error(`${r.message}, but the receipt was not saved: ${err.message}`);
          onSaved(r.data);
          return onClose();
        }
      }
      toast.success(r.message);
      onSaved(r.data);
      onClose();
    } catch (err) {
      setErrors(err.errors || {});
      toast.error(err.message);
    } finally {
      setSaving(false);
    }
  };

  return (
    <Modal isOpen onClose={onClose} title={editing ? `Edit ${expense.expenseNumber}` : 'Add Expense'} size="2xl">
      <form onSubmit={save} className="space-y-4" data-testid="expense-form">
        <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
          <Field label="Category" required htmlFor="ex-cat" error={errors.categoryId}>
            <select id="ex-cat" required value={f.categoryId} onChange={set('categoryId')} className={`${inputCls} bg-white`}>
              <option value="">Choose…</option>
              {['fixed', 'variable'].map((k) => (
                <optgroup key={k} label={k === 'fixed' ? 'Fixed' : 'Variable'}>
                  {shown.filter((c) => c.kind === k).map((c) => <option key={c.id} value={c.id}>{c.name}</option>)}
                </optgroup>
              ))}
            </select>
          </Field>
          <Field label="Amount" required htmlFor="ex-amount" error={errors.amount}>
            <input id="ex-amount" type="number" required min="0.01" step="0.01" value={f.amount} onChange={set('amount')} className={inputCls} />
          </Field>
          <Field label="What for" required htmlFor="ex-title" error={errors.title}>
            <input id="ex-title" required maxLength={200} value={f.title} onChange={set('title')} className={inputCls} placeholder="e.g. Packing boxes" />
          </Field>
          <Field label="Paid to" htmlFor="ex-payee" error={errors.payee}>
            <input id="ex-payee" maxLength={200} value={f.payee} onChange={set('payee')} className={inputCls} placeholder="Shop, landlord, person…" />
          </Field>
          {cat?.isSalary && (
            <Field label="Staff member" htmlFor="ex-staff" error={errors.staffId}>
              <select id="ex-staff" value={f.staffId} onChange={set('staffId')} disabled={Boolean(expense.staffId)} className={`${inputCls} bg-white`}>
                <option value="">—</option>
                {staff.map((s) => <option key={s.id} value={s.id}>{s.name}</option>)}
                {expense.staffId && !staff.some((s) => s.id === expense.staffId) && <option value={expense.staffId}>{expense.staffName}</option>}
              </select>
            </Field>
          )}
          <Field label="Date" required htmlFor="ex-date" error={errors.expenseDate}>
            <DateInput id="ex-date" required value={f.expenseDate} onChange={setDay('expenseDate')} className={inputCls} />
          </Field>
          {(locations.length > 1 || expense.locationId) && (
            <Field label="Location" htmlFor="ex-location" error={errors.locationId}>
              <LocationSelect
                id="ex-location"
                value={f.locationId}
                onChange={setDay('locationId')}
                locations={locations}
                current={{ id: expense.locationId, name: expense.locationName }}
                blank="Whole business"
              />
            </Field>
          )}
        </div>
        <div className="flex flex-wrap items-center gap-4" role="radiogroup" aria-label="Expense status">
          {[['paid', 'Paid'], ['due', 'Not paid']].map(([v, l]) => (
            <label key={v} className="flex items-center gap-2 text-sm text-gray-700 cursor-pointer">
              <input type="radio" name="ex-status" checked={f.status === v} onChange={() => setF((x) => ({ ...x, status: v }))} className="h-4 w-4 accent-purple-600" />
              {l}
            </label>
          ))}
        </div>
        {f.status === 'due' && (
          <div className="rounded-lg border border-amber-200 bg-amber-50/50 p-3 sm:w-1/2">
            <Field label="Due date" htmlFor="ex-due" error={errors.dueDate}>
              <DateInput id="ex-due" value={f.dueDate || f.expenseDate} onChange={setDay('dueDate')} className={inputCls} />
            </Field>
            <p className="mt-1 text-[11px] text-gray-500">It stays under Pending until it is paid, and shows as overdue after this day.</p>
          </div>
        )}
        {f.status === 'paid' && (
          <div className="space-y-3 rounded-lg border border-gray-200 p-3">
            <MethodButtons methods={VENDOR_METHODS} value={f.payMethod} onChange={(m) => setF((x) => ({ ...x, payMethod: m }))} />
            {errors.payMethod && <p className="text-xs text-red-600">{errors.payMethod}</p>}
            <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
              <Field label="Paid on" htmlFor="ex-paid" error={errors.paidDate}>
                <DateInput id="ex-paid" value={f.paidDate} onChange={setDay('paidDate')} className={inputCls} />
              </Field>
              <Field label={ref.ref || 'Reference #'} htmlFor="ex-ref" error={errors.reference}>
                <input id="ex-ref" maxLength={100} value={f.reference} onChange={set('reference')} className={inputCls} placeholder={ref.ph || ''} />
              </Field>
            </div>
          </div>
        )}
        <Field label="Notes" htmlFor="ex-notes" error={errors.notes}>
          <textarea id="ex-notes" rows={2} maxLength={2000} value={f.notes} onChange={set('notes')} className={inputCls} />
        </Field>
        <Field label={expense.attachment ? `Receipt (replace ${expense.attachment.name})` : 'Receipt (photo or PDF, optional)'} htmlFor="ex-file">
          <input id="ex-file" type="file" accept="image/jpeg,image/png,image/webp,application/pdf" onChange={(e) => setFile(e.target.files?.[0] || null)} className="text-sm" />
        </Field>
        <div className="flex justify-end gap-2">
          <CancelButton onClick={onClose} />
          <SubmitButton isLoading={saving} mode={editing ? 'edit' : 'create'} />
        </div>
      </form>
    </Modal>
  );
}

// Pay one due expense, or many at once (`expenses`: the due ones picked). `onPaid()` after.
export function PayExpensesModal({ expenses, onClose, onPaid }) {
  const money = useMoney();
  const [paidDate, setPaidDate] = useState(today());
  const [method, setMethod] = useState('cash');
  const [reference, setReference] = useState('');
  const [busy, setBusy] = useState(false);
  useEffect(() => {
    if (!expenses?.length) return;
    setPaidDate(today());
    setReference('');
    setMethod(expenses.length === 1 && expenses[0].payMethod && expenses[0].payMethod !== '' ? expenses[0].payMethod : 'cash');
  }, [expenses]);
  if (!expenses?.length) return null;
  const total = expenses.reduce((a, e) => a + Number(e.amount), 0);
  const ref = refOf(method);
  const pay = async (e) => {
    e.preventDefault();
    if (method === BANK_ACCOUNT) return toast.error(BANK_TYPE_ERROR);
    setBusy(true);
    try {
      const body = { paidDate, method, reference };
      const r = expenses.length === 1
        ? await api.post(`/expenses/${expenses[0].id}/pay`, body)
        : await api.post('/expenses/pay-bulk', { ...body, ids: expenses.map((x) => x.id) });
      toast.success(r.message);
      onPaid();
      onClose();
    } catch (err) {
      toast.error(err.message);
    } finally {
      setBusy(false);
    }
  };
  return (
    <Modal isOpen onClose={onClose} title={expenses.length === 1 ? `Pay ${expenses[0].expenseNumber}` : `Pay ${expenses.length} expenses`} size="md">
      <form onSubmit={pay} className="space-y-4" data-testid="pay-expenses">
        <p className="text-sm text-gray-700">
          {expenses.length === 1 ? expenses[0].title : `${expenses.length} due expenses`} · <b>{money(total)}</b>
        </p>
        <MethodButtons methods={VENDOR_METHODS} value={method} onChange={setMethod} />
        <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
          <Field label="Paid on" required htmlFor="pay-date">
            <DateInput id="pay-date" required value={paidDate} onChange={setPaidDate} className={inputCls} />
          </Field>
          <Field label={ref.ref || 'Reference #'} htmlFor="pay-ref">
            <input id="pay-ref" maxLength={100} value={reference} onChange={(e) => setReference(e.target.value)} className={inputCls} placeholder={ref.ph || ''} />
          </Field>
        </div>
        <div className="flex justify-end gap-2">
          <CancelButton onClick={onClose} />
          <SubmitButton isLoading={busy} mode="edit">{busy ? 'Paying...' : `Pay ${money(total)}`}</SubmitButton>
        </div>
      </form>
    </Modal>
  );
}
