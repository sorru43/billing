// Phase 1: payment clearance (cheque / wire pending → cleared / bounced / cancelled).
// Covers the plan's acceptance checks (section 2.11) plus the edge cases around walk-ins,
// "Mark Unpaid", archived invoices, permissions, bulk clearing and concurrency.
import { test, before, after, describe } from 'node:test';
import assert from 'node:assert/strict';
import { startServer, Api, ADMIN, expectStatus, today, daysAgo } from '../lib/harness.js';
import * as fx from '../lib/fixtures.js';

let srv;
let admin;
let prod;

before(async () => {
  srv = await startServer({ name: 'billing_autotest_p1' });
  admin = await new Api(srv.url).login(ADMIN.email, ADMIN.password);
  prod = await fx.product(admin, { price: 10, quantity: 100000 });
});
after(async () => {
  await srv?.stop();
});

const cheque = (amount, number = '1049', extra = {}) => ({ check: amount, checkNumber: number, ...extra });
const pendingOf = async (invoiceId) => (await fx.getInvoice(admin, invoiceId)).payments.filter((p) => p.status === 'pending');

describe('acceptance checks (plan 2.11)', () => {
  test('cheque on a $1,000 invoice keeps it unpaid; balance still owed; shows as pending', async () => {
    const c = await fx.customer(admin);
    const inv = await fx.invoice(admin, { customer: c, product: prod, amount: 1000, payment: cheque(1000, '1049', { checkBank: 'TD Bank', checkDate: today() }) });
    assert.equal(inv.status, 'unpaid');
    assert.equal(inv.paidAmount, 0);
    assert.equal(inv.pendingAmount, 1000);
    const full = await fx.getInvoice(admin, inv.id);
    assert.equal(full.payments.length, 1);
    assert.equal(full.payments[0].status, 'pending');
    assert.equal(full.payments[0].method, 'check');
    assert.equal(full.payments[0].reference, '1049');
    assert.equal(full.payments[0].bankName, 'TD Bank');
    const bal = await fx.balance(admin, c.id);
    assert.equal(bal.balance, 1000);
    assert.equal(bal.pending, 1000);
    // list badge
    const list = (await admin.get('/invoices', { search: inv.invoiceNumber })).data.invoices;
    assert.equal(list[0].pendingAmount, 1000);
    assert.equal(list[0].pendingMethod, 'check');
    assert.equal(list[0].pendingReference, '1049');
    // pending list + dashboard card
    const pend = (await admin.get('/payments/pending', { search: c.name })).data;
    assert.equal(pend.payments.length, 1);
    assert.equal(pend.payments[0].invoiceNumber, inv.invoiceNumber);
    assert.equal(pend.payments[0].daysPending, 0);
    const dash = (await admin.get('/dashboard')).data;
    assert.ok(dash.pendingPayments.count >= 1);
    assert.ok(dash.pendingPayments.cheques >= 1);
  });

  test('Mark Cleared → invoice paid, retention starts now, balance 0', async () => {
    const c = await fx.customer(admin);
    const inv = await fx.invoice(admin, { customer: c, product: prod, amount: 1000, payment: cheque(1000) });
    // Make the window look long gone: clearing must restart it from now.
    await srv.db.query(`UPDATE invoices SET expires_at = now() - interval '10 days' WHERE id = $1`, [inv.id]);
    const [p] = await pendingOf(inv.id);
    const r = expectStatus(await admin.post(`/payments/${p.id}/clear`, { clearedAt: today(), note: 'Bank statement 30 Nov' }), 200, 'clear');
    assert.match(r.message, /cleared/);
    const after = await fx.getInvoice(admin, inv.id);
    assert.equal(after.status, 'paid');
    assert.equal(after.paidAmount, 1000);
    assert.equal(after.pendingAmount, 0);
    const { rows } = await srv.db.query(`SELECT expires_at > now() + interval '47 hours' AS restarted FROM invoices WHERE id = $1`, [inv.id]);
    assert.equal(rows[0].restarted, true);
    assert.equal((await fx.balance(admin, c.id)).balance, 0);
    const detail = (await admin.get(`/payments/${p.id}`)).data;
    assert.equal(detail.status, 'cleared');
    assert.equal(detail.clearedAt, today());
    assert.deepEqual(detail.allocations.map((a) => [a.number, a.amount]), [[inv.invoiceNumber, 1000]]);
    assert.equal(detail.log.length, 1);
    assert.equal(detail.log[0].note, 'Bank statement 30 Nov');
    // the sales ledger follows
    const csr = (await srv.db.query(`SELECT status, paid_amount FROM customer_sales_records WHERE invoice_id = $1`, [inv.id])).rows[0];
    assert.deepEqual(csr, { status: 'paid', paid_amount: 1000 });
  });

  test('Mark Bounced on a pending cheque → invoice stays unpaid, badge shows bounced', async () => {
    const c = await fx.customer(admin);
    const inv = await fx.invoice(admin, { customer: c, product: prod, amount: 700, payment: cheque(700, '2001') });
    const [p] = await pendingOf(inv.id);
    expectStatus(await admin.post(`/payments/${p.id}/bounce`, { bouncedAt: today(), reason: 'NSF' }), 200, 'bounce');
    const after = await fx.getInvoice(admin, inv.id);
    assert.equal(after.status, 'unpaid');
    assert.equal(after.paidAmount, 0);
    const list = (await admin.get('/invoices', { search: inv.invoiceNumber })).data.invoices[0];
    assert.deepEqual(list.bounced, { method: 'check', reference: '2001' });
    assert.equal(list.pendingAmount, 0);
    assert.equal((await fx.balance(admin, c.id)).balance, 700);
    // can't bounce twice or clear afterwards
    expectStatus(await admin.post(`/payments/${p.id}/bounce`, {}), 409, 'bounce again');
    expectStatus(await admin.post(`/payments/${p.id}/clear`, {}), 409, 'clear bounced');
  });

  test('cash payment is paid at once (no change from before)', async () => {
    const c = await fx.customer(admin);
    const inv = await fx.invoice(admin, { customer: c, product: prod, amount: 250, payment: { cash: 250 } });
    assert.equal(inv.status, 'paid');
    assert.equal(inv.pendingAmount, 0);
    const pays = (await fx.getInvoice(admin, inv.id)).payments;
    assert.equal(pays[0].status, 'cleared');
  });

  test('cleared cheque bounced by admin after the invoice was archived → balance goes up by an adjustment', async () => {
    const c = await fx.customer(admin);
    const inv = await fx.invoice(admin, { customer: c, product: prod, amount: 500, payment: cheque(500, '3003') });
    const [p] = await pendingOf(inv.id);
    expectStatus(await admin.post(`/payments/${p.id}/clear`, {}), 200, 'clear');
    // archive it the way archive.js does: mark the ledger row, delete the invoice
    await srv.db.query(`UPDATE customer_sales_records SET invoice_deleted = true WHERE invoice_id = $1`, [inv.id]);
    await srv.db.query(`DELETE FROM invoices WHERE id = $1`, [inv.id]);
    assert.equal((await fx.balance(admin, c.id)).balance, 0);
    const r = expectStatus(await admin.post(`/payments/${p.id}/bounce`, { reason: 'Returned by bank', bounceCharge: 25 }), 200, 'bounce cleared');
    assert.equal(r.data.adjustments.length, 1, 'one adjustment for the archived invoice');
    assert.equal(r.data.adjustmentTotal, 500);
    assert.equal(r.data.charge.amount, 25);
    const bal = await fx.balance(admin, c.id);
    assert.equal(bal.adjustments, 525);
    assert.equal(bal.balance, 525);
    const st = (await admin.get(`/customers/${c.id}/statement`)).data;
    assert.equal(st.adjustments.length, 2);
    // A later cash payment pays the adjustments (oldest first) like bills.
    const pay = expectStatus(await admin.post(`/customers/${c.id}/payments`, { amount: 525, paymentMethod: 'cash' }), 200, 'pay adjustment');
    assert.equal(pay.data.pending, false);
    assert.equal((await fx.balance(admin, c.id)).balance, 0);
    assert.equal((await fx.balance(admin, c.id)).adjustments, 0);
  });

  test('partial: $600 cash + $400 cheque pending → partial, $400 due, cheque pending $400', async () => {
    const c = await fx.customer(admin);
    const inv = await fx.invoice(admin, { customer: c, product: prod, amount: 1000, payment: { cash: 600, ...cheque(400, '4004') } });
    assert.equal(inv.status, 'partial');
    assert.equal(inv.paidAmount, 600);
    assert.equal(inv.pendingAmount, 400);
    assert.equal((await fx.balance(admin, c.id)).balance, 400);
    const partialTab = (await admin.get('/invoices', { status: 'partial', search: inv.invoiceNumber })).data.invoices;
    assert.equal(partialTab.length, 1);
    const pendingTab = (await admin.get('/invoices', { status: 'pending', search: inv.invoiceNumber })).data.invoices;
    assert.equal(pendingTab.length, 1);
    const unpaidTab = (await admin.get('/invoices', { status: 'unpaid', search: inv.invoiceNumber })).data.invoices;
    assert.equal(unpaidTab.length, 0, 'Unpaid tab no longer lists part-paid invoices');
  });
});

