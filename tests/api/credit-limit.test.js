// Module 3: customer credit limit and the sales-rule engine (block / warn / admin approval, approval
// requests, overrides log and report). Own database billing_autotest_credit, port 3779.
import { test, before, after, describe } from 'node:test';
import assert from 'node:assert/strict';
import { startServer, Api, ADMIN, expectStatus, today } from '../lib/harness.js';
import * as fx from '../lib/fixtures.js';

let srv;
let admin;
let prod;
let staff; // makes invoices, no say over limits

before(async () => {
  srv = await startServer({ name: 'billing_autotest_credit', port: 3779 });
  admin = await new Api(srv.url).login(ADMIN.email, ADMIN.password);
  prod = await fx.product(admin, { name: 'Credit Test Product', price: 10, quantity: 1e6 });
  staff = await fx.staff(admin, srv.url, {
    invoices: { create: true }, invoices_unpaid: { view: true, edit: true }, customers: { view: true, edit: true }, invoice_history: { view: true },
    invoice_prices: { view: true }, // the tests type their own amounts
  });
});
after(async () => {
  await srv?.stop();
});

const rules = (mode, minutes = 60) => admin.put('/settings/sales-rules', { creditLimitMode: mode, approvalMinutes: minutes });
const draft = (c, amount, extra = {}) => ({
  invoiceDate: today(), customerName: c.name, customerId: c.id, priceLevel: 'selling',
  items: [{ productId: prod.id, quantity: 1, rate: amount }], payment: { isNotPaid: true }, ...extra,
});
async function limited(type, value, name) {
  const c = await fx.customer(admin, { name });
  expectStatus(await admin.put(`/customers/${c.id}`, { name: c.name, creditLimitType: type, creditLimitValue: value }), 200, 'set limit');
  return c;
}
const logRows = async (customerId) => (await srv.db.query(`SELECT * FROM rule_overrides_log WHERE customer_id = $1 ORDER BY created_at`, [customerId])).rows;

describe('customer credit limit', () => {
  test('admin sets it; values are checked; a role without "Customer credit limit" cannot change it', async () => {
    const c = await fx.customer(admin);
    const put = (body) => admin.put(`/customers/${c.id}`, { name: c.name, ...body });
    let r = await put({ creditLimitType: 'invoice_count', creditLimitValue: 2.5 });
    assert.equal(r.status, 422);
    assert.match(r.message, /whole number/);
    r = await put({ creditLimitType: 'amount', creditLimitValue: 0 });
    assert.equal(r.status, 422);
    r = await put({ creditLimitType: 'bogus', creditLimitValue: 5 });
    assert.equal(r.status, 422);
    r = expectStatus(await put({ creditLimitType: 'amount', creditLimitValue: 5000 }), 200, 'amount');
    assert.equal(r.data.creditLimitType, 'amount');
    assert.equal(r.data.creditLimitValue, 5000);
    // saving without the fields keeps the limit
    r = expectStatus(await put({ phone: '555' }), 200, 'keep');
    assert.equal(r.data.creditLimitValue, 5000);
    // staff with customer edit but not credit-limit edit: ignored
    r = expectStatus(await staff.put(`/customers/${c.id}`, { name: c.name, creditLimitType: 'none' }), 200, 'staff edit');
    assert.equal(r.data.creditLimitType, 'amount', 'unchanged');
    // a role with it can
    const lim = await fx.staff(admin, srv.url, { customers: { view: true, edit: true }, customer_credit_limit: { edit: true } });
    r = expectStatus(await lim.put(`/customers/${c.id}`, { name: c.name, creditLimitType: 'invoice_count', creditLimitValue: 4 }), 200, 'lim edit');
    assert.equal(r.data.creditLimitType, 'invoice_count');
    // and on create
    r = expectStatus(await admin.post('/customers', { name: `New Limited ${Date.now()}`, creditLimitType: 'amount', creditLimitValue: 750.5 }), 201, 'create');
    assert.equal(r.data.creditLimitValue, 750.5);
  });

  test('credit-status: limit, outstanding, open invoices (pending cheque still open), percent used', async () => {
    const c = await limited('amount', 1000);
    await fx.invoice(admin, { customer: c, product: prod, amount: 300 });
    await fx.invoice(admin, { customer: c, product: prod, amount: 200, payment: { check: 200, checkNumber: 'CS-1' } });
    const st = expectStatus(await admin.get(`/customers/${c.id}/credit-status`), 200, 'status').data;
    assert.equal(st.type, 'amount');
    assert.equal(st.limit, 1000);
    assert.equal(st.outstanding, 500, 'the pending cheque is not counted as paid');
    assert.equal(st.openCount, 2);
    assert.equal(st.pendingOpenCount, 1);
    assert.equal(st.usedPercent, 50);
    expectStatus(await new Api(srv.url).get(`/customers/${c.id}/credit-status`), 401, 'signed out');
  });
});

