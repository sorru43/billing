// Module 8 stock reports: the location filter on Inventory / Low stock / Out of stock, and the Stock
// movement and Transfer reports with their filters, totals and rights.
// Own database billing_autotest_stockreports, port 3742.
import { test, before, after, describe } from 'node:test';
import assert from 'node:assert/strict';
import { startServer, Api, ADMIN, expectStatus, today } from '../lib/harness.js';
import * as fx from '../lib/fixtures.js';

let srv;
let admin;
let main; // the default location (a shop)
let wh1;
let wh2;
let shop;

let seq = 0;
const location = async (name, type) => expectStatus(await admin.post('/locations', {
  code: `G${Date.now().toString(36).slice(-4)}${seq++}`.toUpperCase(), name, type, canSell: true,
}), 201, 'location').data;
// a product with the given units per location ([[loc, n], ...]) in category `cat`
const product = async (name, cat, counts = [], extra = {}) => {
  const p = await fx.product(admin, { name, quantity: 0, categoryId: cat.id });
  expectStatus(await admin.put(`/products/${p.id}`, {
    name, cost: 4, selling_price: 10, top_customer_price: 10, jobber_price: 10, category_id: cat.id, ...extra,
  }), 200, 'details');
  for (const [loc, n] of counts) await fx.countAt(admin, p.id, loc.id, n);
  return { id: p.id, name };
};
const view = async (q, api = admin) => expectStatus(await api.get('/reports/view', q), 200, `report ${q.type}`).data;
const summary = (rep) => Object.fromEntries(rep.summary.map((s) => [s.label, s.value]));

before(async () => {
  srv = await startServer({ name: 'billing_autotest_stockreports', port: 3742 });
  admin = await new Api(srv.url).login(ADMIN.email, ADMIN.password);
  main = (await admin.get('/locations/options')).data.find((l) => l.isDefault);
  wh1 = await location('Grid WH One', 'warehouse');
  wh2 = await location('Grid WH Two', 'warehouse');
  shop = await location('Grid Shop', 'shop');
});
after(async () => {
  await srv?.stop();
});

describe('inventory reports by location', () => {
  test('Inventory, Low stock and Out of stock read the picked location\'s quantities', async () => {
    const cat = await fx.category(admin);
    await product('Rep Inv A', cat, [[wh1, 3], [shop, 20]]);
    await product('Rep Inv B', cat, [[shop, 6]]);
    const rows = (rep) => rep.rows.map((x) => [x.name, x.qty]);
    const all = await view({ type: 'inventory', categoryId: cat.id });
    assert.deepEqual(rows(all), [['Rep Inv A', 23], ['Rep Inv B', 6]]);
    const atWh = await view({ type: 'inventory', categoryId: cat.id, locationId: wh1.id });
    assert.deepEqual(rows(atWh), [['Rep Inv A', 3], ['Rep Inv B', 0]]);
    assert.equal(summary(atWh)['Units in Stock'], 3);
    assert.equal(summary(atWh)['Stock Value (Cost)'], '$12.00');
    assert.match(atWh.subtitle, /at Grid WH One/);
    assert.deepEqual(rows(await view({ type: 'low-stock', categoryId: cat.id, locationId: wh1.id })), [['Rep Inv A', 3]]);
    assert.deepEqual(rows(await view({ type: 'low-stock', categoryId: cat.id })), [['Rep Inv A', 23]], 'low at the warehouse, shown with its total');
    assert.deepEqual(rows(await view({ type: 'out-of-stock', categoryId: cat.id, locationId: wh1.id })), [['Rep Inv B', 0]]);
    assert.deepEqual(rows(await view({ type: 'out-of-stock', categoryId: cat.id })), []);

    // someone tied to the shop gets the shop's count, whichever location they pick
    const staff = await fx.staff(admin, srv.url, { report_inventory: { view: true }, report_low_stock: { view: true } });
    await srv.db.query(`UPDATE users SET location_id = $1 WHERE username = $2`, [shop.id, staff.username]);
    for (const q of [{}, { locationId: wh1.id }]) {
      assert.deepEqual(rows(await view({ type: 'inventory', categoryId: cat.id, ...q }, staff)), [['Rep Inv A', 20], ['Rep Inv B', 6]]);
    }
  });
});

