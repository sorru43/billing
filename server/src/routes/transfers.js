import { Router } from 'express';
import { z } from 'zod';
import { query, tx } from '../db.js';
import { requirePerm, can } from '../auth.js';
import { h, ok, fail, validate, paging, pagination, isUuid, likeEscape, isoDate, isIsoDate, conditions } from '../http.js';
import { localDay } from '../balance.js';
import { getSetting } from '../settings.js';
import { moveStock } from '../stock.js';
import { transferPdf } from '../pdf.js';
import { loadMatrix } from './matrices.js';
import { ownLocation } from '../locationScope.js';
import { activeUserOptions } from './users.js';

// Stock transfers between two locations (Module 8). The stock leaves one location and arrives at the
// other in the same transaction, never taking the source below zero. Staff tied to a location
// (users.location_id) only move stock in or out of their own and only see those transfers. Cancelling
// puts the stock back, admin only, and only while it is still at the destination.
// With Settings → Inventory "Transfers need Dispatched / Received" on, routes/transferSteps.js (mounted
// first) saves new transfers as a draft or dispatched and takes them through receipt; the list, the
// transfer and its slip here serve both kinds.
const r = Router();
export const isAdmin = (req) => req.user.user_type === 1;
export const notFound = (res) => fail(res, 404, 'Transfer not found');

export const schema = z.object({
  fromLocationId: z.string({ message: 'Choose where the stock comes from' }).uuid('Choose where the stock comes from'),
  toLocationId: z.string({ message: 'Choose where the stock goes' }).uuid('Choose where the stock goes'),
  transferDate: isoDate.optional().or(z.literal('')).transform((v) => v || null),
  notes: z.string().trim().max(2000).default(''),
  items: z
    .array(z.object({
      productId: z.string().uuid('Select a product'),
      quantity: z.coerce.number().int('Whole numbers only').min(1, 'At least 1').max(1e6),
    }))
    .min(1, 'Add at least one product')
    .max(500, 'At most 500 lines per transfer'),
}).refine((b) => b.fromLocationId !== b.toLocationId, { message: 'From and To must be different locations', path: ['toLocationId'] });

const SELECT = `
  SELECT t.*, f.name AS from_name, f.code AS from_code, tl.name AS to_name, tl.code AS to_code,
         trim(concat(cu.first_name, ' ', cu.last_name)) AS created_by_name,
         trim(concat(xu.first_name, ' ', xu.last_name)) AS cancelled_by_name,
         trim(concat(du.first_name, ' ', du.last_name)) AS dispatched_by_name,
         trim(concat(ru.first_name, ' ', ru.last_name)) AS received_by_name,
         trim(concat(su.first_name, ' ', su.last_name)) AS resolved_by_name
    FROM stock_transfers t
    JOIN locations f ON f.id = t.from_location_id
    JOIN locations tl ON tl.id = t.to_location_id
    LEFT JOIN users cu ON cu.id = t.created_by
    LEFT JOIN users xu ON xu.id = t.cancelled_by
    LEFT JOIN users du ON du.id = t.dispatched_by
    LEFT JOIN users ru ON ru.id = t.received_by
    LEFT JOIN users su ON su.id = t.resolved_by`;

// completed: a one-step transfer. Two-step ones go draft → dispatched (in transit) → received.
export const TRANSFER_STATUS_NAMES = { draft: 'Draft', dispatched: 'In transit', received: 'Received', completed: 'Completed', cancelled: 'Cancelled' };
export const TRANSFER_STATUSES = Object.keys(TRANSFER_STATUS_NAMES);

