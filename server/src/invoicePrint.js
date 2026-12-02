// What a printed invoice needs beyond the invoice row: the saved customer's company and tax number,
// each line's category / brand (for Settings → Invoice Print "show next to the name"), and the location
// it was sold from once the business has more than one.
import { query } from './db.js';
import { getSetting } from './settings.js';
import { printSettings } from './printSettings.js';
import { invoicePdf } from './pdf.js';
import { watermarkFor } from './watermark.js';
import { quoteAsPrintable } from './quotes.js';

export async function invoicePrintExtras(inv) {
  const items = Array.isArray(inv.items) ? inv.items : [];
  const ids = [...new Set(items.map((it) => it.productId).filter(Boolean))];
  const [cust, prods, loc] = await Promise.all([
    inv.customer_id ? query(`SELECT company, tax_number FROM customers WHERE id = $1`, [inv.customer_id]) : { rows: [] },
    ids.length
      ? query(
        `SELECT p.id, c.name AS category, b.name AS brand
           FROM products p LEFT JOIN categories c ON c.id = p.category_id LEFT JOIN brands b ON b.id = p.brand_id
          WHERE p.id = ANY($1::uuid[])`,
        [ids],
      )
      : { rows: [] },
    inv.location_id
      ? query(
        `SELECT name, city, state FROM locations WHERE id = $1 AND (SELECT count(*) FROM locations) > 1`,
        [inv.location_id],
      )
      : { rows: [] },
  ]);
  const l = loc.rows[0];
  const byId = new Map(prods.rows.map((p) => [p.id, p]));
  return {
    customerCompany: cust.rows[0]?.company || '',
    customerTaxNumber: cust.rows[0]?.tax_number || '',
    soldFrom: l ? [l.name, [l.city, l.state].filter(Boolean).join(', ')].filter(Boolean).join(' · ') : '',
    // same order as inv.items (a deleted product has neither)
    itemInfo: items.map((it) => ({ category: byId.get(it.productId)?.category || '', brand: byId.get(it.productId)?.brand || '' })),
  };
}

// The invoice PDF with the company, the print settings, the watermark and the extras above (download,
// email, archive).
export async function renderInvoicePdf(inv, { pending = [] } = {}) {
  const [company, print, extras, watermark] = await Promise.all([
    getSetting('company'), printSettings(), invoicePrintExtras(inv), watermarkFor('invoice'),
  ]);
  return invoicePdf(inv, company, { pending, print, extras, watermark });
}

// A quotation row (quotes.js) as a PDF: the compact layout, titled QUOTATION, with "Valid until", the
// quotation's own terms and the quotation watermark (Settings → Watermark → which documents).
export async function renderQuotationPdf(q) {
  const inv = quoteAsPrintable(q);
  const [company, print, extras, watermark] = await Promise.all([
    getSetting('company'), printSettings(), invoicePrintExtras(inv), watermarkFor('quotation'),
  ]);
  const validUntil = q.valid_until ? String(q.valid_until).slice(0, 10) : null;
  return invoicePdf(inv, company, { print, extras, watermark, quote: { validUntil, terms: q.terms } });
}
