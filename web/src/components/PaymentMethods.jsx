import { useEffect, useState } from 'react';
import { ArrowRightLeft, Banknote, CircleAlert, Clock, CreditCard, FileCheck, Landmark, Layers, Send, Smartphone } from 'lucide-react';
import { api } from '../api.js';
import { useMoney, formatDate } from '../auth.jsx';
import { useI18n } from '../i18n.jsx';
import { DateInput, Field, StatusBadge, inputCls } from './ui.jsx';

// Payment types (client's list): Cash, and Bank Account with its types Check / Zelle / Wire / ACH.
// Card and Other stay as extra choices. `group: 'bank'` puts a method under the Bank Account button.
// The ids are what is saved: the customer's wire stays "bank_transfer" (older payments use it).
export const CUSTOMER_METHODS = [
  { id: 'cash', label: 'Cash', icon: <Banknote size={16} />, ref: '' },
  { id: 'check', label: 'Check', group: 'bank', icon: <FileCheck size={16} />, ref: 'Check Number', ph: 'e.g. 1049' },
  { id: 'zelle', label: 'Zelle', group: 'bank', icon: <Smartphone size={16} />, ref: 'Zelle Confirmation #', ph: 'e.g. ZL-55210' },
  { id: 'bank_transfer', label: 'Wire', group: 'bank', icon: <Send size={16} />, ref: 'Wire Reference #', ph: 'e.g. WIRE-884920' },
  { id: 'ach', label: 'ACH', group: 'bank', icon: <ArrowRightLeft size={16} />, ref: 'ACH Reference / Trace #', ph: 'e.g. ACH-20931' },
  { id: 'card', label: 'Credit / Debit', icon: <CreditCard size={16} />, ref: 'Card Auth / Last 4', ph: 'e.g. Auth #8832' },
  { id: 'other', label: 'Other', icon: <Layers size={16} />, ref: 'Description', ph: 'What was it paid with?' },
];

export const VENDOR_METHODS = [
  { id: 'cash', label: 'Cash', icon: <Banknote size={16} />, ref: 'Reference / Memo', ph: 'e.g. Counter cash' },
  { id: 'check', label: 'Check', group: 'bank', icon: <FileCheck size={16} />, ref: 'Check Number', ph: 'e.g. CHK-100452' },
  { id: 'zelle', label: 'Zelle', group: 'bank', icon: <Smartphone size={16} />, ref: 'Zelle Confirmation #', ph: 'e.g. ZL-55210' },
  { id: 'wire', label: 'Wire', group: 'bank', icon: <Send size={16} />, ref: 'Wire Reference #', ph: 'e.g. WIRE-884920' },
  { id: 'ach', label: 'ACH', group: 'bank', icon: <ArrowRightLeft size={16} />, ref: 'ACH Reference / Trace #', ph: 'e.g. ACH-20931' },
  { id: 'card', label: 'Credit / Debit', icon: <CreditCard size={16} />, ref: 'Card Auth / Ref #', ph: 'e.g. Auth #8832' },
  { id: 'other', label: 'Other', icon: <Layers size={16} />, ref: 'Reference / Memo', ph: 'e.g. Store credit' },
];

// "Bank Account" picked but not yet which type: not a method, the form asks for the type before saving.
export const BANK_ACCOUNT = 'bank_account';
export const BANK_TYPE_ERROR = 'Choose the bank account type: Check, Zelle, Wire or ACH';
export const isBankMethod = (methods, id) => methods.some((m) => m.group === 'bank' && m.id === id);

const methodBtn = (on) =>
  `flex flex-col items-center justify-center p-2 rounded-xl border text-xs font-medium transition-all cursor-pointer ${
    on ? 'border-purple-600 bg-purple-50 text-purple-700 ring-1 ring-purple-600 font-semibold' : 'border-gray-200 bg-white text-gray-600 hover:bg-gray-50'
  }`;

