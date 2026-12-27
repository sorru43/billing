import { useContext, useEffect, useMemo, useRef, useState } from 'react';
import { createPortal } from 'react-dom';
import { Link, useNavigate, useParams, useSearchParams } from 'react-router';
import { toast } from 'react-toastify';
import { ArrowLeft, ArrowRight, ArrowRightLeft, Banknote, Building2, CheckSquare, CirclePlus, Clock, CreditCard, FileCheck, Landmark, Grid3x3, HelpCircle, Maximize2, Minimize2, Printer, Send, Smartphone, Trash2, XCircle, Zap } from 'lucide-react';
import { api } from '../api.js';
import { useAuth, useMoney, Logo } from '../auth.jsx';
import { useI18n } from '../i18n.jsx';
import { CancelButton, ConfirmModal, DateInput, Loader, Modal, SubmitButton, useDebounced } from '../components/ui.jsx';
import { needsClearing, usePaymentSettings } from '../components/PaymentMethods.jsx';
import MatrixGridModal from '../components/MatrixGridModal.jsx';
import MatrixPriceOption, { useMatrixInvoicePrice } from '../components/MatrixInvoicePrice.jsx';
import { ScanBar, ScanProblemModal, beep, useScannerKeys, useStoredFlag } from '../components/BarcodeScan.jsx';
import { ChromeContext } from '../components/Layout.jsx';
import { SalesRulePopup, CreditBar } from '../components/SalesRules.jsx';
import { BelowMinimumNote, BelowMinimumPopup, useBelowMinimum } from '../components/BelowMinimum.jsx';
import { LicenceNote } from '../components/Licences.jsx';
import { LocationSelect, useLocationOptions } from '../components/Locations.jsx';
import CompactInvoicePrint, { usePrintSettings } from '../components/CompactInvoicePrint.jsx';
import PrintWatermark from '../components/Watermark.jsx';
import FastInvoiceLayout from '../components/FastInvoice.jsx';
import { useDrafts } from '../components/useDrafts.js';
import { HeldModal, HoldButtons, LeaveModal } from '../components/HeldInvoices.jsx';

const LEVELS = [
  { value: 'selling', label: 'Selling Price', field: 'selling_price' },
  { value: 'top_customer', label: 'Top Customer Price', field: 'top_customer_price' },
  { value: 'jobber', label: 'Jobber Price', field: 'jobber_price' },
];
const today = () => new Date().toLocaleDateString('en-CA'); // YYYY-MM-DD in local time
const newRow = () => ({ key: crypto.randomUUID(), product: null, description: '', quantity: 1, rate: 0 });
const round2 = (n) => Math.round(n * 100) / 100;
// A saved / quoted line's discount (per unit, so it follows the quantity) and tax rate. The screen has no
// box for them: they come only from lines saved with them (e.g. a quotation made through the API).
const lineExtras = (it) => ({
  unitDiscount: Number(it.quantity) > 0 ? (Number(it.discount) || 0) / Number(it.quantity) : 0,
  taxRate: Number(it.taxRate) || 0,
});
const withoutCost = ({ cost, ...product }) => product;
// YYYY-MM-DD plus n days (local dates)
const addDays = (day, n) => {
  const d = new Date(`${day}T00:00:00`);
  d.setDate(d.getDate() + n);
  return d.toLocaleDateString('en-CA');
};

const fieldCls =
  'border border-gray-300 rounded-md px-4 py-2 w-full text-gray-950 focus:outline-none focus:ring-1 focus:ring-purple-600';
const smallCls =
  'p-2 h-10 w-full border text-gray-700 text-sm border-gray-200 rounded focus:outline-none focus:ring-1 focus:ring-purple-600 focus:border-purple-600';

// hideMatrix: list only sellable rows (variants by name), e.g. when receiving stock.
export function ProductPicker({ value, onPick, error, hideMatrix = false }) {
  const { t } = useI18n();
  const [q, setQ] = useState(value?.name || '');
  const [open, setOpen] = useState(false);
  const [results, setResults] = useState([]);
  // A barcode that is no product but is on the store's barcode list: what the item is.
  const [listed, setListed] = useState(null);
  const debounced = useDebounced(q, 200);
  const ref = useRef(null);
  const inputRef = useRef(null);
  const money = useMoney();
  // The list is position:fixed so the table's horizontal-scroll wrapper cannot clip it. It follows the box
  // when the page scrolls, resizes or moves under it (e.g. the credit bar loading above it on a phone), and
  // opens upward when there is too little room below.
  const [pos, setPos] = useState(null);
  useEffect(() => {
    if (!open) return;
    const place = () => {
      const r = inputRef.current?.getBoundingClientRect();
      if (!r) return;
      const vw = window.innerWidth;
      const width = Math.min(448, vw * 0.9);
      // kept inside the screen: a box near the right edge (a phone) moves the list left
      const left = Math.round(Math.max(8, Math.min(r.left, vw - width - 8)));
      const below = window.innerHeight - r.bottom - 8;
      const above = r.top - 8;
      const next = below < 160 && above > below
        ? { bottom: Math.round(window.innerHeight - r.top + 4), left, width, maxHeight: Math.round(Math.min(256, above)) }
        : { top: Math.round(r.bottom + 4), left, width, maxHeight: Math.round(Math.max(120, Math.min(256, below))) };
      setPos((old) => (old && ['top', 'bottom', 'left', 'width', 'maxHeight'].every((k) => old[k] === next[k]) ? old : next));
    };
    // The page scrolls inside the layout's own panel and things above the box load late (the credit bar):
    // while the list is open it checks every frame where its box is (cheap: one rectangle read).
    let frame = 0;
    const follow = () => {
      place();
      frame = requestAnimationFrame(follow);
    };
    follow();
    window.addEventListener('resize', place);
    return () => {
      cancelAnimationFrame(frame);
      window.removeEventListener('resize', place);
    };
  }, [open]);

  useEffect(() => setQ(value?.name || ''), [value]);
  // A matrix pick opens the grid and may leave this row's product unchanged (top-up or cancel),
  // so the box would keep showing the search text: put the row's own product name back.
  // The same goes for a product merged into an existing line (onPick returns true): this row is unchanged.
  const pick = (p) => {
    const merged = onPick(p);
    setOpen(false);
    setListed(null);
    if (p.isMatrix || merged) setQ(value?.name || '');
  };
  useEffect(() => {
    if (!open) return;
    api.get('/products/search', { q: debounced })
      .then((r) => setResults(hideMatrix ? r.data.filter((p) => !p.isMatrix) : r.data))
      .catch(() => setResults([]));
  }, [debounced, open]);
  useEffect(() => {
    const close = (e) => ref.current && !ref.current.contains(e.target) && setOpen(false);
    document.addEventListener('mousedown', close);
    return () => document.removeEventListener('mousedown', close);
  }, []);

  return (
    <div className="relative w-full" ref={ref}>
      <input autoComplete="off"
        ref={inputRef}
        className={`${smallCls} ${error ? 'border-red-500' : ''}`}
        placeholder="Search name or scan barcode..."
        value={q}
        onFocus={() => setOpen(true)}
        onChange={(e) => {
          setQ(e.target.value);
          setOpen(true);
          setListed(null);
        }}
        onKeyDown={async (e) => {
          // Barcode scanners type the code and press Enter: pick an exact match straight away.
          if (e.key === 'Enter') {
            e.preventDefault();
            const code = q.trim();
            const r = await api.get('/products/search', { q }).catch(() => null);
            const found = (r?.data || []).filter((p) => !hideMatrix || !p.isMatrix);
            // A 12-digit UPC and its 13-digit EAN form (leading 0) are the same code.
            const bare = (c) => String(c).replace(/^0+/, '');
            const exact = found.find((p) => p.barcode && (p.barcode === code || (/^\d+$/.test(code) && bare(p.barcode) === bare(code))))
              || (found.length === 1 ? found[0] : null);
            if (exact) pick(exact);
            else if (!found.length && /^[0-9]{6,14}$/.test(code)) {
              // Not a product: the barcode list may still know it. Users without scan access just get nothing.
              const s = await api.get('/products/scan', { code }).catch(() => null);
              setListed(s?.data?.listed || null);
              if (s?.data?.listed) setOpen(false); // the empty "No products found" list would cover the note
            }
          }
        }}
      />
      {listed && (
        <p className="mt-1 text-xs text-purple-700">
          {t('scan.not_in_products', 'Not in your products')}: <span className="font-semibold">{listed.name}</span>
          {[listed.brand, listed.size].filter(Boolean).length > 0 && <span className="text-gray-500"> · {[listed.brand, listed.size].filter(Boolean).join(' · ')}</span>}
          <span className="text-gray-500"> ({t('scan.from_list', 'from your barcode list')})</span>
        </p>
      )}
      {open && pos && (
        <div
          style={{ top: pos.top, bottom: pos.bottom, left: pos.left, width: pos.width, maxHeight: pos.maxHeight }}
          className="fixed z-30 bg-white border border-gray-200 rounded-md shadow-lg overflow-y-auto"
          data-testid="product-list"
        >
          {results.length === 0 && <p className="px-3 py-2 text-sm text-gray-500">No products found</p>}
          {results.map((p) => (
            <button
              type="button"
              key={p.id}
              onClick={() => pick(p)}
              className="w-full text-left px-3 py-2 text-sm hover:bg-gray-100 flex justify-between gap-3 cursor-pointer"
            >
              <span>
                <span className="text-gray-950 font-medium">{p.name}</span>
                {p.isMatrix && <span className="block text-xs text-gray-500">Matrix · {p.attributes.join(' × ')}</span>}
                {p.barcode && <span className="block text-xs text-gray-500">{p.barcode}</span>}
              </span>
              {p.isMatrix ? (
                <span className="text-xs whitespace-nowrap text-purple-600 font-semibold flex items-center gap-1">
                  <Grid3x3 size={12} /> {p.variantCount} variants · {p.quantity} in stock
                </span>
              ) : (
                <span className={`text-xs whitespace-nowrap ${p.quantity <= 0 ? 'text-red-600' : 'text-gray-500'}`}>
                  {p.quantity} in stock · {money(p.selling_price)}
                </span>
              )}
            </button>
          ))}
        </div>
      )}
      {error && <p className="text-xs text-red-600 mt-1">{error}</p>}
    </div>
  );
}

// Search saved customers and fill the Bill To block (and their default price level) in one click.
// inputRef, className, placeholder: the Fast invoice page puts the box in its Bill To card (F2 focuses it).
function CustomerPicker({ onPick, inputRef, className = 'relative sm:col-span-2', placeholder = 'Search saved customers by name, company, email or phone...' }) {
  const [q, setQ] = useState('');
  const [open, setOpen] = useState(false);
  const [results, setResults] = useState([]);
  const debounced = useDebounced(q, 200);
  const ref = useRef(null);
  // without "See full invoice and customer lists" the server offers no customers before a search
  const typeFirst = !useAuth().can('full_lists') && !q.trim();

  useEffect(() => {
    if (!open) return;
    api.get('/customers/options', { search: debounced }).then((r) => setResults(r.data)).catch(() => setResults([]));
  }, [debounced, open]);
  useEffect(() => {
    const close = (e) => ref.current && !ref.current.contains(e.target) && setOpen(false);
    document.addEventListener('mousedown', close);
    return () => document.removeEventListener('mousedown', close);
  }, []);

  return (
    <div className={className} ref={ref}>
      <input autoComplete="off"
        ref={inputRef}
        className={smallCls}
        placeholder={placeholder}
        value={q}
        onFocus={() => setOpen(true)}
        onChange={(e) => (setQ(e.target.value), setOpen(true))}
      />
      {open && (
        <div className="absolute z-30 mt-1 w-full bg-white border border-gray-200 rounded-md shadow-lg max-h-64 overflow-y-auto">
          {results.length === 0 && (
            <p className="px-3 py-2 text-sm text-gray-500">
              {typeFirst ? 'Type a name or phone to find a saved customer' : 'No saved customers found — type the details below'}
            </p>
          )}
          {results.map((c) => (
            <button
              type="button"
              key={c.id}
              onClick={() => (onPick(c), setQ(''), setOpen(false))}
              className="w-full text-left px-3 py-2 text-sm hover:bg-gray-100 cursor-pointer"
            >
              <span className="text-gray-950 font-medium">{c.name}</span>
              {c.company && <span className="text-gray-500"> · {c.company}</span>}
              {(c.email || c.phone) && <span className="block text-xs text-gray-500">{[c.email, c.phone].filter(Boolean).join(' · ')}</span>}
            </button>
          ))}
        </div>
      )}
    </div>
  );
}

