import { useCallback, useEffect, useState } from 'react';
import { Link, useNavigate, useParams } from 'react-router';
import { toast } from 'react-toastify';
import { ArrowLeft, CircleCheckBig, CreditCard, Undo2 } from 'lucide-react';
import { api } from '../api.js';
import { confirmUnpaidInvoice, localToday } from '../unpaid.js';
import { useAuth, useMoney, formatDate } from '../auth.jsx';
import { Loader, StatusBadge } from '../components/ui.jsx';
import { UpdateBalanceModal } from './Customers.jsx';
import MarkPaidModal from '../components/MarkPaidModal.jsx';
import CustomerPrices from '../components/CustomerPrices.jsx';
import { PaymentStatusBadge, methodLabel } from '../components/PaymentMethods.jsx';
import { usePaymentActions } from '../components/PaymentActions.jsx';
import { CreditBar } from '../components/SalesRules.jsx';
import { LicenceChips } from '../components/Licences.jsx';

const th = 'text-left px-3 py-2 text-xs font-semibold text-gray-600 uppercase';
const td = 'px-3 py-2 text-sm text-gray-600';
const round2 = (n) => Math.round(n * 100) / 100;

function Stat({ label, value, tone = 'text-gray-950', sub }) {
  return (
    <div className="border border-gray-200 rounded-md p-3 bg-white">
      <p className="text-xs font-medium text-gray-500">{label}</p>
      <p className={`text-xl font-bold ${tone}`}>{value}</p>
      {sub && <p className="text-xs text-gray-500">{sub}</p>}
    </div>
  );
}

// The customer's licences (Valid / Expires in N days / Expired).
function CustomerLicences({ customerId }) {
  const [list, setList] = useState([]);
  useEffect(() => {
    api.get(`/customers/${customerId}/licences`).then((r) => setList(r.data)).catch(() => setList([]));
  }, [customerId]);
  return list.length ? <div className="mt-2"><LicenceChips licences={list} /></div> : null;
}

