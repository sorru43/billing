// Module 8, REQ-8.10 and the rest of REQ-8.01 / REQ-8.07: the seeded Location Manager role (own stock,
// own transfers, no billing), "Create manager login" on a location, the manager picker, users tied to a
// location, Settings → Inventory → staffSeeAllLocations, and the matrix grid lookup on New Transfer.
// Own database billing_autotest_managers, port 3771.
import { test, before, after, describe } from 'node:test';
import assert from 'node:assert/strict';
import { startServer, Api, ADMIN, expectStatus, today } from '../lib/harness.js';
import * as fx from '../lib/fixtures.js';

let srv;
let admin;
let main; // the default location
let wh1;
let shop;
let shop2;
let cat;

let seq = 0;
const location = async (extra = {}) => expectStatus(await admin.post('/locations', {
  code: `M${Date.now().toString(36).slice(-4)}${seq++}`.toUpperCase(), name: `Mgr Loc ${seq}`, type: 'warehouse', canSell: true, ...extra,
}), 201, 'location').data;
// a product counted at each location given: [[loc, n], ...]
const product = async (counts, extra = {}) => {
  const name = extra.name || `Mgr product ${seq++}`;
  const id = (await fx.product(admin, { name, quantity: 0, categoryId: cat.id })).id;
  for (const [loc, n] of counts) {
    expectStatus(await admin.put(`/products/${id}`, {
      name, cost: 5, selling_price: 10, top_customer_price: 10, jobber_price: 10, category_id: cat.id, quantity: n, location_id: loc.id,
    }), 200, 'count');
  }
  return { id, name };
};
const move = (api, from, to, lines) => api.post('/transfers', {
  fromLocationId: from.id, toLocationId: to.id, items: lines.map(([p, quantity]) => ({ productId: p.id, quantity })),
});
const loginBody = (extra = {}) => ({ firstName: 'Shop', lastName: 'Manager', username: `mgr${Date.now().toString(36)}${seq++}`, password: 'Manager-Test-123', ...extra });
// "Create manager login" on `loc`, then signed in as that manager
const manager = async (loc) => {
  const body = loginBody();
  expectStatus(await admin.post(`/locations/${loc.id}/manager-login`, body), 201, 'manager login');
  const a = await new Api(srv.url).login(body.username, body.password);
  a.username = body.username;
  return a;
};
const managerRole = async () => (await admin.get('/roles', { limit: 100 })).data.roles.find((r) => r.roleName === 'Location Manager');

before(async () => {
  srv = await startServer({ name: 'billing_autotest_managers', port: 3771 });
  admin = await new Api(srv.url).login(ADMIN.email, ADMIN.password);
  cat = await fx.category(admin);
  main = (await admin.get('/locations/options')).data.find((l) => l.isDefault);
  wh1 = await location({ name: 'Mgr WH1' });
  shop = await location({ name: 'Mgr Shop', type: 'shop' });
  shop2 = await location({ name: 'Mgr Shop Two', type: 'shop' });
});
after(async () => {
  await srv?.stop();
});

