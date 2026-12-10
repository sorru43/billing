import { creditStatus, CREDIT_LIMIT_TYPES, CREDIT_USED_SQL, NEAR_LIMIT_PERCENT, salesRules, licenceState } from '../rules.js';
import express, { Router } from 'express';
import { z } from 'zod';
import { query, tx } from '../db.js';
import { requirePerm, can, writesQuotes, noMoney } from '../auth.js';
import { h, ok, fail, validate, paging, pagination, isUuid, likeEscape, isoDate, isIsoDate } from '../http.js';
import { toCsv } from '../pdf.js';
import { receiveCustomerPayment, normalizeMethod, localDay, WAITING_SQL } from '../balance.js';
import { ITEM_COST_SQL, basisSql, followCost } from '../customerPrices.js';
import { visibleStatuses } from '../invoiceAccess.js';
import { seesPrices, seesCost } from '../locationScope.js';
import { seesFullLists, mustSearchMore, phoneMatchSql, emailMatchSql, searchPage, searchPagination, SEARCH_ONLY } from '../listSearch.js';
import { queueBalanceEmail } from '../balanceEmail.js';

const r = Router();

const LEVELS = ['selling', 'top_customer', 'jobber'];
const MAX_IMPORT_ROWS = 5000;

const fields = {
  name: z.string().trim().min(1, 'Customer name is required').max(200),
  company: z.string().trim().max(200).default(''),
  email: z.string().trim().toLowerCase().max(200).email('Invalid email').optional().or(z.literal('')).transform((v) => v || ''),
  phone: z.string().trim().max(30, 'Phone is too long (max 30)').default(''),
  address: z.string().trim().max(1000).default(''),
  taxNumber: z.string().trim().max(50).default(''),
  priceLevel: z.enum(LEVELS, { message: 'Price level must be Selling, Top Customer or Jobber' }).default('selling'),
  notes: z.string().max(5000).default(''),
  status: z.boolean().default(true),
  // Credit limit (rules.js): set only by admins and roles with "Customer credit limit" edit.
  creditLimitType: z.enum(CREDIT_LIMIT_TYPES, { message: 'Credit limit must be none, invoice count or amount' }).optional(),
  creditLimitValue: z.coerce.number().min(0).max(1e11).optional().or(z.null()),
  // false: opted out of balance emails (balanceEmail.js). Left as it is when not sent.
  balanceEmails: z.boolean().optional(),
};
const schema = z.object(fields);

// The credit limit to save from a customer form, or null to leave it as it is. { error } when not valid.
function creditLimitFrom(req, b) {
  if (b.creditLimitType === undefined || !can(req, 'customer_credit_limit', 'edit')) return null;
  if (b.creditLimitType === 'none') return { type: 'none', value: null };
  const v = Number(b.creditLimitValue);
  if (b.creditLimitType === 'invoice_count' && !(Number.isInteger(v) && v >= 1 && v <= 10000)) {
    return { error: 'Enter how many unpaid invoices are allowed (a whole number, 1 or more)' };
  }
  const cents = Math.round(v * 100) / 100;
  if (b.creditLimitType === 'amount' && !(cents >= 0.01)) return { error: 'Enter the most the customer may owe (at least 0.01)' };
  return { type: b.creditLimitType, value: b.creditLimitType === 'amount' ? cents : v };
}

const out = (c) => ({
  id: c.id, name: c.name, company: c.company, email: c.email, phone: c.phone, address: c.address,
  taxNumber: c.tax_number, priceLevel: c.price_level, notes: c.notes, status: c.status, createdAt: c.created_at,
  creditLimitType: c.credit_limit_type || 'none', creditLimitValue: c.credit_limit_value == null ? null : Number(c.credit_limit_value),
  balanceEmails: c.balance_emails !== false,
});

// Combined invoice totals per customer. Credit returns reduce what the customer owes; a cancelled
// invoice is not a sale and counts nowhere.
const TOTALS_SQL = `
  (SELECT count(*)::int FROM invoices i WHERE i.customer_id = c.id AND i.status NOT IN ('cancelled', 'pending_approval')) AS inv_count,
  (SELECT coalesce(sum(total), 0) FROM invoices i WHERE i.customer_id = c.id AND i.status NOT IN ('cancelled', 'pending_approval')) AS inv_total,
  (SELECT coalesce(sum(CASE WHEN i.status = 'paid' THEN i.total ELSE coalesce(i.paid_amount, 0) END), 0) FROM invoices i WHERE i.customer_id = c.id AND i.status NOT IN ('cancelled', 'pending_approval')) AS inv_paid,
  (SELECT coalesce(sum(CASE WHEN i.status = 'paid' THEN 0 ELSE (i.total - coalesce(i.paid_amount, 0)) END), 0) FROM invoices i WHERE i.customer_id = c.id AND i.status NOT IN ('cancelled', 'pending_approval')) AS inv_unpaid,
  -- Only older credit returns: newer ones are already applied to invoices / credit_balance.
  (SELECT coalesce(sum(total), 0) FROM returns rt WHERE rt.customer_id = c.id AND rt.settlement = 'credit' AND NOT rt.applied) AS credits,
  -- Owed outside invoices (a bounced cheque whose invoice was archived, bounce charges).
  (SELECT coalesce(sum(a.amount - a.paid_amount), 0) FROM customer_adjustments a WHERE a.customer_id = c.id AND a.status <> 'paid') AS adj_owed,
  -- Cheques / wires received but not cleared: shown, never taken off the balance.
  (SELECT coalesce(sum(p.amount), 0) FROM customer_payments p WHERE p.customer_id = c.id AND p.status ${WAITING_SQL}) AS pending,
  c.credit_balance AS credit_balance`;
const round2 = (n) => Math.round(n * 100) / 100;
const totalsOut = (c) => {
  const unpaid = round2(Number(c.inv_unpaid) || 0);
  const credits = round2(Number(c.credits) || 0);
  const creditBalance = round2(Number(c.credit_balance) || 0);
  const adjustments = round2(Number(c.adj_owed) || 0);
  return {
    invoiceCount: c.inv_count,
    total: round2(Number(c.inv_total) || 0),
    paid: round2(Number(c.inv_paid) || 0),
    unpaid,
    credits,
    adjustments,
    pending: round2(Number(c.pending) || 0),
    creditBalance, // money paid in advance, used up by the next invoice
    balance: Math.max(0, round2(unpaid + adjustments - credits - creditBalance)),
  };
};