describe('methods and settings', () => {
  test('wire is pending, Zelle and card clear at once; old Bank/Zelle box counts once as Zelle', async () => {
    const c = await fx.customer(admin);
    const inv = await fx.invoice(admin, { customer: c, product: prod, amount: 900, payment: { wire: 300, wireReference: 'W-1', zelle: 300, card: 100 } });
    const pays = (await fx.getInvoice(admin, inv.id)).payments;
    const by = Object.fromEntries(pays.map((p) => [p.method, p.status]));
    assert.deepEqual(by, { bank_transfer: 'pending', zelle: 'cleared', card: 'cleared' });
    assert.equal(inv.paidAmount, 400);
    const legacy = await fx.invoice(admin, { customer: c, product: prod, amount: 50, payment: { bank: 50, zelle: 50 } });
    const lp = (await fx.getInvoice(admin, legacy.id)).payments;
    assert.equal(lp.length, 1);
    assert.equal(lp[0].method, 'zelle');
    assert.equal(lp[0].amount, 50);
    assert.equal(legacy.status, 'paid');
  });

  test('admin setting decides which methods wait: none → cheque clears at once', async () => {
    assert.deepEqual((await admin.get('/settings/payments')).data.clearanceMethods, ['check', 'bank_transfer', 'ach']);
    expectStatus(await admin.put('/settings/payments', { clearanceMethods: [] }), 200, 'save');
    try {
      const c = await fx.customer(admin);
      const inv = await fx.invoice(admin, { customer: c, product: prod, amount: 100, payment: cheque(100) });
      assert.equal(inv.status, 'paid');
    } finally {
      expectStatus(await admin.put('/settings/payments', { clearanceMethods: ['check', 'bank_transfer', 'ach'] }), 200, 'restore');
    }
    expectStatus(await admin.put('/settings/payments', { clearanceMethods: ['bitcoin'] }), 422, 'unknown method');
  });

  test('"Paid in Full" with no amount on a walk-in is recorded as one payment', async () => {
    const inv = await fx.invoice(admin, { walkInName: 'Walk-in Marked', product: prod, amount: 80, status: 'paid', payment: {} });
    assert.equal(inv.status, 'paid');
    const pays = (await fx.getInvoice(admin, inv.id)).payments;
    assert.equal(pays.length, 1);
    assert.equal(pays[0].amount, 80);
  });
});

