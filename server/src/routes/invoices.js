import { Router } from 'express';
import { z } from 'zod';
import { query, tx } from '../db.js';
import { requirePerm, requireSuperAdmin, can } from '../auth.js';
import { config } from '../config.js';
import { h, ok, fail, validate, paging, pagination, isUuid, likeEscape, isoDate, isIsoDate, BAD_DATE } from '../http.js';
import { getSetting } from '../settings.js';
import { renderInvoicePdf, invoicePrintExtras } from '../invoicePrint.js';
import { invoiceEmail, startRetentionWindow } from '../archive.js';
import {
  receiveCustomerPayment, receiveWalkInPayment, useCustomerCredit, pendingOnInvoice, markAllocationsReversed, normalizeMethod, CUSTOMER_METHODS,
  lockInvoice, allocationsToCredit, localDay, paymentSettings, WAITING_SQL, isWaiting,
} from '../balance.js';
import { checkInvoiceRules, resolveProblems, recordPass, draftHash, salesRules } from '../rules.js';
import { belowMinimumField, checkMinimumPrice, resolveBelowMinimum, approverOf, holdForApproval, approvalOf } from '../minPrice.js';
import { rememberPrices } from '../customerPrices.js';
import { atLocationPrices } from '../locationPrices.js';
import { PRICE_FIELD, round2, buildLines, applyPriceRules, resolveCustomer, editProducts } from '../invoiceLines.js';
import { returnMoney } from '../returnMoney.js';
import { quotationSettings, convertProblem } from '../quotes.js';
import { moveStock, saleLocation, stockByProduct, defaultLocationId, receiveLocation, doesNotSell } from '../stock.js';
import { ownLocation } from '../locationScope.js';
import { invoiceSearch, searchPage, searchPagination, phoneMatchSql, emailMatchSql } from '../listSearch.js';
import { queueBalanceEmail, noEmailNote, balanceOnlyEmail } from '../balanceEmail.js';
import { sendMail } from '../mailer.js';
import {
  LOCKED_MESSAGE, seesAllInvoices, lockState, openWindow, closeAfterPrint, requestAccess, decideRequest, pendingRequests, hasOpenWindow,
  canOnInvoice, visibleStatuses, noAccessMessage,
} from '../invoiceAccess.js';

const r = Router();
const dateStr = isoDate;

const schema = z.object({
  invoiceDate: dateStr,
  dueDate: dateStr.optional().or(z.literal('')).transform((v) => v || null),
  customerName: z.string().trim().min(1, 'Customer name is required').max(200),
  customerEmail: z.string().trim().max(200).email('Invalid email').optional().or(z.literal('')).transform((v) => v || ''),
  customerPhone: z.string().trim().max(30).default(''),
  customerAddress: z.string().trim().max(1000).default(''),
  priceLevel: z.enum(['selling', 'top_customer', 'jobber']),
  notes: z.string().max(5000).default(''),
  status: z.enum(['unpaid', 'paid', 'partial']).default('unpaid'),
  paidAmount: z.coerce.number().min(0).default(0),
  payment: z
    .object({
      isNotPaid: z.boolean().default(false),
      cash: z.coerce.number().min(0).default(0),
      cheque: z.coerce.number().min(0).default(0),
      chequeNumber: z.string().trim().max(100).default(''),
      check: z.coerce.number().min(0).default(0),
      checkNumber: z.string().trim().max(100).default(''),
      checkBank: z.string().trim().max(100).default(''),
      checkDate: isoDate.optional().or(z.literal('')).or(z.null()).transform((v) => v || null),
      // "bank" is what older screens sent for Bank / Zelle (always the same value as zelle)
      bank: z.coerce.number().min(0).default(0),
      bankReference: z.string().trim().max(100).default(''),
      zelle: z.coerce.number().min(0).default(0),
      zelleReference: z.string().trim().max(100).default(''),
      // bank transfer / wire: waits for clearing like a cheque (payments.clearanceMethods)
      wire: z.coerce.number().min(0).default(0),
      wireReference: z.string().trim().max(100).default(''),
      // ACH: waits for clearing too by default (it can come back from the bank)
      ach: z.coerce.number().min(0).default(0),
      achReference: z.string().trim().max(100).default(''),
      card: z.coerce.number().min(0).default(0),
      cardReference: z.string().trim().max(100).default(''),
      other: z.coerce.number().min(0).default(0),
      otherNote: z.string().trim().max(200).default(''),
    })
    .optional(),
  customerId: z.string().uuid().optional().or(z.literal('')).or(z.null()).transform((v) => v || null),
  // Sales rules (rules.js): rules whose warning was seen, an admin's override with a reason, or the id of
  // an admin approval asked for this exact invoice.
  acknowledge: z.array(z.string().max(40)).max(10).default([]),
  override: z.object({ rules: z.array(z.string().max(40)).max(10), reason: z.string().trim().max(500).default('') }).optional(),
  approvalId: z.string().uuid().optional().or(z.literal('')).or(z.null()).transform((v) => v || null),
  // A line below the minimum price (minPrice.js): the note, an approver on the spot, or Pending approval.
  belowMinimum: belowMinimumField,
  // "Convert to Invoice": the approved quotation this invoice is made from (its prices stand as quoted)
  quotationId: z.string().uuid().optional().or(z.literal('')).or(z.null()).transform((v) => v || null),
  // where the stock comes from (stock.js saleLocation); fixed once the invoice is saved
  locationId: z.string().uuid('Choose a location').optional().or(z.literal('')).or(z.null()).transform((v) => v || null),
  items: z
    .array(
      z.object({
        productId: z.string().uuid('Select a product'),
        quantity: z.coerce.number().int('Whole numbers only').min(1, 'Quantity must be at least 1').max(1e6),
        description: z.string().trim().max(1000).default(''),
        rate: z.coerce.number().min(0).max(1e11),
        discount: z.coerce.number().min(0).max(1e11).default(0),
        taxRate: z.coerce.number().min(0).max(100).default(0),
        // the price was typed on this invoice and should become the saved customer's own price
        remember: z.boolean().default(false),
      }),
    )
    .min(1, 'Add at least one product')
    .max(200),
});

// Payments not yet cleared (pending or deposited) on each invoice, and a payment that bounced in the last 30 days,
// for the badge next to the status. For a query over invoices aliased `i`.
const PAYMENT_BADGE_JOIN = `
  LEFT JOIN LATERAL (
    SELECT coalesce(sum(p.amount) FILTER (WHERE p.status ${WAITING_SQL}), 0) AS pending_amount,
           count(*) FILTER (WHERE p.status ${WAITING_SQL})::int AS pending_count,
           (array_agg(p.payment_method ORDER BY p.created_at) FILTER (WHERE p.status ${WAITING_SQL}))[1] AS pending_method,
           (array_agg(p.reference ORDER BY p.created_at) FILTER (WHERE p.status ${WAITING_SQL}))[1] AS pending_reference,
           (array_agg(p.payment_method ORDER BY p.bounced_at DESC) FILTER (WHERE p.status = 'bounced' AND p.bounced_at >= CURRENT_DATE - 30))[1] AS bounced_method,
           (array_agg(p.reference ORDER BY p.bounced_at DESC) FILTER (WHERE p.status = 'bounced' AND p.bounced_at >= CURRENT_DATE - 30))[1] AS bounced_reference
      FROM customer_payments p WHERE p.invoice_id = i.id
  ) pb ON true`;

const badgeOut = (i) => ({
  pendingAmount: Number(i.pending_amount) || 0,
  pendingCount: i.pending_count || 0,
  pendingMethod: i.pending_method || null,
  pendingReference: i.pending_reference || '',
  bounced: i.bounced_method ? { method: i.bounced_method, reference: i.bounced_reference || '' } : null,
});

// An invoice made by mistake can be cancelled for this long after it was created (never after an edit).
const CANCEL_MINUTES = 5;
const wasCancelled = (inv, done) => `Invoice ${inv.invoice_number} was cancelled, so it can't be ${done}`;
// Saved for an approver (minPrice.js): its stock is held, but until it is approved it is not a sale. It
// takes no payment, is not printed or emailed, and changes only by Approve or Reject (priceApprovals.js).
const HELD = 'pending_approval';
const awaitsApproval = (inv, done) => `Invoice ${inv.invoice_number} is waiting for approval, so it can't be ${done}`;
// Seconds left to cancel an invoice aliased `i`, by the database clock; null once it can't be: paid on,
// a payment recorded against it or that ever paid part of it (whatever became of it), a return, or past
// the window. The cancel route checks the same on the locked row.
const CANCEL_LEFT_SQL = `(CASE WHEN i.status = 'unpaid' AND coalesce(i.paid_amount, 0) = 0
      AND i.created_at + interval '${CANCEL_MINUTES} minutes' > now()
      AND NOT EXISTS (SELECT 1 FROM customer_payments cp WHERE cp.invoice_id = i.id)
      AND NOT EXISTS (SELECT 1 FROM payment_allocations pa WHERE pa.invoice_id = i.id)
      AND NOT EXISTS (SELECT 1 FROM returns rt WHERE rt.invoice_id = i.id)
    THEN ceil(extract(epoch FROM i.created_at + interval '${CANCEL_MINUTES} minutes' - now()))::int END) AS cancel_seconds`;