const paymentSchema = z.object({
  amount: z.coerce.number().positive('Amount must be greater than 0').max(1e11),
  paymentDate: isoDate.default(() => localDay()),
  paymentMethod: z.enum(['cash', 'check', 'zelle', 'bank_transfer', 'ach', 'card', 'other', 'cheque', 'bank', 'wire']).default('cash'),
  reference: z.string().trim().max(200).default(''),
  bankName: z.string().trim().max(100).default(''),
  chequeDate: isoDate.optional().or(z.literal('')).or(z.null()).transform((v) => v || null),
  notes: z.string().max(2000).default(''),
  invoiceId: z.string().uuid().optional().or(z.literal('')).or(z.null()).transform((v) => v || null),
});

// Seeing a balance: anyone who works with customers or invoices. Recording money against it is a
// change, so view-only customer access is not enough (cashiers taking payment have invoices create).
const canSeeBalance = (req) =>
  can(req, 'customers', 'edit') || can(req, 'customers', 'view') || can(req, 'invoices', 'edit') || can(req, 'invoices', 'create');
const canUpdateBalance = (req) => can(req, 'customers', 'edit') || can(req, 'invoices', 'edit') || can(req, 'invoices', 'create');

const withoutCredit = ({ creditLimitType, creditLimitValue, ...rest }) => rest;
// What a customer has been invoiced and has paid in all is for those who see the full lists (REQ-14.06):
// left out of the list and of the balance its Update Balance box reads. What they owe stays.
const withoutInvoiceTotals = ({ invoiceCount, total, paid, ...rest }) => rest;
const totalsFor = (req) => (seesFullLists(req) ? totalsOut : (c) => withoutInvoiceTotals(totalsOut(c)));
// A search on a saved customer (alias or table `t`): name, company, email, address, and the phone as
// typed or as digits. $1 is the escaped search; the phone digits take the next places in `params`.
// Search-only staff match an email from its start or before the @, never by its domain (listSearch.js).
const matchSql = (req, t, search, params) =>
  `(${t}.name ILIKE $1 OR ${t}.company ILIKE $1 OR ${t}.phone ILIKE $1 OR ${t}.address ILIKE $1
    OR ${seesFullLists(req) ? `${t}.email ILIKE $1` : emailMatchSql(`${t}.email`, params[0], 1, params)}
    OR ${phoneMatchSql(`${t}.phone_digits`, search, params)})`;

const dupEmail = (res) => fail(res, 422, 'A customer with this email already exists', { email: 'A customer with this email already exists' });

// credit=near: customers at or over NEAR_LIMIT_PERCENT of their credit limit, most used first.
r.get('/', requirePerm('customers', 'view'), h(async (req, res) => {
  const asked = paging(req);
  const { search } = asked;
  // search-only staff get no customers until they have typed enough, then one page of matches (listSearch.js)
  if (mustSearchMore(req, search)) return ok(res, { customers: [], pagination: pagination(0, asked.page, asked.limit) });
  const { limit, page, offset } = searchPage(req, asked);
  const conds = [];
  const params = [];
  if (search) {
    params.push(likeEscape(search));
    conds.push(matchSql(req, 'c', search, params));
  }
  // how near a customer is to their credit limit is money: no filter or order by it without prices
  const near = req.query.credit === 'near' && seesPrices(req);
  if (near) conds.push(`${CREDIT_USED_SQL} >= ${NEAR_LIMIT_PERCENT}`);
  const where = conds.length ? `WHERE ${conds.join(' AND ')}` : '';
  const total = (await query(`SELECT count(*)::int n FROM customers c ${where}`, params)).rows[0].n;
  const { rows } = await query(
    `SELECT c.*, ${TOTALS_SQL}, ${CREDIT_USED_SQL} AS credit_used FROM customers c ${where}
      ORDER BY ${near ? 'credit_used DESC, ' : ''}c.created_at DESC, c.name LIMIT ${limit} OFFSET ${offset}`,
    params,
  );
  // a Location Manager given Customers gets who they are, not what they owe or may owe
  const totals = totalsFor(req);
  const shown = seesPrices(req)
    ? (c) => ({ ...out(c), totals: totals(c), creditUsedPercent: c.credit_used == null ? null : Number(c.credit_used) })
    : (c) => withoutCredit(out(c));
  ok(res, {
    customers: rows.map(shown),
    ...searchPagination(req, total, page, limit),
  });
}));

// Picker on the invoice screen: invoice creators may search customers without the Customers module.
// Search-only staff get no customers before they type: the first 20 by name would be a list. What they
// type may be short, since billing a customer called Raj can't wait for five letters.
r.get('/options', h(async (req, res) => {
  if (!can(req, 'customers', 'view') && !can(req, 'invoices', 'create') && !writesQuotes(req)) return fail(res, 403, 'You do not have permission to do this');
  const search = String(req.query.search || '').trim().slice(0, 100);
  if (!search && !seesFullLists(req)) return ok(res, []);
  const params = search ? [likeEscape(search)] : [];
  const { rows } = await query(
    `SELECT * FROM customers WHERE status = true ${search ? `AND ${matchSql(req, 'customers', search, params)}` : ''}
      ORDER BY name LIMIT 20`,
    params,
  );
  ok(res, rows.map(seesPrices(req) ? out : (c) => withoutCredit(out(c))));
}));

const LEVEL_LABELS = {
  selling: 'Selling Price',
  top_customer: 'Top Customer Price',
  jobber: 'Jobber Price',
};

const EXPORT_COLUMNS = [
  { key: 'name', label: 'Name' }, { key: 'company', label: 'Company' }, { key: 'email', label: 'Email' },
  { key: 'phone', label: 'Phone' }, { key: 'address', label: 'Address' }, { key: 'taxNumber', label: 'Tax Number' },
  { key: 'priceLevel', label: 'Price Level' }, { key: 'notes', label: 'Notes' }, { key: 'statusText', label: 'Status' },
  { key: 'licences', label: 'Licences' },
];

