// Minimum selling price (REQ-11): the category margin, who may sell below the minimum, approval on the
// spot by login or PIN, Pending approval for invoices and quotations, and who gets to see a cost.
// Own database billing_autotest_minprice, port 3733.
import { test, before, after, describe } from 'node:test';
import assert from 'node:assert/strict';
import { startServer, Api, ADMIN, expectStatus, today } from '../lib/harness.js';
import * as fx from '../lib/fixtures.js';

const BELOW = 'Below minimum price, needs approval';
const NOT_APPROVED = "Wrong login or PIN, or that person can't approve a sale below the minimum";
const SELLS = {
  invoices: { create: true }, invoices_unpaid: { view: true, edit: true }, invoice_history: { view: true }, invoice_prices: { view: true },
  customers: { view: true }, products: { view: true }, quotations: { view: true, create: true, edit: true }, quotation_convert: { view: true },
};

let srv;
let admin;
let cat; // margin 20 %
let widget; // cost 10 → minimum 12.00
let cust;
let seller; // sells, types prices; no "Sell below minimum price", no "See cost prices"
let costSeller; // the same, with "See cost prices"
let holder; // sells and holds "Sell below minimum price"
let approver; // holds "Sell below minimum price" and sees cost; makes no invoices

const idOf = async (api) => (await srv.db.query(`SELECT id FROM users WHERE username = $1`, [api.username])).rows[0].id;
const line = (p, rate, quantity = 1, extra = {}) => ({ productId: p.id, quantity, rate, ...extra });
const draft = (items, extra = {}) => ({
  invoiceDate: today(), customerName: cust.name, customerId: cust.id, priceLevel: 'selling', items, payment: { isNotPaid: true }, ...extra,
});
const quote = (items, extra = {}) => ({ quoteDate: today(), customerName: cust.name, customerId: cust.id, priceLevel: 'selling', items, ...extra });
const stockOf = async (p) => Number(expectStatus(await admin.get(`/products/${p.id}`), 200, 'product').data.quantity);
const logOf = async (number) => (await srv.db.query(`SELECT * FROM rule_overrides_log WHERE invoice_number = $1 ORDER BY created_at`, [number])).rows;
const invoiceRow = async (id) => (await srv.db.query(`SELECT * FROM invoices WHERE id = $1`, [id])).rows[0];
const waiting = async (api = approver) => expectStatus(await api.get('/price-approvals'), 200, 'waiting').data;
const requestFor = async (documentId, api = approver) => (await waiting(api)).find((a) => a.documentId === documentId);
const setPin = async (api, pin) => expectStatus(await admin.put(`/users/${await idOf(api)}/approval-pin`, { pin }), 200, 'set PIN');
let seq = 0;
// in the 20 % category unless told otherwise; the reply carries no name, so it is kept here
const product = async (cost, price, { name = `Min Price Product ${seq++}`, ...extra } = {}) =>
  ({ ...(await fx.product(admin, { cost, price, categoryId: cat.id, quantity: 1000, name, ...extra })), name });

before(async () => {
  srv = await startServer({ name: 'billing_autotest_minprice', port: 3733 });
  admin = await new Api(srv.url).login(ADMIN.email, ADMIN.password);
  cat = await fx.category(admin, 'Min Price Cat');
  expectStatus(await admin.put(`/categories/${cat.id}`, { name: cat.name, status: true, minMarginPercent: 20 }), 200, 'margin');
  widget = await product(10, 15, { name: 'Min Price Widget' });
  cust = await fx.customer(admin, { name: 'Min Price Customer' });
  seller = await fx.staff(admin, srv.url, { ...SELLS, product_cost: {} });
  costSeller = await fx.staff(admin, srv.url, SELLS);
  holder = await fx.staff(admin, srv.url, { ...SELLS, sell_below_minimum: { view: true }, product_cost: {} });
  approver = await fx.staff(admin, srv.url, { sell_below_minimum: { view: true }, invoices: { view: true }, invoices_unpaid: { view: true }, quotations: { view: true } });
});
after(async () => {
  await srv?.stop();
});

describe('the minimum price', () => {
  test('is cost plus the category margin, rounded to the cent; at the minimum saves, one cent under is refused', async () => {
    expectStatus(await seller.post('/invoices', draft([line(widget, 12)])), 201, 'at the minimum');
    const r = await seller.post('/invoices', draft([line(widget, 11.99)]));
    assert.equal(r.status, 409);
    assert.equal(r.message, BELOW);

    // 3.33 + 12.5 % = 3.74625 → 3.75
    const odd = await fx.category(admin);
    expectStatus(await admin.put(`/categories/${odd.id}`, { name: odd.name, status: true, minMarginPercent: 12.5 }), 200, 'margin 12.5');
    const p = await product(3.33, 5, { categoryId: odd.id });
    expectStatus(await seller.post('/invoices', draft([line(p, 3.75)])), 201, '3.75');
    assert.equal((await seller.post('/invoices', draft([line(p, 3.74)]))).status, 409);
    const seen = await costSeller.post('/invoices', draft([line(p, 3.74)]));
    assert.equal(seen.body.problems[0].details.lines[0].minimum, 3.75);
  });

  test('with no margin on the category the cost itself is the minimum', async () => {
    const plain = await fx.category(admin);
    const p = await product(7, 9, { categoryId: plain.id });
    expectStatus(await seller.post('/invoices', draft([line(p, 7)])), 201, 'at cost');
    assert.equal((await seller.post('/invoices', draft([line(p, 6.99)]))).status, 409);
    // a margin taken off again leaves the cost
    expectStatus(await admin.put(`/categories/${plain.id}`, { name: plain.name, status: true, minMarginPercent: 50 }), 200, 'set');
    assert.equal((await seller.post('/invoices', draft([line(p, 9)]))).status, 409, 'below 10.50 now');
    expectStatus(await admin.put(`/categories/${plain.id}`, { name: plain.name, status: true, minMarginPercent: '' }), 200, 'clear');
    expectStatus(await seller.post('/invoices', draft([line(p, 7)])), 201, 'at cost again');
  });

  test('a line discount counts: the price the customer pays per unit is what is compared', async () => {
    assert.equal((await seller.post('/invoices', draft([line(widget, 12.5, 1, { discount: 1 })]))).status, 409, '12.50 less 1.00');
    assert.equal((await seller.post('/invoices', draft([line(widget, 12, 3, { discount: 0.03 })]))).status, 409, '36.00 less 0.03 on 3 units');
    expectStatus(await seller.post('/invoices', draft([line(widget, 13, 2, { discount: 2 })])), 201, '26.00 less 2.00 = 12.00 each');
  });

  test('a matrix flavour uses its own cost and its item\'s category', async () => {
    const m = expectStatus(await admin.post('/matrices', {
      name: 'Min Price Matrix', category_id: cat.id, attr1_name: 'Flavor', attr1_values: ['Mint', 'Mango'],
      cost: 5, selling_price: 10, top_customer_price: 10, jobber_price: 10,
      variants: [
        { option1: 'Mint', quantity: 50, cost: 5, selling_price: 10, top_customer_price: 10, jobber_price: 10 },
        { option1: 'Mango', quantity: 50, cost: 8, selling_price: 10, top_customer_price: 10, jobber_price: 10 },
      ],
    }), 201, 'matrix').data;
    const full = expectStatus(await admin.get(`/matrices/${m.id}`), 200, 'matrix').data;
    const mint = full.variants.find((v) => v.option1 === 'Mint');
    const mango = full.variants.find((v) => v.option1 === 'Mango');
    // Mint 5 + 20 % = 6.00, Mango 8 + 20 % = 9.60
    expectStatus(await seller.post('/invoices', draft([line(mint, 6), line(mango, 9.6)])), 201, 'both at their minimum');
    const r = await costSeller.post('/invoices', draft([line(mint, 9.5), line(mango, 9.5)]));
    assert.equal(r.status, 409);
    assert.deepEqual(r.body.problems[0].details.lines.map((l) => [l.line, l.minimum, l.cost]), [[2, 9.6, 8]], 'only the Mango line');
  });

  test('the margin is the admin\'s to set: 0 to 1000 with 2 decimals, and it is shown only with "See cost prices"', async () => {
    const c = await fx.category(admin);
    const put = (api, minMarginPercent) => api.put(`/categories/${c.id}`, { name: c.name, status: true, minMarginPercent });
    for (const bad of [-1, 1000.01, 1.234, 'abc']) assert.equal((await put(admin, bad)).status, 422, `${bad}`);
    assert.equal(Number(expectStatus(await put(admin, 33.33), 200, 'set').data.minMarginPercent), 33.33);
    // a role that edits categories does not set it, and its save keeps it
    const editor = await fx.staff(admin, srv.url, { categories: { view: true, edit: true, create: true } });
    expectStatus(await put(editor, 0), 200, 'editor save');
    expectStatus(await editor.put(`/categories/${c.id}`, { name: c.name, status: true }), 200, 'editor save without it');
    assert.equal((await srv.db.query(`SELECT min_margin_percent FROM categories WHERE id = $1`, [c.id])).rows[0].min_margin_percent, 33.33);
    const made = expectStatus(await editor.post('/categories', { name: `Editor Cat ${Date.now()}`, minMarginPercent: 40 }), 201, 'editor create').data;
    assert.equal((await srv.db.query(`SELECT min_margin_percent FROM categories WHERE id = $1`, [made.id])).rows[0].min_margin_percent, null);
    // seen with "See cost prices" only
    const blind = await fx.staff(admin, srv.url, { categories: { view: true }, products: { view: true, edit: true }, product_cost: {} });
    const row = (await blind.get('/categories', { search: c.name })).data.categories.find((x) => x.id === c.id);
    assert.equal('minMarginPercent' in row, false, 'list');
    assert.ok((await blind.get('/categories/options')).data.every((x) => !('minMarginPercent' in x)), 'options');
    assert.equal(Number((await editor.get('/categories/options')).data.find((x) => x.id === c.id).minMarginPercent), 33.33);
  });

  test('a product saves with a price level below its minimum', async () => {
    const p = expectStatus(await admin.post('/products', {
      name: 'Min Price Cheap Level', cost: 10, selling_price: 15, top_customer_price: 11, jobber_price: 9, quantity: 10, category_id: cat.id,
    }), 201, 'saved').data;
    assert.equal(Number((await admin.get(`/products/${p.id}`)).data.jobber_price), 9);
    // selling at that level still needs approval
    const r = await seller.post('/invoices', draft([line(p, 9)], { priceLevel: 'jobber' }));
    assert.equal(r.status, 409);
  });
});

