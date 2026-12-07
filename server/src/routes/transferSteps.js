import { Router } from 'express';
import { z } from 'zod';
import { query, tx } from '../db.js';
import { requirePerm } from '../auth.js';
import { h, ok, fail, validate, isUuid } from '../http.js';
import { localDay } from '../balance.js';
import { getSetting } from '../settings.js';
import { moveStock, recordInHistory } from '../stock.js';
import { ownLocation } from '../locationScope.js';
import { schema, loadTransfer, fullOut, notFound, isAdmin, senderOff } from './transfers.js';
import { transferNotices } from '../reminders.js';

// Two-step transfers (REQ-18.07 to 18.12), for Settings → Inventory "Transfers need Dispatched /
// Received". A transfer is built like a cart and saved as a draft or dispatched. Dispatched takes the
// stock off the sender; until it is received the units are at neither location. The receiver says what
// arrived per line; a short receipt is a discrepancy the admin resolves by sending the missing units back
// to the sender or writing them off. After dispatch and before receipt only the admin cancels.
// Staff tied to a location dispatch only from it and receive only at it.
// Mounted before routes/transfers.js on the same path: with the setting off a new transfer falls through
// to the one-step route there, and so does cancelling a one-step transfer. A transfer already saved as a
// draft or dispatched finishes its steps whatever the setting says now.
const r = Router();

const twoStep = async () => (await getSetting('inventory')).twoStepTransfers === true;
const units = (n) => `${n} unit${n === 1 ? '' : 's'}`;
const fieldErrors = (res, errors) => fail(res, 422, 'Please fix the highlighted fields', errors);
const refOf = (t) => ({ type: 'transfer', id: t.id, number: t.transfer_number });
const note = (max = 500) => z.string().trim().max(max).default('');

// Saves a draft, or dispatches: a new transfer, or `existing` (a locked draft row) with the lines in `b`.
// Returns { id, number, ... } or { status, message } / { errors }.
async function saveTransfer(client, req, b, { existing = null, dispatch }) {
  const own = ownLocation(req);
  if (own && b.fromLocationId !== own && b.toLocationId !== own) {
    return { status: 403, message: 'You can only move stock in or out of your own location' };
  }
  if (dispatch && own && b.fromLocationId !== own) return { status: 403, message: 'You can only dispatch stock from your own location' };
  if (b.transferDate && b.transferDate > localDay()) return { errors: { transferDate: "The date can't be in the future" } };
  const locs = (await client.query(`SELECT id, name, status FROM locations WHERE id = ANY($1::uuid[])`, [[b.fromLocationId, b.toLocationId]])).rows;
  const from = locs.find((l) => l.id === b.fromLocationId);
  const to = locs.find((l) => l.id === b.toLocationId);
  const errors = {};
  if (!from || !from.status) errors.fromLocationId = 'Choose a location that is turned on';
  if (!to || !to.status) errors.toLocationId = 'Choose a location that is turned on';
  if (Object.keys(errors).length) return { errors };
  // the same product on two lines is one line
  const qty = new Map();
  b.items.forEach((it) => qty.set(it.productId, (qty.get(it.productId) || 0) + it.quantity));
  const ids = [...qty.keys()].sort();
  // products first, sorted by id (the order every stock change locks in), then what the sender holds
  const products = (await client.query(
    `SELECT p.id, p.name, p.barcode, c.name AS category FROM products p LEFT JOIN categories c ON c.id = p.category_id
      WHERE p.id = ANY($1::uuid[]) ORDER BY p.id ${dispatch ? 'FOR UPDATE OF p' : ''}`,
    [ids],
  )).rows;
  const byId = new Map(products.map((p) => [p.id, p]));
  const have = dispatch
    ? new Map((await client.query(
      `SELECT product_id, quantity FROM product_stock WHERE location_id = $1 AND product_id = ANY($2::uuid[]) ORDER BY product_id FOR UPDATE`,
      [from.id, ids],
    )).rows.map((x) => [x.product_id, x.quantity]))
    : null;
  b.items.forEach((it, i) => {
    const p = byId.get(it.productId);
    if (!p) errors[`items.${i}.productId`] = 'Product not found';
    // a draft holds nothing back: what the sender has is checked when it is dispatched
    else if (have && (have.get(p.id) || 0) < qty.get(p.id)) {
      errors[`items.${i}.quantity`] = `Only ${Math.max(have.get(p.id) || 0, 0)} of "${p.name}" at ${from.name}`;
    }
  });
  if (Object.keys(errors).length) return { errors };
  const items = ids.map((id) => {
    const p = byId.get(id);
    return { productId: id, name: p.name, barcode: p.barcode || '', category: p.category || '', quantity: qty.get(id) };
  });
  const totalQty = items.reduce((a, it) => a + it.quantity, 0);
  // A draft dispatched later is dated the day it leaves. The edit screen sends back the date it loaded:
  // the draft's own date coming back with a dispatch is not a date somebody chose for it.
  const drafted = existing ? String(existing.transfer_date).slice(0, 10) : null;
  const typed = dispatch && b.transferDate === drafted ? null : b.transferDate;
  const date = typed || (dispatch || !existing ? localDay() : drafted);
  const status = dispatch ? 'dispatched' : 'draft';
  const { rows } = existing
    ? await client.query(
      `UPDATE stock_transfers SET from_location_id = $1, to_location_id = $2, transfer_date = $3::date, items = $4, total_qty = $5, notes = $6,
              status = $7, dispatched_by = $8, dispatched_at = CASE WHEN $8::uuid IS NULL THEN NULL ELSE now() END
        WHERE id = $9 RETURNING id, transfer_number`,
      [from.id, to.id, date, JSON.stringify(items), totalQty, b.notes, status, dispatch ? req.user.id : null, existing.id],
    )
    : await client.query(
      `INSERT INTO stock_transfers (transfer_number, from_location_id, to_location_id, transfer_date, items, total_qty, notes, created_by,
                                    status, dispatched_by, dispatched_at)
       VALUES ('TRF_' || lpad(nextval('transfer_number_seq')::text, 6, '0'), $1, $2, $3::date, $4, $5, $6, $7,
               $8, $9, CASE WHEN $9::uuid IS NULL THEN NULL ELSE now() END)
       RETURNING id, transfer_number`,
      [from.id, to.id, date, JSON.stringify(items), totalQty, b.notes, req.user.id, status, dispatch ? req.user.id : null],
    );
  if (dispatch) {
    for (const it of items) {
      await moveStock(client, { productId: it.productId, locationId: from.id, delta: -it.quantity, reason: 'transfer_dispatch', ref: refOf(rows[0]), userId: req.user.id });
    }
  }
  return { id: rows[0].id, number: rows[0].transfer_number, from: from.name, to: to.name, totalQty, dispatched: dispatch };
}

