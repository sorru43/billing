// Module 8, phase A: warehouses and shops, stock per location. The one-time move of all stock to "Main
// Location", the locations API, invoices / returns / receivings / product counts at a location, every
// change written to stock_movements, Settings → Inventory defaults, and the product total kept equal to
// the sum of its locations (also under parallel sales).
// Own database billing_autotest_locations, port 3756.
import { test, before, after, describe } from 'node:test';
import assert from 'node:assert/strict';
import { startServer, Api, ADMIN, expectStatus, today } from '../lib/harness.js';
import * as fx from '../lib/fixtures.js';
import { pdfPages } from '../lib/pdf.js';

let srv;
let admin;
let main; // the default location
let cat;

before(async () => {
  srv = await startServer({ name: 'billing_autotest_locations', port: 3756 });
  admin = await new Api(srv.url).login(ADMIN.email, ADMIN.password);
  cat = await fx.category(admin);
  main = (await admin.get('/locations/options')).data.find((l) => l.isDefault);
});
after(async () => {
  await srv?.stop();
});

let seq = 0;
const code = (p = 'L') => `${p}${Date.now().toString(36).slice(-4)}${seq++}`.toUpperCase();
const location = async (extra = {}) =>
  expectStatus(await admin.post('/locations', { code: code(), name: `Loc ${seq}`, type: 'warehouse', canSell: true, ...extra }), 201, 'location').data;
const product = async (quantity) => {
  const name = `Loc product ${seq++}`;
  return { ...(await fx.product(admin, { name, quantity, price: 10, cost: 5, categoryId: cat.id })), name };
};
const stock = async (productId) => {
  const { rows } = await srv.db.query(`SELECT location_id, quantity FROM product_stock WHERE product_id = $1`, [productId]);
  return Object.fromEntries(rows.map((r) => [r.location_id, r.quantity]));
};
const total = async (productId) => (await srv.db.query(`SELECT quantity FROM products WHERE id = $1`, [productId])).rows[0].quantity;
const movements = async (productId) =>
  (await srv.db.query(`SELECT * FROM stock_movements WHERE product_id = $1 ORDER BY created_at, delta`, [productId])).rows;
const mismatches = async () =>
  (await srv.db.query(
    `SELECT p.id FROM products p LEFT JOIN product_stock s ON s.product_id = p.id
      GROUP BY p.id HAVING p.quantity <> coalesce(sum(s.quantity), 0)`,
  )).rows;
const sale = (p, quantity, extra = {}) => ({
  invoiceDate: today(), customerName: 'Walk-in Loc', customerId: null, priceLevel: 'selling',
  items: [{ productId: p.id, quantity, rate: 10 }], payment: { isNotPaid: true }, ...extra,
});

describe('moving existing stock to Main Location (migration)', () => {
  test('every product total lands at one default location, with an opening movement; documents point at it; re-run changes nothing', async () => {
    const a = await product(7);
    const b = await product(0);
    const inv = expectStatus(await admin.post('/invoices', sale(a, 2)), 201, 'invoice').data;
    // Back to how a database looked before Module 8, with stock that went negative by out-of-stock selling.
    await srv.db.query(`DELETE FROM stock_movements; DELETE FROM product_stock`);
    await srv.db.query(`UPDATE invoices SET location_id = NULL; UPDATE receivings SET location_id = NULL; UPDATE returns SET location_id = NULL;
                        UPDATE purchase_orders SET location_id = NULL; UPDATE customer_sales_records SET location_id = NULL`);
    await srv.db.query(`DELETE FROM locations`);
    await srv.db.query(`DELETE FROM settings WHERE key = 'locations_seeded'`);
    await srv.db.query(`UPDATE products SET quantity = -2 WHERE id = $1`, [b.id]);
    srv.migrate();
    srv.migrate();

    const locs = (await srv.db.query(`SELECT * FROM locations`)).rows;
    assert.equal(locs.length, 1);
    assert.equal(locs[0].code, 'MAIN');
    assert.equal(locs[0].is_default, true);
    main = { id: locs[0].id, name: locs[0].name };
    assert.deepEqual(await stock(a.id), { [main.id]: 5 });
    assert.deepEqual(await stock(b.id), { [main.id]: -2 });
    const [opening] = await movements(a.id);
    assert.equal(opening.reason, 'opening');
    assert.equal(opening.delta, 5);
    assert.equal((await movements(b.id)).length, 1);
    assert.equal((await srv.db.query(`SELECT location_id FROM invoices WHERE id = $1`, [inv.id])).rows[0].location_id, main.id);
    assert.deepEqual(await mismatches(), []);
  });

  test('roles that could see products get Warehouses & shops the same way, once', async () => {
    const role = expectStatus(await admin.post('/roles', { roleName: `Stock role ${seq++}`, status: true }), 201).data;
    const perms = { products: { view: true, create: false, edit: true, delete: false } };
    expectStatus(await admin.put(`/roles/${role.id}/permissions`, { permissions: perms }), 200);
    await srv.db.query(`DELETE FROM settings WHERE key = 'perm_locations_2026_12_03'`);
    srv.migrate();
    const row = (await srv.db.query(`SELECT * FROM role_permissions WHERE role_id = $1 AND module_slug = 'locations'`, [role.id])).rows[0];
    assert.ok(row);
    assert.deepEqual([row.can_view, row.can_create, row.can_edit, row.can_delete], [true, false, true, false]);
  });
});

