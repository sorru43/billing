// Invoice cancel and delete (REQ-10.01 to REQ-10.08): a new invoice can be cancelled for 5 minutes while
// nothing is paid or returned on it, which puts its stock back and stops it being a sale; only a paid
// invoice can be deleted, and that moves no stock.
// Own database billing_autotest_cancel, port 3794.
import { test, before, after, describe } from 'node:test';
import assert from 'node:assert/strict';
import { startServer, Api, ADMIN, expectStatus, today } from '../lib/harness.js';
import * as fx from '../lib/fixtures.js';
import { pdfPages } from '../lib/pdf.js';

let srv;
let admin;
let main; // the default location
let wh;
let shop;
let cat;
let archive; // server/src/archive.js on this test's database (the last test)

let seq = 0;
const location = async (extra = {}) => expectStatus(await admin.post('/locations', {
  code: `C${Date.now().toString(36).slice(-4)}${seq++}`.toUpperCase(), name: `Cancel Loc ${seq}`, type: 'warehouse', canSell: true, ...extra,
}), 201, 'location').data;
// a product counted at each location given: [[loc, n], ...]
const product = async (counts) => {
  const p = await fx.product(admin, { name: `Cancel product ${seq++}`, quantity: 0, categoryId: cat.id });
  for (const [loc, n] of counts) await fx.countAt(admin, p.id, loc.id, n);
  return p;
};
const sale = (p, quantity, extra = {}) => ({
  invoiceDate: today(), customerName: 'Walk-in Cancel', customerId: null, priceLevel: 'selling',
  items: [{ productId: p.id, quantity, rate: 10 }], payment: { isNotPaid: true }, ...extra,
});
const forCustomer = (c) => ({ customerName: c.name, customerId: c.id });
const make = async (body, api = admin) => expectStatus(await api.post('/invoices', body), 201, 'invoice').data;
const cancel = (inv, api = admin) => api.post(`/invoices/${inv.id}/cancel`);
const stock = async (productId) => {
  const { rows } = await srv.db.query(`SELECT location_id, quantity FROM product_stock WHERE product_id = $1`, [productId]);
  return Object.fromEntries(rows.map((r) => [r.location_id, r.quantity]));
};
const cancelMoves = async (inv) =>
  (await srv.db.query(
    `SELECT product_id, location_id, delta, ref_type, ref_number FROM stock_movements WHERE reason = 'invoice_cancel' AND ref_id = $1 ORDER BY delta`, [inv.id],
  )).rows;
const mismatches = async () =>
  (await srv.db.query(
    `SELECT p.id FROM products p LEFT JOIN product_stock s ON s.product_id = p.id
      GROUP BY p.id HAVING p.quantity <> coalesce(sum(s.quantity), 0)`,
  )).rows;
const statusOf = async (inv) => (await srv.db.query(`SELECT status FROM invoices WHERE id = $1`, [inv.id])).rows[0]?.status;
const age = (inv, interval) => srv.db.query(`UPDATE invoices SET created_at = now() - $2::interval WHERE id = $1`, [inv.id, interval]);
const tied = async (loc, rights) => {
  const a = await fx.staff(admin, srv.url, rights);
  await srv.db.query(`UPDATE users SET location_id = $1 WHERE username = $2`, [loc.id, a.username]);
  return a;
};
const BILLING = { invoices: { create: true }, invoices_unpaid: { view: true, edit: true, delete: true }, invoices_paid: { view: true, edit: true, delete: true }, invoice_history: { view: true } };
const OLD = 'This invoice is more than 5 minutes old: record a return instead.';
const PAID_ONLY = 'Only a paid invoice can be deleted. Cancel it within 5 minutes of creating it, or record a return.';

before(async () => {
  srv = await startServer({ name: 'billing_autotest_cancel', port: 3794 });
  admin = await new Api(srv.url).login(ADMIN.email, ADMIN.password);
  cat = await fx.category(admin);
  main = (await admin.get('/locations/options')).data.find((l) => l.isDefault);
  wh = await location({ name: 'Cancel WH' });
  shop = await location({ name: 'Cancel Shop', type: 'shop' });
});
after(async () => {
  await archive?.pool.end();
  await srv?.stop();
});

