// Independent QA, round 2: the credit tracing, archived-sale adjustments, lock order and date rules.
// Own database and port: billing_autotest_qa_r2 on 3793. Tests named "BUG:" are expected to fail until fixed.
import { test, before, after, describe } from 'node:test';
import assert from 'node:assert/strict';
import { startServer, Api, ADMIN, expectStatus, today, daysAgo } from '../lib/harness.js';
import * as fx from '../lib/fixtures.js';

let srv;
let admin;
let prod;

before(async () => {
  srv = await startServer({ name: 'billing_autotest_qa_r2', port: 3793 });
  admin = await new Api(srv.url).login(ADMIN.email, ADMIN.password);
  prod = await fx.product(admin, { price: 10, quantity: 10000000 });
});
after(async () => {
  await srv?.stop();
});

const r2 = (n) => Math.round(Number(n) * 100) / 100;
const cheque = (amount, number = 'Q', extra = {}) => ({ check: amount, checkNumber: number, ...extra });
const paymentsOf = async (invoiceId) => (await fx.getInvoice(admin, invoiceId)).payments;
const pendingOf = async (invoiceId) => (await paymentsOf(invoiceId)).filter((p) => p.status === 'pending');
const clear = async (id, body = {}) => expectStatus(await admin.post(`/payments/${id}/clear`, body), 200, 'clear');
const bounce = async (id, body = {}) => expectStatus(await admin.post(`/payments/${id}/bounce`, body), 200, 'bounce');
const markUnpaid = async (id) => expectStatus(await admin.patch(`/invoices/${id}/status`, { status: 'unpaid', paymentDate: today() }), 200, 'mark unpaid');
const custPay = async (c, amount, method, extra = {}) =>
  expectStatus(await admin.post(`/customers/${c.id}/payments`, { amount, paymentMethod: method, ...extra }), 200, 'customer payment').data;
async function unitsInvoice({ customer, qty = 10, rate = 100, payment, invoiceDate = today() }) {
  const body = {
    invoiceDate, customerName: customer.name, customerId: customer.id, priceLevel: 'selling',
    items: [{ productId: prod.id, quantity: qty, rate }], payment: payment || { isNotPaid: true },
  };
  return expectStatus(await admin.post('/invoices', body), 201, 'create invoice').data;
}
const editTo = async (inv, qty, rate = 100) => admin.put(`/invoices/${inv.id}`, {
  invoiceDate: inv.invoiceDate, customerName: inv.customerName, customerId: inv.customerId, priceLevel: 'selling',
  items: [{ productId: prod.id, quantity: qty, rate }],
});
async function archive(invoiceId) {
  await srv.db.query(`UPDATE customer_sales_records SET invoice_deleted = true WHERE invoice_id = $1`, [invoiceId]);
  await srv.db.query(`DELETE FROM invoices WHERE id = $1`, [invoiceId]);
}

