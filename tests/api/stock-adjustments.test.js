// Module 8 the product page's stock: a product's stock per location with its low-stock alert, the
// quantity the forms never change, and the movement history with paging and filters. Changing a count
// by hand is in stock-count.test.js.
// Own database billing_autotest_stock_adjust, port 3746.
import { test, before, after, describe } from 'node:test';
import assert from 'node:assert/strict';
import { startServer, Api, ADMIN, expectStatus, today } from '../lib/harness.js';
import * as fx from '../lib/fixtures.js';

let srv;
let admin;
let main;
let wh;
let shop;
let cat;

let seq = 0;
const location = async (extra = {}) => expectStatus(await admin.post('/locations', {
  code: `A${Date.now().toString(36).slice(-4)}${seq++}`.toUpperCase(), name: `Adj Loc ${seq}`, type: 'warehouse', canSell: true, ...extra,
}), 201, 'location').data;
const SETUP = 'Set up for the test';
// a product with `n` units at `loc`
const product = async (n, loc, extra = {}) => {
  const name = extra.name || `Adj product ${seq++}`;
  const id = (await fx.product(admin, { name, quantity: 0, categoryId: cat.id })).id;
  if (extra.body) {
    expectStatus(await admin.put(`/products/${id}`, {
      name, cost: 5, selling_price: 10, top_customer_price: 10, jobber_price: 10, category_id: cat.id, ...extra.body,
    }), 200, 'details');
  }
  if (n) await fx.countAt(admin, id, loc.id, n, SETUP);
  return { id, name };
};
const at = async (p, loc) =>
  (await srv.db.query(`SELECT quantity FROM product_stock WHERE product_id = $1 AND location_id = $2`, [p.id, loc.id])).rows[0]?.quantity ?? 0;
const total = async (p) => (await srv.db.query(`SELECT quantity FROM products WHERE id = $1`, [p.id])).rows[0].quantity;
// a count that differs from the stock by `change`
const adjust = async (api, p, loc, change, note = 'Stock count') => {
  const now = await at(p, loc);
  return api.post('/stock/count', { lines: [{ productId: p.id, locationId: loc.id, count: now + change, seen: now, reasonKey: 'count_correction', note }] });
};

before(async () => {
  srv = await startServer({ name: 'billing_autotest_stock_adjust', port: 3746 });
  admin = await new Api(srv.url).login(ADMIN.email, ADMIN.password);
  cat = await fx.category(admin);
  main = (await admin.get('/locations/options')).data.find((l) => l.isDefault);
  wh = await location({ name: 'Adj Warehouse' });
  shop = await location({ name: 'Adj Shop', type: 'shop' });
});
after(async () => {
  await srv?.stop();
});

describe('who may adjust', () => {
  test('the Role Permissions screen lists Stock adjustments with Create only', async () => {
    const groups = (await admin.get('/roles/modules')).data;
    const row = groups.flatMap((g) => g.children).find((c) => c.slug === 'stock_adjustments');
    assert.deepEqual(row.actions, ['create']);
    const role = expectStatus(await admin.post('/roles', { roleName: 'Adj Only Role', status: true }), 201).data;
    expectStatus(await admin.put(`/roles/${role.id}/permissions`, {
      permissions: { stock_adjustments: { view: true, create: true, edit: true, delete: true } },
    }), 200);
    const saved = (await srv.db.query(`SELECT can_view, can_create, can_edit, can_delete FROM role_permissions WHERE role_id = $1`, [role.id])).rows;
    assert.deepEqual(saved, [{ can_view: false, can_create: true, can_edit: false, can_delete: false }]);
  });
});