describe('stock movement report', () => {
  test('filters by location, product, reason, user and date; totals in and out', async () => {
    const cat = await fx.category(admin);
    const p = await product('Rep Move Widget', cat, [[wh1, 30]]);
    const mover = await fx.staff(admin, srv.url, { transfers: { view: true, create: true } });
    const moverId = (await srv.db.query(`SELECT id FROM users WHERE username = $1`, [mover.username])).rows[0].id;
    const t = expectStatus(await mover.post('/transfers', { fromLocationId: wh1.id, toLocationId: shop.id, items: [{ productId: p.id, quantity: 8 }] }), 201).data;
    const rep = await view({ type: 'stock-movement', product: 'Rep Move Widget' });
    assert.deepEqual(summary(rep), { Movements: 3, 'Units In': 38, 'Units Out': 8, Net: 30 });
    const byMover = await view({ type: 'stock-movement', product: 'Rep Move Widget', userId: moverId });
    assert.deepEqual(byMover.rows.map((x) => [x.location, x.reason, x.reference, x.in, x.out, x.balance]).sort(),
      [['Grid Shop', 'Transfer in', t.transferNumber, 8, '', 8], ['Grid WH One', 'Transfer out', t.transferNumber, '', 8, 22]]);
    assert.deepEqual(summary(await view({ type: 'stock-movement', product: 'Rep Move Widget', locationId: shop.id })), { Movements: 1, 'Units In': 8, 'Units Out': 0, Net: 8 });
    assert.deepEqual(summary(await view({ type: 'stock-movement', product: 'Rep Move Widget', reason: 'transfer_out' })), { Movements: 1, 'Units In': 0, 'Units Out': 8, Net: -8 });
    assert.equal(summary(await view({ type: 'stock-movement', product: 'Rep Move Widget', from: today(), until: today() })).Movements, 3);
    const tomorrow = new Date(Date.now() + 2 * 86400000).toLocaleDateString('en-CA');
    assert.equal(summary(await view({ type: 'stock-movement', product: 'Rep Move Widget', from: tomorrow })).Movements, 0);
    assert.equal((await admin.get('/reports/view', { type: 'stock-movement', reason: 'stolen' })).status, 422);
  });
});

describe('transfer report', () => {
  test('filters by From, To, status, user and date; units per transfer and totals', async () => {
    const cat = await fx.category(admin);
    const p = await product('Rep Trf Widget', cat, [[wh2, 50]]);
    const move = async (to, n) => expectStatus(await admin.post('/transfers', { fromLocationId: wh2.id, toLocationId: to.id, items: [{ productId: p.id, quantity: n }] }), 201).data;
    const a = await move(shop, 10);
    const b = await move(main, 4);
    const c = await move(shop, 3);
    expectStatus(await admin.post(`/transfers/${c.id}/cancel`, { reason: 'wrong' }), 200);
    const rep = await view({ type: 'transfers', fromLocationId: wh2.id });
    assert.deepEqual(rep.rows.map((x) => [x.number, x.from, x.to, x.lines, x.qty, x.status]).sort(), [
      [a.transferNumber, 'Grid WH Two', 'Grid Shop', 1, 10, 'Completed'],
      [b.transferNumber, 'Grid WH Two', main.name, 1, 4, 'Completed'],
      [c.transferNumber, 'Grid WH Two', 'Grid Shop', 1, 3, 'Cancelled'],
    ].sort());
    assert.deepEqual(summary(rep), { Transfers: 3, 'Units Moved': 14, 'Cancelled (1)': '3 units' });
    assert.deepEqual(summary(await view({ type: 'transfers', fromLocationId: wh2.id, toLocationId: shop.id, status: 'completed' })),
      { Transfers: 1, 'Units Moved': 10, 'Cancelled (0)': '0 units' });
    const adminId = (await srv.db.query(`SELECT id FROM users WHERE email = $1`, [ADMIN.email])).rows[0].id;
    assert.equal(summary(await view({ type: 'transfers', fromLocationId: wh2.id, userId: adminId, from: today(), until: today() })).Transfers, 3);
  });

  test('the By filter lists active users only', async () => {
    const gone = await fx.staff(admin, srv.url, { products: { view: true } });
    const kept = await fx.staff(admin, srv.url, { products: { view: true } });
    const idOf = async (u) => (await srv.db.query(`SELECT id FROM users WHERE username = $1`, [u.username])).rows[0].id;
    await srv.db.query(`UPDATE users SET status = false WHERE username = $1`, [gone.username]);
    const ids = (await admin.get('/reports/types')).data.users.map((u) => u.id);
    assert.ok(ids.includes(await idOf(kept)));
    assert.ok(!ids.includes(await idOf(gone)), 'a turned-off user is not offered');
    assert.deepEqual((await admin.get('/transfers/users')).data.map((u) => u.id), ids, 'the transfer history offers the same list');
  });

  test('rights per report; staff tied to a location see only its transfers and movements', async () => {
    const none = await fx.staff(admin, srv.url, { report_inventory: { view: true } });
    assert.equal((await none.get('/reports/view', { type: 'transfers' })).status, 403);
    assert.equal((await none.get('/reports/view', { type: 'stock-movement' })).status, 403);
    assert.equal((await none.post('/reports/send', { type: 'transfers', to: 'x@test.local' })).status, 403);
    assert.equal((await none.get('/reports/types')).data.types.transfers, undefined);
    const cat = await fx.category(admin);
    const p = await product('Rep Own Widget', cat, [[wh1, 9]]);
    const inShop = expectStatus(await admin.post('/transfers', { fromLocationId: wh1.id, toLocationId: shop.id, items: [{ productId: p.id, quantity: 2 }] }), 201).data;
    const elsewhere = expectStatus(await admin.post('/transfers', { fromLocationId: wh1.id, toLocationId: wh2.id, items: [{ productId: p.id, quantity: 3 }] }), 201).data;
    const staff = await fx.staff(admin, srv.url, { report_transfers: { view: true }, report_stock_movement: { view: true } });
    await srv.db.query(`UPDATE users SET location_id = $1 WHERE username = $2`, [shop.id, staff.username]);
    const types = (await staff.get('/reports/types')).data;
    assert.ok(types.types.transfers && types.types['stock-movement']);
    assert.ok(types.users.length > 0, 'names for the By filter');
    assert.deepEqual(types.stockLocation, { id: shop.id, name: 'Grid Shop' }, 'whose stock the reports show');
    assert.equal((await admin.get('/reports/types')).data.stockLocation, null);
    const seen = (await view({ type: 'transfers' }, staff)).rows.map((x) => x.number);
    assert.ok(seen.includes(inShop.transferNumber));
    assert.ok(!seen.includes(elsewhere.transferNumber));
    const moves = await view({ type: 'stock-movement', product: 'Rep Own Widget' }, staff);
    assert.deepEqual(moves.rows.map((x) => [x.location, x.in]), [['Grid Shop', 2]]);
  });
});