describe('locations', () => {
  test('create, codes unique without case, a shop always sells, a warehouse only when ticked', async () => {
    const wh = expectStatus(await admin.post('/locations', { code: code('wh'), name: 'North Warehouse', type: 'warehouse' }), 201).data;
    assert.equal(wh.canSell, false);
    assert.equal(wh.isDefault, false);
    assert.equal(wh.code, wh.code.toUpperCase());
    const shop = expectStatus(await admin.post('/locations', { code: code('sh'), name: 'Corner Shop', type: 'shop', canSell: false }), 201).data;
    assert.equal(shop.canSell, true);
    const dup = await admin.post('/locations', { code: wh.code.toLowerCase(), name: 'Other', type: 'shop' });
    assert.equal(dup.status, 422);
    assert.ok(dup.body.errors.code);
    assert.equal((await admin.post('/locations', { code: 'bad code!', name: 'X', type: 'shop' })).status, 422);
    assert.equal((await admin.post('/locations', { code: code(), name: 'X', type: 'garage' })).status, 422);
  });

  test('the default location cannot be turned off, stop selling or be deleted; another can be made default', async () => {
    assert.equal((await admin.patch(`/locations/${main.id}/status`, { status: false })).status, 422);
    assert.equal((await admin.del(`/locations/${main.id}`)).status, 422);
    const full = expectStatus(await admin.get(`/locations/${main.id}`), 200).data;
    assert.equal((await admin.put(`/locations/${main.id}`, { ...full, status: false })).status, 422);
    assert.equal((await admin.put(`/locations/${main.id}`, { ...full, type: 'warehouse', canSell: false })).status, 422);

    const off = await location({ canSell: false });
    assert.equal((await admin.post(`/locations/${off.id}/default`)).status, 422, 'a location that does not sell');
    const next = await location();
    expectStatus(await admin.post(`/locations/${next.id}/default`), 200);
    const opts = (await admin.get('/locations/options')).data;
    assert.deepEqual(opts.filter((l) => l.isDefault).map((l) => l.id), [next.id]);
    expectStatus(await admin.post(`/locations/${main.id}/default`), 200, 'back to main');
  });

  test('an unused location is deleted; one with history is only turned off, and drops out of the pickers', async () => {
    const unused = await location();
    expectStatus(await admin.del(`/locations/${unused.id}`), 200);
    assert.equal((await admin.get(`/locations/${unused.id}`)).status, 404);

    const used = await location();
    const p = await product(0);
    await fx.countAt(admin, p.id, used.id, 3);
    const r = await admin.del(`/locations/${used.id}`);
    assert.equal(r.status, 422);
    assert.match(r.message, /Turn it off/);
    expectStatus(await admin.patch(`/locations/${used.id}/status`, { status: false }), 200);
    assert.ok(!(await admin.get('/locations/options')).data.some((l) => l.id === used.id));
    const listed = (await admin.get('/locations', { status: 'inactive' })).data.locations.find((l) => l.id === used.id);
    assert.equal(listed.unitCount, 3);
  });

  test('permissions: list needs Warehouses & shops; the picker list only some stock permission', async () => {
    const seller = await fx.staff(admin, srv.url, { invoices: { create: true } });
    assert.equal((await seller.get('/locations')).status, 403);
    expectStatus(await seller.get('/locations/options'), 200);
    assert.equal((await seller.post('/locations', { code: code(), name: 'X', type: 'shop' })).status, 403);
    const nobody = await fx.staff(admin, srv.url, { customers: { view: true } });
    assert.equal((await nobody.get('/locations/options')).status, 403);
    const keeper = await fx.staff(admin, srv.url, { locations: { view: true, create: true } });
    expectStatus(await keeper.post('/locations', { code: code(), name: 'Keeper shop', type: 'shop' }), 201);
    assert.equal((await keeper.post(`/locations/${main.id}/default`)).status, 403);
  });
});

function productBody(p) {
  return { name: p.name, cost: 5, selling_price: 10, top_customer_price: 10, jobber_price: 10, category_id: cat.id };
}