describe('product stock per location', () => {
  test('each turned-on location with its quantity and low-stock alert, and the total', async () => {
    const p = await product(20, wh, { body: { low_stock_alert: 6 } });
    expectStatus(await adjust(admin, p, shop, 3, 'Opening count'), 201);
    const s = expectStatus(await admin.get(`/products/${p.id}/stock`), 200).data;
    assert.equal(s.total, 23);
    assert.equal(s.alertLevel, 6);
    assert.equal(s.low, false);
    const by = Object.fromEntries(s.locations.map((l) => [l.name, [l.quantity, l.alertLevel, l.low]]));
    assert.deepEqual(by['Adj Warehouse'], [20, 6, false]);
    assert.deepEqual(by['Adj Shop'], [3, 6, true]);
    assert.deepEqual(by[main.name], [0, 6, false], 'zero is out of stock, not low');
    assert.equal(s.locations[0].locationId, main.id, 'the default location first');
    assert.ok(!s.locations.some((l) => l.name === 'Adj Closed'), 'a turned-off location without stock is left out');
    assert.equal((await admin.get('/products/00000000-0000-4000-8000-000000000000/stock')).status, 404);
  });

  test('needs Products view; staff tied to a location see only it, billing staff all when the setting allows', async () => {
    const p = await product(8, wh);
    expectStatus(await adjust(admin, p, shop, 5, 'Count'), 201);
    const nobody = await fx.staff(admin, srv.url, { customers: { view: true } });
    assert.equal((await nobody.get(`/products/${p.id}/stock`)).status, 403);
    assert.equal((await nobody.get(`/products/${p.id}/movements`)).status, 403);
    const tie = (u) => srv.db.query(`UPDATE users SET location_id = $1 WHERE username = $2`, [shop.id, u.username]);
    const onlyShop = async (u) => {
      const s = (await u.get(`/products/${p.id}/stock`)).data;
      assert.deepEqual(s.locations.map((l) => [l.name, l.quantity]), [['Adj Shop', 5]]);
      assert.equal(s.total, null);
      const seen = (await u.get(`/products/${p.id}/movements`, { limit: 100 })).data.movements;
      assert.ok(seen.length && seen.every((m) => m.locationId === shop.id));
    };
    const viewer = await fx.staff(admin, srv.url, { products: { view: true } });
    const cashier = await fx.staff(admin, srv.url, { products: { view: true }, invoices: { view: true, create: true } });
    await tie(viewer);
    await tie(cashier);
    await onlyShop(viewer);
    await onlyShop(cashier);
    expectStatus(await admin.put('/settings/inventory', { staffSeeAllLocations: true }), 200);
    try {
      await onlyShop(viewer);
      const s = (await cashier.get(`/products/${p.id}/stock`)).data;
      assert.ok(s.locations.length > 1, 'billing staff see every location');
      assert.equal(s.total, 13);
    } finally {
      expectStatus(await admin.put('/settings/inventory', { staffSeeAllLocations: false }), 200);
    }
  });
});

describe("a location's own low-stock alert", () => {
  test('set from the product page, blank goes back to the product level; Low follows it; needs Products edit', async () => {
    const p = await product(4, wh, { body: { low_stock_alert: 2 } });
    const row = async () => (await admin.get(`/products/${p.id}/stock`)).data.locations.find((l) => l.locationId === wh.id);
    assert.deepEqual(await row().then((l) => [l.alertLevel, l.lowStockAlert, l.low]), [2, null, false]);

    const r = expectStatus(await admin.put(`/products/${p.id}/stock/${wh.id}`, { lowStockAlert: 10 }), 200, 'set');
    assert.equal(r.message, `${p.name} at Adj Warehouse: alert at 10`);
    assert.deepEqual(await row().then((l) => [l.alertLevel, l.lowStockAlert, l.low]), [10, 10, true]);
    const grid = (await admin.get('/stock', { q: p.name, filter: 'low' })).data.products;
    assert.deepEqual(grid.map((x) => x.low), [[wh.id]], 'the grid reads the same level');
    const report = (await admin.get('/reports/view', { type: 'low-stock', locationId: wh.id })).data.rows.map((x) => x.name);
    assert.ok(report.includes(p.name), 'and the low stock report');

    expectStatus(await admin.put(`/products/${p.id}/stock/${wh.id}`, { lowStockAlert: null }), 200, 'blank');
    assert.deepEqual(await row().then((l) => [l.alertLevel, l.lowStockAlert, l.low]), [2, null, false]);
    assert.equal(await at(p, wh), 4, 'the count is untouched');

    for (const bad of [-1, 1.5, '3', true]) {
      assert.equal((await admin.put(`/products/${p.id}/stock/${wh.id}`, { lowStockAlert: bad })).status, 422, JSON.stringify(bad));
    }
    assert.equal((await admin.put(`/products/${p.id}/stock/00000000-0000-4000-8000-000000000000`, { lowStockAlert: 1 })).status, 404);
    const viewer = await fx.staff(admin, srv.url, { products: { view: true } });
    assert.equal((await viewer.put(`/products/${p.id}/stock/${wh.id}`, { lowStockAlert: 1 })).status, 403);
    const editor = await fx.staff(admin, srv.url, { products: { view: true, edit: true } });
    await srv.db.query(`UPDATE users SET location_id = $1 WHERE username = $2`, [shop.id, editor.username]);
    assert.equal((await editor.put(`/products/${p.id}/stock/${wh.id}`, { lowStockAlert: 1 })).status, 403, 'tied to the shop: not the warehouse');
    expectStatus(await editor.put(`/products/${p.id}/stock/${shop.id}`, { lowStockAlert: 1 }), 200, 'own location');
  });

  test('staff tied to a location set only its alert, even when they may see every location', async () => {
    const p = await product(4, wh);
    const seller = await fx.staff(admin, srv.url, { invoices: { view: true, create: true }, products: { view: true, edit: true } });
    await srv.db.query(`UPDATE users SET location_id = $1 WHERE username = $2`, [shop.id, seller.username]);
    expectStatus(await admin.put('/settings/inventory', { staffSeeAllLocations: true }), 200);
    try {
      assert.equal((await seller.get(`/products/${p.id}/stock`)).data.locations.length > 1, true, 'they see every location');
      const r = await seller.put(`/products/${p.id}/stock/${wh.id}`, { lowStockAlert: 1 });
      assert.equal(r.status, 403);
      assert.equal((await srv.db.query(`SELECT low_stock_alert FROM product_stock WHERE product_id = $1 AND location_id = $2`, [p.id, wh.id])).rows[0].low_stock_alert, null);
      expectStatus(await seller.put(`/products/${p.id}/stock/${shop.id}`, { lowStockAlert: 2 }), 200, 'own location');
    } finally {
      expectStatus(await admin.put('/settings/inventory', { staffSeeAllLocations: false }), 200);
    }
  });
});

