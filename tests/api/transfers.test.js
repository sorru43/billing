// Module 8 stock transfers: stock leaves one location and arrives at the other in one go, never below
// zero (also two at once), the history with filters, staff tied to a location, the admin's cancel while
// the stock is still at the destination, the stock lookup for the screen, and the slip PDF.
// Own database billing_autotest_transfers, port 3757.
import { test, before, after, describe } from 'node:test';
import assert from 'node:assert/strict';
import { startServer, Api, ADMIN, expectStatus, today } from '../lib/harness.js';
import * as fx from '../lib/fixtures.js';
import { pdfPages } from '../lib/pdf.js';

let srv;
let admin;
let main; // the default location
let wh;
let shop;
let cat;

let seq = 0;
const location = async (extra = {}) => expectStatus(await admin.post('/locations', {
  code: `T${Date.now().toString(36).slice(-4)}${seq++}`.toUpperCase(), name: `Trf Loc ${seq}`, type: 'warehouse', canSell: true, ...extra,
}), 201, 'location').data;
// a product with `n` units at `loc`
const product = async (n, loc, extra = {}) => {
  const name = extra.name || `Trf product ${seq++}`;
  const id = (await fx.product(admin, { name, quantity: 0, categoryId: extra.categoryId || cat.id })).id;
  if (n) await fx.countAt(admin, id, loc.id, n);
  return { id, name };
};
const at = async (p, loc) =>
  (await srv.db.query(`SELECT quantity FROM product_stock WHERE product_id = $1 AND location_id = $2`, [p.id, loc.id])).rows[0]?.quantity ?? 0;
const total = async (p) => (await srv.db.query(`SELECT quantity FROM products WHERE id = $1`, [p.id])).rows[0].quantity;
const move = (api, from, to, lines, extra = {}) => api.post('/transfers', {
  fromLocationId: from.id, toLocationId: to.id, items: lines.map(([p, quantity]) => ({ productId: p.id, quantity })), ...extra,
});

before(async () => {
  srv = await startServer({ name: 'billing_autotest_transfers', port: 3757 });
  admin = await new Api(srv.url).login(ADMIN.email, ADMIN.password);
  cat = await fx.category(admin);
  main = (await admin.get('/locations/options')).data.find((l) => l.isDefault);
  wh = await location({ name: 'Trf Warehouse', city: 'Edison', state: 'NJ', addressLine1: '1 Dock Rd' });
  shop = await location({ name: 'Trf Shop', type: 'shop' });
});
after(async () => {
  await srv?.stop();
});

describe('moving stock', () => {
  test('stock leaves From and arrives at To; the total stays; both movements recorded; numbered TRF_', async () => {
    const a = await product(100, wh);
    const b = await product(20, wh);
    const r = expectStatus(await move(admin, wh, shop, [[a, 50], [b, 5], [a, 2]], { notes: 'Weekly refill' }), 201, 'transfer');
    const t = r.data;
    assert.match(t.transferNumber, /^TRF_\d{6}$/);
    assert.match(r.message, /57 units moved from Trf Warehouse to Trf Shop/);
    assert.equal(t.totalQty, 57);
    assert.equal(t.items.length, 2, 'the same product on two lines is one line');
    assert.equal(t.items.find((it) => it.productId === a.id).quantity, 52);
    assert.equal(t.transferDate, today());
    assert.equal(await at(a, wh), 48);
    assert.equal(await at(a, shop), 52);
    assert.equal(await total(a), 100);
    const moves = (await srv.db.query(
      `SELECT reason, delta, balance_after, location_id, ref_number FROM stock_movements WHERE product_id = $1 AND ref_type = 'transfer' ORDER BY delta`,
      [a.id],
    )).rows;
    assert.deepEqual(moves.map((m) => [m.reason, m.delta, m.balance_after, m.location_id, m.ref_number]),
      [['transfer_out', -52, 48, wh.id, t.transferNumber], ['transfer_in', 52, 52, shop.id, t.transferNumber]]);
  });

  test('never below zero: more than From holds is refused per line, and nothing moves', async () => {
    const a = await product(3, wh);
    const b = await product(10, wh);
    const r = await move(admin, wh, shop, [[b, 4], [a, 5]]);
    assert.equal(r.status, 422);
    assert.equal(r.body.errors['items.1.quantity'], `Only 3 of "${a.name}" at Trf Warehouse`);
    assert.equal(await at(b, wh), 10, 'the good line did not move either');
    // there is enough in total, but not at From
    const c = await product(8, shop);
    const r2 = await move(admin, wh, main, [[c, 1]]);
    assert.equal(r2.status, 422);
    assert.match(r2.body.errors['items.0.quantity'], /Only 0 of/);
  });

  test('checks: different locations, turned on, real products, a date not in the future', async () => {
    const a = await product(5, wh);
    assert.match((await move(admin, wh, wh, [[a, 1]])).body.errors.toLocationId, /different/);
    assert.equal((await move(admin, wh, shop, [])).status, 422);
    assert.equal((await move(admin, wh, shop, [[a, 0]])).status, 422);
    assert.equal((await move(admin, wh, shop, [[{ id: '00000000-0000-4000-8000-000000000000' }, 1]])).body.errors['items.0.productId'], 'Product not found');
    const tomorrow = new Date(Date.now() + 2 * 86400000).toLocaleDateString('en-CA');
    assert.match((await move(admin, wh, shop, [[a, 1]], { transferDate: tomorrow })).body.errors.transferDate, /future/);
    const off = await location({ name: 'Trf Off' });
    expectStatus(await admin.patch(`/locations/${off.id}/status`, { status: false }), 200);
    assert.match((await move(admin, wh, off, [[a, 1]])).body.errors.toLocationId, /turned on/);
    assert.equal(await at(a, wh), 5);
  });

  test('two transfers of the last units at the same time: one goes through, the other is refused', async () => {
    const a = await product(5, wh);
    const results = await Promise.all([move(admin, wh, shop, [[a, 4]]), move(admin, wh, main, [[a, 4]])]);
    assert.deepEqual(results.map((x) => x.status).sort(), [201, 422]);
    assert.equal(await at(a, wh), 1);
    assert.equal(await total(a), 5);
  });
});

