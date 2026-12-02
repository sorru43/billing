// Module 2: expenses + staff salaries. Categories (fixed / variable, the built-in Salaries), expenses paid or
// due with how they were paid, a receipt per expense, weekly salaries made due by the job (once per week),
// recurring expenses (once per period), paying one or many, cancelling automatic entries, who sees salaries,
// Settings → Expenses, and the Expense / Salary / Profit reports.
// Own database billing_autotest_expenses, port 3755.
import { test, before, after, describe } from 'node:test';
import assert from 'node:assert/strict';
import { startServer, Api, ADMIN, expectStatus, today, daysAgo } from '../lib/harness.js';
import * as fx from '../lib/fixtures.js';

let srv;
let admin;
let clerk; // expenses view/create/edit, no Staff view
let cats; // name -> category

// The salary week holding a day (Monday start, Friday pay: the defaults), as the server works it out.
const addDays = (day, n) => {
  const d = new Date(`${day}T00:00:00Z`);
  d.setUTCDate(d.getUTCDate() + n);
  return d.toISOString().slice(0, 10);
};
const weekOf = (day, start = 1, pay = 5) => {
  const wd = ((new Date(`${day}T00:00:00Z`).getUTCDay() + 6) % 7) + 1;
  const s = addDays(day, -((wd - start + 7) % 7));
  return { start: s, end: addDays(s, 6), payDay: addDays(s, (pay - start + 7) % 7) };
};
const PNG = Buffer.from('89504e470d0a1a0a0000000d49484452000000010000000108060000001f15c4890000000d4944415478da63f8cfc0f01f0005000201a5e1a6f60000000049454e44ae426082', 'hex');

before(async () => {
  srv = await startServer({ name: 'billing_autotest_expenses', port: 3755 });
  admin = await new Api(srv.url).login(ADMIN.email, ADMIN.password);
  clerk = await fx.staff(admin, srv.url, { expenses: { view: true, create: true, edit: true }, report_expenses: { view: true } });
  cats = Object.fromEntries((await admin.get('/expense-categories')).data.map((c) => [c.name, c]));
});
after(async () => {
  await srv?.stop();
});

const expense = (extra = {}) => ({
  categoryId: cats['Packaging'].id, title: 'Boxes', payee: 'Box Co', amount: 45.5, expenseDate: today(), status: 'paid', payMethod: 'cash', ...extra,
});
const list = async (api, q = {}) => expectStatus(await api.get('/expenses', { limit: 100, ...q }), 200, 'list').data;
const salaryRows = async (staffId) => (await list(admin, { staff: staffId, status: '' })).expenses;

describe('categories', () => {
  test('the starting categories; Salaries is fixed and can\'t be deleted or turned off', async () => {
    assert.deepEqual(Object.keys(cats).sort(), [
      'Fuel / Delivery', 'Insurance', 'Marketing', 'Office Supplies', 'Other', 'Packaging', 'Rent', 'Repairs & Maintenance', 'Salaries', 'Utilities',
    ]);
    assert.equal(cats.Salaries.isSalary, true);
    assert.equal(cats.Salaries.kind, 'fixed');
    assert.equal(cats.Rent.kind, 'fixed');
    assert.equal(cats.Marketing.kind, 'variable');
    assert.equal((await admin.del(`/expense-categories/${cats.Salaries.id}`)).status, 409);
    assert.equal((await admin.put(`/expense-categories/${cats.Salaries.id}`, { name: 'Wages', kind: 'variable' })).status, 422);
    assert.equal((await admin.put(`/expense-categories/${cats.Salaries.id}`, { name: 'Salaries', kind: 'fixed', status: false })).status, 422);
  });

  test('add, duplicate name, a used one is turned off instead of deleted', async () => {
    const c = expectStatus(await admin.post('/expense-categories', { name: 'Bank Fees', kind: 'variable' }), 201).data;
    assert.equal((await admin.post('/expense-categories', { name: ' bank fees ', kind: 'fixed' })).status, 422);
    expectStatus(await admin.post('/expenses', expense({ categoryId: c.id, title: 'Wire fee', amount: 15 })), 201);
    assert.equal((await admin.del(`/expense-categories/${c.id}`)).status, 409);
    expectStatus(await admin.put(`/expense-categories/${c.id}`, { name: 'Bank Fees', kind: 'variable', status: false }), 200);
    const off = await admin.post('/expenses', expense({ categoryId: c.id }));
    assert.equal(off.status, 422);
    assert.match(off.body.errors.categoryId, /turned off/);
    const unused = expectStatus(await admin.post('/expense-categories', { name: 'Temp Cat', kind: 'fixed' }), 201).data;
    expectStatus(await admin.del(`/expense-categories/${unused.id}`), 200);
    assert.equal((await clerk.post('/expense-categories', { name: 'Clerk Cat', kind: 'fixed' })).status, 201, 'expenses edit manages categories');
  });
});