// customerId: the saved customer picked for this invoice, if any. Money above the total is then kept
// on their account (older bills, then credit) instead of being change, and the footer says so.
// Checks and bank wires (Settings → Payments) are saved as pending: the invoice counts them as paid
// only once someone marks them cleared, so the footer shows them apart from the money received now.
export function InvoicePaymentSection({ total, payment, setPayment, money, customerId }) {
  const { t } = useI18n();
  const settings = usePaymentSettings();
  const cashVal = Number(payment.cash) || 0;
  const checkVal = Number(payment.check) || Number(payment.cheque) || 0;
  const zelleVal = Number(payment.zelle) || 0;
  const wireVal = Number(payment.wire) || 0;
  const achVal = Number(payment.ach) || 0;
  const cardVal = Number(payment.card) || 0;
  const otherVal = Number(payment.other) || 0;
  const byMethod = { cash: cashVal, check: checkVal, zelle: zelleVal, bank_transfer: wireVal, ach: achVal, card: cardVal, other: otherVal };
  const totalPaid = payment.isNotPaid ? 0 : round2(cashVal + checkVal + zelleVal + wireVal + achVal + cardVal + otherVal);
  const pendingVal = payment.isNotPaid
    ? 0
    : round2(Object.entries(byMethod).filter(([m]) => needsClearing(m, settings)).reduce((a, [, v]) => a + v, 0));
  const clearedNow = round2(totalPaid - pendingVal);
  const remaining = Math.max(0, round2(total - totalPaid)); // not entered yet
  const dueAfter = Math.max(0, round2(total - clearedNow)); // what the invoice owes once saved

  const handleFull = (method) => {
    const currentMethodVal = method === 'check' ? checkVal : Number(payment[method]) || 0;
    const amountToPut = String(remaining > 0 ? round2(currentMethodVal + remaining) : total);
    // The Check box keeps "check" and the older "cheque" key equal (the server reads either).
    setPayment((p) => ({
      ...p,
      isNotPaid: false,
      [method]: amountToPut,
      ...(method === 'check' ? { cheque: amountToPut } : {}),
    }));
  };

  const handleNotPaid = () => {
    setPayment({ ...EMPTY_PAYMENT, isNotPaid: true });
  };

  const isUnpaid = payment.isNotPaid || totalPaid === 0;
  const fullBtn = (method) => (
    <button
      type="button"
      onClick={() => handleFull(method)}
      className="text-[11px] font-semibold text-purple-700 bg-purple-50 hover:bg-purple-100 border border-purple-200 px-2 py-0.5 rounded cursor-pointer transition-colors"
    >
      {t('inv.full', 'Full')} ({money(remaining > 0 ? remaining : total)})
    </button>
  );
  const pendingTag = (method) =>
    needsClearing(method, settings) && (
      <span className="ml-1 inline-flex items-center gap-0.5 text-[10px] font-semibold text-amber-800 bg-amber-100 px-1.5 py-0.5 rounded">
        <Clock size={10} /> {t('pay.pending_until_cleared', 'pending until cleared')}
      </span>
    );
  const amountInput = (value, onChange, label) => (
    <div className="relative">
      <span className="absolute left-3 top-1/2 -translate-y-1/2 text-gray-400 font-bold text-sm">$</span>
      <input autoComplete="off"
        type="number"
        step="0.01"
        min="0"
        placeholder="0.00"
        aria-label={label}
        value={value}
        onChange={(e) => onChange(e.target.value)}
        className="w-full pl-7 pr-3 py-1.5 bg-white border border-gray-300 rounded-md text-sm font-bold text-gray-900 focus:outline-none focus:ring-1 focus:ring-purple-600"
      />
    </div>
  );
  const textInput = (value, onChange, placeholder, label = placeholder) => (
    <input autoComplete="off"
      type="text"
      maxLength={100}
      placeholder={placeholder}
      aria-label={label}
      value={value || ''}
      onChange={(e) => onChange(e.target.value)}
      className="w-full px-2.5 py-1.5 bg-white border border-gray-300 rounded-md text-xs text-gray-900 focus:outline-none focus:ring-1 focus:ring-purple-600"
    />
  );
  const set = (fields) => setPayment((p) => ({ ...p, isNotPaid: false, ...fields }));
  const box = (on, tone) => `p-2.5 rounded-lg border transition-all ${on ? `${tone} ring-1` : 'bg-gray-50/70 border-gray-200'}`;

  return (
    <div className="bg-white p-4 rounded-xl border border-gray-200 shadow-2xs space-y-3">
      {/* Header matching handwritten sketch: Payment and [Not Paid] */}
      <div className="flex items-center justify-between pb-2 border-b border-gray-100">
        <div>
          <span className="text-base font-bold text-gray-900">{t('inv.payment', 'Payment')}</span>
          <span className="text-xs text-gray-500 ml-2 hidden sm:inline">{t('inv.select_method_amount', '(Select method & amount)')}</span>
        </div>
        <button
          type="button"
          onClick={handleNotPaid}
          className={`px-3 py-1.5 text-xs font-semibold rounded-lg border transition-all cursor-pointer flex items-center gap-1.5 ${
            isUnpaid
              ? 'bg-amber-100 border-amber-400 text-amber-900 ring-2 ring-amber-400 font-bold'
              : 'bg-white border-gray-300 text-gray-700 hover:bg-gray-100'
          }`}
        >
          <XCircle size={14} className={isUnpaid ? 'text-amber-700' : 'text-gray-400'} />
          {t('inv.not_paid', 'Not Paid')}
        </button>
      </div>

      <div className="space-y-2">
        {/* Cash */}
        <div className={box(cashVal > 0, 'bg-emerald-50/50 border-emerald-300 ring-emerald-300')}>
          <div className="flex items-center justify-between mb-1">
            <span className="text-xs font-bold text-gray-800 flex items-center gap-1.5">
              <Banknote size={15} className="text-emerald-600" /> {t('inv.cash', 'Cash')} {pendingTag('cash')}
            </span>
            {fullBtn('cash')}
          </div>
          {amountInput(payment.cash, (v) => set({ cash: v }), 'Cash amount')}
        </div>

        {/* Bank Account (client's payment types): Check, Zelle, Wire, ACH */}
        <div className="rounded-lg border border-gray-200 p-2 space-y-2" role="group" aria-label="Bank Account">
          <div className="text-[11px] font-bold uppercase tracking-wide text-gray-500 flex items-center gap-1.5 px-0.5">
            <Landmark size={13} className="text-sky-700" /> {t('pay.bank_account', 'Bank Account')}
          </div>

          {/* Check */}
          <div className={box(checkVal > 0, 'bg-blue-50/50 border-blue-300 ring-blue-300')}>
            <div className="flex items-center justify-between mb-1">
              <span className="text-xs font-bold text-gray-800 flex items-center gap-1.5">
                <FileCheck size={15} className="text-blue-600" /> {t('inv.check', 'Check')} {pendingTag('check')}
              </span>
              {fullBtn('check')}
            </div>
            <div className="grid grid-cols-1 sm:grid-cols-2 gap-2">
              {textInput(payment.checkNumber || payment.chequeNumber, (v) => set({ checkNumber: v, chequeNumber: v }), t('inv.check_num', 'Check # (optional)'), 'Check number')}
              {amountInput(payment.check || payment.cheque || '', (v) => set({ check: v, cheque: v }), 'Check amount')}
              {checkVal > 0 && textInput(payment.checkBank, (v) => set({ checkBank: v }), t('pay.bank_name', 'Bank (optional)'), 'Check bank')}
              {checkVal > 0 && (
                <label className="flex items-center gap-1.5 text-[11px] font-semibold text-gray-500">
                  <span className="whitespace-nowrap">{t('pay.cheque_date_short', 'Check Date')}</span>
                  <DateInput
                    value={payment.checkDate}
                    onChange={(v) => set({ checkDate: v })}
                    aria-label="Date on check"
                    title={t('pay.cheque_date', 'Date on check (optional)')}
                    className="w-full min-w-0 px-2.5 py-1.5 bg-white border border-gray-300 rounded-md text-xs text-gray-900 font-normal focus:outline-none focus:ring-1 focus:ring-purple-600"
                  />
                </label>
              )}
            </div>
          </div>

          {/* Zelle: instant */}
          <div className={box(zelleVal > 0, 'bg-indigo-50/50 border-indigo-300 ring-indigo-300')}>
            <div className="flex items-center justify-between mb-1">
              <span className="text-xs font-bold text-gray-800 flex items-center gap-1.5">
                <Smartphone size={15} className="text-indigo-600" /> {t('inv.zelle_only', 'Zelle')} {pendingTag('zelle')}
              </span>
              {fullBtn('zelle')}
            </div>
            {amountInput(payment.zelle || '', (v) => set({ zelle: v, bank: '' }), 'Zelle amount')}
          </div>

          {/* Bank / wire: waits for clearing like a check */}
          <div className={box(wireVal > 0, 'bg-sky-50/50 border-sky-300 ring-sky-300')}>
            <div className="flex items-center justify-between mb-1">
              <span className="text-xs font-bold text-gray-800 flex items-center gap-1.5">
                <Send size={15} className="text-sky-600" /> {t('pay.wire', 'Wire')} {pendingTag('bank_transfer')}
              </span>
              {fullBtn('wire')}
            </div>
            <div className="grid grid-cols-1 sm:grid-cols-2 gap-2">
              {textInput(payment.wireReference, (v) => set({ wireReference: v }), t('pay.wire_ref', 'Wire reference (optional)'), 'Wire reference')}
              {amountInput(payment.wire || '', (v) => set({ wire: v }), 'Wire amount')}
            </div>
          </div>

          {/* ACH: waits for clearing by default, like a check */}
          <div className={box(achVal > 0, 'bg-teal-50/50 border-teal-300 ring-teal-300')}>
            <div className="flex items-center justify-between mb-1">
              <span className="text-xs font-bold text-gray-800 flex items-center gap-1.5">
                <ArrowRightLeft size={15} className="text-teal-600" /> {t('pay.ach', 'ACH')} {pendingTag('ach')}
              </span>
              {fullBtn('ach')}
            </div>
            <div className="grid grid-cols-1 sm:grid-cols-2 gap-2">
              {textInput(payment.achReference, (v) => set({ achReference: v }), t('pay.ach_ref', 'ACH reference (optional)'), 'ACH reference')}
              {amountInput(payment.ach || '', (v) => set({ ach: v }), 'ACH amount')}
            </div>
          </div>
        </div>

        {/* Card */}
        <div className={box(cardVal > 0, 'bg-violet-50/50 border-violet-300 ring-violet-300')}>
          <div className="flex items-center justify-between mb-1">
            <span className="text-xs font-bold text-gray-800 flex items-center gap-1.5">
              <CreditCard size={15} className="text-violet-600" /> {t('inv.card', 'Card')} {pendingTag('card')}
            </span>
            {fullBtn('card')}
          </div>
          {amountInput(payment.card, (v) => set({ card: v }), 'Card amount')}
        </div>
      </div>

      {/* Live Calculation Footer */}
      <div className="p-3 bg-gray-50 border border-gray-200 rounded-lg space-y-1 text-xs" data-testid="payment-footer">
        <div className="flex justify-between items-center">
          <span className="text-gray-600 font-medium">{t('inv.total_paid', 'Total Paid')}:</span>
          <span className="font-bold text-emerald-700 text-sm">{money(totalPaid)}</span>
        </div>
        {pendingVal > 0 && (
          <div className="flex justify-between items-center text-amber-800">
            <span className="font-medium flex items-center gap-1">
              <Clock size={12} /> {t('pay.pending_clearance', 'Pending clearance (not counted yet)')}:
            </span>
            <span className="font-bold text-sm">{money(pendingVal)}</span>
          </div>
        )}
        <div className="flex justify-between items-center">
          <span className="text-gray-600 font-medium">{t('inv.balance_due', 'Balance Due')}:</span>
          <span className={`font-bold text-sm ${dueAfter > 0 ? 'text-rose-600' : 'text-emerald-700'}`}>
            {money(dueAfter)}
          </span>
        </div>
        {totalPaid > total && (
          <div className="flex justify-between text-xs">
            <span className="text-gray-600">{customerId ? t('inv.extra_kept', 'Extra (kept on their account)') : t('inv.change', 'Change')}:</span>
            <span className="font-bold text-purple-700">{money(round2(totalPaid - total))}</span>
          </div>
        )}
        {totalPaid > total && customerId && (
          <p className="text-[11px] text-purple-800 bg-purple-50 border border-purple-200 rounded p-1.5">
            {t('inv.extra_kept_note', "Not change: it pays this customer's older unpaid invoices first, and the rest stays as credit for their next invoice.")}
          </p>
        )}
        <div className="flex justify-between items-center pt-1.5 border-t border-gray-200">
          <span className="text-gray-500 font-medium">{t('inv.status', 'Payment Status')}:</span>
          <span className={`font-bold text-xs px-2 py-0.5 rounded-full ${
            isUnpaid
              ? 'bg-amber-100 text-amber-800'
              : clearedNow >= total
              ? 'bg-emerald-100 text-emerald-800'
              : pendingVal > 0
              ? 'bg-amber-100 text-amber-900'
              : 'bg-blue-100 text-blue-800'
          }`}>
            {isUnpaid
              ? t('inv.status_unpaid', 'Unpaid')
              : clearedNow >= total
              ? t('inv.status_paid', 'Paid in Full')
              : pendingVal > 0
              ? t('pay.status_pending', 'Pending clearance')
              : t('inv.status_partial', 'Partial Payment')}
          </span>
        </div>
      </div>
    </div>
  );
}