// Only for someone who may cancel it: Edit on unpaid invoices and, tied to a location, sold there while
// that location is turned on (the cancel refuses them once it is off). One location lookup per request.
// `inv` is listOut / fullOut with its location filled in (atDefault).
async function cancelFor(req) {
  const own = ownLocation(req);
  const ownOn = own ? Boolean((await query(`SELECT status FROM locations WHERE id = $1`, [own])).rows[0]?.status) : true;
  return (inv) => {
    if (inv.cancelSecondsLeft == null) return inv;
    const may = canOnInvoice(req, inv.status, 'edit') && (!own || (ownOn && inv.locationId === own));
    return may ? inv : { ...inv, cancelSecondsLeft: null };
  };
}

const listOut = (i) => ({
  id: i.id,
  invoiceNumber: i.invoice_number,
  customerName: i.customer_name,
  customerEmail: i.customer_email,
  customerId: i.customer_id,
  total: i.total,
  paidAmount: i.paid_amount != null ? Number(i.paid_amount) : 0,
  status: i.status,
  invoiceDate: i.invoice_date,
  createdAt: i.created_at,
  locationId: i.location_id || null,
  cancelSecondsLeft: i.cancel_seconds ?? null,
  ...badgeOut(i),
});
// An invoice saved before locations was sold at the default location (as GET /:id says).
const atDefault = async (list) => {
  if (!list.some((i) => i.locationId === null)) return list;
  const def = await defaultLocationId({ query });
  return list.map((i) => (i.locationId === null ? { ...i, locationId: def } : i));
};

// Every payment taken against an invoice or that paid part of it, with what it put on this invoice.
const paymentOut = (p) => ({
  id: p.id,
  paymentNumber: p.payment_number,
  paymentDate: p.payment_date,
  amount: Number(p.amount),
  appliedHere: Number(p.applied_here) || 0,
  method: p.payment_method,
  reference: p.reference || '',
  bankName: p.bank_name || '',
  chequeDate: p.cheque_date,
  depositedAt: p.deposited_at || null,
  status: p.status,
  clearedAt: p.cleared_at,
  bouncedAt: p.bounced_at,
  bounceReason: p.bounce_reason || '',
  customerId: p.customer_id,
});
async function invoicePayments(db, invoiceId) {
  const { rows } = await db.query(
    `SELECT p.*, (SELECT coalesce(sum(a.amount - a.reversed), 0) FROM payment_allocations a WHERE a.payment_id = p.id AND a.invoice_id = $1) AS applied_here
       FROM customer_payments p
      WHERE p.invoice_id = $1 OR EXISTS (SELECT 1 FROM payment_allocations a WHERE a.payment_id = p.id AND a.invoice_id = $1)
      ORDER BY p.created_at`,
    [invoiceId],
  );
  return rows.map(paymentOut);
}
const pendingList = (payments) => payments.filter((p) => isWaiting(p.status));
// The list's badge fields (PAYMENT_BADGE_JOIN) from one invoice's payments.
function badgeOf(payments) {
  const pend = pendingList(payments);
  // the store's own day, like CURRENT_DATE in the list query (a UTC date is a day behind after midnight in India)
  const back = new Date();
  back.setDate(back.getDate() - 30);
  const since = localDay(back);
  const bounced = payments.filter((p) => p.status === 'bounced' && p.bouncedAt && p.bouncedAt >= since)
    .sort((a, b) => String(b.bouncedAt).localeCompare(String(a.bouncedAt)))[0];
  return {
    pendingAmount: round2(pend.reduce((a, p) => a + p.amount, 0)),
    pendingCount: pend.length,
    pendingMethod: pend[0]?.method || null,
    pendingReference: pend[0]?.reference || '',
    bounced: bounced ? { method: bounced.method, reference: bounced.reference } : null,
  };
}

const fullOut = (i) => ({
  ...listOut(i),
  dueDate: i.due_date,
  customerPhone: i.customer_phone,
  customerAddress: i.customer_address,
  priceLevel: i.price_level,
  items: i.items,
  subtotal: i.subtotal,
  discountTotal: i.discount_total,
  taxTotal: i.tax_total,
  notes: i.notes,
  editedAt: i.edited_at || null,
  cancelledAt: i.cancelled_at || null,
  locationId: i.location_id || null,
});

// What a locked-out cashier may see: enough to recognise the invoice and ask for access.
const lockedOut = (i, request) => ({
  id: i.id,
  invoiceNumber: i.invoice_number,
  customerName: i.customer_name,
  invoiceDate: i.invoice_date,
  createdAt: i.created_at,
  locked: true,
  accessRequest: request || null,
});

const pricesNote = (n) => `${n} price${n === 1 ? '' : 's'} saved as this customer's own`;

// The payments typed on the invoice screen, one entry per method.
function paymentEntries(b) {
  const payEntries = [];
  const notPaid = Boolean(b.payment?.isNotPaid);
  if (b.payment && !notPaid) {
    const {
      cash = 0, cheque = 0, chequeNumber = '', check = 0, checkNumber = '', checkBank = '', checkDate = null, bank = 0, bankReference = '',
      zelle = 0, zelleReference = '', wire = 0, wireReference = '', ach = 0, achReference = '', card = 0, cardReference = '', other = 0, otherNote = '',
    } = b.payment;
    // "check" is the Check box's own key; "cheque" is what older screens sent.
    const chqAmt = check || cheque;
    const chqNum = checkNumber || chequeNumber;
    if (cash > 0) payEntries.push({ method: 'cash', amount: round2(cash), reference: '', notes: 'Cash' });
    if (chqAmt > 0) {
      payEntries.push({
        method: 'check', amount: round2(chqAmt), reference: chqNum, bankName: checkBank, chequeDate: checkDate,
        notes: chqNum ? `Check #${chqNum}` : 'Check',
      });
    }
    // Zelle is instant. Older screens sent "bank" and "zelle" with the same value for one Bank / Zelle
    // box: count it once, as Zelle.
    const zelleAmt = zelle || bank;
    const zelleRef = zelleReference || bankReference;
    if (zelleAmt > 0) payEntries.push({ method: 'zelle', amount: round2(zelleAmt), reference: zelleRef, notes: zelleRef ? `Zelle Ref: ${zelleRef}` : 'Zelle' });
    if (wire > 0) payEntries.push({ method: 'bank_transfer', amount: round2(wire), reference: wireReference, notes: wireReference ? `Wire Ref: ${wireReference}` : 'Wire' });
    if (ach > 0) payEntries.push({ method: 'ach', amount: round2(ach), reference: achReference, notes: achReference ? `ACH Ref: ${achReference}` : 'ACH' });
    if (card > 0) payEntries.push({ method: 'card', amount: round2(card), reference: cardReference, notes: cardReference ? `Card Ref: ${cardReference}` : 'Credit/Debit Card' });
    if (other > 0) payEntries.push({ method: 'other', amount: round2(other), reference: otherNote, notes: otherNote ? `Other: ${otherNote}` : 'Other payment' });
  } else if (!notPaid && b.paidAmount > 0) {
    payEntries.push({ method: 'cash', amount: round2(b.paidAmount), reference: '', notes: 'Cash' });
  }
  return { payEntries, notPaid };
}

// What a new invoice leaves owing after the money taken with it that counts as paid now (not checks /
// wires / ACH that wait for clearing). "Paid in Full" with no amount pays it all as Other.
// `clearanceMethods`: paymentSettings(), loaded before the transaction (see checkInvoiceRules).
function owedAfterPayments(b, total, clearanceMethods) {
  const { payEntries, notPaid } = paymentEntries(b);
  const clears = (m) => !clearanceMethods.includes(normalizeMethod(m));
  let paidNow = payEntries.filter((p) => clears(p.method)).reduce((a, p) => a + p.amount, 0);
  if (!notPaid && !payEntries.length && b.status === 'paid' && clears('other')) paidNow = total;
  return round2(total - paidNow);
}

// Opening, printing or emailing one invoice. Its creator (and anyone an admin approved) holds an open
// window on it (invoiceAccess.js) and may, even without View on its status: a create-only cashier
// prints the invoice they just made. Everyone else needs View on its status (Unpaid / Paid) and, if
// locked out of past invoices, an open window too.
async function canOpenInvoice(req, inv) {
  if (await hasOpenWindow(inv.id, req.user.id)) return true;
  if (!canOnInvoice(req, inv.status, 'view')) return false;
  return (await lockState(req, inv.id)).open;
}
const openFailMessage = (req, inv) => (canOnInvoice(req, inv.status, 'view') ? LOCKED_MESSAGE : noAccessMessage(inv.status));
// Print and the PDF need "Print whole invoice", Raw print its own row.
const NO_WHOLE_PRINT = "Your role can't print the whole invoice";
const NO_RAW_PRINT = "Your role can't use Raw print";
const mayEmail = (req, res, next) => (can(req, 'invoice_email', 'view') ? next() : fail(res, 403, "Your role can't email invoices"));
const viewOrCreate = (req, res, next) =>
  can(req, 'invoices', 'view') || can(req, 'invoices', 'create') ? next() : fail(res, 403, 'You do not have permission to do this');

