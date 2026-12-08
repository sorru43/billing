// The Inventory page (REQ-18.01 to 18.06): the card per location with its goods and their value, who sees
// which card and which money, the goods list with its filters and sorts, changing a qty (a stock
// count, REQ-15) and a price from the list, and prices per location on invoices and quotations.
// Own database billing_autotest_inventory, port 3811.
import { test, before, after, describe } from 'node:test';
import assert from 'node:assert/strict';
import { startServer, Api, ADMIN, expectStatus, today } from '../lib/harness.js';
import * as fx from '../lib/fixtures.js';

let srv;
let admin;
let main; // the default location
let wh; // a warehouse that does not sell
let shop;
let cat;

let seq = 0;
const location = async (extra = {}) => expectStatus(await admin.post('/locations', {
  code: `I${Date.now().toString(36).slice(-4)}${seq++}`.toUpperCase(), name: `Inv Loc ${seq}`, type: 'warehouse', canSell: false, ...extra,
}), 201, 'location').data;
// a product with stock at locations: product({ price, cost }, [wh, 5], [shop, 3])
const product = async (extra = {}, ...stock) => {
  const { name = `Inv product ${seq++}`, price = 10, cost = 4, categoryId = cat.id } = extra;
  const p = await fx.product(admin, { name, price, cost, quantity: 0, categoryId });
  for (const [loc, n] of stock) await fx.countAt(admin, p.id, loc.id, n);
  return { id: p.id, name };
};
const cards = async (api = admin) => {
  const d = expectStatus(await api.get('/inventory/cards'), 200, 'cards').data;
  return { ...d, of: (loc) => d.cards.find((c) => c.locationId === (loc ? loc.id : null)) };
};
const goods = async (api, params = {}) => expectStatus(await api.get('/inventory/goods', { limit: 100, ...params }), 200, 'goods').data;
const names = (d) => d.goods.map((g) => g.name);
const settings = (patch) => admin.put('/settings/inventory', patch).then((r) => expectStatus(r, 200, 'settings'));
const setPrice = (api, p, body) => api.put(`/inventory/prices/${p.id}`, body);
const tie = (api, loc) => srv.db.query(`UPDATE users SET location_id = $1 WHERE username = $2`, [loc.id, api.username]);
const stored = async (p) => (await srv.db.query(`SELECT selling_price, top_customer_price, jobber_price FROM products WHERE id = $1`, [p.id])).rows[0];
const ownRow = async (p, loc) =>
  (await srv.db.query(`SELECT selling_price, top_customer_price, jobber_price FROM location_prices WHERE product_id = $1 AND location_id = $2`, [p.id, loc.id])).rows[0] || null;

before(async () => {
  srv = await startServer({ name: 'billing_autotest_inventory', port: 3811 });
  admin = await new Api(srv.url).login(ADMIN.email, ADMIN.password);
  cat = await fx.category(admin);
  main = (await admin.get('/locations/options')).data.find((l) => l.isDefault);
  wh = await location({ name: 'Inv Warehouse' });
  shop = await location({ name: 'Inv Shop', type: 'shop' });
});
after(async () => {
  await srv?.stop();
});

