// Pending payments and post-dated cheques (REQ-13): expenses not paid yet with a due date and what is
// overdue, customers' cheques Deposited between Pending and Cleared / Bounced, our cheques to vendors with
// a status of their own (a bounce puts back what the cheque paid), the reminders for both, who may change a
// status, and the money totals on the dashboard.
// The server runs at UTC+14, so "today" here is the store's day, which for most of the day is not the
// database's or UTC's: `day()` gives it.
// Own database billing_autotest_pending, port 3731.
import { test, before, after, describe } from 'node:test';
import assert from 'node:assert/strict';
import { startServer, Api, ADMIN, expectStatus } from '../lib/harness.js';
import * as fx from '../lib/fixtures.js';

const TZ = 'Pacific/Kiritimati';
const day = (n = 0) => new Date(Date.now() + n * 86400000).toLocaleDateString('en-CA', { timeZone: TZ });

let srv;
let admin;
let prod;
let bought; // what receivings buy: a receiving sets its product's cost, and `prod` must stay sellable at any price
let cats;
let shopA;
let shopB;
let seq = 1;

before(async () => {
  srv = await startServer({ name: 'billing_autotest_pending', port: 3731, env: { TZ } });
  admin = await new Api(srv.url).login(ADMIN.email, ADMIN.password);
  prod = await fx.product(admin, { price: 10, quantity: 100000 });
  bought = await fx.product(admin, { price: 10, quantity: 0 });
  cats = Object.fromEntries((await admin.get('/expense-categories')).data.map((c) => [c.name, c]));
  shopA = expectStatus(await admin.post('/locations', { code: 'PPA', name: 'Pending Shop A', type: 'shop', canSell: true }), 201).data;
  shopB = expectStatus(await admin.post('/locations', { code: 'PPB', name: 'Pending Shop B', type: 'shop', canSell: true }), 201).data;
});
after(async () => {
  await srv?.stop();
});

const tied = async (loc, rights) => {
  const a = await fx.staff(admin, srv.url, rights);
  await srv.db.query(`UPDATE users SET location_id = $1 WHERE username = $2`, [loc.id, a.username]);
  return a;
};
const userId = async (api) => (await srv.db.query(`SELECT id FROM users WHERE username = $1`, [api.username])).rows[0].id;

// expenses
const expense = (extra = {}) => ({
  categoryId: cats.Packaging.id, title: `Boxes ${seq++}`, payee: 'Box Co', amount: 45.5, expenseDate: day(-3), status: 'due', ...extra,
});
const addExpense = async (extra) => expectStatus(await admin.post('/expenses', expense(extra)), 201, 'expense').data;
const expenses = async (api, q = {}) => expectStatus(await api.get('/expenses', { limit: 100, ...q }), 200, 'expenses').data;
const dashboard = async (api) => expectStatus(await api.get('/dashboard'), 200, 'dashboard').data;

// customers' cheques
const chequeInvoice = async (amount, chequeDate, payment = {}) => {
  const c = await fx.customer(admin);
  const inv = await fx.invoice(admin, { customer: c, product: prod, amount, payment: { check: amount, checkNumber: String(4000 + seq++), checkDate: chequeDate, ...payment } });
  const [p] = (await fx.getInvoice(admin, inv.id)).payments;
  return { c, inv, p };
};
const statusLog = async (paymentId) => (await srv.db.query(
  `SELECT from_status, to_status, changed_by, changed_at FROM payment_status_log WHERE payment_id = $1 ORDER BY changed_at, id`, [paymentId],
)).rows;

// vendors
const vendor = async () => expectStatus(await admin.post('/vendors', { name: `Cheque Vendor ${seq++}` }), 201, 'vendor').data;
const receive = async (v, cost, loc = shopA) => expectStatus(await admin.post('/receivings', {
  vendorId: v.id, vendorName: v.name, receivedDate: day(-3), priceRule: 'none', locationId: loc.id, items: [{ productId: bought.id, quantity: 1, cost }],
}), 201, 'receiving').data;
const statement = async (v, api = admin) => expectStatus(await api.get(`/vendors/${v.id}/statement`), 200, 'statement').data;
// what a receiving shows paid and its status, as [paid, status]
const bill = async (v, r) => {
  const x = (await statement(v)).receivings.find((y) => y.id === r.id);
  return [Number(x.paid_amount), x.status];
};
const totals = async (v) => (await statement(v)).vendor.totals;
const pay = async (v, amount, extra = {}, api = admin) => api.post(`/vendors/${v.id}/payments`, {
  amount, paymentMethod: 'check', reference: String(7000 + seq++), paymentDate: day(-2), ...extra,
});
const cheque = async (v, amount, extra = {}) => expectStatus(await pay(v, amount, extra), 200, 'vendor cheque').data.payment;
const setStatus = (api, id, status, extra = {}) => api.post(`/vendor-cheques/${id}/status`, { status, date: day(), ...extra });
const allocations = async (paymentId) => (await srv.db.query(
  `SELECT receiving_id, amount, reversed, to_credit, from_credit FROM vendor_payment_allocations WHERE payment_id = $1 ORDER BY to_credit, amount DESC`, [paymentId],
)).rows.map((a) => ({ receiving: a.receiving_id, amount: Number(a.amount), reversed: Number(a.reversed), toCredit: a.to_credit, fromCredit: a.from_credit }));

const reminders = async (api) => {
  const d = expectStatus(await api.get('/reminders'), 200, 'reminders').data;
  const of = (type) => d.items.find((i) => i.type === type) || { count: 0, amount: 0 };
  return { ...d, customer: of('customer_cheques'), vendor: of('vendor_cheques') };
};
const cents = (n) => Math.round(n * 100);