describe('cancelling a new invoice', () => {
  test('puts every line back where it was sold, a matrix variant included, and takes it off what the customer owes', async () => {
    const p = await product([[wh, 6], [main, 4]]);
    const variant = (option1) => ({ option1, quantity: 0, cost: 5, selling_price: 10, top_customer_price: 10, jobber_price: 10 });
    const made = expectStatus(await admin.post('/matrices', {
      name: `Cancel Matrix ${seq++}`, category_id: cat.id, attr1_name: 'Flavor', attr1_values: ['Mint'], cost: 5, selling_price: 10,
      top_customer_price: 10, jobber_price: 10, variants: [variant('Mint')],
    }), 201).data;
    const mint = { id: (await admin.get(`/matrices/${made.id}`)).data.variants[0].id };
    await fx.countAt(admin, mint.id, wh.id, 3);
    const c = await fx.customer(admin);
    expectStatus(await admin.put(`/customers/${c.id}`, { name: c.name, creditLimitType: 'amount', creditLimitValue: 100 }), 200, 'limit');

    const inv = await make({
      ...sale(p, 4, { locationId: wh.id, ...forCustomer(c) }),
      items: [{ productId: p.id, quantity: 3, rate: 10 }, { productId: mint.id, quantity: 2, rate: 10 }, { productId: p.id, quantity: 1, rate: 10 }],
    });
    assert.deepEqual([await stock(p.id), await stock(mint.id)], [{ [wh.id]: 2, [main.id]: 4 }, { [wh.id]: 1 }]);
    assert.equal((await fx.balance(admin, c.id)).balance, 60);
    assert.equal((await admin.get(`/customers/${c.id}/credit-status`)).data.usedPercent, 60);

    const done = expectStatus(await cancel(inv), 200, 'cancel');
    assert.equal(done.message, `Invoice ${inv.invoiceNumber} cancelled. Its stock is back.`);
    assert.deepEqual([await stock(p.id), await stock(mint.id)], [{ [wh.id]: 6, [main.id]: 4 }, { [wh.id]: 3 }]);
    assert.deepEqual(await cancelMoves(inv), [
      { product_id: mint.id, location_id: wh.id, delta: 2, ref_type: 'invoice', ref_number: inv.invoiceNumber },
      { product_id: p.id, location_id: wh.id, delta: 4, ref_type: 'invoice', ref_number: inv.invoiceNumber },
    ]);
    assert.deepEqual(await mismatches(), []);

    const after = await fx.balance(admin, c.id);
    assert.deepEqual([after.balance, after.unpaid, after.total, after.invoiceCount], [0, 0, 0, 0]);
    const credit = (await admin.get(`/customers/${c.id}/credit-status`)).data;
    assert.deepEqual([credit.usedPercent, credit.outstanding, credit.openCount], [0, 0, 0]);

    const kept = expectStatus(await admin.get(`/invoices/${inv.id}`), 200, 'still opens').data;
    assert.equal(kept.status, 'cancelled');
    assert.ok(kept.cancelledAt);
    assert.equal(kept.cancelSecondsLeft, null);
    const history = (await admin.get(`/products/${p.id}/movements`)).data.movements.find((m) => m.reason === 'invoice_cancel');
    assert.equal(history.refId, inv.id, 'the invoice is still there to link to');
  });

  test('is refused once the invoice is more than 5 minutes old, and an edit does not start the clock again', async () => {
    const p = await product([[main, 5]]);
    const fresh = await make(sale(p, 1));
    await age(fresh, '4 minutes 30 seconds');
    const left = (await admin.get(`/invoices/${fresh.id}`)).data.cancelSecondsLeft;
    assert.ok(left > 0 && left <= 30, `seconds left: ${left}`);
    expectStatus(await cancel(fresh), 200, 'inside the window');

    const old = await make(sale(p, 2));
    await age(old, '5 minutes 1 second');
    expectStatus(await admin.put(`/invoices/${old.id}`, sale(p, 3)), 200, 'edit');
    assert.equal((await admin.get(`/invoices/${old.id}`)).data.cancelSecondsLeft, null);
    const refused = await cancel(old);
    assert.equal(refused.status, 422);
    assert.equal(refused.message, OLD);
    assert.equal(await statusOf(old), 'unpaid');
    assert.deepEqual(await stock(p.id), { [main.id]: 2 });
    assert.deepEqual(await cancelMoves(old), []);
  });

  test('is refused after a payment, a pending cheque, a payment that was cancelled, credit used on it, or a return', async () => {
    const p = await product([[main, 50]]);
    const unchanged = async (inv, r, message) => {
      assert.equal(r.status, 422, message);
      assert.equal(r.message, message);
      assert.notEqual(await statusOf(inv), 'cancelled');
      assert.deepEqual(await cancelMoves(inv), []);
    };

    const part = await make(sale(p, 2, { payment: { cash: 5 } }));
    await unchanged(part, await cancel(part), `A payment has been recorded on ${part.invoiceNumber}, so it can't be cancelled: record a return instead.`);

    const paid = await make(sale(p, 2, { payment: { cash: 20 } }));
    assert.equal(paid.status, 'paid');
    await unchanged(paid, await cancel(paid), "A paid invoice can't be cancelled: record a return instead.");

    const cheque = await make(sale(p, 2, { payment: { check: 20, checkNumber: 'C-1' } }));
    assert.equal(cheque.status, 'unpaid');
    await unchanged(cheque, await cancel(cheque), `A payment on ${cheque.invoiceNumber} is still pending clearance, so the invoice can't be cancelled`);
    const [pending] = (await admin.get(`/invoices/${cheque.id}`)).data.payments;
    expectStatus(await admin.post(`/payments/${pending.id}/cancel`, {}), 200, 'cancel the payment');
    await unchanged(cheque, await cancel(cheque), `A payment has been recorded on ${cheque.invoiceNumber}, so it can't be cancelled: record a return instead.`);

    const c = await fx.customer(admin);
    expectStatus(await admin.post(`/customers/${c.id}/payments`, { amount: 5, paymentMethod: 'cash' }), 200, 'money on account');
    const credited = await make(sale(p, 2, forCustomer(c)));
    assert.equal(credited.paidAmount, 5);
    const recorded = (inv) => `A payment has been recorded on ${inv.invoiceNumber}, so it can't be cancelled: record a return instead.`;
    await unchanged(credited, await cancel(credited), recorded(credited));
    // the payment behind that credit bounces: the invoice owes it all again, and a payment was still recorded on it
    const [behind] = (await admin.get(`/invoices/${credited.id}`)).data.payments;
    expectStatus(await admin.post(`/payments/${behind.id}/bounce`, {}), 200, 'bounce the credit');
    assert.equal((await admin.get(`/invoices/${credited.id}`)).data.paidAmount, 0);
    await unchanged(credited, await cancel(credited), recorded(credited));

    // a payment on account that ran on to the invoice, then bounced
    const c2 = await fx.customer(admin);
    const ranOn = await make(sale(p, 2, forCustomer(c2)));
    const onAccount = expectStatus(await admin.post(`/customers/${c2.id}/payments`, { amount: 5, paymentMethod: 'cash' }), 200, 'on account').data.payment;
    assert.equal((await admin.get(`/invoices/${ranOn.id}`)).data.paidAmount, 5);
    expectStatus(await admin.post(`/payments/${onAccount.id}/bounce`, {}), 200, 'bounce');
    const reopened = (await admin.get(`/invoices/${ranOn.id}`)).data;
    assert.deepEqual([reopened.status, reopened.paidAmount], ['unpaid', 0]);
    await unchanged(ranOn, await cancel(ranOn), recorded(ranOn));

    // credit with no payment behind it (a return on another invoice)
    const c3 = await fx.customer(admin);
    const first = await make(sale(p, 1, { ...forCustomer(c3), payment: { cash: 10 } }));
    expectStatus(await admin.post('/returns', { invoiceId: first.id, settlement: 'credit', items: [{ productId: p.id, quantity: 1 }] }), 201, 'credit return');
    const fromCredit = await make(sale(p, 2, forCustomer(c3)));
    assert.equal(fromCredit.paidAmount, 10);
    await unchanged(fromCredit, await cancel(fromCredit), `10.00 of ${fromCredit.invoiceNumber} was paid from the customer's account, so it can't be cancelled: record a return instead.`);

    const returned = await make(sale(p, 2));
    const ret = expectStatus(await admin.post('/returns', { invoiceId: returned.id, settlement: 'credit', items: [{ productId: p.id, quantity: 1 }] }), 201).data;
    await unchanged(returned, await cancel(returned), `Invoice ${returned.invoiceNumber} has returns (${ret.returnNumber}), so it can't be cancelled`);

    for (const inv of [part, paid, cheque, credited, ranOn, fromCredit, returned]) {
      assert.equal((await admin.get(`/invoices/${inv.id}`)).data.cancelSecondsLeft, null, inv.invoiceNumber);
    }
  });

  test('a second cancel, and two at once, put the stock back once', async () => {
    const p = await product([[main, 9]]);
    const inv = await make(sale(p, 4));
    expectStatus(await cancel(inv), 200);
    const again = await cancel(inv);
    assert.equal(again.status, 409);
    assert.equal(again.message, `Invoice ${inv.invoiceNumber} is already cancelled`);
    assert.deepEqual(await stock(p.id), { [main.id]: 9 });

    const twice = await make(sale(p, 3));
    const both = await Promise.all([cancel(twice), cancel(twice), cancel(twice)]);
    assert.deepEqual(both.map((x) => x.status).sort(), [200, 409, 409]);
    assert.deepEqual(await stock(p.id), { [main.id]: 9 });
    assert.equal((await cancelMoves(twice)).length, 1);
    assert.equal((await admin.post('/invoices/00000000-0000-4000-8000-000000000000/cancel')).status, 404);
    assert.deepEqual(await mismatches(), []);
  });

  test('a product deleted since is skipped; the rest still goes back', async () => {
    const gone = await product([[main, 2]]);
    const stays = await product([[main, 2]]);
    const inv = await make({ ...sale(gone, 2), items: [{ productId: gone.id, quantity: 2, rate: 10 }, { productId: stays.id, quantity: 1, rate: 10 }] });
    await srv.db.query(`DELETE FROM products WHERE id = $1`, [gone.id]);
    expectStatus(await cancel(inv), 200);
    assert.deepEqual(await stock(stays.id), { [main.id]: 2 });
    assert.equal((await cancelMoves(inv)).length, 1);
  });
});