describe('stock at a location', () => {
  test("new product: count at the default; an edit never changes the quantity, so a count is an adjustment", async () => {
    const wh = await location();
    const p = await product(4);
    assert.deepEqual(await stock(p.id), { [main.id]: 4 });
    const changed = await admin.put(`/products/${p.id}`, { ...productBody(p), quantity: 9, location_id: wh.id });
    assert.equal(changed.status, 422, 'even the admin');
    assert.equal(changed.body.errors.quantity, "Change stock with Adjust stock on the product's stock page");
    assert.equal((await admin.put(`/products/${p.id}`, { ...productBody(p), quantity: 10 })).status, 422, 'a new total too');
    assert.deepEqual(await stock(p.id), { [main.id]: 4 }, 'nothing moved');
    expectStatus(await admin.put(`/products/${p.id}`, { ...productBody(p), quantity: 4 }), 200, 'the same total passes');
    // the form showed the admin the total: a location in the body doesn't change what is compared
    assert.equal((await admin.put(`/products/${p.id}`, { ...productBody(p), quantity: 0, location_id: wh.id })).status, 422, 'compared with the total');
    expectStatus(await admin.put(`/products/${p.id}`, { ...productBody(p), quantity: 4, location_id: wh.id }), 200, 'the total passes');
    expectStatus(await admin.put(`/products/${p.id}`, { ...productBody(p), cost: 6 }), 200, 'no quantity sent');
    await fx.countAt(admin, p.id, wh.id, 9);
    assert.deepEqual(await stock(p.id), { [main.id]: 4, [wh.id]: 9 });
    assert.equal(await total(p.id), 13);
    assert.deepEqual((await movements(p.id)).map((m) => [m.reason, m.delta]), [['opening', 4], ['adjustment', 9]]);
    const bad = await admin.put(`/products/${p.id}`, { ...productBody(p), quantity: 2, location_id: '00000000-0000-4000-8000-000000000000' });
    assert.equal(bad.status, 422);
    assert.equal(await total(p.id), 13);
  });

  test('an invoice is checked against its own location: enough in total but not there is refused', async () => {
    const wh = await location();
    const p = await product(3);
    await fx.countAt(admin, p.id, wh.id, 10);
    const r = await admin.post('/invoices', sale(p, 5));
    assert.equal(r.status, 422);
    assert.match(JSON.stringify(r.body), /Only 3 .* at Main Location/);
    const inv = expectStatus(await admin.post('/invoices', sale(p, 5, { locationId: wh.id })), 201).data;
    assert.equal(inv.locationId, wh.id);
    assert.deepEqual(await stock(p.id), { [main.id]: 3, [wh.id]: 5 });
    const m = (await movements(p.id)).at(-1);
    assert.deepEqual([m.reason, m.delta, m.balance_after, m.location_id, m.ref_number], ['invoice', -5, 5, wh.id, inv.invoiceNumber]);

    // Editing keeps it at the invoice's location: 5 -> 2 puts 3 back there.
    const edited = await admin.put(`/invoices/${inv.id}`, sale(p, 2));
    expectStatus(edited, 200, 'edit');
    assert.deepEqual(await stock(p.id), { [main.id]: 3, [wh.id]: 8 });
    assert.equal((await movements(p.id)).at(-1).reason, 'invoice_edit');
  });

  test('a warehouse that does not sell, or a turned-off location, cannot be sold from', async () => {
    const store = await location({ canSell: false });
    const p = await product(5);
    const r = await admin.post('/invoices', sale(p, 1, { locationId: store.id }));
    assert.equal(r.status, 422);
    assert.match(JSON.stringify(r.body), /does not sell/);
    const off = await location();
    expectStatus(await admin.patch(`/locations/${off.id}/status`, { status: false }), 200);
    assert.equal((await admin.post('/invoices', sale(p, 1, { locationId: off.id }))).status, 422);
    assert.equal(await total(p.id), 5);
  });

  test('a default sale location that stops selling, or is turned off, falls back to the default location', async () => {
    const wh = await location();
    const p = await product(3);
    expectStatus(await admin.put('/settings/inventory', { defaultSaleLocation: wh.id }), 200);
    try {
      const full = expectStatus(await admin.get(`/locations/${wh.id}`), 200).data;
      expectStatus(await admin.put(`/locations/${wh.id}`, { ...full, canSell: false }), 200);
      const inv = expectStatus(await admin.post('/invoices', sale(p, 1)), 201).data;
      assert.equal(inv.locationId, main.id);
    } finally {
      expectStatus(await admin.put('/settings/inventory', { defaultSaleLocation: null }), 200);
    }
  });

  test('editing a warehouse without canSell keeps whether it sells', async () => {
    const wh = await location({ canSell: true });
    const { canSell, ...rest } = expectStatus(await admin.get(`/locations/${wh.id}`), 200).data;
    assert.equal(canSell, true);
    assert.equal(expectStatus(await admin.put(`/locations/${wh.id}`, { ...rest, name: 'Renamed WH' }), 200).data.canSell, true);
  });

  test('editing without managerUserId keeps the manager; null clears it', async () => {
    const managerId = (await srv.db.query(`SELECT id FROM users WHERE user_type = 1 LIMIT 1`)).rows[0].id;
    const wh = await location({ managerUserId: managerId });
    const { managerUserId, managerName, ...rest } = expectStatus(await admin.get(`/locations/${wh.id}`), 200).data;
    assert.equal(managerUserId, managerId);
    assert.equal(expectStatus(await admin.put(`/locations/${wh.id}`, { ...rest, phone: '555-0101' }), 200).data.managerUserId, managerId);
    assert.equal(expectStatus(await admin.put(`/locations/${wh.id}`, { ...rest, managerUserId: null }), 200).data.managerUserId, null);
  });

  test('staff tied to a location always sell from it, whatever they ask for', async () => {
    const shop = await location({ type: 'shop' });
    const p = await product(5);
    await fx.countAt(admin, p.id, shop.id, 4);
    const clerk = await fx.staff(admin, srv.url, { invoices: { create: true }, invoices_unpaid: { view: true } });
    await srv.db.query(`UPDATE users SET location_id = $1 WHERE lower(username) = lower($2)`, [shop.id, clerk.username]);
    const inv = expectStatus(await clerk.post('/invoices', sale(p, 2, { locationId: main.id })), 201).data;
    assert.equal(inv.locationId, shop.id);
    assert.deepEqual(await stock(p.id), { [main.id]: 5, [shop.id]: 2 });
  });

  test('a return goes back to the invoice\'s location unless another is chosen', async () => {
    const wh = await location();
    const p = await product(0);
    await fx.countAt(admin, p.id, wh.id, 6);
    const inv = expectStatus(await admin.post('/invoices', sale(p, 4, { locationId: wh.id })), 201).data;
    const ret = expectStatus(await admin.post('/returns', { invoiceId: inv.id, settlement: 'refund', items: [{ productId: p.id, quantity: 1 }] }), 201).data;
    assert.equal(ret.locationId, wh.id);
    expectStatus(await admin.post('/returns', { invoiceId: inv.id, settlement: 'refund', locationId: main.id, items: [{ productId: p.id, quantity: 2 }] }), 201);
    assert.deepEqual(await stock(p.id), { [main.id]: 2, [wh.id]: 3 });
    assert.deepEqual((await movements(p.id)).filter((m) => m.reason === 'return').map((m) => m.delta), [1, 2]);

    // The invoice's location since turned off: the goods go to the default receive location instead.
    expectStatus(await admin.patch(`/locations/${wh.id}/status`, { status: false }), 200);
    const late = expectStatus(await admin.post('/returns', { invoiceId: inv.id, settlement: 'refund', items: [{ productId: p.id, quantity: 1 }] }), 201).data;
    assert.equal(late.locationId, main.id);
  });

  test('returns and receivings name their location in the list and the view', async () => {
    const wh = await location({ name: `Loc Named ${seq++}` });
    const p = await product(5);
    const inv = expectStatus(await admin.post('/invoices', sale(p, 2)), 201).data;
    const ret = expectStatus(await admin.post('/returns', { invoiceId: inv.id, settlement: 'refund', locationId: wh.id, items: [{ productId: p.id, quantity: 1 }] }), 201).data;
    assert.equal((await admin.get(`/returns/${ret.id}`)).data.locationName, wh.name);
    assert.equal((await admin.get('/returns', { search: ret.returnNumber })).data.returns[0].locationName, wh.name);
    const v = expectStatus(await admin.post('/vendors', { name: `Loc Named Vendor ${seq++}` }), 201).data;
    const rcv = expectStatus(await admin.post('/receivings', {
      vendorId: v.id, vendorName: v.name, receivedDate: today(), priceRule: 'none', locationId: wh.id, items: [{ productId: p.id, quantity: 1, cost: 5 }],
    }), 201).data;
    assert.equal((await admin.get(`/receivings/${rcv.id}`)).data.locationName, wh.name);
    assert.equal((await admin.get('/receivings', { search: rcv.receivingNumber })).data.receivings[0].locationName, wh.name);
  });

  test('deleting an invoice puts its stock back where it was sold, less what returns took back, and only once', async () => {
    const wh = await location();
    const p = await product(0);
    await fx.countAt(admin, p.id, wh.id, 6);
    const variant = (option1, quantity) => ({ option1, quantity, cost: 5, selling_price: 10, top_customer_price: 10, jobber_price: 10 });
    const made = expectStatus(await admin.post('/matrices', {
      name: `Loc Del Matrix ${seq++}`, category_id: cat.id, attr1_name: 'Flavor', attr1_values: ['Mint'], cost: 5, selling_price: 10,
      top_customer_price: 10, jobber_price: 10, variants: [variant('Mint', 0)],
    }), 201).data;
    const mint = { id: (await admin.get(`/matrices/${made.id}`)).data.variants[0].id };
    await fx.countAt(admin, mint.id, wh.id, 3);
    const inv = expectStatus(await admin.post('/invoices', {
      ...sale(p, 4, { locationId: wh.id }), items: [{ productId: p.id, quantity: 4, rate: 10 }, { productId: mint.id, quantity: 2, rate: 10 }],
    }), 201).data;
    // one unit came back into Main: that one is settled, so the delete puts back 3 of the 4
    expectStatus(await admin.post('/returns', { invoiceId: inv.id, settlement: 'refund', locationId: main.id, items: [{ productId: p.id, quantity: 1 }] }), 201);
    assert.deepEqual([await stock(p.id), await stock(mint.id)], [{ [wh.id]: 2, [main.id]: 1 }, { [wh.id]: 1 }]);

    expectStatus(await admin.del(`/invoices/${inv.id}`), 200, 'delete');
    assert.deepEqual([await stock(p.id), await stock(mint.id)], [{ [wh.id]: 5, [main.id]: 1 }, { [wh.id]: 3 }]);
    const back = (await srv.db.query(
      `SELECT product_id, location_id, delta, ref_type, ref_number FROM stock_movements WHERE reason = 'invoice_delete' AND ref_id = $1 ORDER BY delta`, [inv.id],
    )).rows;
    assert.deepEqual(back, [
      { product_id: mint.id, location_id: wh.id, delta: 2, ref_type: 'invoice', ref_number: inv.invoiceNumber },
      { product_id: p.id, location_id: wh.id, delta: 3, ref_type: 'invoice', ref_number: inv.invoiceNumber },
    ]);
    assert.equal((await admin.del(`/invoices/${inv.id}`)).status, 404, 'a second delete');
    assert.deepEqual(await stock(p.id), { [wh.id]: 5, [main.id]: 1 }, 'nothing more put back');

    // two deletes at once: one wins, the stock goes back once
    const twice = expectStatus(await admin.post('/invoices', sale(p, 2, { locationId: wh.id })), 201).data;
    const both = await Promise.all([admin.del(`/invoices/${twice.id}`), admin.del(`/invoices/${twice.id}`)]);
    assert.deepEqual(both.map((x) => x.status).sort(), [200, 404]);
    assert.deepEqual(await stock(p.id), { [wh.id]: 5, [main.id]: 1 });
    assert.equal((await srv.db.query(`SELECT count(*)::int n FROM stock_movements WHERE reason = 'invoice_delete' AND ref_id = $1`, [twice.id])).rows[0].n, 1);
    assert.deepEqual(await mismatches(), []);
  });

  test("a deleted invoice's stock goes to the default location when its own has been turned off", async () => {
    const shopB = await location({ type: 'shop' });
    const p = await product(0);
    await fx.countAt(admin, p.id, shopB.id, 5);
    const inv = expectStatus(await admin.post('/invoices', sale(p, 2, { locationId: shopB.id })), 201).data;
    expectStatus(await admin.patch(`/locations/${shopB.id}/status`, { status: false }), 200);
    expectStatus(await admin.del(`/invoices/${inv.id}`), 200);
    assert.deepEqual(await stock(p.id), { [shopB.id]: 3, [main.id]: 2 }, 'as a return would');
    const m = (await movements(p.id)).at(-1);
    assert.deepEqual([m.reason, m.location_id, m.delta], ['invoice_delete', main.id, 2]);
  });

  test('a return that put nothing back still settles its units: the delete leaves them out', async () => {
    const wh = await location();
    const p = await product(0);
    await fx.countAt(admin, p.id, wh.id, 5);
    const inv = expectStatus(await admin.post('/invoices', sale(p, 4, { locationId: wh.id })), 201).data;
    expectStatus(await admin.post('/returns', { invoiceId: inv.id, settlement: 'refund', items: [{ productId: p.id, quantity: 1, restock: false }] }), 201);
    assert.deepEqual(await stock(p.id), { [wh.id]: 1 }, 'the damaged unit was not restocked');
    expectStatus(await admin.del(`/invoices/${inv.id}`), 200);
    assert.deepEqual(await stock(p.id), { [wh.id]: 4 }, '3 of the 4 come back');
  });

  test('selling below zero is for sales only: transfers, adjustments and transfer cancels still stop at zero', async () => {
    const wh = await location();
    const shop = await location({ type: 'shop' });
    const p = await product(0);
    await fx.countAt(admin, p.id, wh.id, 2);
    const move = (from, to, quantity) => admin.post('/transfers', { fromLocationId: from.id, toLocationId: to.id, items: [{ productId: p.id, quantity }] });
    expectStatus(await admin.put('/settings/inventory', { allowOutOfStockSales: true }), 200);
    try {
      assert.equal((await move(wh, shop, 3)).status, 422, 'a transfer of more than it holds');
      assert.equal((await admin.post('/stock/adjust', { productId: p.id, locationId: wh.id, change: -3, reason: 'Count' })).status, 422, 'an adjustment below zero');
      const inv = expectStatus(await admin.post('/invoices', sale(p, 3, { locationId: wh.id })), 201, 'a sale may').data;
      expectStatus(await admin.put(`/invoices/${inv.id}`, sale(p, 4)), 200, 'and its edit');
      assert.deepEqual(await stock(p.id), { [wh.id]: -2 });
      assert.equal((await move(wh, shop, 1)).status, 422, 'nothing to move from below zero');

      // a transfer whose stock was sold since at the other end can't be cancelled into minus
      await fx.countAt(admin, p.id, wh.id, 2);
      const t = expectStatus(await move(wh, shop, 2), 201).data;
      expectStatus(await admin.post('/invoices', sale(p, 3, { locationId: shop.id })), 201);
      assert.equal((await admin.post(`/transfers/${t.id}/cancel`, { reason: 'test' })).status, 422);
      assert.deepEqual(await stock(p.id), { [wh.id]: 0, [shop.id]: -1 });
      assert.deepEqual(await mismatches(), []);
    } finally {
      expectStatus(await admin.put('/settings/inventory', { allowOutOfStockSales: false }), 200);
    }
  });

  test('receiving: into the location chosen, else the purchase order\'s deliver-to, else the default receive location', async () => {
    const v = expectStatus(await admin.post('/vendors', { name: `Loc Vendor ${seq++}` }), 201).data;
    const wh = await location({ canSell: false });
    const dock = await location({ canSell: false });
    const p = await product(0);
    const receive = (extra) => admin.post('/receivings', {
      vendorId: v.id, vendorName: v.name, receivedDate: today(), priceRule: 'none', items: [{ productId: p.id, quantity: 2, cost: 5 }], ...extra,
    });
    const r1 = expectStatus(await receive({ locationId: wh.id }), 201).data;
    assert.equal(r1.locationId, wh.id);
    const po = expectStatus(await admin.post('/purchase-orders', { vendorId: v.id, orderDate: today(), locationId: dock.id, items: [{ productId: p.id, quantity: 3 }] }), 201).data;
    assert.equal(po.locationId, dock.id);
    expectStatus(await receive({ purchaseOrderId: po.id }), 201);
    expectStatus(await admin.put('/settings/inventory', { defaultReceiveLocation: wh.id }), 200);
    expectStatus(await receive({}), 201);
    expectStatus(await admin.put('/settings/inventory', { defaultReceiveLocation: null }), 200);
    expectStatus(await receive({}), 201);
    assert.deepEqual(await stock(p.id), { [wh.id]: 4, [dock.id]: 2, [main.id]: 2 });
    const rec = (await movements(p.id)).filter((m) => m.reason === 'receiving');
    assert.equal(rec.length, 4);
    assert.match(rec[0].ref_number, /^RCV_/);
    assert.equal((await receive({ locationId: '00000000-0000-4000-8000-000000000000' })).status, 422);
    assert.equal(await total(p.id), 8);
  });
});

