import { useEffect, useLayoutEffect, useRef, useState } from 'react';
import { api } from '../api.js';
import { Logo, formatDate } from '../auth.jsx';
import { isWaiting, useClearanceNoun } from './PaymentMethods.jsx';

// Settings → Invoice Print (server printSettings.js). Each invoice page fetches it again, so a change
// made by another admin shows on the next invoice opened; the last value is used meanwhile.
const DEFAULT_PRINT = { layout: 'compact', wrapNames: false, showUnderName: 'none', terms: '' };
let cached = null;
let loading = null;
export function usePrintSettings() {
  const [s, setS] = useState(cached || DEFAULT_PRINT);
  useEffect(() => {
    let live = true;
    loading ||= api.get('/settings/print')
      .then((r) => (cached = r.data))
      .catch(() => cached || DEFAULT_PRINT)
      .finally(() => { loading = null; });
    loading.then((v) => live && setS(v));
    return () => { live = false; };
  }, []);
  return s;
}
// Settings → Raw print: which parts "Raw print" on a quotation or invoice puts on paper (printSettings.js
// RAW_PARTS on the server holds the same list and defaults).
export const RAW_PART_LIST = [
  ['logo', 'Logo'],
  ['company', 'Shop name, address, phone, tax number'],
  ['title', 'Title (QUOTATION / INVOICE)'],
  ['number', 'Quotation / invoice number'],
  ['dates', 'Date and valid-until / due date'],
  ['billTo', 'Bill To (customer name, address, phone)'],
  ['shipTo', 'Ship To'],
  ['caption', 'Slim line over the items (shop · number · customer)'],
  ['lineNo', 'Line number (#) column'],
  ['itemCode', 'Item Code column'],
  ['prices', 'Prices (Unit Price, Disc, Tax, Amount columns)'],
  ['counts', 'Total items · Total qty'],
  ['totals', 'Totals (Subtotal, Discount, Tax, Total)'],
  ['payments', 'Invoice payments (paid, pending, Balance Due, status)'],
  ['notes', 'Notes'],
  ['terms', 'Terms'],
  ['watermark', 'Watermark'],
];
export const RAW_DEFAULT = { logo: false, company: false, title: false, number: false, dates: false, billTo: false, shipTo: false, caption: false, lineNo: true, itemCode: true, prices: true, counts: true, totals: true, payments: false, notes: false, terms: false, watermark: false };
// every part: the normal print
const ALL_PARTS = Object.fromEntries(RAW_PART_LIST.map(([k]) => [k, true]));

export const resetPrintSettings = (v) => {
  cached = v || null;
  loading = null;
};

const num = (n, d = 2) => Number(n || 0).toLocaleString('en-US', { minimumFractionDigits: d, maximumFractionDigits: d });
// Address lines, at most 4: any more are joined onto the last one, so no line is dropped (as pdf.js).
const lines = (s, max = 4) => {
  const ls = String(s || '').split(/\r?\n/).map((x) => x.trim()).filter(Boolean);
  return ls.length > max ? [...ls.slice(0, max - 1), ls.slice(max - 1).join(', ')] : ls;
};

// How many printed lines `text` takes in the notes column (7.5 pt, about 114 mm wide beside the totals),
// measured with the print font, so wide (e.g. capital) letters count as wide.
const NOTE_COL_PX = (114 / 25.4) * 96;
let noteCtx = null;
function noteLines(text) {
  const paras = String(text || '').split('\n');
  try {
    noteCtx ||= document.createElement('canvas').getContext('2d');
    noteCtx.font = "10px 'DejaVu Sans', 'Segoe UI', Verdana, Arial, sans-serif"; // 7.5 pt
    // a little extra for the space lost where lines break between words
    return paras.reduce((a, l) => a + Math.max(1, Math.ceil((noteCtx.measureText(l).width * 1.1) / NOTE_COL_PX)), 0);
  } catch {
    return paras.reduce((a, l) => a + Math.max(1, Math.ceil(l.length / 60)), 0);
  }
}

