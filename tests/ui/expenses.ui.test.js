// Module 2 in a headless browser: Add Expense (method buttons, reference label, receipt), Staff with a weekly
// salary (due this week, Pay from the staff page), Pay selected on the Expenses list, Recurring rent,
// Categories, Settings → Expenses, the Expense report, salaries hidden without Staff view, phone width.
// Own database and port: billing_autotest_expenses_ui on 3754.
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { startServer, Api, ADMIN, expectStatus, today } from '../lib/harness.js';
import * as fx from '../lib/fixtures.js';
import { launch, newPage, loginUI, shot, toast } from '../lib/browser.js';

let srv;
let api;
let browser;
let page; // admin
let clerkPage; // expenses view/create/edit, no Staff view
let cats;
const receipt = path.join(os.tmpdir(), 'billing-ui-receipt.png');

before(async () => {
  srv = await startServer({ name: 'billing_autotest_expenses_ui', port: 3754 });
  api = await new Api(srv.url).login(ADMIN.email, ADMIN.password);
  cats = Object.fromEntries((await api.get('/expense-categories')).data.map((c) => [c.name, c]));
  fs.writeFileSync(receipt, Buffer.from('89504e470d0a1a0a0000000d49484452000000010000000108060000001f15c4890000000d4944415478da63f8cfc0f01f0005000201a5e1a6f60000000049454e44ae426082', 'hex'));
  const clerk = await fx.staff(api, srv.url, { expenses: { view: true, create: true, edit: true } });
  browser = await launch();
  page = await newPage(browser);
  await loginUI(page, srv.url, ADMIN.email, ADMIN.password);
  page.on('dialog', (d) => d.accept());
  clerkPage = await newPage(browser);
  await loginUI(clerkPage, srv.url, clerk.username, clerk.password);
});
after(async () => {
  await browser?.close();
  await srv?.stop();
});

const go = (p, pg = page) => pg.goto(`${srv.url}${p}`);
const noProblems = (p = page) => assert.deepEqual(p.problems, [], 'no console errors or page errors');
const row = (pg, text) => pg.locator('tbody tr', { hasText: text });