const day = (d) => (d ? String(d).slice(0, 10) : null);
const out = (t) => ({
  id: t.id,
  transferNumber: t.transfer_number,
  fromLocationId: t.from_location_id,
  fromName: t.from_name,
  toLocationId: t.to_location_id,
  toName: t.to_name,
  transferDate: day(t.transfer_date),
  totalQty: t.total_qty,
  lineCount: Array.isArray(t.items) ? t.items.length : 0,
  status: t.status,
  notes: t.notes,
  createdById: t.created_by,
  createdByName: t.created_by_name || '',
  createdAt: t.created_at,
  cancelledByName: t.cancelled_by_name || '',
  cancelledAt: t.cancelled_at,
  cancelReason: t.cancel_reason || '',
  // two-step transfers: draft → dispatched (in transit) → received, and what a short receipt left open
  dispatchedByName: t.dispatched_by_name || '',
  dispatchedAt: t.dispatched_at,
  receivedByName: t.received_by_name || '',
  receivedAt: t.received_at,
  receiveNote: t.receive_note || '',
  shortQty: t.short_qty,
  discrepancy: t.discrepancy,
  resolvedByName: t.resolved_by_name || '',
  resolvedAt: t.resolved_at,
  resolveNote: t.resolve_note || '',
});
export const fullOut = (t) => ({ ...out(t), items: t.items });

// A transfer the user may see, or null.
export async function loadTransfer(req, id, db = { query }, lock = false) {
  if (!isUuid(id)) return null;
  const t = (await db.query(lock ? `SELECT * FROM stock_transfers WHERE id = $1 FOR UPDATE` : `${SELECT} WHERE t.id = $1`, [id])).rows[0];
  if (!t) return null;
  const own = ownLocation(req);
  if (own && t.from_location_id !== own && t.to_location_id !== own) return null;
  return t;
}

// ---- list ---------------------------------------------------------------------------------------------
r.get('/', requirePerm('transfers', 'view'), h(async (req, res) => {
  const { limit, page, offset, search } = paging(req);
  const { add, params, where: whereSql } = conditions();
  const own = ownLocation(req);
  if (own) add('(t.from_location_id = $? OR t.to_location_id = $?)', own);
  if (isUuid(req.query.from)) add('t.from_location_id = $?', req.query.from);
  if (isUuid(req.query.to)) add('t.to_location_id = $?', req.query.to);
  if (isUuid(req.query.location)) add('(t.from_location_id = $? OR t.to_location_id = $?)', req.query.location);
  if (TRANSFER_STATUSES.includes(req.query.status)) add('t.status = $?', req.query.status);
  // short receipts the admin has yet to resolve
  if (req.query.status === 'discrepancy') add('t.discrepancy = $?', 'open');
  if (isUuid(req.query.userId)) add('t.created_by = $?', req.query.userId);
  if (isIsoDate(req.query.dateFrom)) add('t.transfer_date >= $?::date', req.query.dateFrom);
  if (isIsoDate(req.query.dateTo)) add('t.transfer_date <= $?::date', req.query.dateTo);
  if (search) {
    add(`(t.transfer_number ILIKE $? OR t.notes ILIKE $?
          OR EXISTS (SELECT 1 FROM jsonb_array_elements(t.items) it WHERE it->>'name' ILIKE $? OR it->>'barcode' ILIKE $?))`, likeEscape(search));
  }
  const where = whereSql();
  const total = (await query(`SELECT count(*)::int n FROM stock_transfers t ${where}`, params)).rows[0].n;
  const { rows } = await query(`${SELECT} ${where} ORDER BY t.transfer_date DESC, t.created_at DESC LIMIT ${limit} OFFSET ${offset}`, params);
  ok(res, { transfers: rows.map(out), pagination: pagination(total, page, limit) });
}));

// Names for the history's "By" filter (the same list as the stock reports).
r.get('/users', requirePerm('transfers', 'view'), h(async (req, res) => {
  ok(res, await activeUserOptions(ownLocation(req)));
}));

// A tied user may look up the other end of a transfer as well as their own (DECISIONS), but only a
// location that is turned on: a turned-off one takes part in no transfer.
async function lookupProblem(req) {
  if (!isUuid(req.query.locationId)) return [422, 'Choose a location'];
  if (!ownLocation(req)) return null;
  const on = (await query(`SELECT status FROM locations WHERE id = $1`, [req.query.locationId])).rows[0]?.status;
  return on ? null : [422, 'That location is turned off'];
}