describe('a cancelled invoice', () => {
  test("can't be edited, paid, marked unpaid, returned, emailed, deleted or cancelled again, and its PDF says CANCELLED", async () => {
    const p = await product([[main, 9]]);
    const c = await fx.customer(admin);
    const inv = await make(sale(p, 2, forCustomer(c)));
    const walkIn = await make(sale(p, 1));
    for (const x of [inv, walkIn]) expectStatus(await cancel(x), 200);
    const n = inv.invoiceNumber;
    const refused = (r, done) => {
      assert.equal(r.status, 422, done);
      assert.equal(r.message, `Invoice ${n} was cancelled, so it can't be ${done}`);
    };
    refused(await admin.get(`/invoices/${inv.id}/edit`), 'edited');
    refused(await admin.put(`/invoices/${inv.id}`, sale(p, 1, forCustomer(c))), 'edited');
    refused(await admin.patch(`/invoices/${inv.id}/status`, { status: 'paid', paymentMethod: 'cash' }), 'paid');
    refused(await admin.patch(`/invoices/${inv.id}/status`, { status: 'unpaid' }), 'marked unpaid');
    refused(await admin.post(`/customers/${c.id}/payments`, { amount: 5, paymentMethod: 'cash', invoiceId: inv.id }), 'paid');
    refused(await admin.get('/returns/lookup', { number: n }), 'returned');
    refused(await admin.post('/returns', { invoiceId: inv.id, settlement: 'refund', items: [{ productId: p.id, quantity: 1 }] }), 'returned');
    refused(await admin.post(`/invoices/${inv.id}/email`, { to: 'someone@test.local' }), 'emailed');
    refused(await admin.del(`/invoices/${inv.id}`), 'deleted');
    assert.equal((await cancel(inv)).status, 409);
    const walkInPay = await admin.patch(`/invoices/${walkIn.id}/status`, { status: 'paid', paymentMethod: 'cash' });
    assert.equal(walkInPay.status, 422);
    assert.equal(walkInPay.message, `Invoice ${walkIn.invoiceNumber} was cancelled, so it can't be paid`);

    assert.deepEqual(await stock(p.id), { [main.id]: 9 });
    assert.equal((await srv.db.query(`SELECT count(*)::int n FROM customer_payments WHERE invoice_id = ANY($1::uuid[])`, [[inv.id, walkIn.id]])).rows[0].n, 0);
    assert.equal((await srv.db.query(`SELECT count(*)::int n FROM returns WHERE invoice_id = $1`, [inv.id])).rows[0].n, 0);

    for (const layout of ['compact', 'classic']) {
      expectStatus(await admin.put('/settings/print', { layout }), 200, layout);
      const pdf = await fetch(`${srv.url}/api/invoices/${inv.id}/pdf`, { headers: { Cookie: admin.cookie } });
      assert.equal(pdf.status, 200);
      const text = (await pdfPages(Buffer.from(await pdf.arrayBuffer()))).map((pg) => pg.text).join('\n');
      assert.match(text, /CANCELLED INVOICE/, layout);
      assert.match(text, /Status: CANCELLED/, layout);
    }
    expectStatus(await admin.put('/settings/print', { layout: 'compact' }), 200);
  });

  test('stays in the invoice list as Cancelled, with its own filter, and out of the unpaid ones', async () => {
    const p = await product([[main, 5]]);
    const name = `Cancel Listed ${seq++}`;
    const inv = await make(sale(p, 1, { customerName: name }));
    const open = await make(sale(p, 1, { customerName: name }));
    expectStatus(await cancel(inv), 200);
    const list = async (status, api = admin) => (await api.get('/invoices', { search: name, status })).data.invoices.map((i) => [i.invoiceNumber, i.status]);
    assert.deepEqual((await list('')).sort(), [[inv.invoiceNumber, 'cancelled'], [open.invoiceNumber, 'unpaid']].sort());
    assert.deepEqual(await list('cancelled'), [[inv.invoiceNumber, 'cancelled']]);
    assert.deepEqual(await list('unpaid'), [[open.invoiceNumber, 'unpaid']]);
    assert.deepEqual(await list('paid'), []);
    // a cancelled invoice was unpaid: someone who sees only paid invoices doesn't get it
    const paidOnly = await fx.staff(admin, srv.url, { invoices_paid: { view: true }, invoice_history: { view: true } });
    assert.deepEqual(await list('', paidOnly), []);
    assert.deepEqual(await list('cancelled', paidOnly), []);
    assert.equal((await paidOnly.get(`/invoices/${inv.id}`)).status, 403);
  });

  test('counts in no sales report, dashboard figure, unpaid list, statement or credit limit, and takes no payment on account', async () => {
    const p = await product([[main, 20]]);
    const c = await fx.customer(admin);
    expectStatus(await admin.put(`/customers/${c.id}`, { name: c.name, creditLimitType: 'invoice_count', creditLimitValue: 1 }), 200, 'limit');
    const sales = async () => (await admin.get('/reports/sales', { period: 'today' })).data;
    const dash = async () => (await admin.get('/dashboard')).data.invoices;
    const [salesBefore, dashBefore] = [await sales(), await dash()];

    const inv = await make(sale(p, 3, forCustomer(c)));
    assert.equal((await sales()).summary.totalSales, salesBefore.summary.totalSales + 30);
    assert.equal((await dash()).total, dashBefore.total + 1);
    const blocked = await admin.post('/invoices', sale(p, 1, forCustomer(c)));
    assert.equal(blocked.status, 409, 'the limit of one open invoice is used up');
    assert.equal((await admin.get(`/customers/${c.id}/credit-status`)).data.usedPercent, 100);

    expectStatus(await cancel(inv), 200);
    const report = await sales();
    assert.equal(report.summary.totalSales, salesBefore.summary.totalSales);
    assert.equal(report.summary.salesCount, salesBefore.summary.salesCount);
    assert.equal(report.summary.totalOwed, salesBefore.summary.totalOwed);
    assert.ok(!JSON.stringify(report).includes(inv.invoiceNumber));
    assert.deepEqual(await dash(), dashBefore);
    assert.ok(!(await admin.get('/dashboard')).data.recentInvoices.some((i) => i.id === inv.id));
    const unpaid = (await admin.get('/reports/view', { type: 'unpaid' })).data;
    assert.ok(!JSON.stringify(unpaid).includes(inv.invoiceNumber));
    const statement = (await admin.get(`/customers/${c.id}/statement`)).data;
    assert.deepEqual([statement.unpaid, statement.paid, statement.totals.balance, statement.totals.total], [[], [], 0, 0]);
    const listed = (await admin.get('/customers', { search: c.name })).data.customers[0];
    assert.equal(listed.creditUsedPercent ?? 0, 0);

    // money on account goes to credit, never onto the cancelled invoice
    expectStatus(await admin.post(`/customers/${c.id}/payments`, { amount: 12, paymentMethod: 'cash' }), 200, 'on account');
    assert.equal((await fx.balance(admin, c.id)).creditBalance, 12);
    assert.equal((await admin.get(`/invoices/${inv.id}`)).data.paidAmount, 0);

    const next = await make(sale(p, 1, forCustomer(c)));
    assert.equal(next.status, 'paid', 'the limit is free again, and the credit pays the next invoice');

    // the migration re-run on every deploy does not bring the sale back
    srv.migrate();
    assert.equal((await srv.db.query(`SELECT count(*)::int n FROM customer_sales_records WHERE invoice_number = $1`, [inv.invoiceNumber])).rows[0].n, 0);
    assert.equal((await sales()).summary.totalSales, salesBefore.summary.totalSales + 10);
  });
});