describe('history', () => {
  test('filters by location, From, To, status, dates, product and who made it; detail shows who and when', async () => {
    const p = await product(10, shop, { name: 'Trf Findable Widget' });
    const t = expectStatus(await move(admin, shop, main, [[p, 3]]), 201).data;
    const numbers = async (q) => (await admin.get('/transfers', { limit: 100, ...q })).data.transfers.map((x) => x.transferNumber);
    assert.ok((await numbers({ location: main.id })).includes(t.transferNumber));
    assert.ok((await numbers({ from: shop.id })).includes(t.transferNumber));
    assert.ok(!(await numbers({ to: shop.id })).includes(t.transferNumber));
    assert.deepEqual(await numbers({ search: 'Findable Widget' }), [t.transferNumber]);
    assert.ok((await numbers({ status: 'completed', dateFrom: today(), dateTo: today() })).includes(t.transferNumber));
    assert.deepEqual(await numbers({ status: 'cancelled' }), []);
    const adminId = (await srv.db.query(`SELECT id FROM users WHERE email = $1`, [ADMIN.email])).rows[0].id;
    assert.ok((await numbers({ userId: adminId })).includes(t.transferNumber), 'by who made it');
    const mover = await fx.staff(admin, srv.url, { transfers: { view: true, create: true } });
    const theirs = expectStatus(await move(mover, shop, main, [[p, 1]]), 201).data;
    const moverId = (await srv.db.query(`SELECT id FROM users WHERE username = $1`, [mover.username])).rows[0].id;
    assert.deepEqual(await numbers({ userId: moverId }), [theirs.transferNumber]);
    assert.ok(!(await numbers({ userId: adminId })).includes(theirs.transferNumber));
    assert.ok((await mover.get('/transfers/users')).data.some((u) => u.id === moverId), 'names for the By filter with Transfers view');
    const d = expectStatus(await admin.get(`/transfers/${t.id}`), 200).data;
    assert.equal(d.fromName, 'Trf Shop');
    assert.equal(d.toName, main.name);
    assert.ok(d.createdByName);
    assert.ok(d.createdAt);
  });

  test('the slip PDF: both places, the lines and the total', async () => {
    const p = await product(6, wh, { name: 'Trf Slip Item' });
    const t = expectStatus(await move(admin, wh, shop, [[p, 6]], { notes: 'Fragile' }), 201).data;
    const r = await admin.get(`/transfers/${t.id}/pdf`);
    assert.equal(r.status, 200);
    assert.match(r.headers.get('content-type'), /application\/pdf/);
    const [page] = await pdfPages(Buffer.from(await r.res.arrayBuffer()));
    assert.match(page.text, /STOCK TRANSFER/);
    assert.match(page.text, new RegExp(t.transferNumber));
    assert.match(page.text, /Trf Warehouse[\s\S]*1 Dock Rd/);
    assert.match(page.text, /Trf Shop/);
    assert.match(page.text, /Trf Slip Item/);
    assert.match(page.text, /Total: 1 line, 6 units/);
    assert.match(page.text, /Fragile/);
    assert.match(page.text, /Received by/);
  });

  test('the slip with many lines and long notes keeps the signature lines together on the last page', async () => {
    const lines = [];
    for (let i = 0; i < 24; i++) lines.push([await product(1, wh), 1]);
    const notes = Array.from({ length: 14 }, (_, i) => `Note line ${i + 1}: check the seals on every box before signing.`).join('\n');
    const t = expectStatus(await move(admin, wh, shop, lines, { notes }), 201).data;
    const r = await admin.get(`/transfers/${t.id}/pdf`);
    const pages = await pdfPages(Buffer.from(await r.res.arrayBuffer()));
    const last = pages[pages.length - 1].text;
    assert.match(last, /Sent by[\s\S]*Received by|Received by[\s\S]*Sent by/);
    assert.ok(pages.slice(0, -1).every((p) => !/Sent by|Received by/.test(p.text)), 'no signature label on an earlier page');
  });
});