describe('expenses not paid yet', () => {
  test('a not-paid expense keeps the due date typed, or its own date when none is typed; a paid one has none', async () => {
    const typed = await addExpense({ dueDate: day(5) });
    assert.equal(typed.status, 'due');
    assert.equal(typed.dueDate, day(5));
    assert.equal(typed.overdue, false);
    const blank = await addExpense({ expenseDate: day(-1) });
    assert.equal(blank.dueDate, day(-1));
    const paid = await addExpense({ status: 'paid', payMethod: 'cash', dueDate: day(5) });
    assert.equal(paid.dueDate, null);
    assert.equal(paid.overdue, false);
    assert.equal((await admin.post('/expenses', expense({ dueDate: '2026-02-30' }))).status, 422, 'not a real day');
  });

  test('"Due now" counts an expense from its due date, not from the day it was entered', async () => {
    const before = (await expenses(admin)).cards;
    await addExpense({ amount: 500, expenseDate: day(), dueDate: day(30) });
    let cards = (await expenses(admin)).cards;
    assert.deepEqual([cents(cards.dueNow), cards.dueCount], [cents(before.dueNow), before.dueCount], 'due in 30 days: not due now');
    await addExpense({ amount: 20, expenseDate: day(-3), dueDate: day() });
    cards = (await expenses(admin)).cards;
    assert.deepEqual([cents(cards.dueNow), cards.dueCount], [cents(before.dueNow) + 2000, before.dueCount + 1], 'due today');
  });

  test("an expense is overdue from the day after its due date, by the store's day", async () => {
    const before = await dashboard(admin);
    const cardsBefore = (await expenses(admin)).cards;
    const dueToday = await addExpense({ amount: 30, dueDate: day() });
    const late = await addExpense({ amount: 70.25, dueDate: day(-1) });
    assert.equal(dueToday.overdue, false, 'due today is not late yet');
    assert.equal(late.overdue, true);

    const pending = await expenses(admin, { status: 'due' });
    assert.ok(pending.expenses.some((e) => e.id === dueToday.id) && pending.expenses.some((e) => e.id === late.id), 'both are on the Pending tab');
    const dates = pending.expenses.map((e) => e.dueDate);
    assert.deepEqual(dates, [...dates].sort(), 'soonest due date first');
    const overdue = await expenses(admin, { status: 'due', overdue: '1' });
    assert.ok(overdue.expenses.some((e) => e.id === late.id));
    assert.ok(!overdue.expenses.some((e) => e.id === dueToday.id));
    assert.ok(overdue.expenses.every((e) => e.overdue));
    assert.equal(overdue.cards.overdueCount, cardsBefore.overdueCount + 1);
    assert.equal(cents(overdue.cards.overdue), cents(cardsBefore.overdue) + 7025);

    const dash = await dashboard(admin);
    assert.equal(dash.overdueExpenses.count, before.overdueExpenses.count + 1);
    assert.equal(cents(dash.overdueExpenses.amount), cents(before.overdueExpenses.amount) + 7025);
  });

  test('paying an overdue expense later, with its date and method, takes it off the overdue count', async () => {
    const late = await addExpense({ amount: 12, dueDate: day(-10), expenseDate: day(-20) });
    const before = (await dashboard(admin)).overdueExpenses;
    const paid = expectStatus(await admin.post(`/expenses/${late.id}/pay`, { paidDate: day(-1), method: 'zelle', reference: 'Z-77' }), 200).data;
    assert.equal(paid.status, 'paid');
    assert.equal(paid.paidDate, day(-1));
    assert.equal(paid.payMethod, 'zelle');
    assert.equal(paid.overdue, false);
    assert.equal(paid.dueDate, day(-10), 'the due date it had stays on record');
    const after = (await dashboard(admin)).overdueExpenses;
    assert.equal(after.count, before.count - 1);
    assert.equal(cents(after.amount), cents(before.amount) - 1200);
    assert.ok(!(await expenses(admin, { status: 'due' })).expenses.some((e) => e.id === late.id));
  });

  test('editing a not-paid expense moves its due date', async () => {
    const e = await addExpense({ dueDate: day(-2) });
    assert.equal(e.overdue, true);
    const moved = expectStatus(await admin.put(`/expenses/${e.id}`, expense({ title: e.title, dueDate: day(3) })), 200).data;
    assert.equal(moved.dueDate, day(3));
    assert.equal(moved.overdue, false);
  });

  test('salary and recurring entries made automatically are due on their own day', async () => {
    const s = expectStatus(await admin.post('/staff', { name: 'Due Day Staff', weeklySalary: 410, payMethod: 'cash' }), 201).data;
    const [salary] = (await expenses(admin, { staff: s.id })).expenses;
    assert.equal(salary.status, 'due');
    assert.ok(salary.dueDate);
    assert.equal(salary.dueDate, salary.expenseDate, 'the pay day');
    expectStatus(await admin.post('/recurring-expenses', {
      categoryId: cats.Rent.id, title: 'Due Day Rent', payee: 'Landlord', amount: 900, frequency: 'monthly', dayOfPeriod: 1, payMethod: 'ach', startDate: day(-90),
    }), 201);
    const [rent] = (await expenses(admin, { search: 'Due Day Rent' })).expenses;
    assert.equal(rent.dueDate, rent.expenseDate);
    assert.equal(rent.overdue, rent.expenseDate < day());
  });

  test('due entries from before the due date existed get their own date when the migration runs, once', async () => {
    const old = await addExpense({ expenseDate: day(-40), dueDate: day(-40) });
    await srv.db.query(`UPDATE expenses SET due_date = NULL WHERE id = $1`, [old.id]);
    srv.migrate();
    assert.equal(expectStatus(await admin.get(`/expenses/${old.id}`), 200).data.dueDate, day(-40));
    srv.migrate();
    assert.equal(expectStatus(await admin.get(`/expenses/${old.id}`), 200).data.dueDate, day(-40), 'running it again changes nothing');
  });

  test('overdue salaries count only for roles with Staff view', async () => {
    const s = expectStatus(await admin.post('/staff', { name: 'Late Salary Staff', weeklySalary: 333, payMethod: 'cash' }), 201).data;
    const [salary] = (await expenses(admin, { staff: s.id })).expenses;
    await srv.db.query(`UPDATE expenses SET due_date = $1 WHERE id = $2`, [day(-8), salary.id]);
    const clerk = await fx.staff(admin, srv.url, { dashboard: { view: true }, expenses: { view: true } });
    const all = (await dashboard(admin)).overdueExpenses;
    const mine = (await dashboard(clerk)).overdueExpenses;
    const salariesLate = (await expenses(admin, { status: 'due', overdue: '1' })).expenses.filter((e) => e.isSalary);
    assert.ok(salariesLate.some((e) => e.id === salary.id));
    assert.equal(mine.count, all.count - salariesLate.length);
    assert.equal(cents(mine.amount), cents(all.amount) - cents(salariesLate.reduce((a, e) => a + e.amount, 0)));
    const noExpenses = await fx.staff(admin, srv.url, { dashboard: { view: true } });
    assert.equal((await dashboard(noExpenses)).overdueExpenses, undefined, 'nothing about expenses without Expenses view');
  });
});

