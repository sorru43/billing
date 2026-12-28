import { useEffect, useRef, useState } from 'react';
import { toast } from 'react-toastify';
import { api } from '../api.js';
import { Link, useLocation } from 'react-router';
import { useAuth, logoUrl } from '../auth.jsx';
import { Field, Loader, SubmitButton, Toggle, inputCls } from '../components/ui.jsx';
import ForecastSettings from '../components/ForecastSettings.jsx';
import { Landmark } from 'lucide-react';
import { CUSTOMER_METHODS, resetPaymentSettings } from '../components/PaymentMethods.jsx';
import { RAW_PART_LIST, resetPrintSettings } from '../components/CompactInvoicePrint.jsx';
import { WatermarkArt, resetWatermarkSettings, watermarkCapped } from '../components/Watermark.jsx';
import { LicenceTypesSettings } from '../components/Licences.jsx';
import { StaffPaySettings } from '../components/StaffPay.jsx';
import StockReasonsSettings from '../components/StockReasonsSettings.jsx';
import EmailSettings from '../components/EmailSettings.jsx';
import { MinProfitSettings } from '../components/MinProfit.jsx';

export function CompanySettings() {
  const { can, refresh } = useAuth();
  const [form, setForm] = useState(null);
  const [errors, setErrors] = useState({});
  const [saving, setSaving] = useState(false);
  const editable = can('settings', 'edit');

  useEffect(() => {
    api.get('/settings/company').then((r) => setForm(r.data)).catch((e) => toast.error(e.message));
  }, []);
  const set = (k) => (e) => setForm((f) => ({ ...f, [k]: e.target.value }));

  const save = async (e) => {
    e.preventDefault();
    setSaving(true);
    setErrors({});
    try {
      await api.put('/settings/company', form);
      toast.success('Company settings saved');
      refresh();
    } catch (err) {
      setErrors(err.errors || {});
      toast.error(err.message);
    } finally {
      setSaving(false);
    }
  };

  if (!form) return <Loader className="h-64" />;
  return (
    <div className="space-y-4">
    <div className="bg-white p-6 rounded-lg border border-gray-200">
      <h3 className="text-xl font-bold text-gray-950 mb-6">Company Settings</h3>
      <form onSubmit={save} className="space-y-4">
        <fieldset disabled={!editable} className="grid grid-cols-1 md:grid-cols-2 gap-4">
          <Field label="Company Name" required htmlFor="c-name" error={errors.companyName}>
            <input id="c-name" required maxLength={200} value={form.companyName || ''} onChange={set('companyName')} className={inputCls} />
          </Field>
          <Field label="Company Email" htmlFor="c-email" error={errors.email}>
            <input id="c-email" type="email" maxLength={200} value={form.email || ''} onChange={set('email')} className={inputCls} />
          </Field>
          <Field label="Phone" htmlFor="c-phone" error={errors.phone}>
            <input id="c-phone" maxLength={30} value={form.phone || ''} onChange={set('phone')} className={inputCls} />
          </Field>
          <div className="grid grid-cols-2 gap-4">
            <Field label="Currency" htmlFor="c-cur">
              <input id="c-cur" readOnly value="US Dollar ($)" className={`${inputCls} bg-gray-50`} />
            </Field>
            <Field label="Invoice Prefix" required htmlFor="c-prefix" error={errors.invoicePrefix}>
              <input id="c-prefix" required maxLength={10} value={form.invoicePrefix || ''} onChange={set('invoicePrefix')} className={inputCls} />
            </Field>
          </div>
          <Field label="Tax Number (optional)" htmlFor="c-tax" error={errors.taxNumber}>
            <input id="c-tax" maxLength={50} value={form.taxNumber || ''} onChange={set('taxNumber')} className={inputCls} placeholder="Printed in the invoice header" />
          </Field>
          <div className="md:col-span-2">
            <Field label="Address" htmlFor="c-addr" error={errors.address}>
              <textarea id="c-addr" rows={3} maxLength={1000} value={form.address || ''} onChange={set('address')} className={inputCls} />
            </Field>
          </div>
        </fieldset>
        <p className="text-xs text-gray-500">These details appear in the “Bill From” section of every invoice and on emailed reports.</p>
        {editable && (
          <div className="flex justify-end">
            <SubmitButton isLoading={saving} mode="edit" />
          </div>
        )}
      </form>
    </div>
      <div className="grid grid-cols-1 md:grid-cols-2 gap-4">
        <LogoCard
          kind="dashboard"
          title="Dashboard Logo"
          hint="Shown in the sidebar and on the sign-in page. PNG, JPG or WebP, up to 1 MB."
          accept="image/png,image/jpeg,image/webp"
          editable={editable}
        />
        <LogoCard
          kind="invoice"
          title="Invoice Logo"
          hint="Shown on invoices, invoice PDFs and emailed report PDFs. PNG or JPG, up to 1 MB."
          accept="image/png,image/jpeg"
          editable={editable}
        />
      </div>
      <InventorySettings editable={editable} />
      <ForecastSettings editable={editable} />
      <StockReasonsSettings editable={editable} />
      <PaymentSettings editable={editable} />
      <EmailSettings editable={editable} />
      <MinProfitSettings />
      <SalesRulesSettings editable={editable} />
      <LicenceTypesSettings editable={editable} />
      <QuotationSettings editable={editable} />
      <ExpenseSettings editable={editable} />
      <StaffPaySettings editable={editable} />
      <PrintSettings editable={editable} />
      <RawPrintSettings editable={editable} />
      <WatermarkSettings editable={editable} />
      <BarcodeLookupSettings editable={editable} />
    </div>
  );
}

