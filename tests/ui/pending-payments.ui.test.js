// Pending payments and post-dated cheques (REQ-13) in a headless browser: the expense Pending tab with due
// dates and what is overdue, a vendor's Pending tab (bills not fully paid, our cheques not cleared), a
// cheque's status changed from the vendor page and from Vendor Cheques, a customer's cheque marked
// Deposited, and the reminders on the dashboard and the bell.
// Own database and port: billing_autotest_pending_ui on 3732.
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { startServer, Api, ADMIN, expectStatus, today, daysAgo } from '../lib/harness.js';
import * as fx from '../lib/fixtures.js';
import { launch, newPage, loginUI, shot, toast } from '../lib/browser.js';

let srv;
let api;
let browser;
let page; // admin
let prod;
let bought; // what receivings buy: a receiving sets its product's cost, and `prod` must stay sellable at any price
let cats;
let main;
const ahead = (n) => daysAgo(-n);

before(async () => {
  srv = await startServer({ name: 'billing_autotest_pending_ui', port: 3732 });
  api = await new Api(srv.url).login(ADMIN.email, ADMIN.password);
  prod = await fx.product(api, { price: 10, quantity: 100000 });
  bought = await fx.product(api, { price: 10, quantity: 0 });
  cats = Object.fromEntries((await api.get('/expense-categories')).data.map((c) => [c.name, c]));
  main = (await api.get('/locations/options')).data.find((l) => l.isDefault);
  browser = await launch();
  page = await newPage(browser);
  await loginUI(page, srv.url, ADMIN.email, ADMIN.password);
  page.on('dialog', (d) => d.accept());
});
after(async () => {
  await browser?.close();
  await srv?.stop();
});

const go = (p, pg = page) => pg.goto(`${srv.url}${p}`);
const noProblems = (p = page) => assert.deepEqual(p.problems, [], 'no console errors or page errors');
const row = (scope, text) => scope.locator('tbody tr', { hasText: text });
const vendor = async (name) => expectStatus(await api.post('/vendors', { name }), 201, 'vendor').data;
const receive = async (v, cost) => expectStatus(await api.post('/receivings', {
  vendorId: v.id, vendorName: v.name, receivedDate: daysAgo(3), priceRule: 'none', locationId: main.id, items: [{ productId: bought.id, quantity: 1, cost }],
}), 201, 'receiving').data;
const cheque = async (v, amount, extra = {}) => expectStatus(await api.post(`/vendors/${v.id}/payments`, {
  amount, paymentMethod: 'check', paymentDate: daysAgo(2), ...extra,
}), 200, 'vendor cheque').data.payment;
const staffPage = async (rights) => {
  const s = await fx.staff(api, srv.url, rights);
  const p = await newPage(browser);
  await loginUI(p, srv.url, s.username, s.password);
  return p;
};

test('Add Expense as Not paid asks for a due date; the Pending tab lists it with that date', async () => {
  await go('/admin/expenses');
  await page.getByRole('button', { name: 'Add Expense' }).click();
  const form = page.getByTestId('expense-form');
  await form.getByLabel('Category').selectOption({ label: 'Packaging' });
  await form.getByLabel('Amount').fill('88');
  await form.getByLabel('What for').fill('Pallet wrap UI');
  assert.equal(await form.locator('#ex-due').count(), 0, 'a paid expense has no due date');
  await form.getByRole('radio', { name: 'Not paid' }).check();
  await form.locator('#ex-due').fill(ahead(6));
  await shot(page, 'pend-01-expense-not-paid');
  await form.getByRole('button', { name: /Create|Save/ }).click();
  await toast(page, /Expense EXP_\d+ saved/);
  await page.getByTestId('expense-tab-due').click();
  assert.equal((await page.getByTestId('expense-tab-due').innerText()).trim(), 'Pending');
  const r = row(page, 'Pallet wrap UI');
  await r.waitFor();
  assert.equal((await r.getByTestId('expense-status').innerText()).trim().toLowerCase(), 'due');
  assert.match(await r.getByTestId('expense-due-date').innerText(), /^due \d{2} \w{3} \d{4}$/);
  const saved = (await api.get('/expenses', { search: 'Pallet wrap UI' })).data.expenses[0];
  assert.equal(saved.dueDate, ahead(6));
  noProblems();
});