describe("customers' cheques: Deposited", () => {
  test('a deposited cheque keeps the invoice unpaid and the balance owed, and the change is logged with who and when', async () => {
    const clerk = await fx.staff(admin, srv.url, { payment_clearance: { view: true, edit: true }, invoices: { view: true } });
    const { c, inv, p } = await chequeInvoice(400, day());
    assert.equal(p.status, 'pending');
    const started = Date.now();
    expectStatus(await clerk.post(`/payments/${p.id}/deposited`, { depositedAt: day() }), 200, 'deposit');

    const full = await fx.getInvoice(admin, inv.id);
    assert.equal(full.payments[0].status, 'deposited');
    assert.equal(full.payments[0].depositedAt, day());
    assert.equal(full.status, 'unpaid');
    assert.equal(full.paidAmount, 0);
    assert.equal(full.pendingAmount, 400);
    const bal = await fx.balance(admin, c.id);
    assert.equal(bal.balance, 400);
    assert.equal(bal.pending, 400);
    const listed = (await admin.get('/invoices', { search: inv.invoiceNumber })).data.invoices[0];
    assert.equal(listed.pendingAmount, 400, 'the list still shows it waiting');
    const waiting = (await admin.get('/payments/pending', { search: c.name })).data.payments;
    assert.deepEqual(waiting.map((x) => [x.id, x.status]), [[p.id, 'deposited']]);

    const log = await statusLog(p.id);
    assert.deepEqual(log.map((l) => [l.from_status, l.to_status]), [['pending', 'deposited']]);
    assert.equal(log[0].changed_by, await userId(clerk));
    assert.ok(Math.abs(new Date(log[0].changed_at).getTime() - started) < 60000, 'stamped when it was done');
  });

  test('a deposited cheque that clears pays the invoice; one that bounces leaves it unpaid', async () => {
    const good = await chequeInvoice(250, day());
    expectStatus(await admin.post(`/payments/${good.p.id}/deposited`, { depositedAt: day() }), 200);
    expectStatus(await admin.post(`/payments/${good.p.id}/clear`, { clearedAt: day() }), 200, 'clear');
    const paid = await fx.getInvoice(admin, good.inv.id);
    assert.equal(paid.status, 'paid');
    assert.equal(paid.paidAmount, 250);
    assert.equal(paid.pendingAmount, 0);
    assert.equal((await fx.balance(admin, good.c.id)).balance, 0);
    assert.deepEqual((await statusLog(good.p.id)).map((l) => [l.from_status, l.to_status]), [['pending', 'deposited'], ['deposited', 'cleared']]);

    const bad = await chequeInvoice(180, day());
    expectStatus(await admin.post(`/payments/${bad.p.id}/deposited`, { depositedAt: day() }), 200);
    expectStatus(await admin.post(`/payments/${bad.p.id}/bounce`, { bouncedAt: day(), reason: 'NSF' }), 200, 'bounce');
    const unpaid = await fx.getInvoice(admin, bad.inv.id);
    assert.equal(unpaid.status, 'unpaid');
    assert.equal(unpaid.paidAmount, 0);
    assert.equal(unpaid.pendingAmount, 0);
    assert.equal((await fx.balance(admin, bad.c.id)).balance, 180);
    assert.deepEqual((await statusLog(bad.p.id)).map((l) => [l.from_status, l.to_status]), [['pending', 'deposited'], ['deposited', 'bounced']]);
  });

  test('a pending cheque may still clear without being marked deposited, and the log says it went straight', async () => {
    const { inv, p } = await chequeInvoice(90, day());
    expectStatus(await admin.post(`/payments/${p.id}/clear`, { clearedAt: day() }), 200);
    assert.equal((await fx.getInvoice(admin, inv.id)).status, 'paid');
    assert.deepEqual((await statusLog(p.id)).map((l) => [l.from_status, l.to_status]), [['pending', 'cleared']]);
  });

  test('taking the deposit date off puts the cheque back to pending', async () => {
    const { inv, p } = await chequeInvoice(60, day());
    expectStatus(await admin.post(`/payments/${p.id}/deposited`, { depositedAt: day() }), 200);
    expectStatus(await admin.post(`/payments/${p.id}/deposited`, { depositedAt: '' }), 200);
    const [back] = (await fx.getInvoice(admin, inv.id)).payments;
    assert.equal(back.status, 'pending');
    assert.equal(back.depositedAt, null);
    assert.deepEqual((await statusLog(p.id)).map((l) => [l.from_status, l.to_status]), [['pending', 'deposited'], ['deposited', 'pending']]);
  });

  test('Payment History: the status filter tells pending from deposited, and the Pending total counts both', async () => {
    const a = await chequeInvoice(11, day());
    const b = await chequeInvoice(22, day());
    expectStatus(await admin.post(`/payments/${b.p.id}/deposited`, { depositedAt: day() }), 200);
    const ids = async (status) => (await admin.get('/payments', { status, limit: 100 })).data.payments.map((x) => x.id);
    const waiting = await ids('pending');
    assert.ok(waiting.includes(a.p.id) && !waiting.includes(b.p.id));
    const atBank = await ids('deposited');
    assert.ok(atBank.includes(b.p.id) && !atBank.includes(a.p.id));
    const split = (await admin.get('/payments', { limit: 1 })).data.byStatus;
    const rows = (await srv.db.query(`SELECT count(*)::int AS n, sum(amount) AS amount FROM customer_payments WHERE status IN ('pending', 'deposited')`)).rows[0];
    assert.equal(split.pending.count, rows.n);
    assert.equal(cents(split.pending.amount), cents(Number(rows.amount)));
  });

  test('a cheque that was pending with a deposit date before the status existed becomes Deposited, once', async () => {
    const { p } = await chequeInvoice(75, day());
    await srv.db.query(`UPDATE customer_payments SET deposited_at = $1 WHERE id = $2`, [day(), p.id]);
    await srv.db.query(`DELETE FROM settings WHERE key = 'deposited_status_2026_12_08'`);
    srv.migrate();
    assert.equal((await srv.db.query(`SELECT status FROM customer_payments WHERE id = $1`, [p.id])).rows[0].status, 'deposited');
    // the second run is guarded: a row put back by hand is left alone
    await srv.db.query(`UPDATE customer_payments SET status = 'pending' WHERE id = $1`, [p.id]);
    srv.migrate();
    assert.equal((await srv.db.query(`SELECT status FROM customer_payments WHERE id = $1`, [p.id])).rows[0].status, 'pending');
    await srv.db.query(`UPDATE customer_payments SET deposited_at = NULL WHERE id = $1`, [p.id]);
  });
});

