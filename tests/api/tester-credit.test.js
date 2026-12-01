// Independent QA: Module 3 (customer credit limit) and the sales-rule engine (block / warn / approval,
// approval requests, overrides log and report). Own database billing_autotest_qa_credit, port 3776.
import { test, before, after, describe } from 'node:test';
import assert from 'node:assert/strict';
import { startServer, Api, ADMIN, expectStatus, today } from '../lib/harness.js';
import * as fx from '../lib/fixtures.js';

let srv;
let admin;
let adminId;
let prod; // $10 list, lots of stock
let staff; // makes and edits unpaid invoices, types prices
let staff2; // a second staff member with the same rights

const STAFF_PERMS = {
  invoices: { create: true, view: true, edit: true }, invoices_unpaid: { view: true, edit: true }, invoices_partial: { view: true, edit: true },
  customers: { view: true, edit: true, create: true }, invoice_history: { view: true }, invoice_prices: { view: true },
};

before(async () => {
  srv = await startServer({ name: 'billing_autotest_qa_credit', port: 3776 });
  admin = await new Api(srv.url).login(ADMIN.email, ADMIN.password);
  adminId = (await srv.db.query(`SELECT id FROM users WHERE email = $1`, [ADMIN.email])).rows[0].id;
  prod = await fx.product(admin, { name: 'QA Credit Product', price: 10, quantity: 1e6 });
  staff = await fx.staff(admin, srv.url, STAFF_PERMS);
  staff2 = await fx.staff(admin, srv.url, STAFF_PERMS);
});
after(async () => {
  await srv?.stop();
});

const rules = async (mode, minutes = 60) => expectStatus(await admin.put('/settings/sales-rules', { creditLimitMode: mode, approvalMinutes: minutes }), 200, 'rules');
const clearance = async (methods) => expectStatus(await admin.put('/settings/payments', { clearanceMethods: methods }), 200, 'clearance');
const draft = (c, amount, extra = {}) => ({
  invoiceDate: today(), customerName: c.name, customerId: c.id, priceLevel: 'selling',
  items: [{ productId: prod.id, quantity: 1, rate: amount }], payment: { isNotPaid: true }, ...extra,
});
async function limited(type, value, name) {
  const c = await fx.customer(admin, name ? { name } : {});
  expectStatus(await admin.put(`/customers/${c.id}`, { name: c.name, creditLimitType: type, creditLimitValue: value }), 200, 'set limit');
  return c;
}
const status = async (c) => expectStatus(await admin.get(`/customers/${c.id}/credit-status`), 200, 'credit-status').data;
const logRows = async (customerId) => (await srv.db.query(`SELECT * FROM rule_overrides_log WHERE customer_id = $1 ORDER BY created_at`, [customerId])).rows;
const count = async (sql, params = []) => (await srv.db.query(sql, params)).rows[0].n;
const userId = async (api) => (await srv.db.query(`SELECT id FROM users WHERE username = $1`, [api.username])).rows[0].id;
const ask = async (api, body) => expectStatus(await api.post('/invoices/rule-approvals', body), 201, 'ask approval').data;
const decide = async (id, approve = true, note = '') => expectStatus(await admin.post(`/rule-approvals/${id}/decide`, { approve, note }), 200, 'decide');

