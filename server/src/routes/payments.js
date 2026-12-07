import { Router } from 'express';
import { z } from 'zod';
import { query, tx } from '../db.js';
import { requirePerm, can } from '../auth.js';
import { h, ok, fail, validate, paging, pagination, likeEscape, isIsoDate, isoDate, isUuid, BAD_DATE } from '../http.js';
import { clearPayment, reversePayment, CUSTOMER_METHODS, PAYMENT_STATUSES, round2, localDay } from '../balance.js';
import { queueBalanceEmail } from '../balanceEmail.js';

// Payment History: every payment received from customers (customer_payments), newest first, with its
// clearance status (pending / cleared / bounced / cancelled). View with "Payment History".
// Pending Payments: cheques / wires waiting for the bank, with Mark Cleared / Mark Bounced
// ("Payment clearance" view / edit). Taking back a payment that already cleared is admin only.
const r = Router();

const today = () => localDay();

const out = (p) => ({
  id: p.id,
  paymentNumber: p.payment_number,
  paymentDate: p.payment_date,
  customerId: p.customer_id,
  customerName: p.customer_name,
  amount: Number(p.amount),
  method: p.payment_method,
  reference: p.reference || '',
  bankName: p.bank_name || '',
  chequeDate: p.cheque_date,
  depositedAt: p.deposited_at || null,
  notes: p.notes || '',
  status: p.status,
  clearedAt: p.cleared_at,
  bouncedAt: p.bounced_at,
  bounceReason: p.bounce_reason || '',
  invoiceId: p.invoice_id,
  invoiceNumber: p.invoice_number || null, // null when the invoice is archived / deleted
  daysPending: p.status === 'pending' ? Math.max(0, Number(p.days_pending) || 0) : null,
  recordedBy: [p.first_name, p.last_name].filter(Boolean).join(' ') || p.username || p.email || '',
  createdAt: p.created_at,
});

const SELECT = `SELECT p.*, i.invoice_number, (CURRENT_DATE - p.payment_date) AS days_pending, u.first_name, u.last_name, u.username, u.email
  FROM customer_payments p
  LEFT JOIN invoices i ON i.id = p.invoice_id
  LEFT JOIN users u ON u.id = p.created_by`;

// Filters shared by both lists. Returns { conds, params } or { error }.
function filters(req) {
  const { search } = paging(req);
  const { from, until } = req.query;
  for (const v of [from, until]) if (v && !isIsoDate(v)) return { error: BAD_DATE };
  const conds = [];
  const params = [];
  if (search) {
    params.push(likeEscape(search));
    const n = params.length;
    conds.push(`(p.payment_number ILIKE $${n} OR p.customer_name ILIKE $${n} OR p.reference ILIKE $${n} OR p.notes ILIKE $${n} OR p.bank_name ILIKE $${n} OR i.invoice_number ILIKE $${n})`);
  }
  if (from) { params.push(from); conds.push(`p.payment_date >= $${params.length}`); }
  if (until) { params.push(until); conds.push(`p.payment_date <= $${params.length}`); }
  if (CUSTOMER_METHODS.includes(req.query.method)) {
    // older rows may say cheque / bank
    const names = { check: ['check', 'cheque'], bank_transfer: ['bank_transfer', 'bank'] }[req.query.method] || [req.query.method];
    params.push(names);
    conds.push(`p.payment_method = ANY($${params.length}::text[])`);
  }
  if (req.query.customerId) {
    if (!isUuid(req.query.customerId)) return { error: 'Unknown customer' };
    params.push(req.query.customerId);
    conds.push(`p.customer_id = $${params.length}`);
  }
  return { conds, params };
}