describe('reports for someone who does not see prices', () => {
  test('for a Location Manager, Inventory, Low stock and Out of stock leave out cost, selling and value; the Price List is refused and not listed', async () => {
    const cat = await fx.category(admin);
    await product('Rep NoPrice A', cat, [[shop, 3]]);
    const rights = { reports: { view: true, create: true } };
    for (const slug of ['report_inventory', 'report_low_stock', 'report_out_of_stock', 'report_price_list']) rights[slug] = { view: true, create: true };
    const keeper = await fx.locationManager(admin, srv.url, shop, rights);
    try {
      const types = expectStatus(await keeper.get('/reports/types'), 200).data;
      assert.ok(types.types.inventory, 'inventory is listed');
      assert.equal(types.types['price-list'], undefined, 'no Price List');
      assert.equal(types.canSend['price-list'], false);
      assert.equal((await keeper.get('/reports/view', { type: 'price-list' })).status, 403);
      assert.equal((await keeper.post('/reports/send', { type: 'price-list', to: 'x@test.local' })).status, 403, 'not by email either');

      for (const type of ['inventory', 'low-stock', 'out-of-stock']) {
        const rep = await view({ type, categoryId: cat.id }, keeper);
        assert.deepEqual(rep.columns.map((c) => c.key), ['name', 'barcode', 'category', 'qty'], type);
        assert.deepEqual(rep.summary.map((x) => x.label), ['Products', 'Units in Stock'], type);
        assert.ok(rep.rows.every((r) => r.cost === undefined && r.selling === undefined && r.value === undefined), type);
      }
      const mine = await view({ type: 'inventory', categoryId: cat.id }, keeper);
      assert.deepEqual(mine.rows.map((r) => [r.name, r.qty]), [['Rep NoPrice A', 3]]);
    } finally {
      await keeper.restore();
    }
    const full = await view({ type: 'inventory', categoryId: cat.id });
    assert.ok(full.columns.some((c) => c.key === 'cost') && summary(full)['Stock Value (Cost)'], 'the admin keeps them');
    const clerk = await fx.staff(admin, srv.url, rights);
    await srv.db.query(`UPDATE users SET location_id = $1 WHERE username = $2`, [shop.id, clerk.username]);
    assert.ok((await clerk.get('/reports/types')).data.types['price-list'], 'other staff tied to a shop keep the Price List');
    assert.ok((await view({ type: 'inventory', categoryId: cat.id }, clerk)).columns.some((c) => c.key === 'cost'));
  });

  test('a Location Manager given every report gets the stock reports only; each money report is refused on screen and by email', async () => {
    const NO_MONEY = "A Location Manager doesn't see billing or money; ask office staff";
    const STOCK = ['inventory', 'low-stock', 'out-of-stock', 'stock-movement', 'transfers'];
    const MONEY = ['sales', 'unpaid', 'paid', 'price-list', 'cheques', 'overrides', 'expenses'];
    const rights = { reports: { view: true, create: true }, staff: { view: true } };
    for (const slug of ['sales', 'unpaid', 'paid', 'inventory', 'low_stock', 'out_of_stock', 'price_list', 'cheques', 'overrides', 'expenses', 'stock_movement', 'transfers']) {
      rights[`report_${slug}`] = { view: true, create: true };
    }
    const keeper = await fx.locationManager(admin, srv.url, shop, rights);
    try {
      const types = expectStatus(await keeper.get('/reports/types'), 200).data;
      assert.deepEqual(Object.keys(types.types).sort(), [...STOCK].sort(), 'only the stock reports are listed');
      for (const type of MONEY) {
        assert.equal(types.canSend[type], false, `${type}: not sendable`);
        const seen = await keeper.get('/reports/view', { type });
        assert.equal(seen.status, 403, `${type} on screen`);
        assert.equal(seen.message, NO_MONEY, `${type} on screen`);
        const sent = await keeper.post('/reports/send', { type, to: 'x@test.local' });
        assert.equal(sent.status, 403, `${type} by email`);
        assert.equal(sent.message, NO_MONEY, `${type} by email`);
      }
      const sales = await keeper.get('/reports/sales');
      assert.equal(sales.status, 403);
      assert.equal(sales.message, NO_MONEY);
      for (const type of STOCK) expectStatus(await keeper.get('/reports/view', { type }), 200, type);
    } finally {
      await keeper.restore();
    }
  });

  test('the By list of someone tied to a location names only those who moved stock or made a transfer there', async () => {
    const cat = await fx.category(admin);
    const p = await product('Rep By Here', cat, [[wh1, 10]]);
    const here = await fx.staff(admin, srv.url, { stock_adjustments: { create: true } });
    await srv.db.query(`UPDATE users SET location_id = $1 WHERE username = $2`, [wh2.id, here.username]);
    expectStatus(await admin.post('/transfers', { fromLocationId: wh1.id, toLocationId: wh2.id, items: [{ productId: p.id, quantity: 4 }] }), 201);
    expectStatus(await here.post('/stock/count', { lines: [{ productId: p.id, locationId: wh2.id, count: 3, seen: 4, reasonKey: 'damaged', note: 'Broken' }] }), 201);
    const elsewhere = await fx.staff(admin, srv.url, { transfers: { view: true, create: true } });
    expectStatus(await elsewhere.post('/transfers', { fromLocationId: wh1.id, toLocationId: main.id, items: [{ productId: p.id, quantity: 1 }] }), 201);
    const idOf = async (api) => (await srv.db.query(`SELECT id FROM users WHERE username = $1`, [api.username])).rows[0].id;
    const adminId = (await srv.db.query(`SELECT id FROM users WHERE email = $1`, [ADMIN.email])).rows[0].id;

    const viewer = await fx.staff(admin, srv.url, { reports: { view: true }, report_stock_movement: { view: true }, transfers: { view: true } });
    await srv.db.query(`UPDATE users SET location_id = $1 WHERE username = $2`, [wh2.id, viewer.username]);
    const listed = (await viewer.get('/reports/types')).data.users.map((u) => u.id);
    assert.ok(listed.includes(await idOf(here)), 'adjusted at WH2');
    assert.ok(listed.includes(adminId), 'made a transfer into WH2');
    assert.ok(!listed.includes(await idOf(elsewhere)), 'only moved stock elsewhere');
    assert.deepEqual((await viewer.get('/transfers/users')).data.map((u) => u.id).sort(), [...listed].sort(), 'the same list on Transfers');
    const elsewhereId = await idOf(elsewhere);
    assert.ok((await admin.get('/reports/types')).data.users.some((u) => u.id === elsewhereId), 'others keep every active user');
    assert.ok((await admin.get('/transfers/users')).data.some((u) => u.id === elsewhereId));
  });
});
