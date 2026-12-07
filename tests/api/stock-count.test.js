// Stock count by location (REQ-15): the new count of a product at a location with the difference, the
// reason from the list in Settings and the note, a stock take saved whole or not at all, counts checked
// against the stock at save time (also two at once), and who may count where.
// Own database billing_autotest_stock_count, port 3751.
import { test, before, after, describe } from 'node:test';
import assert from 'node:assert/strict';
import { startServer, Api, ADMIN, expectStatus, today } from '../lib/harness.js';
import * as fx from '../lib/fixtures.js';

let srv;
let admin;
let adminId;
let wh;
let shop;
let cat;

let seq = 0;
const location = async (extra = {}) => expectStatus(await admin.post('/locations', {
  code: `C${Date.now().toString(36).slice(-4)}${seq++}`.toUpperCase(), name: `Count Loc ${seq}`, type: 'warehouse', canSell: true, ...extra,
}), 201, 'location').data;
const SETUP = 'Set up for the test';
// a product with `n` units at `loc`
const product = async (n, loc, extra = {}) => {
  const name = extra.name || `Count product ${seq++}`;
  const id = (await fx.product(admin, { name, quantity: 0, categoryId: cat.id })).id;
  if (extra.barcode) {
    expectStatus(await admin.put(`/products/${id}`, {
      name, cost: 5, selling_price: 10, top_customer_price: 10, jobber_price: 10, category_id: cat.id, barcode: extra.barcode,
    }), 200, 'barcode');
  }
  if (n) await fx.countAt(admin, id, loc.id, n, SETUP);
  return { id, name };
};
const at = async (p, loc) =>
  (await srv.db.query(`SELECT quantity FROM product_stock WHERE product_id = $1 AND location_id = $2`, [p.id, loc.id])).rows[0]?.quantity ?? 0;
const total = async (p) => (await srv.db.query(`SELECT quantity FROM products WHERE id = $1`, [p.id])).rows[0].quantity;
const line = (p, loc, count, seen, reasonKey = 'count_correction', note = 'Counted on the shelf') => ({ productId: p.id, locationId: loc.id, count, seen, reasonKey, note });
const save = (api, ...lines) => api.post('/stock/count', { lines });
// the movements a test's counts wrote, not the count that set the product up
const written = async (...products) => (await srv.db.query(
  `SELECT product_id, location_id, delta, balance_after, adjust_reason, adjust_reason_key, note, user_id FROM stock_movements
    WHERE product_id = ANY($1::uuid[]) AND reason = 'adjustment' AND note <> $2 ORDER BY created_at, balance_after`,
  [products.map((p) => p.id), SETUP],
)).rows;
const sell = (p, loc, quantity) => admin.post('/invoices', {
  invoiceDate: today(), customerName: 'Count Walk-in', customerId: null, priceLevel: 'selling', locationId: loc.id,
  items: [{ productId: p.id, quantity, rate: 10 }], payment: { isNotPaid: true },
});
const tie = (api, loc) => srv.db.query(`UPDATE users SET location_id = $1 WHERE username = $2`, [loc.id, api.username]);

before(async () => {
  srv = await startServer({ name: 'billing_autotest_stock_count', port: 3751 });
  admin = await new Api(srv.url).login(ADMIN.email, ADMIN.password);
  adminId = (await srv.db.query(`SELECT id FROM users WHERE email = $1`, [ADMIN.email])).rows[0].id;
  cat = await fx.category(admin);
  wh = await location({ name: 'Count Warehouse' });
  shop = await location({ name: 'Count Shop', type: 'shop' });
});
after(async () => {
  await srv?.stop();
});