describe('the Location Manager role', () => {
  test('is seeded once with Dashboard, Products view, Stock by location view and Transfers view / create, and no billing', async () => {
    const role = await managerRole();
    assert.ok(role, 'seeded');
    const perms = (await admin.get(`/roles/${role.id}/permissions`)).data.permissions;
    const granted = Object.fromEntries(Object.entries(perms).map(([slug, p]) => [slug, Object.keys(p).filter((a) => p[a])]));
    assert.deepEqual(granted, { dashboard: ['view'], products: ['view'], stock_locations: ['view'], transfers: ['view', 'create'] });
    const modules = (await admin.get('/roles/modules')).data.flatMap((g) => g.children.map((c) => c.slug));
    assert.ok(modules.includes('stock_locations'), 'the slug is on the Role Permissions screen');

    // the admin trims the role; running the migration again neither restores it nor adds a second one
    const trimmed = { ...perms, products: { view: false, create: false, edit: false, delete: false } };
    expectStatus(await admin.put(`/roles/${role.id}/permissions`, { permissions: trimmed }), 200);
    srv.migrate();
    const roles = (await admin.get('/roles', { limit: 100 })).data.roles.filter((r) => r.roleName === 'Location Manager');
    assert.equal(roles.length, 1);
    assert.equal((await admin.get(`/roles/${role.id}/permissions`)).data.permissions.products, undefined);
    expectStatus(await admin.put(`/roles/${role.id}/permissions`, { permissions: perms }), 200);
  });

  test('a manager is refused by the invoice, quotation, payment and customer routes', async () => {
    const mgr = await manager(shop);
    const p = await product([[shop, 5]]);
    const sale = { invoiceDate: today(), customerName: 'Walk-in', customerId: null, priceLevel: 'selling', items: [{ productId: p.id, quantity: 1, rate: 10 }], payment: { isNotPaid: true } };
    const calls = [
      ['GET /invoices', () => mgr.get('/invoices')],
      ['POST /invoices', () => mgr.post('/invoices', sale)],
      ['GET /invoices/next-number', () => mgr.get('/invoices/next-number')],
      ['GET /quotations', () => mgr.get('/quotations')],
      ['POST /quotations', () => mgr.post('/quotations', sale)],
      ['GET /payments', () => mgr.get('/payments')],
      ['GET /payments/pending', () => mgr.get('/payments/pending')],
      ['GET /customers', () => mgr.get('/customers')],
      ['GET /customers/options', () => mgr.get('/customers/options')],
      ['POST /customers', () => mgr.post('/customers', { name: 'Nope' })],
      ['GET /reports/sales', () => mgr.get('/reports/sales')],
      ['GET /locations', () => mgr.get('/locations')],
    ];
    for (const [what, call] of calls) assert.equal((await call()).status, 403, what);
    assert.equal((await mgr.get('/dashboard')).status, 200);
    assert.equal((await mgr.get('/transfers')).status, 200);
  });
});

describe('Create manager login', () => {
  test('creates a working login with the Location Manager role, tied to the location, and makes it the manager', async () => {
    const loc = await location({ name: 'Mgr Fresh Shop', type: 'shop' });
    const body = loginBody({ firstName: 'Priya', lastName: 'Shah' });
    const r = expectStatus(await admin.post(`/locations/${loc.id}/manager-login`, body), 201, 'shortcut');
    assert.match(r.message, new RegExp(`Manager login created for Mgr Fresh Shop: they sign in as ${body.username}`));
    assert.equal(r.data.managerName, 'Priya Shah');
    const listed = (await admin.get('/locations', { search: 'Mgr Fresh Shop' })).data.locations[0];
    assert.equal(listed.managerName, 'Priya Shah', 'shown on the Locations list');

    const mgr = await new Api(srv.url).login(body.username, body.password);
    const me = (await mgr.get('/auth/me')).data;
    assert.equal(me.user.locationId, loc.id);
    assert.equal(me.user.roleName, 'Location Manager');
    assert.equal(me.user.id, r.data.managerUserId);
    assert.ok(me.permissions.transfers.create);
    assert.ok(!me.permissions.invoices?.create);
  });

  test('follows the user rules: password length, a login name, a free username; needs Users create too', async () => {
    const loc = await location({ name: 'Mgr Rules Shop', type: 'shop' });
    const short = await admin.post(`/locations/${loc.id}/manager-login`, loginBody({ password: 'short' }));
    assert.equal(short.status, 422);
    assert.match(short.body.errors.password, /at least 10/);
    const none = await admin.post(`/locations/${loc.id}/manager-login`, loginBody({ username: '' }));
    assert.match(none.body.errors.username, /username .* or an email/);
    const first = loginBody();
    expectStatus(await admin.post(`/locations/${loc.id}/manager-login`, first), 201);
    const again = await admin.post(`/locations/${loc.id}/manager-login`, loginBody({ username: first.username }));
    assert.equal(again.status, 422);
    assert.match(again.body.errors.username, /already has this username/);

    const locEditor = await fx.staff(admin, srv.url, { locations: { view: true, edit: true } });
    assert.equal((await locEditor.post(`/locations/${loc.id}/manager-login`, loginBody())).status, 403);
    expectStatus(await admin.patch(`/locations/${loc.id}/status`, { status: false }), 200);
    const off = await admin.post(`/locations/${loc.id}/manager-login`, loginBody());
    assert.equal(off.status, 422);
    assert.match(off.message, /turned off/);
  });

  test('the manager picker lists active staff only; a location save without the manager keeps it', async () => {
    const loc = await location({ name: 'Mgr Picker WH' });
    const active = await fx.staff(admin, srv.url, { products: { view: true } });
    const gone = await fx.staff(admin, srv.url, { products: { view: true } });
    await srv.db.query(`UPDATE users SET status = false WHERE username = $1`, [gone.username]);
    const options = (await admin.get('/locations/managers')).data;
    const logins = options.map((u) => u.login);
    assert.ok(logins.includes(active.username));
    assert.ok(!logins.includes(gone.username));
    assert.ok(!logins.includes(ADMIN.email), 'staff only');

    const pick = options.find((u) => u.login === active.username);
    const body = { code: loc.code, name: loc.name, type: 'warehouse', managerUserId: pick.id };
    assert.equal(expectStatus(await admin.put(`/locations/${loc.id}`, body), 200).data.managerUserId, pick.id);
    const { managerUserId, ...withoutManager } = body;
    assert.equal(expectStatus(await admin.put(`/locations/${loc.id}`, { ...withoutManager, city: 'Newark' }), 200).data.managerUserId, managerUserId);
    const goneId = (await srv.db.query(`SELECT id FROM users WHERE username = $1`, [gone.username])).rows[0].id;
    assert.match((await admin.put(`/locations/${loc.id}`, { ...body, managerUserId: goneId })).body.errors.managerUserId, /active user/);

    const plain = await fx.staff(admin, srv.url, { locations: { view: true } });
    assert.equal((await plain.get('/locations/managers')).status, 403);
  });
});