describe('product import', () => {
  const post = async (csv, q) => {
    const res = await fetch(`${srv.url}/api/products/import?${new URLSearchParams(q)}`, {
      method: 'POST',
      headers: { 'X-Requested-With': 'XMLHttpRequest', 'Content-Type': 'text/csv', Cookie: admin.cookie },
      body: csv,
    });
    return { status: res.status, ...(await res.json()) };
  };
  const idOf = async (name) => (await srv.db.query(`SELECT id FROM products WHERE name = $1`, [name])).rows[0]?.id;

  test('stock in the file is a count at the default receive location; a preview moves nothing', async () => {
    const wh = await location();
    expectStatus(await admin.put('/settings/inventory', { defaultReceiveLocation: wh.id }), 200);
    try {
      const csv = 'name,cost,price,qty\nLoc Import Plain,1,2,6\nLoc Import Juice (Mint),1,2,4\nLoc Import Juice (Lime),1,2,0\n';
      const preview = await post(csv, { mode: 'skip', dryRun: '1' });
      assert.equal(preview.status, 200, preview.message);
      assert.equal(await idOf('Loc Import Plain'), undefined);
      assert.equal((await post(csv, { mode: 'skip' })).status, 200);
      const plain = await idOf('Loc Import Plain');
      const mint = await idOf('Loc Import Juice - Mint');
      assert.ok(mint, 'matrix variant made');
      assert.deepEqual(await stock(plain), { [wh.id]: 6 });
      assert.deepEqual(await stock(mint), { [wh.id]: 4 });
      assert.equal((await movements(plain))[0].reason, 'opening');

      // Updating: a new count is an adjustment at that location; no qty column leaves stock alone.
      assert.equal((await post('name,qty\nLoc Import Plain,2\nLoc Import Juice (Mint),9\n', { mode: 'update' })).status, 200);
      assert.equal((await post('name,cost\nLoc Import Plain,3\n', { mode: 'update' })).status, 200);
      assert.deepEqual(await stock(plain), { [wh.id]: 2 });
      assert.deepEqual(await stock(mint), { [wh.id]: 9 });
      assert.deepEqual((await movements(plain)).map((m) => [m.reason, m.delta]), [['opening', 6], ['adjustment', -4]]);

      // The file's quantity is the total, like the export: with 5 more at Main, 10 adds 3 at the receive location.
      await fx.countAt(admin, plain, main.id, 5);
      assert.equal((await post('name,qty\nLoc Import Plain,10\n', { mode: 'update' })).status, 200);
      assert.deepEqual(await stock(plain), { [wh.id]: 5, [main.id]: 5 });
    } finally {
      expectStatus(await admin.put('/settings/inventory', { defaultReceiveLocation: null }), 200);
    }
  });
});