async function nextNumber(client, peek) {
  const { prefix = 'INV_' } = await getSetting('invoice', client);
  const q = peek
    ? `SELECT CASE WHEN is_called THEN last_value + 1 ELSE last_value END AS n FROM invoice_number_seq`
    : `SELECT nextval('invoice_number_seq') AS n`;
  const { rows } = await (client || { query }).query(q);
  return `${prefix}${String(rows[0].n).padStart(6, '0')}`;
}

r.get('/', requirePerm('invoices', 'view'), h(async (req, res) => {
  const asked = paging(req);
  const { search } = asked;
  // Search-only staff get no invoices until they have typed enough, an invoice number only when it is
  // typed whole, and one page of matches (listSearch.js); a locked invoice reaches them only as a search
  // result, where they ask for access.
  const only = invoiceSearch(req, search, (await getSetting('invoice')).prefix ?? 'INV_');
  if (only?.nothing) return ok(res, { invoices: [], pagination: pagination(0, asked.page, asked.limit) });
  const { limit, page, offset } = searchPage(req, asked);
  // Only the statuses this role may see (Unpaid / Paid rows). ?status= narrows it: unpaid | partial | paid |
  // cancelled | pending_approval, or pending = any invoice with a check / wire waiting to clear. A
  // cancelled invoice was unpaid and one waiting for approval will be, so both are listed for those who
  // see unpaid ones.
  const tab = ['unpaid', 'partial', 'paid', 'pending', 'cancelled', HELD].includes(req.query.status) ? req.query.status : null;
  const seesCancelled = canOnInvoice(req, 'cancelled', 'view');
  let statuses = visibleStatuses(req, tab === 'paid' ? 'paid' : tab === 'unpaid' || tab === 'partial' ? 'unpaid' : null);
  if (tab === 'unpaid' || tab === 'partial') statuses = statuses.filter((s) => s === tab);
  else if (tab === 'cancelled' || tab === HELD) statuses = seesCancelled ? [tab] : [];
  else if (!tab && seesCancelled) statuses.push('cancelled', HELD);
  const pendingOnly = tab === 'pending'
    ? ` AND EXISTS (SELECT 1 FROM customer_payments pp WHERE pp.invoice_id = i.id AND pp.status ${WAITING_SQL})`
    : '';
  const seesAll = seesAllInvoices(req);
  const params = [statuses];
  let where = `WHERE i.status = ANY($1::text[])${pendingOnly}`;
  if (search) {
    // the invoice's number and its Bill To block: name, address, and the phone as typed or as digits
    // (listSearch.js); the email only for those who are shown it
    const matches = [];
    if (only) {
      params.push(only.numbers);
      matches.push(`upper(i.invoice_number) = ANY($${params.length}::text[])`);
    }
    if (!only || only.text) {
      const like = likeEscape(search);
      params.push(like);
      const at = params.length;
      if (!only) matches.push(`i.invoice_number ILIKE $${at}`);
      matches.push(`i.customer_name ILIKE $${at}`, `i.customer_address ILIKE $${at}`, `i.customer_phone ILIKE $${at}`);
      if (seesAll) matches.push(only ? emailMatchSql('i.customer_email', like, at, params) : `i.customer_email ILIKE $${at}`);
      matches.push(phoneMatchSql('i.customer_phone_digits', search, params));
    }
    where += ` AND (${matches.join(' OR ')})`;
  }
  const total = (await query(`SELECT count(*)::int n FROM invoices i ${where}`, params)).rows[0].n;
  const paged = searchPagination(req, total, page, limit);
  if (seesAll) {
    const { rows } = await query(
      `SELECT i.*, pb.*, ${CANCEL_LEFT_SQL} FROM invoices i ${PAYMENT_BADGE_JOIN} ${where} ORDER BY i.created_at DESC LIMIT ${limit} OFFSET ${offset}`,
      params,
    );
    return ok(res, { invoices: (await atDefault(rows.map(listOut))).map(await cancelFor(req)), ...paged });
  }
  // Locked-out cashier: invoices they hold an open window for in full, the rest as number + customer only.
  params.push(req.user.id);
  const { rows } = await query(
    `SELECT i.*, pb.*, ${CANCEL_LEFT_SQL}, a.status AS access_status, (a.status = 'approved' AND a.view_until > now()) AS access_open
       FROM invoices i LEFT JOIN invoice_access a ON a.invoice_id = i.id AND a.user_id = $${params.length}
       ${PAYMENT_BADGE_JOIN}
       ${where} ORDER BY i.created_at DESC LIMIT ${limit} OFFSET ${offset}`,
    params,
  );
  ok(res, {
    invoices: (await atDefault(rows.map((i) =>
      i.access_open ? { ...listOut(i), locked: false } : lockedOut(i, i.access_status === 'approved' ? null : i.access_status),
    ))).map(await cancelFor(req)),
    ...paged,
  });
}));

// Pending "Request access" taps from locked-out cashiers (admin only).
r.get('/access-requests', requireSuperAdmin, h(async (req, res) => {
  ok(res, await pendingRequests());
}));

r.get('/next-number', requirePerm('invoices', 'create'), h(async (req, res) => {
  ok(res, {
    invoiceNumber: await nextNumber(null, true),
  });
}));

// Ask an admin to let this exact invoice through a failed sales rule (rules.js). The server works the
// problems out itself (nothing the screen says is trusted) and keeps them with the request.
const approvalSchema = schema.extend({
  invoiceId: z.string().uuid().optional().or(z.literal('')).or(z.null()).transform((v) => v || null),
  note: z.string().trim().max(500).default(''),
});
r.post('/rule-approvals', h(async (req, res) => {
  const b = validate(approvalSchema, req.body, res);
  if (!b) return;
  if (!(b.invoiceId ? can(req, 'invoices', 'edit') : can(req, 'invoices', 'create'))) return fail(res, 403, 'You do not have permission to do this');
  const [rules, { clearanceMethods }] = await Promise.all([salesRules(), paymentSettings()]);
  const result = await tx(async (client) => {
    let customerId = await resolveCustomer(client, b);
    let newOwed;
    let owedBefore = null;
    let licenceProducts = null; // an edit: only the products it adds need licences checked
    const ids = [...new Set(b.items.map((i) => i.productId))];
    const { rows: products } = await client.query(`SELECT * FROM products WHERE id = ANY($1::uuid[])`, [ids]);
    const byId = new Map(products.map((p) => [p.id, p]));
    if (b.items.some((it) => !byId.has(it.productId))) return { status: 422, message: 'Product not found' };
    const { total } = buildLines(b, byId);
    if (b.invoiceId) {
      const inv = (await client.query(`SELECT * FROM invoices WHERE id = $1`, [b.invoiceId])).rows[0];
      if (!inv) return { status: 404, message: 'Invoice not found' };
      const paid = round2(Number(inv.paid_amount) || 0);
      if (paid > 0 || (await pendingOnInvoice(client, inv.id)) > 0) customerId = inv.customer_id;
      newOwed = round2(total - paid);
      owedBefore = inv.customer_id === customerId ? round2(Number(inv.total) - paid) : 0;
      // as on save: only the products the edit adds, or every line when it moves to another customer
      const had = new Set((inv.items || []).map((it) => it.productId));
      licenceProducts = inv.customer_id === customerId ? new Set(b.items.map((it) => it.productId).filter((id) => !had.has(id))) : null;
    } else {
      newOwed = owedAfterPayments(b, total, clearanceMethods);
    }
    const problems = (await checkInvoiceRules(client, {
      customerId, newOwed, owedBefore, excludeInvoiceId: b.invoiceId, rules,
      items: b.items, invoiceDate: b.invoiceDate, customerName: b.customerName, licenceProducts,
    })).filter((p) => p.mode === 'approval');
    if (!problems.length) return { status: 422, message: 'This invoice needs no admin approval' };
    const { rows } = await client.query(
      `INSERT INTO rule_approvals (customer_id, rules, problems, draft_total, draft_hash, note, requested_by, invoice_id)
       VALUES ($1, $2, $3, $4, $5, $6, $7, $8) RETURNING id, status, requested_at`,
      [customerId, problems.map((p) => p.rule), JSON.stringify(problems), total, draftHash(customerId, b.items, b.invoiceId, newOwed, b.invoiceDate), b.note, req.user.id,
        b.invoiceId],
    );
    return { approval: rows[0] };
  });
  if (!result.approval) return fail(res, result.status, result.message);
  ok(res, { id: result.approval.id, status: result.approval.status }, 'Approval requested. An admin will see it now.', 201);
}));

