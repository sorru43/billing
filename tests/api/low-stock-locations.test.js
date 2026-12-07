// Low stock per location (REQ-16): a product is low when it is low at any location (that location's
// alert level, else the product's), and the low-stock lists (the purchase order picker, the dashboard, the
// Low stock report on screen and by email) show a column per location beside the total. Someone who sees
// one location gets that location alone.
// Own database billing_autotest_low_locations, port 3753, with a fake SMTP server for the emailed report.
import { test, before, after, describe } from 'node:test';
import assert from 'node:assert/strict';
import { startServer, Api, ADMIN, expectStatus } from '../lib/harness.js';
import * as fx from '../lib/fixtures.js';
import { fakeSmtp, smtpEnv, attachmentBytes } from '../lib/smtp.js';
import { pdfPages } from '../lib/pdf.js';

let srv;
let smtp;
let admin;
let main; // the default location (a shop)
let wh;
let shop;
let cat;
const made = {};

const location = async (code, name, type) => expectStatus(await admin.post('/locations', { code, name, type, canSell: true }), 201, 'location').data;
// a product with the given units per location ([[loc, n], ...]); alert: the product's own level
const product = async (name, counts = [], alert = null) => {
  const p = await fx.product(admin, { name, cost: 5, quantity: 0, categoryId: cat.id });
  if (alert != null) {
    expectStatus(await admin.put(`/products/${p.id}`, {
      name, cost: 4, selling_price: 10, top_customer_price: 10, jobber_price: 10, category_id: cat.id, low_stock_alert: alert,
    }), 200, 'alert');
  }
  for (const [loc, n] of counts) await fx.countAt(admin, p.id, loc.id, n);
  made[name] = p.id;
  return p.id;
};
const alertAt = async (productId, loc, level) => expectStatus(await admin.put(`/products/${productId}/stock/${loc.id}`, { lowStockAlert: level }), 200, 'location alert');
const reorder = async (api = admin, q = {}) => expectStatus(await api.get('/products/low-stock', { category: cat.id, ...q }), 200, 'reorder list').data;
const names = (list) => list.products.map((p) => p.name).sort();
const view = async (q, api = admin) => expectStatus(await api.get('/reports/view', { type: 'low-stock', categoryId: cat.id, ...q }), 200, 'low stock report').data;
const tie = (api, loc) => srv.db.query(`UPDATE users SET location_id = $1 WHERE username = $2`, [loc.id, api.username]);

before(async () => {
  smtp = await fakeSmtp();
  srv = await startServer({ name: 'billing_autotest_low_locations', port: 3753, env: smtpEnv(smtp) });
  admin = await new Api(srv.url).login(ADMIN.email, ADMIN.password);
  main = (await admin.get('/locations/options')).data.find((l) => l.isDefault);
  wh = await location('LOWWH', 'Low Warehouse', 'warehouse');
  shop = await location('LOWSHOP', 'Low Shop', 'shop');
  const closed = await location('LOWOFF', 'Low Closed', 'warehouse');
  cat = await fx.category(admin, 'Low Per Location');

  await product('Low A at the warehouse only', [[wh, 3], [shop, 50]]);
  await product('Low B plenty everywhere', [[wh, 20], [shop, 20]]);
  // the shop's own level is above the product's
  await alertAt(await product('Low C under the shop level', [[wh, 100], [shop, 20]]), shop, 30);
  // the shop's own level is below the product's: 4 is fine there, though under the product's 10
  await alertAt(await product('Low D over the shop level', [[shop, 4]], 10), shop, 2);
  await product('Low E never stocked');
  const f = await product('Low F sold out at the shop', [[wh, 50], [shop, 6]]);
  await fx.countAt(admin, f, shop.id, 0, 'All sold');
  await product('Low G never at the shop', [[wh, 50]]);
  await product('Low H low at a closed location', [[wh, 50], [closed, 2]]);
  expectStatus(await admin.patch(`/locations/${closed.id}/status`, { status: false }), 200, 'turn off');
});
after(async () => {
  await srv?.stop();
  smtp?.server.close();
});