describe('customer list: Credit used % and the near-limit filter', () => {
  test('percent used per customer as on its credit status; the filter keeps 90% and over, most used first', async () => {
    const tag = `NearList ${Date.now()}`;
    const half = await limited('amount', 1000, `${tag} Half`);
    await fx.invoice(admin, { customer: half, product: prod, amount: 500 });
    const near = await limited('amount', 1000, `${tag} Near`);
    await fx.invoice(admin, { customer: near, product: prod, amount: 900 });
    const over = await limited('amount', 1000, `${tag} Over`);
    await fx.invoice(admin, { customer: over, product: prod, amount: 800 });
    // the limit lowered under what is already owed: 160%
    expectStatus(await admin.put(`/customers/${over.id}`, { name: over.name, creditLimitType: 'amount', creditLimitValue: 500 }), 200);
    const count = await limited('invoice_count', 2, `${tag} Count`);
    await fx.invoice(admin, { customer: count, product: prod, amount: 10 });
    await fx.invoice(admin, { customer: count, product: prod, amount: 10 });
    const credit = await limited('amount', 1000, `${tag} Credit`); // only a credit balance: 0%, not below
    await srv.db.query(`UPDATE customers SET credit_balance = 50 WHERE id = $1`, [credit.id]);
    const none = await fx.customer(admin, { name: `${tag} None` });
    await fx.invoice(admin, { customer: none, product: prod, amount: 5000 });

    const all = expectStatus(await admin.get('/customers', { search: tag, limit: 50 }), 200).data.customers;
    const pct = Object.fromEntries(all.map((c) => [c.name.slice(tag.length + 1), c.creditUsedPercent]));
    assert.deepEqual(pct, { Half: 50, Near: 90, Over: 160, Count: 100, Credit: 0, None: null });
    for (const c of [half, near, over, count, credit]) {
      const st = expectStatus(await admin.get(`/customers/${c.id}/credit-status`), 200).data;
      assert.equal(pct[c.name.slice(tag.length + 1)], st.usedPercent, `${c.name}: list and credit status agree`);
    }

    const r = expectStatus(await admin.get('/customers', { search: tag, credit: 'near', limit: 50 }), 200).data;
    assert.deepEqual(r.customers.map((c) => c.name.slice(tag.length + 1)), ['Over', 'Count', 'Near']);
    assert.equal(r.pagination.total, 3);
    // paying it down takes a customer off the list
    const [inv] = (await admin.get('/invoices', { search: near.name })).data.invoices;
    expectStatus(await admin.post(`/customers/${near.id}/payments`, { amount: 100, paymentMethod: 'cash', invoiceId: inv.id }), 200, 'pay 100');
    const after = expectStatus(await admin.get('/customers', { search: tag, credit: 'near' }), 200).data.customers;
    assert.deepEqual(after.map((c) => c.name.slice(tag.length + 1)), ['Over', 'Count']);
  });
});