describe('counting one product', () => {
  test('the typed count becomes the stock there: the difference is one movement with the reason, the note and who', async () => {
    const p = await product(10, wh);
    const r = expectStatus(await save(admin, line(p, wh, 7, 10, 'damaged', '  Broken in the van  ')), 201, 'count down');
    assert.equal(r.message, `${p.name} at Count Warehouse: 10 → 7`);
    assert.deepEqual(r.data, { lines: [{ productId: p.id, name: p.name, locationId: wh.id, locationName: 'Count Warehouse', before: 10, quantity: 7, total: 7 }], moved: 1 });
    expectStatus(await save(admin, line(p, shop, 4, 0, 'count_correction', 'Found in the back room')), 201, 'a location that never had it');
    assert.equal(await at(p, wh), 7);
    assert.equal(await at(p, shop), 4);
    assert.equal(await total(p), 11);
    assert.deepEqual((await written(p)).map((m) => [m.location_id, m.delta, m.balance_after, m.adjust_reason, m.adjust_reason_key, m.note, m.user_id]), [
      [wh.id, -3, 7, 'Damaged', 'damaged', 'Broken in the van', adminId],
      [shop.id, 4, 4, 'Count correction', 'count_correction', 'Found in the back room', adminId],
    ]);
  });

  test('a count equal to the stock changes nothing, writes no movement and needs no reason or note', async () => {
    const p = await product(6, wh);
    const r = expectStatus(await save(admin, { productId: p.id, locationId: wh.id, count: 6, seen: 6 }), 200, 'the same number');
    assert.equal(r.message, `${p.name} at Count Warehouse: still 6, nothing changed`);
    assert.equal(r.data.moved, 0);
    assert.equal(await at(p, wh), 6);
    assert.deepEqual(await written(p), []);
  });

  test('a count that changes the stock needs a reason from the list and a note; "Other" needs its note like the rest', async () => {
    const p = await product(5, wh);
    const errors = async (reasonKey, note) => {
      const r = await save(admin, { productId: p.id, locationId: wh.id, count: 3, seen: 5, reasonKey, note });
      assert.equal(r.status, 422);
      return r.body.errors;
    };
    assert.deepEqual(await errors(undefined, undefined), { 'lines.0.reasonKey': 'Choose a reason', 'lines.0.note': 'Add a note: say what happened' });
    assert.deepEqual(await errors('other', ''), { 'lines.0.note': 'Add a note: say what happened' });
    assert.deepEqual(await errors('other', '   '), { 'lines.0.note': 'Add a note: say what happened' });
    assert.deepEqual(await errors('theft', ''), { 'lines.0.note': 'Add a note: say what happened' });
    assert.deepEqual(await errors('', 'Two missing'), { 'lines.0.reasonKey': 'Choose a reason' });
    assert.deepEqual(await errors('gone_missing', 'Two missing'), { 'lines.0.reasonKey': 'Choose a reason from the list' });
    assert.deepEqual(await errors('other', 'x'.repeat(501)), { 'lines.0.note': 'At most 500 characters' });
    assert.equal(await at(p, wh), 5);
    assert.deepEqual(await written(p), []);
    expectStatus(await save(admin, line(p, wh, 3, 5, 'other', 'Given to the food bank')), 201, 'Other with its note');
    assert.deepEqual((await written(p)).map((m) => [m.delta, m.adjust_reason, m.note]), [[-2, 'Other', 'Given to the food bank']]);
  });

  test('a count below zero, a fraction or not a number (true, "", "3 boxes") is refused; "7" as text counts', async () => {
    const p = await product(5, wh);
    for (const count of [-1, 1.5, true, false, '', '3 boxes', '-2', null, [2], { n: 1 }, 1e7]) {
      const r = await save(admin, line(p, wh, count, 5));
      assert.equal(r.status, 422, `${JSON.stringify(count)} is refused`);
      assert.ok(r.body.errors['lines.0.count'], JSON.stringify(count));
    }
    assert.equal(await at(p, wh), 5, 'true was not taken as 1');
    expectStatus(await save(admin, line(p, wh, '7', 5)), 201, 'a whole number typed as text');
    assert.equal(await at(p, wh), 7);
  });

  test('what the screen showed must come with the count; an unknown product, a turned-off location, the same product twice or no lines are refused', async () => {
    const p = await product(5, wh);
    const noSeen = await save(admin, { productId: p.id, locationId: wh.id, count: 4, reasonKey: 'theft', note: 'Gone' });
    assert.equal(noSeen.body.errors['lines.0.seen'], 'Reload the stock and count again');
    const ghost = await save(admin, line({ id: '00000000-0000-4000-8000-000000000000' }, wh, 1, 0));
    assert.equal(ghost.status, 422);
    assert.equal(ghost.body.errors['lines.0.productId'], 'This product no longer exists');
    const closed = await location({ name: 'Count Closed' });
    expectStatus(await admin.patch(`/locations/${closed.id}/status`, { status: false }), 200, 'turn off');
    assert.equal((await save(admin, line(p, closed, 1, 0))).body.errors['lines.0.locationId'], 'Choose a location that is turned on');
    assert.equal((await save(admin, line(p, wh, 4, 5), line(p, wh, 3, 5))).body.errors['lines.1.productId'], 'This product is on the list twice');
    assert.equal((await save(admin)).body.errors.lines, 'Add at least one product');
    assert.equal((await admin.post('/stock/count', {})).body.errors.lines, 'Add at least one product');
    assert.equal(await at(p, wh), 5);
    assert.deepEqual(await written(p), []);
  });
});