// Cash | Bank Account | Card | Other. Picking Bank Account opens its types (Check, Zelle, Wire, ACH); `value`
// stays BANK_ACCOUNT until one is picked.
export function MethodButtons({ methods, value, onChange }) {
  const bank = methods.filter((m) => m.group === 'bank');
  const inBank = value === BANK_ACCOUNT || isBankMethod(methods, value);
  const top = [];
  for (const m of methods) {
    if (!m.group) top.push(m);
    else if (!top.some((x) => x.id === BANK_ACCOUNT)) top.push({ id: BANK_ACCOUNT, label: 'Bank Account', icon: <Landmark size={16} /> });
  }
  return (
    <div className="space-y-1.5">
      <div className="grid grid-cols-4 gap-1.5" role="radiogroup" aria-label="Payment method">
        {top.map((m) => {
          const on = m.id === BANK_ACCOUNT ? inBank : value === m.id;
          return (
            <button type="button" key={m.id} role="radio" aria-checked={on} onClick={() => !on && onChange(m.id)} className={methodBtn(on)}>
              <span className="mb-1">{m.icon}</span>
              <span className="text-[11px] leading-tight text-center">{m.label}</span>
            </button>
          );
        })}
      </div>
      {inBank && (
        <div className="rounded-xl border border-purple-200 bg-purple-50/40 p-1.5" data-testid="bank-types">
          <p className={`text-[11px] font-semibold mb-1 px-0.5 ${value === BANK_ACCOUNT ? 'text-purple-800' : 'text-gray-600'}`}>
            {value === BANK_ACCOUNT ? 'Bank account type: pick one' : 'Bank account type'}
          </p>
          <div className="grid grid-cols-4 gap-1.5" role="radiogroup" aria-label="Bank account type">
            {bank.map((m) => (
              <button type="button" key={m.id} role="radio" aria-checked={value === m.id} onClick={() => onChange(m.id)} className={methodBtn(value === m.id)}>
                <span className="mb-1">{m.icon}</span>
                <span className="text-[11px] leading-tight text-center">{m.label}</span>
              </button>
            ))}
          </div>
        </div>
      )}
    </div>
  );
}

// <option>s for a method filter: the bank types under a "Bank Account" heading.
export function MethodOptions({ methods = CUSTOMER_METHODS }) {
  const plain = methods.filter((m) => !m.group);
  const bank = methods.filter((m) => m.group === 'bank');
  return (
    <>
      {plain.slice(0, 1).map((m) => <option key={m.id} value={m.id}>{m.label}</option>)}
      <optgroup label="Bank Account">
        {bank.map((m) => <option key={m.id} value={m.id}>{m.label}</option>)}
      </optgroup>
      {plain.slice(1).map((m) => <option key={m.id} value={m.id}>{m.label}</option>)}
    </>
  );
}

// Toast text after a payment: which bills it cleared and what went to credit.
export function paymentSummary(data, money) {
  if (data?.pending) return 'Pending clearance: it counts as paid once it is marked cleared';
  // a cheque to a vendor pays the receiving now; its status is followed on the vendor's Pending tab
  const cheque = data?.chequePending ? ['the cheque stays pending until it clears'] : [];
  const parts = (data?.clearedInvoices || data?.clearedReceivings || []).map(
    (c) => `${c.invoiceNumber || c.receivingNumber} ${c.status === 'paid' ? 'paid' : `−${money(c.applied)}`}`,
  );
  if (data?.creditAdded > 0) parts.push(`${money(data.creditAdded)} kept as credit for the next bill`);
  return [...parts, ...cheque].join(' · ');
}

// --- Payment clearance (cheque / wire) -------------------------------------------------------------

// Older payments may say "cheque" or "bank".
const OLD_NAMES = { cheque: 'check', bank: 'bank_transfer' };
export const methodId = (id) => OLD_NAMES[id] || id;
export const methodLabel = (id) => CUSTOMER_METHODS.find((m) => m.id === methodId(id))?.label || id;
// Vendor payments save free text ("wire", "ach", older "bank_transfer").
export const vendorMethodLabel = (id) => {
  const s = String(id || '');
  const m = VENDOR_METHODS.find((x) => x.id === s) || CUSTOMER_METHODS.find((x) => x.id === methodId(s));
  return m ? m.label : s.replace(/_/g, ' ').replace(/\b\w/g, (c) => c.toUpperCase());
};

// Which methods wait as "pending" until marked cleared (Settings → Payments). Read once per page load.
const DEFAULT_SETTINGS = { clearanceMethods: ['check', 'bank_transfer', 'ach'] };
let cachedSettings = null;
let loadingSettings = null;
export function usePaymentSettings() {
  const [s, setS] = useState(cachedSettings || DEFAULT_SETTINGS);
  useEffect(() => {
    if (cachedSettings) return;
    loadingSettings ||= api.get('/settings/payments').then((r) => (cachedSettings = r.data)).catch(() => DEFAULT_SETTINGS);
    let live = true;
    loadingSettings.then((v) => live && setS(v));
    return () => { live = false; };
  }, []);
  return s;
}
export const resetPaymentSettings = (v) => {
  cachedSettings = v || null;
  loadingSettings = null;
};
export const needsClearing = (method, settings) => (settings?.clearanceMethods || []).includes(methodId(method));

// A payment still waiting for the bank, taken there (deposited) or not: it pays nothing yet.
export const isWaiting = (status) => status === 'pending' || status === 'deposited';

