import { useEffect, useRef, useState } from 'react';
import { Link, useNavigate } from 'react-router';
import { toast } from 'react-toastify';
import { Check, CreditCard, Download, Eye, FileSpreadsheet, Info, SquarePen, Trash2, Upload } from 'lucide-react';
import { api } from '../api.js';
import { CustomerLicencesEditor } from '../components/Licences.jsx';
import { useAuth, useMoney } from '../auth.jsx';
import {
  Avatar, CancelButton, ConfirmModal, DateInput, Field, ListToolbar, Modal, PageHeader, Pagination, Row, SubmitButton, Table, TableState, Toggle, inputCls,
} from '../components/ui.jsx';
import { useList } from '../components/useList.js';
import { NarrowSearch, SearchFirst, searchTooShort } from '../components/SearchFirst.jsx';
import { BANK_ACCOUNT, BANK_TYPE_ERROR, CUSTOMER_METHODS, ClearanceFields, MethodButtons, needsClearing, paymentSummary, usePaymentSettings } from '../components/PaymentMethods.jsx';
import { fileToCsv, downloadCustomersTemplate } from '../spreadsheet.js';

export const PRICE_LEVELS = [
  { value: 'selling', label: 'Selling Price' },
  { value: 'top_customer', label: 'Top Customer Price' },
  { value: 'jobber', label: 'Jobber Price' },
];
const levelLabel = (v) => PRICE_LEVELS.find((l) => l.value === v)?.label || v;
const EMPTY = {
  name: '', company: '', email: '', phone: '', address: '', taxNumber: '', priceLevel: 'selling', notes: '', status: true,
  creditLimitType: 'none', creditLimitValue: null,
  balanceEmails: true,
  licences: [],
};
const LIMIT_TYPES = [
  { value: 'none', label: 'No limit' },
  { value: 'invoice_count', label: 'Max unpaid invoices' },
  { value: 'amount', label: 'Max amount owed' },
];
const round2 = (n) => Math.round(n * 100) / 100;
const btnCls =
  'border border-gray-300 bg-white hover:bg-gray-100 text-gray-700 px-2 py-1 rounded-md shadow-sm cursor-pointer flex items-center gap-2 text-sm';