// The customer's ledger straight from the database.
//   net      = what they owe on invoices + adjustments, less credit on account (negative = we owe them)
//   expected = goods sold (sales records, archived ones too) + bounce charges − money really received
//              (cleared payments) − credit returns
// Valid while "Mark Unpaid" is not used (its reversal row and a later bounce describe the same money).
async function ledger(customerId) {
  const one = async (sql) => Number((await srv.db.query(sql, [customerId])).rows[0].v);
  const owedInv = await one(`SELECT coalesce(sum(total - coalesce(paid_amount, 0)), 0) v FROM invoices WHERE customer_id = $1`);
  const owedAdj = await one(`SELECT coalesce(sum(amount - paid_amount), 0) v FROM customer_adjustments WHERE customer_id = $1`);
  const credit = await one(`SELECT credit_balance v FROM customers WHERE id = $1`);
  const sold = await one(`SELECT coalesce(sum(total), 0) v FROM customer_sales_records WHERE customer_id = $1`);
  const charges = await one(`SELECT coalesce(sum(amount), 0) v FROM customer_adjustments WHERE customer_id = $1 AND reason LIKE 'Bounce charge%'`);
  const received = await one(`SELECT coalesce(sum(amount), 0) v FROM customer_payments WHERE customer_id = $1 AND status = 'cleared'`);
  const returned = await one(`SELECT coalesce(sum(total), 0) v FROM returns WHERE customer_id = $1 AND settlement = 'credit'`);
  // traced credit still unspent must exist on the account
  const traced = await one(`SELECT coalesce(sum(a.amount - a.reversed - a.spent), 0) v FROM payment_allocations a
      JOIN customer_payments p ON p.id = a.payment_id WHERE p.customer_id = $1 AND p.status = 'cleared' AND a.to_credit`);
  const badRows = (await srv.db.query(
    `SELECT a.id FROM payment_allocations a JOIN customer_payments p ON p.id = a.payment_id
      WHERE p.customer_id = $1 AND (a.reversed < 0 OR a.spent < 0 OR a.reversed + a.spent > a.amount + 0.001)`, [customerId])).rows.length;
  // per cleared payment: credit it spent = bills its credit paid
  const spentMismatch = (await srv.db.query(
    `SELECT p.payment_number, sum(a.spent) FILTER (WHERE a.to_credit) s, sum(a.amount) FILTER (WHERE a.from_credit) f
       FROM payment_allocations a JOIN customer_payments p ON p.id = a.payment_id WHERE p.customer_id = $1
      GROUP BY p.payment_number HAVING round(coalesce(sum(a.spent) FILTER (WHERE a.to_credit), 0), 2) <> round(coalesce(sum(a.amount) FILTER (WHERE a.from_credit), 0), 2)`,
    [customerId])).rows;
  const invBad = (await srv.db.query(
    `SELECT i.invoice_number FROM invoices i LEFT JOIN customer_sales_records s ON s.invoice_id = i.id
      WHERE i.customer_id = $1 AND (i.paid_amount < 0 OR i.paid_amount > i.total + 0.001 OR s.paid_amount IS DISTINCT FROM i.paid_amount
        OR i.status <> CASE WHEN i.paid_amount >= i.total AND i.total > 0 THEN 'paid' WHEN i.paid_amount > 0 THEN 'partial' ELSE 'unpaid' END)`,
    [customerId])).rows.map((x) => x.invoice_number);
  return {
    net: r2(owedInv + owedAdj - credit), expected: r2(sold + charges - received - returned),
    credit: r2(credit), traced: r2(traced), badRows, spentMismatch, invBad,
  };
}
function assertLedger(L, what) {
  assert.equal(L.net, L.expected, `${what}: owes ${L.net}, should owe ${L.expected}`);
  assert.ok(L.credit >= 0, `${what}: credit ${L.credit} < 0`);
  assert.ok(L.traced <= L.credit + 0.001, `${what}: traced unspent credit ${L.traced} > credit on account ${L.credit}`);
  assert.equal(L.badRows, 0, `${what}: allocation rows with reversed + spent > amount`);
  assert.deepEqual(L.spentMismatch, [], `${what}: credit spent ≠ bills paid from credit`);
  assert.deepEqual(L.invBad, [], `${what}: invoices with a paid amount / status / sales record out of line`);
}

// Small deterministic random generator so a failure can be replayed.
function rng(seed) {
  let s = seed >>> 0;
  return () => {
    s = (s * 1664525 + 1013904223) >>> 0;
    return s / 2 ** 32;
  };
}