describe('money: what counts against an amount limit', () => {
  before(() => rules('approval'));

  test('discount and tax: exactly at the limit passes, one cent over does not', async () => {
    const c = await limited('amount', 990);
    // 1000 - 100 discount = 900, +10% tax = 990
    const body = draft(c, 1000, { items: [{ productId: prod.id, quantity: 1, rate: 1000, discount: 100, taxRate: 10 }] });
    const inv = expectStatus(await staff.post('/invoices', body), 201, 'exactly 990').data;
    assert.equal(Number(inv.total), 990);
    const r = await staff.post('/invoices', draft(c, 0.01));
    assert.equal(r.status, 409);
    assert.equal(r.body.problems[0].details.overBy, 0.01);
  });

  test('outstanding already over the limit: any new owing is refused, a fully paid one passes', async () => {
    const c = await limited('amount', 100);
    expectStatus(await admin.post('/invoices', draft(c, 500, { override: { rules: ['credit_limit'], reason: 'setup' } })), 201, 'override');
    const r = await staff.post('/invoices', draft(c, 1));
    assert.equal(r.status, 409);
    assert.match(r.body.problems[0].message, /Outstanding \$500\.00 · This invoice \$1\.00 · Over by \$401\.00/);
    expectStatus(await staff.post('/invoices', draft(c, 50, { payment: { cash: 50 } })), 201, 'paid in full in cash');
  });

  test('credit balance lowers outstanding (credit-status and the check agree)', async () => {
    const c = await limited('amount', 1000);
    expectStatus(await admin.post(`/customers/${c.id}/payments`, { amount: 300, paymentMethod: 'cash' }), 200, 'on account');
    let st = await status(c);
    assert.equal(st.creditBalance, 300);
    assert.equal(st.outstanding, -300);
    assert.equal(st.usedPercent, 0);
    // -300 + 1300 = 1000: exactly at the limit
    expectStatus(await staff.post('/invoices', draft(c, 1300)), 201, 'credit makes room');
    st = await status(c);
    assert.equal(st.outstanding, 1000);
    assert.equal((await staff.post('/invoices', draft(c, 0.01))).status, 409);
  });

  test('a credit return lowers outstanding; an old unapplied credit return too', async () => {
    const c = await limited('amount', 1000);
    const inv = await fx.invoice(admin, { customer: c, product: prod, amount: 1000, quantity: 10 }); // 10 x $100
    assert.equal((await staff.post('/invoices', draft(c, 100))).status, 409, 'full');
    expectStatus(await admin.post('/returns', { invoiceId: inv.id, settlement: 'credit', items: [{ productId: prod.id, quantity: 1 }] }), 201, 'return');
    assert.equal((await status(c)).outstanding, 900);
    expectStatus(await staff.post('/invoices', draft(c, 100)), 201, 'room after the return');
    // an older credit return (saved before returns were applied) also counts
    await srv.db.query(
      `INSERT INTO returns (return_number, customer_id, customer_name, settlement, items, total, applied) VALUES ($1, $2, $3, 'credit', '[]', 50, false)`,
      [`QA-OLD-${Date.now()}`, c.id, c.name],
    );
    assert.equal((await status(c)).outstanding, 950);
    expectStatus(await staff.post('/invoices', draft(c, 50)), 201, 'old credit return makes room');
  });

  test('a bounced cheque and its bounce charge raise outstanding', async () => {
    const c = await limited('amount', 1000);
    const inv = await fx.invoice(admin, { customer: c, product: prod, amount: 500, payment: { check: 500, checkNumber: 'QA-B1' } });
    const pay = (await fx.getInvoice(admin, inv.id)).payments.find((p) => p.method === 'check');
    expectStatus(await admin.post(`/payments/${pay.id}/clear`, { clearedAt: today() }), 200, 'clear');
    assert.equal((await status(c)).outstanding, 0);
    expectStatus(await admin.post(`/payments/${pay.id}/bounce`, { bouncedAt: today(), reason: 'NSF', bounceCharge: 25 }), 200, 'bounce');
    assert.equal((await status(c)).outstanding, 525);
    assert.equal((await staff.post('/invoices', draft(c, 476))).status, 409, '525 + 476 > 1000');
    expectStatus(await staff.post('/invoices', draft(c, 475)), 201, '525 + 475 = 1000');
  });

  test('part-paid invoices count only what they still owe', async () => {
    const c = await limited('amount', 1000);
    await fx.invoice(admin, { customer: c, product: prod, amount: 1000, payment: { cash: 400 } });
    const st = await status(c);
    assert.equal(st.outstanding, 600);
    assert.equal(st.openCount, 1);
    expectStatus(await staff.post('/invoices', draft(c, 400)), 201, '600 + 400');
  });

  test('overpayment at creation: adds nothing, the extra pays old bills', async () => {
    const c = await limited('amount', 1000);
    await fx.invoice(admin, { customer: c, product: prod, amount: 900 });
    expectStatus(await staff.post('/invoices', draft(c, 500, { payment: { cash: 1500 } })), 201, 'overpaid');
    const st = await status(c);
    assert.equal(st.outstanding, -100);
    assert.equal(st.openCount, 0);
  });

  test('"Paid in Full" with no amount passes; it does not when Other waits for clearing', async () => {
    const c = await limited('amount', 100);
    expectStatus(await staff.post('/invoices', draft(c, 500, { payment: {}, status: 'paid' })), 201, 'marked paid');
    assert.equal((await status(c)).outstanding, 0);
    await clearance(['check', 'bank_transfer', 'ach', 'other']);
    try {
      assert.equal((await staff.post('/invoices', draft(c, 500, { payment: {}, status: 'paid' }))).status, 409, 'Other is pending now');
    } finally {
      await clearance(['check', 'bank_transfer', 'ach']);
    }
  });

  test('cash + pending cheque: only the cash counts as paid', async () => {
    const c = await limited('amount', 1000);
    let r = await staff.post('/invoices', draft(c, 1500, { payment: { cash: 400, check: 1100, checkNumber: 'QA-M1' } }));
    assert.equal(r.status, 409);
    assert.equal(r.body.problems[0].details.thisInvoice, 1100);
    assert.equal(r.body.problems[0].details.overBy, 100);
    r = expectStatus(await staff.post('/invoices', draft(c, 1500, { payment: { cash: 600, check: 900, checkNumber: 'QA-M2' } })), 201, '900 owing');
    assert.equal((await status(c)).outstanding, 900, 'the cheque is still owed until it clears');
  });

  test('Zelle / card clear at once; Zelle set to wait for clearing counts as owing', async () => {
    const c = await limited('amount', 1000);
    expectStatus(await staff.post('/invoices', draft(c, 1500, { payment: { zelle: 1500, zelleReference: 'Z1' } })), 201, 'zelle');
    expectStatus(await staff.post('/invoices', draft(c, 1500, { payment: { card: 1500 } })), 201, 'card');
    await clearance(['check', 'bank_transfer', 'ach', 'zelle']);
    try {
      assert.equal((await staff.post('/invoices', draft(c, 1500, { payment: { zelle: 1500, zelleReference: 'Z2' } }))).status, 409, 'zelle waits');
      expectStatus(await staff.post('/invoices', draft(c, 1500, { payment: { card: 1500 } })), 201, 'card still clears');
    } finally {
      await clearance(['check', 'bank_transfer', 'ach']);
    }
    // a wire / ACH taken now waits by default
    assert.equal((await staff.post('/invoices', draft(c, 1500, { payment: { wire: 1500, wireReference: 'W1' } }))).status, 409, 'wire waits');
    assert.equal((await staff.post('/invoices', draft(c, 1500, { payment: { ach: 1500, achReference: 'A1' } }))).status, 409, 'ach waits');
  });
});

