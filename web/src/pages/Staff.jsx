import { useCallback, useEffect, useState } from 'react';
import { Link, useNavigate, useParams } from 'react-router';
import { toast } from 'react-toastify';
import { ArrowLeft, Banknote, Eye, Pencil, Trash2 } from 'lucide-react';
import { api } from '../api.js';
import { useAuth, useMoney, formatDate } from '../auth.jsx';
import { CancelButton, DateInput, Field, ListToolbar, Loader, Modal, PageHeader, Pagination, Row, SubmitButton, Table, TableState, inputCls } from '../components/ui.jsx';
import { useList } from '../components/useList.js';
import { LocationSelect, useLocationOptions } from '../components/Locations.jsx';
import { VENDOR_METHODS } from '../components/PaymentMethods.jsx';
import { ExpenseStatus, PayExpensesModal, methodName, today } from '../components/Expenses.jsx';

// Staff (Module 2): payroll people with a weekly salary (not logins). Each active one gets a due salary
// entry every week in Expenses; nothing about attendance.
const EMPTY = { name: '', phone: '', email: '', jobTitle: '', locationId: '', weeklySalary: '', payMethod: 'cash', startDate: '', endDate: '', notes: '', status: true };

function StaffFormModal({ person, onClose, onSaved }) {
  const locations = useLocationOptions();
  const [f, setF] = useState(EMPTY);
  const [errors, setErrors] = useState({});
  const [saving, setSaving] = useState(false);
  const editing = Boolean(person?.id);
  useEffect(() => {
    if (!person) return;
    setErrors({});
    setF(editing ? { ...EMPTY, ...person, weeklySalary: String(person.weeklySalary), endDate: person.endDate || '', locationId: person.locationId || '' } : { ...EMPTY, startDate: today() });
  }, [person, editing]);
  if (!person) return null;
  const set = (k) => (e) => setF((x) => ({ ...x, [k]: e.target.value }));
  const setDay = (k) => (v) => setF((x) => ({ ...x, [k]: v }));
  const save = async (e) => {
    e.preventDefault();
    setSaving(true);
    setErrors({});
    try {
      const body = {
        name: f.name, phone: f.phone, email: f.email, jobTitle: f.jobTitle, weeklySalary: f.weeklySalary, payMethod: f.payMethod,
        startDate: f.startDate, endDate: f.endDate || null, notes: f.notes, status: f.status, locationId: f.locationId || null,
      };
      const r = editing ? await api.put(`/staff/${person.id}`, body) : await api.post('/staff', body);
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
    <Modal isOpen onClose={onClose} title={editing ? `Edit ${person.name}` : 'Add Staff Member'} size="2xl">
      <form onSubmit={save} className="space-y-4" data-testid="staff-form">
        <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
          <Field label="Name" required htmlFor="st-name" error={errors.name}>
            <input id="st-name" required maxLength={200} value={f.name} onChange={set('name')} className={inputCls} />
          </Field>
          <Field label="Job title" htmlFor="st-job" error={errors.jobTitle}>
            <input id="st-job" maxLength={100} value={f.jobTitle} onChange={set('jobTitle')} className={inputCls} placeholder="e.g. Driver" />
          </Field>
          {(locations.length > 1 || person.locationId) && (
            <Field label="Works at" htmlFor="st-location" error={errors.locationId}>
              <LocationSelect
                id="st-location"
                value={f.locationId}
                onChange={(v) => setF((x) => ({ ...x, locationId: v }))}
                locations={locations}
                current={{ id: person.locationId, name: person.locationName }}
                blank="Whole business"
              />
            </Field>
          )}
          <Field label="Weekly salary" required htmlFor="st-salary" error={errors.weeklySalary}>
            <input id="st-salary" type="number" required min="0" step="0.01" value={f.weeklySalary} onChange={set('weeklySalary')} className={inputCls} />
          </Field>
          <Field label="Usually paid by" htmlFor="st-method" error={errors.payMethod}>
            <select id="st-method" value={f.payMethod} onChange={set('payMethod')} className={`${inputCls} bg-white`}>
              {VENDOR_METHODS.map((m) => <option key={m.id} value={m.id}>{m.label}</option>)}
            </select>
          </Field>
          <Field label="Phone" htmlFor="st-phone" error={errors.phone}>
            <input id="st-phone" maxLength={30} value={f.phone} onChange={set('phone')} className={inputCls} />
          </Field>
          <Field label="Email" htmlFor="st-email" error={errors.email}>
            <input id="st-email" type="email" maxLength={200} value={f.email} onChange={set('email')} className={inputCls} />
          </Field>
          <Field label="Start date" htmlFor="st-start" error={errors.startDate}>
            <DateInput id="st-start" value={f.startDate} onChange={setDay('startDate')} className={inputCls} />
          </Field>
          <Field label="End date (left the company)" htmlFor="st-end" error={errors.endDate}>
            <DateInput id="st-end" min={f.startDate || undefined} value={f.endDate} onChange={setDay('endDate')} className={inputCls} />
          </Field>
        </div>
        <Field label="Notes" htmlFor="st-notes" error={errors.notes}>
          <textarea id="st-notes" rows={2} maxLength={2000} value={f.notes} onChange={set('notes')} className={inputCls} />
        </Field>
        <label className="flex items-center gap-2 text-sm text-gray-700">
          <input type="checkbox" checked={f.status} onChange={(e) => setF((x) => ({ ...x, status: e.target.checked }))} className="h-4 w-4 accent-purple-600" />
          Active (gets a salary entry every week)
        </label>
        <p className="text-xs text-gray-500">A changed salary counts from the next week. A week already made can be edited in Expenses before it is paid.</p>
        <div className="flex justify-end gap-2">
          <CancelButton onClick={onClose} />
          <SubmitButton isLoading={saving} mode={editing ? 'edit' : 'create'} />
        </div>
      </form>
    </Modal>
  );
}

export default function Staff() {
  const navigate = useNavigate();
  const { can } = useAuth();
  const money = useMoney();
  const list = useList('/staff', 'staff', ['status']);
  const [editing, setEditing] = useState(null);
  const remove = async (s) => {
    if (!window.confirm(`Delete ${s.name}?`)) return;
    try {
      const r = await api.del(`/staff/${s.id}`);
      toast.success(r.message);
      list.reload();
    } catch (e) {
      toast.error(e.message);
    }
  };
  const actions = (s) => [
    { label: 'View', icon: <Eye size={14} />, onClick: () => navigate(`/admin/expenses/staff/${s.id}`) },
    can('staff', 'edit') && { label: 'Edit', icon: <Pencil size={14} />, onClick: () => setEditing(s) },
    can('staff', 'delete') && { label: 'Delete', icon: <Trash2 size={14} className="text-red-500" />, onClick: () => remove(s) },
  ].filter(Boolean);
  const headers = ['#', 'Name', 'Weekly salary', 'Paid by', 'Dates', 'Paid so far', 'Due', 'Status', 'Actions'];
  return (
    <div className="space-y-4">
      <PageHeader title="Staff & Salaries" actionLabel={can('staff', 'create') && 'Add Staff'} onAction={() => setEditing({})} />
      <ListToolbar search={list.search} onSearch={list.setSearch} placeholder="Search name, job, phone..." limit={list.limit} onLimit={list.setLimit}>
        <select aria-label="Active or not" value={list.filter('status')} onChange={(e) => list.setFilter('status', e.target.value)} className="border border-gray-300 rounded-md px-2 py-1.5 text-sm bg-white">
          <option value="">Everyone</option>
          <option value="active">Active</option>
          <option value="inactive">Not active</option>
        </select>
      </ListToolbar>
      <Table headers={headers}>
        {!list.loading &&
          list.rows.map((s, i) => (
            <Row
              key={s.id}
              index={(list.pagination.page - 1) * list.pagination.limit + i + 1}
              row={s}
              columns={[
                <Link to={`/admin/expenses/staff/${s.id}`} className="block">
                  <span className="block text-purple-700 font-semibold">{s.name}</span>
                  {(s.jobTitle || s.locationName) && <span className="block text-xs text-gray-500">{[s.jobTitle, s.locationName].filter(Boolean).join(' · ')}</span>}
                </Link>,
                <span className="text-gray-950">{money(s.weeklySalary)}</span>,
                methodName(s.payMethod),
                <span className="text-xs whitespace-nowrap">{formatDate(s.startDate)}{s.endDate ? ` → ${formatDate(s.endDate)}` : ''}</span>,
                money(s.paidTotal || 0),
                <span className={s.dueTotal > 0 ? 'text-amber-700' : ''}>{money(s.dueTotal || 0)}</span>,
                <span className={`text-xs ${s.status ? 'text-emerald-700' : 'text-gray-400'}`}>{s.status ? 'Active' : 'Not active'}</span>,
              ]}
              actions={actions(s)}
            />
          ))}
        <TableState loading={list.loading} empty={!list.rows.length} colSpan={headers.length} emptyText="No staff yet" />
      </Table>
      <Pagination pagination={list.pagination} onPage={list.setPage} />
      <StaffFormModal person={editing} onClose={() => setEditing(null)} onSaved={list.reload} />
    </div>
  );
}

// One staff member: their details, salary entries (due and paid) and totals.
export function StaffView() {
  const { id } = useParams();
  const navigate = useNavigate();
  const { can } = useAuth();
  const money = useMoney();
  const [s, setS] = useState(null);
  const [error, setError] = useState('');
  const [editing, setEditing] = useState(null);
  const [paying, setPaying] = useState(null);
  const load = useCallback(() => {
    api.get(`/staff/${id}`).then((r) => setS(r.data)).catch((e) => setError(e.message));
  }, [id]);
  useEffect(load, [load]);
  if (error) return <p className="p-6 text-center text-red-600 font-semibold">{error}</p>;
  if (!s) return <Loader className="h-64" />;
  const due = s.entries.filter((e) => e.status === 'due');
  return (
    <div className="space-y-4 max-w-5xl mx-auto">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <button type="button" onClick={() => navigate('/admin/expenses/staff')} className="flex items-center gap-1 px-3 py-2 text-sm text-gray-600 hover:bg-gray-100 rounded-md cursor-pointer">
          <ArrowLeft size={16} /> Staff
        </button>
        <div className="flex gap-2">
          {can('expenses', 'edit') && due.length > 0 && (
            <button type="button" onClick={() => setPaying(due)} className="flex items-center gap-1 px-3 py-2 text-sm font-medium rounded-md bg-emerald-600 text-white hover:bg-emerald-700 cursor-pointer">
              <Banknote size={16} /> Pay all due ({due.length})
            </button>
          )}
          {can('staff', 'edit') && (
            <button type="button" onClick={() => setEditing(s)} className="flex items-center gap-1 px-3 py-2 text-sm font-medium rounded-md border border-gray-300 text-gray-700 hover:bg-gray-50 cursor-pointer">
              <Pencil size={16} /> Edit
            </button>
          )}
        </div>
      </div>
      <div className="bg-white border border-gray-200 rounded-lg p-4 grid grid-cols-1 md:grid-cols-4 gap-3 text-sm" data-testid="staff-summary">
        <div className="md:col-span-2">
          <h1 className="text-xl font-bold text-gray-950">{s.name}</h1>
          <p className="text-gray-500">{[s.jobTitle, s.locationName, s.phone, s.email].filter(Boolean).join(' · ')}</p>
          <p className="text-xs text-gray-500 mt-1">
            {formatDate(s.startDate)}{s.endDate ? ` → ${formatDate(s.endDate)}` : ' → now'} · {s.status ? 'Active' : 'Not active'} · paid by {methodName(s.payMethod)}
          </p>
        </div>
        <div>
          <p className="text-xs text-gray-500">Weekly salary</p>
          <p className="text-lg font-bold text-gray-950">{money(s.weeklySalary)}</p>
        </div>
        <div>
          <p className="text-xs text-gray-500">Paid so far · Due</p>
          <p className="text-lg font-bold text-gray-950">{money(s.paidTotal)} · <span className={s.dueTotal > 0 ? 'text-amber-700' : ''}>{money(s.dueTotal)}</span></p>
        </div>
      </div>
      <div className="bg-white border border-gray-200 rounded-lg overflow-x-auto">
        <table className="w-full text-sm" data-testid="salary-entries">
          <thead>
            <tr className="bg-gray-50 text-left text-gray-600">
              <th className="px-3 py-2">Week</th>
              <th className="px-3 py-2">Expense</th>
              <th className="px-3 py-2 text-right">Amount</th>
              <th className="px-3 py-2">Status</th>
              <th className="px-3 py-2">Paid</th>
              <th className="px-3 py-2" />
            </tr>
          </thead>
          <tbody>
            {s.entries.map((e) => (
              <tr key={e.id} className="border-t border-gray-100">
                <td className="px-3 py-2 whitespace-nowrap">{e.periodStart ? `${formatDate(e.periodStart)} – ${formatDate(e.periodEnd)}` : formatDate(e.expenseDate)}</td>
                <td className="px-3 py-2 text-gray-600">{e.expenseNumber}</td>
                <td className="px-3 py-2 text-right font-semibold text-gray-950">{money(e.amount)}</td>
                <td className="px-3 py-2"><ExpenseStatus status={e.status} /></td>
                <td className="px-3 py-2 text-xs text-gray-600">{e.status === 'paid' ? `${formatDate(e.paidDate)} · ${methodName(e.payMethod)}${e.reference ? ` #${e.reference}` : ''}` : ''}</td>
                <td className="px-3 py-2">
                  {e.status === 'due' && can('expenses', 'edit') && (
                    <button type="button" onClick={() => setPaying([e])} className="text-xs font-semibold text-emerald-700 hover:underline cursor-pointer">Pay</button>
                  )}
                </td>
              </tr>
            ))}
            {!s.entries.length && (
              <tr><td colSpan={6} className="px-3 py-4 text-center text-gray-500">No salary entries yet</td></tr>
            )}
          </tbody>
        </table>
      </div>
      <StaffFormModal person={editing} onClose={() => setEditing(null)} onSaved={load} />
      <PayExpensesModal expenses={paying} onClose={() => setPaying(null)} onPaid={load} />
    </div>
  );
}
