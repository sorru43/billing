// Two-step transfers (REQ-18.07 to 18.12): off by default and unchanged while off; on, a transfer is a
// draft or dispatched, the stock is at neither location until it is received, a short receipt is a
// discrepancy the admin sends back or writes off, only the admin cancels after dispatch, staff tied to a
// location dispatch from it and receive at it, the receiving location is told, and two people acting on
// the same transfer at once can't both win.
// Own database billing_autotest_twostep, port 3812.
import { test, before, after, describe } from 'node:test';
import assert from 'node:assert/strict';
import { startServer, Api, ADMIN, expectStatus, today, daysAgo } from '../lib/harness.js';
import * as fx from '../lib/fixtures.js';
import { pdfPages } from '../lib/pdf.js';

let srv;
let admin;
let main;
let wh;
let shop;
let cat;

let seq = 0;
const location = async (extra = {}) => expectStatus(await admin.post('/locations', {
  code: `S${Date.now().toString(36).slice(-4)}${seq++}`.toUpperCase(), name: `Step Loc ${seq}`, type: 'warehouse', canSell: true, ...extra,
}), 201, 'location').data;
const product = async (n, loc) => {
  const name = `Step product ${seq++}`;
  const id = (await fx.product(admin, { name, quantity: 0, categoryId: cat.id })).id;
  if (n) await fx.countAt(admin, id, loc.id, n);
  return { id, name };
};
const at = async (p, loc) =>
  (await srv.db.query(`SELECT quantity FROM product_stock WHERE product_id = $1 AND location_id = $2`, [p.id, loc.id])).rows[0]?.quantity ?? 0;
const total = async (p) => (await srv.db.query(`SELECT quantity FROM products WHERE id = $1`, [p.id])).rows[0].quantity;
// [at the sender, at the receiver, the product's total]
const stock = async (p, from = wh, to = shop) => [await at(p, from), await at(p, to), await total(p)];
const body = (from, to, lines, extra = {}) => ({
  fromLocationId: from.id, toLocationId: to.id, items: lines.map(([p, quantity]) => ({ productId: p.id, quantity })), ...extra,
});
const send = (api, from, to, lines, extra = {}) => api.post('/transfers', body(from, to, lines, extra));
const draft = (api, from, to, lines, extra = {}) => send(api, from, to, lines, { status: 'draft', ...extra });
const dispatched = async (lines, from = wh, to = shop) => expectStatus(await send(admin, from, to, lines), 201, 'dispatch').data;
const receive = (api, t, lines, note) => api.post(`/transfers/${t.id}/receive`, {
  lines: lines.map(([p, received]) => ({ productId: p.id, received })), ...(note === undefined ? {} : { note }),
});
const movements = async (p) => (await srv.db.query(
  `SELECT reason, delta, balance_after, location_id, note FROM stock_movements WHERE product_id = $1 AND ref_type = 'transfer' ORDER BY created_at, delta`, [p.id],
)).rows.map((m) => [m.reason, m.delta, m.balance_after, m.location_id]);
const settings = (patch) => admin.put('/settings/inventory', patch).then((r) => expectStatus(r, 200, 'settings'));
const tie = (api, loc) => srv.db.query(`UPDATE users SET location_id = $1 WHERE username = $2`, [loc.id, api.username]);
const mover = async (loc) => {
  const api = await fx.staff(admin, srv.url, { transfers: { view: true, create: true } });
  if (loc) await tie(api, loc);
  return api;
};
const statusOf = async (t) => (await admin.get(`/transfers/${t.id}`)).data.status;

before(async () => {
  srv = await startServer({ name: 'billing_autotest_twostep', port: 3812 });
  admin = await new Api(srv.url).login(ADMIN.email, ADMIN.password);
  cat = await fx.category(admin);
  main = (await admin.get('/locations/options')).data.find((l) => l.isDefault);
  wh = await location({ name: 'Step Warehouse' });
  shop = await location({ name: 'Step Shop', type: 'shop' });
});
after(async () => {
  await srv?.stop();
});

describe('with the setting off (the default)', () => {
  test('both new settings start off', async () => {
    const s = (await admin.get('/settings/inventory')).data;
    assert.deepEqual([s.twoStepTransfers, s.pricesPerLocation], [false, false]);
  });

  test('a transfer moves the stock at once and is completed, as before', async () => {
    const p = await product(10, wh);
    const r = expectStatus(await send(admin, wh, shop, [[p, 4]]), 201, 'transfer');
    assert.equal(r.data.status, 'completed');
    assert.match(r.message, /4 units moved from Step Warehouse to Step Shop/);
    assert.deepEqual(await stock(p), [6, 4, 10]);
    assert.deepEqual(await movements(p), [['transfer_out', -4, 6, wh.id], ['transfer_in', 4, 4, shop.id]]);
    assert.deepEqual([r.data.dispatchedAt, r.data.receivedAt, r.data.discrepancy, r.data.shortQty], [null, null, null, 0]);
  });

  test('a draft is refused, and a completed transfer has no steps to take', async () => {
    const p = await product(5, wh);
    const r = await draft(admin, wh, shop, [[p, 1]]);
    assert.equal(r.status, 422);
    assert.match(r.body.errors.status, /turned on in Settings/);
    assert.deepEqual(await stock(p), [5, 0, 5]);
    const t = expectStatus(await send(admin, wh, shop, [[p, 1]]), 201).data;
    assert.equal((await receive(admin, t, [[p, 1]])).status, 409);
    assert.equal((await admin.post(`/transfers/${t.id}/dispatch`)).status, 409);
    assert.equal((await admin.put(`/transfers/${t.id}`, body(wh, shop, [[p, 2]]))).status, 409);
    assert.equal((await admin.del(`/transfers/${t.id}`)).status, 409);
    assert.equal((await admin.post(`/transfers/${t.id}/resolve`, { action: 'return', note: 'x' })).status, 409);
    // the admin's cancel of a one-step transfer still puts the stock back in one go
    expectStatus(await admin.post(`/transfers/${t.id}/cancel`, {}), 200, 'cancel');
    assert.deepEqual(await stock(p), [5, 0, 5]);
  });
});

