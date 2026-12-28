// The Forecast page (server forecast.js): sold a day, days left, when and how many to order, checked against
// answers worked out by hand. Own database billing_autotest_forecast, port 3825.
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { startServer, Api, ADMIN, expectStatus } from '../lib/harness.js';
import * as fx from '../lib/fixtures.js';
import { history } from '../lib/stockHistory.js';

let srv;
let api;
let main;
let wh;
let cat;
let vendor;
before(async () => {
  srv = await startServer({ name: 'billing_autotest_forecast', port: 3825 });
  api = await new Api(srv.url).login(ADMIN.email, ADMIN.password);
  main = (await api.get('/locations/options')).data.find((l) => l.isDefault);
  wh = expectStatus(await api.post('/locations', { code: 'FWH', name: 'Forecast Warehouse', type: 'warehouse', canSell: true }), 201).data;
  cat = await fx.category(api);
  vendor = expectStatus(await api.post('/vendors', { name: 'Forecast Vendor' }), 201).data;
});
after(() => srv?.stop());

const make = async (name, moves, loc = main) => {
  const p = await fx.product(api, { name, quantity: 0, categoryId: cat.id });
  await history(srv.db, p.id, loc.id, moves);
  return p.id;
};
const get = async (q = {}, who = api) => expectStatus(await who.get('/inventory/forecast', { limit: 100, category: cat.id, ...q }), 200).data;
const one = async (id, who) => (await get({}, who)).products.find((p) => p.id === id);
const pick = (p, ...keys) => Object.fromEntries(keys.map((k) => [k, p[k]]));
const day = (n) => new Date(Date.now() + n * 864e5).toLocaleDateString('en-CA');
const po = async (productId, quantity, locationId = null) => expectStatus(await api.post('/purchase-orders', {
  vendorId: vendor.id, orderDate: day(0), locationId, items: [{ productId, quantity, cost: 1 }],
}), 201).data;

test('steady seller: enough for now, with the date to order and how many', async () => {
  const id = await make('F Steady', [[40, 'opening', 100], [20, 'invoice', -30], [5, 'invoice', -30]]);
  // 60 in 30 days = 2 a day; 40 last 20 days; order point 2 × 10 = 20, reached in 10 days; 20 + 60 − 40 = 40
  assert.deepEqual(pick(await one(id), 'perDay', 'days', 'sold', 'daysLeft', 'orderBy', 'orderQty', 'status'),
    { perDay: 2, days: 30, sold: 60, daysLeft: 20, orderBy: day(10), orderQty: 40, status: 'ok' });
});

test('returns, edits and cancels come off the sales; at the order point it is "now"', async () => {
  const id = await make('F Now', [[40, 'opening', 60], [20, 'invoice', -40], [19, 'invoice_edit', 5], [18, 'invoice', -10], [17, 'invoice_cancel', 10], [5, 'invoice', -15], [3, 'return', 5]]);
  // 45 in 30 days = 1.5 a day; stock 15 = the order point; 15 + 45 − 15 = 45
  assert.deepEqual(pick(await one(id), 'perDay', 'sold', 'stock', 'daysLeft', 'orderBy', 'orderQty', 'status'),
    { perDay: 1.5, sold: 45, stock: 15, daysLeft: 10, orderBy: day(0), orderQty: 45, status: 'now' });
});