// Admin switches: allow invoices to sell more than is in stock (stock goes below zero until it is received),
// whether billing staff tied to a location see every location's stock, a selling location's own prices,
// and transfers in two steps.
function InventorySettings({ editable }) {
  const [allow, setAllow] = useState(null);
  const [seeAll, setSeeAll] = useState(false);
  const [more, setMore] = useState({ pricesPerLocation: false, twoStepTransfers: false });
  const [saving, setSaving] = useState(false);
  useEffect(() => {
    api.get('/settings/inventory')
      .then((r) => {
        setAllow(r.data.allowOutOfStockSales);
        setSeeAll(r.data.staffSeeAllLocations);
        setMore({ pricesPerLocation: r.data.pricesPerLocation, twoStepTransfers: r.data.twoStepTransfers });
      })
      .catch((e) => toast.error(e.message));
  }, []);
  const changeMore = async (key, v, done) => {
    setSaving(true);
    try {
      const r = await api.put('/settings/inventory', { [key]: v });
      setMore({ pricesPerLocation: r.data.pricesPerLocation, twoStepTransfers: r.data.twoStepTransfers });
      toast.success(done);
    } catch (e) {
      toast.error(e.message);
    } finally {
      setSaving(false);
    }
  };
  const changeSeeAll = async (v) => {
    setSaving(true);
    try {
      const r = await api.put('/settings/inventory', { staffSeeAllLocations: v });
      setSeeAll(r.data.staffSeeAllLocations);
      toast.success(r.message);
    } catch (e) {
      toast.error(e.message);
    } finally {
      setSaving(false);
    }
  };
  const change = async (v) => {
    setSaving(true);
    try {
      const r = await api.put('/settings/inventory', { allowOutOfStockSales: v });
      setAllow(v);
      toast.success(r.message);
    } catch (e) {
      toast.error(e.message);
    } finally {
      setSaving(false);
    }
  };
  return (
    <div className="bg-white p-6 rounded-lg border border-gray-200">
      <h3 className="text-xl font-bold text-gray-950 mb-4">Inventory</h3>
      {allow === null ? (
        <Loader className="h-16" />
      ) : (
        <div className="flex items-start justify-between gap-6">
          <div>
            <p className="font-semibold text-gray-950">Allow selling products that are out of stock</p>
            <p className="text-sm text-gray-500 mt-1">
              Turn on when you sometimes sell items before their delivery is entered in the system. Invoices will then accept any quantity and the
              stock goes below zero (shown in red) until you receive the stock. When off, an invoice cannot sell more than is in stock.
            </p>
          </div>
          <Toggle name="allow-oversell" checked={allow} disabled={!editable || saving} onChange={change} />
        </div>
      )}
      {allow !== null && (
        <div className="flex items-start justify-between gap-6 mt-5 pt-5 border-t border-gray-100">
          <div>
            <p className="font-semibold text-gray-950">Billing staff tied to a location see every location's stock</p>
            <p className="text-sm text-gray-500 mt-1">
              When off, staff who make invoices and are tied to a shop or warehouse see only the stock there. Location Managers always see only their own location.
            </p>
          </div>
          <Toggle name="staff-see-all-locations" checked={seeAll} disabled={!editable || saving} onChange={changeSeeAll} />
        </div>
      )}
      {allow !== null && (
        <div className="flex items-start justify-between gap-6 mt-5 pt-5 border-t border-gray-100">
          <div>
            <p className="font-semibold text-gray-950">Prices per location</p>
            <p className="text-sm text-gray-500 mt-1">
              When off, a product has one price everywhere. When on, a selling location can have its own price for a product (set from Inventory); where it has
              none, the product's price applies. Invoices and quotations use the price of the location they sell from. A customer's own price still comes first.
            </p>
          </div>
          <Toggle name="prices-per-location" checked={more.pricesPerLocation} disabled={!editable || saving}
            onChange={(v) => changeMore('pricesPerLocation', v, v ? 'Prices per location turned ON' : 'Prices per location turned OFF')} />
        </div>
      )}
      {allow !== null && (
        <div className="flex items-start justify-between gap-6 mt-5 pt-5 border-t border-gray-100">
          <div>
            <p className="font-semibold text-gray-950">Transfers need Dispatched / Received</p>
            <p className="text-sm text-gray-500 mt-1">
              When off, a transfer moves the stock at once. When on, the sender marks it Dispatched and the stock leaves; the receiving location is told,
              checks the goods and marks it Received. Missing units are flagged for the admin, and only the admin can cancel after dispatch. Transfers
              already in transit when this is turned off are still received the same way.
            </p>
          </div>
          <Toggle name="two-step-transfers" checked={more.twoStepTransfers} disabled={!editable || saving}
            onChange={(v) => changeMore('twoStepTransfers', v, v ? 'Two-step transfers turned ON' : 'Two-step transfers turned OFF')} />
        </div>
      )}
    </div>
  );
}

// Customer balance emails: off until the shop turns them on. One customer is opted out on their own record.
// Payment clearance: which methods are saved as "pending" until someone marks them cleared.
function PaymentSettings({ editable }) {
  const [methods, setMethods] = useState(null);
  const [saving, setSaving] = useState(false);
  useEffect(() => {
    api.get('/settings/payments').then((r) => setMethods(r.data.clearanceMethods)).catch((e) => toast.error(e.message));
  }, []);
  const toggle = async (id) => {
    const before = methods;
    const next = methods.includes(id) ? methods.filter((m) => m !== id) : [...methods, id];
    setMethods(next); // show the change at once; put it back if saving fails
    setSaving(true);
    try {
      const r = await api.put('/settings/payments', { clearanceMethods: next });
      setMethods(r.data.clearanceMethods);
      resetPaymentSettings(r.data);
      toast.success(r.message);
    } catch (e) {
      setMethods(before);
      toast.error(e.message);
    } finally {
      setSaving(false);
    }
  };
  const methodBox = (m) => (
    <label key={m.id} className={`flex items-center gap-2 p-2 rounded-md border text-sm ${methods.includes(m.id) ? 'border-amber-300 bg-amber-50' : 'border-gray-200'}`}>
      <input
        type="checkbox"
        checked={methods.includes(m.id)}
        disabled={!editable || saving}
        onChange={() => toggle(m.id)}
        className="h-4 w-4 accent-purple-600"
        aria-label={`${m.label} waits for clearing`}
      />
      {m.icon} {m.label}
      {methods.includes(m.id) && <span className="ml-auto text-[11px] font-semibold text-amber-800">pending until cleared</span>}
    </label>
  );
  return (
    <div className="bg-white p-6 rounded-lg border border-gray-200" data-testid="payment-settings">
      <h3 className="text-xl font-bold text-gray-950 mb-1">Payments</h3>
      <p className="text-sm text-gray-500 mb-4">
        Ticked methods are saved as <b>pending</b>: the invoice stays unpaid and the customer's balance unchanged until someone marks the
        payment cleared on the Pending Payments page (or bounced, if the bank returns it). Untick a method to count it as paid at once.
      </p>
      {methods === null ? (
        <Loader className="h-16" />
      ) : (
        <div className="space-y-3">
          <div className="grid grid-cols-2 sm:grid-cols-3 gap-2">
            {CUSTOMER_METHODS.filter((m) => !m.group).map(methodBox)}
          </div>
          <div className="rounded-md border border-gray-200 p-2" role="group" aria-label="Bank Account">
            <p className="text-xs font-bold uppercase tracking-wide text-gray-500 mb-2 flex items-center gap-1.5">
              <Landmark size={14} /> Bank Account
            </p>
            <div className="grid grid-cols-2 lg:grid-cols-4 gap-2">
              {CUSTOMER_METHODS.filter((m) => m.group === 'bank').map(methodBox)}
            </div>
          </div>
        </div>
      )}
    </div>
  );
}