const savedMessage = (x) => (x.dispatched
  ? `${x.number}: ${units(x.totalQty)} dispatched from ${x.from}, on the way to ${x.to}`
  : `${x.number} saved as a draft: nothing has moved yet`);

async function answer(req, res, result, message, status = 200) {
  if (result.errors) return fieldErrors(res, result.errors);
  if (result.status) return fail(res, result.status, result.message);
  ok(res, fullOut(await loadTransfer(req, result.id)), message, status);
}

// A draft, locked; or why not. `change`: to rewrite or discard it. Staff tied to a location do that to
// the drafts their own location sends and to the ones they made themselves (a request for stock), not to
// a draft the other end prepared.
async function lockedDraft(client, req, id, { change = false } = {}) {
  const t = await loadTransfer(req, id, client, true);
  if (!t) return { status: 404, message: 'Transfer not found' };
  if (t.status !== 'draft') return { status: 409, message: `${t.transfer_number} is no longer a draft` };
  const own = ownLocation(req);
  if (change && own && own !== t.from_location_id && t.created_by !== req.user.id) {
    const from = (await client.query(`SELECT name FROM locations WHERE id = $1`, [t.from_location_id])).rows[0]?.name || 'the sending location';
    return { status: 403, message: `${t.transfer_number} was prepared at ${from}: only staff there or an admin can change or discard it` };
  }
  return { t };
}

// ---- what waits for this user ------------------------------------------------------------------------
// The count on the Transfers menu entry and the notices on the Transfers page; the bell shows the same
// items among its reminders (reminders.js).
r.get('/notifications', requirePerm('transfers', 'view'), h(async (req, res) => {
  ok(res, { items: await transferNotices(req) });
}));

// ---- draft or dispatch -------------------------------------------------------------------------------
// body.status: 'draft', or 'dispatched' (the default)
const wantsDraft = (req) => req.body?.status === 'draft';

r.post('/', requirePerm('transfers', 'create'), h(async (req, res, next) => {
  if (!(await twoStep())) {
    if (wantsDraft(req)) return fieldErrors(res, { status: 'Drafts need "Transfers need Dispatched / Received" turned on in Settings → Inventory' });
    return next();
  }
  const b = validate(schema, req.body, res);
  if (!b) return;
  const result = await tx((client) => saveTransfer(client, req, b, { dispatch: !wantsDraft(req) }));
  await answer(req, res, result, result.id && savedMessage(result), 201);
}));

// Change a draft, or change and dispatch it in one go.
r.put('/:id', requirePerm('transfers', 'create'), h(async (req, res) => {
  const b = validate(schema, req.body, res);
  if (!b) return;
  const result = await tx(async (client) => {
    const draft = await lockedDraft(client, req, req.params.id, { change: true });
    return draft.t ? saveTransfer(client, req, b, { existing: draft.t, dispatch: !wantsDraft(req) }) : draft;
  });
  await answer(req, res, result, result.id && savedMessage(result));
}));