describe('a count against stock that changed meanwhile', () => {
  test('a sale since the screen was read: nothing is saved and the answer gives the stock now; counted again against it, it saves', async () => {
    const p = await product(12, shop);
    expectStatus(await sell(p, shop, 2), 201, 'a sale while counting');
    const r = await save(admin, line(p, shop, 11, 12, 'damaged', 'One broken'));
    assert.equal(r.status, 409);
    assert.equal(r.message, `The stock of ${p.name} at Count Shop changed to 10 meanwhile. Nothing was saved: check the count and save again.`);
    assert.deepEqual(r.body.changed, [{ line: 0, productId: p.id, locationId: shop.id, quantity: 10 }]);
    assert.equal(await at(p, shop), 10, 'the sale is not undone');
    assert.deepEqual(await written(p), []);
    expectStatus(await save(admin, line(p, shop, 9, 10, 'damaged', 'One broken')), 201, 'against the stock now');
    assert.equal(await at(p, shop), 9);
    assert.deepEqual((await written(p)).map((m) => [m.delta, m.balance_after]), [[-1, 9]]);
  });

  test('a line that only confirmed the stock is refused too once the stock has moved', async () => {
    const p = await product(8, shop);
    expectStatus(await sell(p, shop, 3), 201);
    const r = await save(admin, { productId: p.id, locationId: shop.id, count: 8, seen: 8 });
    assert.equal(r.status, 409, 'the 8 on the shelf was counted before the sale');
    assert.equal(await at(p, shop), 5);
  });

  test('two counts of the same product at the same time: one saves, the other is told the stock changed', async () => {
    const p = await product(5, wh);
    const results = await Promise.all([save(admin, line(p, wh, 1, 5, 'damaged', 'Broken')), save(admin, line(p, wh, 2, 5, 'theft', 'Stolen'))]);
    assert.deepEqual(results.map((x) => x.status).sort(), [201, 409]);
    const won = results.find((x) => x.status === 201).data.lines[0].quantity;
    assert.equal(await at(p, wh), won);
    assert.equal(await total(p), won);
    assert.equal((await written(p)).length, 1);
    assert.equal(results.find((x) => x.status === 409).body.changed[0].quantity, won);
  });

  test('a count and a sale at the same time never lose the sale', async () => {
    const p = await product(10, shop);
    const [count, sale] = await Promise.all([save(admin, line(p, shop, 6, 10, 'damaged', 'Four broken')), sell(p, shop, 3)]);
    assert.equal(sale.status, 201);
    // the count first: 6, then the sale takes 3; the sale first: the count is refused at 7
    assert.deepEqual([count.status, await at(p, shop)], count.status === 201 ? [201, 3] : [409, 7]);
    assert.equal(await total(p), await at(p, shop));
  });

  test('two stock takes listing the same products in opposite order at the same time: one saves whole, the other not at all', async () => {
    const a = await product(5, wh);
    const b = await product(5, wh);
    const results = await Promise.all([
      save(admin, line(a, wh, 4, 5), line(b, wh, 4, 5)),
      save(admin, line(b, wh, 3, 5), line(a, wh, 3, 5)),
    ]);
    assert.deepEqual(results.map((x) => x.status).sort(), [201, 409]);
    assert.equal(await at(a, wh), await at(b, wh), 'both lines of the take that won');
    assert.equal((await written(a, b)).length, 2);
  });
});

