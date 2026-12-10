import { Router } from 'express';
import { z } from 'zod';
import { query, tx } from '../db.js';
import { payVendor, isCheque, localDay, WAITING_SQL } from '../balance.js';
import { waitingCheques } from '../vendorCheques.js';
import { storeDate } from '../storeDay.js';
import { requirePerm, can } from '../auth.js';
import { seesCost, ownLocation } from '../locationScope.js';
import { NO_VENDOR_MONEY } from './receivings.js';
import { h, ok, fail, validate, paging, pagination, isUuid, likeEscape, isIsoDate, BAD_DATE } from '../http.js';

// Vendors (suppliers) for inventory receiving. Uses the `receiving` permission.
const r = Router();

const schema = z.object({
  name: z.string().trim().min(1, 'Vendor name is required').max(200),
  company: z.string().trim().max(200).default(''),
  email: z.string().trim().toLowerCase().max(200).email('Invalid email').optional().or(z.literal('')).transform((v) => v || ''),
  phone: z.string().trim().max(30, 'Phone is too long (max 30)').default(''),
  address: z.string().trim().max(1000).default(''),
  notes: z.string().max(5000).default(''),
  status: z.boolean().default(true),
});

// What we bought, paid and owe. `own`: the placeholder of a location's id when staff tied to it ask: then
// their location's receivings only, and no credit (credit is on account, the office's).
const totals = (own) => `
  (SELECT coalesce(sum(total), 0) FROM receivings x WHERE x.vendor_id = v.id ${own ? `AND x.location_id = ${own}` : ''}) AS bought,
  (SELECT coalesce(sum(paid_amount), 0) FROM receivings x WHERE x.vendor_id = v.id ${own ? `AND x.location_id = ${own}` : ''}) AS paid,
  (SELECT coalesce(sum(GREATEST(0, total - paid_amount)), 0) FROM receivings x WHERE x.vendor_id = v.id AND x.status != 'paid' ${own ? `AND x.location_id = ${own}` : ''}) AS owed,
  ${own ? '0' : 'v.credit_balance'} AS credit_balance`;

const out = (v) => ({
  id: v.id, name: v.name, company: v.company, email: v.email, phone: v.phone, address: v.address,
  notes: v.notes, status: v.status, createdAt: v.created_at,
  ...(v.bought !== undefined ? { totals: {
    bought: Number(v.bought || 0), paid: Number(v.paid || 0),
    owed: Math.max(0, Math.round((Number(v.owed || 0) - Number(v.credit_balance || 0)) * 100) / 100),
    creditBalance: Number(v.credit_balance || 0),
  } } : {}),
});

// What we bought from a vendor, paid and owe is money: a Location Manager given Receiving rights gets the
// vendor without it (locationScope.js seesCost).
const outFor = (req) => (seesCost(req) ? out : (v) => { const { totals, ...rest } = out(v); return rest; });

r.get('/', requirePerm('receiving', 'view'), h(async (req, res) => {
  const { limit, page, offset, search } = paging(req);
  const where = search ? `WHERE v.name ILIKE $1 OR v.company ILIKE $1 OR v.email ILIKE $1 OR v.phone ILIKE $1` : '';
  const params = search ? [likeEscape(search)] : [];
  const total = (await query(`SELECT count(*)::int n FROM vendors v ${where}`, params)).rows[0].n;
  const own = ownLocation(req);
  const { rows } = await query(
    `SELECT v.*, ${totals(own && `$${params.length + 1}`)} FROM vendors v ${where} ORDER BY v.name LIMIT ${limit} OFFSET ${offset}`,
    own ? [...params, own] : params,
  );
  ok(res, { vendors: rows.map(outFor(req)), pagination: pagination(total, page, limit) });
}));

// Picker on the receiving screen.
r.get('/options', h(async (req, res) => {
  if (!can(req, 'receiving', 'view')) return fail(res, 403, 'You do not have permission to do this');
  const search = String(req.query.search || '').trim().slice(0, 100);
  const params = search ? [likeEscape(search)] : [];
  const { rows } = await query(
    `SELECT * FROM vendors WHERE status = true ${search ? 'AND (name ILIKE $1 OR company ILIKE $1 OR phone ILIKE $1)' : ''} ORDER BY name LIMIT ${req.query.all === '1' ? 1000 : 20}`,
    params,
  );
  ok(res, rows.map(out));
}));

r.get('/:id', requirePerm('receiving', 'view'), h(async (req, res) => {
  if (!isUuid(req.params.id)) return fail(res, 404, 'Vendor not found');
  const own = ownLocation(req);
  const { rows } = await query(`SELECT v.*, ${totals(own && '$2')} FROM vendors v WHERE v.id=$1`, own ? [req.params.id, own] : [req.params.id]);
  if (!rows.length) return fail(res, 404, 'Vendor not found');
  ok(res, outFor(req)(rows[0]));
}));