test('a new product counts its own days, an empty shelf does not count, other stock moves are not sales', async () => {
  const fresh = await make('F New', [[3, 'receiving', 20], [1, 'invoice', -8]]);
  assert.deepEqual(pick(await one(fresh), 'days', 'perDay', 'orderQty', 'status'), { days: 4, perDay: 2, orderQty: 68, status: 'now' });
  // on the shelf days 29 to 20 (10) and 4 to 0 (5): 20 sold in 15 days
  const gap = await make('F Gap', [[40, 'opening', 10], [20, 'invoice', -10], [4, 'receiving', 50], [2, 'invoice', -10]]);
  assert.deepEqual(pick(await one(gap), 'days', 'sold', 'perDay', 'orderQty', 'status'), { days: 15, sold: 20, perDay: 1.33, orderQty: 14, status: 'ok' });
  const lost = await make('F Lost', [[40, 'opening', 10], [5, 'adjustment', -8]]);
  assert.deepEqual(pick(await one(lost), 'perDay', 'daysLeft', 'orderBy', 'orderQty', 'status'), { perDay: 0, daysLeft: null, orderBy: null, orderQty: 0, status: 'none' });
  const old = await make('F Old', [[60, 'opening', 50], [35, 'invoice', -20]]);
  assert.equal((await one(old)).status, 'none', 'sales before the 30 days are not counted');
});

test('soon: the order point within a week', async () => {
  const id = await make('F Soon', [[40, 'opening', 45], [10, 'invoice', -30]]);
  assert.deepEqual(pick(await one(id), 'perDay', 'orderBy', 'status'), { perDay: 1, orderBy: day(5), status: 'soon' });
});

test('sold below zero: the shortage is ordered too', async () => {
  const id = await make('F Below', [[40, 'opening', 25], [10, 'invoice', -30]]);
  assert.deepEqual(pick(await one(id), 'stock', 'daysLeft', 'orderQty', 'status'), { stock: -5, daysLeft: 0, orderQty: 45, status: 'now' });
});

test('open purchase orders count, cancelled ones do not; goods in transit count for everywhere', async () => {
  const id = await make('F Ordered', [[40, 'opening', 60], [10, 'invoice', -45]]);
  assert.equal((await one(id)).status, 'now');
  const order = await po(id, 45);
  assert.deepEqual(pick(await one(id), 'onOrder', 'orderQty', 'status', 'orderBy'), { onOrder: 45, orderQty: 0, status: 'ok', orderBy: day(30) });
  await srv.db.query(`UPDATE purchase_orders SET status = 'cancelled' WHERE id = $1`, [order.id]);
  assert.deepEqual(pick(await one(id), 'onOrder', 'status'), { onOrder: 0, status: 'now' });

  expectStatus(await api.put('/settings/inventory', { twoStepTransfers: true }), 200);
  const moving = await make('F Moving', [[40, 'opening', 90], [10, 'invoice', -30]]);
  const before = await one(moving);
  expectStatus(await api.post('/transfers', { fromLocationId: main.id, toLocationId: wh.id, items: [{ productId: moving, quantity: 50 }] }), 201);
  const sent = await one(moving);
  assert.deepEqual([sent.stock, sent.onOrder], [10, 50]);
  assert.deepEqual(pick(sent, 'perDay', 'orderQty', 'orderBy', 'status'), pick(before, 'perDay', 'orderQty', 'orderBy', 'status'));
});

test('a real invoice moves it, and cancelling it takes it back', async () => {
  const p = await fx.product(api, { name: 'F Real', quantity: 50, categoryId: cat.id });
  const inv = await fx.invoice(api, { product: p, quantity: 5, amount: 50 });
  assert.deepEqual(pick(await one(p.id), 'sold', 'days', 'perDay', 'stock'), { sold: 5, days: 1, perDay: 5, stock: 45 });
  expectStatus(await api.post(`/invoices/${inv.id}/cancel`, { reason: 'Test' }), 200);
  assert.deepEqual(pick(await one(p.id), 'sold', 'status', 'stock'), { sold: 0, status: 'none', stock: 50 });
});

test('the list: most urgent first, counts, filters, search, pages', async () => {
  const all = await get();
  const order = ['now', 'soon', 'ok', 'none'];
  assert.deepEqual(all.products.map((p) => p.status), all.products.map((p) => p.status).sort((a, b) => order.indexOf(a) - order.indexOf(b)));
  assert.equal(Object.values(all.counts).reduce((a, n) => a + n, 0), all.pagination.total);
  const now = await get({ status: 'now', limit: 2, page: 2 });
  assert.equal(now.pagination.total, all.counts.now);
  assert.deepEqual(now.counts, all.counts, 'the cards keep their counts');
  assert.deepEqual(now.products.map((p) => p.id), all.products.slice(2, 4).map((p) => p.id));
  assert.deepEqual((await get({ search: 'f stea' })).products.map((p) => p.name), ['F Steady']);
  assert.equal((await api.get('/inventory/forecast', { status: 'x' })).status, 422);
});

