import { useEffect, useState } from 'react';
import { Link } from 'react-router';
import { CircleCheckBig, Clock } from 'lucide-react';
import { useMoney, formatDate } from '../auth.jsx';
import { useI18n } from '../i18n.jsx';
import { DateInput, ListToolbar, PageHeader, Pagination, TableState } from '../components/ui.jsx';
import { useList } from '../components/useList.js';
import { MethodOptions, methodLabel } from '../components/PaymentMethods.jsx';
import { usePaymentActions } from '../components/PaymentActions.jsx';
import { PayerCell } from './Payments.jsx';

const filterCls = 'border border-gray-300 rounded-md px-3 py-2 bg-white text-gray-950 text-sm focus:outline-none focus:ring-2 focus:ring-purple-600';
const th = 'px-3 py-3 text-left border-b border-gray-100 whitespace-nowrap';
const td = 'px-3 py-2 text-sm text-gray-600 font-medium';

// Pending Payments: cheques / wires received but not cleared yet, deposited or not (role permission
// "Payment clearance"). Oldest first. Mark Deposited / Cleared / Bounced per row, or tick several and clear
// them with one date (after the bank statement comes in). "To deposit today" is the list behind the
// reminder: cheques still pending whose date has come.
export default function PendingPayments() {
  const money = useMoney();
  const { t } = useI18n();
  const list = useList('/payments/pending', 'payments', ['from', 'until', 'method', 'olderThan', 'toDeposit']);
  const [picked, setPicked] = useState({}); // id -> payment
  const reload = () => {
    setPicked({});
    list.reload();
  };
  const { actionsFor, modals, clearMany, mayEdit } = usePaymentActions(reload);
  const { totalAmount = 0, canOpenCustomers = false } = list.meta;
  const pickedList = Object.values(picked);
  const allPicked = list.rows.length > 0 && list.rows.every((p) => picked[p.id]);
  const toggle = (p) => setPicked((s) => {
    const next = { ...s };
    if (next[p.id]) delete next[p.id];
    else next[p.id] = p;
    return next;
  });
  // Only rows on screen stay ticked: changing a filter or the page drops the others from a bulk clear.
  useEffect(() => {
    setPicked((s) => {
      const keep = Object.fromEntries(list.rows.filter((p) => s[p.id]).map((p) => [p.id, p]));
      return Object.keys(keep).length === Object.keys(s).length ? s : keep;
    });
  }, [list.rows]);
  const toggleAll = () => setPicked(allPicked ? {} : Object.fromEntries(list.rows.map((p) => [p.id, p])));

  return (
    <div className="space-y-4">
      <PageHeader title={t('nav.pending_payments', 'Pending Payments')} />
      <div className="flex flex-wrap items-center gap-3 bg-amber-50 border border-amber-200 rounded-lg px-4 py-3" data-testid="pending-total">
        <Clock size={20} className="text-amber-700" />
        <div>
          <p className="text-sm text-amber-900">
            {t('pay.pending_total', 'Waiting for the bank')}: <b className="text-lg">{money(totalAmount)}</b>{' '}
            <span className="text-xs">({list.pagination.total} {list.pagination.total === 1 ? t('pay.payment_lc', 'payment') : t('pay.payments_lc', 'payments')})</span>
          </p>
          <p className="text-xs text-amber-800">
            {t('pay.pending_help', 'These are not counted as paid yet. Mark them cleared when the money is in the bank, or bounced if the bank returns them.')}
          </p>
        </div>
        {mayEdit && pickedList.length > 0 && (
          <button
            type="button"
            onClick={() => clearMany(pickedList)}
            className="ml-auto inline-flex items-center gap-1.5 px-4 py-2 text-sm font-bold text-white bg-emerald-600 hover:bg-emerald-700 rounded-md cursor-pointer"
          >
            <CircleCheckBig size={16} /> {t('pay.clear_selected', 'Mark selected as Cleared')} ({pickedList.length} · {money(pickedList.reduce((a, p) => a + p.amount, 0))})
          </button>
        )}
      </div>
      <ListToolbar search={list.search} onSearch={list.setSearch} placeholder={t('pay.search_pending', 'Search customer, cheque #, bank, invoice...')} limit={list.limit} onLimit={list.setLimit}>
        <label className="flex items-center gap-1 text-sm text-gray-600">
          {t('pay.from', 'From')}
          <DateInput value={list.filter('from')} onChange={(v) => list.setFilter('from', v)} className={filterCls} aria-label="From date" />
        </label>
        <label className="flex items-center gap-1 text-sm text-gray-600">
          {t('pay.to', 'To')}
          <DateInput value={list.filter('until')} min={list.filter('from') || undefined} onChange={(v) => list.setFilter('until', v)} className={filterCls} aria-label="To date" />
        </label>
        <select value={list.filter('method')} onChange={(e) => list.setFilter('method', e.target.value)} className={filterCls} aria-label="Payment method">
          <option value="">{t('pay.all_methods', 'All methods')}</option>
          <MethodOptions />
        </select>
        <select value={list.filter('olderThan')} onChange={(e) => list.setFilter('olderThan', e.target.value)} className={filterCls} aria-label="Pending for">
          <option value="">{t('pay.any_age', 'Any age')}</option>
          {[3, 7, 14, 30].map((d) => (
            <option key={d} value={d}>
              {t('pay.older_than', 'Older than')} {d} {t('pay.days', 'days')}
            </option>
          ))}
        </select>
        <label className="flex items-center gap-1.5 text-sm text-gray-700 whitespace-nowrap cursor-pointer">
          <input
            type="checkbox"
            checked={list.filter('toDeposit') === '1'}
            onChange={(e) => list.setFilter('toDeposit', e.target.checked ? '1' : '')}
            className="h-4 w-4 accent-purple-600"
          />
          {t('pay.to_deposit', 'To deposit today')}
        </label>
      </ListToolbar>

      <div className="w-full rounded-lg border border-gray-100 overflow-x-auto">
        <table className="w-full bg-white text-sm text-gray-950 border-collapse border border-gray-100" data-testid="pending-table">
          <thead className="bg-gray-100 uppercase text-xs font-semibold">
            <tr>
              {mayEdit && (
                <th className={th}>
                  <input type="checkbox" checked={allPicked} onChange={toggleAll} aria-label="Select all" className="h-4 w-4 accent-purple-600 cursor-pointer" />
                </th>
              )}
              <th className={th}>{t('pay.date', 'Date')}</th>
              <th className={th}>{t('pay.customer', 'Customer')}</th>
              <th className={th}>{t('pay.invoice', 'Invoice')}</th>
              <th className={th}>{t('pay.method', 'Method')}</th>
              <th className={th}>{t('pay.cheque_no', 'Cheque # / Ref')}</th>
              <th className={th}>{t('pay.bank', 'Bank')}</th>
              <th className={th}>{t('pay.cheque_date_short', 'Cheque Date')}</th>
              <th className={th}>{t('pay.days_pending', 'Days Pending')}</th>
              <th className={`${th} text-right`}>{t('pay.amount', 'Amount')}</th>
              <th className={th}>{t('action.actions', 'Actions')}</th>
            </tr>
          </thead>
          <tbody>
            {!list.loading &&
              list.rows.map((p) => (
                <tr key={p.id} className={`border-b border-gray-100 hover:bg-gray-50 ${picked[p.id] ? 'bg-emerald-50/60' : ''}`}>
                  {mayEdit && (
                    <td className={td}>
                      <input
                        type="checkbox"
                        checked={Boolean(picked[p.id])}
                        onChange={() => toggle(p)}
                        aria-label={`Select ${p.paymentNumber}`}
                        className="h-4 w-4 accent-purple-600 cursor-pointer"
                      />
                    </td>
                  )}
                  <td className={td}>
                    {formatDate(p.paymentDate)}
                    <span className="block text-[11px] text-gray-400">{p.paymentNumber}</span>
                  </td>
                  <td className={`${td} min-w-[9rem]`}><PayerCell p={p} canOpenCustomers={canOpenCustomers} /></td>
                  <td className={td}>
                    {p.invoiceNumber ? (
                      <Link to={`/admin/invoices/view/${p.invoiceId}`} className="text-purple-600">{p.invoiceNumber}</Link>
                    ) : (
                      <span className="text-gray-400">—</span>
                    )}
                  </td>
                  <td className={td}>{methodLabel(p.method)}</td>
                  <td className={td}>{p.reference || '—'}</td>
                  <td className={td}>{p.bankName || '—'}</td>
                  <td className={td}>{p.chequeDate ? formatDate(p.chequeDate) : '—'}</td>
                  <td className={td}>
                    <span className={p.daysPending >= 14 ? 'text-red-600 font-semibold' : p.daysPending >= 7 ? 'text-amber-700 font-semibold' : ''}>
                      {p.daysPending}
                    </span>
                    {p.depositedAt && (
                      <span className="block text-[11px] text-amber-800 whitespace-nowrap" data-testid="deposited-note">
                        {t('pay.deposited', 'deposited')} {formatDate(p.depositedAt)}
                      </span>
                    )}
                  </td>
                  <td className={`${td} text-right font-semibold text-gray-950`}>{money(p.amount)}</td>
                  <td className={td}>
                    <div className="flex flex-col items-start gap-1">
                    {actionsFor(p).map((a) => (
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
            <TableState loading={list.loading} empty={!list.rows.length} colSpan={mayEdit ? 11 : 10} emptyText={t('pay.none_pending', 'No payments waiting to clear')} />
          </tbody>
        </table>
      </div>
      <Pagination pagination={list.pagination} onPage={list.setPage} />
      {modals}
    </div>
  );
}