// Licences in one cell, the same way the import reads them: "Tobacco Licence: TOB-1 (2027-01-31); Vape: V-9"
// (the date is the expiry; none = does not expire). A turned-off type is refused, as on the customer form.
const licenceCell = (list) => list.map((l) => `${l.type}: ${l.number}${l.expiry ? ` (${l.expiry})` : ''}`).join('; ');
function parseLicenceCell(cell, typeByName) {
  const out = [];
  for (const part of String(cell).split(';').map((x) => x.trim()).filter(Boolean)) {
    const m = part.match(/^([^:]+):\s*(.+?)(?:\s*\((\d{4}-\d{2}-\d{2})\))?$/);
    if (!m) return { error: `Licence "${part}" should look like "Type: number (YYYY-MM-DD)"` };
    const type = typeByName.get(m[1].trim().toLowerCase());
    if (!type) return { error: `Licence type "${m[1].trim()}" does not exist: add it in Settings → Licence Types first` };
    if (!type.status) return { error: `Licence type "${m[1].trim()}" is turned off: turn it on in Settings → Licence Types first` };
    // a date in another form would otherwise end up in the number, and the licence would never expire
    if (/[()]/.test(m[2])) return { error: `Licence "${part}": write the expiry in brackets as YYYY-MM-DD, e.g. (2027-01-31)` };
    if (m[3] && !isIsoDate(m[3])) return { error: `Licence "${part}": ${m[3]} is not a real date` };
    if (m[2].trim().length > 100) return { error: `Licence "${part}": the number is too long` };
    out.push({ typeId: type.id, number: m[2].trim(), expiry: m[3] || null });
  }
  return out.length > 50 ? { error: 'At most 50 licences per customer' } : { licences: out };
}

r.get('/export', requirePerm('import_export', 'view'), requirePerm('customers', 'view'), h(async (req, res) => {
  if (!seesFullLists(req)) return fail(res, 403, SEARCH_ONLY);
  const { rows } = await query(`SELECT * FROM customers ORDER BY name`);
  const held = new Map();
  for (const l of (await query(
    `SELECT cl.customer_id, lt.name AS type, cl.licence_number AS number, cl.expiry_date AS expiry
       FROM customer_licences cl JOIN licence_types lt ON lt.id = cl.licence_type_id ORDER BY lt.name, cl.licence_number`,
  )).rows) {
    if (!held.has(l.customer_id)) held.set(l.customer_id, []);
    held.get(l.customer_id).push(l);
  }
  const csv = toCsv(EXPORT_COLUMNS, rows.map((c) => ({
    ...out(c),
    licences: licenceCell(held.get(c.id) || []),
    priceLevel: LEVEL_LABELS[c.price_level] || c.price_level,
    statusText: c.status ? 'Active' : 'Inactive',
  })));
  res.set('Content-Type', 'text/csv; charset=utf-8');
  res.set('Content-Disposition', `attachment; filename="customers-${new Date().toISOString().slice(0, 10)}.csv"`);
  res.send('﻿' + csv); // BOM so Excel opens UTF-8 correctly
}));

r.get('/:id', requirePerm('customers', 'view'), h(async (req, res) => {
  if (!isUuid(req.params.id)) return fail(res, 404, 'Customer not found');
  const { rows } = await query(`SELECT * FROM customers WHERE id=$1`, [req.params.id]);
  if (!rows.length) return fail(res, 404, 'Customer not found');
  ok(res, seesPrices(req) ? out(rows[0]) : withoutCredit(out(rows[0])));
}));

// The customer's own prices (per product, or per matrix item for all its flavors).
// Invoice makers need them too, to price the customer's lines.
const priceSchema = z
  .object({
    productId: z.string().uuid().optional().or(z.literal('')).or(z.null()).transform((v) => v || null),
    matrixId: z.string().uuid().optional().or(z.literal('')).or(z.null()).transform((v) => v || null),
    price: z.coerce.number({ error: 'Price must be a number' }).min(0, 'Price cannot be negative').max(1e11),
  })
  .refine((b) => Boolean(b.productId) !== Boolean(b.matrixId), { message: 'Choose a product or a matrix item', path: ['productId'] });

const PRICES_SQL = `
  SELECT cp.id, cp.product_id, cp.matrix_id, cp.price, cp.updated_at, cp.cost_basis, cp.invoice_number,
         ${ITEM_COST_SQL} AS item_cost,
         coalesce(p.name, m.name) AS name, p.barcode,
         coalesce(p.selling_price, m.selling_price) AS selling_price,
         coalesce(p.top_customer_price, m.top_customer_price) AS top_customer_price,
         coalesce(p.jobber_price, m.jobber_price) AS jobber_price,
         (SELECT count(*)::int FROM products v WHERE v.matrix_id = cp.matrix_id) AS variant_count
    FROM customer_prices cp
    LEFT JOIN products p ON p.id = cp.product_id
    LEFT JOIN product_matrices m ON m.id = cp.matrix_id
   WHERE cp.customer_id = $1`;
const priceOut = (x) => ({
  id: x.id,
  productId: x.product_id,
  matrixId: x.matrix_id,
  name: x.name,
  barcode: x.barcode || '',
  isMatrix: Boolean(x.matrix_id),
  variantCount: x.matrix_id ? x.variant_count : null,
  // price = what their invoices use now: the given price, raised as far as the cost has risen since
  price: followCost(x.price, x.cost_basis, x.item_cost),
  givenPrice: Number(x.price),
  costBasis: Number(x.cost_basis || 0),
  cost: Number(x.item_cost || 0),
  // how far the price went up with the cost since it was given, for those who don't see the cost itself
  risePercent: Number(x.cost_basis) > 0 && Number(x.item_cost) > Number(x.cost_basis)
    ? Math.round((Number(x.item_cost) / Number(x.cost_basis) - 1) * 1000) / 10 : 0,
  invoiceNumber: x.invoice_number || null,
  levelPrices: { selling: Number(x.selling_price), top_customer: Number(x.top_customer_price), jobber: Number(x.jobber_price) },
  updatedAt: x.updated_at,
});