describe('who may sell below the minimum', () => {
  test('the admin saves with a note, not without one; the sale is in the overrides log and report', async () => {
    const r = await admin.post('/invoices', draft([line(widget, 9)]));
    assert.equal(r.status, 409);
    assert.deepEqual(r.body.belowMinimum, { canSave: true, canApproveOnSpot: false, canHold: false, needsNote: true });
    assert.deepEqual(r.body.problems[0].details.lines[0], { line: 1, productId: widget.id, product: widget.name, quantity: 1, price: 9, minimum: 12, cost: 10 });
    assert.equal((await admin.post('/invoices', draft([line(widget, 9)], { belowMinimum: { note: '   ' } }))).status, 409, 'a blank note');

    const inv = expectStatus(await admin.post('/invoices', draft([line(widget, 9)], { belowMinimum: { note: 'Clearing old stock' } })), 201, 'with a note').data;
    assert.equal(inv.status, 'unpaid');
    const [log] = await logOf(inv.invoiceNumber);
    assert.deepEqual(log.rules, ['min_price']);
    assert.equal(log.reason, 'Clearing old stock');
    assert.equal(log.approved_by, log.requested_by);
    const row = expectStatus(await admin.get('/reports/view', { type: 'overrides' }), 200, 'report').data.rows.find((x) => x.invoice === inv.invoiceNumber);
    assert.equal(row.rule, 'Minimum price');
    assert.match(row.details, /Line 1 "Min Price Widget" at 9\.00 \(minimum 12\.00\)/);
    assert.equal(row.reason, 'Clearing old stock');
  });

  test('a holder of "Sell below minimum price" saves with a note; without "See cost prices" they are not told the minimum', async () => {
    const r = await holder.post('/invoices', draft([line(widget, 9)]));
    assert.equal(r.status, 409);
    assert.equal(r.body.belowMinimum.canSave, true);
    assert.deepEqual(r.body.problems[0].details.lines, [{ line: 1, productId: widget.id, product: widget.name }]);
    const inv = expectStatus(await holder.post('/invoices', draft([line(widget, 9)], { belowMinimum: { note: 'Agreed with the owner' } })), 201, 'holder').data;
    const [log] = await logOf(inv.invoiceNumber);
    assert.equal(log.approved_by, await idOf(holder));
    assert.equal(log.reason, 'Agreed with the owner');
  });

  test('plain staff are told only "Below minimum price, needs approval": no cost, no minimum, and a note of their own does not save it', async () => {
    const odd = await product(7.77, 20, { name: 'Min Price Secret Cost' }); // minimum 9.32
    const r = await seller.post('/invoices', draft([line(odd, 8)]));
    assert.equal(r.status, 409);
    assert.equal(r.message, BELOW);
    assert.deepEqual(r.body.belowMinimum, { canSave: false, canApproveOnSpot: true, canHold: true });
    assert.deepEqual(r.body.problems, [{ rule: 'min_price', mode: 'approval', title: BELOW, message: '', details: { lines: [{ line: 1, productId: odd.id, product: odd.name }] } }]);
    const text = JSON.stringify(r.body);
    assert.ok(!text.includes('7.77') && !text.includes('9.32'), 'neither the cost nor the minimum is anywhere in the reply');
    const noted = await seller.post('/invoices', draft([line(odd, 8)], { belowMinimum: { note: 'I say so' } }));
    assert.equal(noted.status, 409);
    assert.equal(noted.message, BELOW);
    // staff who see cost prices are told the numbers, and still can't save it
    const seen = await costSeller.post('/invoices', draft([line(odd, 8)], { belowMinimum: { note: 'I say so' } }));
    assert.equal(seen.status, 409);
    assert.deepEqual([seen.body.problems[0].details.lines[0].minimum, seen.body.problems[0].details.lines[0].cost], [9.32, 7.77]);
  });

  test('a Location Manager given the right approves nothing: no list, not among the approvers, their login refused on the spot', async () => {
    const loc = (await admin.get('/locations', { limit: 100 })).data.locations[0];
    const mgr = await fx.locationManager(admin, srv.url, loc, { sell_below_minimum: { view: true } });
    try {
      await srv.db.query(`UPDATE users SET approval_pin_hash = (SELECT approval_pin_hash FROM users WHERE approval_pin_hash IS NOT NULL LIMIT 1) WHERE username = $1`, [mgr.username]);
      assert.equal((await mgr.get('/price-approvals')).status, 403);
      assert.equal((await mgr.get('/price-approvals/count')).status, 403);
      assert.equal((await mgr.post('/invoices', draft([line(widget, 12)]))).status, 403, 'no billing at all');
      const fresh = await fx.staff(admin, srv.url, { ...SELLS, product_cost: {} });
      const r = await fresh.post('/invoices', draft([line(widget, 9)], { belowMinimum: { note: 'Manager said yes', approver: { login: mgr.username, password: 'Manager-Test-12345' } } }));
      assert.equal(r.status, 403);
      assert.equal(r.message, NOT_APPROVED);
      const mgrId = (await srv.db.query(`SELECT id FROM users WHERE username = $1`, [mgr.username])).rows[0].id;
      assert.ok(!(await fresh.get('/price-approvals/approvers')).data.some((a) => a.id === mgrId));
    } finally {
      await mgr.restore();
    }
  });
});

describe('cost prices need "See cost prices"', () => {
  test('staff without it get no cost on products, search, the export or a matrix; with it they do', async () => {
    const p = await product(6.54, 20, { name: 'Min Price Hidden Cost' });
    const rights = { products: { view: true, edit: true }, import_export: { view: true }, invoices: { create: true } };
    const blind = await fx.staff(admin, srv.url, { ...rights, product_cost: {} });
    const sees = await fx.staff(admin, srv.url, rights);
    const views = async (api) => [
      (await api.get('/products', { search: p.name })).data.products.find((x) => x.id === p.id),
      (await api.get(`/products/${p.id}`)).data,
      (await api.get('/products/search', { q: p.name })).data.find((x) => x.id === p.id),
    ];
    for (const row of await views(blind)) {
      assert.equal('cost' in row, false);
      assert.equal(Number(row.selling_price), 20, 'the selling prices stay');
    }
    for (const row of await views(sees)) assert.equal(Number(row.cost), 6.54);
    const head = async (api) => (await (await api.get('/products/export')).res.text()).replace(/^﻿/, '').split(/\r?\n/)[0].split(',');
    assert.ok(!(await head(blind)).includes('Cost'));
    assert.ok((await head(blind)).includes('Selling Price'));
    assert.ok((await head(sees)).includes('Cost'));
    assert.equal((await blind.get('/auth/me')).data.seesCost, false);
    assert.equal((await sees.get('/auth/me')).data.seesCost, true);

    const variant = { option1: 'Plain', quantity: 1, cost: 3.21, selling_price: 10, top_customer_price: 10, jobber_price: 10 };
    const m = expectStatus(await admin.post('/matrices', {
      name: 'Min Price Hidden Matrix', category_id: cat.id, attr1_name: 'Flavor', attr1_values: ['Plain'], ...variant, variants: [variant],
    }), 201, 'matrix').data;
    const hidden = expectStatus(await blind.get(`/matrices/${m.id}`), 200, 'matrix').data;
    assert.ok(!('cost' in hidden) && hidden.variants.every((x) => !('cost' in x)), 'no cost on the item or its flavours');
    assert.equal(Number(hidden.variants[0].selling_price), 10);
    assert.equal(Number(expectStatus(await sees.get(`/matrices/${m.id}`), 200, 'matrix').data.variants[0].cost), 3.21);

    // their product save keeps the stored cost, whatever they send
    const body = { name: p.name, category_id: cat.id, selling_price: 21, top_customer_price: 21, jobber_price: 21, cost: 0.01 };
    expectStatus(await blind.put(`/products/${p.id}`, body), 200, 'save without cost');
    const after = (await admin.get(`/products/${p.id}`)).data;
    assert.deepEqual([Number(after.cost), Number(after.selling_price)], [6.54, 21]);
  });

  test('without it a receiving takes quantities only, vendor money is refused, and stock reports leave the cost and value out', async () => {
    const rights = { receiving: { view: true, create: true }, reports: { view: true }, report_inventory: { view: true }, locations: { view: true }, dashboard: { view: true }, products: { view: true } };
    const blind = await fx.staff(admin, srv.url, { ...rights, product_cost: {} });
    const sees = await fx.staff(admin, srv.url, rights);
    const v = expectStatus(await admin.post('/vendors', { name: `Min Price Vendor ${Date.now()}` }), 201, 'vendor').data;
    const bought = await product(4, 9);
    const body = (cost) => ({ vendorId: v.id, vendorName: v.name, receivedDate: today(), priceRule: 'none', items: [{ productId: bought.id, quantity: 1, cost }] });
    // the cost they send is not used: the product keeps its own
    const rc = expectStatus(await blind.post('/receivings', body(99)), 201, 'quantities only').data;
    assert.equal(Number((await admin.get(`/products/${bought.id}`)).data.cost), 4);
    const seen = expectStatus(await blind.get(`/receivings/${rc.id}`), 200, 'their receiving').data;
    assert.ok(!('total' in seen) && seen.items.every((it) => !('cost' in it)), JSON.stringify(seen));
    assert.equal(Number(expectStatus(await admin.get(`/receivings/${rc.id}`), 200, 'the admin').data.items[0].cost), 4);
    const statement = await blind.get(`/vendors/${v.id}/statement`);
    assert.equal(statement.status, 403);
    assert.match(statement.message, /Only staff who see cost prices/);
    expectStatus(await sees.get(`/vendors/${v.id}/statement`), 200, 'with the right');
    expectStatus(await sees.post('/receivings', body(5)), 201, 'with the right');
    assert.equal(Number((await admin.get(`/products/${bought.id}`)).data.cost), 5);

    const inventory = async (api) => expectStatus(await api.get('/reports/view', { type: 'inventory' }), 200, 'inventory').data;
    const keys = (r) => r.columns.map((c) => c.key);
    assert.ok(!keys(await inventory(blind)).some((k) => /cost|value/i.test(k)), `${keys(await inventory(blind))}`);
    assert.ok(keys(await inventory(sees)).some((k) => /cost/i.test(k)));
    assert.equal((await blind.get('/dashboard')).data.products.stock_value, undefined);
    assert.notEqual((await sees.get('/dashboard')).data.products.stock_value, undefined);
    assert.ok((await blind.get('/locations', { limit: 100 })).data.locations.every((l) => !('stockValue' in l) || l.stockValue === null));
  });
});