r.get('/', requirePerm('payment_history', 'view'), h(async (req, res) => {
  const { limit, page, offset } = paging(req);
  const f = filters(req);
  if (f.error) return fail(res, 422, f.error);
  const { conds, params } = f;
  // Totals per status for the filters above (before the status filter, so the split always shows).
  const baseWhere = conds.length ? `WHERE ${conds.join(' AND ')}` : '';
  const split = (await query(
    `SELECT p.status, count(*)::int n, coalesce(sum(p.amount), 0) AS amount FROM customer_payments p LEFT JOIN invoices i ON i.id = p.invoice_id ${baseWhere} GROUP BY p.status`,
    params,
  )).rows;
  if (PAYMENT_STATUSES.includes(req.query.status)) {
    params.push(req.query.status);
    conds.push(`p.status = $${params.length}`);
  }
  const where = conds.length ? `WHERE ${conds.join(' AND ')}` : '';
  const totals = (await query(
    `SELECT count(*)::int n, coalesce(sum(p.amount), 0) AS amount FROM customer_payments p LEFT JOIN invoices i ON i.id = p.invoice_id ${where}`,
    params,
  )).rows[0];
  const { rows } = await query(`${SELECT} ${where} ORDER BY p.payment_date DESC, p.created_at DESC LIMIT ${limit} OFFSET ${offset}`, params);
  const byStatus = Object.fromEntries(PAYMENT_STATUSES.map((s) => {
    const x = split.find((t) => t.status === s);
    return [s, { count: x?.n || 0, amount: round2(x?.amount || 0) }];
  }));
  // With no status picked, the total is the money that counts or may count: bounced / cancelled stay out.
  const statusPicked = PAYMENT_STATUSES.includes(req.query.status);
  ok(res, {
    payments: rows.map(out),
    pagination: pagination(totals.n, page, limit),
    totalAmount: statusPicked ? round2(totals.amount) : round2(byStatus.cleared.amount + byStatus.pending.amount),
    totalCovers: statusPicked ? req.query.status : 'cleared_pending',
    byStatus,
    canOpenCustomers: can(req, 'customers', 'view'),
  });
}));

// Cheques / wires waiting for the bank, oldest first. ?olderThan=N = pending at least N days.
r.get('/pending', requirePerm('payment_clearance', 'view'), h(async (req, res) => {
  const { limit, page, offset } = paging(req);
  const f = filters(req);
  if (f.error) return fail(res, 422, f.error);
  const { conds, params } = f;
  conds.push(`p.status = 'pending'`);
  const older = parseInt(req.query.olderThan, 10);
  if (Number.isFinite(older) && older > 0) {
    params.push(Math.min(older, 3650));
    conds.push(`p.payment_date <= CURRENT_DATE - $${params.length}::int`);
  }
  const where = `WHERE ${conds.join(' AND ')}`;
  const totals = (await query(
    `SELECT count(*)::int n, coalesce(sum(p.amount), 0) AS amount FROM customer_payments p LEFT JOIN invoices i ON i.id = p.invoice_id ${where}`,
    params,
  )).rows[0];
  const { rows } = await query(`${SELECT} ${where} ORDER BY p.payment_date ASC, p.created_at ASC LIMIT ${limit} OFFSET ${offset}`, params);
  ok(res, {
    payments: rows.map(out),
    pagination: pagination(totals.n, page, limit),
    totalAmount: round2(totals.amount),
    canOpenCustomers: can(req, 'customers', 'view'),
  });
}));

// One payment with what it paid and its status history.
r.get('/:id', h(async (req, res) => {
  if (!can(req, 'payment_history', 'view') && !can(req, 'payment_clearance', 'view')) return fail(res, 403, 'You do not have permission to do this');
  if (!isUuid(req.params.id)) return fail(res, 404, 'Payment not found');
  const { rows } = await query(`${SELECT} WHERE p.id = $1`, [req.params.id]);
  if (!rows.length) return fail(res, 404, 'Payment not found');
  const allocations = (await query(
    `SELECT invoice_id, adjustment_id, invoice_number, amount, reversed, spent, to_credit, from_credit FROM payment_allocations WHERE payment_id = $1 ORDER BY created_at, id`,
    [req.params.id],
  )).rows.map((a) => ({
    invoiceId: a.invoice_id, adjustmentId: a.adjustment_id, number: a.invoice_number,
    amount: Number(a.amount), reversed: Number(a.reversed), spent: Number(a.spent), toCredit: a.to_credit, fromCredit: a.from_credit,
  }));
  const log = (await query(
    `SELECT l.from_status, l.to_status, l.note, l.changed_at, u.first_name, u.last_name, u.username, u.email
       FROM payment_status_log l LEFT JOIN users u ON u.id = l.changed_by WHERE l.payment_id = $1 ORDER BY l.changed_at`,
    [req.params.id],
  )).rows.map((l) => ({
    from: l.from_status, to: l.to_status, note: l.note, at: l.changed_at,
    by: [l.first_name, l.last_name].filter(Boolean).join(' ') || l.username || l.email || '',
  }));
  ok(res, { ...out(rows[0]), allocations, log });
}));

