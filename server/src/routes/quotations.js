// Quotations (Module 6). Made like an invoice (same lines, prices and price rules), sent to the customer,
// then approved or rejected by hand, and converted into one invoice (POST /invoices with quotationId).
// A quotation never touches stock, balances, payments or the credit limit: stock is shown for information
// and the credit limit / licences give warnings only. The minimum price is held to as on an invoice
// (minPrice.js): a line below it needs the right, an approver on the spot, or the quotation waits as
// Pending approval and is not sent or converted meanwhile. Draft and sent ones can be edited; past their
// valid-until date they expire (quotes.js), and an admin can extend them.
import { Router } from 'express';
import { z } from 'zod';
import { query, tx } from '../db.js';
import { requirePerm, requireSuperAdmin, can } from '../auth.js';
import { h, ok, fail, validate, paging, pagination, isUuid, likeEscape, isoDate, isIsoDate } from '../http.js';
import { buildLines, applyPriceRules, resolveCustomer, editProducts, round2 } from '../invoiceLines.js';
import { autoRates } from '../customerPrices.js';
import { checkInvoiceRules, salesRules, recordPass } from '../rules.js';
import { belowMinimumField, checkMinimumPrice, resolveBelowMinimum, approverOf, holdForApproval, approvalOf } from '../minPrice.js';
import { localDay } from '../balance.js';
import { getSetting } from '../settings.js';
import { renderQuotationPdf, invoicePrintExtras } from '../invoicePrint.js';
import { sendMail, escapeHtml } from '../mailer.js';
import { queueBalanceEmail, noEmailNote, balanceOnlyEmail } from '../balanceEmail.js';
import {
  QUOTE_STATUSES, OPEN_STATUSES, quotationSettings, nextQuoteNumber, expireQuotations, quoteOut, addDays, isPastValidity, convertProblem,
  quoteAsPrintable, heldProblem,
} from '../quotes.js';
import { stockScope, ownQtySql, ownLocation } from '../locationScope.js';
import { saleLocation } from '../stock.js';
import { atLocationPrices } from '../locationPrices.js';

const r = Router();

// left out: the default (new) or the date it had (edit); '' / null: no expiry, only while quotations don't
// expire (Settings → Quotations); else the date.
const validUntilField = isoDate.or(z.literal('')).or(z.null()).optional();
const pickValidUntil = (given, fallback, settings) => {
  if (given === undefined) return { date: fallback };
  if (given) return { date: given };
  return settings.validityEnabled ? { error: 'Pick the date this quotation is valid until' } : { date: null };
};
const itemSchema = z.object({
  productId: z.string().uuid('Select a product'),
  quantity: z.coerce.number().int('Whole numbers only').min(1, 'Quantity must be at least 1').max(1e6),
  description: z.string().trim().max(1000).default(''),
  rate: z.coerce.number().min(0).max(1e11),
  discount: z.coerce.number().min(0).max(1e11).default(0),
  taxRate: z.coerce.number().min(0).max(100).default(0),
});
const schema = z.object({
  quoteDate: isoDate,
  validUntil: validUntilField,
  customerName: z.string().trim().min(1, 'Customer name is required').max(200),
  customerEmail: z.string().trim().max(200).email('Invalid email').optional().or(z.literal('')).transform((v) => v || ''),
  customerPhone: z.string().trim().max(30).default(''),
  customerAddress: z.string().trim().max(1000).default(''),
  customerId: z.string().uuid().optional().or(z.literal('')).or(z.null()).transform((v) => v || null),
  priceLevel: z.enum(['selling', 'top_customer', 'jobber']),
  notes: z.string().max(5000).default(''),
  terms: z.string().max(5000).optional(),
  belowMinimum: belowMinimumField,
  items: z.array(itemSchema).min(1, 'Add at least one product').max(200),
}).refine((b) => !b.validUntil || b.validUntil >= b.quoteDate, { message: "Valid until can't be before the quote date", path: ['validUntil'] });

const SELECT = `SELECT q.*, trim(concat(u.first_name, ' ', u.last_name)) AS created_by_name
  FROM quotations q LEFT JOIN users u ON u.id = q.created_by`;