test('Add Expense: a cheque payment asks for the check number; the receipt shows in the list', async () => {
  await go('/admin/expenses');
  await page.getByRole('button', { name: 'Add Expense' }).click();
  const form = page.getByTestId('expense-form');
  await form.getByLabel('Category').selectOption({ label: 'Packaging' });
  await form.getByLabel('Amount').fill('120.50');
  await form.getByLabel('What for').fill('Packing boxes UI');
  await form.getByLabel('Paid to').fill('Box Co');
  await form.getByRole('radio', { name: 'Bank Account' }).click();
  await form.getByRole('radiogroup', { name: 'Bank account type' }).getByRole('radio', { name: 'Check' }).click();
  await form.getByLabel('Check Number').fill('1049');
  await form.locator('#ex-file').setInputFiles(receipt);
  await shot(page, 'exp-01-add');
  await form.getByRole('button', { name: /Create|Save/ }).click();
  await toast(page, /Expense EXP_\d+ saved/);
  const r = row(page, 'Packing boxes UI');
  await r.waitFor();
  const text = await r.innerText();
  assert.match(text, /Packaging[\s\S]*Variable/);
  assert.match(text, /Check[\s\S]*#1049/);
  assert.match(text, /\$120\.50/);
  await r.getByTestId('receipt-link').waitFor();
  const e = (await api.get('/expenses', { search: 'Packing boxes UI' })).data.expenses[0];
  assert.equal(e.attachment.mime, 'image/png');
  noProblems();
});

test('Staff: $700 a week is due this week; Pay it in cash from the staff page', async () => {
  await go('/admin/expenses/staff');
  await page.getByRole('button', { name: 'Add Staff' }).click();
  const form = page.getByTestId('staff-form');
  await form.getByLabel('Name').fill('Ana UI');
  await form.getByLabel('Job title').fill('Driver');
  await form.getByLabel('Weekly salary').fill('700');
  await shot(page, 'exp-02-staff');
  await form.getByRole('button', { name: /Create|Save/ }).click();
  await toast(page, /Ana UI added\. This week's salary is now due/);
  await page.getByRole('link', { name: /Ana UI/ }).click();
  const entries = page.getByTestId('salary-entries');
  await entries.getByTestId('expense-status').getByText('due', { exact: true }).waitFor();
  assert.match(await entries.innerText(), /\$700\.00/);
  await page.getByRole('button', { name: /Pay all due \(1\)/ }).click();
  const pay = page.getByTestId('pay-expenses');
  await pay.getByRole('radio', { name: 'Cash' }).click();
  await pay.getByRole('button', { name: /Pay \$700\.00/ }).click();
  await toast(page, /paid/);
  await entries.getByTestId('expense-status').getByText('paid', { exact: true }).waitFor();
  assert.match(await page.getByTestId('staff-summary').innerText(), /Paid so far · Due\s*\$700\.00 · \$0\.00/);
  noProblems();
});

test('Expenses list: Due tab, pick several and Pay selected', async () => {
  for (const [title, amount] of [['Due UI one', 10], ['Due UI two', 20]]) {
    expectStatus(await api.post('/expenses', { categoryId: cats.Other.id, title, amount, expenseDate: today(), status: 'due' }), 201);
  }
  await go('/admin/expenses?status=due');
  await row(page, 'Due UI one').waitFor();
  await row(page, 'Due UI one').getByRole('checkbox').check();
  await row(page, 'Due UI two').getByRole('checkbox').check();
  await page.getByRole('button', { name: /Pay selected \(2\)/ }).click();
  const pay = page.getByTestId('pay-expenses');
  await pay.getByRole('radio', { name: 'Bank Account' }).click();
  await pay.getByRole('radiogroup', { name: 'Bank account type' }).getByRole('radio', { name: 'Zelle' }).click();
  await shot(page, 'exp-03-pay-selected');
  await pay.getByRole('button', { name: /Pay \$30\.00/ }).click();
  await toast(page, /2 expenses paid \(30\.00\)/);
  await page.waitForFunction(() => ![...document.querySelectorAll('tbody tr')].some((tr) => tr.innerText.includes('Due UI one')));
  const paid = (await api.get('/expenses', { search: 'Due UI', status: 'paid' })).data.expenses;
  assert.deepEqual(paid.map((x) => x.payMethod).sort(), ['zelle', 'zelle']);
  noProblems();
});

test('Recurring: monthly rent becomes a Due expense this month', async () => {
  await go('/admin/expenses/recurring');
  await page.getByRole('button', { name: 'Add Recurring' }).click();
  const form = page.getByTestId('recurring-form');
  await form.getByLabel('What for').fill('Shop rent UI');
  await form.getByLabel('Category').selectOption({ label: 'Rent (Fixed)' });
  await form.getByLabel('Amount').fill('3000');
  await form.getByLabel('Paid to').fill('Landlord');
  await form.getByLabel(/Day of the month/).fill('1');
  await form.getByRole('button', { name: /Create|Save/ }).click();
  await toast(page, /Recurring expense added\. This period's entry is now due/);
  await page.getByTestId('recurring-list').getByText('Shop rent UI').waitFor();
  assert.match(await page.getByTestId('recurring-list').innerText(), /Monthly, day 1/);
  await go('/admin/expenses?status=due');
  const r = row(page, 'Shop rent UI');
  await r.waitFor();
  assert.match(await r.innerText(), /Rent[\s\S]*Fixed[\s\S]*\$3,000\.00/);
  noProblems();
});

test('Categories: add one; Salaries is built in (no Delete)', async () => {
  await go('/admin/expenses/categories');
  await page.getByRole('button', { name: 'Add Category' }).click();
  await page.locator('#ec-name').fill('Bank Fees UI');
  await page.getByRole('dialog').getByRole('radio', { name: 'Fixed' }).check();
  await page.getByRole('dialog').getByRole('button', { name: /Create|Save/ }).click();
  await toast(page, /Category added/);
  const list = page.getByTestId('category-list');
  await list.getByText('Bank Fees UI').waitFor();
  const salaries = list.locator('div', { hasText: 'built in: staff salaries' }).last();
  assert.equal(await salaries.getByRole('button', { name: 'Delete' }).count(), 0);
  noProblems();
});

test('Settings → Expenses: pay day; the Expense report on screen', async () => {
  await go('/admin/settings/company-settings');
  const box = page.getByTestId('expense-settings');
  await box.getByLabel('Salaries are paid on').selectOption({ label: 'Thursday' });
  await box.getByRole('button', { name: /Save|Update/ }).click();
  await toast(page, /Expense settings saved/);
  assert.equal((await api.get('/settings/expenses')).data.salaryPayDay, 4);
  expectStatus(await api.put('/settings/expenses', { salaryPayDay: 5 }), 200);
  const rep = expectStatus(await api.get('/reports/view', { type: 'expenses' }), 200).data;
  assert.ok(rep.rows.some((r) => r.title === 'Packing boxes UI'));
  assert.ok(rep.rows.some((r) => /^Subtotal – /.test(r.title)));
  noProblems();
});

test('without Staff view: no salary rows, no Staff link', async () => {
  await go('/admin/expenses', clerkPage);
  await row(clerkPage, 'Packing boxes UI').waitFor();
  assert.equal(await row(clerkPage, 'Salary – Ana UI').count(), 0);
  assert.equal(await clerkPage.getByRole('link', { name: 'Staff & Salaries' }).count(), 0);
  noProblems(clerkPage);
});

test('Location: picked on an expense once there are two locations, shown in the list and filtered by', async () => {
  const shop = expectStatus(await api.post('/locations', { code: 'EXPSHOP', name: 'Exp UI Shop', type: 'shop' }), 201, 'location').data;
  await go('/admin/expenses');
  await page.getByRole('button', { name: 'Add Expense' }).click();
  const form = page.getByTestId('expense-form');
  await form.getByLabel('Category').selectOption({ label: 'Repairs & Maintenance' });
  await form.getByLabel('Amount').fill('45');
  await form.getByLabel('What for').fill('Shop door fix UI');
  await form.getByLabel('Location').selectOption({ label: 'Exp UI Shop' });
  await form.getByRole('button', { name: /Create|Save/ }).click();
  await toast(page, /Expense EXP_\d+ saved/);
  const r = row(page, 'Shop door fix UI');
  await r.getByTestId('expense-location').waitFor();
  assert.equal(await r.getByTestId('expense-location').innerText(), 'Exp UI Shop');
  await page.getByLabel('Location').selectOption({ label: 'Exp UI Shop' });
  await page.waitForFunction(() => document.querySelectorAll('tbody tr').length === 1 && document.querySelector('tbody tr').innerText.includes('Shop door fix UI'));
  const e = (await api.get('/expenses', { search: 'Shop door fix UI' })).data.expenses[0];
  assert.equal(e.locationId, shop.id);
  noProblems();
});

test('phone width (390 px): Expenses and the Add Expense form fit', async () => {
  const phone = await newPage(browser, { viewport: { width: 390, height: 844 } });
  try {
    await loginUI(phone, srv.url, ADMIN.email, ADMIN.password);
    await phone.goto(`${srv.url}/admin/expenses`);
    await phone.getByTestId('expense-cards').waitFor();
    await phone.getByRole('button', { name: 'Add Expense' }).click();
    const form = phone.getByTestId('expense-form');
    await form.waitFor();
    const box = await form.boundingBox();
    assert.ok(box.x >= 0 && box.x + box.width <= 390, `form ${JSON.stringify(box)}`);
    await shot(phone, 'exp-04-phone');
    noProblems(phone);
  } finally {
    await phone.close();
  }
});