const dateField = isoDate.optional().or(z.literal('')).transform((v) => v || today());
const clearSchema = z.object({ clearedAt: dateField, note: z.string().trim().max(500).default('') });
const bulkSchema = clearSchema.extend({ ids: z.array(z.string().uuid()).min(1, 'Select at least one payment').max(200) });
const bounceSchema = z.object({
  bouncedAt: dateField,
  reason: z.string().trim().max(500).default(''),
  bounceCharge: z.preprocess((v) => (v === '' || v == null ? 0 : v), z.coerce.number().min(0, 'Charge cannot be negative').max(1e6)).default(0),
});
const cancelSchema = z.object({ cancelledAt: dateField, reason: z.string().trim().max(500).default('') });

const fmt = (n) => round2(n).toFixed(2);

// The day a pending cheque was taken to the bank ("Pending (deposited …)"). Blank takes it off again.
// It changes nothing about what is paid: only Mark Cleared does that.
const depositSchema = z.object({ depositedAt: isoDate.or(z.literal('')).or(z.null()).transform((v) => v || null) });

r.post('/:id/deposited', requirePerm('payment_clearance', 'edit'), h(async (req, res) => {
  if (!isUuid(req.params.id)) return fail(res, 404, 'Payment not found');
  const b = validate(depositSchema, req.body, res);
  if (!b) return;
  const result = await tx(async (client) => {
    const p = (await client.query(`SELECT * FROM customer_payments WHERE id = $1 FOR UPDATE`, [req.params.id])).rows[0];
    if (!p) return { status: 404, message: 'Payment not found' };
    if (p.status !== 'pending') return { status: 409, message: `${p.payment_number} is already ${p.status}` };
    if (b.depositedAt && b.depositedAt > today()) return { status: 422, message: 'The deposit date cannot be in the future', field: true };
    if (b.depositedAt && b.depositedAt < String(p.payment_date).slice(0, 10)) {
      return { status: 422, message: 'The deposit date cannot be before the payment was received', field: true };
    }
    await client.query(`UPDATE customer_payments SET deposited_at = $1 WHERE id = $2`, [b.depositedAt, p.id]);
    await client.query(
      `INSERT INTO payment_status_log (payment_id, from_status, to_status, note, changed_by) VALUES ($1, 'pending', 'pending', $2, $3)`,
      [p.id, b.depositedAt ? `Deposited ${b.depositedAt}` : 'Deposit date removed', req.user.id],
    );
    return { number: p.payment_number };
  });
  if (result.status) return fail(res, result.status, result.message, result.field ? { depositedAt: result.message } : undefined);
  ok(res, { depositedAt: b.depositedAt }, b.depositedAt ? `${result.number}: deposited ${b.depositedAt}` : `${result.number}: deposit date removed`);
}));

// What clearing did, in words for the toast.
function clearedMessage(r) {
  const parts = r.applied.map((a) => `${a.number} ${a.status === 'paid' ? 'paid' : `−${fmt(a.applied)}`}`);
  if (r.creditAdded > 0) parts.push(`${fmt(r.creditAdded)} kept as credit`);
  if (r.unapplied > 0) parts.push(`${fmt(r.unapplied)} not applied: the walk-in invoice owed nothing more`);
  return `${r.payment.payment_number} cleared${parts.length ? `: ${parts.join(', ')}` : ''}`;
}
const clearedOut = (r) => ({
  id: r.payment.id,
  paymentNumber: r.payment.payment_number,
  applied: r.applied.map((a) => ({ number: a.number, applied: a.applied, status: a.status })),
  creditAdded: r.creditAdded,
  unapplied: r.unapplied,
});

r.post('/clear-bulk', requirePerm('payment_clearance', 'edit'), h(async (req, res) => {
  const b = validate(bulkSchema, req.body, res);
  if (!b) return;
  // One transaction per payment: one that someone else already handled doesn't stop the rest.
  const cleared = [];
  const failed = [];
  for (const id of [...new Set(b.ids)]) {
    const r = await tx((client) => clearPayment(client, id, { clearedAt: b.clearedAt, userId: req.user.id, note: b.note }));
    if (r.error) failed.push({ id, message: r.error });
    else cleared.push(clearedOut(r));
  }
  const msg = `${cleared.length} payment${cleared.length === 1 ? '' : 's'} cleared${failed.length ? `, ${failed.length} skipped` : ''}`;
  ok(res, { cleared, failed }, msg);
}));