describe('expenses', () => {
  test('a paid variable expense: number, kind copied, method; validation', async () => {
    const e = expectStatus(await clerk.post('/expenses', expense({ reference: 'R-1' })), 201).data;
    assert.match(e.expenseNumber, /^EXP_\d{6}$/);
    assert.equal(e.kind, 'variable');
    assert.equal(e.status, 'paid');
    assert.equal(e.paidDate, today());
    assert.equal(e.payMethod, 'cash');
    assert.equal(e.amount, 45.5);
    for (const bad of [{ amount: 0 }, { amount: -3 }, { amount: '' }, { title: ' ' }, { payMethod: '' }, { payMethod: 'bitcoin' }, { expenseDate: '2026-02-30' }, { categoryId: 'x' }]) {
      assert.equal((await clerk.post('/expenses', expense(bad))).status, 422, JSON.stringify(bad));
    }
    // a due one needs no method yet
    const due = expectStatus(await clerk.post('/expenses', expense({ status: 'due', payMethod: '', title: 'Tape' })), 201).data;
    assert.equal(due.status, 'due');
    assert.equal(due.paidDate, null);
  });

  test('a receipt: photo or PDF only, shown in the list, downloadable, removable', async () => {
    const e = expectStatus(await admin.post('/expenses', expense({ title: 'Fuel receipt', categoryId: cats['Fuel / Delivery'].id })), 201).data;
    const up = await fetch(`${srv.url}/api/expenses/${e.id}/attachment`, {
      method: 'PUT', body: PNG, headers: { 'Content-Type': 'image/png', 'X-Requested-With': 'XMLHttpRequest', 'X-File-Name': 'fuel.png', Cookie: admin.cookie },
    });
    assert.equal(up.status, 200);
    const bad = await fetch(`${srv.url}/api/expenses/${e.id}/attachment`, {
      method: 'PUT', body: Buffer.from('<svg></svg>'), headers: { 'Content-Type': 'image/svg+xml', 'X-Requested-With': 'XMLHttpRequest', Cookie: admin.cookie },
    });
    assert.equal(bad.status, 422);
    const row = (await list(admin, { search: e.expenseNumber })).expenses[0];
    assert.deepEqual(row.attachment, { name: 'fuel.png', mime: 'image/png', size: PNG.length });
    const got = await fetch(`${srv.url}/api/expenses/${e.id}/attachment`, { headers: { Cookie: admin.cookie } });
    assert.equal(got.headers.get('content-type'), 'image/png');
    assert.deepEqual(Buffer.from(await got.arrayBuffer()), PNG);
    expectStatus(await admin.del(`/expenses/${e.id}/attachment`), 200);
    assert.equal((await list(admin, { search: e.expenseNumber })).expenses[0].attachment, null);
  });

  test('list: tabs, filters, totals and the cards', async () => {
    const c = expectStatus(await admin.post('/expense-categories', { name: 'Filter Cat', kind: 'fixed' }), 201).data;
    const a = expectStatus(await admin.post('/expenses', expense({ categoryId: c.id, title: 'Filter A', amount: 100, payMethod: 'check' })), 201).data;
    expectStatus(await admin.post('/expenses', expense({ categoryId: c.id, title: 'Filter B', amount: 50, status: 'due', payMethod: '', expenseDate: daysAgo(40) })), 201);
    const all = await list(admin, { category: c.id });
    assert.equal(all.expenses.length, 2);
    assert.deepEqual(all.totals, { total: 150, fixed: 150, variable: 0 });
    assert.deepEqual((await list(admin, { category: c.id, status: 'due' })).expenses.map((x) => x.title), ['Filter B']);
    assert.deepEqual((await list(admin, { category: c.id, method: 'check' })).expenses.map((x) => x.id), [a.id]);
    assert.deepEqual((await list(admin, { category: c.id, from: daysAgo(1) })).expenses.map((x) => x.id), [a.id]);
    assert.deepEqual((await list(admin, { kind: 'variable', category: c.id })).expenses, []);
    const cards = (await list(admin)).cards;
    assert.ok(cards.dueNow >= 50 && cards.dueCount >= 1, JSON.stringify(cards));
    assert.equal(cards.week.start, weekOf(today()).start);
  });

  test('pay one; pay many at once; delete a manual one', async () => {
    const d1 = expectStatus(await admin.post('/expenses', expense({ status: 'due', payMethod: '', title: 'Due one', amount: 10 })), 201).data;
    const d2 = expectStatus(await admin.post('/expenses', expense({ status: 'due', payMethod: '', title: 'Due two', amount: 20 })), 201).data;
    const d3 = expectStatus(await admin.post('/expenses', expense({ status: 'due', payMethod: '', title: 'Due three', amount: 30 })), 201).data;
    const p = expectStatus(await admin.post(`/expenses/${d1.id}/pay`, { paidDate: today(), method: 'zelle', reference: 'Z-9' }), 200).data;
    assert.deepEqual([p.status, p.payMethod, p.reference], ['paid', 'zelle', 'Z-9']);
    assert.equal((await admin.post(`/expenses/${d1.id}/pay`, { paidDate: today(), method: 'cash' })).status, 422, 'already paid');
    const bulk = expectStatus(await admin.post('/expenses/pay-bulk', { ids: [d1.id, d2.id, d3.id], paidDate: today(), method: 'cash' }), 200).data;
    assert.deepEqual(bulk, { paid: 2, total: 50, skipped: 1 });
    expectStatus(await admin.del(`/expenses/${d3.id}`), 200);
    assert.equal((await admin.get(`/expenses/${d3.id}`)).status, 404);
  });
});