describe('the purchase order picker', () => {
  test('lists a product that is low at any location, by that location\'s alert level, else the product\'s', async () => {
    const list = await reorder();
    assert.deepEqual(names(list), [
      'Low A at the warehouse only', 'Low C under the shop level', 'Low E never stocked', 'Low F sold out at the shop',
    ]);
    assert.deepEqual(list.locations, [{ id: main.id, name: main.name }, { id: shop.id, name: 'Low Shop' }, { id: wh.id, name: 'Low Warehouse' }], 'the turned-on locations, default first');
    assert.equal(list.stockLocation, null);
  });

  test('each product comes with every location\'s count and alert level beside the total, where it is low and where to reorder', async () => {
    const by = Object.fromEntries((await reorder()).products.map((p) => [p.name, p]));
    const a = by['Low A at the warehouse only'];
    assert.equal(a.quantity, 53, 'the total');
    assert.deepEqual(a.stock, { [main.id]: 0, [shop.id]: 50, [wh.id]: 3 });
    assert.deepEqual(a.alerts, { [main.id]: 5, [shop.id]: 5, [wh.id]: 5 });
    assert.deepEqual([a.low, a.reorder], [[wh.id], [wh.id]]);
    const c = by['Low C under the shop level'];
    assert.deepEqual([c.quantity, c.stock[shop.id], c.alerts[shop.id], c.alerts[wh.id], c.alertLevel], [120, 20, 30, 5, 5]);
    assert.deepEqual([c.low, c.reorder], [[shop.id], [shop.id]]);
    // zero is out of stock, not low, but an empty shelf that was stocked is still to reorder
    const f = by['Low F sold out at the shop'];
    assert.deepEqual([f.stock[shop.id], f.low, f.reorder], [0, [], [shop.id]]);
    const e = by['Low E never stocked'];
    assert.deepEqual([e.quantity, e.low, e.reorder], [0, [], []], 'out of stock everywhere, no location to name');
  });

  test('"All quantities" and "Less than" keep their lists and carry the same columns', async () => {
    const all = await reorder(admin, { show: 'all' });
    assert.equal(all.products.length, 8);
    const d = all.products.find((p) => p.name === 'Low D over the shop level');
    assert.deepEqual([d.quantity, d.alertLevel, d.stock[shop.id], d.alerts[shop.id], d.low], [4, 10, 4, 2, []]);
    assert.deepEqual(names(await reorder(admin, { show: 'below', below: 5 })), ['Low D over the shop level', 'Low E never stocked']);
  });

  test('staff tied to a location get its column alone and what is low there; billing staff who see every location get them all', async () => {
    const buyer = await fx.staff(admin, srv.url, { receiving: { view: true, create: true }, invoices: { view: true, create: true } });
    await tie(buyer, shop);
    const mine = await reorder(buyer);
    assert.deepEqual(mine.locations, [{ id: shop.id, name: 'Low Shop' }]);
    assert.deepEqual(mine.stockLocation, { id: shop.id, name: 'Low Shop' });
    assert.deepEqual(names(mine), ['Low C under the shop level', 'Low F sold out at the shop']);
    const c = mine.products.find((p) => p.name === 'Low C under the shop level');
    assert.deepEqual([c.quantity, c.alertLevel, c.stock, c.alerts], [20, 30, { [shop.id]: 20 }, { [shop.id]: 30 }], 'their count, no total and no other location');
    expectStatus(await admin.put('/settings/inventory', { staffSeeAllLocations: true }), 200);
    try {
      const wide = await reorder(buyer);
      assert.equal(wide.locations.length, 3);
      assert.equal(names(wide).length, 4);
    } finally {
      expectStatus(await admin.put('/settings/inventory', { staffSeeAllLocations: false }), 200);
    }
  });

  test('a Location Manager gets their location\'s column and no cost', async () => {
    const mgr = await fx.locationManager(admin, srv.url, wh);
    try {
      const list = await reorder(mgr);
      assert.deepEqual(list.locations, [{ id: wh.id, name: 'Low Warehouse' }]);
      assert.deepEqual(names(list), ['Low A at the warehouse only']);
      assert.deepEqual([list.products[0].quantity, list.products[0].stock, list.products[0].cost], [3, { [wh.id]: 3 }, undefined]);
    } finally {
      await mgr.restore();
    }
  });
});