describe('count limit', () => {
  test('pending-cheque invoices count as open; fully paid new invoices pass; part-paid ones do not', async () => {
    const c = await limited('invoice_count', 2);
    await fx.invoice(admin, { customer: c, product: prod, amount: 100, payment: { check: 100, checkNumber: 'QA-C1' } });
    await fx.invoice(admin, { customer: c, product: prod, amount: 100 });
    const st = await status(c);
    assert.equal(st.openCount, 2);
    assert.equal(st.pendingOpenCount, 1);
    assert.equal(st.usedPercent, 100);
    let r = await staff.post('/invoices', draft(c, 10));
    assert.equal(r.status, 409);
    assert.equal(r.body.problems[0].details.pendingOpenCount, 1);
    const paid = expectStatus(await staff.post('/invoices', draft(c, 10, { payment: { cash: 10 } })), 201, 'cash in full').data;
    assert.equal(paid.status, 'paid');
    expectStatus(await staff.post('/invoices', draft(c, 10, { payment: { card: 10 } })), 201, 'card in full');
    r = await staff.post('/invoices', draft(c, 10, { payment: { cash: 5 } }));
    assert.equal(r.status, 409, 'part paid: stays open');
    r = await staff.post('/invoices', draft(c, 10, { payment: { check: 10, checkNumber: 'QA-C2' } }));
    assert.equal(r.status, 409, 'paid by a pending cheque: stays open');
  });

  test('the credit balance paying the whole new invoice passes; paying part of it does not', async () => {
    const c = await limited('invoice_count', 1);
    await fx.invoice(admin, { customer: c, product: prod, amount: 100 });
    // credit next to an open bill only happens in edge cases; set it directly to test the rule
    await srv.db.query(`UPDATE customers SET credit_balance = 50 WHERE id = $1`, [c.id]);
    assert.equal((await staff.post('/invoices', draft(c, 60))).status, 409, 'credit pays only part');
    const inv = expectStatus(await staff.post('/invoices', draft(c, 50)), 201, 'credit pays it all').data;
    assert.equal(inv.status, 'paid');
  });

  test('a $0 invoice owes nothing and does not use up an "unpaid invoices" slot', async () => {
    const c = await limited('invoice_count', 1);
    const zero = expectStatus(await staff.post('/invoices', draft(c, 0)), 201, '$0 invoice').data;
    const st = await status(c);
    assert.equal(st.openCount, 0, `a $0 invoice (status "${zero.status}") counts as an open / unpaid invoice`);
    expectStatus(await staff.post('/invoices', draft(c, 10)), 201, 'first real unpaid invoice');
  });
});

describe('edits', () => {
  before(() => rules('approval'));

  test('moving an unpaid invoice to a customer at their limit is checked', async () => {
    const a = await limited('amount', 10000);
    const b = await limited('amount', 100);
    await fx.invoice(admin, { customer: b, product: prod, amount: 100 });
    const inv = await fx.invoice(admin, { customer: a, product: prod, amount: 50 });
    const r = await staff.put(`/invoices/${inv.id}`, draft(b, 50));
    assert.equal(r.status, 409, 'B is full');
    assert.equal(r.body.problems[0].details.customerName, b.name);
    const c = await limited('amount', 100);
    expectStatus(await staff.put(`/invoices/${inv.id}`, draft(c, 50)), 200, 'C has room');
  });

  test('an invoice with a pending cheque: the cheque is not paid, raising the total is checked', async () => {
    const c = await limited('amount', 1000);
    const inv = await fx.invoice(admin, { customer: c, product: prod, amount: 1000, payment: { check: 1000, checkNumber: 'QA-E1' } });
    expectStatus(await admin.put(`/invoices/${inv.id}`, draft(c, 1000)), 200, 'same total');
    const r = await staff.put(`/invoices/${inv.id}`, draft(c, 1050));
    assert.equal(r.status, 409);
    assert.equal(r.body.problems[0].details.thisInvoice, 1050);
  });

  test('count limit: raising an open invoice keeps the count; raising a paid one reopens it and is checked', async () => {
    const c = await limited('invoice_count', 1);
    const open = await fx.invoice(admin, { customer: c, product: prod, amount: 100 });
    expectStatus(await staff.put(`/invoices/${open.id}`, draft(c, 150)), 200, 'still one open invoice');
    const paid = await fx.invoice(admin, { customer: c, product: prod, amount: 100, payment: { cash: 100 } });
    const r = await admin.put(`/invoices/${paid.id}`, draft(c, 150));
    assert.equal(r.status, 409, 'the paid invoice would be the 2nd open one');
    assert.equal(r.body.canOverride, true);
  });

  test('edit approval: asked with invoiceId, used once by that edit only', async () => {
    const c = await limited('amount', 100);
    const inv = await fx.invoice(admin, { customer: c, product: prod, amount: 100 });
    const other = await fx.invoice(admin, { customer: c, product: prod, amount: 0 });
    assert.equal((await staff.put(`/invoices/${inv.id}`, draft(c, 150))).status, 409);
    const a = await ask(staff, { ...draft(c, 150), invoiceId: inv.id, note: 'edit please' });
    await decide(a.id, true, 'ok edit');
    // not for a new invoice, nor for another invoice's edit
    assert.match((await staff.post('/invoices', draft(c, 150, { approvalId: a.id }))).body.message, /different invoice/);
    assert.match((await staff.put(`/invoices/${other.id}`, draft(c, 150, { approvalId: a.id }))).body.message, /different invoice/);
    expectStatus(await staff.put(`/invoices/${inv.id}`, draft(c, 150, { approvalId: a.id })), 200, 'edit with approval');
    const [log] = await logRows(c.id);
    assert.equal(log.invoice_id, inv.id);
    assert.equal(log.approval_id, a.id);
    assert.equal(log.requested_by, await userId(staff));
    assert.equal(log.approved_by, adminId);
    // an edit lowering it needs no approval
    assert.equal((await staff.post('/invoices/rule-approvals', { ...draft(c, 120), invoiceId: inv.id })).status, 422);
  });
});