// A cashier who can make invoices but not view them reads their own new invoice only while its window
// is open (the "Invoice saved" popup prints it from this, like the PDF route).
r.get('/:id', viewOrCreate, h(async (req, res) => {
  if (!isUuid(req.params.id)) return fail(res, 404, 'Invoice not found');
  const { rows } = await query(`SELECT i.*, ${CANCEL_LEFT_SQL} FROM invoices i WHERE i.id=$1`, [req.params.id]);
  if (!rows.length) return fail(res, 404, 'Invoice not found');
  if (!can(req, 'invoices', 'view') && !(await hasOpenWindow(rows[0].id, req.user.id))) {
    return fail(res, 403, 'You do not have permission to do this');
  }
  // No View on this status (Unpaid / Paid): only its own creator's open window lets them in.
  if (!canOnInvoice(req, rows[0].status, 'view') && !(await hasOpenWindow(rows[0].id, req.user.id))) {
    return fail(res, 403, noAccessMessage(rows[0].status));
  }
  const lock = await lockState(req, rows[0].id);
  if (!lock.open) return ok(res, lockedOut(rows[0], lock.request));
  const payments = await invoicePayments({ query }, rows[0].id);
  // for the printed copy: the saved customer's company / tax no. and each line's category / brand
  const extras = await invoicePrintExtras(rows[0]);
  const out = fullOut(rows[0]);
  // an invoice saved before locations sold from the default one (as the edit check reads it)
  out.locationId ||= await defaultLocationId({ query });
  out.items = (out.items || []).map((it, i) => ({ ...it, category: extras.itemInfo[i]?.category || '', brand: extras.itemInfo[i]?.brand || '' }));
  out.quotationNumber = rows[0].quotation_number || null;
  // where a request to sell below the minimum stands: waiting, approved, or rejected (then it is cancelled)
  out.approval = await approvalOf({ query }, { invoiceId: rows[0].id });
  ok(res, {
    ...(await cancelFor(req))(out), customerCompany: extras.customerCompany, customerTaxNumber: extras.customerTaxNumber, soldFrom: extras.soldFrom,
    ...badgeOf(payments), payments, locked: false, access: lock.restricted ? { viewUntil: lock.viewUntil } : null,
  });
}));

r.get('/:id/pdf', viewOrCreate, h(async (req, res) => {
  if (!can(req, 'invoice_print', 'view')) return fail(res, 403, NO_WHOLE_PRINT);
  if (!isUuid(req.params.id)) return fail(res, 404, 'Invoice not found');
  const { rows } = await query(`SELECT * FROM invoices WHERE id=$1`, [req.params.id]);
  if (!rows.length) return fail(res, 404, 'Invoice not found');
  if (!(await canOpenInvoice(req, rows[0]))) return fail(res, 403, openFailMessage(req, rows[0]));
  if (rows[0].status === HELD) return fail(res, 422, awaitsApproval(rows[0], 'printed'));
  const pending = pendingList(await invoicePayments({ query }, rows[0].id));
  const pdf = await renderInvoicePdf(rows[0], { pending });
  await closeAfterPrint(req, rows[0].id); // a PDF download counts as printing it
  res.set({
    'Content-Type': 'application/pdf',
    'Content-Disposition': `inline; filename="${rows[0].invoice_number.replace(/[^\w.-]/g, '_')}.pdf"`,
    'Cache-Control': 'no-store',
  });
  res.send(pdf);
}));

r.post('/', requirePerm('invoices', 'create'), h(async (req, res) => {
  const b = validate(schema, req.body, res);
  if (!b) return;
  // Admin setting: allow selling more than is in stock (stock then goes below zero until received).
  const allowOversell = (await getSetting('inventory')).allowOutOfStockSales === true;
  if (b.quotationId && !can(req, 'quotation_convert', 'view')) return fail(res, 403, 'Your role can\'t convert quotations to invoices');
  const [rules, { clearanceMethods }, quoteRules] = await Promise.all([salesRules(), paymentSettings(), quotationSettings()]);
  const signed = await approverOf(req, b);
  if (signed.refuse) return res.status(signed.refuse.status).json(signed.refuse.body);
  const result = await tx(async (client) => {
    // Converting a quotation: it is locked first (only quotation routes lock quotations, never with a
    // customer), so two saves can't both convert it.
    let quote = null;
    if (b.quotationId) {
      quote = (await client.query(`SELECT * FROM quotations WHERE id = $1 FOR UPDATE`, [b.quotationId])).rows[0];
      const problem = convertProblem(quote, quoteRules);
      if (problem) return { status: quote ? 422 : 404, message: problem };
    }
    // Lock order everywhere: customer, invoice, products (see balance.js), so two saves never deadlock.
    const customerId = await resolveCustomer(client, b);
    if (quote?.customer_id && customerId !== quote.customer_id) {
      return { status: 422, message: `Quotation ${quote.quote_number} is for ${quote.customer_name}: the invoice has to be for the same customer` };
    }
    if (customerId) await client.query(`SELECT id FROM customers WHERE id=$1 FOR UPDATE`, [customerId]);
    const ids = [...new Set(b.items.map((i) => i.productId))];
    // Lock the product rows so two invoices cannot oversell the same stock.
    const { rows: products } = await client.query(`SELECT p.*, m.status AS matrix_status FROM products p LEFT JOIN product_matrices m ON m.id = p.matrix_id
        WHERE p.id = ANY($1::uuid[]) ORDER BY p.id FOR UPDATE OF p`, [ids]);
    const byId = new Map(products.map((p) => [p.id, p]));
    const needed = new Map();
    for (const it of b.items) needed.set(it.productId, (needed.get(it.productId) || 0) + it.quantity);
    // Stock comes out of one location: the stock that counts is what that location holds, not the total.
    const loc = await saleLocation(client, ownLocation(req), b.locationId);
    if (loc.error) return { errors: { locationId: loc.error } };
    await atLocationPrices(client, products, loc.id);
    const here = await stockByProduct(client, ids, loc.id);

    const errors = {};
    b.items.forEach((it, idx) => {
      const p = byId.get(it.productId);
      if (!p || !p.status || p.matrix_status === false) errors[`items.${idx}.productId`] = 'Product not found or inactive';
      else if (!allowOversell && needed.get(p.id) > (here.get(p.id) || 0)) {
        errors[`items.${idx}.quantity`] = `Only ${here.get(p.id) || 0} of "${p.name}" in stock at ${loc.name}`;
      }
    });
    Object.assign(errors, (await applyPriceRules(client, req, b, byId, null, quote)) || {});
    if (Object.keys(errors).length) return { errors };

    const { items, subtotal, discountTotal, taxTotal, total } = buildLines(b, byId);

    // Sales rules: refused invoices change nothing, so this comes before the stock update.
    const newOwed = owedAfterPayments(b, total, clearanceMethods);
    const problems = await checkInvoiceRules(client, { customerId, newOwed, rules, items: b.items, invoiceDate: b.invoiceDate, customerName: b.customerName });
    const verdict = await resolveProblems(client, req, b, problems, { customerId, hash: draftHash(customerId, b.items, null, newOwed, b.invoiceDate) });
    if (verdict.refuse) return { refuse: verdict.refuse };
    // Minimum price. A quotation's prices passed this when it was saved, so they stand; converting one
    // can't wait for an approver, as the quotation would be gone by then.
    const low = await checkMinimumPrice(client, b.items, quote?.items);
    const price = resolveBelowMinimum(req, b, low, { approver: signed.approver, canHold: !quote });
    if (price.refuse) return { refuse: price.refuse };

    const { payEntries, notPaid } = paymentEntries(b);
    const markedPaid = !notPaid && !payEntries.length && b.status === 'paid' && total > 0;
    if (price.pending && (payEntries.length || markedPaid)) {
      return { status: 422, message: 'An invoice waiting for approval takes no payment: save it as Not Paid and take the money once it is approved' };
    }
    // Saved with no amount but "Paid in Full": recorded as one "Marked paid" payment for what is still owed.
    if (markedPaid && !customerId) payEntries.push({ method: 'other', amount: total, reference: '', notes: 'Marked paid' });

    const number = await nextNumber(client, false);
    // expires_at starts the retention window now; it only matters once the invoice is paid,
    // and it is restarted (startRetentionWindow) at the moment an unpaid invoice becomes paid.
    let { rows } = await client.query(
      `INSERT INTO invoices (invoice_number, invoice_date, due_date, customer_name, customer_email, customer_phone, customer_address,
                             price_level, items, subtotal, discount_total, tax_total, total, paid_amount, notes, status, created_by, expires_at, customer_id,
                             location_id)
       VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15,$16,$17, now() + make_interval(hours => $18), $19, $20) RETURNING *`,
      [number, b.invoiceDate, b.dueDate, b.customerName, b.customerEmail, b.customerPhone, b.customerAddress, b.priceLevel,
       JSON.stringify(items), round2(subtotal), round2(discountTotal), round2(taxTotal), total, 0, b.notes, price.pending ? HELD : 'unpaid', req.user.id,
       config.invoiceRetentionHours, customerId, loc.id],
    );
    const invoiceId = rows[0].id;
    for (const pid of [...needed.keys()].sort()) {
      await moveStock(client, {
        productId: pid, locationId: loc.id, delta: -needed.get(pid), reason: 'invoice',
        ref: { type: 'invoice', id: invoiceId, number }, userId: req.user.id, allowNegative: allowOversell,
      });
    }
    // a price that still needs approving is not the customer's own price yet
    const remembered = price.pending ? 0 : await rememberPrices(client, { customerId, items: b.items, byId, priceLevel: b.priceLevel, invoiceNumber: number });
    // The creator can open and print it now; for a locked-out cashier this window closes on the first print.
    await openWindow(client, invoiceId, req.user.id);
    if (price.pending) {
      // Its stock is held for the customer (taken above). The sales record, the customer's credit and what
      // they owe wait for the approver (priceApprovals.js).
      await holdForApproval(client, req, { invoiceId }, {
        number, customerId, customerName: b.customerName, total, locationId: loc.id, problem: low, note: price.pending.note,
      });
      // a credit limit or licence it was let past is logged, and its admin approval used up, now: the
      // approver decides the price only
      await recordPass(client, verdict.pass, { invoiceId, invoiceNumber: number, customerId, customerName: b.customerName, problems });
      return { invoice: rows[0], remembered, pendingAmount: 0 };
    }

    // Keep sales records in sync (settlement below updates this row too)
    await client.query(
      `INSERT INTO customer_sales_records (invoice_id, invoice_number, customer_id, customer_name, invoice_date, total, paid_amount, status, items, location_id)
       VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10)`,
      [invoiceId, number, customerId, b.customerName, b.invoiceDate, total, 0, 'unpaid', JSON.stringify(items), loc.id],
    );

    // Checks / wires taken now wait for clearing (balance.js); everything else pays the invoice now.
    let pendingAmount = 0;
    if (customerId) {
      // Credit from an earlier overpayment pays this invoice first.
      await useCustomerCredit(client, customerId, invoiceId);
      if (markedPaid) {
        const due = round2(total - Number((await client.query(`SELECT paid_amount FROM invoices WHERE id=$1`, [invoiceId])).rows[0].paid_amount));
        if (due > 0) payEntries.push({ method: 'other', amount: due, reference: '', notes: 'Marked paid' });
      }
      // Extra money is carried to older bills / credit only when the cashier picked the saved
      // customer (the payment screen says so). For an auto-matched customer it is change, so cap it.
      if (b.customerId !== customerId) {
        let due = round2(total - Number((await client.query(`SELECT paid_amount FROM invoices WHERE id=$1`, [invoiceId])).rows[0].paid_amount));
        for (const p of payEntries) { p.amount = Math.min(p.amount, Math.max(0, due)); due = round2(due - p.amount); }
      }
      // Each payment goes to this invoice first; any extra clears older bills, then becomes credit.
      for (const p of payEntries.filter((x) => x.amount > 0)) {
        const r = await receiveCustomerPayment(client, {
          customerId, amount: p.amount, method: p.method, date: b.invoiceDate, reference: p.reference,
          notes: `Invoice ${number}: ${p.notes}`, userId: req.user.id, invoiceId, bankName: p.bankName, chequeDate: p.chequeDate,
        });
        if (r.pending) pendingAmount = round2(pendingAmount + p.amount);
      }
    } else {
      // Walk-in: no account to keep extra money on, so it is capped at what the invoice owes (the rest is change).
      const inv = rows[0];
      for (const p of payEntries.filter((x) => x.amount > 0)) {
        const r = await receiveWalkInPayment(client, inv, {
          amount: p.amount, method: p.method, date: b.invoiceDate, reference: p.reference,
          notes: `Invoice ${number}: ${p.notes}`, userId: req.user.id, bankName: p.bankName, chequeDate: p.chequeDate,
        });
        if (r.pending) pendingAmount = round2(pendingAmount + r.recorded);
      }
    }
    if (quote) {
      // The quotation is done: the invoice keeps its number, and it leaves Quotations.
      await client.query(`UPDATE invoices SET quotation_id = $1, quotation_number = $2 WHERE id = $3`, [quote.id, quote.quote_number, invoiceId]);
      await client.query(`DELETE FROM quotations WHERE id = $1`, [quote.id]);
    }
    rows = (await client.query(`SELECT * FROM invoices WHERE id=$1`, [invoiceId])).rows;
    await recordPass(client, verdict.pass, { invoiceId, invoiceNumber: number, customerId, customerName: b.customerName, problems });
    await recordPass(client, price.pass, { invoiceId, invoiceNumber: number, customerId, customerName: b.customerName, problems: [low] });
    await queueBalanceEmail(client, customerId, { type: 'bill', invoiceId });

    return { invoice: rows[0], remembered, pendingAmount };
  });
  if (result.refuse) return res.status(result.refuse.status).json(result.refuse.body);
  if (result.errors) return fail(res, 422, 'Please fix the highlighted items', result.errors);
  if (!result.invoice) return fail(res, result.status, result.message);
  let msg = result.remembered ? `Invoice created. ${pricesNote(result.remembered)}` : 'Invoice created';
  if (result.invoice.status === HELD) msg = `Invoice ${result.invoice.invoice_number} saved as Pending approval. Its stock is held until an approver decides.`;
  if (result.pendingAmount > 0) msg += `. ${result.pendingAmount.toFixed(2)} is pending clearance: the invoice counts it as paid once it clears`;
  if (result.invoice.status !== HELD) msg += await noEmailNote(result.invoice.customer_id);
  ok(res, { ...fullOut(result.invoice), pricesRemembered: result.remembered, pendingAmount: result.pendingAmount }, msg, 201);
}));