describe('ledger stays exact through random operations (no Mark Unpaid)', () => {
  // QA_SEEDS=1-40 QA_STEPS=80 for a longer run.
  const [lo, hi] = (process.env.QA_SEEDS || '').split('-').map(Number);
  const seeds = lo ? Array.from({ length: (hi || lo) - lo + 1 }, (_, i) => lo + i) : [11, 29, 47, 83];
  const steps = Number(process.env.QA_STEPS) || 45;
  for (const seed of seeds) {
    test(`seed ${seed}: invoices, cheques, cash, clears, bounces, cancels, returns, edits, archiving`, async () => {
      const rnd = rng(seed);
      const pick = (arr) => arr[Math.floor(rnd() * arr.length)];
      const amt = (max) => r2(Math.max(1, Math.floor(rnd() * max)) + pick([0, 0.25, 0.5, 0.99]));
      const c = await fx.customer(admin, { name: `QA Ledger ${seed} ${Date.now()}` });
      const log = [];
      for (let step = 0; step < steps; step++) {
        const invs = (await srv.db.query(`SELECT * FROM invoices WHERE customer_id = $1 ORDER BY created_at`, [c.id])).rows;
        const pays = (await srv.db.query(`SELECT * FROM customer_payments WHERE customer_id = $1 AND amount > 0 ORDER BY created_at`, [c.id])).rows;
        const op = pick(['invoice', 'invoice', 'invoicePay', 'custCheque', 'custCash', 'clear', 'clear', 'bounceCleared', 'cancelCleared', 'bouncePending', 'return', 'edit', 'archive', 'markPaid']);
        let r;
        try {
          if (op === 'invoice') {
            r = await unitsInvoice({ customer: c, qty: 1 + Math.floor(rnd() * 5), rate: amt(300), invoiceDate: daysAgo(Math.floor(rnd() * 5)) });
          } else if (op === 'invoicePay') {
            const qty = 1 + Math.floor(rnd() * 5);
            const rate = amt(200);
            r = await unitsInvoice({ customer: c, qty, rate, payment: { cash: rnd() < 0.5 ? amt(qty * rate) : 0, check: amt(qty * rate * 1.5), checkNumber: `S${step}` } });
          } else if (op === 'custCheque') {
            r = await custPay(c, amt(800), pick(['check', 'bank_transfer']), { reference: `C${step}` });
          } else if (op === 'custCash') {
            r = await custPay(c, amt(500), 'cash');
          } else if (op === 'markPaid' && invs.some((i) => i.status !== 'paid')) {
            const i = pick(invs.filter((x) => x.status !== 'paid'));
            r = expectStatus(await admin.patch(`/invoices/${i.id}/status`, { status: 'paid', amount: amt(Number(i.total)), paymentMethod: pick(['cash', 'check']) }), 200, 'mark paid');
          } else if (op === 'clear' && pays.some((p) => p.status === 'pending')) {
            r = await clear(pick(pays.filter((p) => p.status === 'pending')).id);
          } else if (op === 'bouncePending' && pays.some((p) => p.status === 'pending')) {
            r = await bounce(pick(pays.filter((p) => p.status === 'pending')).id, { bounceCharge: rnd() < 0.3 ? 15 : 0 });
          } else if (op === 'bounceCleared' && pays.some((p) => p.status === 'cleared')) {
            r = await bounce(pick(pays.filter((p) => p.status === 'cleared')).id, { bounceCharge: rnd() < 0.3 ? 20 : 0 });
          } else if (op === 'cancelCleared' && pays.some((p) => p.status === 'cleared')) {
            r = expectStatus(await admin.post(`/payments/${pick(pays.filter((p) => p.status === 'cleared')).id}/cancel`, {}), 200, 'cancel');
          } else if (op === 'return' && invs.length) {
            const i = pick(invs);
            const sold = Number(i.items[0].quantity);
            const back = Number((await srv.db.query(`SELECT coalesce(sum((it->>'quantity')::int), 0) n FROM returns, jsonb_array_elements(items) it WHERE invoice_id = $1`, [i.id])).rows[0].n);
            if (sold - back > 0) {
              r = expectStatus(await admin.post('/returns', { invoiceId: i.id, settlement: 'credit', items: [{ productId: prod.id, quantity: 1 }] }), 201, 'return');
            }
          } else if (op === 'edit' && invs.length) {
            const i = pick(invs);
            const res = await editTo({ id: i.id, invoiceDate: i.invoice_date, customerName: i.customer_name, customerId: c.id }, 1 + Math.floor(rnd() * 5), amt(300));
            if (res.status !== 200 && !(res.status === 422 && /returns/.test(res.message))) throw new Error(`edit ${res.status} ${res.message}`);
            r = res;
          } else if (op === 'archive' && invs.some((i) => i.status === 'paid')) {
            const i = pick(invs.filter((x) => x.status === 'paid'));
            const pend = (await srv.db.query(`SELECT count(*)::int n FROM customer_payments WHERE invoice_id = $1 AND status = 'pending'`, [i.id])).rows[0].n;
            if (!pend) await archive(i.id);
            r = { archived: i.invoice_number };
          }
        } catch (e) {
          throw new Error(`seed ${seed} step ${step} ${op}: ${e.message}\n${log.join('\n')}`);
        }
        log.push(`${step} ${op}`);
        const L = await ledger(c.id);
        try {
          assertLedger(L, `seed ${seed} after step ${step} (${op})`);
        } catch (e) {
          e.message += `\nsteps:\n${log.join('\n')}`;
          throw e;
        }
      }
    });
  }
});