describe('quantity on the product and matrix forms', () => {
  const body = (p, extra = {}) => ({ name: p.name, cost: 5, selling_price: 10, top_customer_price: 10, jobber_price: 10, category_id: cat.id, ...extra });

  const REFUSED = "Change stock with Adjust stock on the product's stock page";

  test('a changed quantity is refused for everyone, the admin included; the same quantity passes; Adjust changes it', async () => {
    const p = await product(6, main);
    const editor = await fx.staff(admin, srv.url, { products: { view: true, edit: true }, stock_adjustments: { create: true } });
    for (const who of [editor, admin]) {
      const refused = await who.put(`/products/${p.id}`, body(p, { quantity: 9, description: 'new text' }));
      assert.equal(refused.status, 422);
      assert.equal(refused.body.errors.quantity, REFUSED);
    }
    assert.equal(await total(p), 6);
    assert.equal((await admin.get(`/products/${p.id}`)).data.description, '', 'nothing else was saved either');
    expectStatus(await editor.put(`/products/${p.id}`, body(p, { quantity: 6, description: 'same count' })), 200, 'unchanged quantity');
    expectStatus(await editor.put(`/products/${p.id}`, body(p, { description: 'no quantity' })), 200, 'no quantity');

    expectStatus(await adjust(editor, p, main, 3, 'Found in the count'), 201);
    assert.equal(await total(p), 9);
    const last = (await srv.db.query(`SELECT reason, delta, note FROM stock_movements WHERE product_id = $1 ORDER BY created_at DESC LIMIT 1`, [p.id])).rows[0];
    assert.deepEqual(last, { reason: 'adjustment', delta: 3, note: 'Found in the count' });
    assert.equal((await srv.db.query(`SELECT count(*)::int n FROM stock_movements WHERE note = 'Changed on the product form'`)).rows[0].n, 0);
  });

  test('an existing matrix variant keeps its quantity, the admin included; new variants still take opening stock', async () => {
    const variant = (option1, quantity, id) => ({ id, option1, quantity, cost: 5, selling_price: 10, top_customer_price: 10, jobber_price: 10 });
    const m = { name: `Adj Matrix ${seq++}`, category_id: cat.id, attr1_name: 'Flavor', attr1_values: ['Mint', 'Lime'], cost: 5, selling_price: 10, top_customer_price: 10, jobber_price: 10 };
    const made = expectStatus(await admin.post('/matrices', { ...m, attr1_values: ['Mint'], variants: [variant('Mint', 4)] }), 201).data;
    const mint = (await admin.get(`/matrices/${made.id}`)).data.variants[0];
    const editor = await fx.staff(admin, srv.url, { products: { view: true, create: true, edit: true }, stock_adjustments: { create: true } });
    for (const who of [editor, admin]) {
      const refused = await who.put(`/matrices/${made.id}`, { ...m, variants: [variant('Mint', 7, mint.id), variant('Lime', 3)] });
      assert.equal(refused.status, 422);
      assert.equal(refused.body.errors.variants, REFUSED);
    }
    assert.equal((await admin.get(`/matrices/${made.id}`)).data.variants.length, 1, 'nothing saved');
    expectStatus(await editor.put(`/matrices/${made.id}`, { ...m, variants: [variant('Mint', 4, mint.id), variant('Lime', 3)] }), 200, 'same count, new variant with opening stock');
    const after = Object.fromEntries((await admin.get(`/matrices/${made.id}`)).data.variants.map((v) => [v.option1, v.quantity]));
    assert.deepEqual(after, { Mint: 4, Lime: 3 });
    const lime = (await admin.get(`/matrices/${made.id}`)).data.variants.find((v) => v.option1 === 'Lime');
    assert.equal((await srv.db.query(`SELECT reason FROM stock_movements WHERE product_id = $1`, [lime.id])).rows[0].reason, 'opening');
  });

  test('a new product or a new matrix variant is refused an opening quantity below zero, also with out-of-stock selling on', async () => {
    const BELOW = "Opening stock can't be below zero";
    const variant = (option1, quantity, id) => ({ id, option1, quantity, cost: 5, selling_price: 10, top_customer_price: 10, jobber_price: 10 });
    const m = { name: `Adj Below Matrix ${seq++}`, category_id: cat.id, attr1_name: 'Flavor', attr1_values: ['Mint', 'Lime'], cost: 5, selling_price: 10, top_customer_price: 10, jobber_price: 10 };
    const maker = await fx.staff(admin, srv.url, { products: { view: true, create: true, edit: true } });
    expectStatus(await admin.put('/settings/inventory', { allowOutOfStockSales: true }), 200, 'out-of-stock selling on');
    try {
      for (const who of [maker, admin]) {
        const name = `Adj Below ${seq++}`;
        const r = await who.post('/products', body({ name }, { quantity: -50 }));
        assert.deepEqual([r.status, r.message, r.body.errors.quantity], [422, BELOW, BELOW]);
        assert.equal((await srv.db.query(`SELECT count(*)::int AS n FROM products WHERE name = $1`, [name])).rows[0].n, 0);
        const v = await who.post('/matrices', { ...m, variants: [variant('Mint', 2), variant('Lime', -7)] });
        assert.deepEqual([v.status, v.body.errors.variants], [422, BELOW]);
      }
      assert.equal((await srv.db.query(`SELECT count(*)::int AS n FROM product_matrices WHERE name = $1`, [m.name])).rows[0].n, 0);
      expectStatus(await maker.post('/products', body({ name: `Adj Zero ${seq++}` }, { quantity: 0 })), 201, 'zero is fine');
      // a variant sold below zero keeps the number its form shows; a new one beside it can't open below zero
      const made = expectStatus(await admin.post('/matrices', { ...m, attr1_values: ['Mint'], variants: [variant('Mint', 1)] }), 201).data;
      const mint = (await admin.get(`/matrices/${made.id}`)).data.variants[0];
      expectStatus(await admin.post('/invoices', {
        invoiceDate: today(), customerName: 'Adj Walk-in', customerId: null, priceLevel: 'selling',
        items: [{ productId: mint.id, quantity: 3, rate: 10 }], payment: { isNotPaid: true },
      }), 201, 'sold below zero');
      const added = await maker.put(`/matrices/${made.id}`, { ...m, variants: [variant('Mint', -2, mint.id), variant('Lime', -1)] });
      assert.deepEqual([added.status, added.body.errors.variants], [422, BELOW]);
      expectStatus(await maker.put(`/matrices/${made.id}`, { ...m, variants: [variant('Mint', -2, mint.id), variant('Lime', 4)] }), 200, 'the shown -2 passes');
      assert.equal(await total({ id: mint.id }), -2);
    } finally {
      expectStatus(await admin.put('/settings/inventory', { allowOutOfStockSales: false }), 200);
    }
  });

  test("staff tied to a location who see every location can't move another location's stock through the matrix form", async () => {
    const variant = (option1, quantity, id) => ({ id, option1, quantity, cost: 5, selling_price: 10, top_customer_price: 10, jobber_price: 10 });
    const m = { name: `Adj Tied Matrix ${seq++}`, category_id: cat.id, attr1_name: 'Flavor', attr1_values: ['Mint', 'Lime'], cost: 5, selling_price: 10, top_customer_price: 10, jobber_price: 10 };
    const made = expectStatus(await admin.post('/matrices', { ...m, attr1_values: ['Mint'], variants: [variant('Mint', 4)] }), 201).data;
    const mint = (await admin.get(`/matrices/${made.id}`)).data.variants[0];
    const tied = await fx.staff(admin, srv.url, {
      invoices: { view: true, create: true }, products: { view: true, create: true, edit: true }, stock_adjustments: { create: true },
    });
    await srv.db.query(`UPDATE users SET location_id = $1 WHERE username = $2`, [shop.id, tied.username]);
    expectStatus(await admin.put('/settings/inventory', { staffSeeAllLocations: true }), 200);
    try {
      assert.equal((await tied.get(`/matrices/${made.id}`)).data.variants[0].quantity, 4, 'they see the total');
      const moved = await tied.put(`/matrices/${made.id}`, { ...m, variants: [variant('Mint', 9, mint.id)] });
      assert.equal(moved.status, 422);
      assert.equal(await at(mint, main), 4, 'the default location is untouched');
      expectStatus(await tied.put(`/matrices/${made.id}`, { ...m, variants: [variant('Mint', 4, mint.id), variant('Lime', 2)] }), 200);
      const lime = (await admin.get(`/matrices/${made.id}`)).data.variants.find((v) => v.option1 === 'Lime');
      assert.equal(await at(lime, shop), 2, 'a new variant opens at their own location');
      assert.equal(await at(lime, main), 0);
    } finally {
      expectStatus(await admin.put('/settings/inventory', { staffSeeAllLocations: false }), 200);
    }
  });
});