describe('who may cancel', () => {
  test('whoever may edit the invoice: not a role without Edit, not one locked out of it, never a Location Manager', async () => {
    const p = await product([[main, 20], [shop, 5]]);
    const viewer = await fx.staff(admin, srv.url, { invoices_unpaid: { view: true }, invoice_history: { view: true } });
    const paidEditor = await fx.staff(admin, srv.url, { invoices_unpaid: { view: true }, invoices_paid: { view: true, edit: true }, invoice_history: { view: true } });
    const editor = await fx.staff(admin, srv.url, BILLING);
    const inv = await make(sale(p, 2));
    assert.equal((await cancel(inv, viewer)).status, 403);
    const wrongStatus = await cancel(inv, paidEditor);
    assert.equal(wrongStatus.status, 403);
    assert.equal(wrongStatus.message, "Your role can't cancel unpaid invoices");
    for (const api of [viewer, paidEditor]) assert.equal((await api.get(`/invoices/${inv.id}`)).data.cancelSecondsLeft, null);
    assert.ok((await editor.get(`/invoices/${inv.id}`)).data.cancelSecondsLeft > 0);
    assert.ok((await editor.get('/invoices', { search: inv.invoiceNumber })).data.invoices[0].cancelSecondsLeft > 0);
    expectStatus(await cancel(inv, editor), 200, 'an editor');

    // a cashier without "See past invoices" cancels their own while their window is open, not after
    const cashier = await fx.staff(admin, srv.url, { invoices: { create: true }, invoices_unpaid: { view: true, edit: true } });
    const own = await make(sale(p, 1), cashier);
    const closed = await make(sale(p, 1), cashier);
    await srv.db.query(`UPDATE invoice_access SET view_until = now() - interval '1 minute' WHERE invoice_id = $1`, [closed.id]);
    const locked = await cancel(closed, cashier);
    assert.equal(locked.status, 403);
    assert.equal(locked.message, 'This invoice is locked. Ask an admin to approve access to open it again.');
    expectStatus(await cancel(own, cashier), 200, 'own, window open');

    const mgr = await fx.locationManager(admin, srv.url, shop, BILLING);
    try {
      const theirs = await make(sale(p, 1, { locationId: shop.id }));
      const r = await cancel(theirs, mgr);
      assert.equal(r.status, 403);
      assert.equal(r.message, "A Location Manager doesn't see billing or money; ask office staff");
      assert.equal(await statusOf(theirs), 'unpaid');
    } finally {
      await mgr.restore();
    }
  });

  test('staff tied to a location cancel an invoice sold there, not one sold elsewhere', async () => {
    const p = await product([[main, 5], [shop, 5]]);
    const s = await tied(shop, BILLING);
    const away = await make(sale(p, 1));
    const here = await make(sale(p, 2, { locationId: shop.id }));
    const r = await cancel(away, s);
    assert.equal(r.status, 403);
    assert.equal(r.message, `This invoice was made at ${main.name}; only staff there or an admin can change it`);
    assert.equal((await s.get(`/invoices/${away.id}`)).data.cancelSecondsLeft, null);
    const rows = (await s.get('/invoices', { search: 'Walk-in Cancel', limit: 100 })).data.invoices;
    assert.equal(rows.find((i) => i.id === away.id).cancelSecondsLeft, null);
    assert.ok(rows.find((i) => i.id === here.id).cancelSecondsLeft > 0);
    expectStatus(await cancel(here, s), 200, 'their own');
    assert.deepEqual(await stock(p.id), { [main.id]: 4, [shop.id]: 5 });
    assert.deepEqual((await cancelMoves(here)).map((m) => [m.location_id, m.delta]), [[shop.id, 2]]);
  });

  test('at a turned-off location tied staff are refused and nothing changes; office staff put the stock at the default location', async () => {
    const shopB = await location({ name: `Cancel Off ${seq++}`, type: 'shop' });
    const p = await product([[shopB, 5]]);
    const cashier = await tied(shopB, BILLING);
    const inv = await make(sale(p, 2, { locationId: shopB.id }));
    expectStatus(await admin.patch(`/locations/${shopB.id}/status`, { status: false }), 200);
    try {
      const refused = await cancel(inv, cashier);
      assert.equal(refused.status, 422);
      assert.equal(refused.message, 'Your location is turned off: ask office staff');
      assert.equal((await cashier.get(`/invoices/${inv.id}`)).data.cancelSecondsLeft, null, 'not offered on the invoice');
      assert.equal((await cashier.get('/invoices', { search: inv.invoiceNumber })).data.invoices[0].cancelSecondsLeft, null, 'nor in the list');
      assert.ok((await admin.get(`/invoices/${inv.id}`)).data.cancelSecondsLeft > 0, 'office staff still may');
      assert.equal(await statusOf(inv), 'unpaid');
      assert.deepEqual(await stock(p.id), { [shopB.id]: 3 });
      assert.deepEqual(await cancelMoves(inv), []);

      expectStatus(await cancel(inv), 200, 'office staff');
      assert.deepEqual(await stock(p.id), { [shopB.id]: 3, [main.id]: 2 }, 'as a return would');
      assert.deepEqual((await cancelMoves(inv)).map((m) => [m.location_id, m.delta]), [[main.id, 2]]);
      assert.deepEqual(await mismatches(), []);
    } finally {
      expectStatus(await admin.patch(`/locations/${shopB.id}/status`, { status: true }), 200);
    }
  });

  test('an edit that changes a quantity is refused while the invoice\'s location is turned off, as a new invoice is there; other changes save', async () => {
    const shopB = await location({ name: `Edit Off ${seq++}`, type: 'shop' });
    const p = await product([[shopB, 10]]);
    const other = await product([[shopB, 10]]);
    const cashier = await tied(shopB, BILLING);
    const inv = await make(sale(p, 4, { locationId: shopB.id }));
    const edit = (body, api = admin) => api.put(`/invoices/${inv.id}`, body);
    const editMoves = async () => (await srv.db.query(`SELECT delta FROM stock_movements WHERE reason = 'invoice_edit' AND ref_id = $1`, [inv.id])).rows;
    expectStatus(await admin.patch(`/locations/${shopB.id}/status`, { status: false }), 200);
    try {
      const fresh = await cashier.post('/invoices', sale(p, 1));
      assert.deepEqual([fresh.status, fresh.body.errors?.locationId], [422, 'Choose a location that is turned on'], 'a new invoice there');
      const tries = [
        ['tied staff, more', sale(p, 9), cashier],
        ['office staff, more', sale(p, 9), admin],
        ['office staff, fewer', sale(p, 1), admin],
        ['another product for the same number', sale(other, 4), admin],
      ];
      for (const [what, body, api] of tries) {
        const r = await edit(body, api);
        assert.deepEqual([r.status, r.message, r.body.errors], [422, fresh.message, { locationId: 'Choose a location that is turned on' }], what);
      }
      assert.deepEqual([await stock(p.id), await stock(other.id)], [{ [shopB.id]: 6 }, { [shopB.id]: 10 }]);
      assert.deepEqual(await editMoves(), []);
      const priced = expectStatus(await edit({ ...sale(p, 4), items: [{ productId: p.id, quantity: 4, rate: 12 }], notes: 'New price' }), 200, 'a price and a note').data;
      assert.deepEqual([priced.total, priced.notes], [48, 'New price']);
      assert.deepEqual(await stock(p.id), { [shopB.id]: 6 });
    } finally {
      expectStatus(await admin.patch(`/locations/${shopB.id}/status`, { status: true }), 200);
    }
    expectStatus(await edit(sale(p, 9), cashier), 200, 'turned on again');
    assert.deepEqual(await stock(p.id), { [shopB.id]: 1 });
    assert.deepEqual(await mismatches(), []);
  });
});