describe('the check on invoices (default: admin approval)', () => {
  test('count limit 3: the 4th open invoice is refused; staff may ask an admin, an admin may approve with a reason', async () => {
    await rules('approval');
    const c = await limited('invoice_count', 3);
    for (let i = 0; i < 3; i++) await fx.invoice(admin, { customer: c, product: prod, amount: 50 });
    let r = await staff.post('/invoices', draft(c, 50));
    assert.equal(r.status, 409);
    assert.equal(r.body.problems[0].rule, 'credit_limit');
    assert.match(r.body.problems[0].message, /already has 3 open invoices; the limit is 3/);
    assert.equal(r.body.canRequestApproval, true);
    assert.equal(r.body.canOverride, false, 'staff cannot override');
    r = await admin.post('/invoices', draft(c, 50));
    assert.equal(r.status, 409);
    assert.equal(r.body.canOverride, true);
    r = await admin.post('/invoices', draft(c, 50, { override: { rules: ['credit_limit'], reason: '' } }));
    assert.equal(r.status, 409);
    assert.match(r.body.message, /reason/);
    // staff cannot override, even when sending one
    r = await staff.post('/invoices', draft(c, 50, { override: { rules: ['credit_limit'], reason: 'please' } }));
    assert.equal(r.status, 409);
    const inv = expectStatus(await admin.post('/invoices', draft(c, 50, { override: { rules: ['credit_limit'], reason: 'Long-time customer' } })), 201, 'override').data;
    const [log] = await logRows(c.id);
    assert.equal(log.invoice_number, inv.invoiceNumber);
    assert.equal(log.mode, 'approval');
    assert.equal(log.reason, 'Long-time customer');
    assert.deepEqual(log.rules, ['credit_limit']);
    // nothing was written by the refused attempts: still 4 invoices
    assert.equal((await srv.db.query(`SELECT count(*)::int AS n FROM invoices WHERE customer_id = $1`, [c.id])).rows[0].n, 4);
  });

  test('amount limit $10,000 with $9,000 owed: $1,500 refused, $900 passes', async () => {
    const c = await limited('amount', 10000);
    await fx.invoice(admin, { customer: c, product: prod, amount: 9000 });
    const r = await staff.post('/invoices', draft(c, 1500));
    assert.equal(r.status, 409);
    assert.match(r.body.problems[0].message, /Limit \$10,000\.00 · Outstanding \$9,000\.00 · This invoice \$1,500\.00 · Over by \$500\.00/);
    assert.equal(r.body.problems[0].details.overBy, 500);
    expectStatus(await staff.post('/invoices', draft(c, 900)), 201, '900 fits');
    // exactly at the limit passes; one cent over does not
    expectStatus(await staff.post('/invoices', draft(c, 100)), 201, 'exactly 10,000');
    assert.equal((await staff.post('/invoices', draft(c, 0.01))).status, 409);
  });

  test('paid now in cleared money: passes; a pending cheque does not count; clearing frees the limit', async () => {
    const c = await limited('amount', 1000);
    const first = await fx.invoice(admin, { customer: c, product: prod, amount: 1000 });
    expectStatus(await staff.post('/invoices', draft(c, 400, { payment: { cash: 400 } })), 201, 'paid in cash: adds nothing');
    assert.equal((await staff.post('/invoices', draft(c, 400, { payment: { check: 400, checkNumber: 'PEND-1' } }))).status, 409, 'cheque is pending');
    // a cleared payment on the old invoice frees the room right away
    expectStatus(await admin.patch(`/invoices/${first.id}/status`, { status: 'paid', amount: 1000, paymentMethod: 'cash' }), 200, 'pay');
    expectStatus(await staff.post('/invoices', draft(c, 400)), 201, 'room again');
  });

  test('walk-in invoices and customers without a limit are never checked', async () => {
    const r = await staff.post('/invoices', { ...draft({ name: 'Credit Walk-in', id: null }, 99999) });
    expectStatus(r, 201, 'walk-in');
    const c = await fx.customer(admin);
    expectStatus(await staff.post('/invoices', draft(c, 99999)), 201, 'no limit');
  });

  test('mode warn: anyone saves after confirming; logged as a warning', async () => {
    await rules('warn');
    try {
      const c = await limited('amount', 100);
      let r = await staff.post('/invoices', draft(c, 150));
      assert.equal(r.status, 409);
      assert.equal(r.body.needsAcknowledge, true);
      r = expectStatus(await staff.post('/invoices', draft(c, 150, { acknowledge: ['credit_limit'] })), 201, 'acknowledged');
      const [log] = await logRows(c.id);
      assert.equal(log.mode, 'warn');
      assert.equal(log.approved_by, null);
    } finally {
      await rules('approval');
    }
  });

  test('mode block: nobody can save it, not even an admin with a reason', async () => {
    await rules('block');
    try {
      const c = await limited('amount', 100);
      let r = await admin.post('/invoices', draft(c, 150, { override: { rules: ['credit_limit'], reason: 'boss' }, acknowledge: ['credit_limit'] }));
      assert.equal(r.status, 409);
      assert.equal(r.body.blocked, true);
      assert.match(r.body.message, /can't be saved/);
      r = await staff.post('/invoices/rule-approvals', draft(c, 150));
      assert.equal(r.status, 422, 'nothing to ask an admin for');
    } finally {
      await rules('approval');
    }
  });

  test('editing an invoice: checked only when it owes more than before', async () => {
    const c = await limited('amount', 1000);
    const inv = await fx.invoice(admin, { customer: c, product: prod, amount: 800 });
    const body = (amount) => draft(c, amount);
    expectStatus(await staff.put(`/invoices/${inv.id}`, body(950)), 200, 'still under');
    const r = await staff.put(`/invoices/${inv.id}`, body(1200));
    assert.equal(r.status, 409);
    assert.match(r.body.problems[0].message, /Outstanding \$0\.00 · This invoice \$1,200\.00/, 'its own old amount is not counted twice');
    expectStatus(await staff.put(`/invoices/${inv.id}`, body(500)), 200, 'lower is always fine');
  });
});

describe('admin approval requests', () => {
  test('staff ask → admin approves → staff save that exact invoice once; changed invoice or reuse refused', async () => {
    await rules('approval', 60);
    const c = await limited('amount', 100);
    // nothing to approve when it fits
    assert.equal((await staff.post('/invoices/rule-approvals', draft(c, 50))).status, 422);
    const req = expectStatus(await staff.post('/invoices/rule-approvals', { ...draft(c, 250), note: 'Customer pays Friday' }), 201, 'ask').data;
    assert.equal(req.status, 'requested');
    // staff can see their own request, not the admin list
    assert.equal(expectStatus(await staff.get(`/rule-approvals/${req.id}`), 200, 'poll').data.status, 'requested');
    assert.equal((await staff.get('/rule-approvals')).status, 403);
    // admin sees it with the server's own problems
    const list = expectStatus(await admin.get('/rule-approvals'), 200, 'list').data;
    const mine = list.find((a) => a.id === req.id);
    assert.equal(mine.customerName, c.name);
    assert.equal(mine.draftTotal, 250);
    assert.equal(mine.note, 'Customer pays Friday');
    assert.match(mine.problems[0].message, /Over by \$150\.00/);
    // not approved yet: saving with it is refused
    let r = await staff.post('/invoices', draft(c, 250, { approvalId: req.id }));
    assert.equal(r.status, 409);
    assert.match(r.body.message, /not approved yet/);
    expectStatus(await staff.post(`/rule-approvals/${req.id}/decide`, { approve: true }), 403, 'staff cannot decide');
    const d = expectStatus(await admin.post(`/rule-approvals/${req.id}/decide`, { approve: true, note: 'OK this once' }), 200, 'approve');
    assert.equal(d.data.status, 'approved');
    assert.match(d.message, /60 minutes/);
    // a different invoice (other price) cannot use it
    r = await staff.post('/invoices', draft(c, 260, { approvalId: req.id }));
    assert.equal(r.status, 409);
    assert.match(r.body.message, /different invoice/);
    const inv = expectStatus(await staff.post('/invoices', draft(c, 250, { approvalId: req.id })), 201, 'save with approval').data;
    const after = expectStatus(await staff.get(`/rule-approvals/${req.id}`), 200, 'after').data;
    assert.equal(after.status, 'used');
    assert.equal(after.usedInvoiceId, inv.id);
    const [log] = await logRows(c.id);
    assert.equal(log.approval_id, req.id);
    assert.match(log.reason, /Customer pays Friday \/ OK this once/);
    r = await staff.post('/invoices', draft(c, 250, { approvalId: req.id }));
    assert.equal(r.status, 409);
    assert.match(r.body.message, /already used/);
    // a decided request cannot be decided again
    assert.equal((await admin.post(`/rule-approvals/${req.id}/decide`, { approve: false })).status, 409);
  });

  test('declined and expired approvals cannot be used; another user cannot see a request', async () => {
    const c = await limited('amount', 100);
    const a1 = expectStatus(await staff.post('/invoices/rule-approvals', draft(c, 300)), 201, 'ask 1').data;
    expectStatus(await admin.post(`/rule-approvals/${a1.id}/decide`, { approve: false, note: 'No' }), 200, 'decline');
    let r = await staff.post('/invoices', draft(c, 300, { approvalId: a1.id }));
    assert.match(r.body.message, /declined/);
    const a2 = expectStatus(await staff.post('/invoices/rule-approvals', draft(c, 300)), 201, 'ask 2').data;
    expectStatus(await admin.post(`/rule-approvals/${a2.id}/decide`, { approve: true }), 200, 'approve');
    await srv.db.query(`UPDATE rule_approvals SET valid_until = now() - interval '1 minute' WHERE id = $1`, [a2.id]);
    assert.equal(expectStatus(await staff.get(`/rule-approvals/${a2.id}`), 200, 'poll').data.status, 'expired');
    r = await staff.post('/invoices', draft(c, 300, { approvalId: a2.id }));
    assert.match(r.body.message, /expired/);
    const other = await fx.staff(admin, srv.url, { invoices: { create: true } });
    assert.equal((await other.get(`/rule-approvals/${a2.id}`)).status, 404);
  });
});

describe('round 1 fixes', () => {
  test('an approval holds only for the payment the admin saw (paying less afterwards is refused)', async () => {
    const c = await limited('amount', 100);
    await fx.invoice(admin, { customer: c, product: prod, amount: 100 });
    const body = draft(c, 5000, { payment: { cash: 4999 } });
    const req = expectStatus(await staff.post('/invoices/rule-approvals', body), 201, 'ask').data;
    expectStatus(await admin.post(`/rule-approvals/${req.id}/decide`, { approve: true }), 200, 'approve');
    let r = await staff.post('/invoices', draft(c, 5000, { approvalId: req.id })); // Not Paid now
    assert.equal(r.status, 409);
    assert.match(r.body.message, /payment changed/);
    r = expectStatus(await staff.post('/invoices', { ...body, approvalId: req.id }), 201, 'the approved payment');
  });

  test('only the person who asked can use the approval', async () => {
    const c = await limited('amount', 10);
    const req = expectStatus(await staff.post('/invoices/rule-approvals', draft(c, 50)), 201, 'ask').data;
    expectStatus(await admin.post(`/rule-approvals/${req.id}/decide`, { approve: true }), 200, 'approve');
    const other = await fx.staff(admin, srv.url, { invoices: { create: true }, invoice_prices: { view: true } });
    const r = await other.post('/invoices', draft(c, 50, { approvalId: req.id }));
    assert.equal(r.status, 409);
    assert.match(r.body.message, /someone else/);
    expectStatus(await staff.post('/invoices', draft(c, 50, { approvalId: req.id })), 201, 'the asker');
  });

  test('$0 invoices owe nothing, so they do not use up open-invoice room', async () => {
    const c = await limited('invoice_count', 1);
    for (let i = 0; i < 3; i++) expectStatus(await staff.post('/invoices', draft(c, 0)), 201, '$0');
    assert.equal(expectStatus(await admin.get(`/customers/${c.id}/credit-status`), 200, 'st').data.openCount, 0);
    expectStatus(await staff.post('/invoices', draft(c, 20)), 201, 'first real one fits');
  });

  test('an amount limit under one cent is refused, not saved as 0', async () => {
    const c = await fx.customer(admin);
    const r = await admin.put(`/customers/${c.id}`, { name: c.name, creditLimitType: 'amount', creditLimitValue: 0.004 });
    assert.equal(r.status, 422);
    assert.match(r.message, /at least 0\.01/);
    expectStatus(await admin.put(`/customers/${c.id}`, { name: c.name, creditLimitType: 'amount', creditLimitValue: 0.01 }), 200, 'one cent');
  });

  test('a role that edits invoices (but cannot create them or see customers) sees credit-status', async () => {
    const c = await limited('amount', 500);
    const editor = await fx.staff(admin, srv.url, { invoices_unpaid: { view: true, edit: true } });
    assert.equal(expectStatus(await editor.get(`/customers/${c.id}/credit-status`), 200, 'editor').data.limit, 500);
  });

  test('the admin list says which invoice an edit request is for', async () => {
    const c = await limited('amount', 100);
    const inv = await fx.invoice(admin, { customer: c, product: prod, amount: 80 });
    const req = expectStatus(await staff.post('/invoices/rule-approvals', { ...draft(c, 300), invoiceId: inv.id }), 201, 'ask edit').data;
    const row = expectStatus(await admin.get('/rule-approvals'), 200, 'list').data.find((a) => a.id === req.id);
    assert.equal(row.editInvoiceNumber, inv.invoiceNumber);
  });
});

describe('settings and report', () => {
  test('Sales Rules: defaults, checks, only settings editors save', async () => {
    await admin.put('/settings/sales-rules', { creditLimitMode: 'approval', approvalMinutes: 60 });
    assert.deepEqual((await staff.get('/settings/sales-rules')).data, { creditLimitMode: 'approval', licenceMode: 'approval', expiryWarningDays: 30, approvalMinutes: 60 });
    assert.equal((await admin.put('/settings/sales-rules', { creditLimitMode: 'maybe' })).status, 422);
    assert.equal((await admin.put('/settings/sales-rules', { creditLimitMode: 'warn', approvalMinutes: 2 })).status, 422);
    assert.equal((await staff.put('/settings/sales-rules', { creditLimitMode: 'warn' })).status, 403);
    expectStatus(await admin.put('/settings/sales-rules', { creditLimitMode: 'approval', approvalMinutes: 60 }), 200, 'reset');
  });

  test('Overrides report lists each invoice let through, with who and why', async () => {
    const r = expectStatus(await admin.get('/reports/view', { type: 'overrides' }), 200, 'report').data;
    assert.ok(r.rows.length >= 3, `${r.rows.length} rows`);
    const row = r.rows.find((x) => x.reason === 'Long-time customer');
    assert.ok(row, 'the admin override is there');
    assert.equal(row.mode, 'Admin approved');
    assert.equal(row.rule, 'Credit limit');
    assert.ok(r.rows.some((x) => x.mode === 'Warning accepted'));
    assert.equal((await staff.get('/reports/view', { type: 'overrides' })).status, 403);
  });
});