r.patch('/:id/status', requirePerm('invoices', 'edit'), h(async (req, res) => {
  if (!isUuid(req.params.id)) return fail(res, 404, 'Invoice not found');
  const status = req.body?.status;
  if (!['paid', 'unpaid', 'partial'].includes(status)) return fail(res, 422, 'Invalid status');

  // ONLY Admin (user_type === 1) can mark an invoice as unpaid
  if (status === 'unpaid' && req.user?.user_type !== 1) {
    return fail(res, 403, 'Only administrators can mark an invoice as unpaid');
  }

  if (status === 'unpaid') {
    // "This money was not received" (wrong click, bounced check): the money counted on the invoice is
    // taken back off it and reversed in the payment history, so the customer owes it again. Goods that
    // came back stay returned: what a credit return took off the invoice is kept.
    const pDate = isIsoDate(req.body?.paymentDate) ? req.body.paymentDate : localDay();
    const result = await tx(async (client) => {
      const inv = await lockInvoice(client, req.params.id); // its customer first, as a bounce does
      if (!inv) return { status: 404, message: 'Invoice not found' };
      if (inv.status === 'cancelled') return { status: 422, message: wasCancelled(inv, 'marked unpaid') };
      if (inv.status === HELD) return { status: 422, message: awaitsApproval(inv, 'marked unpaid') };
      const total = Number(inv.total);
      const paid = round2(Number(inv.paid_amount) || 0);
      const kept = Math.min(paid, (await returnMoney(client, inv.id)).credited);
      const reversed = round2(paid - kept);
      if (!(reversed > 0)) {
        return { status: 422, message: kept > 0 ? `No money has been paid on this invoice: ${kept.toFixed(2)} of it is covered by returns` : 'Nothing has been paid on this invoice' };
      }
      const newStatus = kept >= total && total > 0 ? 'paid' : kept > 0 ? 'partial' : 'unpaid';
      await client.query(`UPDATE invoices SET status=$1, paid_amount=$2 WHERE id=$3`, [newStatus, kept, inv.id]);
      await client.query(`UPDATE customer_sales_records SET status=$1, paid_amount=$2 WHERE invoice_id=$3`, [newStatus, kept, inv.id]);
      // The payments that paid it can't be taken back a second time by a later "Mark Bounced".
      await markAllocationsReversed(client, inv.id, reversed);
      const pSeq = (await client.query(`SELECT nextval('customer_payment_seq') AS n`)).rows[0].n;
      await client.query(
        `INSERT INTO customer_payments (payment_number, customer_id, customer_name, amount, payment_date, payment_method, reference, notes, created_by,
                                        invoice_id, cleared_at)
         VALUES ($1, $2, $3, $4, $5, 'other', '', $6, $7, $8, $5)`,
        [`PAY_${String(pSeq).padStart(6, '0')}`, inv.customer_id, inv.customer_name, -reversed, pDate,
         `Invoice ${inv.invoice_number} marked unpaid: payment reversed`, req.user?.id || null, inv.id],
      );
      await queueBalanceEmail(client, inv.customer_id, { type: 'payment_reversed', amount: reversed });
      return { reversed, kept, newStatus };
    });
    if (result.message) return fail(res, result.status, result.message);
    const keptNote = result.kept > 0 ? ` ${result.kept.toFixed(2)} from returns stays off the invoice.` : '';
    return ok(res, result, `Invoice marked unpaid: ${result.reversed.toFixed(2)} is owed again and reversed in the payment history.${keptNote}`);
  }

  const { rows } = await query(`SELECT * FROM invoices WHERE id=$1`, [req.params.id]);
  if (!rows.length) return fail(res, 404, 'Invoice not found');
  const inv = rows[0];
  if (!canOnInvoice(req, inv.status, 'edit')) return fail(res, 403, noAccessMessage(inv.status, 'take payments on'));
  if (inv.status === 'cancelled') return fail(res, 422, wasCancelled(inv, 'paid'));
  if (inv.status === HELD) return fail(res, 422, awaitsApproval(inv, 'paid'));

  const total = Number(inv.total);
  const currentPaid = Number(inv.paid_amount) || 0;
  const due = round2(total - currentPaid);
  const requested = req.body?.amount != null ? round2(Number(req.body.amount)) : due;
  if (!(requested > 0)) return fail(res, 422, due > 0 ? 'Enter a payment amount greater than 0' : 'This invoice is already paid');
  if (requested > 1e11) return fail(res, 422, 'Amount is too large');
  const method = normalizeMethod(String(req.body?.paymentMethod || 'cash'));
  if (!CUSTOMER_METHODS.includes(method)) return fail(res, 422, 'Choose a payment method');
  const reference = String(req.body?.reference || '').trim().slice(0, 200);
  const note = String(req.body?.notes || '').trim().slice(0, 2000);
  const bankName = String(req.body?.bankName || '').trim().slice(0, 100);
  if (req.body?.paymentDate && !isIsoDate(req.body.paymentDate)) return fail(res, 422, BAD_DATE, { paymentDate: BAD_DATE });
  if (req.body?.chequeDate && !isIsoDate(req.body.chequeDate)) return fail(res, 422, BAD_DATE, { chequeDate: BAD_DATE });
  const pDate = req.body?.paymentDate || localDay();
  const chequeDate = req.body?.chequeDate || null;
  const pNotes = `Invoice ${inv.invoice_number}${reference ? ` (${reference})` : ''}${note ? ` - ${note}` : ''}`;

  if (inv.customer_id) {
    // Saved customer: this invoice first, then older bills, then credit. Nothing is dropped.
    // A check / wire waits as pending and settles when it is marked cleared.
    const result = await tx(async (client) => {
      const paid = await receiveCustomerPayment(client, {
        customerId: inv.customer_id, amount: requested, method, date: pDate, reference, notes: pNotes,
        userId: req.user?.id, invoiceId: inv.id, bankName, chequeDate,
      });
      if (!paid.error) await queueBalanceEmail(client, inv.customer_id, { type: 'payment', paymentId: paid.payment.id, amount: requested });
      return paid;
    });
    if (result.error) return fail(res, result.status || 400, result.error);
    return ok(res, {
      paymentNumber: result.payment.payment_number,
      pending: result.pending,
      clearedInvoices: result.applied.map((a) => ({ invoiceNumber: a.number, applied: a.applied, status: a.status })),
      creditAdded: result.creditAdded,
      creditBalance: result.creditBalance,
    }, result.pending ? `Payment ${result.payment.payment_number} recorded as pending: the invoice counts as paid once it clears` : 'Payment recorded');
  }

  // No saved customer: there is nowhere to carry extra money, so cap at what this invoice owes
  // (less any check / wire already pending on it).
  const result = await tx(async (client) => {
    const locked = (await client.query(`SELECT * FROM invoices WHERE id=$1 FOR UPDATE`, [inv.id])).rows[0];
    if (!locked) return { status: 404, error: 'Invoice not found' };
    if (locked.status === 'cancelled') return { status: 422, error: wasCancelled(locked, 'paid') };
    if (locked.status === HELD) return { status: 422, error: awaitsApproval(locked, 'paid') };
    const r = await receiveWalkInPayment(client, locked, {
      amount: requested, method, date: pDate, reference, notes: pNotes, userId: req.user?.id, bankName, chequeDate,
    });
    if (!r.recorded) {
      const pend = await pendingOnInvoice(client, inv.id);
      return {
        status: 422,
        error: round2(Number(locked.total) - Number(locked.paid_amount)) <= 0
          ? 'This invoice is already paid'
          : `Nothing more can be taken on this walk-in invoice: ${pend.toFixed(2)} is already pending clearance on it`,
      };
    }
    return r;
  });
  if (result.error) return fail(res, result.status, result.error);
  ok(res, { paymentNumber: result.payment.payment_number, pending: result.pending, recorded: result.recorded, capped: result.capped },
    result.pending ? `Payment ${result.payment.payment_number} recorded as pending: the invoice counts as paid once it clears` : 'Invoice status updated');
}));