describe('Mark Paid and customer payments', () => {
  test('Mark Paid by cheque on a saved customer is pending; message says so', async () => {
    const c = await fx.customer(admin);
    const inv = await fx.invoice(admin, { customer: c, product: prod, amount: 300 });
    const r = expectStatus(await admin.patch(`/invoices/${inv.id}/status`, {
      status: 'paid', amount: 300, paymentMethod: 'check', reference: '77', bankName: 'BMO', chequeDate: today(), paymentDate: today(),
    }), 200, 'mark paid');
    assert.equal(r.data.pending, true);
    assert.match(r.message, /pending/);
    assert.equal((await fx.getInvoice(admin, inv.id)).status, 'unpaid');
    expectStatus(await admin.patch(`/invoices/${inv.id}/status`, { status: 'paid', amount: 10, paymentMethod: 'bitcoin' }), 422, 'bad method');
    expectStatus(await admin.patch(`/invoices/${inv.id}/status`, { status: 'paid', amount: 10, paymentMethod: 'check', chequeDate: '2026-02-30' }), 422, 'bad date');
  });

  test('customer payment by cheque over everything owed: pending first, the extra becomes credit only when cleared', async () => {
    const c = await fx.customer(admin);
    await fx.invoice(admin, { customer: c, product: prod, amount: 200 });
    const r = expectStatus(await admin.post(`/customers/${c.id}/payments`, { amount: 500, paymentMethod: 'cheque', reference: '9' }), 200, 'pay');
    assert.equal(r.data.pending, true);
    assert.equal(r.data.payment.payment_method, 'check', 'old name "cheque" is stored as check');
    let bal = await fx.balance(admin, c.id);
    assert.equal(bal.balance, 200);
    assert.equal(bal.creditBalance, 0);
    expectStatus(await admin.post(`/payments/${r.data.payment.id}/clear`, {}), 200, 'clear');
    bal = await fx.balance(admin, c.id);
    assert.equal(bal.balance, 0);
    assert.equal(bal.creditBalance, 300);
    // bounce after clearing (admin): the credit is taken back and the invoice owes again
    const b = expectStatus(await admin.post(`/payments/${r.data.payment.id}/bounce`, {}), 200, 'bounce');
    assert.equal(b.data.creditTaken, 300);
    bal = await fx.balance(admin, c.id);
    assert.equal(bal.balance, 200);
    assert.equal(bal.creditBalance, 0);
    assert.equal(bal.adjustments, 0);
  });

  test('bouncing a cleared cheque whose credit was already spent reopens the invoice that credit paid', async () => {
    const c = await fx.customer(admin);
    const r = expectStatus(await admin.post(`/customers/${c.id}/payments`, { amount: 400, paymentMethod: 'check' }), 200, 'pay');
    expectStatus(await admin.post(`/payments/${r.data.payment.id}/clear`, {}), 200, 'clear');
    assert.equal((await fx.balance(admin, c.id)).creditBalance, 400);
    // the next invoice uses the credit
    const inv = await fx.invoice(admin, { customer: c, product: prod, amount: 150 });
    assert.equal((await fx.getInvoice(admin, inv.id)).status, 'paid');
    const b = expectStatus(await admin.post(`/payments/${r.data.payment.id}/bounce`, {}), 200, 'bounce');
    assert.equal(b.data.creditTaken, 250);
    assert.deepEqual(b.data.adjustments, [], 'the credit is traced to the invoice it paid');
    assert.deepEqual(b.data.reopened.map((x) => [x.number, x.amount]), [[inv.invoiceNumber, 150]]);
    assert.equal((await fx.getInvoice(admin, inv.id)).status, 'unpaid');
    const bal = await fx.balance(admin, c.id);
    assert.equal(bal.balance, 150);
  });
});

describe('Mark Unpaid and double reversal', () => {
  test('Mark Unpaid on an invoice paid by a cleared cheque, then bouncing that cheque, does not charge twice', async () => {
    const c = await fx.customer(admin);
    const inv = await fx.invoice(admin, { customer: c, product: prod, amount: 1000, payment: cheque(1000) });
    const [p] = await pendingOf(inv.id);
    expectStatus(await admin.post(`/payments/${p.id}/clear`, {}), 200, 'clear');
    expectStatus(await admin.patch(`/invoices/${inv.id}/status`, { status: 'unpaid', paymentDate: today() }), 200, 'mark unpaid');
    assert.equal((await fx.balance(admin, c.id)).balance, 1000);
    const b = expectStatus(await admin.post(`/payments/${p.id}/bounce`, {}), 200, 'bounce');
    assert.deepEqual(b.data.adjustments, []);
    assert.deepEqual(b.data.reopened, []);
    assert.equal((await fx.balance(admin, c.id)).balance, 1000);
    // the reversal row is linked to the invoice and can't itself be bounced
    const pays = (await fx.getInvoice(admin, inv.id)).payments;
    const reversal = pays.find((x) => x.amount < 0);
    assert.ok(reversal);
    expectStatus(await admin.post(`/payments/${reversal.id}/bounce`, {}), 422, 'bounce reversal');
  });

  test('a payment from before allocations existed is taken back as a whole adjustment', async () => {
    const c = await fx.customer(admin);
    const r = expectStatus(await admin.post(`/customers/${c.id}/payments`, { amount: 120, paymentMethod: 'cash' }), 200, 'pay');
    await srv.db.query(`DELETE FROM payment_allocations WHERE payment_id = $1`, [r.data.payment.id]);
    await srv.db.query(`UPDATE customers SET credit_balance = 0 WHERE id = $1`, [c.id]);
    const b = expectStatus(await admin.post(`/payments/${r.data.payment.id}/cancel`, { reason: 'typo' }), 200, 'cancel');
    assert.equal(b.data.adjustmentTotal, 120);
    assert.equal((await fx.balance(admin, c.id)).balance, 120);
  });
});