describe('a stock take', () => {
  test('several products saved with one Save: each line that differs is its own movement with its own reason and note', async () => {
    const a = await product(10, wh);
    const b = await product(4, wh);
    const same = await product(7, wh);
    const fresh = await product(0, wh);
    const r = expectStatus(await save(
      admin,
      line(a, wh, 8, 10, 'damaged', 'Two crushed'),
      line(b, wh, 6, 4, 'count_correction', 'Two behind the shelf'),
      { productId: same.id, locationId: wh.id, count: 7, seen: 7 },
      line(fresh, wh, 3, 0, 'other', 'Samples from the vendor'),
    ), 201, 'stock take');
    assert.equal(r.message, 'Stock take saved: 3 of 4 counts changed the stock');
    assert.equal(r.data.moved, 3);
    assert.deepEqual(r.data.lines.map((l) => [l.productId, l.before, l.quantity, l.total]), [[a.id, 10, 8, 8], [b.id, 4, 6, 6], [same.id, 7, 7, 7], [fresh.id, 0, 3, 3]]);
    assert.deepEqual([await at(a, wh), await at(b, wh), await at(same, wh), await at(fresh, wh)], [8, 6, 7, 3]);
    const moves = Object.fromEntries((await written(a, b, same, fresh)).map((m) => [m.product_id, [m.delta, m.balance_after, m.adjust_reason, m.note, m.user_id]]));
    assert.deepEqual(moves, {
      [a.id]: [-2, 8, 'Damaged', 'Two crushed', adminId],
      [b.id]: [2, 6, 'Count correction', 'Two behind the shelf', adminId],
      [fresh.id]: [3, 3, 'Other', 'Samples from the vendor', adminId],
    });
  });

  test('one bad line stops the whole take: a line whose stock changed, a missing note or a turned-off location saves nothing', async () => {
    const a = await product(10, shop);
    const b = await product(10, shop);
    const c = await product(10, shop);
    expectStatus(await sell(b, shop, 1), 201, 'a sale of the second product while counting');
    const moved = await save(admin, line(a, shop, 9, 10), line(b, shop, 8, 10), line(c, shop, 7, 10));
    assert.equal(moved.status, 409);
    assert.equal(moved.message, 'The stock of 1 product changed while you were counting. Nothing was saved: check the lines marked and save again.');
    assert.deepEqual(moved.body.changed, [{ line: 1, productId: b.id, locationId: shop.id, quantity: 9 }]);

    const noNote = await save(admin, line(a, shop, 9, 10), line(b, shop, 8, 9, 'theft', ''), line(c, shop, 7, 10));
    assert.equal(noNote.status, 422);
    assert.deepEqual(noNote.body.errors, { 'lines.1.note': 'Add a note: say what happened' });

    const closed = await location({ name: 'Count Take Closed' });
    expectStatus(await admin.patch(`/locations/${closed.id}/status`, { status: false }), 200);
    const off = await save(admin, line(a, shop, 9, 10), line(c, closed, 2, 0));
    assert.deepEqual(off.body.errors, { 'lines.1.locationId': 'Choose a location that is turned on' });

    assert.deepEqual([await at(a, shop), await at(b, shop), await at(c, shop)], [10, 9, 10], 'no line of any refused take was saved');
    assert.deepEqual(await written(a, b, c), []);
    expectStatus(await save(admin, line(a, shop, 9, 10), line(b, shop, 8, 9), line(c, shop, 7, 10)), 201, 'checked and saved again');
    assert.deepEqual([await at(a, shop), await at(b, shop), await at(c, shop)], [9, 8, 7]);
  });

  test('a movement that fails halfway rolls back the lines already written', async () => {
    const a = await product(5, wh);
    const b = await product(5, wh);
    // the second product's movement can't be written: its stock row refuses the new number
    await srv.db.query(`ALTER TABLE product_stock ADD CONSTRAINT count_test_block CHECK (product_id <> '${b.id}' OR quantity = 5) NOT VALID`);
    try {
      assert.equal((await save(admin, line(a, wh, 1, 5), line(b, wh, 1, 5))).status, 500);
    } finally {
      await srv.db.query(`ALTER TABLE product_stock DROP CONSTRAINT count_test_block`);
    }
    assert.deepEqual([await at(a, wh), await at(b, wh), await total(a), await total(b)], [5, 5, 5, 5]);
    assert.deepEqual(await written(a, b), []);
  });

  test('the products a stock take adds: by name or barcode with what the location holds; turned-off products are left out', async () => {
    const p = await product(9, wh, { name: `Count Findme ${seq++}`, barcode: '036000291452' });
    const gone = await product(2, wh, { name: `Count Findme Off ${seq++}` });
    expectStatus(await admin.patch(`/products/${gone.id}/status`, { status: false }), 200);
    const find = async (q, loc = wh) => expectStatus(await admin.get('/stock/count/products', { locationId: loc.id, q }), 200).data;
    assert.deepEqual(await find('count findme'), [{ id: p.id, name: p.name, barcode: '036000291452', quantity: 9, exact: false }]);
    assert.deepEqual((await find('036000291452')).map((x) => [x.id, x.exact]), [[p.id, true]]);
    assert.deepEqual((await find('0036000291452')).map((x) => [x.id, x.exact]), [[p.id, true]], 'the 13-digit form of the same code');
    assert.deepEqual((await find('count findme', shop)).map((x) => x.quantity), [0], 'what that location holds');
    assert.equal((await admin.get('/stock/count/products', { q: 'x' })).status, 422, 'a location is needed');
  });
});