// --- Editing a saved invoice -------------------------------------------------------------------
// Items, prices, dates, notes and price level can change; the invoice number and payments stay.
// Stock follows the change (old quantities go back, new ones come off). Money already paid stays
// paid: if the new total is lower, a saved customer gets the extra as credit (used on their other
// bills first); for a walk-in the edit is refused, since there is nowhere to keep it.

async function returnsFor(db, invoiceId) {
  return (await db.query(`SELECT return_number FROM returns WHERE invoice_id = $1 ORDER BY created_at`, [invoiceId])).rows.map((x) => x.return_number);
}

// What the edit screen needs: the invoice plus the current product rows of its lines.
r.get('/:id/edit', requirePerm('invoices', 'edit'), h(async (req, res) => {
  if (!isUuid(req.params.id)) return fail(res, 404, 'Invoice not found');
  const { rows } = await query(`SELECT * FROM invoices WHERE id=$1`, [req.params.id]);
  if (!rows.length) return fail(res, 404, 'Invoice not found');
  const inv = rows[0];
  if (!canOnInvoice(req, inv.status, 'edit')) return fail(res, 403, noAccessMessage(inv.status, 'edit'));
  if (!(await lockState(req, inv.id)).open) return fail(res, 403, LOCKED_MESSAGE);
  const elsewhere = await madeElsewhere({ query }, req, inv);
  if (elsewhere) return fail(res, 403, elsewhere);
  if (inv.status === 'cancelled') return fail(res, 422, wasCancelled(inv, 'edited'));
  if (inv.status === HELD) return fail(res, 422, awaitsApproval(inv, 'edited'));
  const returned = await returnsFor({ query }, inv.id);
  if (returned.length) return fail(res, 422, `Invoice ${inv.invoice_number} has returns (${returned.join(', ')}), so it can't be edited`);
  const ids = [...new Set((inv.items || []).map((it) => it.productId).filter(Boolean))];
  const products = await editProducts(req, ids);
  ok(res, { ...fullOut(inv), products });
}));

// Staff tied to a location change stock there only, so an invoice sold elsewhere is not theirs to edit.
async function madeElsewhere(client, req, inv) {
  const own = ownLocation(req);
  const at = inv.location_id || (await defaultLocationId(client));
  if (!own || at === own) return null;
  const name = (await client.query(`SELECT name FROM locations WHERE id = $1`, [at])).rows[0]?.name || 'another location';
  return `This invoice was made at ${name}; only staff there or an admin can change it`;
}

