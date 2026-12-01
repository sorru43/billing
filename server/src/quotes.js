// Quotations (Module 6): settings, numbers, the expiry pass, and how a quotation row is sent out.
// A quotation never touches stock, balances, payments or the credit limit; it becomes an invoice only
// through "Convert to Invoice" (routes/invoices.js POST with quotationId).
import { query } from './db.js';
import { getSetting } from './settings.js';
import { localDay } from './balance.js';

export const QUOTE_STATUSES = ['draft', 'sent', 'approved', 'rejected', 'expired', 'converted'];
// what can still change on a quotation: only these are edited, or expire
export const OPEN_STATUSES = ['draft', 'sent'];

const DEFAULTS = {
  prefix: 'QUO_',
  validityEnabled: true,
  validityDays: 15,
  defaultTerms: 'Prices valid until the date shown. Subject to stock availability.',
  allowConvertWhenSent: false,
};

// Settings → Quotations. `db`: a transaction's client, when called inside one.
export async function quotationSettings(db = null) {
  const s = (await getSetting('quotation', db)) || {};
  const days = Number(s.validityDays);
  return {
    prefix: typeof s.prefix === 'string' && s.prefix.trim() ? s.prefix.trim() : DEFAULTS.prefix,
    validityEnabled: typeof s.validityEnabled === 'boolean' ? s.validityEnabled : DEFAULTS.validityEnabled,
    validityDays: Number.isInteger(days) && days >= 1 && days <= 365 ? days : DEFAULTS.validityDays,
    defaultTerms: typeof s.defaultTerms === 'string' ? s.defaultTerms : DEFAULTS.defaultTerms,
    allowConvertWhenSent: s.allowConvertWhenSent === true,
  };
}

// YYYY-MM-DD plus some days.
export function addDays(day, n) {
  const d = new Date(`${String(day).slice(0, 10)}T00:00:00Z`);
  d.setUTCDate(d.getUTCDate() + n);
  return d.toISOString().slice(0, 10);
}

export async function nextQuoteNumber(client, peek) {
  const { prefix } = await quotationSettings(client);
  const q = peek
    ? `SELECT CASE WHEN is_called THEN last_value + 1 ELSE last_value END AS n FROM quotation_number_seq`
    : `SELECT nextval('quotation_number_seq') AS n`;
  const { rows } = await (client || { query }).query(q);
  return `${prefix}${String(rows[0].n).padStart(6, '0')}`;
}

// Draft / sent quotations past their valid-until date become expired. Runs with the timer in index.js and
// before quotations are listed, opened or converted, so a page never shows a stale status.
export async function expireQuotations(db = null) {
  const { rowCount } = await (db || { query }).query(
    `UPDATE quotations SET status = 'expired', updated_at = now()
      WHERE status = ANY($1::text[]) AND valid_until IS NOT NULL AND valid_until < $2::date`,
    [OPEN_STATUSES, localDay()],
  );
  return rowCount;
}

const day = (d) => (d ? String(d).slice(0, 10) : null);

// Is a draft / sent quotation past its valid-until date (today, the store's day)?
export const isPastValidity = (q, today = localDay()) => OPEN_STATUSES.includes(q.status) && Boolean(q.valid_until) && day(q.valid_until) < today;

// Why this quotation can't become an invoice now, or null when it can. Approved ones can (they no longer
// expire); sent ones only when Settings → Quotations allows it.
export function convertProblem(q, settings, today = localDay()) {
  if (!q) return 'Quotation not found';
  const n = q.quote_number;
  if (q.status === 'converted' || q.converted_invoice_id) return `Quotation ${n} was already converted to invoice ${q.converted_invoice_number || ''}`.trim();
  if (q.status === 'expired' || isPastValidity(q, today)) return `Quotation ${n} has expired. Extend it first.`;
  if (q.status === 'approved') return null;
  if (q.status === 'sent' && settings.allowConvertWhenSent) return null;
  if (q.status === 'sent' || q.status === 'draft') return `Quotation ${n} has to be approved before it becomes an invoice`;
  return `Quotation ${n} is ${q.status}: only an approved quotation becomes an invoice`;
}
export const quoteOut = (q) => ({
  id: q.id,
  quoteNumber: q.quote_number,
  quoteDate: day(q.quote_date),
  validUntil: day(q.valid_until),
  customerId: q.customer_id,
  customerName: q.customer_name,
  customerEmail: q.customer_email,
  customerPhone: q.customer_phone,
  customerAddress: q.customer_address,
  priceLevel: q.price_level,
  items: q.items,
  subtotal: Number(q.subtotal),
  discountTotal: Number(q.discount_total),
  taxTotal: Number(q.tax_total),
  total: Number(q.total),
  notes: q.notes,
  terms: q.terms,
  status: q.status,
  sentAt: q.sent_at,
  decidedAt: q.decided_at,
  decisionNote: q.decision_note,
  convertedInvoiceId: q.converted_invoice_id,
  convertedInvoiceNumber: q.converted_invoice_number,
  convertedInvoiceGone: q.converted_invoice_gone === true,
  convertedAt: q.converted_at,
  createdBy: q.created_by,
  createdByName: q.created_by_name || '',
  createdAt: q.created_at,
  updatedAt: q.updated_at,
});

// The quotation in the shape the invoice PDF / print code reads (pdf.js compactInvoicePdf).
export const quoteAsPrintable = (q) => ({
  ...q,
  invoice_number: q.quote_number,
  invoice_date: q.quote_date,
  due_date: null,
  paid_amount: 0,
});