describe('with "Transfers need Dispatched / Received" on', () => {
  before(() => settings({ twoStepTransfers: true }));
  after(() => settings({ twoStepTransfers: false }));

  describe('dispatch', () => {
    test('dispatched takes the stock off the sender; it is at neither location until received', async () => {
      const a = await product(10, wh);
      const b = await product(6, wh);
      const r = expectStatus(await send(admin, wh, shop, [[a, 4], [b, 6], [a, 1]], { notes: 'Weekly refill' }), 201, 'dispatch');
      const t = r.data;
      assert.match(r.message, /^TRF_\d{6}: 11 units dispatched from Step Warehouse, on the way to Step Shop$/);
      assert.deepEqual([t.status, t.totalQty, t.items.length, t.transferDate, t.dispatchedByName], ['dispatched', 11, 2, today(), 'Test Admin']);
      assert.ok(t.dispatchedAt);
      assert.deepEqual(await stock(a), [5, 0, 5], 'the product total drops too: in transit counts nowhere');
      assert.deepEqual(await stock(b), [0, 0, 0]);
      assert.deepEqual(await movements(a), [['transfer_dispatch', -5, 5, wh.id]]);
    });

    test('never more than the sender holds: refused per line and nothing moves', async () => {
      const a = await product(3, wh);
      const b = await product(9, wh);
      const r = await send(admin, wh, shop, [[b, 2], [a, 4]]);
      assert.equal(r.status, 422);
      assert.equal(r.body.errors['items.1.quantity'], `Only 3 of "${a.name}" at Step Warehouse`);
      assert.deepEqual(await stock(b), [9, 0, 9]);
    });

    test('the same checks as a one-step transfer: two locations, turned on, real products, no future date', async () => {
      const a = await product(5, wh);
      const closed = await location({ status: false });
      assert.match((await send(admin, wh, wh, [[a, 1]])).body.errors.toLocationId, /different/);
      assert.equal((await send(admin, wh, closed, [[a, 1]])).body.errors.toLocationId, 'Choose a location that is turned on');
      assert.equal((await send(admin, wh, shop, [[{ id: '00000000-0000-4000-8000-000000000000' }, 1]])).body.errors['items.0.productId'], 'Product not found');
      const tomorrow = new Date(Date.now() + 2 * 86400000).toLocaleDateString('en-CA');
      assert.match((await send(admin, wh, shop, [[a, 1]], { transferDate: tomorrow })).body.errors.transferDate, /future/);
      assert.equal((await send(admin, wh, shop, [])).status, 422);
      assert.deepEqual(await stock(a), [5, 0, 5]);
    });
  });

  describe('drafts', () => {
    test('a draft moves nothing, may ask for more than is there, and can be changed', async () => {
      const a = await product(2, wh);
      const b = await product(8, wh);
      const r = expectStatus(await draft(admin, wh, shop, [[a, 5]], { transferDate: daysAgo(2) }), 201, 'draft');
      const t = r.data;
      assert.match(r.message, /saved as a draft: nothing has moved yet/);
      assert.deepEqual([t.status, t.totalQty, t.dispatchedAt, t.transferDate], ['draft', 5, null, daysAgo(2)]);
      assert.deepEqual(await stock(a), [2, 0, 2]);
      assert.deepEqual(await movements(a), []);
      const changed = expectStatus(await admin.put(`/transfers/${t.id}`, { ...body(wh, main, [[a, 1], [b, 3]], { notes: 'changed' }), status: 'draft' }), 200, 'edit').data;
      assert.deepEqual([changed.status, changed.totalQty, changed.toLocationId, changed.notes, changed.transferNumber, changed.transferDate],
        ['draft', 4, main.id, 'changed', t.transferNumber, daysAgo(2)]);
      assert.deepEqual(await stock(b), [8, 0, 8]);
    });

    test('a draft changed and dispatched from the edit screen is dated the day it leaves, unless another date is typed', async () => {
      const a = await product(9, wh);
      const t = expectStatus(await draft(admin, wh, shop, [[a, 2]], { transferDate: daysAgo(3) }), 201).data;
      // the edit screen sends the draft's own date back
      const sent = expectStatus(await admin.put(`/transfers/${t.id}`, body(wh, shop, [[a, 3]], { transferDate: daysAgo(3) })), 200, 'edit and dispatch').data;
      assert.deepEqual([sent.status, sent.totalQty, sent.transferDate], ['dispatched', 3, today()]);
      const moved = (await srv.db.query(`SELECT created_at::date::text AS day FROM stock_movements WHERE product_id = $1 AND reason = 'transfer_dispatch'`, [a.id])).rows;
      assert.equal(moved.length, 1, 'the stock left once');
      const other = expectStatus(await draft(admin, wh, shop, [[a, 1]], { transferDate: daysAgo(3) }), 201).data;
      const dated = expectStatus(await admin.put(`/transfers/${other.id}`, body(wh, shop, [[a, 1]], { transferDate: daysAgo(1) })), 200, 'another date typed').data;
      assert.deepEqual([dated.status, dated.transferDate], ['dispatched', daysAgo(1)]);
      // saved as a draft again, the date it had stays
      const kept = expectStatus(await draft(admin, wh, shop, [[a, 1]], { transferDate: daysAgo(3) }), 201).data;
      const again = expectStatus(await admin.put(`/transfers/${kept.id}`, { ...body(wh, shop, [[a, 2]], { transferDate: daysAgo(3) }), status: 'draft' }), 200, 'still a draft').data;
      assert.deepEqual([again.status, again.transferDate], ['draft', daysAgo(3)]);
    });

    test('dispatching a draft checks the sender\'s stock then, takes it, and dates it the day it leaves', async () => {
      const a = await product(2, wh);
      const t = expectStatus(await draft(admin, wh, shop, [[a, 5]], { transferDate: daysAgo(3) }), 201).data;
      const short = await admin.post(`/transfers/${t.id}/dispatch`);
      assert.equal(short.status, 422);
      assert.equal(short.message, `Only 2 of "${a.name}" at Step Warehouse`);
      assert.equal(await statusOf(t), 'draft');
      await fx.countAt(admin, a.id, wh.id, 7);
      const sent = expectStatus(await admin.post(`/transfers/${t.id}/dispatch`), 200, 'dispatch').data;
      assert.deepEqual([sent.status, sent.transferDate, sent.transferNumber], ['dispatched', today(), t.transferNumber]);
      assert.deepEqual(await stock(a), [2, 0, 2]);
      assert.equal((await admin.post(`/transfers/${t.id}/dispatch`)).status, 409, 'not twice');
      assert.equal((await admin.put(`/transfers/${t.id}`, body(wh, shop, [[a, 1]]))).status, 409, 'no longer a draft to change');
    });

    test('a draft can be changed and dispatched in one go', async () => {
      const a = await product(6, wh);
      const t = expectStatus(await draft(admin, wh, shop, [[a, 1]]), 201).data;
      const sent = expectStatus(await admin.put(`/transfers/${t.id}`, body(wh, shop, [[a, 4]])), 200, 'save and dispatch').data;
      assert.deepEqual([sent.status, sent.totalQty], ['dispatched', 4]);
      assert.deepEqual(await stock(a), [2, 0, 2]);
    });

    test('a draft is discarded; anything dispatched is not', async () => {
      const a = await product(6, wh);
      const t = expectStatus(await draft(admin, wh, shop, [[a, 1]]), 201).data;
      const r = expectStatus(await admin.del(`/transfers/${t.id}`), 200, 'discard');
      assert.equal(r.message, `${t.transferNumber} discarded`);
      assert.equal((await admin.get(`/transfers/${t.id}`)).status, 404);
      const sent = await dispatched([[a, 2]]);
      const no = await admin.del(`/transfers/${sent.id}`);
      assert.equal(no.status, 409);
      assert.match(no.message, /no longer a draft/);
      assert.deepEqual(await stock(a), [4, 0, 4]);
    });
  });

  describe('receive', () => {
    test('received in full: the stock arrives at the receiver and the total is whole again', async () => {
      const a = await product(10, wh);
      const b = await product(3, wh);
      const t = await dispatched([[a, 4], [b, 3]]);
      const r = expectStatus(await receive(admin, t, [[a, 4], [b, 3]]), 200, 'receive');
      assert.equal(r.message, `${t.transferNumber}: 7 units received at Step Shop`);
      assert.deepEqual([r.data.status, r.data.shortQty, r.data.discrepancy, r.data.receivedByName], ['received', 0, null, 'Test Admin']);
      assert.deepEqual(r.data.items.map((it) => it.received).sort(), [3, 4]);
      assert.deepEqual(await stock(a), [6, 4, 10]);
      assert.deepEqual(await movements(a), [['transfer_dispatch', -4, 6, wh.id], ['transfer_receive', 4, 4, shop.id]]);
      assert.equal((await receive(admin, t, [[a, 4], [b, 3]])).status, 409, 'not twice');
      assert.deepEqual(await stock(a), [6, 4, 10]);
    });

    test('every line needs a count; more than was sent is refused; a short receipt needs a note', async () => {
      const a = await product(10, wh);
      const b = await product(5, wh);
      const t = await dispatched([[a, 4], [b, 2]]);
      const lineOf = (p) => t.items.findIndex((it) => it.productId === p.id);
      assert.equal((await receive(admin, t, [[a, 4]])).body.errors[`lines.${lineOf(b)}.received`], 'Type how many arrived');
      assert.equal((await receive(admin, t, [[a, 5], [b, 2]])).body.errors[`lines.${lineOf(a)}.received`], "Only 4 were sent: more can't be received");
      assert.equal((await receive(admin, t, [[a, -1], [b, 2]])).status, 422);
      assert.equal((await receive(admin, t, [[a, 1.5], [b, 2]])).status, 422);
      assert.equal((await receive(admin, t, [[a, 3], [b, 0]])).body.errors.note, '3 units short: say what is missing');
      assert.equal((await receive(admin, t, [[a, 3], [b, 0]], '   ')).body.errors.note, '3 units short: say what is missing');
      assert.equal(await statusOf(t), 'dispatched');
      assert.deepEqual(await stock(a), [6, 0, 6]);
    });

    test('a draft can\'t be received, and a turned-off receiver takes nothing', async () => {
      const a = await product(10, wh);
      const t = expectStatus(await draft(admin, wh, shop, [[a, 2]]), 201).data;
      const early = await receive(admin, t, [[a, 2]]);
      assert.equal(early.status, 409);
      assert.match(early.message, /has not been dispatched yet/);
      const closing = await location({ name: `Step Closing ${seq}` });
      const sent = await dispatched([[a, 3]], wh, closing);
      expectStatus(await admin.patch(`/locations/${closing.id}/status`, { status: false }), 200, 'turn off');
      const off = await receive(admin, sent, [[a, 3]]);
      assert.equal(off.status, 422);
      assert.match(off.message, /is turned off: an admin can cancel the transfer to bring the stock back/);
      expectStatus(await admin.post(`/transfers/${sent.id}/cancel`, { reason: 'shop closed' }), 200, 'cancel');
      assert.equal(await at(a, wh), 10);
    });
  });

  describe('a short receipt', () => {
    // 10 at the warehouse, 6 sent, 4 arrive
    const shortOne = async () => {
      const p = await product(10, wh);
      const t = await dispatched([[p, 6]]);
      const r = expectStatus(await receive(admin, t, [[p, 4]], '2 boxes crushed'), 200, 'short receipt');
      return { p, t, r };
    };

    test('what arrived is in stock, the rest is a discrepancy: at neither location until the admin decides', async () => {
      const { p, t, r } = await shortOne();
      assert.equal(r.message, `${t.transferNumber}: 4 of 6 units received at Step Shop; 2 short, for the admin to resolve`);
      assert.deepEqual([r.data.status, r.data.shortQty, r.data.discrepancy, r.data.receiveNote], ['received', 2, 'open', '2 boxes crushed']);
      assert.deepEqual([r.data.items[0].quantity, r.data.items[0].received], [6, 4]);
      assert.deepEqual(await stock(p), [4, 4, 8]);
    });

    test('sent back: the missing units are in the sender\'s stock again', async () => {
      const { p, t } = await shortOne();
      const r = expectStatus(await admin.post(`/transfers/${t.id}/resolve`, { action: 'return', note: 'Driver brought them back' }), 200, 'return');
      assert.equal(r.message, `${t.transferNumber}: 2 units back in stock at Step Warehouse`);
      assert.deepEqual([r.data.discrepancy, r.data.resolveNote, r.data.resolvedByName, r.data.status], ['returned', 'Driver brought them back', 'Test Admin', 'received']);
      assert.deepEqual(await stock(p), [6, 4, 10]);
      assert.deepEqual(await movements(p), [
        ['transfer_dispatch', -6, 4, wh.id], ['transfer_receive', 4, 4, shop.id], ['transfer_return', 2, 6, wh.id],
      ]);
      const again = await admin.post(`/transfers/${t.id}/resolve`, { action: 'write_off', note: 'again' });
      assert.equal(again.status, 409);
      assert.match(again.message, /already resolved/);
      assert.deepEqual(await stock(p), [6, 4, 10]);
    });

    test('written off: no stock comes back, and the sender\'s history says how many were lost and why', async () => {
      const { p, t } = await shortOne();
      const r = expectStatus(await admin.post(`/transfers/${t.id}/resolve`, { action: 'write_off', note: 'Damaged beyond sale' }), 200, 'write off');
      assert.equal(r.message, `${t.transferNumber}: 2 units written off`);
      assert.equal(r.data.discrepancy, 'written_off');
      assert.deepEqual(await stock(p), [4, 4, 8]);
      const last = (await srv.db.query(
        `SELECT reason, delta, balance_after, location_id, note, ref_number FROM stock_movements WHERE product_id = $1 ORDER BY created_at DESC LIMIT 1`, [p.id],
      )).rows[0];
      assert.deepEqual(last, { reason: 'transfer_write_off', delta: 0, balance_after: 4, location_id: wh.id, note: '2 units written off: Damaged beyond sale', ref_number: t.transferNumber });
      const mismatched = (await srv.db.query(
        `SELECT p.id FROM products p LEFT JOIN product_stock s ON s.product_id = p.id WHERE p.id = $1 GROUP BY p.id HAVING p.quantity <> coalesce(sum(s.quantity), 0)`, [p.id],
      )).rows;
      assert.equal(mismatched.length, 0, 'the total still equals the locations added up');
    });

    test('only the admin resolves, with a note and one of the two choices', async () => {
      const { p, t } = await shortOne();
      const staff = await mover();
      const refused = await staff.post(`/transfers/${t.id}/resolve`, { action: 'return', note: 'x' });
      assert.equal(refused.status, 403);
      assert.equal(refused.message, 'Only an admin can resolve a short receipt');
      assert.equal((await admin.post(`/transfers/${t.id}/resolve`, { action: 'return', note: ' ' })).body.errors.note, 'Say what was decided');
      assert.equal((await admin.post(`/transfers/${t.id}/resolve`, { action: 'lose', note: 'x' })).status, 422);
      assert.deepEqual(await stock(p), [4, 4, 8]);
      const whole = await dispatched([[p, 1]]);
      expectStatus(await receive(admin, whole, [[p, 1]]), 200);
      const none = await admin.post(`/transfers/${whole.id}/resolve`, { action: 'return', note: 'x' });
      assert.equal(none.status, 409);
      assert.match(none.message, /no short receipt/);
    });
  });

  describe('cancel after dispatch', () => {
    test('only the admin, with a note: the stock goes back to the sender', async () => {
      const p = await product(10, wh);
      const t = await dispatched([[p, 6]]);
      const staff = await mover();
      const refused = await staff.post(`/transfers/${t.id}/cancel`, { reason: 'changed my mind' });
      assert.equal(refused.status, 403);
      assert.equal(refused.message, 'Only an admin can cancel a transfer');
      assert.equal((await admin.post(`/transfers/${t.id}/cancel`, { reason: '  ' })).body.errors.reason, 'Say why the transfer is cancelled');
      assert.deepEqual(await stock(p), [4, 0, 4]);
      const r = expectStatus(await admin.post(`/transfers/${t.id}/cancel`, { reason: 'Sent to the wrong shop' }), 200, 'cancel');
      assert.match(r.message, /cancelled: the stock is back where it came from/);
      assert.deepEqual([r.data.status, r.data.cancelReason, r.data.cancelledByName], ['cancelled', 'Sent to the wrong shop', 'Test Admin']);
      assert.deepEqual(await stock(p), [10, 0, 10]);
      assert.deepEqual(await movements(p), [['transfer_dispatch', -6, 4, wh.id], ['transfer_cancel', 6, 10, wh.id]]);
      assert.equal((await receive(admin, t, [[p, 6]])).status, 409, 'a cancelled transfer is not received');
      assert.equal((await admin.post(`/transfers/${t.id}/cancel`, { reason: 'again' })).status, 409);
      assert.deepEqual(await stock(p), [10, 0, 10]);
    });

    test('a received transfer and a draft are not cancelled', async () => {
      const p = await product(10, wh);
      const t = await dispatched([[p, 2]]);
      expectStatus(await receive(admin, t, [[p, 2]]), 200);
      const late = await admin.post(`/transfers/${t.id}/cancel`, { reason: 'too late' });
      assert.equal(late.status, 409);
      assert.match(late.message, /was received: move the stock back with a new transfer/);
      const d = expectStatus(await draft(admin, wh, shop, [[p, 1]]), 201).data;
      const r = await admin.post(`/transfers/${d.id}/cancel`, { reason: 'x' });
      assert.equal(r.status, 409);
      assert.match(r.message, /is a draft: discard it instead/);
      assert.deepEqual(await stock(p), [8, 2, 10]);
    });

    test('while the sender is turned off the cancel and the send-back of a short receipt are refused; a write-off still goes through', async () => {
      const src = await location({ name: `Off Sender ${seq}` });
      const p = await product(10, src);
      const onTheWay = await dispatched([[p, 3]], src);
      const short = await dispatched([[p, 4]], src);
      expectStatus(await receive(admin, short, [[p, 1]], 'three missing'), 200, 'short receipt');
      const lost = await dispatched([[p, 2]], src);
      expectStatus(await receive(admin, lost, [[p, 1]], 'one missing'), 200, 'short receipt');
      const OFF = `${src.name} is turned off: turn it back on first, so the stock can go back there`;
      expectStatus(await admin.patch(`/locations/${src.id}/status`, { status: false }), 200, 'turn the sender off');
      try {
        const cancel = await admin.post(`/transfers/${onTheWay.id}/cancel`, { reason: 'Sender closed' });
        assert.deepEqual([cancel.status, cancel.message], [422, OFF]);
        const back = await admin.post(`/transfers/${short.id}/resolve`, { action: 'return', note: 'Found in the van' });
        assert.deepEqual([back.status, back.message], [422, OFF]);
        assert.equal(await statusOf(onTheWay), 'dispatched');
        assert.equal((await admin.get(`/transfers/${short.id}`)).data.discrepancy, 'open');
        assert.equal(await at(p, src), 1, 'nothing went back');
        expectStatus(await admin.post(`/transfers/${lost.id}/resolve`, { action: 'write_off', note: 'Broken' }), 200, 'a write-off moves nothing');
        assert.equal(await at(p, src), 1);
      } finally {
        expectStatus(await admin.patch(`/locations/${src.id}/status`, { status: true }), 200, 'turn the sender on');
      }
      expectStatus(await admin.post(`/transfers/${onTheWay.id}/cancel`, { reason: 'Sender closed' }), 200, 'cancel, turned on again');
      expectStatus(await admin.post(`/transfers/${short.id}/resolve`, { action: 'return', note: 'Found in the van' }), 200, 'send back, turned on again');
      assert.equal(await at(p, src), 7, '1 + the 3 cancelled + the 3 sent back');
    });
  });

  describe('a product with units on the way', () => {
    const REFUSED = (t) => `Units of this are on a transfer that is not finished (${t.transferNumber}). Receive or resolve it first, or turn the product off instead of deleting it.`;

    test('is not deleted while the transfer is dispatched, by the admin or by staff tied elsewhere; once received it is', async () => {
      const p = await product(5, wh);
      const t = await dispatched([[p, 5]]);
      const third = await location();
      const clerk = await fx.staff(admin, srv.url, { products: { view: true, delete: true } });
      await tie(clerk, third);
      for (const api of [admin, clerk]) {
        const r = await api.del(`/products/${p.id}`);
        assert.equal(r.status, 409);
        assert.equal(r.message, REFUSED(t));
      }
      expectStatus(await receive(admin, t, [[p, 5]]), 200, 'receive');
      assert.deepEqual(await stock(p), [0, 5, 5], 'the units arrived');
      assert.equal((await clerk.del(`/products/${p.id}`)).status, 422, 'tied staff: the units are at another location now');
      expectStatus(await admin.del(`/products/${p.id}`), 200, 'the admin deletes it');
    });

    test('is not deleted while a short receipt is open; a draft holds nothing back', async () => {
      const p = await product(6, wh);
      const t = await dispatched([[p, 6]]);
      expectStatus(await receive(admin, t, [[p, 4]], 'Two missing'), 200, 'short receipt');
      const r = await admin.del(`/products/${p.id}`);
      assert.equal(r.status, 409);
      assert.equal(r.message, REFUSED(t));
      expectStatus(await admin.post(`/transfers/${t.id}/resolve`, { action: 'return', note: 'Found in the van' }), 200, 'resolve');
      assert.deepEqual(await stock(p), [2, 4, 6]);
      expectStatus(await admin.del(`/products/${p.id}`), 200, 'resolved: deleted');

      const q = await product(3, wh);
      expectStatus(await draft(admin, wh, shop, [[q, 3]]), 201, 'draft');
      expectStatus(await admin.del(`/products/${q.id}`), 200, 'a draft took no stock');
    });

    test('a matrix item is not deleted while one of its variants is on the way', async () => {
      const name = `Step Juice ${seq++}`;
      const res = await fetch(`${srv.url}/api/products/import?mode=skip`, {
        method: 'POST', headers: { 'X-Requested-With': 'XMLHttpRequest', 'Content-Type': 'text/csv', Cookie: admin.cookie },
        body: `name,cost,price,qty\n${name} (Mint),1,2,0\n${name} (Lime),1,2,0\n`,
      });
      assert.equal(res.status, 200);
      const variants = (await srv.db.query(`SELECT id, matrix_id FROM products WHERE name LIKE $1 ORDER BY name`, [`${name} - %`])).rows;
      assert.equal(variants.length, 2);
      await fx.countAt(admin, variants[0].id, wh.id, 4);
      const t = await dispatched([[variants[0], 4]]);
      const r = await admin.del(`/matrices/${variants[0].matrix_id}`);
      assert.equal(r.status, 409);
      assert.equal(r.message, REFUSED(t));
      expectStatus(await receive(admin, t, [[variants[0], 4]]), 200, 'receive');
      expectStatus(await admin.del(`/matrices/${variants[0].matrix_id}`), 200, 'received: deleted');
    });
  });

  describe('who may', () => {
    test('viewing is not enough to draft, dispatch, receive or discard', async () => {
      const viewer = await fx.staff(admin, srv.url, { transfers: { view: true } });
      const p = await product(10, wh);
      const d = expectStatus(await draft(admin, wh, shop, [[p, 1]]), 201).data;
      const t = await dispatched([[p, 2]]);
      assert.equal((await send(viewer, wh, shop, [[p, 1]])).status, 403);
      assert.equal((await draft(viewer, wh, shop, [[p, 1]])).status, 403);
      assert.equal((await viewer.put(`/transfers/${d.id}`, body(wh, shop, [[p, 1]]))).status, 403);
      assert.equal((await viewer.post(`/transfers/${d.id}/dispatch`)).status, 403);
      assert.equal((await viewer.del(`/transfers/${d.id}`)).status, 403);
      assert.equal((await receive(viewer, t, [[p, 2]])).status, 403);
      assert.equal((await viewer.get(`/transfers/${t.id}`)).data.status, 'dispatched', 'they still see it');
      assert.deepEqual(await stock(p), [8, 0, 8]);
    });

    test('staff not tied to a location dispatch and receive anywhere', async () => {
      const office = await mover();
      const p = await product(10, wh);
      const t = expectStatus(await send(office, wh, shop, [[p, 3]]), 201, 'dispatch').data;
      expectStatus(await receive(office, t, [[p, 3]]), 200, 'receive');
      assert.deepEqual(await stock(p), [7, 3, 10]);
    });

    test('staff tied to a location dispatch only from it', async () => {
      const atWh = await mover(wh);
      const atShop = await mover(shop);
      const p = await product(10, wh);
      const pull = await send(atShop, wh, shop, [[p, 2]]);
      assert.equal(pull.status, 403);
      assert.equal(pull.message, 'You can only dispatch stock from your own location');
      assert.equal((await send(atShop, wh, main, [[p, 2]])).message, 'You can only move stock in or out of your own location');
      // they may ask for it: a draft into their own location, which the sender dispatches
      const asked = expectStatus(await draft(atShop, wh, shop, [[p, 2]]), 201, 'draft into own').data;
      assert.equal((await atShop.post(`/transfers/${asked.id}/dispatch`)).status, 403);
      assert.equal((await atShop.put(`/transfers/${asked.id}`, body(wh, shop, [[p, 2]]))).status, 403, 'nor by saving it as dispatched');
      assert.deepEqual(await stock(p), [10, 0, 10]);
      const sent = expectStatus(await atWh.post(`/transfers/${asked.id}/dispatch`), 200, 'the sender dispatches').data;
      assert.equal(sent.dispatchedByName, 'Staff');
      assert.deepEqual(await stock(p), [8, 0, 8]);
    });

    test('a draft is changed or discarded by the sending location or by whoever made it, not by the receiving end', async () => {
      const atWh = await mover(wh);
      const atShop = await mover(shop);
      const untied = await mover();
      const p = await product(10, wh);
      // the warehouse prepares a draft for the shop
      const prepared = expectStatus(await draft(atWh, wh, shop, [[p, 3]]), 201, 'draft by the sender').data;
      const rewrite = await atShop.put(`/transfers/${prepared.id}`, { ...body(wh, shop, [[p, 9]]), status: 'draft' });
      assert.equal(rewrite.status, 403);
      assert.match(rewrite.message, /was prepared at Step Warehouse: only staff there or an admin can change or discard it/);
      assert.equal((await atShop.del(`/transfers/${prepared.id}`)).status, 403);
      const seen = expectStatus(await atShop.get(`/transfers/${prepared.id}`), 200, 'the receiving end still sees it').data;
      assert.deepEqual([seen.status, seen.totalQty], ['draft', 3]);
      // the sender's own staff, staff not tied anywhere and the admin change it
      expectStatus(await atWh.put(`/transfers/${prepared.id}`, { ...body(wh, shop, [[p, 4]]), status: 'draft' }), 200, 'the sender edits');
      expectStatus(await untied.put(`/transfers/${prepared.id}`, { ...body(wh, shop, [[p, 5]]), status: 'draft' }), 200, 'untied staff edit');
      expectStatus(await admin.put(`/transfers/${prepared.id}`, { ...body(wh, shop, [[p, 6]]), status: 'draft' }), 200, 'the admin edits');
      expectStatus(await atWh.del(`/transfers/${prepared.id}`), 200, 'the sender discards');
      // a request for stock made at the receiving end is theirs to change and discard
      const asked = expectStatus(await draft(atShop, wh, shop, [[p, 2]]), 201, 'draft into own').data;
      assert.equal(asked.createdById, (await srv.db.query(`SELECT id FROM users WHERE username = $1`, [atShop.username])).rows[0].id);
      expectStatus(await atShop.put(`/transfers/${asked.id}`, { ...body(wh, shop, [[p, 1]]), status: 'draft' }), 200, 'its maker edits');
      const colleague = await mover(shop);
      assert.equal((await colleague.del(`/transfers/${asked.id}`)).status, 403, 'someone else at the receiving end');
      expectStatus(await atShop.del(`/transfers/${asked.id}`), 200, 'its maker discards');
      assert.deepEqual(await stock(p), [10, 0, 10]);
    });

    test('and receive only at it; staff of a third location don\'t see the transfer', async () => {
      const atWh = await mover(wh);
      const atShop = await mover(shop);
      const atMain = await mover(main);
      const p = await product(10, wh);
      const t = await dispatched([[p, 4]]);
      const sender = await receive(atWh, t, [[p, 4]]);
      assert.equal(sender.status, 403);
      assert.equal(sender.message, 'Only staff at Step Shop or an admin can receive this transfer');
      assert.equal((await receive(atMain, t, [[p, 4]])).status, 404);
      assert.equal((await atMain.get(`/transfers/${t.id}`)).status, 404);
      assert.deepEqual(await stock(p), [6, 0, 6]);
      expectStatus(await receive(atShop, t, [[p, 4]]), 200, 'the receiver');
      assert.deepEqual(await stock(p), [6, 4, 10]);
    });

    test('a Location Manager dispatches from their location and receives at it', async () => {
      const mgr = await fx.locationManager(admin, srv.url, shop);
      try {
        const p = await product(10, wh);
        const out = await product(5, shop);
        const t = await dispatched([[p, 4]]);
        expectStatus(await receive(mgr, t, [[p, 3]], 'one missing'), 200, 'manager receives short');
        assert.deepEqual(await stock(p), [6, 3, 9]);
        assert.equal((await mgr.post(`/transfers/${t.id}/resolve`, { action: 'write_off', note: 'x' })).status, 403);
        const sent = expectStatus(await send(mgr, shop, wh, [[out, 2]]), 201, 'manager dispatches').data;
        assert.equal(sent.status, 'dispatched');
        assert.equal((await send(mgr, wh, shop, [[p, 1]])).status, 403);
        assert.equal((await mgr.post(`/transfers/${sent.id}/cancel`, { reason: 'x' })).status, 403);
      } finally {
        await mgr.restore?.();
      }
    });
  });

  describe('the receiving location is told', () => {
    test('transfers on the way to a tied user\'s location; every one in transit for the office; short receipts for the admin', async () => {
      const fresh = await location({ name: `Step Told ${seq}`, type: 'shop' });
      const there = await mover(fresh);
      const elsewhere = await mover(main);
      const office = await mover();
      const p = await product(20, wh);
      const before = (await office.get('/transfers/notifications')).data.items.find((x) => x.type === 'transfer_incoming')?.count || 0;
      assert.deepEqual((await there.get('/transfers/notifications')).data.items, []);
      const one = await dispatched([[p, 2]], wh, fresh);
      await dispatched([[p, 3]], wh, fresh);
      expectStatus(await draft(admin, wh, fresh, [[p, 1]]), 201, 'a draft tells nobody');
      assert.deepEqual((await there.get('/transfers/notifications')).data.items, [{
        type: 'transfer_incoming', count: 2, text: `2 transfers on the way to ${fresh.name}`, link: `/admin/transfers?status=dispatched&to=${fresh.id}`,
      }]);
      assert.deepEqual((await elsewhere.get('/transfers/notifications')).data.items, [], 'not for another location');
      // the bell's reminders carry the same notices
      assert.deepEqual((await there.get('/reminders')).data.items, (await there.get('/transfers/notifications')).data.items);
      assert.deepEqual((await elsewhere.get('/reminders')).data.items, []);
      const forOffice = (await office.get('/transfers/notifications')).data.items;
      assert.deepEqual(forOffice.map((x) => [x.type, x.count - before, x.link]), [['transfer_incoming', 2, '/admin/transfers?status=dispatched']]);
      assert.ok(!forOffice.some((x) => x.type === 'transfer_discrepancy'), 'short receipts are the admin\'s');

      const wasOpen = (await admin.get('/transfers/notifications')).data.items.find((x) => x.type === 'transfer_discrepancy')?.count || 0;
      expectStatus(await receive(there, one, [[p, 1]], 'one short'), 200);
      assert.equal((await there.get('/transfers/notifications')).data.items[0].text, `1 transfer on the way to ${fresh.name}`);
      const short = (await admin.get('/transfers/notifications')).data.items.find((x) => x.type === 'transfer_discrepancy');
      assert.deepEqual([short.count - wasOpen, short.link], [1, '/admin/transfers?status=discrepancy']);
      assert.match(short.text, /short receipts? to resolve/);
      expectStatus(await admin.post(`/transfers/${one.id}/resolve`, { action: 'write_off', note: 'lost' }), 200);
      assert.equal(((await admin.get('/transfers/notifications')).data.items.find((x) => x.type === 'transfer_discrepancy')?.count || 0) - wasOpen, 0);
      const nobody = await fx.staff(admin, srv.url, { products: { view: true } });
      assert.equal((await nobody.get('/transfers/notifications')).status, 403);
      assert.deepEqual((await nobody.get('/reminders')).data.items, [], 'no transfers on the bell without the Transfers module');
    });
  });

  describe('the list, the report and the history', () => {
    test('the list filters by the new statuses and by short receipts still open', async () => {
      const dest = await location({ name: `Step List ${seq}` });
      const p = await product(30, wh);
      const d = expectStatus(await draft(admin, wh, dest, [[p, 1]]), 201).data;
      const moving = await dispatched([[p, 2]], wh, dest);
      const got = await dispatched([[p, 3]], wh, dest);
      expectStatus(await receive(admin, got, [[p, 3]]), 200);
      const short = await dispatched([[p, 4]], wh, dest);
      expectStatus(await receive(admin, short, [[p, 1]], 'three missing'), 200);
      const gone = await dispatched([[p, 5]], wh, dest);
      expectStatus(await admin.post(`/transfers/${gone.id}/cancel`, { reason: 'not needed' }), 200);
      const ids = async (status) => (await admin.get('/transfers', { to: dest.id, status, limit: 100 })).data.transfers.map((x) => x.id).sort();
      assert.deepEqual(await ids('draft'), [d.id]);
      assert.deepEqual(await ids('dispatched'), [moving.id]);
      assert.deepEqual(await ids('received'), [got.id, short.id].sort());
      assert.deepEqual(await ids('discrepancy'), [short.id]);
      assert.deepEqual(await ids('cancelled'), [gone.id]);
      assert.equal((await ids('')).length, 5);
      const row = (await admin.get('/transfers', { to: dest.id, status: 'discrepancy' })).data.transfers[0];
      assert.deepEqual([row.status, row.shortQty, row.discrepancy, row.totalQty], ['received', 3, 'open', 4]);

      const rep = expectStatus(await admin.get('/reports/view', { type: 'transfers', toLocationId: dest.id }), 200, 'report').data;
      const summary = Object.fromEntries(rep.summary.map((s) => [s.label, s.value]));
      assert.deepEqual(summary, { Transfers: 5, 'Units Moved': 4, 'In transit (1)': '2 units', 'Cancelled (1)': '5 units' }, 'units moved are the ones that arrived');
      assert.deepEqual(rep.rows.map((x) => x.status).sort(), ['Cancelled', 'Draft', 'In transit', 'Received', 'Received']);
      assert.equal(expectStatus(await admin.get('/reports/view', { type: 'transfers', toLocationId: dest.id, status: 'dispatched' }), 200).data.rows.length, 1);
    });

    test('the product\'s history shows each step with its transfer', async () => {
      const p = await product(10, wh);
      const t = await dispatched([[p, 6]]);
      expectStatus(await receive(admin, t, [[p, 4]], 'short'), 200);
      expectStatus(await admin.post(`/transfers/${t.id}/resolve`, { action: 'return', note: 'found on the van' }), 200);
      const list = expectStatus(await admin.get(`/products/${p.id}/movements`, { limit: 50 }), 200).data.movements.filter((m) => m.refType === 'transfer');
      assert.deepEqual(list.map((m) => [m.reason, m.delta, m.refNumber]).reverse(), [
        ['transfer_dispatch', -6, t.transferNumber], ['transfer_receive', 4, t.transferNumber], ['transfer_return', 2, t.transferNumber],
      ]);
      assert.equal(list[0].note, 'found on the van');
      const only = (await admin.get(`/products/${p.id}/movements`, { reason: 'transfer_dispatch' })).data.movements;
      assert.deepEqual(only.map((m) => m.delta), [-6]);
      const rep = expectStatus(await admin.get('/reports/view', { type: 'stock-movement', reason: 'transfer_receive', product: p.name }), 200).data;
      assert.deepEqual(rep.rows.map((x) => x.reason), ['Transfer received']);
    });

    test('the slip of a draft says it has not been dispatched', async () => {
      const p = await product(4, wh);
      const d = expectStatus(await draft(admin, wh, shop, [[p, 1]]), 201).data;
      const r = await admin.get(`/transfers/${d.id}/pdf`);
      assert.equal(r.status, 200);
      assert.match((await pdfPages(Buffer.from(await r.res.arrayBuffer())))[0].text, /DRAFT: NOT DISPATCHED/);
    });
  });

  describe('two at once', () => {
    test('the same transfer received twice at once arrives once', async () => {
      const p = await product(10, wh);
      const t = await dispatched([[p, 6]]);
      const results = await Promise.all([receive(admin, t, [[p, 6]]), receive(admin, t, [[p, 6]])]);
      assert.deepEqual(results.map((r) => r.status).sort(), [200, 409]);
      assert.deepEqual(await stock(p), [4, 6, 10]);
    });

    test('received and cancelled at once: one of them wins and the stock is in one place', async () => {
      for (let i = 0; i < 3; i++) {
        const p = await product(10, wh);
        const t = await dispatched([[p, 6]]);
        const [got, gone] = await Promise.all([receive(admin, t, [[p, 6]]), admin.post(`/transfers/${t.id}/cancel`, { reason: 'race' })]);
        assert.deepEqual([got.status, gone.status].sort(), [200, 409]);
        assert.deepEqual(await stock(p), got.status === 200 ? [4, 6, 10] : [10, 0, 10]);
        assert.equal(await statusOf(t), got.status === 200 ? 'received' : 'cancelled');
      }
    });

    test('a draft dispatched twice at once leaves once', async () => {
      const p = await product(10, wh);
      const d = expectStatus(await draft(admin, wh, shop, [[p, 6]]), 201).data;
      const results = await Promise.all([admin.post(`/transfers/${d.id}/dispatch`), admin.post(`/transfers/${d.id}/dispatch`)]);
      assert.deepEqual(results.map((r) => r.status).sort(), [200, 409]);
      assert.deepEqual(await stock(p), [4, 0, 4]);
    });

    test('two dispatches of the last units: one is refused', async () => {
      const p = await product(5, wh);
      const results = await Promise.all([send(admin, wh, shop, [[p, 4]]), send(admin, wh, main, [[p, 4]])]);
      assert.deepEqual(results.map((r) => r.status).sort(), [201, 422]);
      assert.equal(await at(p, wh), 1);
    });

    test('a short receipt resolved twice at once comes back once', async () => {
      const p = await product(10, wh);
      const t = await dispatched([[p, 6]]);
      expectStatus(await receive(admin, t, [[p, 4]], 'short'), 200);
      const resolve = () => admin.post(`/transfers/${t.id}/resolve`, { action: 'return', note: 'back' });
      const results = await Promise.all([resolve(), resolve()]);
      assert.deepEqual(results.map((r) => r.status).sort(), [200, 409]);
      assert.deepEqual(await stock(p), [6, 4, 10]);
    });
  });

  describe('the setting switched off again', () => {
    test('transfers already drafted or dispatched finish their steps; new ones move at once', async () => {
      const p = await product(20, wh);
      const d = expectStatus(await draft(admin, wh, shop, [[p, 2]]), 201).data;
      const moving = await dispatched([[p, 3]]);
      const stuck = await dispatched([[p, 4]]);
      await settings({ twoStepTransfers: false });
      try {
        const fresh = expectStatus(await send(admin, wh, shop, [[p, 1]]), 201, 'one step').data;
        assert.equal(fresh.status, 'completed');
        assert.deepEqual(await stock(p), [12, 1, 13]);
        expectStatus(await receive(admin, moving, [[p, 2]], 'one short'), 200, 'still received');
        expectStatus(await admin.post(`/transfers/${moving.id}/resolve`, { action: 'return', note: 'back' }), 200, 'still resolved');
        expectStatus(await admin.post(`/transfers/${stuck.id}/cancel`, { reason: 'not needed' }), 200, 'still cancelled by the admin');
        assert.equal(expectStatus(await admin.post(`/transfers/${d.id}/dispatch`), 200, 'the draft is still dispatched').data.status, 'dispatched');
        expectStatus(await receive(admin, d, [[p, 2]]), 200, 'and received');
        assert.deepEqual(await stock(p), [15, 5, 20]);
      } finally {
        await settings({ twoStepTransfers: true });
      }
    });
  });
});