describe('walk-in invoices', () => {
  test('cheque on a walk-in is pending; cash is capped at what is left; clearing pays it', async () => {
    const inv = await fx.invoice(admin, { walkInName: 'Walk-in Wally', product: prod, amount: 500, payment: cheque(300, '55') });
    assert.equal(inv.customerId, null);
    assert.equal(inv.status, 'unpaid');
    assert.equal(inv.pendingAmount, 300);
    const r = expectStatus(await admin.patch(`/invoices/${inv.id}/status`, { status: 'paid', amount: 500, paymentMethod: 'cash' }), 200, 'cash');
    assert.equal(r.data.recorded, 200);
    assert.equal(r.data.capped, 300);
    let after = await fx.getInvoice(admin, inv.id);
    assert.equal(after.status, 'partial');
    assert.equal(after.paidAmount, 200);
    expectStatus(await admin.patch(`/invoices/${inv.id}/status`, { status: 'paid', amount: 10, paymentMethod: 'cash' }), 422, 'nothing left');
    // can't delete or lower the total while the cheque is pending
    expectStatus(await admin.del(`/invoices/${inv.id}`), 409, 'delete with pending');
    const edit = await admin.put(`/invoices/${inv.id}`, {
      invoiceDate: today(), customerName: 'Walk-in Wally', priceLevel: 'selling', items: [{ productId: prod.id, quantity: 1, rate: 400 }],
    });
    assert.equal(edit.status, 422);
    assert.match(edit.message, /pending/);
    const [p] = after.payments.filter((x) => x.status === 'pending');
    expectStatus(await admin.post(`/payments/${p.id}/clear`, {}), 200, 'clear');
    after = await fx.getInvoice(admin, inv.id);
    assert.equal(after.status, 'paid');
    assert.equal(after.paidAmount, 500);
  });

  test('walk-in overpaid in cash is capped at the total (change), as before', async () => {
    const inv = await fx.invoice(admin, { walkInName: 'Walk-in Change', product: prod, amount: 90, payment: { cash: 100 } });
    assert.equal(inv.status, 'paid');
    const pays = (await fx.getInvoice(admin, inv.id)).payments;
    assert.equal(pays.length, 1);
    assert.equal(pays[0].amount, 90);
  });

  test('bouncing a cleared walk-in cheque reopens the invoice', async () => {
    const inv = await fx.invoice(admin, { walkInName: 'Walk-in Bounce', product: prod, amount: 60, payment: cheque(60) });
    const [p] = await pendingOf(inv.id);
    expectStatus(await admin.post(`/payments/${p.id}/clear`, {}), 200, 'clear');
    assert.equal((await fx.getInvoice(admin, inv.id)).status, 'paid');
    const b = expectStatus(await admin.post(`/payments/${p.id}/bounce`, {}), 200, 'bounce');
    assert.deepEqual(b.data.reopened.map((x) => x.amount), [60]);
    assert.equal((await fx.getInvoice(admin, inv.id)).status, 'unpaid');
    expectStatus(await admin.post(`/payments/${p.id}/bounce`, { bounceCharge: 10 }), 409, 'already bounced');
  });

  test('bounce charge on a walk-in payment is refused', async () => {
    const inv = await fx.invoice(admin, { walkInName: 'Walk-in Charge', product: prod, amount: 40, payment: cheque(40) });
    const [p] = await pendingOf(inv.id);
    expectStatus(await admin.post(`/payments/${p.id}/bounce`, { bounceCharge: 15 }), 422, 'charge on walk-in');
    expectStatus(await admin.post(`/payments/${p.id}/bounce`, { bounceCharge: -1 }), 422, 'negative charge');
  });
});

