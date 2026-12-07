import { Router } from 'express';
import { z } from 'zod';
import { query, tx } from '../db.js';
import { requirePerm } from '../auth.js';
import { payVendor, useVendorCredit, recordVendorAllocations, unpayReceiving, vendorChequeStart, isCheque, localDay } from '../balance.js';
import { moveStock, receiveLocation } from '../stock.js';
import { ownLocation, seesPrices, withoutCosts } from '../locationScope.js';
import { h, ok, fail, validate, paging, pagination, isUuid, likeEscape, isoDate, isIsoDate, BAD_DATE } from '../http.js';

// Receiving inventory from a vendor: adds stock, updates cost, and (when the cost
// went up) raises all three price levels by the chosen rule.
const r = Router();
const round2 = (n) => Math.round(n * 100) / 100;
const dateStr = isoDate;
const PRICE_FIELDS = ['selling_price', 'top_customer_price', 'jobber_price'];

const schema = z.object({
  vendorId: z.string().uuid().optional().or(z.literal('')).or(z.null()).transform((v) => v || null),
  vendorName: z.string().trim().min(1, 'Vendor is required').max(200),
  vendorInvoiceNo: z.string().trim().max(100).default(''),
  receivedDate: dateStr,
  status: z.enum(['unpaid', 'paid']).default('unpaid'),
  // percent: keep the same markup % · amount: add the same $ the cost went up · none: leave prices
  priceRule: z.enum(['percent', 'amount', 'none']).default('percent'),
  notes: z.string().max(5000).default(''),
  purchaseOrderId: z.string().uuid().optional().or(z.literal('')).or(z.null()).transform((v) => v || null),
  // where the goods go into stock (default: the purchase order's deliver-to, else the default receive location)
  locationId: z.string().uuid('Choose a location').optional().or(z.literal('')).or(z.null()).transform((v) => v || null),
  items: z
    .array(
      z.object({
        productId: z.string().uuid('Select a product'),
        quantity: z.coerce.number().int('Whole numbers only').min(1, 'Quantity must be at least 1').max(1e6),
        cost: z.coerce.number().min(0, 'Cost cannot be negative').max(1e11),
      }),
    )
    .min(1, 'Add at least one product')
    .max(300),
});

const listOut = (x) => ({
  id: x.id, receivingNumber: x.receiving_number, vendorId: x.vendor_id, vendorName: x.vendor_name,
  vendorInvoiceNo: x.vendor_invoice_no, receivedDate: x.received_date, status: x.status, total: Number(x.total),
  paidAmount: Number(x.paid_amount || 0),
  purchaseOrderId: x.purchase_order_id || null,
  locationId: x.location_id || null,
  locationName: x.location_name || null,
  balance: Math.max(0, Math.round((Number(x.total) - Number(x.paid_amount || 0)) * 100) / 100),
  createdAt: x.created_at,
});
// the location's name, for the list and the view (REQ-8.06)
const WITH_LOCATION = `*, (SELECT name FROM locations WHERE id = receivings.location_id) AS location_name`;
// Paying a vendor (or taking a payment back) is money: not for a Location Manager given Receiving rights.
export const NO_VENDOR_MONEY = 'Only staff who see prices can pay or unpay a vendor invoice';

const fullOut = (x) => ({ ...listOut(x), priceRule: x.price_rule, items: x.items, notes: x.notes });
// For someone who doesn't see prices: no cost, and no paid status (unpaid, partial or paid is vendor money).
const withoutMoney = (x) => {
  const { status, ...rest } = withoutCosts(x);
  return rest;
};

// New price after a cost change. Prices only move up, and only when the cost went up.
export function raisedPrice(price, oldCost, newCost, rule) {
  if (rule === 'none' || newCost <= oldCost) return price;
  if (rule === 'amount') return round2(price + (newCost - oldCost));
  if (oldCost <= 0) return round2(price + (newCost - oldCost)); // no old cost to keep a % from
  return round2(price * (newCost / oldCost));
}