const withoutCustomerPrices = ({ price, givenPrice, costBasis, cost, risePercent, levelPrices, ...rest }) => rest;
// a Location Manager given these rights gets which products have a price, not the prices or costs; the
// costs also need "See cost prices"
const priceOutFor = (req) => {
  if (!seesPrices(req)) return (x) => withoutCustomerPrices(priceOut(x));
  if (seesCost(req)) return priceOut;
  return (x) => { const { costBasis, cost, ...rest } = priceOut(x); return rest; };
};

r.get('/:id/prices', h(async (req, res) => {
  if (!can(req, 'customers', 'view') && !can(req, 'invoices', 'create') && !can(req, 'invoices', 'edit') && !writesQuotes(req)) {
    return fail(res, 403, 'You do not have permission to do this');
  }
  if (!isUuid(req.params.id)) return fail(res, 404, 'Customer not found');
  const { rows } = await query(`${PRICES_SQL} ORDER BY lower(coalesce(p.name, m.name))`, [req.params.id]);
  ok(res, rows.map(priceOutFor(req)));
}));

// Add or change one price (same product / matrix item again = update).
r.put('/:id/prices', requirePerm('customers', 'edit'), noMoney, h(async (req, res) => {
  if (!isUuid(req.params.id)) return fail(res, 404, 'Customer not found');
  const b = validate(priceSchema, req.body, res);
  if (!b) return;
  if (!(await query(`SELECT 1 FROM customers WHERE id=$1`, [req.params.id])).rowCount) return fail(res, 404, 'Customer not found');
  const target = b.productId
    ? await query(`SELECT 1 FROM products WHERE id=$1`, [b.productId])
    : await query(`SELECT 1 FROM product_matrices WHERE id=$1`, [b.matrixId]);
  if (!target.rowCount) return fail(res, 404, b.productId ? 'Product not found' : 'Matrix item not found');
  const conflict = b.productId ? '(customer_id, product_id) WHERE product_id IS NOT NULL' : '(customer_id, matrix_id) WHERE matrix_id IS NOT NULL';
  const { rows } = await query(
    `INSERT INTO customer_prices (customer_id, product_id, matrix_id, price, cost_basis, invoice_number)
     VALUES ($1, $2, $3, $4, ${basisSql('$2', '$3')}, NULL)
     ON CONFLICT ${conflict} DO UPDATE SET price = EXCLUDED.price, cost_basis = EXCLUDED.cost_basis, invoice_number = NULL, updated_at = now()
     RETURNING id`,
    [req.params.id, b.productId, b.matrixId, b.price],
  );
  const saved = (await query(`${PRICES_SQL} AND cp.id = $2`, [req.params.id, rows[0].id])).rows[0];
  ok(res, priceOutFor(req)(saved), 'Customer price saved');
}));

r.delete('/:id/prices/:priceId', requirePerm('customers', 'edit'), noMoney, h(async (req, res) => {
  if (!isUuid(req.params.id) || !isUuid(req.params.priceId)) return fail(res, 404, 'Price not found');
  const { rowCount } = await query(`DELETE FROM customer_prices WHERE id=$1 AND customer_id=$2`, [req.params.priceId, req.params.id]);
  if (!rowCount) return fail(res, 404, 'Price not found');
  ok(res, null, 'Customer price removed');
}));

// Customer statement: combined totals plus their unpaid and paid invoices and returns.
// The invoice lists follow the role's Unpaid / Paid invoices rights and the payments follow Payment
// History (modules.js), like everywhere else; what is owed stays, since taking a payment needs the balance.
// What they were invoiced and have paid in all goes with the full lists, as on the list (totalsFor).
r.get('/:id/statement', requirePerm('customers', 'view'), noMoney, h(async (req, res) => {
  if (!isUuid(req.params.id)) return fail(res, 404, 'Customer not found');
  const { rows } = await query(`SELECT c.*, ${TOTALS_SQL} FROM customers c WHERE c.id=$1`, [req.params.id]);
  if (!rows.length) return fail(res, 404, 'Customer not found');
  const show = {
    unpaid: can(req, 'invoices_unpaid', 'view'),
    paid: can(req, 'invoices_paid', 'view'),
    payments: can(req, 'payment_history', 'view'),
  };
  const inv = (await query(
    `SELECT id, invoice_number, invoice_date, due_date, total, coalesce(paid_amount, 0) AS paid_amount, status, created_at FROM invoices
      WHERE customer_id=$1 AND status = ANY($2::text[]) ORDER BY invoice_date DESC, created_at DESC LIMIT 1000`,
    [req.params.id, visibleStatuses(req)],
  )).rows.map((i) => ({
    id: i.id, invoiceNumber: i.invoice_number, invoiceDate: i.invoice_date, dueDate: i.due_date,
    total: i.total, paidAmount: i.paid_amount, status: i.status, createdAt: i.created_at,
  }));
  const rets = (await query(
    `SELECT id, return_number, invoice_number, settlement, total, created_at FROM returns WHERE customer_id=$1 ORDER BY created_at DESC LIMIT 500`,
    [req.params.id],
  )).rows.map((x) => ({ id: x.id, returnNumber: x.return_number, invoiceNumber: x.invoice_number, settlement: x.settlement, total: x.total, createdAt: x.created_at }));
  const payments = (show.payments ? (await query(
    `SELECT id, payment_number, amount, payment_date, payment_method, reference, bank_name, notes, status, deposited_at, cleared_at, bounced_at, bounce_reason, created_at
       FROM customer_payments
      WHERE customer_id=$1 ORDER BY payment_date DESC, created_at DESC LIMIT 500`,
    [req.params.id],
  )).rows : []).map((p) => ({
    id: p.id, paymentNumber: p.payment_number, amount: p.amount, paymentDate: p.payment_date,
    paymentMethod: p.payment_method, reference: p.reference, bankName: p.bank_name, notes: p.notes, createdAt: p.created_at,
    status: p.status, depositedAt: p.deposited_at || null, clearedAt: p.cleared_at, bouncedAt: p.bounced_at, bounceReason: p.bounce_reason,
  }));
  // Money owed outside invoices (bounced cheques after their invoice was archived, bounce charges).
  const adjustments = (await query(
    `SELECT id, adjustment_number, amount, paid_amount, status, reason, adjustment_date FROM customer_adjustments
      WHERE customer_id=$1 ORDER BY adjustment_date DESC, created_at DESC LIMIT 500`,
    [req.params.id],
  )).rows.map((a) => ({
    id: a.id, number: a.adjustment_number, amount: Number(a.amount), paidAmount: Number(a.paid_amount), status: a.status,
    reason: a.reason, date: a.adjustment_date,
  }));
  ok(res, {
    customer: out(rows[0]),
    totals: totalsFor(req)(rows[0]),
    unpaid: inv.filter((i) => i.status !== 'paid'),
    paid: inv.filter((i) => i.status === 'paid'),
    returns: rets,
    payments,
    adjustments,
    show, // which lists the screen may show (the arrays are empty for the others)
  });
}));