describe('deposited date', () => {
  test('a pending cheque records the day it went to the bank, still unpaid; shown everywhere the payment is; logged', async () => {
    const c = await fx.customer(admin);
    const inv = await fx.invoice(admin, { customer: c, product: prod, amount: 250, payment: cheque(250, 'DEP-1'), invoiceDate: daysAgo(3) });
    const [p] = await pendingOf(inv.id);
    assert.equal(p.depositedAt, null);
    const day = daysAgo(1);
    const r = expectStatus(await admin.post(`/payments/${p.id}/deposited`, { depositedAt: day }), 200, 'deposit');
    assert.match(r.message, /deposited/);
    assert.equal((await fx.getInvoice(admin, inv.id)).payments[0].depositedAt, day);
    assert.equal((await fx.getInvoice(admin, inv.id)).status, 'unpaid', 'still not paid');
    assert.equal((await fx.balance(admin, c.id)).balance, 250);
    const pend = (await admin.get('/payments/pending', { search: 'DEP-1' })).data.payments;
    assert.equal(pend[0].depositedAt, day);
    const hist = (await admin.get('/payments', { search: 'DEP-1' })).data.payments;
    assert.equal(hist[0].depositedAt, day);
    const cust = (await admin.get(`/customers/${c.id}/statement`)).data;
    assert.equal(cust.payments.find((x) => x.id === p.id).depositedAt, day);
    const one = (await admin.get(`/payments/${p.id}`)).data;
    assert.ok(one.log.some((l) => l.note === `Deposited ${day}`));

    // checked: not in the future, not before the payment, a real date
    assert.equal((await admin.post(`/payments/${p.id}/deposited`, { depositedAt: '2999-01-01' })).status, 422);
    assert.equal((await admin.post(`/payments/${p.id}/deposited`, { depositedAt: daysAgo(10) })).status, 422);
    assert.equal((await admin.post(`/payments/${p.id}/deposited`, { depositedAt: '2026-02-30' })).status, 422);
    // blank takes it off
    expectStatus(await admin.post(`/payments/${p.id}/deposited`, { depositedAt: '' }), 200, 'remove');
    assert.equal((await fx.getInvoice(admin, inv.id)).payments[0].depositedAt, null);
    // once cleared it is no longer pending: nothing to deposit
    expectStatus(await admin.post(`/payments/${p.id}/deposited`, { depositedAt: day }), 200);
    expectStatus(await admin.post(`/payments/${p.id}/clear`, {}), 200, 'clear');
    assert.equal((await admin.post(`/payments/${p.id}/deposited`, { depositedAt: day })).status, 409);
    assert.equal((await fx.getInvoice(admin, inv.id)).payments[0].depositedAt, day, 'kept after clearing');
  });

  test('needs Payment clearance edit', async () => {
    const viewer = await fx.staff(admin, srv.url, { payment_clearance: { view: true } });
    const inv = await fx.invoice(admin, { walkInName: 'Deposit Walk-in', product: prod, amount: 40, payment: cheque(40, 'DEP-2') });
    const [p] = await pendingOf(inv.id);
    assert.equal((await viewer.post(`/payments/${p.id}/deposited`, { depositedAt: today() })).status, 403);
    assert.equal((await admin.post('/payments/not-a-uuid/deposited', { depositedAt: today() })).status, 404);
  });
});

describe('permissions', () => {
  test('without Payment clearance: no pending list, no clearing', async () => {
    const cashier = await fx.staff(admin, srv.url, {
      invoices: { create: true }, invoices_unpaid: { view: true, edit: true }, invoice_history: { view: true },
    });
    expectStatus(await cashier.get('/payments/pending'), 403, 'pending list');
    const c = await fx.customer(admin);
    const inv = await fx.invoice(admin, { customer: c, product: prod, amount: 100, payment: cheque(100) });
    const [p] = await pendingOf(inv.id);
    expectStatus(await cashier.post(`/payments/${p.id}/clear`, {}), 403, 'clear');
    expectStatus(await cashier.post(`/payments/${p.id}/bounce`, {}), 403, 'bounce');
    // but they can see the payment on the invoice
    const seen = (await cashier.get(`/invoices/${inv.id}`)).data;
    assert.equal(seen.payments[0].status, 'pending');
  });

  test('with Payment clearance edit: clear and bounce pending, but not take back a cleared one (admin only)', async () => {
    const clerk = await fx.staff(admin, srv.url, { payment_clearance: { view: true, edit: true } });
    const c = await fx.customer(admin);
    const inv1 = await fx.invoice(admin, { customer: c, product: prod, amount: 100, payment: cheque(100) });
    const inv2 = await fx.invoice(admin, { customer: c, product: prod, amount: 100, payment: cheque(100) });
    const [p1] = await pendingOf(inv1.id);
    const [p2] = await pendingOf(inv2.id);
    expectStatus(await clerk.post(`/payments/${p1.id}/clear`, {}), 200, 'clerk clears');
    expectStatus(await clerk.post(`/payments/${p2.id}/bounce`, {}), 200, 'clerk bounces pending');
    expectStatus(await clerk.post(`/payments/${p1.id}/bounce`, {}), 403, 'clerk bounces cleared');
    expectStatus(await clerk.post(`/payments/${p1.id}/cancel`, {}), 403, 'clerk cancels cleared');
    expectStatus(await clerk.get('/payments'), 403, 'history needs its own right');
  });

  test('view only: sees the pending list, cannot clear', async () => {
    const viewer = await fx.staff(admin, srv.url, { payment_clearance: { view: true } });
    expectStatus(await viewer.get('/payments/pending'), 200, 'list');
    const c = await fx.customer(admin);
    const inv = await fx.invoice(admin, { customer: c, product: prod, amount: 100, payment: cheque(100) });
    const [p] = await pendingOf(inv.id);
    expectStatus(await viewer.post(`/payments/${p.id}/clear`, {}), 403, 'clear');
    expectStatus(await viewer.post('/payments/clear-bulk', { ids: [p.id] }), 403, 'bulk');
  });
});