r.get('/', requirePerm('receiving', 'view'), h(async (req, res) => {
  const { limit, page, offset, search } = paging(req);
  const conds = [];
  const params = [];
  if (search) {
    params.push(likeEscape(search));
    conds.push(`(receiving_number ILIKE $1 OR vendor_name ILIKE $1 OR vendor_invoice_no ILIKE $1)`);
  }
  if (isUuid(req.query.vendorId)) {
    params.push(req.query.vendorId);
    conds.push(`vendor_id = $${params.length}`);
  }
  // staff tied to a location see the receivings into it only
  const own = ownLocation(req);
  if (own) {
    params.push(own);
    conds.push(`location_id = $${params.length}`);
  }
  const where = conds.length ? `WHERE ${conds.join(' AND ')}` : '';
  const total = (await query(`SELECT count(*)::int n FROM receivings ${where}`, params)).rows[0].n;
  const { rows } = await query(`SELECT ${WITH_LOCATION} FROM receivings ${where} ORDER BY received_date DESC, created_at DESC LIMIT ${limit} OFFSET ${offset}`, params);
  // a Location Manager given Receiving view sees what came in, not what it cost (locationScope.js seesPrices)
  const shown = seesPrices(req) ? listOut : (x) => withoutMoney(listOut(x));
  ok(res, { receivings: rows.map(shown), pagination: pagination(total, page, limit) });
}));

r.get('/:id', requirePerm('receiving', 'view'), h(async (req, res) => {
  if (!isUuid(req.params.id)) return fail(res, 404, 'Receiving not found');
  const own = ownLocation(req);
  const { rows } = await query(`SELECT ${WITH_LOCATION} FROM receivings WHERE id=$1 ${own ? 'AND location_id = $2' : ''}`, own ? [req.params.id, own] : [req.params.id]);
  if (!rows.length) return fail(res, 404, 'Receiving not found');
  const x = fullOut(rows[0]);
  ok(res, seesPrices(req) ? x : withoutMoney({ ...x, items: (x.items || []).map(withoutCosts) }));
}));

