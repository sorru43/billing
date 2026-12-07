// Pending approvals (REQ-11.05): invoices and quotations saved with a line below the minimum price by
// someone who may not sell at that price (minPrice.js). Whoever holds "Sell below minimum price" approves
// or rejects them here, each time with a note.
//   invoice    saved as 'pending_approval' with its stock taken. Approve: it becomes an unpaid invoice (its
//              sales record is written, the customer's credit pays it as on a new invoice). Reject: it is
//              cancelled and its stock goes back, as cancelling an invoice does.
//   quotation  held (quotations.price_approval). Approve: the hold is lifted. Reject: it stays, to be
//              edited or deleted; it is not sent or converted with that price.
import { Router } from 'express';
import { z } from 'zod';
import { query, tx } from '../db.js';
import { requirePerm, can, writesQuotes } from '../auth.js';
import { config } from '../config.js';
import { h, ok, fail, validate, isUuid } from '../http.js';
import { lockInvoice, useCustomerCredit } from '../balance.js';
import { recordPass } from '../rules.js';
import { queueBalanceEmail } from '../balanceEmail.js';
import { pinApprovers } from '../minPrice.js';
import { moveStock, defaultLocationId, receiveLocation } from '../stock.js';
import { ownLocation, seesCost } from '../locationScope.js';

const r = Router();
const approver = requirePerm('sell_below_minimum', 'view');

// The popup's "Approver" list for a PIN: names only, for anyone who saves invoices or quotations.
r.get('/approvers', h(async (req, res) => {
  if (!can(req, 'invoices', 'create') && !can(req, 'invoices', 'edit') && !writesQuotes(req)) return fail(res, 403, 'You do not have permission to do this');
  ok(res, await pinApprovers());
}));

const SELECT = `SELECT a.*, l.name AS location_name,
    trim(concat(u.first_name, ' ', u.last_name)) AS requested_by_name, trim(concat(d.first_name, ' ', d.last_name)) AS decided_by_name
  FROM price_approvals a
  LEFT JOIN users u ON u.id = a.requested_by
  LEFT JOIN users d ON d.id = a.decided_by
  LEFT JOIN locations l ON l.id = a.location_id`;
// An approver tied to a location decides the invoices made there (a rejection puts stock back into it);
// a quotation has no location. $1: their location, or null for everyone else.
const MINE = `($1::uuid IS NULL OR a.invoice_id IS NULL OR a.location_id = $1)`;

// The lines as this approver may see them: the price always, the minimum and cost with "See cost prices".
const out = (req) => {
  const cost = seesCost(req);
  return (a) => ({
    id: a.id,
    kind: a.invoice_id ? 'invoice' : 'quotation',
    documentId: a.invoice_id || a.quotation_id,
    number: a.doc_number,
    customerName: a.customer_name,
    total: Number(a.total),
    locationName: a.location_name || null,
    lines: (a.problem?.details?.lines || []).map((x) => ({
      line: x.line, product: x.product, quantity: x.quantity, price: x.price, ...(cost ? { minimum: x.minimum, cost: x.cost } : {}),
    })),
    status: a.status,
    note: a.note,
    requestedByName: a.requested_by_name || '',
    requestedAt: a.requested_at,
    decidedByName: a.decided_by_name || '',
    decidedAt: a.decided_at,
    decisionNote: a.decision_note,
  });
};

// Waiting ones, oldest first; ?status=decided: the last 200 approved or rejected.
r.get('/', approver, h(async (req, res) => {
  const decided = req.query.status === 'decided';
  const { rows } = await query(
    `${SELECT} WHERE ${MINE} AND a.status = ANY($2::text[])
      ORDER BY ${decided ? 'a.decided_at DESC' : 'a.requested_at'} LIMIT 200`,
    [ownLocation(req), decided ? ['approved', 'rejected'] : ['requested']],
  );
  ok(res, rows.map(out(req)));
}));

// For the count beside the menu entry.
r.get('/count', approver, h(async (req, res) => {
  const { rows } = await query(`SELECT count(*)::int AS n FROM price_approvals a WHERE ${MINE} AND a.status = 'requested'`, [ownLocation(req)]);
  ok(res, { count: rows[0].n });
}));

const ALREADY = (a) => ({ status: 409, message: `This request was already ${a.status}` });
const passOf = (req, a, note) => ({
  mode: 'approval', rules: ['min_price'], requestedBy: a.requested_by, approvedBy: req.user.id, approvalId: null,
  reason: [a.note, note].filter(Boolean).join(' / '),
});

