import { useEffect, useLayoutEffect, useRef, useState } from 'react';
import { Link } from 'react-router';
import { Loader2, ScanBarcode, Trash2, Volume2, VolumeX } from 'lucide-react';
import { api } from '../api.js';
import { useAuth, useMoney } from '../auth.jsx';
import { useI18n } from '../i18n.jsx';
import { DateInput, Modal, useDebounced } from './ui.jsx';
import { useScannerKeys } from './BarcodeScan.jsx';
import { BelowMinimumNote } from './BelowMinimum.jsx';

// Fast invoice (/admin/invoices/fast): the New Invoice screen drawn as one page for the barcode scanner and
// the keyboard, like the shop's old desktop billing program. This file is only the drawing and the keys:
// the lines, prices, stock rule, customer, payment, the save and every popup belong to InvoiceCreate.jsx,
// which hands them in. Nothing about money is decided here.
//
// The switch at the top makes it an invoice or a quotation (no payment: F9 saves without printing).
// Keys: F2 customer · F3 find item · Enter / Tab next cell · ↑ ↓ other line · Ctrl+Delete remove line ·
// F8 hold · F9 payment · F10 save & print. The code cell at the foot of the grid has the cursor after each add.

const labelCls = 'block text-[11px] font-bold uppercase tracking-wider text-gray-500';
const boxCls =
  'h-10 w-full rounded border border-gray-200 px-2 text-sm text-gray-700 focus:outline-none focus:ring-1 focus:ring-purple-600 focus:border-purple-600';
const cellCls =
  'h-8 w-full rounded-md border border-transparent bg-transparent px-2 text-right font-mono text-[15px] tabular-nums text-gray-950 hover:border-gray-300 focus:border-purple-600 focus:bg-white focus:outline-none focus:ring-1 focus:ring-purple-600 [appearance:textfield] [&::-webkit-inner-spin-button]:appearance-none [&::-webkit-outer-spin-button]:appearance-none';
const kbdCls = 'inline-flex items-center rounded border px-1.5 py-0.5 text-[11px] font-bold';

function Kbd({ children, className = 'border-gray-300 bg-white text-gray-700 shadow-2xs' }) {
  return <kbd className={`${kbdCls} ${className}`}>{children}</kbd>;
}
// a price as it prints (39.90), while the cell being typed in keeps what was typed
const fixed2 = (v) => (v === '' || v == null || !Number.isFinite(Number(v)) ? v : Number(v).toFixed(2));

// What the customer owes and their limit, for the Bill To card (read from the same place as the credit bar).
function BalanceLine({ customerId }) {
  const { t } = useI18n();
  const money = useMoney();
  const [st, setSt] = useState(null);
  useEffect(() => {
    setSt(null);
    if (!customerId) return undefined;
    let live = true;
    api.get(`/customers/${customerId}/credit-status`).then((r) => live && setSt(r.data)).catch(() => {});
    return () => {
      live = false;
    };
  }, [customerId]);
  if (!st) return null;
  return (
    <span className="text-xs text-gray-600" data-testid="fast-balance">
      {t('fast.balance', 'Balance')} <span className="font-semibold text-gray-950">{money(st.outstanding)}</span>
      {st.limit != null && st.type === 'invoice_count' && <> · {t('fast.credit_limit', 'Credit limit')} {st.limit} {t('fast.open_invoices', 'open invoices')}</>}
      {st.limit != null && st.type !== 'invoice_count' && <> · {t('fast.credit_limit', 'Credit limit')} {money(st.limit)}</>}
    </span>
  );
}