describe('security of overrides and approvals', () => {
  before(() => rules('approval'));

  test('forged, malformed and other-customer approval ids are refused', async () => {
    const c = await limited('amount', 100);
    let r = await staff.post('/invoices', draft(c, 200, { approvalId: '11111111-2222-4333-8444-555555555555' }));
    assert.equal(r.status, 409);
    assert.match(r.body.message, /not found/);
    r = await staff.post('/invoices', draft(c, 200, { approvalId: 'not-a-uuid' }));
    assert.equal(r.status, 422);
    const a = await ask(staff, draft(c, 200));
    await decide(a.id);
    const b = await limited('amount', 100);
    r = await staff.post('/invoices', draft(b, 200, { approvalId: a.id }));
    assert.equal(r.status, 409);
    assert.match(r.body.message, /different invoice/);
    assert.equal(await count(`SELECT count(*)::int AS n FROM invoices WHERE customer_id = $1`, [b.id]), 0);
  });

  test('changing quantity, discount, tax or the lines after approval is refused', async () => {
    const c = await limited('amount', 100);
    const prod2 = await fx.product(admin, { name: 'QA Credit Product 2', price: 5, quantity: 1000 });
    const body = draft(c, 200, { items: [{ productId: prod.id, quantity: 2, rate: 100, discount: 0, taxRate: 0 }] });
    const a = await ask(staff, body);
    await decide(a.id);
    const variants = {
      quantity: [{ productId: prod.id, quantity: 3, rate: 100 }],
      discount: [{ productId: prod.id, quantity: 2, rate: 100, discount: 10 }],
      tax: [{ productId: prod.id, quantity: 2, rate: 100, taxRate: 5 }],
      extraLine: [{ productId: prod.id, quantity: 2, rate: 100 }, { productId: prod2.id, quantity: 1, rate: 5 }],
      otherProduct: [{ productId: prod2.id, quantity: 2, rate: 100 }],
    };
    for (const [what, items] of Object.entries(variants)) {
      const r = await staff.post('/invoices', { ...body, items, approvalId: a.id });
      assert.equal(r.status, 409, what);
      assert.match(r.body.message, /different invoice/, what);
    }
    expectStatus(await staff.post('/invoices', { ...body, approvalId: a.id }), 201, 'the exact invoice');
  });

  test('the payment taken is part of what the admin approved (over by $1 cannot become over by $4,999)', async () => {
    const c = await limited('amount', 100);
    await fx.invoice(admin, { customer: c, product: prod, amount: 100 });
    // asked with $4,999 cash on a $5,000 invoice: $1 owing, over by $1
    const a = await ask(staff, draft(c, 5000, { payment: { cash: 4999 } }));
    const asked = expectStatus(await admin.get(`/rule-approvals/${a.id}`), 200, 'get').data;
    assert.equal(asked.problems[0].details.overBy, 1);
    await decide(a.id, true, 'only $1 over');
    // saved with nothing paid: owes $5,000
    const r = await staff.post('/invoices', draft(c, 5000, { approvalId: a.id }));
    assert.equal(r.status, 409, `saved with no payment using a "$1 over" approval: ${r.status} ${r.message}`);
    assert.match(r.body.message, /payment changed/);
    assert.equal(r.body.canRequestApproval, true);
  });

  test('one approval, two saves at the same time: exactly one invoice', async () => {
    const c = await limited('amount', 100);
    const a = await ask(staff, draft(c, 300));
    await decide(a.id);
    const rs = await Promise.all([staff.post('/invoices', draft(c, 300, { approvalId: a.id })), staff.post('/invoices', draft(c, 300, { approvalId: a.id }))]);
    assert.deepEqual(rs.map((r) => r.status).sort(), [201, 409]);
    assert.equal(await count(`SELECT count(*)::int AS n FROM invoices WHERE customer_id = $1`, [c.id]), 1);
    assert.equal((await logRows(c.id)).length, 1);
  });

  test('two invoices racing for the last room under the limit: only one gets in', async () => {
    const c = await limited('amount', 1000);
    const rs = await Promise.all([staff.post('/invoices', draft(c, 600)), staff2.post('/invoices', draft(c, 600)), staff.post('/invoices', draft(c, 600))]);
    assert.deepEqual(rs.map((r) => r.status).sort(), [201, 409, 409]);
    const cc = await limited('invoice_count', 1);
    const rc = await Promise.all([staff.post('/invoices', draft(cc, 10)), staff2.post('/invoices', draft(cc, 10))]);
    assert.deepEqual(rc.map((r) => r.status).sort(), [201, 409]);
  });

  test('an approval asked by one staff member cannot be used by another', async () => {
    const c = await limited('amount', 100);
    const a = await ask(staff, draft(c, 300));
    await decide(a.id);
    const r = await staff2.post('/invoices', draft(c, 300, { approvalId: a.id }));
    assert.equal(r.status, 409, 'only the person who asked may use it');
    assert.match(r.body.message, /someone else/);
    expectStatus(await staff.post('/invoices', draft(c, 300, { approvalId: a.id })), 201, 'the one who asked still can');
  });

  test('the approval stays valid for the minutes set in Sales Rules', async () => {
    await rules('approval', 5);
    try {
      const c = await limited('amount', 100);
      const a = await ask(staff, draft(c, 300));
      await decide(a.id);
      const row = (await srv.db.query(`SELECT extract(epoch FROM valid_until - decided_at)::int AS s FROM rule_approvals WHERE id = $1`, [a.id])).rows[0];
      assert.ok(Math.abs(row.s - 300) <= 2, `${row.s} s`);
    } finally {
      await rules('approval', 60);
    }
  });

  test('switching the mode after an approval: block refuses it; warn needs the warning confirmed', async () => {
    const c = await limited('amount', 100);
    const a = await ask(staff, draft(c, 300));
    await decide(a.id);
    try {
      await rules('block');
      let r = await staff.post('/invoices', draft(c, 300, { approvalId: a.id }));
      assert.equal(r.status, 409);
      assert.equal(r.body.blocked, true);
      await rules('warn');
      r = await staff.post('/invoices', draft(c, 300, { approvalId: a.id }));
      assert.equal(r.status, 409);
      assert.equal(r.body.needsAcknowledge, true);
      assert.equal((await staff.post('/invoices/rule-approvals', draft(c, 300))).status, 422, 'nothing to ask in warn mode');
    } finally {
      await rules('approval');
    }
    expectStatus(await staff.post('/invoices', draft(c, 300, { approvalId: a.id })), 201, 'back to approval mode: still usable');
  });

  test('an admin approval saved in warn mode: the warning acknowledge is required, override alone is not enough', async () => {
    const c = await limited('amount', 100);
    try {
      await rules('warn');
      const r = await admin.post('/invoices', draft(c, 300, { override: { rules: ['credit_limit'], reason: 'x' } }));
      assert.equal(r.status, 409);
      assert.equal(r.body.needsAcknowledge, true);
      assert.equal(r.body.canOverride, false);
      expectStatus(await admin.post('/invoices', draft(c, 300, { acknowledge: ['credit_limit'] })), 201, 'ack');
      const [log] = await logRows(c.id);
      assert.equal(log.mode, 'warn');
      assert.equal(log.requested_by, adminId);
      assert.equal(log.approved_by, null);
    } finally {
      await rules('approval');
    }
  });

  test('acknowledging a warning does nothing in approval mode', async () => {
    const c = await limited('amount', 100);
    const r = await staff.post('/invoices', draft(c, 300, { acknowledge: ['credit_limit'] }));
    assert.equal(r.status, 409);
    assert.equal(r.body.canRequestApproval, true);
  });
});