describe('lists, bulk and reports', () => {
  test('bulk clear: clears the pending ones, skips one already cleared', async () => {
    const c = await fx.customer(admin);
    const invs = [];
    // received 3 days ago, so clearing them yesterday is a real date
    for (let i = 0; i < 3; i++) invs.push(await fx.invoice(admin, { customer: c, product: prod, amount: 100, payment: cheque(100, `B${i}`), invoiceDate: daysAgo(3) }));
    const ids = [];
    for (const inv of invs) ids.push((await pendingOf(inv.id))[0].id);
    expectStatus(await admin.post(`/payments/${ids[0]}/clear`, {}), 200, 'clear first');
    const r = expectStatus(await admin.post('/payments/clear-bulk', { ids, clearedAt: daysAgo(1) }), 200, 'bulk');
    assert.equal(r.data.cleared.length, 2);
    assert.equal(r.data.failed.length, 1);
    assert.equal((await fx.balance(admin, c.id)).balance, 0);
    const { rows } = await srv.db.query(`SELECT cleared_at FROM customer_payments WHERE id = ANY($1::uuid[]) ORDER BY payment_number`, [ids.slice(1)]);
    assert.deepEqual(rows.map((x) => x.cleared_at), [daysAgo(1), daysAgo(1)]);
    expectStatus(await admin.post('/payments/clear-bulk', { ids: [] }), 422, 'empty');
  });

  test('pending list filters: method, older than N days', async () => {
    const c = await fx.customer(admin);
    await fx.invoice(admin, { customer: c, product: prod, amount: 100, payment: cheque(100), invoiceDate: daysAgo(20) });
    await fx.invoice(admin, { customer: c, product: prod, amount: 100, payment: { wire: 100 } });
    const all = (await admin.get('/payments/pending', { customerId: c.id })).data;
    assert.equal(all.payments.length, 2);
    assert.equal(all.totalAmount, 200);
    assert.equal(all.payments[0].daysPending, 20, 'oldest first');
    assert.equal((await admin.get('/payments/pending', { customerId: c.id, method: 'bank_transfer' })).data.payments.length, 1);
    assert.equal((await admin.get('/payments/pending', { customerId: c.id, olderThan: 10 })).data.payments.length, 1);
    expectStatus(await admin.get('/payments/pending', { from: '2026-13-01' }), 422, 'bad date');
  });

  test('Payment History: status column, filter and totals split', async () => {
    const c = await fx.customer(admin);
    await fx.invoice(admin, { customer: c, product: prod, amount: 100, payment: { cash: 100 } });
    const inv = await fx.invoice(admin, { customer: c, product: prod, amount: 100, payment: cheque(100) });
    const inv2 = await fx.invoice(admin, { customer: c, product: prod, amount: 100, payment: cheque(100) });
    const [b] = await pendingOf(inv2.id);
    expectStatus(await admin.post(`/payments/${b.id}/bounce`, {}), 200, 'bounce');
    const h = (await admin.get('/payments', { customerId: c.id })).data;
    assert.equal(h.payments.length, 3);
    assert.deepEqual(
      Object.fromEntries(Object.entries(h.byStatus).map(([k, v]) => [k, v.amount])),
      { pending: 100, cleared: 100, bounced: 100, cancelled: 0 },
    );
    const onlyPending = (await admin.get('/payments', { customerId: c.id, status: 'pending' })).data;
    assert.equal(onlyPending.payments.length, 1);
    assert.equal(onlyPending.payments[0].invoiceNumber, inv.invoiceNumber);
    assert.equal(onlyPending.byStatus.cleared.amount, 100, 'split ignores the status filter');
  });

  test('reports: unpaid shows pending, sales splits collected vs pending, cheque register lists cheques', async () => {
    const c = await fx.customer(admin, { name: 'Report Customer' });
    const inv = await fx.invoice(admin, { customer: c, product: prod, amount: 1000, payment: { cash: 600, ...cheque(400, 'R-1', { checkBank: 'RBC' }) } });
    const unpaid = (await admin.get('/reports/view', { type: 'unpaid' })).data;
    const row = unpaid.rows.find((x) => x.number === inv.invoiceNumber);
    assert.equal(row.pending, '$400.00');
    assert.equal(row.owed, '$400.00');
    const sales = (await admin.get('/reports/sales', { period: 'today' })).data;
    assert.ok(sales.summary.totalPending >= 400);
    assert.equal(sales.sales.find((s) => s.invoiceNumber === inv.invoiceNumber).pending, 400);
    const reg = (await admin.get('/reports/view', { type: 'cheques' })).data;
    const chq = reg.rows.find((x) => x.cheque === 'R-1');
    assert.equal(chq.bank, 'RBC');
    assert.equal(chq.status, 'pending');
    assert.equal(chq.invoice, inv.invoiceNumber);
    const types = (await admin.get('/reports/types')).data.types;
    assert.equal(types.cheques, 'Cheque Register');
  });

  test('invoice PDF still renders with a pending cheque on it', async () => {
    const c = await fx.customer(admin);
    const inv = await fx.invoice(admin, { customer: c, product: prod, amount: 100, payment: cheque(40, 'PDF-1') });
    const r = await admin.req('GET', `/invoices/${inv.id}/pdf`);
    assert.equal(r.status, 200);
    assert.equal(r.headers.get('content-type'), 'application/pdf');
    const buf = Buffer.from(await r.res.arrayBuffer());
    assert.ok(buf.length > 1000);
  });
});