describe('staff and weekly salaries', () => {
  test('a $700/week staff member: one due salary this week, only one however often the job runs; pay it in cash', async () => {
    const s = expectStatus(await admin.post('/staff', { name: 'Ana Weekly', weeklySalary: 700, payMethod: 'cash' }), 201).data;
    let rows = await salaryRows(s.id);
    assert.equal(rows.length, 1);
    const w = weekOf(today());
    const e = rows[0];
    assert.equal(e.status, 'due');
    assert.equal(e.amount, 700);
    assert.equal(e.categoryId, cats.Salaries.id);
    assert.equal(e.kind, 'fixed');
    assert.equal(e.periodStart, w.start);
    assert.equal(e.periodEnd, w.end);
    assert.equal(e.expenseDate, w.payDay);
    assert.match(e.title, /^Salary – Ana Weekly – week /);
    await list(admin);
    await list(admin);
    expectStatus(await admin.put(`/staff/${s.id}`, { name: 'Ana Weekly', weeklySalary: 750, payMethod: 'cash' }), 200);
    rows = await salaryRows(s.id);
    assert.equal(rows.length, 1, 'still one');
    assert.equal(rows[0].amount, 700, 'a new salary counts from the next week');
    expectStatus(await admin.post(`/expenses/${e.id}/pay`, { paidDate: today(), method: 'cash' }), 200);
    const rep = expectStatus(await admin.get('/reports/view', { type: 'expenses', from: w.start, until: w.end }), 200).data;
    const row = rep.rows.find((r) => r.number === e.expenseNumber);
    assert.deepEqual([row.category, row.method, row.amount], ['Salaries (Fixed)', 'Cash', '$700.00']);
    assert.ok(rep.summary.some((x) => x.label === 'By Cash'));
    const one = expectStatus(await admin.get(`/staff/${s.id}`), 200).data;
    assert.equal(one.paidTotal, 700);
    assert.equal(one.entries.length, 1);
  });

  test('no salary for someone inactive, starting next week, gone before this week, or at 0', async () => {
    const w = weekOf(today());
    const cases = [
      { name: 'Off Staff', weeklySalary: 500, status: false },
      { name: 'Later Staff', weeklySalary: 500, startDate: addDays(w.end, 1) },
      { name: 'Gone Staff', weeklySalary: 500, startDate: addDays(w.start, -30), endDate: addDays(w.start, -1) },
      { name: 'Unpaid Staff', weeklySalary: 0 },
    ];
    for (const c of cases) {
      const s = expectStatus(await admin.post('/staff', c), 201).data;
      assert.equal((await salaryRows(s.id)).length, 0, c.name);
    }
    // leaving within this week still gets this week
    const s = expectStatus(await admin.post('/staff', { name: 'Leaving Staff', weeklySalary: 300, startDate: addDays(w.start, -30), endDate: w.start }), 201).data;
    assert.equal((await salaryRows(s.id)).length, 1);
  });

  test('cancelling an automatic entry keeps it cancelled (not made again); staff with entries are not deleted', async () => {
    const s = expectStatus(await admin.post('/staff', { name: 'Cancel Staff', weeklySalary: 200 }), 201).data;
    const [e] = await salaryRows(s.id);
    const r = expectStatus(await admin.del(`/expenses/${e.id}`), 200);
    assert.match(r.message, /cancelled/);
    await list(admin);
    const rows = (await list(admin, { staff: s.id, status: 'cancelled' })).expenses;
    assert.equal(rows.length, 1);
    assert.equal((await list(admin, { staff: s.id })).expenses.length, 0, 'not made again');
    assert.equal((await admin.put(`/expenses/${e.id}`, expense({ categoryId: cats.Salaries.id }))).status, 422, 'cancelled stays');
    assert.equal((await admin.del(`/staff/${s.id}`)).status, 409);
    const fresh = expectStatus(await admin.post('/staff', { name: 'Never Paid', weeklySalary: 0 }), 201).data;
    expectStatus(await admin.del(`/staff/${fresh.id}`), 200);
  });

  test('salaries are hidden from roles without Staff view', async () => {
    const s = expectStatus(await admin.post('/staff', { name: 'Hidden Salary', weeklySalary: 900 }), 201).data;
    const [e] = await salaryRows(s.id);
    const mine = await list(clerk, { status: '' });
    assert.ok(!mine.expenses.some((x) => x.isSalary), 'no salary rows');
    assert.equal((await clerk.get(`/expenses/${e.id}`)).status, 404);
    assert.equal((await clerk.post(`/expenses/${e.id}/pay`, { paidDate: today(), method: 'cash' })).status, 404);
    const bulk = expectStatus(await clerk.post('/expenses/pay-bulk', { ids: [e.id], paidDate: today(), method: 'cash' }), 200).data;
    assert.equal(bulk.paid, 0);
    assert.equal((await clerk.post('/expenses', expense({ categoryId: cats.Salaries.id }))).status, 403);
    assert.equal((await clerk.get('/staff')).status, 403);
    assert.equal((await clerk.get('/reports/view', { type: 'salaries' })).status, 403);
    const rep = expectStatus(await clerk.get('/reports/view', { type: 'expenses' }), 200).data;
    assert.ok(!rep.rows.some((r) => r.category.startsWith('Salaries')), 'no salary lines in their expense report');
    assert.equal((await clerk.get('/reports/view', { type: 'profit' })).status, 403, 'owner only');
  });

  test('Settings → Expenses: week start and pay day; the salary report', async () => {
    assert.deepEqual((await clerk.get('/settings/expenses')).data, { salaryWeekStart: 1, salaryPayDay: 5 });
    for (const bad of [{ salaryWeekStart: 0 }, { salaryPayDay: 8 }, { salaryPayDay: '' }, { salaryWeekStart: 2.5 }]) {
      assert.equal((await admin.put('/settings/expenses', bad)).status, 422, JSON.stringify(bad));
    }
    assert.equal((await clerk.put('/settings/expenses', { salaryPayDay: 4 })).status, 403);
    expectStatus(await admin.put('/settings/expenses', { salaryPayDay: 4 }), 200);
    assert.deepEqual((await admin.get('/settings/expenses')).data, { salaryWeekStart: 1, salaryPayDay: 4 });
    expectStatus(await admin.put('/settings/expenses', { salaryPayDay: 5 }), 200);
    const rep = expectStatus(await admin.get('/reports/view', { type: 'salaries' }), 200).data;
    assert.ok(rep.rows.some((r) => r.staff === 'Ana Weekly' && r.status === 'Paid'));
    assert.ok(rep.rows.some((r) => r.staff === 'Hidden Salary' && r.status === 'Due'));
  });
});