describe('permissions', () => {
  test('credit-status: who may read it', async () => {
    const c = await limited('amount', 100);
    const none = await fx.staff(admin, srv.url, { products: { view: true } });
    assert.equal((await none.get(`/customers/${c.id}/credit-status`)).status, 403);
    const viewer = await fx.staff(admin, srv.url, { customers: { view: true } });
    expectStatus(await viewer.get(`/customers/${c.id}/credit-status`), 200, 'customers view');
    const cashier = await fx.staff(admin, srv.url, { invoices: { create: true } });
    expectStatus(await cashier.get(`/customers/${c.id}/credit-status`), 200, 'invoices create');
    assert.equal((await admin.get(`/customers/00000000-0000-4000-8000-000000000000/credit-status`)).status, 404);
  });

  test('editor with invoices edit only (no create, no customers view) can read credit-status for the edit screen bar', async () => {
    const c = await limited('amount', 100);
    const editor = await fx.staff(admin, srv.url, { invoices: { edit: true, view: true }, invoices_unpaid: { view: true, edit: true } });
    const r = await editor.get(`/customers/${c.id}/credit-status`);
    assert.equal(r.status, 200, 'the edit screen shows the credit bar');
  });

  test('deciding and listing approvals: admins only, whatever rights staff have', async () => {
    const c = await limited('amount', 100);
    const a = await ask(staff, draft(c, 300));
    const boss = await fx.staff(admin, srv.url, { ...STAFF_PERMS, settings: { view: true, edit: true }, customer_credit_limit: { edit: true } });
    assert.equal((await boss.post(`/rule-approvals/${a.id}/decide`, { approve: true })).status, 403);
    assert.equal((await boss.get('/rule-approvals')).status, 403);
    assert.equal((await boss.get(`/rule-approvals/${a.id}`)).status, 404, 'not theirs');
    assert.equal((await admin.post(`/rule-approvals/00000000-0000-4000-8000-000000000000/decide`, { approve: true })).status, 404);
    assert.equal((await admin.post(`/rule-approvals/${a.id}/decide`, { approve: true, note: 'x'.repeat(501) })).status, 422);
    const all = expectStatus(await admin.get('/rule-approvals', { status: 'all' }), 200, 'all').data;
    assert.ok(all.some((x) => x.id === a.id));
  });

  test('asking for approval needs invoices create (new) or edit (an edit)', async () => {
    const c = await limited('amount', 100);
    const viewer = await fx.staff(admin, srv.url, { customers: { view: true }, invoices: { view: true } });
    assert.equal((await viewer.post('/invoices/rule-approvals', draft(c, 300))).status, 403);
    const inv = await fx.invoice(admin, { customer: c, product: prod, amount: 50 });
    const maker = await fx.staff(admin, srv.url, { invoices: { create: true }, invoice_prices: { view: true } });
    assert.equal((await maker.post('/invoices/rule-approvals', { ...draft(c, 300), invoiceId: inv.id })).status, 403);
    expectStatus(await maker.post('/invoices/rule-approvals', draft(c, 300)), 201, 'new invoice');
    // walk-in: nothing to approve
    assert.equal((await maker.post('/invoices/rule-approvals', draft({ name: 'QA walk-in', id: null }, 99999))).status, 422);
  });

  test('setting limits: customer_credit_limit edit; others are ignored on create and update', async () => {
    const creator = await fx.staff(admin, srv.url, { customers: { view: true, create: true, edit: true } });
    let r = expectStatus(await creator.post('/customers', { name: `QA NoRight ${Date.now()}`, creditLimitType: 'amount', creditLimitValue: 5 }), 201, 'create');
    assert.equal(r.data.creditLimitType, 'none');
    const limiter = await fx.staff(admin, srv.url, { customers: { view: true, create: true, edit: true }, customer_credit_limit: { edit: true } });
    r = expectStatus(await limiter.post('/customers', { name: `QA Right ${Date.now()}`, creditLimitType: 'invoice_count', creditLimitValue: 3 }), 201, 'create with right');
    assert.equal(r.data.creditLimitType, 'invoice_count');
    assert.equal(r.data.creditLimitValue, 3);
    const made = r.data;
    r = await limiter.put(`/customers/${made.id}`, { name: made.name, creditLimitType: 'amount' });
    assert.equal(r.status, 422, 'amount with no value');
    r = await limiter.put(`/customers/${made.id}`, { name: made.name, creditLimitType: 'amount', creditLimitValue: -5 });
    assert.equal(r.status, 422, 'negative');
    r = await limiter.put(`/customers/${made.id}`, { name: made.name, creditLimitType: 'invoice_count', creditLimitValue: 0 });
    assert.equal(r.status, 422, 'zero invoices');
    r = expectStatus(await limiter.put(`/customers/${made.id}`, { name: made.name, creditLimitType: 'none', creditLimitValue: 99 }), 200, 'none');
    assert.equal(r.data.creditLimitType, 'none');
    assert.equal(r.data.creditLimitValue, null);
  });

  test('an amount limit under one cent is refused; it is kept in cents and enforced', async () => {
    const c = await fx.customer(admin);
    let r = await admin.put(`/customers/${c.id}`, { name: c.name, creditLimitType: 'amount', creditLimitValue: 0.004 });
    assert.equal(r.status, 422);
    assert.match(r.message, /at least 0\.01/);
    r = expectStatus(await admin.put(`/customers/${c.id}`, { name: c.name, creditLimitType: 'amount', creditLimitValue: 0.005 }), 200, '0.005');
    assert.equal(r.data.creditLimitValue, 0.01);
    assert.equal((await staff.post('/invoices', draft(c, 5000))).status, 409, 'enforced');
    r = expectStatus(await admin.put(`/customers/${c.id}`, { name: c.name, creditLimitType: 'amount', creditLimitValue: 1234.567 }), 200, 'cents');
    assert.equal(r.data.creditLimitValue, 1234.57);
  });

  test('signed out: approvals and the approval request need a session', async () => {
    const anon = new Api(srv.url);
    assert.equal((await anon.get('/rule-approvals/00000000-0000-4000-8000-000000000000')).status, 401);
    assert.equal((await anon.post('/invoices/rule-approvals', {})).status, 401);
    assert.equal((await anon.get('/settings/sales-rules')).status, 401);
  });

  test('Overrides report: report_overrides view right', async () => {
    const reader = await fx.staff(admin, srv.url, { reports: { view: true }, report_overrides: { view: true } });
    expectStatus(await reader.get('/reports/view', { type: 'overrides' }), 200, 'with the right');
    const types = expectStatus(await reader.get('/reports/types'), 200, 'types').data;
    assert.ok(types.types.overrides);
    const other = await fx.staff(admin, srv.url, { reports: { view: true }, report_cheques: { view: true } });
    assert.equal((await other.get('/reports/view', { type: 'overrides' })).status, 403);
  });
});