describe('editing an invoice at a location that stopped selling', () => {
  test('more of a product, or a product added, is refused as a new invoice is there; fewer go back there and other changes save', async () => {
    const wh = await location({ name: `Stopped Selling ${seq++}` });
    const p = await product([[wh, 10]]);
    const other = await product([[wh, 10]]);
    const cashier = await tied(wh, BILLING);
    const inv = await make(sale(p, 4, { locationId: wh.id }));
    const edit = (body, api = admin) => api.put(`/invoices/${inv.id}`, body);
    const lines = (...pairs) => ({ ...sale(p, 0), items: pairs.map(([x, quantity]) => ({ productId: x.id, quantity, rate: 10 })) });
    expectStatus(await admin.put(`/locations/${wh.id}`, { code: wh.code, name: wh.name, type: 'warehouse', canSell: false }), 200, 'stops selling');
    const said = `${wh.name} does not sell: choose a shop or a warehouse that sells`;

    const fresh = await admin.post('/invoices', sale(p, 1, { locationId: wh.id }));
    assert.deepEqual([fresh.status, fresh.body.errors?.locationId], [422, said], 'a new invoice there');
    const tries = [
      ['office staff, more', sale(p, 9), admin],
      ['tied staff, more', sale(p, 5), cashier],
      ['a product added', lines([p, 4], [other, 1]), admin],
      ['fewer of one and another added', lines([p, 1], [other, 2]), admin],
      ['another product for the same number', sale(other, 4), admin],
    ];
    for (const [what, body, api] of tries) {
      const r = await edit(body, api);
      assert.deepEqual([r.status, r.message, r.body.errors], [422, fresh.message, { locationId: said }], what);
    }
    assert.deepEqual([await stock(p.id), await stock(other.id)], [{ [wh.id]: 6 }, { [wh.id]: 10 }], 'nothing moved');

    expectStatus(await edit({ ...sale(p, 4), items: [{ productId: p.id, quantity: 4, rate: 12 }], notes: 'New price' }), 200, 'a price and a note');
    expectStatus(await edit(sale(p, 1), cashier), 200, 'fewer');
    assert.deepEqual(await stock(p.id), { [wh.id]: 9 }, 'the 3 are back on its shelf');
    assert.equal((await edit(sale(p, 2))).status, 422, 'and can not be taken again');

    expectStatus(await admin.put(`/locations/${wh.id}`, { code: wh.code, name: wh.name, type: 'warehouse', canSell: true }), 200, 'sells again');
    expectStatus(await edit(sale(p, 6), cashier), 200, 'selling again');
    assert.deepEqual(await stock(p.id), { [wh.id]: 4 });
    assert.deepEqual(await mismatches(), []);
  });
});