describe('credit tracing with Mark Unpaid in different orders', () => {
  // A1 1000 paid by cheque P1 1200 (200 credit). A2 500 is made while P1's 200 credit is there, so the credit pays
  // 200 of it and cheque P2 800 pays 300 (500 credit). B 400 is paid from P2's credit; 100 credit is left.
  async function setup() {
    const c = await fx.customer(admin);
    const A1 = await unitsInvoice({ customer: c, qty: 10, rate: 100, payment: cheque(1200, 'P1') });
    const p1 = (await pendingOf(A1.id))[0];
    await clear(p1.id);
    const A2 = await unitsInvoice({ customer: c, qty: 5, rate: 100, payment: cheque(800, 'P2') });
    const p2 = (await pendingOf(A2.id))[0];
    await clear(p2.id);
    assert.equal((await fx.balance(admin, c.id)).creditBalance, 500);
    const B = await unitsInvoice({ customer: c, qty: 4, rate: 100 });
    assert.equal((await fx.getInvoice(admin, B.id)).status, 'paid');
    return { c, A1, A2, B, p1, p2 };
  }
  // Goods 1900, no real money in the end: owed 1900 whatever the order.
  test('Mark Unpaid B, bounce P1, bounce P2', async () => {
    const { c, B, p1, p2 } = await setup();
    await markUnpaid(B.id);
    await bounce(p1.id);
    await bounce(p2.id);
    const bal = await fx.balance(admin, c.id);
    assert.equal(bal.balance, 1900);
    assert.equal(bal.creditBalance, 0);
  });
  test('bounce P1, Mark Unpaid B, bounce P2', async () => {
    const { c, B, p1, p2 } = await setup();
    await bounce(p1.id);
    await markUnpaid(B.id);
    await bounce(p2.id);
    assert.equal((await fx.balance(admin, c.id)).balance, 1900);
  });
  test('bounce P2, bounce P1, then Mark Unpaid B says nothing is paid', async () => {
    const { c, B, p1, p2 } = await setup();
    await bounce(p2.id);
    await bounce(p1.id);
    const r = await admin.patch(`/invoices/${B.id}/status`, { status: 'unpaid', paymentDate: today() });
    assert.equal(r.status, 422);
    assert.equal((await fx.balance(admin, c.id)).balance, 1900);
  });
  test('Mark Unpaid A1 and B, cancel P1 (admin), P2 stays good: owes 1500', async () => {
    const { c, A1, B, p1 } = await setup();
    await markUnpaid(A1.id);
    await markUnpaid(B.id);
    expectStatus(await admin.post(`/payments/${p1.id}/cancel`, {}), 200, 'cancel');
    // P1's 200 credit paid A2 when A2 was made; P2's 400 credit paid B. Goods 1900, P2's 800 is real, but Mark Unpaid
    // on B says B's 400 (P2's credit) was not received: owed 1900 − 800 + 400. Cancelling P1 reopens A2 by 200.
    // Owed: A1 900 + A2 200 + B 400.
    const bal = await fx.balance(admin, c.id);
    assert.equal(bal.balance, 1500);
    assert.equal(bal.creditBalance, 0);
  });
  test('edit lowers B after it was paid by credit, then bounce both cheques', async () => {
    const { c, A1, B, p1, p2 } = await setup();
    expectStatus(await editTo(B, 3), 200, 'edit B to 300');
    // 100 back to credit (traced), then a new invoice spends it
    const D = await unitsInvoice({ customer: c, qty: 1, rate: 50 });
    assert.equal((await fx.getInvoice(admin, D.id)).status, 'paid');
    await bounce(p1.id);
    await bounce(p2.id);
    const bal = await fx.balance(admin, c.id);
    assert.equal(bal.balance, 1000 + 500 + 300 + 50);
    assert.equal(bal.creditBalance, 0);
    assert.equal((await fx.getInvoice(admin, A1.id)).status, 'unpaid');
  });
  test('return credit mixed with cheque credit, spent, then the cheque bounces', async () => {
    const c = await fx.customer(admin);
    const A = await unitsInvoice({ customer: c, qty: 4, rate: 100, payment: { cash: 400 } });
    expectStatus(await admin.post('/returns', { invoiceId: A.id, settlement: 'credit', items: [{ productId: prod.id, quantity: 1 }] }), 201, 'return');
    assert.equal((await fx.balance(admin, c.id)).creditBalance, 100, 'return credit on a paid invoice');
    const P = await custPay(c, 300, 'check', { reference: 'MIX' });
    await clear(P.payment.id);
    assert.equal((await fx.balance(admin, c.id)).creditBalance, 400);
    const B = await unitsInvoice({ customer: c, qty: 1, rate: 250 });
    assert.equal((await fx.getInvoice(admin, B.id)).status, 'paid');
    await bounce(P.payment.id);
    // goods 400 + 250, returned 100, cash 400: owes 150
    const bal = await fx.balance(admin, c.id);
    assert.equal(bal.balance, 150);
    assert.equal(bal.creditBalance, 0);
    assertLedger(await ledger(c.id), 'mixed credit');
  });
});