test('Pending tab: an expense past its due date reads overdue, counts on the Overdue card, and "Overdue only" keeps it alone', async () => {
  expectStatus(await api.post('/expenses', { categoryId: cats.Other.id, title: 'Late bill UI', amount: 61.5, expenseDate: daysAgo(12), status: 'due', dueDate: daysAgo(4) }), 201);
  expectStatus(await api.post('/expenses', { categoryId: cats.Other.id, title: 'Coming bill UI', amount: 20, expenseDate: daysAgo(1), status: 'due', dueDate: ahead(2) }), 201);
  await go('/admin/expenses?status=due');
  const late = row(page, 'Late bill UI');
  await late.waitFor();
  assert.equal((await late.getByTestId('expense-status').innerText()).trim().toLowerCase(), 'overdue');
  assert.equal((await row(page, 'Coming bill UI').getByTestId('expense-status').innerText()).trim().toLowerCase(), 'due');
  assert.match(await page.getByTestId('expense-cards').innerText(), /Overdue\s*\$61\.50\s*1 past the due date/i);
  const titles = await page.locator('tbody tr').evaluateAll((trs) => trs.map((tr) => tr.innerText));
  assert.ok(titles.findIndex((t) => t.includes('Late bill UI')) < titles.findIndex((t) => t.includes('Coming bill UI')), 'soonest due date first');
  await page.getByLabel('Overdue only').click();
  await page.waitForFunction(() => ![...document.querySelectorAll('tbody tr')].some((tr) => tr.innerText.includes('Coming bill UI')));
  await late.waitFor();
  await shot(page, 'pend-02-expense-overdue');

  // paid later, with its date and how: off the Pending tab
  await late.getByRole('checkbox').check();
  await page.getByRole('button', { name: /Pay selected \(1\)/ }).click();
  const pay = page.getByTestId('pay-expenses');
  await pay.getByRole('radio', { name: 'Cash' }).click();
  await pay.getByRole('button', { name: /Pay \$61\.50/ }).click();
  await toast(page, /paid/);
  await page.waitForFunction(() => ![...document.querySelectorAll('tbody tr')].some((tr) => tr.innerText.includes('Late bill UI')));
  noProblems();
});

test('Pay Vendor by cheque asks for the date on the cheque; the vendor Pending tab shows the bills still owed and the cheque', async () => {
  const v = await vendor('Pending Tab Vendor UI');
  const a = await receive(v, 100);
  const b = await receive(v, 60);
  await go(`/admin/vendors/${v.id}`);
  await page.getByRole('button', { name: /^Pending \(2\)/ }).waitFor();
  await page.getByRole('button', { name: /^Pay Vendor/ }).click();
  assert.equal(await page.getByRole('radio', { name: 'Check' }).getAttribute('aria-checked'), 'true');
  await page.getByTestId('vendor-cheque-fields').waitFor();
  assert.match(await page.getByTestId('vendor-cheque-fields').innerText(), /stays Pending until it is marked cleared/);
  await page.getByPlaceholder('0.00').fill('130');
  await page.locator('#vendor-cheque-date').fill(ahead(5));
  await shot(page, 'pend-03-pay-vendor-cheque');
  await page.getByRole('button', { name: /Confirm Payment/ }).click();
  await toast(page, /the cheque stays pending until it clears/);

  // one bill paid in full, one part paid, and the cheque that did it: 1 bill + 1 cheque
  await page.getByRole('button', { name: /^Pending \(2\)/ }).waitFor();
  const bills = page.getByTestId('vendor-bills');
  await row(bills, b.receivingNumber).waitFor();
  assert.equal(await row(bills, a.receivingNumber).count(), 0, 'the bill paid in full left Pending');
  assert.match(await row(bills, b.receivingNumber).innerText(), /\$60\.00\s*\$30\.00\s*\$30\.00\s*partial/i);
  const cheques = page.getByTestId('vendor-pending-cheques');
  assert.match(await cheques.innerText(), /Our cheques not cleared yet \(1 · \$130\.00\)/);
  assert.equal((await cheques.getByTestId('cheque-status').innerText()).trim().toLowerCase(), 'pending');
  await shot(page, 'pend-04-vendor-pending-tab');
  const saved = (await api.get(`/vendors/${v.id}/statement`)).data.pendingCheques[0];
  assert.equal(saved.chequeDate, ahead(5));
  noProblems();
});