describe('approval on the spot', () => {
  test('an approver\'s login and password on the staff screen saves the invoice, with a note; the approver is recorded', async () => {
    const body = (belowMinimum) => draft([line(widget, 9)], { belowMinimum });
    const noNote = await seller.post('/invoices', body({ approver: { login: approver.username, password: approver.password } }));
    assert.equal(noNote.status, 409);
    assert.equal(noNote.body.belowMinimum.needsNote, true);
    const inv = expectStatus(await seller.post('/invoices', body({ note: 'Price matched', approver: { login: approver.username.toUpperCase(), password: approver.password } })), 201, 'approved').data;
    assert.equal(inv.status, 'unpaid');
    const [log] = await logOf(inv.invoiceNumber);
    assert.deepEqual([log.approved_by, log.requested_by, log.reason], [await idOf(approver), await idOf(seller), 'Price matched']);
    // the admin by email
    const byAdmin = expectStatus(await seller.post('/invoices', body({ note: 'Owner on the floor', approver: { login: ADMIN.email, password: ADMIN.password } })), 201, 'admin').data;
    assert.notEqual((await logOf(byAdmin.invoiceNumber))[0].approved_by, await idOf(seller));
  });

  test('staff\'s own login, a wrong password, an unknown login and an approver turned off are all refused the same way', async () => {
    const fresh = await fx.staff(admin, srv.url, { ...SELLS, product_cost: {} });
    const off = await fx.staff(admin, srv.url, { sell_below_minimum: { view: true } });
    await srv.db.query(`UPDATE users SET status = false WHERE username = $1`, [off.username]);
    const tries = [
      { login: fresh.username, password: fresh.password },
      { login: approver.username, password: 'Not-The-Password-1' },
      { login: 'nobody-by-that-name', password: 'Whatever-12345' },
      { login: off.username, password: off.password },
    ];
    for (const a of tries) {
      const r = await fresh.post('/invoices', draft([line(widget, 9)], { belowMinimum: { note: 'Try', approver: a } }));
      assert.deepEqual([r.status, r.message], [403, NOT_APPROVED], a.login);
    }
    assert.equal((await srv.db.query(`SELECT count(*)::int n FROM invoices WHERE created_by = $1`, [await idOf(fresh)])).rows[0].n, 0, 'nothing was saved');
  });

  test('a login that does not exist takes as long to refuse as a wrong password', async () => {
    const fresh = await fx.staff(admin, srv.url, { ...SELLS, product_cost: {} });
    const timed = async (a) => {
      const start = process.hrtime.bigint();
      const r = await fresh.post('/invoices', draft([line(widget, 9)], { belowMinimum: { note: 'Try', approver: a } }));
      assert.deepEqual([r.status, r.message], [403, NOT_APPROVED], a.login);
      return Number(process.hrtime.bigint() - start) / 1e6;
    };
    const median = (xs) => [...xs].sort((x, y) => x - y)[Math.floor(xs.length / 2)];
    const wrong = [];
    const unknown = [];
    for (let i = 0; i < 3; i++) {
      wrong.push(await timed({ login: approver.username, password: 'Not-The-Password-1' }));
      unknown.push(await timed({ login: `nobody-${i}-by-that-name`, password: 'Not-The-Password-1' }));
    }
    // a password hash is four times the work of the dummy this once compared: far below 0.6
    assert.ok(median(unknown) >= median(wrong) * 0.6, `unknown ${median(unknown).toFixed(0)} ms, wrong password ${median(wrong).toFixed(0)} ms`);
  });

  test('an approval PIN: set by the admin or by the approver, kept hashed, 6 to 8 digits; the approvers list gives names only', async () => {
    for (const bad of ['12345', '123456789', '12a456']) assert.equal((await admin.put(`/users/${await idOf(approver)}/approval-pin`, { pin: bad })).status, 422, bad);
    await setPin(approver, '482100');
    const hash = (await srv.db.query(`SELECT approval_pin_hash FROM users WHERE username = $1`, [approver.username])).rows[0].approval_pin_hash;
    assert.match(hash, /^\$2[aby]\$/);
    assert.equal((await costSeller.put(`/users/${await idOf(approver)}/approval-pin`, { pin: '111100' })).status, 403, 'only the admin sets someone else\'s');

    // their own, with their password; not for someone without the right
    assert.equal((await approver.put('/auth/approval-pin', { pin: '975300', currentPassword: 'Wrong-Password-1' })).status, 422);
    assert.equal((await seller.put('/auth/approval-pin', { pin: '975300', currentPassword: seller.password })).status, 403);
    expectStatus(await approver.put('/auth/approval-pin', { pin: '975300', currentPassword: approver.password }), 200, 'own PIN');
    assert.equal((await approver.get('/auth/me')).data.user.hasApprovalPin, true);

    const list = expectStatus(await seller.get('/price-approvals/approvers'), 200, 'approvers').data;
    const [approverId, holderId] = [await idOf(approver), await idOf(holder)];
    const me = list.find((a) => a.id === approverId);
    assert.deepEqual(Object.keys(me).sort(), ['id', 'name']);
    assert.ok(!list.some((a) => a.id === holderId), 'no PIN, not listed');
    const outsider = await fx.staff(admin, srv.url, { products: { view: true } });
    assert.equal((await outsider.get('/price-approvals/approvers')).status, 403);

    const inv = expectStatus(await seller.post('/invoices', draft([line(widget, 9)], { belowMinimum: { note: 'PIN at the till', approver: { userId: me.id, pin: '975300' } } })), 201, 'by PIN').data;
    assert.equal((await logOf(inv.invoiceNumber))[0].approved_by, me.id);
    const old = await seller.post('/invoices', draft([line(widget, 9)], { belowMinimum: { note: 'Old PIN', approver: { userId: me.id, pin: '482100' } } }));
    assert.deepEqual([old.status, old.message], [403, NOT_APPROVED]);
  });

  test('a PIN stops working when its owner loses the right, and the PIN of staff without the right never works', async () => {
    const fresh = await fx.staff(admin, srv.url, { ...SELLS, product_cost: {} });
    const lapsed = await fx.staff(admin, srv.url, { sell_below_minimum: { view: true } });
    await setPin(lapsed, '246800');
    const by = (api, pin) => async () => fresh.post('/invoices', draft([line(widget, 9)], { belowMinimum: { note: 'PIN', approver: { userId: await idOf(api), pin } } }));
    expectStatus(await by(lapsed, '246800')(), 201, 'while they hold it');
    const roleId = (await srv.db.query(`SELECT role_id FROM users WHERE username = $1`, [lapsed.username])).rows[0].role_id;
    expectStatus(await admin.put(`/roles/${roleId}/permissions`, { permissions: { products: { view: true, create: false, edit: false, delete: false } } }), 200, 'right removed');
    const r = await by(lapsed, '246800')();
    assert.deepEqual([r.status, r.message], [403, NOT_APPROVED]);
    // the admin gave plain staff a PIN: it approves nothing, their own sale included
    await setPin(fresh, '135700');
    const own = await by(fresh, '135700')();
    assert.deepEqual([own.status, own.message], [403, NOT_APPROVED]);
  });

  test('five wrong tries on one approver lock that approver for this staff member; tries sent together are each counted', async () => {
    const fresh = await fx.staff(admin, srv.url, { ...SELLS, product_cost: {} });
    const target = await fx.staff(admin, srv.url, { sell_below_minimum: { view: true } });
    const other = await fx.staff(admin, srv.url, { sell_below_minimum: { view: true } });
    await setPin(target, '555500');
    await setPin(other, '666600');
    const by = async (api, pin) => fresh.post('/invoices', draft([line(widget, 9)], { belowMinimum: { note: 'Guess', approver: { userId: await idOf(api), pin } } }));
    const all = await Promise.all(['0001', '0002', '0003', '0004', '0005', '0006', '0007', '0008'].map((pin) => by(target, pin)));
    assert.deepEqual(all.map((r) => r.status).sort(), [403, 403, 403, 403, 403, 429, 429, 429]);
    const locked = await by(target, '555500');
    assert.equal(locked.status, 429, 'the right PIN too, while locked');
    assert.match(locked.message, /Too many wrong tries/);
    // another approver still approves for them
    expectStatus(await by(other, '666600'), 201, 'another approver');
    // the lock is this staff member's: someone else signs the same approver on
    const colleague = await fx.staff(admin, srv.url, { ...SELLS, product_cost: {} });
    expectStatus(await colleague.post('/invoices', draft([line(widget, 9)], { belowMinimum: { note: 'Other till', approver: { userId: await idOf(target), pin: '555500' } } })), 201, 'a colleague');
    // and the lock ends with its 15 minutes
    await srv.db.query(`UPDATE approval_attempts SET created_at = now() - interval '16 minutes' WHERE approver_id = $1`, [await idOf(target)]);
    expectStatus(await by(target, '555500'), 201, 'after the wait');
  });

  test('a login that does not exist locks after the same five tries as a real one', async () => {
    const fresh = await fx.staff(admin, srv.url, { ...SELLS, product_cost: {} });
    const tryAs = (login) => fresh.post('/invoices', draft([line(widget, 9)], { belowMinimum: { note: 'Guess', approver: { login, password: 'Guess-12345-x' } } }));
    const statuses = async (login) => {
      const out = [];
      for (let i = 0; i < 6; i++) out.push((await tryAs(login)).status);
      return out;
    };
    assert.deepEqual(await statuses('no-such-login'), [403, 403, 403, 403, 403, 429]);
    await srv.db.query(`DELETE FROM approval_attempts WHERE attempted_by = $1`, [await idOf(fresh)]);
    assert.deepEqual(await statuses(approver.username), [403, 403, 403, 403, 403, 429]);
    // the shared approver's day starts clean for the tests that follow
    await srv.db.query(`DELETE FROM approval_attempts WHERE attempted_by = $1`, [await idOf(fresh)]);
  });

  test('fifteen wrong tries on one approver in a day lock that approver for everyone until the day is over', async () => {
    const target = await fx.staff(admin, srv.url, { sell_below_minimum: { view: true } });
    await setPin(target, '774411');
    const targetId = await idOf(target);
    const guess = (api, pin) => api.post('/invoices', draft([line(widget, 9)], { belowMinimum: { note: 'Guess', approver: { userId: targetId, pin } } }));
    // three staff members, five tries each: none of them is past their own fifteen minutes' worth
    for (let i = 0; i < 3; i++) {
      const guesser = await fx.staff(admin, srv.url, { ...SELLS, product_cost: {} });
      for (let k = 0; k < 5; k++) assert.equal((await guess(guesser, `00000${k}`)).status, 403);
    }
    const honest = await fx.staff(admin, srv.url, { ...SELLS, product_cost: {} });
    const capped = await guess(honest, '774411');
    assert.equal(capped.status, 429, 'the right PIN too');
    assert.match(capped.message, /Too many wrong tries on this approver today/);
    // waiting out the fifteen minutes does not lift it; the next day does
    await srv.db.query(`UPDATE approval_attempts SET created_at = now() - interval '2 hours' WHERE approver_id = $1`, [targetId]);
    assert.equal((await guess(honest, '774411')).status, 429);
    await srv.db.query(`UPDATE approval_attempts SET created_at = now() - interval '25 hours' WHERE approver_id = $1`, [targetId]);
    expectStatus(await guess(honest, '774411'), 201, 'the next day');
  });

  test('a run of wrong tries is on the bell of the admin and of that approver, with who tried; nobody else is told', async () => {
    const target = await fx.staff(admin, srv.url, { sell_below_minimum: { view: true } });
    const guesser = await fx.staff(admin, srv.url, { ...SELLS, product_cost: {} });
    const bystander = await fx.staff(admin, srv.url, { sell_below_minimum: { view: true } });
    await setPin(target, '774411');
    const targetId = await idOf(target);
    const guess = (pin) => guesser.post('/invoices', draft([line(widget, 9)], { belowMinimum: { note: 'Guess', approver: { userId: targetId, pin } } }));
    const notice = async (api) => expectStatus(await api.get('/reminders'), 200, 'bell').data.items.find((i) => i.type === 'approval_tries');
    for (let k = 0; k < 4; k++) await guess(`00000${k}`);
    assert.ok(!(await notice(target))?.text.includes('at your by Staff'), 'four tries: a slip, not a run');
    await guess('000004');
    const mine = await notice(target);
    assert.match(mine.text, /5 at your by Staff/);
    assert.equal(mine.link, '/admin');
    const seen = await notice(admin);
    assert.match(seen.text, /5 at Staff's by Staff/);
    assert.equal(seen.link, '/admin/users');
    assert.equal(await notice(guesser), undefined);
    assert.ok(!(await notice(bystander))?.text.includes('at your'), "another approver is not told of tries on someone else's PIN");
  });

  test('a good sign-on lifts the 15-minute lock only: four wrong tries then the right PIN, round after round, end in the daily lock and are on the bell', async () => {
    const fresh = await fx.staff(admin, srv.url, { ...SELLS, product_cost: {} });
    const target = await fx.staff(admin, srv.url, { sell_below_minimum: { view: true } });
    await setPin(target, '318642');
    const targetId = await idOf(target);
    const by = (pin) => fresh.post('/invoices', draft([line(widget, 9)], { belowMinimum: { note: 'Round', approver: { userId: targetId, pin } } }));
    const notice = async (api) => expectStatus(await api.get('/reminders'), 200, 'bell').data.items.find((i) => i.type === 'approval_tries');
    const rounds = [];
    for (let round = 0; round < 5; round++) {
      const statuses = [];
      for (let k = 0; k < 4; k++) statuses.push((await by(`90000${k}`)).status);
      statuses.push((await by('318642')).status);
      rounds.push(statuses);
    }
    // 12 wrong tries in three rounds, the 15th in the fourth: from there the approver is locked for the day
    assert.deepEqual(rounds, [
      [403, 403, 403, 403, 201], [403, 403, 403, 403, 201], [403, 403, 403, 403, 201],
      [403, 403, 403, 429, 429], [429, 429, 429, 429, 429],
    ]);
    assert.match((await by('318642')).message, /Too many wrong tries on this approver today/);
    const kept = (await srv.db.query(`SELECT count(*)::int AS n, count(cleared_at)::int AS cleared FROM approval_attempts WHERE approver_id = $1`, [targetId])).rows[0];
    assert.deepEqual(kept, { n: 15, cleared: 12 }, 'the wrong tries stay, a right one is not counted as a try');
    assert.match((await notice(target)).text, /15 at your by Staff/);
    assert.match((await notice(admin)).text, /15 at Staff's by Staff/);
  });

  test('sixteen approvals signed on with the right PIN in a day lock nothing', async () => {
    const fresh = await fx.staff(admin, srv.url, { ...SELLS, product_cost: {} });
    const target = await fx.staff(admin, srv.url, { sell_below_minimum: { view: true } });
    await setPin(target, '427531');
    const targetId = await idOf(target);
    for (let i = 0; i < 16; i++) {
      expectStatus(await fresh.post('/invoices', draft([line(widget, 9)], { belowMinimum: { note: 'Busy day', approver: { userId: targetId, pin: '427531' } } })), 201, `approval ${i + 1}`);
    }
    assert.equal((await srv.db.query(`SELECT count(*)::int AS n FROM approval_attempts WHERE approver_id = $1`, [targetId])).rows[0].n, 0);
  });

  test('ten wrong tries by one staff member, over any approvers, lock that staff member', async () => {
    const fresh = await fx.staff(admin, srv.url, { ...SELLS, product_cost: {} });
    const statuses = [];
    for (let i = 0; i < 11; i++) {
      const r = await fresh.post('/invoices', draft([line(widget, 9)], { belowMinimum: { note: 'Guess', approver: { login: `nobody${i}`, password: 'Guess-12345-x' } } }));
      statuses.push(r.status);
    }
    assert.deepEqual(statuses, [...Array(10).fill(403), 429]);
    const good = await fresh.post('/invoices', draft([line(widget, 9)], { belowMinimum: { note: 'Now right', approver: { login: approver.username, password: approver.password } } }));
    assert.equal(good.status, 429);
  });
});

describe('Pending approval: invoices', () => {
  const hold = async (api = seller, items = [line(widget, 9, 4)], note = 'Customer asked for a deal') =>
    expectStatus(await api.post('/invoices', draft(items, { belowMinimum: { pending: true, note } })), 201, 'held').data;

  test('saved with a note, its stock is taken and nothing is owed; it takes no payment, print, email, edit, cancel or return', async () => {
    const c = await fx.customer(admin);
    const before = await stockOf(widget);
    const body = (extra) => ({ ...draft([line(widget, 9, 4)], extra), customerId: c.id, customerName: c.name });
    assert.equal((await seller.post('/invoices', body({ belowMinimum: { pending: true } }))).status, 409, 'a note is needed');
    const paid = await seller.post('/invoices', body({ belowMinimum: { pending: true, note: 'Deal' }, payment: { cash: 36 } }));
    assert.equal(paid.status, 422);
    assert.match(paid.message, /takes no payment/);
    assert.equal(await stockOf(widget), before, 'nothing taken by the refused saves');

    const made = await seller.post('/invoices', body({ belowMinimum: { pending: true, note: 'Deal' } }));
    const inv = expectStatus(made, 201, 'held').data;
    assert.equal(inv.status, 'pending_approval');
    assert.match(made.message, /saved as Pending approval/);
    assert.equal(await stockOf(widget), before - 4);
    const totals = await fx.balance(admin, c.id);
    assert.deepEqual([totals.invoiceCount, totals.total, totals.unpaid], [0, 0, 0]);
    assert.equal((await srv.db.query(`SELECT count(*)::int n FROM customer_sales_records WHERE invoice_id = $1`, [inv.id])).rows[0].n, 0);
    assert.equal((await logOf(inv.invoiceNumber)).length, 0, 'not logged until approved');

    // listed under its own tab, not as unpaid
    const tab = async (status) => (await admin.get('/invoices', { status, search: inv.invoiceNumber })).data.invoices.map((i) => i.id);
    assert.deepEqual(await tab('pending_approval'), [inv.id]);
    assert.deepEqual(await tab('unpaid'), []);
    const unpaid = expectStatus(await admin.get('/reports/view', { type: 'unpaid' }), 200, 'unpaid report').data.rows;
    assert.ok(!JSON.stringify(unpaid).includes(inv.invoiceNumber));
    const view = expectStatus(await admin.get(`/invoices/${inv.id}`), 200, 'view').data;
    assert.deepEqual([view.approval.status, view.approval.note], ['requested', 'Deal']);

    const refusals = [
      await admin.get(`/invoices/${inv.id}/pdf`),
      await admin.post(`/invoices/${inv.id}/email`, { to: 'someone@example.com' }),
      await admin.post(`/invoices/${inv.id}/printed`),
      await admin.patch(`/invoices/${inv.id}/status`, { status: 'paid' }),
      await admin.get(`/invoices/${inv.id}/edit`),
      await admin.put(`/invoices/${inv.id}`, draft([line(widget, 12, 4)])),
      await admin.post(`/invoices/${inv.id}/cancel`, { reason: 'Mistake' }),
      await admin.del(`/invoices/${inv.id}`),
      await admin.post(`/customers/${c.id}/payments`, { amount: 10, method: 'cash', invoiceId: inv.id }),
    ];
    assert.deepEqual(refusals.map((r) => r.status), Array(refusals.length).fill(422), refusals.map((r) => r.message).join(' | '));
    assert.ok(refusals.slice(0, 8).every((r) => /waiting for approval/.test(r.message)), refusals.map((r) => r.message).join(' | '));
    assert.equal((await invoiceRow(inv.id)).status, 'pending_approval');
    assert.equal(await stockOf(widget), before - 4);
  });

  test('approvers get the list and a count; the minimum and cost only with "See cost prices"; staff get neither', async () => {
    const inv = await hold();
    const mine = await requestFor(inv.id);
    assert.deepEqual([mine.kind, mine.number, mine.customerName, mine.total, mine.note, mine.status], ['invoice', inv.invoiceNumber, cust.name, 36, 'Customer asked for a deal', 'requested']);
    assert.deepEqual(mine.lines, [{ line: 1, product: widget.name, quantity: 4, price: 9, minimum: 12, cost: 10 }]);
    assert.equal((await approver.get('/price-approvals/count')).data.count, (await waiting()).length);
    // an approver who does not see cost prices decides without the minimum
    assert.deepEqual((await requestFor(inv.id, holder)).lines, [{ line: 1, product: widget.name, quantity: 4, price: 9 }]);
    for (const url of ['/price-approvals', '/price-approvals/count']) assert.equal((await seller.get(url)).status, 403, url);
    assert.equal((await seller.post(`/price-approvals/${mine.id}/decide`, { approve: true, note: 'Me' })).status, 403);
  });

  test('approve, with a note: it becomes an unpaid invoice, owed and in the sales records, and the sale is logged', async () => {
    const c = await fx.customer(admin);
    const inv = expectStatus(await seller.post('/invoices', { ...draft([line(widget, 9, 4)], { belowMinimum: { pending: true, note: 'Bulk buyer' } }), customerId: c.id, customerName: c.name }), 201, 'held').data;
    const stock = await stockOf(widget);
    const mine = await requestFor(inv.id);
    assert.equal((await approver.post(`/price-approvals/${mine.id}/decide`, { approve: true, note: '' })).status, 422, 'a note is needed');
    const r = expectStatus(await approver.post(`/price-approvals/${mine.id}/decide`, { approve: true, note: 'Fine this once' }), 200, 'approve');
    assert.match(r.message, /approved: it is now an unpaid invoice/);
    assert.equal((await invoiceRow(inv.id)).status, 'unpaid');
    assert.equal(await stockOf(widget), stock, 'the stock was taken when it was saved');
    const totals = await fx.balance(admin, c.id);
    assert.deepEqual([totals.invoiceCount, totals.total, totals.unpaid], [1, 36, 36]);
    const rec = (await srv.db.query(`SELECT status, total FROM customer_sales_records WHERE invoice_id = $1`, [inv.id])).rows;
    assert.deepEqual(rec.map((x) => [x.status, Number(x.total)]), [['unpaid', 36]]);
    const [log] = await logOf(inv.invoiceNumber);
    assert.deepEqual([log.approved_by, log.requested_by, log.reason], [await idOf(approver), await idOf(seller), 'Bulk buyer / Fine this once']);
    // it is an ordinary unpaid invoice now, and the request is decided
    expectStatus(await admin.patch(`/invoices/${inv.id}/status`, { status: 'paid' }), 200, 'pay');
    const again = await approver.post(`/price-approvals/${mine.id}/decide`, { approve: false, note: 'Changed my mind' });
    assert.equal(again.status, 409);
    assert.match(again.message, /already approved/);
    const decided = expectStatus(await approver.get('/price-approvals', { status: 'decided' }), 200, 'decided').data.find((a) => a.id === mine.id);
    assert.deepEqual([decided.status, decided.decisionNote], ['approved', 'Fine this once']);
    assert.ok(!(await waiting()).some((a) => a.id === mine.id));
  });

  test('reject, with a note: the invoice is cancelled, its stock is back and nothing is owed', async () => {
    const c = await fx.customer(admin);
    const before = await stockOf(widget);
    const inv = expectStatus(await seller.post('/invoices', { ...draft([line(widget, 9, 4), line(widget, 8, 2)], { belowMinimum: { pending: true, note: 'Asking' } }), customerId: c.id, customerName: c.name }), 201, 'held').data;
    assert.equal(await stockOf(widget), before - 6);
    const mine = await requestFor(inv.id);
    expectStatus(await approver.post(`/price-approvals/${mine.id}/decide`, { approve: false, note: 'Too low' }), 200, 'reject');
    assert.equal(await stockOf(widget), before);
    const row = await invoiceRow(inv.id);
    assert.equal(row.status, 'cancelled');
    assert.equal(row.cancelled_by, await idOf(approver));
    const totals = await fx.balance(admin, c.id);
    assert.deepEqual([totals.invoiceCount, totals.total, totals.unpaid], [0, 0, 0]);
    assert.equal((await logOf(inv.invoiceNumber)).length, 0);
    const moves = (await srv.db.query(`SELECT delta, reason FROM stock_movements WHERE ref_id = $1 ORDER BY created_at, delta`, [inv.id])).rows;
    assert.deepEqual(moves.map((m) => [Number(m.delta), m.reason]).sort((a, b) => a[0] - b[0]), [[-6, 'invoice'], [6, 'invoice_cancel']]);
    const view = expectStatus(await admin.get(`/invoices/${inv.id}`), 200, 'view').data;
    assert.deepEqual([view.approval.status, view.approval.decisionNote], ['rejected', 'Too low']);
  });

  test('a customer with an invoice waiting for approval is not deleted; once it is decided they can be', async () => {
    const c = await fx.customer(admin);
    const inv = expectStatus(await seller.post('/invoices', { ...draft([line(widget, 9, 2)], { belowMinimum: { pending: true, note: 'Deal' } }), customerId: c.id, customerName: c.name }), 201, 'held').data;
    const clerk = await fx.staff(admin, srv.url, { customers: { view: true, delete: true } });
    for (const api of [admin, clerk]) {
      const r = await api.del(`/customers/${c.id}`);
      assert.equal(r.status, 409);
      assert.match(r.message, /has an invoice waiting for approval\. Approve or reject it first/);
    }
    const mine = await requestFor(inv.id);
    expectStatus(await approver.post(`/price-approvals/${mine.id}/decide`, { approve: false, note: 'No' }), 200, 'reject');
    expectStatus(await admin.del(`/customers/${c.id}`), 200, 'delete after the rejection');
  });

  test('an invoice whose customer is gone since it was held is rejected, not approved', async () => {
    const c = await fx.customer(admin);
    const inv = expectStatus(await seller.post('/invoices', { ...draft([line(widget, 9, 2)], { belowMinimum: { pending: true, note: 'Deal' } }), customerId: c.id, customerName: c.name }), 201, 'held').data;
    // as a delete from before the guard left it
    await srv.db.query(`UPDATE invoices SET customer_id = NULL WHERE id = $1`, [inv.id]);
    const mine = await requestFor(inv.id);
    const r = await approver.post(`/price-approvals/${mine.id}/decide`, { approve: true, note: 'Fine' });
    assert.equal(r.status, 409);
    assert.match(r.message, /was deleted since this was asked for/);
    assert.equal((await invoiceRow(inv.id)).status, 'pending_approval');
    expectStatus(await approver.post(`/price-approvals/${mine.id}/decide`, { approve: false, note: 'Customer gone' }), 200, 'reject');
  });

  test('approve and reject sent together: one wins, the other is told it was decided, and the stock moves once', async () => {
    for (let i = 0; i < 3; i++) {
      const before = await stockOf(widget);
      const inv = await hold();
      const mine = await requestFor(inv.id);
      const [a, b] = await Promise.all([
        approver.post(`/price-approvals/${mine.id}/decide`, { approve: true, note: 'Yes' }),
        admin.post(`/price-approvals/${mine.id}/decide`, { approve: false, note: 'No' }),
      ]);
      assert.deepEqual([a.status, b.status].sort(), [200, 409]);
      const status = (await invoiceRow(inv.id)).status;
      assert.equal(status, a.status === 200 ? 'unpaid' : 'cancelled');
      assert.equal(await stockOf(widget), status === 'unpaid' ? before - 4 : before);
      assert.equal((await srv.db.query(`SELECT count(*)::int n FROM customer_sales_records WHERE invoice_id = $1`, [inv.id])).rows[0].n, status === 'unpaid' ? 1 : 0);
    }
  });

  test('an approver tied to a location lists and decides only the invoices made there', async () => {
    const code = `MP${Date.now().toString(36).slice(-4)}`.toUpperCase();
    const shop = expectStatus(await admin.post('/locations', { code, name: `Min Price Shop ${code}`, type: 'shop', canSell: true }), 201, 'location').data;
    const tied = await fx.staff(admin, srv.url, { sell_below_minimum: { view: true } });
    await srv.db.query(`UPDATE users SET location_id = $1 WHERE username = $2`, [shop.id, tied.username]);
    const elsewhere = await hold();
    const there = await requestFor(elsewhere.id);
    assert.equal(await requestFor(elsewhere.id, tied), undefined, 'not listed');
    const r = await tied.post(`/price-approvals/${there.id}/decide`, { approve: true, note: 'Mine?' });
    assert.equal(r.status, 403);
    assert.match(r.message, /another location/);
    assert.equal((await invoiceRow(elsewhere.id)).status, 'pending_approval');

    await fx.countAt(admin, widget.id, shop.id, 10);
    const local = expectStatus(await seller.post('/invoices', draft([line(widget, 9, 4)], { locationId: shop.id, belowMinimum: { pending: true, note: 'At the shop' } })), 201, 'held at the shop').data;
    const mine = await requestFor(local.id, tied);
    assert.equal(mine.locationName, shop.name);
    expectStatus(await tied.post(`/price-approvals/${mine.id}/decide`, { approve: false, note: 'Not at this shop' }), 200, 'their own');
    const stock = expectStatus(await admin.get(`/products/${widget.id}/stock`), 200, 'stock').data.locations.find((l) => l.locationId === shop.id);
    assert.equal(stock.quantity, 10, 'back at the shop');
    expectStatus(await approver.post(`/price-approvals/${there.id}/decide`, { approve: false, note: 'Tidy up' }), 200, 'the untied approver');
  });

  test('two held invoices for the last units: the second is refused for stock, as any invoice is', async () => {
    const scarce = await product(10, 15, { name: 'Min Price Scarce', quantity: 5 });
    const [a, b] = await Promise.all([hold(seller, [line(scarce, 9, 4)]).catch((e) => e), hold(costSeller, [line(scarce, 9, 4)]).catch((e) => e)]);
    assert.equal([a, b].filter((x) => x instanceof Error).length, 1, 'one of the two is refused');
    assert.equal(await stockOf(scarce), 1);
  });
});

describe('an edit that lowers a price', () => {
  test('needs the right or an approver on the spot, and can\'t be left pending; a price already approved stays without asking again', async () => {
    const inv = expectStatus(await seller.post('/invoices', draft([line(widget, 12, 2)])), 201, 'at the minimum').data;
    const edit = (api, items, belowMinimum) => api.put(`/invoices/${inv.id}`, draft(items, belowMinimum ? { belowMinimum } : {}));
    const low = await edit(seller, [line(widget, 11, 2)]);
    assert.equal(low.status, 409);
    assert.deepEqual(low.body.belowMinimum, { canSave: false, canApproveOnSpot: true, canHold: false });
    assert.equal((await edit(seller, [line(widget, 11, 2)], { pending: true, note: 'Later' })).status, 409, 'a saved invoice is not held');
    assert.equal(Number((await invoiceRow(inv.id)).total), 24, 'unchanged');

    expectStatus(await edit(seller, [line(widget, 11, 2)], { note: 'Damaged box', approver: { login: approver.username, password: approver.password } }), 200, 'approved edit');
    assert.equal(Number((await invoiceRow(inv.id)).total), 22);
    const log = await logOf(inv.invoiceNumber);
    assert.deepEqual(log.map((l) => [l.reason, l.approved_by]), [['Damaged box', await idOf(approver)]]);

    // the approved 11.00 stays through later edits; lower than that asks again
    expectStatus(await edit(seller, [line(widget, 11, 2)], { notes: 'Deliver Friday' }), 200, 'the approved price again');
    expectStatus(await edit(seller, [line(widget, 11.5, 2)]), 200, 'a higher price, still under the minimum');
    assert.equal((await edit(seller, [line(widget, 11.4, 2)])).status, 409, 'lower than what it now has');
    assert.equal((await logOf(inv.invoiceNumber)).length, 1, 'no new log rows for prices already approved');
  });

  test('an approved low price covers the units it was approved for: more of them ask again, fewer do not', async () => {
    const inv = expectStatus(await holder.post('/invoices', draft([line(widget, 11, 2)], { belowMinimum: { note: 'Two at a loss' } })), 201, 'two units approved').data;
    const edit = (api, items, belowMinimum) => api.put(`/invoices/${inv.id}`, draft(items, belowMinimum ? { belowMinimum } : {}));
    const more = await edit(seller, [line(widget, 11, 10)]);
    assert.equal(more.status, 409);
    assert.equal(more.message, BELOW);
    assert.equal((await edit(seller, [line(widget, 11, 3)])).status, 409, 'one more unit asks too');
    assert.equal((await edit(seller, [line(widget, 11, 1), line(widget, 11.5, 2)])).status, 409, 'split over two lines, three units in all');
    assert.equal(Number((await invoiceRow(inv.id)).total), 22, 'unchanged');
    expectStatus(await edit(seller, [line(widget, 11, 1), line(widget, 11.5, 1)]), 200, 'the same two units over two lines');
    expectStatus(await edit(seller, [line(widget, 11.5, 1)]), 200, 'fewer units');
    // units at or above the minimum are never counted
    expectStatus(await edit(seller, [line(widget, 11.5, 1), line(widget, 12, 50)]), 200, 'more units at the minimum');
    // with an approver the larger quantity saves, and is logged
    expectStatus(await edit(seller, [line(widget, 11.5, 5)], { note: 'Five agreed', approver: { login: approver.username, password: approver.password } }), 200, 'approved for five');
    assert.deepEqual((await logOf(inv.invoiceNumber)).map((l) => l.reason), ['Two at a loss', 'Five agreed']);
    expectStatus(await edit(seller, [line(widget, 11.5, 5)], { notes: 'Deliver Friday' }), 200, 'five stay approved');
  });

  test('a cost that went up since does not stop an edit that keeps the saved prices', async () => {
    const p = await product(4, 10, { name: 'Min Price Cost Rises' }); // minimum 4.80
    const inv = expectStatus(await seller.post('/invoices', draft([line(p, 5, 2)])), 201, 'above the minimum').data;
    expectStatus(await admin.put(`/products/${p.id}`, { name: p.name, category_id: cat.id, cost: 6, selling_price: 10, top_customer_price: 10, jobber_price: 10 }), 200, 'cost up');
    expectStatus(await seller.put(`/invoices/${inv.id}`, draft([line(p, 5, 2)], { notes: 'Deliver Friday' })), 200, 'same price, same units');
    assert.equal((await seller.put(`/invoices/${inv.id}`, draft([line(p, 5, 3)]))).status, 409, 'a third unit at 5.00 is a new sale below 7.20');
    assert.equal((await seller.post('/invoices', draft([line(p, 5, 1)]))).status, 409, 'a new invoice at 5.00 is below 7.20');
  });
});

describe('quotations', () => {
  const quoteRow = async (id) => (await srv.db.query(`SELECT * FROM quotations WHERE id = $1`, [id])).rows[0];

  test('below the minimum: refused like an invoice; the holder saves with a note and it is logged with the quotation number', async () => {
    const r = await seller.post('/quotations', quote([line(widget, 9)]));
    assert.equal(r.status, 409);
    assert.equal(r.message, BELOW);
    assert.deepEqual(r.body.belowMinimum, { canSave: false, canApproveOnSpot: true, canHold: true });
    assert.deepEqual(r.body.problems[0].details.lines, [{ line: 1, productId: widget.id, product: widget.name }]);
    const q = expectStatus(await holder.post('/quotations', quote([line(widget, 9)], { belowMinimum: { note: 'Trade show price' } })), 201, 'holder').data;
    assert.equal(q.priceApproval, null);
    assert.deepEqual((await logOf(q.quoteNumber)).map((l) => [l.rules, l.reason]), [[['min_price'], 'Trade show price']]);
    const spot = expectStatus(await seller.post('/quotations', quote([line(widget, 9)], { belowMinimum: { note: 'Manager here', approver: { login: approver.username, password: approver.password } } })), 201, 'on the spot').data;
    assert.equal(spot.priceApproval, null);
    assert.equal((await logOf(spot.quoteNumber))[0].approved_by, await idOf(approver));
  });

  test('Pending approval holds it: not sent, approved, printed or converted until an approver approves; then it converts at its price without asking again', async () => {
    const made = await seller.post('/quotations', quote([line(widget, 9, 2)], { belowMinimum: { pending: true, note: 'Big order coming' } }));
    const q = expectStatus(made, 201, 'held').data;
    assert.equal(q.priceApproval, 'pending');
    assert.match(made.message, /waits for approval/);
    for (const status of ['sent', 'approved']) assert.equal((await seller.post(`/quotations/${q.id}/status`, { status })).status, 422, status);
    assert.equal((await admin.get(`/quotations/${q.id}/pdf`)).status, 422);
    assert.equal((await admin.post(`/quotations/${q.id}/email`, { to: 'someone@example.com' })).status, 422);
    const early = await seller.post('/invoices', draft([line(widget, 9, 2)], { quotationId: q.id }));
    assert.equal(early.status, 422);
    assert.match(early.message, /approval/i);

    const mine = await requestFor(q.id);
    assert.deepEqual([mine.kind, mine.number, mine.total], ['quotation', q.quoteNumber, 18]);
    expectStatus(await approver.post(`/price-approvals/${mine.id}/decide`, { approve: true, note: 'OK for this customer' }), 200, 'approve');
    assert.equal((await quoteRow(q.id)).price_approval, null);
    assert.deepEqual((await logOf(q.quoteNumber)).map((l) => l.reason), ['Big order coming / OK for this customer']);
    expectStatus(await seller.post(`/quotations/${q.id}/status`, { status: 'approved' }), 200, 'customer said yes');
    const stock = await stockOf(widget);
    const inv = expectStatus(await seller.post('/invoices', draft([line(widget, 9, 2)], { quotationId: q.id })), 201, 'converted at the approved price').data;
    assert.equal(inv.status, 'unpaid');
    assert.equal(await stockOf(widget), stock - 2);
  });

  test('a conversion that lowers a price can\'t be left pending', async () => {
    const q = expectStatus(await seller.post('/quotations', quote([line(widget, 12, 2)])), 201, 'quote').data;
    expectStatus(await seller.post(`/quotations/${q.id}/status`, { status: 'approved' }), 200, 'approved');
    const r = await seller.post('/invoices', draft([line(widget, 10, 2)], { quotationId: q.id, belowMinimum: { pending: true, note: 'Later' } }));
    assert.equal(r.status, 409);
    assert.equal(r.body.belowMinimum.canHold, false);
    assert.equal((await quoteRow(q.id)).status, 'approved', 'the quotation is still there');
  });

  test('rejected: it stays held until its prices are at the minimum again; an edit that is still low asks again', async () => {
    const q = expectStatus(await seller.post('/quotations', quote([line(widget, 9)], { belowMinimum: { pending: true, note: 'Try' } })), 201, 'held').data;
    const first = await requestFor(q.id);
    expectStatus(await approver.post(`/price-approvals/${first.id}/decide`, { approve: false, note: 'No' }), 200, 'reject');
    assert.equal((await quoteRow(q.id)).price_approval, 'rejected');
    assert.equal((await seller.post(`/quotations/${q.id}/status`, { status: 'sent' })).status, 422);
    const view = expectStatus(await admin.get(`/quotations/${q.id}`), 200, 'view').data;
    assert.deepEqual([view.priceApproval, view.approval.status, view.approval.decisionNote], ['rejected', 'rejected', 'No']);

    // still low: asked again, a new request replaces nothing decided
    assert.equal((await seller.put(`/quotations/${q.id}`, quote([line(widget, 10)]))).status, 409);
    expectStatus(await seller.put(`/quotations/${q.id}`, quote([line(widget, 10)], { belowMinimum: { pending: true, note: 'A bit more' } })), 200, 'held again');
    assert.equal((await quoteRow(q.id)).price_approval, 'pending');
    const second = await requestFor(q.id);
    assert.notEqual(second.id, first.id);
    // priced at the minimum: the hold and the open request go
    expectStatus(await seller.put(`/quotations/${q.id}`, quote([line(widget, 12)])), 200, 'at the minimum');
    assert.equal((await quoteRow(q.id)).price_approval, null);
    assert.equal(await requestFor(q.id), undefined);
    assert.equal((await srv.db.query(`SELECT status FROM price_approvals WHERE id = $1`, [second.id])).rows[0].status, 'withdrawn');
    expectStatus(await seller.post(`/quotations/${q.id}/status`, { status: 'sent' }), 200, 'sent');
  });

  test('a copy of a quotation with a low price is held for approval, whoever makes it: a copy has no note of its own', async () => {
    const q = expectStatus(await admin.post('/quotations', quote([line(widget, 9)], { belowMinimum: { note: 'Owner price' } })), 201, 'admin quote').data;
    const copy = expectStatus(await seller.post(`/quotations/${q.id}/duplicate`), 201, 'copy').data;
    assert.equal((await quoteRow(copy.id)).price_approval, 'pending');
    assert.equal((await requestFor(copy.id)).note, `Copy of ${q.quoteNumber}`);
    const own = expectStatus(await admin.post(`/quotations/${q.id}/duplicate`), 201, 'admin copy').data;
    assert.equal((await quoteRow(own.id)).price_approval, 'pending');
    // a copy priced at the minimum is not held
    const fine = expectStatus(await seller.post('/quotations', quote([line(widget, 12)])), 201, 'quote').data;
    const fineCopy = expectStatus(await seller.post(`/quotations/${fine.id}/duplicate`), 201, 'copy').data;
    assert.equal((await quoteRow(fineCopy.id)).price_approval, null);
  });
});

describe('Pending approval and the credit limit', () => {
  const rules = async (mode) => expectStatus(await admin.put('/settings/sales-rules', { creditLimitMode: mode, approvalMinutes: 60 }), 200, 'rules');
  const limited = async (type, value) => {
    const c = await fx.customer(admin);
    expectStatus(await admin.put(`/customers/${c.id}`, { name: c.name, creditLimitType: type, creditLimitValue: value }), 200, 'set limit');
    return c;
  };
  const lowerLimit = async (c) => expectStatus(await admin.put(`/customers/${c.id}`, { name: c.name, creditLimitType: 'amount', creditLimitValue: 50 }), 200, 'lower the limit');
  // 10 units at 9.00 = 90.00, below the minimum of 12.00
  const held90 = (c, extra = {}) => seller.post('/invoices', {
    ...draft([line(widget, 9, 10)], { belowMinimum: { pending: true, note: 'Asked for a deal' }, ...extra }), customerId: c.id, customerName: c.name,
  });
  const creditLog = async (number) => (await logOf(number)).filter((l) => l.rules.includes('credit_limit'));
  after(() => rules('approval'));

  test('invoices waiting for approval count against the limit: the second one that would pass it is refused at the save', async () => {
    await rules('block');
    const c = await limited('amount', 100);
    const first = expectStatus(await held90(c), 201, 'first held').data;
    const second = await held90(c);
    assert.equal(second.status, 409);
    assert.equal(second.body.blocked, true);
    assert.match(second.body.problems[0].message, /Waiting for approval \$90\.00 · This invoice \$90\.00 · Over by \$80\.00/);
    // an ordinary invoice is stopped by the held one too
    assert.equal((await seller.post('/invoices', { ...draft([line(widget, 15, 1)]), customerId: c.id, customerName: c.name })).status, 409);
    const st = expectStatus(await admin.get(`/customers/${c.id}/credit-status`), 200, 'credit status').data;
    assert.deepEqual([st.outstanding, st.heldOwed, st.heldCount], [0, 90, 1]);
    // inside the limit on its own, it is approved without a word about credit
    const mine = await requestFor(first.id);
    assert.equal(mine.creditLimit, undefined);
    expectStatus(await approver.post(`/price-approvals/${mine.id}/decide`, { approve: true, note: 'Fine' }), 200, 'approve');
    assert.equal((await fx.balance(admin, c.id)).unpaid, 90);
    assert.equal((await creditLog(first.invoiceNumber)).length, 0);
  });

  test('a limit counted in open invoices counts the waiting ones', async () => {
    await rules('block');
    const c = await limited('invoice_count', 1);
    expectStatus(await held90(c), 201, 'first held');
    const second = await held90(c);
    assert.equal(second.status, 409);
    assert.match(second.body.problems[0].message, /0 open invoices and 1 waiting for approval; the limit is 1/);
  });

  test('the limit is checked again at approval: refused under block, and the approver sees why on the list', async () => {
    await rules('block');
    const c = await limited('amount', 100);
    const inv = expectStatus(await held90(c), 201, 'held').data;
    await lowerLimit(c);
    const mine = await requestFor(inv.id);
    assert.equal(mine.creditLimit.blocked, true);
    assert.match(mine.creditLimit.message, /Limit \$50\.00 · Outstanding \$0\.00 · This invoice \$90\.00 · Over by \$40\.00/);
    for (const api of [approver, admin]) {
      const r = await api.post(`/price-approvals/${mine.id}/decide`, { approve: true, note: 'Fine', overLimit: true });
      assert.equal(r.status, 409);
      assert.equal(r.body.blocked, true);
    }
    assert.equal((await invoiceRow(inv.id)).status, 'pending_approval');
    assert.equal((await requestFor(inv.id)).status, 'requested', 'still waiting');
    // a rejection is never held up by the limit
    expectStatus(await approver.post(`/price-approvals/${mine.id}/decide`, { approve: false, note: 'Over the limit' }), 200, 'reject');
  });

  test('under warn the approver confirms the limit to approve, and the pass is logged', async () => {
    await rules('warn');
    const c = await limited('amount', 100);
    const inv = expectStatus(await held90(c), 201, 'held').data;
    await lowerLimit(c);
    const mine = await requestFor(inv.id);
    assert.equal(mine.creditLimit.blocked, false);
    const asked = await approver.post(`/price-approvals/${mine.id}/decide`, { approve: true, note: 'Fine' });
    assert.equal(asked.status, 409);
    assert.equal(asked.body.needsAcknowledge, true);
    assert.equal((await invoiceRow(inv.id)).status, 'pending_approval');
    expectStatus(await approver.post(`/price-approvals/${mine.id}/decide`, { approve: true, note: 'Fine', overLimit: true }), 200, 'approve over the limit');
    const [log] = await creditLog(inv.invoiceNumber);
    assert.deepEqual([log.mode, log.requested_by], ['warn', await idOf(approver)]);
  });

  test('under admin approval only the admin approves an invoice that passes the limit; the note is the reason', async () => {
    await rules('approval');
    const c = await limited('amount', 100);
    const inv = expectStatus(await held90(c), 201, 'held').data;
    await lowerLimit(c);
    const mine = await requestFor(inv.id);
    const staffTry = await approver.post(`/price-approvals/${mine.id}/decide`, { approve: true, note: 'Fine', overLimit: true });
    assert.equal(staffTry.status, 409);
    assert.match(staffTry.message, /An admin has to approve this invoice/);
    const asked = await admin.post(`/price-approvals/${mine.id}/decide`, { approve: true, note: 'Pays on Friday' });
    assert.equal(asked.status, 409);
    assert.equal(asked.body.canOverride, true);
    expectStatus(await admin.post(`/price-approvals/${mine.id}/decide`, { approve: true, note: 'Pays on Friday', overLimit: true }), 200, 'admin approves');
    const [log] = await creditLog(inv.invoiceNumber);
    const adminId = (await srv.db.query(`SELECT id FROM users WHERE email = $1`, [ADMIN.email])).rows[0].id;
    assert.deepEqual([log.mode, log.reason, log.approved_by], ['approval', 'Pays on Friday', adminId]);
  });

  test('a limit the invoice was let past when it was saved is logged then, its admin approval is used up, and it is not asked again', async () => {
    await rules('approval');
    const c = await limited('amount', 50);
    const body = { ...draft([line(widget, 9, 10)]), customerId: c.id, customerName: c.name };
    const ask = expectStatus(await seller.post('/invoices/rule-approvals', { ...body, note: 'Good customer' }), 201, 'ask').data;
    expectStatus(await admin.post(`/rule-approvals/${ask.id}/decide`, { approve: true, note: 'OK this once' }), 200, 'admin approves the limit');
    const pending = { belowMinimum: { pending: true, note: 'Asked for a deal' }, approvalId: ask.id };
    const inv = expectStatus(await seller.post('/invoices', { ...body, ...pending }), 201, 'held past the limit').data;
    const [log] = await creditLog(inv.invoiceNumber);
    assert.deepEqual([log.mode, log.approval_id], ['approval', ask.id]);
    assert.equal(expectStatus(await seller.get(`/rule-approvals/${ask.id}`), 200, 'approval').data.status, 'used');
    // the same approval does not save a second invoice
    const again = await seller.post('/invoices', { ...body, ...pending });
    assert.equal(again.status, 409);
    assert.equal(again.body.approvalProblem, 'already used for an invoice');
    // the approver decides the price only
    const mine = await requestFor(inv.id);
    assert.equal(mine.creditLimit, undefined);
    expectStatus(await approver.post(`/price-approvals/${mine.id}/decide`, { approve: true, note: 'Fine' }), 200, 'approve');
    assert.deepEqual((await logOf(inv.invoiceNumber)).map((l) => l.rules[0]).sort(), ['credit_limit', 'min_price']);
  });
});

describe('moving a product to a category with a lower minimum margin', () => {
  // edits products and imports them, sells and types prices; no "Sell below minimum price"
  const EDITS = {
    ...SELLS, products: { view: true, create: true, edit: true }, categories: { view: true, create: true },
    import_export: { view: true, create: true }, product_cost: {},
  };
  const REFUSED = 'Only the admin or someone with "Sell below minimum price" can move a product to a category with a lower minimum margin';
  let editor;
  let mover; // the same, with "Sell below minimum price"
  let low; // margin 5 %
  let none; // made by the editor: no margin
  const withMargin = async (percent) => {
    const c = await fx.category(admin);
    expectStatus(await admin.put(`/categories/${c.id}`, { name: c.name, status: true, minMarginPercent: percent }), 200, `margin ${percent}`);
    return c;
  };
  const form = (p, categoryId) => ({ name: p.name, cost: 10, selling_price: 15, top_customer_price: 15, jobber_price: 15, category_id: categoryId });
  const categoryOf = async (id) => (await srv.db.query(`SELECT category_id FROM products WHERE id = $1`, [id])).rows[0].category_id;
  const importAs = async (api, csv, mode = 'update') => {
    const res = await fetch(`${srv.url}/api/products/import?mode=${mode}`, {
      method: 'POST', headers: { 'X-Requested-With': 'XMLHttpRequest', 'Content-Type': 'text/csv', Cookie: api.cookie }, body: csv,
    });
    return { status: res.status, ...(await res.json()) };
  };

  before(async () => {
    editor = await fx.staff(admin, srv.url, EDITS);
    mover = await fx.staff(admin, srv.url, { ...EDITS, sell_below_minimum: { view: true } });
    low = await withMargin(5);
    none = await fx.category(editor);
    assert.equal((await srv.db.query(`SELECT min_margin_percent FROM categories WHERE id = $1`, [none.id])).rows[0].min_margin_percent, null);
  });

  test('the product form: staff without the right are refused a lower or no margin and the minimum stays; an equal or higher one saves', async () => {
    const p = await product(10, 15);
    for (const [what, to] of [['no margin', none], ['5 %', low]]) {
      const r = await editor.put(`/products/${p.id}`, form(p, to.id));
      assert.deepEqual([r.status, r.message, r.body.errors], [403, REFUSED, { category_id: REFUSED }], what);
    }
    assert.equal(await categoryOf(p.id), cat.id);
    assert.equal((await editor.post('/invoices', draft([line(p, 11)]))).status, 409, 'still 12.00 at the least');
    expectStatus(await editor.put(`/products/${p.id}`, { ...form(p, cat.id), name: `${p.name} renamed` }), 200, 'the same category');
    const same = await withMargin(20);
    const higher = await withMargin(30);
    expectStatus(await editor.put(`/products/${p.id}`, form(p, same.id)), 200, 'an equal margin');
    expectStatus(await editor.put(`/products/${p.id}`, form(p, higher.id)), 200, 'a higher margin');
    assert.equal((await editor.put(`/products/${p.id}`, form(p, cat.id))).status, 403, 'and not back down');
    // between two categories without a margin nothing is lowered
    const plain = await product(10, 15, { categoryId: none.id });
    expectStatus(await editor.put(`/products/${plain.id}`, form(plain, (await fx.category(editor)).id)), 200, 'no margin to no margin');
  });

  test('the product form: a holder of "Sell below minimum price" and the admin move it, and the minimum follows', async () => {
    const p = await product(10, 15);
    expectStatus(await mover.put(`/products/${p.id}`, form(p, none.id)), 200, 'the holder');
    assert.equal(await categoryOf(p.id), none.id);
    expectStatus(await editor.post('/invoices', draft([line(p, 10)])), 201, 'the cost is the minimum now');
    expectStatus(await admin.put(`/products/${p.id}`, form(p, cat.id)), 200, 'back up');
    expectStatus(await admin.put(`/products/${p.id}`, form(p, low.id)), 200, 'the admin');
    assert.equal(await categoryOf(p.id), low.id);
  });

  test('the matrix form: refused for staff without the right, with every flavour left where it was; the holder moves them all', async () => {
    const prices = { cost: 10, selling_price: 15, top_customer_price: 15, jobber_price: 15 };
    const item = { name: `Min Price Move Matrix ${seq++}`, category_id: cat.id, attr1_name: 'Flavor', attr1_values: ['Mint', 'Lime'], ...prices };
    const m = expectStatus(await admin.post('/matrices', { ...item, variants: [{ option1: 'Mint', quantity: 50, ...prices }, { option1: 'Lime', quantity: 50, ...prices }] }), 201, 'matrix').data;
    const variants = expectStatus(await admin.get(`/matrices/${m.id}`), 200, 'matrix').data.variants;
    const save = (api, extra) => api.put(`/matrices/${m.id}`, { ...item, ...extra, variants: variants.map((v) => ({ id: v.id, option1: v.option1, ...prices })) });
    const where = async () => {
      const own = (await srv.db.query(`SELECT category_id FROM product_matrices WHERE id = $1`, [m.id])).rows[0].category_id;
      return [...new Set([own, ...(await Promise.all(variants.map((v) => categoryOf(v.id))))])];
    };
    const r = await save(editor, { category_id: none.id, description: 'moved' });
    assert.deepEqual([r.status, r.message, r.body.errors], [403, REFUSED, { category_id: REFUSED }]);
    assert.deepEqual(await where(), [cat.id]);
    assert.equal((await admin.get(`/matrices/${m.id}`)).data.description, '', 'nothing of the refused save is kept');
    assert.equal((await editor.post('/invoices', draft([line(variants[0], 11)]))).status, 409);
    expectStatus(await save(editor, { description: 'same category' }), 200, 'another field');
    expectStatus(await save(mover, { category_id: none.id }), 200, 'the holder');
    assert.deepEqual(await where(), [none.id]);
    expectStatus(await editor.post('/invoices', draft([line(variants[0], 10)])), 201, 'at cost now');
    expectStatus(await save(admin, { category_id: cat.id }), 200, 'the admin, back up');
    expectStatus(await save(admin, { category_id: low.id }), 200, 'the admin, down');
    assert.deepEqual(await where(), [low.id]);
  });

  test('the import: a row that moves a product to a lower margin is refused for staff without the right, as is a product joining a matrix item of a lower margin; the rest of the file is imported', async () => {
    const tag = `Min Price Import ${seq++}`;
    const p = await product(10, 15, { name: `${tag} plain` });
    const other = await product(10, 15, { name: `${tag} other` });
    const flavour = await product(10, 15, { name: `${tag} juice (Mint)` });
    const prices = { cost: 10, selling_price: 15, top_customer_price: 15, jobber_price: 15 };
    expectStatus(await admin.post('/matrices', {
      name: `${tag} juice`, category_id: none.id, attr1_name: 'Flavor', attr1_values: ['Lime'], ...prices, variants: [{ option1: 'Lime', ...prices }],
    }), 201, 'matrix without a margin');
    const csv = [
      'name,category,description',
      `${p.name},${none.name},to no margin`,
      `${other.name},${cat.name},stays`,
      `${flavour.name},,joins the matrix item`,
      `${tag} new,${tag} new category,a new product`,
    ].join('\n');

    const refused = await importAs(editor, csv);
    assert.equal(refused.status, 200, refused.message);
    assert.deepEqual(refused.data.errors.map((e) => [e.name, e.message]), [[flavour.name, REFUSED], [p.name, REFUSED]]);
    assert.deepEqual([refused.data.created, refused.data.updated], [1, 1], 'the other rows are imported');
    assert.deepEqual([await categoryOf(p.id), await categoryOf(flavour.id)], [cat.id, cat.id]);
    const kept = (await srv.db.query(`SELECT description, matrix_id FROM products WHERE id = ANY($1::uuid[]) ORDER BY name`, [[p.id, flavour.id]])).rows;
    assert.deepEqual(kept, [{ description: '', matrix_id: null }, { description: '', matrix_id: null }], 'a refused row changes nothing');
    assert.equal((await editor.post('/invoices', draft([line(p, 11)]))).status, 409);
    // a file that only adds products still moves the one that joins a matrix item
    const skipped = await importAs(editor, csv, 'skip');
    assert.deepEqual(skipped.data.errors.map((e) => e.message), [REFUSED], 'joining a matrix item is a move in this mode too');
    assert.equal(await categoryOf(flavour.id), cat.id);

    const moved = await importAs(mover, csv);
    assert.equal(moved.status, 200, moved.message);
    assert.deepEqual(moved.data.errors, []);
    assert.deepEqual([await categoryOf(p.id), await categoryOf(flavour.id), await categoryOf(other.id)], [none.id, none.id, cat.id]);
    assert.equal((await srv.db.query(`SELECT name FROM products WHERE id = $1`, [flavour.id])).rows[0].name, `${tag} juice - Mint`);
  });
});

describe("lowering a product's cost", () => {
  // edits products and imports them, sells, types prices and sees the cost; no "Sell below minimum price"
  const EDITS = { ...SELLS, products: { view: true, create: true, edit: true }, import_export: { view: true, create: true } };
  const REFUSED = 'Only the admin or someone with "Sell below minimum price" can lower a product\'s cost';
  let editor;
  let lowerer; // the same, with "Sell below minimum price"
  const form = (p, cost) => ({ name: p.name, cost, selling_price: 15, top_customer_price: 15, jobber_price: 15, category_id: cat.id });
  const costOf = async (id) => Number((await srv.db.query(`SELECT cost FROM products WHERE id = $1`, [id])).rows[0].cost);
  const importAs = async (api, csv, mode = 'update') => {
    const res = await fetch(`${srv.url}/api/products/import?mode=${mode}`, {
      method: 'POST', headers: { 'X-Requested-With': 'XMLHttpRequest', 'Content-Type': 'text/csv', Cookie: api.cookie }, body: csv,
    });
    return { status: res.status, ...(await res.json()) };
  };

  before(async () => {
    editor = await fx.staff(admin, srv.url, EDITS);
    lowerer = await fx.staff(admin, srv.url, { ...EDITS, sell_below_minimum: { view: true } });
  });

  test('the product form: staff without the right are refused a lower cost and the minimum stays; the same cost or a higher one saves', async () => {
    const p = await product(10, 15);
    assert.equal((await editor.post('/invoices', draft([line(p, 11)]))).status, 409, '12.00 at the least');
    for (const cost of [1, 9.99, 0]) {
      const r = await editor.put(`/products/${p.id}`, form(p, cost));
      assert.deepEqual([r.status, r.message, r.body.errors], [403, REFUSED, { cost: REFUSED }], `cost ${cost}`);
    }
    assert.equal(await costOf(p.id), 10);
    assert.equal((await editor.post('/invoices', draft([line(p, 11)]))).status, 409, 'still 12.00 at the least');
    expectStatus(await editor.put(`/products/${p.id}`, { ...form(p, 10), name: `${p.name} renamed` }), 200, 'the same cost');
    expectStatus(await editor.put(`/products/${p.id}`, form(p, 12.5)), 200, 'a higher cost');
    assert.equal(await costOf(p.id), 12.5);
    assert.equal((await editor.put(`/products/${p.id}`, form(p, 10))).status, 403, 'and not back down');
    // without "See cost prices" the form's cost is not taken at all, so nothing is lowered and nothing refused
    const blind = await fx.staff(admin, srv.url, { ...EDITS, product_cost: {} });
    expectStatus(await blind.put(`/products/${p.id}`, form(p, 1)), 200, 'the cost they sent is ignored');
    assert.equal(await costOf(p.id), 12.5);
  });

  test('the product form: a holder of "Sell below minimum price" and the admin lower it, and the minimum follows', async () => {
    const p = await product(10, 15);
    expectStatus(await lowerer.put(`/products/${p.id}`, form(p, 5)), 200, 'the holder');
    assert.equal(await costOf(p.id), 5);
    expectStatus(await editor.post('/invoices', draft([line(p, 6)])), 201, '6.00 is the minimum now');
    expectStatus(await admin.put(`/products/${p.id}`, form(p, 1)), 200, 'the admin');
    assert.equal(await costOf(p.id), 1);
  });

  test('the matrix form: a lower cost on a flavour is refused for staff without the right and nothing is saved; a higher one saves; the holder lowers it', async () => {
    const prices = { cost: 10, selling_price: 15, top_customer_price: 15, jobber_price: 15 };
    const item = { name: `Min Price Cost Matrix ${seq++}`, category_id: cat.id, attr1_name: 'Flavor', attr1_values: ['Mint', 'Lime'], ...prices };
    const m = expectStatus(await admin.post('/matrices', { ...item, variants: [{ option1: 'Mint', quantity: 50, ...prices }, { option1: 'Lime', quantity: 50, ...prices }] }), 201, 'matrix').data;
    const variants = expectStatus(await admin.get(`/matrices/${m.id}`), 200, 'matrix').data.variants;
    const [mint, lime] = ['Mint', 'Lime'].map((o) => variants.find((v) => v.option1 === o));
    // `costs`: Mint's and Lime's
    const save = (api, costs, extra = {}) => api.put(`/matrices/${m.id}`, {
      ...item, ...extra, variants: [mint, lime].map((v, i) => ({ id: v.id, option1: v.option1, ...prices, cost: costs[i] })),
    });
    const stored = async () => [await costOf(mint.id), await costOf(lime.id)];
    const r = await save(editor, [12, 9], { description: 'cheaper lime' });
    assert.deepEqual([r.status, r.message, r.body.errors], [403, REFUSED, { variants: REFUSED }]);
    assert.deepEqual(await stored(), [10, 10], 'the raise sent with it is not saved either');
    assert.equal((await admin.get(`/matrices/${m.id}`)).data.description, '');
    assert.equal((await editor.post('/invoices', draft([line(lime, 11)]))).status, 409);
    expectStatus(await save(editor, [12, 10]), 200, 'a raise and the same cost');
    // the item's own cost only fills in flavours added later: it lowers no minimum
    expectStatus(await save(editor, [12, 10], { cost: 4 }), 200, "the item's own cost");
    assert.deepEqual(await stored(), [12, 10]);
    expectStatus(await save(lowerer, [12, 6]), 200, 'the holder');
    expectStatus(await save(admin, [3, 6]), 200, 'the admin');
    assert.deepEqual(await stored(), [3, 6]);
  });

  test('the import: a row that lowers the cost of a product or flavour is refused for staff without the right; the rest of the file is imported', async () => {
    const tag = `Min Price Cost Import ${seq++}`;
    const p = await product(10, 15, { name: `${tag} plain` });
    const other = await product(10, 15, { name: `${tag} other` });
    const joins = await product(10, 15, { name: `${tag} juice (Mint)` });
    const prices = { cost: 10, selling_price: 15, top_customer_price: 15, jobber_price: 15 };
    const m = expectStatus(await admin.post('/matrices', {
      name: `${tag} juice`, category_id: cat.id, attr1_name: 'Flavor', attr1_values: ['Lime'], ...prices, variants: [{ option1: 'Lime', ...prices }],
    }), 201, 'matrix').data;
    const lime = expectStatus(await admin.get(`/matrices/${m.id}`), 200, 'matrix').data.variants[0];
    const csv = [
      'name,cost,description',
      `${p.name},4,cheaper`,
      `${other.name},12.5,dearer`,
      `${tag} juice (Lime),3,cheaper flavour`,
      `${joins.name},2,joins the matrix item cheaper`,
      `${tag} new,1,a new product`,
    ].join('\n');
    const costs = async () => Promise.all([p, other, lime, joins].map((x) => costOf(x.id)));

    const refused = await importAs(editor, csv);
    assert.equal(refused.status, 200, refused.message);
    assert.deepEqual(refused.data.errors.map((e) => [e.name, e.message]), [[`${tag} juice (Lime)`, REFUSED], [joins.name, REFUSED], [p.name, REFUSED]]);
    assert.deepEqual([refused.data.created, refused.data.updated], [1, 1], 'the raise and the new product are imported');
    assert.deepEqual(await costs(), [10, 12.5, 10, 10]);
    const kept = (await srv.db.query(`SELECT description, matrix_id FROM products WHERE id = ANY($1::uuid[]) ORDER BY name`, [[p.id, joins.id]])).rows;
    assert.deepEqual(kept, [{ description: '', matrix_id: null }, { description: '', matrix_id: null }], 'a refused row changes nothing');
    // a file without a cost column, or with the cost as it is, lowers nothing
    const plain = await importAs(editor, ['name,cost,description', `${p.name},10,the same cost`, `${other.name},,no cost given`].join('\n'));
    assert.deepEqual([plain.data.errors, plain.data.updated], [[], 2]);

    const lowered = await importAs(lowerer, csv);
    assert.equal(lowered.status, 200, lowered.message);
    assert.deepEqual(lowered.data.errors, []);
    assert.deepEqual(await costs(), [4, 12.5, 3, 2]);
  });

  test("a receiving saves the vendor's price as the cost, lower or not, without the right", async () => {
    const p = await product(10, 15);
    const receiver = await fx.staff(admin, srv.url, { ...EDITS, receiving: { view: true, create: true } });
    const v = expectStatus(await admin.post('/vendors', { name: `Min Price Cost Vendor ${seq++}` }), 201, 'vendor').data;
    const r = await receiver.post('/receivings', { vendorId: v.id, vendorName: v.name, receivedDate: today(), priceRule: 'none', items: [{ productId: p.id, quantity: 1, cost: 7 }] });
    assert.equal(r.status, 201, r.message);
    assert.equal(await costOf(p.id), 7);
    assert.equal((await editor.put(`/products/${p.id}`, form(p, 6))).status, 403, 'the form still refuses them a lower one');
  });
});

describe('the minimum profit in $ and for the whole shop (2026-12-24)', () => {
  const shop = (kind, value, api = admin) => api.put('/settings/min-profit', { kind, value });
  const save = (p, rate, api = seller) => api.post('/invoices', draft([line(p, rate)]));
  const own = (c, body) => admin.put(`/categories/${c.id}`, { name: c.name, status: true, ...body });
  after(() => shop('amount', ''));

  test('$0.25 over a $1 cost: 1.24 is refused and 1.25 saves, for a category with nothing of its own', async () => {
    const c = await fx.category(admin);
    const p = await product(1, 2, { categoryId: c.id });
    expectStatus(await save(p, 1), 201, 'none set: at cost');
    expectStatus(await shop('amount', 0.25), 200, 'shop');
    assert.deepEqual((await admin.get('/settings/min-profit')).data, { kind: 'amount', value: 0.25 });
    assert.equal((await save(p, 1.24)).status, 409);
    expectStatus(await save(p, 1.25), 201, 'at the minimum');
    expectStatus(await shop('percent', 50), 200, 'in %');
    assert.equal((await save(p, 1.49)).status, 409);
    expectStatus(await save(p, 1.5), 201, 'cost + 50%');
    expectStatus(await shop('amount', ''), 200, 'none again');
    expectStatus(await save(p, 1), 201, 'at cost again');
  });

  test('a category\'s own comes first, in $ or in %, 0 included; giving one clears the other', async () => {
    const c = await fx.category(admin);
    const p = await product(10, 20, { categoryId: c.id });
    expectStatus(await shop('amount', 5), 200, 'shop');
    assert.equal((await save(p, 14.99)).status, 409, 'the shop\'s');
    assert.equal(Number(expectStatus(await own(c, { minProfitAmount: 1 }), 200, '$1').data.minProfitAmount), 1);
    assert.equal((await save(p, 10.99)).status, 409);
    expectStatus(await save(p, 11), 201, 'cost + $1');
    const inPercent = expectStatus(await own(c, { minMarginPercent: 20 }), 200, '20%').data;
    assert.deepEqual([Number(inPercent.minMarginPercent), inPercent.minProfitAmount], [20, null]);
    assert.equal((await save(p, 11.99)).status, 409);
    expectStatus(await own(c, {}), 200, 'a save without it keeps it');
    assert.equal((await save(p, 11.99)).status, 409);
    expectStatus(await own(c, { minProfitAmount: 0 }), 200, '0');
    expectStatus(await save(p, 10), 201, 'at cost, whatever the shop\'s is');
    assert.equal((await own(c, { minProfitAmount: 1, minMarginPercent: 5 })).status, 422, 'not both');
    for (const bad of [-1, 1.234, 'abc']) assert.equal((await own(c, { minProfitAmount: bad })).status, 422, `${bad}`);
  });

  test('only the admin sets it; it is read with "See cost prices"', async () => {
    const editor = await fx.staff(admin, srv.url, { settings: { view: true, edit: true }, categories: { view: true, edit: true } });
    assert.equal((await shop('amount', 0, editor)).status, 403);
    expectStatus(await editor.get('/settings/min-profit'), 200, 'read');
    const blind = await fx.staff(admin, srv.url, { settings: { view: true, edit: true }, categories: { view: true }, products: { view: true }, product_cost: {} });
    assert.equal((await blind.get('/settings/min-profit')).status, 403);
    assert.equal('shopMinProfit' in (await blind.get('/categories')).data, false);
    assert.ok((await blind.get('/categories/options')).data.every((x) => !('minProfit' in x)));
    assert.equal((await shop('percent', 1001)).status, 422);
    assert.equal((await shop('dollars', 1)).status, 422);
  });

  test('moving a product to a category that asks less is compared on its cost, $ against %', async () => {
    const editor = await fx.staff(admin, srv.url, { products: { view: true, edit: true }, categories: { view: true } });
    const [quarter, tenth] = [await fx.category(admin), await fx.category(admin)];
    expectStatus(await own(quarter, { minProfitAmount: 0.25 }), 200, '$0.25');
    expectStatus(await own(tenth, { minMarginPercent: 10 }), 200, '10%');
    const move = async (cost, from, to) => {
      const p = await product(cost, 50, { categoryId: from.id });
      const now = expectStatus(await editor.get(`/products/${p.id}`), 200, 'read').data;
      return (await editor.put(`/products/${p.id}`, { ...now, name: p.name, category_id: to.id })).status;
    };
    assert.equal(await move(1, quarter, tenth), 403, '0.25 → 0.10');
    assert.equal(await move(1, tenth, quarter), 200, '0.10 → 0.25');
    assert.equal(await move(10, quarter, tenth), 200, '0.25 → 1.00');
    assert.equal(await move(10, tenth, quarter), 403, '1.00 → 0.25');
  });

  test('the check while typing: which lines, the numbers only with "See cost prices"; an agreed price does not ask again', async () => {
    expectStatus(await shop('amount', ''), 200, 'none');
    const check = (api, items, extra = {}) => api.post('/price-approvals/check', { items, ...extra });
    const items = [line(widget, 12), line(widget, 11.99)];
    assert.deepEqual(expectStatus(await check(seller, items), 200, 'seller').data.lines, [{ line: 2, productId: widget.id, product: widget.name }]);
    const seen = expectStatus(await check(costSeller, items), 200, 'cost seller').data.lines;
    assert.deepEqual([seen.length, seen[0].line, seen[0].minimum], [1, 2, 12]);
    assert.deepEqual((await check(seller, [])).data.lines, []);
    assert.equal((await check(seller, [{ productId: 'x', quantity: 1, rate: 1 }])).status, 422);
    const none = await fx.staff(admin, srv.url, { products: { view: true } });
    assert.equal((await check(none, items)).status, 403);
    const inv = expectStatus(await holder.post('/invoices', { ...draft([line(widget, 9)]), belowMinimum: { note: 'agreed' } }), 201, 'agreed').data;
    assert.deepEqual((await check(seller, [line(widget, 9)], { invoiceId: inv.id })).data.lines, []);
    assert.equal((await check(seller, [line(widget, 8)], { invoiceId: inv.id })).data.lines.length, 1);
  });
});