r.post('/', requirePerm('receiving', 'create'), h(async (req, res) => {
  const b = validate(schema, req.body, res);
  if (!b) return;
  const { rows } = await query(
    `INSERT INTO vendors (name, company, email, phone, address, notes, status) VALUES ($1,$2,$3,$4,$5,$6,$7) RETURNING *`,
    [b.name, b.company, b.email, b.phone, b.address, b.notes, b.status],
  );
  ok(res, out(rows[0]), 'Vendor created', 201);
}));

r.put('/:id', requirePerm('receiving', 'edit'), h(async (req, res) => {
  if (!isUuid(req.params.id)) return fail(res, 404, 'Vendor not found');
  const b = validate(schema, req.body, res);
  if (!b) return;
  const { rows } = await query(
    `UPDATE vendors SET name=$1, company=$2, email=$3, phone=$4, address=$5, notes=$6, status=$7, updated_at=now() WHERE id=$8 RETURNING *`,
    [b.name, b.company, b.email, b.phone, b.address, b.notes, b.status, req.params.id],
  );
  if (!rows.length) return fail(res, 404, 'Vendor not found');
  ok(res, out(rows[0]), 'Vendor updated');
}));

r.delete('/:id', requirePerm('receiving', 'delete'), h(async (req, res) => {
  if (!isUuid(req.params.id)) return fail(res, 404, 'Vendor not found');
  // Receivings keep the vendor's name, so deleting the vendor never loses purchase history. But it
  // unlinks them, so a vendor we still owe (or who holds our credit) would lose that balance: those
  // are refused, like customers. Turning the vendor off keeps it. A cheque of ours that has not cleared
  // may still bounce, and the receiving it paid would then be owed to a vendor that is gone.
  const open = (await query(
    `SELECT v.credit_balance,
            (SELECT count(*)::int FROM vendor_payments vp WHERE vp.vendor_id = v.id AND vp.status ${WAITING_SQL}) AS waiting,
            (SELECT count(*)::int FROM receivings x WHERE x.vendor_id = v.id AND x.status <> 'paid') AS n,
            (SELECT coalesce(sum(GREATEST(0, x.total - coalesce(x.paid_amount, 0))), 0) FROM receivings x WHERE x.vendor_id = v.id AND x.status <> 'paid') AS owed
       FROM vendors v WHERE v.id = $1`,
    [req.params.id],
  )).rows[0];
  if (open && (open.n > 0 || Number(open.credit_balance) > 0 || open.waiting > 0)) {
    // someone who doesn't see prices, or sees one location's figures only, is told why without the amounts
    if (!seesCost(req) || ownLocation(req)) return fail(res, 409, 'This vendor still has unpaid receivings, a cheque that has not cleared or credit. Ask office staff, or turn the vendor off instead of deleting.');
    const parts = [];
    if (open.n > 0) parts.push(`is still owed ${Number(open.owed).toFixed(2)} on ${open.n} receiving${open.n === 1 ? '' : 's'}`);
    if (open.waiting > 0) parts.push(`has ${open.waiting} cheque${open.waiting === 1 ? '' : 's'} of ours that ${open.waiting === 1 ? 'has' : 'have'} not cleared`);
    if (Number(open.credit_balance) > 0) parts.push(`holds ${Number(open.credit_balance).toFixed(2)} of our credit`);
    return fail(res, 409, `This vendor ${parts.join(' and ')}. Settle that first, or turn the vendor off instead of deleting.`);
  }
  const { rowCount } = await query(`DELETE FROM vendors WHERE id=$1`, [req.params.id]);
  if (!rowCount) return fail(res, 404, 'Vendor not found');
  ok(res, null, 'Vendor deleted');
}));