r.put('/:id', requirePerm('invoices', 'edit'), h(async (req, res) => {
  if (!isUuid(req.params.id)) return fail(res, 404, 'Invoice not found');
  const b = validate(schema, req.body, res);
  if (!b) return;
  const allowOversell = (await getSetting('inventory')).allowOutOfStockSales === true;
  const rules = await salesRules();
  const signed = await approverOf(req, b);
  if (signed.refuse) return res.status(signed.refuse.status).json(signed.refuse.body);

  const result = await tx(async (client) => {
    const inv = await lockInvoice(client, req.params.id); // its customer first, then the invoice, then products
    if (!inv) return { status: 404, message: 'Invoice not found' };
    if (!canOnInvoice(req, inv.status, 'edit')) return { status: 403, message: noAccessMessage(inv.status, 'edit') };
    if (!(await lockState(req, inv.id)).open) return { status: 403, message: LOCKED_MESSAGE };
    const elsewhere = await madeElsewhere(client, req, inv);
    if (elsewhere) return { status: 403, message: elsewhere };
    if (inv.status === 'cancelled') return { status: 422, message: wasCancelled(inv, 'edited') };
    if (inv.status === HELD) return { status: 422, message: awaitsApproval(inv, 'edited') };
    const returned = await returnsFor(client, inv.id);
    if (returned.length) return { status: 422, message: `Invoice ${inv.invoice_number} has returns (${returned.join(', ')}), so it can't be edited` };

    // The saved customer can change only while nothing has been paid or is pending (payments belong to that customer).
    let paid = round2(Number(inv.paid_amount) || 0);
    const pend = await pendingOnInvoice(client, inv.id);
    const customerId = paid > 0 || pend > 0 ? inv.customer_id : await resolveCustomer(client, b);
    if (customerId && customerId !== inv.customer_id) await client.query(`SELECT id FROM customers WHERE id=$1 FOR UPDATE`, [customerId]);

    const oldQty = new Map();
    for (const it of inv.items || []) if (it.productId) oldQty.set(it.productId, (oldQty.get(it.productId) || 0) + Number(it.quantity || 0));
    const newQty = new Map();
    for (const it of b.items) newQty.set(it.productId, (newQty.get(it.productId) || 0) + it.quantity);
    const ids = [...new Set([...oldQty.keys(), ...newQty.keys()])];
    const { rows: products } = await client.query(
      `SELECT p.*, m.status AS matrix_status FROM products p LEFT JOIN product_matrices m ON m.id = p.matrix_id
        WHERE p.id = ANY($1::uuid[]) ORDER BY p.id FOR UPDATE OF p`,
      [ids],
    );
    const byId = new Map(products.map((p) => [p.id, p]));
    // an invoice keeps the location it was saved with
    const locationId = inv.location_id || (await defaultLocationId(client));
    // A turned-off location sells nothing and takes nothing back: a changed quantity is refused as a new
    // invoice is there. An edit that moves no stock (a price, the customer, notes) still saves.
    // A location that is on but no longer sells takes back what an edit frees, and sells no more: more of
    // a product, or a product added, is refused as a new invoice is there.
    if (ids.some((id) => (newQty.get(id) || 0) !== (oldQty.get(id) || 0))) {
      const loc = (await client.query(`SELECT name, status, can_sell FROM locations WHERE id = $1`, [locationId])).rows[0];
      if (!loc?.status) return { status: 422, message: 'Please fix the highlighted items', errors: { locationId: 'Choose a location that is turned on' } };
      if (!loc.can_sell && ids.some((id) => (newQty.get(id) || 0) > (oldQty.get(id) || 0))) {
        return { status: 422, message: 'Please fix the highlighted items', errors: { locationId: doesNotSell(loc.name) } };
      }
    }
    await atLocationPrices(client, products, locationId);
    const here = await stockByProduct(client, ids, locationId);

    const errors = {};
    b.items.forEach((it, idx) => {
      const p = byId.get(it.productId);
      const had = oldQty.get(it.productId) || 0;
      // A product already on the invoice may stay even if it has been turned off since.
      if (!p || (!had && (!p.status || p.matrix_status === false))) {
        errors[`items.${idx}.productId`] = 'Product not found or inactive';
        return;
      }
      const want = newQty.get(p.id);
      const available = (here.get(p.id) || 0) + had; // this invoice's own quantity comes back first
      if (!allowOversell && want > had && want > available) errors[`items.${idx}.quantity`] = `Only ${available} of "${p.name}" available`;
    });
    Object.assign(errors, (await applyPriceRules(client, req, b, byId, inv)) || {});
    if (Object.keys(errors).length) return { status: 422, message: 'Please fix the highlighted items', errors };

    const { items, subtotal, discountTotal, taxTotal, total } = buildLines(b, byId);

    // Sales rules, before anything is written. What it owes now vs before (a pending check is not paid).
    // licences: only the products this edit adds (or all of them when it moves to another customer)
    const licenceProducts = customerId === inv.customer_id ? new Set([...newQty.keys()].filter((id) => !oldQty.has(id))) : null;
    const problems = await checkInvoiceRules(client, {
      customerId, newOwed: round2(total - paid), owedBefore: inv.customer_id === customerId ? round2(Number(inv.total) - paid) : 0, excludeInvoiceId: inv.id, rules,
      items: b.items, invoiceDate: b.invoiceDate, customerName: b.customerName, licenceProducts,
    });
    const verdict = await resolveProblems(client, req, b, problems, {
      customerId, hash: draftHash(customerId, b.items, inv.id, round2(total - paid), b.invoiceDate),
    });
    if (verdict.refuse) return { refuse: verdict.refuse };
    // Minimum price: a product keeps a price it already had on this invoice. An edit can't wait for an
    // approver: the invoice is already a sale, with its payments.
    const low = await checkMinimumPrice(client, b.items, inv.items);
    const price = resolveBelowMinimum(req, b, low, { approver: signed.approver, canHold: false });
    if (price.refuse) return { refuse: price.refuse };

    if (!customerId && pend > 0 && round2(paid + pend) > total) {
      return {
        status: 422,
        message: `${round2(paid + pend).toFixed(2)} is paid or pending clearance on this walk-in invoice, so the new total can't be lower than that`,
      };
    }
    let creditAdded = 0;
    if (paid > total) {
      if (!customerId) {
        return {
          status: 422,
          message: `${round2(paid).toFixed(2)} has already been paid on this invoice, so the new total can't be lower than that for a walk-in customer`,
        };
      }
      creditAdded = round2(paid - total);
      paid = total;
      // The payments that paid that part now hold it as credit (traced when it is spent).
      await allocationsToCredit(client, inv.id, creditAdded);
    }
    const status = paid >= total && total > 0 ? 'paid' : paid > 0 ? 'partial' : 'unpaid';

    for (const id of [...ids].sort()) {
      const sold = (newQty.get(id) || 0) - (oldQty.get(id) || 0);
      if (!sold || !byId.has(id)) continue;
      await moveStock(client, {
        productId: id, locationId, delta: -sold, reason: 'invoice_edit',
        ref: { type: 'invoice', id: inv.id, number: inv.invoice_number }, userId: req.user.id, allowNegative: allowOversell,
      });
    }

    await client.query(
      `UPDATE invoices SET invoice_date=$1, due_date=$2, customer_name=$3, customer_email=$4, customer_phone=$5, customer_address=$6,
              price_level=$7, items=$8, subtotal=$9, discount_total=$10, tax_total=$11, total=$12, paid_amount=$13, status=$14,
              notes=$15, customer_id=$16, edited_at=now(), edited_by=$17
        WHERE id=$18`,
      [b.invoiceDate, b.dueDate, b.customerName, b.customerEmail, b.customerPhone, b.customerAddress, b.priceLevel, JSON.stringify(items),
        subtotal, discountTotal, taxTotal, total, paid, status, b.notes, customerId, req.user.id, inv.id],
    );
    await client.query(
      `UPDATE customer_sales_records SET customer_id=$1, customer_name=$2, invoice_date=$3, total=$4, paid_amount=$5, status=$6, items=$7
        WHERE invoice_id=$8`,
      [customerId, b.customerName, b.invoiceDate, total, paid, status, JSON.stringify(items), inv.id],
    );
    if (status === 'paid' && inv.status !== 'paid') await startRetentionWindow(client, inv.id);
    const remembered = await rememberPrices(client, { customerId, items: b.items, byId, priceLevel: b.priceLevel, invoiceNumber: inv.invoice_number });

    if (customerId) {
      if (creditAdded > 0) await client.query(`UPDATE customers SET credit_balance = credit_balance + $1 WHERE id = $2`, [creditAdded, customerId]);
      // Their credit (including any just added) pays this invoice first, then their oldest open bills.
      await useCustomerCredit(client, customerId, inv.id);
    }
    const saved = (await client.query(`SELECT * FROM invoices WHERE id=$1`, [inv.id])).rows[0];
    await recordPass(client, verdict.pass, { invoiceId: inv.id, invoiceNumber: inv.invoice_number, customerId, customerName: b.customerName, problems });
    await recordPass(client, price.pass, { invoiceId: inv.id, invoiceNumber: inv.invoice_number, customerId, customerName: b.customerName, problems: [low] });
    if (customerId === inv.customer_id) {
      await queueBalanceEmail(client, customerId, { type: 'bill_changed', invoiceId: inv.id, previousTotal: inv.total });
    } else {
      // moved to another customer: gone for the one, a new bill for the other
      await queueBalanceEmail(client, inv.customer_id, { type: 'bill_cancelled', invoiceId: inv.id, amount: inv.total });
      await queueBalanceEmail(client, customerId, { type: 'bill', invoiceId: inv.id });
    }
    return { invoice: saved, creditAdded, remembered };
  });

  if (result.refuse) return res.status(result.refuse.status).json(result.refuse.body);
  if (!result.invoice) return fail(res, result.status, result.message, result.errors);
  let msg = result.creditAdded > 0
    ? `Invoice updated. ${result.creditAdded.toFixed(2)} paid above the new total went to the customer's credit`
    : 'Invoice updated';
  if (result.remembered) msg += `. ${pricesNote(result.remembered)}`;
  ok(res, { ...fullOut(result.invoice), creditAdded: result.creditAdded, pricesRemembered: result.remembered }, msg);
}));

// What the Email button sends for this invoice: its PDF, or with Settings → Email on Balance only what
// the customer owes (a walk-in has no balance, so its PDF goes).
r.get('/:id/email', requirePerm('invoices', 'view'), mayEmail, h(async (req, res) => {
  if (!isUuid(req.params.id)) return fail(res, 404, 'Invoice not found');
  const inv = (await query(`SELECT * FROM invoices WHERE id=$1`, [req.params.id])).rows[0];
  if (!inv) return fail(res, 404, 'Invoice not found');
  if (!(await canOpenInvoice(req, inv))) return fail(res, 403, openFailMessage(req, inv));
  ok(res, { sends: (await balanceOnlyEmail(inv.customer_id, { invoice: inv })) ? 'balance' : 'document' });
}));

// Send the invoice to the customer (or another address).
r.post('/:id/email', requirePerm('invoices', 'view'), mayEmail, h(async (req, res) => {
  if (!isUuid(req.params.id)) return fail(res, 404, 'Invoice not found');
  const to = z.string().trim().email().max(200).safeParse(req.body?.to);
  if (!to.success) return fail(res, 422, 'Enter a valid email address', { to: 'Enter a valid email address' });
  const { rows } = await query(`SELECT * FROM invoices WHERE id=$1`, [req.params.id]);
  if (!rows.length) return fail(res, 404, 'Invoice not found');
  if (!(await canOpenInvoice(req, rows[0]))) return fail(res, 403, openFailMessage(req, rows[0]));
  if (rows[0].status === 'cancelled') return fail(res, 422, wasCancelled(rows[0], 'emailed'));
  if (rows[0].status === HELD) return fail(res, 422, awaitsApproval(rows[0], 'emailed'));
  const balance = await balanceOnlyEmail(rows[0].customer_id, { invoice: rows[0] });
  try {
    if (balance) await sendMail({ to: to.data, ...balance });
    else await invoiceEmail(rows[0], to.data, { archive: false, pending: pendingList(await invoicePayments({ query }, rows[0].id)) });
  } catch (e) {
    return fail(res, 502, `Could not send email: ${e.message}`);
  }
  await closeAfterPrint(req, rows[0].id); // emailing it counts as printing it
  ok(res, { sends: balance ? 'balance' : 'document' }, balance ? `Balance emailed to ${to.data}` : `Invoice emailed to ${to.data}`);
}));