describe('deleting an invoice', () => {
  test('an unpaid or part-paid invoice is refused, inside the cancel window or not', async () => {
    const p = await product([[main, 9]]);
    const unpaid = await make(sale(p, 2));
    const part = await make(sale(p, 2, { payment: { cash: 5 } }));
    assert.equal(part.status, 'partial');
    const old = await make(sale(p, 1));
    await age(old, '2 days');
    for (const inv of [unpaid, part, old]) {
      const refused = await admin.del(`/invoices/${inv.id}`);
      assert.equal(refused.status, 422, inv.invoiceNumber);
      assert.equal(refused.message, PAID_ONLY);
      expectStatus(await admin.get(`/invoices/${inv.id}`), 200, 'still there');
    }
    assert.deepEqual(await stock(p.id), { [main.id]: 4 });
  });

  test('a paid invoice is deleted, puts no stock back and writes no movement', async () => {
    const p = await product([[wh, 9]]);
    const paid = await make(sale(p, 3, { locationId: wh.id, payment: { cash: 30 } }));
    assert.equal(paid.status, 'paid');
    assert.equal(paid.cancelSecondsLeft ?? null, null);
    const before = (await srv.db.query(`SELECT count(*)::int n FROM stock_movements WHERE product_id = $1`, [p.id])).rows[0].n;
    expectStatus(await admin.del(`/invoices/${paid.id}`), 200, 'a paid one');
    assert.deepEqual(await stock(p.id), { [wh.id]: 6 }, 'the goods were sold');
    assert.equal((await srv.db.query(`SELECT count(*)::int n FROM stock_movements WHERE product_id = $1`, [p.id])).rows[0].n, before);
    assert.equal((await admin.del(`/invoices/${paid.id}`)).status, 404);
    const sold = (await admin.get(`/products/${p.id}/movements`)).data.movements.find((m) => m.reason === 'invoice');
    assert.equal(sold.refId, null, 'no link to an invoice that is gone');
    assert.equal(sold.refNumber, paid.invoiceNumber);
  });
});

