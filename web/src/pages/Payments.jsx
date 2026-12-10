import { Link } from 'react-router';
import { useMoney, formatDate } from '../auth.jsx';
import { useI18n } from '../i18n.jsx';
import { DateInput, ListToolbar, PageHeader, Pagination, Row, Table, TableState } from '../components/ui.jsx';
import { useList } from '../components/useList.js';
import { MethodOptions, PaymentStatusBadge, methodLabel } from '../components/PaymentMethods.jsx';
import { usePaymentActions } from '../components/PaymentActions.jsx';

const filterCls = 'border border-gray-300 rounded-md px-3 py-2 bg-white text-gray-950 text-sm focus:outline-none focus:ring-2 focus:ring-purple-600';
export const STATUS_OPTIONS = ['pending', 'deposited', 'cleared', 'bounced', 'cancelled'];

// Who paid, linked to the customer when the role may open customers.
export function PayerCell({ p, canOpenCustomers }) {
  return p.customerId && canOpenCustomers ? (
    <Link to={`/admin/customers/${p.customerId}`} className="text-purple-600 font-semibold">
      {p.customerName}
    </Link>
  ) : (
    <span className="text-gray-900">
      {p.customerName}
      {!p.customerId && <span className="ml-1 text-[11px] text-gray-400">walk-in</span>}
    </span>
  );
}

// Reference, bank, cheque date and notes in one small cell.
export function ReferenceCell({ p }) {
  const { t } = useI18n();
  return (
    <span className="block max-w-xs text-xs">
      {p.reference && <span className="block text-gray-700">#{p.reference}</span>}
      {p.bankName && <span className="block text-gray-600">{p.bankName}</span>}
      {p.chequeDate && <span className="block text-gray-400">{t('pay.cheque_dated', 'dated')} {formatDate(p.chequeDate)}</span>}
      {p.notes && <span className="block text-gray-500">{p.notes}</span>}
    </span>
  );
}

// Payment History: every payment received from customers, newest first (role permission
// "Payment History", view only), with its clearance status. A reversed payment (Mark Unpaid)
// shows as a negative amount.
export default function Payments() {
  const money = useMoney();
  const { t } = useI18n();
  const list = useList('/payments', 'payments', ['from', 'until', 'method', 'status']);
  const { actionsFor, modals } = usePaymentActions(list.reload);
  const { totalAmount = 0, totalCovers = 'cleared_pending', canOpenCustomers = false, byStatus = {} } = list.meta;
  const headers = [
    '#', t('pay.payment', 'Payment'), t('pay.date', 'Date'), t('pay.customer', 'Customer'), t('pay.invoice', 'Invoice'), t('pay.method', 'Method'),
    t('pay.ref_notes', 'Reference / Notes'), t('pay.recorded_by', 'Recorded By'), t('pay.amount', 'Amount'), t('pay.status', 'Status'),
    t('action.actions', 'Actions'),
  ];
  const filtered = Boolean(list.search || list.filter('from') || list.filter('until') || list.filter('method') || list.filter('status'));
  const split = [
    ['cleared', t('status.cleared', 'Cleared'), 'text-emerald-700'],
    ['pending', t('status.pending', 'Pending'), 'text-amber-700'],
    ['bounced', t('status.bounced', 'Bounced'), 'text-red-700'],
  ];

  return (
    <div className="space-y-4">
      <PageHeader title={t('nav.payment_history', 'Payment History')} />
      <ListToolbar search={list.search} onSearch={list.setSearch} placeholder={t('pay.search_history', 'Search payment #, customer, cheque #, invoice...')} limit={list.limit} onLimit={list.setLimit}>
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
        <select value={list.filter('status')} onChange={(e) => list.setFilter('status', e.target.value)} className={filterCls} aria-label="Payment status">
          <option value="">{t('pay.all_statuses', 'All statuses')}</option>
          {STATUS_OPTIONS.map((s) => (
            <option key={s} value={s}>
              {t(`status.${s}`, s[0].toUpperCase() + s.slice(1))}
            </option>
          ))}
        </select>
      </ListToolbar>
      <div className="flex flex-wrap items-center gap-x-5 gap-y-1 text-sm text-gray-600" data-testid="history-totals">
        <span>
          {list.pagination.total} {list.pagination.total === 1 ? t('pay.payment_lc', 'payment') : t('pay.payments_lc', 'payments')}
          {filtered ? ` ${t('pay.found', 'found')}` : ''} ·{' '}
          {totalCovers === 'cleared_pending' ? t('pay.total_counted', 'total (cleared + pending)') : t('pay.total_lc', 'total')}{' '}
          <b className="text-gray-950">{money(totalAmount)}</b>
        </span>
        {split.map(([k, label, tone]) => (
          <span key={k}>
            {label}: <b className={tone}>{money(byStatus[k]?.amount || 0)}</b>
            <span className="text-xs text-gray-400"> ({byStatus[k]?.count || 0})</span>
          </span>
        ))}
      </div>
      <Table headers={headers}>
        {!list.loading &&
          list.rows.map((p, i) => (
            <Row
              key={p.id}
              index={(list.pagination.page - 1) * list.pagination.limit + i + 1}
              row={p}
              columns={[
                <span className="font-semibold text-gray-900">{p.paymentNumber}</span>,
                formatDate(p.paymentDate),
                <PayerCell p={p} canOpenCustomers={canOpenCustomers} />,
                p.invoiceNumber ? (
                  <Link to={`/admin/invoices/view/${p.invoiceId}`} className="text-purple-600">{p.invoiceNumber}</Link>
                ) : (
                  <span className="text-gray-400">—</span>
                ),
                methodLabel(p.method),
                <ReferenceCell p={p} />,
                p.recordedBy || '-',
                <span className={`font-semibold ${p.amount < 0 ? 'text-red-600' : p.status === 'cleared' ? 'text-emerald-700' : 'text-gray-500'}`}>{money(p.amount)}</span>,
                <span>
                  <PaymentStatusBadge status={p.status} depositedAt={p.depositedAt} />
                  {p.status === 'cleared' && p.clearedAt && p.clearedAt !== p.paymentDate && (
                    <span className="block text-[11px] text-gray-400">{formatDate(p.clearedAt)}</span>
                  )}
                  {(p.status === 'bounced' || p.status === 'cancelled') && p.bounceReason && (
                    <span className="block text-[11px] text-gray-500 max-w-[10rem] truncate" title={p.bounceReason}>{p.bounceReason}</span>
                  )}
                </span>,
              ]}
              actions={actionsFor(p)}
            />
          ))}
        <TableState loading={list.loading} empty={!list.rows.length} colSpan={headers.length} emptyText="No payments found" />
      </Table>
      <Pagination pagination={list.pagination} onPage={list.setPage} />
      {modals}
    </div>
  );
}