// Sales rules (server rules.js): what happens when an invoice goes over a customer's credit limit, and
// how long an admin's approval can be used.
const RULE_MODE_CHOICES = [
  { value: 'block', title: 'Block', text: 'Nobody can save it. Change the invoice, the limit or the licence.' },
  { value: 'warn', title: 'Warning only', text: 'A warning; anyone may continue. Kept in the overrides report.' },
  { value: 'approval', title: 'Admin approval', text: 'Staff ask an admin; an admin continues with a reason. (Recommended)' },
];
function SalesRulesSettings({ editable }) {
  const [s, setS] = useState(null);
  const [saving, setSaving] = useState(false);
  const [errors, setErrors] = useState({});
  useEffect(() => {
    api.get('/settings/sales-rules').then((r) => setS(r.data)).catch((e) => toast.error(e.message));
  }, []);
  const save = async (e) => {
    e.preventDefault();
    setSaving(true);
    setErrors({});
    try {
      const r = await api.put('/settings/sales-rules', s);
      setS(r.data);
      toast.success(r.message);
    } catch (err) {
      setErrors(err.errors || {});
      toast.error(err.message);
    } finally {
      setSaving(false);
    }
  };
  return (
    <div className="bg-white p-6 rounded-lg border border-gray-200" data-testid="sales-rules-settings">
      <h3 className="text-xl font-bold text-gray-950 mb-1">Sales Rules</h3>
      <p className="text-sm text-gray-500 mb-4">What happens when an invoice goes over a customer's credit limit, or sells something the customer has no valid licence for.</p>
      {s === null ? (
        <Loader className="h-16" />
      ) : (
        <form onSubmit={save} className="space-y-4">
          <fieldset disabled={!editable || saving} className="space-y-4">
            {[['creditLimitMode', 'Credit limit crossed'], ['licenceMode', 'Licence missing / expired']].map(([key, title]) => (
              <div key={key}>
                <p className="text-sm font-medium text-gray-700 mb-2">{title}</p>
                <div className="grid grid-cols-1 md:grid-cols-3 gap-2" role="radiogroup" aria-label={title}>
                  {RULE_MODE_CHOICES.map((m) => (
                    <label key={m.value} className={`flex items-start gap-2 p-3 rounded-md border text-sm cursor-pointer ${s[key] === m.value ? 'border-purple-600 bg-purple-50' : 'border-gray-200'}`}>
                      <input type="radio" name={key} checked={s[key] === m.value} onChange={() => setS({ ...s, [key]: m.value })} className="mt-0.5 accent-purple-600" />
                      <span>
                        <span className="block font-semibold text-gray-950">{m.title}</span>
                        <span className="block text-xs text-gray-500">{m.text}</span>
                      </span>
                    </label>
                  ))}
                </div>
              </div>
            ))}
            <Field label="Warn about a licence this many days before it expires" htmlFor="rules-expiry-days" error={errors.expiryWarningDays}>
              <input id="rules-expiry-days" type="number" required min={0} max={365} step={1} value={s.expiryWarningDays}
                onChange={(e) => setS({ ...s, expiryWarningDays: e.target.value === '' ? '' : Number(e.target.value) })} className={`${inputCls} w-32`} />
            </Field>
            <Field label="An admin's approval can be used for (minutes)" htmlFor="rules-minutes" error={errors.approvalMinutes}>
              <input id="rules-minutes" type="number" required min={5} max={1440} step={1} value={s.approvalMinutes}
                onChange={(e) => setS({ ...s, approvalMinutes: e.target.value === '' ? '' : Number(e.target.value) })} className={`${inputCls} w-32`} />
            </Field>
          </fieldset>
          {editable && (
            <div className="flex justify-end">
              <SubmitButton isLoading={saving} mode="edit" />
            </div>
          )}
        </form>
      )}
    </div>
  );
}

// Quotations (Module 6): number prefix, how long one stays valid, the terms a new one starts with, and
// whether a sent (not yet approved) one may already become an invoice.
function QuotationSettings({ editable }) {
  const [s, setS] = useState(null);
  const [saving, setSaving] = useState(false);
  const [errors, setErrors] = useState({});
  useEffect(() => {
    api.get('/settings/quotation').then((r) => setS(r.data)).catch((e) => toast.error(e.message));
  }, []);
  const save = async (e) => {
    e.preventDefault();
    setSaving(true);
    setErrors({});
    try {
      // the days box is hidden while quotations don't expire: an emptied one is not sent
      const { validityDays, ...rest } = s;
      const r = await api.put('/settings/quotation', !s.validityEnabled && validityDays === '' ? rest : s);
      setS(r.data);
      toast.success(r.message);
    } catch (err) {
      setErrors(err.errors || {});
      toast.error(err.message);
    } finally {
      setSaving(false);
    }
  };
  return (
    <div className="bg-white p-6 rounded-lg border border-gray-200" data-testid="quotation-settings">
      <h3 className="text-xl font-bold text-gray-950 mb-1">Quotations</h3>
      <p className="text-sm text-gray-500 mb-4">Quotations change no stock or balance. Past their valid-until date they expire (an admin can extend them).</p>
      {s === null ? (
        <Loader className="h-16" />
      ) : (
        <form onSubmit={save} className="space-y-4">
          <fieldset disabled={!editable || saving} className="space-y-4">
            <Field label="Number prefix" htmlFor="quote-prefix" error={errors.prefix}>
              <input id="quote-prefix" required maxLength={10} value={s.prefix} onChange={(e) => setS({ ...s, prefix: e.target.value })} className={`${inputCls} w-40`} />
            </Field>
            <label className="flex items-center gap-2 text-sm text-gray-700">
              <input type="checkbox" checked={s.validityEnabled} onChange={(e) => setS({ ...s, validityEnabled: e.target.checked })} className="h-4 w-4 accent-purple-600" />
              Quotations expire
            </label>
            {s.validityEnabled && (
              <Field label="Valid for (days)" htmlFor="quote-days" error={errors.validityDays}>
                <input id="quote-days" type="number" required min={1} max={365} step={1} value={s.validityDays}
                  onChange={(e) => setS({ ...s, validityDays: e.target.value === '' ? '' : Number(e.target.value) })} className={`${inputCls} w-32`} />
              </Field>
            )}
            <Field label="Terms a new quotation starts with" htmlFor="quote-terms-default" error={errors.defaultTerms}>
              <textarea id="quote-terms-default" rows={3} maxLength={5000} value={s.defaultTerms} onChange={(e) => setS({ ...s, defaultTerms: e.target.value })} className={inputCls} />
            </Field>
            <label className="flex items-center gap-2 text-sm text-gray-700">
              <input type="checkbox" checked={s.allowConvertWhenSent} onChange={(e) => setS({ ...s, allowConvertWhenSent: e.target.checked })} className="h-4 w-4 accent-purple-600" />
              Allow Convert to Invoice on a sent quotation (before it is approved)
            </label>
          </fieldset>
          {editable && (
            <div className="flex justify-end">
              <SubmitButton isLoading={saving} mode="edit" />
            </div>
          )}
        </form>
      )}
    </div>
  );
}

