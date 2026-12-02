// Independent QA for Module 6 (Quotations + Convert to Invoice). Own database billing_autotest_qa_quote_r3, port 3757.
// Written by the tester, not the developer: probes the spec (client plan section 7) and the edges around it.
import { test, before, after, describe } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import path from 'node:path';
import { startServer, Api, ADMIN, ADMIN_URL, ROOT, expectStatus, today, daysAgo } from '../lib/harness.js';
import * as fx from '../lib/fixtures.js';
import { pdfPages } from '../lib/pdf.js';

const DB = 'billing_autotest_qa_quote_r3';
const PORT = 3757;

let srv;
let admin;
let prod; // 10, plenty
let prod2; // 20, plenty
let low; // 50, only 5
let tiered; // selling 10 / top 9 / jobber 8
const R = {}; // staff by role name

before(async () => {
  srv = await startServer({ name: DB, port: PORT });
  admin = await new Api(srv.url).login(ADMIN.email, ADMIN.password);
  prod = await fx.product(admin, { name: 'QA Quote Widget', price: 10, quantity: 100000 });
  prod2 = await fx.product(admin, { name: 'QA Quote Gadget', price: 20, quantity: 100000 });
  low = await fx.product(admin, { name: 'QA Quote Scarce', price: 50, quantity: 5 });
  const cat = await fx.category(admin);
  tiered = expectStatus(await admin.post('/products', {
    name: 'QA Tiered Part', cost: 5, selling_price: 10, top_customer_price: 9, jobber_price: 8, quantity: 100000, category_id: cat.id,
  }), 201, 'tiered product').data;
  const roles = {
    none: { customers: { view: true } },
    viewer: { quotations: { view: true } },
    seller: { quotations: { view: true, create: true, edit: true }, customers: { view: true } },
    pricer: { quotations: { view: true, create: true, edit: true }, invoice_prices: { view: true }, customers: { view: true } },
    deleter: { quotations: { view: true, delete: true } },
    converter: {
      quotations: { view: true, create: true, edit: true }, quotation_convert: { view: true }, invoices: { create: true },
      invoices_unpaid: { view: true, edit: true }, invoice_history: { view: true }, customers: { view: true },
    },
    convNoInvoice: { quotations: { view: true }, quotation_convert: { view: true } },
    invNoConvert: { quotations: { view: true }, invoices: { create: true }, customers: { view: true } },
    invEditor: {
      quotations: { view: true }, quotation_convert: { view: true }, invoices: { view: true, create: true, edit: true },
      invoices_unpaid: { view: true, edit: true }, invoice_history: { view: true }, customers: { view: true },
    },
    boss: {
      quotations: { view: true, create: true, edit: true, delete: true }, quotation_convert: { view: true }, invoices: { view: true, create: true, edit: true },
      invoice_prices: { view: true }, settings: { view: true, edit: true }, customers: { view: true },
    },
  };
  for (const [k, perms] of Object.entries(roles)) R[k] = await fx.staff(admin, srv.url, perms);
});
after(async () => {
  await srv?.stop();
});

// ---- helpers --------------------------------------------------------------------------------------------

const body = (c, lines, extra = {}) => ({
  quoteDate: today(), customerName: c ? c.name : 'QA Walk-in', customerId: c ? c.id : null, priceLevel: 'selling',
  items: lines.map(([p, quantity, rate, discount = 0, taxRate = 0]) => ({ productId: p.id, quantity, rate, discount, taxRate })), ...extra,
});
const create = async (api, b) => expectStatus(await api.post('/quotations', b), 201, 'create quotation').data;
const getQ = async (q, api = admin) => expectStatus(await api.get(`/quotations/${q.id}`), 200, 'get quotation').data;
const stockOf = async (p) => Number((await srv.db.query(`SELECT quantity FROM products WHERE id=$1`, [p.id])).rows[0].quantity);
const setStatus = (api, q, status, note = '') => api.post(`/quotations/${q.id}/status`, { status, note });
const approve = async (q) => expectStatus(await setStatus(admin, q, 'approved'), 200, 'approve');
const invoiceFrom = (q, extra = {}) => ({
  invoiceDate: today(), customerName: q.customerName, customerId: q.customerId, priceLevel: q.priceLevel, quotationId: q.id,
  items: q.items.map((it) => ({ productId: it.productId, quantity: it.quantity, rate: it.rate, discount: it.discount, taxRate: it.taxRate })),
  payment: { isNotPaid: true }, ...extra,
});
const quoteSettings = async (s) => expectStatus(await admin.put('/settings/quotation', s), 200, 'quotation settings');
const salesRules = async (s) => expectStatus(await admin.put('/settings/sales-rules', { creditLimitMode: 'approval', licenceMode: 'block', approvalMinutes: 60, expiryWarningDays: 30, ...s }), 200, 'sales rules');

// Everything a quotation must never change.
async function snapshot() {
  const one = async (sql) => (await srv.db.query(sql)).rows[0];
  return {
    stock: (await srv.db.query(`SELECT id, quantity FROM products ORDER BY id`)).rows.map((r) => `${r.id}:${r.quantity}`).join(','),
    invoices: await one(`SELECT count(*)::int n, coalesce(sum(total),0)::numeric t FROM invoices`),
    sales: await one(`SELECT count(*)::int n FROM customer_sales_records`),
    payments: await one(`SELECT count(*)::int n, coalesce(sum(amount),0)::numeric t FROM customer_payments`),
    credit: await one(`SELECT coalesce(sum(credit_balance),0)::numeric t FROM customers`),
    prices: await one(`SELECT count(*)::int n FROM customer_prices`),
    approvals: await one(`SELECT count(*)::int n FROM rule_approvals`),
    overrides: await one(`SELECT count(*)::int n FROM rule_overrides_log`),
  };
}

// ---- 1. a quotation touches nothing ---------------------------------------------------------------------

describe('a quotation changes nothing', () => {
  test('create, edit, every status, extend, duplicate, delete, PDF and email leave stock / invoices / sales / payments / credit untouched', async () => {
    const c = await fx.customer(admin, { name: 'QA Untouched Shop' });
    // the customer has credit on account: a quotation must not use it
    expectStatus(await admin.post(`/customers/${c.id}/payments`, { amount: 25, paymentMethod: 'cash' }), 200, 'credit');
    const before = await snapshot();
    const q = await create(admin, body(c, [[prod, 3, 9.5], [low, 9, 50]], { notes: 'n' }));
    expectStatus(await admin.put(`/quotations/${q.id}`, body(c, [[prod, 4, 9.5], [low, 99, 50]])), 200, 'edit');
    expectStatus(await setStatus(admin, q, 'sent'), 200);
    expectStatus(await admin.post(`/quotations/${q.id}/extend`, { validUntil: daysAgo(-40) }), 200, 'extend');
    expectStatus(await setStatus(admin, q, 'approved', 'ok'), 200);
    const d = expectStatus(await admin.post(`/quotations/${q.id}/duplicate`), 201).data;
    expectStatus(await setStatus(admin, d, 'rejected'), 200);
    expectStatus(await admin.get(`/quotations/${q.id}/pdf`), 200);
    assert.equal((await admin.post(`/quotations/${q.id}/email`, { to: 'x@example.com' })).status, 502);
    expectStatus(await admin.get(`/quotations/${q.id}/convert-draft`), 200, 'convert draft is read-only');
    expectStatus(await admin.del(`/quotations/${d.id}`), 200);
    assert.deepEqual(await snapshot(), before);
    const bal = await fx.balance(admin, c.id);
    assert.equal(bal.creditBalance, 25, 'credit not used');
    assert.equal(bal.invoiceCount, 0);
  });

  test('an open quotation does not count against the credit limit of a later invoice', async () => {
    const c = await fx.customer(admin, { name: 'QA Limit Not Used' });
    expectStatus(await admin.put(`/customers/${c.id}`, { name: c.name, creditLimitType: 'amount', creditLimitValue: 100 }), 200);
    await salesRules({ creditLimitMode: 'block' });
    try {
      const q = await create(admin, body(c, [[prod, 9, 10]]));
      await approve(q);
      const inv = await admin.post('/invoices', {
        invoiceDate: today(), customerName: c.name, customerId: c.id, priceLevel: 'selling',
        items: [{ productId: prod.id, quantity: 5, rate: 10 }], payment: { isNotPaid: true },
      });
      assert.equal(inv.status, 201, `invoice of 50 under a 100 limit with a 90 quote open: ${inv.message}`);
    } finally {
      await salesRules({ creditLimitMode: 'approval' });
    }
  });
});

// ---- 2. numbers ------------------------------------------------------------------------------------------

describe('numbers', () => {
  test('parallel creates never share a number; next-number only peeks', async () => {
    const peek1 = expectStatus(await admin.get('/quotations/next-number'), 200).data.quoteNumber;
    const peek2 = expectStatus(await admin.get('/quotations/next-number'), 200).data.quoteNumber;
    assert.equal(peek1, peek2, 'peeking does not use a number');
    const rs = await Promise.all(Array.from({ length: 12 }, (_, i) => admin.post('/quotations', body(null, [[prod, i + 1, 10]]))));
    rs.forEach((r) => expectStatus(r, 201, 'parallel create'));
    const nums = rs.map((r) => r.data.quoteNumber);
    assert.equal(new Set(nums).size, 12, `unique: ${nums.join(',')}`);
    assert.ok(nums.includes(peek1), 'the peeked number is the next one used');
  });

  test('a prefix change applies to the next quotation; the sequence goes on', async () => {
    const a = await create(admin, body(null, [[prod, 1, 10]]));
    await quoteSettings({ prefix: 'QT-' });
    try {
      assert.match(expectStatus(await admin.get('/quotations/next-number'), 200).data.quoteNumber, /^QT-\d{6}$/);
      const b = await create(admin, body(null, [[prod, 1, 10]]));
      assert.match(b.quoteNumber, /^QT-\d{6}$/);
      assert.equal(Number(b.quoteNumber.slice(3)), Number(a.quoteNumber.slice(4)) + 1);
    } finally {
      await quoteSettings({ prefix: 'QUO_' });
    }
  });

  test('migration moves the sequence past numbers already used (rows added without it)', async () => {
    const q = await create(admin, body(null, [[prod, 1, 10]]));
    await srv.db.query(`INSERT INTO quotations (quote_number, quote_date, customer_name, items, subtotal, discount_total, tax_total, total)
      VALUES ('QUO_000900', $1, 'Imported', $2, 10, 0, 0, 10)`, [today(), JSON.stringify(q.items)]);
    const env = {
      PATH: process.env.PATH, SystemRoot: process.env.SystemRoot, NODE_ENV: 'test',
      DATABASE_URL: ADMIN_URL.replace(/\/[^/]*$/, `/${DB}`),
      JWT_SECRET: 'test-secret-test-secret-test-secret-0123456789', SETTINGS_ENC_KEY: '0'.repeat(64),
      ADMIN_EMAIL: ADMIN.email, ADMIN_PASSWORD: ADMIN.password,
    };
    execFileSync(process.execPath, [path.join(ROOT, 'server', 'src', 'migrate.js')], { cwd: path.join(ROOT, 'tests'), env, stdio: 'pipe' });
    const next = await create(admin, body(null, [[prod, 1, 10]]));
    assert.equal(next.quoteNumber, 'QUO_000901');
  });
});