// Dispatch a draft as it stands.
r.post('/:id/dispatch', requirePerm('transfers', 'create'), h(async (req, res) => {
  const result = await tx(async (client) => {
    const draft = await lockedDraft(client, req, req.params.id);
    if (!draft.t) return draft;
    const t = draft.t;
    const b = {
      fromLocationId: t.from_location_id, toLocationId: t.to_location_id, transferDate: null, notes: t.notes,
      items: t.items.map((it) => ({ productId: it.productId, quantity: it.quantity })),
    };
    const saved = await saveTransfer(client, req, b, { existing: t, dispatch: true });
    // the draft's own screen has no lines to mark: say what is wrong in one message
    return saved.errors ? { status: 422, message: Object.values(saved.errors).join('; ') } : saved;
  });
  await answer(req, res, result, result.id && savedMessage(result));
}));

r.delete('/:id', requirePerm('transfers', 'create'), h(async (req, res) => {
  const result = await tx(async (client) => {
    const draft = await lockedDraft(client, req, req.params.id, { change: true });
    if (!draft.t) return draft;
    await client.query(`DELETE FROM stock_transfers WHERE id = $1`, [draft.t.id]);
    return { number: draft.t.transfer_number };
  });
  if (result.status) return fail(res, result.status, result.message);
  ok(res, null, `${result.number} discarded`);
}));

// ---- receive -----------------------------------------------------------------------------------------
const receiveSchema = z.object({
  lines: z.array(z.object({
    productId: z.string().uuid(),
    received: z.number({ message: 'Type how many arrived' }).int('Whole numbers only').min(0, "It can't be less than 0"),
  })).max(500),
  note: note(),
});

r.post('/:id/receive', requirePerm('transfers', 'create'), h(async (req, res) => {
  const b = validate(receiveSchema, req.body, res);
  if (!b) return;
  const own = ownLocation(req);
  const result = await tx(async (client) => {
    const t = await loadTransfer(req, req.params.id, client, true);
    if (!t) return { status: 404, message: 'Transfer not found' };
    const to = (await client.query(`SELECT name, status FROM locations WHERE id = $1`, [t.to_location_id])).rows[0];
    if (own && own !== t.to_location_id) return { status: 403, message: `Only staff at ${to.name} or an admin can receive this transfer` };
    if (t.status !== 'dispatched') {
      return { status: 409, message: t.status === 'draft' ? `${t.transfer_number} has not been dispatched yet` : `${t.transfer_number} is already ${t.status}` };
    }
    if (!to.status) return { status: 422, message: `${to.name} is turned off: an admin can cancel the transfer to bring the stock back` };
    const arrived = new Map(b.lines.map((l) => [l.productId, l.received]));
    const errors = {};
    t.items.forEach((it, i) => {
      const n = arrived.get(it.productId);
      if (n === undefined) errors[`lines.${i}.received`] = 'Type how many arrived';
      else if (n > it.quantity) errors[`lines.${i}.received`] = `Only ${it.quantity} were sent: more can't be received`;
    });
    const short = t.items.reduce((a, it) => a + it.quantity - (arrived.get(it.productId) ?? it.quantity), 0);
    if (!Object.keys(errors).length && short > 0 && !b.note) errors.note = `${units(short)} short: say what is missing`;
    if (Object.keys(errors).length) return { errors };
    const ids = t.items.map((it) => it.productId).sort();
    await client.query(`SELECT id FROM products WHERE id = ANY($1::uuid[]) ORDER BY id FOR UPDATE`, [ids]);
    const items = t.items.map((it) => ({ ...it, received: arrived.get(it.productId) }));
    // a product deleted while in transit has nowhere to arrive; its line is kept as counted
    for (const it of [...items].sort((x, y) => (x.productId < y.productId ? -1 : 1))) {
      await moveStock(client, { productId: it.productId, locationId: t.to_location_id, delta: it.received, reason: 'transfer_receive', ref: refOf(t), userId: req.user.id });
    }
    await client.query(
      `UPDATE stock_transfers SET status = 'received', received_by = $1, received_at = now(), receive_note = $2, items = $3, short_qty = $4,
              discrepancy = $5 WHERE id = $6`,
      [req.user.id, b.note, JSON.stringify(items), short, short > 0 ? 'open' : null, t.id],
    );
    return { id: t.id, number: t.transfer_number, to: to.name, short, got: t.total_qty - short, sent: t.total_qty };
  });
  const message = result.id && (result.short
    ? `${result.number}: ${result.got} of ${units(result.sent)} received at ${result.to}; ${result.short} short, for the admin to resolve`
    : `${result.number}: ${units(result.sent)} received at ${result.to}`);
  await answer(req, res, result, message);
}));