// Expenses (Module 2): the day a salary week starts and the day salaries are paid (each staff member's
// weekly salary becomes due on that day).
const WEEKDAY_NAMES = ['Monday', 'Tuesday', 'Wednesday', 'Thursday', 'Friday', 'Saturday', 'Sunday'];
function ExpenseSettings({ editable }) {
  const [s, setS] = useState(null);
  const [saving, setSaving] = useState(false);
  useEffect(() => {
    api.get('/settings/expenses').then((r) => setS(r.data)).catch((e) => toast.error(e.message));
  }, []);
  const save = async (e) => {
    e.preventDefault();
    setSaving(true);
    try {
      const r = await api.put('/settings/expenses', s);
      setS(r.data);
      toast.success(r.message);
    } catch (err) {
      toast.error(err.message);
    } finally {
      setSaving(false);
    }
  };
  return (
    <div className="bg-white p-6 rounded-lg border border-gray-200" data-testid="expense-settings">
      <h3 className="text-xl font-bold text-gray-950 mb-1">Expenses</h3>
      <p className="text-sm text-gray-500 mb-4">Each active weekly staff member's salary becomes a Due expense once a week, on the pay day; a monthly one's on the last day of the month.</p>
      {s === null ? (
        <Loader className="h-16" />
      ) : (
        <form onSubmit={save} className="space-y-4">
          <fieldset disabled={!editable || saving} className="grid grid-cols-1 sm:grid-cols-2 gap-4">
            <Field label="The salary week starts on" htmlFor="ex-week-start">
              <select id="ex-week-start" value={s.salaryWeekStart} onChange={(e) => setS({ ...s, salaryWeekStart: Number(e.target.value) })} className={`${inputCls} bg-white`}>
                {WEEKDAY_NAMES.map((d, i) => <option key={d} value={i + 1}>{d}</option>)}
              </select>
            </Field>
            <Field label="Salaries are paid on" htmlFor="ex-pay-day">
              <select id="ex-pay-day" value={s.salaryPayDay} onChange={(e) => setS({ ...s, salaryPayDay: Number(e.target.value) })} className={`${inputCls} bg-white`}>
                {WEEKDAY_NAMES.map((d, i) => <option key={d} value={i + 1}>{d}</option>)}
              </select>
            </Field>
          </fieldset>
          {editable && (
            <div className="flex justify-end">
              <SubmitButton isLoading={saving} mode="edit" />
            </div>
          )}
        </form>
      )}
    </div>
  );
}

// Invoice Print (Module 7): compact wholesale layout (30+ lines per A4 page) or the classic one, long names,
// category / brand next to the name, and terms printed under the last page's items. Used by Print and the PDF.
function PrintSettings({ editable }) {
  const [s, setS] = useState(null);
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState('');
  useEffect(() => {
    api.get('/settings/print').then((r) => setS(r.data)).catch((e) => toast.error(e.message));
  }, []);
  const save = async (e) => {
    e.preventDefault();
    setSaving(true);
    setError('');
    try {
      const r = await api.put('/settings/print', s);
      setS(r.data);
      resetPrintSettings(r.data);
      toast.success(r.message);
    } catch (err) {
      setError(err.message);
      toast.error(err.message);
    } finally {
      setSaving(false);
    }
  };
  const layoutCard = (id, title, text) => (
    <label className={`flex items-start gap-2 p-3 rounded-md border text-sm cursor-pointer ${s.layout === id ? 'border-purple-600 bg-purple-50' : 'border-gray-200'}`}>
      <input type="radio" name="print-layout" value={id} checked={s.layout === id} onChange={() => setS({ ...s, layout: id })} className="mt-0.5 accent-purple-600" />
      <span>
        <span className="block font-semibold text-gray-950">{title}</span>
        <span className="block text-xs text-gray-500">{text}</span>
      </span>
    </label>
  );
  return (
    <div className="bg-white p-6 rounded-lg border border-gray-200" data-testid="print-settings">
      <h3 className="text-xl font-bold text-gray-950 mb-1">Invoice Print</h3>
      <p className="text-sm text-gray-500 mb-4">How invoices look when printed and in the PDF (download and email).</p>
      {s === null ? (
        <Loader className="h-16" />
      ) : (
        <form onSubmit={save} className="space-y-4">
          <fieldset disabled={!editable || saving} className="space-y-4">
            <div className="grid grid-cols-1 md:grid-cols-2 gap-2" role="radiogroup" aria-label="Print layout">
              {layoutCard('compact', 'Compact wholesale (recommended)', 'Small, light print: 30 or more lines per A4 page, the column header on every page, totals on the last page.')}
              {layoutCard('classic', 'Classic', 'The older large layout with bold text. Fewer lines per page.')}
            </div>
            <div className={s.layout === 'classic' ? 'opacity-50' : ''}>
              <div className="grid grid-cols-1 md:grid-cols-2 gap-4">
                <label className="flex items-center gap-2 text-sm text-gray-700">
                  <input type="checkbox" checked={s.wrapNames} onChange={(e) => setS({ ...s, wrapNames: e.target.checked })} className="h-4 w-4 accent-purple-600" />
                  Long product names may take two lines (otherwise cut to one line with “…”)
                </label>
                <Field label="Show next to the product name" htmlFor="print-under">
                  <select id="print-under" value={s.showUnderName} onChange={(e) => setS({ ...s, showUnderName: e.target.value })} className={inputCls}>
                    <option value="none">Nothing</option>
                    <option value="category">Category</option>
                    <option value="brand">Brand</option>
                  </select>
                </Field>
              </div>
              <Field label="Terms (printed at the bottom of the last page)" htmlFor="print-terms" error={error && /terms/i.test(error) ? error : ''}>
                <textarea id="print-terms" rows={3} maxLength={2000} value={s.terms} onChange={(e) => setS({ ...s, terms: e.target.value })} className={inputCls} placeholder="e.g. Goods remain our property until paid in full." />
              </Field>
            </div>
          </fieldset>
          {editable && (
            <div className="flex justify-end">
              <SubmitButton isLoading={saving} mode="edit" />
            </div>
          )}
        </form>
      )}
    </div>
  );
}

// Raw print: what the "Raw print" button on a quotation or invoice puts on paper, a tick per part. The normal
// Print and the PDF stay complete; the quotation / invoice itself keeps all its details.
function RawPrintSettings({ editable }) {
  const [s, setS] = useState(null);
  const [saving, setSaving] = useState(false);
  useEffect(() => {
    api.get('/settings/raw-print').then((r) => setS(r.data)).catch((e) => toast.error(e.message));
  }, []);
  const save = async (e) => {
    e.preventDefault();
    setSaving(true);
    try {
      const r = await api.put('/settings/raw-print', s);
      setS(r.data);
      toast.success(r.message);
    } catch (err) {
      toast.error(err.message);
    } finally {
      setSaving(false);
    }
  };
  return (
    <div className="bg-white p-6 rounded-lg border border-gray-200" data-testid="raw-print-settings">
      <h3 className="text-xl font-bold text-gray-950 mb-1">Raw Print</h3>
      <p className="text-sm text-gray-500 mb-4">
        What the <span className="font-semibold text-gray-700">Raw print</span> button on a quotation or an invoice puts on paper. Tick only what you
        want printed. The normal Print and the PDF stay complete, and nothing is removed from the quotation or invoice itself.
      </p>
      {s === null ? (
        <Loader className="h-16" />
      ) : (
        <form onSubmit={save} className="space-y-4">
          <fieldset disabled={!editable || saving} className="grid grid-cols-1 gap-x-6 gap-y-2 sm:grid-cols-2">
            <legend className="sr-only">Parts printed by Raw print</legend>
            {RAW_PART_LIST.map(([k, label]) => (
              <label key={k} className="flex items-center gap-2 text-sm text-gray-700">
                <input type="checkbox" checked={s[k]} onChange={(e) => setS({ ...s, [k]: e.target.checked })} className="h-4 w-4 accent-purple-600" />
                {label}
              </label>
            ))}
            <p className="text-xs text-gray-500 sm:col-span-2">Description and quantity always print.</p>
          </fieldset>
          {editable && (
            <div className="flex justify-end">
              <SubmitButton isLoading={saving} mode="edit" />
            </div>
          )}
        </form>
      )}
    </div>
  );
}