// Pay a vendor: applied to the chosen receiving first (if any), then the oldest open
// receivings; anything left over is kept as credit for the next receiving.
const payDate = (v) => v || localDay();
r.post('/:id/payments', requirePerm('receiving', 'edit'), h(async (req, res) => {
  if (!seesCost(req)) return fail(res, 403, NO_VENDOR_MONEY);
  if (!isUuid(req.params.id)) return fail(res, 404, 'Vendor not found');
  if (req.body?.paymentDate && !isIsoDate(req.body.paymentDate)) return fail(res, 422, BAD_DATE, { paymentDate: BAD_DATE });
  if (req.body?.chequeDate && !isIsoDate(req.body.chequeDate)) return fail(res, 422, BAD_DATE, { chequeDate: BAD_DATE });
  const amount = Math.round(Number(req.body?.amount) * 100) / 100;
  if (!(amount > 0) || amount > 1e11) return fail(res, 422, 'Enter a valid payment amount greater than 0');
  // 'bank_account' is the Bank Account button before Check / Zelle / Wire / ACH is picked: not a method
  if (req.body?.paymentMethod === 'bank_account') return fail(res, 422, 'Choose the bank account type: Check, Zelle, Wire or ACH');
  // staff tied to a location pay one of their own receivings, never the vendor on account
  const own = ownLocation(req);
  if (own && !isUuid(req.body?.receivingId)) return fail(res, 403, 'Only office staff can pay a vendor on account');
  const method = String(req.body?.paymentMethod || 'cash').slice(0, 30);
  const result = await tx((client) => payVendor(client, {
    vendorId: req.params.id, amount, method,
    date: payDate(req.body?.paymentDate),
    chequeDate: req.body?.chequeDate || null,
    reference: String(req.body?.reference || '').trim().slice(0, 200),
    notes: String(req.body?.notes || '').trim().slice(0, 2000),
    userId: req.user?.id,
    receivingId: isUuid(req.body?.receivingId) ? req.body.receivingId : null,
    onlyAt: own,
  }));
  if (result.error) return fail(res, result.status || 400, result.error);
  ok(res, {
    payment: result.payment,
    clearedReceivings: result.applied.map((a) => ({ receivingNumber: a.number, applied: a.applied, status: a.status })),
    creditAdded: result.creditAdded,
    // the vendor's credit is the office's, not one location's
    creditBalance: own ? 0 : result.creditBalance,
    chequePending: isCheque(method),
  }, 'Vendor payment recorded');
}));

// Vendor statement: returns vendor summary, receivings, and payment history
r.get('/:id/statement', requirePerm('receiving', 'view'), h(async (req, res) => {
  if (!seesCost(req)) return fail(res, 403, 'Only staff who see cost prices can read a vendor statement');
  if (!isUuid(req.params.id)) return fail(res, 404, 'Vendor not found');
  // staff tied to a location get their location's figures and receivings only, as on the Receivings list
  const own = ownLocation(req);
  const { rows: vRows } = await query(`SELECT v.*, ${totals(own && '$2')} FROM vendors v WHERE v.id=$1`, own ? [req.params.id, own] : [req.params.id]);
  if (!vRows.length) return fail(res, 404, 'Vendor not found');
  const vendor = out(vRows[0]);

  const { rows: receivings } = await query(
    `SELECT id, receiving_number, vendor_invoice_no, received_date, total, paid_amount, status
     FROM receivings WHERE vendor_id=$1 ${own ? 'AND location_id = $2' : ''} ORDER BY received_date DESC, created_at DESC`,
    own ? [vendor.id, own] : [vendor.id],
  );

  // and, from a location, the parts of payments (and of credit) that paid those receivings, each at the amount
  // it paid there: they add up to what the location shows paid. The office gets the payments whole.
  const { rows: payments } = own
    ? await query(
      `SELECT a.id, p.payment_number, p.status, p.cheque_date, round(a.amount - a.reversed, 2) AS amount,
              CASE WHEN a.from_credit THEN ${storeDate('a.created_at')} ELSE p.payment_date END AS payment_date, p.payment_method, p.reference,
              CASE WHEN a.from_credit THEN 'Credit spent on ' || r.receiving_number
                   WHEN p.receiving_id IS DISTINCT FROM a.receiving_id THEN 'Part of a payment, on ' || r.receiving_number
                   ELSE p.notes END AS notes,
              a.created_at, r.receiving_number, a.from_credit
         FROM vendor_payment_allocations a
         JOIN vendor_payments p ON p.id = a.payment_id
         JOIN receivings r ON r.id = a.receiving_id
        WHERE r.vendor_id = $1 AND r.location_id = $2 AND NOT a.to_credit AND a.amount > a.reversed
        ORDER BY CASE WHEN a.from_credit THEN ${storeDate('a.created_at')} ELSE p.payment_date END DESC, a.created_at DESC, a.id`,
      [vendor.id, own],
    )
    : await query(
      `SELECT id, payment_number, amount, payment_date, payment_method, reference, notes, created_at, status, cheque_date
         FROM vendor_payments WHERE vendor_id=$1 ORDER BY payment_date DESC, created_at DESC`,
      [vendor.id],
    );

  // the Pending tab: the open receivings above, and our cheques to this vendor that have not cleared
  ok(res, { vendor, receivings, payments, pendingCheques: await waitingCheques({ vendorId: vendor.id, own }) });
}));

export default r;
