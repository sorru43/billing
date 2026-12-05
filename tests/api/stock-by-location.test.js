// Module 8 Stock by Location grid: quantities per location and the total, the low and refill filters,
// paging, the export, rights, and staff tied to a location seeing only their own column.
// Own database billing_autotest_stockgrid, port 3745.
import { test, before, after, describe } from 'node:test';
import assert from 'node:assert/strict';
import { startServer, Api, ADMIN, expectStatus } from '../lib/harness.js';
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
const grid = async (api, q) => expectStatus(await api.get('/stock', { limit: 100, ...q }), 200, 'grid').data;
const names = (g) => g.products.map((p) => p.name);
// the raw file: fetch's text() would drop the byte order mark
const csvOf = async (r) => Buffer.from(await r.res.arrayBuffer()).toString('utf8');

before(async () => {
  srv = await startServer({ name: 'billing_autotest_stockgrid', port: 3745 });
  admin = await new Api(srv.url).login(ADMIN.email, ADMIN.password);
  main = (await admin.get('/locations/options')).data.find((l) => l.isDefault);
  wh1 = await location('Grid WH One', 'warehouse');
  wh2 = await location('Grid WH Two', 'warehouse');
  shop = await location('Grid Shop', 'shop');
});
after(async () => {
  await srv?.stop();
});