// Watermark (Module 5): faint text or image on every printed page of an invoice and its PDF. The preview
// is the same drawing the print uses (Watermark.jsx), on a small A4 sheet.
const WM_ANGLES = [
  { value: 0, label: 'Straight (0°)' },
  { value: -35, label: 'Diagonal (−35°)' },
  { value: -45, label: 'Steep (−45°)' },
];
function WatermarkSettings({ editable }) {
  const { logos, refreshLogos } = useAuth();
  const v = logos?.watermark;
  const [s, setS] = useState(null);
  const [saving, setSaving] = useState(false);
  const [busy, setBusy] = useState('');
  const [errors, setErrors] = useState({});
  const fileRef = useRef(null);
  useEffect(() => {
    api.get('/settings/watermark').then((r) => setS(r.data)).catch((e) => toast.error(e.message));
  }, []);
  const set = (patch) => setS((x) => ({ ...x, ...patch }));
  const save = async (e) => {
    e.preventDefault();
    setSaving(true);
    setErrors({});
    try {
      const r = await api.put('/settings/watermark', s);
      setS(r.data);
      resetWatermarkSettings(r.data);
      toast.success(r.message);
    } catch (err) {
      setErrors(err.errors || {});
      toast.error(err.message);
    } finally {
      setSaving(false);
    }
  };
  const upload = async (e) => {
    const file = e.target.files?.[0];
    e.target.value = '';
    if (!file) return;
    if (file.size > 1024 * 1024) return toast.error('Watermark image must be 1 MB or smaller');
    setBusy('upload');
    try {
      await api.upload('/settings/logo/watermark', file);
      await refreshLogos();
      resetWatermarkSettings();
      setErrors((x) => ({ ...x, image: '' }));
      toast.success('Watermark image uploaded');
    } catch (err) {
      toast.error(err.message);
    } finally {
      setBusy('');
    }
  };
  const remove = async () => {
    if (!window.confirm('Remove the watermark image?')) return;
    setBusy('remove');
    try {
      await api.del('/settings/logo/watermark');
      await refreshLogos();
      toast.success('Watermark image removed');
    } catch (err) {
      toast.error(err.message);
    } finally {
      setBusy('');
    }
  };
  const toggleDoc = (doc, on) => set({ applyTo: on ? [...new Set([...s.applyTo, doc])] : s.applyTo.filter((d) => d !== doc) });
  const typeCard = (id, title) => (
    <label className={`flex-1 flex items-center gap-2 p-2.5 rounded-md border text-sm cursor-pointer ${s.type === id ? 'border-purple-600 bg-purple-50' : 'border-gray-200'}`}>
      <input type="radio" name="wm-type" value={id} checked={s.type === id} onChange={() => set({ type: id })} className="accent-purple-600" />
      <span className="font-medium text-gray-950">{title}</span>
    </label>
  );
  const pct = s ? Math.round(s.opacity * 100) : 0;

  return (
    <div className="bg-white p-6 rounded-lg border border-gray-200" data-testid="watermark-settings">
      <h3 className="text-xl font-bold text-gray-950 mb-1">Watermark</h3>
      <p className="text-sm text-gray-500 mb-4">Faint text or a picture across every printed page of an invoice and its PDF (download and email).</p>
      {s === null ? (
        <Loader className="h-16" />
      ) : (
        <form onSubmit={save} className="grid grid-cols-1 md:grid-cols-[1fr_220px] gap-6">
          <div className="space-y-4">
            <fieldset disabled={!editable || saving} className="space-y-4">
              <label className="flex items-center gap-2 text-sm font-medium text-gray-900">
                <input type="checkbox" checked={s.enabled} onChange={(e) => set({ enabled: e.target.checked })} className="h-4 w-4 accent-purple-600" />
                Print a watermark
              </label>
              <div className="flex gap-2" role="radiogroup" aria-label="Watermark type">
                {typeCard('text', 'Text')}
                {typeCard('image', 'Image')}
              </div>
              {s.type === 'text' ? (
                <div className="grid grid-cols-1 sm:grid-cols-[1fr_auto] gap-3">
                  <Field label="Watermark text" htmlFor="wm-text" error={errors.text}>
                    <input id="wm-text" maxLength={60} value={s.text} onChange={(e) => set({ text: e.target.value })} className={inputCls} placeholder="e.g. ACME DISTRIBUTORS" />
                  </Field>
                  <Field label="Colour" htmlFor="wm-color" error={errors.color}>
                    <input id="wm-color" type="color" value={s.color} onChange={(e) => set({ color: e.target.value })} className="h-10 w-16 rounded-md border border-gray-300 bg-white p-1" />
                  </Field>
                </div>
              ) : (
                <div className="space-y-1">
                  <p className="text-sm text-gray-700">{v ? 'Image uploaded.' : 'No image yet.'} PNG or JPG, up to 1 MB. It prints centred.</p>
                  {errors.image && <p className="text-sm text-red-600">{errors.image}</p>}
                </div>
              )}
              <div className="grid grid-cols-1 sm:grid-cols-2 gap-4">
                <div>
                  <label htmlFor="wm-opacity" className="flex justify-between text-sm font-medium text-gray-700">
                    <span>Opacity</span>
                    <span data-testid="wm-opacity-value">{pct}%</span>
                  </label>
                  <input id="wm-opacity" type="range" min={3} max={30} step={1} value={pct} onChange={(e) => set({ opacity: Number(e.target.value) / 100 })} className="w-full accent-purple-600" />
                  <p className="text-xs text-gray-500">Kept light (30% at most) so the invoice stays easy to read.</p>
                </div>
                <div>
                  <label htmlFor="wm-size" className="flex justify-between text-sm font-medium text-gray-700">
                    <span>Size</span>
                    <span data-testid="wm-size-value">{s.size}% of the page width</span>
                  </label>
                  <input id="wm-size" type="range" min={10} max={100} step={5} value={s.size} onChange={(e) => set({ size: Number(e.target.value) })} className="w-full accent-purple-600" />
                  {s.type === 'text' && watermarkCapped(s.text.trim(), s.size) && (
                    <p className="text-xs text-gray-500" data-testid="wm-size-capped">Short text grows little or no more from about here: it is kept no taller than 18% of the page.</p>
                  )}
                </div>
              </div>
              {s.type === 'text' && (
                <div className="flex flex-wrap gap-2" role="radiogroup" aria-label="Angle">
                  {WM_ANGLES.map((a) => (
                    <label key={a.value} className={`flex items-center gap-2 px-3 py-1.5 rounded-md border text-sm cursor-pointer ${s.angle === a.value ? 'border-purple-600 bg-purple-50' : 'border-gray-200'}`}>
                      <input type="radio" name="wm-angle" checked={s.angle === a.value} onChange={() => set({ angle: a.value })} className="accent-purple-600" />
                      {a.label}
                    </label>
                  ))}
                </div>
              )}
              <div className="flex flex-wrap gap-4 text-sm text-gray-700" role="group" aria-label="Print it on">
                <span className="font-medium">Print it on:</span>
                <label className="flex items-center gap-2">
                  <input type="checkbox" checked={s.applyTo.includes('invoice')} onChange={(e) => toggleDoc('invoice', e.target.checked)} className="h-4 w-4 accent-purple-600" />
                  Invoices
                </label>
                <label className="flex items-center gap-2">
                  <input type="checkbox" checked={s.applyTo.includes('quotation')} onChange={(e) => toggleDoc('quotation', e.target.checked)} className="h-4 w-4 accent-purple-600" />
                  Quotations (when they are added)
                </label>
              </div>
            </fieldset>
            {editable && (
              <div className="flex flex-wrap justify-end gap-2">
                {s.type === 'image' && (
                  <>
                    {v && (
                      <button type="button" onClick={remove} disabled={!!busy} className="px-4 py-2 text-sm font-medium text-gray-700 bg-white border border-gray-300 rounded-md hover:bg-gray-50 disabled:opacity-50">
                        {busy === 'remove' ? 'Removing...' : 'Remove Image'}
                      </button>
                    )}
                    <input ref={fileRef} type="file" accept="image/png,image/jpeg" className="hidden" onChange={upload} data-testid="wm-file" />
                    <button type="button" onClick={() => fileRef.current?.click()} disabled={!!busy} className="px-4 py-2 text-sm font-medium text-purple-700 bg-white border border-purple-600 rounded-md hover:bg-purple-50 disabled:opacity-50">
                      {busy === 'upload' ? 'Uploading...' : v ? 'Change Image' : 'Upload Image'}
                    </button>
                  </>
                )}
                <SubmitButton isLoading={saving} mode="edit" />
              </div>
            )}
          </div>
          <div>
            <p className="text-xs font-medium text-gray-500 mb-1">Preview (A4)</p>
            <div className="relative w-full aspect-[210/297] border border-gray-300 bg-white shadow-sm overflow-hidden" data-testid="wm-preview">
              {/* a sketch of an invoice under the watermark */}
              <div className="absolute inset-0 p-3 flex flex-col gap-1.5" aria-hidden="true">
                <div className="flex justify-between"><div className="h-3 w-14 bg-gray-300 rounded-sm" /><div className="h-3 w-10 bg-gray-400 rounded-sm" /></div>
                <div className="h-6 w-full border border-gray-200 rounded-sm mb-1" />
                <div className="h-2 w-full bg-gray-200" />
                {Array.from({ length: 22 }, (_, i) => <div key={i} className={`h-1.5 w-full ${i % 2 ? 'bg-gray-100' : 'bg-gray-50'}`} />)}
                <div className="ml-auto h-6 w-16 bg-gray-100 rounded-sm" />
              </div>
              <WatermarkArt wm={s} imageUrl={v ? logoUrl('watermark', v) : null} className="absolute inset-0 w-full h-full" />
              {!s.enabled && <span className="absolute bottom-1 left-0 right-0 text-center text-[10px] text-gray-500">Off: not printed</span>}
            </div>
          </div>
        </form>
      )}
    </div>
  );
}