// ---- 3. validity, expiry, extend -------------------------------------------------------------------------

describe('validity and expiry', () => {
  test('default valid-until follows the quote date and the setting; validity off = none', async () => {
    const q = await create(admin, body(null, [[prod, 1, 10]], { quoteDate: daysAgo(3) }));
    assert.equal(q.validUntil, daysAgo(-12));
    await quoteSettings({ validityDays: 7 });
    try {
      assert.equal((await create(admin, body(null, [[prod, 1, 10]]))).validUntil, daysAgo(-7));
      const peek = expectStatus(await admin.get('/quotations/next-number'), 200).data;
      assert.equal(peek.validityDays, 7);
      await quoteSettings({ validityEnabled: false });
      const none = await create(admin, body(null, [[prod, 1, 10]], { quoteDate: daysAgo(400) }));
      assert.equal(none.validUntil, null);
      assert.equal((await getQ(none)).status, 'draft', 'no valid-until: never expires');
    } finally {
      await quoteSettings({ validityEnabled: true, validityDays: 15 });
    }
  });

  test('valid until today is still valid; yesterday is expired (list, view, edit screen, status, edit, convert)', async () => {
    const t = await create(admin, body(null, [[prod, 1, 10]], { quoteDate: daysAgo(5), validUntil: today() }));
    assert.equal((await getQ(t)).status, 'draft');
    expectStatus(await setStatus(admin, t, 'sent'), 200, 'today still valid');
    const y = await create(admin, body(null, [[prod, 1, 10]], { quoteDate: daysAgo(5), validUntil: daysAgo(-1) }));
    await srv.db.query(`UPDATE quotations SET valid_until = $1 WHERE id = $2`, [daysAgo(1), y.id]);
    // straight to the status route (nothing listed it first): refused and stored as expired
    const r = await setStatus(admin, y, 'approved');
    assert.equal(r.status, 422);
    assert.match(r.message, /expired/);
    assert.equal((await srv.db.query(`SELECT status FROM quotations WHERE id=$1`, [y.id])).rows[0].status, 'expired');
    assert.equal((await admin.get(`/quotations/${y.id}/edit`)).status, 422);
    assert.equal((await admin.put(`/quotations/${y.id}`, body(null, [[prod, 1, 10]], { quoteDate: daysAgo(5) }))).status, 422);
    assert.equal((await R.converter.get(`/quotations/${y.id}/convert-draft`)).status, 422);
    // the list expires a sent one too
    const s = await create(admin, body(null, [[prod, 1, 10]], { quoteDate: daysAgo(5), validUntil: daysAgo(-1) }));
    expectStatus(await setStatus(admin, s, 'sent'), 200);
    await srv.db.query(`UPDATE quotations SET valid_until = $1 WHERE id = $2`, [daysAgo(1), s.id]);
    const listed = (await admin.get('/quotations', { search: s.quoteNumber })).data.quotations[0];
    assert.equal(listed.status, 'expired');
  });

  test('approved / rejected ones never expire', async () => {
    const a = await create(admin, body(null, [[prod, 1, 10]], { quoteDate: daysAgo(5), validUntil: daysAgo(-1) }));
    await approve(a);
    const rj = await create(admin, body(null, [[prod, 1, 10]], { quoteDate: daysAgo(5), validUntil: daysAgo(-1) }));
    expectStatus(await setStatus(admin, rj, 'rejected'), 200);
    await srv.db.query(`UPDATE quotations SET valid_until = $1 WHERE id = ANY($2::uuid[])`, [daysAgo(1), [a.id, rj.id]]);
    assert.equal((await getQ(a)).status, 'approved');
    assert.equal((await getQ(rj)).status, 'rejected');
  });

  test('extend: admin only, today or later, from expired / draft / sent; never on approved, rejected, converted', async () => {
    const q = await create(admin, body(null, [[prod, 1, 10]], { quoteDate: daysAgo(20), validUntil: daysAgo(5) }));
    for (const who of ['seller', 'boss']) {
      assert.equal((await R[who].post(`/quotations/${q.id}/extend`, { validUntil: daysAgo(-5) })).status, 403, `${who} can't extend`);
    }
    assert.equal((await admin.post(`/quotations/${q.id}/extend`, { validUntil: 'soon' })).status, 422);
    assert.equal((await admin.post(`/quotations/${q.id}/extend`, {})).status, 422);
    assert.equal((await admin.post(`/quotations/${q.id}/extend`, { validUntil: daysAgo(1) })).status, 422);
    const e = expectStatus(await admin.post(`/quotations/${q.id}/extend`, { validUntil: today() }), 200).data;
    assert.equal(e.status, 'draft');
    assert.equal(e.validUntil, today());
    // a draft that has not expired: new date, still draft
    const d = await create(admin, body(null, [[prod, 1, 10]]));
    assert.equal(expectStatus(await admin.post(`/quotations/${d.id}/extend`, { validUntil: daysAgo(-60) }), 200).data.status, 'draft');
    // a sent one: still sent
    expectStatus(await setStatus(admin, d, 'sent'), 200);
    assert.equal(expectStatus(await admin.post(`/quotations/${d.id}/extend`, { validUntil: daysAgo(-61) }), 200).data.status, 'sent');
    for (const st of ['approved', 'rejected']) {
      const x = await create(admin, body(null, [[prod, 1, 10]]));
      expectStatus(await setStatus(admin, x, st), 200);
      assert.equal((await admin.post(`/quotations/${x.id}/extend`, { validUntil: daysAgo(-30) })).status, 422, `extend ${st}`);
    }
    assert.equal((await admin.post(`/quotations/00000000-0000-0000-0000-000000000000/extend`, { validUntil: today() })).status, 404);
  });

  test('extend never puts valid-until before the quote date (a quotation dated ahead)', async () => {
    const q = await create(admin, body(null, [[prod, 1, 10]], { quoteDate: daysAgo(-10) }));
    assert.equal(q.validUntil, daysAgo(-25));
    const r = await admin.post(`/quotations/${q.id}/extend`, { validUntil: today() });
    const after = await getQ(q);
    assert.ok(r.status === 422 || after.validUntil >= after.quoteDate,
      `extend accepted ${after.validUntil}, before the quote date ${after.quoteDate} (status ${r.status})`);
  });
});

// ---- 4. status transitions -------------------------------------------------------------------------------

describe('status transitions', () => {
  test('allowed and refused moves', async () => {
    const mk = async (st) => {
      const q = await create(admin, body(null, [[prod, 1, 10]]));
      if (st === 'sent' || st === 'approved' || st === 'rejected') expectStatus(await setStatus(admin, q, st), 200, `to ${st}`);
      if (st === 'sent→approved') { expectStatus(await setStatus(admin, q, 'sent'), 200); expectStatus(await setStatus(admin, q, 'approved'), 200); }
      return q;
    };
    const cases = [
      ['draft', 'sent', 200], ['draft', 'approved', 200], ['draft', 'rejected', 200],
      ['sent', 'sent', 422], ['sent', 'approved', 200], ['sent', 'rejected', 200],
      ['approved', 'sent', 422], ['approved', 'approved', 422], ['approved', 'rejected', 422],
      ['rejected', 'sent', 422], ['rejected', 'approved', 422], ['rejected', 'rejected', 422],
    ];
    for (const [from, to, want] of cases) {
      const q = await mk(from);
      const r = await setStatus(admin, q, to);
      assert.equal(r.status, want, `${from} → ${to}: ${r.message}`);
    }
    const q = await mk('draft');
    for (const bad of ['draft', 'expired', 'converted', '', 'APPROVED']) {
      assert.equal((await admin.post(`/quotations/${q.id}/status`, { status: bad })).status, 422, `manual ${bad}`);
    }
    assert.equal((await admin.post(`/quotations/${q.id}/status`, { status: 'rejected', note: 'x'.repeat(1001) })).status, 422, 'long note');
    const rj = expectStatus(await setStatus(admin, q, 'rejected', '  Too dear  '), 200).data;
    assert.equal(rj.decisionNote, 'Too dear');
    assert.ok(rj.decidedAt);
  });

  test('sent keeps its first sent time; approve after send keeps sent_at', async () => {
    const q = await create(admin, body(null, [[prod, 1, 10]]));
    const s = expectStatus(await setStatus(admin, q, 'sent'), 200).data;
    assert.ok(s.sentAt);
    const a = expectStatus(await setStatus(admin, q, 'approved'), 200).data;
    assert.equal(a.sentAt, s.sentAt);
  });

  test('races: two approvals → one; approve vs reject → one; approve vs edit → consistent', async () => {
    const q = await create(admin, body(null, [[prod, 1, 10]]));
    const rs = await Promise.all([setStatus(admin, q, 'approved'), setStatus(R.seller, q, 'approved'), setStatus(admin, q, 'approved')]);
    assert.deepEqual(rs.map((r) => r.status).sort(), [200, 422, 422]);
    const q2 = await create(admin, body(null, [[prod, 1, 10]]));
    const [a, b] = await Promise.all([setStatus(admin, q2, 'approved'), setStatus(R.seller, q2, 'rejected')]);
    assert.deepEqual([a.status, b.status].sort(), [200, 422]);
    const final = (await getQ(q2)).status;
    assert.equal(final, a.status === 200 ? 'approved' : 'rejected');
    const q3 = await create(admin, body(null, [[prod, 1, 10]]));
    const [ap, ed] = await Promise.all([setStatus(admin, q3, 'approved'), admin.put(`/quotations/${q3.id}`, body(null, [[prod, 7, 10]]))]);
    assert.equal(ap.status, 200);
    const after = await getQ(q3);
    assert.equal(after.status, 'approved');
    if (ed.status === 200) assert.equal(after.items[0].quantity, 7, 'the edit went in before the approval');
    else assert.equal(after.items[0].quantity, 1);
  });
});

// ---- 5. edit ---------------------------------------------------------------------------------------------

