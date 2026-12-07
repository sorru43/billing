import { useEffect, useState } from 'react';
import { toast } from 'react-toastify';
import { Ban, Banknote, FileImage, Pencil, Trash2, Wallet } from 'lucide-react';
import { api } from '../api.js';
import { useAuth, useMoney, formatDate } from '../auth.jsx';
import { DateInput, ListToolbar, PageHeader, Pagination, Row, Table, TableState } from '../components/ui.jsx';
import { useList } from '../components/useList.js';
import { useLocationOptions } from '../components/Locations.jsx';
import { MethodOptions, VENDOR_METHODS } from '../components/PaymentMethods.jsx';
import { ExpenseFormModal, ExpenseStatus, KindChip, PayExpensesModal, methodName, useExpenseCategories } from '../components/Expenses.jsx';

// Expenses (Module 2): this week / month at a glance, what is not paid yet (the Pending tab, with its due
// dates and what is overdue), and every expense with how it was paid.
// Salary entries show only for roles with Staff view (the server leaves them out for the others).
function Card({ label, value, sub, tone = 'text-gray-950' }) {
  return (
    <div className="bg-white rounded-lg border border-gray-200 p-3">
      <p className="text-xs text-gray-500">{label}</p>
      <p className={`text-lg font-bold ${tone}`}>{value}</p>
      {sub && <p className="text-[11px] text-gray-400">{sub}</p>}
    </div>
  );
}

const selectCls = 'border border-gray-300 rounded-md px-2 py-1.5 text-sm bg-white';