describe('cheques to vendors', () => {
  test('a cheque reduces what the vendor is owed at once and starts pending; cash has no status to follow', async () => {
    const v = await vendor();
    const [a, b] = [await receive(v, 100), await receive(v, 60)];
    assert.equal((await totals(v)).owed, 160);
    const res = expectStatus(await pay(v, 130, { chequeDate: day(4), receivingId: a.id }), 200).data;
    assert.equal(res.chequePending, true);
    assert.equal((await totals(v)).owed, 30);
    assert.deepEqual(await bill(v, a), [100, 'paid']);
    assert.deepEqual(await bill(v, b), [30, 'partial']);

    const st = await statement(v);
    assert.equal(st.pendingCheques.length, 1);
    const c = st.pendingCheques[0];
    assert.equal(c.id, res.payment.id);
    assert.equal(c.status, 'pending');
    assert.equal(c.amount, 130);
    assert.equal(c.chequeDate, day(4));
    assert.equal(c.paymentDate, day(-2));
    assert.equal(c.due, false, 'post-dated: not yet');

    const cash = expectStatus(await pay(v, 10, { paymentMethod: 'cash' }), 200).data;
    assert.equal(cash.chequePending, false);
    const all = expectStatus(await admin.get('/vendor-cheques', { status: 'all', vendorId: v.id }), 200).data.cheques;
    assert.deepEqual(all.map((x) => x.id), [res.payment.id], 'cash is not a cheque');
    assert.equal((await setStatus(admin, cash.payment.id, 'bounced')).status, 422);
    assert.equal((await statement(v)).payments.find((x) => x.id === cash.payment.id).status, 'cleared');
  });

  test('a vendor with a cheque that has not cleared is not deleted; once it clears they can be', async () => {
    const v = await vendor();
    const r = await receive(v, 100);
    const c = await cheque(v, 100, { receivingId: r.id });
    assert.deepEqual(await bill(v, r), [100, 'paid'], 'nothing is owed, yet the cheque may bounce');
    const refused = await admin.del(`/vendors/${v.id}`);
    assert.equal(refused.status, 409);
    assert.match(refused.message, /has 1 cheque of ours that has not cleared/);
    expectStatus(await setStatus(admin, c.id, 'deposited'), 200, 'deposited');
    assert.equal((await admin.del(`/vendors/${v.id}`)).status, 409, 'deposited is still waiting');
    // without cost prices the reason comes without figures
    const clerk = await fx.staff(admin, srv.url, { receiving: { view: true, delete: true }, product_cost: {} });
    const plain = await clerk.del(`/vendors/${v.id}`);
    assert.equal(plain.status, 409);
    assert.match(plain.message, /a cheque that has not cleared/);
    expectStatus(await setStatus(admin, c.id, 'cleared'), 200, 'cleared');
    expectStatus(await admin.del(`/vendors/${v.id}`), 200, 'delete once it cleared');
  });

  test('a cheque with no date written on it is dated the day it was given', async () => {
    const v = await vendor();
    await receive(v, 40);
    const p = await cheque(v, 40);
    const [c] = (await statement(v)).pendingCheques;
    assert.equal(c.id, p.id);
    assert.equal(c.chequeDate, day(-2));
    assert.equal(c.due, true);
    assert.equal((await pay(v, 5, { chequeDate: '2026-13-01' })).status, 422);
  });

  test('a bounce puts back exactly what the cheque paid on each receiving and removes the credit it left', async () => {
    const v = await vendor();
    const [a, b] = [await receive(v, 100), await receive(v, 60.4)];
    const p = await cheque(v, 200, { receivingId: a.id });
    let t = await totals(v);
    assert.equal(t.owed, 0);
    assert.equal(t.creditBalance, 39.6);
    assert.deepEqual((await allocations(p.id)).map((x) => [x.receiving, x.amount, x.reversed, x.toCredit]), [
      [a.id, 100, 0, false], [b.id, 60.4, 0, false], [null, 39.6, 0, true],
    ]);

    const r = expectStatus(await setStatus(admin, p.id, 'bounced', { note: 'Insufficient funds' }), 200);
    assert.equal(r.data.from, 'pending');
    assert.equal(r.data.status, 'bounced');
    assert.deepEqual(r.data.reopened.map((x) => [x.number, x.amount, x.status]), [[a.receivingNumber, 100, 'unpaid'], [b.receivingNumber, 60.4, 'unpaid']]);
    assert.equal(r.data.creditTaken, 39.6);
    assert.equal(r.data.notRestored, 0);
    assert.match(r.message, /marked bounced: owed again on /);

    assert.deepEqual(await bill(v, a), [0, 'unpaid']);
    assert.deepEqual(await bill(v, b), [0, 'unpaid']);
    t = await totals(v);
    assert.equal(t.owed, 160.4);
    assert.equal(t.creditBalance, 0);
    assert.equal(t.paid, 0);
    assert.deepEqual((await allocations(p.id)).map((x) => [x.amount, x.reversed]), [[100, 100], [60.4, 60.4], [39.6, 39.6]], 'each part is marked taken back in full');
    assert.equal((await statement(v)).pendingCheques.length, 0);

    const detail = expectStatus(await admin.get(`/vendor-cheques/${p.id}`), 200).data;
    assert.equal(detail.status, 'bounced');
    assert.equal(detail.bouncedAt, day());
    assert.equal(detail.bounceReason, 'Insufficient funds');
    assert.deepEqual(detail.log.map((l) => [l.from, l.to, l.note, l.on, l.by]), [['pending', 'bounced', 'Insufficient funds', day(), 'Test Admin']]);

    assert.equal((await setStatus(admin, p.id, 'bounced')).status, 409, 'a bounce is final');
    assert.equal((await setStatus(admin, p.id, 'cleared')).status, 409);
    assert.equal((await totals(v)).owed, 160.4, 'a refused change touches nothing');
  });

  test("a bounce leaves other payments on the same receiving alone", async () => {
    const v = await vendor();
    const a = await receive(v, 100);
    expectStatus(await pay(v, 40, { paymentMethod: 'cash', receivingId: a.id }), 200);
    const p = await cheque(v, 60, { receivingId: a.id });
    assert.deepEqual(await bill(v, a), [100, 'paid']);
    const r = expectStatus(await setStatus(admin, p.id, 'bounced'), 200).data;
    assert.deepEqual(r.reopened.map((x) => [x.amount, x.status]), [[60, 'partial']]);
    assert.deepEqual(await bill(v, a), [40, 'partial']);
    assert.equal((await totals(v)).owed, 60);
  });

  test('a bounce after its credit paid a later receiving makes that receiving owed again too', async () => {
    const v = await vendor();
    const a = await receive(v, 100);
    const p = await cheque(v, 150, { receivingId: a.id });
    assert.equal((await totals(v)).creditBalance, 50);
    const later = await receive(v, 30);
    assert.deepEqual(await bill(v, later), [30, 'paid'], 'the credit paid it as it came in');
    assert.equal((await totals(v)).creditBalance, 20);

    const r = expectStatus(await setStatus(admin, p.id, 'bounced'), 200).data;
    assert.equal(r.creditTaken, 20);
    assert.equal(r.notRestored, 0);
    assert.deepEqual(r.reopened.map((x) => [x.number, x.amount]).sort(), [[a.receivingNumber, 100], [later.receivingNumber, 30]].sort());
    assert.deepEqual(await bill(v, a), [0, 'unpaid']);
    assert.deepEqual(await bill(v, later), [0, 'unpaid']);
    const t = await totals(v);
    assert.equal(t.owed, 130);
    assert.equal(t.creditBalance, 0);
  });

  test('cancelling a cheque entered by mistake does what a bounce does', async () => {
    const v = await vendor();
    const a = await receive(v, 80);
    const p = await cheque(v, 80, { receivingId: a.id });
    const r = expectStatus(await setStatus(admin, p.id, 'cancelled', { note: 'Wrong vendor' }), 200);
    assert.equal(r.data.status, 'cancelled');
    assert.deepEqual(await bill(v, a), [0, 'unpaid']);
    assert.equal((await totals(v)).owed, 80);
  });

  test('pending and deposited go either way, then cleared; the receiving stays paid throughout; every step is logged', async () => {
    const clerk = await fx.staff(admin, srv.url, { payment_clearance: { view: true, edit: true } });
    const v = await vendor();
    const a = await receive(v, 55);
    const p = await cheque(v, 55, { receivingId: a.id });
    expectStatus(await setStatus(clerk, p.id, 'deposited', { date: day(-1) }), 200);
    let c = expectStatus(await clerk.get(`/vendor-cheques/${p.id}`), 200).data;
    assert.equal(c.status, 'deposited');
    assert.equal(c.depositedAt, day(-1));
    assert.deepEqual(await bill(v, a), [55, 'paid']);
    assert.equal((await setStatus(clerk, p.id, 'deposited')).status, 409, 'already there');
    expectStatus(await setStatus(clerk, p.id, 'pending'), 200);
    c = expectStatus(await clerk.get(`/vendor-cheques/${p.id}`), 200).data;
    assert.equal(c.status, 'pending');
    assert.equal(c.depositedAt, null);
    assert.equal((await setStatus(clerk, p.id, 'pending')).status, 409);
    expectStatus(await setStatus(clerk, p.id, 'deposited'), 200);
    expectStatus(await setStatus(clerk, p.id, 'cleared', { note: 'Statement' }), 200);
    c = expectStatus(await clerk.get(`/vendor-cheques/${p.id}`), 200).data;
    assert.equal(c.status, 'cleared');
    assert.equal(c.clearedAt, day());
    assert.equal(c.due, false);
    assert.deepEqual(await bill(v, a), [55, 'paid']);
    assert.equal((await statement(v)).pendingCheques.length, 0, 'off the Pending tab once cleared');
    assert.deepEqual(c.log.map((l) => [l.from, l.to]), [['pending', 'deposited'], ['deposited', 'pending'], ['pending', 'deposited'], ['deposited', 'cleared']]);
    assert.ok(c.log.every((l) => l.by === 'Staff'), 'each step names who made it');
    const who = (await srv.db.query(`SELECT DISTINCT changed_by FROM vendor_payment_status_log WHERE payment_id = $1`, [p.id])).rows;
    assert.deepEqual(who.map((x) => x.changed_by), [await userId(clerk)]);
    assert.equal((await setStatus(clerk, p.id, 'deposited')).status, 409, 'a cleared cheque does not go back');
    assert.equal((await setStatus(clerk, p.id, 'pending')).status, 409);
  });

  test('a pending cheque may clear or bounce without being marked deposited', async () => {
    const v = await vendor();
    await receive(v, 20);
    const p = await cheque(v, 20);
    expectStatus(await setStatus(admin, p.id, 'cleared'), 200);
    assert.deepEqual(expectStatus(await admin.get(`/vendor-cheques/${p.id}`), 200).data.log.map((l) => [l.from, l.to]), [['pending', 'cleared']]);
  });

  test('only an admin takes back a cheque that has cleared', async () => {
    const clerk = await fx.staff(admin, srv.url, { payment_clearance: { view: true, edit: true } });
    const v = await vendor();
    const a = await receive(v, 300);
    const p = await cheque(v, 300, { receivingId: a.id });
    expectStatus(await setStatus(clerk, p.id, 'cleared'), 200);
    assert.equal((await setStatus(clerk, p.id, 'bounced')).status, 403);
    assert.equal((await setStatus(clerk, p.id, 'cancelled')).status, 403);
    assert.deepEqual(await bill(v, a), [300, 'paid']);
    expectStatus(await setStatus(admin, p.id, 'bounced', { note: 'Returned after clearing' }), 200);
    assert.deepEqual(await bill(v, a), [0, 'unpaid']);
    assert.equal((await totals(v)).owed, 300);
  });

  test('the date of a change is a real day: not in the future, not before the cheque was given', async () => {
    const v = await vendor();
    await receive(v, 15);
    const p = await cheque(v, 15);
    assert.equal((await setStatus(admin, p.id, 'deposited', { date: day(3) })).status, 422);
    assert.equal((await setStatus(admin, p.id, 'cleared', { date: day(-5) })).status, 422, 'before it was given');
    assert.equal((await setStatus(admin, p.id, 'cleared', { date: '2026-02-30' })).status, 422);
    assert.equal((await setStatus(admin, p.id, 'lost')).status, 422);
    assert.equal((await setStatus(admin, 'not-a-uuid', 'cleared')).status, 404);
    assert.equal((await admin.get('/vendor-cheques/not-a-uuid')).status, 404);
    assert.equal(expectStatus(await admin.get(`/vendor-cheques/${p.id}`), 200).data.status, 'pending');
  });

  test('Mark Unpaid on a receiving cancels the cheque that paid it, so it is not waited for or taken back twice', async () => {
    const v = await vendor();
    const a = await receive(v, 45);
    const p = await cheque(v, 45, { receivingId: a.id });
    expectStatus(await admin.patch(`/receivings/${a.id}/status`, { status: 'unpaid' }), 200);
    assert.deepEqual(await bill(v, a), [0, 'unpaid']);
    const c = expectStatus(await admin.get(`/vendor-cheques/${p.id}`), 200).data;
    assert.equal(c.status, 'cancelled');
    assert.deepEqual(c.log.map((l) => [l.from, l.to, l.note]), [['pending', 'cancelled', `Receiving ${a.receivingNumber} marked unpaid`]]);
    assert.equal((await statement(v)).pendingCheques.length, 0);
    assert.equal((await setStatus(admin, p.id, 'bounced')).status, 409);
    assert.equal((await totals(v)).owed, 45, 'owed once, not twice');

    // a cheque that also left credit keeps waiting: the credit is still its money
    const b = await receive(v, 30);
    const big = await cheque(v, 100, { receivingId: a.id });
    assert.deepEqual(await bill(v, b), [30, 'paid']);
    expectStatus(await admin.patch(`/receivings/${b.id}/status`, { status: 'unpaid' }), 200);
    assert.equal(expectStatus(await admin.get(`/vendor-cheques/${big.id}`), 200).data.status, 'pending');
  });

  test('a cheque written from the receiving itself (Mark Paid) is followed the same way', async () => {
    const v = await vendor();
    const a = await receive(v, 64);
    const res = expectStatus(await admin.patch(`/receivings/${a.id}/status`, {
      status: 'paid', amount: 64, paymentMethod: 'check', paymentDate: day(-1), chequeDate: day(2),
    }), 200).data;
    assert.equal(res.chequePending, true);
    const [c] = (await statement(v)).pendingCheques;
    assert.equal(c.chequeDate, day(2));
    assert.equal(c.receivingNumber, a.receivingNumber);
    assert.deepEqual(await bill(v, a), [64, 'paid']);
    expectStatus(await setStatus(admin, c.id, 'bounced'), 200);
    assert.deepEqual(await bill(v, a), [0, 'unpaid']);
  });

  test('the Vendor Cheques list: not cleared by default, by status, and what can be banked today', async () => {
    const v = await vendor();
    await receive(v, 500);
    const future = await cheque(v, 100, { chequeDate: day(6) });
    const nowDue = await cheque(v, 110, { chequeDate: day() });
    const cleared = await cheque(v, 120);
    expectStatus(await setStatus(admin, cleared.id, 'cleared'), 200);
    const list = async (q = {}) => expectStatus(await admin.get('/vendor-cheques', { vendorId: v.id, ...q }), 200).data;

    const waiting = await list();
    assert.deepEqual(waiting.cheques.map((x) => x.id), [nowDue.id, future.id], 'soonest cheque date first');
    assert.equal(waiting.totalAmount, 210);
    assert.equal(waiting.pagination.total, 2);
    assert.deepEqual((await list({ status: 'cleared' })).cheques.map((x) => x.id), [cleared.id]);
    assert.equal((await list({ status: 'all' })).cheques.length, 3);
    const due = await list({ due: '1' });
    assert.deepEqual(due.cheques.map((x) => x.id), [nowDue.id]);
    assert.equal(due.totalAmount, 110);
    assert.deepEqual((await list({ search: nowDue.reference })).cheques.map((x) => x.id), [nowDue.id]);
  });
});