describe('recurring expenses', () => {
  test('rent $3,000 monthly: one due entry this month, never two', async () => {
    const t = expectStatus(await admin.post('/recurring-expenses', {
      categoryId: cats.Rent.id, title: 'Warehouse rent', payee: 'Landlord', amount: 3000, frequency: 'monthly', dayOfPeriod: 1, payMethod: 'ach', startDate: daysAgo(90),
    }), 201).data;
    await list(admin);
    await list(admin);
    const rows = (await list(admin, { search: 'Warehouse rent' })).expenses;
    assert.equal(rows.length, 1);
    const r = rows[0];
    assert.equal(r.amount, 3000);
    assert.equal(r.status, 'due');
    assert.equal(r.recurringId, t.id);
    assert.equal(r.payMethod, 'ach');
    assert.equal(r.expenseDate, `${today().slice(0, 7)}-01`);
    assert.equal(r.periodStart, `${today().slice(0, 7)}-01`);
    assert.equal(r.kind, 'fixed');
    const listed = (await admin.get('/recurring-expenses')).data.find((x) => x.id === t.id);
    assert.equal(listed.lastDate, r.expenseDate);
  });

  test('weekly and yearly; not before it starts or after it ends; validation; no salary category', async () => {
    const w = weekOf(today());
    const weekly = expectStatus(await admin.post('/recurring-expenses', {
      categoryId: cats['Fuel / Delivery'].id, title: 'Van fuel', amount: 80, frequency: 'weekly', dayOfPeriod: 3, startDate: daysAgo(30),
    }), 201).data;
    const [wr] = (await list(admin, { search: 'Van fuel' })).expenses;
    assert.equal(wr.periodStart, w.start);
    assert.equal(wr.expenseDate, addDays(w.start, 2), 'Wednesday');
    assert.equal(wr.recurringId, weekly.id);
    expectStatus(await admin.post('/recurring-expenses', {
      categoryId: cats.Insurance.id, title: 'Store insurance', amount: 1200, frequency: 'yearly', dayOfPeriod: 15, startDate: `${today().slice(0, 4)}-03-01`,
    }), 201);
    const [yr] = (await list(admin, { search: 'Store insurance' })).expenses;
    assert.equal(yr.expenseDate, `${today().slice(0, 4)}-03-15`);
    expectStatus(await admin.post('/recurring-expenses', {
      categoryId: cats.Utilities.id, title: 'Future power', amount: 99, frequency: 'monthly', dayOfPeriod: 5, startDate: daysAgo(-60),
    }), 201);
    assert.equal((await list(admin, { search: 'Future power' })).expenses.length, 0);
    expectStatus(await admin.post('/recurring-expenses', {
      categoryId: cats.Utilities.id, title: 'Ended water', amount: 40, frequency: 'monthly', dayOfPeriod: 5, startDate: daysAgo(200), endDate: daysAgo(70),
    }), 201);
    assert.equal((await list(admin, { search: 'Ended water' })).expenses.length, 0);
    const base = { categoryId: cats.Rent.id, title: 'X', amount: 10, frequency: 'weekly', dayOfPeriod: 1, startDate: today() };
    for (const bad of [{ dayOfPeriod: 8 }, { frequency: 'daily' }, { amount: 0 }, { endDate: daysAgo(5) }, { categoryId: cats.Salaries.id }]) {
      assert.equal((await admin.post('/recurring-expenses', { ...base, ...bad })).status, 422, JSON.stringify(bad));
    }
    assert.equal((await admin.post('/recurring-expenses', { ...base, frequency: 'monthly', dayOfPeriod: 29 })).status, 422);
  });
});