const notFound = (res) => fail(res, 404, 'Quotation not found');

async function loadQuote(id, db = { query }) {
  if (!isUuid(id)) return null;
  return (await db.query(`${SELECT} WHERE q.id = $1`, [id])).rows[0] || null;
}

// A quotation names no location, so it is priced where its maker would sell from: their own location when
// tied to one, else the default sale location (stock.js saleLocation). Only matters with prices per location.
const quoteLocation = async (client, req) => (await saleLocation(client, ownLocation(req), null)).id || null;

// The lines of a quotation being saved: products, the price rules (as on invoices), totals, and the
// credit-limit / licence warnings (only warnings here: the invoice checks them for real). Stock is
// for information: lines asking for more than is in stock are listed, nothing is refused.
// `saved`: the quotation being edited (its lines may keep products turned off since, and their prices).
// `approver`: who signed on the spot for a line below the minimum price (minPrice.js verifyApprover).
// Returns `price`: { pass } to log, or { pending } to hold the quotation for an approver.
async function prepare(client, req, b, saved, rules, approver) {
  const customerId = await resolveCustomer(client, b);
  const ids = [...new Set(b.items.map((i) => i.productId))];
  // Someone who sees one location's stock is told against its count, not the business total.
  const scope = await stockScope(req);
  const { rows: products } = await client.query(
    `SELECT p.*, m.status AS matrix_status${scope ? `, ${ownQtySql('$2')} AS own_qty` : ''}
       FROM products p LEFT JOIN product_matrices m ON m.id = p.matrix_id WHERE p.id = ANY($1::uuid[])`,
    scope ? [ids, scope.id] : [ids],
  );
  await atLocationPrices(client, products, await quoteLocation(client, req));
  const byId = new Map(products.map((p) => [p.id, p]));
  const had = new Set((saved?.items || []).map((it) => it.productId));
  const errors = {};
  b.items.forEach((it, idx) => {
    const p = byId.get(it.productId);
    if (!p || (!had.has(it.productId) && (!p.status || p.matrix_status === false))) errors[`items.${idx}.productId`] = 'Product not found or inactive';
  });
  if (Object.keys(errors).length) return { errors };
  Object.assign(errors, (await applyPriceRules(client, req, b, byId, saved)) || {});
  if (Object.keys(errors).length) return { errors };
  const lines = buildLines(b, byId);
  // a price the saved quotation already has stands, unless that quotation is itself held for it
  const low = await checkMinimumPrice(client, b.items, saved && !saved.price_approval ? saved.items : []);
  const price = resolveBelowMinimum(req, b, low, { approver });
  if (price.refuse) return { refuse: price.refuse };
  const problems = await checkInvoiceRules(client, {
    customerId, newOwed: lines.total, rules, items: b.items, invoiceDate: b.quoteDate, customerName: b.customerName,
  });
  const needed = new Map();
  for (const it of b.items) needed.set(it.productId, (needed.get(it.productId) || 0) + it.quantity);
  const inStock = (id) => Number(scope ? byId.get(id).own_qty : byId.get(id).quantity);
  const stockShort = [...needed]
    .filter(([id, qty]) => qty > inStock(id))
    .map(([id, qty]) => ({ productId: id, product: byId.get(id).name, quantity: qty, inStock: inStock(id) }));
  return {
    customerId, lines, stockShort, low, price,
    warnings: problems.map((p) => ({ rule: p.rule, title: p.title, message: p.message, details: p.details })),
  };
}

// After a quotation is saved: hold it for an approver, or log the price let through. An older request on
// it no longer describes it, so it is withdrawn.
async function settlePrice(client, req, id, number, b, prep) {
  await client.query(`UPDATE price_approvals SET status = 'withdrawn' WHERE quotation_id = $1 AND status = 'requested'`, [id]);
  await client.query(`UPDATE quotations SET price_approval = $1 WHERE id = $2`, [prep.price.pending ? 'pending' : null, id]);
  if (prep.price.pending) {
    await holdForApproval(client, req, { quotationId: id }, {
      number, customerId: prep.customerId, customerName: b.customerName, total: prep.lines.total, problem: prep.low, note: prep.price.pending.note,
    });
  }
  await recordPass(client, prep.price.pass, { invoiceId: null, invoiceNumber: number, customerId: prep.customerId, customerName: b.customerName, problems: [prep.low] });
}
const heldNote = (prep) => (prep.price.pending ? '. It waits for approval of a price below the minimum' : '');