r.post('/', requirePerm('receiving', 'create'), h(async (req, res) => {
  const b = validate(schema, req.body, res);
  if (!b) return;
  // staff tied to a location receive there only, whatever the purchase order says
  const own = ownLocation(req);
  if (own && b.locationId && b.locationId !== own) return fail(res, 403, 'You can only receive stock at your own location');
  // A Location Manager given Receiving create (locationScope.js seesPrices) neither sees nor sets cost:
  // the cost sent is ignored, the stored one kept, and prices left as they are.
  const seen = seesPrices(req);
  const priceRule = seen ? b.priceRule : 'none';
  // nor pays the vendor: their receiving is saved unpaid, for the office to pay
  if (!seen) b.status = 'unpaid';
  const result = await tx(async (client) => {
    const ids = [...new Set(b.items.map((i) => i.productId))];
    const { rows: products } = await client.query(`SELECT * FROM products WHERE id = ANY($1::uuid[]) ORDER BY id FOR UPDATE`, [ids]);
    const byId = new Map(products.map((p) => [p.id, p]));
    const errors = {};
    b.items.forEach((it, idx) => {
      if (!byId.has(it.productId)) errors[`items.${idx}.productId`] = 'Product not found';
    });
    if (new Set(b.items.map((i) => i.productId)).size !== b.items.length) errors.items = 'Each product can only be on one line';
    if (Object.keys(errors).length) return { errors };

    let vendorId = null;
    if (b.vendorId) vendorId = (await client.query(`SELECT id FROM vendors WHERE id=$1`, [b.vendorId])).rows[0]?.id || null;

    // Receiving a purchase order: it must still be open, and is closed by this receiving.
    let po = null;
    if (b.purchaseOrderId) {
      po = (await client.query(`SELECT * FROM purchase_orders WHERE id=$1 FOR UPDATE`, [b.purchaseOrderId])).rows[0];
      if (!po) return { errors: { purchaseOrderId: 'Purchase order not found' } };
      // staff tied to a location receive the orders delivering there or anywhere, as their list shows
      if (own && po.location_id && po.location_id !== own) return { errors: { purchaseOrderId: 'Purchase order not found' } };
      if (po.status !== 'open') return { errors: { purchaseOrderId: `Purchase order ${po.po_number} is already ${po.status}` } };
    }
    const loc = await receiveLocation(client, own || b.locationId, po?.location_id, {
      offMessage: own ? 'Your location is turned off: ask office staff' : null,
    });
    if (loc.error) return { errors: { locationId: loc.error } };

    let total = 0;
    const items = [];
    for (const it of b.items) {
      const p = byId.get(it.productId);
      const oldCost = Number(p.cost);
      // someone who doesn't see prices receives at the stored cost and never moves a price
      const cost = seen ? round2(it.cost) : oldCost;
      const prices = {};
      for (const f of PRICE_FIELDS) prices[f] = raisedPrice(Number(p[f]), oldCost, cost, priceRule);
      if (seen) {
        await client.query(
          `UPDATE products SET cost = $1, selling_price = $2, top_customer_price = $3, jobber_price = $4, updated_at = now() WHERE id = $5`,
          [cost, prices.selling_price, prices.top_customer_price, prices.jobber_price, p.id],
        );
      }
      const amount = round2(it.quantity * cost);
      total += amount;
      items.push({
        productId: p.id, name: p.name, barcode: p.barcode || '', quantity: it.quantity, oldCost, cost, amount,
        oldPrices: { selling: Number(p.selling_price), topCustomer: Number(p.top_customer_price), jobber: Number(p.jobber_price) },
        newPrices: { selling: prices.selling_price, topCustomer: prices.top_customer_price, jobber: prices.jobber_price },
      });
    }
    const { rows: n } = await client.query(`SELECT nextval('receiving_number_seq') AS n`);
    const { rows } = await client.query(
      `INSERT INTO receivings (receiving_number, vendor_id, vendor_name, vendor_invoice_no, received_date, status, price_rule, items, total, notes, created_by,
                               paid_amount, purchase_order_id, location_id)
       VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14) RETURNING *`,
      [`RCV_${String(n[0].n).padStart(6, '0')}`, vendorId, b.vendorName, b.vendorInvoiceNo, b.receivedDate, b.status, priceRule,
       JSON.stringify(items), round2(total), b.notes, req.user.id, b.status === 'paid' ? round2(total) : 0, po?.id || null, loc.id],
    );
    const ref = { type: 'receiving', id: rows[0].id, number: rows[0].receiving_number };
    for (const id of ids) {
      const it = b.items.find((x) => x.productId === id);
      await moveStock(client, { productId: id, locationId: loc.id, delta: it.quantity, reason: 'receiving', ref, userId: req.user.id });
    }
    if (po) {
      await client.query(`UPDATE purchase_orders SET status='received', receiving_id=$1, updated_at=now() WHERE id=$2`, [rows[0].id, po.id]);
    }
    // Saved as "Paid": the payment goes in the vendor's payment history too (it used to be missing
    // there, so the history and "Mark Unpaid" had nothing to show or reverse).
    if (b.status === 'paid' && round2(total) > 0) {
      const seq = (await client.query(`SELECT nextval('vendor_payment_seq') AS n`)).rows[0].n;
      const pay = (await client.query(
        `INSERT INTO vendor_payments (payment_number, vendor_id, vendor_name, amount, payment_date, payment_method, reference, notes, receiving_id, created_by)
         VALUES ($1, $2, $3, $4, $5, 'other', '', $6, $7, $8) RETURNING id`,
        [`VPAY_${String(seq).padStart(6, '0')}`, vendorId, b.vendorName, round2(total), b.receivedDate,
         `Receiving ${rows[0].receiving_number}: saved as paid`, rows[0].id, req.user.id],
      )).rows[0];
      await recordVendorAllocations(client, pay.id, [{ id: rows[0].id, applied: round2(total) }], 0, req.user.id);
    }
    // Credit from an earlier vendor overpayment pays this receiving first.
    // (from a location, it pays this receiving only, never another location's)
    if (vendorId && b.status !== 'paid' && (await useVendorCredit(client, vendorId, rows[0].id, Boolean(own))) > 0) {
      return { receiving: (await client.query(`SELECT * FROM receivings WHERE id=$1`, [rows[0].id])).rows[0] };
    }
    return { receiving: rows[0] };
  });
  if (result.errors) return fail(res, 422, 'Please fix the highlighted items', result.errors);
  const x = fullOut(result.receiving);
  ok(res, seen ? x : withoutMoney({ ...x, items: (x.items || []).map(withoutCosts) }), 'Inventory received', 201);
}));