export function UpdateBalanceModal({ isOpen, onClose, customer, onDone, invoice }) {
  const money = useMoney();
  // what the customer was invoiced and has paid in all is not sent without "See full invoice and customer lists"
  const seesInvoiceTotals = useAuth().can('full_lists');
  const [amount, setAmount] = useState('');
  const [paymentMethod, setPaymentMethod] = useState('cash');
  const [reference, setReference] = useState('');
  const [paymentDate, setPaymentDate] = useState(() => new Date().toLocaleDateString('en-CA'));
  const [notes, setNotes] = useState('');
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState('');
  const [fresh, setFresh] = useState(null);
  const [bankName, setBankName] = useState('');
  const [chequeDate, setChequeDate] = useState('');
  const settings = usePaymentSettings();

  // Always show the customer's live total owed (the list row may be stale).
  useEffect(() => {
    if (!isOpen || !customer?.id) return;
    setFresh(null);
    setAmount('');
    setReference('');
    setBankName('');
    setChequeDate('');
    setNotes('');
    setError('');
    setPaymentMethod('cash');
    api.get(`/customers/${customer.id}/balance`).then((r) => setFresh(r.data.totals)).catch(() => {});
  }, [isOpen, customer?.id]);

  if (!customer) return null;
  const totals = fresh || customer.totals || {};
  const balance = round2(totals.balance || 0);
  const credit = round2(totals.creditBalance || 0);
  const numAmount = Number(amount) || 0;
  const remainingAfter = Math.max(0, round2(balance - numAmount));
  const extra = Math.max(0, round2(numAmount - balance));
  const method = CUSTOMER_METHODS.find((m) => m.id === paymentMethod);
  const waits = needsClearing(paymentMethod, settings);

  const handleSubmit = async (e) => {
    e.preventDefault();
    if (!numAmount || numAmount <= 0) {
      setError('Please enter an amount greater than 0');
      return;
    }
    if (paymentMethod === BANK_ACCOUNT) {
      setError(BANK_TYPE_ERROR);
      return;
    }
    setSaving(true);
    setError('');
    try {
      const { data } = await api.post(`/customers/${customer.id}/payments`, {
        amount: numAmount,
        paymentMethod,
        reference,
        paymentDate,
        notes,
        invoiceId: invoice?.id || null,
        bankName: paymentMethod === 'check' ? bankName : '',
        chequeDate: paymentMethod === 'check' ? chequeDate : '',
      });
      toast.success(`Payment of ${money(numAmount)} recorded. ${paymentSummary(data, money)}`, { autoClose: data?.pending ? 6000 : 3000 });
      onDone?.();
      onClose();
    } catch (err) {
      setError(err.message || 'Failed to record payment');
    } finally {
      setSaving(false);
    }
  };

  return (
    <Modal isOpen={isOpen} onClose={onClose} title={`Receive Payment · ${customer.name}`}>
      <form onSubmit={handleSubmit} className="space-y-4">
        <div className={`grid ${seesInvoiceTotals ? 'grid-cols-3' : 'grid-cols-1'} gap-2 bg-gray-50 p-3 rounded-xl border border-gray-200 text-center`}>
          {seesInvoiceTotals && (
            <>
              <div>
                <p className="text-[11px] font-semibold uppercase text-gray-500">Invoices Total</p>
                <p className="text-sm font-bold text-gray-900 mt-0.5">{money(totals.total || 0)}</p>
              </div>
              <div>
                <p className="text-[11px] font-semibold uppercase text-emerald-600">Total Paid</p>
                <p className="text-sm font-bold text-emerald-600 mt-0.5">{money(totals.paid || 0)}</p>
              </div>
            </>
          )}
          <div>
            <p className="text-[11px] font-semibold uppercase text-rose-600">Total Owed</p>
            <p className="text-lg font-bold text-rose-600 leading-tight">{fresh ? money(balance) : '…'}</p>
          </div>
        </div>
        {credit > 0 && (
          <p className="text-xs text-emerald-700 bg-emerald-50 border border-emerald-200 rounded-md px-2.5 py-1.5">
            {money(credit)} credit on account (already taken off the total owed; used by the next invoice).
          </p>
        )}

        {error && <p className="text-sm font-medium text-red-600 bg-red-50 p-2.5 rounded border border-red-200">{error}</p>}

        <div>
          <label className="block text-xs font-semibold text-gray-700 mb-1.5">Payment Method</label>
          <MethodButtons methods={CUSTOMER_METHODS} value={paymentMethod} onChange={(v) => { setPaymentMethod(v); if (error === BANK_TYPE_ERROR) setError(''); }} />
        </div>

        <Field label="Amount Received" required>
          <div className="space-y-1.5">
            <div className="relative">
              <span className="absolute left-3 top-1/2 -translate-y-1/2 text-gray-400 font-semibold">$</span>
              <input
                type="number"
                step="0.01"
                min="0.01"
                required
                autoFocus
                placeholder="0.00"
                value={amount}
                onChange={(e) => { setAmount(e.target.value); setError(''); }}
                className={`${inputCls} pl-7 pr-36 text-base font-semibold text-gray-900`}
              />
              {balance > 0 && (
                <button
                  type="button"
                  onClick={() => { setAmount(String(balance)); setError(''); }}
                  className="absolute right-2 top-1/2 -translate-y-1/2 px-2 py-1 text-xs font-medium text-purple-700 bg-purple-50 hover:bg-purple-100 border border-purple-200 rounded cursor-pointer transition-colors"
                >
                  Pay All Owed ({money(balance)})
                </button>
              )}
            </div>
            {numAmount > 0 && (
              <p className="text-xs text-gray-600">
                Total owed after payment:{' '}
                <strong className={remainingAfter > 0 ? 'text-red-600' : 'text-emerald-600'}>{money(remainingAfter)}</strong>
                {extra > 0 && (
                  <span className="text-purple-700 font-semibold ml-1">· {money(extra)} extra kept as credit for the next invoice</span>
                )}
              </p>
            )}
          </div>
        </Field>

        <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
          {method?.ref ? (
            <Field label={method.ref}>
              <input type="text" maxLength={200} placeholder={method.ph} value={reference} onChange={(e) => setReference(e.target.value)} className={inputCls} />
            </Field>
          ) : <div className="hidden sm:block" />}
          <Field label="Payment Date">
            <DateInput required value={paymentDate} onChange={setPaymentDate} aria-label="Payment date" />
          </Field>
        </div>

        <ClearanceFields method={paymentMethod} settings={settings} bankName={bankName} onBankName={setBankName} chequeDate={chequeDate} onChequeDate={setChequeDate} />

        <Field label="Notes (optional)">
          <input type="text" maxLength={500} placeholder="Notes" value={notes} onChange={(e) => setNotes(e.target.value)} className={inputCls} />
        </Field>

        <div className="bg-blue-50 border border-blue-200 rounded-md p-2.5 text-xs text-blue-800 flex items-start gap-2">
          <Info size={15} className="text-blue-600 shrink-0 mt-0.5" />
          <span>
            {invoice ? `Pays ${invoice.invoiceNumber} first, then` : 'Pays'} the oldest unpaid invoices first. Anything paid over the total
            owed is kept as credit and taken off the customer's next invoice automatically.
          </span>
        </div>

        <div className="flex justify-end gap-2 pt-2">
          <CancelButton onClick={onClose} />
          <button
            type="submit"
            disabled={saving}
            className="px-4 py-2 text-sm font-medium text-white bg-purple-600 hover:bg-gray-950 rounded-md shadow-sm cursor-pointer disabled:opacity-70 transition-colors flex items-center gap-1.5"
          >
            {saving ? 'Processing...' : `${waits ? 'Record as Pending' : 'Record Payment'}${numAmount > 0 ? ` (${money(numAmount)})` : ''}`}
          </button>
        </div>
      </form>
    </Modal>
  );
}