describe('reminders', () => {
  test("a customer's cheque is to deposit from the day written on it, for as long as it is still pending", async () => {
    const before = await reminders(admin);
    await chequeInvoice(100, day(1)); // post-dated: tomorrow
    const dueToday = await chequeInvoice(250, day());
    const dueYesterday = await chequeInvoice(50.5, day(-1));
    // a wire waiting to clear is not a cheque to take to the bank
    const c = await fx.customer(admin);
    await fx.invoice(admin, { customer: c, product: prod, amount: 999, payment: { bank: 999, bankReference: 'W-1', bankMethod: 'wire' } });

    let now = await reminders(admin);
    assert.equal(now.customer.count, before.customer.count + 2);
    assert.equal(cents(now.customer.amount), cents(before.customer.amount) + 30050);
    assert.equal(now.customer.text, `${now.customer.count} cheques to deposit today ($${now.customer.amount.toLocaleString('en-US', { minimumFractionDigits: 2 })})`);
    assert.equal(now.customer.link, '/admin/payments/pending?toDeposit=1');
    assert.equal(now.count, now.customer.count + now.vendor.count, 'the bell counts every cheque');
    const listed = expectStatus(await admin.get('/payments/pending', { toDeposit: '1', limit: 100 }), 200).data.payments;
    assert.equal(listed.length, now.customer.count, 'the link opens the same cheques');
    assert.ok(listed.some((p) => p.id === dueToday.p.id) && listed.some((p) => p.id === dueYesterday.p.id));
    assert.ok(listed.every((p) => p.status === 'pending' && p.method === 'check'));

    expectStatus(await admin.post(`/payments/${dueToday.p.id}/deposited`, { depositedAt: day() }), 200);
    now = await reminders(admin);
    assert.equal(now.customer.count, before.customer.count + 1, 'a deposited cheque needs no reminder');
    assert.equal(cents(now.customer.amount), cents(before.customer.amount) + 5050);
    expectStatus(await admin.post(`/payments/${dueYesterday.p.id}/bounce`, { bouncedAt: day(), reason: 'NSF' }), 200);
    now = await reminders(admin);
    assert.equal(now.customer.count, before.customer.count);
    assert.equal(cents(now.customer.amount), cents(before.customer.amount));
  });

  test('our cheque to a vendor can be deposited from the day written on it until it clears or bounces', async () => {
    const v = await vendor();
    await receive(v, 1000);
    const before = await reminders(admin);
    await cheque(v, 100, { chequeDate: day(1) });
    const a = await cheque(v, 220.75, { chequeDate: day() });
    const b = await cheque(v, 30, { chequeDate: day(-1) });
    expectStatus(await pay(v, 77, { paymentMethod: 'cash' }), 200);

    let now = await reminders(admin);
    assert.equal(now.vendor.count, before.vendor.count + 2);
    assert.equal(cents(now.vendor.amount), cents(before.vendor.amount) + 25075);
    assert.equal(now.vendor.text, `${now.vendor.count} cheques ($${now.vendor.amount.toLocaleString('en-US', { minimumFractionDigits: 2 })}) can be deposited today`);
    assert.equal(now.vendor.link, '/admin/vendor-cheques?due=1');
    const list = expectStatus(await admin.get('/vendor-cheques', { due: '1', limit: 100 }), 200).data;
    assert.equal(list.pagination.total, now.vendor.count);
    assert.deepEqual(list.dueToday, { count: now.vendor.count, amount: now.vendor.amount });

    expectStatus(await setStatus(admin, a.id, 'deposited'), 200);
    assert.equal((await reminders(admin)).vendor.count, before.vendor.count + 2, 'deposited has not left our account yet');
    expectStatus(await setStatus(admin, a.id, 'cleared'), 200);
    now = await reminders(admin);
    assert.equal(now.vendor.count, before.vendor.count + 1);
    assert.equal(cents(now.vendor.amount), cents(before.vendor.amount) + 3000);
    expectStatus(await setStatus(admin, b.id, 'bounced'), 200);
    now = await reminders(admin);
    assert.equal(now.vendor.count, before.vendor.count);
    assert.equal(cents(now.vendor.amount), cents(before.vendor.amount));
  });

  test('one cheque reads "1 cheque", in the company currency', async () => {
    const fresh = await startless();
    assert.match(fresh.customer.text, /^1 cheque to deposit today \(£12\.00\)$/);
    assert.match(fresh.vendor.text, /^1 cheque \(£1,234\.50\) can be deposited today$/);
  });

  test('reminders go to the admin and to roles with Payment clearance view, on the bell and the dashboard', async () => {
    await chequeInvoice(40, day());
    const viewer = await fx.staff(admin, srv.url, { dashboard: { view: true }, payment_clearance: { view: true } });
    const other = await fx.staff(admin, srv.url, { dashboard: { view: true }, invoices: { view: true }, receiving: { view: true, edit: true } });
    const mine = await reminders(admin);
    assert.ok(mine.customer.count > 0);
    const theirs = await reminders(viewer);
    assert.deepEqual(theirs.items, mine.items);
    assert.deepEqual((await dashboard(viewer)).reminders, mine.items);
    assert.deepEqual((await dashboard(admin)).reminders, mine.items);
    const none = await reminders(other);
    assert.deepEqual(none.items, []);
    assert.equal(none.count, 0);
    assert.deepEqual((await dashboard(other)).reminders, []);
    assert.equal((await new Api(srv.url).get('/reminders')).status, 401);
  });
});