describe('Settings → Inventory', () => {
  test('only the fields sent change; locations are checked', async () => {
    assert.equal((await admin.put('/settings/inventory', {})).status, 422);
    expectStatus(await admin.put('/settings/inventory', { allowOutOfStockSales: true }), 200);
    const wh = await location({ canSell: false });
    const shop = await location({ type: 'shop' });
    const r = await admin.put('/settings/inventory', { defaultSaleLocation: wh.id });
    assert.equal(r.status, 422);
    assert.match(r.body.errors.defaultSaleLocation, /does not sell/);
    const s = expectStatus(await admin.put('/settings/inventory', { defaultSaleLocation: shop.id, staffSeeAllLocations: false }), 200).data;
    assert.equal(s.allowOutOfStockSales, true, 'kept');
    assert.equal(s.defaultSaleLocation, shop.id);
    assert.equal(s.staffSeeAllLocations, false);

    const p = await product(0);
    await fx.countAt(admin, p.id, shop.id, 1);
    const inv = expectStatus(await admin.post('/invoices', sale(p, 3)), 201, 'oversell at the default sale location').data;
    assert.equal(inv.locationId, shop.id);
    assert.deepEqual(await stock(p.id), { [shop.id]: -2 });
    expectStatus(await admin.put('/settings/inventory', { allowOutOfStockSales: false, defaultSaleLocation: null, staffSeeAllLocations: true }), 200);
    assert.deepEqual((await admin.get('/settings/inventory')).data,
      { allowOutOfStockSales: false, defaultSaleLocation: null, defaultReceiveLocation: null, staffSeeAllLocations: true });
  });
});