describe('archived sales and their adjustments', () => {
  const sales = async (c) => expectStatus(await admin.get('/reports/sales', { period: 'custom', from: daysAgo(30), until: today(), customerId: c.id }), 200, 'sales').data.summary;

  test('paid by a cheque, archived, bounced, re-paid by a cheque, that bounces too, then cash: sales record follows every step', async () => {
    const c = await fx.customer(admin);
    const A = await fx.invoice(admin, { customer: c, product: prod, amount: 400, payment: cheque(400, 'AR1') });
    await clear((await pendingOf(A.id))[0].id);
    const p = (await paymentsOf(A.id))[0];
    await archive(A.id);
    assert.equal((await sales(c)).totalPaid, 400);
    const b = await bounce(p.id);
    assert.equal(b.data.adjustmentTotal, 400);
    assert.equal((await sales(c)).totalPaid, 0);
    const Q = await custPay(c, 400, 'check', { reference: 'AR2' });
    await clear(Q.payment.id);
    assert.equal((await sales(c)).totalPaid, 400, 'paying the adjustment pays the sale again');
    await bounce(Q.payment.id);
    assert.equal((await sales(c)).totalPaid, 0, 'and bouncing that takes it back');
    assert.equal((await fx.balance(admin, c.id)).balance, 400);
    await custPay(c, 150, 'cash');
    assert.equal((await sales(c)).totalPaid, 150);
    assert.equal((await fx.balance(admin, c.id)).balance, 250);
    assertLedger(await ledger(c.id), 'archived cycle');
  });

  test('archived adjustment paid from another cheque\'s credit; that cheque bounces', async () => {
    const c = await fx.customer(admin);
    const A = await fx.invoice(admin, { customer: c, product: prod, amount: 300, payment: cheque(300, 'AC1') });
    await clear((await pendingOf(A.id))[0].id);
    const p = (await paymentsOf(A.id))[0];
    await archive(A.id);
    await bounce(p.id); // ADJ 300 for archived A
    const R = await custPay(c, 500, 'check', { reference: 'AC2' });
    const rc = await clear(R.payment.id);
    assert.equal(rc.data.creditAdded, 200);
    assert.equal((await sales(c)).totalPaid, 300);
    const B = await fx.invoice(admin, { customer: c, product: prod, amount: 150 }); // paid by R's credit
    assert.equal((await fx.getInvoice(admin, B.id)).status, 'paid');
    await bounce(R.payment.id);
    assert.equal((await sales(c)).totalPaid, 0);
    assert.equal((await fx.balance(admin, c.id)).balance, 450);
    assertLedger(await ledger(c.id), 'archived + credit');
  });

  test('BUG: Unpaid report with a date range fails (adjustment query loses its $ placeholders)', async () => {
    const c = await fx.customer(admin);
    const A = await fx.invoice(admin, { customer: c, product: prod, amount: 100, payment: cheque(100, 'UR1') });
    await bounce((await pendingOf(A.id))[0].id, { bounceCharge: 5 });
    expectStatus(await admin.get('/reports/view', { type: 'unpaid' }), 200, 'unpaid, all dates');
    const r = await admin.get('/reports/view', { type: 'unpaid', from: daysAgo(30), until: today() });
    assert.equal(r.status, 200, `unpaid report with dates → ${r.status} ${r.message}`);
    assert.ok(r.data.rows.some((x) => /^ADJ_/.test(x.number)));
  });
});

