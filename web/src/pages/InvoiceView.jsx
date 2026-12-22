import { useCallback, useEffect, useMemo, useState } from 'react';
import { Link, useNavigate, useParams } from 'react-router';
import { toast } from 'react-toastify';
import { ArrowLeft, Ban, Download, Hourglass, KeyRound, Lock, Mail, Pencil, Printer, Trash2 } from 'lucide-react';
import { api } from '../api.js';
import { confirmUnpaidInvoice, localToday } from '../unpaid.js';
import { useAuth, useMoney, formatDate, Logo } from '../auth.jsx';
import { Loader, StatusBadge } from '../components/ui.jsx';
import EmailInvoiceModal from './EmailInvoiceModal.jsx';
import MarkPaidModal from '../components/MarkPaidModal.jsx';
import { InvoicePaymentBadge, PaymentStatusBadge, isWaiting, methodLabel, useClearanceNoun } from '../components/PaymentMethods.jsx';
import { usePaymentActions } from '../components/PaymentActions.jsx';
import { useI18n } from '../i18n.jsx';
import CompactInvoicePrint, { usePrintSettings } from '../components/CompactInvoicePrint.jsx';
import PrintWatermark from '../components/Watermark.jsx';
import { CancelInvoiceModal, useCancelWindows } from '../components/CancelInvoice.jsx';

