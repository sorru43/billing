import { useCallback, useEffect, useState } from 'react';
import { Link, useNavigate, useParams } from 'react-router';
import { toast } from 'react-toastify';
import { ArrowLeft, CalendarPlus, Check, Copy, Download, FileOutput, Mail, Pencil, Printer, Send, Trash2, X } from 'lucide-react';
import { api } from '../api.js';
import { useAuth, useMoney, formatDate, Logo } from '../auth.jsx';
import { CancelButton, DateInput, Loader, Modal } from '../components/ui.jsx';
import EmailInvoiceModal from './EmailInvoiceModal.jsx';
import CompactInvoicePrint, { usePrintSettings } from '../components/CompactInvoicePrint.jsx';
import PrintWatermark from '../components/Watermark.jsx';
import { QuoteStatusBadge, OPEN_QUOTE } from './Quotations.jsx';

const btn = 'flex items-center gap-1 px-3 py-2 text-sm font-medium rounded-md cursor-pointer disabled:opacity-50';
const localToday = () => new Date().toLocaleDateString('en-CA');

// Approve (with an optional note: what the customer said), Reject (deletes it), or Extend (admin: a new
// valid-until date). `toInvoice`: approving goes straight on to the invoice.
function DecideModal({ decide, quote, toInvoice, onClose, onDone }) {
  // Extend: today or later, and not before the quote date
  const earliest = [localToday(), quote?.quoteDate || ''].sort().pop();
  const [note, setNote] = useState('');
  // mounted each time it opens, so it starts on the earliest day instead of a blank field
  const [date, setDate] = useState(earliest);
  const [busy, setBusy] = useState(false);
  if (!decide) return null;
  const extend = decide === 'extend';
  const title = extend ? `Extend ${quote.quoteNumber}` : `${decide === 'approved' ? 'Approve' : 'Reject'} ${quote.quoteNumber}`;
  const submit = async (e) => {
    e.preventDefault();
    setBusy(true);
    try {
      const r = extend
        ? await api.post(`/quotations/${quote.id}/extend`, { validUntil: date })
        : await api.post(`/quotations/${quote.id}/status`, { status: decide, note });
      toast.success(r.message);
      onClose();
      onDone(decide);
    } catch (err) {
      toast.error(err.message);
      setBusy(false);
    }
  };
  return (
    <Modal isOpen onClose={onClose} title={title} size="md">
      <form onSubmit={submit} className="space-y-4">
        {extend ? (
          <label className="block text-sm text-gray-700">
            Valid until
            <DateInput required min={earliest} value={date} onChange={setDate} aria-label="New valid until"
              className="mt-1 block border border-gray-300 rounded-md px-3 py-2 w-full" />
          </label>
        ) : decide === 'rejected' ? (
          <p className="text-sm text-gray-700">The quotation is deleted and leaves the Quotations page. This can't be undone.</p>
        ) : (
          <>
            {toInvoice && <p className="text-sm text-gray-700">Then New Invoice opens with its lines. Once the invoice is saved, the quotation leaves the Quotations page.</p>}
            <label className="block text-sm text-gray-700">
              Note (optional)
              <textarea rows={3} maxLength={1000} value={note} onChange={(e) => setNote(e.target.value)} aria-label="Decision note"
                placeholder="e.g. Approved by phone" className="mt-1 block border border-gray-300 rounded-md px-3 py-2 w-full" />
            </label>
          </>
        )}
        <div className="flex justify-end gap-2">
          <CancelButton onClick={onClose} />
          <button type="submit" disabled={busy} className={`${btn} ${decide === 'rejected' ? 'bg-red-600 hover:bg-red-700' : 'bg-purple-600 hover:bg-purple-700'} text-white`}>
            {busy ? 'Saving...' : extend ? 'Extend' : decide === 'rejected' ? 'Reject and Delete' : toInvoice ? 'Approve and Make Invoice' : 'Approve'}
          </button>
        </div>
      </form>
    </Modal>
  );
}