const savedNote = (prep) => {
  const parts = [];
  if (prep.warnings.length) parts.push(`Warning: ${prep.warnings.map((w) => w.title).join('; ')}`);
  if (prep.stockShort.length) parts.push(`Not enough stock now for ${prep.stockShort.map((s) => `"${s.product}"`).join(', ')}`);
  return parts.length ? `. ${parts.join('. ')}` : '';
};

// ---- list, number, one quotation --------------------------------------------------------------------

r.get('/', requirePerm('quotations', 'view'), h(async (req, res) => {
  await expireQuotations();
  const { limit, page, offset, search } = paging(req);
  const conds = [];
  const params = [];
  const add = (sql, v) => { params.push(v); conds.push(sql.replace('$?', `$${params.length}`)); };
  if (QUOTE_STATUSES.includes(req.query.status)) add('q.status = $?', req.query.status);
  if (isIsoDate(req.query.from)) add('q.quote_date >= $?::date', req.query.from);
  if (isIsoDate(req.query.to)) add('q.quote_date <= $?::date', req.query.to);
  if (isUuid(req.query.customerId)) add('q.customer_id = $?', req.query.customerId);
  if (search) {
    params.push(likeEscape(search));
    const n = `$${params.length}`;
    conds.push(`(q.quote_number ILIKE ${n} OR q.customer_name ILIKE ${n} OR q.customer_email ILIKE ${n})`);
  }
  const where = conds.length ? `WHERE ${conds.join(' AND ')}` : '';
  const total = (await query(`SELECT count(*)::int n FROM quotations q ${where}`, params)).rows[0].n;
  const { rows } = await query(`${SELECT} ${where} ORDER BY q.created_at DESC LIMIT ${limit} OFFSET ${offset}`, params);
  ok(res, { quotations: rows.map(quoteOut), pagination: pagination(total, page, limit) });
}));

r.get('/next-number', requirePerm('quotations', 'create'), h(async (req, res) => {
  const s = await quotationSettings();
  ok(res, { quoteNumber: await nextQuoteNumber(null, true), ...s, today: localDay() });
}));

r.get('/:id', requirePerm('quotations', 'view'), h(async (req, res) => {
  if (!isUuid(req.params.id)) return notFound(res);
  await expireQuotations();
  const q = await loadQuote(req.params.id);
  if (!q) return notFound(res);
  const [settings, extras] = await Promise.all([quotationSettings(), invoicePrintExtras(quoteAsPrintable(q))]);
  const out = quoteOut(q);
  // for the printed copy, as on invoices: each line's category / brand, the saved customer's company / tax no.
  out.items = (out.items || []).map((it, i) => ({ ...it, category: extras.itemInfo[i]?.category || '', brand: extras.itemInfo[i]?.brand || '' }));
  // whether it can become an invoice now (the screen shows the button; the server checks again)
  ok(res, {
    ...out, customerCompany: extras.customerCompany, customerTaxNumber: extras.customerTaxNumber,
    convertProblem: convertProblem(q, settings), allowConvertWhenSent: settings.allowConvertWhenSent,
    approval: await approvalOf({ query }, { quotationId: q.id }),
  });
}));

// What the edit screen needs: the quotation plus the current product rows of its lines.
r.get('/:id/edit', requirePerm('quotations', 'edit'), h(async (req, res) => {
  if (!isUuid(req.params.id)) return notFound(res);
  await expireQuotations();
  const q = await loadQuote(req.params.id);
  if (!q) return notFound(res);
  if (!OPEN_STATUSES.includes(q.status)) return fail(res, 422, `Quotation ${q.quote_number} is ${q.status}, so it can't be edited. Duplicate it instead.`);
  const ids = [...new Set((q.items || []).map((it) => it.productId).filter(Boolean))];
  const products = await editProducts(req, ids);
  ok(res, { ...quoteOut(q), products });
}));