async function decideInvoice(client, req, id, invoiceId, b) {
  // its customer, the invoice, then products by id (moveStock), as every stock change locks. A second
  // decision waits here and finds the request decided.
  const inv = await lockInvoice(client, invoiceId);
  const a = (await client.query(`SELECT * FROM price_approvals WHERE id = $1 FOR UPDATE`, [id])).rows[0];
  if (!inv || !a) return { status: 404, message: 'Request not found' };
  if (a.status !== 'requested' || inv.status !== 'pending_approval') return ALREADY(a);
  const own = ownLocation(req);
  if (own && (inv.location_id || (await defaultLocationId(client))) !== own) {
    return { status: 403, message: 'This invoice was made at another location: an approver there or an admin decides it' };
  }
  if (b.approve) {
    // Now it is a sale: the sales record a new invoice gets, and the customer's credit pays it first.
    await client.query(`UPDATE invoices SET status = 'unpaid' WHERE id = $1`, [inv.id]);
    await client.query(
      `INSERT INTO customer_sales_records (invoice_id, invoice_number, customer_id, customer_name, invoice_date, total, paid_amount, status, items, location_id)
       VALUES ($1, $2, $3, $4, $5, $6, 0, 'unpaid', $7, $8)`,
      [inv.id, inv.invoice_number, inv.customer_id, inv.customer_name, inv.invoice_date, inv.total, JSON.stringify(inv.items), inv.location_id],
    );
    if (inv.customer_id) await useCustomerCredit(client, inv.customer_id, inv.id);
    await recordPass(client, passOf(req, a, b.note), {
      invoiceId: inv.id, invoiceNumber: inv.invoice_number, customerId: inv.customer_id, customerName: inv.customer_name, problems: [a.problem],
    });
    // the customer is billed only now; a rejected one was never a bill, so they hear nothing of it
    await queueBalanceEmail(client, inv.customer_id, { type: 'bill', invoiceId: inv.id });
  } else {
    const back = new Map();
    for (const it of inv.items || []) {
      if (it.productId && Number(it.quantity) > 0) back.set(it.productId, (back.get(it.productId) || 0) + Number(it.quantity));
    }
    // back where it was taken, or (that location turned off since) the default receive location
    const loc = await receiveLocation(client, own || null, inv.location_id || null, {
      offMessage: own ? 'Your location is turned off: ask office staff' : null,
    });
    if (loc.error) return { status: 422, message: loc.error };
    const ref = { type: 'invoice', id: inv.id, number: inv.invoice_number };
    for (const productId of [...back.keys()].sort()) {
      await moveStock(client, { productId, locationId: loc.id, delta: back.get(productId), reason: 'invoice_cancel', ref, userId: req.user.id });
    }
    await client.query(
      `UPDATE invoices SET status = 'cancelled', cancelled_at = now(), cancelled_by = $2, expires_at = now() + make_interval(hours => $3) WHERE id = $1`,
      [inv.id, req.user.id, config.invoiceRetentionHours],
    );
  }
  return { a, number: inv.invoice_number };
}

async function decideQuotation(client, req, id, quotationId, b) {
  const q = (await client.query(`SELECT * FROM quotations WHERE id = $1 FOR UPDATE`, [quotationId])).rows[0];
  const a = (await client.query(`SELECT * FROM price_approvals WHERE id = $1 FOR UPDATE`, [id])).rows[0];
  if (!q || !a) return { status: 404, message: 'Request not found' };
  if (a.status !== 'requested') return ALREADY(a);
  await client.query(`UPDATE quotations SET price_approval = $1, updated_at = now() WHERE id = $2`, [b.approve ? null : 'rejected', q.id]);
  if (b.approve) {
    await recordPass(client, passOf(req, a, b.note), {
      invoiceId: null, invoiceNumber: q.quote_number, customerId: q.customer_id, customerName: q.customer_name, problems: [a.problem],
    });
  }
  return { a, number: q.quote_number };
}

const decideSchema = z.object({ approve: z.boolean(), note: z.string().trim().min(1, 'Add a note').max(500) });
r.post('/:id/decide', approver, h(async (req, res) => {
  if (!isUuid(req.params.id)) return fail(res, 404, 'Request not found');
  const b = validate(decideSchema, req.body, res);
  if (!b) return;
  const head = (await query(`SELECT invoice_id, quotation_id FROM price_approvals WHERE id = $1`, [req.params.id])).rows[0];
  if (!head) return fail(res, 404, 'Request not found');
  const result = await tx(async (client) => {
    const done = head.invoice_id
      ? await decideInvoice(client, req, req.params.id, head.invoice_id, b)
      : await decideQuotation(client, req, req.params.id, head.quotation_id, b);
    if (done.status) return done;
    await client.query(
      `UPDATE price_approvals SET status = $1, decided_by = $2, decided_at = now(), decision_note = $3 WHERE id = $4`,
      [b.approve ? 'approved' : 'rejected', req.user.id, b.note, req.params.id],
    );
    return done;
  });
  if (result.status) return fail(res, result.status, result.message);
  const what = head.invoice_id ? 'Invoice' : 'Quotation';
  const said = b.approve
    ? (head.invoice_id ? 'approved: it is now an unpaid invoice' : 'approved: it can be sent')
    : (head.invoice_id ? 'rejected. Its stock is back.' : 'rejected: its prices have to change before it is sent');
  ok(res, { id: req.params.id, status: b.approve ? 'approved' : 'rejected' }, `${what} ${result.number} ${said}`);
}));

export default r;