describe('integrity', () => {
  test('a customer with a pending payment cannot be deleted; nor can the customer of a pending invoice change', async () => {
    const c = await fx.customer(admin);
    const other = await fx.customer(admin);
    const inv = await fx.invoice(admin, { customer: c, product: prod, amount: 100, payment: cheque(100) });
    // settle the invoice itself so only the pending cheque remains
    const pend = await pendingOf(inv.id);
    const del = await admin.del(`/customers/${c.id}`);
    assert.equal(del.status, 409);
    const edit = expectStatus(await admin.put(`/invoices/${inv.id}`, {
      invoiceDate: today(), customerName: other.name, customerId: other.id, priceLevel: 'selling', items: [{ productId: prod.id, quantity: 1, rate: 100 }],
    }), 200, 'edit');
    assert.equal(edit.data.customerId, c.id, 'customer stays while a payment is pending');
    assert.equal(pend.length, 1);
  });

  test('two people clearing the same cheque at once: one wins, the money counts once', async () => {
    const c = await fx.customer(admin);
    const inv = await fx.invoice(admin, { customer: c, product: prod, amount: 300, payment: cheque(300) });
    const [p] = await pendingOf(inv.id);
    const results = await Promise.all([1, 2, 3].map(() => admin.post(`/payments/${p.id}/clear`, {})));
    assert.deepEqual(results.map((r) => r.status).sort(), [200, 409, 409]);
    const bal = await fx.balance(admin, c.id);
    assert.equal(bal.balance, 0);
    assert.equal(bal.creditBalance, 0);
    const n = (await srv.db.query(`SELECT count(*)::int n FROM payment_allocations WHERE payment_id = $1`, [p.id])).rows[0].n;
    assert.equal(n, 1);
  });

  test('a clerk clearing and bouncing at the same time: only one happens, balance matches the outcome', async () => {
    // (An admin may bounce a cheque right after it cleared, so for an admin both can succeed in turn.)
    const clerk = await fx.staff(admin, srv.url, { payment_clearance: { view: true, edit: true } });
    for (let i = 0; i < 3; i++) {
      const c = await fx.customer(admin);
      const inv = await fx.invoice(admin, { customer: c, product: prod, amount: 300, payment: cheque(300) });
      const [p] = await pendingOf(inv.id);
      const [a, b] = await Promise.all([clerk.post(`/payments/${p.id}/clear`, {}), clerk.post(`/payments/${p.id}/bounce`, {})]);
      const codes = [a.status, b.status];
      assert.equal(codes.filter((s) => s === 200).length, 1, `exactly one wins, got ${codes}`);
      assert.ok(codes.every((s) => [200, 403, 409].includes(s)), `no server error, got ${codes}`);
      const final = (await admin.get(`/payments/${p.id}`)).data.status;
      const bal = await fx.balance(admin, c.id);
      assert.equal(bal.balance, final === 'cleared' ? 0 : 300);
    }
  });

  test('unknown or malformed payment ids are 404, never 500', async () => {
    expectStatus(await admin.post('/payments/not-a-uuid/clear', {}), 404, 'bad id');
    expectStatus(await admin.post('/payments/00000000-0000-0000-0000-000000000000/clear', {}), 404, 'missing');
    expectStatus(await admin.post('/payments/00000000-0000-0000-0000-000000000000/bounce', {}), 404, 'missing');
    expectStatus(await admin.get('/payments/00000000-0000-0000-0000-000000000000'), 404, 'missing');
    expectStatus(await admin.post('/payments/clear-bulk', { ids: ['x'] }), 422, 'bad ids');
  });
});