// Active matrix items with stock at ?locationId (From), to add by grid on the transfer screen.
r.get('/matrices', h(async (req, res) => {
  if (!can(req, 'transfers', 'create')) return fail(res, 403, 'You do not have permission to do this');
  const problem = await lookupProblem(req);
  if (problem) return fail(res, ...problem);
  const { rows } = await query(
    `SELECT m.id, m.name FROM product_matrices m
      WHERE m.status AND EXISTS (SELECT 1 FROM products p JOIN product_stock s ON s.product_id = p.id AND s.location_id = $1
                                  WHERE p.matrix_id = m.id AND p.status AND s.quantity > 0)
      ORDER BY lower(m.name) LIMIT 1000`,
    [req.query.locationId],
  );
  ok(res, rows);
}));

// What a location holds, for the transfer screen: ?locationId and either ids=a,b (those products),
// categoryId / brandId (every product of it with stock there, to move a whole category at once), or
// matrixId (the matrix grid with each variant's count there).
r.get('/stock', h(async (req, res) => {
  if (!can(req, 'transfers', 'create')) return fail(res, 403, 'You do not have permission to do this');
  const problem = await lookupProblem(req);
  if (problem) return fail(res, ...problem);
  if (req.query.matrixId !== undefined) {
    const m = isUuid(req.query.matrixId) ? await loadMatrix(req.query.matrixId, { locationId: req.query.locationId }) : null;
    if (!m || !m.status) return fail(res, 404, 'Matrix item not found or inactive');
    // only what the grid needs: no prices
    return ok(res, {
      id: m.id, name: m.name, attr1_name: m.attr1_name, attr1_values: m.attr1_values, attr2_name: m.attr2_name, attr2_values: m.attr2_values,
      variants: m.variants.map((v) => ({ id: v.id, name: v.name, barcode: v.barcode, option1: v.option1, option2: v.option2, status: v.status, quantity: v.quantity })),
    });
  }
  if (req.query.ids !== undefined) {
    const ids = String(req.query.ids).split(',').filter(isUuid).slice(0, 500);
    const { rows } = await query(
      `SELECT product_id, quantity FROM product_stock WHERE location_id = $1 AND product_id = ANY($2::uuid[])`,
      [req.query.locationId, ids],
    );
    const have = Object.fromEntries(rows.map((x) => [x.product_id, x.quantity]));
    return ok(res, Object.fromEntries(ids.map((id) => [id, have[id] ?? 0])));
  }
  const f = conditions(['s.location_id = $1', 's.quantity > 0', 'p.status'], [req.query.locationId]);
  if (isUuid(req.query.categoryId)) f.add('p.category_id = $?', req.query.categoryId);
  if (isUuid(req.query.brandId)) f.add('p.brand_id = $?', req.query.brandId);
  if (f.params.length === 1) return fail(res, 422, 'Choose a category or a brand');
  const { rows } = await query(
    `SELECT p.id, p.name, p.barcode, s.quantity FROM product_stock s JOIN products p ON p.id = s.product_id
      ${f.where()} ORDER BY lower(p.name) LIMIT 500`,
    f.params,
  );
  ok(res, rows.map((p) => ({ id: p.id, name: p.name, barcode: p.barcode || '', available: p.quantity })));
}));

r.get('/:id', requirePerm('transfers', 'view'), h(async (req, res) => {
  const t = await loadTransfer(req, req.params.id);
  if (!t) return notFound(res);
  ok(res, fullOut(t));
}));

