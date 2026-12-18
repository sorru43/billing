// Module 8, REQ-8.10 and the rest of REQ-8.01 / REQ-8.07: the seeded Location Manager role (own stock,
// own transfers, no billing), "Create manager login" on a location, the manager picker, users tied to a
// location, Settings → Inventory → staffSeeAllLocations, and the matrix grid lookup on New Transfer.
// Own database billing_autotest_managers, port 3771.
import { test, before, after, describe } from 'node:test';
import assert from 'node:assert/strict';
import { startServer, Api, ADMIN, expectStatus, today } from '../lib/harness.js';
import * as fx from '../lib/fixtures.js';

// A few checks call server modules directly. db.js is pointed at a database that does not exist, so a
// call that reads one fails (the server under test gets its own env from startServer).
process.env.DATABASE_URL = 'postgres://nobody@127.0.0.1:1/none';
process.env.JWT_SECRET ||= 'test-secret-test-secret-test-secret-0123456789';
process.env.SETTINGS_ENC_KEY ||= '0'.repeat(64);
const { seesPrices } = await import('../../server/src/locationScope.js');
const { NO_MONEY, MONEY_MODULES } = await import('../../server/src/modules.js');
const { pool } = await import('../../server/src/db.js');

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
  const id = (await fx.product(admin, { name, quantity: 0, cost: 5, categoryId: cat.id })).id;
  for (const [loc, n] of counts) await fx.countAt(admin, id, loc.id, n);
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
  await pool.end();
});