describe('stock lookup for the screen', () => {
  test('by products, or every product of a category with stock at the location', async () => {
    const c2 = await fx.category(admin);
    const a = await product(4, wh, { categoryId: c2.id });
    const b = await product(0, wh, { categoryId: c2.id });
    const have = (await admin.get('/transfers/stock', { locationId: wh.id, ids: `${a.id},${b.id}` })).data;
    assert.deepEqual(have, { [a.id]: 4, [b.id]: 0 });
    const list = (await admin.get('/transfers/stock', { locationId: wh.id, categoryId: c2.id })).data;
    assert.deepEqual(list.map((x) => [x.id, x.available]), [[a.id, 4]], 'only what is there');
    assert.equal((await admin.get('/transfers/stock', { locationId: wh.id })).status, 422);
  });

  test('every product of a brand with stock at the location', async () => {
    const brand = expectStatus(await admin.post('/brands', { name: `Trf Brand ${Date.now().toString(36)}` }), 201).data;
    const a = await product(3, wh);
    const b = await product(0, wh);
    const other = await product(2, wh);
    await srv.db.query(`UPDATE products SET brand_id = $1 WHERE id = ANY($2::uuid[])`, [brand.id, [a.id, b.id]]);
    const list = (await admin.get('/transfers/stock', { locationId: wh.id, brandId: brand.id })).data;
    assert.deepEqual(list.map((x) => [x.id, x.available]), [[a.id, 3]], 'only the brand, only what is there');
    assert.ok(!list.some((x) => x.id === other.id), 'another brand stays out');
  });
});

describe('who may', () => {
  test('rights: view sees, create moves; a user without either gets 403', async () => {
    const viewer = await fx.staff(admin, srv.url, { transfers: { view: true } });
    const nobody = await fx.staff(admin, srv.url, { products: { view: true } });
    const p = await product(5, wh);
    assert.equal((await viewer.get('/transfers')).status, 200);
    assert.equal((await move(viewer, wh, shop, [[p, 1]])).status, 403);
    assert.equal((await viewer.get('/transfers/stock', { locationId: wh.id, ids: p.id })).status, 403, 'what a location holds is for making transfers');
    assert.equal((await nobody.get('/transfers')).status, 403);
    assert.equal((await nobody.get('/transfers/stock', { locationId: wh.id, ids: p.id })).status, 403);
  });

  test('staff tied to a location move stock only in or out of it, and see only those transfers', async () => {
    const mover = await fx.staff(admin, srv.url, { transfers: { view: true, create: true } });
    await srv.db.query(`UPDATE users SET location_id = $1 WHERE username = $2`, [shop.id, mover.username]);
    const p = await product(10, wh);
    const inbound = expectStatus(await move(mover, wh, shop, [[p, 2]]), 201, 'into own').data;
    expectStatus(await move(mover, shop, wh, [[p, 1]]), 201, 'out of own');
    const other = await move(mover, wh, main, [[p, 1]]);
    assert.equal(other.status, 403);
    const elsewhere = expectStatus(await move(admin, wh, main, [[p, 1]]), 201).data;
    const seen = (await mover.get('/transfers', { limit: 100 })).data.transfers.map((x) => x.id);
    assert.ok(seen.includes(inbound.id));
    assert.ok(!seen.includes(elsewhere.id));
    assert.equal((await mover.get(`/transfers/${elsewhere.id}`)).status, 404);
  });
});