// ---- create / edit ----------------------------------------------------------------------------------

r.post('/', requirePerm('quotations', 'create'), h(async (req, res) => {
  const b = validate(schema, req.body, res);
  if (!b) return;
  // settings first: never read them through the pool inside the transaction (rules.js)
  const [rules, settings] = await Promise.all([salesRules(), quotationSettings()]);
  const valid = pickValidUntil(b.validUntil, settings.validityEnabled ? addDays(b.quoteDate, settings.validityDays) : null, settings);
  if (valid.error) return fail(res, 422, valid.error, { validUntil: valid.error });
  const validUntil = valid.date;
  const terms = b.terms ?? settings.defaultTerms;
  const signed = await approverOf(req, b);
  if (signed.refuse) return res.status(signed.refuse.status).json(signed.refuse.body);
  const result = await tx(async (client) => {
    const prep = await prepare(client, req, b, null, rules, signed.approver);
    if (prep.errors || prep.refuse) return prep;
    const { items, subtotal, discountTotal, taxTotal, total } = prep.lines;
    const number = await nextQuoteNumber(client, false);
    const { rows } = await client.query(
      `INSERT INTO quotations (quote_number, quote_date, valid_until, customer_id, customer_name, customer_email, customer_phone, customer_address,
                               price_level, items, subtotal, discount_total, tax_total, total, notes, terms, created_by)
       VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15,$16,$17) RETURNING id`,
      [number, b.quoteDate, validUntil, prep.customerId, b.customerName, b.customerEmail, b.customerPhone, b.customerAddress, b.priceLevel,
        JSON.stringify(items), subtotal, discountTotal, taxTotal, total, b.notes, terms, req.user.id],
    );
    await settlePrice(client, req, rows[0].id, number, b, prep);
    // emailed to the customer when Settings → Email sends whole documents (not while held for approval)
    await queueBalanceEmail(client, prep.customerId, { type: 'quote', quotationId: rows[0].id });
    return { id: rows[0].id, prep };
  });
  if (result.refuse) return res.status(result.refuse.status).json(result.refuse.body);
  if (result.errors) return fail(res, 422, 'Please fix the highlighted items', result.errors);
  const q = await loadQuote(result.id);
  const noEmail = q.price_approval ? '' : await noEmailNote(q.customer_id, 'quotation');
  ok(res, { ...quoteOut(q), warnings: result.prep.warnings, stockShort: result.prep.stockShort },
    `Quotation ${q.quote_number} created${heldNote(result.prep)}${savedNote(result.prep)}${noEmail}`, 201);
}));