describe('who may count', () => {
  test('needs Stock adjustments create; staff tied to a location count only there, a take with one line elsewhere is refused whole', async () => {
    const p = await product(10, wh);
    const q = await product(10, shop);
    const editor = await fx.staff(admin, srv.url, { products: { view: true, create: true, edit: true, delete: true }, stock_locations: { view: true }, locations: { view: true, edit: true } });
    const refused = await save(editor, line(p, wh, 9, 10));
    assert.equal(refused.status, 403);
    assert.equal(refused.message, 'You do not have permission to do this');
    assert.equal((await editor.get('/stock/count/products', { locationId: wh.id, q: 'Count' })).status, 403);

    const counter = await fx.staff(admin, srv.url, { stock_adjustments: { create: true } });
    expectStatus(await save(counter, line(p, wh, 9, 10)), 201, 'with the right, anywhere while not tied');
    await tie(counter, shop);
    const elsewhere = await save(counter, line(p, wh, 8, 9));
    assert.equal(elsewhere.status, 403);
    assert.equal(elsewhere.message, 'You can only count stock at your own location');
    const mixed = await save(counter, line(q, shop, 9, 10), line(p, wh, 8, 9));
    assert.equal(mixed.status, 403, 'one line at another location');
    assert.equal(await at(q, shop), 10, 'their own line was not saved either');
    assert.equal((await counter.get('/stock/count/products', { locationId: wh.id, q: 'Count' })).status, 403);
    const own = expectStatus(await save(counter, line(q, shop, 9, 10)), 201, 'own location').data.lines[0];
    assert.equal(own.total, undefined, 'no total across every location for someone who sees one');
    assert.deepEqual([await at(p, wh), await at(q, shop)], [9, 9]);
    assert.equal((await written(q))[0].user_id, (await srv.db.query(`SELECT id FROM users WHERE username = $1`, [counter.username])).rows[0].id);
  });

  test('billing staff tied to a shop who see every location still count only their own', async () => {
    const p = await product(10, wh);
    const cashier = await fx.staff(admin, srv.url, { invoices: { view: true, create: true }, products: { view: true }, stock_adjustments: { create: true } });
    await tie(cashier, shop);
    expectStatus(await admin.put('/settings/inventory', { staffSeeAllLocations: true }), 200);
    try {
      assert.ok((await cashier.get(`/products/${p.id}/stock`)).data.locations.length > 1, 'they see every location');
      assert.equal((await save(cashier, line(p, wh, 9, 10))).status, 403);
      const mine = expectStatus(await save(cashier, line(p, shop, 2, 0)), 201).data.lines[0];
      assert.equal(mine.total, 12, 'they see the total');
    } finally {
      expectStatus(await admin.put('/settings/inventory', { staffSeeAllLocations: false }), 200);
    }
  });

  test('a Location Manager counts only with the right, only at their location, and one with no location nowhere', async () => {
    const p = await product(10, shop);
    const q = await product(10, wh);
    const plain = await fx.locationManager(admin, srv.url, shop);
    try {
      assert.equal((await save(plain, line(p, shop, 9, 10))).status, 403, 'the seeded role has no Stock adjustments');
    } finally {
      await plain.restore();
    }
    const mgr = await fx.locationManager(admin, srv.url, shop, { stock_adjustments: { create: true } });
    try {
      const mine = expectStatus(await save(mgr, line(p, shop, 9, 10, 'damaged', 'Dropped')), 201).data.lines[0];
      assert.equal(mine.quantity, 9);
      assert.equal(mine.total, undefined);
      const other = await save(mgr, line(q, wh, 9, 10));
      assert.equal(other.status, 403);
      assert.equal(other.message, 'You can only count stock at your own location');
      await srv.db.query(`UPDATE users SET location_id = NULL WHERE username = $1`, [mgr.username]);
      assert.equal((await save(mgr, line(p, shop, 8, 9))).status, 403, 'a manager with no location');
      assert.deepEqual([await at(p, shop), await at(q, wh)], [9, 10]);
    } finally {
      await mgr.restore();
    }
  });

  test('staff tied to a location that is turned off are told so', async () => {
    const spot = await location({ name: 'Count Tied Off', type: 'shop' });
    const p = await product(3, spot);
    const counter = await fx.staff(admin, srv.url, { stock_adjustments: { create: true } });
    await tie(counter, spot);
    expectStatus(await admin.patch(`/locations/${spot.id}/status`, { status: false }), 200);
    const r = await save(counter, line(p, spot, 2, 3));
    assert.equal(r.body.errors['lines.0.locationId'], 'Your location is turned off: ask office staff');
    assert.equal(await at(p, spot), 3);
  });
});