export default function QuotationView() {
  const { id } = useParams();
  const navigate = useNavigate();
  const { can, company, user } = useAuth();
  const money = useMoney();
  const printSettings = usePrintSettings();
  const [q, setQ] = useState(null);
  const [error, setError] = useState('');
  const [emailing, setEmailing] = useState(false);
  const [decide, setDecide] = useState(null); // 'approved' | 'rejected' | 'extend'
  const [busy, setBusy] = useState(false);
  // Raw print: Settings → Raw Print's parts while the page prints, then back to the full copy
  const [raw, setRaw] = useState(null);
  const isAdmin = user?.user_type === 1;

  const load = useCallback(() => {
    api.get(`/quotations/${id}`).then((r) => setQ(r.data)).catch((e) => setError(e.message));
  }, [id]);
  useEffect(load, [load]);
  useEffect(() => {
    if (!raw) return undefined;
    const done = () => setRaw(null);
    window.addEventListener('afterprint', done);
    window.print();
    return () => window.removeEventListener('afterprint', done);
  }, [raw]);
  const rawPrint = () => api.get('/settings/raw-print').then((r) => setRaw(r.data)).catch((e) => toast.error(e.message));

  if (error) {
    return (
      <div className="p-6 text-center">
        <p className="text-red-600 font-semibold">{error}</p>
        <Link to="/admin/quotations" className="text-purple-600 text-sm mt-2 inline-block">← Back to quotations</Link>
      </div>
    );
  }
  if (!q) return <Loader className="h-64" />;

  const open = OPEN_QUOTE.includes(q.status);
  const mayEdit = can('quotations', 'edit');
  // Role Permissions: "Print whole quotation" (Print, PDF), "Print raw quotation" (Raw print), "Email quotation"
  const canWhole = can('quotation_print');
  const canRaw = can('quotation_print_raw');
  const mayConvert = can('quotation_convert', 'view') && can('invoices', 'create');
  // a price below the minimum holds it ('pending' until an approver decides, 'rejected' until its prices
  // change): not printed, sent, approved or converted meanwhile
  const held = q.priceApproval;
  const run = async (fn) => {
    setBusy(true);
    try {
      const r = await fn();
      toast.success(r.message);
      return r;
    } catch (e) {
      toast.error(e.message);
      return null;
    } finally {
      setBusy(false);
    }
  };
  const markSent = async () => (await run(() => api.post(`/quotations/${id}/status`, { status: 'sent' }))) && load();
  const duplicate = async () => {
    const r = await run(() => api.post(`/quotations/${id}/duplicate`));
    if (r) navigate(`/admin/quotations/view/${r.data.id}`);
  };
  const remove = async () => {
    if (!window.confirm(`Delete quotation ${q.quoteNumber}? This can't be undone.`)) return;
    if (await run(() => api.del(`/quotations/${id}`))) navigate('/admin/quotations');
  };
  // what the printed copy reads (the invoice print, titled QUOTATION)
  const printable = { ...q, invoiceNumber: q.quoteNumber, invoiceDate: q.quoteDate, dueDate: null, paidAmount: 0, payments: [] };

  return (
    <div className="space-y-4 max-w-5xl mx-auto">
      <div className="flex flex-wrap justify-between items-center gap-2 no-print">
        <button onClick={() => navigate('/admin/quotations')} className={`${btn} text-gray-600 hover:bg-gray-100`}>
          <ArrowLeft size={16} /> Quotations
        </button>
        <div className="flex flex-wrap gap-2">
          {!held && canWhole && (
            <a href={`/api/quotations/${id}/pdf`} target="_blank" rel="noopener" className={`${btn} bg-gray-200 text-gray-700 hover:bg-gray-300`}>
              <Download size={16} /> PDF
            </a>
          )}
          {!held && canWhole && (
            <button onClick={() => window.print()} className={`${btn} bg-gray-200 text-gray-700 hover:bg-gray-300`}>
              <Printer size={16} /> Print
            </button>
          )}
          {!held && canRaw && (
            <button onClick={rawPrint} title="Print only the parts ticked in Settings → Raw Print" className={`${btn} border border-gray-300 text-gray-700 hover:bg-gray-50`}>
              <Printer size={16} /> Raw print
            </button>
          )}
          {mayEdit && !held && can('quotation_email') && (
            <button onClick={() => setEmailing(true)} className={`${btn} bg-purple-600 text-white hover:bg-gray-950`}>
              <Mail size={16} /> Email
            </button>
          )}
          {mayEdit && q.status === 'draft' && !held && (
            <button disabled={busy} onClick={markSent} className={`${btn} border border-gray-300 text-gray-700 hover:bg-gray-50`}>
              <Send size={16} /> Mark as sent
            </button>
          )}
          {mayEdit && open && (
            <>
              {!held && (
                <button disabled={busy} onClick={() => setDecide('approved')} className={`${btn} bg-emerald-600 text-white hover:bg-emerald-700`}>
                  <Check size={16} /> Approve
                </button>
              )}
              <button onClick={() => navigate(`/admin/quotations/edit/${id}`)} className={`${btn} border border-gray-300 text-gray-700 hover:bg-gray-50`}>
                <Pencil size={16} /> Edit
              </button>
            </>
          )}
          {/* rejecting deletes it, at any status (an approved one whose invoice never came too) */}
          {mayEdit && can('quotations', 'delete') && (
            <button disabled={busy} onClick={() => setDecide('rejected')} className={`${btn} border border-red-200 bg-red-50 text-red-700 hover:bg-red-100`}>
              <X size={16} /> Reject
            </button>
          )}
          {isAdmin && (open || q.status === 'expired') && (
            <button disabled={busy} onClick={() => setDecide('extend')} className={`${btn} border border-gray-300 text-gray-700 hover:bg-gray-50`}>
              <CalendarPlus size={16} /> Extend
            </button>
          )}
          {can('quotations', 'create') && (
            <button disabled={busy} onClick={duplicate} className={`${btn} border border-gray-300 text-gray-700 hover:bg-gray-50`}>
              <Copy size={16} /> Duplicate
            </button>
          )}
          {mayConvert && !q.convertProblem && (
            <button onClick={() => navigate(`/admin/invoices/create-invoice?fromQuote=${id}`)} className={`${btn} bg-gray-950 text-white hover:bg-purple-700`}>
              <FileOutput size={16} /> Convert to Invoice
            </button>
          )}
          {can('quotations', 'delete') && (
            <button disabled={busy} onClick={remove} className={`${btn} bg-red-50 text-red-600 border border-red-200 hover:bg-red-100`}>
              <Trash2 size={16} /> Delete
            </button>
          )}
        </div>
      </div>

      {/* where it stands */}
      <div className="no-print rounded-lg border border-gray-200 bg-white p-3 text-sm text-gray-700 space-y-1" data-testid="quote-state">
        <div className="flex flex-wrap items-center gap-2">
          <QuoteStatusBadge status={q.status} />
          {q.validUntil ? <span>Valid until <b>{formatDate(q.validUntil)}</b></span> : <span>Does not expire</span>}
          {q.sentAt && <span className="text-gray-500">· Sent {formatDate(q.sentAt)}</span>}
          {q.createdByName && <span className="text-gray-500">· By {q.createdByName}</span>}
        </div>
        {q.decidedAt && (
          <p>
            Approved {formatDate(q.decidedAt)}{q.decisionNote ? `: ${q.decisionNote}` : ''}. It leaves this page once its invoice is saved, or when it is rejected.
          </p>
        )}
        {q.status === 'expired' && <p className="text-amber-800">Past its valid-until date. {isAdmin ? 'Extend it to use it again.' : 'An admin can extend it.'}</p>}
        {held && (
          <p className={held === 'rejected' ? 'text-red-700' : 'text-purple-800'} data-testid="quote-price-approval">
            {held === 'pending'
              ? <><b>Pending approval.</b> A line is below the minimum price{q.approval?.requestedByName ? `; ${q.approval.requestedByName} asked for approval` : ''}{q.approval?.note ? `: "${q.approval.note}"` : ''}. It is not sent or converted until an approver decides.</>
              : <><b>Price not approved</b>{q.approval?.decidedByName ? ` by ${q.approval.decidedByName}` : ''}{q.approval?.decisionNote ? `: "${q.approval.decisionNote}"` : ''}. Edit its prices to use it.</>}
            {held === 'pending' && can('sell_below_minimum') && <> <Link to="/admin/price-approvals" className="font-semibold underline">Pending Approvals</Link></>}
          </p>
        )}
        {mayConvert && q.convertProblem && open && !held && <p className="text-gray-500">{q.convertProblem}.</p>}
      </div>

      {/* on screen; on paper the compact print below replaces it */}
      <div className="bg-white border border-gray-200 rounded-lg p-6 md:p-8 space-y-6 print-hide">
        <div className="flex justify-between items-start">
          <Logo kind="invoice" className="w-36" />
          <div className="text-right">
            <h1 className="text-2xl font-bold text-gray-950">QUOTATION</h1>
            <p className="text-sm text-gray-600">{q.quoteNumber}</p>
          </div>
        </div>
        <div className="grid grid-cols-1 md:grid-cols-3 gap-4 text-sm">
          <div>
            <h3 className="font-bold text-purple-600 mb-1">From</h3>
            <p className="font-semibold text-gray-950">{company.companyName}</p>
            <p className="text-gray-600 whitespace-pre-line">{[company.address, company.email, company.phone].filter(Boolean).join('\n')}</p>
          </div>
          <div>
            <h3 className="font-bold text-purple-600 mb-1">For</h3>
            <p className="font-semibold text-gray-950">{q.customerName}</p>
            <p className="text-gray-600 whitespace-pre-line">{[q.customerAddress, q.customerEmail, q.customerPhone].filter(Boolean).join('\n')}</p>
          </div>
          <div className="md:text-right text-gray-600 space-y-0.5">
            <p><span className="font-semibold text-gray-950">Quote Date:</span> {formatDate(q.quoteDate)}</p>
            <p><span className="font-semibold text-gray-950">Valid until:</span> {q.validUntil ? formatDate(q.validUntil) : 'No expiry'}</p>
          </div>
        </div>
        <div className="overflow-x-auto">
          <table className="w-full text-sm">
            <thead>
              <tr className="bg-black text-white text-left">
                <th className="px-3 py-2">Item</th>
                <th className="px-3 py-2">Description</th>
                <th className="px-3 py-2 text-right">Quantity</th>
                <th className="px-3 py-2 text-right">Price</th>
                <th className="px-3 py-2 text-right">Total</th>
              </tr>
            </thead>
            <tbody>
              {q.items.map((it, i) => (
                <tr key={i} className="border-b border-gray-100">
                  <td className="px-3 py-2">
                    <p className="text-gray-950 font-medium">{it.name}</p>
                    {it.barcode && <p className="text-xs text-gray-500">{it.barcode}</p>}
                  </td>
                  <td className="px-3 py-2 text-gray-600 whitespace-pre-line">{it.description}</td>
                  <td className="px-3 py-2 text-right">{it.quantity}</td>
                  <td className="px-3 py-2 text-right">{money(it.rate)}{Number(it.discount) > 0 && <span className="block text-xs text-gray-500">−{money(it.discount)}</span>}</td>
                  <td className="px-3 py-2 text-right font-semibold text-gray-950">{money(it.amount)}</td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
        <div className="flex flex-col md:flex-row justify-between gap-6">
          <div className="text-sm text-gray-600 md:max-w-md space-y-3">
            {q.notes && (
              <div>
                <h3 className="font-bold text-gray-950 mb-1">Notes</h3>
                <p className="whitespace-pre-line">{q.notes}</p>
              </div>
            )}
            {q.terms && (
              <div>
                <h3 className="font-bold text-gray-950 mb-1">Terms</h3>
                <p className="whitespace-pre-line">{q.terms}</p>
              </div>
            )}
          </div>
          <div className="w-full md:w-72 text-sm space-y-2">
            {Number(q.discountTotal) > 0 && (
              <div className="flex justify-between text-gray-600"><span>Discount</span><span>−{money(q.discountTotal)}</span></div>
            )}
            {Number(q.taxTotal) > 0 && <div className="flex justify-between text-gray-600"><span>Tax</span><span>{money(q.taxTotal)}</span></div>}
            <div className="flex justify-between border-t-2 border-gray-950 pt-2 text-lg font-bold text-gray-950" data-testid="quote-total">
              <span>Quotation Total</span>
              <span>{money(q.total)}</span>
            </div>
          </div>
        </div>
      </div>

      {(raw || canWhole) && <CompactInvoicePrint inv={printable} company={company} settings={printSettings} quote={{ validUntil: q.validUntil, terms: q.terms }} raw={raw} />}
      {/* the browser's own Print (Ctrl+P) never gives a role without "Print whole quotation" the full copy */}
      {!canWhole && !raw && (
        <p className="hidden print-only" data-testid="no-whole-print">
          {canRaw ? 'Use the Raw print button to print this quotation.' : "Your role can't print quotations."}
        </p>
      )}
      {(raw ? raw.watermark : canWhole) && <PrintWatermark doc="quotation" />}

      <EmailInvoiceModal kind="quote" invoice={emailing ? q : null} onClose={() => setEmailing(false)} onSent={load} />
      {decide && <DecideModal decide={decide} quote={q} toInvoice={mayConvert} onClose={() => setDecide(null)}
        onDone={(d) => (d === 'rejected' ? navigate('/admin/quotations') : d === 'approved' && mayConvert ? navigate(`/admin/invoices/create-invoice?fromQuote=${id}`) : load())} />}
    </div>
  );
}