describe('cards', () => {
  test('a card per turned-on location and one for the lot: products in stock, units, retail and cost value', async () => {
    const closed = await location({ name: 'Inv Closed', status: false });
    const was = await cards();
    await product({ price: 10, cost: 4 }, [wh, 5], [shop, 3]);
    await product({ price: 2.5, cost: 1 }, [shop, 4]);
    await product({}, [wh, 0]);
    const now = await cards();
    const grew = (loc) => ['products', 'units', 'retailValue', 'costValue'].map((k) => now.of(loc)[k] - was.of(loc)[k]);
    assert.deepEqual(grew(wh), [1, 5, 50, 20]);
    assert.deepEqual(grew(shop), [2, 7, 40, 16]);
    assert.deepEqual(grew(null), [2, 12, 90, 36], 'the lot counts a product once and adds the locations up');
    assert.deepEqual(now.cards.slice(0, 2).map((c) => c.name), ['All locations', main.name], 'the lot first, then the default location');
    assert.ok(!now.cards.some((c) => c.locationId === closed.id), 'a turned-off location has no card');
    assert.equal(now.of(shop).type, 'shop');
    assert.equal(now.of(wh).canSell, false);
    assert.equal(now.ownLocation, null);
  });

  test('the Locations list gives a location the products, units and stock value of its card, also with a count below zero there', async () => {
    const spot = await location({ name: `Inv Same Figures ${seq}`, type: 'shop' });
    await product({ price: 10, cost: 2 }, [spot, 5]);
    const sold = await product({ price: 10, cost: 2 }, [spot, 1]);
    await settings({ allowOutOfStockSales: true });
    try {
      expectStatus(await admin.post('/invoices', {
        invoiceDate: today(), customerName: 'Inv Walk-in', customerId: null, priceLevel: 'selling', locationId: spot.id,
        items: [{ productId: sold.id, quantity: 4, rate: 10 }], payment: { isNotPaid: true },
      }), 201, 'sold below zero');
    } finally {
      await settings({ allowOutOfStockSales: false });
    }
    const card = (await cards()).of(spot);
    assert.deepEqual([card.products, card.units, card.costValue], [1, 5, 10], '5 on the shelf; the other is 3 below zero');
    const listed = expectStatus(await admin.get('/locations', { search: spot.name }), 200, 'locations').data.locations[0];
    assert.deepEqual([listed.productCount, listed.unitCount, listed.stockValue], [card.products, card.units, card.costValue]);
    const one = expectStatus(await admin.get(`/locations/${spot.id}`), 200, 'location').data;
    assert.deepEqual([one.productCount, one.unitCount, one.stockValue], [1, 5, 10]);
  });

  test("the dashboard's Stock Value and the Inventory report count each location's shelf on its own, as the All locations card does", async () => {
    const own = await fx.category(admin);
    const value = async () => Number(expectStatus(await admin.get('/dashboard'), 200, 'dashboard').data.products.stock_value);
    const report = async (q = {}) => expectStatus(await admin.get('/reports/view', { type: 'inventory', categoryId: own.id, ...q }), 200, 'report').data;
    const figures = (r) => Object.fromEntries(r.summary.map((x) => [x.label, x.value]));
    const was = { card: (await cards()).of(null), dashboard: await value() };
    const sold = await product({ price: 10, cost: 2, categoryId: own.id }, [wh, 5]);
    await product({ price: 10, cost: 1, categoryId: own.id }, [wh, 5]);
    await settings({ allowOutOfStockSales: true });
    try {
      expectStatus(await admin.post('/invoices', {
        invoiceDate: today(), customerName: 'Inv Walk-in', customerId: null, priceLevel: 'selling', locationId: shop.id,
        items: [{ productId: sold.id, quantity: 3, rate: 10 }], payment: { isNotPaid: true },
      }), 201, 'sold below zero at the shop');
    } finally {
      await settings({ allowOutOfStockSales: false });
    }
    // 5 + 5 on the warehouse's shelf; the 3 below zero at the shop take nothing off them
    const card = (await cards()).of(null);
    assert.deepEqual([card.units - was.card.units, card.costValue - was.card.costValue], [10, 15]);
    assert.equal(await value() - was.dashboard, 15, 'the dashboard grows by what the card grows');

    const all = await report();
    assert.deepEqual(figures(all), { Products: 2, 'Units in Stock': 10, 'Stock Value (Cost)': '$15.00', 'Stock Value (Selling)': '$100.00' });
    const row = all.rows.find((x) => x.name === sold.name);
    assert.deepEqual([row.qty, row.value], [2, '$10.00'], "the row keeps the product's total; its value is what is on a shelf");
    // one location's report reads that location alone, as before
    const atShop = await report({ locationId: shop.id });
    assert.deepEqual([figures(atShop)['Units in Stock'], figures(atShop)['Stock Value (Cost)']], [0, '$0.00']);
    assert.deepEqual(atShop.rows.find((x) => x.name === sold.name).qty, -3);
    const atWh = await report({ locationId: wh.id });
    assert.deepEqual([figures(atWh)['Units in Stock'], figures(atWh)['Stock Value (Cost)']], [10, '$15.00']);
  });

  test('a count below zero adds no units and no value', async () => {
    const p = await product({ price: 10, cost: 4 });
    const was = await cards();
    await settings({ allowOutOfStockSales: true });
    try {
      await fx.invoice(admin, { product: p, quantity: 3, amount: 30 });
    } finally {
      await settings({ allowOutOfStockSales: false });
    }
    const now = await cards();
    assert.deepEqual([now.of(main).products, now.of(main).units, now.of(main).retailValue], [was.of(main).products, was.of(main).units, was.of(main).retailValue]);
    const row = (await goods(admin, { location: main.id, search: p.name })).goods[0];
    assert.deepEqual([row.quantity, row.retailValue, row.costValue], [-3, 0, 0]);
  });

  test('cost value only with See cost prices; a role without it still gets the retail value', async () => {
    const p = await product({ price: 10, cost: 4 }, [shop, 2]);
    const plain = await fx.staff(admin, srv.url, { inventory: { view: true }, product_cost: {} });
    const costs = await fx.staff(admin, srv.url, { inventory: { view: true }, product_cost: { view: true } });
    const seen = (await cards(plain)).of(shop);
    assert.ok(seen.retailValue > 0);
    assert.ok(!('costValue' in seen));
    assert.ok((await cards(costs)).of(shop).costValue > 0);
    const row = (await goods(plain, { location: shop.id, search: p.name })).goods[0];
    assert.deepEqual([row.price, row.retailValue], [10, 20]);
    assert.ok(!('cost' in row) && !('costValue' in row));
    const full = (await goods(costs, { location: shop.id, search: p.name })).goods[0];
    assert.deepEqual([full.cost, full.costValue], [4, 8]);
  });

  test('staff tied to a location get their own card only, and no other location\'s goods', async () => {
    const p = await product({}, [wh, 6], [shop, 1]);
    const tied = await fx.staff(admin, srv.url, { inventory: { view: true }, product_cost: { view: true } });
    await tie(tied, shop);
    const d = await cards(tied);
    assert.deepEqual(d.cards.map((c) => c.locationId), [shop.id], 'no card for the lot and none for the warehouse');
    assert.equal(d.ownLocation, shop.id);
    const refused = await tied.get('/inventory/goods', { location: wh.id });
    assert.equal(refused.status, 403);
    assert.match(refused.message, /your own location/);
    const mine = await goods(tied, { search: p.name });
    assert.equal(mine.location.id, shop.id, 'with no location named they get their own');
    assert.equal(mine.goods[0].quantity, 1);
    assert.ok(!('byLocation' in mine.goods[0]));
  });

  test('billing staff tied to a shop keep one card even when the Settings show them every location\'s stock', async () => {
    const seller = await fx.staff(admin, srv.url, { inventory: { view: true }, invoices: { create: true } });
    await tie(seller, shop);
    await settings({ staffSeeAllLocations: true });
    try {
      assert.deepEqual((await cards(seller)).cards.map((c) => c.locationId), [shop.id]);
    } finally {
      await settings({ staffSeeAllLocations: false });
    }
  });

  test('a Location Manager sees goods and units, never a value or a price', async () => {
    const p = await product({ price: 10, cost: 4 }, [shop, 3]);
    const mgr = await fx.locationManager(admin, srv.url, shop, { inventory: { view: true }, product_cost: { view: true }, products: { view: true, edit: true } });
    try {
      const d = await cards(mgr);
      assert.deepEqual(d.cards.map((c) => c.locationId), [shop.id]);
      assert.ok(d.cards[0].units >= 3);
      assert.ok(!('retailValue' in d.cards[0]) && !('costValue' in d.cards[0]));
      const row = (await goods(mgr, { search: p.name, sort: 'value' })).goods[0];
      assert.equal(row.quantity, 3);
      for (const k of ['price', 'prices', 'retailValue', 'cost', 'costValue']) assert.ok(!(k in row), `${k} is left out`);
      // asking for the dearest first is not answered either: the list stays in name order
      const dear = await product({ name: `Zz dear product ${seq++}`, price: 900, cost: 4 }, [shop, 3]);
      const listed = names(await goods(mgr, { sort: 'value' }));
      assert.deepEqual(listed, names(await goods(mgr)), 'by name');
      assert.notEqual(names(await goods(admin, { location: shop.id, sort: 'value' }))[0], listed[0], 'the admin does get the dearest first');
      assert.equal(names(await goods(admin, { location: shop.id, sort: 'value' }))[0], dear.name);
      assert.equal((await mgr.get('/inventory/prices', { location: shop.id })).status, 403, "no location's price list");
      const r = await setPrice(mgr, p, { target: 'product', prices: { selling_price: 1 } });
      assert.equal(r.status, 403);
      assert.equal(r.message, 'Only staff who see prices can change a price');
      assert.equal((await stored(p)).selling_price, 10);
    } finally {
      await mgr.restore();
    }
  });

  test('without the Inventory right every route is refused', async () => {
    const nobody = await fx.staff(admin, srv.url, { stock_locations: { view: true }, products: { view: true, edit: true } });
    const p = await product();
    for (const url of ['/inventory/cards', '/inventory/goods', '/inventory/filters']) assert.equal((await nobody.get(url)).status, 403, url);
    assert.equal((await setPrice(nobody, p, { target: 'product', prices: { selling_price: 1 } })).status, 403);
  });

  test('units dispatched and not yet received show as in transit to their location', async () => {
    const p = await product({}, [wh, 9]);
    await settings({ twoStepTransfers: true });
    try {
      const was = await cards();
      expectStatus(await admin.post('/transfers', { fromLocationId: wh.id, toLocationId: shop.id, items: [{ productId: p.id, quantity: 4 }] }), 201, 'dispatch');
      const now = await cards();
      assert.equal(now.of(shop).inTransit - was.of(shop).inTransit, 4);
      assert.equal(now.of(null).inTransit - was.of(null).inTransit, 4);
      assert.equal(now.of(wh).units - was.of(wh).units, -4, 'gone from the sender');
      assert.equal(now.of(shop).units, was.of(shop).units, 'not yet at the receiver');
    } finally {
      await settings({ twoStepTransfers: false });
    }
  });
});