describe('dates on clear / bounce / cancel', () => {
  test('received yesterday: clear before that refused, tomorrow allowed, later refused; bounce before the clear date refused', async () => {
    const c = await fx.customer(admin);
    const A = await fx.invoice(admin, { customer: c, product: prod, amount: 100 });
    expectStatus(await admin.patch(`/invoices/${A.id}/status`, { status: 'paid', amount: 100, paymentMethod: 'check', reference: 'D1', paymentDate: daysAgo(1) }), 200, 'pay');
    const [p] = await pendingOf(A.id);
    assert.equal((await admin.post(`/payments/${p.id}/clear`, { clearedAt: daysAgo(2) })).status, 422);
    assert.equal((await admin.post(`/payments/${p.id}/clear`, { clearedAt: daysAgo(-2) })).status, 422);
    assert.equal((await admin.post(`/payments/${p.id}/bounce`, { bouncedAt: daysAgo(2) })).status, 422);
    await clear(p.id, { clearedAt: today() });
    assert.equal((await admin.post(`/payments/${p.id}/bounce`, { bouncedAt: daysAgo(1) })).status, 422, 'before it cleared');
    await bounce(p.id, { bouncedAt: today() });
  });

  test('bulk clear with a date before one cheque was received: that one is skipped with a reason, the rest clear', async () => {
    const c = await fx.customer(admin);
    const A = await fx.invoice(admin, { customer: c, product: prod, amount: 100, payment: cheque(100, 'BD1'), invoiceDate: daysAgo(5) });
    const B = await fx.invoice(admin, { customer: c, product: prod, amount: 100, payment: cheque(100, 'BD2') });
    const ids = [(await pendingOf(A.id))[0].id, (await pendingOf(B.id))[0].id];
    const r = expectStatus(await admin.post('/payments/clear-bulk', { ids, clearedAt: daysAgo(3) }), 200, 'bulk');
    assert.equal(r.data.cleared.length, 1);
    assert.equal(r.data.failed.length, 1);
    assert.match(r.data.failed[0].message, /before/);
  });
});