r.patch('/:id/status', requirePerm('receiving', 'edit'), h(async (req, res) => {
  if (!seesPrices(req)) return fail(res, 403, NO_VENDOR_MONEY);
  if (!isUuid(req.params.id)) return fail(res, 404, 'Receiving not found');
  // staff tied to a location pay only for what came into it, as their list shows
  const own = ownLocation(req);
  if (own && !(await query(`SELECT 1 FROM receivings WHERE id = $1 AND location_id = $2`, [req.params.id, own])).rowCount) {
    return fail(res, 404, 'Receiving not found');
  }
  const status = req.body?.status;
  if (!['paid', 'unpaid', 'partial'].includes(status)) return fail(res, 422, 'Invalid status');

  if (status === 'unpaid') {
    // "This was not paid after all": what was counted as paid is owed again. Cash taken against it is
    // reversed in the payment history; what came from credit or ran on from another payment goes back to
    // credit (balance.js unpayReceiving).
    const when = isIsoDate(req.body?.paymentDate) ? req.body.paymentDate : localDay();
    const result = await tx((client) => unpayReceiving(client, req.params.id, { date: when, userId: req.user?.id }));
    if (result.message) return fail(res, result.status, result.message);
    const how = [
      result.reversed > 0 && `${result.reversed.toFixed(2)} reversed in the payment history`,
      result.toCredit > 0 && `${result.toCredit.toFixed(2)} back to credit with the vendor`,
    ].filter(Boolean).join(', ');
    return ok(res, result, `Vendor invoice marked unpaid: ${result.owed.toFixed(2)} is owed again (${how})`);
  }

  const { rows } = await query(`SELECT * FROM receivings WHERE id=$1`, [req.params.id]);
  if (!rows.length) return fail(res, 404, 'Receiving not found');
  const rcv = rows[0];

  const total = Number(rcv.total);
  const currentPaid = Number(rcv.paid_amount || 0);
  const due = Math.max(0, round2(total - currentPaid));
  const requested = req.body?.amount != null ? round2(Number(req.body.amount)) : due;
  if (!(requested > 0)) return fail(res, 422, due > 0 ? 'Enter a payment amount greater than 0' : 'This receiving is already paid');
  const method = String(req.body?.paymentMethod || 'cash').slice(0, 30);
  if (method === 'bank_account') return fail(res, 422, 'Choose the bank account type: Check, Zelle, Wire or ACH');
  const ref = String(req.body?.reference || '').trim().slice(0, 200);
  const note = String(req.body?.notes || '').trim().slice(0, 2000);
  if (req.body?.paymentDate && !isIsoDate(req.body.paymentDate)) return fail(res, 422, BAD_DATE, { paymentDate: BAD_DATE });
  const pDate = req.body?.paymentDate || localDay();
  // the date written on a cheque (post-dated), for its reminder
  if (req.body?.chequeDate && !isIsoDate(req.body.chequeDate)) return fail(res, 422, BAD_DATE, { chequeDate: BAD_DATE });
  const chequeDate = req.body?.chequeDate || null;
  const memo = note ? `Receiving ${rcv.receiving_number} - ${note}` : `Receiving ${rcv.receiving_number}`;

  if (rcv.vendor_id) {
    // Saved vendor: this receiving first, then older ones, then credit. Nothing is dropped.
    const result = await tx((client) => payVendor(client, {
      vendorId: rcv.vendor_id, amount: requested, method, date: pDate, reference: ref, notes: memo, userId: req.user?.id, receivingId: rcv.id, onlyAt: own,
      chequeDate,
    }));
    if (result.error) return fail(res, result.status || 400, result.error);
    return ok(res, {
      clearedReceivings: result.applied.map((a) => ({ receivingNumber: a.number, applied: a.applied, status: a.status })),
      creditAdded: result.creditAdded,
      // the vendor's credit is the office's, not one location's
      creditBalance: own ? 0 : result.creditBalance,
      chequePending: isCheque(method),
    }, 'Vendor payment recorded');
  }

  // No saved vendor: nowhere to carry extra money, so cap at what this receiving owes. The figures come from
  // the locked row, so two payments at once each count the other.
  const done = await tx(async (client) => {
    const row = (await client.query(`SELECT total, coalesce(paid_amount, 0) AS paid_amount FROM receivings WHERE id = $1 FOR UPDATE`, [rcv.id])).rows[0];
    const owing = Math.max(0, round2(Number(row.total) - Number(row.paid_amount)));
    if (owing <= 0) return { status: 422, message: 'This receiving is already paid' };
    const payAmount = Math.min(owing, requested);
    const newPaid = round2(Number(row.paid_amount) + payAmount);
    const newStatus = newPaid >= Number(row.total) ? 'paid' : 'partial';
    await client.query(`UPDATE receivings SET status=$1, paid_amount=$2 WHERE id=$3`, [newStatus, newPaid, rcv.id]);
    const pSeq = (await client.query(`SELECT nextval('vendor_payment_seq') AS n`)).rows[0].n;
    const pay = (await client.query(
      `INSERT INTO vendor_payments (payment_number, vendor_id, vendor_name, amount, payment_date, payment_method, reference, notes, receiving_id, created_by,
                                    status, cheque_date)
       VALUES ($1, NULL, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11) RETURNING id`,
      [`VPAY_${String(pSeq).padStart(6, '0')}`, rcv.vendor_name, payAmount, pDate, method, ref, memo, rcv.id, req.user?.id || null,
       ...vendorChequeStart(method, pDate, chequeDate)],
    )).rows[0];
    await recordVendorAllocations(client, pay.id, [{ id: rcv.id, applied: payAmount }], 0, req.user?.id);
    return { newStatus };
  });
  if (done.message) return fail(res, done.status, done.message);
  ok(res, { chequePending: isCheque(method) }, `Vendor invoice status updated to ${done.newStatus}`);
}));

export default r;