describe('goods of a card', () => {
  test('each row: where it is, how many, the alert level, price and values; the lot says where each product is', async () => {
    const p = await product({ name: `Inv Row ${seq++}`, price: 8, cost: 3 }, [wh, 6], [shop, 2]);
    const one = await goods(admin, { location: wh.id, search: p.name });
    assert.deepEqual(one.location, { id: wh.id, name: 'Inv Warehouse', type: 'warehouse', canSell: false, ownPrices: false });
    assert.equal(one.pagination.total, 1);
    const row = one.goods[0];
    assert.deepEqual(
      [row.id, row.name, row.category, row.quantity, row.alertLevel, row.low, row.price, row.retailValue, row.cost, row.costValue, row.status],
      [p.id, p.name, cat.name, 6, 5, false, 8, 48, 3, 18, true],
    );
    assert.deepEqual(row.prices.selling_price, { product: 8, own: null });
    const lot = await goods(admin, { search: p.name });
    assert.equal(lot.location, null);
    assert.deepEqual([lot.goods[0].quantity, lot.goods[0].retailValue, lot.goods[0].costValue], [8, 64, 24]);
    assert.deepEqual(lot.goods[0].byLocation.sort((x, y) => x.quantity - y.quantity), [{ locationId: shop.id, quantity: 2 }, { locationId: wh.id, quantity: 6 }]);
  });

  test('low or out of stock: at the card\'s location; for the lot, low at any location', async () => {
    const tag = `Inv Level ${seq++}`;
    const low = await product({ name: `${tag} low` }, [wh, 3], [shop, 50]);
    const out = await product({ name: `${tag} out` }, [shop, 9]);
    const fine = await product({ name: `${tag} fine` }, [wh, 40], [shop, 40]);
    assert.deepEqual(names(await goods(admin, { location: wh.id, search: tag, stock: 'low' })), [low.name]);
    assert.deepEqual(names(await goods(admin, { location: wh.id, search: tag, stock: 'out' })), [out.name], 'never stocked there counts as out');
    assert.deepEqual(names(await goods(admin, { location: shop.id, search: tag, stock: 'low' })), []);
    assert.deepEqual(names(await goods(admin, { search: tag, stock: 'low' })), [low.name], 'low at the warehouse though the shop has plenty');
    assert.deepEqual(names(await goods(admin, { search: tag, stock: 'out' })), []);
    assert.equal((await goods(admin, { location: wh.id, search: low.name })).goods[0].low, true);
    // a location's own alert level decides there
    expectStatus(await admin.put(`/products/${fine.id}/stock/${wh.id}`, { lowStockAlert: 45 }), 200, 'own alert');
    assert.deepEqual(names(await goods(admin, { location: wh.id, search: tag, stock: 'low' })).sort(), [fine.name, low.name].sort());
    assert.equal((await admin.get('/inventory/goods', { stock: 'empty' })).status, 422);
  });

  test('for the lot a count below zero at one location takes nothing off the stock at another', async () => {
    const tag = `Inv Oversold ${seq++}`;
    const p = await product({ name: `${tag} a`, price: 10, cost: 4 }, [wh, 5]);
    const few = await product({ name: `${tag} b` }, [wh, 2]);
    await settings({ allowOutOfStockSales: true });
    try {
      await fx.invoice(admin, { product: p, quantity: 5, amount: 50 });
    } finally {
      await settings({ allowOutOfStockSales: false });
    }
    assert.equal((await srv.db.query(`SELECT quantity FROM products WHERE id = $1`, [p.id])).rows[0].quantity, 0, '5 at the warehouse, 5 below zero at Main');
    const row = (await goods(admin, { search: p.name })).goods[0];
    assert.deepEqual([row.quantity, row.retailValue, row.costValue], [5, 50, 20]);
    assert.deepEqual(row.byLocation.map((l) => l.quantity).sort((x, y) => x - y), [-5, 5], 'where it is still says both counts');
    assert.deepEqual(names(await goods(admin, { search: tag, stock: 'out' })), [], 'not out of stock: 5 are on a shelf');
    assert.deepEqual(names(await goods(admin, { search: tag, sort: 'qty' })), [p.name, few.name]);
    // one location's list keeps its own count
    assert.equal((await goods(admin, { location: main.id, search: p.name })).goods[0].quantity, -5);
    assert.deepEqual(names(await goods(admin, { location: main.id, search: tag, stock: 'out' })).sort(), [p.name, few.name]);
  });

  test('sorted by name, by highest qty or by highest value', async () => {
    const tag = `Inv Sort ${seq++}`;
    const a = await product({ name: `${tag} a`, price: 1 }, [shop, 30]);
    const b = await product({ name: `${tag} b`, price: 100 }, [shop, 2]);
    const c = await product({ name: `${tag} c`, price: 5 }, [shop, 10]);
    assert.deepEqual(names(await goods(admin, { location: shop.id, search: tag })), [a.name, b.name, c.name]);
    assert.deepEqual(names(await goods(admin, { location: shop.id, search: tag, sort: 'qty' })), [a.name, c.name, b.name]);
    assert.deepEqual(names(await goods(admin, { location: shop.id, search: tag, sort: 'value' })), [b.name, c.name, a.name]);
  });

  test('by category, brand or matrix item; search by name or barcode; a scanned barcode finds that product only', async () => {
    const tag = `Inv Find ${seq++}`;
    const cat2 = await fx.category(admin);
    const brand = expectStatus(await admin.post('/brands', { name: `Inv Brand ${Date.now().toString(36)}` }), 201).data;
    const inCat = await product({ name: `${tag} cat`, categoryId: cat2.id }, [shop, 1]);
    const branded = await product({ name: `${tag} brand` }, [shop, 1]);
    const coded = await product({ name: `${tag} code` }, [shop, 1]);
    await srv.db.query(`UPDATE products SET brand_id = $1 WHERE id = $2`, [brand.id, branded.id]);
    await srv.db.query(`UPDATE products SET barcode = '012345678905' WHERE id = $1`, [coded.id]);
    const made = expectStatus(await admin.post('/matrices', {
      name: `${tag} matrix`, category_id: cat.id, attr1_name: 'Flavor', attr1_values: ['Mint'], cost: 5, selling_price: 10, top_customer_price: 10, jobber_price: 10,
      variants: [{ option1: 'Mint', quantity: 0, cost: 5, selling_price: 10, top_customer_price: 10, jobber_price: 10 }],
    }), 201).data;
    const mint = (await admin.get(`/matrices/${made.id}`)).data.variants[0];

    assert.deepEqual(names(await goods(admin, { location: shop.id, category: cat2.id })), [inCat.name]);
    assert.deepEqual(names(await goods(admin, { location: shop.id, brand: brand.id })), [branded.name]);
    const ofMatrix = await goods(admin, { location: shop.id, matrix: made.id });
    assert.deepEqual(ofMatrix.goods.map((g) => g.id), [mint.id]);
    assert.deepEqual(ofMatrix.goods[0].matrix, { id: made.id, name: `${tag} matrix` });
    assert.equal((await goods(admin, { location: shop.id, search: tag })).pagination.total, 4);
    assert.deepEqual(names(await goods(admin, { location: shop.id, search: '0123456789' })), [coded.name], 'part of a barcode');
    assert.deepEqual(names(await goods(admin, { location: shop.id, barcode: '012345678905' })), [coded.name]);
    assert.deepEqual(names(await goods(admin, { location: shop.id, barcode: '0012345678905' })), [coded.name], 'the same code as a 13-digit EAN');
    assert.deepEqual(names(await goods(admin, { location: shop.id, barcode: '0123456789' })), [], 'a scan is the whole code');
    const lists = expectStatus(await admin.get('/inventory/filters'), 200).data;
    assert.ok(lists.categories.some((x) => x.id === cat2.id) && lists.brands.some((x) => x.id === brand.id) && lists.matrices.some((x) => x.id === made.id));
  });

  test('paged; a product turned off stays listed while some of it is on the shelf', async () => {
    const tag = `Inv Page ${seq++}`;
    const a = await product({ name: `${tag} a` }, [shop, 1]);
    const b = await product({ name: `${tag} b` }, [shop, 1]);
    const c = await product({ name: `${tag} c` });
    for (const p of [b, c]) expectStatus(await admin.patch(`/products/${p.id}/status`, { status: false }), 200, 'turn off');
    const first = await goods(admin, { location: shop.id, search: tag, limit: 1 });
    assert.deepEqual([names(first), first.pagination.total, first.pagination.totalPages], [[a.name], 2, 2]);
    const second = await goods(admin, { location: shop.id, search: tag, limit: 1, page: 2 });
    assert.deepEqual([names(second), second.goods[0].status], [[b.name], false]);
  });

  test('a location that is unknown or turned off is not found', async () => {
    const closed = await location({ status: false });
    assert.equal((await admin.get('/inventory/goods', { location: closed.id })).status, 404);
    assert.equal((await admin.get('/inventory/goods', { location: '00000000-0000-4000-8000-000000000000' })).status, 404);
    assert.equal((await admin.get('/inventory/goods', { location: 'x' })).status, 422);
  });
});