// F3: look an item up by name. ↑ ↓ choose, Enter adds it (a matrix item opens its grid), Esc closes.
function FindItem({ text, onClose, onPick }) {
  const { t } = useI18n();
  const money = useMoney();
  const [q, setQ] = useState(text);
  const [results, setResults] = useState(null);
  const [at, setAt] = useState(0);
  const debounced = useDebounced(q, 200);
  useEffect(() => {
    let live = true;
    api.get('/products/search', { q: debounced })
      .then((r) => live && (setResults(r.data), setAt(0)))
      .catch(() => live && setResults([]));
    return () => {
      live = false;
    };
  }, [debounced]);
  const list = results || [];
  return (
    <Modal isOpen onClose={onClose} title={t('fast.find_item', 'Find item')} size="xl">
      <input
        autoFocus
        autoComplete="off"
        aria-label={t('fast.find_item', 'Find item')}
        placeholder={t('fast.find_hint', 'Type part of the name...')}
        value={q}
        onChange={(e) => setQ(e.target.value)}
        onKeyDown={(e) => {
          if (e.key === 'ArrowDown') (e.preventDefault(), setAt((i) => Math.min(i + 1, list.length - 1)));
          else if (e.key === 'ArrowUp') (e.preventDefault(), setAt((i) => Math.max(i - 1, 0)));
          else if (e.key === 'Escape') (e.preventDefault(), onClose());
          // the list on screen must be the one for what is typed (the search waits a moment after a key)
          else if (e.key === 'Enter') (e.preventDefault(), q === debounced && list[at] && onPick(list[at]));
        }}
        className={boxCls}
      />
      <div className="mt-2 max-h-80 overflow-y-auto rounded border border-gray-200" data-testid="find-list">
        {results && !list.length && <p className="px-3 py-2 text-sm text-gray-500">{t('fast.find_none', 'No products found')}</p>}
        {list.map((p, i) => (
          <button
            type="button"
            key={p.id}
            onClick={() => onPick(p)}
            onMouseEnter={() => setAt(i)}
            className={`flex w-full cursor-pointer justify-between gap-3 px-3 py-2 text-left text-sm ${i === at ? 'bg-purple-50' : ''}`}
          >
            <span>
              <span className="font-medium text-gray-950">{p.name}</span>
              {p.isMatrix && <span className="block text-xs text-gray-500">Matrix · {p.attributes.join(' × ')}</span>}
              {p.barcode && <span className="block font-mono text-xs text-gray-500">{p.barcode}</span>}
            </span>
            <span className={`whitespace-nowrap text-xs ${p.quantity <= 0 ? 'text-red-600' : 'text-gray-500'}`}>
              {p.isMatrix ? `${p.variantCount} variants · ` : ''}{p.quantity} {t('prod.in_stock', 'in stock')}
              {!p.isMatrix && p.selling_price != null ? ` · ${money(p.selling_price)}` : ''}
            </span>
          </button>
        ))}
      </div>
      <p className="mt-2 text-xs text-gray-500">
        <Kbd>↑</Kbd> <Kbd>↓</Kbd> {t('fast.find_keys_move', 'choose')} · <Kbd>Enter</Kbd> {t('fast.find_keys_add', 'add')} · <Kbd>Esc</Kbd> {t('action.close', 'Close')}
      </p>
    </Modal>
  );
}