describe('the Location Manager role', () => {
  test('is seeded once with Dashboard, Products view, Stock by location view, Inventory view and Transfers view / create, and no billing', async () => {
    const role = await managerRole();
    assert.ok(role, 'seeded');
    const perms = (await admin.get(`/roles/${role.id}/permissions`)).data.permissions;
    const granted = Object.fromEntries(Object.entries(perms).map(([slug, p]) => [slug, Object.keys(p).filter((a) => p[a])]));
    assert.deepEqual(granted, { dashboard: ['view'], products: ['view'], stock_locations: ['view'], inventory: ['view'], transfers: ['view', 'create'] });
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

  test('"See cost prices" starts off for every existing role: the migration gives it to none, whatever screens the role has', async () => {
    const role = await managerRole();
    const row = { view: true, create: true, edit: false, delete: false };
    const clerk = expectStatus(await admin.post('/roles', { roleName: `Mgr Receiving Clerk ${seq++}`, status: true }), 201).data;
    expectStatus(await admin.put(`/roles/${clerk.id}/permissions`, { permissions: { products: row, receiving: row, report_low_stock: row, import_export: row, stock_locations: row } }), 200);
    // as the database was before the permission rows of 8 December were added
    await srv.db.query(`DELETE FROM settings WHERE key = 'perm_dec8_2026_12_08'`);
    srv.migrate();
    const after = (await admin.get(`/roles/${clerk.id}/permissions`)).data.permissions;
    assert.equal(after.product_cost, undefined, 'a role with products, receivings, reports and the export');
    assert.equal(after.inventory.view, true, 'the Inventory page still goes to roles that see stock by location');
    assert.equal((await admin.get(`/roles/${role.id}/permissions`)).data.permissions.product_cost, undefined, 'nor the Location Manager role');
    const stored = (await srv.db.query(`SELECT count(*)::int AS n FROM role_permissions WHERE module_slug = 'product_cost' AND role_id = $1`, [clerk.id])).rows[0].n;
    assert.equal(stored, 0);
  });

  test('the role permissions say which role is the Location Manager one, for the note on billing rights', async () => {
    const role = await managerRole();
    assert.equal(expectStatus(await admin.get(`/roles/${role.id}/permissions`), 200).data.locationManager, true);
    const other = expectStatus(await admin.post('/roles', { roleName: `Mgr Other Role ${seq++}`, status: true }), 201).data;
    assert.equal(expectStatus(await admin.get(`/roles/${other.id}/permissions`), 200).data.locationManager, false);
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
    assert.match(none.body.errors.username, /employee code or an email/);
    const first = loginBody();
    expectStatus(await admin.post(`/locations/${loc.id}/manager-login`, first), 201);
    const again = await admin.post(`/locations/${loc.id}/manager-login`, loginBody({ username: first.username }));
    assert.equal(again.status, 422);
    assert.match(again.body.errors.username, /already has this employee code/);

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
    const idOf = async (username) => (await srv.db.query(`SELECT id FROM users WHERE username = $1`, [username])).rows[0].id;
    const activeId = await idOf(active.username);
    const ids = options.map((u) => u.id);
    assert.ok(ids.includes(activeId));
    assert.ok(!ids.includes(await idOf(gone.username)));
    const adminId = (await srv.db.query(`SELECT id FROM users WHERE email = $1`, [ADMIN.email])).rows[0].id;
    assert.ok(!ids.includes(adminId), 'staff only');

    const pick = options.find((u) => u.id === activeId);
    const body = { code: loc.code, name: loc.name, type: 'warehouse', managerUserId: pick.id };
    assert.equal(expectStatus(await admin.put(`/locations/${loc.id}`, body), 200).data.managerUserId, pick.id);
    const { managerUserId, ...withoutManager } = body;
    assert.equal(expectStatus(await admin.put(`/locations/${loc.id}`, { ...withoutManager, city: 'Newark' }), 200).data.managerUserId, managerUserId);
    const goneId = (await srv.db.query(`SELECT id FROM users WHERE username = $1`, [gone.username])).rows[0].id;
    assert.match((await admin.put(`/locations/${loc.id}`, { ...body, managerUserId: goneId })).body.errors.managerUserId, /active user/);

    const plain = await fx.staff(admin, srv.url, { locations: { view: true } });
    assert.equal((await plain.get('/locations/managers')).status, 403);
  });

  test('the manager picker sends only the id, name, tied location and its name, and whether they hold the Location Manager role', async () => {
    const loc = await location({ name: 'Mgr Picker Shape', type: 'shop' });
    const body = loginBody({ firstName: 'Shape', lastName: 'Check', email: `shape${seq++}@test.local` });
    const made = expectStatus(await admin.post(`/locations/${loc.id}/manager-login`, body), 201).data;
    const other = await fx.staff(admin, srv.url, { products: { view: true } });
    const options = (await admin.get('/locations/managers')).data;
    const mgr = options.find((u) => u.id === made.managerUserId);
    assert.deepEqual(mgr, { id: made.managerUserId, name: 'Shape Check', locationId: loc.id, locationName: 'Mgr Picker Shape', isLocationManager: true });
    const plain = options.find((u) => u.name === 'Staff' && u.isLocationManager === false && u.locationId === null);
    assert.ok(plain, `a user without the role: ${other.username}`);
    for (const u of options) assert.deepEqual(Object.keys(u).sort(), ['id', 'isLocationManager', 'locationId', 'locationName', 'name']);
    assert.ok(!JSON.stringify(options).includes(body.username) && !JSON.stringify(options).includes(body.email), 'no logins or emails');
  });

  test('on a location that already has a manager, a second login takes over the location; the first keeps their own login and tie', async () => {
    const loc = await location({ name: 'Mgr Second Login', type: 'shop' });
    const first = expectStatus(await admin.post(`/locations/${loc.id}/manager-login`, loginBody()), 201).data.managerUserId;
    const second = expectStatus(await admin.post(`/locations/${loc.id}/manager-login`, loginBody()), 201).data.managerUserId;
    assert.notEqual(first, second);
    assert.equal((await admin.get(`/locations/${loc.id}`)).data.managerUserId, second);
    const kept = (await srv.db.query(`SELECT location_id, status FROM users WHERE id = $1`, [first])).rows[0];
    assert.deepEqual(kept, { location_id: loc.id, status: true });
  });
});

describe('a location with users tied to it', () => {
  test("can't be deleted while users are tied to it, and says how many; the manager stays on their own stock", async () => {
    const loc = await location({ name: 'Mgr Delete Me', type: 'shop' });
    const mgr = await manager(loc);
    const other = await fx.staff(admin, srv.url, { products: { view: true } });
    await srv.db.query(`UPDATE users SET location_id = $1 WHERE username = $2`, [loc.id, other.username]);
    const r = await admin.del(`/locations/${loc.id}`);
    assert.equal(r.status, 422);
    assert.equal(r.message, '2 users are tied to this location. Move them to another location on the Users screen first.');
    assert.deepEqual((await mgr.get('/products', { limit: 1 })).data.stockLocation, { id: loc.id, name: 'Mgr Delete Me' }, 'still scoped');

    await srv.db.query(`UPDATE users SET location_id = $1 WHERE username = $2`, [shop.id, other.username]);
    const one = await admin.del(`/locations/${loc.id}`);
    assert.equal(one.message, '1 user is tied to this location. Move them to another location on the Users screen first.');
    const me = (await mgr.get('/auth/me')).data.user;
    await srv.db.query(`UPDATE users SET location_id = $1 WHERE id = $2`, [shop.id, me.id]);
    expectStatus(await admin.del(`/locations/${loc.id}`), 200, 'nobody tied: deleted');
    assert.equal((await srv.db.query(`SELECT location_id FROM users WHERE id = $1`, [me.id])).rows[0].location_id, shop.id, 'the move was kept');
  });

  test('the database refuses to delete a location a user is tied to, rather than untie them', async () => {
    const loc = await location({ name: 'Mgr DB Guard', type: 'shop' });
    await manager(loc);
    await assert.rejects(srv.db.query(`DELETE FROM locations WHERE id = $1`, [loc.id]), /violates foreign key constraint/);
  });

  test('a tie to a location whose row is gone sees no stock rather than every location', async () => {
    const loc = await location({ name: 'Mgr Vanishing', type: 'shop' });
    const mgr = await manager(loc);
    const p = await product([[wh1, 12]], { name: 'Mgr Fail Closed Item' });
    const c = await srv.db.connect();
    try {
      // what the old delete left behind: users still pointing at a missing row
      await c.query(`SET session_replication_role = replica`);
      await c.query(`UPDATE locations SET manager_user_id = NULL WHERE id = $1`, [loc.id]);
      await c.query(`DELETE FROM locations WHERE id = $1`, [loc.id]);
    } finally {
      await c.query(`SET session_replication_role = DEFAULT`);
      c.release();
    }
    const view = expectStatus(await mgr.get(`/products/${p.id}`), 200).data;
    assert.equal(view.quantity, 0, 'not the 12 at WH1');
    assert.equal(view.stockLocation.id, loc.id);
    assert.deepEqual((await mgr.get(`/products/${p.id}/stock`)).data.locations, []);
    assert.equal((await mgr.get(`/products/${p.id}/stock`)).data.total, null);
    assert.deepEqual((await mgr.get('/stock', { q: 'Mgr Fail Closed' })).data.locations, []);
    assert.equal((await move(mgr, wh1, shop, [[p, 1]])).status, 403, 'no transfers between other locations');
  });
});

describe('a Location Manager must be tied to a location', () => {
  test('creating one without a location, untying one, or giving the role to an untied user is refused', async () => {
    const role = await managerRole();
    const body = { firstName: 'Loose', username: `loose${Date.now().toString(36)}`, password: 'Loose-User-12345', roleId: role.id };
    const none = await admin.post('/users', body);
    assert.equal(none.status, 422);
    assert.equal(none.body.errors.locationId, 'A Location Manager must be tied to a location');
    assert.equal((await admin.post('/users', { ...body, locationId: '' })).status, 422);

    const u = expectStatus(await admin.post('/users', { ...body, locationId: shop.id }), 201).data;
    const { password, ...rest } = body;
    const untie = await admin.put(`/users/${u.id}`, { ...rest, locationId: '' });
    assert.equal(untie.status, 422);
    assert.equal(untie.body.errors.locationId, 'A Location Manager must be tied to a location');
    assert.equal((await srv.db.query(`SELECT location_id FROM users WHERE id = $1`, [u.id])).rows[0].location_id, shop.id);
    expectStatus(await admin.put(`/users/${u.id}`, { ...rest, lastName: 'Kept' }), 200, 'an edit without the location keeps it');

    const otherRole = expectStatus(await admin.post('/roles', { roleName: `Mgr Plain ${seq++}`, status: true }), 201).data;
    const plain = expectStatus(await admin.post('/users', { ...body, username: `plain${Date.now().toString(36)}`, roleId: otherRole.id }), 201, 'other roles need no location').data;
    const promote = await admin.put(`/users/${plain.id}`, { ...rest, username: plain.username, roleId: role.id });
    assert.equal(promote.status, 422, 'the role on an untied user');
    expectStatus(await admin.put(`/users/${plain.id}`, { ...rest, username: plain.username, roleId: role.id, locationId: wh1.id }), 200, 'with a location');
  });
});

describe('prices for a Location Manager', () => {
  test('no cost or price levels on products, matrix items or the dashboard; billing staff and the admin keep them', async () => {
    const mgr = await manager(shop);
    const p = await product([[shop, 3]], { name: 'Mgr Priced Widget' });
    const m = expectStatus(await admin.post('/matrices', {
      name: `Mgr Priced Matrix ${seq++}`, category_id: cat.id, attr1_name: 'Flavor', attr1_values: ['Mint'],
      cost: 5, selling_price: 10, top_customer_price: 9, jobber_price: 8,
      variants: [{ option1: 'Mint', quantity: 2, cost: 5, selling_price: 10, top_customer_price: 9, jobber_price: 8 }],
    }), 201).data;
    const priceKeys = ['cost', 'selling_price', 'top_customer_price', 'jobber_price'];
    const noPrices = (o, what) => priceKeys.forEach((k) => assert.equal(o[k], undefined, `${what}: ${k}`));

    noPrices((await mgr.get('/products', { search: 'Mgr Priced Widget' })).data.products[0], 'list');
    noPrices((await mgr.get(`/products/${p.id}`)).data, 'view');
    noPrices((await mgr.get('/products/search', { q: 'Mgr Priced Widget' })).data.find((x) => x.id === p.id), 'search');
    const barcode = 'MGRPRICE' + seq++;
    await srv.db.query(`UPDATE products SET barcode = $1 WHERE id = $2`, [barcode, p.id]);
    noPrices((await mgr.get('/products/scan', { code: barcode })).data.product, 'scan');
    const low = (await mgr.get('/products/low-stock', { show: 'all' })).data.products.find((x) => x.id === p.id);
    noPrices(low, 'low stock');
    noPrices((await mgr.get('/matrices', { search: 'Mgr Priced Matrix' })).data.matrices[0], 'matrix list');
    const mv = (await mgr.get(`/matrices/${m.id}`)).data;
    noPrices(mv, 'matrix view');
    mv.variants.forEach((v) => noPrices(v, 'variant'));
    const stock = JSON.stringify((await mgr.get(`/products/${p.id}/stock`)).data);
    assert.ok(!/"(cost|selling_price|top_customer_price|jobber_price)"/.test(stock), 'product stock');
    const dash = (await mgr.get('/dashboard')).data;
    assert.equal(dash.products.stock_value, undefined, 'no stock value at cost');
    assert.equal((await mgr.get('/auth/me')).data.seesPrices, false);

    assert.equal((await admin.get(`/products/${p.id}`)).data.cost, 5);
    assert.ok((await admin.get('/dashboard')).data.products.stock_value !== undefined);
    const cashier = await fx.staff(admin, srv.url, { products: { view: true }, invoices: { create: true } });
    await srv.db.query(`UPDATE users SET location_id = $1 WHERE username = $2`, [shop.id, cashier.username]);
    assert.equal((await cashier.get(`/products/${p.id}`)).data.selling_price, 10, 'billing staff tied to a shop still see prices');
    assert.equal((await cashier.get('/auth/me')).data.seesPrices, true);
  });

  test('a manager who may edit products saves without prices and the stored ones stay', async () => {
    const role = await managerRole();
    const perms = (await admin.get(`/roles/${role.id}/permissions`)).data.permissions;
    const p = await product([[shop, 5]], { name: 'Mgr Keep Prices' });
    const mgr = await manager(shop);
    try {
      expectStatus(await admin.put(`/roles/${role.id}/permissions`, { permissions: { ...perms, products: { view: true, create: true, edit: true, delete: false } } }), 200);
      expectStatus(await mgr.put(`/products/${p.id}`, { name: 'Mgr Keep Prices', category_id: cat.id, description: 'from the shop', cost: 0, selling_price: 0 }), 200, 'edit');
      const saved = (await admin.get(`/products/${p.id}`)).data;
      assert.deepEqual([saved.cost, saved.selling_price, saved.top_customer_price, saved.jobber_price, saved.description], [5, 10, 10, 10, 'from the shop']);
      const made = expectStatus(await mgr.post('/products', { name: `Mgr New No Price ${seq++}`, category_id: cat.id, quantity: 2 }), 201, 'create').data;
      const fresh = (await admin.get(`/products/${made.id}`)).data;
      assert.deepEqual([fresh.cost, fresh.selling_price, fresh.quantity], [0, 0, 2]);
    } finally {
      expectStatus(await admin.put(`/roles/${role.id}/permissions`, { permissions: perms }), 200);
    }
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

  test("a manager who may edit products can't change the count on the form; with Stock adjustments they adjust only their own location", async () => {
    const role = await managerRole();
    const perms = (await admin.get(`/roles/${role.id}/permissions`)).data.permissions;
    const p = await product([[wh1, 40], [shop, 5]]);
    const mgr = await manager(shop);
    try {
      expectStatus(await admin.put(`/roles/${role.id}/permissions`, { permissions: { ...perms, products: { view: true, create: false, edit: true, delete: false } } }), 200);
      const body = { name: p.name, category_id: cat.id, quantity: 8 };
      assert.equal((await mgr.put(`/products/${p.id}`, body)).status, 422, 'the form never changes stock');
      expectStatus(await mgr.put(`/products/${p.id}`, { ...body, quantity: 5 }), 200, 'their own count, unchanged, passes');
      expectStatus(await admin.put(`/roles/${role.id}/permissions`, {
        permissions: { ...perms, products: { view: true, create: false, edit: true, delete: false }, stock_adjustments: { view: false, create: true, edit: false, delete: false } },
      }), 200);
      assert.equal((await mgr.put(`/products/${p.id}`, body)).status, 422, 'not with the right either');
      const adjusted = expectStatus(await mgr.post('/stock/count', { lines: [{ productId: p.id, locationId: shop.id, count: 8, seen: 5, reasonKey: 'count_correction', note: 'Found in the back' }] }), 201).data.lines[0];
      assert.equal(adjusted.quantity, 8);
      assert.equal(adjusted.total, undefined, 'no total across every location');
      assert.equal((await mgr.post('/stock/count', { lines: [{ productId: p.id, locationId: wh1.id, count: 39, seen: 40, reasonKey: 'theft', note: 'Lost' }] })).status, 403);
      const rows = (await srv.db.query(`SELECT location_id, quantity FROM product_stock WHERE product_id = $1 AND quantity <> 0 ORDER BY quantity`, [p.id])).rows;
      assert.deepEqual(rows, [{ location_id: shop.id, quantity: 8 }, { location_id: wh1.id, quantity: 40 }]);
      const office = await fx.countAt(admin, p.id, wh1.id, 41);
      assert.equal(office.total, 49, 'the admin gets the total');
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
    const plainRole = expectStatus(await admin.post('/roles', { roleName: `Mgr Tied Plain ${seq++}`, status: true }), 201).data;
    assert.equal(expectStatus(await admin.put(`/users/${u.id}`, { ...rest, roleId: plainRole.id, locationId: '' }), 200).data.locationId, null, 'blank unties (not a manager)');
    expectStatus(await admin.put(`/users/${u.id}`, { ...rest, locationId: wh1.id }), 200);

    const off = await location({ name: 'Mgr Off WH' });
    expectStatus(await admin.patch(`/locations/${off.id}/status`, { status: false }), 200);
    const bad = await admin.put(`/users/${u.id}`, { ...rest, locationId: off.id });
    assert.equal(bad.status, 422);
    assert.match(bad.body.errors.locationId, /turned on/);
  });
});

describe('matrix grid on New Transfer', () => {
  test("lists active matrix items with stock at From, gives each variant's count there, and the picked cells move", async () => {
    const m = expectStatus(await admin.post('/matrices', {
      name: `Mgr Grid Vape ${seq++}`, category_id: cat.id, attr1_name: 'Flavor', attr1_values: ['Mint', 'Mango'], attr2_name: 'Size', attr2_values: ['S', 'L'],
      cost: 5, selling_price: 10, top_customer_price: 9, jobber_price: 8,
      variants: [['Mint', 'S', 6], ['Mint', 'L', 0], ['Mango', 'S', 3]].map(([option1, option2, quantity]) => ({
        option1, option2, quantity, cost: 5, selling_price: 10, top_customer_price: 9, jobber_price: 8,
      })),
    }), 201, 'matrix').data;
    const listed = async (loc) => (await admin.get('/transfers/matrices', { locationId: loc.id })).data.some((x) => x.id === m.id);
    assert.ok(await listed(main), 'stock at From');
    assert.ok(!(await listed(wh1)), 'nothing at WH1 yet');
    assert.equal((await admin.get('/transfers/matrices')).status, 422, 'From is needed');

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
    assert.ok(await listed(wh1), 'listed at WH1 once it holds some');
    const over = await move(admin, main, wh1, [[mintS, 3]]);
    assert.equal(over.status, 422, 'more than From holds');

    assert.equal((await admin.get('/transfers/stock', { locationId: main.id, matrixId: 'nope' })).status, 404);
    const viewer = await fx.staff(admin, srv.url, { transfers: { view: true } });
    assert.equal((await viewer.get('/transfers/matrices', { locationId: main.id })).status, 403);
    assert.equal((await viewer.get('/transfers/stock', { locationId: main.id, matrixId: m.id })).status, 403);
  });
});

describe('other locations seen by someone tied to one', () => {
  test("Warehouses & Shops gives only their own location's counts; the stock value only with prices", async () => {
    await product([[wh1, 7], [shop, 2]]);
    const cashier = await fx.staff(admin, srv.url, { locations: { view: true }, invoices: { create: true } });
    await srv.db.query(`UPDATE users SET location_id = $1 WHERE username = $2`, [shop.id, cashier.username]);
    assert.equal((await admin.get('/settings/inventory')).data.staffSeeAllLocations, false);
    const rows = Object.fromEntries((await cashier.get('/locations', { limit: 100 })).data.locations.map((l) => [l.id, l]));
    assert.ok(rows[shop.id].unitCount >= 2 && rows[shop.id].productCount >= 1 && typeof rows[shop.id].stockValue === 'number', 'their own');
    assert.deepEqual([rows[wh1.id].unitCount, rows[wh1.id].productCount, rows[wh1.id].stockValue], [null, null, null], 'another');
    const one = (await cashier.get(`/locations/${wh1.id}`)).data;
    assert.deepEqual([one.unitCount, one.productCount, one.stockValue], [null, null, null]);
    assert.equal(rows[wh1.id].name, 'Mgr WH1', 'the location itself is still listed');

    const keeper = await fx.locationManager(admin, srv.url, shop, { locations: { view: true } });
    try {
      const kept = (await keeper.get('/locations', { limit: 100 })).data.locations;
      assert.ok(kept.every((l) => !('stockValue' in l)), 'a Location Manager gets no stock value');
      assert.ok(kept.find((l) => l.id === shop.id).unitCount >= 2);
    } finally {
      await keeper.restore();
    }

    const all = (await admin.get(`/locations/${wh1.id}`)).data;
    assert.ok(all.unitCount >= 7 && all.stockValue > 0, 'the admin sees every location');
  });

  test("the dashboard counts active products only; a manager's counts are the products stocked at their location", async () => {
    const spot = await location({ name: 'Mgr Count Spot', type: 'shop' });
    await product([[spot, 3]], { name: 'Mgr Count Low' });
    const out = await product([[spot, 4]], { name: 'Mgr Count Out' });
    await fx.countAt(admin, out.id, spot.id, 0, 'Sold off the books');
    const off = await product([[spot, 9]], { name: 'Mgr Count Off' });
    expectStatus(await admin.patch(`/products/${off.id}/status`, { status: false }), 200);
    await product([[wh1, 8]], { name: 'Mgr Count Elsewhere' });

    const mgr = await manager(spot);
    const counts = (await mgr.get('/dashboard')).data.products;
    assert.deepEqual([counts.total, counts.out_of_stock, counts.low_stock], [2, 1, 1]);

    // a row holding only a per-location alert is not stock at the location
    const alertOnly = await product([[wh1, 5]], { name: 'Mgr Count Alert Only' });
    expectStatus(await admin.put(`/products/${alertOnly.id}/stock/${spot.id}`, { lowStockAlert: 2 }), 200);
    assert.equal((await mgr.get('/dashboard')).data.products.total, 2);

    // the stock value counts turned-off products' stock too, as the Inventory report does
    const value = async () => Number((await admin.get('/dashboard')).data.products.stock_value);
    const before = await value();
    expectStatus(await admin.patch(`/products/${off.id}/status`, { status: true }), 200);
    const withOff = await value();
    expectStatus(await admin.patch(`/products/${off.id}/status`, { status: false }), 200);
    assert.equal(before, withOff);

    const all = (await admin.get('/dashboard')).data.products;
    const active = (await srv.db.query(`SELECT count(*)::int n FROM products WHERE status`)).rows[0].n;
    assert.equal(all.total, active, 'the admin: every active product, none turned off');
  });
});

describe('staff tied to a location', () => {
  const tied = async (loc, rights) => {
    const a = await fx.staff(admin, srv.url, rights);
    await srv.db.query(`UPDATE users SET location_id = $1 WHERE username = $2`, [loc.id, a.username]);
    return a;
  };
  const seeAll = async (on) => expectStatus(await admin.put('/settings/inventory', { staffSeeAllLocations: on }), 200);

  test('a receiving clerk keeps cost on search and low stock; only the Location Manager role loses prices', async () => {
    const p = await product([[shop, 2]], { name: 'Mgr Clerk Cost' });
    const clerk = await tied(shop, { products: { view: true }, receiving: { view: true, create: true } });
    assert.equal((await clerk.get('/products/search', { q: 'Mgr Clerk Cost' })).data.find((x) => x.id === p.id).cost, 5);
    assert.equal((await clerk.get('/products/low-stock', { show: 'all' })).data.products.find((x) => x.id === p.id).cost, 5);
    assert.equal((await clerk.get('/auth/me')).data.seesPrices, true);
    assert.equal((await (await manager(shop)).get('/auth/me')).data.seesPrices, false);
    // seesPrices answers from the signed-in user, with no await and no database read
    const user = (extra) => ({ user: { id: 'u', user_type: 2, role_id: 'r', location_id: 'l', ...extra } });
    assert.equal(seesPrices(user({ is_location_manager: true })), false, 'a Location Manager');
    assert.equal(seesPrices(user({ is_location_manager: false })), true, 'other staff');
    assert.equal(seesPrices({ user: { id: 'a', user_type: 1 } }), true, 'an admin');
  });

  test("put a new product's opening stock at their own location even when they see every location", async () => {
    const seller = await tied(shop2, { products: { view: true, create: true }, invoices: { create: true } });
    await seeAll(true);
    try {
      const made = expectStatus(await seller.post('/products', { name: `Mgr Opening ${seq++}`, category_id: cat.id, quantity: 4, cost: 1, selling_price: 2, top_customer_price: 2, jobber_price: 2 }), 201).data;
      const rows = (await srv.db.query(`SELECT location_id, quantity FROM product_stock WHERE product_id = $1 AND quantity <> 0`, [made.id])).rows;
      assert.deepEqual(rows, [{ location_id: shop2.id, quantity: 4 }]);
    } finally {
      await seeAll(false);
    }
  });

  test("can't change the product-wide alert, on its own or through the form; the same alert saves", async () => {
    const p = await product([[shop, 6]], { name: 'Mgr Alert Owner' });
    const seller = await tied(shop, { products: { view: true, edit: true }, invoices: { create: true } });
    const refused = await seller.patch(`/products/${p.id}/alert`, { lowStockAlert: 3 });
    assert.equal(refused.status, 403);
    assert.equal(refused.message, "Set your location's alert on the product's stock page");
    const form = { name: p.name, category_id: cat.id, quantity: 6, cost: 5, selling_price: 10, top_customer_price: 10, jobber_price: 10 };
    assert.equal((await seller.put(`/products/${p.id}`, { ...form, low_stock_alert: 3 })).status, 403);
    expectStatus(await seller.put(`/products/${p.id}`, { ...form, low_stock_alert: null }), 200, 'the stored alert, unchanged');
    assert.equal((await admin.get(`/products/${p.id}`)).data.low_stock_alert, null);
  });

  test("the product list gives a manager their location's alert level", async () => {
    const p = await product([[shop, 4]], { name: 'Mgr Own Alert Level' });
    expectStatus(await admin.put(`/products/${p.id}/stock/${shop.id}`, { lowStockAlert: 7 }), 200);
    const mgr = await manager(shop);
    assert.equal((await mgr.get('/products', { search: 'Mgr Own Alert Level' })).data.products[0].alertLevel, 7);
    assert.notEqual((await admin.get('/products', { search: 'Mgr Own Alert Level' })).data.products[0].alertLevel, 7);
  });

  test('a quotation checks stock against their own location and reports that count', async () => {
    const p = await product([[wh1, 30], [shop, 2]], { name: 'Mgr Quote Short' });
    const seller = await tied(shop, { quotations: { view: true, create: true }, customers: { view: true }, products: { view: true } });
    const q = expectStatus(await seller.post('/quotations', {
      quoteDate: today(), customerName: 'Quote Walk-in', customerId: null, priceLevel: 'selling',
      items: [{ productId: p.id, quantity: 5, rate: 10, discount: 0 }],
    }), 201).data;
    assert.deepEqual(q.stockShort.map((s) => [s.quantity, s.inStock]), [[5, 2]]);
  });

  test('the customer export a manager holding import_export gets has no money column or figure', async () => {
    const p = await product([[shop, 5]], { name: `Mgr Export Owing ${seq++}` });
    const c = await fx.customer(admin, { name: `Mgr Export Customer ${seq++}` });
    await srv.db.query(`UPDATE customers SET credit_limit_type = 'amount', credit_limit_value = 4321.98 WHERE id = $1`, [c.id]);
    expectStatus(await admin.post('/invoices', { ...sale(p, 3), customerId: c.id, customerName: c.name, locationId: shop.id }), 201);
    // the export is the whole list, so it also takes "See full invoice and customer lists" (REQ-14)
    const mgr = await fx.locationManager(admin, srv.url, shop, {
      import_export: { view: true, create: true }, customers: { view: true }, products: { view: true }, full_lists: { view: true },
    });
    try {
      const res = await mgr.get('/customers/export');
      assert.equal(res.status, 200);
      const lines = (await res.res.text()).replace(/^\ufeff/, '').trim().split(/\r?\n/);
      assert.doesNotMatch(lines[0], /balance|owed|credit|total|paid|amount/i, 'no money column');
      const row = lines.find((l) => l.startsWith(c.name + ','));
      assert.ok(row, 'the customer is there');
      assert.doesNotMatch(row, /4321|30\.00/, 'no credit limit or owed figure');
    } finally {
      await mgr.restore();
    }
  });

  test('the product export gives their location count, and a manager gets no price columns', async () => {
    const p = await product([[wh1, 30], [shop, 3]], { name: 'Mgr Export Count' });
    const csv = async (api) => (await api.get('/products/export')).res.text();
    const rowOf = (text) => {
      const lines = text.replace(/^﻿/, '').trim().split(/\r?\n/);
      const head = lines[0].split(',');
      const row = lines.find((l) => l.startsWith(p.name + ','));
      return { head, cells: Object.fromEntries(row.split(',').map((v, i) => [head[i], v])) };
    };
    const seller = await tied(shop, { import_export: { view: true }, products: { view: true }, invoices: { create: true } });
    const own = rowOf(await csv(seller));
    assert.equal(own.cells.Quantity, '3');
    assert.ok(own.head.includes('Cost'));
    assert.equal(rowOf(await csv(admin)).cells.Quantity, '33');
    const mgr = await fx.locationManager(admin, srv.url, shop, { import_export: { view: true } });
    try {
      const m = rowOf(await csv(mgr));
      assert.equal(m.cells.Quantity, '3');
      assert.deepEqual(m.head.filter((h) => /Cost|Price/.test(h)), []);
    } finally {
      await mgr.restore();
    }
  });

  test('the stock movement By list follows the stock they see; the transfers By list stays on their location', async () => {
    const rights = { reports: { view: true }, report_stock_movement: { view: true }, report_transfers: { view: true }, invoices: { create: true } };
    const seller = await tied(shop2, rights);
    const elsewhere = await fx.staff(admin, srv.url, { products: { view: true } });
    const id = (await srv.db.query(`SELECT id FROM users WHERE username = $1`, [elsewhere.username])).rows[0].id;
    const ids = (list) => list.map((u) => u.id);
    let t = (await seller.get('/reports/types')).data;
    assert.ok(!ids(t.users).includes(id), 'sees their location: its users only');
    await seeAll(true);
    try {
      t = (await seller.get('/reports/types')).data;
      assert.ok(ids(t.users).includes(id), 'sees every location: every active user');
      assert.ok(!ids(t.transferUsers).includes(id));
    } finally {
      await seeAll(false);
    }
  });

  test("can't change a matrix item's or an existing variant's alert; the same alerts save", async () => {
    const prices = { cost: 1, selling_price: 2, top_customer_price: 2, jobber_price: 2 };
    const item = {
      name: `Mgr Alert Matrix ${seq++}`, category_id: cat.id, attr1_name: 'Size', attr1_values: ['S', 'M'], low_stock_alert: 4, ...prices,
    };
    const m = expectStatus(await admin.post('/matrices', {
      ...item, variants: [{ option1: 'S', low_stock_alert: 4, ...prices }, { option1: 'M', low_stock_alert: 6, ...prices }],
    }), 201).data;
    const stored = (await admin.get(`/matrices/${m.id}`)).data.variants;
    const variants = (alerts) => stored.map((v) => ({ id: v.id, option1: v.option1, ...prices, low_stock_alert: alerts[v.option1] }));
    const seller = await tied(shop, { products: { view: true, edit: true }, invoices: { create: true } });
    const save = (extra, alerts) => seller.put(`/matrices/${m.id}`, { ...item, ...extra, variants: variants(alerts) });

    const own = await save({ low_stock_alert: 9 }, { S: 4, M: 6 });
    assert.equal(own.status, 403);
    assert.equal(own.message, "Set your location's alert on the product's stock page");
    assert.equal((await save({}, { S: 4, M: 2 })).status, 403, "a variant's own alert");
    expectStatus(await save({ description: 'from the shop' }, { S: 4, M: 6 }), 200, 'the stored alerts, unchanged');
    const after = (await admin.get(`/matrices/${m.id}`)).data;
    assert.deepEqual([after.low_stock_alert, after.description, ...after.variants.map((v) => v.low_stock_alert).sort()], [4, 'from the shop', 4, 6]);
  });

  // the export cut down to the header and the named products' rows
  const exportRows = async (api, names) => {
    const lines = (await (await api.get('/products/export')).res.text()).replace(/^﻿/, '').trim().split(/\r?\n/);
    return [lines[0], ...lines.filter((l) => names.some((n) => l.startsWith(`${n},`)))].join('\n') + '\n';
  };
  const importAs = async (api, csv) => {
    const res = await fetch(`${srv.url}/api/products/import?mode=update`, {
      method: 'POST', headers: { 'X-Requested-With': 'XMLHttpRequest', 'Content-Type': 'text/csv', Cookie: api.cookie }, body: csv,
    });
    return { status: res.status, ...(await res.json()) };
  };
  const counts = async (id) => Object.fromEntries((await srv.db.query(
    `SELECT location_id, quantity FROM product_stock WHERE product_id = $1 AND quantity <> 0`, [id])).rows.map((r) => [r.location_id, r.quantity]));
  const importRights = { import_export: { view: true, create: true }, products: { view: true, create: true, edit: true }, invoices: { create: true } };

  test('an export re-imported unchanged moves no stock; a changed count is refused; a new product opens at their own location', async () => {
    const p = await product([[main, 10], [shop, 3]], { name: `Mgr Round Trip ${seq++}` });
    const seller = await tied(shop, importRights);
    const csv = await exportRows(seller, [p.name]);
    const same = await importAs(seller, csv);
    assert.equal(same.status, 200, same.message);
    assert.equal(same.data.failed, 0);
    assert.deepEqual(await counts(p.id), { [main.id]: 10, [shop.id]: 3 }, 'every location as it was');

    const changed = await importAs(seller, csv.replace(/,3,(?=[^,\n]*,Active)/, ',5,'));
    assert.equal(changed.status, 200, changed.message);
    assert.deepEqual(changed.data.errors.map((x) => x.message), ["Quantity is 5 in the file and 3 in stock. Change stock with Adjust stock on the product's stock page"]);
    assert.deepEqual(await counts(p.id), { [main.id]: 10, [shop.id]: 3 }, 'nothing moved');

    const fresh = `Mgr Import New ${seq++}`;
    assert.equal((await importAs(seller, `name,qty\n${fresh},4\n`)).status, 200);
    const made = (await srv.db.query(`SELECT id FROM products WHERE name = $1`, [fresh])).rows[0].id;
    assert.deepEqual(await counts(made), { [shop.id]: 4 }, 'opening stock at their own location');
  });

  test('seeing every location, they may re-import the totals but not change them', async () => {
    const p = await product([[main, 10], [shop, 3]], { name: `Mgr Import Total ${seq++}` });
    const seller = await tied(shop, importRights);
    await seeAll(true);
    try {
      const csv = await exportRows(seller, [p.name]);
      assert.match(csv, /,13,/, 'the file shows the total');
      const same = await importAs(seller, csv);
      assert.equal(same.data.failed, 0, JSON.stringify(same.data.errors));
      const changed = await importAs(seller, csv.replace(',13,', ',20,'));
      assert.deepEqual(changed.data.errors.map((e) => e.message), ['Quantity is the business total here; change stock with Adjust stock']);
      assert.deepEqual(await counts(p.id), { [main.id]: 10, [shop.id]: 3 });
    } finally {
      await seeAll(false);
    }
  });

  test("a Location Manager's import ignores price columns and adds new products at 0", async () => {
    const p = await product([[shop, 2]], { name: `Mgr Import Price ${seq++}` });
    const fresh = `Mgr Import Price New ${seq++}`;
    const mgr = await fx.locationManager(admin, srv.url, shop, { import_export: { view: true, create: true }, products: { view: true, create: true, edit: true } });
    try {
      const r = await importAs(mgr, `name,cost,price,qty\n${p.name},99,99,2\n${fresh},50,60,1\n`);
      assert.equal(r.status, 200, r.message);
      assert.equal(r.data.preview[0].cost, undefined, 'no prices in the preview');
      const prices = async (name) => (await srv.db.query(`SELECT cost::float, selling_price::float FROM products WHERE name = $1`, [name])).rows[0];
      assert.deepEqual(await prices(p.name), { cost: 5, selling_price: 10 });
      assert.deepEqual(await prices(fresh), { cost: 0, selling_price: 0 });
    } finally {
      await mgr.restore();
    }
  });

  test('the product form compares the quantity with what it showed, and saves when their location is off', async () => {
    const p = await product([[main, 10], [shop, 3]], { name: `Mgr Form Qty ${seq++}` });
    const seller = await tied(shop, { products: { view: true, edit: true }, invoices: { create: true } });
    const form = (quantity) => ({ name: p.name, category_id: cat.id, quantity, cost: 5, selling_price: 10, top_customer_price: 10, jobber_price: 10 });
    await seeAll(true);
    try {
      expectStatus(await seller.put(`/products/${p.id}`, form(13)), 200, 'the total it showed');
      assert.equal((await seller.put(`/products/${p.id}`, form(3))).status, 422);
    } finally {
      await seeAll(false);
    }
    const spot = await location({ name: 'Mgr Form Off', type: 'shop' });
    const away = await tied(spot, { products: { view: true, edit: true }, invoices: { create: true } });
    expectStatus(await admin.patch(`/locations/${spot.id}/status`, { status: false }), 200);
    try {
      expectStatus(await away.put(`/products/${p.id}`, { ...form(0), description: 'still saves' }), 200);
    } finally {
      expectStatus(await admin.patch(`/locations/${spot.id}/status`, { status: true }), 200);
    }
  });

  test('the reorder list at one location leaves out products never stocked there', async () => {
    const spot = await location({ name: 'Mgr Reorder Spot', type: 'shop' });
    const sold = await product([[spot, 2]], { name: `Mgr Reorder Sold ${seq++}` });
    await fx.countAt(admin, sold.id, spot.id, 0, 'Sold off the books');
    const never = await product([[wh1, 1]], { name: `Mgr Reorder Never ${seq++}` });
    const mgr = await manager(spot);
    const ids = (await mgr.get('/products/low-stock', { show: 'alert' })).data.products.map((x) => x.id);
    assert.ok(ids.includes(sold.id), 'an empty shelf still needs reordering');
    assert.ok(!ids.includes(never.id));
  });

  test("a purchase order keeps no on-hand figure, and an older order's is not sent", async () => {
    const p = await product([[main, 10], [shop, 3]], { name: `Mgr PO On Hand ${seq++}` });
    const vendor = expectStatus(await admin.post('/vendors', { name: `Mgr Vendor ${seq++}` }), 201).data;
    const buyer = await tied(shop, { receiving: { view: true, create: true }, products: { view: true } });
    const po = expectStatus(await admin.post('/purchase-orders', { vendorId: vendor.id, orderDate: today(), items: [{ productId: p.id, quantity: 1 }] }), 201).data;
    const stored = async () => (await srv.db.query(`SELECT items FROM purchase_orders WHERE id = $1`, [po.id])).rows[0].items[0];
    assert.equal('onHand' in (await stored()), false);
    await srv.db.query(`UPDATE purchase_orders SET items = jsonb_set(items, '{0,onHand}', '13') WHERE id = $1`, [po.id]);
    const line = (await buyer.get(`/purchase-orders/${po.id}`)).data.items[0];
    assert.equal('onHand' in line, false, 'not sent');
    assert.equal(line.product.quantity, 3);
  });

  test('a Location Manager given Invoices create still sees only their location when the setting is on', async () => {
    const p = await product([[wh1, 30], [shop, 6]], { name: `Mgr Billing Manager ${seq++}` });
    const mgr = await fx.locationManager(admin, srv.url, shop, { invoices: { create: true } });
    await seeAll(true);
    try {
      assert.equal((await mgr.get(`/products/${p.id}`)).data.quantity, 6);
    } finally {
      await seeAll(false);
      await mgr.restore();
    }
  });

  test('staff who may edit users cannot change their own location, role or anything else of their own login', async () => {
    const self = await tied(shop, { users: { view: true, edit: true } });
    const me = (await srv.db.query(`SELECT id, first_name, last_name, username, email, phone, role_id FROM users WHERE username = $1`, [self.username])).rows[0];
    const body = (extra) => ({ firstName: me.first_name, lastName: me.last_name || '', username: me.username, email: me.email || '', phone: me.phone || '', roleId: me.role_id, status: true, ...extra });
    const moved = await self.put(`/users/${me.id}`, body({ locationId: wh1.id }));
    assert.equal(moved.status, 403);
    assert.equal(moved.message, 'Ask your admin to change your name, login or password');
    assert.equal((await self.put(`/users/${me.id}`, body({ locationId: '' }))).status, 403, 'nor untie');
    const other = (await admin.get('/roles', { limit: 100 })).data.roles.find((r) => r.id !== me.role_id && r.roleName === 'Location Manager');
    assert.equal((await self.put(`/users/${me.id}`, body({ roleId: other.id }))).status, 403);
    expectStatus(await self.put(`/users/${me.id}`, body({ firstName: 'Renamed', locationId: shop.id })), 403, 'nor their own name');
    const row = (await srv.db.query(`SELECT location_id, first_name FROM users WHERE id = $1`, [me.id])).rows[0];
    assert.equal(row.location_id, shop.id);
    assert.equal(row.first_name, me.first_name);
  });

  const sale = (prod, quantity) => ({
    invoiceDate: today(), customerName: 'Walk-in', customerId: null, priceLevel: 'selling',
    items: [{ productId: prod.id, quantity, rate: 10 }], payment: { isNotPaid: true },
  });
  const at = async (id, loc) => (await srv.db.query(`SELECT quantity FROM product_stock WHERE product_id = $1 AND location_id = $2`, [id, loc.id])).rows[0]?.quantity ?? 0;

  test('a receiving goes into their own location, for an order delivering there or anywhere; another is refused', async () => {
    const p = await product([[main, 1]], { name: `Mgr Receive Own ${seq++}` });
    const v = expectStatus(await admin.post('/vendors', { name: `Mgr Rcv Vendor ${seq++}` }), 201).data;
    const away = expectStatus(await admin.post('/purchase-orders', { vendorId: v.id, orderDate: today(), locationId: wh1.id, items: [{ productId: p.id, quantity: 3 }] }), 201).data;
    const po = expectStatus(await admin.post('/purchase-orders', { vendorId: v.id, orderDate: today(), items: [{ productId: p.id, quantity: 3 }] }), 201).data;
    const clerk = await tied(shop, { receiving: { view: true, create: true }, products: { view: true } });
    const body = (extra) => ({ vendorId: v.id, vendorName: v.name, receivedDate: today(), priceRule: 'none', items: [{ productId: p.id, quantity: 3, cost: 5 }], ...extra });
    const elsewhere = await clerk.post('/receivings', body({ locationId: wh1.id }));
    assert.equal(elsewhere.status, 403);
    assert.equal(elsewhere.message, 'You can only receive stock at your own location');
    const theirs = await clerk.post('/receivings', body({ purchaseOrderId: away.id }));
    assert.equal(theirs.status, 422, "a Warehouse order isn't theirs to receive");
    assert.equal(theirs.body.errors.purchaseOrderId, 'Purchase order not found');
    assert.equal((await srv.db.query(`SELECT status FROM purchase_orders WHERE id = $1`, [away.id])).rows[0].status, 'open');
    const rcv = expectStatus(await clerk.post('/receivings', body({ purchaseOrderId: po.id })), 201).data;
    assert.equal(rcv.locationId, shop.id);
    assert.deepEqual([await at(p.id, shop), await at(p.id, wh1)], [3, 0]);
  });

  test("a return goes back to their own location, wherever the invoice sold from; another is refused", async () => {
    const p = await product([[main, 5]], { name: `Mgr Return Own ${seq++}` });
    const inv = expectStatus(await admin.post('/invoices', sale(p, 2)), 201).data;
    const clerk = await tied(shop, { returns: { view: true, create: true }, invoices_unpaid: { view: true }, products: { view: true } });
    const elsewhere = await clerk.post('/returns', { invoiceId: inv.id, settlement: 'credit', locationId: main.id, items: [{ productId: p.id, quantity: 1 }] });
    assert.equal(elsewhere.status, 403);
    assert.equal(elsewhere.message, 'You can only return stock to your own location');
    const ret = expectStatus(await clerk.post('/returns', { invoiceId: inv.id, settlement: 'credit', items: [{ productId: p.id, quantity: 1 }] }), 201).data;
    assert.equal(ret.locationId, shop.id);
    assert.deepEqual([await at(p.id, shop), await at(p.id, main)], [1, 3]);
  });

  test('an invoice sold at another location is not theirs to edit; edit screens give their own counts', async () => {
    const p = await product([[main, 10], [shop, 3]], { name: `Mgr Invoice Edit ${seq++}` });
    const inv = expectStatus(await admin.post('/invoices', sale(p, 1)), 201).data;
    const seller = await tied(shop, {
      invoices: { view: true, create: true, edit: true }, invoices_unpaid: { view: true, edit: true }, invoice_history: { view: true }, products: { view: true },
      quotations: { view: true, create: true, edit: true }, quotation_convert: { view: true }, customers: { view: true },
    });
    const refused = await seller.put(`/invoices/${inv.id}`, sale(p, 2));
    assert.equal(refused.status, 403);
    assert.equal(refused.message, `This invoice was made at ${main.name}; only staff there or an admin can change it`);
    assert.equal((await at(p.id, main)), 9, 'nothing moved');

    const qty = (r) => expectStatus(r, 200).data.products.find((x) => x.id === p.id).quantity;
    const screen = await seller.get(`/invoices/${inv.id}/edit`);
    assert.equal(screen.status, 403, 'the edit screen refuses up front');
    assert.equal(screen.message, refused.message);
    const here = expectStatus(await admin.post('/invoices', { ...sale(p, 1), locationId: shop.id }), 201).data;
    assert.equal(qty(await seller.get(`/invoices/${here.id}/edit`)), 2);
    const q = expectStatus(await seller.post('/quotations', {
      quoteDate: today(), customerName: 'Quote Walk-in', customerId: null, priceLevel: 'selling', items: [{ productId: p.id, quantity: 1, rate: 10, discount: 0 }],
    }), 201).data;
    assert.equal(qty(await seller.get(`/quotations/${q.id}/edit`)), 2);
    assert.equal(qty(await admin.get(`/quotations/${q.id}/edit`)), 11, 'the admin gets the total');
    expectStatus(await admin.post(`/quotations/${q.id}/status`, { status: 'approved', note: '' }), 200);
    assert.equal(qty(await seller.get(`/quotations/${q.id}/convert-draft`)), 2);
  });

  test("a purchase order's products give their own location's count", async () => {
    const p = await product([[main, 10], [shop, 3]], { name: `Mgr PO View ${seq++}` });
    const v = expectStatus(await admin.post('/vendors', { name: `Mgr PO View Vendor ${seq++}` }), 201).data;
    const po = expectStatus(await admin.post('/purchase-orders', { vendorId: v.id, orderDate: today(), items: [{ productId: p.id, quantity: 1 }] }), 201).data;
    const buyer = await tied(shop, { receiving: { view: true }, products: { view: true } });
    assert.equal((await buyer.get(`/purchase-orders/${po.id}`)).data.items[0].product.quantity, 3);
    assert.equal((await admin.get(`/purchase-orders/${po.id}`)).data.items[0].product.quantity, 13);
  });

  test('an import changing a count at their turned-off location is refused on that row; unchanged passes', async () => {
    const spot = await location({ name: 'Mgr Import Off', type: 'shop' });
    const p = await product([[spot, 4]], { name: `Mgr Import Off ${seq++}` });
    const seller = await tied(spot, importRights);
    const csv = await exportRows(seller, [p.name]);
    expectStatus(await admin.patch(`/locations/${spot.id}/status`, { status: false }), 200);
    try {
      assert.equal((await importAs(seller, csv)).data.failed, 0);
      const changed = await importAs(seller, csv.replace(/,4,(?=[^,\n]*,Active)/, ',6,'));
      assert.deepEqual(changed.data.errors.map((e) => e.message), ["Quantity is 6 in the file and 4 in stock. Change stock with Adjust stock on the product's stock page"]);
      assert.equal(await at(p.id, spot), 4);
    } finally {
      expectStatus(await admin.patch(`/locations/${spot.id}/status`, { status: true }), 200);
    }
  });

  test('a Location Manager with no location sees no stock and moves none', async () => {
    await product([[wh1, 5]], { name: `Mgr Untied Sees ${seq++}` });
    const mgr = await manager(shop);
    await srv.db.query(`UPDATE users SET location_id = NULL WHERE username = $1`, [mgr.username]);
    const list = (await mgr.get('/products', { search: 'Mgr Untied Sees' })).data;
    assert.equal(list.stockLocation.name, 'no location (ask an admin)');
    assert.ok(list.products.every((x) => x.quantity === 0));
    const p = list.products[0];
    assert.equal((await mgr.post('/transfers', { fromLocationId: wh1.id, toLocationId: shop.id, items: [{ productId: p.id, quantity: 1 }] })).status, 403);
  });

  test('Out of stock and Inventory at one location leave out products never stocked there', async () => {
    const spot = await location({ name: 'Mgr Report Spot', type: 'shop' });
    const cat2 = await fx.category(admin);
    const sold = (await fx.product(admin, { name: `Mgr Report Sold ${seq++}`, quantity: 0, categoryId: cat2.id })).id;
    await fx.countAt(admin, sold, spot.id, 2);
    await fx.countAt(admin, sold, spot.id, 0, 'Sold off the books');
    const never = (await fx.product(admin, { name: `Mgr Report Never ${seq++}`, quantity: 0, categoryId: cat2.id })).id;
    await fx.countAt(admin, never, wh1.id, 3);
    const rights = { reports: { view: true }, report_inventory: { view: true }, report_out_of_stock: { view: true } };
    const keeper = await tied(spot, rights);
    for (const type of ['out-of-stock', 'inventory']) {
      const names = (await keeper.get('/reports/view', { type, categoryId: cat2.id })).data.rows.map((r) => r.name);
      assert.ok(!names.some((n) => n.startsWith('Mgr Report Never')), `${type}: never stocked there`);
      assert.ok(names.some((n) => n.startsWith('Mgr Report Sold')), `${type}: sold down to zero`);
    }
  });

  test('deleting a product or removing a variant with stock at other locations is refused for them', async () => {
    const seller = await tied(shop, { products: { view: true, create: true, edit: true, delete: true }, invoices: { create: true } });
    const away = await product([[wh1, 2], [shop, 1]], { name: `Mgr Delete Away ${seq++}` });
    const r = await seller.del(`/products/${away.id}`);
    assert.equal(r.status, 422);
    assert.equal(r.message, '2 units are at other locations');
    const mine = await product([[shop, 1]], { name: `Mgr Delete Mine ${seq++}` });
    expectStatus(await seller.del(`/products/${mine.id}`), 200);
    expectStatus(await admin.del(`/products/${away.id}`), 200, 'the admin still may');

    const prices = { cost: 1, selling_price: 2, top_customer_price: 2, jobber_price: 2 };
    const item = { name: `Mgr Delete Matrix ${seq++}`, category_id: cat.id, attr1_name: 'Size', attr1_values: ['S', 'M'], ...prices };
    const m = expectStatus(await admin.post('/matrices', { ...item, variants: [{ option1: 'S', ...prices }, { option1: 'M', ...prices }] }), 201).data;
    const variants = (await admin.get(`/matrices/${m.id}`)).data.variants;
    await fx.countAt(admin, variants.find((v) => v.option1 === 'M').id, wh1.id, 1);
    const keepS = variants.filter((v) => v.option1 === 'S').map((v) => ({ id: v.id, option1: 'S', ...prices }));
    const removed = await seller.put(`/matrices/${m.id}`, { ...item, attr1_values: ['S'], variants: keepS });
    assert.equal(removed.status, 422);
    assert.equal(removed.message, '1 unit is at other locations');
    assert.equal((await seller.del(`/matrices/${m.id}`)).status, 422);
  });

  test('a new product with no opening stock saves at a turned-off location; with some, the quantity says why not', async () => {
    const spot = await location({ name: 'Mgr New Off', type: 'shop' });
    const seller = await tied(spot, { products: { view: true, create: true }, invoices: { create: true } });
    expectStatus(await admin.patch(`/locations/${spot.id}/status`, { status: false }), 200);
    try {
      const body = (quantity) => ({ name: `Mgr New Off ${seq++}`, category_id: cat.id, quantity, ...{ cost: 1, selling_price: 2, top_customer_price: 2, jobber_price: 2 } });
      expectStatus(await seller.post('/products', body(0)), 201);
      const r = await seller.post('/products', body(2));
      assert.equal(r.status, 422);
      assert.equal(r.body.errors.quantity, 'Choose a location that is turned on');
    } finally {
      expectStatus(await admin.patch(`/locations/${spot.id}/status`, { status: true }), 200);
    }
  });

  test('a tied user with Users rights manages staff at their own location only, and never makes a manager', async () => {
    const cashierRole = expectStatus(await admin.post('/roles', { roleName: `Mgr Cashier ${seq++}`, status: true }), 201).data;
    const managerRoleId = (await managerRole()).id;
    const elsewhere = expectStatus(await admin.post('/users', {
      firstName: 'Far', username: `mgrfar${seq++}`, password: 'Far-Away-12345', roleId: cashierRole.id, status: true, locationId: shop2.id,
    }), 201).data;
    const mgr = await tied(shop, { users: { view: true, create: true, edit: true }, locations: { view: true, edit: true } });
    mgr.restore = async () => {};
    try {
      const add = (extra) => mgr.post('/users', { firstName: 'Twin', username: `mgrtwin${seq++}`, password: 'Twin-Probe-12345', roleId: cashierRole.id, status: true, ...extra });
      const twin = await add({ roleId: managerRoleId, locationId: shop2.id });
      assert.equal(twin.status, 403);
      assert.equal(twin.message, 'Only an admin can make a Location Manager');
      assert.equal((await add({ roleId: managerRoleId, locationId: shop.id })).status, 403, 'not even at their own shop');
      const away = await add({ locationId: shop2.id });
      assert.equal(away.status, 403);
      assert.equal(away.message, 'You can only add staff at your own location');
      assert.equal((await add({})).status, 403, 'nor untied');
      const cashier = expectStatus(await add({ locationId: shop.id }), 201, 'a cashier at their own shop').data;

      const edit = (u, extra) => mgr.put(`/users/${u.id}`, { firstName: u.firstName, username: u.username, roleId: cashierRole.id, status: true, ...extra });
      assert.equal((await edit(elsewhere, {})).status, 403, 'staff elsewhere');
      assert.equal((await edit(cashier, { locationId: shop2.id })).status, 403, 'moved away');
      assert.equal((await edit(cashier, { locationId: '' })).status, 403, 'untied');
      assert.equal((await edit(cashier, { roleId: managerRoleId })).status, 403, 'made a manager');
      expectStatus(await edit(cashier, { firstName: 'Renamed' }), 200);
      assert.equal((await mgr.put(`/users/${elsewhere.id}/password`, { password: 'Taken-Over-12345' })).status, 403);
      assert.equal((await mgr.del(`/users/${elsewhere.id}`)).status, 403);
      const login = await mgr.post(`/locations/${shop2.id}/manager-login`, { firstName: 'Loc', lastName: 'Twin', username: `mgrlogin${seq++}`, password: 'Manager-Test-12345' });
      assert.equal(login.status, 403);
      assert.equal((await mgr.get('/locations/options')).status, 200);
    } finally {
      await mgr.restore();
    }
    const listed = (await admin.get('/users', { search: elsewhere.username })).data.users[0];
    assert.equal(listed.locationName, 'Mgr Shop Two');
  });

  test("a Location Manager given every Users right adds or changes no login but their own", async () => {
    const NO_LOGINS = "A Location Manager can't add or change logins; ask office staff";
    const clerkRole = expectStatus(await admin.post('/roles', { roleName: `Mgr Clerk Role ${seq++}`, status: true }), 201).data;
    const clerk = expectStatus(await admin.post('/users', {
      firstName: 'Near', username: `mgrnear${seq++}`, password: 'Near-By-123456', roleId: clerkRole.id, status: true, locationId: shop.id,
    }), 201).data;
    const mgr = await fx.locationManager(admin, srv.url, shop, { users: { view: true, create: true, edit: true, delete: true } });
    try {
      const calls = [
        ['create', () => mgr.post('/users', { firstName: 'New', username: `mgrnew${seq++}`, password: 'New-Login-12345', roleId: clerkRole.id, status: true, locationId: shop.id })],
        ['edit', () => mgr.put(`/users/${clerk.id}`, { firstName: 'Renamed', username: clerk.username, roleId: clerkRole.id, status: true })],
        ['reset', () => mgr.put(`/users/${clerk.id}/password`, { password: 'Taken-Over-12345' })],
        ['delete', () => mgr.del(`/users/${clerk.id}`)],
      ];
      for (const [what, call] of calls) {
        const r = await call();
        assert.equal(r.status, 403, what);
        assert.equal(r.message, NO_LOGINS, what);
      }
      const row = (await srv.db.query(`SELECT first_name, token_version FROM users WHERE id = $1`, [clerk.id])).rows[0];
      assert.equal(row.first_name, 'Near', 'the clerk is unchanged');
      assert.ok((await mgr.get('/roles/options')).data.every((x) => !x.assignable), 'no role to give');
      const me = (await mgr.get('/auth/me')).data.user;
      // nor their own: staff have no profile, an admin changes their name, login and password
      expectStatus(await mgr.put(`/users/${me.id}`, { firstName: 'Own', username: me.username, roleId: me.roleId, status: true, locationId: shop.id }), 403, 'their own login');
    } finally {
      await mgr.restore();
    }
  });

  test("billing ticked on the Location Manager role makes no billing role theirs to give", async () => {
    const billing = expectStatus(await admin.post('/roles', { roleName: `Mgr Billing Role ${seq++}`, status: true }), 201).data;
    expectStatus(await admin.put(`/roles/${billing.id}/permissions`, { permissions: { invoices: { view: false, create: true, edit: false, delete: false } } }), 200);
    const mgr = await fx.locationManager(admin, srv.url, shop, { users: { view: true, create: true }, invoices: { create: true } });
    try {
      const opts = expectStatus(await mgr.get('/roles/options'), 200).data;
      assert.equal(opts.find((x) => x.id === billing.id).assignable, false, 'the role holds a right they never hold');
    } finally {
      await mgr.restore();
    }
  });

  test('someone who may only manage users gets the location list', async () => {
    const hr = await fx.staff(admin, srv.url, { users: { view: true, create: true } });
    assert.equal((await hr.get('/locations/options')).status, 200);
  });

  test("Stock by Location suggests only refills to or from the user's own location", async () => {
    const seller = await tied(shop, { stock_locations: { view: true }, products: { view: true }, invoices: { create: true } });
    const name = `Mgr Refill ${seq++}`;
    const notMine = await product([[wh1, 5], [shop, 2]], { name: `${name} A` });
    const mine = await product([[wh1, 5]], { name: `${name} B` });
    await seeAll(true);
    try {
      const rows = (await seller.get('/stock', { filter: 'refill', q: name, limit: 50 })).data.products;
      const refill = (id) => rows.find((x) => x.id === id)?.refill ?? null;
      assert.equal(refill(notMine.id), null, 'a pair between two other locations is left out');
      assert.equal(refill(mine.id).toLocationId, shop.id);
      assert.ok((await admin.get('/stock', { filter: 'refill', q: name, limit: 50 })).data.products.find((x) => x.id === notMine.id).refill, 'the admin still gets it');
    } finally {
      await seeAll(false);
    }
  });

  test('a Location Manager with no location sells from none, even with Invoices create', async () => {
    const p = await product([[main, 5]], { name: `Mgr Untied Sale ${seq++}` });
    const mgr = await fx.locationManager(admin, srv.url, shop, { invoices: { create: true } });
    try {
      await srv.db.query(`UPDATE users SET location_id = NULL WHERE username = $1`, [mgr.username]);
      const r = await mgr.post('/invoices', { ...sale(p, 1), locationId: main.id });
      assert.equal(r.status, 403);
      assert.equal(r.message, NO_MONEY);
      assert.equal(await at(p.id, main), 5);
    } finally {
      await mgr.restore();
    }
  });

  test('a Location Manager holding every right reaches no billing or money route, and the screens are told so', async () => {
    const p = await product([[shop, 5]], { name: `Mgr No Money ${seq++}` });
    const inv = expectStatus(await admin.post('/invoices', { ...sale(p, 1), locationId: shop.id }), 201).data;
    const q = expectStatus(await admin.post('/quotations', {
      quoteDate: today(), customerName: 'Quote Walk-in', customerId: null, priceLevel: 'selling', items: [{ productId: p.id, quantity: 1, rate: 10, discount: 0 }],
    }), 201).data;
    const c = await fx.customer(admin);
    const price = expectStatus(await admin.put(`/customers/${c.id}/prices`, { productId: p.id, price: 8 }), 200).data;
    const all = { view: true, create: true, edit: true, delete: true };
    const mgr = await fx.locationManager(admin, srv.url, shop, {
      ...Object.fromEntries(MONEY_MODULES.map((slug) => [slug, all])), customers: all, reports: { view: true, create: true }, report_inventory: { view: true, create: true },
    });
    const lines = [{ productId: p.id, quantity: 1, rate: 10 }];
    try {
      const calls = [
        ['GET /invoices', () => mgr.get('/invoices')],
        ['GET /invoices/:id', () => mgr.get(`/invoices/${inv.id}`)],
        ['GET /invoices/:id/pdf', () => mgr.get(`/invoices/${inv.id}/pdf`)],
        ['GET /invoices/:id/edit', () => mgr.get(`/invoices/${inv.id}/edit`)],
        ['GET /invoices/next-number', () => mgr.get('/invoices/next-number')],
        ['POST /invoices', () => mgr.post('/invoices', { ...sale(p, 1), locationId: shop.id })],
        ['PUT /invoices/:id', () => mgr.put(`/invoices/${inv.id}`, { ...sale(p, 2), locationId: shop.id })],
        ['PATCH /invoices/:id/status', () => mgr.patch(`/invoices/${inv.id}/status`, { status: 'paid' })],
        ['POST /invoices/:id/email', () => mgr.post(`/invoices/${inv.id}/email`, { to: 'x@test.local' })],
        ['DELETE /invoices/:id', () => mgr.del(`/invoices/${inv.id}`)],
        ['GET /quotations', () => mgr.get('/quotations')],
        ['GET /quotations/:id', () => mgr.get(`/quotations/${q.id}`)],
        ['GET /quotations/:id/pdf', () => mgr.get(`/quotations/${q.id}/pdf`)],
        ['POST /quotations', () => mgr.post('/quotations', { quoteDate: today(), customerName: 'Nope', priceLevel: 'selling', items: lines })],
        ['PUT /quotations/:id', () => mgr.put(`/quotations/${q.id}`, { quoteDate: today(), customerName: 'Nope', priceLevel: 'selling', items: lines })],
        ['POST /quotations/:id/status', () => mgr.post(`/quotations/${q.id}/status`, { status: 'accepted' })],
        ['POST /quotations/:id/email', () => mgr.post(`/quotations/${q.id}/email`, { to: 'x@test.local' })],
        ['POST /quotations/:id/duplicate', () => mgr.post(`/quotations/${q.id}/duplicate`, {})],
        ['DELETE /quotations/:id', () => mgr.del(`/quotations/${q.id}`)],
        ['GET /returns', () => mgr.get('/returns')],
        ['GET /returns/lookup', () => mgr.get('/returns/lookup', { q: inv.invoiceNumber })],
        ['POST /returns', () => mgr.post('/returns', { invoiceId: inv.id, settlement: 'refund', items: [{ productId: p.id, quantity: 1 }] })],
        ['GET /payments', () => mgr.get('/payments')],
        ['GET /payments/pending', () => mgr.get('/payments/pending')],
        ['GET /expenses', () => mgr.get('/expenses')],
        ['GET /expense-categories', () => mgr.get('/expense-categories')],
        ['GET /staff', () => mgr.get('/staff')],
        ['GET /recurring-expenses', () => mgr.get('/recurring-expenses')],
        ['GET /customers/:id/statement', () => mgr.get(`/customers/${c.id}/statement`)],
        ['GET /customers/:id/balance', () => mgr.get(`/customers/${c.id}/balance`)],
        ['GET /customers/:id/credit-status', () => mgr.get(`/customers/${c.id}/credit-status`)],
        ['POST /customers/:id/payments', () => mgr.post(`/customers/${c.id}/payments`, { amount: 5, paymentMethod: 'cash' })],
        ['PUT /customers/:id/prices', () => mgr.put(`/customers/${c.id}/prices`, { productId: p.id, price: 1 })],
        ['DELETE /customers/:id/prices/:priceId', () => mgr.del(`/customers/${c.id}/prices/${price.id}`)],
      ];
      for (const [what, call] of calls) {
        const r = await call();
        assert.equal(r.status, 403, what);
        assert.equal(r.message, NO_MONEY, what);
      }
      assert.equal(await at(p.id, shop), 4, 'no stock moved');
      expectStatus(await admin.get(`/quotations/${q.id}`), 200, 'the quotation is still there');
      expectStatus(await admin.get(`/invoices/${inv.id}`), 200, 'the invoice is still there');
      assert.equal(Number((await srv.db.query(`SELECT price FROM customer_prices WHERE id = $1`, [price.id])).rows[0].price), 8, 'the price is unchanged');

      const me = expectStatus(await mgr.get('/auth/me'), 200).data;
      for (const slug of [...MONEY_MODULES, 'invoices']) assert.ok(!me.permissions[slug]?.view && !me.permissions[slug]?.create, `/auth/me: no ${slug}`);
      assert.equal(me.permissions.customers.view, true, 'the other rights stay');
      const dash = expectStatus(await mgr.get('/dashboard'), 200).data;
      assert.equal(dash.invoices, undefined, 'no sales figures on the dashboard');
      assert.equal(dash.recentInvoices, undefined, 'no recent invoices');
      const list = expectStatus(await mgr.get('/customers', { search: c.name }), 200).data.customers;
      assert.equal(list[0].id, c.id);
      assert.equal(list[0].totals, undefined, 'no balances on the customer list');
      assert.equal(list[0].creditLimitType, undefined, 'no credit limit');
      assert.equal(expectStatus(await mgr.get(`/customers/${c.id}`), 200).data.creditLimitValue, undefined);
      await srv.db.query(`UPDATE customers SET credit_limit_type = 'amount', credit_limit_value = 750 WHERE id = $1`, [c.id]);
      const near = expectStatus(await mgr.get('/customers', { search: c.name, credit: 'near' }), 200).data.customers;
      assert.deepEqual(near.map((x) => x.id), [c.id], 'credit=near is no filter for them: the normal list');
      const picked = expectStatus(await mgr.get('/customers/options', { search: c.name }), 200).data.find((x) => x.id === c.id);
      assert.equal(picked.creditLimitType, undefined, 'options: no credit limit');
      const made = expectStatus(await mgr.post('/customers', { name: `Mgr New Customer ${seq++}` }), 201).data;
      assert.equal(made.creditLimitType, undefined, 'create: no credit limit');
      const changed = expectStatus(await mgr.put(`/customers/${c.id}`, { name: c.name, priceLevel: 'selling' }), 200).data;
      assert.equal(changed.creditLimitValue, undefined, 'update: no credit limit');
      assert.equal(Number((await srv.db.query(`SELECT credit_limit_value FROM customers WHERE id = $1`, [c.id])).rows[0].credit_limit_value), 750, 'the limit is kept');
      expectStatus(await admin.post('/invoices', { ...sale(p, 2), customerId: c.id, customerName: c.name, locationId: shop.id }), 201);
      const gone = await mgr.del(`/customers/${c.id}`);
      assert.equal(gone.status, 409);
      assert.equal(gone.message, 'This customer still has unpaid invoices or money on account. Ask office staff, or turn the customer off instead of deleting.');
      assert.match((await admin.del(`/customers/${c.id}`)).message, /still owes \d/, 'the admin is told the amount');
    } finally {
      await mgr.restore();
    }
  });

  test('an invoice saved without a location reads as sold from the default one', async () => {
    const p = await product([[main, 5]], { name: `Mgr Old Invoice ${seq++}` });
    const inv = expectStatus(await admin.post('/invoices', sale(p, 1)), 201).data;
    await srv.db.query(`UPDATE invoices SET location_id = NULL WHERE id = $1`, [inv.id]);
    assert.equal((await admin.get(`/invoices/${inv.id}`)).data.locationId, main.id);
  });

  test('tied staff with Settings edit cannot change the inventory settings', async () => {
    const s = await tied(shop, { settings: { view: true, edit: true }, invoices: { create: true }, products: { view: true } });
    const r = await s.put('/settings/inventory', { staffSeeAllLocations: true });
    assert.equal(r.status, 403);
    assert.equal(r.message, 'Only an admin or office staff can change settings');
    assert.equal((await admin.get('/settings/inventory')).data.staffSeeAllLocations, false);
  });

  test('tied staff with Roles rights cannot create, rename, delete or re-permission a role, their own included', async () => {
    const s = await tied(shop, { roles: { view: true, create: true, edit: true, delete: true }, products: { view: true } });
    const me = (await s.get('/auth/me')).data.user;
    const spare = expectStatus(await admin.post('/roles', { roleName: `Mgr Spare ${seq++}`, status: true }), 201).data;
    const calls = [
      s.put(`/roles/${me.roleId}/permissions`, { permissions: { settings: { view: true, edit: true, create: false, delete: false } } }),
      s.post('/roles', { roleName: `Mgr New ${seq++}`, status: true }),
      s.put(`/roles/${spare.id}`, { roleName: `Mgr Renamed ${seq++}`, status: true }),
      s.del(`/roles/${spare.id}`),
    ];
    for (const r of await Promise.all(calls)) {
      assert.equal(r.status, 403);
      assert.equal(r.message, 'Only an admin or office staff can change roles');
    }
    assert.equal((await s.get('/auth/me')).data.permissions.settings, undefined, 'no right gained');
  });

  test('a tied user gives only roles within their own rights, and never signs in as stronger staff', async () => {
    const userRights = { users: { view: true, create: true, edit: true } };
    const strong = expectStatus(await admin.post('/roles', { roleName: `Mgr Office ${seq++}`, status: true }), 201).data;
    expectStatus(await admin.put(`/roles/${strong.id}/permissions`, { permissions: { settings: { view: true, edit: true, create: false, delete: false }, users: { view: true, create: true, edit: true, delete: false } } }), 200);
    const weak = expectStatus(await admin.post('/roles', { roleName: `Mgr Viewer ${seq++}`, status: true }), 201).data;
    expectStatus(await admin.put(`/roles/${weak.id}/permissions`, { permissions: { users: { view: true, create: false, edit: false, delete: false } } }), 200);
    const s = await tied(shop, userRights);
    const add = (roleId) => s.post('/users', { firstName: 'Puppet', username: `mgrpup${seq++}`, password: 'Puppet-Test-12345', roleId, status: true, locationId: shop.id });
    const puppet = await add(strong.id);
    assert.equal(puppet.status, 403);
    assert.equal(puppet.message, 'You can only give a role with rights you have yourself');
    const ok = expectStatus(await add(weak.id), 201, 'a role within their rights').data;
    const options = (await s.get('/roles/options')).data;
    assert.equal(options.find((r) => r.id === strong.id).assignable, false);
    assert.equal(options.find((r) => r.id === weak.id).assignable, true);
    assert.equal(options.find((r) => r.roleName === 'Location Manager').assignable, false);
    assert.ok((await admin.get('/roles/options')).data.every((r) => r.assignable), 'the admin gives any role');

    const edit = (u, extra) => s.put(`/users/${u.id}`, { firstName: u.firstName, username: u.username, roleId: u.roleId, status: true, ...extra });
    assert.equal((await edit(ok, { roleId: strong.id })).status, 403, 'raised to a stronger role');
    const stronger = expectStatus(await admin.post('/users', { firstName: 'Boss', username: `mgrboss${seq++}`, password: 'Boss-Test-12345', roleId: strong.id, status: true, locationId: shop.id }), 201).data;
    const taken = await edit(stronger, { password: 'Taken-Over-12345' });
    assert.equal(taken.status, 403);
    assert.equal(taken.message, 'You can only change staff whose rights you have yourself');
    assert.equal((await s.put(`/users/${stronger.id}/password`, { password: 'Taken-Over-12345' })).status, 403);
    await assert.rejects(new Api(srv.url).login(stronger.username, 'Taken-Over-12345'), 'the password is unchanged');

    const mgr = await manager(shop);
    const mgrUser = (await mgr.get('/auth/me')).data.user;
    const moved = await edit(mgrUser, { roleId: weak.id });
    assert.equal(moved.status, 403);
    assert.equal(moved.message, 'Only an admin can change a Location Manager');
  });

  test("a tied user edits only their own location's details, never its manager, status or selling", async () => {
    const s = await tied(shop, { locations: { view: true, create: true, edit: true, delete: true } });
    const loc = (await s.get(`/locations/${shop2.id}`)).data;
    const someone = (await admin.get('/locations/managers')).data[0];
    const elsewhere = await s.put(`/locations/${shop2.id}`, { ...loc, managerUserId: someone.id });
    assert.equal(elsewhere.status, 403);
    assert.equal(elsewhere.message, 'You can only edit your own location');
    const spare = await location({ name: `Mgr Spare Loc ${seq++}` });
    const refused = [
      await s.patch(`/locations/${shop2.id}/status`, { status: false }),
      await s.patch(`/locations/${shop.id}/status`, { status: false }),
      await s.post(`/locations/${shop.id}/default`),
      await s.del(`/locations/${spare.id}`),
      await s.post('/locations', { code: `MX${seq++}`, name: `Mgr Tied New ${seq}`, type: 'shop' }),
    ];
    for (const r of refused) {
      assert.equal(r.status, 403);
      assert.equal(r.message, 'Only an admin or office staff can add, delete, turn on or off, or set the default location');
    }
    assert.equal((await admin.get(`/locations/${shop2.id}`)).data.status, true);

    const mine = (await s.get(`/locations/${shop.id}`)).data;
    const manager = await s.put(`/locations/${shop.id}`, { ...mine, managerUserId: someone.id });
    assert.equal(manager.status, 403);
    assert.equal(manager.message, "Only an admin or office staff can change a location's manager");
    assert.equal((await s.put(`/locations/${shop.id}`, { ...mine, status: false })).status, 403);
    assert.equal((await s.put(`/locations/${shop.id}`, { ...mine, type: 'warehouse', canSell: false })).status, 403);
    const saved = expectStatus(await s.put(`/locations/${shop.id}`, { ...mine, phone: '555-0101', managerUserId: undefined }), 200, 'its own details').data;
    assert.equal(saved.phone, '555-0101');
    assert.equal(saved.managerUserId, mine.managerUserId);
  });

  test('the transfer stock lookups refuse a turned-off location to a tied user', async () => {
    const p = await product([[shop2, 9]], { name: `Mgr Lookup ${seq++}` });
    const mover = await tied(shop, { transfers: { view: true, create: true }, products: { view: true } });
    const other = await mover.get('/transfers/stock', { locationId: shop2.id, ids: p.id });
    assert.equal(expectStatus(other, 200, 'the other end of a transfer, turned on').data[p.id], 9);
    const off = await location({ name: `Mgr Lookup Off ${seq++}` });
    await fx.countAt(admin, p.id, off.id, 3);
    expectStatus(await admin.patch(`/locations/${off.id}/status`, { status: false }), 200);
    for (const r of [await mover.get('/transfers/stock', { locationId: off.id, ids: p.id }), await mover.get('/transfers/matrices', { locationId: off.id })]) {
      assert.equal(r.status, 422);
      assert.equal(r.message, 'That location is turned off');
    }
    assert.equal(expectStatus(await admin.get('/transfers/stock', { locationId: off.id, ids: p.id }), 200).data[p.id], 3, 'the admin still reads it');
  });

  test('a Location Manager given purchasing, invoice and customer rights still sees no cost or prices', async () => {
    const p = await product([[shop, 5]], { name: `Mgr No Prices ${seq++}` });
    const v = expectStatus(await admin.post('/vendors', { name: `Mgr Price Vendor ${seq++}` }), 201).data;
    const po = expectStatus(await admin.post('/purchase-orders', { vendorId: v.id, orderDate: today(), locationId: shop.id, items: [{ productId: p.id, quantity: 2 }] }), 201).data;
    const rcv = expectStatus(await admin.post('/receivings', {
      vendorId: v.id, vendorName: v.name, receivedDate: today(), priceRule: 'none', locationId: shop.id, items: [{ productId: p.id, quantity: 1, cost: 5 }],
    }), 201).data;
    const inv = expectStatus(await admin.post('/invoices', { ...sale(p, 1), locationId: shop.id }), 201).data;
    const c = await fx.customer(admin);
    expectStatus(await admin.put(`/customers/${c.id}/prices`, { productId: p.id, price: 8 }), 200);
    const mgr = await fx.locationManager(admin, srv.url, shop, {
      receiving: { view: true }, invoices: { create: true }, invoices_unpaid: { view: true, edit: true }, invoice_history: { view: true }, customers: { view: true },
    });
    const money = /"(cost|oldCost|amount|total|paidAmount|balance|selling_price|top_customer_price|jobber_price|price|givenPrice|costBasis|levelPrices|oldPrices|newPrices)"/;
    try {
      const poView = expectStatus(await mgr.get(`/purchase-orders/${po.id}`), 200).data;
      assert.equal(poView.items[0].quantity, 2);
      assert.doesNotMatch(JSON.stringify(poView), money, 'purchase order');
      assert.doesNotMatch(JSON.stringify((await mgr.get('/purchase-orders')).data.purchaseOrders), money, 'purchase order list');
      const rcvView = expectStatus(await mgr.get(`/receivings/${rcv.id}`), 200).data;
      assert.equal(rcvView.items[0].quantity, 1);
      assert.doesNotMatch(JSON.stringify(rcvView), money, 'receiving');
      assert.equal(rcvView.status, undefined, 'no paid status: vendor money');
      const rcvList = (await mgr.get('/receivings')).data.receivings;
      assert.doesNotMatch(JSON.stringify(rcvList), money, 'receiving list');
      assert.ok(rcvList.length && rcvList.every((x) => x.status === undefined), 'no paid status on the list');
      assert.equal((await mgr.get(`/invoices/${inv.id}/edit`)).status, 403, 'no invoice edit screen at all');
      const prices = expectStatus(await mgr.get(`/customers/${c.id}/prices`), 200).data;
      assert.equal(prices.length, 1);
      assert.doesNotMatch(JSON.stringify(prices), money, 'customer prices');
      assert.equal(expectStatus(await admin.get(`/purchase-orders/${po.id}`), 200).data.items[0].cost, 5, 'the admin keeps them');
    } finally {
      await mgr.restore();
    }
  });

  test('deleting an invoice made at another location is refused to tied staff', async () => {
    const p = await product([[main, 5], [shop, 5]], { name: `Mgr Delete Inv ${seq++}` });
    const away = expectStatus(await admin.post('/invoices', sale(p, 1)), 201).data;
    const here = expectStatus(await admin.post('/invoices', { ...sale(p, 1), locationId: shop.id, payment: { cash: 10 } }), 201).data;
    const s = await tied(shop, { invoices_unpaid: { view: true, delete: true }, invoices_paid: { view: true, delete: true }, invoice_history: { view: true } });
    const r = await s.del(`/invoices/${away.id}`);
    assert.equal(r.status, 403);
    assert.equal(r.message, `This invoice was made at ${main.name}; only staff there or an admin can change it`);
    expectStatus(await admin.get(`/invoices/${away.id}`), 200, 'still there');
    expectStatus(await s.del(`/invoices/${here.id}`), 200, 'their own location');
  });

  test("/auth/me sends the server's own location, an id matching none for a manager with no location", async () => {
    assert.equal((await admin.get('/auth/me')).data.ownLocation, null);
    const me = (await (await tied(shop, { products: { view: true } })).get('/auth/me')).data;
    assert.equal(me.ownLocation, shop.id);
    assert.equal(me.user.locationName, shop.name, 'the name of the location they are tied to');
    const mgr = await manager(shop);
    await srv.db.query(`UPDATE users SET location_id = NULL WHERE username = $1`, [mgr.username]);
    assert.equal((await mgr.get('/auth/me')).data.ownLocation, '00000000-0000-0000-0000-000000000000');
  });

  test('editing a user who does not exist is not found, for tied staff too', async () => {
    const s = await tied(shop, { users: { view: true, edit: true } });
    const r = await s.put('/users/00000000-0000-4000-8000-000000000001', { firstName: 'Ghost', username: `mgrghost${seq++}`, roleId: (await managerRole()).id, status: true });
    assert.equal(r.status, 404);
  });

  test('a tied editor cannot disable, rename, demote, reset or delete a Location Manager or stronger staff at their location', async () => {
    const strong = expectStatus(await admin.post('/roles', { roleName: `Mgr Strong ${seq++}`, status: true }), 201).data;
    expectStatus(await admin.put(`/roles/${strong.id}/permissions`, { permissions: { products: { view: true, create: false, edit: false, delete: false } } }), 200);
    const weak = expectStatus(await admin.post('/roles', { roleName: `Mgr Weak ${seq++}`, status: true }), 201).data;
    const s = await tied(shop, { users: { view: true, create: true, edit: true, delete: true } });
    const mgr = (await (await manager(shop)).get('/auth/me')).data.user;
    const boss = expectStatus(await admin.post('/users', { firstName: 'Boss', username: `mgrstrong${seq++}`, password: 'Boss-Test-12345', roleId: strong.id, status: true, locationId: shop.id }), 201).data;
    for (const [u, message] of [[mgr, 'Only an admin can change a Location Manager'], [boss, 'You can only change staff whose rights you have yourself']]) {
      const edit = (extra) => s.put(`/users/${u.id}`, { firstName: u.firstName, username: u.username, roleId: u.roleId, status: true, ...extra });
      for (const [what, r] of [
        ['status', await edit({ status: false })],
        ['username', await edit({ username: `${u.username}x` })],
        ['demote', await edit({ roleId: weak.id })],
        ['password', await s.put(`/users/${u.id}/password`, { password: 'Taken-Over-12345' })],
        ['delete', await s.del(`/users/${u.id}`)],
      ]) {
        assert.equal(r.status, 403, `${u.username}: ${what}`);
        assert.equal(r.message, message, `${u.username}: ${what}`);
      }
      const row = (await srv.db.query(`SELECT username, status, role_id FROM users WHERE id = $1`, [u.id])).rows[0];
      assert.deepEqual(row, { username: u.username, status: true, role_id: u.roleId }, 'unchanged');
    }
  });

  test('tied staff read the settings but change none of them', async () => {
    const s = await tied(shop, { settings: { view: true, edit: true } });
    const company = expectStatus(await s.get('/settings/company'), 200, 'they still read them').data;
    for (const r of [
      await s.put('/settings/company', { ...company, companyName: 'Taken Over' }),
      await s.put('/settings/payments', {}),
      await s.put('/settings/print', {}),
      await s.put('/settings/sales-rules', {}),
      await s.del('/settings/logo/dashboard'),
    ]) {
      assert.equal(r.status, 403);
      assert.equal(r.message, 'Only an admin or office staff can change settings');
    }
    assert.notEqual((await admin.get('/settings/company')).data.companyName, 'Taken Over');
  });

  test('a tied user lists only the staff at their own location, and gets no manager picker', async () => {
    const s = await tied(shop2, { users: { view: true }, locations: { view: true, edit: true } });
    const away = expectStatus(await admin.post('/users', { firstName: 'Away', username: `mgraway${seq++}`, password: 'Away-Test-12345', roleId: (await admin.get('/roles/options')).data[0].id, status: true, locationId: shop.id }), 201).data;
    const listed = (await s.get('/users', { limit: 100 })).data;
    const there = (await srv.db.query(`SELECT count(*)::int n FROM users WHERE user_type = 2 AND location_id = $1`, [shop2.id])).rows[0].n;
    assert.equal(listed.pagination.total, there, 'the count too');
    assert.ok(listed.users.every((u) => u.locationId === shop2.id));
    assert.equal((await s.get('/users', { search: away.username })).data.users.length, 0);
    const picker = await s.get('/locations/managers');
    assert.equal(picker.status, 403);
    assert.equal(picker.message, "Only an admin or office staff can change a location's manager");
  });

  test('a user moved away while a tied editor waits on them is refused, not changed or deleted', async () => {
    const s = await tied(shop, { users: { view: true, edit: true, delete: true } });
    const roleId = (await admin.post('/roles', { roleName: `Mgr Race ${seq++}`, status: true })).data.id;
    for (const act of ['edit', 'delete']) {
      const u = expectStatus(await admin.post('/users', { firstName: 'Race', username: `mgrrace${seq++}`, password: 'Race-Test-12345', roleId, status: true, locationId: shop.id }), 201).data;
      const holder = await srv.db.connect();
      try {
        await holder.query('BEGIN');
        await holder.query(`SELECT 1 FROM users WHERE id = $1 FOR UPDATE`, [u.id]);
        const pending = act === 'edit'
          ? s.put(`/users/${u.id}`, { firstName: 'Changed', username: u.username, roleId, status: true })
          : s.del(`/users/${u.id}`);
        await new Promise((r) => setTimeout(r, 400));
        await holder.query(`UPDATE users SET location_id = $1 WHERE id = $2`, [shop2.id, u.id]);
        await holder.query('COMMIT');
        const r = await pending;
        assert.equal(r.status, 403, act);
        assert.equal(r.message, 'You can only change staff at your own location', act);
      } finally {
        holder.release();
      }
      const row = (await srv.db.query(`SELECT first_name FROM users WHERE id = $1`, [u.id])).rows[0];
      assert.equal(row?.first_name, 'Race', `${act}: still there, unchanged`);
    }
  });

  test('a Location Manager with no location reads "no location (ask an admin)" on Stock by Location and the stock reports', async () => {
    const mgr = await fx.locationManager(admin, srv.url, shop, { reports: { view: true }, report_inventory: { view: true } });
    try {
      await srv.db.query(`UPDATE users SET location_id = NULL WHERE username = $1`, [mgr.username]);
      assert.equal((await mgr.get('/stock')).data.stockLocation.name, 'no location (ask an admin)');
      assert.equal((await mgr.get('/reports/types')).data.stockLocation.name, 'no location (ask an admin)');
      const report = expectStatus(await mgr.get('/reports/view', { type: 'inventory' }), 200).data;
      assert.match(report.subtitle, /· at no location \(ask an admin\)$/);
    } finally {
      await mgr.restore();
    }
  });

  describe('a Location Manager given Receiving and purchase order rights', () => {
    const MONEY = /"(cost|oldCost|amount|total|paidAmount|paid_amount|balance|oldPrices|newPrices|totals|bought|paid|owed|creditBalance)":/;
    const buyer = () => fx.locationManager(admin, srv.url, shop, { receiving: { view: true, create: true } });
    const stored = async (id) => (await srv.db.query(`SELECT cost, selling_price, top_customer_price, jobber_price FROM products WHERE id = $1`, [id])).rows[0];
    const vendor = async () => expectStatus(await admin.post('/vendors', { name: `Mgr Buy Vendor ${seq++}` }), 201).data;

    test('the vendor history for a purchase order names vendors and dates, never a cost', async () => {
      const p = await product([[shop, 1]], { name: `Mgr Hist ${seq++}` });
      const v = await vendor();
      expectStatus(await admin.post('/receivings', { vendorId: v.id, vendorName: v.name, receivedDate: today(), priceRule: 'none', locationId: main.id, items: [{ productId: p.id, quantity: 1, cost: 4.5 }] }), 201);
      const mgr = await buyer();
      try {
        const hist = expectStatus(await mgr.post('/purchase-orders/vendor-prices', { productIds: [p.id] }), 200).data[p.id];
        assert.equal(hist[0].vendorName, v.name);
        assert.ok(hist[0].lastDate);
        assert.equal(hist[0].cost, undefined);
        assert.equal((await admin.post('/purchase-orders/vendor-prices', { productIds: [p.id] })).data[p.id][0].cost, 4.5, 'the admin keeps it');
      } finally {
        await mgr.restore();
      }
    });

    test('vendors come without what was bought, paid or owed, and the statement is refused', async () => {
      const v = await vendor();
      const mgr = await buyer();
      try {
        const list = expectStatus(await mgr.get('/vendors', { search: v.name }), 200).data.vendors;
        assert.equal(list[0].name, v.name);
        assert.doesNotMatch(JSON.stringify(list), MONEY);
        assert.doesNotMatch(JSON.stringify(expectStatus(await mgr.get(`/vendors/${v.id}`), 200).data), MONEY);
        const statement = await mgr.get(`/vendors/${v.id}/statement`);
        assert.equal(statement.status, 403);
        assert.equal(statement.message, 'Only staff who see cost prices can read a vendor statement');
        assert.ok((await admin.get(`/vendors/${v.id}`)).data.totals, 'the admin keeps them');
      } finally {
        await mgr.restore();
      }
    });

    test('a receiving keeps the stored cost and prices, is saved unpaid, and answers without them', async () => {
      const p = await product([[shop, 1]], { name: `Mgr Rcv Cost ${seq++}` });
      const before = await stored(p.id);
      const v = await vendor();
      const mgr = await buyer();
      try {
        const r = expectStatus(await mgr.post('/receivings', {
          vendorId: v.id, vendorName: v.name, receivedDate: today(), priceRule: 'percent', status: 'paid', items: [{ productId: p.id, quantity: 2, cost: 9 }],
        }), 201).data;
        assert.equal(r.items[0].quantity, 2);
        assert.doesNotMatch(JSON.stringify(r), MONEY, 'the answer');
        assert.equal(r.status, undefined, 'no paid status in the answer');
        assert.deepEqual(await stored(p.id), before, 'cost and prices unchanged');
        const row = (await srv.db.query(`SELECT price_rule, items, status, paid_amount FROM receivings WHERE id = $1`, [r.id])).rows[0];
        assert.equal(row.price_rule, 'none');
        assert.equal(row.status, 'unpaid', 'sent as paid, saved unpaid for the office to pay');
        assert.equal(Number(row.paid_amount || 0), 0);
        assert.equal((await srv.db.query(`SELECT count(*)::int n FROM vendor_payments WHERE receiving_id = $1`, [r.id])).rows[0].n, 0, 'no vendor payment');
        assert.equal(row.items[0].cost, Number(before.cost), 'received at the stored cost');
        assert.equal(await at(p.id, shop), 3);
      } finally {
        await mgr.restore();
      }
    });

    test('paying or unpaying a vendor is refused, and a vendor still owed is not deleted, with no amount said', async () => {
      const p = await product([[shop, 1]], { name: `Mgr Pay ${seq++}` });
      const v = await vendor();
      const rcv = expectStatus(await admin.post('/receivings', {
        vendorId: v.id, vendorName: v.name, receivedDate: today(), priceRule: 'none', locationId: shop.id, items: [{ productId: p.id, quantity: 1, cost: 5 }],
      }), 201).data;
      const paid = expectStatus(await admin.post('/receivings', {
        vendorId: v.id, vendorName: v.name, receivedDate: today(), priceRule: 'none', status: 'paid', locationId: shop.id, items: [{ productId: p.id, quantity: 1, cost: 5 }],
      }), 201).data;
      const mgr = await fx.locationManager(admin, srv.url, shop, { receiving: { view: true, create: true, edit: true, delete: true } });
      const NO_VENDOR_MONEY = 'Only staff who see cost prices can pay or unpay a vendor invoice';
      try {
        for (const [what, call] of [
          ['pay', () => mgr.patch(`/receivings/${rcv.id}/status`, { status: 'paid' })],
          ['unpay', () => mgr.patch(`/receivings/${paid.id}/status`, { status: 'unpaid' })],
          ['vendor payment', () => mgr.post(`/vendors/${v.id}/payments`, { amount: 5, method: 'cash' })],
        ]) {
          const r = await call();
          assert.equal(r.status, 403, what);
          assert.equal(r.message, NO_VENDOR_MONEY, what);
        }
        const status = async (id) => (await srv.db.query(`SELECT status FROM receivings WHERE id = $1`, [id])).rows[0].status;
        assert.equal(await status(rcv.id), 'unpaid');
        assert.equal(await status(paid.id), 'paid');
        assert.equal((await srv.db.query(`SELECT count(*)::int n FROM vendor_payments WHERE vendor_id = $1`, [v.id])).rows[0].n, 1, 'only the admin\'s payment');
        const del = await mgr.del(`/vendors/${v.id}`);
        assert.equal(del.status, 409);
        assert.equal(del.message, 'This vendor still has unpaid receivings, a check that has not cleared or credit. Ask office staff, or turn the vendor off instead of deleting.');
        assert.match((await admin.del(`/vendors/${v.id}`)).message, /is still owed 5\.00 on 1 receiving/, 'the admin is told the amount');
      } finally {
        await mgr.restore();
      }
    });

    test('purchase order lines take the stored cost whatever is sent, and the answers carry no cost', async () => {
      const p = await product([[shop, 1]], { name: `Mgr PO Cost ${seq++}` });
      const cost = Number((await stored(p.id)).cost);
      const [v1, v2] = [await vendor(), await vendor()];
      const mgr = await buyer();
      try {
        const one = expectStatus(await mgr.post('/purchase-orders', { vendorId: v1.id, orderDate: today(), items: [{ productId: p.id, quantity: 3, cost: 0 }] }), 201).data;
        assert.doesNotMatch(JSON.stringify(one), MONEY, 'the answer');
        const batch = expectStatus(await mgr.post('/purchase-orders/batch', {
          orderDate: today(), orders: [{ vendorId: v1.id, items: [{ productId: p.id, quantity: 1, cost: 99 }] }, { vendorId: v2.id, items: [{ productId: p.id, quantity: 2 }] }],
        }), 201).data;
        assert.doesNotMatch(JSON.stringify(batch), MONEY, 'the batch answer');
        const ids = [one.id, ...batch.map((x) => x.id)];
        const rows = (await srv.db.query(`SELECT items, total FROM purchase_orders WHERE id = ANY($1::uuid[])`, [ids])).rows;
        for (const row of rows) {
          assert.equal(row.items[0].cost, cost, 'the stored cost');
          assert.equal(Number(row.total), cost * row.items[0].quantity);
        }
      } finally {
        await mgr.restore();
      }
    });
  });

  test('tied staff list and open the receivings into their own location, and the orders delivering there or anywhere', async () => {
    const p = await product([[shop, 1]], { name: `Mgr Own Buying ${seq++}` });
    const v = expectStatus(await admin.post('/vendors', { name: `Mgr Own Vendor ${seq++}` }), 201).data;
    const receive = async (loc) => expectStatus(await admin.post('/receivings', {
      vendorId: v.id, vendorName: v.name, receivedDate: today(), priceRule: 'none', locationId: loc.id, items: [{ productId: p.id, quantity: 1, cost: 5 }],
    }), 201).data;
    const order = async (extra) => expectStatus(await admin.post('/purchase-orders', { vendorId: v.id, orderDate: today(), items: [{ productId: p.id, quantity: 1 }], ...extra }), 201).data;
    const [here, away] = [await receive(shop), await receive(main)];
    const [poHere, poAnywhere, poAway] = [await order({ locationId: shop.id }), await order({}), await order({ locationId: wh1.id })];
    const clerk = await tied(shop, { receiving: { view: true } });
    const rcvIds = expectStatus(await clerk.get('/receivings', { vendorId: v.id, limit: 100 }), 200).data.receivings.map((x) => x.id);
    assert.deepEqual(rcvIds, [here.id]);
    expectStatus(await clerk.get(`/receivings/${here.id}`), 200);
    assert.equal((await clerk.get(`/receivings/${away.id}`)).status, 404, 'a receiving into another location');
    const poIds = expectStatus(await clerk.get('/purchase-orders', { limit: 100 }), 200).data.purchaseOrders.map((x) => x.id);
    assert.ok(poIds.includes(poHere.id) && poIds.includes(poAnywhere.id), 'their own, and one with no deliver-to');
    assert.ok(!poIds.includes(poAway.id), 'not one delivering elsewhere');
    expectStatus(await clerk.get(`/purchase-orders/${poAnywhere.id}`), 200);
    assert.equal((await clerk.get(`/purchase-orders/${poAway.id}`)).status, 404, 'an order delivering elsewhere');
    assert.equal((await admin.get('/receivings', { vendorId: v.id, limit: 100 })).data.receivings.length, 2, 'the admin sees both');
  });

  test("tied staff email, cancel or delete only their own location's orders, and order for nowhere else", async () => {
    const p = await product([[shop, 1]], { name: `Mgr Own Orders ${seq++}` });
    const v = expectStatus(await admin.post('/vendors', { name: `Mgr Orders Vendor ${seq++}` }), 201).data;
    const order = async (extra) => expectStatus(await admin.post('/purchase-orders', { vendorId: v.id, orderDate: today(), items: [{ productId: p.id, quantity: 1 }], ...extra }), 201).data;
    const away = await order({ locationId: wh1.id });
    const here = await order({ locationId: shop.id });
    const clerk = await tied(shop, { receiving: { view: true, create: true, edit: true, delete: true } });
    for (const [what, call] of [
      ['email', () => clerk.post(`/purchase-orders/${away.id}/email`, { to: 'vendor@test.local' })],
      ['cancel', () => clerk.patch(`/purchase-orders/${away.id}/status`, { status: 'cancelled' })],
      ['delete', () => clerk.del(`/purchase-orders/${away.id}`)],
    ]) assert.equal((await call()).status, 404, `${what} a Warehouse order`);
    const row = (await srv.db.query(`SELECT status, emailed_at FROM purchase_orders WHERE id = $1`, [away.id])).rows[0];
    assert.deepEqual([row.status, row.emailed_at], ['open', null], 'the Warehouse order is untouched');
    expectStatus(await clerk.patch(`/purchase-orders/${here.id}/status`, { status: 'cancelled' }), 200, 'their own');

    const OWN = 'You can only order for your own location';
    const one = await clerk.post('/purchase-orders', { vendorId: v.id, orderDate: today(), locationId: wh1.id, items: [{ productId: p.id, quantity: 1 }] });
    assert.equal(one.status, 422);
    assert.equal(one.message, OWN);
    const batch = await clerk.post('/purchase-orders/batch', { orderDate: today(), locationId: wh1.id, orders: [{ vendorId: v.id, items: [{ productId: p.id, quantity: 1 }] }] });
    assert.equal(batch.status, 422);
    assert.equal(batch.message, OWN);
    expectStatus(await clerk.post('/purchase-orders', { vendorId: v.id, orderDate: today(), locationId: shop.id, items: [{ productId: p.id, quantity: 1 }] }), 201, 'for their own');
    expectStatus(await clerk.post('/purchase-orders', { vendorId: v.id, orderDate: today(), items: [{ productId: p.id, quantity: 1 }] }), 201, 'with no deliver-to, as the list shows those');
  });

  test("a tied clerk's order with no deliver-to is stored at their location, out of another shop's reach", async () => {
    const p = await product([[shop, 1]], { name: `Mgr Own Order ${seq++}` });
    const v = expectStatus(await admin.post('/vendors', { name: `Mgr Own Order Vendor ${seq++}` }), 201).data;
    const all = { view: true, create: true, edit: true, delete: true };
    const clerk = await tied(shop, { receiving: all });
    const other = await tied(shop2, { receiving: all });
    // as New Purchase Order sends it for them: no locationId
    const po = expectStatus(await clerk.post('/purchase-orders', { vendorId: v.id, orderDate: today(), items: [{ productId: p.id, quantity: 1 }] }), 201).data;
    const batch = expectStatus(await clerk.post('/purchase-orders/batch', { orderDate: today(), orders: [{ vendorId: v.id, items: [{ productId: p.id, quantity: 1 }] }] }), 201).data;
    const ids = [po.id, ...(batch.orders || batch).map((x) => x.id)];
    for (const id of ids) {
      assert.equal((await srv.db.query(`SELECT location_id FROM purchase_orders WHERE id = $1`, [id])).rows[0].location_id, shop.id, 'stored at Shop');
    }
    const listed = expectStatus(await other.get('/purchase-orders', { limit: 100 }), 200).data.purchaseOrders.map((x) => x.id);
    assert.ok(!listed.includes(po.id), 'not on the other shop\'s list');
    for (const [what, call] of [
      ['open', () => other.get(`/purchase-orders/${po.id}`)],
      ['email', () => other.post(`/purchase-orders/${po.id}/email`, { to: 'vendor@test.local' })],
      ['cancel', () => other.patch(`/purchase-orders/${po.id}/status`, { status: 'cancelled' })],
      ['delete', () => other.del(`/purchase-orders/${po.id}`)],
    ]) assert.equal((await call()).status, 404, `${what} from the other shop`);
    const received = await other.post('/receivings', {
      vendorId: v.id, vendorName: v.name, receivedDate: today(), priceRule: 'none', purchaseOrderId: po.id, items: [{ productId: p.id, quantity: 1, cost: 5 }],
    });
    assert.equal(received.status, 422, 'received at the other shop');
    assert.equal(received.body.errors?.purchaseOrderId, 'Purchase order not found');
    assert.equal((await srv.db.query(`SELECT status FROM purchase_orders WHERE id = $1`, [po.id])).rows[0].status, 'open');
    const office = expectStatus(await admin.post('/purchase-orders', { vendorId: v.id, orderDate: today(), items: [{ productId: p.id, quantity: 1 }] }), 201).data;
    assert.equal((await srv.db.query(`SELECT location_id FROM purchase_orders WHERE id = $1`, [office.id])).rows[0].location_id, null, 'the office may still order for anywhere');

    // where each delivers is said after ordering: on the order and on the list
    assert.equal(expectStatus(await clerk.get(`/purchase-orders/${po.id}`), 200).data.locationName, 'Mgr Shop');
    assert.equal(expectStatus(await admin.get(`/purchase-orders/${office.id}`), 200).data.locationName, null);
    const rows = expectStatus(await admin.get('/purchase-orders', { vendorId: v.id, limit: 100 }), 200).data.purchaseOrders;
    assert.equal(rows.find((x) => x.id === po.id).locationName, 'Mgr Shop');
    assert.equal(rows.find((x) => x.id === office.id).locationName, null);
  });

  test('the invoice list says where each was sold, the default location for one saved before locations', async () => {
    const p = await product([[shop, 5]], { name: `Mgr Inv Where ${seq++}` });
    const here = expectStatus(await admin.post('/invoices', { ...sale(p, 1), locationId: shop.id }), 201).data;
    const old = expectStatus(await admin.post('/invoices', { ...sale(p, 1), locationId: shop.id }), 201).data;
    await srv.db.query(`UPDATE invoices SET location_id = NULL WHERE id = $1`, [old.id]);
    const rows = expectStatus(await admin.get('/invoices', { limit: 100 }), 200).data.invoices;
    assert.equal(rows.find((x) => x.id === here.id).locationId, shop.id);
    assert.equal(rows.find((x) => x.id === old.id).locationId, main.id, 'as GET /:id says');
    assert.equal(expectStatus(await admin.get(`/invoices/${old.id}`), 200).data.locationId, main.id);
  });

  test("a shared order received at another location doesn't name that receiving to tied staff", async () => {
    const p = await product([[shop, 1]], { name: `Mgr Shared PO ${seq++}` });
    const v = expectStatus(await admin.post('/vendors', { name: `Mgr Shared Vendor ${seq++}` }), 201).data;
    const po = expectStatus(await admin.post('/purchase-orders', { vendorId: v.id, orderDate: today(), items: [{ productId: p.id, quantity: 1 }] }), 201).data;
    const rcv = expectStatus(await admin.post('/receivings', {
      vendorId: v.id, vendorName: v.name, receivedDate: today(), priceRule: 'none', locationId: wh1.id, purchaseOrderId: po.id, items: [{ productId: p.id, quantity: 1, cost: 5 }],
    }), 201).data;
    const clerk = await tied(shop, { receiving: { view: true } });
    const seen = expectStatus(await clerk.get(`/purchase-orders/${po.id}`), 200).data;
    assert.deepEqual([seen.status, seen.receivingId, seen.receivingNumber, seen.receivedElsewhere], ['received', null, null, true]);
    assert.equal(expectStatus(await clerk.get('/purchase-orders', { vendorId: v.id }), 200).data.purchaseOrders[0].receivingId, null, 'nor on the list');
    const office = expectStatus(await admin.get(`/purchase-orders/${po.id}`), 200).data;
    assert.deepEqual([office.receivingId, office.receivingNumber, office.receivedElsewhere], [rcv.id, rcv.receivingNumber, false]);
    const there = await tied(wh1, { receiving: { view: true } });
    assert.equal(expectStatus(await there.get(`/purchase-orders/${po.id}`), 200).data.receivingNumber, rcv.receivingNumber, 'the location that received it sees it');
  });

  test('the Location Manager role is not deleted', async () => {
    const id = (await srv.db.query(`SELECT value FROM settings WHERE key = 'location_manager_role'`)).rows[0].value;
    const roleId = typeof id === 'string' ? id.replace(/"/g, '') : id;
    const r = await admin.del(`/roles/${roleId}`);
    assert.equal(r.status, 422);
    assert.equal(r.message, 'This is the Location Manager role: rename it or turn it off instead of deleting it');
    assert.ok((await srv.db.query(`SELECT 1 FROM roles WHERE id = $1`, [roleId])).rowCount, 'still there');
    const listed = expectStatus(await admin.get('/roles', { limit: 100 }), 200).data.roles;
    assert.equal(listed.find((x) => x.id === roleId).locationManager, true, 'the list says which, for the Roles page');
  });

  test("a tied user's save of their location leaves its status, type, selling and manager as stored", async () => {
    const spot = await location({ name: `Mgr Save Spot ${seq++}`, type: 'shop' });
    const s = await tied(spot, { locations: { view: true, edit: true } });
    const cols = async () => (await srv.db.query(`SELECT status, type, can_sell, manager_user_id FROM locations WHERE id = $1`, [spot.id])).rows[0];
    const before = await cols();
    const mine = (await s.get(`/locations/${spot.id}`)).data;
    expectStatus(await s.put(`/locations/${spot.id}`, { ...mine, name: `${mine.name} Renamed`, city: 'Elsewhere' }), 200);
    const row = (await srv.db.query(`SELECT name, city FROM locations WHERE id = $1`, [spot.id])).rows[0];
    assert.deepEqual([row.name, row.city], [`${mine.name} Renamed`, 'Elsewhere'], 'the details are saved');
    assert.deepEqual(await cols(), before, 'the rest as stored');
  });

  test('a return at a turned-off location: restocking nothing is fine, restocking is refused with why', async () => {
    const spot = await location({ name: `Mgr Ret Spot ${seq++}`, type: 'shop' });
    const p = await product([[spot, 5]], { name: `Mgr Ret Off ${seq++}` });
    const inv = expectStatus(await admin.post('/invoices', { ...sale(p, 2), locationId: spot.id }), 201).data;
    const cashier = await tied(spot, { returns: { view: true, create: true }, invoices: { view: true } });
    expectStatus(await admin.patch(`/locations/${spot.id}/status`, { status: false }), 200);
    try {
      const back = (restock) => cashier.post('/returns', { invoiceId: inv.id, settlement: 'credit', reason: 'Damaged', items: [{ productId: p.id, quantity: 1, restock }] });
      const refused = await back(true);
      assert.equal(refused.status, 422);
      assert.equal(refused.body.errors?.locationId, 'Your location is turned off: ask office staff');
      assert.equal(await at(p.id, spot), 3, 'no stock moved');
      const kept = expectStatus(await back(false), 201, 'nothing restocked').data;
      assert.equal(kept.locationId, spot.id);
      assert.equal(await at(p.id, spot), 3);
    } finally {
      expectStatus(await admin.patch(`/locations/${spot.id}/status`, { status: true }), 200);
    }
  });

  test('the users list says which rows a tied editor may change, a turned-off role included', async () => {
    const spot = await location({ name: `Mgr Users Spot ${seq++}`, type: 'shop' });
    const clerk = await tied(spot, { users: { view: true, create: true, edit: true, delete: true }, products: { view: true } });
    const plain = await tied(spot, { products: { view: true } });
    const strong = await tied(spot, { products: { view: true }, settings: { view: true } });
    await srv.db.query(`UPDATE roles SET status = false WHERE id = (SELECT role_id FROM users WHERE username = $1)`, [plain.username]);
    const mgr = await fx.locationManager(admin, srv.url, spot);
    try {
      const rows = expectStatus(await clerk.get('/users', { limit: 100 }), 200).data.users;
      const may = (u) => rows.find((x) => x.username === u.username)?.mayChange;
      assert.equal(may(plain), true, 'a role they may give, though turned off');
      assert.equal(may(strong), false, 'stronger staff');
      assert.equal(may(mgr), false, 'the Location Manager');
      assert.equal(may(clerk), false, 'themselves: staff change no login of their own');
      assert.ok(expectStatus(await admin.get('/users', { limit: 100 }), 200).data.users.every((x) => x.mayChange === true), 'the admin may change anyone');
    } finally {
      await mgr.restore();
    }
  });

  test('a tied save without status, type or selling keeps them, even after an admin turned the location off', async () => {
    const spot = await location({ name: `Mgr Stale Spot ${seq++}`, type: 'shop' });
    const s = await tied(spot, { locations: { view: true, edit: true } });
    const form = (await s.get(`/locations/${spot.id}`)).data;
    expectStatus(await admin.patch(`/locations/${spot.id}/status`, { status: false }), 200);
    try {
      const { type, status, canSell, managerUserId, ...details } = form;
      expectStatus(await s.put(`/locations/${spot.id}`, { ...details, phone: '555-0199' }), 200, 'the form opened before');
      const row = (await srv.db.query(`SELECT phone, status, type, can_sell FROM locations WHERE id = $1`, [spot.id])).rows[0];
      assert.deepEqual(row, { phone: '555-0199', status: false, type: 'shop', can_sell: true });
      assert.equal((await s.put(`/locations/${spot.id}`, { ...details, status: true })).status, 403, 'sending a different status');
      assert.equal((await s.put(`/locations/${spot.id}`, { ...details, type: 'warehouse' })).status, 403, 'or type');
    } finally {
      expectStatus(await admin.patch(`/locations/${spot.id}/status`, { status: true }), 200);
    }
  });

  test('a receiving at a turned-off location tells tied staff to ask office staff', async () => {
    const spot = await location({ name: `Mgr Rcv Off ${seq++}`, type: 'shop' });
    const p = await product([[spot, 1]], { name: `Mgr Rcv Off Widget ${seq++}` });
    const v = expectStatus(await admin.post('/vendors', { name: `Mgr Rcv Off Vendor ${seq++}` }), 201).data;
    const clerk = await tied(spot, { receiving: { view: true, create: true }, products: { view: true } });
    expectStatus(await admin.patch(`/locations/${spot.id}/status`, { status: false }), 200);
    try {
      const body = { vendorId: v.id, vendorName: v.name, receivedDate: today(), priceRule: 'none', items: [{ productId: p.id, quantity: 2, cost: 5 }] };
      const refused = await clerk.post('/receivings', body);
      assert.equal(refused.status, 422);
      assert.equal(refused.body.errors?.locationId, 'Your location is turned off: ask office staff');
      assert.equal(await at(p.id, spot), 1, 'no stock moved');
      const office = await admin.post('/receivings', { ...body, locationId: spot.id });
      assert.equal(office.body.errors?.locationId, 'Choose a location that is turned on', 'office staff may choose another');
    } finally {
      expectStatus(await admin.patch(`/locations/${spot.id}/status`, { status: true }), 200);
    }
  });

  test('a new user at a turned-off location tells tied staff to ask office staff', async () => {
    const spot = await location({ name: `Mgr New User Off ${seq++}`, type: 'shop' });
    const clerk = await tied(spot, { users: { view: true, create: true }, products: { view: true } });
    const roleId = (await srv.db.query(`SELECT role_id FROM users WHERE username = $1`, [clerk.username])).rows[0].role_id;
    const body = () => ({ firstName: 'Late', username: `mgrlate${seq++}`, password: 'Late-Hire-12345', roleId, status: true, locationId: spot.id });
    expectStatus(await admin.patch(`/locations/${spot.id}/status`, { status: false }), 200);
    try {
      const refused = await clerk.post('/users', body());
      assert.equal(refused.status, 422);
      assert.equal(refused.body.errors?.locationId, 'Your location is turned off: ask office staff');
      const office = await admin.post('/users', body());
      assert.equal(office.body.errors?.locationId, 'Choose a location that is turned on', 'office staff may choose another');
    } finally {
      expectStatus(await admin.patch(`/locations/${spot.id}/status`, { status: true }), 200);
    }
  });

  test("tied staff pay only their own location's receivings, and the vendor statement lists only those", async () => {
    const p = await product([[shop, 1]], { name: `Mgr Own Pay ${seq++}` });
    const v = expectStatus(await admin.post('/vendors', { name: `Mgr Pay Vendor ${seq++}` }), 201).data;
    const receive = async (loc) => expectStatus(await admin.post('/receivings', {
      vendorId: v.id, vendorName: v.name, receivedDate: today(), priceRule: 'none', locationId: loc.id, items: [{ productId: p.id, quantity: 1, cost: 5 }],
    }), 201).data;
    const away = await receive(wh1);
    const here = await receive(shop);
    const clerk = await tied(shop, { receiving: { view: true, edit: true } });
    assert.equal((await clerk.patch(`/receivings/${away.id}/status`, { status: 'paid' })).status, 404, 'a Warehouse receiving');
    assert.equal((await srv.db.query(`SELECT status FROM receivings WHERE id = $1`, [away.id])).rows[0].status, 'unpaid');
    expectStatus(await clerk.patch(`/receivings/${here.id}/status`, { status: 'paid' }), 200, 'their own');
    const statement = expectStatus(await clerk.get(`/vendors/${v.id}/statement`), 200).data;
    assert.deepEqual(statement.receivings.map((x) => x.id), [here.id]);
    assert.equal((await admin.get(`/vendors/${v.id}/statement`)).data.receivings.length, 2, 'the admin sees both');
  });

  test("a vendor payment from a location pays that location's receiving only, and its figures are that location's", async () => {
    const p = await product([[shop, 1]], { name: `Mgr Vendor Pay ${seq++}` });
    const v = expectStatus(await admin.post('/vendors', { name: `Mgr Vendor Pay ${seq++}` }), 201).data;
    const receive = async (loc) => expectStatus(await admin.post('/receivings', {
      vendorId: v.id, vendorName: v.name, receivedDate: today(), priceRule: 'none', locationId: loc.id, items: [{ productId: p.id, quantity: 1, cost: 5 }],
    }), 201).data;
    const away = await receive(wh1);
    const [here, next] = [await receive(shop), await receive(shop)];
    const clerk = await tied(shop, { receiving: { view: true, edit: true } });
    const pay = (body) => clerk.post(`/vendors/${v.id}/payments`, { paymentMethod: 'cash', ...body });
    assert.equal((await pay({ amount: 5, receivingId: away.id })).status, 404, 'a Warehouse receiving');
    const onAccount = await pay({ amount: 5 });
    assert.equal(onAccount.status, 403);
    assert.equal(onAccount.message, 'Only office staff can pay a vendor on account');
    assert.equal((await pay({ amount: 6, receivingId: here.id })).status, 422, 'more than the receiving is owed');
    expectStatus(await pay({ amount: 3, receivingId: here.id }), 200, 'their own');
    const paid = async (r) => Number((await srv.db.query(`SELECT coalesce(paid_amount, 0) n FROM receivings WHERE id = $1`, [r.id])).rows[0].n);
    assert.deepEqual([await paid(away), await paid(here), await paid(next)], [0, 3, 0], 'the Warehouse receiving stays unpaid, nothing spills over');
    assert.equal(Number((await srv.db.query(`SELECT credit_balance FROM vendors WHERE id = $1`, [v.id])).rows[0].credit_balance), 0, 'no credit');
    expectStatus(await admin.post(`/vendors/${v.id}/payments`, { paymentMethod: 'cash', amount: 1, receivingId: away.id }), 200);

    const shopTotals = { bought: 10, paid: 3, owed: 7, creditBalance: 0 };
    assert.deepEqual(expectStatus(await clerk.get(`/vendors/${v.id}`), 200).data.totals, shopTotals);
    assert.deepEqual(expectStatus(await clerk.get('/vendors', { search: v.name }), 200).data.vendors[0].totals, shopTotals);
    const statement = expectStatus(await clerk.get(`/vendors/${v.id}/statement`), 200).data;
    assert.deepEqual(statement.vendor.totals, shopTotals);
    assert.deepEqual(statement.payments.map((x) => Number(x.amount)), [3], 'the Shop payment only');
    assert.equal(statement.receivings.reduce((s, x) => s + Number(x.total), 0), shopTotals.bought, 'the statement adds up');
    const office = expectStatus(await admin.get(`/vendors/${v.id}/statement`), 200).data;
    assert.deepEqual([office.vendor.totals.bought, office.vendor.totals.paid, office.payments.length], [15, 4, 2], 'the admin sees every location');
  });

  test("vendor credit spent on a tied user's receiving pays that receiving only", async () => {
    const p = await product([[shop, 1]], { name: `Mgr Vendor Credit ${seq++}` });
    const v = expectStatus(await admin.post('/vendors', { name: `Mgr Vendor Credit ${seq++}` }), 201).data;
    const away = expectStatus(await admin.post('/receivings', {
      vendorId: v.id, vendorName: v.name, receivedDate: today(), priceRule: 'none', locationId: wh1.id, items: [{ productId: p.id, quantity: 1, cost: 5 }],
    }), 201).data;
    await srv.db.query(`UPDATE vendors SET credit_balance = 20 WHERE id = $1`, [v.id]);
    const clerk = await tied(shop, { receiving: { view: true, create: true } });
    const here = expectStatus(await clerk.post('/receivings', {
      vendorId: v.id, vendorName: v.name, receivedDate: today(), priceRule: 'none', locationId: shop.id, items: [{ productId: p.id, quantity: 1, cost: 5 }],
    }), 201).data;
    const status = async (r) => (await srv.db.query(`SELECT status FROM receivings WHERE id = $1`, [r.id])).rows[0].status;
    assert.deepEqual([await status(here), await status(away)], ['paid', 'unpaid'], 'the credit pays their receiving, not the Warehouse one');
    assert.equal(Number((await srv.db.query(`SELECT credit_balance FROM vendors WHERE id = $1`, [v.id])).rows[0].credit_balance), 15);
  });

  // One office payment that pays receivings at two locations and leaves credit.
  test("an office payment across locations: a tied clerk's statement lists only their receivings' parts, and their unpay returns credit", async () => {
    const p = await product([[shop, 1]], { name: `Mgr Alloc ${seq++}` });
    const v = expectStatus(await admin.post('/vendors', { name: `Mgr Alloc Vendor ${seq++}` }), 201).data;
    const body = (loc) => ({
      vendorId: v.id, vendorName: v.name, receivedDate: today(), priceRule: 'none', locationId: loc.id, items: [{ productId: p.id, quantity: 1, cost: 5 }],
    });
    const away = expectStatus(await admin.post('/receivings', body(wh1)), 201).data;
    const [first, second] = [expectStatus(await admin.post('/receivings', body(shop)), 201).data, expectStatus(await admin.post('/receivings', body(shop)), 201).data];
    const paid = expectStatus(await admin.patch(`/receivings/${first.id}/status`, { status: 'paid', amount: 100, paymentMethod: 'cash' }), 200).data;
    assert.equal(paid.creditBalance, 85, 'all three paid, 85 kept as credit');
    const credit = async () => Number((await srv.db.query(`SELECT credit_balance FROM vendors WHERE id = $1`, [v.id])).rows[0].credit_balance);
    const status = async (r) => (await srv.db.query(`SELECT status FROM receivings WHERE id = $1`, [r.id])).rows[0].status;
    assert.deepEqual([await status(away), await status(first), await status(second)], ['paid', 'paid', 'paid']);

    const clerk = await tied(shop, { receiving: { view: true, create: true, edit: true, delete: true } });
    const listed = async () => {
      const s = expectStatus(await clerk.get(`/vendors/${v.id}/statement`), 200).data;
      const sum = s.payments.reduce((t, x) => t + Number(x.amount), 0);
      assert.equal(Math.round(sum * 100) / 100, s.vendor.totals.paid, 'the payments listed add up to what is paid');
      assert.equal(s.vendor.totals.creditBalance, 0, 'no credit');
      return s.payments.map((x) => Number(x.amount)).sort();
    };
    assert.deepEqual(await listed(), [5, 5], 'the two Shop parts of the 100, never the 100');

    const gone = await clerk.del(`/vendors/${v.id}`);
    assert.equal(gone.status, 409);
    assert.equal(gone.message, 'This vendor still has unpaid receivings, a check that has not cleared or credit. Ask office staff, or turn the vendor off instead of deleting.');

    const third = expectStatus(await clerk.post('/receivings', body(shop)), 201).data;
    assert.equal(await status(third), 'paid', 'paid from credit');
    assert.equal(await credit(), 80);
    const undone = expectStatus(await clerk.patch(`/receivings/${third.id}/status`, { status: 'unpaid' }), 200).data;
    assert.deepEqual([undone.toCredit, undone.reversed], [5, 0]);
    assert.equal(await credit(), 85, 'the credit it spent is back');
    assert.equal(await status(third), 'unpaid');
    assert.equal((await srv.db.query(`SELECT count(*)::int n FROM vendor_payments WHERE receiving_id = $1 AND amount < 0`, [third.id])).rows[0].n, 0, 'no payment reversed');

    const part = expectStatus(await clerk.patch(`/receivings/${third.id}/status`, { status: 'paid', amount: 2, paymentMethod: 'cash' }), 200).data;
    assert.equal(part.creditBalance, 0, 'the office credit is not in their answer');
    const more = expectStatus(await clerk.post(`/vendors/${v.id}/payments`, { amount: 1, paymentMethod: 'cash', receivingId: third.id }), 200).data;
    assert.equal(more.creditBalance, 0);
    assert.equal(await credit(), 85);
    assert.deepEqual(await listed(), [1, 2, 5, 5]);

    // credit spent today on a receiving reads as spent today, not on the day of the payment it came from
    await srv.db.query(`UPDATE vendor_payments SET payment_date = '2026-01-15' WHERE vendor_id = $1 AND amount = 100`, [v.id]);
    const fourth = expectStatus(await clerk.post('/receivings', body(shop)), 201).data;
    assert.equal(await credit(), 80);
    const spentOn = (await srv.db.query(`SELECT created_at::date AS d FROM vendor_payment_allocations WHERE receiving_id = $1 AND from_credit`, [fourth.id])).rows[0].d;
    const rows = expectStatus(await clerk.get(`/vendors/${v.id}/statement`), 200).data.payments;
    const row = rows.find((x) => x.from_credit);
    assert.equal(row.payment_date, spentOn);
    assert.notEqual(row.payment_date, '2026-01-15');
    assert.equal(rows[0].id, row.id, 'the newest first');
    assert.deepEqual(await listed(), [1, 2, 5, 5, 5]);
  });

  test("the dashboard counts the staff at a tied user's own location", async () => {
    const s = await tied(shop2, { dashboard: { view: true }, users: { view: true } });
    const there = (await srv.db.query(`SELECT count(*)::int n FROM users WHERE user_type = 2 AND location_id = $1`, [shop2.id])).rows[0].n;
    const all = (await srv.db.query(`SELECT count(*)::int n FROM users WHERE user_type = 2`)).rows[0].n;
    assert.ok(all > there);
    assert.equal(expectStatus(await s.get('/dashboard'), 200).data.users, there);
    assert.equal((await admin.get('/dashboard')).data.users, all);
  });

  test("a new matrix variant's opening stock is refused when their own location is turned off", async () => {
    const spot = await location({ name: 'Mgr Off Spot', type: 'shop' });
    const maker = await tied(spot, { products: { view: true, create: true }, invoices: { create: true } });
    expectStatus(await admin.patch(`/locations/${spot.id}/status`, { status: false }), 200);
    try {
      const r = await maker.post('/matrices', {
        name: `Mgr Off Matrix ${seq++}`, category_id: cat.id, attr1_name: 'Size', attr1_values: ['S'],
        cost: 1, selling_price: 2, top_customer_price: 2, jobber_price: 2,
        variants: [{ option1: 'S', quantity: 3, cost: 1, selling_price: 2, top_customer_price: 2, jobber_price: 2 }],
      });
      assert.equal(r.status, 422);
      assert.ok(r.body.errors?.variants, 'shown on the variants');
    } finally {
      expectStatus(await admin.patch(`/locations/${spot.id}/status`, { status: true }), 200);
    }
  });
});

describe('vendor payment allocations', () => {
  const vendorWith = async (n, name) => {
    const p = await product([[main, 1]], { name: `Alloc ${name} ${seq++}` });
    const v = expectStatus(await admin.post('/vendors', { name: `Alloc ${name} ${seq++}` }), 201).data;
    const receive = async (extra = {}) => expectStatus(await admin.post('/receivings', {
      vendorId: v.id, vendorName: v.name, receivedDate: today(), priceRule: 'none', locationId: main.id, items: [{ productId: p.id, quantity: 1, cost: n }], ...extra,
    }), 201).data;
    return { v, receive };
  };
  const credit = async (v) => Number((await srv.db.query(`SELECT credit_balance FROM vendors WHERE id = $1`, [v.id])).rows[0].credit_balance);
  const reversals = async (r) => (await srv.db.query(`SELECT amount FROM vendor_payments WHERE receiving_id = $1 AND amount < 0`, [r.id])).rows.map((x) => Number(x.amount));

  test("the admin's Mark Unpaid gives back to credit what came from credit or ran on, and reverses only cash", async () => {
    const { v, receive } = await vendorWith(5, 'Unpay');
    const [a, b] = [await receive(), await receive()];
    expectStatus(await admin.patch(`/receivings/${a.id}/status`, { status: 'paid', amount: 100, paymentMethod: 'cash' }), 200);
    assert.equal(await credit(v), 90);
    const ranOn = expectStatus(await admin.patch(`/receivings/${b.id}/status`, { status: 'unpaid' }), 200).data;
    assert.deepEqual([ranOn.toCredit, ranOn.reversed], [5, 0], 'the 100 was taken against the other receiving');
    assert.equal(await credit(v), 95);
    assert.deepEqual(await reversals(b), []);
    const c = await receive();
    assert.equal(await credit(v), 85, 'credit pays the new receiving, and b again');
    const fromCredit = expectStatus(await admin.patch(`/receivings/${c.id}/status`, { status: 'unpaid' }), 200).data;
    assert.deepEqual([fromCredit.toCredit, fromCredit.reversed], [5, 0]);
    assert.equal(await credit(v), 90, 'the credit it spent is back, not lost');
    const cash = expectStatus(await admin.patch(`/receivings/${a.id}/status`, { status: 'unpaid' }), 200).data;
    assert.deepEqual([cash.toCredit, cash.reversed], [0, 5], 'taken against it: reversed as a payment');
    assert.deepEqual(await reversals(a), [-5]);
    assert.equal(await credit(v), 90);
  });

  test('the migration fills allocations for payments from before them, once', async () => {
    const { v, receive } = await vendorWith(10, 'Backfill');
    const [a, b] = [await receive(), await receive()];
    expectStatus(await admin.patch(`/receivings/${a.id}/status`, { status: 'paid', amount: 25, paymentMethod: 'cash' }), 200);
    const c = await receive({ status: 'paid' });
    expectStatus(await admin.post(`/vendors/${v.id}/payments`, { amount: 3, paymentMethod: 'cash' }), 200);
    assert.equal(await credit(v), 8);
    const rows = async () => (await srv.db.query(
      `SELECT a.receiving_id, a.amount, a.spent, a.to_credit FROM vendor_payment_allocations a JOIN vendor_payments p ON p.id = a.payment_id
        WHERE p.vendor_id = $1 AND NOT a.from_credit ORDER BY p.created_at, a.to_credit, a.receiving_id`,
      [v.id],
    )).rows.map((x) => [x.receiving_id, Number(x.amount), Number(x.spent), x.to_credit]);
    // as a database looked before the table: the payments with no allocation
    await srv.db.query(`DELETE FROM vendor_payment_allocations WHERE payment_id IN (SELECT id FROM vendor_payments WHERE vendor_id = $1)`, [v.id]);
    srv.migrate();
    const once = await rows();
    assert.deepEqual(once, [
      [a.id, 10, 0, false], [null, 15, 10, true], // the 25 on a: a's 10, the rest to credit, 10 of it since spent (on b)
      [c.id, 10, 0, false], // saved as paid
      [null, 3, 0, true], // on account: still credit
    ]);
    assert.equal(once.filter((x) => x[3]).reduce((t, x) => t + x[1] - x[2], 0), await credit(v), 'unspent credit rows match the credit held');
    srv.migrate();
    assert.deepEqual(await rows(), once, 'a second run changes nothing');
    assert.ok(b.id);
  });

  test("a payment for another vendor's receiving is refused and records nothing", async () => {
    const one = await vendorWith(5, 'Mine');
    const other = await vendorWith(5, 'Theirs');
    const theirs = await other.receive();
    const r = await admin.post(`/vendors/${one.v.id}/payments`, { amount: 5, paymentMethod: 'cash', receivingId: theirs.id });
    assert.equal(r.status, 422);
    assert.equal(r.message, "That receiving isn't one of this vendor's receivings");
    assert.equal((await srv.db.query(`SELECT count(*)::int n FROM vendor_payments WHERE vendor_id = $1`, [one.v.id])).rows[0].n, 0);
    assert.equal((await srv.db.query(`SELECT status FROM receivings WHERE id = $1`, [theirs.id])).rows[0].status, 'unpaid');
  });

  test('two payments at once on a receiving with no saved vendor both count', async () => {
    const p = await product([[main, 1]], { name: `Alloc Walk ${seq++}` });
    const walkIn = async () => expectStatus(await admin.post('/receivings', {
      vendorId: null, vendorName: `Alloc Walk Vendor ${seq++}`, receivedDate: today(), priceRule: 'none', locationId: main.id,
      items: [{ productId: p.id, quantity: 1, cost: 100 }],
    }), 201).data;
    const pay = (r) => admin.patch(`/receivings/${r.id}/status`, { status: 'paid', amount: 50, paymentMethod: 'cash' });
    for (let i = 0; i < 5; i++) {
      const r = await walkIn();
      const results = await Promise.all([pay(r), pay(r)]);
      assert.deepEqual(results.map((x) => x.status), [200, 200]);
      const row = (await srv.db.query(`SELECT status, paid_amount FROM receivings WHERE id = $1`, [r.id])).rows[0];
      assert.deepEqual([row.status, Number(row.paid_amount)], ['paid', 100], `round ${i}: both payments count`);
      const sum = (await srv.db.query(`SELECT coalesce(sum(amount), 0) AS s FROM vendor_payment_allocations WHERE receiving_id = $1`, [r.id])).rows[0].s;
      assert.equal(Number(sum), 100);
      const third = await pay(r);
      assert.equal(third.status, 422, 'a third is refused: it is paid');
    }
  });
});