describe('logging and refusals', () => {
  before(() => rules('approval'));

  test('a refused save changes nothing: no invoice, stock, payment, sales record, price or log', async () => {
    const c = await limited('amount', 100);
    const snap = async () => ({
      invoices: await count(`SELECT count(*)::int AS n FROM invoices WHERE customer_id = $1`, [c.id]),
      payments: await count(`SELECT count(*)::int AS n FROM customer_payments WHERE customer_id = $1`, [c.id]),
      sales: await count(`SELECT count(*)::int AS n FROM customer_sales_records WHERE customer_id = $1`, [c.id]),
      stock: (await srv.db.query(`SELECT quantity FROM products WHERE id = $1`, [prod.id])).rows[0].quantity,
      log: (await logRows(c.id)).length,
      approvals: await count(`SELECT count(*)::int AS n FROM rule_approvals WHERE customer_id = $1`, [c.id]),
      prices: await count(`SELECT count(*)::int AS n FROM customer_prices WHERE customer_id = $1`, [c.id]).catch(() => 0),
      credit: (await srv.db.query(`SELECT credit_balance FROM customers WHERE id = $1`, [c.id])).rows[0].credit_balance,
    });
    const before0 = await snap();
    const body = draft(c, 500, {
      items: [{ productId: prod.id, quantity: 5, rate: 100, remember: true }],
      payment: { cash: 100, check: 100, checkNumber: 'QA-R1' },
    });
    assert.equal((await staff.post('/invoices', body)).status, 409);
    assert.equal((await admin.post('/invoices', body)).status, 409);
    assert.equal((await admin.post('/invoices', { ...body, override: { rules: ['credit_limit'], reason: ' ' } })).status, 409);
    assert.deepEqual(await snap(), before0);
    // refused edit: invoice and stock unchanged
    const inv = await fx.invoice(admin, { customer: c, product: prod, amount: 100 });
    const stock = (await srv.db.query(`SELECT quantity FROM products WHERE id = $1`, [prod.id])).rows[0].quantity;
    assert.equal((await staff.put(`/invoices/${inv.id}`, { ...draft(c, 100), items: [{ productId: prod.id, quantity: 5, rate: 100 }] })).status, 409);
    assert.equal((await srv.db.query(`SELECT quantity FROM products WHERE id = $1`, [prod.id])).rows[0].quantity, stock);
    const after = (await srv.db.query(`SELECT total, items, edited_at FROM invoices WHERE id = $1`, [inv.id])).rows[0];
    assert.equal(Number(after.total), 100);
    assert.equal(after.edited_at, null);
  });

  test('each pass-through is logged once with the right mode, approver, requester and reason; normal saves log nothing', async () => {
    const c = await limited('amount', 100);
    expectStatus(await staff.post('/invoices', draft(c, 50)), 201, 'fits');
    assert.equal((await logRows(c.id)).length, 0);
    const inv1 = expectStatus(await admin.post('/invoices', draft(c, 100, { override: { rules: ['credit_limit'], reason: '  Trusted  ' } })), 201, 'admin').data;
    const a = await ask(staff, { ...draft(c, 70), note: 'pays Monday' });
    await decide(a.id, true, 'fine');
    const inv2 = expectStatus(await staff.post('/invoices', draft(c, 70, { approvalId: a.id })), 201, 'approved').data;
    const logs = await logRows(c.id);
    assert.equal(logs.length, 2);
    const [l1, l2] = logs;
    assert.equal(l1.invoice_id, inv1.id);
    assert.equal(l1.mode, 'approval');
    assert.equal(l1.approved_by, adminId);
    assert.equal(l1.requested_by, adminId);
    assert.equal(l1.reason, 'Trusted');
    assert.equal(l1.approval_id, null);
    assert.equal(l2.invoice_id, inv2.id);
    assert.equal(l2.invoice_number, inv2.invoiceNumber);
    assert.equal(l2.approved_by, adminId);
    assert.equal(l2.requested_by, await userId(staff));
    assert.equal(l2.reason, 'pays Monday / fine');
    assert.equal(l2.problems[0].rule, 'credit_limit');
  });

  test('report: date filter, columns, who asked', async () => {
    const all = expectStatus(await admin.get('/reports/view', { type: 'overrides' }), 200, 'all').data;
    const todays = expectStatus(await admin.get('/reports/view', { type: 'overrides', from: today(), until: today() }), 200, 'today').data;
    assert.equal(todays.rows.length, all.rows.length, 'everything was logged today');
    const tomorrow = new Date(Date.now() + 86400000).toLocaleDateString('en-CA');
    const none = expectStatus(await admin.get('/reports/view', { type: 'overrides', from: tomorrow }), 200, 'tomorrow').data;
    assert.equal(none.rows.length, 0);
    const row = all.rows.find((x) => x.reason === 'pays Monday / fine');
    assert.ok(row);
    assert.equal(row.mode, 'Admin approved');
    assert.match(row.requestedBy, /Staff/);
    assert.match(row.approvedBy, /Test Admin/);
    assert.equal(row.date, today(), 'the date is the store\'s day');
  });

  test('report: an override logged just after local midnight shows that day and matches the day filter', async () => {
    const d = new Date();
    d.setHours(0, 30, 0, 0); // 00:30 store time today
    await srv.db.query(
      `INSERT INTO rule_overrides_log (invoice_number, customer_name, rules, problems, mode, reason, created_at)
       VALUES ('QA-MIDNIGHT', 'QA Midnight', '{credit_limit}', '[]', 'warn', 'just after midnight', $1)`,
      [d.toISOString()],
    );
    const todays = expectStatus(await admin.get('/reports/view', { type: 'overrides', from: today(), until: today() }), 200, 'today').data;
    const row = todays.rows.find((x) => x.reason === 'just after midnight');
    assert.ok(row, 'in today\'s filter');
    assert.equal(row.date, today(), `logged at 00:30 today, the report says ${row.date}`);
  });
});

