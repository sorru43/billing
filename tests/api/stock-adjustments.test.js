// Module 8 stock adjustments and the product page's stock: a signed change at one location with a
// reason, never below zero (also two at once), the Stock adjustments right, a product's stock per
// location with its low-stock alert, and the movement history with paging and filters.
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
const adjust = (api, p, loc, change, reason = 'Stock count') => api.post('/stock/adjust', { productId: p.id, locationId: loc.id, change, reason });
// the adjustments a test made, not the count that set the product up
const adjustments = async (p) => (await srv.db.query(
  `SELECT location_id, delta, balance_after, note, user_id FROM stock_movements
    WHERE product_id = $1 AND reason = 'adjustment' AND ref_type = 'adjustment' AND note <> '${SETUP}' ORDER BY balance_after`,
  [p.id],
)).rows;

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

describe('adjusting stock', () => {
  test('a change at one location moves that location and the total, and records the reason and who', async () => {
    const p = await product(10, wh);
    const r = expectStatus(await adjust(admin, p, wh, -3, '  Damaged in the van  '), 201, 'take off');
    assert.equal(r.message, `${p.name} at Adj Warehouse: 10 → 7`);
    assert.deepEqual(r.data, { productId: p.id, locationId: wh.id, locationName: 'Adj Warehouse', before: 10, quantity: 7, total: 7 });
    expectStatus(await adjust(admin, p, shop, 4, 'Found in the back room'), 201, 'add at a location it never had');
    assert.equal(await at(p, wh), 7);
    assert.equal(await at(p, shop), 4);
    assert.equal(await total(p), 11);
    const adminId = (await srv.db.query(`SELECT id FROM users WHERE email = $1`, [ADMIN.email])).rows[0].id;
    assert.deepEqual((await adjustments(p)).map((m) => [m.location_id, m.delta, m.balance_after, m.note, m.user_id]), [
      [shop.id, 4, 4, 'Found in the back room', adminId],
      [wh.id, -3, 7, 'Damaged in the van', adminId],
    ]);
  });

  test('an adjustment that would go below zero is refused and nothing changes', async () => {
    const p = await product(2, wh);
    const r = await adjust(admin, p, wh, -3, 'Lost');
    assert.equal(r.status, 422);
    assert.equal(r.body.errors.change, `Only 2 of "${p.name}" at Adj Warehouse: the stock can't go below zero`);
    assert.equal((await adjust(admin, p, shop, -1, 'Lost')).status, 422, 'none at the shop');
    expectStatus(await adjust(admin, p, wh, -2, 'Lost'), 201, 'down to exactly zero');
    assert.equal(await at(p, wh), 0);
    assert.equal(await total(p), 0);
    assert.equal((await adjustments(p)).length, 1);
  });

  test('a missing reason, a zero or fractional change, an unknown product or a turned-off location are refused', async () => {
    const p = await product(5, wh);
    const noReason = await admin.post('/stock/adjust', { productId: p.id, locationId: wh.id, change: 1 });
    assert.equal(noReason.status, 422);
    assert.equal(noReason.body.errors.reason, 'Say why the stock changes');
    assert.equal((await adjust(admin, p, wh, 1, '   ')).body.errors.reason, 'Say why the stock changes');
    assert.equal((await adjust(admin, p, wh, 0)).body.errors.change, 'Type how many to add (+) or take off (−)');
    assert.equal((await adjust(admin, p, wh, 1.5)).body.errors.change, 'Whole numbers only');
    assert.equal((await admin.post('/stock/adjust', { locationId: wh.id, change: 1, reason: 'x' })).body.errors.productId, 'Select a product');
    assert.equal((await adjust(admin, { id: '00000000-0000-4000-8000-000000000000' }, wh, 1)).status, 404);
    const closed = await location({ name: 'Adj Closed' });
    expectStatus(await admin.put(`/locations/${closed.id}`, { code: closed.code, name: closed.name, type: 'warehouse', status: false }), 200, 'turn off');
    assert.equal((await adjust(admin, p, closed, 1)).body.errors.locationId, 'Choose a location that is turned on');
    assert.equal(await at(p, wh), 5);
    assert.deepEqual(await adjustments(p), []);
  });

  test('a change that is not a number or a whole number as text (true, "", "3 boxes") is refused; "-2" as text counts', async () => {
    const p = await product(5, wh);
    for (const change of [true, false, '', '3 boxes', '1.5', null, [2], { n: 1 }]) {
      const r = await admin.post('/stock/adjust', { productId: p.id, locationId: wh.id, change, reason: 'Count' });
      assert.equal(r.status, 422, `${JSON.stringify(change)} is refused`);
      assert.ok(r.body.errors.change, JSON.stringify(change));
    }
    assert.equal(await at(p, wh), 5, 'true was not taken as +1');
    expectStatus(await admin.post('/stock/adjust', { productId: p.id, locationId: wh.id, change: '-2', reason: 'Count' }), 201);
    assert.equal(await at(p, wh), 3);
  });

  test('two adjustments taking the last units at the same time: one goes through, the other is refused', async () => {
    const p = await product(5, wh);
    const results = await Promise.all([adjust(admin, p, wh, -4, 'Broken'), adjust(admin, p, wh, -4, 'Broken')]);
    assert.deepEqual(results.map((x) => x.status).sort(), [201, 422]);
    assert.equal(await at(p, wh), 1);
    assert.equal(await total(p), 1);
    assert.equal((await adjustments(p)).length, 1);
  });

  test('two additions at the same time both count, each with its own balance', async () => {
    const p = await product(5, wh);
    const results = await Promise.all([adjust(admin, p, wh, 2, 'Found'), adjust(admin, p, wh, 3, 'Found')]);
    assert.deepEqual(results.map((x) => x.status), [201, 201]);
    assert.equal(await at(p, wh), 10);
    const balances = (await adjustments(p)).map((m) => [m.delta, m.balance_after]);
    const either = [[[2, 7], [3, 10]], [[3, 8], [2, 10]]];
    assert.ok(either.some((b) => JSON.stringify(b) === JSON.stringify(balances)), `one after the other: ${JSON.stringify(balances)}`);
  });
});

describe('who may adjust', () => {
  test('needs Stock adjustments; no existing role has it; staff tied to a location adjust only there', async () => {
    const p = await product(10, wh);
    const editor = await fx.staff(admin, srv.url, { products: { view: true, create: true, edit: true, delete: true }, locations: { view: true, create: true, edit: true, delete: true } });
    const r = await adjust(editor, p, wh, -1);
    assert.equal(r.status, 403);
    assert.equal(r.message, 'You do not have permission to do this');
    const held = (await srv.db.query(`SELECT count(*)::int n FROM role_permissions WHERE module_slug = 'stock_adjustments'`)).rows[0].n;
    assert.equal(held, 0, 'no role was given the new right');

    const adjuster = await fx.staff(admin, srv.url, { stock_adjustments: { create: true } });
    expectStatus(await adjust(adjuster, p, wh, -1, 'Count'), 201, 'with the right');
    await srv.db.query(`UPDATE users SET location_id = $1 WHERE username = $2`, [shop.id, adjuster.username]);
    const elsewhere = await adjust(adjuster, p, wh, -1, 'Count');
    assert.equal(elsewhere.status, 403);
    assert.equal(elsewhere.message, 'You can only adjust stock at your own location');
    expectStatus(await adjust(adjuster, p, shop, 2, 'Count'), 201, 'own location');
    assert.equal(await at(p, wh), 9);
    assert.equal(await at(p, shop), 2);
  });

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
