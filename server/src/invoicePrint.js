// What a printed invoice needs beyond the invoice row: the saved customer's company and tax number,
// and each line's category / brand (for Settings → Invoice Print "show next to the name").
import { query } from './db.js';
import { getSetting } from './settings.js';
import { printSettings } from './printSettings.js';
import { invoicePdf } from './pdf.js';
import { watermarkFor } from './watermark.js';

export async function invoicePrintExtras(inv) {
  const items = Array.isArray(inv.items) ? inv.items : [];
  const ids = [...new Set(items.map((it) => it.productId).filter(Boolean))];
  const [cust, prods] = await Promise.all([
    inv.customer_id ? query(`SELECT company, tax_number FROM customers WHERE id = $1`, [inv.customer_id]) : { rows: [] },
    ids.length
      ? query(
        `SELECT p.id, c.name AS category, b.name AS brand
           FROM products p LEFT JOIN categories c ON c.id = p.category_id LEFT JOIN brands b ON b.id = p.brand_id
          WHERE p.id = ANY($1::uuid[])`,
        [ids],
      )
      : { rows: [] },
  ]);
  const byId = new Map(prods.rows.map((p) => [p.id, p]));
  return {
    customerCompany: cust.rows[0]?.company || '',
    customerTaxNumber: cust.rows[0]?.tax_number || '',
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