export function CustomerImportModal({ isOpen, onClose, onDone }) {
  const { can } = useAuth();
  const fileRef = useRef(null);
  const [file, setFile] = useState(null);
  const [csv, setCsv] = useState('');
  const [mode, setMode] = useState('skip');
  const [preview, setPreview] = useState(null);
  const [busy, setBusy] = useState(false);

  const reset = () => {
    setFile(null); setCsv(''); setPreview(null); setMode('skip');
    if (fileRef.current) fileRef.current.value = '';
  };
  const close = () => (reset(), onClose());

  const run = async (text, m, dryRun) => {
    const blob = new Blob([text], { type: 'text/csv' });
    return api.send('POST', `/customers/import?mode=${m}${dryRun ? '&dryRun=1' : ''}`, blob);
  };

  const check = async (f, m = mode) => {
    setBusy(true);
    setPreview(null);
    try {
      const text = f === file && csv ? csv : await fileToCsv(f);
      setCsv(text);
      setPreview((await run(text, m, true)).data);
    } catch (e) {
      toast.error(e.message);
    } finally {
      setBusy(false);
    }
  };

  const confirm = async () => {
    setBusy(true);
    try {
      const r = await run(csv, mode, false);
      toast.success(r.message);
      onDone();
      close();
    } catch (e) {
      toast.error(e.message);
    } finally {
      setBusy(false);
    }
  };

  const willWrite = preview ? preview.created + preview.updated : 0;
  return (
    <Modal isOpen={isOpen} onClose={close} title="Import Customers" size="3xl">
      <div className="space-y-4 text-sm text-gray-700">
        <div className="p-3 bg-gray-50 border border-gray-200 rounded-md space-y-1">
          <p>
            Upload a <b>CSV</b> or <b>Excel (.xlsx)</b> file. The first row must be column headings. Recognised columns:{' '}
            <b>Name</b> (required, or First Name + Last Name), Company, Email, Phone, Address, Tax Number, Price Level (Selling / Top Customer / Jobber), Notes, Status.
          </p>
          <p>Existing customers are matched by email (or by name + phone when there is no email). Up to 5,000 rows per file.</p>
          <button type="button" onClick={downloadCustomersTemplate} className="text-purple-600 hover:underline cursor-pointer inline-flex items-center gap-1 font-medium mt-1">
            <Download size={14} /> Download template (.csv)
          </button>
        </div>

        <input
          ref={fileRef}
          type="file"
          accept=".csv,.xlsx,text/csv,application/vnd.openxmlformats-officedocument.spreadsheetml.sheet"
          onChange={(e) => {
            const f = e.target.files?.[0];
            setFile(f || null);
            setCsv('');
            if (f) check(f);
          }}
          className="block w-full text-sm file:mr-3 file:py-2 file:px-3 file:rounded-md file:border-0 file:bg-purple-600 file:text-white file:cursor-pointer"
        />

        <fieldset className="space-y-1">
          <legend className="font-medium text-gray-600 mb-1">If the customer already exists</legend>
          <label className="flex items-center gap-2 cursor-pointer">
            <input type="radio" name="imp-mode" checked={mode === 'skip'} onChange={() => (setMode('skip'), file && check(file, 'skip'))} />
            Skip it (keep the existing customer unchanged)
          </label>
          <label className={`flex items-center gap-2 ${can('customers', 'edit') ? 'cursor-pointer' : 'opacity-50'}`}>
            <input
              type="radio"
              name="imp-mode"
              disabled={!can('customers', 'edit')}
              checked={mode === 'update'}
              onChange={() => (setMode('update'), file && check(file, 'update'))}
            />
            Update it with the file's values (blank cells keep the current value)
          </label>
        </fieldset>

        {busy && !preview && <p className="text-gray-500">Checking file…</p>}
        {preview && (
          <div className="space-y-3">
            <div className="grid grid-cols-2 sm:grid-cols-4 gap-2">
              {[
                ['New', preview.created, 'text-emerald-700'],
                ['Update', preview.updated, 'text-blue-700'],
                ['Skip', preview.skipped, 'text-gray-600'],
                ['Errors', preview.failed, preview.failed ? 'text-red-600' : 'text-gray-600'],
              ].map(([l, n, c]) => (
                <div key={l} className="border border-gray-200 rounded-md p-2 text-center">
                  <p className={`text-xl font-bold ${c}`}>{n}</p>
                  <p className="text-xs text-gray-500">{l}</p>
                </div>
              ))}
            </div>
            {preview.ignoredColumns.length > 0 && (
              <p className="text-xs text-amber-700">Ignored columns (not recognised): {preview.ignoredColumns.join(', ')}</p>
            )}
            {preview.preview.length > 0 && (
              <div className="overflow-x-auto border border-gray-200 rounded-md">
                <p className="px-2 py-1 text-xs font-semibold text-gray-500 bg-gray-50">First rows as they will be saved</p>
                <table className="w-full text-xs">
                  <thead className="bg-gray-50 text-gray-600">
                    <tr>{['Name', 'Company', 'Email', 'Phone', 'Price Level'].map((h) => <th key={h} className="text-left px-2 py-1">{h}</th>)}</tr>
                  </thead>
                  <tbody>
                    {preview.preview.map((c, i) => (
                      <tr key={i} className="border-t border-gray-100">
                        <td className="px-2 py-1">{c.name}</td><td className="px-2 py-1">{c.company}</td><td className="px-2 py-1">{c.email}</td>
                        <td className="px-2 py-1">{c.phone}</td><td className="px-2 py-1">{levelLabel(c.priceLevel)}</td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              </div>
            )}
            {preview.errors.length > 0 && (
              <div className="border border-red-200 rounded-md max-h-48 overflow-y-auto">
                <p className="px-2 py-1 text-xs font-semibold text-red-700 bg-red-50">
                  These rows will be skipped{preview.failed > preview.errors.length ? ` (first ${preview.errors.length} of ${preview.failed} shown)` : ''}
                </p>
                <table className="w-full text-xs">
                  <tbody>
                    {preview.errors.map((e) => (
                      <tr key={e.row} className="border-t border-red-100">
                        <td className="px-2 py-1 whitespace-nowrap text-gray-500">Row {e.row}</td>
                        <td className="px-2 py-1">{e.name || '—'}</td>
                        <td className="px-2 py-1 text-red-700">{e.message}</td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              </div>
            )}
          </div>
        )}

        <div className="flex justify-end gap-2">
          <CancelButton onClick={close} />
          <SubmitButton type="button" mode="create" isLoading={busy && Boolean(preview)} isDisabled={!preview || !willWrite || busy} onClick={confirm} icon={<Upload size={14} />}>
            {preview ? `Import ${willWrite} customer${willWrite === 1 ? '' : 's'}` : 'Import'}
          </SubmitButton>
        </div>
      </div>
    </Modal>
  );
}

// Share of the customer's credit limit in use (amount owed, or open invoices against the count limit).
function CreditUsed({ percent }) {
  if (percent == null) return <span className="text-gray-400" title="No credit limit">—</span>;
  const tone = percent >= 100 ? 'bg-red-600' : percent >= 90 ? 'bg-amber-500' : 'bg-emerald-600';
  const text = percent >= 100 ? 'text-red-600 font-semibold' : percent >= 90 ? 'text-amber-700 font-semibold' : 'text-gray-700';
  return (
    <span className="block min-w-20" data-testid="credit-used">
      <span className={text}>{percent}%</span>
      <span className="block h-1.5 mt-1 rounded bg-gray-200 overflow-hidden">
        <span className={`block h-full ${tone}`} style={{ width: `${Math.min(100, percent)}%` }} />
      </span>
    </span>
  );
}

export default function Customers() {
  // a Location Manager given Customers gets who they are: no totals, balances, credit or payments
  const { can, seesPrices } = useAuth();
  const navigate = useNavigate();
  const money = useMoney();
  const list = useList('/customers', 'customers', ['credit']);
  // without "See full invoice and customer lists": nothing listed until enough is typed, and no
  // Invoices Total / Paid columns (the server leaves them out)
  const fullLists = can('full_lists');
  const searchFirst = !fullLists && searchTooShort(list.search);
  const [editing, setEditing] = useState(null);
  const [errors, setErrors] = useState({});
  const [saving, setSaving] = useState(false);
  const [toDelete, setToDelete] = useState(null);
  const [deleting, setDeleting] = useState(false);
  const [importing, setImporting] = useState(false);
  const [payingCustomer, setPayingCustomer] = useState(null);

  // Recording a payment needs more than view access (the server checks the same).
  const canTakePayment = seesPrices && (can('customers', 'edit') || can('invoices', 'edit') || can('invoices', 'create'));
  const actions = [
    canTakePayment && { label: 'Update Balance', icon: <CreditCard size={14} />, onClick: (c) => setPayingCustomer(c) },
    can('invoices', 'view') && { label: 'View Invoices', icon: <Eye size={14} />, onClick: (c) => navigate(`/admin/customers/${c.id}`) },
    can('customers', 'edit') && { label: 'Edit', icon: <SquarePen size={14} />, onClick: (c) => (setErrors({}), setEditing({ ...EMPTY, ...c, licences: undefined })) },
    can('customers', 'delete') && { label: 'Delete', icon: <Trash2 size={14} />, onClick: setToDelete },
  ].filter(Boolean);
  const headers = ['#', 'Customer', 'Contact', 'Price Level', ...(seesPrices ? [...(fullLists ? ['Invoices Total', 'Paid'] : []), 'Owed', 'Credit Used', 'Update Balance'] : []), 'Status'];
  if (actions.length) headers.push('Actions');
  const set = (k) => (e) => setEditing((c) => ({ ...c, [k]: e.target.value }));

  // the customer's licences, loaded when an existing customer is opened for editing
  const editingId = editing?.id;
  useEffect(() => {
    if (!editingId) return;
    api.get(`/customers/${editingId}/licences`)
      .then((r) => setEditing((c) => (c && c.id === editingId && c.licences === undefined ? { ...c, licences: r.data } : c)))
      .catch(() => setEditing((c) => (c && c.id === editingId && c.licences === undefined ? { ...c, licences: [] } : c)));
  }, [editingId]);

  const save = async (e) => {
    e.preventDefault();
    setSaving(true);
    setErrors({});
    try {
      const { id, createdAt, totals, licences, ...body } = editing;
      const withLicences = licences && can('customer_licences', 'edit');
      // a half-filled licence row is pointed out before anything is saved
      const filled = withLicences ? licences.map((l, i) => [l, i]).filter(([l]) => l.licenceTypeId || String(l.licenceNumber || '').trim()) : [];
      const rowErrors = {};
      for (const [l, i] of filled) {
        if (!l.licenceTypeId) rowErrors[i] = { ...rowErrors[i], licenceTypeId: 'Choose the licence type' };
        if (!String(l.licenceNumber || '').trim()) rowErrors[i] = { ...rowErrors[i], licenceNumber: 'Enter the licence number' };
      }
      if (Object.keys(rowErrors).length) {
        setErrors({ licences: rowErrors });
        const [at, errs] = Object.entries(rowErrors)[0];
        toast.error(`Licence ${Number(at) + 1}: ${Object.values(errs).join(', ').toLowerCase()}`);
        return;
      }
      let savedId = id;
      if (id) await api.put(`/customers/${id}`, body);
      else savedId = (await api.post('/customers', body)).data.id;
      // licences are saved separately (Customer licences right); a problem there keeps the form open
      if (withLicences) {
        const rows = filled.map(([l]) => ({ licenceTypeId: l.licenceTypeId, licenceNumber: l.licenceNumber, expiryDate: l.expiryDate || null, notes: l.notes || '' }));
        try {
          await api.put(`/customers/${savedId}/licences`, { licences: rows });
        } catch (err) {
          // "licences.2.expiryDate" → the third filled row → its place on the form
          const mapped = {};
          for (const [k, msg] of Object.entries(err.errors || {})) {
            const m = /^licences\.(\d+)\.(\w+)$/.exec(k);
            const at = m && filled[Number(m[1])]?.[1];
            if (at != null) mapped[at] = { ...mapped[at], [m[2]]: msg };
          }
          setErrors(Object.keys(mapped).length ? { licences: mapped } : {});
          setEditing((c) => ({ ...c, id: savedId }));
          toast.error(`Customer saved, but the licences were not: ${Object.keys(mapped).length ? 'fix the highlighted licence rows' : err.message}`);
          list.reload();
          return;
        }
      }
      toast.success(id ? 'Customer updated successfully' : 'Customer added successfully');
      setEditing(null);
      list.reload();
    } catch (err) {
      setErrors(err.errors || {});
      toast.error(err.message);
    } finally {
      setSaving(false);
    }
  };

  const toggle = async (c, status) => {
    try {
      await api.patch(`/customers/${c.id}/status`, { status });
      toast.success('Customer status updated successfully');
      list.reload();
    } catch (e) {
      toast.error(e.message);
    }
  };

  const remove = async () => {
    setDeleting(true);
    try {
      await api.del(`/customers/${toDelete.id}`);
      toast.success('Customer deleted successfully');
      setToDelete(null);
      list.reload();
    } catch (e) {
      toast.error(e.message);
    } finally {
      setDeleting(false);
    }
  };

  return (
    <div className="space-y-4">
      <PageHeader title="Customers" actionLabel={can('customers', 'create') && 'New Customer'} onAction={() => (setErrors({}), setEditing({ ...EMPTY }))}>
        {can('import_export') && fullLists && (
          <a href="/api/customers/export" className={btnCls}>
          <FileSpreadsheet size={14} /> Export
        </a>
        )}
        {can('customers', 'create') && can('import_export', 'create') && (
          <button type="button" onClick={() => setImporting(true)} className={btnCls}>
            <Upload size={14} /> Import
          </button>
        )}
      </PageHeader>
      <ListToolbar search={list.search} onSearch={list.setSearch} placeholder="Search by name, company, email or phone..." limit={list.limit} onLimit={list.setLimit}>
        {seesPrices && (
          <select aria-label="Credit limit" value={list.filter('credit')} onChange={(e) => list.setFilter('credit', e.target.value)}
            className="border border-gray-300 px-3 py-2 rounded-md bg-white text-gray-950 focus:outline-none focus:ring-2 focus:ring-purple-600">
            <option value="">All customers</option>
            <option value="near">Over / near limit (90%+)</option>
          </select>
        )}
      </ListToolbar>
      {searchFirst && <SearchFirst what="a customer" by="the name, phone, email or address" />}
      {!searchFirst && (
        <>
          <Table headers={headers}>
            {!list.loading &&
              list.rows.map((c, i) => (
                <Row
                  key={c.id}
                  index={(list.pagination.page - 1) * list.pagination.limit + i + 1}
                  row={c}
                  columns={[
                    seesPrices ? (
                      <Link to={`/admin/customers/${c.id}`} className="hover:underline">
                        <Avatar name={c.name} sub={c.company} />
                      </Link>
                    ) : <Avatar name={c.name} sub={c.company} />,
                    <span className="block">
                      {c.email && <span className="block">{c.email}</span>}
                      {c.phone && <span className="block text-xs">{c.phone}</span>}
                      {!c.email && !c.phone && '-'}
                    </span>,
                    levelLabel(c.priceLevel),
                    ...(seesPrices ? [
                      ...(fullLists ? [
                        <span className="text-gray-950">
                          {money(c.totals?.total || 0)}
                          <span className="block text-xs text-gray-500">{c.totals?.invoiceCount || 0} invoices</span>
                        </span>,
                        <span className="text-emerald-700">{money(c.totals?.paid || 0)}</span>,
                      ] : []),
                      <span className={c.totals?.balance > 0 ? 'text-red-600 font-semibold' : 'text-gray-500'}>{money(c.totals?.balance || 0)}</span>,
                      <CreditUsed percent={c.creditUsedPercent} />,
                      <div>
                        {!canTakePayment ? (
                          <span className={`text-xs font-medium ${c.totals?.balance > 0 ? 'text-red-600' : 'text-emerald-700'}`}>{c.totals?.balance > 0 ? 'Owes' : 'Settled'}</span>
                        ) : c.totals?.balance > 0 ? (
                          <button
                            type="button"
                            onClick={() => setPayingCustomer(c)}
                            className="inline-flex items-center gap-1 px-2.5 py-1 text-xs font-semibold rounded bg-purple-600 hover:bg-gray-950 text-white shadow-sm cursor-pointer transition-colors whitespace-nowrap"
                          >
                            <CreditCard size={13} /> Update Balance
                          </button>
                        ) : (
                          <button
                            type="button"
                            onClick={() => setPayingCustomer(c)}
                            className="inline-flex items-center gap-1 px-2 py-1 text-xs font-medium rounded bg-gray-100 hover:bg-gray-200 text-gray-600 border border-gray-200 cursor-pointer transition-colors whitespace-nowrap"
                          >
                            <Check size={12} className="text-emerald-600" /> Settled
                          </button>
                        )}
                      </div>,
                    ] : []),
                    <Toggle name={`cust-${c.id}`} checked={c.status} onChange={(v) => toggle(c, v)} disabled={!can('customers', 'edit')} />,
                  ]}
                  actions={actions}
                />
              ))}
            <TableState loading={list.loading} empty={!list.rows.length} colSpan={headers.length} emptyText="No customers found." />
          </Table>
          <NarrowSearch show={list.meta.narrow} />
          <Pagination pagination={list.pagination} onPage={list.setPage} />
        </>
      )}

      <Modal isOpen={Boolean(editing)} onClose={() => setEditing(null)} title={editing?.id ? 'Edit Customer' : 'Add Customer'}>
        {editing && (
          <form onSubmit={save} className="space-y-4">
            <div className="grid grid-cols-1 md:grid-cols-2 gap-4">
              <Field label="Customer Name" required htmlFor="c-name" error={errors.name}>
                <input id="c-name" autoFocus required maxLength={200} value={editing.name} onChange={set('name')} className={inputCls} />
              </Field>
              <Field label="Company" htmlFor="c-company" error={errors.company}>
                <input id="c-company" maxLength={200} value={editing.company} onChange={set('company')} className={inputCls} />
              </Field>
              <Field label="Email" htmlFor="c-email" error={errors.email}>
                <input id="c-email" type="email" maxLength={200} value={editing.email} onChange={set('email')} className={inputCls} autoComplete="off" />
              </Field>
              <Field label="Phone" htmlFor="c-phone" error={errors.phone}>
                <input id="c-phone" maxLength={30} value={editing.phone} onChange={set('phone')} className={inputCls} />
              </Field>
              <Field label="Tax Number (TRN / VAT)" htmlFor="c-tax" error={errors.taxNumber}>
                <input id="c-tax" maxLength={50} value={editing.taxNumber} onChange={set('taxNumber')} className={inputCls} />
              </Field>
              <Field label="Default Price Level" htmlFor="c-level" error={errors.priceLevel}>
                <select id="c-level" value={editing.priceLevel} onChange={set('priceLevel')} className={`${inputCls} bg-white h-[42px]`}>
                  {PRICE_LEVELS.map((l) => <option key={l.value} value={l.value}>{l.label}</option>)}
                </select>
              </Field>
              <div className="md:col-span-2">
                <Field label="Address" htmlFor="c-address" error={errors.address}>
                  <textarea id="c-address" rows={2} maxLength={1000} value={editing.address} onChange={set('address')} className={inputCls} />
                </Field>
              </div>
              {/* Credit limit (server rules.js): an invoice that crosses it is blocked, warned or needs an admin (Settings → Sales Rules) */}
              {seesPrices && <div className="md:col-span-2 rounded-md border border-gray-200 p-3" data-testid="credit-limit">
                <p className="text-sm font-medium text-gray-700 mb-2">Credit limit</p>
                {can('customer_credit_limit', 'edit') ? (
                  <div className="flex flex-wrap items-start gap-3">
                    <div className="flex flex-wrap gap-2" role="radiogroup" aria-label="Credit limit">
                      {LIMIT_TYPES.map((t) => (
                        <label key={t.value} className={`flex items-center gap-2 rounded-md border px-3 py-1.5 text-sm cursor-pointer ${(editing.creditLimitType || 'none') === t.value ? 'border-purple-600 bg-purple-50' : 'border-gray-200'}`}>
                          <input type="radio" name="c-limit-type" checked={(editing.creditLimitType || 'none') === t.value}
                            onChange={() => setEditing((c) => ({ ...c, creditLimitType: t.value }))} className="accent-purple-600" />
                          {t.label}
                        </label>
                      ))}
                    </div>
                    {editing.creditLimitType && editing.creditLimitType !== 'none' && (
                      <Field label={editing.creditLimitType === 'amount' ? 'Most they may owe ($)' : 'Most unpaid invoices at a time'} htmlFor="c-limit-value" error={errors.creditLimitValue}>
                        <input id="c-limit-value" type="number" min={editing.creditLimitType === 'amount' ? 0.01 : 1} step={editing.creditLimitType === 'amount' ? 0.01 : 1}
                          value={editing.creditLimitValue ?? ''} onChange={(e) => setEditing((c) => ({ ...c, creditLimitValue: e.target.value === '' ? null : Number(e.target.value) }))}
                          className={`${inputCls} w-40`} />
                      </Field>
                    )}
                  </div>
                ) : (
                  <p className="text-sm text-gray-600">
                    {editing.creditLimitType === 'amount' ? `Up to ${money(editing.creditLimitValue)} owed`
                      : editing.creditLimitType === 'invoice_count' ? `Up to ${editing.creditLimitValue} unpaid invoices` : 'No limit'}
                    <span className="text-gray-400"> · set by an admin</span>
                  </p>
                )}
              </div>}
              {(can('customer_licences', 'view') || can('customer_licences', 'edit') || can('customers', 'view')) && (
                <div className="md:col-span-2 rounded-md border border-gray-200 p-3" data-testid="licences-section">
                  <p className="text-sm font-medium text-gray-700 mb-2">Licences (tobacco, vape, …)</p>
                  {editing.licences === undefined ? (
                    <p className="text-xs text-gray-500">Loading…</p>
                  ) : (
                    <CustomerLicencesEditor
                      value={editing.licences}
                      errors={errors.licences}
                      onChange={(v) => (setEditing((c) => ({ ...c, licences: v })), setErrors((er) => (er.licences ? { ...er, licences: undefined } : er)))}
                      editable={can('customer_licences', 'edit')}
                    />
                  )}
                </div>
              )}
              <div className="md:col-span-2">
                <Field label="Notes" htmlFor="c-notes" error={errors.notes}>
                  <textarea id="c-notes" rows={2} maxLength={5000} value={editing.notes} onChange={set('notes')} className={inputCls} />
                </Field>
              </div>
            </div>
            <div className="flex items-center gap-3">
              <span className="text-sm font-medium text-gray-600">Status</span>
              <Toggle name="c-status" checked={editing.status} onChange={(v) => setEditing((c) => ({ ...c, status: v }))} />
            </div>
            <div className="flex items-center gap-3" data-testid="balance-emails">
              <span className="text-sm font-medium text-gray-600">Balance emails</span>
              <Toggle name="c-balance-emails" checked={editing.balanceEmails !== false} onChange={(v) => setEditing((c) => ({ ...c, balanceEmails: v }))} />
              <span className="text-xs text-gray-500">
                {editing.balanceEmails === false
                  ? 'This customer gets no automatic emails.'
                  : editing.email?.trim()
                    ? 'Sent to the email above when the shop has them turned on in Settings.'
                    : 'Add an email address above: without one this customer gets no emails.'}
              </span>
            </div>
            <div className="flex justify-end gap-2">
              <CancelButton onClick={() => setEditing(null)} />
              <SubmitButton isLoading={saving} mode={editing.id ? 'edit' : 'create'} />
            </div>
          </form>
        )}
      </Modal>
      <CustomerImportModal isOpen={importing} onClose={() => setImporting(false)} onDone={list.reload} />
      <UpdateBalanceModal
        isOpen={Boolean(payingCustomer)}
        customer={payingCustomer}
        onClose={() => setPayingCustomer(null)}
        onDone={list.reload}
      />
      <ConfirmModal
        isOpen={Boolean(toDelete)}
        onClose={() => setToDelete(null)}
        onConfirm={remove}
        message="Are you sure you want to delete this customer?"
        isDeleting={deleting}
      />
    </div>
  );
}