describe('the archive job', () => {
  test('removes a cancelled invoice after the retention window, with no email and no sales record; newer ones stay', async () => {
    const p = await product([[main, 9]]);
    const gone = await make(sale(p, 2));
    const kept = await make(sale(p, 1));
    const unpaid = await make(sale(p, 1));
    for (const inv of [gone, kept]) expectStatus(await cancel(inv), 200);
    const window = (await srv.db.query(`SELECT expires_at > now() + interval '47 hours' AND expires_at < now() + interval '49 hours' AS ok FROM invoices WHERE id = $1`, [kept.id])).rows[0];
    assert.equal(window.ok, true, 'the window starts at the cancel');
    await srv.db.query(`UPDATE invoices SET expires_at = now() - interval '1 hour' WHERE id = ANY($1::uuid[])`, [[gone.id, unpaid.id]]);

    // the job itself, on this test's database; mail goes nowhere, and none is due
    process.env.DATABASE_URL = srv.db.options.connectionString;
    process.env.ARCHIVE_EMAIL = 'archive@test.local';
    process.env.JWT_SECRET ||= 'test-secret-test-secret-test-secret-0123456789';
    process.env.SETTINGS_ENC_KEY ||= '0'.repeat(64);
    archive = { ...(await import('../../server/src/archive.js')), pool: (await import('../../server/src/db.js')).pool };
    await archive.purgeExpiredInvoices();

    assert.equal(await statusOf(gone), undefined, 'removed');
    assert.equal(await statusOf(kept), 'cancelled');
    assert.equal(await statusOf(unpaid), 'unpaid', 'an unpaid invoice is never removed');
    assert.equal((await srv.db.query(`SELECT count(*)::int n FROM customer_sales_records WHERE invoice_number = $1`, [gone.invoiceNumber])).rows[0].n, 0);
    const move = (await admin.get(`/products/${p.id}/movements`)).data.movements.find((m) => m.reason === 'invoice_cancel' && m.refNumber === gone.invoiceNumber);
    assert.equal(move.refId, null, 'its history reads as plain text');
    assert.deepEqual(await stock(p.id), { [main.id]: 8 });
  });
});