// pending / deposited / cleared / bounced / cancelled
// A cheque taken to the bank says when: "Deposited (deposited 02 Dec 2026)".
export function PaymentStatusBadge({ status, depositedAt }) {
  const { t } = useI18n();
  if (status !== 'deposited' || !depositedAt) return <StatusBadge status={status} />;
  return (
    <span className="inline-flex flex-col items-start gap-0.5">
      <StatusBadge status={status} />
      <span className="text-[11px] text-amber-800 whitespace-nowrap" data-testid="deposited-note">({t('pay.deposited', 'deposited')} {formatDate(depositedAt)})</span>
    </span>
  );
}

// What a pending payment is called in badges and notes: "Cheque", "Wire", "ACH", "Zelle", "Card", "Cash",
// else "Payment" (any method can be set to wait in Settings → Payments).
export function useClearanceNoun() {
  const { t } = useI18n();
  return (method) => {
    const m = methodId(method);
    if (m === 'check') return t('pay.cheque', 'Cheque');
    if (m === 'bank_transfer') return t('pay.wire', 'Wire');
    if (m === 'ach') return t('pay.ach', 'ACH');
    if (m === 'zelle') return t('inv.zelle_only', 'Zelle');
    if (m === 'card') return t('inv.card', 'Card');
    if (m === 'cash') return t('inv.cash', 'Cash');
    return t('pay.payment', 'Payment');
  };
}

// Next to an invoice's status: "Cheque pending $1,250.00 (#1049)" (amber) or "Cheque bounced #1049" (red, 30 days).
// A long cheque # / reference would push the badge off a phone screen: the badge shows the start of it.
const shortRef = (r) => (String(r).length > 16 ? `${String(r).slice(0, 15)}…` : r);

export function InvoicePaymentBadge({ inv, className = '' }) {
  const money = useMoney();
  const { t } = useI18n();
  const noun = useClearanceNoun();
  if (!inv) return null;
  const out = [];
  if (inv.pendingCount > 0) {
    const what = inv.pendingCount > 1 ? t('pay.payments', 'Payments') : noun(inv.pendingMethod);
    out.push(
      <span key="p" className="inline-flex items-center gap-1 px-2 py-0.5 rounded-sm text-[11px] font-semibold bg-amber-100 text-amber-800 whitespace-nowrap">
        <Clock size={11} /> {what} {t('pay.pending_word', 'pending')} {money(inv.pendingAmount)}
        {inv.pendingCount === 1 && inv.pendingReference ? ` (#${shortRef(inv.pendingReference)})` : ''}
      </span>,
    );
  }
  if (inv.bounced) {
    out.push(
      <span key="b" className="inline-flex items-center gap-1 px-2 py-0.5 rounded-sm text-[11px] font-semibold bg-red-100 text-red-700 whitespace-nowrap">
        <CircleAlert size={11} /> {noun(inv.bounced.method)} {t('pay.bounced_word', 'bounced')}
        {inv.bounced.reference ? ` #${shortRef(inv.bounced.reference)}` : ''}
      </span>,
    );
  }
  return out.length ? <span className={`flex flex-wrap gap-1 ${className}`}>{out}</span> : null;
}

// Extra fields for a cheque (bank, date on the cheque) and the note that it stays pending until cleared.
export function ClearanceFields({ method, settings, bankName, onBankName, chequeDate, onChequeDate }) {
  const { t } = useI18n();
  const noun = useClearanceNoun();
  const m = methodId(method);
  const waits = needsClearing(m, settings);
  return (
    <>
      {m === 'check' && (
        <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
          <Field label={t('pay.bank_name', 'Bank (optional)')}>
            <input type="text" maxLength={100} placeholder="e.g. TD Bank" value={bankName} onChange={(e) => onBankName(e.target.value)} className={inputCls} />
          </Field>
          <Field label={t('pay.cheque_date', 'Date on cheque (optional)')}>
            <DateInput value={chequeDate} onChange={onChequeDate} aria-label="Date on cheque" />
          </Field>
        </div>
      )}
      {waits && (
        <p className="text-xs text-amber-900 bg-amber-50 border border-amber-200 rounded-md px-2.5 py-1.5 flex items-start gap-1.5" data-testid="pending-note">
          <Clock size={14} className="shrink-0 mt-0.5" />
          <span>
            {m === 'other' ? t('pay.other_word', 'Other') : noun(m)} {t('pay.pending_note', 'payments stay pending until someone marks them cleared. The invoice and the customer\'s balance only count the money then.')}
          </span>
        </p>
      )}
    </>
  );
}