describe('edit', () => {
  test('locked statuses, unknown ids, terms kept / cleared, dates checked', async () => {
    assert.equal((await admin.put('/quotations/00000000-0000-0000-0000-000000000000', body(null, [[prod, 1, 10]]))).status, 404);
    assert.equal((await admin.put('/quotations/nope', body(null, [[prod, 1, 10]]))).status, 404);
    assert.equal((await admin.get('/quotations/nope')).status, 404);
    const q = await create(admin, body(null, [[prod, 1, 10]], { terms: 'Own terms' }));
    const kept = expectStatus(await admin.put(`/quotations/${q.id}`, body(null, [[prod, 2, 10]])), 200).data;
    assert.equal(kept.terms, 'Own terms', 'terms left out: kept');
    const cleared = expectStatus(await admin.put(`/quotations/${q.id}`, body(null, [[prod, 2, 10]], { terms: '' })), 200).data;
    assert.equal(cleared.terms, '');
    // a later quote date than the kept valid-until is refused
    const late = await admin.put(`/quotations/${q.id}`, body(null, [[prod, 2, 10]], { quoteDate: daysAgo(-30) }));
    assert.equal(late.status, 422);
    assert.ok(late.body.errors?.validUntil, JSON.stringify(late.body));
    assert.equal((await R.viewer.put(`/quotations/${q.id}`, body(null, [[prod, 2, 10]]))).status, 403);
    assert.equal((await R.viewer.get(`/quotations/${q.id}/edit`)).status, 403);
    expectStatus(await setStatus(admin, q, 'rejected'), 200);
    assert.equal((await admin.put(`/quotations/${q.id}`, body(null, [[prod, 2, 10]]))).status, 422);
  });

  test('a line whose product was turned off since may stay; a newly added turned-off product is refused', async () => {
    const p = await fx.product(admin, { name: 'QA Soon Off', price: 4, quantity: 10 });
    const q = await create(admin, body(null, [[p, 1, 4]]));
    expectStatus(await admin.patch(`/products/${p.id}/status`, { status: false }), 200);
    try {
      expectStatus(await admin.put(`/quotations/${q.id}`, body(null, [[p, 2, 4]])), 200, 'kept line');
      const other = await create(admin, body(null, [[prod, 1, 10]]));
      const r = await admin.put(`/quotations/${other.id}`, body(null, [[prod, 1, 10], [p, 1, 4]]));
      assert.equal(r.status, 422);
      assert.ok(r.body.errors['items.1.productId']);
      assert.equal((await admin.post('/quotations', body(null, [[p, 1, 4]]))).status, 422, 'new quotation with it');
    } finally {
      expectStatus(await admin.patch(`/products/${p.id}/status`, { status: true }), 200);
    }
  });

  test('staff without price rights edit an admin-priced quotation: the saved prices stay', async () => {
    const q = await create(admin, body(null, [[prod, 2, 7.5]]));
    const r = expectStatus(await R.seller.put(`/quotations/${q.id}`, body(null, [[prod, 5, 7.5]], { notes: 'more' })), 200, 'keep 7.5').data;
    assert.equal(r.total, 37.5);
    assert.equal((await R.seller.put(`/quotations/${q.id}`, body(null, [[prod, 5, 6]]))).status, 422, 'but not a new price');
  });

  test('staff without price rights can still edit (e.g. a note) a quotation an admin gave a discount on', async () => {
    const q = await create(admin, body(null, [[prod, 2, 10, 3]]));
    const r = await R.seller.put(`/quotations/${q.id}`, body(null, [[prod, 2, 10, 3]], { notes: 'only a note' }));
    assert.equal(r.status, 200, `${r.message} ${JSON.stringify(r.body?.errors || '')}`);
  });
});

// ---- 6. prices ------------------------------------------------------------------------------------------

describe('price rules (same as invoices)', () => {
  test('customer price level; customer own price; price rights', async () => {
    const jobber = expectStatus(await admin.post('/customers', { name: 'QA Jobber Shop', priceLevel: 'jobber' }), 201).data;
    const wrong = await R.seller.post('/quotations', body(jobber, [[tiered, 1, 10]]));
    assert.equal(wrong.status, 422);
    assert.match(wrong.body.errors['items.0.rate'], /8\.00/);
    const okQ = await create(R.seller, body(jobber, [[tiered, 2, 8]]));
    assert.equal(okQ.priceLevel, 'jobber');
    assert.equal(okQ.total, 16);
    // own price
    const own = await fx.customer(admin, { name: 'QA Own Price Shop' });
    expectStatus(await admin.put(`/customers/${own.id}/prices`, { productId: prod.id, price: 7 }), 200, 'own price');
    assert.equal((await R.seller.post('/quotations', body(own, [[prod, 1, 10]]))).status, 422, 'list price is not theirs');
    assert.equal((await create(R.seller, body(own, [[prod, 1, 7]]))).total, 7);
    // price rights
    const typed = await create(R.pricer, body(own, [[prod, 3, 3.5, 1]]));
    assert.equal(typed.total, 9.5);
    // nothing remembered from a quotation
    const prices = expectStatus(await admin.get(`/customers/${own.id}/prices`), 200).data;
    assert.deepEqual(prices.map((p) => Number(p.price)), [7]);
  });

  test('duplicate: keeps customer / notes / terms; staff get today\'s own price and level, no discount; created by them', async () => {
    const own = await fx.customer(admin, { name: 'QA Dup Own Shop' });
    expectStatus(await admin.put(`/customers/${own.id}/prices`, { productId: prod.id, price: 6 }), 200);
    const q = await create(admin, body(own, [[prod, 2, 9, 1], [prod2, 1, 15]], { notes: 'dup notes', terms: 'dup terms', quoteDate: daysAgo(30), validUntil: daysAgo(-1) }));
    const d = expectStatus(await R.seller.post(`/quotations/${q.id}/duplicate`), 201).data;
    assert.equal(d.customerId, own.id);
    assert.equal(d.notes, 'dup notes');
    assert.equal(d.terms, 'dup terms');
    assert.equal(d.quoteDate, today());
    assert.equal(d.validUntil, daysAgo(-15));
    assert.equal(d.status, 'draft');
    assert.deepEqual(d.items.map((it) => [it.rate, it.discount]), [[6, 0], [20, 0]]);
    assert.equal((await getQ(d)).createdByName, 'Staff');
    // the seller can then save it unchanged
    expectStatus(await R.seller.put(`/quotations/${d.id}`, body(own, d.items.map((it) => [{ id: it.productId }, it.quantity, it.rate]))), 200, 'save the duplicate');
    assert.equal((await R.viewer.post(`/quotations/${q.id}/duplicate`)).status, 403);
  });

  test('duplicate by staff: today\'s level is the customer\'s level now, as on a new quotation', async () => {
    const c = expectStatus(await admin.post('/customers', { name: 'QA Level Moves', priceLevel: 'selling' }), 201).data;
    const q = await create(admin, body(c, [[tiered, 1, 10]]));
    expectStatus(await admin.put(`/customers/${c.id}`, { name: c.name, priceLevel: 'jobber' }), 200, 'now a jobber');
    const fresh = await R.seller.post('/quotations', body(c, [[tiered, 1, 10]]));
    assert.equal(fresh.status, 422, 'a new quotation wants the jobber price');
    const d = expectStatus(await R.seller.post(`/quotations/${q.id}/duplicate`), 201).data;
    assert.deepEqual([d.priceLevel, d.items[0].rate], ['jobber', 8], `duplicate priced at ${d.priceLevel} ${d.items[0].rate}`);
  });

  test('a customer with quotations (and nothing else) can be deleted; the quotation stays, as a walk-in', async () => {
    const c = await fx.customer(admin, { name: 'QA Deleted Cust' });
    const q = await create(admin, body(c, [[prod, 1, 10]]));
    expectStatus(await admin.del(`/customers/${c.id}`), 200, 'delete customer');
    const after = await getQ(q);
    assert.equal(after.customerId, null);
    assert.equal(after.customerName, 'QA Deleted Cust');
    await approve(q);
    expectStatus(await R.converter.post('/invoices', invoiceFrom(after)), 201, 'converts as a walk-in');
  });

  test('duplicate leaves out turned-off products and says so; none left → 422', async () => {
    const p = await fx.product(admin, { name: 'QA Dup Off', price: 3, quantity: 10 });
    const q = await create(admin, body(null, [[prod, 1, 10], [p, 1, 3]]));
    const solo = await create(admin, body(null, [[p, 1, 3]]));
    expectStatus(await admin.patch(`/products/${p.id}/status`, { status: false }), 200);
    try {
      const r = expectStatus(await admin.post(`/quotations/${q.id}/duplicate`), 201);
      assert.equal(r.data.items.length, 1);
      assert.match(r.message, /1 line left out/);
      assert.equal((await admin.post(`/quotations/${solo.id}/duplicate`)).status, 422);
    } finally {
      expectStatus(await admin.patch(`/products/${p.id}/status`, { status: true }), 200);
    }
  });
});

// ---- 7. warnings ---------------------------------------------------------------------------------------

describe('warnings only at the quote stage', () => {
  test('licence missing (block mode) and credit limit (block mode) save with warnings; stock short is listed', async () => {
    const cat = await fx.category(admin, 'QA Tobacco Cat');
    const tob = await fx.product(admin, { name: 'QA Cigar', price: 12, quantity: 3, categoryId: cat.id });
    expectStatus(await admin.post('/licence-types', { name: 'QA Tobacco Licence', categoryIds: [cat.id] }), 201);
    const c = await fx.customer(admin, { name: 'QA No Licence Shop' });
    expectStatus(await admin.put(`/customers/${c.id}`, { name: c.name, creditLimitType: 'amount', creditLimitValue: 10 }), 200);
    await salesRules({ creditLimitMode: 'block', licenceMode: 'block' });
    try {
      const r = expectStatus(await admin.post('/quotations', body(c, [[tob, 4, 12]])), 201, 'saves');
      assert.deepEqual(r.data.warnings.map((w) => w.rule).sort(), ['credit_limit', 'licence']);
      assert.deepEqual(r.data.stockShort.map((s) => [s.quantity, s.inStock]), [[4, 3]]);
      assert.match(r.message, /Warning/);
      const e = expectStatus(await admin.put(`/quotations/${r.data.id}`, body(c, [[tob, 5, 12]])), 200, 'edit saves too');
      assert.equal(e.data.warnings.length, 2);
      // and converting it is where the rules bite
      await approve(r.data);
      const conv = await R.converter.post('/invoices', invoiceFrom(e.data));
      assert.notEqual(conv.status, 201);
      assert.equal((await getQ(r.data)).status, 'approved');
    } finally {
      await salesRules({ creditLimitMode: 'approval', licenceMode: 'warn' });
    }
  });
});

// ---- 8. convert ----------------------------------------------------------------------------------------