// Print and Raw print ({ raw: true }) call this before opening the print dialog: the role must allow that
// print, and a locked-out cashier's window closes.
r.post('/:id/printed', viewOrCreate, h(async (req, res) => {
  const raw = req.body?.raw === true;
  if (!can(req, raw ? 'invoice_print_raw' : 'invoice_print', 'view')) return fail(res, 403, raw ? NO_RAW_PRINT : NO_WHOLE_PRINT);
  if (!isUuid(req.params.id)) return fail(res, 404, 'Invoice not found');
  const inv = (await query(`SELECT id, status, invoice_number FROM invoices WHERE id=$1`, [req.params.id])).rows[0];
  if (!inv) return fail(res, 404, 'Invoice not found');
  if (!(await canOpenInvoice(req, inv))) return fail(res, 403, openFailMessage(req, inv));
  if (inv.status === HELD) return fail(res, 422, awaitsApproval(inv, 'printed'));
  await closeAfterPrint(req, req.params.id);
  ok(res, null, 'Printed');
}));

// A locked-out cashier asks to open an invoice again.
r.post('/:id/access-request', requirePerm('invoices', 'view'), h(async (req, res) => {
  if (!isUuid(req.params.id)) return fail(res, 404, 'Invoice not found');
  const exists = (await query(`SELECT 1 FROM invoices WHERE id=$1`, [req.params.id])).rowCount;
  if (!exists) return fail(res, 404, 'Invoice not found');
  const lock = await lockState(req, req.params.id);
  if (lock.open) return ok(res, null, 'You can already open this invoice');
  await requestAccess(req.params.id, req.user.id);
  ok(res, null, 'Access requested. An admin needs to approve it.');
}));

// Admin approves (opens a window) or declines a cashier's request.
r.post('/:id/access/:userId', requireSuperAdmin, h(async (req, res) => {
  if (!isUuid(req.params.id) || !isUuid(req.params.userId)) return fail(res, 404, 'Request not found');
  const approve = req.body?.approve === true;
  const done = await decideRequest(req.params.id, req.params.userId, approve, req.user.id);
  if (!done) return fail(res, 404, 'This request was already handled or no longer exists');
  ok(res, null, approve ? 'Access approved' : 'Request declined');
}));

// Cancel an invoice made by mistake: within CANCEL_MINUTES of creating it, while nothing has been paid,
// recorded as a payment or returned on it. Every line goes back into stock where it was sold, the invoice
// stays listed as Cancelled, and it stops being a sale: no sales record, nothing owed, no credit used.
// Whoever may edit the invoice may cancel it.
r.post('/:id/cancel', requirePerm('invoices', 'edit'), h(async (req, res) => {
  if (!isUuid(req.params.id)) return fail(res, 404, 'Invoice not found');
  const result = await tx(async (client) => {
    // its customer, the invoice, then products by id (moveStock): the order every stock change locks in.
    // A second cancel waits here and finds it cancelled, so the stock goes back once.
    const inv = await lockInvoice(client, req.params.id);
    if (!inv) return { status: 404, message: 'Invoice not found' };
    if (inv.status === 'cancelled') return { status: 409, message: `Invoice ${inv.invoice_number} is already cancelled` };
    if (!canOnInvoice(req, inv.status, 'edit')) return { status: 403, message: noAccessMessage(inv.status, 'cancel') };
    if (inv.status === HELD) return { status: 422, message: `${awaitsApproval(inv, 'cancelled')}: an approver rejects it` };
    if (!(await lockState(req, inv.id)).open) return { status: 403, message: LOCKED_MESSAGE };
    const elsewhere = await madeElsewhere(client, req, inv);
    if (elsewhere) return { status: 403, message: elsewhere };
    if (inv.status === 'paid') return { status: 422, message: "A paid invoice can't be cancelled: record a return instead." };
    const returned = await returnsFor(client, inv.id);
    if (returned.length) return { status: 422, message: `Invoice ${inv.invoice_number} has returns (${returned.join(', ')}), so it can't be cancelled` };
    const pays = (await client.query(
      `SELECT count(*)::int AS n, count(*) FILTER (WHERE status ${WAITING_SQL})::int AS pending,
              EXISTS (SELECT 1 FROM payment_allocations WHERE invoice_id = $1) AS allocated
         FROM customer_payments WHERE invoice_id = $1`,
      [inv.id],
    )).rows[0];
    if (pays.pending) return { status: 422, message: `A payment on ${inv.invoice_number} is still pending clearance, so the invoice can't be cancelled` };
    // allocated: a payment on account, or credit a payment left, paid part of it, even if it bounced since
    if (pays.n || pays.allocated) return { status: 422, message: `A payment has been recorded on ${inv.invoice_number}, so it can't be cancelled: record a return instead.` };
    const paid = round2(Number(inv.paid_amount) || 0);
    if (paid > 0) {
      return { status: 422, message: `${paid.toFixed(2)} of ${inv.invoice_number} was paid from the customer's account, so it can't be cancelled: record a return instead.` };
    }
    const { rows: [{ open }] } = await client.query(
      `SELECT now() < created_at + make_interval(mins => $2) AS open FROM invoices WHERE id = $1`, [inv.id, CANCEL_MINUTES],
    );
    if (!open) return { status: 422, message: `This invoice is more than ${CANCEL_MINUTES} minutes old: record a return instead.` };

    const back = new Map();
    for (const it of inv.items || []) {
      if (it.productId && Number(it.quantity) > 0) back.set(it.productId, (back.get(it.productId) || 0) + Number(it.quantity));
    }
    // back where it was sold, or (that location turned off since) the default receive location, as a return
    const own = ownLocation(req);
    const loc = await receiveLocation(client, own || null, inv.location_id || null, {
      offMessage: own ? 'Your location is turned off: ask office staff' : null,
    });
    if (loc.error) return { status: 422, message: loc.error };
    const ref = { type: 'invoice', id: inv.id, number: inv.invoice_number };
    for (const productId of [...back.keys()].sort()) {
      await moveStock(client, { productId, locationId: loc.id, delta: back.get(productId), reason: 'invoice_cancel', ref, userId: req.user.id });
    }
    // expires_at: the archive job removes a cancelled invoice after the same window as a paid one
    await client.query(
      `UPDATE invoices SET status = 'cancelled', cancelled_at = now(), cancelled_by = $2, expires_at = now() + make_interval(hours => $3) WHERE id = $1`,
      [inv.id, req.user.id, config.invoiceRetentionHours],
    );
    await client.query(`DELETE FROM customer_sales_records WHERE invoice_id = $1`, [inv.id]);
    await queueBalanceEmail(client, inv.customer_id, { type: 'bill_cancelled', invoiceId: inv.id, amount: inv.total });
    return { number: inv.invoice_number };
  });
  if (result.status) return fail(res, result.status, result.message);
  ok(res, { id: req.params.id, status: 'cancelled' }, `Invoice ${result.number} cancelled. Its stock is back.`);
}));

// Delete invoice from active invoices table. Only a paid invoice is deleted, and like the archive it
// moves no stock: the goods were sold. An unpaid one is cancelled within 5 minutes, else returned.
// Sale record is permanently retained in customer_sales_records so total sale value is never lost.
const DELETE_PAID_ONLY = 'Only a paid invoice can be deleted. Cancel it within 5 minutes of creating it, or record a return.';
r.delete('/:id', requirePerm('invoices', 'delete'), h(async (req, res) => {
  if (!isUuid(req.params.id)) return fail(res, 404, 'Invoice not found');
  const result = await tx(async (client) => {
    // its customer, then the invoice; the checks read the locked row, as an edit does
    const locked = await lockInvoice(client, req.params.id);
    if (!locked) return { status: 404, message: 'Invoice not found' };
    if (!canOnInvoice(req, locked.status, 'delete')) return { status: 403, message: noAccessMessage(locked.status, 'delete') };
    if (!(await lockState(req, locked.id)).open) return { status: 403, message: LOCKED_MESSAGE };
    const elsewhere = await madeElsewhere(client, req, locked);
    if (elsewhere) return { status: 403, message: elsewhere };
    if (locked.status === 'cancelled') return { status: 422, message: wasCancelled(locked, 'deleted') };
    if (locked.status === HELD) return { status: 422, message: awaitsApproval(locked, 'deleted') };
    const pend = await pendingOnInvoice(client, locked.id);
    if (pend > 0) {
      return { status: 409, message: `${pend.toFixed(2)} is still pending clearance on ${locked.invoice_number}. Mark the payment cleared, bounced or cancelled first.` };
    }
    if (locked.status !== 'paid') return { status: 422, message: DELETE_PAID_ONLY };
    // Mark sales ledger record as deleted invoice, keeping the sale value permanently recorded
    await client.query(
      `UPDATE customer_sales_records SET invoice_deleted = true WHERE invoice_id = $1 OR (invoice_id IS NULL AND invoice_number = $2)`,
      [locked.id, locked.invoice_number],
    );
    await client.query(`DELETE FROM invoices WHERE id=$1`, [locked.id]);
    return {};
  });
  if (result.status) return fail(res, result.status, result.message);
  ok(res, null, 'Invoice deleted. Sale value is recorded and preserved in Sales Reports.');
}));

export default r;