r.get('/:id/pdf', requirePerm('transfers', 'view'), h(async (req, res) => {
  const t = await loadTransfer(req, req.params.id);
  if (!t) return notFound(res);
  const [company, from, to] = await Promise.all([
    getSetting('company'),
    query(`SELECT * FROM locations WHERE id = $1`, [t.from_location_id]),
    query(`SELECT * FROM locations WHERE id = $1`, [t.to_location_id]),
  ]);
  const pdf = await transferPdf(fullOut(t), from.rows[0], to.rows[0], company || {});
  res.set({ 'Content-Type': 'application/pdf', 'Content-Disposition': `inline; filename="${t.transfer_number}.pdf"`, 'Cache-Control': 'no-store' });
  res.send(pdf);
}));

// ---- create ---------------------------------------------------------------------------------------------
r.post('/', requirePerm('transfers', 'create'), h(async (req, res) => {
  const b = validate(schema, req.body, res);
  if (!b) return;
  const own = ownLocation(req);
  if (own && b.fromLocationId !== own && b.toLocationId !== own) {
    return fail(res, 403, 'You can only move stock in or out of your own location');
  }
  if (b.transferDate && b.transferDate > localDay()) return fail(res, 422, 'Please fix the highlighted fields', { transferDate: "The date can't be in the future" });
  // the same product on two lines is one line
  const qty = new Map();
  b.items.forEach((it) => qty.set(it.productId, (qty.get(it.productId) || 0) + it.quantity));
  const ids = [...qty.keys()].sort();
  const result = await tx(async (client) => {
    const locs = (await client.query(`SELECT id, name, status FROM locations WHERE id = ANY($1::uuid[])`, [[b.fromLocationId, b.toLocationId]])).rows;
    const from = locs.find((l) => l.id === b.fromLocationId);
    const to = locs.find((l) => l.id === b.toLocationId);
    const errors = {};
    if (!from || !from.status) errors.fromLocationId = 'Choose a location that is turned on';
    if (!to || !to.status) errors.toLocationId = 'Choose a location that is turned on';
    if (Object.keys(errors).length) return { errors };
    // products first, sorted by id (the order every stock change locks in), then what the source holds
    const products = (await client.query(
      `SELECT p.id, p.name, p.barcode, c.name AS category FROM products p LEFT JOIN categories c ON c.id = p.category_id
        WHERE p.id = ANY($1::uuid[]) ORDER BY p.id FOR UPDATE OF p`,
      [ids],
    )).rows;
    const byId = new Map(products.map((p) => [p.id, p]));
    const have = new Map((await client.query(
      `SELECT product_id, quantity FROM product_stock WHERE location_id = $1 AND product_id = ANY($2::uuid[]) ORDER BY product_id FOR UPDATE`,
      [from.id, ids],
    )).rows.map((x) => [x.product_id, x.quantity]));
    b.items.forEach((it, i) => {
      const p = byId.get(it.productId);
      if (!p) errors[`items.${i}.productId`] = 'Product not found';
      else if ((have.get(p.id) || 0) < qty.get(p.id)) {
        errors[`items.${i}.quantity`] = `Only ${Math.max(have.get(p.id) || 0, 0)} of "${p.name}" at ${from.name}`;
      }
    });
    if (Object.keys(errors).length) return { errors };
    const items = ids.map((id) => {
      const p = byId.get(id);
      return { productId: id, name: p.name, barcode: p.barcode || '', category: p.category || '', quantity: qty.get(id) };
    });
    const totalQty = items.reduce((a, it) => a + it.quantity, 0);
    const { rows } = await client.query(
      `INSERT INTO stock_transfers (transfer_number, from_location_id, to_location_id, transfer_date, items, total_qty, notes, created_by)
       VALUES ('TRF_' || lpad(nextval('transfer_number_seq')::text, 6, '0'), $1, $2, coalesce($3::date, CURRENT_DATE), $4, $5, $6, $7)
       RETURNING id, transfer_number`,
      [from.id, to.id, b.transferDate, JSON.stringify(items), totalQty, b.notes, req.user.id],
    );
    const ref = { type: 'transfer', id: rows[0].id, number: rows[0].transfer_number };
    for (const it of items) {
      await moveStock(client, { productId: it.productId, locationId: from.id, delta: -it.quantity, reason: 'transfer_out', ref, userId: req.user.id });
      await moveStock(client, { productId: it.productId, locationId: to.id, delta: it.quantity, reason: 'transfer_in', ref, userId: req.user.id });
    }
    return { id: rows[0].id, number: rows[0].transfer_number, from: from.name, to: to.name, totalQty };
  });
  if (result.errors) return fail(res, 422, 'Please fix the highlighted fields', result.errors);
  const t = await loadTransfer(req, result.id);
  ok(res, fullOut(t), `${result.number}: ${result.totalQty} unit${result.totalQty === 1 ? '' : 's'} moved from ${result.from} to ${result.to}`, 201);
}));