// The customer's credit limit and what counts against it (rules.js): shown on the invoice screen as
// soon as the customer is picked, and on the customer page. The server checks again on save.
r.get('/:id/credit-status', noMoney, h(async (req, res) => {
  if (!isUuid(req.params.id)) return fail(res, 404, 'Customer not found');
  if (!(can(req, 'invoices', 'create') || can(req, 'invoices', 'edit') || can(req, 'customers', 'view') || writesQuotes(req))) {
    return fail(res, 403, 'You do not have permission to do this');
  }
  const st = await creditStatus({ query }, req.params.id);
  if (!st) return fail(res, 404, 'Customer not found');
  ok(res, st);
}));

// A customer's licences (Module 4), each with its state today: valid, expiring (within Settings → Sales
// Rules → expiry warning days) or expired. Shown on the customer form and page, and on New Invoice.
const mayReadLicences = (req) => can(req, 'customer_licences', 'view') || can(req, 'customer_licences', 'edit') || can(req, 'customers', 'view')
  || can(req, 'invoices', 'create') || can(req, 'invoices', 'edit') || writesQuotes(req);
async function licencesOut(customerId) {
  const { expiryWarningDays } = await salesRules();
  const day = localDay();
  const { rows } = await query(
    `SELECT cl.*, lt.name AS type_name, lt.status AS type_active FROM customer_licences cl JOIN licence_types lt ON lt.id = cl.licence_type_id
      WHERE cl.customer_id = $1 ORDER BY lower(lt.name), cl.expiry_date NULLS LAST`,
    [customerId],
  );
  return rows.map((l) => ({
    id: l.id,
    licenceTypeId: l.licence_type_id,
    licenceType: l.type_name,
    typeActive: l.type_active,
    licenceNumber: l.licence_number,
    expiryDate: l.expiry_date ? String(l.expiry_date).slice(0, 10) : null,
    notes: l.notes,
    ...licenceState(l.expiry_date, day, expiryWarningDays),
  }));
}
r.get('/:id/licences', h(async (req, res) => {
  if (!isUuid(req.params.id)) return fail(res, 404, 'Customer not found');
  if (!mayReadLicences(req)) return fail(res, 403, 'You do not have permission to do this');
  const c = (await query(`SELECT id FROM customers WHERE id = $1`, [req.params.id])).rows[0];
  if (!c) return fail(res, 404, 'Customer not found');
  ok(res, await licencesOut(c.id));
}));

// Replace a customer's licences with the list sent (admins, or "Customer licences" edit).
const licenceRow = z.object({
  licenceTypeId: z.string().uuid('Choose the licence type'),
  licenceNumber: z.string().trim().min(1, 'Enter the licence number').max(100),
  expiryDate: isoDate.optional().or(z.literal('')).or(z.null()).transform((v) => v || null),
  notes: z.string().trim().max(500).default(''),
});
r.put('/:id/licences', requirePerm('customer_licences', 'edit'), h(async (req, res) => {
  if (!isUuid(req.params.id)) return fail(res, 404, 'Customer not found');
  const b = validate(z.object({ licences: z.array(licenceRow).max(50) }), req.body, res);
  if (!b) return;
  const result = await tx(async (client) => {
    const c = (await client.query(`SELECT id FROM customers WHERE id = $1 FOR UPDATE`, [req.params.id])).rows[0];
    if (!c) return { status: 404, message: 'Customer not found' };
    const types = [...new Set(b.licences.map((l) => l.licenceTypeId))];
    if (types.length) {
      const { rows } = await client.query(`SELECT count(*)::int AS n FROM licence_types WHERE id = ANY($1::uuid[])`, [types]);
      if (rows[0].n !== types.length) return { status: 422, message: 'A licence type was not found' };
    }
    await client.query(`DELETE FROM customer_licences WHERE customer_id = $1`, [c.id]);
    for (const l of b.licences) {
      await client.query(
        `INSERT INTO customer_licences (customer_id, licence_type_id, licence_number, expiry_date, notes) VALUES ($1, $2, $3, $4, $5)`,
        [c.id, l.licenceTypeId, l.licenceNumber, l.expiryDate, l.notes],
      );
    }
    return { ok: true };
  });
  if (!result.ok) return fail(res, result.status, result.message);
  ok(res, await licencesOut(req.params.id), 'Licences saved');
}));

// Small balance lookup for payment screens (also allowed for cashiers who take payments on invoices).
r.get('/:id/balance', noMoney, h(async (req, res) => {
  if (!isUuid(req.params.id)) return fail(res, 404, 'Customer not found');
  if (!canSeeBalance(req)) return fail(res, 403, 'You do not have permission to view this balance');
  const { rows } = await query(`SELECT c.*, ${TOTALS_SQL} FROM customers c WHERE c.id=$1`, [req.params.id]);
  if (!rows.length) return fail(res, 404, 'Customer not found');
  ok(res, { customer: out(rows[0]), totals: totalsFor(req)(rows[0]) });
}));