describe('the dashboard', () => {
  test('counts a product as low when it is low at any location, and lists each location\'s count beside the total', async () => {
    const dash = expectStatus(await admin.get('/dashboard'), 200).data;
    assert.equal(dash.products.low_stock, 2, 'A (the warehouse) and C (the shop\'s own level); zero is out of stock, not low');
    assert.equal(dash.products.out_of_stock, 1, 'E');
    assert.deepEqual(dash.stockColumns, [{ id: main.id, name: main.name }, { id: shop.id, name: 'Low Shop' }, { id: wh.id, name: 'Low Warehouse' }]);
    assert.deepEqual(dash.lowStock.map((p) => [p.name, p.quantity, p.stock, p.low]), [
      ['Low A at the warehouse only', 53, { [main.id]: 0, [shop.id]: 50, [wh.id]: 3 }, [wh.id]],
      ['Low C under the shop level', 120, { [main.id]: 0, [shop.id]: 20, [wh.id]: 100 }, [shop.id]],
    ]);
  });

  test('staff tied to a location see their location\'s low stock in its column alone', async () => {
    const keeper = await fx.staff(admin, srv.url, { dashboard: { view: true }, products: { view: true } });
    await tie(keeper, wh);
    const dash = expectStatus(await keeper.get('/dashboard'), 200).data;
    assert.deepEqual(dash.stockColumns, [{ id: wh.id, name: 'Low Warehouse' }]);
    assert.equal(dash.products.low_stock, 1);
    assert.deepEqual(dash.lowStock.map((p) => [p.name, p.quantity, p.stock]), [['Low A at the warehouse only', 3, { [wh.id]: 3 }]]);
  });
});