// A reminder of exactly one cheque each way, read with the currency set to pounds: every other cheque is
// moved out of the way for the read and put back after.
async function startless() {
  const company = expectStatus(await admin.get('/settings/company'), 200).data;
  const held = (await srv.db.query(`UPDATE customer_payments SET status = 'cancelled' WHERE status = 'pending' RETURNING id`)).rows.map((r) => r.id);
  const heldV = (await srv.db.query(`UPDATE vendor_payments SET status = 'cancelled' WHERE status IN ('pending', 'deposited') RETURNING id, status`)).rows.map((r) => r.id);
  try {
    expectStatus(await admin.put('/settings/company', { ...company, currencySymbol: '£' }), 200, 'currency');
    await chequeInvoice(12, day());
    const v = await vendor();
    await receive(v, 1234.5);
    const p = await cheque(v, 1234.5, { chequeDate: day() });
    const r = await reminders(admin);
    expectStatus(await setStatus(admin, p.id, 'cleared'), 200);
    return r;
  } finally {
    expectStatus(await admin.put('/settings/company', company), 200, 'currency back');
    await srv.db.query(`UPDATE customer_payments SET status = 'pending' WHERE id = ANY($1::uuid[])`, [held]);
    await srv.db.query(`UPDATE vendor_payments SET status = 'pending' WHERE id = ANY($1::uuid[])`, [heldV]);
  }
}

