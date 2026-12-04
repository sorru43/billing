// Invoice and quotation lines (shared by routes/invoices.js and routes/quotations.js): the lines and totals
// from the posted rows, the price rules for staff who may not change prices, the saved customer a
// document belongs to, and the product rows an edit screen needs.
import { can } from './auth.js';
import { query } from './db.js';
import { autoRates } from './customerPrices.js';
import { stockScope, ownQtySql, seesPrices, withoutPrices } from './locationScope.js';

export const PRICE_FIELD = { selling: 'selling_price', top_customer: 'top_customer_price', jobber: 'jobber_price' };
export const round2 = (n) => Math.round(n * 100) / 100;

// Lines and totals from the posted rows. Totals are always computed here; the screen's are display only.
export function buildLines(b, byId) {
  let subtotal = 0, discountTotal = 0, taxTotal = 0;
  const items = b.items.map((it) => {
    const p = byId.get(it.productId);
    const gross = round2(it.quantity * it.rate);
    const discount = Math.min(round2(it.discount), gross);
    const taxable = gross - discount;
    const tax = round2((taxable * it.taxRate) / 100);
    subtotal += gross; discountTotal += discount; taxTotal += tax;
    return {
      productId: p.id, name: p.name, barcode: p.barcode || '', description: it.description, quantity: it.quantity,
      listPrice: Number(p[PRICE_FIELD[b.priceLevel]]), rate: it.rate, discount, taxRate: it.taxRate, tax,
      amount: round2(taxable + tax),
    };
  });
  return {
    items,
    subtotal: round2(subtotal),
    discountTotal: round2(discountTotal),
    taxTotal: round2(taxTotal),
    total: round2(subtotal - discountTotal + taxTotal),
  };
}

// Level, for everyone: the picked customer's own level (set on the customer), else Selling. There is no
// level choice on the invoice screen; an edit may keep the level the document was saved with.
// Prices, for staff without "Change prices on invoices" (modules.js): each line must be the price the
// screen puts there by itself (autoRates); an edit may also keep a price the product already had on the
// saved document (`saved`). No new discounts, and nothing is remembered as a customer price.
// `quoted`: the quotation an invoice is made from. Its prices and its level were already agreed, so they
// stand for everyone. A discount on the saved document or the quotation may stay, counted per unit: the
// same price with at most that discount per unit (one unit of a 10-unit line with 50.00 off gets 5.00 off).
// Changes b.priceLevel and the items' remember flags; returns line errors or null.
export async function applyPriceRules(client, req, b, byId, saved = null, quoted = null) {
  const picked = b.customerId ? (await client.query(`SELECT price_level FROM customers WHERE id=$1`, [b.customerId])).rows[0] : null;
  const own = picked?.price_level || 'selling';
  if (b.priceLevel !== own && b.priceLevel !== saved?.price_level && b.priceLevel !== quoted?.price_level) b.priceLevel = own;
  if (can(req, 'invoice_prices', 'view')) return null;
  const rateOf = await autoRates(client, { customerId: picked ? b.customerId : null, byId, priceLevel: b.priceLevel });
  const kept = new Map(); // productId -> rates it had on the saved document
  // productId -> [{ rate, unit }]: a price with its discount per unit, as on the saved document or the
  // quotation. A line keeps that price and at most that discount per unit (fewer units, less discount).
  const agreed = new Map();
  const agree = (it) => {
    const qty = Number(it.quantity) || 0;
    if (!qty) return;
    if (!agreed.has(it.productId)) agreed.set(it.productId, []);
    agreed.get(it.productId).push({ rate: round2(Number(it.rate)), unit: (Number(it.discount) || 0) / qty });
  };
  for (const it of saved?.items || []) {
    if (!kept.has(it.productId)) kept.set(it.productId, new Set());
    kept.get(it.productId).add(round2(Number(it.rate)));
    agree(it);
  }
  for (const it of quoted?.items || []) agree(it);
  const errors = {};
  b.items.forEach((it, idx) => {
    it.remember = false;
    const p = byId.get(it.productId);
    if (!p) return;
    const rate = round2(it.rate);
    const disc = round2(it.discount);
    if (agreed.get(it.productId)?.some((a) => a.rate === rate && disc <= round2(a.unit * it.quantity) + 0.001)) return;
    const auto = rateOf(it.productId);
    if (rate !== auto && !kept.get(it.productId)?.has(rate)) {
      errors[`items.${idx}.rate`] = seesPrices(req)
        ? `Your role can't change prices: "${p.name}" is ${auto.toFixed(2)}. Remove the line and add it again.`
        : `Your role can't change prices on "${p.name}". Remove the line and add it again.`;
    } else if (round2(it.discount) > 0) {
      errors[`items.${idx}.rate`] = `Your role can't give discounts on "${p.name}"`;
    }
  });
  return Object.keys(errors).length ? errors : null;
}

// Link to the saved customer: the one picked, else a match by email, else by a unique exact name.
export async function resolveCustomer(client, b) {
  if (b.customerId) {
    const picked = (await client.query(`SELECT id FROM customers WHERE id=$1`, [b.customerId])).rows[0]?.id;
    if (picked) return picked;
  }
  if (b.customerEmail) {
    const byEmail = (await client.query(`SELECT id FROM customers WHERE lower(email)=lower($1)`, [b.customerEmail])).rows[0]?.id;
    if (byEmail) return byEmail;
  }
  const m = (await client.query(`SELECT id FROM customers WHERE lower(trim(name))=lower(trim($1)) LIMIT 2`, [b.customerName])).rows;
  return m.length === 1 ? m[0].id : null;
}

// The product rows an edit screen needs. Someone who sees one location gets its count, as on search.
export async function editProducts(req, ids) {
  const scope = await stockScope(req);
  const { rows } = await query(
    `SELECT p.*, m.name AS matrix_name${scope ? `, ${ownQtySql('$2')} AS own_qty` : ''}
       FROM products p LEFT JOIN product_matrices m ON m.id = p.matrix_id WHERE p.id = ANY($1::uuid[])`,
    scope ? [ids, scope.id] : [ids],
  );
  // a Location Manager given invoice or quotation rights still gets no price levels
  return seesPrices(req) ? rows.map(editProductOut) : rows.map((p) => withoutPrices(editProductOut(p)));
}

// A product row for an edit screen (with its matrix, from a query that joins product_matrices as m).
const editProductOut = (p) => ({
  id: p.id,
  name: p.name,
  barcode: p.barcode || '',
  description: p.description,
  quantity: p.own_qty ?? p.quantity,
  selling_price: p.selling_price,
  top_customer_price: p.top_customer_price,
  jobber_price: p.jobber_price,
  status: p.status,
  matrix: p.matrix_id ? { id: p.matrix_id, name: p.matrix_name, option1: p.option1, option2: p.option2 } : null,
});