// Barcode lookup sources: asked in order, free first, paid ones only when the free ones miss.
function BarcodeLookupSettings({ editable }) {
  const [data, setData] = useState(null);
  const [edits, setEdits] = useState({});
  const [testing, setTesting] = useState('');
  const [saving, setSaving] = useState(false);

  const load = (d) => {
    setData(d);
    setEdits(Object.fromEntries(d.sources.map((s) => [s.id, { enabled: s.enabled, apiKey: s.apiKey }])));
  };

  useEffect(() => {
    api.get('/settings/barcode-lookup').then((r) => load(r.data)).catch((e) => toast.error(e.message));
  }, []);

  const edit = (id, patch) => setEdits((all) => ({ ...all, [id]: { ...all[id], ...patch } }));

  const save = async () => {
    setSaving(true);
    try {
      const r = await api.put('/settings/barcode-lookup', { sources: edits });
      load(r.data);
      toast.success(r.message);
    } catch (e) {
      toast.error(e.message || 'Failed to save barcode lookup settings');
    } finally {
      setSaving(false);
    }
  };

  const test = async (id) => {
    setTesting(id);
    try {
      const r = await api.post('/settings/barcode-lookup/test', { source: id, apiKey: edits[id]?.apiKey || '' });
      toast.success(r.message);
    } catch (e) {
      toast.error(e.message || 'Test failed');
    } finally {
      setTesting('');
    }
  };

  return (
    <div className="bg-white p-6 rounded-lg border border-gray-200 space-y-4">
      <div>
        <h3 className="text-xl font-bold text-gray-950">Barcode Lookup</h3>
        <p className="text-sm text-gray-500 mt-1">
          When you look up a barcode, these sources are asked in this order and the first match fills in the product name, brand,
          category and photo. Free sources go first, so a paid source is only used when the free ones don&apos;t know the barcode.
          Every result is saved, so each barcode is looked up (and paid for) only once.
        </p>
        {data && (
          <p className="text-xs text-gray-500 mt-2">
            Saved so far: <span className="font-semibold text-gray-700">{data.saved.found.toLocaleString()}</span> found,{' '}
            <span className="font-semibold text-gray-700">{data.saved.notFound.toLocaleString()}</span> not found
          </p>
        )}
      </div>

      {!data ? (
        <Loader className="h-12" />
      ) : (
        <>
          <ol className="divide-y divide-gray-100 border border-gray-200 rounded-md">
            {/* The store's own list: always asked first, free, managed under Import & Export. */}
            <li className="p-4">
              <div className="flex flex-wrap items-center gap-2">
                <span className="text-xs font-bold text-gray-400">0.</span>
                <span className="font-semibold text-gray-950">Your barcode list</span>
                <span
                  className={`text-[11px] font-semibold px-2 py-0.5 rounded-full ${data.list?.count ? 'bg-emerald-100 text-emerald-800' : 'bg-gray-100 text-gray-600'}`}
                >
                  {data.list?.count ? `${data.list.count.toLocaleString()} barcodes` : 'Empty'}
                </span>
                <span className="text-xs text-purple-700 font-medium">Free</span>
              </div>
              <p className="text-xs text-gray-500 mt-1">
                Barcodes you imported (reference only, never products or stock). Always asked first. Manage it under{' '}
                <Link to="/admin/import-export" className="text-purple-700 hover:underline font-medium">
                  Import &amp; Export → Barcode List
                </Link>
                .
              </p>
            </li>
            {data.sources.map((s, i) => {
              const e = edits[s.id] || {};
              const needsKey = s.key === 'required' && !e.apiKey;
              const status = !e.enabled
                ? { label: 'Off', cls: 'bg-gray-100 text-gray-600' }
                : needsKey
                  ? { label: 'Needs key', cls: 'bg-amber-100 text-amber-800' }
                  : { label: 'Active', cls: 'bg-emerald-100 text-emerald-800' };
              return (
                <li key={s.id} className="p-4 space-y-2">
                  <div className="flex items-start justify-between gap-4">
                    <div className="min-w-0">
                      <div className="flex flex-wrap items-center gap-2">
                        <span className="text-xs font-bold text-gray-400">{i + 1}.</span>
                        <a href={s.url} target="_blank" rel="noreferrer" className="font-semibold text-gray-950 hover:text-purple-700 hover:underline">
                          {s.label}
                        </a>
                        <span className={`text-[11px] font-semibold px-2 py-0.5 rounded-full ${status.cls}`}>{status.label}</span>
                        <span className="text-xs text-purple-700 font-medium">{s.cost}</span>
                      </div>
                      <p className="text-xs text-gray-500 mt-1">{s.note}</p>
                    </div>
                    <Toggle name={`lookup-${s.id}`} checked={e.enabled} disabled={!editable || saving} onChange={(v) => edit(s.id, { enabled: v })} />
                  </div>
                  <div className="flex gap-2 max-w-xl">
                    {s.key !== 'none' && (
                      <input
                        type="text"
                        autoComplete="off"
                        spellCheck={false}
                        aria-label={`${s.label} API key`}
                        placeholder={s.key === 'optional' ? 'API key (optional)' : 'API key'}
                        value={e.apiKey || ''}
                        disabled={!editable}
                        onChange={(ev) => edit(s.id, { apiKey: ev.target.value })}
                        onFocus={(ev) => ev.target.value.includes('•') && ev.target.select()}
                        className={inputCls}
                      />
                    )}
                    <button
                      type="button"
                      onClick={() => test(s.id)}
                      disabled={!!testing || needsKey}
                      className="px-3.5 py-2 text-xs font-semibold bg-gray-100 hover:bg-gray-200 text-gray-800 rounded-md border border-gray-300 disabled:opacity-50 cursor-pointer whitespace-nowrap transition-colors"
                    >
                      {testing === s.id ? 'Testing...' : 'Test'}
                    </button>
                  </div>
                </li>
              );
            })}
          </ol>

          {editable && (
            <div className="flex justify-end">
              <button
                type="button"
                onClick={save}
                disabled={saving}
                className="px-4 py-2 text-sm font-semibold text-white bg-purple-600 hover:bg-purple-700 rounded-md disabled:opacity-50 cursor-pointer shadow-xs transition-colors"
              >
                {saving ? 'Saving...' : 'Save'}
              </button>
            </div>
          )}
        </>
      )}
    </div>
  );
}