describe('who may see and change cheque statuses', () => {
  test('the Vendor Cheques list needs Payment clearance view, a status change its edit', async () => {
    const v = await vendor();
    const a = await receive(v, 70);
    const p = await cheque(v, 70, { receivingId: a.id });
    const none = await fx.staff(admin, srv.url, { receiving: { view: true, edit: true }, dashboard: { view: true } });
    assert.equal((await none.get('/vendor-cheques')).status, 403);
    assert.equal((await none.get(`/vendor-cheques/${p.id}`)).status, 403);
    assert.equal((await setStatus(none, p.id, 'cleared')).status, 403, 'paying vendors is not clearing cheques');
    const viewer = await fx.staff(admin, srv.url, { payment_clearance: { view: true } });
    assert.ok(expectStatus(await viewer.get('/vendor-cheques', { vendorId: v.id }), 200).data.cheques.some((x) => x.id === p.id));
    assert.equal((await setStatus(viewer, p.id, 'deposited')).status, 403);
    assert.equal((await setStatus(viewer, p.id, 'bounced')).status, 403);
    const editor = await fx.staff(admin, srv.url, { payment_clearance: { view: true, edit: true } });
    expectStatus(await setStatus(editor, p.id, 'deposited'), 200);
    assert.deepEqual(await bill(v, a), [70, 'paid']);
    assert.equal((await new Api(srv.url).get('/vendor-cheques')).status, 401);
  });

  test('vendor money also needs "See cost prices": without it no Vendor Cheques, no vendor reminder and no "Owed to vendors"', async () => {
    const v = await vendor();
    const a = await receive(v, 55);
    const p = await cheque(v, 55, { receivingId: a.id, chequeDate: day() });
    await chequeInvoice(15, day());
    const rights = { dashboard: { view: true }, dashboard_money: { view: true }, payment_clearance: { view: true, edit: true } };
    const noCost = await fx.staff(admin, srv.url, { ...rights, product_cost: {} });
    const refused = await noCost.get('/vendor-cheques');
    assert.equal(refused.status, 403);
    assert.equal(refused.message, 'Only staff who see cost prices can see cheques to vendors');
    assert.equal((await noCost.get(`/vendor-cheques/${p.id}`)).status, 403);
    assert.equal((await setStatus(noCost, p.id, 'deposited')).status, 403);
    const theirs = await reminders(noCost);
    assert.equal(theirs.vendor.count, 0, 'no reminder of our cheques');
    assert.ok(theirs.customer.count > 0, "customers' cheques still remind");
    const money = (await dashboard(noCost)).money;
    assert.equal(money.owedToVendors, undefined);
    assert.ok(money.customerCheques.count > 0);
    assert.ok(money.pendingExpenses);

    const withCost = await fx.staff(admin, srv.url, rights);
    assert.ok(expectStatus(await withCost.get('/vendor-cheques', { vendorId: v.id }), 200).data.cheques.some((x) => x.id === p.id));
    assert.ok((await reminders(withCost)).vendor.count > 0);
    assert.deepEqual((await dashboard(withCost)).money.owedToVendors, (await dashboard(admin)).money.owedToVendors);
    expectStatus(await setStatus(withCost, p.id, 'cleared'), 200);
  });

  test("a customer's cheque is marked deposited only with Payment clearance edit", async () => {
    const { p } = await chequeInvoice(35, day());
    const viewer = await fx.staff(admin, srv.url, { payment_clearance: { view: true }, invoices: { view: true, edit: true } });
    assert.equal((await viewer.post(`/payments/${p.id}/deposited`, { depositedAt: day() })).status, 403);
    assert.equal((await viewer.post(`/payments/${p.id}/clear`, { clearedAt: day() })).status, 403);
    assert.equal((await srv.db.query(`SELECT status FROM customer_payments WHERE id = $1`, [p.id])).rows[0].status, 'pending');
  });

  test("staff tied to a location follow and change only the cheques that paid their location's receivings", async () => {
    const v = await vendor();
    const [mineR, otherR] = [await receive(v, 90, shopA), await receive(v, 65, shopB)];
    const clerk = await tied(shopA, { payment_clearance: { view: true, edit: true }, receiving: { view: true, edit: true }, dashboard: { view: true } });
    const before = await reminders(clerk);
    const officeBefore = await reminders(admin);
    const mine = await cheque(v, 90, { receivingId: mineR.id, chequeDate: day() });
    const other = await cheque(v, 65, { receivingId: otherR.id, chequeDate: day() });
    const third = await receive(v, 10, shopB);
    const both = await receive(v, 10, shopA);
    const mixed = await cheque(v, 20, { receivingId: third.id, chequeDate: day() }); // pays shop B's, runs on to shop A's
    assert.deepEqual(await bill(v, both), [10, 'paid']);
    const onAccount = await cheque(v, 500, { chequeDate: day() }); // nothing left to pay: all credit

    const list = expectStatus(await clerk.get('/vendor-cheques', { vendorId: v.id }), 200).data;
    assert.deepEqual(list.cheques.map((x) => x.id), [mine.id]);
    assert.equal(list.totalAmount, 90);
    assert.deepEqual((await statement(v, clerk)).pendingCheques.map((x) => x.id), [mine.id]);

    const office = await reminders(admin);
    const local = await reminders(clerk);
    const dueHere = expectStatus(await clerk.get('/vendor-cheques', { due: '1', limit: 100 }), 200).data.cheques.map((x) => x.id);
    assert.ok(dueHere.includes(mine.id));
    assert.ok(![other, mixed, onAccount].some((c) => dueHere.includes(c.id)));
    assert.equal(local.vendor.count, before.vendor.count + 1, 'of the four new cheques, theirs alone');
    assert.equal(cents(local.vendor.amount), cents(before.vendor.amount) + 9000);
    assert.equal(office.vendor.count, officeBefore.vendor.count + 4);
    assert.deepEqual(local.customer, office.customer, "customers' cheques are not a location's");

    for (const c of [other, mixed, onAccount]) {
      assert.equal((await clerk.get(`/vendor-cheques/${c.id}`)).status, 404);
      assert.equal((await setStatus(clerk, c.id, 'bounced')).status, 404);
    }
    assert.deepEqual(await bill(v, otherR), [65, 'paid']);
    expectStatus(await setStatus(clerk, mine.id, 'bounced', { note: 'Returned' }), 200);
    assert.deepEqual(await bill(v, mineR), [0, 'unpaid']);
    assert.equal((await reminders(clerk)).vendor.count, before.vendor.count);

    // a cheque is still written only against one of their own receivings
    assert.equal((await pay(v, 5, {}, clerk)).status, 403);
    for (const c of [other, mixed, onAccount]) expectStatus(await setStatus(admin, c.id, 'cleared'), 200);
  });

  test('a Location Manager never sees or changes a cheque, whatever the role was given', async () => {
    const v = await vendor();
    const a = await receive(v, 25, shopA);
    const p = await cheque(v, 25, { receivingId: a.id, chequeDate: day() });
    const customers = await chequeInvoice(15, day());
    const mgr = await fx.locationManager(admin, srv.url, shopA, {
      payment_clearance: { view: true, edit: true }, dashboard_money: { view: true }, dashboard: { view: true }, receiving: { view: true, edit: true }, expenses: { view: true },
    });
    try {
      assert.equal((await mgr.get('/vendor-cheques')).status, 403);
      assert.equal((await mgr.get(`/vendor-cheques/${p.id}`)).status, 403);
      assert.equal((await setStatus(mgr, p.id, 'bounced')).status, 403);
      assert.equal((await mgr.post(`/payments/${customers.p.id}/deposited`, { depositedAt: day() })).status, 403);
      assert.equal((await mgr.get('/payments/pending')).status, 403);
      const r = await reminders(mgr);
      assert.deepEqual(r.items, []);
      assert.equal(r.count, 0);
      const dash = await mgr.get('/dashboard');
      if (dash.status === 200) {
        assert.deepEqual(dash.data.reminders, []);
        assert.equal(dash.data.money, undefined);
        assert.equal(dash.data.overdueExpenses, undefined);
      } else assert.equal(dash.status, 403);
      assert.deepEqual(await bill(v, a), [25, 'paid']);
    } finally {
      await mgr.restore();
      expectStatus(await setStatus(admin, p.id, 'cleared'), 200);
    }
  });
});