describe('the reason list', () => {
  const reasons = async (api = admin) => expectStatus(await api.get('/settings/adjust-reasons'), 200).data.reasons;
  const DEFAULTS = [
    { key: 'count_correction', name: 'Count correction' }, { key: 'damaged', name: 'Damaged' }, { key: 'expired', name: 'Expired' },
    { key: 'theft', name: 'Theft' }, { key: 'other', name: 'Other' },
  ];
  const put = (api, list) => api.put('/settings/adjust-reasons', { reasons: list });

  test('starts as Count correction, Damaged, Expired, Theft, Other; anyone signed in reads it, only settings editors change it', async () => {
    assert.deepEqual(await reasons(), DEFAULTS);
    const counter = await fx.staff(admin, srv.url, { stock_adjustments: { create: true } });
    assert.deepEqual(await reasons(counter), DEFAULTS);
    assert.equal((await put(counter, DEFAULTS)).status, 403);
    assert.equal((await new Api(srv.url).get('/settings/adjust-reasons')).status, 401);
    const office = await fx.staff(admin, srv.url, { settings: { view: true, edit: true } });
    expectStatus(await put(office, DEFAULTS), 200, 'office staff with Settings edit');
    await tie(office, shop);
    const tied = await put(office, DEFAULTS);
    assert.equal(tied.status, 403);
    assert.equal(tied.message, 'Only an admin or office staff can change settings');
  });

  test('a renamed reason keeps its key, a new one gets a key from its name, a removed one can no longer be picked', async () => {
    const p = await product(10, wh);
    try {
      const r = expectStatus(await put(admin, [
        { key: 'damaged', name: 'Broken or damaged' }, { key: 'other', name: 'Other' }, { name: 'Sample given away' }, { name: 'Damaged' },
      ]), 200);
      assert.equal(r.message, 'Stock count reasons saved');
      const saved = [
        { key: 'damaged', name: 'Broken or damaged' }, { key: 'other', name: 'Other' },
        { key: 'sample_given_away', name: 'Sample given away' }, { key: 'damaged_2', name: 'Damaged' },
      ];
      assert.deepEqual(r.data.reasons, saved);
      assert.deepEqual(await reasons(), saved);
      expectStatus(await save(admin, line(p, wh, 9, 10, 'sample_given_away', 'To the rep')), 201, 'the new reason');
      assert.equal((await save(admin, line(p, wh, 8, 9, 'theft', 'Gone'))).body.errors['lines.0.reasonKey'], 'Choose a reason from the list');
      assert.deepEqual((await written(p)).map((m) => [m.adjust_reason, m.adjust_reason_key]), [['Sample given away', 'sample_given_away']]);
    } finally {
      expectStatus(await put(admin, DEFAULTS), 200, 'back to the starting list');
    }
    assert.deepEqual(await reasons(), DEFAULTS);
  });

  test('an empty list, a blank or too long name, the same name twice and more than 30 are refused', async () => {
    assert.equal((await put(admin, [])).body.errors.reasons, 'Keep at least one reason');
    assert.equal((await admin.put('/settings/adjust-reasons', {})).body.errors.reasons, 'Keep at least one reason');
    assert.equal((await put(admin, [{ name: '  ' }])).body.errors['reasons.0.name'], 'Type the reason');
    assert.equal((await put(admin, [{ name: 'x'.repeat(61) }])).body.errors['reasons.0.name'], 'At most 60 characters');
    assert.equal((await put(admin, [{ name: 'Lost' }, { name: 'lost' }])).body.errors['reasons.1.name'], 'This reason is on the list twice');
    assert.equal((await put(admin, Array.from({ length: 31 }, (_, i) => ({ name: `Reason ${i}` })))).body.errors.reasons, 'At most 30 reasons');
    assert.deepEqual(await reasons(), DEFAULTS, 'nothing was saved');
  });

  test('the history keeps the name a count was saved with after a rename, and adjustments from before the list still read', async () => {
    const p = await product(10, wh);
    expectStatus(await save(admin, line(p, wh, 8, 10, 'expired', 'Past the date')), 201);
    // an adjustment saved before the list existed: free text only
    await srv.db.query(
      `INSERT INTO stock_movements (product_id, product_name, location_id, delta, balance_after, reason, ref_type, user_id, note, created_at)
       VALUES ($1, $2, $3, 0, 8, 'adjustment', 'adjustment', $4, 'Lost in the move', now() - interval '1 day')`,
      [p.id, p.name, wh.id, adminId],
    );
    try {
      expectStatus(await put(admin, DEFAULTS.map((x) => (x.key === 'expired' ? { ...x, name: 'Out of date' } : x))), 200);
      const moves = expectStatus(await admin.get(`/products/${p.id}/movements`, { reason: 'adjustment', limit: 100 }), 200).data.movements;
      assert.deepEqual(moves.map((m) => [m.reason, m.adjustReason, m.note]), [
        ['adjustment', 'Expired', 'Past the date'],
        ['adjustment', 'Count correction', SETUP],
        ['adjustment', '', 'Lost in the move'],
      ]);
      const report = expectStatus(await admin.get('/reports/view', { type: 'stock-movement', product: p.name }), 200).data;
      assert.deepEqual(report.rows.map((x) => x.reason), ['Adjustment: Expired', 'Adjustment: Count correction', 'Adjustment']);
    } finally {
      expectStatus(await put(admin, DEFAULTS), 200);
    }
  });

  test('the Role Permissions screen says what Stock adjustments covers', async () => {
    const row = (await admin.get('/roles/modules')).data.flatMap((g) => g.children).find((c) => c.slug === 'stock_adjustments');
    assert.deepEqual(row.actions, ['create']);
    assert.equal(row.note, 'Count stock at a location (Stock by Location, a stock take, the product page), with a reason and a note.');
  });

  test('product totals still equal the sum of their locations', async () => {
    const { rows } = await srv.db.query(
      `SELECT p.id FROM products p LEFT JOIN product_stock s ON s.product_id = p.id GROUP BY p.id HAVING p.quantity <> coalesce(sum(s.quantity), 0)`,
    );
    assert.deepEqual(rows, []);
  });
});