describe('changing a qty from the list', () => {
  // the row's count box saves a stock count (routes/stock.js POST /stock/count)
  const count = (api, p, loc, n, seen, extra = {}) => api.post('/stock/count', {
    lines: [{ productId: p.id, locationId: loc.id, count: n, seen, reasonKey: 'damaged', note: 'fell off the shelf', ...extra }],
  });

  test('needs Stock adjustments; the reason and note are kept on the movement and the list shows the new count', async () => {
    const p = await product({}, [shop, 10]);
    const viewer = await fx.staff(admin, srv.url, { inventory: { view: true } });
    const counter = await fx.staff(admin, srv.url, { inventory: { view: true }, stock_adjustments: { create: true } });
    assert.equal((await count(viewer, p, shop, 8, 10)).status, 403, 'seeing the Inventory page is not enough');
    const r = expectStatus(await count(counter, p, shop, 8, 10), 201, 'count');
    assert.match(r.message, /10 → 8/);
    assert.equal((await goods(counter, { location: shop.id, search: p.name })).goods[0].quantity, 8);
    const m = (await srv.db.query(`SELECT delta, reason, adjust_reason, adjust_reason_key, note FROM stock_movements WHERE product_id = $1 ORDER BY created_at DESC LIMIT 1`, [p.id])).rows[0];
    assert.deepEqual([m.delta, m.reason, m.adjust_reason, m.adjust_reason_key, m.note], [-2, 'adjustment', 'Damaged', 'damaged', 'fell off the shelf']);
  });

  test('a reason from the list and a note are required, and a count is never below zero', async () => {
    const p = await product({}, [shop, 2]);
    assert.equal((await count(admin, p, shop, 1, 2, { reasonKey: '' })).body.errors['lines.0.reasonKey'], 'Choose a reason');
    assert.equal((await count(admin, p, shop, 1, 2, { reasonKey: 'lost in space' })).body.errors['lines.0.reasonKey'], 'Choose a reason from the list');
    assert.equal((await count(admin, p, shop, 1, 2, { note: '  ' })).body.errors['lines.0.note'], 'Add a note: say what happened');
    assert.equal((await count(admin, p, shop, -1, 2)).status, 422);
    assert.equal((await goods(admin, { location: shop.id, search: p.name })).goods[0].quantity, 2);
  });

  test('a count typed against a qty that changed meanwhile saves nothing and answers the new qty', async () => {
    const p = await product({}, [shop, 6]);
    await fx.countAt(admin, p.id, shop.id, 4);
    const r = await count(admin, p, shop, 5, 6);
    assert.equal(r.status, 409);
    assert.deepEqual(r.body.changed.map((c) => [c.productId, c.locationId, c.quantity]), [[p.id, shop.id, 4]]);
    assert.equal((await goods(admin, { location: shop.id, search: p.name })).goods[0].quantity, 4);
  });

  test('staff tied to a location change qty there only', async () => {
    const p = await product({}, [shop, 5], [wh, 5]);
    const tied = await fx.staff(admin, srv.url, { inventory: { view: true }, stock_adjustments: { create: true } });
    await tie(tied, shop);
    assert.equal((await count(tied, p, wh, 6, 5)).status, 403);
    expectStatus(await count(tied, p, shop, 6, 5), 201, 'own location');
    assert.equal((await goods(tied, { search: p.name })).goods[0].quantity, 6);
  });
});