r.put('/:id', requirePerm('quotations', 'edit'), h(async (req, res) => {
  if (!isUuid(req.params.id)) return notFound(res);
  const b = validate(schema, req.body, res);
  if (!b) return;
  const [rules, settings] = await Promise.all([salesRules(), quotationSettings()]);
  const signed = await approverOf(req, b);
  if (signed.refuse) return res.status(signed.refuse.status).json(signed.refuse.body);
  const result = await tx(async (client) => {
    const q = (await client.query(`SELECT * FROM quotations WHERE id = $1 FOR UPDATE`, [req.params.id])).rows[0];
    if (!q) return { status: 404, message: 'Quotation not found' };
    if (isPastValidity(q)) {
      await client.query(`UPDATE quotations SET status = 'expired', updated_at = now() WHERE id = $1`, [q.id]);
      return { status: 422, message: `Quotation ${q.quote_number} has expired. An admin can extend it.` };
    }
    if (!OPEN_STATUSES.includes(q.status)) return { status: 422, message: `Quotation ${q.quote_number} is ${q.status}, so it can't be edited. Duplicate it instead.` };
    const prep = await prepare(client, req, b, q, rules, signed.approver);
    if (prep.errors || prep.refuse) return prep;
    const { items, subtotal, discountTotal, taxTotal, total } = prep.lines;
    // left out: the date it had
    const valid = pickValidUntil(b.validUntil, q.valid_until ? String(q.valid_until).slice(0, 10) : null, settings);
    if (valid.error) return { errors: { validUntil: valid.error } };
    const validUntil = valid.date;
    if (validUntil && validUntil < b.quoteDate) return { errors: { validUntil: "Valid until can't be before the quote date" } };
    await client.query(
      `UPDATE quotations SET quote_date=$1, valid_until=$2, customer_id=$3, customer_name=$4, customer_email=$5, customer_phone=$6, customer_address=$7,
              price_level=$8, items=$9, subtotal=$10, discount_total=$11, tax_total=$12, total=$13, notes=$14, terms=$15, updated_at=now()
        WHERE id=$16`,
      [b.quoteDate, validUntil, prep.customerId, b.customerName, b.customerEmail, b.customerPhone, b.customerAddress, b.priceLevel,
        JSON.stringify(items), subtotal, discountTotal, taxTotal, total, b.notes, b.terms ?? q.terms, q.id],
    );
    await settlePrice(client, req, q.id, q.quote_number, b, prep);
    return { id: q.id, prep };
  });
  if (result.refuse) return res.status(result.refuse.status).json(result.refuse.body);
  if (result.errors) return fail(res, 422, 'Please fix the highlighted items', result.errors);
  if (!result.id) return fail(res, result.status, result.message);
  const q = await loadQuote(result.id);
  ok(res, { ...quoteOut(q), warnings: result.prep.warnings, stockShort: result.prep.stockShort },
    `Quotation ${q.quote_number} updated${heldNote(result.prep)}${savedNote(result.prep)}`);
}));

// ---- status, extend, duplicate, delete ---------------------------------------------------------------

// sent (from draft), approved (from draft or sent, with an optional note: what the customer told the
// shop), or rejected. Rejecting deletes the quotation, so it needs the Delete right too, and works from
// any status: an approved one whose invoice never came, or an expired one, can be cleared the same way.
r.post('/:id/status', requirePerm('quotations', 'edit'), h(async (req, res) => {
  if (!isUuid(req.params.id)) return notFound(res);
  const b = validate(z.object({
    status: z.enum(['sent', 'approved', 'rejected'], { message: 'Choose sent, approved or rejected' }),
    note: z.string().trim().max(1000).default(''),
  }), req.body, res);
  if (!b) return;
  if (b.status === 'rejected' && !can(req, 'quotations', 'delete')) return fail(res, 403, 'Rejecting deletes the quotation, so it needs the Delete right');
  const result = await tx(async (client) => {
    const q = (await client.query(`SELECT * FROM quotations WHERE id = $1 FOR UPDATE`, [req.params.id])).rows[0];
    if (!q) return { status: 404, message: 'Quotation not found' };
    if (b.status === 'rejected') {
      await client.query(`DELETE FROM quotations WHERE id = $1`, [q.id]);
      return { ok: true, number: q.quote_number };
    }
    if (isPastValidity(q)) {
      await client.query(`UPDATE quotations SET status = 'expired', updated_at = now() WHERE id = $1`, [q.id]);
      return { status: 422, message: `Quotation ${q.quote_number} has expired. An admin can extend it.` };
    }
    if (q.price_approval) return { status: 422, message: heldProblem(q) };
    const from = b.status === 'sent' ? ['draft'] : OPEN_STATUSES;
    if (!from.includes(q.status)) {
      return { status: 422, message: q.status === b.status ? `Quotation ${q.quote_number} is already ${q.status}` : `Quotation ${q.quote_number} is ${q.status}, so it can't be marked ${b.status}` };
    }
    if (b.status === 'sent') {
      await client.query(`UPDATE quotations SET status = 'sent', sent_at = coalesce(sent_at, now()), updated_at = now() WHERE id = $1`, [q.id]);
    } else {
      await client.query(`UPDATE quotations SET status = 'approved', decided_at = now(), decision_note = $1, updated_at = now() WHERE id = $2`, [b.note, q.id]);
    }
    return { ok: true, number: q.quote_number };
  });
  if (!result.ok) return fail(res, result.status, result.message);
  if (b.status === 'rejected') return ok(res, null, `Quotation ${result.number} rejected and removed`);
  const q = await loadQuote(req.params.id);
  ok(res, quoteOut(q), `Quotation ${q.quote_number} ${b.status === 'sent' ? 'marked as sent' : 'approved'}`);
}));