describe('round 2: the approval hash includes the payment', () => {
  before(() => rules('approval'));

  test('asked with a payment, saved with the same payment: passes once, the payment is recorded', async () => {
    const c = await limited('amount', 100);
    await fx.invoice(admin, { customer: c, product: prod, amount: 100 });
    const body = draft(c, 5000, { payment: { cash: 4999 } });
    const a = await ask(staff, body);
    await decide(a.id);
    const inv = expectStatus(await staff.post('/invoices', { ...body, approvalId: a.id }), 201, 'same payment').data;
    assert.equal(Number(inv.paidAmount), 4999);
    assert.equal(inv.status, 'partial');
    const [log] = await logRows(c.id);
    assert.equal(log.approval_id, a.id);
    assert.equal(expectStatus(await staff.get(`/rule-approvals/${a.id}`), 200, 'poll').data.status, 'used');
  });

  test('asked with no payment (the usual screen flow): saved with no payment passes; with a cash part it is a different invoice', async () => {
    const c = await limited('amount', 100);
    const a = await ask(staff, draft(c, 300));
    await decide(a.id);
    const r = await staff.post('/invoices', draft(c, 300, { approvalId: a.id, payment: { cash: 50 } }));
    assert.equal(r.status, 409);
    assert.match(r.body.message, /payment changed/);
    assert.equal(r.body.approvalProblem.startsWith('for a different invoice'), true);
    expectStatus(await staff.post('/invoices', draft(c, 300, { approvalId: a.id })), 201, 'as asked');
  });

  test('cash + cheque: the same split passes; moving money between cash and cheque is refused', async () => {
    const c = await limited('amount', 100);
    const asked = { payment: { cash: 300, check: 200, checkNumber: 'R2-1' } }; // $600: $300 owing (the cheque is pending)
    const a = await ask(staff, draft(c, 600, asked));
    await decide(a.id);
    let r = await staff.post('/invoices', draft(c, 600, { payment: { cash: 200, check: 300, checkNumber: 'R2-1' }, approvalId: a.id }));
    assert.equal(r.status, 409, 'more left on a pending cheque');
    assert.match(r.body.message, /payment changed/);
    r = await staff.post('/invoices', draft(c, 600, { payment: { check: 500, checkNumber: 'R2-1' }, approvalId: a.id }));
    assert.equal(r.status, 409, 'all by cheque');
    const inv = expectStatus(await staff.post('/invoices', draft(c, 600, { ...asked, approvalId: a.id })), 201, 'same split').data;
    assert.equal(inv.pendingAmount, 200);
  });

  test('cash and cheque swapped, cash for Zelle', async () => {
    const c = await limited('amount', 50);
    // $400 with a $300 cheque: $400 owing until it clears
    const a = await ask(staff, draft(c, 400, { payment: { check: 300, checkNumber: 'R2-2' } }));
    await decide(a.id);
    const r = await staff.post('/invoices', draft(c, 400, { payment: { cash: 300 }, approvalId: a.id }));
    console.log(`[observation] approval asked with a $300 cheque, saved with $300 cash instead (owes less, still over): HTTP ${r.status} ${r.body?.approvalProblem || ''}`);
    // cleared money in another instant method leaves the same owing: the same approval works
    const c2 = await limited('amount', 50);
    const b = await ask(staff, draft(c2, 400, { payment: { cash: 100 } }));
    await decide(b.id);
    expectStatus(await staff.post('/invoices', draft(c2, 400, { payment: { zelle: 100, zelleReference: 'Z-R2' }, approvalId: b.id })), 201, 'cash to zelle');
  });

  test('the clearance setting changes between asking and saving: Zelle that now waits is a different invoice', async () => {
    const c = await limited('amount', 50);
    const a = await ask(staff, draft(c, 400, { payment: { zelle: 100, zelleReference: 'Z-R3' } }));
    await decide(a.id);
    await clearance(['check', 'bank_transfer', 'ach', 'zelle']);
    try {
      const r = await staff.post('/invoices', draft(c, 400, { payment: { zelle: 100, zelleReference: 'Z-R3' }, approvalId: a.id }));
      assert.equal(r.status, 409);
      assert.match(r.body.message, /different invoice/);
    } finally {
      await clearance(['check', 'bank_transfer', 'ach']);
    }
    expectStatus(await staff.post('/invoices', draft(c, 400, { payment: { zelle: 100, zelleReference: 'Z-R3' }, approvalId: a.id })), 201, 'back');
  });

  test('edit approvals: a payment recorded on the invoice after asking makes it a different invoice; asking again works', async () => {
    const c = await limited('amount', 100);
    const inv = await fx.invoice(admin, { customer: c, product: prod, amount: 100 });
    const a = await ask(staff, { ...draft(c, 200), invoiceId: inv.id });
    const listed = expectStatus(await admin.get('/rule-approvals'), 200, 'list').data.find((x) => x.id === a.id);
    assert.equal(listed.editInvoiceId, inv.id);
    assert.equal(listed.editInvoiceNumber, inv.invoiceNumber);
    await decide(a.id);
    expectStatus(await admin.post(`/customers/${c.id}/payments`, { amount: 20, paymentMethod: 'cash', invoiceId: inv.id }), 200, 'pay 20');
    let r = await staff.put(`/invoices/${inv.id}`, draft(c, 200, { approvalId: a.id }));
    assert.equal(r.status, 409, 'it owes 180 now, not the 200 that was approved');
    assert.match(r.body.message, /different invoice/);
    const a2 = await ask(staff, { ...draft(c, 200), invoiceId: inv.id });
    await decide(a2.id);
    r = expectStatus(await staff.put(`/invoices/${inv.id}`, draft(c, 200, { approvalId: a2.id })), 200, 'asked again');
    assert.equal(Number(r.data.total), 200);
    // a new-invoice request has no edit number
    const n2 = await ask(staff, draft(c, 500));
    const nl = expectStatus(await admin.get('/rule-approvals'), 200, 'list').data.find((x) => x.id === n2.id);
    assert.equal(nl.editInvoiceId, null);
    assert.equal(nl.editInvoiceNumber, '');
  });

  test('edit approval on an invoice with a pending cheque (the cheque is not paid)', async () => {
    const c = await limited('amount', 100);
    const inv = await fx.invoice(admin, { customer: c, product: prod, amount: 100, payment: { check: 100, checkNumber: 'R2-E' } });
    assert.equal((await staff.put(`/invoices/${inv.id}`, draft(c, 150))).status, 409);
    const a = await ask(staff, { ...draft(c, 150), invoiceId: inv.id });
    const got = expectStatus(await admin.get(`/rule-approvals/${a.id}`), 200, 'get').data;
    assert.equal(got.problems[0].details.thisInvoice, 150);
    await decide(a.id);
    // a payment object sent with an edit is ignored (edits take no payment): still the same invoice
    expectStatus(await staff.put(`/invoices/${inv.id}`, draft(c, 150, { approvalId: a.id, payment: { cash: 150 } })), 200, 'edit with approval');
  });

  test('count limit with a payment: asked with part cash, saved the same', async () => {
    const c = await limited('invoice_count', 1);
    await fx.invoice(admin, { customer: c, product: prod, amount: 100 });
    const body = draft(c, 100, { payment: { cash: 40 } });
    const a = await ask(staff, body);
    await decide(a.id);
    assert.equal((await staff.post('/invoices', draft(c, 100, { payment: { cash: 30 }, approvalId: a.id }))).status, 409);
    expectStatus(await staff.post('/invoices', { ...body, approvalId: a.id }), 201, 'same part payment');
    // paid in full instead: nothing to approve, the approval is simply not used
    const b = await ask(staff, body);
    await decide(b.id);
    expectStatus(await staff.post('/invoices', draft(c, 100, { payment: { cash: 100 }, approvalId: b.id })), 201, 'paid in full');
    assert.equal(expectStatus(await staff.get(`/rule-approvals/${b.id}`), 200, 'poll').data.status, 'approved');
  });

  test('an admin holding a staff approval id is told it is someone else\'s, and may still override', async () => {
    const c = await limited('amount', 100);
    const a = await ask(staff, draft(c, 300));
    await decide(a.id);
    const r = await admin.post('/invoices', draft(c, 300, { approvalId: a.id }));
    assert.equal(r.status, 409);
    assert.match(r.body.message, /someone else/);
    assert.equal(r.body.canOverride, true);
    assert.equal(r.body.canRequestApproval, false);
  });
});