test('per category: the counts and sums of its products, whichever category is picked', async () => {
  const other = await fx.category(api, 'Forecast Other');
  const p = await fx.product(api, { name: 'F Elsewhere', quantity: 0, categoryId: other.id });
  await history(srv.db, p.id, main.id, [[40, 'opening', 60], [10, 'invoice', -45]]);
  const mine = await get();
  const of = (list, id) => list.categories.find((c) => c.id === id);
  const sum = (k, rows = mine.products) => rows.reduce((a, x) => a + x[k], 0);
  const c = of(mine, cat.id);
  assert.deepEqual(pick(c, 'now', 'soon', 'ok', 'none'), mine.counts);
  assert.deepEqual([c.products, c.stock, c.onOrder, c.orderQty], [mine.pagination.total, sum('stock'), sum('onOrder'), sum('orderQty', mine.products.filter((x) => x.status === 'now'))]);
  assert.deepEqual(pick(of(mine, other.id), 'name', 'products', 'now', 'perDay', 'stock', 'orderQty'), { name: 'Forecast Other', products: 1, now: 1, perDay: 1.5, stock: 15, orderQty: 45 });
  assert.deepEqual((await get({ search: 'F Elsewhere' })).categories.map((x) => x.name), ['Forecast Other'], 'the search narrows them');
});

test('settings change the answer; wrong values are refused', async () => {
  const id = (await get({ search: 'F Steady' })).products[0].id;
  for (const bad of [{ leadDays: '', safetyDays: 3, coverDays: 30 }, { leadDays: 7, safetyDays: 3, coverDays: 0 }, { leadDays: 1.5, safetyDays: 3, coverDays: 30 }, { leadDays: -1, safetyDays: 3, coverDays: 30 }]) {
    assert.equal((await api.put('/settings/forecast', bad)).status, 422);
  }
  expectStatus(await api.put('/settings/forecast', { leadDays: 14, safetyDays: 6, coverDays: 60 }), 200);
  // order point 2 × 20 = 40 = the stock; 40 + 120 − 40
  assert.deepEqual(pick(await one(id), 'status', 'orderQty'), { status: 'now', orderQty: 120 });
  expectStatus(await api.put('/settings/forecast', { leadDays: 7, safetyDays: 3, coverDays: 30 }), 200);
});

test('who sees it: the Inventory right; staff tied to a location get that location alone, and no money', async () => {
  const clerk = await fx.staff(api, srv.url, { products: { view: true } });
  assert.equal((await clerk.get('/inventory/forecast')).status, 403);
  assert.equal((await clerk.put('/settings/forecast', { leadDays: 1, safetyDays: 1, coverDays: 1 })).status, 403);
  const id = await make('F Two places', [[40, 'opening', 100], [10, 'invoice', -30]]);
  await history(srv.db, id, wh.id, [[40, 'opening', 80], [10, 'invoice', -60]]);
  const order = await po(id, 7, wh.id);
  assert.deepEqual(pick(await one(id), 'stock', 'sold', 'onOrder'), { stock: 90, sold: 90, onOrder: 7 });
  const tied = await fx.staff(api, srv.url, { inventory: { view: true } }, { locationId: wh.id });
  assert.deepEqual(pick(await one(id, tied), 'stock', 'sold', 'onOrder', 'status'), { stock: 20, sold: 60, onOrder: 7, status: 'soon' });
  assert.ok(!/cost|price|value/i.test(JSON.stringify(Object.keys((await one(id, tied))))));
  assert.ok(order.id);
});