function LogoCard({ kind, title, hint, accept, editable }) {
  const { logos, refreshLogos } = useAuth();
  const v = logos?.[kind];
  const [busy, setBusy] = useState('');
  const fileRef = useRef(null);

  const upload = async (e) => {
    const file = e.target.files?.[0];
    e.target.value = '';
    if (!file) return;
    if (file.size > 1024 * 1024) return toast.error('Logo must be 1 MB or smaller');
    setBusy('upload');
    try {
      await api.upload(`/settings/logo/${kind}`, file);
      await refreshLogos();
      toast.success(`${title} updated`);
    } catch (err) {
      toast.error(err.message);
    } finally {
      setBusy('');
    }
  };
  const reset = async () => {
    if (!window.confirm(`Reset the ${title.toLowerCase()} to the default?`)) return;
    setBusy('reset');
    try {
      await api.del(`/settings/logo/${kind}`);
      await refreshLogos();
      toast.success(`${title} reset to default`);
    } catch (err) {
      toast.error(err.message);
    } finally {
      setBusy('');
    }
  };

  return (
    <div className="bg-white p-6 rounded-lg border border-gray-200 space-y-4">
      <div className="flex items-center justify-between">
        <h3 className="text-xl font-bold text-gray-950">{title}</h3>
        <span className="text-xs text-gray-500">{v ? 'Custom' : 'Default'}</span>
      </div>
      <div className="flex items-center justify-center h-28 rounded-md border border-dashed border-gray-300 bg-gray-50 p-4">
        <img src={logoUrl(kind, v)} alt={`${title} preview`} className="max-h-20 max-w-full object-contain" />
      </div>
      <p className="text-xs text-gray-500">{hint}</p>
      {editable && (
        <div className="flex justify-end gap-2">
          {v && (
            <button
              type="button"
              onClick={reset}
              disabled={!!busy}
              className="px-4 py-2 text-sm font-medium text-gray-700 bg-white border border-gray-300 rounded-md hover:bg-gray-50 disabled:opacity-50"
            >
              {busy === 'reset' ? 'Resetting...' : 'Reset to Default'}
            </button>
          )}
          <input ref={fileRef} type="file" accept={accept} className="hidden" onChange={upload} />
          <button
            type="button"
            onClick={() => fileRef.current?.click()}
            disabled={!!busy}
            className="px-4 py-2 text-sm font-medium text-white bg-purple-600 rounded-md hover:bg-purple-700 disabled:opacity-50"
          >
            {busy === 'upload' ? 'Uploading...' : v ? 'Change Logo' : 'Upload Logo'}
          </button>
        </div>
      )}
    </div>
  );
}