// Receive a payment: applied to the chosen invoice first (if any), then oldest unpaid
// invoices first; anything left over is kept as credit for the next invoice.
r.post('/:id/payments', noMoney, h(async (req, res) => {
  if (!isUuid(req.params.id)) return fail(res, 404, 'Customer not found');
  if (!canUpdateBalance(req)) return fail(res, 403, 'You do not have permission to update customer balance');
  const b = validate(paymentSchema, req.body, res);
  if (!b) return;
  // A cheque / wire is saved as pending and settles nothing until it is marked cleared.
  const result = await tx(async (client) => {
    const paid = await receiveCustomerPayment(client, {
      customerId: req.params.id, amount: b.amount, method: normalizeMethod(b.paymentMethod), date: b.paymentDate,
      reference: b.reference, notes: b.notes, userId: req.user?.id, invoiceId: b.invoiceId, bankName: b.bankName, chequeDate: b.chequeDate,
    });
    if (!paid.error) await queueBalanceEmail(client, req.params.id, { type: 'payment', paymentId: paid.payment.id, amount: b.amount });
    return paid;
  });
  if (result.error) return fail(res, result.status || 400, result.error);
  ok(res, {
    payment: result.payment,
    pending: result.pending,
    clearedInvoices: result.applied.map((a) => ({ invoiceNumber: a.number, applied: a.applied, status: a.status })),
    creditAdded: result.creditAdded,
    creditBalance: result.creditBalance,
  }, result.pending ? `Payment ${result.payment.payment_number} recorded as pending: it counts once it clears` : 'Payment recorded');
}));

r.post('/', requirePerm('customers', 'create'), h(async (req, res) => {
  const b = validate(schema, req.body, res);
  if (!b) return;
  const limit = creditLimitFrom(req, b) || { type: 'none', value: null };
  if (limit.error) return fail(res, 422, limit.error, { creditLimitValue: limit.error });
  try {
    const { rows } = await query(
      `INSERT INTO customers (name, company, email, phone, address, tax_number, price_level, notes, status, credit_limit_type, credit_limit_value,
                              balance_emails)
       VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12) RETURNING *`,
      [b.name, b.company, b.email, b.phone, b.address, b.taxNumber, b.priceLevel, b.notes, b.status, limit.type, limit.value, b.balanceEmails !== false],
    );
    ok(res, seesPrices(req) ? out(rows[0]) : withoutCredit(out(rows[0])), 'Customer created', 201);
  } catch (e) {
    if (e.code === '23505') return dupEmail(res);
    throw e;
  }
}));

r.put('/:id', requirePerm('customers', 'edit'), h(async (req, res) => {
  if (!isUuid(req.params.id)) return fail(res, 404, 'Customer not found');
  const b = validate(schema, req.body, res);
  if (!b) return;
  // left as it is when not sent, or when this user may not set limits
  const limit = creditLimitFrom(req, b);
  if (limit?.error) return fail(res, 422, limit.error, { creditLimitValue: limit.error });
  try {
    const { rows } = await query(
      `UPDATE customers SET name=$1, company=$2, email=$3, phone=$4, address=$5, tax_number=$6, price_level=$7, notes=$8, status=$9, updated_at=now(),
              credit_limit_type = COALESCE($11, credit_limit_type),
              credit_limit_value = CASE WHEN $11::text IS NULL THEN credit_limit_value ELSE $12::numeric END,
              balance_emails = COALESCE($13, balance_emails)
        WHERE id=$10 RETURNING *`,
      [b.name, b.company, b.email, b.phone, b.address, b.taxNumber, b.priceLevel, b.notes, b.status, req.params.id, limit ? limit.type : null, limit ? limit.value : null,
        b.balanceEmails ?? null],
    );
    if (!rows.length) return fail(res, 404, 'Customer not found');
    ok(res, seesPrices(req) ? out(rows[0]) : withoutCredit(out(rows[0])), 'Customer updated');
  } catch (e) {
    if (e.code === '23505') return dupEmail(res);
    throw e;
  }
}));

r.patch('/:id/status', requirePerm('customers', 'edit'), h(async (req, res) => {
  if (!isUuid(req.params.id)) return fail(res, 404, 'Customer not found');
  if (typeof req.body?.status !== 'boolean') return fail(res, 422, 'Invalid status');
  const { rowCount } = await query(`UPDATE customers SET status=$1, updated_at=now() WHERE id=$2`, [req.body.status, req.params.id]);
  if (!rowCount) return fail(res, 404, 'Customer not found');
  ok(res, null, 'Customer status updated');
}));

r.delete('/:id', requirePerm('customers', 'delete'), h(async (req, res) => {
  if (!isUuid(req.params.id)) return fail(res, 404, 'Customer not found');
  // Deleting turns the customer's invoices into walk-in invoices, so a customer who still owes money
  // (or has money on account) would lose that balance. Those are refused; turning them off keeps it.
  // An invoice waiting for a price approval becomes their bill when it is approved, so it holds them too.
  const open = (await query(
    `SELECT c.credit_balance,
            (SELECT count(*)::int FROM invoices i WHERE i.customer_id = c.id AND i.status = 'pending_approval') AS held,
            (SELECT count(*)::int FROM invoices i WHERE i.customer_id = c.id AND i.status IN ('unpaid', 'partial')) AS n,
            (SELECT coalesce(sum(i.total - coalesce(i.paid_amount, 0)), 0) FROM invoices i WHERE i.customer_id = c.id AND i.status IN ('unpaid', 'partial')) AS owed,
            (SELECT coalesce(sum(a.amount - a.paid_amount), 0) FROM customer_adjustments a WHERE a.customer_id = c.id AND a.status <> 'paid') AS adj,
            (SELECT count(*)::int FROM customer_payments p WHERE p.customer_id = c.id AND p.status ${WAITING_SQL}) AS pending
       FROM customers c WHERE c.id = $1`,
    [req.params.id],
  )).rows[0];
  if (open?.held > 0) {
    return fail(res, 409, `This customer has ${open.held === 1 ? 'an invoice' : `${open.held} invoices`} waiting for approval. Approve or reject ${open.held === 1 ? 'it' : 'them'} first, or turn the customer off instead of deleting.`);
  }
  if (open && (open.n > 0 || Number(open.credit_balance) > 0 || Number(open.adj) > 0 || open.pending > 0)) {
    // someone who doesn't see prices is told why, without the amounts (as on a vendor delete)
    if (!seesPrices(req)) return fail(res, 409, 'This customer still has unpaid invoices or money on account. Ask office staff, or turn the customer off instead of deleting.');
    const parts = [];
    if (open.n > 0) parts.push(`still owes ${Number(open.owed).toFixed(2)} on ${open.n} invoice${open.n === 1 ? '' : 's'}`);
    if (Number(open.adj) > 0) parts.push(`owes ${Number(open.adj).toFixed(2)} in balance adjustments`);
    if (open.pending > 0) parts.push(`has ${open.pending} payment${open.pending === 1 ? '' : 's'} pending clearance`);
    if (Number(open.credit_balance) > 0) parts.push(`has ${Number(open.credit_balance).toFixed(2)} credit on account`);
    return fail(res, 409, `This customer ${parts.join(' and ')}. Settle that first, or turn the customer off instead of deleting.`);
  }
  const { rowCount } = await query(`DELETE FROM customers WHERE id=$1`, [req.params.id]);
  if (!rowCount) return fail(res, 404, 'Customer not found');
  ok(res, null, 'Customer deleted');
}));