describe('own stock', () => {
  test('the product list, product view, search and dashboard show the own location quantity, with no total', async () => {
    const mgr = await manager(shop);
    const p = await product([[wh1, 30], [shop, 7]], { name: 'Mgr Own Qty Widget' });
    const low = await product([[wh1, 50], [shop, 2]], { name: 'Mgr Low At Shop' });

    const list = expectStatus(await mgr.get('/products', { search: 'Mgr Own Qty' }), 200).data;
    assert.deepEqual(list.stockLocation, { id: shop.id, name: 'Mgr Shop' });
    assert.equal(list.products[0].quantity, 7);
    assert.ok(!Object.values(list.products[0]).includes(37), 'the total is not sent');
    const view = expectStatus(await mgr.get(`/products/${p.id}`), 200).data;
    assert.equal(view.quantity, 7);
    assert.equal(view.stockLocation.name, 'Mgr Shop');
    assert.equal((await mgr.get('/products/search', { q: 'Mgr Own Qty' })).data[0].quantity, 7);
    const lowList = (await mgr.get('/products/low-stock')).data.products;
    assert.equal(lowList.find((x) => x.id === low.id)?.quantity, 2, 'low at the shop though the total is 52');
    assert.ok(!lowList.some((x) => x.id === p.id));

    const dash = expectStatus(await mgr.get('/dashboard'), 200).data;
    assert.equal(dash.stockLocation.id, shop.id);
    assert.ok(dash.lowStock.some((x) => x.id === low.id && x.quantity === 2));
    assert.equal(dash.invoices, undefined);

    // the admin still sees totals
    assert.equal((await admin.get(`/products/${p.id}`)).data.quantity, 37);
    assert.equal((await admin.get(`/products/${p.id}`)).data.stockLocation, null);
  });

  test('acceptance: a Shop manager sees only Shop qty, and transfers Shop ↔ WH1 but not WH1 → another shop', async () => {
    const mgr = await manager(shop);
    const p = await product([[wh1, 100], [shop, 50]], { name: 'Mgr Acceptance Item' });
    assert.equal((await mgr.get(`/products/${p.id}`)).data.quantity, 50);

    expectStatus(await move(mgr, wh1, shop, [[p, 10]]), 201, 'WH1 → Shop');
    expectStatus(await move(mgr, shop, wh1, [[p, 4]]), 201, 'Shop → WH1');
    const refused = await move(mgr, wh1, shop2, [[p, 1]]);
    assert.equal(refused.status, 403);
    assert.equal(refused.message, 'You can only move stock in or out of your own location');
    assert.equal((await mgr.get(`/products/${p.id}`)).data.quantity, 56);
    assert.equal((await admin.get(`/products/${p.id}`)).data.quantity, 150, 'the total is unchanged');
  });

  test('transfer history, its detail and the dashboard show only transfers in or out of their location', async () => {
    const mgr = await manager(shop2);
    const p = await product([[wh1, 20]]);
    const mine = expectStatus(await move(admin, wh1, shop2, [[p, 3]]), 201).data;
    const other = expectStatus(await move(admin, wh1, main, [[p, 2]]), 201).data;
    const seen = (await mgr.get('/transfers', { limit: 100 })).data.transfers.map((t) => t.id);
    assert.ok(seen.includes(mine.id));
    assert.ok(!seen.includes(other.id));
    assert.equal((await mgr.get(`/transfers/${other.id}`)).status, 404);
    assert.equal((await mgr.get(`/transfers/${other.id}/pdf`)).status, 404);
    const recent = (await mgr.get('/dashboard')).data.recentTransfers;
    assert.ok(recent.length >= 1);
    assert.ok(recent.every((t) => t.toName === 'Mgr Shop Two' || t.fromName === 'Mgr Shop Two'));
    assert.ok((await admin.get('/dashboard')).data.recentTransfers.some((t) => t.id === other.id));
  });

  test('a manager who may edit products counts at their own location; the other locations stay', async () => {
    const role = await managerRole();
    const perms = (await admin.get(`/roles/${role.id}/permissions`)).data.permissions;
    const p = await product([[wh1, 40], [shop, 5]]);
    const mgr = await manager(shop);
    try {
      expectStatus(await admin.put(`/roles/${role.id}/permissions`, { permissions: { ...perms, products: { view: true, create: false, edit: true, delete: false } } }), 200);
      expectStatus(await mgr.put(`/products/${p.id}`, { name: p.name, cost: 5, selling_price: 10, top_customer_price: 10, jobber_price: 10, category_id: cat.id, quantity: 8 }), 200);
      const rows = (await srv.db.query(`SELECT location_id, quantity FROM product_stock WHERE product_id = $1 AND quantity <> 0 ORDER BY quantity`, [p.id])).rows;
      assert.deepEqual(rows, [{ location_id: shop.id, quantity: 8 }, { location_id: wh1.id, quantity: 40 }]);
    } finally {
      expectStatus(await admin.put(`/roles/${role.id}/permissions`, { permissions: perms }), 200);
    }
  });
});