export function Profile() {
  const { user, refresh, can } = useAuth();
  const [form, setForm] = useState({ firstName: user.firstName, lastName: user.lastName, phone: user.phone });
  // an approver's own PIN for approving a sale below the minimum price on a staff member's screen
  const [pin, setPin] = useState({ pin: '', currentPassword: '' });
  const [pw, setPw] = useState({ currentPassword: '', newPassword: '', confirm: '' });
  const [login, setLogin] = useState({ email: user.email || '', currentPassword: '' });
  const [errors, setErrors] = useState({});
  const [saving, setSaving] = useState('');
  const { hash } = useLocation();
  useEffect(() => {
    if (hash === '#change-login') {
      const el = document.getElementById('change-login');
      el?.scrollIntoView({ behavior: 'smooth' });
      document.getElementById('l-email')?.focus({ preventScroll: true });
    }
  }, [hash]);

  const saveProfile = async (e) => {
    e.preventDefault();
    setSaving('profile');
    setErrors({});
    try {
      await api.put('/auth/profile', form);
      toast.success('Profile updated');
      refresh();
    } catch (err) {
      setErrors(err.errors || {});
      toast.error(err.message);
    } finally {
      setSaving('');
    }
  };
  const saveEmail = async (e) => {
    e.preventDefault();
    setErrors({});
    setSaving('email');
    try {
      await api.put('/auth/email', login);
      toast.success('Login email updated. Use the new email next time you sign in.');
      setLogin((l) => ({ ...l, currentPassword: '' }));
      refresh();
    } catch (err) {
      setErrors(err.errors || {});
      toast.error(err.message);
    } finally {
      setSaving('');
    }
  };
  const savePin = async (e, value = pin.pin) => {
    e?.preventDefault();
    setErrors({});
    setSaving('pin');
    try {
      const r = await api.put('/auth/approval-pin', { pin: value, currentPassword: pin.currentPassword });
      toast.success(r.message);
      setPin({ pin: '', currentPassword: '' });
      refresh();
    } catch (err) {
      setErrors(err.errors || {});
      toast.error(err.message);
    } finally {
      setSaving('');
    }
  };
  const savePassword = async (e) => {
    e.preventDefault();
    setErrors({});
    if (pw.newPassword !== pw.confirm) {
      setErrors({ confirm: 'Passwords do not match' });
      return;
    }
    setSaving('password');
    try {
      await api.put('/auth/password', { currentPassword: pw.currentPassword, newPassword: pw.newPassword });
      toast.success('Password changed. Other sessions have been signed out.');
      setPw({ currentPassword: '', newPassword: '', confirm: '' });
    } catch (err) {
      setErrors(err.errors || {});
      toast.error(err.message);
    } finally {
      setSaving('');
    }
  };

  return (
    <div className="grid grid-cols-1 lg:grid-cols-2 gap-4">
      <form onSubmit={saveProfile} className="bg-white p-6 rounded-lg border border-gray-200 space-y-4">
        <h3 className="text-xl font-bold text-gray-950">Profile</h3>
        <div className="grid grid-cols-1 md:grid-cols-2 gap-4">
          <Field label="First Name" required htmlFor="p-first" error={errors.firstName}>
            <input id="p-first" required maxLength={100} value={form.firstName} onChange={(e) => setForm({ ...form, firstName: e.target.value })} className={inputCls} />
          </Field>
          <Field label="Last Name" htmlFor="p-last">
            <input id="p-last" maxLength={100} value={form.lastName} onChange={(e) => setForm({ ...form, lastName: e.target.value })} className={inputCls} />
          </Field>
          <Field label="Phone" htmlFor="p-phone">
            <input id="p-phone" maxLength={30} value={form.phone} onChange={(e) => setForm({ ...form, phone: e.target.value })} className={inputCls} />
          </Field>
        </div>
        <div className="flex justify-end">
          <SubmitButton isLoading={saving === 'profile'} mode="edit" />
        </div>
      </form>
      <form id="change-login" onSubmit={saveEmail} className="bg-white p-6 rounded-lg border border-gray-200 space-y-4 scroll-mt-4">
        <h3 className="text-xl font-bold text-gray-950">Change Login Email</h3>
        <Field label="Login Email" required htmlFor="l-email" error={errors.email}>
          <input id="l-email" type="email" required maxLength={200} autoComplete="username" value={login.email} onChange={(e) => setLogin({ ...login, email: e.target.value })} className={inputCls} />
        </Field>
        <Field label="Current Password" required htmlFor="l-cur" error={errors.emailPassword || errors.currentPassword}>
          <input id="l-cur" type="password" required autoComplete="current-password" value={login.currentPassword} onChange={(e) => setLogin({ ...login, currentPassword: e.target.value })} className={inputCls} />
        </Field>
        <div className="flex justify-end">
          <SubmitButton isLoading={saving === 'email'}>{saving === 'email' ? 'Saving...' : 'Update Email'}</SubmitButton>
        </div>
      </form>
      <form onSubmit={savePassword} className="bg-white p-6 rounded-lg border border-gray-200 space-y-4">
        <h3 className="text-xl font-bold text-gray-950">Change Password</h3>
        <Field label="Current Password" required htmlFor="p-cur" error={errors.currentPassword}>
          <input id="p-cur" type="password" required autoComplete="current-password" value={pw.currentPassword} onChange={(e) => setPw({ ...pw, currentPassword: e.target.value })} className={inputCls} />
        </Field>
        <Field label="New Password" required htmlFor="p-new" error={errors.newPassword}>
          <input id="p-new" type="password" required minLength={10} autoComplete="new-password" value={pw.newPassword} onChange={(e) => setPw({ ...pw, newPassword: e.target.value })} className={inputCls} />
        </Field>
        <Field label="Confirm New Password" required htmlFor="p-conf" error={errors.confirm}>
          <input id="p-conf" type="password" required minLength={10} autoComplete="new-password" value={pw.confirm} onChange={(e) => setPw({ ...pw, confirm: e.target.value })} className={inputCls} />
        </Field>
        <div className="flex justify-end">
          <SubmitButton isLoading={saving === 'password'}>{saving === 'password' ? 'Saving...' : 'Update Password'}</SubmitButton>
        </div>
      </form>
      {can('sell_below_minimum') && (
        <form onSubmit={savePin} className="bg-white p-6 rounded-lg border border-gray-200 space-y-4" autoComplete="off" data-testid="approval-pin">
          <h3 className="text-xl font-bold text-gray-950">Approval PIN</h3>
          <p className="text-sm text-gray-600">
            Type it on a staff member's screen to approve a sale below the minimum price, instead of your login and password.
            {user.hasApprovalPin ? ' A PIN is set now; a new one replaces it.' : ' No PIN is set.'}
          </p>
          <Field label="New PIN (6 to 8 digits)" required htmlFor="p-pin" error={errors.pin}>
            <input id="p-pin" type="password" inputMode="numeric" required minLength={6} maxLength={8} autoComplete="new-password" value={pin.pin} onChange={(e) => setPin({ ...pin, pin: e.target.value.replace(/\D/g, '') })} className={inputCls} />
          </Field>
          <Field label="Current Password" required htmlFor="p-pin-cur" error={errors.pinPassword}>
            <input id="p-pin-cur" type="password" required autoComplete="current-password" value={pin.currentPassword} onChange={(e) => setPin({ ...pin, currentPassword: e.target.value })} className={inputCls} />
          </Field>
          <div className="flex items-center justify-end gap-3">
            {user.hasApprovalPin && (
              <button type="button" disabled={saving === 'pin' || !pin.currentPassword} onClick={() => savePin(null, '')} className="mr-auto text-sm font-semibold text-red-600 hover:underline cursor-pointer disabled:opacity-50">
                Remove PIN
              </button>
            )}
            <SubmitButton isLoading={saving === 'pin'}>{saving === 'pin' ? 'Saving...' : 'Save PIN'}</SubmitButton>
          </div>
        </form>
      )}
    </div>
  );
}