export default function Expenses() {
  const { can } = useAuth();
  const money = useMoney();
  const cats = useExpenseCategories();
  const locations = useLocationOptions();
  const list = useList('/expenses', 'expenses', ['status', 'overdue', 'from', 'to', 'category', 'kind', 'method', 'staff', 'location']);
  const [editing, setEditing] = useState(null); // {} new, or the expense
  const [paying, setPaying] = useState(null); // [expenses]
  const [picked, setPicked] = useState(new Set());
  const [staff, setStaff] = useState([]);
  useEffect(() => {
    if (can('staff')) api.get('/staff', { limit: 100 }).then((r) => setStaff(r.data.staff)).catch(() => setStaff([]));
  }, [can]);
  useEffect(() => setPicked(new Set()), [list.rows]);
  const { cards, totals } = list.meta;
  const tabs = [['', 'All'], ['due', 'Pending'], ['paid', 'Paid'], ['cancelled', 'Cancelled']];
  const overdueOnly = list.filter('overdue') === '1';
  const dueRows = list.rows.filter((e) => e.status === 'due');
  const toggle = (id) => setPicked((s) => { const n = new Set(s); if (n.has(id)) n.delete(id); else n.add(id); return n; });

  const remove = async (e) => {
    const auto = e.periodStart && (e.staffId || e.recurringId);
    if (!window.confirm(auto ? `Cancel ${e.expenseNumber}? It stays in the list as cancelled.` : `Delete ${e.expenseNumber}? This can't be undone.`)) return;
    try {
      const r = await api.del(`/expenses/${e.id}`);
      toast.success(r.message);
      list.reload();
    } catch (err) {
      toast.error(err.message);
    }
  };

  const actions = (e) => [
    can('expenses', 'edit') && e.status === 'due' && { label: 'Pay', icon: <Banknote size={14} />, onClick: () => setPaying([e]) },
    can('expenses', 'edit') && e.status !== 'cancelled' && { label: 'Edit', icon: <Pencil size={14} />, onClick: () => setEditing(e) },
    e.attachment && { label: 'Receipt', icon: <FileImage size={14} />, onClick: () => window.open(`/api/expenses/${e.id}/attachment`, '_blank', 'noopener') },
    can('expenses', 'delete') && e.status !== 'cancelled' && (e.periodStart && (e.staffId || e.recurringId)
      ? { label: 'Cancel entry', icon: <Ban size={14} className="text-red-500" />, onClick: () => remove(e) }
      : { label: 'Delete', icon: <Trash2 size={14} className="text-red-500" />, onClick: () => remove(e) }),
  ].filter(Boolean);

  const headers = ['#', '', 'Expense', 'Date', 'For', 'Category', 'Method', 'Amount', 'Status', 'Actions'];
  return (
    <div className="space-y-4">
      <PageHeader title="Expenses" actionLabel={can('expenses', 'create') && 'Add Expense'} onAction={() => setEditing({})}>
        {can('expenses', 'edit') && picked.size > 0 && (
          <button
            type="button"
            onClick={() => setPaying(list.rows.filter((e) => picked.has(e.id)))}
            className="bg-emerald-600 hover:bg-emerald-700 text-white px-2 py-1 rounded-md shadow cursor-pointer flex items-center gap-1 text-sm"
          >
            <Wallet size={14} /> Pay selected ({picked.size})
          </button>
        )}
      </PageHeader>
      {cards && (
        <div className="grid grid-cols-2 lg:grid-cols-6 gap-3" data-testid="expense-cards">
          <Card label="This week" value={money(cards.thisWeek)} sub={`${formatDate(cards.week.start)} – ${formatDate(cards.week.end)}`} />
          <Card label="This month" value={money(cards.thisMonth)} />
          <Card label="Fixed (shown)" value={money(totals?.fixed || 0)} tone="text-indigo-700" />
          <Card label="Variable (shown)" value={money(totals?.variable || 0)} tone="text-teal-700" />
          <Card label="Due now" value={money(cards.dueNow)} sub={`${cards.dueCount} due today or earlier`} tone={cards.dueNow > 0 ? 'text-amber-700' : 'text-gray-950'} />
          <Card label="Overdue" value={money(cards.overdue)} sub={`${cards.overdueCount} past the due date`} tone={cards.overdue > 0 ? 'text-red-700' : 'text-gray-950'} />
        </div>
      )}
      <ListToolbar search={list.search} onSearch={list.setSearch} placeholder="Search number, what for, paid to, reference..." limit={list.limit} onLimit={list.setLimit}>
        <div className="flex flex-wrap items-center gap-2">
          <div className="inline-flex rounded-md border border-gray-300 overflow-hidden" role="tablist" aria-label="Expense status">
            {tabs.map(([v, l]) => (
              <button key={v} type="button" role="tab" aria-selected={list.filter('status') === v} onClick={() => list.setFilter('status', v)}
                data-testid={`expense-tab-${v || 'all'}`}
                className={`px-3 py-2 text-sm font-semibold cursor-pointer ${list.filter('status') === v ? 'bg-purple-600 text-white' : 'bg-white text-gray-700 hover:bg-gray-100'}`}>
                {l}
              </button>
            ))}
          </div>
          {(list.filter('status') === 'due' || overdueOnly) && (
            <label className="flex items-center gap-1.5 text-sm text-gray-700 whitespace-nowrap cursor-pointer">
              <input type="checkbox" checked={overdueOnly} onChange={(e) => list.setFilter('overdue', e.target.checked ? '1' : '')} className="h-4 w-4 accent-purple-600" />
              Overdue only
            </label>
          )}
          <DateInput aria-label="From date" value={list.filter('from')} onChange={(v) => list.setFilter('from', v)} className={selectCls} />
          <DateInput aria-label="To date" value={list.filter('to')} onChange={(v) => list.setFilter('to', v)} className={selectCls} />
          <select aria-label="Category" value={list.filter('category')} onChange={(e) => list.setFilter('category', e.target.value)} className={selectCls}>
            <option value="">All categories</option>
            {cats.map((c) => <option key={c.id} value={c.id}>{c.name}</option>)}
          </select>
          <select aria-label="Fixed or variable" value={list.filter('kind')} onChange={(e) => list.setFilter('kind', e.target.value)} className={selectCls}>
            <option value="">Fixed & variable</option>
            <option value="fixed">Fixed</option>
            <option value="variable">Variable</option>
          </select>
          <select aria-label="Method" value={list.filter('method')} onChange={(e) => list.setFilter('method', e.target.value)} className={selectCls}>
            <option value="">All methods</option>
            <MethodOptions methods={VENDOR_METHODS} />
          </select>
          {can('staff') && (
            <select aria-label="Staff" value={list.filter('staff')} onChange={(e) => list.setFilter('staff', e.target.value)} className={selectCls}>
              <option value="">All staff</option>
              {staff.map((s) => <option key={s.id} value={s.id}>{s.name}</option>)}
            </select>
          )}
          {locations.length > 1 && (
            <select aria-label="Location" value={list.filter('location')} onChange={(e) => list.setFilter('location', e.target.value)} className={selectCls}>
              <option value="">All locations</option>
              <option value="none">Whole business</option>
              {locations.map((l) => <option key={l.id} value={l.id}>{l.name}</option>)}
            </select>
          )}
        </div>
      </ListToolbar>
      {can('expenses', 'edit') && dueRows.length > 0 && (
        <label className="flex items-center gap-2 text-xs text-gray-600">
          <input
            type="checkbox"
            checked={dueRows.every((e) => picked.has(e.id))}
            onChange={(ev) => setPicked(ev.target.checked ? new Set(dueRows.map((e) => e.id)) : new Set())}
            className="h-4 w-4 accent-purple-600"
          />
          Pick all due on this page ({dueRows.length})
        </label>
      )}
      <Table headers={headers}>
        {!list.loading &&
          list.rows.map((e, i) => (
            <Row
              key={e.id}
              index={(list.pagination.page - 1) * list.pagination.limit + i + 1}
              row={e}
              columns={[
                e.status === 'due' && can('expenses', 'edit')
                  ? <input type="checkbox" aria-label={`Pick ${e.expenseNumber}`} checked={picked.has(e.id)} onChange={() => toggle(e.id)} className="h-4 w-4 accent-purple-600" />
                  : '',
                <span className="font-semibold text-gray-700 whitespace-nowrap">{e.expenseNumber}</span>,
                <span className="whitespace-nowrap">{formatDate(e.expenseDate)}</span>,
                <span className="block max-w-xs">
                  <span className="block text-gray-950">{e.title}</span>
                  {(e.staffName || e.payee) && <span className="block text-xs text-gray-500">{e.staffName || e.payee}</span>}
                  {e.locationName && <span className="block text-[11px] text-gray-400" data-testid="expense-location">{e.locationName}</span>}
                </span>,
                <span className="flex flex-col items-start gap-1">
                  <span>{e.categoryName}</span>
                  <KindChip kind={e.kind} />
                </span>,
                <span className="whitespace-nowrap">
                  {e.status === 'paid' ? methodName(e.payMethod) : <span className="text-gray-400">{e.payMethod ? `${methodName(e.payMethod)} (planned)` : '—'}</span>}
                  {e.reference && <span className="block text-xs text-gray-500">#{e.reference}</span>}
                </span>,
                <span className="font-semibold text-gray-950 whitespace-nowrap">{money(e.amount)}</span>,
                <span className="flex flex-col items-start gap-1">
                  <ExpenseStatus status={e.status} overdue={e.overdue} />
                  {e.status === 'due' && e.dueDate && <span className={`text-[11px] whitespace-nowrap ${e.overdue ? 'font-semibold text-red-700' : 'text-gray-500'}`} data-testid="expense-due-date">due {formatDate(e.dueDate)}</span>}
                  {e.status === 'paid' && e.paidDate && <span className="text-[11px] text-gray-400">{formatDate(e.paidDate)}</span>}
                  {e.attachment && (
                    <a href={`/api/expenses/${e.id}/attachment`} target="_blank" rel="noopener" className="text-[11px] text-purple-700 underline" data-testid="receipt-link">
                      Receipt
                    </a>
                  )}
                </span>,
              ]}
              actions={actions(e)}
            />
          ))}
        <TableState loading={list.loading} empty={!list.rows.length} colSpan={headers.length} emptyText="No expenses found" />
      </Table>
      <Pagination pagination={list.pagination} onPage={list.setPage} />
      <ExpenseFormModal expense={editing} onClose={() => setEditing(null)} onSaved={list.reload} />
      <PayExpensesModal expenses={paying} onClose={() => setPaying(null)} onPaid={list.reload} />
    </div>
  );
}
