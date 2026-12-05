// Module 6: quotations. Made like an invoice but touching nothing (stock, balance, credit), sent / approved /
// rejected by hand (rejected deletes it), expired past their valid-until date (an admin extends them),
// duplicated, deleted, printed, and converted once into an invoice that keeps the quoted prices and the
// quotation's number (the quotation itself is then deleted).
// Own database billing_autotest_quotations, port 3763.
import { test, before, after, describe } from 'node:test';
import assert from 'node:assert/strict';
import { startServer, Api, ADMIN, expectStatus, today, daysAgo } from '../lib/harness.js';
import * as fx from '../lib/fixtures.js';
import { pdfPages } from '../lib/pdf.js';

let srv;
let admin;
let seller; // quotations view/create/edit, no price changes, no convert
let converter; // + convert + new invoices, no price changes
let prod;
let low; // only 5 in stock

before(async () => {
  srv = await startServer({ name: 'billing_autotest_quotations', port: 3763 });
  admin = await new Api(srv.url).login(ADMIN.email, ADMIN.password);
  prod = await fx.product(admin, { name: 'Quote Widget', price: 10, quantity: 1000 });
  low = await fx.product(admin, { name: 'Quote Rare Part', price: 50, quantity: 5 });
  seller = await fx.staff(admin, srv.url, { quotations: { view: true, create: true, edit: true }, customers: { view: true } });
  converter = await fx.staff(admin, srv.url, {
    quotations: { view: true, create: true, edit: true }, quotation_convert: { view: true }, invoices: { create: true },
    invoices_unpaid: { view: true, edit: true }, invoice_history: { view: true }, customers: { view: true },
  });
});
after(async () => {
  await srv?.stop();
});

const body = (c, lines, extra = {}) => ({
  quoteDate: today(), customerName: c ? c.name : 'Quote Walk-in', customerId: c ? c.id : null, priceLevel: 'selling',
  items: lines.map(([p, quantity, rate, discount = 0]) => ({ productId: p.id, quantity, rate, discount })), ...extra,
});
const create = async (api, b) => expectStatus(await api.post('/quotations', b), 201, 'create quotation').data;
const stockOf = async (p) => (await admin.get(`/products/${p.id}`)).data.quantity;
const setStatus = (api, q, status, note = '') => api.post(`/quotations/${q.id}/status`, { status, note });
const invoiceFrom = (q, extra = {}) => ({
  invoiceDate: today(), customerName: q.customerName, customerId: q.customerId, priceLevel: q.priceLevel, quotationId: q.id,
  items: q.items.map((it) => ({ productId: it.productId, quantity: it.quantity, rate: it.rate, discount: it.discount })),
  payment: { isNotPaid: true }, ...extra,
});

describe('settings', () => {
  test('defaults; a partial save keeps the rest; bad values are refused', async () => {
    const s = expectStatus(await seller.get('/settings/quotation'), 200).data;
    assert.deepEqual(s, {
      prefix: 'QUO_', validityEnabled: true, validityDays: 15,
      defaultTerms: 'Prices valid until the date shown. Subject to stock availability.', allowConvertWhenSent: false,
    });
    expectStatus(await admin.put('/settings/quotation', { validityDays: 20 }), 200, 'partial');
    const after1 = (await admin.get('/settings/quotation')).data;
    assert.equal(after1.validityDays, 20);
    assert.equal(after1.prefix, 'QUO_');
    for (const bad of [{ validityDays: '' }, { validityDays: 0 }, { validityDays: 366 }, { validityDays: 2.5 }, { prefix: '' }, { prefix: 'Q U' }, { validityEnabled: 'yes' }]) {
      assert.equal((await admin.put('/settings/quotation', bad)).status, 422, JSON.stringify(bad));
    }
    assert.equal((await seller.put('/settings/quotation', { validityDays: 9 })).status, 403);
    expectStatus(await admin.put('/settings/quotation', { validityDays: 15 }), 200, 'reset');
  });
});