// One customer: combined invoice totals, then their unpaid and paid invoices and returns.
export default function CustomerView() {
  const { id } = useParams();
  const navigate = useNavigate();
  const { can, user, seesPrices } = useAuth();
  const money = useMoney();
  const [data, setData] = useState(null);
  const [error, setError] = useState('');
  const [tab, setTab] = useState(''); // set from what this role may see, once loaded
  const [paying, setPaying] = useState(false);
  const [payingInvoice, setPayingInvoice] = useState(null);

  const isAdmin = user?.user_type === 1;

  const load = useCallback(() => {
    // the server refuses a Location Manager the statement (and the custom prices on it)
    if (!seesPrices) return setError("A Location Manager doesn't see billing or money; ask office staff");
    api.get(`/customers/${id}/statement`).then((r) => setData(r.data)).catch((e) => setError(e.message));
  }, [id, seesPrices]);
  useEffect(load, [load]);
  // Mark Cleared / Bounced on this customer's cheques and wires (Payment clearance; cleared ones: admin).
  const { actionsFor, modals: paymentModals } = usePaymentActions(load);

  const setStatus = async (inv, status) => {
    if (status === 'unpaid' && !confirmUnpaidInvoice(inv.invoiceNumber)) return;
    try {
      const r = await api.patch(`/invoices/${inv.id}/status`, { status, paymentDate: localToday() });
      toast.success(r.message || `Invoice ${inv.invoiceNumber} marked ${status}`, { autoClose: 6000 });
      load();
    } catch (e) {
      toast.error(e.message);
    }
  };

  if (error)
    return (
      <div className="p-6 text-center">
        <p className="text-red-600 font-semibold">{error}</p>
        <Link to="/admin/customers" className="text-purple-600 text-sm mt-2 inline-block">← Back to customers</Link>
      </div>
    );
  if (!data) return <Loader className="h-64" />;

  const { customer: c, totals: t } = data;
  // what the customer was invoiced and has paid in all: only with the full lists (REQ-14.06)
  const seesInvoiceTotals = can('full_lists');
  // Only the lists this role may see (Role Permissions: Unpaid / Paid invoices, Payment History).
  const show = data.show || { unpaid: true, paid: true, payments: true };
  const tabs = [
    show.unpaid && ['unpaid', `Unpaid Invoices (${data.unpaid.length})`],
    show.paid && ['paid', `Paid Invoices (${data.paid.length})`],
    ['returns', `Returns (${data.returns.length})`],
    show.payments && ['payments', `Payment History (${data.payments?.length || 0})`],
    data.adjustments?.length > 0 && ['adjustments', `Adjustments (${data.adjustments.length})`],
    seesPrices && ['prices', 'Custom Prices'],
  ].filter(Boolean);
  const current = tabs.some(([k]) => k === tab) ? tab : tabs[0][0];
  const invoices = current === 'paid' ? data.paid : data.unpaid;
  const invLink = (inv) =>
    can(inv.status === 'paid' ? 'invoices_paid' : 'invoices_unpaid', 'view') ? (
      <Link to={`/admin/invoices/view/${inv.id}`} className="text-purple-600 font-semibold">{inv.invoiceNumber}</Link>
    ) : (
      <span className="font-semibold text-gray-950">{inv.invoiceNumber}</span>
    );

  return (
    <div className="space-y-4 max-w-6xl">
      <button onClick={() => navigate('/admin/customers')} className="flex items-center gap-1 px-3 py-2 text-sm font-medium rounded-md cursor-pointer text-gray-600 hover:bg-gray-100">
        <ArrowLeft size={16} /> Customers
      </button>

      <div className="flex flex-wrap justify-between gap-2">
        <div>
          <h1 className="text-2xl font-bold text-gray-950">{c.name}</h1>
          <p className="text-sm text-gray-500">{[c.company, c.email, c.phone].filter(Boolean).join(' · ') || 'No contact details'}</p>
          {/* credit limit use (nothing shows for a customer without a limit) */}
          <CreditBar customerId={c.id} className="mt-2 max-w-md" />
          <CustomerLicences customerId={c.id} />
        </div>
        <div className="flex items-center gap-2 self-start">
          {(can('customers', 'edit') || can('invoices', 'edit') || can('invoices', 'create')) && (
          <button
            onClick={() => setPaying(true)}
            className="inline-flex items-center gap-1.5 bg-purple-600 hover:bg-gray-950 text-white px-3 py-1.5 rounded-md shadow cursor-pointer text-sm font-medium transition-colors"
          >
            <CreditCard size={15} /> Receive Payment
          </button>
          )}
          {can('invoices', 'create') && (
            <button
              onClick={() => navigate('/admin/invoices/create-invoice')}
              className="border border-gray-300 bg-white hover:bg-gray-100 text-gray-700 px-3 py-1.5 rounded-md shadow-sm cursor-pointer text-sm font-medium transition-colors"
            >
              New Invoice
            </button>
          )}
        </div>
      </div>

      <div className={`grid grid-cols-2 gap-3 ${seesInvoiceTotals ? 'md:grid-cols-4' : ''}`}>
        {seesInvoiceTotals && <Stat label="Invoices Total" value={money(t.total)} sub={`${t.invoiceCount} invoices`} />}
        {seesInvoiceTotals && <Stat label="Paid" value={money(t.paid)} tone="text-emerald-700" sub={show.paid ? `${data.paid.length} invoices` : undefined} />}
        <Stat label="Unpaid" value={money(t.unpaid)} tone="text-yellow-700" sub={show.unpaid ? `${data.unpaid.length} invoices` : undefined} />
        <Stat
          label="Balance Owed"
          value={money(t.balance)}
          tone={t.balance > 0 ? 'text-red-600' : 'text-gray-950'}
          sub={[
            t.adjustments > 0 && `incl. ${money(t.adjustments)} adjustments`,
            t.credits > 0 && `after ${money(t.credits)} return credit`,
            t.creditBalance > 0 && `${money(t.creditBalance)} paid in advance`,
            t.pending > 0 && `${money(t.pending)} pending clearance (not counted yet)`,
          ].filter(Boolean).join(' · ') || undefined}
        />
      </div>

      <div className="flex gap-1 border-b border-gray-200 overflow-x-auto">
        {tabs.map(([k, label]) => (
          <button
            key={k}
            onClick={() => setTab(k)}
            className={`px-3 py-2 text-sm font-medium whitespace-nowrap cursor-pointer border-b-2 -mb-px ${
              current === k ? 'border-purple-600 text-purple-600' : 'border-transparent text-gray-500 hover:text-gray-800'
            }`}
          >
            {label}
          </button>
        ))}
      </div>

      <div className="overflow-x-auto border border-gray-200 rounded-md bg-white">
        {current === 'prices' ? (
          <CustomerPrices customer={c} />
        ) : current === 'payments' ? (
          <table className="w-full">
            <thead className="bg-gray-50">
              <tr>
                <th className={th}>Payment #</th>
                <th className={th}>Date</th>
                <th className={th}>Method</th>
                <th className={th}>Notes</th>
                <th className={`${th} text-right`}>Amount</th>
                <th className={th}>Status</th>
                <th className={th} />
              </tr>
            </thead>
            <tbody>
              {(data.payments || []).map((raw) => {
                const p = { ...raw, method: raw.paymentMethod, customerId: c.id, customerName: c.name };
                return (
                <tr key={p.id} className="border-t border-gray-100">
                  <td className={`${td} font-semibold text-gray-900`}>{p.paymentNumber}</td>
                  <td className={td}>{formatDate(p.paymentDate)}</td>
                  <td className={td}>{methodLabel(p.paymentMethod)}{p.reference ? <span className="block text-xs text-gray-400">#{p.reference}{p.bankName ? ` · ${p.bankName}` : ''}</span> : null}</td>
                  <td className={`${td} text-gray-500`}>{p.notes || '-'}</td>
                  <td className={`${td} text-right font-semibold ${Number(p.amount) < 0 ? 'text-red-600' : p.status === 'cleared' ? 'text-emerald-700' : 'text-gray-500'}`}>{money(p.amount)}</td>
                  <td className={td}>
                    <PaymentStatusBadge status={p.status} depositedAt={p.depositedAt} />
                    {p.bounceReason && (p.status === 'bounced' || p.status === 'cancelled') && <span className="block text-[11px] text-gray-500">{p.bounceReason}</span>}
                  </td>
                  <td className={td}>
                    <div className="flex flex-col items-start gap-1">
                      {actionsFor(p).map((a) => (
                        <button key={a.label} type="button" onClick={a.onClick} className="inline-flex items-center gap-1 px-2 py-1 text-xs font-semibold rounded border border-gray-300 bg-white hover:bg-gray-50 cursor-pointer whitespace-nowrap">
                          {a.icon} {a.label}
                        </button>
                      ))}
                    </div>
                  </td>
                </tr>
                );
              })}
              {(!data.payments || !data.payments.length) && (
                <tr><td colSpan={7} className="px-3 py-6 text-center text-sm text-gray-500">No payment history recorded</td></tr>
              )}
            </tbody>
            {data.payments && data.payments.length > 0 && (
              <tfoot>
                <tr className="border-t border-gray-200 bg-gray-50">
                  <td colSpan={4} className={`${td} font-semibold text-gray-700`}>Total Payments Collected (cleared)</td>
                  <td className={`${td} text-right font-bold text-emerald-700`}>
                    {money(data.payments.filter((p) => p.status === 'cleared').reduce((sum, p) => sum + Number(p.amount), 0))}
                  </td>
                  <td colSpan={2} className={`${td} text-amber-700 text-xs font-semibold`}>
                    {t.pending > 0 ? `+ ${money(t.pending)} pending` : ''}
                  </td>
                </tr>
              </tfoot>
            )}
          </table>
        ) : current === 'adjustments' ? (
          <table className="w-full" data-testid="adjustments">
            <thead className="bg-gray-50">
              <tr>
                <th className={th}>Adjustment</th>
                <th className={th}>Date</th>
                <th className={th}>Reason</th>
                <th className={`${th} text-right`}>Amount</th>
                <th className={`${th} text-right`}>Paid</th>
                <th className={th}>Status</th>
              </tr>
            </thead>
            <tbody>
              {data.adjustments.map((a) => (
                <tr key={a.id} className="border-t border-gray-100">
                  <td className={`${td} font-semibold text-gray-900`}>{a.number}</td>
                  <td className={td}>{formatDate(a.date)}</td>
                  <td className={td}>{a.reason}</td>
                  <td className={`${td} text-right text-gray-950`}>{money(a.amount)}</td>
                  <td className={`${td} text-right`}>{money(a.paidAmount)}</td>
                  <td className={td}><StatusBadge status={a.status} /></td>
                </tr>
              ))}
            </tbody>
          </table>
        ) : current !== 'returns' ? (
          <table className="w-full">
            <thead className="bg-gray-50">
              <tr>
                <th className={th}>Invoice</th>
                <th className={th}>Date</th>
                <th className={th}>Due</th>
                <th className={`${th} text-right`}>Amount</th>
                <th className={th}>Status</th>
                {(can('invoices_unpaid', 'edit') || can('invoices_paid', 'edit')) && <th className={th}>Action</th>}
              </tr>
            </thead>
            <tbody>
              {invoices.map((inv) => (
                <tr key={inv.id} className="border-t border-gray-100">
                  <td className={td}>{invLink(inv)}</td>
                  <td className={td}>{formatDate(inv.invoiceDate)}</td>
                  <td className={td}>{formatDate(inv.dueDate)}</td>
                  <td className={`${td} text-right text-gray-950`}>
                    <div>{money(inv.total)}</div>
                    {inv.paidAmount > 0 && inv.status !== 'paid' && (
                      <div className="text-xs text-emerald-600 font-medium">Paid: {money(inv.paidAmount)}</div>
                    )}
                  </td>
                  <td className={td}><StatusBadge status={inv.status} /></td>
                  {(can('invoices_unpaid', 'edit') || can('invoices_paid', 'edit')) && (
                    <td className={td}>
                      {inv.status === 'unpaid' || inv.status === 'partial' ? (
                        can('invoices_unpaid', 'edit') &&
                        <button onClick={() => setPayingInvoice(inv)} className="flex items-center gap-1 text-emerald-700 hover:underline cursor-pointer">
                          <CircleCheckBig size={14} /> Mark Paid
                        </button>
                      ) : (
                        isAdmin && (
                          <button onClick={() => setStatus(inv, 'unpaid')} className="flex items-center gap-1 text-gray-600 hover:underline cursor-pointer">
                            <Undo2 size={14} /> Mark Unpaid (Admin)
                          </button>
                        )
                      )}
                    </td>
                  )}
                </tr>
              ))}
              {!invoices.length && (
                <tr><td colSpan={6} className="px-3 py-6 text-center text-sm text-gray-500">No {current} invoices</td></tr>
              )}
            </tbody>
            {invoices.length > 0 && (current !== 'paid' || seesInvoiceTotals) && (
              <tfoot>
                <tr className="border-t border-gray-200 bg-gray-50">
                  <td colSpan={3} className={`${td} font-semibold text-gray-700`}>Total {current}</td>
                  <td className={`${td} text-right font-bold text-gray-950`}>{money(current === 'paid' ? t.paid : t.unpaid)}</td>
                  <td colSpan={2} />
                </tr>
              </tfoot>
            )}
          </table>
        ) : (
          <table className="w-full">
            <thead className="bg-gray-50">
              <tr>
                <th className={th}>Return</th>
                <th className={th}>Invoice</th>
                <th className={th}>Date</th>
                <th className={th}>Settled As</th>
                <th className={`${th} text-right`}>Amount</th>
              </tr>
            </thead>
            <tbody>
              {data.returns.map((r) => (
                <tr key={r.id} className="border-t border-gray-100">
                  <td className={td}>
                    {can('returns', 'view') ? (
                      <Link to={`/admin/returns/view/${r.id}`} className="text-purple-600 font-semibold">{r.returnNumber}</Link>
                    ) : r.returnNumber}
                  </td>
                  <td className={td}>{r.invoiceNumber}</td>
                  <td className={td}>{formatDate(r.createdAt)}</td>
                  <td className={td}>{r.settlement === 'credit' ? 'Credit to account' : 'Refunded'}</td>
                  <td className={`${td} text-right text-gray-950`}>{money(r.total)}</td>
                </tr>
              ))}
              {!data.returns.length && (
                <tr><td colSpan={5} className="px-3 py-6 text-center text-sm text-gray-500">No returns</td></tr>
              )}
            </tbody>
          </table>
        )}
      </div>

      <UpdateBalanceModal
        isOpen={paying}
        customer={c ? { ...c, totals: t } : null}
        onClose={() => setPaying(false)}
        onDone={load}
      />
      {paymentModals}
      <MarkPaidModal
        isOpen={Boolean(payingInvoice)}
        invoice={payingInvoice ? { ...payingInvoice, customerId: c.id, customerName: c.name } : null}
        onClose={() => setPayingInvoice(null)}
        onDone={load}
      />
    </div>
  );
}