describe('concurrency on the new lock order', () => {
  test('bounce a cheque while new invoices spend its credit, a return and a Mark Paid run: no 500s, ledger exact', async () => {
    const errors = [];
    for (let round = 0; round < 6; round++) {
      const c = await fx.customer(admin);
      const A = await unitsInvoice({ customer: c, qty: 10, rate: 100, payment: cheque(1600, `CC${round}`) });
      const P = (await pendingOf(A.id))[0];
      await clear(P.id); // 600 credit
      const W = await unitsInvoice({ customer: c, qty: 5, rate: 100 }); // paid from credit (500), 100 left
      const res = await Promise.all([
        admin.post(`/payments/${P.id}/bounce`, { bounceCharge: 10 }),
        unitsInvoice({ customer: c, qty: 1, rate: 80 }).then(() => ({ status: 201 }), (e) => ({ status: 500, message: e.message })),
        admin.post('/returns', { invoiceId: W.id, settlement: 'credit', items: [{ productId: prod.id, quantity: 1 }] }),
        admin.post(`/customers/${c.id}/payments`, { amount: 120, paymentMethod: 'cash' }),
        editTo(A, 9),
      ]);
      for (const r of res) if (r.status >= 500) errors.push(`round ${round}: ${r.status} ${r.message}`);
      assertLedger(await ledger(c.id), `round ${round}`);
    }
    assert.deepEqual(errors, []);
  });

  test('Mark Unpaid on an invoice paid from credit while that credit\'s cheque is bounced: no 500s, owed once', async () => {
    const errors = [];
    for (let round = 0; round < 6; round++) {
      const c = await fx.customer(admin);
      const A = await fx.invoice(admin, { customer: c, product: prod, amount: 1000, payment: cheque(1300, `MU${round}`) });
      const P = (await pendingOf(A.id))[0];
      await clear(P.id);
      const B = await fx.invoice(admin, { customer: c, product: prod, amount: 300 });
      const res = await Promise.all([
        admin.patch(`/invoices/${B.id}/status`, { status: 'unpaid', paymentDate: today() }),
        admin.post(`/payments/${P.id}/bounce`, {}),
        admin.patch(`/invoices/${A.id}/status`, { status: 'unpaid', paymentDate: today() }),
      ]);
      for (const r of res) {
        if (r.status >= 500) errors.push(`round ${round}: ${r.status} ${r.message}`);
        else assert.ok([200, 422].includes(r.status), `${r.status} ${r.message}`);
      }
      assert.equal((await fx.balance(admin, c.id)).balance, 1300, `round ${round}`);
    }
    assert.deepEqual(errors, []);
  });

  test('two customers, bulk clears racing with invoice edits that move an unpaid invoice between them', async () => {
    const c1 = await fx.customer(admin);
    const c2 = await fx.customer(admin);
    const ids = [];
    for (const c of [c1, c2]) {
      for (let i = 0; i < 3; i++) {
        const r = await custPay(c, 100, 'check', { reference: `X${i}` });
        ids.push(r.payment.id);
      }
    }
    const i1 = await unitsInvoice({ customer: c1, qty: 2, rate: 100 });
    const i2 = await unitsInvoice({ customer: c2, qty: 2, rate: 100 });
    const move = (inv, to) => admin.put(`/invoices/${inv.id}`, {
      invoiceDate: inv.invoiceDate, customerName: to.name, customerId: to.id, priceLevel: 'selling', items: [{ productId: prod.id, quantity: 2, rate: 100 }],
    });
    const res = await Promise.all([move(i1, c2), move(i2, c1), admin.post('/payments/clear-bulk', { ids }), admin.post('/payments/clear-bulk', { ids: [...ids].reverse() })]);
    const errs = res.filter((r) => r.status >= 500).map((r) => `${r.status} ${r.message}`);
    assert.deepEqual(errs, []);
    for (const c of [c1, c2]) assertLedger(await ledger(c.id), c.name);
  });
});