describe('Settings → Inventory → staffSeeAllLocations', () => {
  test('off (the default): billing staff tied to a location see its stock; on: every location; a manager stays on their own', async () => {
    assert.equal((await admin.get('/settings/inventory')).data.staffSeeAllLocations, false, 'off by default');
    const p = await product([[wh1, 30], [shop, 6]]);
    const cashier = await fx.staff(admin, srv.url, { products: { view: true }, invoices: { create: true } });
    await srv.db.query(`UPDATE users SET location_id = $1 WHERE username = $2`, [shop.id, cashier.username]);
    const untied = await fx.staff(admin, srv.url, { products: { view: true }, invoices: { create: true } });
    const mgr = await manager(shop);
    const qty = async (api) => (await api.get(`/products/${p.id}`)).data.quantity;
    try {
      assert.equal(await qty(cashier), 6);
      assert.equal(await qty(untied), 36, 'not tied to a location: every location');
      assert.equal(await qty(mgr), 6);

      expectStatus(await admin.put('/settings/inventory', { staffSeeAllLocations: true }), 200);
      assert.equal(await qty(cashier), 36);
      assert.equal((await cashier.get('/products', { search: p.name })).data.stockLocation, null);
      assert.equal(await qty(mgr), 6, 'a manager never sees other locations');
    } finally {
      expectStatus(await admin.put('/settings/inventory', { staffSeeAllLocations: false }), 200);
    }
    assert.equal(await qty(cashier), 6);
  });
});