// Admin: a new valid-until date (today or later). An expired quotation opens again (sent, or draft if it
// was never sent).
r.post('/:id/extend', requireSuperAdmin, h(async (req, res) => {
  if (!isUuid(req.params.id)) return notFound(res);
  const b = validate(z.object({ validUntil: isoDate }), req.body, res);
  if (!b) return;
  const today = localDay();
  if (b.validUntil < today) return fail(res, 422, 'Pick today or a later date', { validUntil: 'Pick today or a later date' });
  const result = await tx(async (client) => {
    const q = (await client.query(`SELECT * FROM quotations WHERE id = $1 FOR UPDATE`, [req.params.id])).rows[0];
    if (!q) return { status: 404, message: 'Quotation not found' };
    const expired = q.status === 'expired' || isPastValidity(q, today);
    if (!expired && !OPEN_STATUSES.includes(q.status)) return { status: 422, message: `Quotation ${q.quote_number} is ${q.status}, so its date can't change` };
    if (b.validUntil < String(q.quote_date).slice(0, 10)) {
      return { status: 422, message: "Valid until can't be before the quote date", errors: { validUntil: "Valid until can't be before the quote date" } };
    }
    const status = expired ? (q.sent_at ? 'sent' : 'draft') : q.status;
    await client.query(`UPDATE quotations SET valid_until = $1, status = $2, updated_at = now() WHERE id = $3`, [b.validUntil, status, q.id]);
    return { ok: true };
  });
  if (!result.ok) return fail(res, result.status, result.message, result.errors);
  const q = await loadQuote(req.params.id);
  ok(res, quoteOut(q), `Quotation ${q.quote_number} is valid until ${b.validUntil}`);
}));