test("vendor Pending tab: Mark Deposited, then Mark Bounced puts the cheque's amount back as owed", async () => {
  const v = await vendor('Bounce Vendor UI');
  const a = await receive(v, 75);
  await cheque(v, 75, { receivingId: a.id, reference: 'VB-501' });
  await go(`/admin/vendors/${v.id}`);
  const cheques = page.getByTestId('vendor-pending-cheques');
  const r = row(cheques, 'VB-501');
  await r.waitFor();
  assert.match(await page.getByTestId('vendor-bills').innerText(), /Nothing owed to this vendor/);
  assert.match(await r.innerText(), /can be deposited/);

  await r.getByRole('button', { name: 'Mark Deposited' }).click();
  let modal = page.getByTestId('cheque-status-modal');
  assert.match(await modal.innerText(), /Bounce Vendor UI · \$75\.00 · #VB-501/);
  await modal.getByRole('button', { name: 'Mark Deposited' }).click();
  await toast(page, /VPAY_\d+ marked deposited/);
  await r.getByRole('button', { name: 'Back to Pending' }).waitFor();
  assert.match((await r.getByTestId('cheque-status').innerText()).toLowerCase(), /^deposited\s+\d{2} \w{3} \d{4} · test admin/);

  await r.getByRole('button', { name: 'Mark Bounced' }).click();
  modal = page.getByTestId('cheque-status-modal');
  assert.match(await modal.innerText(), /owed to the vendor again/);
  await modal.getByLabel('Reason').fill('Insufficient funds');
  await shot(page, 'pend-05-cheque-bounce');
  await modal.getByRole('button', { name: 'Mark Bounced' }).click();
  await toast(page, new RegExp(`marked bounced: owed again on ${a.receivingNumber} \\(75\\.00\\)`));
  await row(page.getByTestId('vendor-bills'), a.receivingNumber).waitFor();
  assert.match(await row(page.getByTestId('vendor-bills'), a.receivingNumber).innerText(), /\$75\.00\s*\$0\.00\s*\$75\.00\s*unpaid/i);
  assert.match(await cheques.innerText(), /No cheque to this vendor is waiting to clear/);
  await page.getByRole('button', { name: /^Payments \(/ }).click();
  const paid = row(page, 'VB-501');
  await paid.waitFor();
  assert.match(await paid.innerText(), /bounced/i);
  noProblems();
});

test("Vendor Cheques: every vendor's cheques not cleared, the ones that can be deposited today, Mark Cleared", async () => {
  const v = await vendor('Cheque List Vendor UI');
  await receive(v, 900);
  await cheque(v, 200, { reference: 'VL-TODAY', chequeDate: today() });
  await cheque(v, 300, { reference: 'VL-LATER', chequeDate: ahead(8) });
  await go('/admin/vendor-cheques?search=VL-');
  const table = page.getByTestId('vendor-cheques');
  await row(table, 'VL-TODAY').waitFor();
  await row(table, 'VL-LATER').waitFor();
  assert.match(await page.getByTestId('vendor-cheques-total').innerText(), /Shown: \$500\.00\s*\(2 cheques\)/);
  assert.match(await row(table, 'VL-TODAY').innerText(), /Cheque List Vendor UI/);
  assert.doesNotMatch(await row(table, 'VL-LATER').innerText(), /can be deposited/);

  await page.getByRole('button', { name: /Can be deposited today/ }).click();
  await page.waitForFunction(() => ![...document.querySelectorAll('tbody tr')].some((tr) => tr.innerText.includes('VL-LATER')));
  await row(table, 'VL-TODAY').waitFor();
  await shot(page, 'pend-06-vendor-cheques');

  await row(table, 'VL-TODAY').getByRole('button', { name: 'Mark Cleared' }).click();
  await page.getByTestId('cheque-status-modal').getByRole('button', { name: 'Mark Cleared' }).click();
  await toast(page, /VPAY_\d+ marked cleared/);
  await page.waitForFunction(() => ![...document.querySelectorAll('tbody tr')].some((tr) => tr.innerText.includes('VL-TODAY')));
  await go('/admin/vendor-cheques?search=VL-&status=cleared');
  const cleared = row(page.getByTestId('vendor-cheques'), 'VL-TODAY');
  await cleared.waitFor();
  assert.equal(await cleared.getByRole('button', { name: 'Mark Cleared' }).count(), 0);
  await cleared.getByRole('button', { name: 'Mark Bounced (Admin)' }).waitFor();
  noProblems();
});

test('Vendor Cheques with view only: the list, no buttons to change a status', async () => {
  const viewer = await staffPage({ payment_clearance: { view: true } });
  try {
    await go('/admin/vendor-cheques?search=VL-', viewer);
    const r = row(viewer.getByTestId('vendor-cheques'), 'VL-LATER');
    await r.waitFor();
    assert.equal(await r.getByRole('button').count(), 0);
    noProblems(viewer);
  } finally {
    await viewer.context().close();
  }
});

test("a customer's cheque marked deposited reads Deposited, stays on Pending Payments and keeps the invoice unpaid", async () => {
  const c = await fx.customer(api, { name: 'Deposited Customer UI' });
  const inv = await fx.invoice(api, { customer: c, product: prod, amount: 300, payment: { check: 300, checkNumber: 'DEP-900', checkDate: today() } });
  await go('/admin/payments/pending?toDeposit=1');
  const r = page.getByTestId('pending-table').locator('tbody tr', { hasText: 'DEP-900' });
  await r.waitFor();
  assert.ok(await page.getByLabel('To deposit today').isChecked());
  await r.getByRole('button', { name: 'Mark Deposited' }).click();
  await page.getByTestId('deposit-modal').getByRole('button', { name: 'Mark Deposited' }).click();
  await toast(page, /deposited/);
  // no longer a cheque to take to the bank, still waiting to clear
  await page.waitForFunction(() => ![...document.querySelectorAll('tbody tr')].some((tr) => tr.innerText.includes('DEP-900')));
  await page.getByLabel('To deposit today').click();
  await r.waitFor();
  assert.match(await r.innerText(), /deposited \d{2} \w{3} \d{4}/);
  await r.getByRole('button', { name: 'Mark Cleared' }).waitFor();
  await shot(page, 'pend-07-customer-deposited');
  await go(`/admin/invoices/view/${inv.id}`);
  await page.getByText('DEP-900').first().waitFor();
  const full = await fx.getInvoice(api, inv.id);
  assert.equal(full.status, 'unpaid');
  assert.equal(full.payments[0].status, 'deposited');
  await go('/admin/payments?status=deposited&search=DEP-900');
  const hist = page.locator('tbody tr', { hasText: 'DEP-900' });
  await hist.waitFor();
  assert.match(await hist.innerText(), /Deposited\s*\(deposited \d{2} \w{3} \d{4}\)/);
  noProblems();
});

test('dashboard and bell: cheques to deposit today and cheques vendors can bank, each opening its list; the count follows a change', async () => {
  const before = (await api.get('/reminders')).data;
  const c = await fx.customer(api, { name: 'Bell Customer UI' });
  await fx.invoice(api, { customer: c, product: prod, amount: 410.25, payment: { check: 410.25, checkNumber: 'BELL-1', checkDate: today() } });
  await fx.invoice(api, { customer: c, product: prod, amount: 50, payment: { check: 50, checkNumber: 'BELL-LATER', checkDate: ahead(3) } });
  const v = await vendor('Bell Vendor UI');
  await receive(v, 500);
  await cheque(v, 120, { reference: 'VBELL-1', chequeDate: today() });
  const now = (await api.get('/reminders')).data;
  assert.equal(now.count, before.count + 2);
  const [mine, theirs] = ['customer_cheques', 'vendor_cheques'].map((t) => now.items.find((i) => i.type === t));

  await go('/admin/dashboard');
  const dash = page.getByTestId('dash-reminders');
  await dash.waitFor();
  assert.equal((await dash.getByTestId('reminder-customer_cheques').innerText()).includes(mine.text), true);
  assert.match(mine.text, /^\d+ cheques? to deposit today \(\$[\d,]+\.\d{2}\)$/);
  assert.equal((await dash.getByTestId('reminder-vendor_cheques').innerText()).includes(theirs.text), true);
  assert.match(theirs.text, /^\d+ cheques? \(\$[\d,]+\.\d{2}\) can be deposited today$/);
  assert.equal((await page.getByTestId('reminder-count').innerText()).trim(), String(now.count));
  await shot(page, 'pend-08-dashboard');

  await page.getByTestId('reminder-bell').click();
  const list = page.getByTestId('reminder-list');
  await list.waitFor();
  assert.match(await list.innerText(), /Cheques from customers[\s\S]*Our cheques to vendors/i);
  await shot(page, 'pend-09-bell');
  await list.getByTestId('reminder-vendor_cheques').click();
  await page.waitForURL(/\/admin\/vendor-cheques\?due=1/);
  const due = row(page.getByTestId('vendor-cheques'), 'VBELL-1');
  await due.waitFor();

  // cleared: one fewer on the bell without reloading the page
  await due.getByRole('button', { name: 'Mark Cleared' }).click();
  await page.getByTestId('cheque-status-modal').getByRole('button', { name: 'Mark Cleared' }).click();
  await toast(page, /marked cleared/);
  await page.waitForFunction((n) => document.querySelector('[data-testid="reminder-count"]')?.innerText.trim() === n, String(now.count - 1));

  await page.getByTestId('reminder-bell').click();
  await page.getByTestId('reminder-list').getByTestId('reminder-customer_cheques').click();
  await page.waitForURL(/\/admin\/payments\/pending\?toDeposit=1/);
  const table = page.getByTestId('pending-table');
  await table.locator('tbody tr', { hasText: 'BELL-1' }).waitFor();
  assert.equal(await table.locator('tbody tr', { hasText: 'BELL-LATER' }).count(), 0, 'a post-dated cheque is not due yet');
  noProblems();
});

test('dashboard: Money waiting shows pending expenses, owed to vendors and customer cheques waiting; overdue expenses are flagged', async () => {
  expectStatus(await api.post('/expenses', { categoryId: cats.Other.id, title: 'Dash late UI', amount: 33, expenseDate: daysAgo(9), status: 'due', dueDate: daysAgo(2) }), 201);
  const d = (await api.get('/dashboard')).data;
  const usd = (n) => `$${n.toLocaleString('en-US', { minimumFractionDigits: 2, maximumFractionDigits: 2 })}`;
  await go('/admin/dashboard');
  const money = page.getByTestId('dash-money');
  await money.waitFor();
  const text = (await money.innerText()).replace(/\s+/g, ' ');
  assert.ok(text.includes(`Pending expenses ${usd(d.money.pendingExpenses.amount)} · ${d.money.pendingExpenses.count}`), text);
  assert.ok(text.includes(`Owed to vendors ${usd(d.money.owedToVendors.amount)} · ${d.money.owedToVendors.vendors}`), text);
  assert.ok(text.includes(`Customer cheques waiting ${usd(d.money.customerCheques.amount)} · ${d.money.customerCheques.count}`), text);
  assert.ok(d.money.owedToVendors.amount > 0 && d.money.customerCheques.count > 0 && d.money.pendingExpenses.count > 0, 'real figures, not zeros');
  const overdue = page.getByTestId('dash-overdue');
  assert.ok((await overdue.innerText()).replace(/\s+/g, ' ').includes(usd(d.overdueExpenses.amount)));
  await shot(page, 'pend-10-dashboard-money');
  await overdue.click();
  await page.waitForURL(/\/admin\/expenses\?status=due&overdue=1/);
  await row(page, 'Dash late UI').waitFor();
  noProblems();
});

test('without the rights: no Money waiting, no reminders, no bell, no Vendor Cheques in the menu', async () => {
  const plain = await staffPage({ dashboard: { view: true }, products: { view: true } });
  try {
    await go('/admin/dashboard', plain);
    await plain.getByRole('heading', { name: /Dashboard/i }).first().waitFor();
    await plain.waitForLoadState('networkidle');
    for (const id of ['dash-money', 'dash-reminders', 'dash-overdue', 'reminder-bell']) assert.equal(await plain.getByTestId(id).count(), 0, id);
    assert.equal(await plain.getByRole('link', { name: 'Vendor Cheques' }).count(), 0);
    await go('/admin/vendor-cheques', plain);
    await plain.waitForLoadState('networkidle');
    assert.equal(await plain.getByTestId('vendor-cheques').count(), 0, 'the page is not theirs');
    noProblems(plain);
  } finally {
    await plain.context().close();
  }
});

test("phone width: the bell's list opens inside the screen, without sideways scroll", async () => {
  const phone = await newPage(browser, { viewport: { width: 375, height: 812 } });
  try {
    await loginUI(phone, srv.url, ADMIN.email, ADMIN.password);
    await phone.goto(`${srv.url}/admin/dashboard`);
    await phone.getByTestId('reminder-bell').click();
    await phone.getByTestId('reminder-list').waitFor();
    const box = await phone.getByTestId('reminder-list').boundingBox();
    assert.ok(box.x >= 0 && box.x + box.width <= 375, `the list is on screen (${box.x} to ${box.x + box.width})`);
    assert.equal(await phone.evaluate(() => document.documentElement.scrollWidth > window.innerWidth), false, 'no sideways scroll');
    await shot(phone, 'pend-11-phone-bell');
    assert.deepEqual(phone.problems, []);
  } finally {
    await phone.context().close();
  }
});