// ---- a short receipt ---------------------------------------------------------------------------------
const resolveSchema = z.object({
  action: z.enum(['return', 'write_off'], { message: 'Choose send back or write off' }),
  note: z.string({ message: 'Say what was decided' }).trim().min(1, 'Say what was decided').max(500),
});

// The missing units go back to the sender's stock, or are written off: they left the sender when the
// transfer was dispatched, so a write-off moves nothing and is recorded in the sender's history.
r.post('/:id/resolve', h(async (req, res) => {
  if (!isAdmin(req)) return fail(res, 403, 'Only an admin can resolve a short receipt');
  const b = validate(resolveSchema, req.body, res);
  if (!b) return;
  const result = await tx(async (client) => {
    const t = await loadTransfer(req, req.params.id, client, true);
    if (!t) return { status: 404, message: 'Transfer not found' };
    if (t.discrepancy !== 'open') {
      return { status: 409, message: t.discrepancy ? `The short receipt on ${t.transfer_number} is already resolved` : `${t.transfer_number} has no short receipt to resolve` };
    }
    // a write-off moves nothing, so it needs no sender to put stock at
    const off = b.action === 'return' && (await senderOff(client, t));
    if (off) return { status: 422, message: off };
    const missing = t.items.map((it) => ({ ...it, short: it.quantity - it.received })).filter((it) => it.short > 0)
      .sort((x, y) => (x.productId < y.productId ? -1 : 1));
    for (const it of missing) {
      if (b.action === 'return') {
        await moveStock(client, { productId: it.productId, locationId: t.from_location_id, delta: it.short, reason: 'transfer_return', ref: refOf(t), userId: req.user.id, note: b.note });
      } else {
        await recordInHistory(client, {
          productId: it.productId, productName: it.name, locationId: t.from_location_id, reason: 'transfer_write_off', ref: refOf(t), userId: req.user.id,
          note: `${units(it.short)} written off: ${b.note}`,
        });
      }
    }
    await client.query(
      `UPDATE stock_transfers SET discrepancy = $1, resolved_by = $2, resolved_at = now(), resolve_note = $3 WHERE id = $4`,
      [b.action === 'return' ? 'returned' : 'written_off', req.user.id, b.note, t.id],
    );
    const from = (await client.query(`SELECT name FROM locations WHERE id = $1`, [t.from_location_id])).rows[0].name;
    return { id: t.id, number: t.transfer_number, short: t.short_qty, from };
  });
  const message = result.id && (b.action === 'return'
    ? `${result.number}: ${units(result.short)} back in stock at ${result.from}`
    : `${result.number}: ${units(result.short)} written off`);
  await answer(req, res, result, message);
}));

// ---- cancel ------------------------------------------------------------------------------------------
// After dispatch and before receipt: admin only, with a note; the stock goes back to the sender. A
// one-step transfer (completed) is cancelled by routes/transfers.js.
r.post('/:id/cancel', h(async (req, res, next) => {
  if (!isAdmin(req) || !isUuid(req.params.id)) return next();
  const status = (await query(`SELECT status FROM stock_transfers WHERE id = $1`, [req.params.id])).rows[0]?.status;
  if (!['draft', 'dispatched', 'received'].includes(status)) return next();
  const reason = String(req.body?.reason ?? '').trim().slice(0, 500);
  const result = await tx(async (client) => {
    const t = await loadTransfer(req, req.params.id, client, true);
    if (!t) return { status: 404, message: 'Transfer not found' };
    if (t.status === 'draft') return { status: 409, message: `${t.transfer_number} is a draft: discard it instead` };
    if (t.status === 'received') return { status: 409, message: `${t.transfer_number} was received: move the stock back with a new transfer` };
    if (t.status !== 'dispatched') return { status: 409, message: `Transfer ${t.transfer_number} is already cancelled` };
    if (!reason) return { errors: { reason: 'Say why the transfer is cancelled' } };
    const off = await senderOff(client, t);
    if (off) return { status: 422, message: off };
    // A product deleted since has no stock to bring back; moveStock skips it.
    for (const it of [...t.items].sort((x, y) => (x.productId < y.productId ? -1 : 1))) {
      await moveStock(client, { productId: it.productId, locationId: t.from_location_id, delta: it.quantity, reason: 'transfer_cancel', ref: refOf(t), userId: req.user.id, note: reason });
    }
    await client.query(
      `UPDATE stock_transfers SET status = 'cancelled', cancelled_by = $1, cancelled_at = now(), cancel_reason = $2 WHERE id = $3`,
      [req.user.id, reason, t.id],
    );
    return { id: t.id, number: t.transfer_number };
  });
  await answer(req, res, result, result.id && `${result.number} cancelled: the stock is back where it came from`);
}));

export default r;