describe('round 2: what counts as an open invoice', () => {
  before(() => rules('approval'));

  test('an invoice settled by a credit return no longer counts; a $0 invoice edited up does', async () => {
    const c = await limited('invoice_count', 1);
    const inv = await fx.invoice(admin, { customer: c, product: prod, amount: 100, quantity: 10 });
    assert.equal((await status(c)).openCount, 1);
    expectStatus(await admin.post('/returns', { invoiceId: inv.id, settlement: 'credit', items: [{ productId: prod.id, quantity: 10 }] }), 201, 'return all');
    const st = await status(c);
    assert.equal(st.openCount, 0, `after a full credit return: ${JSON.stringify(st)}`);
    expectStatus(await staff.post('/invoices', draft(c, 10)), 201, 'one slot free');
    const zero = expectStatus(await admin.post('/invoices', draft(c, 0)), 201, '$0').data;
    assert.equal((await status(c)).openCount, 1);
    const r = await staff.put(`/invoices/${zero.id}`, draft(c, 10));
    assert.equal(r.status, 409, 'the $0 invoice would become a 2nd open one');
    assert.match(r.body.problems[0].message, /already has 1 open invoice; the limit is 1/);
  });

  test('a fully paid-by-pending-cheque invoice still counts, and pendingOpenCount matches', async () => {
    const c = await limited('invoice_count', 2);
    await fx.invoice(admin, { customer: c, product: prod, amount: 50, payment: { check: 50, checkNumber: 'R2-C' } });
    await fx.invoice(admin, { customer: c, product: prod, amount: 0 });
    const st = await status(c);
    assert.equal(st.openCount, 1);
    assert.equal(st.pendingOpenCount, 1);
    assert.equal(st.usedPercent, 50);
  });
});

describe('regressions', () => {
  test('customers without a limit and walk-ins: invoices, payments and statuses as before', async () => {
    const c = await fx.customer(admin);
    const inv = expectStatus(await staff.post('/invoices', draft(c, 250000, { payment: { cash: 100, check: 200, checkNumber: 'QA-REG' } })), 201, 'no limit').data;
    assert.equal(inv.status, 'partial');
    assert.equal(inv.pendingAmount, 200);
    const w = expectStatus(await staff.post('/invoices', draft({ name: 'QA Walk-in', id: null }, 99999, { payment: { cash: 50 } })), 201, 'walk-in').data;
    assert.equal(w.customerId, null);
    const st = await status(c);
    assert.equal(st.type, 'none');
    assert.equal(st.limit, null);
    assert.equal(st.usedPercent, null);
    assert.equal(await count(`SELECT count(*)::int AS n FROM rule_overrides_log WHERE customer_id = $1`, [c.id]), 0);
  });
});