describe('changing a price from the list', () => {
  test('with one price everywhere it changes the product\'s price, for every location', async () => {
    const p = await product({ price: 10 }, [shop, 2], [wh, 2]);
    const r = expectStatus(await setPrice(admin, p, { target: 'product', locationId: shop.id, prices: { selling_price: 12.5 } }), 200, 'price');
    assert.equal(r.message, `Price of ${p.name} saved for every location`);
    assert.deepEqual(await stored(p), { selling_price: 12.5, top_customer_price: 10, jobber_price: 10 }, 'the levels not sent stay');
    assert.equal(await ownRow(p, shop), null);
    assert.equal((await goods(admin, { location: wh.id, search: p.name })).goods[0].price, 12.5);
  });

  test('needs Products edit as well as the Inventory right', async () => {
    const p = await product({ price: 10 });
    const viewer = await fx.staff(admin, srv.url, { inventory: { view: true }, products: { view: true } });
    const editor = await fx.staff(admin, srv.url, { inventory: { view: true }, products: { view: true, edit: true } });
    assert.equal((await setPrice(viewer, p, { target: 'product', prices: { selling_price: 11 } })).status, 403);
    expectStatus(await setPrice(editor, p, { target: 'product', prices: { selling_price: 11 } }), 200, 'editor');
    assert.equal((await stored(p)).selling_price, 11);
  });

  test('a price must be a number of zero or more; the product\'s price can\'t be blank', async () => {
    const p = await product({ price: 10 });
    assert.equal((await setPrice(admin, p, { target: 'product', prices: { selling_price: -1 } })).body.errors['prices.selling_price'], "A price can't be negative");
    assert.equal((await setPrice(admin, p, { target: 'product', prices: { selling_price: '' } })).body.errors['prices.selling_price'], 'Type a price');
    assert.equal((await setPrice(admin, p, { target: 'product', prices: {} })).status, 422);
    assert.equal((await setPrice(admin, { id: '00000000-0000-4000-8000-000000000000' }, { target: 'product', prices: { selling_price: 1 } })).status, 404);
    assert.equal((await stored(p)).selling_price, 10);
  });

  describe('with prices per location on', () => {
    before(() => settings({ pricesPerLocation: true }));
    after(() => settings({ pricesPerLocation: false }));

    test('at a selling location it sets that location\'s own price; the product\'s price and other locations stay', async () => {
      const p = await product({ price: 10, cost: 4 }, [shop, 3], [main, 3]);
      const was = await cards();
      const r = expectStatus(await setPrice(admin, p, { target: 'location', locationId: shop.id, prices: { selling_price: 12, jobber_price: 9 } }), 200, 'own price');
      assert.equal(r.message, `Price of ${p.name} at Inv Shop saved`);
      assert.deepEqual(r.data.prices, { selling_price: { product: 10, own: 12 }, top_customer_price: { product: 10, own: null }, jobber_price: { product: 10, own: 9 } });
      assert.deepEqual(await stored(p), { selling_price: 10, top_customer_price: 10, jobber_price: 10 });
      assert.deepEqual(await ownRow(p, shop), { selling_price: 12, top_customer_price: null, jobber_price: 9 });
      const here = await goods(admin, { location: shop.id, search: p.name });
      assert.equal(here.location.ownPrices, true);
      assert.deepEqual([here.goods[0].price, here.goods[0].retailValue, here.goods[0].costValue], [12, 36, 12]);
      assert.deepEqual(here.goods[0].prices.selling_price, { product: 10, own: 12 });
      assert.equal((await goods(admin, { location: main.id, search: p.name })).goods[0].price, 10);
      const lot = (await goods(admin, { search: p.name })).goods[0];
      assert.deepEqual([lot.price, lot.retailValue], [10, 66], 'the lot values each location at its own price');
      const now = await cards();
      assert.equal(now.of(shop).retailValue - was.of(shop).retailValue, 6, 'the card follows: 3 units, 2.00 dearer');
      assert.equal(now.of(null).retailValue - was.of(null).retailValue, 6);
      assert.equal(now.of(main).retailValue, was.of(main).retailValue);
      assert.equal(now.of(shop).costValue, was.of(shop).costValue);
    });

    test('the Inventory, Low stock and Out of stock reports value each location at its own price, as the page does, for the admin and for staff tied to the shop', async () => {
      const own = await fx.category(admin);
      const dear = await product({ price: 10, cost: 4, categoryId: own.id }, [shop, 10], [wh, 2]);
      await product({ price: 50, cost: 4, categoryId: own.id }, [shop, 4]);
      const last = await product({ price: 10, cost: 4, categoryId: own.id }, [shop, 1]);
      // sold out at the shop, which has stocked it
      const none = await product({ price: 10, cost: 4, categoryId: own.id }, [shop, 2], [shop, 0], [wh, 1]);
      for (const [p, price] of [[dear, 15], [last, 20], [none, 30]]) {
        expectStatus(await setPrice(admin, p, { target: 'location', locationId: shop.id, prices: { selling_price: price } }), 200, 'own price');
      }
      const tied = await fx.staff(admin, srv.url, {
        inventory: { view: true }, reports: { view: true }, report_inventory: { view: true }, report_low_stock: { view: true }, report_out_of_stock: { view: true },
      });
      await tie(tied, shop);
      const report = async (api, type, q = {}) => expectStatus(await api.get('/reports/view', { type, categoryId: own.id, ...q }), 200, type).data;
      const selling = (r) => r.summary.find((x) => x.label === 'Stock Value (Selling)').value;
      const priceOf = (r, p) => r.rows.find((x) => x.name === p.name)?.selling;
      // what the page says the same goods are worth
      const onPage = async (api, q = {}) => (await goods(api, { category: own.id, ...q })).goods.reduce((a, g) => a + g.retailValue, 0);

      // the shop: 10 at 15.00, 4 at 50.00 and 1 at 20.00; the warehouse: 2 and 1 at the product's 10.00
      const all = await report(admin, 'inventory');
      assert.equal(selling(all), '$400.00');
      assert.equal(await onPage(admin), 400);
      assert.equal(priceOf(all, dear), '$10.00', "over every location the row keeps the product's price");
      const atShop = await report(admin, 'inventory', { locationId: shop.id });
      assert.equal(selling(atShop), '$370.00');
      assert.equal(await onPage(admin, { location: shop.id }), 370);
      assert.deepEqual([priceOf(atShop, dear), priceOf(atShop, last)], ['$15.00', '$20.00'], 'at the shop the row shows the price that applies there');
      const atWh = await report(admin, 'inventory', { locationId: wh.id });
      assert.deepEqual([selling(atWh), priceOf(atWh, dear)], ['$30.00', '$10.00'], "a warehouse that does not sell is valued at the product's price");
      assert.equal(await onPage(admin, { location: wh.id }), 30);

      const mine = await report(tied, 'inventory');
      assert.deepEqual([selling(mine), priceOf(mine, dear)], ['$370.00', '$15.00'], 'tied staff get the shop, whatever they ask for');
      assert.equal(selling(await report(tied, 'inventory', { locationId: wh.id })), '$370.00');
      assert.equal(await onPage(tied), 370);

      // Low stock and Out of stock share the figures
      const low = await report(admin, 'low-stock', { threshold: 1 });
      assert.deepEqual([low.rows.map((x) => x.name).sort(), selling(low)], [[last.name, none.name].sort(), '$30.00'], 'low at any location: 1 at the shop at 20.00, 1 at the warehouse at 10.00');
      for (const api of [admin, tied]) {
        const lowHere = await report(api, 'low-stock', { threshold: 1, locationId: shop.id });
        assert.deepEqual([lowHere.rows.map((x) => x.name), selling(lowHere), priceOf(lowHere, last)], [[last.name], '$20.00', '$20.00']);
        const out = await report(api, 'out-of-stock', { locationId: shop.id });
        assert.deepEqual([out.rows.map((x) => x.name), selling(out), priceOf(out, none)], [[none.name], '$0.00', '$30.00']);
      }

      // with the setting off the location's rows are kept and not read
      await settings({ pricesPerLocation: false });
      try {
        assert.equal(selling(await report(admin, 'inventory')), '$340.00');
        const plain = await report(tied, 'inventory');
        assert.deepEqual([selling(plain), priceOf(plain, dear)], ['$310.00', '$10.00']);
        assert.equal(await onPage(tied), 310);
      } finally {
        await settings({ pricesPerLocation: true });
      }
    });

    test('a blank level goes back to the product\'s price; all blank removes the location\'s row', async () => {
      const p = await product({ price: 10 }, [shop, 1]);
      expectStatus(await setPrice(admin, p, { target: 'location', locationId: shop.id, prices: { selling_price: 12, jobber_price: 9 } }), 200);
      expectStatus(await setPrice(admin, p, { target: 'location', locationId: shop.id, prices: { selling_price: '' } }), 200);
      assert.deepEqual(await ownRow(p, shop), { selling_price: null, top_customer_price: null, jobber_price: 9 });
      assert.equal((await goods(admin, { location: shop.id, search: p.name })).goods[0].price, 10);
      expectStatus(await setPrice(admin, p, { target: 'location', locationId: shop.id, prices: { jobber_price: null } }), 200);
      assert.equal(await ownRow(p, shop), null);
    });

    test('a warehouse that does not sell has no prices of its own: the product\'s price applies and is what changes', async () => {
      const p = await product({ price: 10 }, [wh, 2]);
      assert.equal((await goods(admin, { location: wh.id, search: p.name })).location.ownPrices, false);
      const wrong = await setPrice(admin, p, { target: 'location', locationId: wh.id, prices: { selling_price: 15 } });
      assert.equal(wrong.status, 409);
      assert.match(wrong.message, /Inv Warehouse has no prices of its own now: this would change the price everywhere/);
      assert.equal(await ownRow(p, wh), null);
      expectStatus(await setPrice(admin, p, { target: 'product', locationId: wh.id, prices: { selling_price: 15 } }), 200);
      assert.equal((await stored(p)).selling_price, 15);
    });

    test('a screen that still means the product\'s price is told the location has its own now', async () => {
      const p = await product({ price: 10 });
      const r = await setPrice(admin, p, { target: 'product', locationId: shop.id, prices: { selling_price: 15 } });
      assert.equal(r.status, 409);
      assert.equal(r.message, 'Inv Shop has its own prices now. Reload the page.');
      assert.equal((await stored(p)).selling_price, 10);
    });

    test('staff tied to a location set only its prices; the lot edits the product\'s price', async () => {
      const p = await product({ price: 10 });
      const other = await location({ name: `Inv Other Shop ${seq}`, type: 'shop' });
      const tied = await fx.staff(admin, srv.url, { inventory: { view: true }, products: { view: true, edit: true } });
      await tie(tied, shop);
      const r = await setPrice(tied, p, { target: 'location', locationId: other.id, prices: { selling_price: 1 } });
      assert.equal(r.status, 403);
      assert.equal(r.message, "You can only change your own location's prices");
      expectStatus(await setPrice(tied, p, { target: 'location', locationId: shop.id, prices: { selling_price: 11 } }), 200, 'own');
      expectStatus(await setPrice(admin, p, { target: 'product', prices: { selling_price: 13 } }), 200, 'from the lot');
      assert.equal((await stored(p)).selling_price, 13);
      assert.equal((await ownRow(p, shop)).selling_price, 11);
    });

    test('turned off again, the locations\' prices stay stored but nothing reads them', async () => {
      const p = await product({ price: 10 }, [shop, 2]);
      expectStatus(await setPrice(admin, p, { target: 'location', locationId: shop.id, prices: { selling_price: 20 } }), 200);
      await settings({ pricesPerLocation: false });
      try {
        const here = await goods(admin, { location: shop.id, search: p.name });
        assert.deepEqual([here.location.ownPrices, here.goods[0].price, here.goods[0].retailValue], [false, 10, 20]);
        const stale = await setPrice(admin, p, { target: 'location', locationId: shop.id, prices: { selling_price: 30 } });
        assert.equal(stale.status, 409);
        assert.equal((await ownRow(p, shop)).selling_price, 20);
      } finally {
        await settings({ pricesPerLocation: true });
      }
    });
  });
});