// Every payment taken against this invoice or that paid part of it, with its clearance status.
// Pending checks / wires can be marked cleared or bounced here (Payment clearance: edit); a cleared
// one can be taken back by an admin.
function InvoicePayments({ inv, onChange }) {
  const money = useMoney();
  const { t } = useI18n();
  const { actionsFor, modals } = usePaymentActions(onChange);
  const pays = inv.payments || [];
  if (!pays.length) return null;
  return (
    <div className="no-print bg-white border border-gray-200 rounded-lg" data-testid="invoice-payments">
      <h2 className="px-4 py-2 border-b border-gray-200 text-sm font-bold text-gray-950">{t('pay.on_this_invoice', 'Payments on this invoice')}</h2>
      <div className="overflow-x-auto">
        <table className="w-full text-sm">
          <thead className="bg-gray-50 text-xs uppercase text-gray-600">
            <tr>
              <th className="px-3 py-2 text-left">{t('pay.payment', 'Payment')}</th>
              <th className="px-3 py-2 text-left">{t('pay.date', 'Date')}</th>
              <th className="px-3 py-2 text-left">{t('pay.method', 'Method')}</th>
              <th className="px-3 py-2 text-left">{t('pay.reference', 'Reference / Bank')}</th>
              <th className="px-3 py-2 text-right">{t('pay.amount', 'Amount')}</th>
              <th className="px-3 py-2 text-right">{t('pay.applied_here', 'On this invoice')}</th>
              <th className="px-3 py-2 text-left">{t('pay.status', 'Status')}</th>
              <th className="px-3 py-2" />
            </tr>
          </thead>
          <tbody>
            {pays.map((p) => {
              const actions = actionsFor({ ...p, customerName: inv.customerName });
              return (
                <tr key={p.id} className="border-t border-gray-100">
                  <td className="px-3 py-2 font-semibold text-gray-900">{p.paymentNumber}</td>
                  <td className="px-3 py-2 text-gray-600">{formatDate(p.paymentDate)}</td>
                  <td className="px-3 py-2 text-gray-700">{methodLabel(p.method)}</td>
                  <td className="px-3 py-2 text-gray-600 text-xs">
                    {p.reference && <span className="block">#{p.reference}</span>}
                    {p.bankName && <span className="block">{p.bankName}</span>}
                    {p.chequeDate && <span className="block text-gray-400">{t('pay.cheque_dated', 'dated')} {formatDate(p.chequeDate)}</span>}
                  </td>
                  <td className={`px-3 py-2 text-right font-semibold ${p.amount < 0 ? 'text-red-600' : 'text-gray-900'}`}>{money(p.amount)}</td>
                  <td className="px-3 py-2 text-right text-gray-700">{p.status === 'cleared' && p.amount > 0 ? money(p.appliedHere) : '—'}</td>
                  <td className="px-3 py-2">
                    <PaymentStatusBadge status={p.status} depositedAt={p.depositedAt} />
                    {p.status === 'cleared' && p.clearedAt && <span className="block text-[11px] text-gray-400">{formatDate(p.clearedAt)}</span>}
                    {(p.status === 'bounced' || p.status === 'cancelled') && (
                      <span className="block text-[11px] text-gray-500">{[p.bouncedAt && formatDate(p.bouncedAt), p.bounceReason].filter(Boolean).join(' · ')}</span>
                    )}
                  </td>
                  <td className="px-3 py-2 whitespace-nowrap">
                    {actions.map((a) => (
                      <button
                        key={a.label}
                        type="button"
                        onClick={a.onClick}
                        className="inline-flex items-center gap-1 mr-1 px-2 py-1 text-xs font-semibold rounded border border-gray-300 bg-white hover:bg-gray-50 cursor-pointer"
                      >
                        {a.icon} {a.label}
                      </button>
                    ))}
                  </td>
                </tr>
              );
            })}
          </tbody>
        </table>
      </div>
      {modals}
    </div>
  );
}

const btn = 'flex items-center gap-1 px-3 py-2 text-sm font-medium rounded-md cursor-pointer';
const round2 = (n) => Math.round(n * 100) / 100;

// Shown to a cashier without "See past invoices" once their window on this invoice has closed.
function LockedInvoice({ inv, onRequested }) {
  const [sending, setSending] = useState(false);
  const request = async () => {
    setSending(true);
    try {
      const r = await api.post(`/invoices/${inv.id}/access-request`);
      toast.success(r.message);
      onRequested();
    } catch (e) {
      toast.error(e.message);
    } finally {
      setSending(false);
    }
  };
  return (
    <div className="max-w-lg mx-auto mt-8 bg-white border border-gray-200 rounded-lg p-6 text-center space-y-3">
      <div className="mx-auto h-12 w-12 rounded-full bg-gray-100 flex items-center justify-center text-gray-500">
        <Lock size={22} />
      </div>
      <h1 className="text-lg font-bold text-gray-950">Invoice {inv.invoiceNumber} is locked</h1>
      <p className="text-sm text-gray-600">
        {inv.customerName} · {formatDate(inv.invoiceDate)}
      </p>
      <p className="text-sm text-gray-600">
        Invoices lock after they are printed, downloaded or emailed, or 30 minutes after they were made. An admin has to approve
        access before you can open it again.
      </p>
      {inv.accessRequest === 'requested' && (
        <p className="text-sm font-semibold text-amber-700">Access requested. Waiting for an admin to approve it.</p>
      )}
      {inv.accessRequest === 'declined' && <p className="text-sm font-semibold text-red-600">Your last request was declined.</p>}
      <div className="flex justify-center gap-2 pt-1">
        <Link to="/admin/invoices" className={`${btn} text-gray-600 hover:bg-gray-100`}>
          <ArrowLeft size={16} /> Invoices
        </Link>
        <button type="button" onClick={request} disabled={sending} className={`${btn} bg-purple-600 text-white hover:bg-purple-700 disabled:opacity-50`}>
          <KeyRound size={16} /> {inv.accessRequest === 'requested' ? 'Ask again' : 'Request access'}
        </button>
      </div>
    </div>
  );
}

export default function InvoiceView() {
  const { id } = useParams();
  const navigate = useNavigate();
  const { can, company, user, ownLocation } = useAuth();
  const money = useMoney();
  const { t } = useI18n();
  const noun = useClearanceNoun();
  const printSettings = usePrintSettings();
  const compact = printSettings.layout !== 'classic';
  const [inv, setInv] = useState(null);
  const [error, setError] = useState('');
  const [emailing, setEmailing] = useState(false);
  const [paying, setPaying] = useState(false);
  const [printed, setPrinted] = useState(false); // a locked-out cashier just printed / downloaded / emailed it
  const [cancelling, setCancelling] = useState(false);
  // Raw print: Settings → Raw Print's parts while the page prints, then back to the full copy
  const [raw, setRaw] = useState(null);
  // Role Permissions: "Print whole invoice" (Print, PDF) and "Print raw invoice" (Raw print)
  const canWhole = can('invoice_print');
  const canRaw = can('invoice_print_raw');
  const mayCancel = useCancelWindows(useMemo(() => (inv && !inv.locked ? [inv] : []), [inv]));

  const isAdmin = user?.user_type === 1;
  // Rights per status (Role Permissions: Unpaid / Paid invoices). Part-paid counts as unpaid.
  const statusSlug = inv?.status === 'paid' ? 'invoices_paid' : 'invoices_unpaid';
  // staff tied to a location edit only invoices sold there (the server refuses the rest)
  const madeElsewhere = Boolean(ownLocation && inv?.locationId !== ownLocation);
  // Set for cashiers without "See past invoices": the invoice locks for them on first print.
  const restricted = Boolean(inv?.access);

  const load = useCallback(() => {
    api.get(`/invoices/${id}`).then((r) => setInv(r.data)).catch((e) => setError(e.message));
  }, [id]);
  useEffect(load, [load]);
  useEffect(() => {
    if (!raw) return undefined;
    const done = () => setRaw(null);
    window.addEventListener('afterprint', done);
    window.print();
    return () => window.removeEventListener('afterprint', done);
  }, [raw]);

  const setStatus = async (status) => {
    if (status === 'unpaid' && !confirmUnpaidInvoice(inv.invoiceNumber)) return;
    try {
      const r = await api.patch(`/invoices/${id}/status`, { status, paymentDate: localToday() });
      toast.success(r.message || `Invoice marked ${status}`, { autoClose: 6000 });
      load();
    } catch (e) {
      toast.error(e.message);
    }
  };

  const handleDelete = async () => {
    if (!window.confirm(`Delete invoice ${inv.invoiceNumber}? It will be removed from active invoices, but its total sale value will remain permanently recorded and saved in Reports.`)) {
      return;
    }
    try {
      await api.del(`/invoices/${id}`);
      toast.success(`Invoice ${inv.invoiceNumber} deleted. Sale value preserved in Reports.`);
      navigate('/admin/invoices');
    } catch (e) {
      toast.error(e.message);
    }
  };


  if (error)
    return (
      <div className="p-6 text-center">
        <p className="text-red-600 font-semibold">{error}</p>
        <Link to="/admin/invoices" className="text-purple-600 text-sm mt-2 inline-block">
          ← Back to invoices
        </Link>
      </div>
    );
  if (!inv) return <Loader className="h-64" />;

  if (inv.locked) return <LockedInvoice inv={inv} onRequested={load} />;
  // kept for the record: it can be opened, printed and downloaded, nothing else
  const cancelled = inv.status === 'cancelled';
  // saved below the minimum price and waiting for an approver: no payment, print, email or edit until then
  const held = inv.status === 'pending_approval';
  const approval = inv.approval;

  const print = async () => {
    if (restricted) {
      try {
        await api.post(`/invoices/${id}/printed`);
      } catch (e) {
        return toast.error(e.message);
      }
      setPrinted(true);
    }
    window.print();
  };
  // the same as Print (it locks the invoice for a restricted cashier), with only the parts ticked in Settings
  const rawPrint = async () => {
    let parts;
    try {
      parts = (await api.get('/settings/raw-print')).data;
      if (restricted) await api.post(`/invoices/${id}/printed`, { raw: true });
    } catch (e) {
      return toast.error(e.message);
    }
    if (restricted) setPrinted(true);
    setRaw(parts);
  };

  return (
    <div className="space-y-4 max-w-5xl mx-auto">
      <div className="flex flex-wrap justify-between items-center gap-2 no-print">
        <button onClick={() => navigate('/admin/invoices')} className={`${btn} text-gray-600 hover:bg-gray-100`}>
          <ArrowLeft size={16} /> Invoices
        </button>
        <div className={`flex flex-wrap gap-2${held ? ' hidden' : ''}`}>
          {canWhole && (
            <>
              <a
                href={`/api/invoices/${id}/pdf`}
                target="_blank"
                rel="noopener"
                onClick={() => restricted && setPrinted(true)}
                className={`${btn} bg-gray-200 text-gray-700 hover:bg-gray-300`}
              >
                <Download size={16} /> PDF
              </a>
              <button onClick={print} className={`${btn} bg-gray-200 text-gray-700 hover:bg-gray-300`}>
                <Printer size={16} /> Print
              </button>
            </>
          )}
          {canRaw && (
            <button onClick={rawPrint} title="Print only the parts ticked in Settings → Raw Print" className={`${btn} border border-gray-300 text-gray-700 hover:bg-gray-50`}>
              <Printer size={16} /> Raw print
            </button>
          )}
          {!cancelled && can('invoice_email') && (
            <button onClick={() => setEmailing(true)} className={`${btn} bg-purple-600 text-white hover:bg-gray-950`}>
              <Mail size={16} /> Email
            </button>
          )}
          {!cancelled && can(statusSlug, 'edit') && !madeElsewhere && (
            <button onClick={() => navigate(`/admin/invoices/edit/${id}`)} className={`${btn} border border-gray-300 text-gray-700 hover:bg-gray-50`}>
              <Pencil size={16} /> Edit
            </button>
          )}
          {!cancelled && can(statusSlug, 'edit') && (
            inv.status === 'paid' ? (
              isAdmin && (
                <button
                  onClick={() => setStatus('unpaid')}
                  className={`${btn} border border-gray-300 text-gray-700 hover:bg-gray-50`}
                >
                  Mark Unpaid (Admin)
                </button>
              )
            ) : (
              <button
                onClick={() => setPaying(true)}
                className={`${btn} bg-emerald-600 text-white hover:bg-emerald-700`}
              >
                Mark as Paid
              </button>
            )
          )}
          {mayCancel(inv) && (
            <button onClick={() => setCancelling(true)} className={`${btn} bg-red-50 text-red-600 border border-red-200 hover:bg-red-100`}>
              <Ban size={16} /> Cancel invoice
            </button>
          )}
          {inv.status === 'paid' && can(statusSlug, 'delete') && !madeElsewhere && (
            <button
              onClick={handleDelete}
              className={`${btn} bg-red-50 text-red-600 border border-red-200 hover:bg-red-100`}
              title="Delete invoice (Sale value is preserved in reports)"
            >
              <Trash2 size={16} /> Delete
            </button>
          )}
        </div>
      </div>

      {held && (
        <div className="flex items-start gap-2 p-3 rounded-lg border text-sm bg-purple-50 border-purple-200 text-purple-900" data-testid="pending-approval-note">
          <Hourglass size={16} className="mt-0.5 shrink-0" />
          <p>
            <b>Pending approval.</b> A line is below the minimum price{approval?.requestedByName ? `; ${approval.requestedByName} asked for approval` : ''}
            {approval?.note ? `: "${approval.note}"` : ''}. Its stock is held. It takes no payment and is not printed or emailed until an approver decides.
            {can('sell_below_minimum') && <> <Link to="/admin/price-approvals" className="font-semibold underline">Pending Approvals</Link></>}
          </p>
        </div>
      )}
      {!held && approval && approval.status !== 'requested' && (
        <p className="no-print text-xs text-gray-500" data-testid="price-approval-note">
          Sale below the minimum price {approval.status}{approval.decidedByName ? ` by ${approval.decidedByName}` : ''}
          {approval.decisionNote ? `: "${approval.decisionNote}"` : ''}
        </p>
      )}

      {cancelled && (
        <div className="no-print flex items-start gap-2 p-3 rounded-lg border text-sm bg-red-50 border-red-200 text-red-800" data-testid="cancelled-note">
          <Ban size={16} className="mt-0.5 shrink-0" />
          <p>
            This invoice was cancelled{inv.cancelledAt ? ` on ${new Date(inv.cancelledAt).toLocaleString([], { dateStyle: 'medium', timeStyle: 'short' })}` : ''}.
            Its stock went back and nothing is owed on it. It is kept for the record.
          </p>
        </div>
      )}

      {restricted && (
        <div
          className={`no-print flex items-start gap-2 p-3 rounded-lg border text-sm ${
            printed ? 'bg-amber-50 border-amber-200 text-amber-900' : 'bg-blue-50 border-blue-200 text-blue-900'
          }`}
        >
          <Lock size={16} className="mt-0.5 shrink-0" />
          {printed ? (
            <p>This invoice is now locked for you. Once you leave this page you'll need an admin to approve access to open it again.</p>
          ) : (
            <p>
              This invoice locks for you as soon as you print, download or email it, or at{' '}
              <strong>{new Date(inv.access.viewUntil).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' })}</strong>. After that
              you'll need an admin to approve access.
            </p>
          )}
        </div>
      )}

      {/* On paper: the compact layout (CompactInvoicePrint, Settings → Invoice Print) replaces this sheet. With
          the classic layout this sheet prints (index.css "invoice-sheet"): the wide layout, at least one full
          A4 page tall with the notes and totals at the bottom of the sheet. */}
      <div className={`invoice-sheet bg-white border border-gray-200 rounded-lg p-6 md:p-8 space-y-6${compact || raw || !canWhole ? ' print-hide' : ''}`}>
        <div className="flex justify-between items-start">
          <Logo kind="invoice" className="w-36" />
          <div className="text-right">
            <h1 className="text-2xl font-bold text-gray-950">{cancelled ? 'CANCELLED INVOICE' : held ? 'INVOICE · PENDING APPROVAL' : 'INVOICE'}</h1>
            <p className="text-sm text-gray-600">{inv.invoiceNumber}</p>
            {inv.quotationNumber && (
              <p className="text-[11px] text-gray-500 no-print" data-testid="from-quotation">From quotation {inv.quotationNumber}</p>
            )}
            {inv.editedAt && (
              <p className="text-[11px] text-gray-400 no-print">Edited {new Date(inv.editedAt).toLocaleString([], { dateStyle: 'medium', timeStyle: 'short' })}</p>
            )}
            <div className="mt-1 flex flex-col items-end gap-1">
              <StatusBadge status={inv.status} />
              <InvoicePaymentBadge inv={inv} className="justify-end no-print" />
            </div>
          </div>
        </div>
        <div className="grid grid-cols-1 md:grid-cols-3 print:grid-cols-3 gap-4 text-sm">
          <div>
            <h3 className="font-bold text-purple-600 mb-1">Bill From</h3>
            <p className="font-semibold text-gray-950">{company.companyName}</p>
            <p className="text-gray-600 whitespace-pre-line">{[company.address, company.email, company.phone].filter(Boolean).join('\n')}</p>
          </div>
          <div>
            <h3 className="font-bold text-purple-600 mb-1">Bill To</h3>
            <p className="font-semibold text-gray-950">{inv.customerName}</p>
            <p className="text-gray-600 whitespace-pre-line">{[inv.customerAddress, inv.customerEmail, inv.customerPhone].filter(Boolean).join('\n')}</p>
          </div>
          <div className="md:text-right print:text-right text-gray-600 space-y-0.5">
            <p>
              <span className="font-semibold text-gray-950">Invoice Date:</span> {formatDate(inv.invoiceDate)}
            </p>
            <p>
              <span className="font-semibold text-gray-950">Due Date:</span> {formatDate(inv.dueDate)}
            </p>
          </div>
        </div>
        <div className="overflow-x-auto">
          <table className="w-full text-sm">
            <thead>
              <tr className="print-exact bg-black text-white text-left">
                <th className="px-3 py-2">Item</th>
                <th className="px-3 py-2">Description</th>
                <th className="px-3 py-2 text-right">Quantity</th>
                <th className="px-3 py-2 text-right">Price</th>
                <th className="px-3 py-2 text-right">Total</th>
              </tr>
            </thead>
            <tbody>
              {inv.items.map((it, i) => (
                <tr key={i} className="border-b border-gray-100">
                  <td className="px-3 py-2">
                    <p className="text-gray-950 font-medium">{it.name}</p>
                    {it.barcode && <p className="text-xs text-gray-500">{it.barcode}</p>}
                  </td>
                  <td className="px-3 py-2 text-gray-600 whitespace-pre-line">{it.description}</td>
                  <td className="px-3 py-2 text-right">{it.quantity}</td>
                  <td className="px-3 py-2 text-right">{money(it.rate)}</td>
                  <td className="px-3 py-2 text-right font-semibold text-gray-950">{money(it.amount)}</td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
        <div className="invoice-bottom flex flex-col md:flex-row print:flex-row justify-between gap-6">
          <div className="text-sm text-gray-600 md:max-w-md print:max-w-md">
            {inv.notes && (
              <>
                <h3 className="font-bold text-gray-950 mb-1">Notes</h3>
                <p className="whitespace-pre-line">{inv.notes}</p>
              </>
            )}
          </div>
          <div className="w-full md:w-72 print:w-72 text-sm space-y-2">
            <div className="flex justify-between border-t-2 border-gray-950 pt-2 text-lg font-bold text-gray-950">
              <span>Invoice Total</span>
              <span>{money(inv.total)}</span>
            </div>
            {Number(inv.paidAmount) > 0 && (
              <div className="flex justify-between text-sm font-semibold text-emerald-700">
                <span>Amount Paid</span>
                <span>{money(inv.paidAmount)}</span>
              </div>
            )}
            {/* Checks / wires received but not cleared: listed, not counted in Balance Due. */}
            {(inv.payments || []).filter((p) => isWaiting(p.status)).map((p) => (
              <div key={p.id} className="flex justify-between gap-2 text-xs text-amber-800" data-testid="pending-line">
                {/* a long reference wraps instead of pushing the amount off the paper */}
                <span className="min-w-0 [overflow-wrap:anywhere]">
                  {t('pay.received_pending', 'Payment received (pending clearance)')}: {p.method === 'other' ? t('pay.other_word', 'Other') : noun(p.method)}
                  {p.reference ? ` #${p.reference}` : ''}
                </span>
                <span className="font-semibold whitespace-nowrap shrink-0">{money(p.amount)}</span>
              </div>
            ))}
            {Number(inv.total) > (Number(inv.paidAmount) || 0) && inv.status !== 'paid' && !cancelled && !held && (
              <div className="flex justify-between text-sm font-bold text-red-600 border-t border-gray-200 pt-1">
                <span>Balance Due</span>
                <span>{money(round2(Number(inv.total) - (Number(inv.paidAmount) || 0)))}</span>
              </div>
            )}
          </div>
        </div>
      </div>

      {/* Raw print uses the compact copy with only its ticked parts, whatever the layout */}
      {(raw || (compact && canWhole)) && <CompactInvoicePrint inv={inv} company={company} settings={printSettings} raw={raw} />}
      {/* the browser's own Print (Ctrl+P) never gives a role without "Print whole invoice" the full copy */}
      {!canWhole && !raw && (
        <p className="hidden print-only" data-testid="no-whole-print">
          {canRaw ? 'Use the Raw print button to print this invoice.' : "Your role can't print invoices."}
        </p>
      )}
      {/* Settings → Watermark: over every printed page, either layout (on a raw print only when ticked) */}
      {(raw ? raw.watermark : canWhole) && <PrintWatermark doc="invoice" />}

      <InvoicePayments inv={inv} onChange={load} />

      <CancelInvoiceModal invoice={cancelling ? inv : null} onClose={() => setCancelling(false)} onDone={load} />
      <EmailInvoiceModal invoice={emailing ? inv : null} onClose={() => setEmailing(false)} onSent={() => restricted && setPrinted(true)} />
      <MarkPaidModal
        isOpen={paying}
        invoice={inv}
        onClose={() => setPaying(false)}
        onDone={load}
      />
    </div>
  );
}