describe('round 2: fixes from the independent test pass', () => {
  const archive = async (invoiceId) => {
    await srv.db.query(`UPDATE customer_sales_records SET invoice_deleted = true WHERE invoice_id = $1`, [invoiceId]);
    await srv.db.query(`DELETE FROM invoices WHERE id = $1`, [invoiceId]);
  };
  const saleRecord = async (invoiceId) =>
    (await srv.db.query(`SELECT paid_amount, status FROM customer_sales_records WHERE invoice_id = $1`, [invoiceId])).rows[0];

  test('archived invoice: bouncing its cheque makes the sale unpaid; paying the adjustment makes it paid again', async () => {
    const c = await fx.customer(admin);
    const A = await fx.invoice(admin, { customer: c, product: prod, amount: 400, payment: cheque(400, 'ARC-1') });
    const [p] = await pendingOf(A.id);
    expectStatus(await admin.post(`/payments/${p.id}/clear`, {}), 200, 'clear');
    await archive(A.id);
    const b = expectStatus(await admin.post(`/payments/${p.id}/bounce`, {}), 200, 'bounce');
    assert.equal(b.data.adjustments.length, 1);
    assert.match(b.data.adjustments[0].reason, new RegExp(`${A.invoiceNumber} \\(archived\\)`));
    assert.deepEqual(await saleRecord(A.id), { paid_amount: 0, status: 'unpaid' });
    expectStatus(await admin.post(`/customers/${c.id}/payments`, { amount: 150, paymentMethod: 'cash' }), 200, 'part');
    assert.deepEqual(await saleRecord(A.id), { paid_amount: 150, status: 'partial' });
    expectStatus(await admin.post(`/customers/${c.id}/payments`, { amount: 250, paymentMethod: 'cash' }), 200, 'rest');
    assert.deepEqual(await saleRecord(A.id), { paid_amount: 400, status: 'paid' });
    assert.equal((await fx.balance(admin, c.id)).balance, 0);
  });

  test('invoice edited lower after its cheque cleared: the extra credit is traced, spent, and taken back by a bounce', async () => {
    const c = await fx.customer(admin);
    const A = await fx.invoice(admin, { customer: c, product: prod, amount: 1000, quantity: 1, payment: cheque(1000, 'ED-1') });
    const [p] = await pendingOf(A.id);
    expectStatus(await admin.post(`/payments/${p.id}/clear`, {}), 200, 'clear');
    const edit = {
      invoiceDate: A.invoiceDate, customerName: c.name, customerId: c.id, priceLevel: 'selling',
      items: [{ productId: prod.id, quantity: 1, rate: 700 }],
    };
    const e = expectStatus(await admin.put(`/invoices/${A.id}`, edit), 200, 'edit lower');
    assert.equal(e.data.creditAdded, 300);
    const B = await fx.invoice(admin, { customer: c, product: prod, amount: 300 });
    assert.equal((await fx.getInvoice(admin, B.id)).status, 'paid', 'the 300 credit pays B');
    expectStatus(await admin.patch(`/invoices/${B.id}/status`, { status: 'unpaid', paymentDate: today() }), 200, 'mark B unpaid');
    const b = expectStatus(await admin.post(`/payments/${p.id}/bounce`, {}), 200, 'bounce');
    assert.deepEqual(b.data.adjustments, [], 'nothing taken back twice');
    // goods A 700 + B 300, nothing really paid
    assert.equal((await fx.balance(admin, c.id)).balance, 1000);
  });

  test('clear / bounce dates: not after tomorrow, not before the cheque was received or cleared', async () => {
    const c = await fx.customer(admin);
    const A = await fx.invoice(admin, { customer: c, product: prod, amount: 100, payment: cheque(100, 'DT-1'), invoiceDate: daysAgo(5) });
    const [p] = await pendingOf(A.id);
    const early = await admin.post(`/payments/${p.id}/clear`, { clearedAt: daysAgo(6) });
    assert.equal(early.status, 422);
    assert.match(early.message, /before/);
    expectStatus(await admin.post(`/payments/${p.id}/clear`, { clearedAt: daysAgo(2) }), 200, 'clear 2 days ago');
    const bounceEarly = await admin.post(`/payments/${p.id}/bounce`, { bouncedAt: daysAgo(3) });
    assert.equal(bounceEarly.status, 422, 'a bounce before it cleared');
    assert.equal((await admin.post(`/payments/${p.id}/bounce`, { bouncedAt: '2099-01-01' })).status, 422);
    expectStatus(await admin.post(`/payments/${p.id}/bounce`, { bouncedAt: daysAgo(1) }), 200, 'bounce yesterday');
  });

  test('a customer payment can only be pinned to that customer\'s own invoice', async () => {
    const c1 = await fx.customer(admin);
    const c2 = await fx.customer(admin);
    const other = await fx.invoice(admin, { customer: c2, product: prod, amount: 100 });
    const r = await admin.post(`/customers/${c1.id}/payments`, { amount: 100, paymentMethod: 'check', invoiceId: other.id });
    assert.equal(r.status, 422);
    assert.equal((await fx.getInvoice(admin, other.id)).pendingAmount, 0);
    const own = await fx.invoice(admin, { customer: c1, product: prod, amount: 100 });
    expectStatus(await admin.post(`/customers/${c1.id}/payments`, { amount: 100, paymentMethod: 'check', invoiceId: own.id }), 200, 'own invoice');
    assert.equal((await fx.getInvoice(admin, own.id)).pendingAmount, 100);
  });

  test('walk-in return is refused while its cheque is pending; allowed after it clears', async () => {
    const W = await fx.invoice(admin, { walkInName: 'Walk-in Return Wait', product: prod, amount: 100, quantity: 1, payment: cheque(100, 'WR-2') });
    const ret = { invoiceId: W.id, settlement: 'refund', items: [{ productId: prod.id, quantity: 1 }] };
    const r = await admin.post('/returns', ret);
    assert.equal(r.status, 422);
    assert.match(r.message, /pending clearance/);
    const [p] = await pendingOf(W.id);
    expectStatus(await admin.post(`/payments/${p.id}/clear`, {}), 200, 'clear');
    expectStatus(await admin.post('/returns', ret), 201, 'return after clearing');
  });

  test('Unpaid report lists owed adjustments; Payment History total leaves bounced out', async () => {
    const c = await fx.customer(admin, { name: `Adj Report ${Date.now()}` });
    const A = await fx.invoice(admin, { customer: c, product: prod, amount: 250, payment: cheque(250, 'UR-1') });
    const [p] = await pendingOf(A.id);
    expectStatus(await admin.post(`/payments/${p.id}/clear`, {}), 200, 'clear');
    await archive(A.id);
    const b = expectStatus(await admin.post(`/payments/${p.id}/bounce`, { bounceCharge: 15 }), 200, 'bounce');
    const unpaid = (await admin.get('/reports/view', { type: 'unpaid' })).data;
    const mine = unpaid.rows.filter((x) => x.customer.startsWith(c.name));
    assert.deepEqual(mine.map((x) => x.owed).sort(), ['$15.00', '$250.00']);
    assert.ok(mine.some((x) => x.number === b.data.adjustments[0].number));
    assert.ok(unpaid.summary.some((s) => s.label === 'Other Amounts Owed'));
    const h = (await admin.get('/payments', { customerId: c.id })).data;
    assert.equal(h.byStatus.bounced.amount, 250);
    assert.equal(h.totalAmount, 0, 'the bounced cheque is not in the total');
    assert.equal((await admin.get('/payments', { customerId: c.id, status: 'bounced' })).data.totalAmount, 250);
  });

  test('a return, an edit and a clear on the same invoice at once: no deadlock 500s', async () => {
    const jobs = [];
    for (let i = 0; i < 6; i++) {
      const c = await fx.customer(admin);
      const A = await fx.invoice(admin, { customer: c, product: prod, amount: 400, quantity: 4, payment: cheque(400, `DL-${i}`) });
      const [p] = await pendingOf(A.id);
      const edit = {
        invoiceDate: A.invoiceDate, customerName: c.name, customerId: c.id, priceLevel: 'selling',
        items: [{ productId: prod.id, quantity: 4, rate: 100 }],
      };
      jobs.push(
        admin.post('/returns', { invoiceId: A.id, settlement: 'credit', items: [{ productId: prod.id, quantity: 1 }] }),
        admin.post(`/payments/${p.id}/clear`, {}),
        admin.put(`/invoices/${A.id}`, edit),
      );
    }
    const rs = await Promise.all(jobs);
    assert.deepEqual(rs.filter((r) => r.status >= 500).map((r) => r.message), []);
  });
});