describe('the minimum price on the goods list', () => {
  test('each row carries its minimum (cost + the category margin) with "See cost prices", and not without', async () => {
    const margin = await fx.category(admin);
    expectStatus(await admin.put(`/categories/${margin.id}`, { name: margin.name, status: true, minMarginPercent: 25 }), 200, 'margin');
    const p = await product({ price: 9, cost: 8, categoryId: margin.id }, [shop, 2]);
    const plain = await product({ price: 9, cost: 8 }, [shop, 2]);
    const of = async (api, x) => (await goods(api, { location: shop.id, search: x.name })).goods[0];
    assert.equal((await of(admin, p)).minimum, 10);
    assert.equal((await of(admin, plain)).minimum, 8, 'no margin: the cost itself');
    const rights = { inventory: { view: true }, products: { view: true, edit: true } };
    const withCost = await fx.staff(admin, srv.url, rights);
    assert.deepEqual([(await of(withCost, p)).minimum, (await of(withCost, p)).cost], [10, 8]);
    const noCost = await of(await fx.staff(admin, srv.url, { ...rights, product_cost: {} }), p);
    assert.deepEqual([noCost.minimum, noCost.cost, noCost.costValue, noCost.price], [undefined, undefined, undefined, 9]);
  });
});

describe('prices per location on invoices and quotations', () => {
  // staff who may not change prices: each line must be the price the app sets by itself
  const SELLER = { invoices: { create: true }, invoices_unpaid: { view: true, edit: true }, quotations: { view: true, create: true, edit: true }, invoice_history: { view: true } };
  let seller; // not tied: sells from the location named
  let atShop; // tied to the shop
  const bill = (api, p, rate, extra = {}) => api.post('/invoices', {
    invoiceDate: today(), customerName: 'Walk-in', customerId: null, priceLevel: 'selling', items: [{ productId: p.id, quantity: 1, rate }], payment: { isNotPaid: true }, ...extra,
  });
  const quote = (api, p, rate, extra = {}) => api.post('/quotations', {
    quoteDate: today(), customerName: 'Quote Walk-in', customerId: null, priceLevel: 'selling', items: [{ productId: p.id, quantity: 1, rate }], ...extra,
  });
  const own = (p, loc, prices) => setPrice(admin, p, { target: 'location', locationId: loc.id, prices }).then((r) => expectStatus(r, 200, 'own price'));

  before(async () => {
    await settings({ pricesPerLocation: true });
    seller = await fx.staff(admin, srv.url, SELLER);
    atShop = await fx.staff(admin, srv.url, SELLER);
    await tie(atShop, shop);
  });
  after(() => settings({ pricesPerLocation: false }));

  test('an invoice is priced from the location it sells from; another location keeps the product\'s price', async () => {
    const p = await product({ price: 10 }, [shop, 5], [main, 5]);
    await own(p, shop, { selling_price: 12 });
    const refused = await bill(seller, p, 10, { locationId: shop.id });
    assert.equal(refused.status, 422);
    assert.match(refused.body.errors['items.0.rate'], /is 12\.00/);
    const inv = expectStatus(await bill(seller, p, 12, { locationId: shop.id }), 201, 'at the shop').data;
    assert.deepEqual([inv.total, inv.items[0].listPrice], [12, 12]);
    expectStatus(await bill(seller, p, 10, { locationId: main.id }), 201, 'at the default location');
    assert.equal((await bill(seller, p, 12, { locationId: main.id })).status, 422);
    expectStatus(await bill(atShop, p, 12), 201, 'staff tied to the shop sell at its price');
  });

  test('a level the location leaves empty falls back to the product\'s price at that level', async () => {
    const p = await fx.product(admin, { name: `Inv levels ${seq++}`, price: 10, quantity: 0, categoryId: cat.id });
    await srv.db.query(`UPDATE products SET jobber_price = 7 WHERE id = $1`, [p.id]);
    await fx.countAt(admin, p.id, shop.id, 5);
    await own(p, shop, { selling_price: 12 });
    const jobber = await fx.customer(admin);
    expectStatus(await admin.put(`/customers/${jobber.id}`, { name: jobber.name, priceLevel: 'jobber' }), 200, 'level');
    const to = { customerId: jobber.id, customerName: jobber.name, priceLevel: 'jobber', locationId: shop.id };
    expectStatus(await bill(seller, p, 7, to), 201, "the product's jobber price");
    await own(p, shop, { jobber_price: 8.5 });
    assert.equal((await bill(seller, p, 7, to)).status, 422);
    expectStatus(await bill(seller, p, 8.5, to), 201, "the location's jobber price");
  });

  test('the customer\'s own price still wins over the location\'s', async () => {
    const p = await product({ price: 10 }, [shop, 5]);
    await own(p, shop, { selling_price: 12 });
    const c = await fx.customer(admin);
    expectStatus(await admin.put(`/customers/${c.id}/prices`, { productId: p.id, price: 9 }), 200, 'customer price');
    const to = { customerId: c.id, customerName: c.name, locationId: shop.id };
    assert.equal((await bill(seller, p, 12, to)).status, 422);
    expectStatus(await bill(seller, p, 9, to), 201, 'their own price');
  });

  test('an edit keeps the invoice\'s location: its price there, not the editor\'s', async () => {
    const p = await product({ price: 10 }, [shop, 5]);
    const second = await product({ price: 20 }, [shop, 5]);
    await own(second, shop, { selling_price: 25 });
    const inv = expectStatus(await bill(seller, p, 10, { locationId: shop.id }), 201).data;
    const lines = (rate) => ({
      invoiceDate: today(), customerName: 'Walk-in', customerId: null, priceLevel: 'selling',
      items: [{ productId: p.id, quantity: 1, rate: 10 }, { productId: second.id, quantity: 1, rate }],
    });
    assert.equal((await seller.put(`/invoices/${inv.id}`, lines(20))).status, 422);
    expectStatus(await seller.put(`/invoices/${inv.id}`, lines(25)), 200, 'edit at the shop price');
  });

  test('a quotation is priced where its maker would sell from', async () => {
    const p = await product({ price: 10 }, [shop, 5]);
    await own(p, shop, { selling_price: 12 });
    assert.equal((await quote(atShop, p, 10)).status, 422, 'tied to the shop: its price');
    const q = expectStatus(await quote(atShop, p, 12), 201, 'shop price').data;
    assert.equal(q.items[0].listPrice, 12);
    expectStatus(await quote(seller, p, 10), 201, "not tied: the default sale location, which has no price of its own");
    assert.equal((await quote(seller, p, 12)).status, 422);
    await settings({ defaultSaleLocation: shop.id });
    try {
      expectStatus(await quote(seller, p, 12), 201, 'the default sale location is now the shop');
    } finally {
      await settings({ defaultSaleLocation: null });
    }
  });

  test('the minimum price is checked against the location\'s price: a shop priced below cost + margin needs approval there only', async () => {
    const p = await product({ price: 10, cost: 8 }, [shop, 5], [main, 5]);
    await own(p, shop, { selling_price: 7 });
    const low = await bill(seller, p, 7, { locationId: shop.id });
    assert.equal(low.status, 409);
    assert.equal(low.message, 'Below minimum price, needs approval');
    expectStatus(await bill(seller, p, 10, { locationId: main.id }), 201, "the product's price is above the minimum");
    assert.equal((await quote(atShop, p, 7)).status, 409, 'a quotation priced at the shop too');
    const held = expectStatus(await bill(seller, p, 7, { locationId: shop.id, belowMinimum: { pending: true, note: 'Shop price' } }), 201, 'held').data;
    assert.equal(held.status, 'pending_approval');
    await own(p, shop, { selling_price: 8 });
    expectStatus(await bill(seller, p, 8, { locationId: shop.id }), 201, 'at the minimum');
  });

  test('the screens get the location\'s own levels: the one named, else where the user would sell from', async () => {
    const p = await product({ price: 10 }, [shop, 1]);
    await own(p, shop, { selling_price: 12, jobber_price: 9 });
    const named = expectStatus(await seller.get('/inventory/prices', { location: shop.id }), 200).data;
    assert.deepEqual([named.locationId, named.prices[p.id]], [shop.id, { selling_price: 12, jobber_price: 9 }]);
    const fallback = expectStatus(await seller.get('/inventory/prices'), 200).data;
    assert.deepEqual([fallback.locationId, fallback.prices[p.id]], [main.id, undefined]);
    assert.equal((await atShop.get('/inventory/prices')).data.locationId, shop.id);
    const nobody = await fx.staff(admin, srv.url, { inventory: { view: true }, products: { view: true } });
    assert.equal((await nobody.get('/inventory/prices')).status, 403);
  });

  test('with the setting off every location sells at the product\'s price again', async () => {
    const p = await product({ price: 10 }, [shop, 5]);
    await own(p, shop, { selling_price: 12 });
    await settings({ pricesPerLocation: false });
    try {
      assert.equal((await bill(seller, p, 12, { locationId: shop.id })).status, 422);
      expectStatus(await bill(seller, p, 10, { locationId: shop.id }), 201, "the product's price");
      expectStatus(await quote(atShop, p, 10), 201, 'quotations too');
      assert.deepEqual((await seller.get('/inventory/prices', { location: shop.id })).data.prices, {});
    } finally {
      await settings({ pricesPerLocation: true });
    }
  });
});