export function InvoicePaymentModal({
  isOpen,
  onClose,
  total,
  payment,
  setPayment,
  onConfirm,
  saving,
  customerName,
  customerId,
}) {
  const money = useMoney();
  const cashVal = Number(payment.cash) || 0;
  const chequeVal = Number(payment.cheque) || Number(payment.check) || 0;
  const bankVal = Number(payment.bank) || Number(payment.zelle) || 0;
  const cardVal = Number(payment.card) || 0;
  const otherVal = Number(payment.other) || 0;
  const totalPaid = payment.isNotPaid ? 0 : round2(cashVal + chequeVal + bankVal + cardVal + otherVal);
  const remaining = Math.max(0, round2(total - totalPaid));

  const handleFull = (method) => {
    const currentMethodVal = method === 'cheque' ? chequeVal : Number(payment[method]) || 0;
    const amountToPut = String(remaining > 0 ? round2(currentMethodVal + remaining) : total);
    setPayment((p) => ({
      ...p,
      isNotPaid: false,
      [method]: amountToPut,
      ...(method === 'cheque' ? { check: amountToPut } : {}), // "cheque" and "check" stay equal
    }));
  };

  const handleNotPaid = () => {
    setPayment({
      isNotPaid: true,
      cash: '',
      cheque: '',
      chequeNumber: '',
      check: '',
      checkNumber: '',
      bank: '',
      bankReference: '',
      zelle: '',
      card: '',
      cardReference: '',
      other: '',
      otherNote: '',
    });
  };

  return (
    <Modal isOpen={isOpen} onClose={onClose} title="Payment Options">
      <div className="space-y-4">
        {/* Top Summary Bar */}
        <div className="flex flex-wrap items-center justify-between gap-3 p-3.5 bg-gray-50 border border-gray-200 rounded-lg">
          <div>
            <p className="text-xs text-gray-500 font-medium">Customer: <strong className="text-gray-900">{customerName || 'Customer'}</strong></p>
            <p className="text-xl font-bold text-gray-950">
              Invoice Total: <span className="text-purple-700">{money(total)}</span>
            </p>
          </div>
          <button
            type="button"
            onClick={handleNotPaid}
            className={`px-3.5 py-1.5 text-xs font-semibold rounded-md border transition-all cursor-pointer flex items-center gap-1.5 ${
              payment.isNotPaid || (totalPaid === 0 && !cashVal && !chequeVal && !bankVal && !cardVal && !otherVal)
                ? 'bg-yellow-100 border-yellow-400 text-yellow-900 ring-2 ring-yellow-400'
                : 'bg-white border-gray-300 text-gray-700 hover:bg-gray-100'
            }`}
          >
            <XCircle size={14} className="text-yellow-700" />
            Not Paid (Credit / Owed)
          </button>
        </div>

        {/* Payment Methods: Cash, Check, Bank, Credit / Debit, Others */}
        <div className="space-y-3">
          <p className="text-xs font-semibold text-gray-500 uppercase tracking-wider">
            Enter Payment Received
          </p>

          {/* Cash */}
          <div className="p-3 border border-gray-200 rounded-lg bg-white space-y-1 hover:border-purple-300 transition-colors">
            <div className="flex justify-between items-center">
              <label className="text-sm font-bold text-gray-900 flex items-center gap-1.5">
                <Banknote size={16} className="text-emerald-600" /> Cash
              </label>
              <button
                type="button"
                onClick={() => handleFull('cash')}
                className="text-xs font-medium text-purple-700 bg-purple-50 hover:bg-purple-100 border border-purple-200 px-2 py-0.5 rounded cursor-pointer transition-colors"
              >
                Full ({money(remaining > 0 ? remaining : total)})
              </button>
            </div>
            <div className="relative">
              <span className="absolute left-3 top-1/2 -translate-y-1/2 text-gray-400 font-semibold">$</span>
              <input autoComplete="off"
                type="number"
                step="0.01"
                min="0"
                placeholder="0.00"
                value={payment.cash}
                disabled={payment.isNotPaid}
                onChange={(e) => setPayment((p) => ({ ...p, isNotPaid: false, cash: e.target.value }))}
                className="w-full pl-8 pr-3 py-2 border border-gray-300 rounded-md text-base font-semibold text-gray-900 focus:outline-none focus:ring-1 focus:ring-purple-600 disabled:bg-gray-100"
              />
            </div>
          </div>

          {/* Check */}
          <div className="p-3 border border-gray-200 rounded-lg bg-white space-y-1 hover:border-purple-300 transition-colors">
            <div className="flex justify-between items-center">
              <label className="text-sm font-bold text-gray-900 flex items-center gap-1.5">
                <CheckSquare size={16} className="text-blue-600" /> Check
              </label>
              <button
                type="button"
                onClick={() => handleFull('cheque')}
                className="text-xs font-medium text-purple-700 bg-purple-50 hover:bg-purple-100 border border-purple-200 px-2 py-0.5 rounded cursor-pointer transition-colors"
              >
                Full ({money(remaining > 0 ? remaining : total)})
              </button>
            </div>
            <div className="grid grid-cols-1 sm:grid-cols-2 gap-2">
              <input autoComplete="off"
                type="text"
                placeholder="Check # (optional)"
                value={payment.chequeNumber || payment.checkNumber || ''}
                disabled={payment.isNotPaid}
                onChange={(e) => setPayment((p) => ({ ...p, isNotPaid: false, chequeNumber: e.target.value, checkNumber: e.target.value }))}
                className="w-full px-3 py-2 border border-gray-300 rounded-md text-sm text-gray-900 focus:outline-none focus:ring-1 focus:ring-purple-600 disabled:bg-gray-100"
              />
              <div className="relative">
                <span className="absolute left-3 top-1/2 -translate-y-1/2 text-gray-400 font-semibold">$</span>
                <input autoComplete="off"
                  type="number"
                  step="0.01"
                  min="0"
                  placeholder="0.00"
                  value={payment.cheque || payment.check || ''}
                  disabled={payment.isNotPaid}
                  onChange={(e) => setPayment((p) => ({ ...p, isNotPaid: false, cheque: e.target.value, check: e.target.value }))}
                  className="w-full pl-8 pr-3 py-2 border border-gray-300 rounded-md text-base font-semibold text-gray-900 focus:outline-none focus:ring-1 focus:ring-purple-600 disabled:bg-gray-100"
                />
              </div>
            </div>
          </div>

          {/* Bank */}
          <div className="p-3 border border-gray-200 rounded-lg bg-white space-y-1 hover:border-purple-300 transition-colors">
            <div className="flex justify-between items-center">
              <label className="text-sm font-bold text-gray-900 flex items-center gap-1.5">
                <Building2 size={16} className="text-indigo-600" /> Bank Transfer
              </label>
              <button
                type="button"
                onClick={() => handleFull('bank')}
                className="text-xs font-medium text-purple-700 bg-purple-50 hover:bg-purple-100 border border-purple-200 px-2 py-0.5 rounded cursor-pointer transition-colors"
              >
                Full ({money(remaining > 0 ? remaining : total)})
              </button>
            </div>
            <div className="grid grid-cols-1 sm:grid-cols-2 gap-2">
              <input autoComplete="off"
                type="text"
                placeholder="Bank / Transfer Ref (optional)"
                value={payment.bankReference || ''}
                disabled={payment.isNotPaid}
                onChange={(e) => setPayment((p) => ({ ...p, isNotPaid: false, bankReference: e.target.value }))}
                className="w-full px-3 py-2 border border-gray-300 rounded-md text-sm text-gray-900 focus:outline-none focus:ring-1 focus:ring-purple-600 disabled:bg-gray-100"
              />
              <div className="relative">
                <span className="absolute left-3 top-1/2 -translate-y-1/2 text-gray-400 font-semibold">$</span>
                <input autoComplete="off"
                  type="number"
                  step="0.01"
                  min="0"
                  placeholder="0.00"
                  value={payment.bank || payment.zelle || ''}
                  disabled={payment.isNotPaid}
                  onChange={(e) => setPayment((p) => ({ ...p, isNotPaid: false, bank: e.target.value, zelle: e.target.value }))}
                  className="w-full pl-8 pr-3 py-2 border border-gray-300 rounded-md text-base font-semibold text-gray-900 focus:outline-none focus:ring-1 focus:ring-purple-600 disabled:bg-gray-100"
                />
              </div>
            </div>
          </div>

          {/* Credit / Debit Card */}
          <div className="p-3 border border-gray-200 rounded-lg bg-white space-y-1 hover:border-purple-300 transition-colors">
            <div className="flex justify-between items-center">
              <label className="text-sm font-bold text-gray-900 flex items-center gap-1.5">
                <CreditCard size={16} className="text-violet-600" /> Credit / Debit Card
              </label>
              <button
                type="button"
                onClick={() => handleFull('card')}
                className="text-xs font-medium text-purple-700 bg-purple-50 hover:bg-purple-100 border border-purple-200 px-2 py-0.5 rounded cursor-pointer transition-colors"
              >
                Full ({money(remaining > 0 ? remaining : total)})
              </button>
            </div>
            <div className="grid grid-cols-1 sm:grid-cols-2 gap-2">
              <input autoComplete="off"
                type="text"
                placeholder="Card Ref / Last 4 (optional)"
                value={payment.cardReference || ''}
                disabled={payment.isNotPaid}
                onChange={(e) => setPayment((p) => ({ ...p, isNotPaid: false, cardReference: e.target.value }))}
                className="w-full px-3 py-2 border border-gray-300 rounded-md text-sm text-gray-900 focus:outline-none focus:ring-1 focus:ring-purple-600 disabled:bg-gray-100"
              />
              <div className="relative">
                <span className="absolute left-3 top-1/2 -translate-y-1/2 text-gray-400 font-semibold">$</span>
                <input autoComplete="off"
                  type="number"
                  step="0.01"
                  min="0"
                  placeholder="0.00"
                  value={payment.card || ''}
                  disabled={payment.isNotPaid}
                  onChange={(e) => setPayment((p) => ({ ...p, isNotPaid: false, card: e.target.value }))}
                  className="w-full pl-8 pr-3 py-2 border border-gray-300 rounded-md text-base font-semibold text-gray-900 focus:outline-none focus:ring-1 focus:ring-purple-600 disabled:bg-gray-100"
                />
              </div>
            </div>
          </div>

          {/* Others */}
          <div className="p-3 border border-gray-200 rounded-lg bg-white space-y-1 hover:border-purple-300 transition-colors">
            <div className="flex justify-between items-center">
              <label className="text-sm font-bold text-gray-900 flex items-center gap-1.5">
                <HelpCircle size={16} className="text-gray-600" /> Others
              </label>
              <button
                type="button"
                onClick={() => handleFull('other')}
                className="text-xs font-medium text-purple-700 bg-purple-50 hover:bg-purple-100 border border-purple-200 px-2 py-0.5 rounded cursor-pointer transition-colors"
              >
                Full ({money(remaining > 0 ? remaining : total)})
              </button>
            </div>
            <div className="grid grid-cols-1 sm:grid-cols-2 gap-2">
              <input autoComplete="off"
                type="text"
                placeholder="Description / Reference"
                value={payment.otherNote || ''}
                disabled={payment.isNotPaid}
                onChange={(e) => setPayment((p) => ({ ...p, isNotPaid: false, otherNote: e.target.value }))}
                className="w-full px-3 py-2 border border-gray-300 rounded-md text-sm text-gray-900 focus:outline-none focus:ring-1 focus:ring-purple-600 disabled:bg-gray-100"
              />
              <div className="relative">
                <span className="absolute left-3 top-1/2 -translate-y-1/2 text-gray-400 font-semibold">$</span>
                <input autoComplete="off"
                  type="number"
                  step="0.01"
                  min="0"
                  placeholder="0.00"
                  value={payment.other || ''}
                  disabled={payment.isNotPaid}
                  onChange={(e) => setPayment((p) => ({ ...p, isNotPaid: false, other: e.target.value }))}
                  className="w-full pl-8 pr-3 py-2 border border-gray-300 rounded-md text-base font-semibold text-gray-900 focus:outline-none focus:ring-1 focus:ring-purple-600 disabled:bg-gray-100"
                />
              </div>
            </div>
          </div>
        </div>

        {/* Live Calculation Card */}
        <div className="p-3.5 bg-gray-50 border border-gray-200 rounded-lg space-y-1.5 text-sm">
          <div className="flex justify-between">
            <span className="text-gray-600">Total Amount Received:</span>
            <span className="font-bold text-emerald-700">{money(totalPaid)}</span>
          </div>
          <div className="flex justify-between">
            <span className="text-gray-600">Remaining Balance Due:</span>
            <span className={`font-bold ${remaining > 0 ? 'text-red-600' : 'text-emerald-700'}`}>
              {money(remaining)}
            </span>
          </div>
          {totalPaid > total && (
            <div className="flex justify-between text-xs">
              <span className="text-gray-600">{customerId ? 'Extra (pays older bills, rest kept as credit):' : 'Change to give back:'}</span>
              <span className="font-bold text-purple-700">{money(round2(totalPaid - total))}</span>
            </div>
          )}
          <div className="flex justify-between pt-1 border-t border-gray-200 text-xs">
            <span className="text-gray-500 font-medium">Invoice Status:</span>
            <span className={`font-bold capitalize ${
              payment.isNotPaid || totalPaid === 0 ? 'text-yellow-700' : remaining === 0 ? 'text-emerald-700' : 'text-blue-700'
            }`}>
              {payment.isNotPaid || totalPaid === 0 ? 'Unpaid' : remaining === 0 ? 'Paid in Full' : 'Partial Payment'}
            </span>
          </div>
        </div>

        {/* Actions */}
        <div className="flex justify-end gap-2 pt-2 border-t border-gray-100">
          <button
            type="button"
            onClick={onClose}
            className="px-4 py-2 text-sm font-medium text-gray-700 bg-white border border-gray-300 hover:bg-gray-100 rounded-md cursor-pointer"
          >
            Back to Invoice
          </button>
          <button
            type="button"
            disabled={saving}
            onClick={onConfirm}
            className="px-5 py-2 text-sm font-bold text-white bg-purple-600 hover:bg-gray-950 rounded-md shadow cursor-pointer disabled:opacity-70 transition-colors flex items-center gap-1.5"
          >
            {saving ? 'Saving...' : 'Complete & Save Invoice'}
          </button>
        </div>
      </div>
    </Modal>
  );
}