export default function FastInvoiceLayout({
  topRef, dialogs, number, form, setForm, levelLabel, quoteInfo, customerLocked, customerPicker, typeCustomerName,
  customPrices, creditBar, licenceNote, locationSelect, lines, errors, total, stockOf, allowOversell, canPrice,
  belowMinimum, setRow, typeRate, priceOption, removeRow, onScan, scanBoxRef, scanStatus, scanBusy, scanSound, setScanSound,
  find, setFind, pickFound, payOpen, openPayment, closePayment, paymentSection, savePaid, saveAndPrint, saving,
  overlayOpen, fullScreenButton, holdBar, draftNotes, hold, isQuote, onSwitch, changeDate, changeDue, dueRequired,
}) {
  const { t } = useI18n();
  const { user } = useAuth();
  const money = useMoney();
  const [code, setCode] = useState('');
  const [active, setActive] = useState(null); // key of the line the cursor is on
  const [typing, setTyping] = useState(null); // key of the line whose price cell has the cursor
  // The page fills the window below the top bar (none in full screen), so the totals and the keys stay
  // in sight and a long invoice scrolls inside the grid.
  const [top, setTop] = useState(96);
  useLayoutEffect(() => {
    const fit = () => {
      const el = topRef.current;
      if (!el) return;
      const scroller = el.closest('main');
      setTop(Math.round(el.getBoundingClientRect().top + (scroller?.scrollTop || 0)) + 16);
    };
    fit();
    // the panel the page sits in grows when full screen takes the top bar away
    const panel = topRef.current?.closest('main');
    const watch = panel && typeof ResizeObserver !== 'undefined' ? new ResizeObserver(fit) : null;
    watch?.observe(panel);
    window.addEventListener('resize', fit);
    return () => {
      watch?.disconnect();
      window.removeEventListener('resize', fit);
    };
  }, [topRef]);
  const customerRef = useRef(null);
  const gridRef = useRef(null);

  const filled = lines.filter((l) => l.product);
  const pieces = filled.reduce((a, l) => a + (Number(l.quantity) || 0), 0);
  // shown apart, as the server will save them: the lines' own tax (only lines from a quotation carry any)
  const net = filled.reduce((a, l) => a + Math.round((Number(l.quantity) || 0) * (Number(l.rate) || 0) * 100) / 100 - l.discount, 0);
  const taxes = Math.max(0, Math.round((total - net) * 100) / 100);
  const discounts = Math.round(filled.reduce((a, l) => a + l.discount, 0) * 100) / 100;
  const employee = [user?.firstName, user?.lastName].filter(Boolean).join(' ') || user?.username || user?.email || '';

  const focusBox = () => scanBoxRef.current?.focus();
  const focusCell = (key, col) => {
    const el = gridRef.current?.querySelector(`[data-row="${key}"][data-col="${col}"]`);
    if (!el) return false;
    el.focus();
    el.select?.();
    return true;
  };

  // The cursor goes back to the code cell whenever a popup, the payment or the search closes, and after
  // a customer is picked: the next scan must land there.
  const blocked = overlayOpen || payOpen || find !== null;
  useEffect(() => {
    if (!blocked) focusBox();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [blocked, form.customerId, isQuote]);

  // A scanner burst anywhere on the page (a quantity cell, the payment, the search) is a scan: the item is
  // added and the payment / search closes, so a barcode never ends up in an amount.
  useScannerKeys(true, (scanned) => {
    closePayment();
    setFind(null);
    onScan(scanned);
    focusBox();
  }, scanBoxRef);

  // The function keys. They wait while a popup is open; the browser's own F3 / F10 never open.
  const keys = useRef({});
  keys.current = { blocked, saving, openPayment, saveAndPrint, setFind, hold };
  useEffect(() => {
    const onKey = (e) => {
      if (!['F2', 'F3', 'F8', 'F9', 'F10'].includes(e.key) || e.ctrlKey || e.metaKey || e.altKey) return;
      e.preventDefault();
      const k = keys.current;
      if (k.blocked || k.saving) return;
      if (e.key === 'F2') customerRef.current?.focus();
      else if (e.key === 'F3') k.setFind('');
      else if (e.key === 'F8') k.hold();
      else if (e.key === 'F9') k.openPayment();
      else k.saveAndPrint();
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, []);

  // a long invoice scrolls inside the grid: the code cell stays in sight
  useEffect(() => {
    scanBoxRef.current?.scrollIntoView({ block: 'nearest' });
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [filled.length]);

  // the price cell shows what was typed once the cursor is in it: select that, so typing replaces it
  useEffect(() => {
    if (typing) gridRef.current?.querySelector(`[data-row="${typing}"][data-col="rate"]`)?.select();
  }, [typing]);

  const submitCode = () => {
    const value = code.trim();
    setCode('');
    if (value) onScan(value);
  };

  // Keys in a quantity or price cell.
  const cellKey = (l, col) => (e) => {
    const i = filled.findIndex((x) => x.key === l.key);
    if ((e.ctrlKey || e.metaKey) && (e.key === 'Delete' || e.key === 'Backspace')) {
      e.preventDefault();
      removeRow(l.key);
      focusBox();
    } else if (e.key === 'Enter' || (e.key === 'Tab' && !e.shiftKey)) {
      e.preventDefault();
      if (!(col === 'qty' && canPrice && focusCell(l.key, 'rate'))) focusBox();
    } else if (e.key === 'ArrowDown') {
      e.preventDefault();
      if (!(filled[i + 1] && focusCell(filled[i + 1].key, col))) focusBox();
    } else if (e.key === 'ArrowUp') {
      e.preventDefault();
      if (filled[i - 1]) focusCell(filled[i - 1].key, col);
    } else if (e.key === 'Escape') {
      focusBox();
    }
  };

  const rowError = (l) => errors[`${l.key}.productId`] || errors[`${l.key}.quantity`] || errors[`${l.key}.rate`];
  const th = 'px-3 py-2 text-[11px] font-semibold uppercase tracking-wider text-gray-300';
  const field = 'flex items-center gap-2 whitespace-nowrap text-xs font-medium text-gray-500';
  const chip = 'inline-flex items-center gap-1 rounded-full px-2 py-0.5 text-xs font-medium';

  return (
    <div ref={topRef} style={{ '--fast-top': `${top}px` }} className="flex min-h-[calc(100dvh-var(--fast-top))] flex-col gap-3 lg:h-[calc(100dvh-var(--fast-top))]" data-testid="fast-invoice">
      {/* 1 · toolbar: title, the invoice's own fields, sound and full screen */}
      <div className="flex flex-wrap items-center gap-x-3 gap-y-2 rounded-xl border border-gray-200 bg-white px-4 py-2.5 shadow-xs">
        <div className="mr-auto flex items-center gap-3">
          {/* the switch names the page, so with it the title is for screen readers: the bar stays on one line */}
          <h1 className={onSwitch ? 'sr-only' : 'text-xl font-bold tracking-tight text-gray-950'}>
            {isQuote ? t('fast.quote_title', 'Fast quotation') : quoteInfo ? `${t('nav.fast_invoice', 'Fast invoice')} · ${quoteInfo.number}` : t('nav.fast_invoice', 'Fast invoice')}
          </h1>
          {onSwitch && (
            <div role="group" aria-label={t('fast.make', 'What to make')} className="inline-flex self-center rounded-lg border border-gray-300 bg-gray-100 p-0.5" data-testid="fast-switch">
              {[[false, t('fast.make_invoice', 'Invoice')], [true, t('fast.make_quote', 'Quotation')]].map(([quote, label]) => (
                <button
                  key={label}
                  type="button"
                  aria-pressed={isQuote === quote}
                  disabled={saving}
                  onClick={() => { onSwitch(quote); focusBox(); }}
                  className={`h-8 cursor-pointer rounded-md px-4 text-sm font-bold transition-colors disabled:opacity-60 ${isQuote === quote ? 'bg-purple-600 text-white shadow-sm' : 'text-gray-600 hover:text-gray-950'}`}
                >
                  {label}
                </button>
              ))}
            </div>
          )}
          {!quoteInfo && (
            <Link to={isQuote ? '/admin/quotations/create' : '/admin/invoices/create-invoice'} className="whitespace-nowrap text-xs font-semibold text-gray-500 hover:text-purple-600 hover:underline">
              {t('fast.classic', 'Classic view')}
            </Link>
          )}
        </div>
        <label className={field}>
          {t('fast.level', 'Level')}
          <input readOnly tabIndex={-1} aria-label={t('inv.price_level', 'Price Level')} value={levelLabel} title={t('fast.level_hint', "Set on the customer; a walk-in pays the Selling price")} className="h-9 w-28 rounded-md border-0 bg-gray-100 px-2.5 text-sm font-semibold text-gray-800 focus:outline-none" />
        </label>
        <label className={field}>
          {t('fast.date', 'Date')}
          <DateInput required aria-label={isQuote ? t('fast.quote_date', 'Quote Date') : t('inv.invoice_date', 'Invoice Date')} value={form.invoiceDate} onChange={changeDate} className={`${boxCls} h-9 w-[8.5rem]`} />
        </label>
        <label className={field} htmlFor="fast-due">
          {isQuote ? t('fast.valid_until', 'Valid until') : t('inv.due_date', 'Due Date')}
          <DateInput id="fast-due" required={dueRequired} min={form.invoiceDate} value={form.dueDate} onChange={changeDue} className={`${boxCls} h-9 w-[8.5rem] ${errors.validUntil ? 'border-red-500' : ''}`} />
        </label>
        <label className={field}>
          {isQuote ? t('fast.quote_no', 'Quote #') : t('fast.invoice_no', 'Invoice #')}
          <input readOnly tabIndex={-1} aria-label={isQuote ? t('fast.quote_number', 'Quotation Number') : t('inv.invoice_number', 'Invoice Number')} value={number} title="Assigned automatically when saved" className="h-9 w-28 rounded-md border-0 bg-gray-100 px-2.5 font-mono text-sm font-semibold text-gray-800 focus:outline-none" />
        </label>
        <div className="flex items-center gap-2">
          <button
            type="button"
            onClick={() => setScanSound(!scanSound)}
            title={scanSound ? t('scan.sound_off', 'Turn scan beep off') : t('scan.sound_on', 'Turn scan beep on')}
            aria-label={scanSound ? t('scan.sound_off', 'Turn scan beep off') : t('scan.sound_on', 'Turn scan beep on')}
            className="flex h-9 w-9 cursor-pointer items-center justify-center rounded-lg border border-gray-300 text-gray-600 hover:bg-gray-100"
          >
            {scanSound ? <Volume2 size={16} /> : <VolumeX size={16} />}
          </button>
          <span className="[&_span]:hidden 2xl:[&_span]:inline" title={t('inv.full_screen', 'Full screen')}>{fullScreenButton}</span>
        </div>
      </div>

      {draftNotes}
      {quoteInfo && (
        <div className="rounded-md border border-purple-200 bg-purple-50 p-3 text-sm text-purple-900" data-testid="from-quote">
          Made from quotation <Link to={`/admin/quotations/view/${quoteInfo.id}`} className="font-semibold underline">{quoteInfo.number}</Link>: its prices
          stand as quoted. Once this invoice is saved, the quotation leaves the Quotations page.
        </div>
      )}

      {/* 2 · bill to: find a saved customer or type a walk-in name; their account on the same strip */}
      <div className="rounded-xl border border-gray-200 bg-white px-4 py-3 shadow-xs" data-testid="fast-bill-to">
        <div className="flex flex-wrap items-center gap-3">
          <span className={`${labelCls} flex w-20 shrink-0 items-center gap-1.5 whitespace-nowrap`}>
            {t('fast.bill_to', 'Bill to')} <Kbd>F2</Kbd>
          </span>
          {!customerLocked && <div className="min-w-[240px] flex-1 [&_input]:h-10">{customerPicker(customerRef)}</div>}
          <input
            autoComplete="off"
            ref={customerLocked ? customerRef : undefined}
            maxLength={200}
            aria-label={t('fast.customer_name', 'Customer name')}
            placeholder={t('fast.customer_name_hint', 'Customer name * (type a walk-in name)')}
            value={form.customerName}
            readOnly={customerLocked}
            onChange={typeCustomerName}
            onKeyDown={(e) => e.key === 'Enter' && (e.preventDefault(), focusBox())}
            className={`${boxCls} min-w-[240px] flex-1 text-base font-bold text-gray-950 ${customerLocked ? 'bg-gray-50' : ''} ${errors.customerName ? 'border-red-500' : ''}`}
          />
          {locationSelect && (
            <div className="flex items-center gap-2">
              <label htmlFor="inv-location" className={labelCls}>{t('inv.location', 'Sell from')}</label>
              <div className="w-48">{locationSelect}</div>
            </div>
          )}
          {holdBar({ compact: true, hint: <Kbd>F8</Kbd> })}
        </div>
        {(errors.customerName || errors.customerEmail || errors.locationId) && (
          <p className="mt-1 pl-[92px] text-xs text-red-600">{errors.customerName || errors.customerEmail || errors.locationId}</p>
        )}
        <div className="mt-2 flex flex-wrap items-center gap-x-4 gap-y-1.5 pl-0 text-xs text-gray-600 sm:pl-[92px]" data-testid="fast-account">
          {!form.customerId && <span className="text-gray-400">{t('fast.walk_in', 'Walk-in customer: no saved account. Press F2 to pick a saved customer.')}</span>}
          {form.customerAddress && <span className="truncate">{form.customerAddress.replace(/\n/g, ', ')}</span>}
          {(form.customerPhone || form.customerEmail) && <span>{[form.customerPhone, form.customerEmail].filter(Boolean).join(' · ')}</span>}
          <BalanceLine customerId={form.customerId} />
          {form.customerId && customPrices > 0 && (
            <span className={`${chip} bg-emerald-50 text-emerald-700`}>{customPrices} custom price(s)</span>
          )}
        </div>
        {(creditBar || licenceNote) && (
          <div className="mt-2 grid gap-2 sm:pl-[92px] lg:grid-cols-2">
            {creditBar}
            {licenceNote}
          </div>
        )}
      </div>

      {/* 3 · the lines */}
      <div ref={gridRef} className="min-h-64 flex-1 overflow-auto rounded-xl border border-gray-200 bg-white shadow-xs">
        <table className="w-full min-w-[860px] text-sm" data-testid="fast-grid">
          <thead>
            <tr className="sticky top-0 z-10 bg-gray-900 text-left">
              <th className={`${th} w-12 text-center`}>#</th>
              <th className={`${th} w-40`}>{t('fast.item_code', 'Item code')}</th>
              <th className={th}>{t('inv.description', 'Description')}</th>
              <th className={`${th} w-14 text-center`}>{t('fast.tax', 'Tax')}</th>
              <th className={`${th} w-24 text-right`}>{t('fast.qty', 'Qty')}</th>
              <th className={`${th} w-24 text-right`}>{t('fast.in_stock', 'In stock')}</th>
              <th className={`${th} w-40 text-right`}>{t('fast.unit_price', 'Unit price')}</th>
              <th className={`${th} w-32 text-right`}>{t('fast.extended', 'Extended')}</th>
              <th className={`${th} w-10`}><span className="sr-only">{t('action.actions', 'Action')}</span></th>
            </tr>
          </thead>
          <tbody>
            {filled.map((l, n) => {
              const stock = stockOf(l.product);
              const short = Number(l.quantity) > stock;
              const low = stock <= Number(l.product.alertLevel ?? 0);
              const err = rowError(l);
              const on = active === l.key;
              return (
                <tr
                  key={l.key}
                  data-testid="fast-line"
                  onFocus={() => setActive(l.key)}
                  onBlur={() => setActive((k) => (k === l.key ? null : k))}
                  className={`group border-b border-gray-100 transition-colors ${on ? 'bg-purple-50 shadow-[inset_3px_0_0_var(--color-purple-600)]' : n % 2 ? 'bg-gray-50/60 hover:bg-gray-100/70' : 'hover:bg-gray-100/70'}`}
                >
                  <td className="px-3 py-1.5 text-center text-xs tabular-nums text-gray-400">{n + 1}</td>
                  <td className="px-3 py-1.5 font-mono text-sm text-gray-600">{l.product.barcode || '–'}</td>
                  <td className="px-3 py-1.5">
                    <div className="flex flex-wrap items-center gap-x-2 gap-y-0.5">
                      <span className="text-[15px] font-medium text-gray-950">{l.product.name}</span>
                      {short && (
                        <span className={`${chip} ${allowOversell ? 'bg-amber-50 text-amber-700' : 'bg-red-50 text-red-700'}`}>
                          {allowOversell ? 'selling more than in stock' : 'not enough stock'}
                        </span>
                      )}
                      {l.source === 'customer' && (
                        <span className={`${chip} bg-emerald-50 text-emerald-700`}>
                          {t('inv.customer_price', 'Customer price')}{l.rise > 0 && ` · ${t('inv.cost_up', 'cost up')} ${l.rise}%`}
                        </span>
                      )}
                      {(l.discount > 0 || l.taxRate > 0) && (
                        <span className={`${chip} bg-gray-100 text-gray-600`} data-testid="line-extras">
                          {l.discount > 0 && `Discount −${money(l.discount)}`}
                          {l.discount > 0 && l.taxRate > 0 && ' · '}
                          {l.taxRate > 0 && `Tax ${l.taxRate}%`}
                        </span>
                      )}
                    </div>
                    <BelowMinimumNote low={belowMinimum(l)} />
                    {err && <p className="text-xs text-red-600" data-testid="fast-line-error">{err}</p>}
                  </td>
                  <td className="px-3 py-1.5 text-center text-xs text-gray-500">{l.taxRate > 0 ? `${l.taxRate}%` : '–'}</td>
                  <td className="px-1 py-1">
                    <input
                      autoComplete="off"
                      type="number"
                      min="1"
                      step="1"
                      aria-label={`${t('inv.quantity', 'Quantity')}: ${l.product.name}`}
                      data-row={l.key}
                      data-col="qty"
                      value={l.quantity}
                      onFocus={(e) => e.target.select()}
                      onChange={(e) => setRow(l.key, { quantity: e.target.value })}
                      onKeyDown={cellKey(l, 'qty')}
                      className={`${cellCls} font-semibold ${errors[`${l.key}.quantity`] ? 'border-red-500' : ''}`}
                    />
                  </td>
                  <td className="px-3 py-1.5 text-right" data-testid="fast-stock">
                    <span className={`rounded-md px-1.5 py-0.5 font-mono text-xs tabular-nums ${short && !allowOversell ? 'bg-red-100 font-bold text-red-700' : low || short ? 'bg-red-50 text-red-600' : 'bg-gray-100 text-gray-600'}`}>
                      {stock}
                    </span>
                  </td>
                  <td className="px-1 py-1">
                    <div className="flex items-center justify-end gap-1">
                      {!isQuote && l.source === 'manual' && form.customerId && Number(l.rate) > 0 && (
                        <label
                          title={t('inv.remember_price', 'Keep as their price')}
                          className={`flex h-7 shrink-0 cursor-pointer select-none items-center gap-1 rounded-md px-1.5 text-[11px] font-semibold ${l.remember !== false ? 'bg-purple-100 text-purple-700' : 'bg-gray-100 text-gray-500'}`}
                        >
                          <input
                            autoComplete="off"
                            type="checkbox"
                            tabIndex={-1}
                            aria-label={t('inv.remember_price', 'Keep as their price')}
                            checked={l.remember !== false}
                            onChange={(e) => setRow(l.key, { remember: e.target.checked })}
                            className="h-3 w-3 accent-purple-600"
                          />
                          {t('fast.keep', 'Keep')}
                        </label>
                      )}
                      <input
                        autoComplete="off"
                        type="number"
                        min="0"
                        step="0.01"
                        aria-label={`${t('fast.unit_price', 'Unit price')}: ${l.product.name}`}
                        data-row={l.key}
                        data-col="rate"
                        value={typing === l.key ? l.rate : fixed2(l.rate)}
                        readOnly={!canPrice}
                        tabIndex={canPrice ? undefined : -1}
                        title={canPrice ? undefined : t('inv.price_locked', "Your role can't change prices")}
                        onFocus={(e) => (setTyping(l.key), e.target.select())}
                        onBlur={() => setTyping((k) => (k === l.key ? null : k))}
                        onChange={(e) => canPrice && typeRate(l.key, e.target.value)}
                        onKeyDown={cellKey(l, 'rate')}
                        className={`${cellCls} w-24 ${!canPrice ? 'cursor-not-allowed text-gray-600' : ''} ${l.source === 'customer' ? 'text-emerald-700' : ''} ${errors[`${l.key}.rate`] || belowMinimum(l) ? 'border-red-500' : ''}`}
                      />
                    </div>
                    {priceOption(l)}
                  </td>
                  <td className="px-3 py-1.5 text-right font-mono text-[15px] font-bold tabular-nums text-gray-950" data-testid="fast-extended">{money(l.amount)}</td>
                  <td className="px-1 py-1.5 text-center">
                    <button
                      type="button"
                      tabIndex={-1}
                      aria-label="Remove row"
                      title={t('fast.remove_line', 'Remove line (Ctrl+Delete)')}
                      onClick={() => (removeRow(l.key), focusBox())}
                      className="inline-flex h-7 w-7 cursor-pointer items-center justify-center rounded-md text-gray-400 hover:bg-red-50 hover:text-red-600"
                    >
                      <Trash2 size={15} />
                    </button>
                  </td>
                </tr>
              );
            })}
            {/* the next line: the cursor waits here for the next scan */}
            <tr>
              <td className="px-3 py-2 text-center text-xs text-gray-300">{filled.length + 1}</td>
              <td colSpan={8} className="px-2 py-2">
                <div className="flex items-center gap-3">
                  <div className="relative max-w-xl flex-1">
                    <ScanBarcode size={18} className="pointer-events-none absolute left-3 top-1/2 -translate-y-1/2 text-purple-600" />
                    <input
                      ref={scanBoxRef}
                      autoFocus
                      autoComplete="off"
                      aria-label={t('fast.code_box', 'Item code')}
                      placeholder={t('fast.code_hint', 'Scan or type the next item code…')}
                      value={code}
                      onChange={(e) => setCode(e.target.value)}
                      onKeyDown={(e) => {
                        // Enter ends a scan; some scanners send Tab instead.
                        if (e.key === 'Enter' || (e.key === 'Tab' && !e.shiftKey && code.trim())) {
                          e.preventDefault();
                          submitCode();
                        } else if (e.key === 'ArrowUp' && filled.length) {
                          e.preventDefault();
                          focusCell(filled[filled.length - 1].key, 'qty');
                        }
                      }}
                      className="h-11 w-full rounded-lg border-2 border-dashed border-gray-300 bg-white pl-10 pr-9 font-mono text-[15px] text-gray-950 placeholder:font-sans placeholder:text-gray-400 focus:border-solid focus:border-purple-600 focus:outline-none focus:ring-4 focus:ring-purple-100"
                    />
                    {scanBusy && <Loader2 size={16} className="absolute right-3 top-1/2 -translate-y-1/2 animate-spin text-purple-600" />}
                  </div>
                  <p
                    className={`min-w-0 flex-1 truncate text-sm ${!scanStatus ? 'text-gray-400' : scanStatus.ok ? 'font-semibold text-emerald-700' : 'font-semibold text-red-600'}`}
                    aria-live="polite"
                    data-testid="fast-scan-status"
                  >
                    {scanStatus ? scanStatus.text : t('fast.ready', 'Each scan adds 1; the same item again adds 1 more.')}
                  </p>
                </div>
              </td>
            </tr>
          </tbody>
        </table>
        {errors.items && <p className="px-3 py-2 text-sm text-red-600">{errors.items}</p>}
      </div>

      {/* 4 · footer: counts and memo | totals, balance due, the two buttons */}
      <div className="flex flex-wrap items-stretch gap-3 rounded-xl border border-gray-200 bg-white p-3 shadow-xs">
        <div className="flex min-w-[300px] flex-1 flex-col justify-center gap-2">
          <div className="flex items-center gap-6">
            <div>
              <p className={labelCls}>{t('fast.lines', 'Lines')}</p>
              <p className="font-mono text-lg font-bold leading-tight text-gray-950">{filled.length}</p>
            </div>
            <div>
              <p className={labelCls}>{t('fast.piece_count', 'Piece count')}</p>
              <p className="font-mono text-lg font-bold leading-tight text-gray-950" data-testid="fast-pieces">{pieces}</p>
            </div>
            <div className="min-w-0">
              <p className={labelCls}>{t('fast.employee', 'Employee')}</p>
              <p className="truncate text-sm font-semibold leading-7 text-gray-950">{employee}</p>
            </div>
          </div>
          <div className="flex items-center gap-2">
            <label htmlFor="fast-memo" className={labelCls}>{t('fast.memo', 'Memo')}</label>
            <input
              id="fast-memo"
              autoComplete="off"
              maxLength={5000}
              placeholder={t('fast.memo_hint', 'Add a note...')}
              value={form.notes}
              onChange={(e) => setForm((f) => ({ ...f, notes: e.target.value }))}
              onKeyDown={(e) => e.key === 'Enter' && (e.preventDefault(), focusBox())}
              className={`${boxCls} h-9 flex-1`}
            />
          </div>
        </div>
        <dl className="grid min-w-[190px] grid-cols-[1fr_auto] content-center gap-x-6 gap-y-1 border-l border-gray-100 pl-4 text-sm text-gray-500">
          <dt>{t('inv.subtotal', 'Subtotal')}</dt>
          <dd className="text-right font-mono tabular-nums text-gray-950" data-testid="fast-subtotal">{money(net + discounts)}</dd>
          {discounts > 0 && (
            <>
              <dt>{t('fast.discount', 'Discount')}</dt>
              <dd className="text-right font-mono tabular-nums text-gray-950">−{money(discounts)}</dd>
            </>
          )}
          <dt>{t('fast.taxes', 'Taxes')}</dt>
          <dd className="text-right font-mono tabular-nums text-gray-950">{money(taxes)}</dd>
        </dl>
        <div className="flex min-w-[240px] flex-col justify-center rounded-lg bg-gray-950 px-5 py-2.5 text-white">
          <p className="text-[11px] font-semibold uppercase tracking-wider text-gray-400">{isQuote ? t('fast.quote_total', 'Quotation Total') : t('inv.balance_due', 'Balance Due')}</p>
          <p className="text-right text-[34px] font-extrabold leading-tight tracking-tight tabular-nums" data-testid="fast-total">{money(total)}</p>
        </div>
        <div className="flex min-w-[210px] flex-col gap-2">
          <button
            type="button"
            disabled={saving}
            onClick={saveAndPrint}
            className="flex flex-1 cursor-pointer items-center justify-center gap-2 rounded-lg bg-purple-600 px-5 text-base font-bold text-white shadow-sm transition-colors hover:bg-purple-700 active:bg-gray-950 disabled:opacity-60"
          >
            {saving ? t('action.saving', 'Saving...') : t('fast.save_print', 'Save & Print')} <Kbd className="border-white/40 bg-white/10 text-white">F10</Kbd>
          </button>
          <button
            type="button"
            disabled={saving}
            onClick={openPayment}
            className="flex flex-1 cursor-pointer items-center justify-center gap-2 rounded-lg border border-gray-300 bg-white px-5 text-sm font-bold text-gray-900 transition-colors hover:bg-gray-100 disabled:opacity-60"
          >
            {isQuote ? t('fast.save_quote', 'Save quotation') : t('fast.take_payment', 'Take payment')} <Kbd>F9</Kbd>
          </button>
        </div>
      </div>

      {/* the keys */}
      <div className="no-print flex flex-wrap items-center justify-center gap-x-5 gap-y-1 text-xs text-gray-500" data-testid="fast-keys">
        <span><Kbd>F2</Kbd> {t('fast.key_customer', 'Customer')}</span>
        <span><Kbd>F3</Kbd> {t('fast.find_item', 'Find item')}</span>
        <span><Kbd>Enter</Kbd> {t('fast.key_next_cell', 'Next cell')}</span>
        <span><Kbd>Tab</Kbd> {t('fast.key_next_col', 'Next column')}</span>
        <span><Kbd>↑</Kbd> <Kbd>↓</Kbd> {t('fast.key_lines', 'Other line')}</span>
        <span><Kbd>Ctrl</Kbd>+<Kbd>Del</Kbd> {t('fast.key_remove', 'Remove line')}</span>
        {!quoteInfo && <span><Kbd>F8</Kbd> {t('hold.hold', 'Hold')}</span>}
        <span><Kbd>F9</Kbd> {isQuote ? t('fast.save_quote', 'Save quotation') : t('inv.payment', 'Payment')}</span>
        <span><Kbd>F10</Kbd> {t('fast.key_save_print', 'Save & print')}</span>
      </div>

      {/* F9: the same payment boxes as New Invoice's payment step; Done saves the invoice with them */}
      <Modal isOpen={payOpen} onClose={closePayment} title={t('inv.payment', 'Payment')} size="2xl">
        <div className="space-y-3" onKeyDown={(e) => e.key === 'Escape' && closePayment()}>
          <div className="flex flex-wrap items-end justify-between gap-3 rounded-xl border border-purple-200 bg-gradient-to-br from-purple-50 to-white p-3">
            <div>
              <p className="mb-1 text-xs font-bold uppercase tracking-wider text-purple-700">{t('inv.invoice_total', 'Invoice Total')}</p>
              <p className="text-3xl font-extrabold tracking-tight text-gray-950">{money(total)}</p>
            </div>
            <p className="text-xs text-gray-500">{number} · {form.customerName} · {filled.length} item(s)</p>
          </div>
          <div className="flex flex-wrap items-center gap-4 rounded-lg border border-gray-200 bg-white p-3">
            <span className="text-sm font-medium text-gray-700">{t('inv.status', 'Payment Status')}</span>
            {['unpaid', 'paid'].map((s) => (
              <label key={s} className="flex cursor-pointer items-center">
                <input autoComplete="off" type="radio" name="status" value={s} checked={form.status === s} onChange={() => setForm((f) => ({ ...f, status: s }))} className="h-4 w-4 accent-purple-600" />
                <span className="ml-2 text-sm text-gray-700">{s === 'unpaid' ? t('inv.status_unpaid', 'Unpaid') : t('inv.status_paid', 'Paid in Full')}</span>
              </label>
            ))}
          </div>
          {paymentSection}
          <div className="flex items-center justify-end gap-3 border-t border-gray-200 pt-3">
            <button type="button" disabled={saving} onClick={closePayment} className="mr-auto cursor-pointer rounded-lg border border-gray-300 bg-white px-4 py-2.5 text-sm font-semibold text-gray-700 hover:bg-gray-100">
              {t('inv.back_to_items', 'Back to items')}
            </button>
            <button type="button" disabled={saving} onClick={savePaid} className="cursor-pointer rounded-lg bg-purple-600 px-8 py-2.5 text-base font-bold text-white shadow-md transition-colors hover:bg-purple-700 active:bg-gray-950 disabled:opacity-60">
              {saving ? t('action.saving', 'Saving...') : t('action.done', 'Done')}
            </button>
          </div>
        </div>
      </Modal>
      {find !== null && <FindItem text={find} onClose={() => setFind(null)} onPick={pickFound} />}
      {dialogs}
    </div>
  );
}