// A new draft with the same customer, lines, notes and terms (dated today). Staff who may not change
// prices get today's prices (the customer's own, else their level) and no discounts. Lines whose
// product is gone or turned off are left out.
r.post('/:id/duplicate', requirePerm('quotations', 'create'), h(async (req, res) => {
  if (!isUuid(req.params.id)) return notFound(res);
  const settings = await quotationSettings();
  const today = localDay();
  const result = await tx(async (client) => {
    const q = (await client.query(`SELECT * FROM quotations WHERE id = $1`, [req.params.id])).rows[0];
    if (!q) return { status: 404, message: 'Quotation not found' };
    const ids = [...new Set((q.items || []).map((it) => it.productId).filter(Boolean))];
    const { rows: products } = await client.query(
      `SELECT p.*, m.status AS matrix_status FROM products p LEFT JOIN product_matrices m ON m.id = p.matrix_id WHERE p.id = ANY($1::uuid[])`,
      [ids],
    );
    await atLocationPrices(client, products, await quoteLocation(client, req));
    const byId = new Map(products.filter((p) => p.status && p.matrix_status !== false).map((p) => [p.id, p]));
    const kept = (q.items || []).filter((it) => byId.has(it.productId));
    if (!kept.length) return { status: 422, message: 'None of its products can be sold now' };
    const b = {
      customerId: q.customer_id, priceLevel: q.price_level,
      items: kept.map((it) => ({
        productId: it.productId, quantity: Number(it.quantity), description: it.description || '', rate: Number(it.rate),
        discount: Number(it.discount) || 0, taxRate: Number(it.taxRate) || 0,
      })),
    };
    if (!can(req, 'invoice_prices', 'view')) {
      // as a new quotation would be priced for them: the customer's level now (else Selling)
      const cust = q.customer_id ? (await client.query(`SELECT price_level FROM customers WHERE id = $1`, [q.customer_id])).rows[0] : null;
      b.priceLevel = cust?.price_level || 'selling';
      const rateOf = await autoRates(client, { customerId: cust ? q.customer_id : null, byId, priceLevel: b.priceLevel });
      for (const it of b.items) { it.rate = round2(rateOf(it.productId)); it.discount = 0; }
    }
    const { items, subtotal, discountTotal, taxTotal, total } = buildLines(b, byId);
    // The copy is a new quotation, and there is no popup here to take a note or an approver: with a line
    // below the minimum (today's cost) it waits for approval, whoever made it.
    const low = await checkMinimumPrice(client, b.items);
    const number = await nextQuoteNumber(client, false);
    const { rows } = await client.query(
      `INSERT INTO quotations (quote_number, quote_date, valid_until, customer_id, customer_name, customer_email, customer_phone, customer_address,
                               price_level, items, subtotal, discount_total, tax_total, total, notes, terms, created_by, price_approval)
       VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15,$16,$17,$18) RETURNING id`,
      [number, today, settings.validityEnabled ? addDays(today, settings.validityDays) : null, q.customer_id, q.customer_name, q.customer_email,
        q.customer_phone, q.customer_address, b.priceLevel, JSON.stringify(items), subtotal, discountTotal, taxTotal, total, q.notes, q.terms, req.user.id,
        low ? 'pending' : null],
    );
    if (low) {
      await holdForApproval(client, req, { quotationId: rows[0].id }, {
        number, customerId: q.customer_id, customerName: q.customer_name, total, problem: low, note: `Copy of ${q.quote_number}`,
      });
    }
    await queueBalanceEmail(client, q.customer_id, { type: 'quote', quotationId: rows[0].id });
    return { id: rows[0].id, from: q.quote_number, dropped: (q.items || []).length - kept.length, held: Boolean(low) };
  });
  if (!result.id) return fail(res, result.status, result.message);
  const q = await loadQuote(result.id);
  const dropped = result.dropped ? ` (${result.dropped} line${result.dropped === 1 ? '' : 's'} left out: product gone or turned off)` : '';
  const held = result.held ? '. It waits for approval of a price below the minimum' : '';
  const noEmail = result.held ? '' : await noEmailNote(q.customer_id, 'quotation');
  ok(res, quoteOut(q), `Quotation ${q.quote_number} made from ${result.from}${dropped}${held}${noEmail}`, 201);
}));

r.delete('/:id', requirePerm('quotations', 'delete'), h(async (req, res) => {
  if (!isUuid(req.params.id)) return notFound(res);
  const q = await loadQuote(req.params.id);
  if (!q) return notFound(res);
  // a conversion may hold the row right now: the delete then waits, and finds it already gone
  if (!(await query(`DELETE FROM quotations WHERE id = $1`, [q.id])).rowCount) return notFound(res);
  ok(res, null, `Quotation ${q.quote_number} deleted`);
}));

// ---- PDF, email -------------------------------------------------------------------------------------

const mayEmail = (req, res, next) => (can(req, 'quotation_email', 'view') ? next() : fail(res, 403, "Your role can't email quotations"));

// "Print whole quotation" covers Print and the PDF. Raw print is made on the screen from what the role already sees.
r.get('/:id/pdf', requirePerm('quotations', 'view'), h(async (req, res) => {
  if (!can(req, 'quotation_print', 'view')) return fail(res, 403, "Your role can't print the whole quotation");
  const q = await loadQuote(req.params.id);
  if (!q) return notFound(res);
  if (q.price_approval) return fail(res, 422, heldProblem(q));
  const pdf = await renderQuotationPdf(q);
  res.set({
    'Content-Type': 'application/pdf',
    'Content-Disposition': `inline; filename="${q.quote_number.replace(/[^\w.-]/g, '_')}.pdf"`,
    'Cache-Control': 'no-store',
  });
  res.send(pdf);
}));