// Where the last page ends. The copy is laid out off screen at the printed width (index.css .cp), so its
// rows can be measured; the pages are planned the way the browser breaks them (A4, 8 mm top and bottom
// margins, the column header repeated, the last 3 lines kept with the totals). Returns the room left
// under the totals on the last page, less 5 mm: room for a line that wraps once more in print than here.
const PX_PER_MM = 96 / 25.4;
function roomOnLastPage(root) {
  const table = root.querySelector('.cp-table');
  const end = root.querySelector('.cp-end');
  if (!table || !end) return 0;
  const page = 281 * PX_PER_MM;
  const head = table.tHead.getBoundingClientRect().height;
  const h = (el) => el.getBoundingClientRect().height;
  let y = table.getBoundingClientRect().top - root.getBoundingClientRect().top + head;
  for (const tr of table.tBodies[0].rows) {
    if (y + h(tr) > page) y = head;
    y += h(tr);
  }
  const lift = root.querySelector('.cp-lift');
  const block = h(end) - (lift ? h(lift) : 0);
  if (y + block > page) y = head;
  return Math.max(0, Math.floor(page - (y + block) - 5 * PX_PER_MM));
}

// The paper copy of an invoice in the compact wholesale layout (Module 7), the same as the PDF from
// pdf.js: 8.5 pt normal-weight text, 5.2 mm one-line rows, the column header (and a slim line naming the
// invoice) repeated at the top of every page, totals at the end. Shown only when printing (index.css .cp).
// Number and code columns are as wide as their longest value, so they are never cut; the description
// takes the rest. The totals sit in the table's last row, so a page holding only the totals still has
// the slim line. "Page x of N" is printed in the page margin (index.css @page compact). "Continued on
// next page…" is on the PDF only: a browser page cannot tell whether it is the last one. The totals sit
// at the foot of the last page (as in the PDF): a spacer above them takes up the room left there.
// `quote`: { validUntil, terms } prints a quotation the same way (pdf.js does too): QUOTATION, "Valid until",
// the quotation's own terms, and no paid / pending / balance lines.
// `raw`: Settings → Raw print (RAW_DEFAULT's shape) prints only the parts switched on; without it, all of them.
export default function CompactInvoicePrint({ inv, company, settings, quote = null, raw = null }) {
  const show = raw || ALL_PARTS;
  const terms = show.terms ? (quote ? quote.terms : settings.terms) : '';
  const notes = show.notes ? inv.notes : '';
  const noun = useClearanceNoun();
  const rootRef = useRef(null);
  const [lift, setLift] = useState(0);
  const sym = company?.currencySymbol || '$';
  const items = inv.items || [];
  const hasDisc = items.some((it) => Number(it.discount) > 0);
  const hasTax = items.some((it) => Number(it.tax) > 0);
  const cols = 2 + (show.lineNo ? 1 : 0) + (show.itemCode ? 1 : 0) + (show.prices ? 2 + (hasDisc ? 1 : 0) + (hasTax ? 1 : 0) : 0);
  const total = Number(inv.total) || 0;
  const paid = Number(inv.paidAmount) || 0;
  const due = inv.status === 'paid' || inv.status === 'cancelled' ? 0 : Math.max(0, Math.round((total - paid) * 100) / 100);
  const pending = (inv.payments || []).filter((p) => isWaiting(p.status));
  const totalQty = items.reduce((a, it) => a + (Number(it.quantity) || 0), 0);
  const money = (n) => `${sym}${num(n)}`;
  const extraOf = (it) => (settings.showUnderName === 'category' ? it.category : settings.showUnderName === 'brand' ? it.brand : '');
  const contact = [company?.phone, company?.email].filter(Boolean).join(' · ');
  const address = lines(inv.customerAddress);
  const billTo = [
    inv.customerCompany,
    ...address,
    [inv.customerPhone, inv.customerEmail].filter(Boolean).join(' · '),
    inv.customerTaxNumber ? `Tax No: ${inv.customerTaxNumber}` : '',
  ].filter(Boolean);

  // The last 3 lines travel with the totals (one block that never splits), so the totals never print
  // alone on a page (pdf.js does the same).
  const keepFrom = Math.max(0, items.length - 3);
  // Notes / terms longer than about a page can't be kept in one piece: then the block isn't held
  // together and simply runs on after the lines (as in the PDF), instead of leaving a page empty.
  const leftPt = 12 + [notes, terms].reduce((a, t) => a + (String(t || '').trim() ? 13 + noteLines(t) * 9 : 0), 0);
  const longEnd = leftPt > 600;
  // Measured after every render (and once the print font has loaded); a change of under 1 px is left alone.
  useLayoutEffect(() => {
    const measure = () => {
      if (!rootRef.current) return;
      const room = longEnd ? 0 : roomOnLastPage(rootRef.current);
      setLift((old) => (Math.abs(old - room) < 1 ? old : room));
    };
    measure();
    let live = true;
    document.fonts?.ready.then(() => live && measure());
    return () => { live = false; };
  });
  const row = (it, i) => {
    const extra = extraOf(it);
    return (
      <tr key={i} className={i % 2 ? 'cp-z' : undefined}>
        {show.lineNo && <td className="cp-fit cp-r cp-muted">{i + 1}</td>}
        {show.itemCode && <td className="cp-fit cp-muted"><div className="cp-code">{it.barcode || ''}</div></td>}
        <td className="cp-desc">
          <div className="cp-desc-in">
            <span className="cp-name">{[it.name, it.description].filter(Boolean).join(' — ')}</span>
            {extra && <span className="cp-extra">{extra}</span>}
          </div>
        </td>
        <td className="cp-fit cp-r">{num(it.quantity, 0)}</td>
        {show.prices && (
          <>
            <td className="cp-fit cp-r">{num(it.rate)}</td>
            {hasDisc && <td className="cp-fit cp-r">{Number(it.discount) > 0 ? num(it.discount) : ''}</td>}
            {hasTax && <td className="cp-fit cp-r">{Number(it.tax) > 0 ? num(it.tax) : ''}</td>}
            <td className="cp-fit cp-r">{num(it.amount)}</td>
          </>
        )}
      </tr>
    );
  };

  const notesBlock = (
    <div className="cp-notes">
      {show.counts && <div className="cp-muted">Total items: {items.length} · Total qty: {num(totalQty, 0)}</div>}
      {String(notes || '').trim() && (
        <>
          <h4>Notes</h4>
          <p>{notes}</p>
        </>
      )}
      {String(terms || '').trim() && (
        <>
          <h4>Terms</h4>
          <p>{terms}</p>
        </>
      )}
    </div>
  );
  const totalsBlock = show.totals && (
    <div className="cp-totals">
      <div className="cp-t"><span>Subtotal</span><span>{money(inv.subtotal)}</span></div>
      {Number(inv.discountTotal) > 0 && <div className="cp-t"><span>Discount</span><span>−{money(inv.discountTotal)}</span></div>}
      {Number(inv.taxTotal) > 0 && <div className="cp-t"><span>Tax</span><span>{money(inv.taxTotal)}</span></div>}
      <div className="cp-t cp-strong"><span>Total</span><span>{money(total)}</span></div>
      {/* a quotation asks for no money yet */}
      {!quote && show.payments && (
        <>
          {paid > 0 && <div className="cp-t"><span>Paid (cleared)</span><span>{money(paid)}</span></div>}
          {pending.map((p) => (
            <div key={p.id} className="cp-t cp-pending" data-testid="print-pending-line">
              <span>Pending clearance: {p.method === 'other' ? 'Other' : noun(p.method)}{p.reference ? ` #${p.reference}` : ''}</span>
              <span>{money(p.amount)}</span>
            </div>
          ))}
          <div className="cp-t cp-strong"><span>Balance Due</span><span>{money(due)}</span></div>
          <div className="cp-status">Status: {String(inv.status).toUpperCase()}</div>
        </>
      )}
    </div>
  );

  return (
    <div ref={rootRef} className={`cp print-only${settings.wrapNames ? ' cp-wrap' : ''}`} data-testid="compact-print">
      {(show.logo || show.company || show.title || show.number || show.dates) && (
        <div className="cp-head">
          <div className="cp-from">
            {show.logo && <Logo kind="invoice" className="cp-logo" />}
            {show.company && (
              <div className="cp-from-text">
                <div className="cp-company">{company?.companyName}</div>
                {lines(company?.address).map((a, i) => <div key={i} className="cp-muted">{a}</div>)}
                {contact && <div className="cp-muted">{contact}</div>}
                {company?.taxNumber && <div className="cp-muted">Tax No: {company.taxNumber}</div>}
              </div>
            )}
          </div>
          <div className="cp-meta">
            {show.title && <div className="cp-title">{quote ? 'QUOTATION' : inv.status === 'cancelled' ? 'CANCELLED INVOICE' : 'INVOICE'}</div>}
            {show.number && <div className="cp-number">{inv.invoiceNumber}</div>}
            {show.dates && (
              <>
                <div className="cp-muted">Date: {formatDate(inv.invoiceDate)}</div>
                {quote?.validUntil && <div className="cp-muted">Valid until: {formatDate(quote.validUntil)}</div>}
                {inv.dueDate && <div className="cp-muted">Due: {formatDate(inv.dueDate)}</div>}
              </>
            )}
          </div>
        </div>
      )}

      {(show.billTo || show.shipTo) && (
        <div className="cp-boxes">
          {show.billTo && (
            <div className="cp-box">
              <h4>BILL TO</h4>
              <div>{inv.customerName}</div>
              {billTo.map((s, i) => <div key={i} className="cp-muted">{s}</div>)}
            </div>
          )}
          {show.shipTo && (
            <div className="cp-box">
              <h4>SHIP TO</h4>
              <div>{inv.customerName}</div>
              {address.map((s, i) => <div key={i} className="cp-muted">{s}</div>)}
              {inv.soldFrom && <div className="cp-muted" data-testid="cp-sold-from">From: {inv.soldFrom}</div>}
            </div>
          )}
        </div>
      )}

      <table className="cp-table">
        <thead>
          {show.caption && (
            <tr className="cp-caption">
              <th colSpan={cols}>
                {/* the invoice number always shows in full; long names are cut first */}
                <div className="cp-cap">
                  {company?.companyName && <><span className="cp-cap-name">{company.companyName}</span><span className="cp-cap-sep">{' · '}</span></>}
                  <span className="cp-cap-inv">{quote ? 'Quotation' : 'Invoice'} {inv.invoiceNumber}</span>
                  {inv.customerName && <><span className="cp-cap-sep">{' · '}</span><span className="cp-cap-name">{inv.customerName}</span></>}
                </div>
              </th>
            </tr>
          )}
          <tr className="cp-cols">
            {show.lineNo && <th className="cp-fit cp-r">#</th>}
            {show.itemCode && <th className="cp-fit">Item Code</th>}
            <th className="cp-desc">Description</th>
            <th className="cp-fit cp-r">Qty</th>
            {show.prices && (
              <>
                <th className="cp-fit cp-r">Unit Price</th>
                {hasDisc && <th className="cp-fit cp-r">Disc</th>}
                {hasTax && <th className="cp-fit cp-r">Tax</th>}
                <th className="cp-fit cp-r">Amount</th>
              </>
            )}
          </tr>
        </thead>
        <tbody>{items.slice(0, keepFrom).map(row)}</tbody>
        <tbody className={`cp-end${longEnd ? ' cp-end-long' : ''}`}>
          {items.slice(keepFrom).map((it, k) => row(it, keepFrom + k))}
          <tr className="cp-end-row">
            <td colSpan={cols}>
              {lift > 0 && <div className="cp-lift" style={{ height: lift }} aria-hidden="true" />}
              {/* Notes that run on to another page: the money first (kept whole), the notes under it at full width,
                  so they can start right under the lines. Otherwise the notes sit beside the money. */}
              <div className={`cp-bottom${longEnd ? ' cp-bottom-long' : ''}`} data-testid="print-bottom">
                {longEnd ? <>{totalsBlock}{notesBlock}</> : <>{notesBlock}{totalsBlock}</>}
              </div>
            </td>
          </tr>
        </tbody>
      </table>
    </div>
  );
}