describe('money totals on the dashboard', () => {
  test('pending expenses, owed to vendors and customer cheques waiting follow each change', async () => {
    const before = (await dashboard(admin)).money;
    assert.ok(before, 'the admin has them');
    await addExpense({ amount: 80, dueDate: day(9) });
    const v = await vendor();
    const a = await receive(v, 500);
    const waiting = await chequeInvoice(120, day(3));
    // a wire waiting to clear is in Pending Payments, not a cheque
    const c = await fx.customer(admin);
    await fx.invoice(admin, { customer: c, product: prod, amount: 60, payment: { bank: 60, bankReference: 'W-2', bankMethod: 'wire' } });

    let m = (await dashboard(admin)).money;
    assert.equal(m.pendingExpenses.count, before.pendingExpenses.count + 1);
    assert.equal(cents(m.pendingExpenses.amount), cents(before.pendingExpenses.amount) + 8000);
    assert.equal(m.owedToVendors.vendors, before.owedToVendors.vendors + 1);
    assert.equal(cents(m.owedToVendors.amount), cents(before.owedToVendors.amount) + 50000);
    assert.equal(m.customerCheques.count, before.customerCheques.count + 1);
    assert.equal(cents(m.customerCheques.amount), cents(before.customerCheques.amount) + 12000);

    // our cheque for part of it: owed less at once; the customer's cheque deposited: still waiting
    const p = await cheque(v, 200, { receivingId: a.id });
    expectStatus(await admin.post(`/payments/${waiting.p.id}/deposited`, { depositedAt: day() }), 200);
    m = (await dashboard(admin)).money;
    assert.equal(cents(m.owedToVendors.amount), cents(before.owedToVendors.amount) + 30000);
    assert.equal(m.customerCheques.count, before.customerCheques.count + 1);

    // ours bounces: owed in full again; theirs clears: no longer waiting
    expectStatus(await setStatus(admin, p.id, 'bounced'), 200);
    expectStatus(await admin.post(`/payments/${waiting.p.id}/clear`, { clearedAt: day() }), 200);
    m = (await dashboard(admin)).money;
    assert.equal(cents(m.owedToVendors.amount), cents(before.owedToVendors.amount) + 50000);
    assert.equal(m.customerCheques.count, before.customerCheques.count);
    assert.equal(cents(m.customerCheques.amount), cents(before.customerCheques.amount));
  });

  test('credit with a vendor comes off what that vendor is owed, never off another vendor', async () => {
    const before = (await dashboard(admin)).money.owedToVendors;
    const rich = await vendor();
    await receive(rich, 10);
    expectStatus(await pay(rich, 400, { paymentMethod: 'cash' }), 200); // 390 credit
    const owed = await vendor();
    await receive(owed, 250);
    const m = (await dashboard(admin)).money.owedToVendors;
    assert.equal(m.vendors, before.vendors + 1);
    assert.equal(cents(m.amount), cents(before.amount) + 25000);
  });

  test('the totals show only with "Money totals on the dashboard"; salaries are in them only with Staff view', async () => {
    const plain = await fx.staff(admin, srv.url, { dashboard: { view: true }, expenses: { view: true }, payment_clearance: { view: true }, receiving: { view: true } });
    assert.equal((await dashboard(plain)).money, undefined);
    const allowed = await fx.staff(admin, srv.url, { dashboard: { view: true }, dashboard_money: { view: true } });
    const office = (await dashboard(admin)).money;
    const theirs = (await dashboard(allowed)).money;
    assert.deepEqual(theirs.owedToVendors, office.owedToVendors);
    assert.deepEqual(theirs.customerCheques, office.customerCheques);
    const salaries = (await expenses(admin, { status: 'due' })).expenses.filter((e) => e.isSalary);
    assert.ok(salaries.length > 0);
    assert.equal(theirs.pendingExpenses.count, office.pendingExpenses.count - salaries.length);
    assert.equal(cents(theirs.pendingExpenses.amount), cents(office.pendingExpenses.amount) - cents(salaries.reduce((a, e) => a + e.amount, 0)));
    const withStaff = await fx.staff(admin, srv.url, { dashboard: { view: true }, dashboard_money: { view: true }, staff: { view: true } });
    assert.deepEqual((await dashboard(withStaff)).money.pendingExpenses, office.pendingExpenses);
  });

  test("staff tied to a location get what their location owes vendors", async () => {
    const v = await vendor();
    const clerk = await tied(shopB, { dashboard: { view: true }, dashboard_money: { view: true } });
    const before = (await dashboard(clerk)).money.owedToVendors;
    await receive(v, 140, shopB);
    await receive(v, 999, shopA);
    const m = (await dashboard(clerk)).money.owedToVendors;
    assert.equal(cents(m.amount), cents(before.amount) + 14000);
    assert.equal(m.vendors, before.vendors + 1);
  });
});