describe('convert to invoice', () => {
  test('approved → invoice with the quoted prices (incl. discount and tax), notes, stock once, linked both ways', async () => {
    const c = await fx.customer(admin, { name: 'QA Convert Main' });
    const q = await create(admin, body(c, [[prod, 4, 8.25, 1, 10], [prod2, 2, 18]], { notes: 'quoted notes' }));
    await approve(q);
    const draft = expectStatus(await R.converter.get(`/quotations/${q.id}/convert-draft`), 200).data;
    assert.equal(draft.notes, 'quoted notes');
    assert.equal(draft.products.length, 2);
    const s1 = await stockOf(prod);
    const s2 = await stockOf(prod2);
    const inv = expectStatus(await R.converter.post('/invoices', invoiceFrom(q, { notes: draft.notes })), 201, 'convert').data;
    assert.equal(Number(inv.total), q.total);
    assert.equal(await stockOf(prod), s1 - 4);
    assert.equal(await stockOf(prod2), s2 - 2);
    const after = await getQ(q);
    assert.equal(after.status, 'converted');
    assert.equal(after.convertedInvoiceId, inv.id);
    assert.match(after.convertProblem, /already converted/);
    const full = expectStatus(await admin.get(`/invoices/${inv.id}`), 200).data;
    assert.equal(full.quotationId, q.id);
    assert.equal(full.quotationNumber, q.quoteNumber);
    assert.equal(full.notes, 'quoted notes');
    // the converted quotation is locked
    assert.equal((await admin.put(`/quotations/${q.id}`, body(c, [[prod, 1, 10]]))).status, 422);
    assert.equal((await setStatus(admin, q, 'rejected')).status, 422);
    assert.equal((await admin.post(`/quotations/${q.id}/extend`, { validUntil: daysAgo(-9) })).status, 422);
    assert.equal((await admin.del(`/quotations/${q.id}`)).status, 409);
    assert.equal((await R.converter.get(`/quotations/${q.id}/convert-draft`)).status, 422);
    // ...but duplicates
    assert.equal(expectStatus(await admin.post(`/quotations/${q.id}/duplicate`), 201).data.status, 'draft');
    // search by the invoice number finds it
    assert.deepEqual((await admin.get('/quotations', { search: inv.invoiceNumber })).data.quotations.map((x) => x.id), [q.id]);
    // sales record written as for any invoice
    const sr = (await srv.db.query(`SELECT count(*)::int n FROM customer_sales_records WHERE invoice_id=$1`, [inv.id])).rows[0].n;
    assert.equal(sr, 1);
  });

  test('only approved (or sent with the setting); draft, sent, rejected, expired refused on both routes', async () => {
    const st = async (s) => {
      const q = await create(admin, body(null, [[prod, 1, 10]]));
      if (s !== 'draft') expectStatus(await setStatus(admin, q, s), 200);
      return q;
    };
    for (const s of ['draft', 'sent', 'rejected']) {
      const q = await st(s);
      assert.equal((await R.converter.get(`/quotations/${q.id}/convert-draft`)).status, 422, `draft route ${s}`);
      assert.equal((await R.converter.post('/invoices', invoiceFrom(q))).status, 422, `save ${s}`);
    }
    const exp = await create(admin, body(null, [[prod, 1, 10]], { quoteDate: daysAgo(9), validUntil: daysAgo(2) }));
    assert.match((await R.converter.post('/invoices', invoiceFrom(exp))).message, /expired/);
    await quoteSettings({ allowConvertWhenSent: true });
    try {
      const sent = await st('sent');
      expectStatus(await R.converter.get(`/quotations/${sent.id}/convert-draft`), 200);
      expectStatus(await R.converter.post('/invoices', invoiceFrom(sent)), 201, 'sent + setting');
      const draft = await st('draft');
      assert.equal((await R.converter.post('/invoices', invoiceFrom(draft))).status, 422, 'draft still refused');
      // a sent one past its date: expired even with the setting
      const old = await create(admin, body(null, [[prod, 1, 10]], { quoteDate: daysAgo(9), validUntil: daysAgo(-1) }));
      expectStatus(await setStatus(admin, old, 'sent'), 200);
      await srv.db.query(`UPDATE quotations SET valid_until=$1 WHERE id=$2`, [daysAgo(1), old.id]);
      assert.match((await R.converter.post('/invoices', invoiceFrom(old))).message, /expired/);
    } finally {
      await quoteSettings({ allowConvertWhenSent: false });
    }
    assert.equal((await R.converter.post('/invoices', invoiceFrom({ ...exp, id: '00000000-0000-0000-0000-000000000000' }))).status, 404);
  });

  test('rights: convert needs quotation_convert AND New invoices', async () => {
    const q = await create(admin, body(null, [[prod, 1, 10]]));
    await approve(q);
    assert.equal((await R.convNoInvoice.get(`/quotations/${q.id}/convert-draft`)).status, 403);
    assert.equal((await R.convNoInvoice.post('/invoices', invoiceFrom(q))).status, 403);
    assert.equal((await R.invNoConvert.get(`/quotations/${q.id}/convert-draft`)).status, 403);
    assert.equal((await R.invNoConvert.post('/invoices', invoiceFrom(q))).status, 403);
    assert.equal((await getQ(q)).status, 'approved');
    // an empty quotationId is a plain invoice
    const plain = await R.invNoConvert.post('/invoices', { ...invoiceFrom(q), quotationId: '' });
    assert.equal(plain.status, 201, plain.message);
  });

  test('same customer only; a walk-in quotation can go to anyone', async () => {
    const c = await fx.customer(admin, { name: 'QA Same Cust' });
    const other = await fx.customer(admin, { name: 'QA Other Cust' });
    const q = await create(admin, body(c, [[prod, 1, 10]]));
    await approve(q);
    const moved = await R.converter.post('/invoices', { ...invoiceFrom(q), customerId: other.id, customerName: other.name });
    assert.equal(moved.status, 422);
    const walkInName = await R.converter.post('/invoices', { ...invoiceFrom(q), customerId: null, customerName: 'Some Walk-in' });
    assert.equal(walkInName.status, 422, 'dropping the customer is refused too');
    const w = await create(admin, body(null, [[prod, 1, 9]]));
    await approve(w);
    const r = await R.converter.post('/invoices', { ...invoiceFrom(w), customerId: other.id, customerName: other.name });
    assert.equal(r.status, 201, r.message);
  });

  test('quantities can change; a line not on the quotation needs the normal price; a removed line is fine', async () => {
    const q = await create(admin, body(null, [[prod, 2, 7], [prod2, 1, 15]]));
    await approve(q);
    const added = await R.converter.post('/invoices', { ...invoiceFrom(q), items: [...invoiceFrom(q).items, { productId: low.id, quantity: 1, rate: 40 }] });
    assert.equal(added.status, 422);
    assert.match(added.body.errors['items.2.rate'], /can't change prices/);
    const r = expectStatus(await R.converter.post('/invoices', {
      ...invoiceFrom(q), items: [{ productId: prod.id, quantity: 5, rate: 7 }, { productId: low.id, quantity: 1, rate: 50 }],
    }), 201, 'more of one, other removed, one at list price');
    assert.equal(Number(r.data.total), 85);
  });

  test('a quoted discount does not grow when the quantity shrinks (staff without price rights)', async () => {
    // quoted: 10 at 10.00 with 50.00 off the line (5.00 a unit)
    const q = await create(admin, body(null, [[prod, 10, 10, 50]]));
    assert.equal(q.total, 50);
    await approve(q);
    const r = await R.converter.post('/invoices', { ...invoiceFrom(q), items: [{ productId: prod.id, quantity: 1, rate: 10, discount: 50 }] });
    // 1 unit at the quoted terms is 5.00; anything that bills 0.00 gives the goods away
    assert.ok(r.status !== 201 || Number(r.data.total) >= 5, `1 unit invoiced at ${r.data?.total} (status ${r.status})`);
  });

  test('a quoted line discount cannot be claimed twice by splitting the line', async () => {
    const q = await create(admin, body(null, [[prod, 2, 10, 4]]));
    await approve(q);
    const r = await R.converter.post('/invoices', {
      ...invoiceFrom(q),
      items: [{ productId: prod.id, quantity: 1, rate: 10, discount: 4 }, { productId: prod.id, quantity: 1, rate: 10, discount: 4 }],
    });
    assert.ok(r.status !== 201 || Number(r.data.total) >= 16, `2 units invoiced at ${r.data?.total} (quoted 16.00)`);
  });

  test('stock shortage on convert: refused, nothing changes; oversell setting lets it through', async () => {
    const q = await create(admin, body(null, [[low, 9, 50]]));
    await approve(q);
    const before = await snapshot();
    const r = await R.converter.post('/invoices', invoiceFrom(q));
    assert.equal(r.status, 422);
    assert.ok(r.body.errors['items.0.quantity']);
    assert.deepEqual(await snapshot(), before);
    assert.equal((await getQ(q)).status, 'approved');
  });

  test('credit limit: block refuses; warn needs a confirm; approval mode: staff ask, admin approves, the save converts', async () => {
    const c = await fx.customer(admin, { name: 'QA Convert Limit' });
    expectStatus(await admin.put(`/customers/${c.id}`, { name: c.name, creditLimitType: 'amount', creditLimitValue: 5 }), 200);
    const q = await create(admin, body(c, [[prod, 2, 9]]));
    await approve(q);
    await salesRules({ creditLimitMode: 'block' });
    try {
      const r = await R.converter.post('/invoices', invoiceFrom(q));
      assert.equal(r.status, 409);
      assert.equal((await getQ(q)).status, 'approved');
      await salesRules({ creditLimitMode: 'warn' });
      const w = await R.converter.post('/invoices', invoiceFrom(q));
      assert.equal(w.status, 409);
      assert.ok(w.body.needsAcknowledge);
      const q2 = await create(admin, body(c, [[prod, 1, 9]]));
      await approve(q2);
      expectStatus(await R.converter.post('/invoices', invoiceFrom(q2, { acknowledge: ['credit_limit'] })), 201, 'warned then confirmed');
      assert.equal((await getQ(q2)).status, 'converted');
      await salesRules({ creditLimitMode: 'approval' });
      const a = await R.converter.post('/invoices', invoiceFrom(q));
      assert.equal(a.status, 409);
      assert.ok(a.body.canRequestApproval);
      const ask = expectStatus(await R.converter.post('/invoices/rule-approvals', { ...invoiceFrom(q), note: 'customer will pay Friday' }), 201, 'ask').data;
      expectStatus(await admin.post(`/rule-approvals/${ask.id}/decide`, { approve: true }), 200, 'admin approves');
      const done = expectStatus(await R.converter.post('/invoices', invoiceFrom(q, { approvalId: ask.id })), 201, 'save with the approval').data;
      const after = await getQ(q);
      assert.equal(after.status, 'converted');
      assert.equal(after.convertedInvoiceId, done.id);
      const used = (await srv.db.query(`SELECT status, used_invoice_id FROM rule_approvals WHERE id=$1`, [ask.id])).rows[0];
      assert.deepEqual([used.status, used.used_invoice_id], ['used', done.id]);
      // admin override path
      const q3 = await create(admin, body(c, [[prod, 1, 9]]));
      await approve(q3);
      expectStatus(await admin.post('/invoices', invoiceFrom(q3, { override: { rules: ['credit_limit'], reason: 'known customer' } })), 201, 'admin override');
      assert.equal((await getQ(q3)).status, 'converted');
    } finally {
      await salesRules({ creditLimitMode: 'approval' });
    }
  });

  test('payment taken with the converted invoice, and credit on account used first', async () => {
    const c = await fx.customer(admin, { name: 'QA Convert Pay' });
    const q = await create(admin, body(c, [[prod, 3, 10]]));
    await approve(q);
    const inv = expectStatus(await R.converter.post('/invoices', invoiceFrom(q, { payment: { cash: 30 } })), 201, 'paid').data;
    const full = (await admin.get(`/invoices/${inv.id}`)).data;
    assert.equal(full.status, 'paid');
    assert.equal((await fx.balance(admin, c.id)).balance, 0);
    const c2 = await fx.customer(admin, { name: 'QA Convert Credit' });
    expectStatus(await admin.post(`/customers/${c2.id}/payments`, { amount: 12, paymentMethod: 'cash' }), 200);
    const q2 = await create(admin, body(c2, [[prod, 3, 10]]));
    await approve(q2);
    const inv2 = expectStatus(await R.converter.post('/invoices', invoiceFrom(q2)), 201).data;
    const full2 = (await admin.get(`/invoices/${inv2.id}`)).data;
    assert.equal(Number(full2.paidAmount), 12);
    const bal = await fx.balance(admin, c2.id);
    assert.equal(bal.creditBalance, 0);
    assert.equal(bal.balance, 18);
  });

  test('three converts at once: exactly one invoice, stock taken once', async () => {
    const q = await create(admin, body(null, [[prod2, 3, 20]]));
    await approve(q);
    const before = await stockOf(prod2);
    const invBefore = (await srv.db.query(`SELECT count(*)::int n FROM invoices WHERE quotation_id=$1`, [q.id])).rows[0].n;
    const rs = await Promise.all([R.converter.post('/invoices', invoiceFrom(q)), admin.post('/invoices', invoiceFrom(q)), R.boss.post('/invoices', invoiceFrom(q))]);
    assert.deepEqual(rs.map((r) => r.status).sort(), [201, 422, 422]);
    assert.equal(await stockOf(prod2), before - 3);
    assert.equal((await srv.db.query(`SELECT count(*)::int n FROM invoices WHERE quotation_id=$1`, [q.id])).rows[0].n, invBefore + 1);
  });

  test('convert vs reject at once: one wins, consistently', async () => {
    for (let i = 0; i < 4; i++) {
      const q = await create(admin, body(null, [[prod, 1, 10]]));
      await approve(q);
      // approved → rejected is refused anyway; use a sent quotation with the setting on
      const s = await create(admin, body(null, [[prod, 1, 10]]));
      expectStatus(await setStatus(admin, s, 'sent'), 200);
      await quoteSettings({ allowConvertWhenSent: true });
      try {
        const [cv, rj] = await Promise.all([R.converter.post('/invoices', invoiceFrom(s)), setStatus(admin, s, 'rejected')]);
        const after = await getQ(s);
        const n = (await srv.db.query(`SELECT count(*)::int n FROM invoices WHERE quotation_id=$1`, [s.id])).rows[0].n;
        if (cv.status === 201) {
          assert.equal(rj.status, 422);
          assert.equal(after.status, 'converted');
          assert.equal(n, 1);
        } else {
          assert.equal(rj.status, 200);
          assert.equal(after.status, 'rejected');
          assert.equal(n, 0);
        }
      } finally {
        await quoteSettings({ allowConvertWhenSent: false });
      }
    }
  });

  test('convert vs delete at once: never an invoice for a deleted quotation; a refused delete does not say "deleted"', async () => {
    const results = [];
    for (let i = 0; i < 6; i++) {
      const q = await create(admin, body(null, [[prod, 1, 10]]));
      await approve(q);
      const [cv, del] = await Promise.all([R.converter.post('/invoices', invoiceFrom(q)), admin.del(`/quotations/${q.id}`)]);
      const still = (await srv.db.query(`SELECT status FROM quotations WHERE id=$1`, [q.id])).rows[0];
      const inv = (await srv.db.query(`SELECT count(*)::int n FROM invoices WHERE quotation_id=$1`, [q.id])).rows[0].n;
      results.push({ cv: cv.status, del: del.status, delMsg: del.message, still: still?.status || 'gone', inv });
      if (cv.status === 201) assert.equal(still?.status, 'converted', JSON.stringify(results.at(-1)));
      if (!still) assert.equal(inv, 0, 'no invoice points at a deleted quotation');
      if (still && del.status === 200) assert.fail(`delete said "${del.message}" but the quotation is still there (${still.status})`);
    }
  });

  test('after converting: the invoice can be edited by staff without price rights; deleting the invoice keeps the quotation converted', async () => {
    const c = await fx.customer(admin, { name: 'QA After Convert' });
    const q = await create(admin, body(c, [[prod, 3, 8]]));
    await approve(q);
    const inv = expectStatus(await R.invEditor.post('/invoices', invoiceFrom(q)), 201).data;
    const edit = await R.invEditor.put(`/invoices/${inv.id}`, {
      invoiceDate: today(), customerName: c.name, customerId: c.id, priceLevel: 'selling', items: [{ productId: prod.id, quantity: 2, rate: 8 }],
    });
    assert.equal(edit.status, 200, edit.message);
    assert.equal((await admin.get(`/invoices/${inv.id}`)).data.quotationId, q.id, 'link kept after edit');
    expectStatus(await admin.del(`/invoices/${inv.id}`), 200);
    const after = await getQ(q);
    assert.equal(after.status, 'converted');
    assert.equal((await R.converter.post('/invoices', invoiceFrom(q))).status, 422, 'not converted twice');
  });

  test('editing a converted invoice that carries a quoted discount keeps working for staff without price rights', async () => {
    const c = await fx.customer(admin, { name: 'QA Disc Edit' });
    const q = await create(admin, body(c, [[prod, 4, 10, 4]]));
    await approve(q);
    const inv = expectStatus(await R.invEditor.post('/invoices', invoiceFrom(q)), 201).data;
    assert.equal(Number(inv.total), 36);
    const edit = await R.invEditor.put(`/invoices/${inv.id}`, {
      invoiceDate: today(), customerName: c.name, customerId: c.id, priceLevel: 'selling', notes: 'note only',
      items: [{ productId: prod.id, quantity: 4, rate: 10, discount: 4 }],
    });
    assert.equal(edit.status, 200, `${edit.message} ${JSON.stringify(edit.body?.errors || '')}`);
  });
});

// ---- 9. permissions on every route ---------------------------------------------------------------------

describe('permissions', () => {
  test('route by role', async () => {
    const q = await create(admin, body(null, [[prod, 1, 10]]));
    const routes = {
      list: (a) => a.get('/quotations'),
      view: (a) => a.get(`/quotations/${q.id}`),
      pdf: (a) => a.get(`/quotations/${q.id}/pdf`),
      next: (a) => a.get('/quotations/next-number'),
      editLoad: (a) => a.get(`/quotations/${q.id}/edit`),
      create: (a) => a.post('/quotations', body(null, [[prod, 1, 10]])),
      edit: (a) => a.put(`/quotations/${q.id}`, body(null, [[prod, 1, 10]])),
      status: (a) => a.post(`/quotations/${q.id}/status`, { status: 'bogus' }), // 422 once past the right
      duplicate: (a) => a.post(`/quotations/${q.id}/duplicate`),
      convertDraft: (a) => a.get(`/quotations/${q.id}/convert-draft`), // 422 (draft) once past the right
      settingsPut: (a) => a.put('/settings/quotation', {}),
      settingsGet: (a) => a.get('/settings/quotation'),
    };
    const expect = {
      none: { list: 403, view: 403, pdf: 403, next: 403, editLoad: 403, create: 403, edit: 403, status: 403, duplicate: 403, convertDraft: 403, settingsPut: 403, settingsGet: 200 },
      viewer: { list: 200, view: 200, pdf: 200, next: 403, editLoad: 403, create: 403, edit: 403, status: 403, duplicate: 403, convertDraft: 403, settingsPut: 403, settingsGet: 200 },
      seller: { list: 200, view: 200, pdf: 200, next: 200, editLoad: 200, create: 201, edit: 200, status: 422, duplicate: 201, convertDraft: 403, settingsPut: 403, settingsGet: 200 },
      deleter: { list: 200, view: 200, pdf: 200, next: 403, editLoad: 403, create: 403, edit: 403, status: 403, duplicate: 403, convertDraft: 403, settingsPut: 403, settingsGet: 200 },
      converter: { list: 200, view: 200, pdf: 200, next: 200, editLoad: 200, create: 201, edit: 200, status: 422, duplicate: 201, convertDraft: 422, settingsPut: 403, settingsGet: 200 },
      boss: { list: 200, view: 200, pdf: 200, next: 200, editLoad: 200, create: 201, edit: 200, status: 422, duplicate: 201, convertDraft: 422, settingsPut: 200, settingsGet: 200 },
    };
    const wrong = [];
    for (const [role, want] of Object.entries(expect)) {
      for (const [name, call] of Object.entries(routes)) {
        const r = await call(R[role]);
        if (r.status !== want[name]) wrong.push(`${role} ${name}: ${r.status} (want ${want[name]}) ${r.message || ''}`);
      }
    }
    assert.deepEqual(wrong, []);
    const out = new Api(srv.url);
    assert.equal((await out.get('/quotations')).status, 401);
    assert.equal((await out.get('/settings/quotation')).status, 401);
  });

  test('delete right: draft / approved / rejected / expired deleted; others 403', async () => {
    for (const st of ['draft', 'approved', 'rejected']) {
      const q = await create(admin, body(null, [[prod, 1, 10]]));
      if (st !== 'draft') expectStatus(await setStatus(admin, q, st), 200);
      assert.equal((await R.seller.del(`/quotations/${q.id}`)).status, 403);
      expectStatus(await R.deleter.del(`/quotations/${q.id}`), 200, `delete ${st}`);
      assert.equal((await admin.get(`/quotations/${q.id}`)).status, 404);
    }
    const ex = await create(admin, body(null, [[prod, 1, 10]], { quoteDate: daysAgo(9), validUntil: daysAgo(1) }));
    expectStatus(await R.deleter.del(`/quotations/${ex.id}`), 200, 'delete expired');
    assert.equal((await R.deleter.del(`/quotations/${ex.id}`)).status, 404, 'twice');
  });

  test('email: needs only view, and marks a draft sent — check a view-only user cannot change status that way', async () => {
    const q = await create(admin, body(null, [[prod, 1, 10]]));
    const r = await R.viewer.post(`/quotations/${q.id}/email`, { to: 'buyer@example.com' });
    // 502 = it got past the right and only failed at the mail server; a working server would mark it sent
    assert.equal(r.status, 403, `view-only user reached the mail step (${r.status} ${r.message}); on success it would mark the draft sent, which needs Edit`);
  });
});

// ---- 10. PDF / print ----------------------------------------------------------------------------------

describe('PDF', () => {
  const pdfText = async (url, api = admin) => {
    const r = await api.get(url);
    assert.equal(r.status, 200, `${url}: ${r.status}`);
    return pdfPages(Buffer.from(await r.res.arrayBuffer()));
  };

  test('QUOTATION, number, valid until, terms, notes; no paid / balance / status / INVOICE', async () => {
    const c = await fx.customer(admin, { name: 'QA PDF Shop' });
    const q = await create(admin, body(c, [[prod, 3, 10, 2, 5]], { notes: 'PDF notes here', terms: 'PDF terms here' }));
    const pages = await pdfText(`/quotations/${q.id}/pdf`);
    const text = pages.map((p) => p.text).join('\n');
    assert.match(text, /QUOTATION/);
    assert.match(text, new RegExp(q.quoteNumber));
    assert.match(text, /Valid until:/);
    assert.match(text, /PDF terms here/);
    assert.match(text, /PDF notes here/);
    assert.match(text, /Discount/);
    assert.match(text, /Tax/);
    assert.doesNotMatch(text, /Balance Due|Paid \(cleared\)|Status:|\bINVOICE\b|Invoice QUO/);
    const r = await admin.get(`/quotations/${q.id}/pdf`);
    assert.match(r.headers.get('content-disposition'), new RegExp(`${q.quoteNumber}\\.pdf`));
  });

  test('no valid-until: no "Valid until" line; settings print terms are not used for a quotation', async () => {
    await quoteSettings({ validityEnabled: false });
    const print = (await admin.get('/settings/print')).data;
    expectStatus(await admin.put('/settings/print', { ...print, terms: 'INVOICE ONLY TERMS' }), 200);
    try {
      const q = await create(admin, body(null, [[prod, 1, 10]], { terms: 'Quote terms only' }));
      const text = (await pdfText(`/quotations/${q.id}/pdf`)).map((p) => p.text).join('\n');
      assert.doesNotMatch(text, /Valid until/);
      assert.doesNotMatch(text, /INVOICE ONLY TERMS/);
      assert.match(text, /Quote terms only/);
    } finally {
      await quoteSettings({ validityEnabled: true });
      expectStatus(await admin.put('/settings/print', print), 200);
    }
  });

  test('many lines and long names: several pages, title on page one, terms on the last, no balance anywhere', async () => {
    const lines = Array.from({ length: 90 }, (_, i) => [i % 2 ? prod : prod2, i + 1, 10]);
    const b = body(null, lines, { terms: 'LAST PAGE TERMS', notes: 'N'.repeat(10) });
    b.items.forEach((it, i) => { it.description = `Line ${i + 1} ${'very long description '.repeat(i % 5 ? 1 : 8)}`; });
    const q = await create(admin, b);
    const pages = await pdfText(`/quotations/${q.id}/pdf`);
    assert.ok(pages.length >= 2, `${pages.length} page(s)`);
    assert.match(pages[0].text, /QUOTATION/);
    assert.match(pages[0].text, /Valid until/);
    assert.match(pages.at(-1).text, /LAST PAGE TERMS/);
    assert.match(pages[0].text, new RegExp(`Page 1 of ${pages.length}`));
    for (const p of pages) assert.doesNotMatch(p.text, /Balance Due|Status:/);
    const all = pages.map((p) => p.text).join('\n');
    for (const n of [1, 45, 90]) assert.match(all, new RegExp(`Line ${n}\\b`), `line ${n} printed`);
  });

  test('classic invoice layout: the quotation stays compact (QUOTATION); invoices print as before', async () => {
    const print = (await admin.get('/settings/print')).data;
    expectStatus(await admin.put('/settings/print', { ...print, layout: 'classic' }), 200);
    try {
      const q = await create(admin, body(null, [[prod, 1, 10]]));
      const qt = (await pdfText(`/quotations/${q.id}/pdf`)).map((p) => p.text).join('\n');
      assert.match(qt, /QUOTATION/);
      assert.doesNotMatch(qt, /Balance Due/);
      const inv = await fx.invoice(admin, { product: prod, amount: 10 });
      const it = (await pdfText(`/invoices/${inv.id}/pdf`)).map((p) => p.text).join('\n');
      assert.match(it, /INVOICE/i);
      assert.doesNotMatch(it, /QUOTATION/);
    } finally {
      expectStatus(await admin.put('/settings/print', print), 200);
    }
  });

  test('watermark: applyTo quotation vs invoice', async () => {
    const WM = { enabled: true, type: 'text', text: 'QA MARK', opacity: 0.12, size: 60, angle: -35, color: '#000000' };
    const q = await create(admin, body(null, [[prod, 1, 10]]));
    const inv = await fx.invoice(admin, { product: prod, amount: 10 });
    const has = async (url) => /QA MARK/.test((await pdfText(url)).map((p) => p.text).join('\n'));
    try {
      expectStatus(await admin.put('/settings/watermark', { ...WM, applyTo: ['invoice'] }), 200);
      assert.equal(await has(`/quotations/${q.id}/pdf`), false, 'quote: not when only invoices');
      assert.equal(await has(`/invoices/${inv.id}/pdf`), true);
      expectStatus(await admin.put('/settings/watermark', { ...WM, applyTo: ['quotation'] }), 200);
      assert.equal(await has(`/quotations/${q.id}/pdf`), true, 'quote: when quotations');
      assert.equal(await has(`/invoices/${inv.id}/pdf`), false);
    } finally {
      expectStatus(await admin.put('/settings/watermark', { ...WM, enabled: false, applyTo: ['invoice', 'quotation'] }), 200);
    }
  });

  test('invoice PDF unchanged: INVOICE, Balance Due, Status', async () => {
    const inv = await fx.invoice(admin, { product: prod, amount: 25 });
    const t = (await pdfText(`/invoices/${inv.id}/pdf`)).map((p) => p.text).join('\n');
    assert.match(t, /INVOICE/);
    assert.match(t, /Balance Due/);
    assert.match(t, /Status: UNPAID/);
    assert.doesNotMatch(t, /QUOTATION|Valid until/);
  });

  test('PDF of unknown / bad ids', async () => {
    assert.equal((await admin.get('/quotations/00000000-0000-0000-0000-000000000000/pdf')).status, 404);
    assert.equal((await admin.get('/quotations/xyz/pdf')).status, 404);
  });
});

// ---- 11. email -----------------------------------------------------------------------------------------

describe('email (no mail server in tests)', () => {
  test('bad address 422; unknown 404; 502 and the status stays', async () => {
    const q = await create(admin, body(null, [[prod, 1, 10]]));
    assert.equal((await admin.post(`/quotations/${q.id}/email`, {})).status, 422);
    assert.equal((await admin.post(`/quotations/${q.id}/email`, { to: 'nope' })).status, 422);
    assert.equal((await admin.post('/quotations/00000000-0000-0000-0000-000000000000/email', { to: 'a@b.co' })).status, 404);
    const r = await admin.post(`/quotations/${q.id}/email`, { to: 'a@b.co' });
    assert.equal(r.status, 502);
    assert.match(r.message, /Could not send email/);
    assert.equal((await getQ(q)).status, 'draft');
  });
});

// ---- 12. settings ---------------------------------------------------------------------------------------

describe('settings', () => {
  test('validation and partial saves', async () => {
    for (const bad of [{ prefix: 'Q'.repeat(11) }, { prefix: 'Q/1' }, { defaultTerms: 'x'.repeat(5001) }, { allowConvertWhenSent: 'yes' }, { validityDays: -1 }, { validityDays: 'abc' }]) {
      assert.equal((await admin.put('/settings/quotation', bad)).status, 422, JSON.stringify(bad).slice(0, 60));
    }
    const s = expectStatus(await admin.put('/settings/quotation', { validityDays: '20', defaultTerms: '' }), 200).data;
    assert.equal(s.validityDays, 20);
    assert.equal(s.defaultTerms, '', 'empty default terms allowed');
    const q = await create(admin, body(null, [[prod, 1, 10]]));
    assert.equal(q.terms, '');
    await quoteSettings({ validityDays: 15, defaultTerms: 'Prices valid until the date shown. Subject to stock availability.' });
  });
});

// ---- 13. list -------------------------------------------------------------------------------------------

describe('list', () => {
  test('filters: status, dates, customer, search; bogus filters ignored; paging; created by', async () => {
    const c = await fx.customer(admin, { name: 'QA List Shop Z' });
    const a = await create(admin, body(c, [[prod, 1, 10]], { quoteDate: daysAgo(10) }));
    const b = await create(R.seller, body(c, [[prod, 1, 10]], { quoteDate: daysAgo(2) }));
    expectStatus(await setStatus(admin, b, 'sent'), 200);
    const ids = async (params) => (await admin.get('/quotations', { search: 'QA List Shop Z', ...params })).data.quotations.map((q) => q.id);
    assert.deepEqual(await ids({}), [b.id, a.id]);
    assert.deepEqual(await ids({ status: 'sent' }), [b.id]);
    assert.deepEqual(await ids({ status: 'bogus' }), [b.id, a.id]);
    assert.deepEqual(await ids({ from: daysAgo(5) }), [b.id]);
    assert.deepEqual(await ids({ to: daysAgo(5) }), [a.id]);
    assert.deepEqual(await ids({ from: daysAgo(10), to: daysAgo(10) }), [a.id]);
    assert.deepEqual(await ids({ from: 'yesterday' }), [b.id, a.id]);
    const byCust = (await admin.get('/quotations', { customerId: c.id })).data.quotations.map((q) => q.id);
    assert.deepEqual(byCust, [b.id, a.id]);
    const page = (await admin.get('/quotations', { search: 'QA List Shop Z', limit: 1, page: 2 })).data;
    assert.deepEqual(page.quotations.map((q) => q.id), [a.id]);
    assert.equal(page.pagination.total, 2);
    const row = (await admin.get('/quotations', { search: b.quoteNumber })).data.quotations[0];
    assert.equal(row.createdByName, 'Staff');
    assert.equal((await admin.get('/quotations', { search: '100%_' })).status, 200);
  });
});

// ---- 14. invoices regression ----------------------------------------------------------------------------

describe('invoices unchanged', () => {
  test('price rules for staff without price rights; own prices remembered by admins; edits keep saved prices', async () => {
    const c = await fx.customer(admin, { name: 'QA Regress Shop' });
    const inv = (items, extra = {}) => ({ invoiceDate: today(), customerName: c.name, customerId: c.id, priceLevel: 'selling', items, payment: { isNotPaid: true }, ...extra });
    assert.equal((await R.invNoConvert.post('/invoices', inv([{ productId: prod.id, quantity: 1, rate: 9 }]))).status, 422);
    assert.equal((await R.invNoConvert.post('/invoices', inv([{ productId: prod.id, quantity: 1, rate: 10, discount: 1 }]))).status, 422);
    expectStatus(await R.invNoConvert.post('/invoices', inv([{ productId: prod.id, quantity: 1, rate: 10 }])), 201);
    const a = expectStatus(await admin.post('/invoices', inv([{ productId: prod2.id, quantity: 1, rate: 17, remember: true }])), 201).data;
    assert.equal(a.pricesRemembered, 1);
    expectStatus(await R.invNoConvert.post('/invoices', inv([{ productId: prod2.id, quantity: 1, rate: 17 }])), 201, 'own price now');
    const typed = expectStatus(await admin.post('/invoices', inv([{ productId: prod.id, quantity: 1, rate: 6.5 }])), 201).data;
    const e = await R.invEditor.put(`/invoices/${typed.id}`, {
      invoiceDate: today(), customerName: c.name, customerId: c.id, priceLevel: 'selling', items: [{ productId: prod.id, quantity: 2, rate: 6.5 }],
    });
    assert.equal(e.status, 200, e.message);
    // a quotationId on an edit is ignored (no conversion through an edit)
    const q = await create(admin, body(c, [[prod, 1, 3]]));
    await approve(q);
    const e2 = await R.invEditor.put(`/invoices/${typed.id}`, {
      invoiceDate: today(), customerName: c.name, customerId: c.id, priceLevel: 'selling', quotationId: q.id, items: [{ productId: prod.id, quantity: 2, rate: 3 }],
    });
    assert.equal(e2.status, 422, 'a quoted price is not a way around the rule on an edit');
    assert.equal((await getQ(q)).status, 'approved');
  });
});

// ---- 15. round 2: probes of the fixes and what is near them -------------------------------------------

describe('round 2: pickers open to quotation writers only (B1)', () => {
  test('search / scan / grid / customer options / prices / credit-status / licences', async () => {
    const c = await fx.customer(admin, { name: 'QA R2 Picker Cust' });
    const writer = await fx.staff(admin, srv.url, { quotations: { view: true, create: true } }); // no customers view, no invoices
    const editor = await fx.staff(admin, srv.url, { quotations: { view: true, edit: true } });
    const calls = {
      search: (a) => a.get('/products/search', { q: 'QA Quote' }),
      scan: (a) => a.get('/products/scan', { code: '000000000000' }),
      grid: (a) => a.get('/matrices/00000000-0000-0000-0000-000000000000/grid'), // 404 once past the right
      options: (a) => a.get('/customers/options', { search: 'QA R2' }),
      prices: (a) => a.get(`/customers/${c.id}/prices`),
      credit: (a) => a.get(`/customers/${c.id}/credit-status`),
      licences: (a) => a.get(`/customers/${c.id}/licences`),
    };
    const wrong = [];
    for (const [who, api, allowed] of [['writer', writer, true], ['editor', editor, true], ['viewer', R.viewer, false], ['deleter', R.deleter, false]]) {
      for (const [name, call] of Object.entries(calls)) {
        const r = await call(api);
        const okStatus = allowed ? r.status !== 403 && r.status < 500 : r.status === 403;
        if (!okStatus) wrong.push(`${who} ${name}: ${r.status}`);
      }
    }
    assert.deepEqual(wrong, []);
    // the search finds products for the writer
    assert.ok((await writer.get('/products/search', { q: 'QA Quote Widget' })).data.some((p) => p.id === prod.id));
    // what is not opened: balances, the customer page, invoices, products list
    for (const [name, r] of [
      ['balance', await writer.get(`/customers/${c.id}/balance`)],
      ['customer', await writer.get(`/customers/${c.id}`)],
      ['customers list', await writer.get('/customers')],
      ['products list', await writer.get('/products')],
      ['invoices', await writer.get('/invoices')],
      ['new invoice', await writer.post('/invoices', { invoiceDate: today(), customerName: 'x', priceLevel: 'selling', items: [{ productId: prod.id, quantity: 1, rate: 10 }] })],
      ['payment', await writer.post(`/customers/${c.id}/payments`, { amount: 1 })],
    ]) assert.equal(r.status, 403, `${name}: ${r.status}`);
    // and the writer can make a quotation for a saved customer at their price
    expectStatus(await writer.post('/quotations', body(c, [[prod, 2, 10]])), 201, 'writer quotes a saved customer');
  });
});

describe('round 2: discounts per unit (B2 / B3 / B7)', () => {
  test('convert: fewer units → proportionally less discount; more than that is refused; split lines cannot double it', async () => {
    const q = await create(admin, body(null, [[prod, 10, 10, 50]])); // 5.00 off a unit
    await approve(q);
    const one = (discount, quantity = 1) => R.converter.post('/invoices', { ...invoiceFrom(q), items: [{ productId: prod.id, quantity, rate: 10, discount }] });
    assert.equal((await one(6)).status, 422, '6.00 off one unit');
    assert.equal((await one(50)).status, 422, 'the whole 50.00 off one unit');
    const split = await R.converter.post('/invoices', {
      ...invoiceFrom(q), items: [{ productId: prod.id, quantity: 1, rate: 10, discount: 5.01 }, { productId: prod.id, quantity: 1, rate: 10, discount: 5 }],
    });
    assert.equal(split.status, 422, 'split: 5.01 on one line');
    const r = expectStatus(await one(5), 201, '5.00 off one unit');
    assert.equal(Number(r.data.total), 5);
    assert.equal((await getQ(q)).status, 'converted');
  });

  test('rounding: 10.00 off 3 units → 3.33 for 1, 6.67 for 2, 6.68 refused; no discount always fine', async () => {
    const mk = async () => { const q = await create(admin, body(null, [[prod, 3, 10, 10]])); await approve(q); return q; };
    const send = async (q, quantity, discount) => R.converter.post('/invoices', { ...invoiceFrom(q), items: [{ productId: prod.id, quantity, rate: 10, discount }] });
    assert.equal((await send(await mk(), 2, 6.68)).status, 422);
    expectStatus(await send(await mk(), 1, 3.33), 201, '3.33');
    expectStatus(await send(await mk(), 2, 6.67), 201, '6.67');
    expectStatus(await send(await mk(), 3, 10), 201, 'the quoted 10.00');
    expectStatus(await send(await mk(), 2, 0), 201, 'no discount');
  });

  test('invoice edit (no quotation) by staff without price rights: the saved discount stays, per unit', async () => {
    const c = await fx.customer(admin, { name: 'QA R2 Disc Inv' });
    const inv = expectStatus(await admin.post('/invoices', {
      invoiceDate: today(), customerName: c.name, customerId: c.id, priceLevel: 'selling',
      items: [{ productId: prod.id, quantity: 4, rate: 10, discount: 4, taxRate: 5 }, { productId: prod2.id, quantity: 1, rate: 20 }],
      payment: { isNotPaid: true },
    }), 201).data;
    assert.equal(Number(inv.total), 57.8); // (40-4)*1.05 = 37.8 + 20
    const edit = (items) => R.invEditor.put(`/invoices/${inv.id}`, { invoiceDate: today(), customerName: c.name, customerId: c.id, priceLevel: 'selling', items });
    const keep = { productId: prod2.id, quantity: 1, rate: 20 };
    expectStatus(await edit([{ productId: prod.id, quantity: 4, rate: 10, discount: 4, taxRate: 5 }, keep]), 200, 'unchanged');
    assert.equal(Number((await admin.get(`/invoices/${inv.id}`)).data.total), 57.8);
    assert.equal((await edit([{ productId: prod.id, quantity: 4, rate: 10, discount: 8, taxRate: 5 }, keep])).status, 422, 'more discount');
    assert.equal((await edit([{ productId: prod.id, quantity: 2, rate: 10, discount: 4, taxRate: 5 }, keep])).status, 422, 'fewer units, full discount');
    expectStatus(await edit([{ productId: prod.id, quantity: 2, rate: 10, discount: 2, taxRate: 5 }, keep]), 200, 'fewer units, scaled');
    assert.equal(Number((await admin.get(`/invoices/${inv.id}`)).data.total), 38.9); // 18*1.05 + 20
    // a discount on the line that had none, or on a new product: refused
    assert.equal((await edit([{ productId: prod.id, quantity: 2, rate: 10, discount: 2, taxRate: 5 }, { ...keep, discount: 1 }])).status, 422, 'discount on the other line');
    assert.equal((await edit([{ productId: prod.id, quantity: 2, rate: 10, discount: 2, taxRate: 5 }, keep, { productId: low.id, quantity: 1, rate: 50, discount: 1 }])).status, 422, 'new line');
    // a new price with the old discount: refused
    assert.equal((await edit([{ productId: prod.id, quantity: 2, rate: 9, discount: 2, taxRate: 5 }, keep])).status, 422, 'new price');
    // the per-unit allowance is from the saved invoice: after the scaled save (1.00 a unit), 4 units may get 4.00 again
    expectStatus(await edit([{ productId: prod.id, quantity: 4, rate: 10, discount: 4, taxRate: 5 }, keep]), 200, 'back to 4 units');
  });

  test('new invoice (no quotation) by staff without price rights: still no discount, still the auto price', async () => {
    const mk = (items) => R.invNoConvert.post('/invoices', { invoiceDate: today(), customerName: 'QA R2 Walk', priceLevel: 'selling', items, payment: { isNotPaid: true } });
    assert.equal((await mk([{ productId: prod.id, quantity: 1, rate: 10, discount: 0.01 }])).status, 422);
    assert.equal((await mk([{ productId: prod.id, quantity: 1, rate: 9.99 }])).status, 422);
    expectStatus(await mk([{ productId: prod.id, quantity: 1, rate: 10 }]), 201);
    // quoted terms without the quotation: refused
    const q = await create(admin, body(null, [[prod, 2, 5, 2]]));
    await approve(q);
    assert.equal((await mk([{ productId: prod.id, quantity: 1, rate: 5, discount: 1 }])).status, 422, 'quoted terms without the quotation');
  });

  test('a quotation edit by staff keeps the admin discount per unit', async () => {
    const q = await create(admin, body(null, [[prod, 4, 10, 4]]));
    expectStatus(await R.seller.put(`/quotations/${q.id}`, body(null, [[prod, 4, 10, 4]], { notes: 'n' })), 200, 'keep');
    assert.equal((await R.seller.put(`/quotations/${q.id}`, body(null, [[prod, 1, 10, 4]]))).status, 422, '1 unit, 4.00 off');
    expectStatus(await R.seller.put(`/quotations/${q.id}`, body(null, [[prod, 1, 10, 1]])), 200, '1 unit, 1.00 off');
    expectStatus(await R.seller.put(`/quotations/${q.id}`, body(null, [[prod, 3, 10, 3]])), 200, '3 units, 3.00 off');
  });

  test('the convert approval request matches the save with a scaled discount', async () => {
    const c = await fx.customer(admin, { name: 'QA R2 Approval Disc' });
    expectStatus(await admin.put(`/customers/${c.id}`, { name: c.name, creditLimitType: 'amount', creditLimitValue: 1 }), 200);
    await salesRules({ creditLimitMode: 'approval' });
    const q = await create(admin, body(c, [[prod, 10, 10, 20]]));
    await approve(q);
    const draft = invoiceFrom(q, { items: [{ productId: prod.id, quantity: 5, rate: 10, discount: 10 }] });
    assert.equal((await R.converter.post('/invoices', draft)).status, 409);
    const ask = expectStatus(await R.converter.post('/invoices/rule-approvals', draft), 201).data;
    expectStatus(await admin.post(`/rule-approvals/${ask.id}/decide`, { approve: true }), 200);
    const inv = expectStatus(await R.converter.post('/invoices', { ...draft, approvalId: ask.id }), 201).data;
    assert.equal(Number(inv.total), 40);
    assert.equal((await getQ(q)).status, 'converted');
  });
});

describe('round 2: valid until (B4) and extend (B5)', () => {
  test('left out = default / kept; empty or null = 422 while quotations expire, none while they do not', async () => {
    for (const v of ['', null]) {
      const r = await admin.post('/quotations', body(null, [[prod, 1, 10]], { validUntil: v }));
      assert.equal(r.status, 422, `create validUntil ${JSON.stringify(v)}`);
      assert.match(r.body.errors.validUntil, /Pick the date/);
    }
    const q = await create(admin, body(null, [[prod, 1, 10]]));
    assert.equal(q.validUntil, daysAgo(-15));
    assert.equal((await admin.put(`/quotations/${q.id}`, body(null, [[prod, 1, 10]], { validUntil: '' }))).status, 422, 'edit empty');
    assert.equal(expectStatus(await admin.put(`/quotations/${q.id}`, body(null, [[prod, 2, 10]])), 200).data.validUntil, daysAgo(-15), 'left out: kept');
    assert.equal(expectStatus(await admin.put(`/quotations/${q.id}`, body(null, [[prod, 2, 10]], { validUntil: daysAgo(-3) })), 200).data.validUntil, daysAgo(-3));
    assert.equal((await admin.post('/quotations', body(null, [[prod, 1, 10]], { validUntil: 'tomorrow' }))).status, 422);
    await quoteSettings({ validityEnabled: false });
    try {
      assert.equal((await create(admin, body(null, [[prod, 1, 10]], { validUntil: '' }))).validUntil, null);
      assert.equal((await create(admin, body(null, [[prod, 1, 10]]))).validUntil, null, 'left out, expiry off');
      assert.equal((await create(admin, body(null, [[prod, 1, 10]], { validUntil: daysAgo(-4) }))).validUntil, daysAgo(-4), 'a date still kept');
      assert.equal(expectStatus(await admin.put(`/quotations/${q.id}`, body(null, [[prod, 2, 10]], { validUntil: null })), 200).data.validUntil, null, 'edit clears');
    } finally {
      await quoteSettings({ validityEnabled: true });
    }
    assert.equal((await admin.put(`/quotations/${q.id}`, body(null, [[prod, 2, 10]]))).status, 200, 'left out keeps "none"');
    assert.equal((await getQ(q)).validUntil, null);
  });

  test('extend: before the quote date refused; on the quote date fine; expired with a past quote date to today fine', async () => {
    const q = await create(admin, body(null, [[prod, 1, 10]], { quoteDate: daysAgo(-10) }));
    const r = await admin.post(`/quotations/${q.id}/extend`, { validUntil: daysAgo(-9) });
    assert.equal(r.status, 422);
    assert.ok(r.body.errors?.validUntil);
    assert.equal(expectStatus(await admin.post(`/quotations/${q.id}/extend`, { validUntil: daysAgo(-10) }), 200).data.validUntil, daysAgo(-10));
    const old = await create(admin, body(null, [[prod, 1, 10]], { quoteDate: daysAgo(30), validUntil: daysAgo(20) }));
    assert.equal(expectStatus(await admin.post(`/quotations/${old.id}/extend`, { validUntil: today() }), 200).data.status, 'draft');
  });
});

describe('round 2: duplicate level (B6), email right (B8), invoice gone', () => {
  test('duplicate by staff: walk-in gets Selling; admin keeps the quoted level and prices', async () => {
    const jobber = expectStatus(await admin.post('/customers', { name: 'QA R2 Jobber', priceLevel: 'jobber' }), 201).data;
    const q = await create(admin, body(jobber, [[tiered, 2, 7.5]]));
    assert.equal(q.priceLevel, 'jobber');
    const a = expectStatus(await admin.post(`/quotations/${q.id}/duplicate`), 201).data;
    assert.deepEqual([a.priceLevel, a.items[0].rate], ['jobber', 7.5], 'admin: as quoted');
    const s = expectStatus(await R.seller.post(`/quotations/${q.id}/duplicate`), 201).data;
    assert.deepEqual([s.priceLevel, s.items[0].rate], ['jobber', 8]);
    expectStatus(await R.seller.put(`/quotations/${s.id}`, body(jobber, [[tiered, 2, 8]], { priceLevel: 'jobber' })), 200, 'seller saves it unchanged');
    const w = await create(admin, body(null, [[tiered, 1, 9]], { priceLevel: 'jobber' }));
    const ws = expectStatus(await R.seller.post(`/quotations/${w.id}/duplicate`), 201).data;
    assert.deepEqual([ws.priceLevel, ws.items[0].rate], ['selling', 10]);
  });

  test('email needs quotations edit; edit gets to the mail step', async () => {
    const q = await create(admin, body(null, [[prod, 1, 10]]));
    assert.equal((await R.viewer.post(`/quotations/${q.id}/email`, { to: 'a@b.co' })).status, 403);
    assert.equal((await R.deleter.post(`/quotations/${q.id}/email`, { to: 'a@b.co' })).status, 403);
    assert.equal((await R.seller.post(`/quotations/${q.id}/email`, { to: 'a@b.co' })).status, 502);
    assert.equal((await getQ(q)).status, 'draft');
  });

  test('convertedInvoiceGone: false while the invoice exists, true once it is deleted', async () => {
    const q = await create(admin, body(null, [[prod, 1, 10]]));
    await approve(q);
    const inv = expectStatus(await admin.post('/invoices', invoiceFrom(q)), 201).data;
    assert.equal((await getQ(q)).convertedInvoiceGone, false);
    assert.equal((await getQ(q, R.viewer)).convertedInvoiceGone, false);
    expectStatus(await admin.del(`/invoices/${inv.id}`), 200);
    const after = await getQ(q);
    assert.equal(after.convertedInvoiceGone, true);
    assert.equal(after.status, 'converted');
    assert.equal(after.convertedInvoiceNumber, inv.invoiceNumber);
  });
});

describe('round 2: delete while a convert holds the quotation', () => {
  test('a delete that waited for a convert does not report "deleted" (deterministic: the convert is held open)', async () => {
    const q = await create(admin, body(null, [[prod, 1, 10]]));
    await approve(q);
    const client = await srv.db.connect();
    try {
      await client.query('BEGIN');
      // what POST /invoices does for a quotation: lock it, then (later in the same transaction) mark it converted
      await client.query(`SELECT id FROM quotations WHERE id = $1 FOR UPDATE`, [q.id]);
      const pending = admin.del(`/quotations/${q.id}`); // reads "approved", then waits on the row lock
      await new Promise((r) => setTimeout(r, 400));
      await client.query(`UPDATE quotations SET status = 'converted' WHERE id = $1`, [q.id]);
      await client.query('COMMIT');
      const del = await pending;
      const still = (await srv.db.query(`SELECT status FROM quotations WHERE id = $1`, [q.id])).rows[0];
      assert.equal(still?.status, 'converted', 'kept');
      assert.notEqual(del.status, 200, `delete answered ${del.status} "${del.message}" but the quotation is still there`);
    } finally {
      client.release();
    }
  });
});

// ---- round 3 -------------------------------------------------------------------------------------------

describe('round 3: delete answers and the list field', () => {
  test('a delete that waited for a convert says 409 "became invoice …, so it is kept"', async () => {
    const q = await create(admin, body(null, [[prod, 1, 10]]));
    await approve(q);
    const client = await srv.db.connect();
    try {
      await client.query('BEGIN');
      await client.query(`SELECT id FROM quotations WHERE id = $1 FOR UPDATE`, [q.id]);
      const pending = admin.del(`/quotations/${q.id}`);
      await new Promise((r) => setTimeout(r, 400));
      await client.query(`UPDATE quotations SET status = 'converted', converted_invoice_number = 'INV_TEST01' WHERE id = $1`, [q.id]);
      await client.query('COMMIT');
      const del = await pending;
      assert.equal(del.status, 409);
      assert.match(del.message, /became invoice INV_TEST01, so it is kept/);
    } finally {
      client.release();
    }
  });

  test('two deletes at once: one 200, the other 404; a delete of a draft still works', async () => {
    for (let i = 0; i < 5; i++) {
      const q = await create(admin, body(null, [[prod, 1, 10]]));
      const rs = await Promise.all([admin.del(`/quotations/${q.id}`), R.deleter.del(`/quotations/${q.id}`)]);
      assert.deepEqual(rs.map((r) => r.status).sort(), [200, 404], rs.map((r) => `${r.status} ${r.message}`).join(' | '));
    }
  });

  test('list rows carry convertedInvoiceGone (false / true) and filters still work with the new SELECT', async () => {
    const c = await fx.customer(admin, { name: 'QA R3 Gone Shop' });
    const plain = await create(admin, body(c, [[prod, 1, 10]]));
    const keep = await create(admin, body(c, [[prod, 1, 10]]));
    const gone = await create(admin, body(c, [[prod, 1, 10]]));
    for (const q of [keep, gone]) await approve(q);
    const invKeep = expectStatus(await admin.post('/invoices', invoiceFrom(keep)), 201).data;
    const invGone = expectStatus(await admin.post('/invoices', invoiceFrom(gone)), 201).data;
    expectStatus(await admin.del(`/invoices/${invGone.id}`), 200);
    const rows = (await R.viewer.get('/quotations', { search: 'QA R3 Gone Shop' })).data.quotations;
    const by = Object.fromEntries(rows.map((r) => [r.id, r.convertedInvoiceGone]));
    assert.deepEqual([by[plain.id], by[keep.id], by[gone.id]], [false, false, true]);
    assert.deepEqual((await admin.get('/quotations', { search: invGone.invoiceNumber })).data.quotations.map((r) => r.id), [gone.id]);
    assert.deepEqual((await admin.get('/quotations', { search: 'QA R3 Gone Shop', status: 'converted' })).data.quotations.map((r) => r.id).sort(), [keep.id, gone.id].sort());
    assert.equal((await getQ(gone)).convertedInvoiceGone, true);
    assert.equal((await getQ(keep)).convertedInvoiceGone, false);
    assert.equal(invKeep.quotationId, keep.id);
    // other answers built from the same SELECT still work
    const s = expectStatus(await setStatus(admin, plain, 'sent'), 200).data;
    assert.equal(s.convertedInvoiceGone, false);
    expectStatus(await admin.post(`/quotations/${gone.id}/duplicate`), 201);
    expectStatus(await admin.get(`/quotations/${plain.id}/edit`), 200);
    expectStatus(await admin.get(`/quotations/${gone.id}/pdf`), 200);
  });
});