describe('the Low stock report', () => {
  const row = (rep, name) => rep.rows.find((x) => x.name === name);

  test('with no location picked: products low at any location, a column per location and the total', async () => {
    const rep = await view({});
    assert.deepEqual(rep.rows.map((x) => x.name), ['Low A at the warehouse only', 'Low C under the shop level']);
    assert.deepEqual(rep.columns.map((c) => c.label), ['Product', 'Barcode', 'Category', main.name, 'Low Shop', 'Low Warehouse', 'Total', 'Cost', 'Selling', 'Stock Value']);
    const a = row(rep, 'Low A at the warehouse only');
    assert.deepEqual([a[`at_${main.id}`], a[`at_${shop.id}`], a[`at_${wh.id}`], a.qty, a.value], [0, 50, 3, 53, '$265.00']);
    assert.equal(rep.subtitle, 'Products at or below their own alert level at any location');
    assert.equal(rep.summary.find((s) => s.label === 'Units in Stock').value, 173);
  });

  test('a threshold applies at each location: 1 to that many units at any of them', async () => {
    const rep = await view({ threshold: 25 });
    assert.deepEqual(rep.rows.map((x) => x.name), [
      'Low A at the warehouse only', 'Low B plenty everywhere', 'Low C under the shop level', 'Low D over the shop level',
    ]);
    assert.equal(rep.subtitle, 'Products with 1–25 units left at any location');
  });

  test('with a location picked it is that location\'s count alone, as before', async () => {
    const rep = await view({ locationId: shop.id });
    assert.deepEqual(rep.rows.map((x) => [x.name, x.qty]), [['Low C under the shop level', 20]]);
    assert.deepEqual(rep.columns.map((c) => c.label), ['Product', 'Barcode', 'Category', 'Quantity', 'Cost', 'Selling', 'Stock Value']);
    assert.match(rep.subtitle, /at Low Shop$/);
  });

  test('staff tied to a location get their location\'s count alone, whatever is picked; a Location Manager without prices too', async () => {
    const rights = { reports: { view: true, create: true }, report_low_stock: { view: true, create: true } };
    const clerk = await fx.staff(admin, srv.url, rights);
    await tie(clerk, wh);
    for (const q of [{}, { locationId: shop.id }]) {
      const rep = await view(q, clerk);
      assert.deepEqual(rep.rows.map((x) => [x.name, x.qty]), [['Low A at the warehouse only', 3]]);
      assert.deepEqual(rep.columns.map((c) => c.label), ['Product', 'Barcode', 'Category', 'Quantity', 'Cost', 'Selling', 'Stock Value']);
    }
    const mgr = await fx.locationManager(admin, srv.url, shop, rights);
    try {
      const rep = await view({}, mgr);
      assert.deepEqual(rep.rows.map((x) => [x.name, x.qty]), [['Low C under the shop level', 20]]);
      assert.deepEqual(rep.columns.map((c) => c.label), ['Product', 'Barcode', 'Category', 'Quantity']);
    } finally {
      await mgr.restore();
    }
  });

  test('by email: the PDF and the CSV carry the column per location and the total', async () => {
    const sent = smtp.mails.length;
    expectStatus(await admin.post('/reports/send', { type: 'low-stock', categoryId: cat.id, to: 'owner@test.local' }), 200, 'send');
    assert.equal(smtp.mails.length, sent + 1);
    const raw = smtp.mails.at(-1);
    const csv = attachmentBytes(raw, /filename="?low-stock-report-.*\.csv/).toString('utf8').split('\n');
    assert.equal(csv[0], `Product,Barcode,Category,${main.name},Low Shop,Low Warehouse,Total,Cost,Selling,Stock Value`);
    assert.equal(csv[1], 'Low A at the warehouse only,,Low Per Location,0,50,3,53,$5.00,$10.00,$265.00');
    assert.equal(csv.length, 3, 'the heading and the two low products');
    const pdf = (await pdfPages(attachmentBytes(raw, /filename="?low-stock-report-.*\.pdf/))).map((pg) => pg.text).join('\n');
    assert.match(pdf, /at any location/);
    // a narrow column's heading wraps, so the names are matched across lines
    assert.match(pdf.replace(/\s+/g, ' '), /Product Barcode Category .*Low Low Total Cost Selling Stock Value .*Shop Warehouse Low A/);
    assert.match(pdf, /0 50 3 53 \$5\.00 \$10\.00 \$265\.00/);
  });

  test('a business with one location keeps the single Quantity column', async () => {
    for (const loc of [wh, shop]) expectStatus(await admin.patch(`/locations/${loc.id}/status`, { status: false }), 200, 'turn off');
    try {
      const p = await product('Low Z at the one location', [[main, 2]]);
      const rep = await view({});
      assert.deepEqual(rep.rows.map((x) => [x.name, x.qty]), [['Low Z at the one location', 2]]);
      assert.deepEqual(rep.columns.map((c) => c.label), ['Product', 'Barcode', 'Category', 'Quantity', 'Cost', 'Selling', 'Stock Value']);
      assert.equal(rep.subtitle, 'Products at or below their own alert level');
      const list = await reorder();
      assert.deepEqual(list.locations, [{ id: main.id, name: main.name }]);
      assert.ok(list.products.some((x) => x.id === p && x.quantity === 2));
      assert.ok(list.products.some((x) => x.name === 'Low E never stocked'), 'a product with no stock anywhere is still to reorder');
    } finally {
      for (const loc of [wh, shop]) expectStatus(await admin.patch(`/locations/${loc.id}/status`, { status: true }), 200, 'turn on');
    }
  });
});