describe('cancel', () => {
  test('admin only; puts the stock back; once only; refused when the stock has left the destination', async () => {
    const p = await product(10, wh);
    const t = expectStatus(await move(admin, wh, shop, [[p, 6]]), 201).data;
    const staff = await fx.staff(admin, srv.url, { transfers: { view: true, create: true } });
    assert.equal((await staff.post(`/transfers/${t.id}/cancel`, {})).status, 403);
    const c = expectStatus(await admin.post(`/transfers/${t.id}/cancel`, { reason: 'Sent to the wrong shop' }), 200, 'cancel').data;
    assert.equal(c.status, 'cancelled');
    assert.equal(c.cancelReason, 'Sent to the wrong shop');
    assert.ok(c.cancelledByName && c.cancelledAt);
    assert.equal(await at(p, wh), 10);
    assert.equal(await at(p, shop), 0);
    assert.equal(await total(p), 10);
    const undo = (await srv.db.query(
      `SELECT location_id, delta FROM stock_movements WHERE reason = 'transfer_cancel' AND ref_id = $1 ORDER BY delta`, [t.id],
    )).rows;
    assert.deepEqual(undo, [{ location_id: shop.id, delta: -6 }, { location_id: wh.id, delta: 6 }]);
    assert.equal((await admin.post(`/transfers/${t.id}/cancel`, {})).status, 409);

    // sold some at the shop: the transfer can no longer be undone
    const t2 = expectStatus(await move(admin, wh, shop, [[p, 5]]), 201).data;
    expectStatus(await admin.post('/invoices', {
      invoiceDate: today(), customerName: 'Trf Walk-in', customerId: null, priceLevel: 'selling', locationId: shop.id,
      items: [{ productId: p.id, quantity: 2, rate: 10 }], payment: { isNotPaid: true },
    }), 201, 'sale');
    const refused = await admin.post(`/transfers/${t2.id}/cancel`, {});
    assert.equal(refused.status, 422);
    assert.match(refused.message, /has left Trf Shop since: .*\(3 of 5\)/);
    assert.equal(await at(p, shop), 3);
  });

  test('refused while the sender is turned off: the stock stays where it was moved to', async () => {
    const src = await location({ name: `Trf Off Sender ${seq}` });
    const p = await product(10, src);
    const t = expectStatus(await move(admin, src, shop, [[p, 6]]), 201).data;
    expectStatus(await admin.patch(`/locations/${src.id}/status`, { status: false }), 200, 'turn the sender off');
    try {
      const r = await admin.post(`/transfers/${t.id}/cancel`, { reason: 'Wrong shop' });
      assert.deepEqual([r.status, r.message], [422, `${src.name} is turned off: turn it back on first, so the stock can go back there`]);
      assert.deepEqual([await at(p, src), await at(p, shop)], [4, 6]);
      assert.equal((await admin.get(`/transfers/${t.id}`)).data.status, 'completed');
    } finally {
      expectStatus(await admin.patch(`/locations/${src.id}/status`, { status: true }), 200, 'turn the sender on');
    }
    expectStatus(await admin.post(`/transfers/${t.id}/cancel`, { reason: 'Wrong shop' }), 200, 'cancel, turned on again');
    assert.deepEqual([await at(p, src), await at(p, shop)], [10, 0]);
  });

  test('a product deleted since does not block the cancel; the other lines go back', async () => {
    const keep = await product(4, wh);
    const gone = await product(3, wh);
    const t = expectStatus(await move(admin, wh, shop, [[keep, 4], [gone, 3]]), 201).data;
    expectStatus(await admin.del(`/products/${gone.id}`), 200, 'delete');
    expectStatus(await admin.post(`/transfers/${t.id}/cancel`, { reason: 'Wrong shop' }), 200, 'cancel');
    assert.equal(await at(keep, wh), 4);
    assert.equal(await at(keep, shop), 0);
  });

  test('product totals still equal the sum of their locations', async () => {
    const { rows } = await srv.db.query(
      `SELECT p.id FROM products p LEFT JOIN product_stock s ON s.product_id = p.id GROUP BY p.id HAVING p.quantity <> coalesce(sum(s.quantity), 0)`,
    );
    assert.deepEqual(rows, []);
  });
});