// Shown to staff who can make invoices but not open the invoice list: print it here, then start the next one.
// Print opens the print window straight away, like a quotation's Print (not the PDF in a new tab): the
// invoice is fetched while the creator's window on it is still open, then marked printed (that closes the
// window for a cashier without "See past invoices"), then printed. The PDF link stays for saving a copy.
// The Fast invoice page shows it to everyone, so the next invoice starts on the same screen: canOpen adds a
// link to the invoice for staff who may open it, and saved.autoPrint (Save & Print, F10) prints straight away.
// The role decides the buttons: Print and the PDF need "Print whole invoice", Raw print "Print raw invoice".
// Save & Print prints the whole invoice when the role may, else the raw one.
// saved.quote: a quotation made on the Fast page. The same popup under the quotation print rights; it has no
// "printed" mark (only invoices lock after a print).
function SavedInvoiceModal({ saved, money, onNext, canOpen = false }) {
  const { t } = useI18n();
  const { company, can } = useAuth();
  const isQuote = Boolean(saved?.quote);
  const canWhole = isQuote ? can('quotations') && can('quotation_print') : can('invoice_print');
  const canRaw = isQuote ? can('quotations') && can('quotation_print_raw') : can('invoice_print_raw');
  const base = isQuote ? '/quotations' : '/invoices';
  const printSettings = usePrintSettings();
  const [doc, setDoc] = useState(null);
  const [busy, setBusy] = useState(false);
  useEffect(() => setDoc(null), [saved]);

  // Once the copy is on the page (and has measured itself), mark it printed and open the print window.
  useEffect(() => {
    if (!doc) return undefined;
    let live = true;
    const frame = requestAnimationFrame(() => requestAnimationFrame(async () => {
      if (!live) return;
      try {
        if (!doc.quote) await api.post(`/invoices/${doc.inv.id}/printed`, { raw: Boolean(doc.raw) });
      } catch (e) {
        toast.error(e.message);
        setBusy(false);
        return;
      }
      document.body.classList.add('printing-doc');
      const done = () => {
        document.body.classList.remove('printing-doc');
        window.removeEventListener('afterprint', done);
        setBusy(false);
      };
      window.addEventListener('afterprint', done);
      window.print();
    }));
    return () => {
      live = false;
      cancelAnimationFrame(frame);
    };
  }, [doc]);

  const print = async (asRaw) => {
    setBusy(true);
    try {
      const raw = asRaw ? (await api.get('/settings/raw-print')).data : null;
      let next = doc;
      if (!next) {
        const { data } = await api.get(`${base}/${saved.id}`);
        next = isQuote
          ? {
            inv: { ...data, invoiceNumber: data.quoteNumber, invoiceDate: data.quoteDate, dueDate: null, paidAmount: 0, payments: [] },
            quote: { validUntil: data.validUntil, terms: data.terms },
          }
          : { inv: data };
      }
      setDoc({ ...next, raw }); // a new object: printing again runs the effect again
    } catch (e) {
      toast.error(e.message);
      setBusy(false);
    }
  };
  // Save & Print: the print window opens by itself, once per saved invoice.
  useEffect(() => {
    if (saved?.autoPrint && (canWhole || canRaw)) print(!canWhole);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [saved]);

  if (!saved) return null;

  return (
    <Modal isOpen onClose={onNext} title={isQuote ? t('fast.quote_saved', 'Quotation saved') : t('inv.saved_title', 'Invoice saved')} size="md">
      <div className="space-y-4 text-center">
        <FileCheck size={40} className="mx-auto text-emerald-600" />
        <div>
          <p className="text-lg font-bold text-gray-950">{saved.invoiceNumber}</p>
          <p className="text-sm text-gray-600">
            {saved.customerName} · {money(saved.total)}
          </p>
        </div>
        {!isQuote && !canOpen && (canWhole || canRaw) && (
          <p className="text-xs text-gray-500">
            {t('inv.saved_print_once', 'Print it now. After printing, an admin has to approve access to open it again.')}
          </p>
        )}
        <div className="flex flex-col sm:flex-row gap-2 justify-center">
          {canWhole && (
            <button
              type="button"
              onClick={() => print(false)}
              disabled={busy}
              autoFocus
              className="inline-flex items-center justify-center gap-1.5 px-5 py-2.5 rounded-lg bg-purple-600 text-white font-semibold hover:bg-gray-950 cursor-pointer disabled:opacity-70"
            >
              <Printer size={16} /> {t('inv.print', 'Print')}
            </button>
          )}
          {canRaw && (
            <button
              type="button"
              onClick={() => print(true)}
              disabled={busy}
              autoFocus={!canWhole}
              className={`inline-flex items-center justify-center gap-1.5 px-5 py-2.5 rounded-lg font-semibold cursor-pointer disabled:opacity-70 ${
                canWhole ? 'border border-gray-300 text-gray-700 hover:bg-gray-100' : 'bg-purple-600 text-white hover:bg-gray-950'
              }`}
            >
              <Printer size={16} /> {t('inv.raw_print', 'Raw print')}
            </button>
          )}
          <button
            type="button"
            onClick={onNext}
            className="inline-flex items-center justify-center gap-1.5 px-5 py-2.5 rounded-lg border border-gray-300 text-gray-700 font-semibold hover:bg-gray-100 cursor-pointer"
          >
            <CirclePlus size={16} /> {isQuote ? t('fast.next_quote', 'Start next quotation') : t('inv.start_next', 'Start next invoice')}
          </button>
        </div>
        {canWhole && (
          <a href={`/api${base}/${saved.id}/pdf`} target="_blank" rel="noopener" className="inline-block text-xs font-semibold text-purple-600 hover:underline">
            {t('inv.open_pdf', 'Open as PDF')}
          </a>
        )}
        {canOpen && (
          <Link to={`/admin${base}/view/${saved.id}`} className="ml-4 inline-block text-xs font-semibold text-purple-600 hover:underline">
            {isQuote ? t('fast.open_quote', 'Open the quotation') : t('fast.open_invoice', 'Open the invoice')}
          </Link>
        )}
      </div>
      {doc &&
        createPortal(
          <div className="print-doc">
            <CompactInvoicePrint inv={doc.inv} company={company} settings={printSettings} quote={doc.quote} raw={doc.raw} />
            {(!doc.raw || doc.raw.watermark) && <PrintWatermark doc={doc.quote ? 'quotation' : 'invoice'} />}
          </div>,
          document.body,
        )}
    </Modal>
  );
}

const EMPTY_PAYMENT = {
  isNotPaid: false,
  cash: '',
  cheque: '',
  chequeNumber: '',
  check: '',
  checkNumber: '',
  checkBank: '',
  checkDate: '',
  bank: '',
  bankReference: '',
  zelle: '',
  wire: '',
  wireReference: '',
  ach: '',
  achReference: '',
  card: '',
  cardReference: '',
  other: '',
  otherNote: '',
};
const EMPTY_FORM = {
  invoiceDate: '',
  dueDate: '',
  customerId: '',
  customerName: '',
  customerEmail: '',
  customerPhone: '',
  customerAddress: '',
  priceLevel: 'selling',
  notes: '',
  status: 'unpaid',
};
// A draft kept overnight: a date nobody changed is today's again, and "Valid until" follows it.
const asOfToday = (data) => {
  const { form, validAuto, day } = data;
  if (form.invoiceDate !== day || day === today()) return data;
  return { ...data, form: { ...form, invoiceDate: today(), ...(validAuto != null ? { dueDate: addDays(today(), validAuto) } : {}) } };
};
// rise: product/matrix id -> % their price went up with the cost since it was given
const NO_PRICES = { products: new Map(), matrices: new Map(), rise: new Map() };

// New invoice, or (with :id) editing a saved one. Each line's price comes from the customer's own
// price for that product (or its matrix item) when there is one, else from the price level; a price
// typed by hand ("manual") or kept from the saved invoice ("saved") is never re-priced automatically.
// A price typed for a saved customer becomes their own price (unless "Keep as their price" is unticked).
// A new invoice has two steps: the items, then "Next" to the payment (cash, check, Zelle, card).
// There is no price level choice here: the level is the one set on the customer, else Selling.
// Without the role permission "Change prices on invoices" (modules.js) the price can't be typed over.
// The server applies the same rules (invoices.js, applyPriceRules).
// kind "quote": the same screen makes and edits quotations (Module 6): no payment step, Quote Date / Valid
// until / Terms, stock for information only, and the credit limit / licences only as the server's warnings.
// /admin/invoices/create-invoice?fromQuote=<id>: a new invoice filled from an approved quotation (its prices
// stand as quoted; its customer stays). Saving it converts the quotation.
// layout "fast" (/admin/invoices/fast): the same new invoice on one keyboard-and-scanner page
// (components/FastInvoice.jsx draws it). Every rule, check, popup and the save itself are the ones here.
// Its Invoice / Quotation switch (?type=quotation) turns it into kind "quote" with the lines and customer kept.
// A new invoice or quotation is kept in the browser as it is typed (components/useDrafts.js): it comes back after
// a refresh, and Hold puts it aside for the next customer.
export default function InvoiceCreate({ kind = 'invoice', layout = 'classic' }) {
  const navigate = useNavigate();
  const { company, can, user } = useAuth();
  const { id: editId } = useParams();
  const editing = Boolean(editId);
  const [searchParams, setSearchParams] = useSearchParams();
  const fast = layout === 'fast' && !editing;
  const fromQuote = kind !== 'quote' && !editing ? searchParams.get('fromQuote') : null;
  // the Fast page makes either one; staff who may make only one of them get that one, with no switch
  const mayInvoice = can('invoices', 'create');
  const mayQuote = can('quotations', 'create');
  const isQuote = kind === 'quote' || (fast && !fromQuote && mayQuote && (!mayInvoice || searchParams.get('type') === 'quotation'));
  const drafting = !editing && !fromQuote;
  const drafts = useDrafts({ userId: user?.id, kind: isQuote ? 'quote' : 'invoice', on: drafting, onTaken: () => startNext() });
  const [back] = useState(() => (drafts.start ? asOfToday(drafts.start.data) : null)); // what this tab was working on
  // fetched now so the payment step opens with Settings → Payments already known, not the defaults
  usePaymentSettings();
  const [quoteInfo, setQuoteInfo] = useState(null); // converting: { id, number, customerId }
  const [validAuto, setValidAuto] = useState(back?.validAuto ?? null); // new quotation: its validity days while "Valid until" follows the date
  const [quoteValidity, setQuoteValidity] = useState(false); // Settings → Quotations: quotations expire (Valid until is required)
  const money = useMoney();
  // Where a new invoice sells from (also a converted quotation). Staff tied to a location always sell
  // from it, so they get no choice; neither does a business with one selling location.
  const locations = useLocationOptions();
  const pickLocation = !editing && !isQuote && !(user?.user_type !== 1 && user?.locationId) && locations.filter((l) => l.canSell).length > 1;
  const [locationId, setLocationId] = useState(back?.locationId || '');
  useEffect(() => {
    if (!pickLocation) return;
    const selling = locations.filter((l) => l.canSell);
    const fallback = (selling.find((l) => l.isDefault) || selling[0]).id;
    api.get('/settings/inventory')
      .then((r) => setLocationId((id) => id || (selling.some((l) => l.id === r.data.defaultSaleLocation) ? r.data.defaultSaleLocation : fallback)))
      .catch(() => setLocationId((id) => id || fallback));
  }, [pickLocation, locations]);
  // A selling location's own prices (Settings → Inventory "Prices per location"), by product and level:
  // of the location picked, the invoice's own when editing, else where this user sells from. Empty while
  // the setting is off. The server prices the saved lines the same way (locationPrices.js).
  const [locPrices, setLocPrices] = useState({});
  const [soldAt, setSoldAt] = useState(''); // the location of the invoice being edited
  useEffect(() => {
    if (pickLocation && !locationId) return;
    if (editing && !isQuote && !soldAt) return;
    const location = editing ? soldAt : pickLocation ? locationId : '';
    api.get('/inventory/prices', location ? { location } : undefined).then((r) => setLocPrices(r.data.prices)).catch(() => {});
  }, [pickLocation, locationId, editing, isQuote, soldAt]);
  const { t } = useI18n();
  const canPrice = can('invoice_prices', 'view');
  const [step, setStep] = useState('items'); // 'items' | 'payment' (new invoices only)
  const onItems = editing || step === 'items';
  const topRef = useRef(null);
  const goStep = (s) => {
    setStep(s);
    topRef.current?.scrollIntoView({ block: 'start' });
  };

  // Full screen: no sidebar or top bar, only the invoice (and the browser's own full screen when it allows).
  const [fullScreen, setFullScreen] = useState(false);
  const { setHideChrome } = useContext(ChromeContext);
  useEffect(() => {
    setHideChrome(fullScreen);
    return () => setHideChrome(false);
  }, [fullScreen, setHideChrome]);
  useEffect(
    () => () => {
      // Leaving the page (e.g. to the saved invoice) brings the browser out of full screen too.
      if (document.fullscreenElement) document.exitFullscreen?.().catch(() => {});
    },
    [],
  );
  const toggleFullScreen = () => {
    const next = !fullScreen;
    setFullScreen(next);
    try {
      if (next && !document.fullscreenElement) document.documentElement.requestFullscreen?.().catch(() => {});
      if (!next && document.fullscreenElement) document.exitFullscreen?.().catch(() => {});
    } catch {
      /* the browser doesn't allow it: the sidebar and top bar are still hidden */
    }
  };
  const fullScreenButton = (
    <button
      type="button"
      onClick={toggleFullScreen}
      className="no-print inline-flex items-center gap-1.5 px-3 py-2 text-sm font-semibold text-gray-700 border border-gray-300 rounded-lg hover:bg-gray-100 cursor-pointer"
      title={fullScreen ? t('inv.exit_full_screen', 'Exit full screen') : t('inv.full_screen', 'Full screen')}
    >
      {fullScreen ? <Minimize2 size={16} /> : <Maximize2 size={16} />}
      <span className="hidden sm:inline">{fullScreen ? t('inv.exit_full_screen', 'Exit full screen') : t('inv.full_screen', 'Full screen')}</span>
    </button>
  );
  const [number, setNumber] = useState('');
  const [payment, setPayment] = useState(back?.payment || EMPTY_PAYMENT);
  const [paymentModalOpen, setPaymentModalOpen] = useState(false);
  const [form, setForm] = useState(() => back?.form || { ...EMPTY_FORM, invoiceDate: today() });
  const [rows, setRows] = useState(() => back?.rows || [newRow()]);
  const [errors, setErrors] = useState({});
  const [saving, setSaving] = useState(false);
  // a save the server refused for a sales rule (credit limit): { body, sent, payment }
  const [ruleRefusal, setRuleRefusal] = useState(null);
  const [grid, setGrid] = useState(null); // { matrixId, rowKey } while the matrix grid is open
  const [find, setFind] = useState(null); // Fast invoice: the find-item search (F3) is open, with this text
  const [allowOversell, setAllowOversell] = useState(false); // admin setting: sell more than is in stock
  const [custPrices, setCustPrices] = useState(NO_PRICES);
  const [saved, setSaved] = useState(null); // create-only staff: the invoice just made, to print
  const [editInfo, setEditInfo] = useState(null); // { paidAmount, status } of the invoice being edited
  const [loadError, setLoadError] = useState('');
  // Editing: the invoice's own quantities count as available stock for its lines.
  const origQty = useRef(new Map());
  const stockOf = (p) => Number(p.quantity) + (origQty.current.get(p.id) || 0);
  useEffect(() => {
    api.get('/settings/inventory').then((r) => setAllowOversell(r.data.allowOutOfStockSales)).catch(() => {});
  }, []);

  // The picked customer's own prices.
  useEffect(() => {
    if (!form.customerId) return setCustPrices(NO_PRICES);
    let live = true;
    api
      .get(`/customers/${form.customerId}/prices`)
      .then((r) => {
        if (!live) return;
        const products = new Map();
        const matrices = new Map();
        const rise = new Map();
        for (const x of r.data) {
          (x.productId ? products : matrices).set(x.productId || x.matrixId, Number(x.price));
          if (x.price > x.givenPrice && x.risePercent > 0) rise.set(x.productId || x.matrixId, x.risePercent);
        }
        setCustPrices({ products, matrices, rise });
      })
      .catch(() => live && setCustPrices(NO_PRICES));
    return () => {
      live = false;
    };
  }, [form.customerId]);

  // the invoice's total when it was opened for editing (the credit bar shows the change)
  const origTotal = useRef(0);
  // Editing: load the invoice into the form.
  useEffect(() => {
    if (!editing) return;
    api
      .get(isQuote ? `/quotations/${editId}/edit` : `/invoices/${editId}/edit`)
      .then(({ data }) => {
        const byId = new Map(data.products.map((p) => [p.id, p]));
        origQty.current = new Map();
        origTotal.current = Number(data.total) || 0;
        // a quotation holds no stock: its lines count against what is in stock now
        if (!isQuote) for (const it of data.items) origQty.current.set(it.productId, (origQty.current.get(it.productId) || 0) + Number(it.quantity));
        setNumber(isQuote ? data.quoteNumber : data.invoiceNumber);
        if (!isQuote) setSoldAt(data.locationId || '');
        const until = isQuote ? data.validUntil : data.dueDate;
        setForm({
          invoiceDate: String(isQuote ? data.quoteDate : data.invoiceDate).slice(0, 10),
          dueDate: until ? String(until).slice(0, 10) : '',
          terms: data.terms || '',
          customerId: data.customerId || '',
          customerName: data.customerName || '',
          customerEmail: data.customerEmail || '',
          customerPhone: data.customerPhone || '',
          customerAddress: data.customerAddress || '',
          priceLevel: data.priceLevel || 'selling',
          notes: data.notes || '',
          status: data.status,
        });
        setRows(
          data.items.map((it) => {
            const p = byId.get(it.productId) || { id: it.productId, name: it.name, barcode: it.barcode, quantity: 0, missing: true };
            return {
              ...newRow(), product: p, matrixId: p.matrix?.id, description: it.description || '', quantity: it.quantity, rate: it.rate, source: 'saved',
              // a discount / tax the line was saved with stays (the screen has no box for them); the discount
              // goes with the quantity (per unit)
              ...lineExtras(it),
            };
          }),
        );
        setEditInfo({ paidAmount: Number(data.paidAmount) || 0, status: data.status });
      })
      .catch((e) => setLoadError(e.message));
  }, [editing, editId, isQuote]);

  // Convert to Invoice: the approved quotation's customer, lines and quoted prices (they stay as quoted).
  useEffect(() => {
    if (!fromQuote) return;
    api
      .get(`/quotations/${fromQuote}/convert-draft`)
      .then(({ data }) => {
        const byId = new Map(data.products.map((p) => [p.id, p]));
        setForm((f) => ({
          ...f,
          customerId: data.customerId || '',
          customerName: data.customerName || '',
          customerEmail: data.customerEmail || '',
          customerPhone: data.customerPhone || '',
          customerAddress: data.customerAddress || '',
          priceLevel: data.priceLevel || 'selling',
          notes: data.notes || '',
        }));
        setRows(
          data.items.map((it) => {
            const p = byId.get(it.productId) || { id: it.productId, name: it.name, barcode: it.barcode, quantity: 0, missing: true };
            return {
              ...newRow(), product: p, matrixId: p.matrix?.id, description: it.description || '', quantity: it.quantity, rate: it.rate,
              ...lineExtras(it), source: 'quoted',
            };
          }),
        );
        setQuoteInfo({ id: data.id, number: data.quoteNumber, customerId: data.customerId });
      })
      .catch((e) => setLoadError(e.message));
  }, [fromQuote]);

  // Barcode scanning (see BarcodeScan.jsx): each scan adds 1 of the item, or a popup says why it couldn't.
  const [scanMode, setScanMode] = useStoredFlag('billing_scan_mode', true);
  const [scanSound, setScanSound] = useStoredFlag('billing_scan_sound', true);
  const [scanStatus, setScanStatus] = useState(null); // { ok, text } for the last scan
  const [scanProblem, setScanProblem] = useState(null); // the popup's contents
  const [scanBusy, setScanBusy] = useState(false);
  const scanBoxRef = useRef(null);
  const scanQueue = useRef(Promise.resolve()); // scans are handled one at a time, in order
  const scanCache = useRef(new Map()); // barcode -> product, so repeat scans are instant
  const rowsRef = useRef(rows);
  rowsRef.current = rows;
  // Back to the scan box once the popup closes (or the items step is back), so the next scan goes in.
  useEffect(() => {
    if ((scanMode || fast) && !scanProblem && step === 'items') scanBoxRef.current?.focus();
  }, [scanMode, fast, scanProblem, step]);
  // A scan on the payment step must not type a barcode into a payment amount: it goes back to the
  // items and adds the item there.
  const noBoxRef = useRef(null);
  useScannerKeys(scanMode && step === 'payment', (code) => {
    setStep('items');
    handleScan(code);
  }, noBoxRef);

  // the Fast page's switch may change what is being made while the number is on its way: a late answer is dropped
  // a quotation brought back has its own valid-until date and terms: Settings' must not replace them
  const keepTerms = useRef(Boolean(back));
  const makingQuote = useRef(isQuote);
  makingQuote.current = isQuote;
  const loadNextNumber = () =>
    isQuote
      ? api.get('/quotations/next-number').then((r) => {
        if (!makingQuote.current) return;
        setNumber(r.data.quoteNumber);
        setQuoteValidity(r.data.validityEnabled);
        if (keepTerms.current) return;
        // a new quotation starts with Settings → Quotations: valid for N days, and the default terms
        setValidAuto(r.data.validityEnabled ? r.data.validityDays : null);
        setForm((f) => ({ ...f, dueDate: r.data.validityEnabled ? addDays(f.invoiceDate || today(), r.data.validityDays) : '', terms: r.data.defaultTerms || '' }));
      }).catch(() => {})
      : api.get('/invoices/next-number').then((r) => {
        if (makingQuote.current) return;
        setNumber(r.data.invoiceNumber);
      }).catch(() => {});
  useEffect(() => {
    if (isQuote && editing) api.get('/settings/quotation').then((r) => setQuoteValidity(r.data.validityEnabled)).catch(() => {});
  }, [isQuote, editing]);
  // a new quotation's "Valid until" follows its date until it is changed by hand
  const changeQuoteDate = (v) => {
    setForm((f) => ({ ...f, invoiceDate: v, ...(validAuto != null && v ? { dueDate: addDays(v, validAuto) } : {}) }));
  };
  useEffect(() => {
    if (!editing) loadNextNumber();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [editing, isQuote]);
  // Fast page: Invoice / Quotation. The customer and lines stay; the due / valid-until date and the terms belong
  // to the one being left (a quotation gets its own from Settings, above).
  const switchFast = (toQuote) => {
    if (toQuote === isQuote) return;
    drafts.leaveKind();
    keepTerms.current = false;
    setNumber('');
    setErrors({});
    setValidAuto(null);
    setForm((f) => ({ ...f, dueDate: '', terms: '', status: EMPTY_FORM.status }));
    setPayment(EMPTY_PAYMENT);
    setSearchParams(toQuote ? { type: 'quotation' } : {}, { replace: true });
  };

  const level = LEVELS.find((l) => l.value === form.priceLevel);
  // Payments belong to the invoice's customer, so after one the customer stays.
  const customerLocked = (editing && (editInfo?.paidAmount || 0) > 0) || Boolean(quoteInfo?.customerId);
  const set = (k) => (e) => setForm((f) => ({ ...f, [k]: e.target.value }));
  const setRow = (key, patch) => setRows((rs) => rs.map((r) => (r.key === key ? { ...r, ...patch } : r)));
  // A price typed on a line. "Set price for all?" on a matrix types it on each of its lines through here.
  const typePrice = (key, rate) => setRow(key, { rate, source: 'manual' });
  const matrixPrice = useMatrixInvoicePrice({ rows, typePrice, setRow, canPrice });

  // The price for a product on this invoice: the customer's own (product, then its matrix item), else the
  // level's, which the selling location may have set for itself.
  const priceOf = (p, matrixId = p.matrix?.id, field = level.field, prices = custPrices) => {
    const ownId = prices.products.has(p.id) ? p.id : matrixId && prices.matrices.has(matrixId) ? matrixId : null;
    if (!ownId) return { rate: Number(locPrices[p.id]?.[field] ?? p[field]), source: 'level', rise: 0 };
    return { rate: prices.products.get(ownId) ?? prices.matrices.get(ownId), source: 'customer', rise: prices.rise.get(ownId) || 0 };
  };

  const [refreshed, setRefreshed] = useState(0); // lines brought back got today's products (refreshProducts)
  // New customer prices (customer picked or cleared) or another location's prices: re-price the lines
  // that were priced automatically.
  useEffect(() => {
    setRows((rs) => rs.map((r) => (r.product && (r.source === 'level' || r.source === 'customer') ? { ...r, ...priceOf(r.product, r.matrixId) } : r)));
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [custPrices, locPrices, refreshed]);

  // Lines brought back carry the product as it was then: today's price and stock take over, and the lines the
  // screen priced itself are priced again (the effect above). A typed price stays.
  const refreshProducts = async (kept) => {
    const ids = [...new Set(kept.map((r) => r.product?.id).filter(Boolean))];
    if (!ids.length) return;
    try {
      const { data } = await api.post('/products/for-lines', { ids });
      const now = new Map(data.map((p) => [p.id, p]));
      setRows((rs) => rs.map((r) => (now.has(r.product?.id) ? { ...r, product: now.get(r.product.id) } : r)));
      setRefreshed((n) => n + 1);
      const gone = [...new Set(kept.filter((r) => r.product && !now.get(r.product.id)?.active).map((r) => r.product.name))];
      if (gone.length) toast.warn(`${t('hold.gone', 'No longer for sale, remove it from the list')}: ${gone.join(', ')}`, { autoClose: 10000 });
    } catch {
      /* offline for a moment: the lines stay as they were, and the save checks them again */
    }
  };
  useEffect(() => {
    if (!back) return;
    refreshProducts(back.rows);
    toast.info(isQuote ? t('hold.back_quote', 'Your unfinished quotation is back') : t('hold.back', 'Your unfinished invoice is back'), { toastId: 'draft-back', autoClose: 3000 });
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  // Changing the price level re-prices the lines (the customer's own prices still win), except a
  // price typed by hand on this screen: picking a customer with another level must not wipe it.
  const changeLevel = (value) => {
    const field = LEVELS.find((l) => l.value === value).field;
    setForm((f) => ({ ...f, priceLevel: value }));
    setRows((rs) => rs.map((r) => (r.product && r.source !== 'manual' && r.source !== 'quoted' ? { ...r, ...priceOf(r.product, r.matrixId, field) } : r)));
  };

  const pickCustomer = (c) => {
    const address = [c.company, c.address, c.taxNumber && `Tax No: ${c.taxNumber}`].filter(Boolean).join('\n');
    setForm((f) => ({ ...f, customerId: c.id, customerName: c.name, customerEmail: c.email, customerPhone: c.phone, customerAddress: address }));
    const own = c.priceLevel || 'selling';
    if (own !== form.priceLevel) changeLevel(own);
  };
  // Typing another name unlinks the saved customer: a walk-in is priced at Selling.
  const typeCustomerName = (e) => {
    const name = e.target.value;
    setForm((f) => ({ ...f, customerName: name, customerId: '' }));
    if (form.customerId && form.priceLevel !== 'selling') changeLevel('selling');
  };

  // Picking a product fills the row; picking a matrix item opens its variant grid instead.
  // A product already on another line (same item, name or barcode) adds 1 to that line's quantity
  // instead of becoming a second row; returns true when it merged so the picker can reset itself.
  const pickProduct = (key, p) => {
    if (p.isMatrix) {
      setGrid({ matrixId: p.id, rowKey: key });
      return false;
    }
    // the same product picked again on its own line: the line stays as it is (a quoted price included)
    if (rows.find((r) => r.key === key)?.product?.id === p.id) return true;
    const name = (p.name || '').trim().toLowerCase();
    const barcode = (p.barcode || '').trim();
    const same = rows.find(
      (r) =>
        r.key !== key &&
        r.product &&
        (r.product.id === p.id ||
          (name && (r.product.name || '').trim().toLowerCase() === name) ||
          (barcode && (r.product.barcode || '').trim() === barcode)),
    );
    if (same) {
      setRows((rs) => rs.map((r) => (r.key === same.key ? { ...r, quantity: (Number(r.quantity) || 0) + 1 } : r)));
      toast.info(`${same.product.name}: quantity +1`, { autoClose: 1200 });
      return true;
    }
    // another product on this line: the old line's saved / quoted discount and tax don't carry over
    setRow(key, { product: p, matrixId: p.matrix?.id, ...priceOf(p), description: p.description || '', unitDiscount: 0, taxRate: 0 });
    return false;
  };

  // Grid lines: a variant already on the invoice (same item, name or barcode) gets its quantity topped up, others become new rows
  // (the row the grid was opened from is reused if it is still empty).
  const addFromGrid = (picked) => {
    setRows((rs) => {
      let next = [...rs];
      const fresh = [];
      for (const { product, quantity } of picked) {
        const name = (product.name || '').trim().toLowerCase();
        const i = next.findIndex(
          (r) =>
            r.product &&
            (r.product.id === product.id ||
              (name && (r.product.name || '').trim().toLowerCase() === name) ||
              (product.barcode && r.product.barcode === product.barcode)),
        );
        if (i >= 0) next[i] = { ...next[i], quantity: (Number(next[i].quantity) || 0) + quantity };
        else fresh.push({ ...newRow(), product, quantity, matrixId: grid.matrixId, ...priceOf(product, grid.matrixId), description: product.description || '' });
      }
      const at = next.findIndex((r) => r.key === grid.rowKey);
      if (at >= 0 && !next[at].product && fresh.length) next.splice(at, 1, ...fresh);
      else next = [...next.filter((r) => r.product), ...fresh];
      return next.length ? next : [newRow()];
    });
  };

  // Same merge rule as pickProduct: same item, name or barcode means the same line.
  const isSameItem = (r, p) => {
    if (!r.product) return false;
    const name = (p.name || '').trim().toLowerCase();
    const barcode = (p.barcode || '').trim();
    return (
      r.product.id === p.id ||
      Boolean(name && (r.product.name || '').trim().toLowerCase() === name) ||
      Boolean(barcode && (r.product.barcode || '').trim() === barcode)
    );
  };

  const scanFailed = (problem, text) => {
    if (scanSound) beep(false);
    setScanStatus({ ok: false, text });
    setScanProblem(problem);
  };

  // One scan = 1 more of the item: tops up its line, else fills the first empty line, else adds a line.
  const addScanned = (p) => {
    const line = rowsRef.current.find((r) => isSameItem(r, p));
    const qty = (line ? Number(line.quantity) || 0 : 0) + 1;
    const stock = stockOf(line?.product || p);
    if (!allowOversell && !isQuote && qty > stock) {
      scanFailed({ kind: 'noStock', code: p.barcode, name: p.name, stock }, `${p.name}: ${t('scan.only', 'only')} ${stock} ${t('scan.in_stock', 'in stock')}`);
      return;
    }
    const apply = (rs) => {
      const i = rs.findIndex((r) => isSameItem(r, p));
      if (i >= 0) return rs.map((r, j) => (j === i ? { ...r, quantity: (Number(r.quantity) || 0) + 1 } : r));
      const added = { ...newRow(), product: p, matrixId: p.matrix?.id, ...priceOf(p), description: p.description || '' };
      const empty = rs.findIndex((r) => !r.product);
      if (empty >= 0) return rs.map((r, j) => (j === empty ? { ...added, key: r.key } : r));
      return [...rs, added];
    };
    rowsRef.current = apply(rowsRef.current); // a fast second scan must see this one before React re-renders
    setRows(apply);
    if (scanSound) beep(true);
    setScanStatus({ ok: true, text: `✓ ${p.name} × ${qty} · ${money(line ? line.rate : priceOf(p).rate)}` });
  };

  const lookupScan = async (code) => {
    const cached = scanCache.current.get(code);
    if (cached) return addScanned(cached);
    setScanBusy(true);
    try {
      const { data } = await api.get('/products/scan', { code });
      if (data.product) {
        scanCache.current.set(code, data.product);
        addScanned(data.product);
      } else if (data.inactive) {
        scanFailed({ kind: 'inactive', code, name: data.name }, `${data.name}: ${t('scan.inactive', 'Product is turned off')}`);
      } else if (data.listed) {
        // On the store's barcode list (reference only): say what the item is.
        scanFailed({ kind: 'notFound', code, listed: data.listed }, `${t('scan.not_in_products', 'Not in your products')}: ${data.listed.name} (${code})`);
      } else if (fast && /[^0-9]/.test(code)) {
        // Fast invoice: text typed in the code cell that is no barcode is a name to look for
        setFind(code);
      } else {
        scanFailed({ kind: 'notFound', code }, `${t('scan.not_found', 'Product not found')}: ${code}`);
      }
    } catch (err) {
      scanFailed({ kind: 'error', code, message: err.message }, err.message);
    } finally {
      setScanBusy(false);
    }
  };

  const handleScan = (raw) => {
    const code = String(raw || '').trim();
    if (!code) return;
    setScanProblem(null); // the next scan closes the last popup
    scanQueue.current = scanQueue.current.then(() => lookupScan(code)).catch(() => {});
  };

  // Fast invoice, find item (F3): a product is added as a scan of it would be (+1, the stock rule, the
  // beep); a matrix item opens its grid.
  const pickFound = (p) => {
    setFind(null);
    if (p.isMatrix) setGrid({ matrixId: p.id, rowKey: null });
    else addScanned(p);
  };

  const addCreatedProduct = (p) => {
    setScanProblem(null);
    scanCache.current.set(p.barcode, p);
    toast.success(`${p.name}: ${t('scan.created', 'product added to the catalog')}`);
    addScanned(p);
  };

  const lines = useMemo(
    () =>
      rows.map((r) => {
        // a saved / quoted line may carry a discount (per unit, so it follows the quantity) and tax: counted
        // as the server does
        const gross = round2((Number(r.quantity) || 0) * (Number(r.rate) || 0));
        const discount = Math.min(round2((Number(r.unitDiscount) || 0) * (Number(r.quantity) || 0)), gross);
        const taxable = gross - discount;
        return { ...r, discount, amount: round2(taxable + round2((taxable * (Number(r.taxRate) || 0)) / 100)) };
      }),
    [rows],
  );
  const belowMinimum = useBelowMinimum(lines, isQuote ? { quotationId: editId } : editing ? { invoiceId: editId } : { quotationId: quoteInfo?.id });
  // Lines here have no discount or tax, so the subtotal is the total (the server recomputes both on save).
  const subtotal = round2(lines.reduce((a, l) => a + l.amount, 0));
  const total = subtotal;

  // --- kept as it is typed, and Hold ---
  // finished: saved as a real invoice, so what is still on the page is no longer a draft
  const finished = useRef(false);
  const [cutOff, setCutOff] = useState(Boolean(drafts.start?.saving)); // the page closed in the middle of a save
  const [listOpen, setListOpen] = useState(false);
  const [leaving, setLeaving] = useState(null); // 'page' (Cancel) | 'clear' (the bin)
  const started = rows.some((r) => r.product) || Boolean(form.customerName.trim());
  const draftNow = (saving = false) => ({
    name: form.customerName.trim(),
    count: lines.filter((l) => l.product).length,
    total,
    saving,
    // cost is left out: it has no use here and should not lie about in a shared browser
    data: { form, payment, locationId, validAuto, day: today(), rows: rows.map((r) => (r.product ? { ...r, product: withoutCost(r.product) } : r)) },
  });
  useEffect(() => {
    if (!drafting || finished.current || saving) return;
    drafts.save(started ? draftNow(cutOff) : null);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [drafting, drafts.ready, isQuote, form, rows, payment, locationId, validAuto, saving, cutOff]);

  const holdNow = () => {
    if (!started) return;
    const name = form.customerName.trim();
    drafts.hold();
    startNext();
    toast.success(`${name ? `${name}: ` : ''}${t('hold.held', 'on hold. Open it again from On hold.')}`, { toastId: 'draft-held' });
  };
  const openHeld = async (id) => {
    const other = started ? form.customerName.trim() || t('hold.no_name', 'No customer yet') : '';
    const d = await drafts.take(id);
    if (!d) return toast.error(t('hold.elsewhere', 'It is open in another tab, or was already finished'));
    const data = asOfToday(d.data);
    keepTerms.current = true;
    finished.current = false;
    setListOpen(false);
    setErrors({});
    setScanStatus(null);
    setCutOff(Boolean(d.saving));
    setPayment(data.payment || EMPTY_PAYMENT);
    setValidAuto(data.validAuto ?? null);
    if (data.locationId) setLocationId(data.locationId);
    setForm(data.form);
    setRows(data.rows);
    if (step !== 'items') goStep('items');
    refreshProducts(data.rows);
    if (other) toast.info(`${other}: ${t('hold.swapped', 'put on hold')}`);
  };
  const deleteHeld = async (id) => {
    if (!(await drafts.discard(id))) toast.error(t('hold.elsewhere', 'It is open in another tab, or was already finished'));
  };
  const away = isQuote ? '/admin/quotations' : can('invoices', 'view') ? '/admin/invoices' : '/admin';
  const cancelNew = () => (started ? setLeaving('page') : navigate(away));

  // A saved document being changed, or a quotation being converted, is not a draft: the browser asks before a
  // refresh or a closed tab loses the changes.
  const loaded = Boolean(editInfo || quoteInfo);
  const shape = loaded ? JSON.stringify([form, rows.map((r) => [r.product?.id, r.quantity, r.rate, r.description])]) : '';
  const asLoaded = useRef('');
  if (loaded && !asLoaded.current) asLoaded.current = shape;
  const changed = loaded && shape !== asLoaded.current;
  useEffect(() => {
    if (!changed) return undefined;
    const ask = (e) => { if (!finished.current) e.preventDefault(); };
    window.addEventListener('beforeunload', ask);
    return () => window.removeEventListener('beforeunload', ask);
  }, [changed]);

  // Saved: the draft is done with, before anything else happens on the page.
  const finish = () => {
    finished.current = true;
    setCutOff(false);
    if (drafting) drafts.remove();
  };

  const validateInvoice = () => {
    setErrors({});
    const filled = lines.filter((l) => l.product);
    if (!filled.length) {
      setErrors({ items: 'Add at least one product' });
      return null;
    }
    if (!form.customerName.trim()) {
      setErrors({ customerName: 'Customer name is required' });
      return null;
    }
    // while quotations expire (Settings → Quotations), each one needs its date
    if (isQuote && quoteValidity && !form.dueDate) {
      setErrors({ validUntil: 'Pick the date this quotation is valid until' });
      toast.error('Pick the date this quotation is valid until');
      return null;
    }
    return filled;
  };

  // Step 1 → 2: the items are checked here; stock and prices are checked by the server on save.
  const goToPayment = () => {
    if (!validateInvoice()) return;
    goStep('payment');
  };

  // ruleExtra: what the sales-rule popup adds when saving again (acknowledge / override / approvalId), and
  // what the below-minimum popup adds (belowMinimum)
  const handleSave = async (overridePayment, ruleExtra = {}) => {
    const filled = validateInvoice();
    if (!filled) {
      if (step !== 'items') goStep('items'); // show what's missing
      setPaymentModalOpen(false);
      return;
    }
    setSaving(true);
    if (drafting) drafts.save(draftNow(true)); // closed before the answer: it may have been saved, so say so next time
    const activePayment = overridePayment !== undefined ? overridePayment : payment;
    const items = filled.map((l) => ({
      productId: l.product.id,
      description: l.description,
      quantity: Number(l.quantity),
      rate: Number(l.rate),
      ...(l.discount || l.taxRate ? { discount: l.discount, taxRate: Number(l.taxRate) || 0 } : {}),
      remember: Boolean(form.customerId) && l.source === 'manual' && l.remember !== false,
    }));
    // what is sent (kept for the sales-rule popup, which may ask an admin to approve exactly this)
    const sent = editing
      ? { ...form, items }
      : { ...form, payment: activePayment, items, ...(quoteInfo ? { quotationId: quoteInfo.id } : {}), ...(pickLocation && locationId ? { locationId } : {}) };
    try {
      if (isQuote) {
        const { terms, invoiceDate, dueDate, status, ...customer } = form;
        const quote = { ...customer, quoteDate: invoiceDate, validUntil: dueDate || null, terms, items: items.map(({ remember, ...it }) => it) };
        if (ruleExtra.belowMinimum) quote.belowMinimum = ruleExtra.belowMinimum;
        const r = editing ? await api.put(`/quotations/${editId}`, quote) : await api.post('/quotations', quote);
        finish();
        setRuleRefusal(null);
        // the credit limit / licences / stock are only warnings on a quotation: the message lists them
        const warned = (r.data.warnings || []).length + (r.data.stockShort || []).length > 0 || r.data.priceApproval === 'pending';
        (warned ? toast.warn : toast.success)(r.message, { autoClose: warned ? 8000 : 3000 });
        if (fast) {
          // the page stays for the next customer; one held for a price approval has nothing to print yet
          if (r.data.priceApproval) startNext();
          else setSaved({ quote: true, id: r.data.id, invoiceNumber: r.data.quoteNumber, total: Number(r.data.total), customerName: r.data.customerName, autoPrint: printAfterSave.current });
          return;
        }
        navigate(can('quotations', 'view') ? `/admin/quotations/view/${r.data.id}` : '/admin');
        return;
      }
      if (editing) {
        // Payments are not part of an edit: they are recorded on the invoice page.
        const r = await api.put(`/invoices/${editId}`, { ...sent, ...ruleExtra });
        finish();
        setRuleRefusal(null);
        toast.success(r.message || `Invoice ${number} updated`);
        navigate(`/admin/invoices/view/${editId}`);
        return;
      }
      const { data, message } = await api.post('/invoices', { ...sent, ...ruleExtra });
      finish();
      setRuleRefusal(null);
      if (data.status === 'pending_approval') {
        // held for an approver: nothing to print or pay yet
        toast.info(message, { autoClose: 7000 });
        setPaymentModalOpen(false);
        if (can('invoices', 'view') && !fast) navigate(`/admin/invoices/view/${data.id}`);
        else startNext();
        return;
      }
      const kept = data.pricesRemembered;
      const pendingNote = data.pendingAmount > 0 ? `. ${money(data.pendingAmount)} is pending clearance: the invoice counts it once it clears` : '';
      toast.success(`Invoice ${data.invoiceNumber} created${kept ? `. ${kept} price${kept === 1 ? '' : 's'} saved as ${data.customerName}'s own` : ''}${pendingNote}`, { autoClose: pendingNote ? 7000 : 3000 });
      setPaymentModalOpen(false);
      // Staff who can make invoices but not open the invoice list print it from here.
      // The Fast invoice page stays where it is for the next customer, so everyone gets the popup there.
      if (can('invoices', 'view') && !fast) navigate(`/admin/invoices/view/${data.id}`);
      else setSaved({ id: data.id, invoiceNumber: data.invoiceNumber, total: Number(data.total), customerName: data.customerName, autoPrint: fast && printAfterSave.current });
    } catch (err) {
      // Fast invoice: its payment window closes so the popup or the marked line can be seen (the amounts stay)
      setPaymentModalOpen(false);
      // a sales rule (credit limit) stopped it: the popup explains and offers what is allowed
      if (err.status === 409 && err.body?.problems?.length) {
        // a new save starts a fresh popup; saving again from the popup keeps its state (the request, the note)
        const fresh = !Object.keys(ruleExtra).length;
        // extra: what the sales-rule popup already answered, sent again with the below-minimum popup's answer
        const { belowMinimum, ...extra } = ruleExtra;
        setRuleRefusal((old) => ({ body: err.body, sent, payment: activePayment, extra, key: fresh || !old ? Date.now() : old.key }));
        if (!fresh) toast.error(err.message);
        return;
      }
      const mapped = {};
      let onItems = false; // an error the items step shows (a line, the customer)
      for (const [k, v] of Object.entries(err.errors || {})) {
        const m = k.match(/^items\.(\d+)\.(\w+)$/);
        if (m && filled[Number(m[1])]) mapped[`${filled[Number(m[1])].key}.${m[2]}`] = v;
        else mapped[k] = v;
        if (m || k === 'items' || k === 'locationId' || k.startsWith('customer')) onItems = true;
      }
      setErrors(mapped);
      if (onItems && step !== 'items') goStep('items');
      // with no "Sell from" box to mark (an edit, staff tied to a location) the location's refusal is the message
      toast.error((!pickLocation && mapped.locationId) || err.message);
    } finally {
      setSaving(false);
    }
  };

  // Enter in a field, or the main button: a new invoice goes from the items to the payment, then saves.
  const handleDone = (e) => {
    if (e) e.preventDefault();
    if (!editing && step === 'items' && !isQuote) return goToPayment();
    const filled = validateInvoice();
    if (!filled) return;
    handleSave();
  };

  // After a create-only cashier's invoice: a clean form for the next customer.
  const startNext = () => {
    finished.current = false;
    keepTerms.current = false;
    setCutOff(false);
    setValidAuto(null);
    setSaved(null);
    setForm({ ...EMPTY_FORM, invoiceDate: today() });
    setRows([newRow()]);
    setPayment(EMPTY_PAYMENT);
    setErrors({});
    setScanStatus(null);
    goStep('items');
    loadNextNumber();
  };

  // Fast invoice, Save & Print (F10): saved as Not Paid like "Save as Unpaid", then the print window opens.
  // The wish to print lasts for that save and what the rule popups send again; opening the payment ends it.
  const printAfterSave = useRef(false);
  const saveAndPrint = () => {
    printAfterSave.current = true;
    handleSaveUnpaid();
  };
  // F9: the payment, or for a quotation (it takes none) a save without printing
  const openPayment = () => {
    printAfterSave.current = false;
    if (isQuote) return handleSave();
    if (validateInvoice()) setPaymentModalOpen(true);
  };
  const handleSaveUnpaid = (e) => {
    if (e) e.preventDefault();
    handleSave({
      isNotPaid: true,
      cash: '',
      cheque: '',
      chequeNumber: '',
      check: '',
      checkNumber: '',
      bank: '',
      bankReference: '',
      zelle: '',
      card: '',
      cardReference: '',
      other: '',
      otherNote: '',
    });
  };

  if (loadError) {
    return (
      <div className="p-6 text-center">
        <p className="text-red-600 font-semibold">{loadError}</p>
        <button
          type="button"
          onClick={() => navigate(isQuote ? (editId ? `/admin/quotations/view/${editId}` : '/admin/quotations') : fromQuote ? `/admin/quotations/view/${fromQuote}` : `/admin/invoices/view/${editId}`)}
          className="text-purple-600 text-sm mt-2 cursor-pointer"
        >
          ← {isQuote || fromQuote ? 'Back to the quotation' : 'Back to the invoice'}
        </button>
      </div>
    );
  }
  // An edit or a conversion shows the form only once the saved document is in: typing into the empty form
  // first would be overwritten when it arrives.
  if ((editing && !editInfo) || (fromQuote && !quoteInfo)) return <Loader className="h-64" />;

  // The popups both layouts share: the matrix grid, the saved invoice, the rule popups, a failed scan.
  const dialogs = (
    <>
      <MatrixGridModal
        matrixId={grid?.matrixId}
        priceField={level.field}
        priceOf={(v) => priceOf(v, grid?.matrixId).rate}
        onClose={() => setGrid(null)}
        onAdd={addFromGrid}
        allowOversell={allowOversell || isQuote}
      />
      <SavedInvoiceModal saved={saved} money={money} onNext={startNext} canOpen={fast && can(isQuote ? 'quotations' : 'invoices', 'view')} />
      {/* a sales rule (credit limit) stopped the save: block / warn / admin approval */}
      <BelowMinimumPopup
        key={`low-${ruleRefusal?.key || 'none'}`}
        refusal={ruleRefusal?.body?.belowMinimum ? ruleRefusal.body : null}
        what={isQuote ? 'quotation' : 'invoice'}
        resend={(extra, { pending }) => (pending && !isQuote
          ? handleSave({ isNotPaid: true }, { ...ruleRefusal?.extra, ...extra, status: 'unpaid' })
          : handleSave(ruleRefusal?.payment, { ...ruleRefusal?.extra, ...extra }))}
        onClose={() => setRuleRefusal(null)}
        lineLabel={(n) => {
          const key = lines.filter((l) => l.product)[n - 1]?.key;
          const at = key ? lines.findIndex((l) => l.key === key) : -1;
          return at >= 0 ? at + 1 : n;
        }}
      />
      <SalesRulePopup
        key={ruleRefusal?.key || 'none'}
        refusal={ruleRefusal?.body?.belowMinimum ? null : ruleRefusal?.body}
        sent={ruleRefusal?.sent}
        editId={editing ? editId : null}
        resend={(extra) => handleSave(ruleRefusal?.payment, extra)}
        onClose={() => setRuleRefusal(null)}
        lineLabel={(n) => {
          // the server counts the filled lines; the screen may have blank rows between them
          const key = lines.filter((l) => l.product)[n - 1]?.key;
          const at = key ? lines.findIndex((l) => l.key === key) : -1;
          return at >= 0 ? at + 1 : n;
        }}
        onRemoveLines={(lineNumbers) => {
          // the popup's line numbers count the filled lines that were sent, in order
          const filled = lines.filter((l) => l.product);
          const drop = new Set(lineNumbers.map((n) => filled[n - 1]?.key).filter(Boolean));
          setRows((rs) => { const left = rs.filter((r) => !drop.has(r.key)); return left.length ? left : [newRow()]; });
          setRuleRefusal(null);
          if (step !== 'items') goStep('items');
          toast.info(`${drop.size} line${drop.size === 1 ? '' : 's'} removed. Check the invoice and save again.`);
        }}
      />
      <HeldModal isOpen={listOpen} held={drafts.held} isQuote={isQuote} onClose={() => setListOpen(false)} onOpen={openHeld} onDelete={deleteHeld} />
      <LeaveModal
        isOpen={leaving === 'page'}
        onClose={() => setLeaving(null)}
        onHold={() => { finished.current = true; drafts.hold(); navigate(away); }}
        onDelete={() => { finish(); navigate(away); }}
      />
      <ConfirmModal
        isOpen={leaving === 'clear'}
        onClose={() => setLeaving(null)}
        onConfirm={() => { setLeaving(null); drafts.remove(); startNext(); }}
        title={t('hold.clear_title', 'Clear everything?')}
        message={t('hold.clear_text', 'The customer and all lines are removed. To finish it later, use Hold instead.')}
        confirmLabel={t('hold.clear_yes', 'Clear')}
      />
      <ScanProblemModal problem={scanProblem} onClose={() => setScanProblem(null)} canCreate={can('products', 'create')} onCreated={addCreatedProduct} />
    </>
  );

  const holdBar = (props) => drafting && (
    <HoldButtons
      count={drafts.held.length}
      canHold={started}
      busy={saving || scanBusy}
      onHold={holdNow}
      onList={() => setListOpen(true)}
      onClear={() => setLeaving('clear')}
      {...props}
    />
  );
  const draftNotes = (cutOff || drafts.full) && drafting ? (
    <div role="alert" data-testid="draft-note" className="flex flex-wrap items-center gap-3 rounded-md border border-amber-300 bg-amber-50 p-3 text-sm text-amber-900">
      <span className="flex-1">
        {cutOff
          ? t('hold.cut_off', 'The page was closed while this was being saved. Check the list first: it may already be there.')
          : t('hold.full', 'This browser is not keeping the page: a refresh would lose it. Save it before you leave.')}
      </span>
      {cutOff && (
        <>
          <Link to={away} className="font-semibold underline">{isQuote ? t('hold.see_quotes', 'See quotations') : t('hold.see_invoices', 'See invoices')}</Link>
          <button type="button" onClick={() => setCutOff(false)} className="cursor-pointer font-semibold underline">{t('hold.not_saved', 'It is not there, continue')}</button>
        </>
      )}
    </div>
  ) : null;

  if (fast) {
    return (
      <FastInvoiceLayout
        topRef={topRef}
        dialogs={dialogs}
        isQuote={isQuote}
        onSwitch={mayInvoice && mayQuote && !quoteInfo ? switchFast : null}
        changeDate={isQuote ? changeQuoteDate : (v) => setForm((f) => ({ ...f, invoiceDate: v }))}
        changeDue={(v) => { if (isQuote) setValidAuto(null); setForm((f) => ({ ...f, dueDate: v })); }}
        dueRequired={isQuote && quoteValidity}
        number={number}
        form={form}
        setForm={setForm}
        levelLabel={level.label}
        quoteInfo={quoteInfo}
        customerLocked={customerLocked}
        customerPicker={(inputRef) => (
          <CustomerPicker onPick={pickCustomer} inputRef={inputRef} className="relative" placeholder={t('fast.customer_search', 'Search customer: name, company, phone...')} />
        )}
        typeCustomerName={typeCustomerName}
        customPrices={custPrices.products.size + custPrices.matrices.size}
        creditBar={form.customerId ? <CreditBar customerId={form.customerId} extra={total} /> : null}
        licenceNote={form.customerId ? <LicenceNote customerId={form.customerId} /> : null}
        locationSelect={pickLocation ? (
          <LocationSelect
            id="inv-location"
            value={locationId}
            onChange={setLocationId}
            locations={locations}
            sellingOnly
            className={`${smallCls} bg-white ${errors.locationId ? 'border-red-500' : ''}`}
          />
        ) : null}
        lines={lines}
        errors={errors}
        total={total}
        stockOf={stockOf}
        allowOversell={allowOversell || isQuote}
        canPrice={canPrice}
        belowMinimum={belowMinimum}
        setRow={setRow}
        typeRate={matrixPrice.type}
        priceOption={(l) => <MatrixPriceOption option={matrixPrice.optionFor(l)} />}
        removeRow={(key) => setRows((rs) => (rs.length > 1 ? rs.filter((r) => r.key !== key) : [newRow()]))}
        onScan={handleScan}
        scanBoxRef={scanBoxRef}
        scanStatus={scanStatus}
        scanBusy={scanBusy}
        scanSound={scanSound}
        setScanSound={setScanSound}
        find={find}
        setFind={setFind}
        pickFound={pickFound}
        payOpen={paymentModalOpen}
        openPayment={openPayment}
        closePayment={() => setPaymentModalOpen(false)}
        paymentSection={<InvoicePaymentSection total={total} payment={payment} setPayment={setPayment} money={money} customerId={form.customerId} />}
        savePaid={() => handleSave()}
        saveAndPrint={saveAndPrint}
        saving={saving}
        overlayOpen={Boolean(grid || saved || ruleRefusal || scanProblem || listOpen || leaving)}
        holdBar={holdBar}
        draftNotes={draftNotes}
        hold={() => { if (drafting && !scanBusy) holdNow(); }}
        fullScreenButton={fullScreenButton}
      />
    );
  }

  return (
    <div ref={topRef} className="md:p-4 min-h-screen border border-gray-200 rounded">
      {/* the shop asked that nothing typed on a bill is offered again by the browser */}
      <form onSubmit={handleDone} autoComplete="off">
        <div className="max-w-7xl mx-auto space-y-4 p-2">
          <div className="flex justify-between items-center gap-3 mb-2">
            <h1 className="text-2xl font-bold text-gray-950 ">
              {isQuote
                ? (editing ? `Edit Quotation ${number}` : 'New Quotation')
                : editing ? `${t('inv.edit_invoice', 'Edit Invoice')} ${number}` : quoteInfo ? `New Invoice from ${quoteInfo.number}` : t('inv.new_invoice', 'New Invoice')}
              {!editing && step === 'payment' && <span className="text-gray-400 font-semibold"> · {t('inv.payment', 'Payment')}</span>}
            </h1>
            <div className="flex flex-wrap items-center justify-end gap-3">
              {holdBar()}
              {!editing && !quoteInfo && (
                <Link
                  to={isQuote ? '/admin/invoices/fast?type=quotation' : '/admin/invoices/fast'}
                  className="no-print inline-flex items-center gap-1.5 px-3 py-2 text-sm font-semibold text-purple-700 border border-purple-200 bg-purple-50 rounded-lg hover:bg-purple-100"
                  title={t('fast.switch_hint', 'One page for the scanner and keyboard')}
                >
                  <Zap size={16} />
                  <span className="hidden sm:inline">{t('nav.fast_invoice', 'Fast invoice')}</span>
                </Link>
              )}
              {fullScreenButton}
              <Logo kind="invoice" alt="" />
            </div>
          </div>
          {draftNotes}
          {quoteInfo && (
            <div className="rounded-md border border-purple-200 bg-purple-50 p-3 text-sm text-purple-900" data-testid="from-quote">
              Made from quotation <Link to={`/admin/quotations/view/${quoteInfo.id}`} className="font-semibold underline">{quoteInfo.number}</Link>: its prices
              stand as quoted. Once this invoice is saved, the quotation leaves the Quotations page.
            </div>
          )}
          {onItems && (
          <>
          <div className={`grid grid-cols-1 gap-4 w-full ${pickLocation ? 'sm:grid-cols-2 lg:grid-cols-4' : 'sm:grid-cols-3'}`}>
            <div>
              <label className="block text-sm font-medium text-gray-900">{isQuote ? 'Quotation Number' : t('inv.invoice_number', 'Invoice Number')}</label>
              <input autoComplete="off" readOnly value={number} className={`${fieldCls} mt-1 bg-gray-50`} title={editing ? 'The invoice number stays the same' : 'Assigned automatically when saved'} />
            </div>
            <div>
              <label className="block text-sm font-medium text-gray-700">
                {isQuote ? 'Quote Date' : t('inv.invoice_date', 'Invoice Date')} <span className="text-red-500">*</span>
              </label>
              <DateInput
                required
                aria-label={isQuote ? 'Quote Date' : undefined}
                value={form.invoiceDate}
                onChange={isQuote ? changeQuoteDate : (v) => setForm((f) => ({ ...f, invoiceDate: v }))}
                className={`${fieldCls} mt-1`}
              />
            </div>
            <div>
              <label className="block text-sm font-medium text-gray-700">{isQuote ? 'Valid until' : t('inv.due_date', 'Due Date')}</label>
              <DateInput
                aria-label={isQuote ? 'Valid until' : undefined}
                required={isQuote && quoteValidity}
                min={form.invoiceDate}
                value={form.dueDate}
                onChange={(v) => { if (isQuote) setValidAuto(null); setForm((f) => ({ ...f, dueDate: v })); }}
                className={`${fieldCls} mt-1 ${errors.validUntil ? 'border-red-500' : ''}`}
              />
              {isQuote && !quoteValidity && !form.dueDate && <p className="text-xs text-gray-500 mt-1">Empty: does not expire</p>}
              {errors.validUntil && <p className="text-xs text-red-600 mt-1">{errors.validUntil}</p>}
            </div>
            {pickLocation && (
              <div>
                <label htmlFor="inv-location" className="block text-sm font-medium text-gray-700">{t('inv.location', 'Sell from')}</label>
                <LocationSelect
                  id="inv-location"
                  value={locationId}
                  onChange={setLocationId}
                  locations={locations}
                  sellingOnly
                  className={`${fieldCls} mt-1 bg-white ${errors.locationId ? 'border-red-500' : ''}`}
                />
                {errors.locationId && <p className="text-xs text-red-600 mt-1">{errors.locationId}</p>}
              </div>
            )}
          </div>

          <div className="grid grid-cols-1 lg:grid-cols-2 gap-4">
            <div className="bg-white p-4 rounded-lg border border-gray-200">
              <h3 className="font-bold text-gray-950 ">Bill From</h3>
              <div className="mt-3 p-3 bg-gray-50 border border-gray-200 rounded-md text-sm text-gray-700 space-y-0.5">
                <p className="font-semibold text-gray-950">{company.companyName || 'Your company'}</p>
                {company.address && <p className="whitespace-pre-line">{company.address}</p>}
                {company.email && <p>{company.email}</p>}
                {company.phone && <p>{company.phone}</p>}
              </div>
            </div>
            <div className="bg-white p-4 rounded-lg border border-gray-200">
              <h3 className="font-bold text-gray-950 ">
                Bill To <span className="text-red-500">*</span>
              </h3>
              <div className="mt-3 grid grid-cols-1 sm:grid-cols-2 gap-2">
                {customerLocked ? (
                  <p className="sm:col-span-2 text-xs text-amber-800 bg-amber-50 border border-amber-200 rounded p-2">
                    {quoteInfo
                      ? `This invoice is made from quotation ${quoteInfo.number}, so its customer stays. You can still correct the contact details.`
                      : <>{money(editInfo.paidAmount)} has been paid on this invoice, so its customer can&apos;t be changed. You can still correct the contact details.</>}
                  </p>
                ) : (
                  (can('customers', 'view') || can('invoices', 'create') || (isQuote && (can('quotations', 'create') || can('quotations', 'edit')))) && (
                    <CustomerPicker onPick={pickCustomer} />
                  )
                )}
                <div className="sm:col-span-2">
                  <input autoComplete="off"
                    required
                    maxLength={200}
                    placeholder="Customer name *"
                    value={form.customerName}
                    readOnly={customerLocked}
                    onChange={typeCustomerName}
                    className={`${smallCls} ${customerLocked ? 'bg-gray-50' : ''}`}
                  />
                  {(form.customerId || form.priceLevel !== 'selling') && (
                    <p className="text-xs text-gray-500 mt-1">
                      {t('inv.price_level', 'Price Level')}: <span className="font-semibold text-gray-700">{level.label}</span>
                    </p>
                  )}
                  {form.customerId && custPrices.products.size + custPrices.matrices.size > 0 && (
                    <p className="text-xs text-emerald-700 mt-1">
                      {custPrices.products.size + custPrices.matrices.size} custom price(s) for this customer are applied to matching items
                    </p>
                  )}
                  {errors.customerName && <p className="text-xs text-red-600 mt-1">{errors.customerName}</p>}
                  {/* the customer's credit limit, with this invoice added (the server checks again on save) */}
                  {form.customerId && <CreditBar customerId={form.customerId} extra={editing && !isQuote ? total - origTotal.current : total} editing={editing && !isQuote} className="mt-2" />}
                  {form.customerId && <LicenceNote customerId={form.customerId} className="mt-2" />}
                </div>
                <div>
                  <input autoComplete="off" type="email" maxLength={200} placeholder="Customer email" value={form.customerEmail} onChange={set('customerEmail')} className={smallCls} />
                  {errors.customerEmail && <p className="text-xs text-red-600 mt-1">{errors.customerEmail}</p>}
                </div>
                <input autoComplete="off" maxLength={30} placeholder="Phone" value={form.customerPhone} onChange={set('customerPhone')} className={smallCls} />
                <textarea autoComplete="off"
                  rows={2}
                  maxLength={1000}
                  placeholder="Address"
                  value={form.customerAddress}
                  onChange={set('customerAddress')}
                  className="sm:col-span-2 p-2 w-full border text-gray-700 text-sm border-gray-200 rounded focus:outline-none focus:ring-1 focus:ring-purple-600"
                />
              </div>
            </div>
          </div>

          <div className="bg-white p-4 rounded-lg border border-gray-200">
            <ScanBar
              enabled={scanMode}
              onToggle={setScanMode}
              onScan={handleScan}
              status={scanStatus}
              boxRef={scanBoxRef}
              sound={scanSound}
              onSound={setScanSound}
              busy={scanBusy}
            />
            <div className="overflow-x-auto">
              <table className="w-full text-sm min-w-[760px]">
                <thead>
                  <tr className="bg-black text-white text-left">
                    <th className="px-3 py-3 rounded-l-md w-64">{t('inv.item', 'Item')}</th>
                    <th className="px-3 py-3">{t('inv.description', 'Description')}</th>
                    <th className="px-3 py-3 w-24">{t('inv.quantity', 'Quantity')}</th>
                    <th className="px-3 py-3 w-32">{t('inv.price', 'Price ($)')}</th>
                    <th className="px-3 py-3 w-32 text-right">{t('inv.total', 'Total')}</th>
                    <th className="px-3 py-3 w-16 rounded-r-md">{t('action.actions', 'Action')}</th>
                  </tr>
                </thead>
                <tbody>
                  {lines.map((l) => (
                    <tr key={l.key} className="align-top">
                      <td className="px-3 py-3">
                        <ProductPicker
                          value={l.product}
                          error={errors[`${l.key}.productId`]}
                          onPick={(p) => pickProduct(l.key, p)}
                        />
                        {l.product && (
                          <p className={`text-xs mt-1 ${Number(l.quantity) > stockOf(l.product) ? (allowOversell || isQuote ? 'text-amber-700' : 'text-red-600') : 'text-gray-500'}`}>
                            {stockOf(l.product)} {editing ? t('inv.available', 'available') : t('prod.in_stock', 'in stock')}
                            {Number(l.quantity) > stockOf(l.product) && (isQuote ? ' · more than in stock now' : allowOversell ? ' · selling more than in stock' : ' · not enough stock')}
                          </p>
                        )}
                      </td>
                      <td className="px-3 py-3">
                        <textarea autoComplete="off"
                          rows={1}
                          maxLength={1000}
                          placeholder={t('inv.description', 'Description')}
                          value={l.description}
                          onChange={(e) => setRow(l.key, { description: e.target.value })}
                          className="p-2 min-h-10 w-full border text-gray-700 text-sm border-gray-200 rounded focus:outline-none focus:ring-1 focus:ring-purple-600 focus:border-purple-600"
                        />
                      </td>
                      <td className="px-3 py-3">
                        <input autoComplete="off"
                          type="number"
                          min="1"
                          step="1"
                          required
                          value={l.quantity}
                          onChange={(e) => setRow(l.key, { quantity: e.target.value })}
                          className={`${smallCls} ${errors[`${l.key}.quantity`] ? 'border-red-500' : ''}`}
                        />
                        {errors[`${l.key}.quantity`] && <p className="text-xs text-red-600 mt-1">{errors[`${l.key}.quantity`]}</p>}
                      </td>
                      <td className="px-3 py-3">
                        <input autoComplete="off"
                          type="number"
                          min="0"
                          step="0.01"
                          value={l.rate}
                          readOnly={!canPrice}
                          title={canPrice ? undefined : t('inv.price_locked', "Your role can't change prices")}
                          onChange={(e) => canPrice && matrixPrice.type(l.key, e.target.value)}
                          className={`${smallCls} ${!canPrice ? 'bg-gray-50 cursor-not-allowed' : ''} ${l.source === 'customer' ? 'border-emerald-400 bg-emerald-50/40' : ''} ${errors[`${l.key}.rate`] || belowMinimum(l) ? 'border-red-500' : ''}`}
                        />
                        {errors[`${l.key}.rate`] && <p className="text-xs text-red-600 mt-1 max-w-[14rem]">{errors[`${l.key}.rate`]}</p>}
                        <BelowMinimumNote low={belowMinimum(l)} className="mt-1 max-w-[10rem]" />
                        {l.product && (l.discount > 0 || l.taxRate > 0) && (
                          <p className="text-[11px] text-gray-600 mt-1 whitespace-nowrap" data-testid="line-extras">
                            {l.discount > 0 && `Discount −${money(l.discount)}`}
                            {l.discount > 0 && l.taxRate > 0 && ' · '}
                            {l.taxRate > 0 && `Tax ${l.taxRate}%`}
                          </p>
                        )}
                        {l.product && l.source === 'customer' && (
                          <p className="text-[11px] text-emerald-700 mt-1 whitespace-nowrap">
                            {t('inv.customer_price', 'Customer price')}
                            {l.rise > 0 && ` · ${t('inv.cost_up', 'cost up')} ${l.rise}%`}
                          </p>
                        )}
                        {l.product && l.source === 'manual' && form.customerId && Number(l.rate) > 0 && (
                          <label className="mt-1 flex items-center gap-1 text-[11px] text-gray-600 cursor-pointer select-none whitespace-nowrap">
                            <input autoComplete="off"
                              type="checkbox"
                              checked={l.remember !== false}
                              onChange={(e) => setRow(l.key, { remember: e.target.checked })}
                              className="h-3 w-3 accent-purple-600"
                            />
                            {t('inv.remember_price', 'Keep as their price')}
                          </label>
                        )}
                        <MatrixPriceOption option={matrixPrice.optionFor(l)} />
                      </td>
                      <td className="px-3 py-3 text-right font-bold text-gray-950 pt-5">{money(l.amount)}</td>
                      <td className="px-3 py-3 pt-5">
                        <button
                          type="button"
                          aria-label="Remove row"
                          onClick={() => setRows((rs) => (rs.length > 1 ? rs.filter((r) => r.key !== l.key) : [newRow()]))}
                          className="text-red-600 cursor-pointer"
                        >
                          <Trash2 size={16} />
                        </button>
                      </td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
            {errors.items && <p className="text-xs text-red-600 px-3">{errors.items}</p>}
            <button type="button" onClick={() => setRows((rs) => [...rs, newRow()])} className="flex items-center gap-1 text-sm text-purple-600 font-semibold mt-3 px-3 cursor-pointer">
              <CirclePlus size={16} /> {t('action.add_row', 'Add New Row')}
            </button>
          </div>

          <div className="grid grid-cols-1 lg:grid-cols-12 gap-4 items-start">
            <div className="lg:col-span-7 space-y-4">
              <div>
                <h2 className="text-xl font-bold text-gray-950 mb-2">{t('inv.extra_info', 'Extra Information')}</h2>
                <label className="block text-sm font-medium text-gray-700">{t('inv.notes', 'Additional Notes')}</label>
                <textarea autoComplete="off"
                  rows={4}
                  maxLength={5000}
                  placeholder="Enter Notes / Terms"
                  value={form.notes}
                  onChange={set('notes')}
                  className="mt-1 border border-gray-300 rounded-md px-4 py-2 w-full text-gray-950 focus:outline-none focus:ring-1 focus:ring-purple-600"
                />
              </div>
              {isQuote && (
                <div>
                  <label htmlFor="quote-terms" className="block text-sm font-medium text-gray-700">Terms (printed on the quotation)</label>
                  <textarea autoComplete="off"
                    id="quote-terms"
                    rows={3}
                    maxLength={5000}
                    value={form.terms || ''}
                    onChange={set('terms')}
                    className="mt-1 border border-gray-300 rounded-md px-4 py-2 w-full text-gray-950 focus:outline-none focus:ring-1 focus:ring-purple-600"
                  />
                </div>
              )}
            </div>

            <div className="lg:col-span-5 space-y-4">
              {/* Total Card */}
              <div className="bg-gradient-to-br from-purple-50 to-white p-4 rounded-xl border border-purple-200 shadow-2xs">
                <p className="text-xs font-bold uppercase tracking-wider text-purple-700 mb-1">{isQuote ? 'Quotation Total' : t('inv.invoice_total', 'Invoice Total')}</p>
                <p className="text-3xl font-extrabold text-gray-950 tracking-tight">{money(total)}</p>
                <p className="text-xs text-gray-500 mt-1">
                  {lines.filter((l) => l.product).length} item(s) · Subtotal {money(subtotal)}
                </p>
              </div>
              {editing && !isQuote && (
                <div className="bg-white p-4 rounded-lg border border-gray-200 text-sm text-gray-700 space-y-1">
                  <p className="font-bold text-gray-950">{t('inv.payments', 'Payments')}</p>
                  <p>
                    Paid so far: <b>{money(editInfo?.paidAmount || 0)}</b>
                    {editInfo && total > editInfo.paidAmount && <> · still owed after this change: <b>{money(total - editInfo.paidAmount)}</b></>}
                  </p>
                  {editInfo && editInfo.paidAmount > total && (
                    <p className="text-amber-800">
                      The new total is {money(editInfo.paidAmount - total)} below what was paid.{' '}
                      {form.customerId ? 'That amount goes to the customer’s credit.' : 'For a walk-in customer this can’t be saved.'}
                    </p>
                  )}
                  <p className="text-xs text-gray-500">Payments aren&apos;t changed here. Record them with “Mark as Paid” on the invoice page.</p>
                </div>
              )}
            </div>
          </div>
          </>
          )}

          {/* Step 2 of a new invoice: the payment (after "Next") */}
          {!editing && step === 'payment' && (
            <div className="max-w-3xl mx-auto space-y-4">
              <div className="bg-gradient-to-br from-purple-50 to-white p-4 rounded-xl border border-purple-200 shadow-2xs flex flex-wrap items-end justify-between gap-3">
                <div>
                  <p className="text-xs font-bold uppercase tracking-wider text-purple-700 mb-1">{t('inv.invoice_total', 'Invoice Total')}</p>
                  <p className="text-3xl font-extrabold text-gray-950 tracking-tight">{money(total)}</p>
                  <p className="text-xs text-gray-500 mt-1">
                    {number} · {form.customerName} · {lines.filter((l) => l.product).length} item(s)
                  </p>
                </div>
                <button
                  type="button"
                  onClick={() => goStep('items')}
                  className="inline-flex items-center gap-1.5 px-3 py-2 text-sm font-semibold text-purple-700 bg-white border border-purple-200 rounded-lg hover:bg-purple-50 cursor-pointer"
                >
                  <ArrowLeft size={16} /> {t('inv.back_to_items', 'Back to items')}
                </button>
              </div>
              <div className="bg-white p-4 rounded-lg border border-gray-200 flex flex-wrap items-center gap-4">
                <label className="text-sm font-medium text-gray-700">{t('inv.status', 'Payment Status')}</label>
                {['unpaid', 'paid'].map((s) => (
                  <label key={s} className="flex items-center cursor-pointer">
                    <input autoComplete="off" type="radio" name="status" value={s} checked={form.status === s} onChange={set('status')} className="h-4 w-4 accent-purple-600" />
                    <span className="ml-2 text-sm text-gray-700 capitalize">{s === 'unpaid' ? t('inv.status_unpaid', 'Unpaid') : t('inv.status_paid', 'Paid in Full')}</span>
                  </label>
                ))}
              </div>
              <InvoicePaymentSection total={total} payment={payment} setPayment={setPayment} money={money} customerId={form.customerId} />
            </div>
          )}

          {isQuote ? (
          <div className="flex justify-end items-center gap-3 pt-3 border-t border-gray-200">
            <CancelButton onClick={() => (editing ? navigate(`/admin/quotations/view/${editId}`) : cancelNew())} label={t('action.cancel', 'Cancel')} />
            <button
              type="button"
              disabled={saving || (editing && !editInfo)}
              onClick={handleDone}
              className="px-8 py-2.5 text-base font-bold text-white bg-purple-600 hover:bg-purple-700 active:bg-gray-950 rounded-lg shadow-md cursor-pointer transition-colors disabled:opacity-60"
            >
              {saving ? t('action.saving', 'Saving...') : editing ? t('action.save_changes', 'Save Changes') : 'Save Quotation'}
            </button>
          </div>
          ) : editing ? (
          <div className="flex justify-end items-center gap-3 pt-3 border-t border-gray-200">
            <CancelButton onClick={() => navigate(`/admin/invoices/view/${editId}`)} label={t('action.cancel', 'Cancel')} />
            <button
              type="button"
              disabled={saving || !editInfo}
              onClick={handleDone}
              className="px-8 py-2.5 text-base font-bold text-white bg-purple-600 hover:bg-purple-700 active:bg-gray-950 rounded-lg shadow-md cursor-pointer transition-colors disabled:opacity-60"
            >
              {saving ? t('action.saving', 'Saving...') : t('action.save_changes', 'Save Changes')}
            </button>
          </div>
          ) : step === 'items' ? (
          <div className="flex justify-end items-center gap-3 pt-3 border-t border-gray-200">
            <CancelButton onClick={() => (drafting ? cancelNew() : navigate(away))} label={t('action.cancel', 'Cancel')} />
            <button
              type="button"
              disabled={saving}
              onClick={handleSaveUnpaid}
              className="px-4 py-2.5 text-sm font-semibold text-gray-700 bg-white border border-gray-300 hover:bg-gray-100 rounded-lg shadow-2xs cursor-pointer transition-colors"
            >
              {t('inv.save_unpaid', 'Save as Unpaid')}
            </button>
            <button
              type="button"
              disabled={saving}
              onClick={goToPayment}
              className="px-8 py-2.5 text-base font-bold text-white bg-purple-600 hover:bg-purple-700 active:bg-gray-950 rounded-lg shadow-md cursor-pointer transition-colors flex items-center gap-2"
            >
              {t('inv.next', 'Next')} <ArrowRight size={18} />
            </button>
          </div>
          ) : (
          <div className="max-w-3xl mx-auto flex justify-end items-center gap-3 pt-3 border-t border-gray-200">
            <button
              type="button"
              disabled={saving}
              onClick={() => goStep('items')}
              className="mr-auto inline-flex items-center gap-1.5 px-4 py-2.5 text-sm font-semibold text-gray-700 bg-white border border-gray-300 hover:bg-gray-100 rounded-lg shadow-2xs cursor-pointer transition-colors"
            >
              <ArrowLeft size={16} /> {t('inv.back', 'Back')}
            </button>
            <button
              type="button"
              disabled={saving}
              onClick={handleDone}
              className="px-8 py-2.5 text-base font-bold text-white bg-purple-600 hover:bg-purple-700 active:bg-gray-950 rounded-lg shadow-md cursor-pointer transition-colors flex items-center gap-2"
            >
              {saving ? t('action.saving', 'Saving...') : t('action.done', 'Done')}
            </button>
          </div>
          )}
        </div>
      </form>
      {dialogs}
    </div>
  );
}