// ---------------------------------------------------------------- Import

// RFC 4180 CSV parser (quoted fields, doubled quotes, newlines inside quotes).
// The delimiter is detected from the header line so Excel's ";" exports work too.
export function parseCsv(text) {
  text = text.replace(/^﻿/, '');
  const firstLine = text.slice(0, text.search(/\r?\n|$/));
  const delim = [',', ';', '\t'].reduce((a, d) => (firstLine.split(d).length > firstLine.split(a).length ? d : a), ',');
  const rows = [];
  let row = [], field = '', quoted = false;
  for (let i = 0; i < text.length; i++) {
    const c = text[i];
    if (quoted) {
      if (c === '"') {
        if (text[i + 1] === '"') { field += '"'; i++; } else quoted = false;
      } else field += c;
    } else if (c === '"' && field === '') quoted = true;
    else if (c === delim) { row.push(field); field = ''; }
    else if (c === '\n' || c === '\r') {
      if (c === '\r' && text[i + 1] === '\n') i++;
      row.push(field); rows.push(row); row = []; field = '';
    } else field += c;
  }
  if (field !== '' || row.length) { row.push(field); rows.push(row); }
  return rows;
}

const norm = (s) => String(s || '').toLowerCase().replace(/[^a-z0-9]/g, '');
const HEADER_ALIASES = {
  name: ['name', 'customername', 'customer', 'fullname', 'client', 'clientname', 'contactname', 'contact'],
  firstName: ['firstname', 'first', 'givenname'],
  lastName: ['lastname', 'last', 'surname', 'familyname'],
  company: ['company', 'companyname', 'business', 'businessname', 'organisation', 'organization', 'firm'],
  email: ['email', 'emailaddress', 'mail', 'emailid'],
  phone: ['phone', 'phonenumber', 'mobile', 'mobilenumber', 'mobileno', 'phoneno', 'telephone', 'tel', 'contactnumber', 'contactno', 'whatsapp', 'cell'],
  address: ['address', 'billingaddress', 'streetaddress', 'fulladdress', 'location'],
  taxNumber: ['taxnumber', 'taxno', 'trn', 'vat', 'vatnumber', 'vatno', 'taxid', 'gst', 'gstin', 'tin'],
  priceLevel: ['pricelevel', 'pricetier', 'level', 'customertype', 'pricetype'],
  notes: ['notes', 'note', 'remarks', 'remark', 'comments', 'comment'],
  status: ['status', 'active'],
  licences: ['licences', 'licenses', 'licence', 'license', 'licencenumbers', 'licensenumbers'],
};
const ALIAS_TO_FIELD = Object.fromEntries(Object.entries(HEADER_ALIASES).flatMap(([f, as]) => as.map((a) => [a, f])));