describe('users tied to a location', () => {
  test('the Users screen ties a user to a turned-on location; an edit without it keeps it; blank unties', async () => {
    const role = await managerRole();
    const body = { firstName: 'Tied', username: `tied${Date.now().toString(36)}`, password: 'Tied-User-12345', roleId: role.id, locationId: wh1.id };
    const u = expectStatus(await admin.post('/users', body), 201).data;
    assert.equal(u.locationId, wh1.id);
    const { password, locationId, ...rest } = body;
    assert.equal(expectStatus(await admin.put(`/users/${u.id}`, { ...rest, lastName: 'Again' }), 200).data.locationId, wh1.id);
    assert.equal(expectStatus(await admin.put(`/users/${u.id}`, { ...rest, locationId: '' }), 200).data.locationId, null);

    const off = await location({ name: 'Mgr Off WH' });
    expectStatus(await admin.patch(`/locations/${off.id}/status`, { status: false }), 200);
    const bad = await admin.put(`/users/${u.id}`, { ...rest, locationId: off.id });
    assert.equal(bad.status, 422);
    assert.match(bad.body.errors.locationId, /turned on/);
  });
});

describe('matrix grid on New Transfer', () => {
  test("lists active matrix items, gives each variant's count at From, and the picked cells move", async () => {
    const m = expectStatus(await admin.post('/matrices', {
      name: `Mgr Grid Vape ${seq++}`, category_id: cat.id, attr1_name: 'Flavor', attr1_values: ['Mint', 'Mango'], attr2_name: 'Size', attr2_values: ['S', 'L'],
      cost: 5, selling_price: 10, top_customer_price: 9, jobber_price: 8,
      variants: [['Mint', 'S', 6], ['Mint', 'L', 0], ['Mango', 'S', 3]].map(([option1, option2, quantity]) => ({
        option1, option2, quantity, cost: 5, selling_price: 10, top_customer_price: 9, jobber_price: 8,
      })),
    }), 201, 'matrix').data;
    assert.ok((await admin.get('/transfers/matrices')).data.some((x) => x.id === m.id));

    // the quantities typed on the matrix are totals at the default receive location (the default)
    const grid = expectStatus(await admin.get('/transfers/stock', { locationId: main.id, matrixId: m.id }), 200).data;
    const at = Object.fromEntries(grid.variants.map((v) => [`${v.option1}/${v.option2}`, v.quantity]));
    assert.deepEqual(at, { 'Mint/S': 6, 'Mint/L': 0, 'Mango/S': 3 });
    assert.equal(grid.variants[0].selling_price, undefined, 'no prices on the transfer screen');
    const atWh = (await admin.get('/transfers/stock', { locationId: wh1.id, matrixId: m.id })).data.variants;
    assert.ok(atWh.every((v) => v.quantity === 0));

    const mintS = grid.variants.find((v) => v.option1 === 'Mint' && v.option2 === 'S');
    const mangoS = grid.variants.find((v) => v.option1 === 'Mango' && v.option2 === 'S');
    expectStatus(await move(admin, main, wh1, [[mintS, 4], [mangoS, 3]]), 201, 'grid lines');
    const after = (await admin.get('/transfers/stock', { locationId: wh1.id, matrixId: m.id })).data.variants;
    assert.deepEqual(Object.fromEntries(after.filter((v) => v.quantity).map((v) => [`${v.option1}/${v.option2}`, v.quantity])), { 'Mint/S': 4, 'Mango/S': 3 });
    const over = await move(admin, main, wh1, [[mintS, 3]]);
    assert.equal(over.status, 422, 'more than From holds');

    assert.equal((await admin.get('/transfers/stock', { locationId: main.id, matrixId: 'nope' })).status, 404);
    const viewer = await fx.staff(admin, srv.url, { transfers: { view: true } });
    assert.equal((await viewer.get('/transfers/matrices')).status, 403);
    assert.equal((await viewer.get('/transfers/stock', { locationId: main.id, matrixId: m.id })).status, 403);
  });
});