// What the Email button sends: the PDF, or with Settings → Email on Balance only what the customer owes
// (a quotation for no customer account sends its PDF).
r.get('/:id/email', requirePerm('quotations', 'edit'), mayEmail, h(async (req, res) => {
  const q = await loadQuote(req.params.id);
  if (!q) return notFound(res);
  ok(res, { sends: (await balanceOnlyEmail(q.customer_id)) ? 'balance' : 'document' });
}));

// Email the PDF. A draft becomes sent, so this needs quotations edit (as Mark as sent does). With Balance
// only it sends what the customer owes instead, and the quotation itself was not sent: its status stays.
r.post('/:id/email', requirePerm('quotations', 'edit'), mayEmail, h(async (req, res) => {
  const to = z.string().trim().email().max(200).safeParse(req.body?.to);
  if (!to.success) return fail(res, 422, 'Enter a valid email address', { to: 'Enter a valid email address' });
  await expireQuotations();
  const q = await loadQuote(req.params.id);
  if (!q) return notFound(res);
  if (q.price_approval) return fail(res, 422, heldProblem(q));
  const balance = await balanceOnlyEmail(q.customer_id);
  if (balance) {
    try {
      await sendMail({ to: to.data, ...balance });
    } catch (e) {
      return fail(res, 502, `Could not send email: ${e.message}`);
    }
    return ok(res, { status: q.status, sends: 'balance' }, `Balance emailed to ${to.data}`);
  }
  const company = await getSetting('company');
  const sym = company.currencySymbol || '$';
  const total = `${sym}${Number(q.total).toLocaleString('en-US', { minimumFractionDigits: 2, maximumFractionDigits: 2 })}`;
  const valid = q.valid_until ? String(q.valid_until).slice(0, 10) : '';
  try {
    const pdf = await renderQuotationPdf(q);
    await sendMail({
      to: to.data,
      subject: `Quotation ${q.quote_number} from ${company.companyName || 'us'}`,
      text: `Please find your quotation attached.\n\nQuotation: ${q.quote_number}\nCustomer: ${q.customer_name}\nTotal: ${total}${valid ? `\nValid until: ${valid}` : ''}`,
      html: `<p>Please find your quotation attached.</p>
        <table cellpadding="4" style="font-family:sans-serif;font-size:14px">
          <tr><td><b>Quotation</b></td><td>${escapeHtml(q.quote_number)}</td></tr>
          <tr><td><b>Customer</b></td><td>${escapeHtml(q.customer_name)}</td></tr>
          <tr><td><b>Total</b></td><td>${escapeHtml(total)}</td></tr>
          ${valid ? `<tr><td><b>Valid until</b></td><td>${escapeHtml(valid)}</td></tr>` : ''}
        </table>`,
      attachments: [{ filename: `${q.quote_number}.pdf`, content: pdf, contentType: 'application/pdf' }],
    });
  } catch (e) {
    return fail(res, 502, `Could not send email: ${e.message}`);
  }
  const marked = (await query(
    `UPDATE quotations SET status = 'sent', sent_at = coalesce(sent_at, now()), updated_at = now() WHERE id = $1 AND status = 'draft' RETURNING id`,
    [q.id],
  )).rowCount;
  ok(res, { status: marked ? 'sent' : q.status }, `Quotation ${q.quote_number} emailed to ${to.data}${marked ? ' and marked as sent' : ''}`);
}));

// ---- Convert to Invoice -----------------------------------------------------------------------------

// What New Invoice is filled with: the quotation (customer, lines, quoted prices, notes) and the current
// product rows of its lines (stock now). The save itself is POST /invoices with quotationId.
r.get('/:id/convert-draft', requirePerm('quotation_convert', 'view'), requirePerm('invoices', 'create'), h(async (req, res) => {
  if (!isUuid(req.params.id)) return notFound(res);
  await expireQuotations();
  const q = await loadQuote(req.params.id);
  if (!q) return notFound(res);
  const problem = convertProblem(q, await quotationSettings());
  if (problem) return fail(res, 422, problem);
  const ids = [...new Set((q.items || []).map((it) => it.productId).filter(Boolean))];
  const products = await editProducts(req, ids);
  ok(res, { ...quoteOut(q), products });
}));

export default r;