const parseLevel = (v) => {
  const s = norm(v);
  if (!s || ['1', 'selling', 'sellingprice', 'retail', 'standard', 'normal', 'default'].includes(s)) return 'selling';
  if (['2', 'top', 'topcustomer', 'topcustomerprice', 'vip', 'wholesale'].includes(s)) return 'top_customer';
  if (['3', 'jobber', 'jobberprice', 'trade', 'dealer'].includes(s)) return 'jobber';
  return v; // left as-is so validation reports it
};
const parseStatus = (v) => !['inactive', 'disabled', 'no', 'false', '0', 'n', 'off'].includes(norm(v));
// Undo the formula-injection guard our own export adds ("'+971..." -> "+971...").
const clean = (v) => String(v ?? '').replace(/^'(?=[=+\-@])/, '').trim();

const importBody = express.text({ type: () => true, limit: '3mb' });

r.post('/import', requirePerm('import_export', 'create'), requirePerm('customers', 'create'), importBody, h(async (req, res) => {
  const mode = req.query.mode === 'update' ? 'update' : 'skip';
  const dryRun = req.query.dryRun === '1';
  if (mode === 'update' && !can(req, 'customers', 'edit')) return fail(res, 403, 'Updating existing customers needs edit permission');
  if (typeof req.body !== 'string' || !req.body.trim()) return fail(res, 422, 'The file is empty');

  const table = parseCsv(req.body).filter((row) => row.some((c) => String(c).trim() !== ''));
  if (table.length < 2) return fail(res, 422, 'The file needs a header row and at least one customer');
  // Licences are read only for those who may change them (admins, "Customer licences" edit); for anyone
  // else the column is listed as ignored.
  const mayLicences = can(req, 'customer_licences', 'edit');
  const header = table[0].map((h) => {
    const f = ALIAS_TO_FIELD[norm(h)] || null;
    return f === 'licences' && !mayLicences ? null : f;
  });
  if (!header.includes('name') && !header.includes('firstName') && !header.includes('company')) {
    return fail(res, 422, 'No name column found. The first row must contain column headings such as Name, Email, Phone.');
  }
  const typeByName = new Map();
  if (header.includes('licences')) {
    for (const t of (await query(`SELECT id, lower(name) AS name, status FROM licence_types`)).rows) typeByName.set(t.name, t);
  }
  const body = table.slice(1);
  if (body.length > MAX_IMPORT_ROWS) return fail(res, 422, `Too many rows (${body.length}). Import at most ${MAX_IMPORT_ROWS} at a time.`);

  const errors = [];
  const valid = [];
  const seenEmails = new Map();
  body.forEach((cells, i) => {
    const line = i + 2; // spreadsheet row number (header is row 1)
    const raw = {};
    header.forEach((f, j) => { if (f && raw[f] === undefined) raw[f] = clean(cells[j]); });
    const name = raw.name || [raw.firstName, raw.lastName].filter(Boolean).join(' ') || raw.company || '';
    const parsed = schema.safeParse({
      name, company: raw.company || '', email: raw.email || '', phone: raw.phone || '', address: raw.address || '',
      taxNumber: raw.taxNumber || '', priceLevel: parseLevel(raw.priceLevel), notes: raw.notes || '',
      status: raw.status === undefined ? true : parseStatus(raw.status),
    });
    if (!parsed.success) {
      errors.push({ row: line, name, message: [...new Set(parsed.error.issues.map((x) => x.message))].join('; ') });
      return;
    }
    const c = parsed.data;
    let licences = null; // null = the file says nothing: keep what the customer has
    if (raw.licences) {
      const lic = parseLicenceCell(raw.licences, typeByName);
      if (lic.error) {
        errors.push({ row: line, name, message: lic.error });
        return;
      }
      licences = lic.licences;
    }
    // Match key: the email, or name + phone for customers without an email.
    const key = c.email ? `e:${c.email}` : `n:${c.name.toLowerCase()}|${c.phone}`;
    if (seenEmails.has(key)) {
      errors.push({ row: line, name, message: `${c.email ? 'Same email' : 'Same name and phone'} as row ${seenEmails.get(key)}` });
      return;
    }
    seenEmails.set(key, line);
    // Price level and status change on an update only when the file really gives them: a missing
    // column or blank cell keeps the customer's current one (it used to reset them to Selling / active).
    valid.push({ ...c, key, row: line, hasLevel: Boolean(raw.priceLevel), hasStatus: Boolean(raw.status), licences });
  });

  const summary = await tx(async (client) => {
    const emails = valid.filter((c) => c.email).map((c) => c.email);
    const names = valid.filter((c) => !c.email).map((c) => c.name.toLowerCase());
    // A row without an email matches by name + phone, whether or not the saved customer has an email
    // (before, it only matched email-less customers, so it created a duplicate of one that had one).
    const { rows: existing } = await client.query(
      `SELECT id, lower(email) AS email, 'n:' || lower(name) || '|' || phone AS name_key
         FROM customers WHERE (email <> '' AND lower(email) = ANY($1::text[])) OR lower(name) = ANY($2::text[])`,
      [emails, names],
    );
    const byKey = new Map();
    for (const e of existing) {
      if (e.email) byKey.set(`e:${e.email}`, e.id);
      if (!byKey.has(e.name_key)) byKey.set(e.name_key, e.id);
    }
    let created = 0, updated = 0, skipped = 0;
    // The cell has no notes: a licence still listed keeps the notes it had.
    const saveLicences = async (customerId, list) => {
      const notes = new Map((await client.query(
        `DELETE FROM customer_licences WHERE customer_id = $1 RETURNING licence_type_id, lower(licence_number) AS number, notes`,
        [customerId],
      )).rows.map((x) => [`${x.licence_type_id}|${x.number}`, x.notes]));
      for (const l of list) {
        await client.query(
          `INSERT INTO customer_licences (customer_id, licence_type_id, licence_number, expiry_date, notes) VALUES ($1, $2, $3, $4, $5)`,
          [customerId, l.typeId, l.number, l.expiry, notes.get(`${l.typeId}|${l.number.toLowerCase()}`) ?? ''],
        );
      }
    };
    for (const c of valid) {
      const id = byKey.get(c.key);
      if (id && mode === 'skip') { skipped++; continue; }
      if (id) {
        updated++;
        if (dryRun) continue;
        // Blank cells keep the current value, so a partial sheet never wipes data.
        await client.query(
          `UPDATE customers SET name=$1, company=COALESCE(NULLIF($2,''),company), phone=COALESCE(NULLIF($3,''),phone),
                  address=COALESCE(NULLIF($4,''),address), tax_number=COALESCE(NULLIF($5,''),tax_number), price_level=COALESCE($6, price_level),
                  notes=COALESCE(NULLIF($7,''),notes), status=COALESCE($8, status), updated_at=now() WHERE id=$9`,
          [c.name, c.company, c.phone, c.address, c.taxNumber, c.hasLevel ? c.priceLevel : null, c.notes, c.hasStatus ? c.status : null, id],
        );
        if (c.licences) await saveLicences(id, c.licences);
      } else {
        created++;
        if (dryRun) continue;
        const { rows: made } = await client.query(
          `INSERT INTO customers (name, company, email, phone, address, tax_number, price_level, notes, status)
           VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9) RETURNING id`,
          [c.name, c.company, c.email, c.phone, c.address, c.taxNumber, c.priceLevel, c.notes, c.status],
        );
        if (c.licences) await saveLicences(made[0].id, c.licences);
      }
    }
    return { created, updated, skipped };
  });

  const columns = [...new Set(header.filter(Boolean))];
  const ignored = table[0].filter((h, j) => h.trim() && !header[j]);
  const result = {
    dryRun, mode, totalRows: body.length, ...summary, failed: errors.length,
    errors: errors.slice(0, 200), columns, ignoredColumns: ignored,
    preview: valid.slice(0, 5).map(({ row, key, hasLevel, hasStatus, licences, ...c }) => ({ ...c, licenceCount: licences ? licences.length : null })),
  };
  const msg = dryRun
    ? 'Preview ready'
    : `Imported: ${summary.created} added, ${summary.updated} updated, ${summary.skipped} skipped, ${errors.length} with errors`;
  ok(res, result, msg);
}));

export default r;