r.post('/:id/clear', requirePerm('payment_clearance', 'edit'), h(async (req, res) => {
  if (!isUuid(req.params.id)) return fail(res, 404, 'Payment not found');
  const b = validate(clearSchema, req.body, res);
  if (!b) return;
  const r = await tx((client) => clearPayment(client, req.params.id, { clearedAt: b.clearedAt, userId: req.user.id, note: b.note }));
  if (r.error) return fail(res, r.status, r.error);
  ok(res, clearedOut(r), clearedMessage(r));
}));

function reversedMessage(r, verb) {
  const parts = [];
  if (r.reopened?.length) parts.push(`owed again on ${r.reopened.map((x) => `${x.number} (${fmt(x.amount)})`).join(', ')}`);
  if (r.creditTaken > 0) parts.push(`${fmt(r.creditTaken)} taken off their credit`);
  if (r.adjustments?.length) {
    const sum = r.adjustments.reduce((a, x) => a + Number(x.amount), 0);
    parts.push(`${fmt(sum)} added to the customer's balance (${r.adjustments.map((x) => x.adjustment_number).join(', ')})`);
  }
  if (r.charge) parts.push(`bounce charge ${fmt(r.charge.amount)} added`);
  if (r.lost > 0) parts.push(`${fmt(r.lost)} could not be put back: the walk-in invoice is no longer in the app`);
  return `${r.payment.payment_number} ${verb}${parts.length ? `: ${parts.join('; ')}` : ''}`;
}
const reversedOut = (r) => ({
  id: r.payment.id,
  paymentNumber: r.payment.payment_number,
  from: r.from,
  reopened: r.reopened,
  creditTaken: r.creditTaken,
  adjustments: (r.adjustments || []).map((x) => ({ number: x.adjustment_number, amount: Number(x.amount), reason: x.reason })),
  adjustmentTotal: round2((r.adjustments || []).reduce((a, x) => a + Number(x.amount), 0)),
  charge: r.charge ? { number: r.charge.adjustment_number, amount: Number(r.charge.amount) } : null,
  lost: r.lost,
});

// The customer's balance email for a bounced or cancelled payment (balanceEmail.js).
async function tellCustomer(client, done, type) {
  if (!done.error) {
    await queueBalanceEmail(client, done.payment.customer_id, {
      type, paymentId: done.payment.id, amount: done.payment.amount, charge: done.charge?.amount,
    });
  }
  return done;
}

r.post('/:id/bounce', requirePerm('payment_clearance', 'edit'), h(async (req, res) => {
  if (!isUuid(req.params.id)) return fail(res, 404, 'Payment not found');
  const b = validate(bounceSchema, req.body, res);
  if (!b) return;
  const r = await tx((client) => reversePayment(client, req.params.id, {
    to: 'bounced', date: b.bouncedAt, reason: b.reason || 'Bounced', userId: req.user.id, isAdmin: req.user.user_type === 1,
    bounceCharge: round2(b.bounceCharge),
  }).then((done) => tellCustomer(client, done, 'payment_returned')));
  if (r.error) return fail(res, r.status, r.error);
  ok(res, reversedOut(r), reversedMessage(r, 'marked bounced'));
}));

r.post('/:id/cancel', requirePerm('payment_clearance', 'edit'), h(async (req, res) => {
  if (!isUuid(req.params.id)) return fail(res, 404, 'Payment not found');
  const b = validate(cancelSchema, req.body, res);
  if (!b) return;
  const r = await tx((client) => reversePayment(client, req.params.id, {
    to: 'cancelled', date: b.cancelledAt, reason: b.reason || 'Entered by mistake', userId: req.user.id, isAdmin: req.user.user_type === 1,
  }).then((done) => tellCustomer(client, done, 'payment_reversed')));
  if (r.error) return fail(res, r.status, r.error);
  ok(res, reversedOut(r), reversedMessage(r, 'cancelled'));
}));

export default r;