describe('movement history', () => {
  test('newest first with balance, reason, reference, user and time; paged; filtered by location and reason', async () => {
    const p = await product(30, wh);
    const t = expectStatus(await admin.post('/transfers', { fromLocationId: wh.id, toLocationId: shop.id, items: [{ productId: p.id, quantity: 10 }] }), 201).data;
    for (let i = 1; i <= 3; i++) expectStatus(await adjust(admin, p, shop, -1, `Broken ${i}`), 201);
    const inv = expectStatus(await admin.post('/invoices', {
      invoiceDate: today(), customerName: 'Adj Walk-in', customerId: null, priceLevel: 'selling', locationId: shop.id,
      items: [{ productId: p.id, quantity: 2, rate: 10 }], payment: { isNotPaid: true },
    }), 201, 'sale').data;

    const all = expectStatus(await admin.get(`/products/${p.id}/movements`, { limit: 100 }), 200).data;
    assert.equal(all.pagination.total, 7, 'count at wh, transfer out and in, three adjustments, the sale');
    const newest = all.movements[0];
    assert.equal(newest.reason, 'invoice');
    assert.equal(newest.refType, 'invoice');
    assert.equal(newest.refId, inv.id);
    assert.equal(newest.refNumber, inv.invoiceNumber);
    assert.equal(newest.delta, -2);
    assert.equal(newest.balanceAfter, 5);
    assert.equal(newest.locationName, 'Adj Shop');
    assert.equal(newest.userName, 'Test Admin');
    assert.ok(newest.createdAt);

    const page1 = (await admin.get(`/products/${p.id}/movements`, { limit: 2, page: 1 })).data;
    const page2 = (await admin.get(`/products/${p.id}/movements`, { limit: 2, page: 2 })).data;
    assert.deepEqual(page1.pagination, { total: 7, page: 1, limit: 2, totalPages: 4 });
    assert.equal(page2.movements.length, 2);
    assert.deepEqual([...page1.movements, ...page2.movements].map((m) => m.id), all.movements.slice(0, 4).map((m) => m.id));

    const adj = (await admin.get(`/products/${p.id}/movements`, { reason: 'adjustment', limit: 100 })).data.movements;
    assert.deepEqual(adj.map((m) => [m.note, m.balanceAfter]), [['Broken 3', 7], ['Broken 2', 8], ['Broken 1', 9], [SETUP, 30]]);

    const atWh = (await admin.get(`/products/${p.id}/movements`, { location: wh.id, limit: 100 })).data.movements;
    assert.deepEqual(atWh.map((m) => [m.reason, m.delta, m.balanceAfter]).sort(), [['adjustment', 30, 30], ['transfer_out', -10, 20]].sort());
    const tin = (await admin.get(`/products/${p.id}/movements`, { location: shop.id, reason: 'transfer_in' })).data.movements;
    assert.deepEqual(tin.map((m) => [m.refType, m.refId, m.refNumber]), [['transfer', t.id, t.transferNumber]]);
    assert.equal((await admin.get(`/products/${p.id}/movements`, { reason: 'nonsense', limit: 100 })).data.pagination.total, 7, 'an unknown reason is no filter');
  });

  test('product totals still equal the sum of their locations', async () => {
    const { rows } = await srv.db.query(
      `SELECT p.id FROM products p LEFT JOIN product_stock s ON s.product_id = p.id GROUP BY p.id HAVING p.quantity <> coalesce(sum(s.quantity), 0)`,
    );
    assert.deepEqual(rows, []);
  });
});