describe('locations on documents and expenses', () => {
  test('converting an approved quotation takes the stock from the location chosen', async () => {
    const shop = await location({ type: 'shop' });
    const p = await product(0);
    await fx.countAt(admin, p.id, shop.id, 6);
    const q = expectStatus(await admin.post('/quotations', {
      quoteDate: today(), customerName: 'Quote Loc', customerId: null, priceLevel: 'selling', items: [{ productId: p.id, quantity: 4, rate: 10 }],
    }), 201, 'quote').data;
    expectStatus(await admin.post(`/quotations/${q.id}/status`, { status: 'approved' }), 200);
    const convert = (extra) => admin.post('/invoices', sale(p, 4, { customerName: 'Quote Loc', quotationId: q.id, ...extra }));
    // nothing at the default location: refused there
    assert.equal((await convert({ locationId: main.id })).status, 422);
    const inv = expectStatus(await convert({ locationId: shop.id }), 201, 'convert').data;
    assert.equal((await stock(p.id))[shop.id], 2);
    assert.equal((await admin.get(`/invoices/${inv.id}`)).data.locationId, shop.id);
    assert.equal((await admin.get(`/quotations/${q.id}`)).status, 404, 'the quotation became the invoice');
  });

  test('a printed invoice says where it was sold from once there is more than one location', async () => {
    const shop = await location({ type: 'shop', city: 'Newark', state: 'NJ' });
    const p = await product(0);
    await fx.countAt(admin, p.id, shop.id, 3);
    const inv = expectStatus(await admin.post('/invoices', sale(p, 1, { locationId: shop.id })), 201, 'invoice').data;
    assert.equal((await admin.get(`/invoices/${inv.id}`)).data.soldFrom, `${shop.name} · Newark, NJ`);
    const pdf = await admin.get(`/invoices/${inv.id}/pdf`);
    assert.equal(pdf.status, 200);
    const [page] = await pdfPages(Buffer.from(await pdf.res.arrayBuffer()));
    assert.match(page.text, new RegExp(`From: ${shop.name} · Newark, NJ`));
  });

  test('expenses, staff and recurring expenses keep a location; the list filters by it', async () => {
    const cats = Object.fromEntries((await admin.get('/expense-categories')).data.map((c) => [c.name, c]));
    const shop = await location({ type: 'shop' });
    const exp = (extra) => admin.post('/expenses', {
      categoryId: cats.Other.id, title: 'Loc expense', amount: 12, expenseDate: today(), payMethod: 'cash', ...extra,
    });
    const atShop = expectStatus(await exp({ locationId: shop.id }), 201, 'expense').data;
    assert.equal(atShop.locationId, shop.id);
    assert.equal(atShop.locationName, shop.name);
    const whole = expectStatus(await exp({ locationId: '' }), 201, 'expense').data;
    assert.equal(whole.locationId, null);
    const ids = async (q) => (await admin.get('/expenses', { limit: 100, ...q })).data.expenses.map((e) => e.id);
    assert.deepEqual(await ids({ location: shop.id }), [atShop.id]);
    const none = await ids({ location: 'none' });
    assert.ok(none.includes(whole.id) && !none.includes(atShop.id));

    const person = expectStatus(await admin.post('/staff', { name: `Loc staff ${seq++}`, weeklySalary: 300, locationId: shop.id }), 201, 'staff').data;
    assert.equal(person.locationName, shop.name);
    const salary = (await srv.db.query(`SELECT location_id FROM expenses WHERE staff_id = $1`, [person.id])).rows[0];
    assert.equal(salary?.location_id, shop.id, "the week's salary is booked at their location");
    assert.equal((await admin.get('/staff', { location: shop.id })).data.staff.length, 1);

    const rent = expectStatus(await admin.post('/recurring-expenses', {
      categoryId: cats.Rent.id, title: `Shop rent ${seq++}`, amount: 900, frequency: 'monthly', dayOfPeriod: 1, startDate: today(), locationId: shop.id,
    }), 201, 'recurring').data;
    assert.equal(rent.locationName, shop.name);
    const made = (await srv.db.query(`SELECT location_id FROM expenses WHERE recurring_id = $1`, [rent.id])).rows[0];
    assert.equal(made?.location_id, shop.id);

    // a location with expenses is turned off, not deleted; once off it can't be picked anew but stays where it was
    assert.equal((await admin.del(`/locations/${shop.id}`)).status, 422);
    expectStatus(await admin.patch(`/locations/${shop.id}/status`, { status: false }), 200);
    const refused = await exp({ locationId: shop.id });
    assert.equal(refused.status, 422);
    assert.match(refused.body.errors.locationId, /turned off/);
    expectStatus(await admin.put(`/expenses/${atShop.id}`, { categoryId: cats.Other.id, title: 'Loc expense, edited', amount: 12, expenseDate: today(), payMethod: 'cash', locationId: shop.id }), 200, 'kept');
    assert.equal((await admin.post('/expenses', { categoryId: cats.Other.id, title: 'x', amount: 1, expenseDate: today(), payMethod: 'cash', locationId: '00000000-0000-4000-8000-000000000000' })).status, 422);
  });

  test('a user tied to a location sees it on their session', async () => {
    const shop = await location({ type: 'shop' });
    const u = await fx.staff(admin, srv.url, { invoices: { create: true } });
    await srv.db.query(`UPDATE users SET location_id = $1 WHERE username = $2`, [shop.id, u.username]);
    assert.equal((await u.get('/auth/me')).data.user.locationId, shop.id);
  });
});

describe('totals stay right', () => {
  test('parallel sales at one location never take it below zero, and total = sum of locations', async () => {
    const p = await product(5);
    const results = await Promise.all(Array.from({ length: 6 }, () => admin.post('/invoices', sale(p, 2))));
    const made = results.filter((r) => r.status === 201).length;
    assert.equal(made, 2);
    assert.ok(results.every((r) => r.status === 201 || r.status === 422), results.map((r) => r.status).join(','));
    assert.deepEqual(await stock(p.id), { [main.id]: 1 });
    assert.equal(await total(p.id), 1);
  });

  test('no product total differs from the sum of its locations after everything above', async () => {
    assert.deepEqual(await mismatches(), []);
  });
});