describe('create', () => {
  test('a quotation changes no stock and no balance; number, validity and terms come from the settings', async () => {
    const c = await fx.customer(admin, { name: 'Quote Buyer One' });
    const before = await stockOf(prod);
    const q = await create(admin, body(c, [[prod, 3, 9.5]]));
    assert.match(q.quoteNumber, /^QUO_\d{6}$/);
    assert.equal(q.status, 'draft');
    assert.equal(q.validUntil, daysAgo(-15));
    assert.equal(q.terms, 'Prices valid until the date shown. Subject to stock availability.');
    assert.equal(q.total, 28.5);
    assert.equal(q.customerId, c.id);
    assert.equal(await stockOf(prod), before, 'stock unchanged');
    const bal = await fx.balance(admin, c.id);
    assert.equal(bal.balance, 0, 'nothing owed');
    assert.equal(bal.invoiceCount, 0, 'no invoice');
    assert.equal((await admin.get('/invoices', { search: 'Quote Buyer One' })).data.invoices.length, 0, 'no invoice');
    const next = await create(admin, body(c, [[prod, 1, 10]]));
    assert.equal(Number(next.quoteNumber.slice(4)), Number(q.quoteNumber.slice(4)) + 1);
  });

  test('more than in stock is allowed (stock is information); the message says so', async () => {
    const r = expectStatus(await admin.post('/quotations', body(null, [[low, 9, 50]])), 201, 'over stock');
    assert.deepEqual(r.data.stockShort.map((s) => [s.product, s.quantity, s.inStock]), [['Quote Rare Part', 9, 5]]);
    assert.match(r.message, /Not enough stock now for "Quote Rare Part"/);
    assert.equal(await stockOf(low), 5);
  });

  test('validity off: no valid-until; a typed date is kept; a date before the quote date is refused', async () => {
    expectStatus(await admin.put('/settings/quotation', { validityEnabled: false }), 200);
    try {
      assert.equal((await create(admin, body(null, [[prod, 1, 10]]))).validUntil, null);
      assert.equal((await create(admin, body(null, [[prod, 1, 10]], { validUntil: daysAgo(-3) }))).validUntil, daysAgo(-3));
    } finally {
      expectStatus(await admin.put('/settings/quotation', { validityEnabled: true }), 200);
    }
    const bad = await admin.post('/quotations', body(null, [[prod, 1, 10]], { validUntil: daysAgo(1) }));
    assert.equal(bad.status, 422);
    assert.ok(bad.body.errors.validUntil);
  });

  test('price rules as on invoices: staff without price rights get the list price and no discount', async () => {
    const wrong = await seller.post('/quotations', body(null, [[prod, 1, 7]]));
    assert.equal(wrong.status, 422);
    assert.match(wrong.body.errors['items.0.rate'], /can't change prices/);
    const disc = await seller.post('/quotations', body(null, [[prod, 2, 10, 1]]));
    assert.equal(disc.status, 422);
    assert.match(disc.body.errors['items.0.rate'], /discounts/);
    const okQ = await create(seller, body(null, [[prod, 2, 10]]));
    assert.equal(okQ.total, 20);
  });

  test('credit limit and licence give warnings only', async () => {
    const c = await fx.customer(admin, { name: 'Quote Over Limit' });
    expectStatus(await admin.put(`/customers/${c.id}`, { name: c.name, creditLimitType: 'amount', creditLimitValue: 5 }), 200);
    expectStatus(await admin.put('/settings/sales-rules', { creditLimitMode: 'block' }), 200);
    try {
      const r = expectStatus(await admin.post('/quotations', body(c, [[prod, 2, 10]])), 201, 'over the limit still saves');
      assert.deepEqual(r.data.warnings.map((w) => w.rule), ['credit_limit']);
      assert.match(r.message, /Warning: Credit limit reached – Quote Over Limit/);
    } finally {
      expectStatus(await admin.put('/settings/sales-rules', { creditLimitMode: 'approval' }), 200);
    }
  });

  test('rights: no quotations create → 403; list needs view', async () => {
    const none = await fx.staff(admin, srv.url, { customers: { view: true } });
    assert.equal((await none.post('/quotations', body(null, [[prod, 1, 10]]))).status, 403);
    assert.equal((await none.get('/quotations')).status, 403);
    assert.equal((await none.get('/settings/quotation')).status, 200, 'settings are readable');
  });
});

describe('status, edit, expiry, extend', () => {
  test('draft → sent → approved; locked after; edit only while draft / sent', async () => {
    const q = await create(admin, body(null, [[prod, 1, 10]]));
    const edited = expectStatus(await admin.put(`/quotations/${q.id}`, body(null, [[prod, 4, 10]], { notes: 'four now' })), 200, 'edit draft').data;
    assert.equal(edited.total, 40);
    assert.equal(edited.notes, 'four now');
    assert.equal(edited.validUntil, q.validUntil, 'an empty valid-until keeps the date');
    assert.equal(expectStatus(await setStatus(admin, q, 'sent'), 200).data.status, 'sent');
    assert.equal((await setStatus(admin, q, 'sent')).status, 422, 'already sent');
    expectStatus(await admin.put(`/quotations/${q.id}`, body(null, [[prod, 5, 10]])), 200, 'edit sent');
    const ap = expectStatus(await setStatus(admin, q, 'approved', 'Customer said yes on the phone'), 200).data;
    assert.equal(ap.status, 'approved');
    assert.equal(ap.decisionNote, 'Customer said yes on the phone');
    assert.ok(ap.decidedAt);
    assert.equal((await admin.put(`/quotations/${q.id}`, body(null, [[prod, 6, 10]]))).status, 422, 'approved is locked');
    assert.equal((await admin.get(`/quotations/${q.id}/edit`)).status, 422);
    assert.equal((await setStatus(admin, q, 'sent')).status, 422);
  });

  test('reject from draft or sent deletes the quotation', async () => {
    const q = await create(admin, body(null, [[prod, 1, 10]]));
    const r = expectStatus(await setStatus(admin, q, 'rejected', 'Too expensive'), 200);
    assert.equal(r.data, null);
    assert.equal(r.message, `Quotation ${q.quoteNumber} rejected and removed`);
    assert.equal((await admin.get(`/quotations/${q.id}`)).status, 404);
    assert.equal((await setStatus(admin, q, 'approved')).status, 404);
    assert.equal((await admin.get('/quotations', { search: q.quoteNumber })).data.quotations.length, 0, 'gone from the list');
    const s = await create(admin, body(null, [[prod, 1, 10]]));
    expectStatus(await setStatus(admin, s, 'sent'), 200);
    expectStatus(await setStatus(admin, s, 'rejected'), 200);
    assert.equal((await admin.get(`/quotations/${s.id}`)).status, 404);
    const a = await create(admin, body(null, [[prod, 1, 10]]));
    assert.equal((await admin.post(`/quotations/${a.id}/status`, { status: 'converted' })).status, 422, 'not a manual status');
  });

  test('past its valid-until date it expires; staff cannot extend; admin extends to today or later', async () => {
    const q = await create(admin, body(null, [[prod, 1, 10]], { quoteDate: daysAgo(20), validUntil: daysAgo(5) }));
    const listed = (await admin.get('/quotations', { search: q.quoteNumber })).data.quotations[0];
    assert.equal(listed.status, 'expired');
    assert.equal((await setStatus(admin, q, 'approved')).status, 422);
    assert.equal((await admin.put(`/quotations/${q.id}`, body(null, [[prod, 1, 10]], { quoteDate: daysAgo(20) }))).status, 422);
    assert.equal((await seller.post(`/quotations/${q.id}/extend`, { validUntil: daysAgo(-10) })).status, 403);
    assert.equal((await admin.post(`/quotations/${q.id}/extend`, { validUntil: daysAgo(1) })).status, 422, 'not in the past');
    const ext = expectStatus(await admin.post(`/quotations/${q.id}/extend`, { validUntil: daysAgo(-10) }), 200).data;
    assert.equal(ext.status, 'draft', 'never sent: back to draft');
    assert.equal(ext.validUntil, daysAgo(-10));

    const s = await create(admin, body(null, [[prod, 1, 10]], { quoteDate: daysAgo(20), validUntil: daysAgo(-1) }));
    expectStatus(await setStatus(admin, s, 'sent'), 200);
    await srv.db.query(`UPDATE quotations SET valid_until = $1 WHERE id = $2`, [daysAgo(2), s.id]);
    assert.equal((await admin.get(`/quotations/${s.id}`)).data.status, 'expired');
    assert.equal(expectStatus(await admin.post(`/quotations/${s.id}/extend`, { validUntil: today() }), 200).data.status, 'sent', 'sent before: sent again');
  });

  test('list filters: status, dates, search by number or customer', async () => {
    const c = await fx.customer(admin, { name: 'Quote Filter Shop' });
    const a = await create(admin, body(c, [[prod, 1, 10]], { quoteDate: daysAgo(3) }));
    const b = await create(admin, body(c, [[prod, 1, 10]]));
    expectStatus(await setStatus(admin, b, 'sent'), 200);
    const byCustomer = (await admin.get('/quotations', { search: 'Quote Filter Shop' })).data.quotations.map((q) => q.id);
    assert.deepEqual(byCustomer, [b.id, a.id], 'newest first');
    assert.deepEqual((await admin.get('/quotations', { search: 'Quote Filter Shop', status: 'sent' })).data.quotations.map((q) => q.id), [b.id]);
    assert.deepEqual((await admin.get('/quotations', { search: 'Quote Filter Shop', to: daysAgo(1) })).data.quotations.map((q) => q.id), [a.id]);
    assert.deepEqual((await admin.get('/quotations', { search: a.quoteNumber })).data.quotations.map((q) => q.id), [a.id]);
  });
});

describe('duplicate, delete, print, email', () => {
  test('duplicate: a new draft dated today with the same lines; staff get today\'s prices', async () => {
    const q = await create(admin, body(null, [[prod, 2, 8, 1]], { quoteDate: daysAgo(4), notes: 'dup me' }));
    expectStatus(await setStatus(admin, q, 'approved'), 200);
    const d = expectStatus(await admin.post(`/quotations/${q.id}/duplicate`), 201).data;
    assert.notEqual(d.quoteNumber, q.quoteNumber);
    assert.equal(d.status, 'draft');
    assert.equal(d.quoteDate, today());
    assert.equal(d.notes, 'dup me');
    assert.deepEqual(d.items.map((it) => [it.quantity, it.rate, it.discount]), [[2, 8, 1]]);
    const ds = expectStatus(await seller.post(`/quotations/${q.id}/duplicate`), 201).data;
    assert.deepEqual(ds.items.map((it) => [it.quantity, it.rate, it.discount]), [[2, 10, 0]], 'list price, no discount');
  });

  test('delete: needs the right', async () => {
    const q = await create(admin, body(null, [[prod, 1, 10]]));
    assert.equal((await seller.del(`/quotations/${q.id}`)).status, 403);
    expectStatus(await admin.del(`/quotations/${q.id}`), 200);
    assert.equal((await admin.get(`/quotations/${q.id}`)).status, 404);
  });

  test('PDF: QUOTATION, valid until, terms, no balance due', async () => {
    const q = await create(admin, body(null, [[prod, 3, 10]], { notes: 'Delivery next week', terms: 'Half up front.' }));
    const r = await admin.get(`/quotations/${q.id}/pdf`);
    assert.equal(r.status, 200);
    assert.match(r.headers.get('content-type'), /application\/pdf/);
    const [page] = await pdfPages(Buffer.from(await r.res.arrayBuffer()));
    assert.match(page.text, /QUOTATION/);
    assert.match(page.text, new RegExp(q.quoteNumber));
    assert.match(page.text, /Valid until:/);
    assert.match(page.text, /Half up front\./);
    assert.match(page.text, /Delivery next week/);
    assert.doesNotMatch(page.text, /Balance Due|INVOICE|Status:/);
  });

  test('email without a mail server: 502 and the status stays draft', async () => {
    const q = await create(admin, body(null, [[prod, 1, 10]]));
    assert.equal((await admin.post(`/quotations/${q.id}/email`, { to: 'not-an-email' })).status, 422);
    const r = await admin.post(`/quotations/${q.id}/email`, { to: 'buyer@example.com' });
    assert.equal(r.status, 502);
    assert.equal((await admin.get(`/quotations/${q.id}`)).data.status, 'draft');
  });
});

describe('convert to invoice', () => {
  test('only approved ones (or sent, when the setting allows); the draft for New Invoice', async () => {
    const c = await fx.customer(admin, { name: 'Quote Convert Draft' });
    const q = await create(admin, body(c, [[prod, 2, 9]]));
    assert.match((await converter.get(`/quotations/${q.id}/convert-draft`)).message, /has to be approved/);
    expectStatus(await setStatus(admin, q, 'sent'), 200);
    assert.equal((await converter.get(`/quotations/${q.id}/convert-draft`)).status, 422);
    expectStatus(await admin.put('/settings/quotation', { allowConvertWhenSent: true }), 200);
    try {
      const d = expectStatus(await converter.get(`/quotations/${q.id}/convert-draft`), 200).data;
      assert.equal(d.customerId, c.id);
      assert.equal(d.products[0].id, prod.id);
    } finally {
      expectStatus(await admin.put('/settings/quotation', { allowConvertWhenSent: false }), 200);
    }
    assert.equal((await seller.get(`/quotations/${q.id}/convert-draft`)).status, 403, 'no convert right');
  });

  test('approved → invoice: quoted price kept for staff without price rights, stock deducted once, the quotation leaves', async () => {
    const c = await fx.customer(admin, { name: 'Quote Convert Shop' });
    const q = await create(admin, body(c, [[prod, 4, 8.25, 1]], { notes: 'agreed' }));
    expectStatus(await setStatus(admin, q, 'approved'), 200);
    const before = await stockOf(prod);
    const r = expectStatus(await converter.post('/invoices', invoiceFrom(q)), 201, 'convert');
    const inv = r.data;
    assert.equal(Number(inv.total), 32);
    assert.equal(await stockOf(prod), before - 4);
    assert.equal((await admin.get(`/quotations/${q.id}`)).status, 404, 'deleted once the invoice is saved');
    assert.equal((await admin.get('/quotations', { search: q.quoteNumber })).data.quotations.length, 0);
    const full = (await admin.get(`/invoices/${inv.id}`)).data;
    assert.equal(full.quotationNumber, q.quoteNumber);
    // once only
    const again = await converter.post('/invoices', invoiceFrom(q));
    assert.equal(again.status, 404);
    assert.match(again.message, /already become an invoice/);
    assert.equal(await stockOf(prod), before - 4);
  });

  test('a price that was not quoted is still refused; another customer is refused; no right is 403', async () => {
    const c = await fx.customer(admin, { name: 'Quote Strict Shop' });
    const other = await fx.customer(admin, { name: 'Quote Other Shop' });
    const q = await create(admin, body(c, [[prod, 1, 7]]));
    expectStatus(await setStatus(admin, q, 'approved'), 200);
    const changed = await converter.post('/invoices', { ...invoiceFrom(q), items: [{ productId: prod.id, quantity: 1, rate: 6 }] });
    assert.equal(changed.status, 422);
    assert.match(changed.body.errors['items.0.rate'], /can't change prices/);
    const moved = await converter.post('/invoices', { ...invoiceFrom(q), customerId: other.id, customerName: other.name });
    assert.equal(moved.status, 422);
    assert.match(moved.message, /same customer/);
    const noRight = await fx.staff(admin, srv.url, { invoices: { create: true }, quotations: { view: true } });
    assert.equal((await noRight.post('/invoices', invoiceFrom(q))).status, 403);
    // more quantity than quoted at the quoted price is fine (the user can adjust quantities)
    const r = expectStatus(await converter.post('/invoices', { ...invoiceFrom(q), items: [{ productId: prod.id, quantity: 3, rate: 7 }] }), 201);
    assert.equal(Number(r.data.total), 21);
  });

  test('a sales rule refusal converts nothing; expired / rejected ones are refused', async () => {
    const c = await fx.customer(admin, { name: 'Quote Blocked Shop' });
    expectStatus(await admin.put(`/customers/${c.id}`, { name: c.name, creditLimitType: 'amount', creditLimitValue: 5 }), 200);
    const q = await create(admin, body(c, [[prod, 2, 10]]));
    expectStatus(await setStatus(admin, q, 'approved'), 200);
    expectStatus(await admin.put('/settings/sales-rules', { creditLimitMode: 'block' }), 200);
    try {
      const r = await converter.post('/invoices', invoiceFrom(q));
      assert.equal(r.status, 409);
      assert.equal((await admin.get(`/quotations/${q.id}`)).data.status, 'approved');
    } finally {
      expectStatus(await admin.put('/settings/sales-rules', { creditLimitMode: 'approval' }), 200);
    }
    const rej = await create(admin, body(null, [[prod, 1, 10]]));
    expectStatus(await setStatus(admin, rej, 'rejected'), 200);
    assert.equal((await converter.post('/invoices', invoiceFrom(rej))).status, 404);
    const old = await create(admin, body(null, [[prod, 1, 10]], { quoteDate: daysAgo(10), validUntil: daysAgo(2) }));
    assert.match((await converter.post('/invoices', invoiceFrom(old))).message, /has expired/);
  });

  test('two converts at once: one invoice', async () => {
    const q = await create(admin, body(null, [[prod, 1, 10]]));
    expectStatus(await setStatus(admin, q, 'approved'), 200);
    const before = await stockOf(prod);
    const [a, b] = await Promise.all([converter.post('/invoices', invoiceFrom(q)), admin.post('/invoices', invoiceFrom(q))]);
    assert.deepEqual([a.status, b.status].sort(), [201, 404]);
    assert.equal(await stockOf(prod), before - 1);
  });
});