describe('ledger stays exact with random operations running at the same time', () => {
  const raceSeeds = process.env.QA_RACE_SEEDS ? process.env.QA_RACE_SEEDS.split(',').map(Number) : [5, 17, 61];
  for (const seed of raceSeeds) {
    test(`seed ${seed}: batches of 6 concurrent operations on one customer`, async () => {
      const rnd = rng(seed);
      const pick = (arr) => arr[Math.floor(rnd() * arr.length)];
      const amt = (max) => r2(Math.max(1, Math.floor(rnd() * max)) + pick([0, 0.5]));
      const c = await fx.customer(admin, { name: `QA Race ${seed} ${Date.now()}` });
      // a few bills and cheques to start
      for (let i = 0; i < 3; i++) await unitsInvoice({ customer: c, qty: 3, rate: amt(200), payment: cheque(amt(500), `S${i}`) });
      const errors = [];
      for (let batch = 0; batch < 12; batch++) {
        const invs = (await srv.db.query(`SELECT * FROM invoices WHERE customer_id = $1`, [c.id])).rows;
        const pays = (await srv.db.query(`SELECT * FROM customer_payments WHERE customer_id = $1 AND amount > 0`, [c.id])).rows;
        const ops = [];
        for (let k = 0; k < 6; k++) {
          const op = pick(['invoice', 'custCheque', 'custCash', 'clear', 'clear', 'bounceCleared', 'cancelCleared', 'return', 'edit', 'markPaid']);
          const pend = pays.filter((p) => p.status === 'pending');
          const clr = pays.filter((p) => p.status === 'cleared');
          if (op === 'invoice') ops.push(admin.post('/invoices', { invoiceDate: today(), customerName: c.name, customerId: c.id, priceLevel: 'selling', items: [{ productId: prod.id, quantity: 2, rate: amt(150) }], payment: { isNotPaid: true } }));
          else if (op === 'custCheque') ops.push(admin.post(`/customers/${c.id}/payments`, { amount: amt(600), paymentMethod: 'check' }));
          else if (op === 'custCash') ops.push(admin.post(`/customers/${c.id}/payments`, { amount: amt(300), paymentMethod: 'cash' }));
          else if (op === 'clear' && pend.length) ops.push(admin.post(`/payments/${pick(pend).id}/clear`, {}));
          else if (op === 'bounceCleared' && clr.length) ops.push(admin.post(`/payments/${pick(clr).id}/bounce`, { bounceCharge: rnd() < 0.3 ? 7 : 0 }));
          else if (op === 'cancelCleared' && clr.length) ops.push(admin.post(`/payments/${pick(clr).id}/cancel`, {}));
          else if (op === 'return' && invs.length) ops.push(admin.post('/returns', { invoiceId: pick(invs).id, settlement: 'credit', items: [{ productId: prod.id, quantity: 1 }] }));
          else if (op === 'edit' && invs.length) {
            const i = pick(invs);
            ops.push(editTo({ id: i.id, invoiceDate: i.invoice_date, customerName: c.name, customerId: c.id }, 1 + Math.floor(rnd() * 4), amt(200)));
          } else if (op === 'markPaid' && invs.length) ops.push(admin.patch(`/invoices/${pick(invs).id}/status`, { status: 'paid', amount: amt(200), paymentMethod: pick(['cash', 'check']) }));
        }
        const res = await Promise.all(ops);
        for (const r of res) if (r.status >= 500) errors.push(`batch ${batch}: ${r.status} ${r.message}`);
        assertLedger(await ledger(c.id), `seed ${seed} batch ${batch}`);
      }
      assert.deepEqual(errors, [], `500s · server log: ${srv.log().split('\n').filter((l) => /error/i.test(l)).slice(0, 5).join(' | ')}`);
    });
  }
});