// ---- cancel ---------------------------------------------------------------------------------------------
// Stock goes back only to a sender that is turned on: at a turned-off one no stock screen would show it.
// What to say when the sender of `t` is off, else null.
export async function senderOff(client, t) {
  const from = (await client.query(`SELECT name, status FROM locations WHERE id = $1`, [t.from_location_id])).rows[0];
  return from.status ? null : `${from.name} is turned off: turn it back on first, so the stock can go back there`;
}

r.post('/:id/cancel', h(async (req, res) => {
  if (!isAdmin(req)) return fail(res, 403, 'Only an admin can cancel a transfer');
  const reason = String(req.body?.reason ?? '').trim().slice(0, 500);
  const result = await tx(async (client) => {
    const t = await loadTransfer(req, req.params.id, client, true);
    if (!t) return { status: 404, message: 'Transfer not found' };
    if (t.status !== 'completed') return { status: 409, message: `Transfer ${t.transfer_number} is already cancelled` };
    const off = await senderOff(client, t);
    if (off) return { status: 422, message: off };
    const ids = t.items.map((it) => it.productId).sort();
    // A product deleted since has no stock left to bring back; its line is skipped.
    const alive = new Set((await client.query(`SELECT id FROM products WHERE id = ANY($1::uuid[]) ORDER BY id FOR UPDATE`, [ids])).rows.map((x) => x.id));
    const items = t.items.filter((it) => alive.has(it.productId));
    const have = new Map((await client.query(
      `SELECT product_id, quantity FROM product_stock WHERE location_id = $1 AND product_id = ANY($2::uuid[]) ORDER BY product_id FOR UPDATE`,
      [t.to_location_id, ids],
    )).rows.map((x) => [x.product_id, x.quantity]));
    const short = items.filter((it) => (have.get(it.productId) || 0) < it.quantity);
    if (short.length) {
      const to = (await client.query(`SELECT name FROM locations WHERE id = $1`, [t.to_location_id])).rows[0].name;
      const list = short.slice(0, 5).map((it) => `${it.name} (${Math.max(have.get(it.productId) || 0, 0)} of ${it.quantity})`).join(', ');
      return { status: 422, message: `Some of the stock has left ${to} since: ${list}${short.length > 5 ? '…' : ''}. Move it back first.` };
    }
    const ref = { type: 'transfer', id: t.id, number: t.transfer_number };
    for (const it of items) {
      await moveStock(client, { productId: it.productId, locationId: t.to_location_id, delta: -it.quantity, reason: 'transfer_cancel', ref, userId: req.user.id });
      await moveStock(client, { productId: it.productId, locationId: t.from_location_id, delta: it.quantity, reason: 'transfer_cancel', ref, userId: req.user.id });
    }
    await client.query(
      `UPDATE stock_transfers SET status = 'cancelled', cancelled_by = $1, cancelled_at = now(), cancel_reason = $2 WHERE id = $3`,
      [req.user.id, reason, t.id],
    );
    return { id: t.id, number: t.transfer_number };
  });
  if (!result.id) return fail(res, result.status, result.message);
  ok(res, fullOut(await loadTransfer(req, result.id)), `${result.number} cancelled: the stock is back where it came from`);
}));

export default r;