describe('reports', () => {
  test('profit snapshot (admin): sales − refunds − paid expenses', async () => {
    const p = await fx.product(admin, { name: 'Profit Widget', price: 1000, quantity: 10 });
    await fx.invoice(admin, { walkInName: 'Profit Buyer', product: p, amount: 1000, invoiceDate: today() });
    const rep = expectStatus(await admin.get('/reports/view', { type: 'profit', from: today(), until: today() }), 200).data;
    const sales = Number(rep.summary[0].value.replace(/[$,]/g, ''));
    const spent = Number(rep.summary[1].value.replace(/[$,]/g, ''));
    const profit = Number(rep.summary[2].value.replace(/[$,]/g, ''));
    assert.ok(sales >= 1000);
    assert.equal(Math.round((sales - spent - profit) * 100) / 100, 0, 'no refunds today');
    assert.match(rep.subtitle, /stock bought not taken off/);
  });
});

describe('a period is never paid twice', () => {
  test('moving the week start day adds no second salary or weekly expense', async () => {
    const s = expectStatus(await admin.post('/staff', { name: 'Week Mover', weeklySalary: 410 }), 201).data;
    expectStatus(await admin.post('/recurring-expenses', {
      categoryId: cats['Fuel / Delivery'].id, title: 'Mover fuel', amount: 25, frequency: 'weekly', dayOfPeriod: 1, startDate: daysAgo(30),
    }), 201);
    const wd = ((new Date(`${today()}T00:00:00Z`).getUTCDay() + 6) % 7) + 1;
    expectStatus(await admin.put('/settings/expenses', { salaryWeekStart: wd === 1 ? 2 : wd }), 200);
    try {
      await list(admin);
      assert.equal((await salaryRows(s.id)).length, 1);
      assert.equal((await list(admin, { search: 'Mover fuel' })).expenses.length, 1);
    } finally {
      expectStatus(await admin.put('/settings/expenses', { salaryWeekStart: 1 }), 200);
    }
  });

  test("a salary paid by hand this week stops the automatic one", async () => {
    const s = expectStatus(await admin.post('/staff', { name: 'Paid By Hand', weeklySalary: 520, status: false }), 201).data;
    expectStatus(await admin.post('/expenses', expense({ categoryId: cats.Salaries.id, staffId: s.id, title: 'Salary paid early', amount: 520 })), 201);
    expectStatus(await admin.put(`/staff/${s.id}`, { name: 'Paid By Hand', weeklySalary: 520, status: true }), 200);
    const rows = await salaryRows(s.id);
    assert.deepEqual(rows.map((x) => x.title), ['Salary paid early']);
  });

  test('a recurring expense that ends before its due day is not made', async () => {
    const month = today().slice(0, 7);
    expectStatus(await admin.post('/recurring-expenses', {
      categoryId: cats.Rent.id, title: 'Lease ending', amount: 900, frequency: 'monthly', dayOfPeriod: 28, startDate: daysAgo(120), endDate: `${month}-01`,
    }), 201);
    assert.equal((await list(admin, { search: 'Lease ending', status: '' })).expenses.length, 0);
  });
});

describe('staff details', () => {
  test("an end date before the start date kept from before is refused", async () => {
    const s = expectStatus(await admin.post('/staff', { name: 'Date Check', weeklySalary: 0, startDate: daysAgo(10) }), 201).data;
    const r = await admin.put(`/staff/${s.id}`, { name: 'Date Check', weeklySalary: 0, endDate: daysAgo(20) });
    assert.equal(r.status, 422);
    assert.match(r.body.errors.endDate, /before the start date/);
  });

  test('how many salaries were paid is hidden without Staff view', async () => {
    const mine = (await clerk.get('/expense-categories')).data.find((c) => c.isSalary);
    const theirs = (await admin.get('/expense-categories')).data.find((c) => c.isSalary);
    assert.equal(mine.expenseCount, 0);
    assert.ok(theirs.expenseCount > 0);
  });
});