describe('the grid', () => {
  test('one column per turned-on location, default first; each cell is that location; Total is the sum', async () => {
    const cat = await fx.category(admin);
    const a = await product('Grid Alpha', cat, [[wh1, 30], [shop, 4]]);
    await product('Grid Beta', cat, [[main, 7]]);
    const off = await location('Grid Closed', 'warehouse');
    expectStatus(await admin.patch(`/locations/${off.id}/status`, { status: false }), 200);
    const g = await grid(admin, { category: cat.id });
    assert.equal(g.stockLocation, null, 'every location');
    assert.equal(g.locations[0].id, main.id);
    assert.deepEqual(g.locations.map((l) => l.name).slice(1).sort(), ['Grid Shop', 'Grid WH One', 'Grid WH Two']);
    assert.deepEqual(names(g), ['Grid Alpha', 'Grid Beta']);
    const alpha = g.products[0];
    assert.equal(alpha.id, a.id);
    assert.deepEqual(alpha.stock, { [main.id]: 0, [wh1.id]: 30, [wh2.id]: 0, [shop.id]: 4 });
    assert.equal(alpha.total, 34);
    assert.equal(g.products[1].total, 7);
  });

  test('search by name or barcode, brand filter, and one location only', async () => {
    const cat = await fx.category(admin);
    const brand = expectStatus(await admin.post('/brands', { name: `Grid Brand ${Date.now()}` }), 201).data;
    await product('Grid Gamma', cat, [[wh1, 2]], { brand_id: brand.id, barcode: '777000111' });
    await product('Grid Delta', cat, [[wh1, 3]]);
    assert.deepEqual(names(await grid(admin, { category: cat.id, q: 'gamma' })), ['Grid Gamma']);
    assert.deepEqual(names(await grid(admin, { category: cat.id, q: '777000' })), ['Grid Gamma']);
    assert.deepEqual(names(await grid(admin, { brand: brand.id })), ['Grid Gamma']);
    const one = await grid(admin, { category: cat.id, location: wh1.id });
    assert.deepEqual(one.locations.map((l) => l.id), [wh1.id]);
    assert.deepEqual(one.products.map((p) => [p.name, p.stock[wh1.id], p.total]), [['Grid Delta', 3, 3], ['Grid Gamma', 2, 2]]);
  });

  test('pages on the server: limit, page and the full count', async () => {
    const cat = await fx.category(admin);
    for (const n of ['Grid Page A', 'Grid Page B', 'Grid Page C']) await product(n, cat);
    const p1 = await grid(admin, { category: cat.id, limit: 2, page: 1 });
    const p2 = await grid(admin, { category: cat.id, limit: 2, page: 2 });
    assert.deepEqual(names(p1), ['Grid Page A', 'Grid Page B']);
    assert.deepEqual(names(p2), ['Grid Page C']);
    assert.deepEqual(p1.pagination, { total: 3, page: 1, limit: 2, totalPages: 2 });
    const past = await grid(admin, { category: cat.id, limit: 2, page: 5 });
    assert.deepEqual([names(past), past.pagination.total], [[], 3], 'a page past the end still knows the count');
  });

  test('low: above zero and at or below the location\'s own alert level, else the product\'s', async () => {
    const cat = await fx.category(admin);
    const lowAtShop = await product('Grid Low Shop', cat, [[shop, 3], [wh1, 50]]); // default alert 5
    await product('Grid Plenty', cat, [[shop, 40]]);
    await product('Grid Empty', cat, [[wh1, 0]]); // zero is out of stock, not low
    const ownAlert = await product('Grid Own Alert', cat, [[wh2, 9]], { low_stock_alert: 10 });
    const locAlert = await product('Grid Loc Alert', cat, [[wh1, 20]]);
    await srv.db.query(`UPDATE product_stock SET low_stock_alert = 25 WHERE product_id = $1 AND location_id = $2`, [locAlert.id, wh1.id]);
    const g = await grid(admin, { category: cat.id, filter: 'low' });
    assert.deepEqual(names(g), ['Grid Loc Alert', 'Grid Low Shop', 'Grid Own Alert']);
    assert.deepEqual(g.products.find((p) => p.id === lowAtShop.id).low, [shop.id], 'the low cell is marked');
    assert.deepEqual(g.products.find((p) => p.id === ownAlert.id).low, [wh2.id]);
    // looking at one location: low there only
    assert.deepEqual(names(await grid(admin, { category: cat.id, filter: 'low', location: wh1.id })), ['Grid Loc Alert']);
  });

  test('refill: zero at a shop while a warehouse has some, with the shop and the fullest warehouse suggested', async () => {
    const cat = await fx.category(admin);
    // main (a shop) and Grid Shop both at zero; WH Two holds the most
    const both = await product('Grid Refill Both', cat, [[wh1, 5], [wh2, 12]]);
    // main has some, Grid Shop never had any
    const shopOnly = await product('Grid Refill Shop', cat, [[main, 6], [wh1, 8]]);
    await product('Grid Shops Full', cat, [[main, 1], [shop, 1], [wh1, 9]]);
    await product('Grid Nothing Spare', cat, [[shop, 2]]);
    const g = await grid(admin, { category: cat.id, filter: 'refill' });
    assert.deepEqual(names(g), ['Grid Refill Both', 'Grid Refill Shop']);
    assert.deepEqual(g.products.find((p) => p.id === both.id).refill,
      { fromLocationId: wh2.id, fromName: 'Grid WH Two', toLocationId: main.id, toName: main.name });
    assert.deepEqual(g.products.find((p) => p.id === shopOnly.id).refill,
      { fromLocationId: wh1.id, fromName: 'Grid WH One', toLocationId: shop.id, toName: 'Grid Shop' });
    // only the shop picked: what it needs
    const atShop = await grid(admin, { category: cat.id, filter: 'refill', location: shop.id });
    assert.deepEqual(names(atShop), ['Grid Refill Both', 'Grid Refill Shop']);
    assert.equal(atShop.products[0].refill.toLocationId, shop.id);
    assert.equal((await grid(admin, { category: cat.id })).products.every((p) => p.refill === null), true, 'no suggestion without the filter');
  });

  test('export: the filtered grid, every page, as a spreadsheet Excel opens', async () => {
    const cat = await fx.category(admin);
    await product('Grid Export "Quoted", Item', cat, [[wh1, 11], [shop, 2]]);
    await product('Grid Export Other', cat, [[wh2, 1]]);
    const r = await admin.get('/stock/export', { category: cat.id, q: 'quoted', limit: 1 });
    assert.equal(r.status, 200);
    assert.match(r.headers.get('content-type'), /text\/csv/);
    assert.match(r.headers.get('content-disposition'), /attachment; filename="stock-by-location-\d{4}-\d{2}-\d{2}\.csv"/);
    const text = await csvOf(r);
    assert.equal(text.charCodeAt(0), 0xfeff);
    const lines = text.slice(1).split('\n');
    assert.equal(lines.length, 2);
    assert.equal(lines[0], `Product,Barcode,Category,Brand,${main.name},Grid Shop,Grid WH One,Grid WH Two,Total`);
    assert.match(lines[1], /^"Grid Export ""Quoted"", Item",,[^,]+,,0,2,11,0,13$/);
  });

  test('export: a count below zero stays a number; text that starts like a formula is still quoted', async () => {
    const cat = await fx.category(admin);
    // below zero: sold at the shop before the stock was received (an adjustment can't go below zero)
    const p = await product('-Grid Oversold', cat, [[wh1, 5]]);
    await srv.db.query(`INSERT INTO product_stock (product_id, location_id, quantity) VALUES ($1, $2, -2)`, [p.id, shop.id]);
    await srv.db.query(`UPDATE products SET quantity = quantity - 2 WHERE id = $1`, [p.id]);
    const lines = (await csvOf(await admin.get('/stock/export', { category: cat.id }))).slice(1).split('\n');
    assert.match(lines[1], /^'-Grid Oversold,,[^,]+,,0,-2,5,0,3$/);
  });
});

describe('who may see the grid', () => {
  test('403 without the Stock by location right; with it the grid and the location list open', async () => {
    const other = await fx.staff(admin, srv.url, { products: { view: true }, transfers: { view: true, create: true } });
    assert.equal((await other.get('/stock')).status, 403);
    assert.equal((await other.get('/stock/export')).status, 403);
    const viewer = await fx.staff(admin, srv.url, { stock_locations: { view: true } });
    assert.equal((await viewer.get('/stock')).status, 200);
    assert.equal((await viewer.get('/locations/options')).status, 200, 'it may list the locations to filter by');
  });

  test('staff tied to a location see only its column, even when asking for another', async () => {
    const cat = await fx.category(admin);
    await product('Grid Mine', cat, [[shop, 2], [wh1, 40]]);
    await product('Grid Not Here', cat, [[wh1, 3]]);
    const staff = await fx.staff(admin, srv.url, { stock_locations: { view: true } });
    await srv.db.query(`UPDATE users SET location_id = $1 WHERE username = $2`, [shop.id, staff.username]);
    for (const q of [{ category: cat.id }, { category: cat.id, location: wh1.id }]) {
      const g = await grid(staff, q);
      assert.deepEqual(g.stockLocation, { id: shop.id, name: 'Grid Shop' }, 'the server says whose stock this is');
      assert.deepEqual(g.locations.map((l) => l.id), [shop.id]);
      assert.deepEqual(g.products.map((p) => [p.name, p.stock, p.total]), [['Grid Mine', { [shop.id]: 2 }, 2], ['Grid Not Here', { [shop.id]: 0 }, 0]]);
    }
    assert.deepEqual(names(await grid(staff, { category: cat.id, filter: 'low' })), ['Grid Mine']);
    // refill into their shop: Grid Not Here (zero at the shop, 3 at WH One)
    const refill = await grid(staff, { category: cat.id, filter: 'refill' });
    assert.deepEqual(names(refill), ['Grid Not Here']);
    assert.equal(refill.products[0].refill.toLocationId, shop.id);
    const csv = await csvOf(await staff.get('/stock/export', { category: cat.id }));
    assert.equal(csv.slice(1).split('\n')[0], 'Product,Barcode,Category,Brand,Grid Shop,Total');
  });

  test('billing staff tied to a shop see every column once staff may see all locations; a manager still only theirs', async () => {
    const cat = await fx.category(admin);
    await product('Grid Wide', cat, [[shop, 1], [wh1, 5]]);
    const cashier = await fx.staff(admin, srv.url, { stock_locations: { view: true }, invoices: { view: true, create: true } });
    const viewer = await fx.staff(admin, srv.url, { stock_locations: { view: true } });
    for (const u of [cashier, viewer]) await srv.db.query(`UPDATE users SET location_id = $1 WHERE username = $2`, [shop.id, u.username]);
    assert.deepEqual((await grid(cashier, { category: cat.id })).locations.map((l) => l.id), [shop.id], 'off by default');
    expectStatus(await admin.put('/settings/inventory', { staffSeeAllLocations: true }), 200);
    try {
      const g = await grid(cashier, { category: cat.id });
      assert.ok(g.locations.length > 1);
      assert.equal(g.products[0].total, 6);
      assert.deepEqual((await grid(viewer, { category: cat.id })).locations.map((l) => l.id), [shop.id]);
    } finally {
      expectStatus(await admin.put('/settings/inventory', { staffSeeAllLocations: false }), 200);
    }
  });

  test('the transfer screen\'s own stock lookup still answers as before', async () => {
    const cat = await fx.category(admin);
    const p = await product('Grid Lookup', cat, [[wh1, 6]]);
    assert.deepEqual((await admin.get('/transfers/stock', { locationId: wh1.id, ids: p.id })).data, { [p.id]: 6 });
  });
});
