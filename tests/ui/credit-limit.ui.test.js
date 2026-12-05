// Module 3 in a headless browser: credit limit on the customer form and page, the credit bar and the
// sales-rule popup on New Invoice (staff ask → admin approves on the Invoices page → staff save), admin
// approve-with-reason, warn and block modes, Settings → Sales Rules, the overrides report.
// Own database and port: billing_autotest_credit_ui on 3778.
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { startServer, Api, ADMIN, expectStatus } from '../lib/harness.js';
import * as fx from '../lib/fixtures.js';
import { launch, newPage, loginUI, shot, toast } from '../lib/browser.js';

let srv;
let api;
let browser;
let page; // admin
let staffPage;
let staff;
let prod;

before(async () => {
  srv = await startServer({ name: 'billing_autotest_credit_ui', port: 3778 });
  api = await new Api(srv.url).login(ADMIN.email, ADMIN.password);
  prod = await fx.product(api, { name: 'Credit UI Cigarillo Box', price: 60, quantity: 100000 });
  staff = await fx.staff(api, srv.url, {
    invoices: { create: true }, invoices_unpaid: { view: true, edit: true }, customers: { view: true, edit: true }, invoice_history: { view: true },
  });
  browser = await launch();
  page = await newPage(browser);
  await loginUI(page, srv.url, ADMIN.email, ADMIN.password);
  staffPage = await newPage(browser);
  await loginUI(staffPage, srv.url, staff.username, staff.password);
});
after(async () => {
  await browser?.close();
  await srv?.stop();
});

const noProblems = (p = page) => assert.deepEqual(p.problems, [], 'no console errors or page errors');
const rules = async (mode) => expectStatus(await api.put('/settings/sales-rules', { creditLimitMode: mode, approvalMinutes: 60 }), 200, 'rules');
const customerWithLimit = async (name, type, value) => {
  const c = await fx.customer(api, { name });
  expectStatus(await api.put(`/customers/${c.id}`, { name, creditLimitType: type, creditLimitValue: value }), 200, 'limit');
  return c;
};

test('customer list: Credit Used column and the "Over / near limit" filter', async () => {
  const tag = `UI Near ${Date.now()}`;
  const near = await customerWithLimit(`${tag} Near`, 'amount', 1000);
  await fx.invoice(api, { customer: near, product: prod, amount: 960 });
  const low = await customerWithLimit(`${tag} Low`, 'amount', 1000);
  await fx.invoice(api, { customer: low, product: prod, amount: 100 });
  await fx.customer(api, { name: `${tag} Free` });

  await page.goto(`${srv.url}/admin/customers`);
  await page.getByPlaceholder(/Search/).first().fill(tag);
  await page.waitForFunction((n) => document.querySelectorAll('tbody tr').length === 3
    && [...document.querySelectorAll('tbody tr')].every((tr) => tr.innerText.includes(n)), tag);
  const cell = (name) => page.locator('tbody tr', { hasText: name }).getByTestId('credit-used');
  assert.equal((await cell(`${tag} Near`).innerText()).trim(), '96%');
  assert.equal((await cell(`${tag} Low`).innerText()).trim(), '10%');
  assert.equal(await cell(`${tag} Free`).count(), 0, 'no limit: a dash, no bar');

  await page.getByLabel('Credit limit').selectOption('near');
  // only the near-limit customer is left (the loading row is not a customer row)
  await page.waitForFunction((n) => {
    const rows = [...document.querySelectorAll('tbody tr')];
    return rows.length === 1 && rows[0].innerText.includes(n);
  }, `${tag} Near`);
  assert.match(page.url(), /credit=near/);
  await page.reload();
  assert.equal(await page.getByLabel('Credit limit').inputValue(), 'near', 'kept in the address');
  noProblems();
});

// New Invoice: customer, one box ($60), Next, Not Paid, Done.
async function editCustomer(p, name) {
  await p.goto(`${srv.url}/admin/customers`);
  await p.getByPlaceholder(/Search/).first().fill(name);
  await p.waitForLoadState('networkidle');
  const row = p.locator('tbody tr', { hasText: name }).first();
  await row.waitFor();
  await p.waitForFunction((n) => [...document.querySelectorAll('tbody tr')].every((tr) => tr.innerText.includes(n)), name);
  await row.getByRole('button', { name: 'Actions' }).click();
  await p.getByRole('button', { name: /^Edit$/ }).first().click();
}
async function startInvoice(p, customerName) {
  await p.goto(`${srv.url}/admin/invoices/create-invoice`);
  await p.getByPlaceholder(/Search saved customers/).fill(customerName);
  await p.getByRole('button', { name: new RegExp(customerName) }).first().click();
  await p.getByPlaceholder('Search name or scan barcode...').first().fill('Credit UI Cigarillo');
  await p.getByRole('button', { name: /Credit UI Cigarillo Box/ }).first().click();
}
async function saveUnpaid(p) {
  await p.getByRole('button', { name: /^Next/ }).click();
  await p.getByRole('button', { name: /^Not Paid/ }).first().click();
  await p.getByRole('button', { name: /^Done/ }).click();
}

test('customer form: admin sets "Max amount owed"; the customer page shows the credit bar', async () => {
  const c = await fx.customer(api, { name: 'Limit Form Customer' });
  await editCustomer(page, 'Limit Form Customer');
  const box = page.getByTestId('credit-limit');
  await box.getByRole('radio', { name: 'Max amount owed' }).check();
  await box.getByLabel(/Most they may owe/).fill('100');
  await shot(page, 'credit-01-form');
  await page.getByRole('button', { name: /Save|Update/ }).last().click();
  await toast(page, /Customer updated/);
  const saved = (await api.get(`/customers/${c.id}/credit-status`)).data;
  assert.equal(saved.type, 'amount');
  assert.equal(saved.limit, 100);
  await fx.invoice(api, { customer: c, product: prod, amount: 60 });
  await page.goto(`${srv.url}/admin/customers/${c.id}`);
  const bar = page.getByTestId('credit-bar');
  await bar.waitFor();
  assert.match(await bar.innerText(), /Credit used[\s\S]*of \$100\.00/);
  noProblems();
});

test('a role without "Customer credit limit" sees the limit but cannot change it', async () => {
  await editCustomer(staffPage, 'Limit Form Customer');
  const box = staffPage.getByTestId('credit-limit');
  assert.match(await box.innerText(), /Up to \$100\.00 owed[\s\S]*set by an admin/);
  assert.equal(await box.getByRole('radio').count(), 0);
  await staffPage.getByRole('button', { name: /Cancel/ }).first().click();
  noProblems(staffPage);
});

test('staff over the limit: popup → request approval → admin approves on Invoices → staff save it', async () => {
  await rules('approval');
  await customerWithLimit('Approval Flow Customer', 'amount', 50);
  await startInvoice(staffPage, 'Approval Flow Customer');
  const bar = staffPage.getByTestId('credit-bar');
  await bar.waitFor();
  assert.match(await bar.innerText(), /with this invoice \$60\.00/);
  assert.match(await bar.innerText(), /goes over the customer's credit limit/);
  await saveUnpaid(staffPage);
  const pop = staffPage.getByTestId('rule-popup');
  await pop.waitFor();
  assert.match(await pop.innerText(), /Credit limit reached – Approval Flow Customer/);
  assert.match(await pop.innerText(), /Over by[\s\S]*\$10\.00/);
  assert.equal(await pop.getByLabel(/Reason/).count(), 0, 'staff get no override');
  await pop.getByLabel(/Note for the admin/).fill('Pays on Friday');
  await shot(staffPage, 'credit-02-staff-popup');
  await pop.getByRole('button', { name: 'Request admin approval' }).click();
  await toast(staffPage, /Approval requested/);
  await pop.getByTestId('approval-status').getByText(/Waiting for an admin/).waitFor();

  // admin: Invoices page → Approval requests
  await page.goto(`${srv.url}/admin/invoices`);
  const reqs = page.getByTestId('rule-approvals');
  await reqs.waitFor();
  assert.match(await reqs.innerText(), /Approval Flow Customer · \$60\.00[\s\S]*Pays on Friday/);
  await shot(page, 'credit-03-admin-requests');
  await reqs.getByRole('button', { name: 'Approve' }).first().click();
  await toast(page, /Approved/);

  await pop.getByRole('button', { name: 'Check approval' }).click();
  await pop.getByTestId('approval-status').getByText(/Approved/).waitFor();
  await pop.getByRole('button', { name: 'Save invoice' }).click();
  await staffPage.waitForURL(/\/admin\/invoices\/view\//);
  noProblems(staffPage);
  noProblems();
});

test('admin over the limit: "Approve & continue" needs a reason; the overrides report shows it', async () => {
  const c = await customerWithLimit('Admin Override Customer', 'invoice_count', 1);
  await fx.invoice(api, { customer: c, product: prod, amount: 60 });
  await startInvoice(page, 'Admin Override Customer');
  await saveUnpaid(page);
  const pop = page.getByTestId('rule-popup');
  await pop.waitFor();
  assert.match(await pop.innerText(), /Limit[\s\S]*1 open invoice/);
  const go = pop.getByRole('button', { name: 'Approve & continue' });
  assert.equal(await go.isDisabled(), true, 'needs a reason first');
  await pop.getByLabel(/Reason/).fill('Trusted for 10 years');
  await go.click();
  await page.waitForURL(/\/admin\/invoices\/view\//);

  await page.goto(`${srv.url}/admin/reports`);
  await page.getByRole('button', { name: /Sales Rule Overrides/ }).click();
  await page.getByText('Trusted for 10 years').first().waitFor();
  const text = await page.locator('body').innerText();
  assert.match(text, /Admin Override Customer/);
  assert.match(text, /Admin approved/);
  await shot(page, 'credit-04-overrides-report');
  noProblems();
});

test('Settings → Sales Rules: Warning only lets staff save anyway; Block stops everyone', async () => {
  await page.goto(`${srv.url}/admin/settings/company-settings`);
  const box = page.getByTestId('sales-rules-settings');
  await box.getByRole('radiogroup', { name: 'Credit limit crossed' }).getByRole('radio', { name: /Warning only/ }).check();
  await box.scrollIntoViewIfNeeded();
  await shot(page, 'credit-05-settings');
  await box.getByRole('button', { name: /Save|Update/ }).click();
  await toast(page, /Sales rules saved/);
  try {
    await customerWithLimit('Warn Mode Customer', 'amount', 10);
    await startInvoice(staffPage, 'Warn Mode Customer');
    await saveUnpaid(staffPage);
    const pop = staffPage.getByTestId('rule-popup');
    await pop.waitFor();
    assert.equal(await pop.getByRole('button', { name: 'Request admin approval' }).count(), 0);
    await pop.getByRole('button', { name: 'Save anyway' }).click();
    await staffPage.waitForURL(/\/admin\/invoices\/view\//);

    await rules('block');
    await customerWithLimit('Block Mode Customer', 'amount', 10);
    await startInvoice(page, 'Block Mode Customer');
    await saveUnpaid(page);
    const pop2 = page.getByTestId('rule-popup');
    await pop2.waitFor();
    assert.match(await pop2.innerText(), /can't be saved/);
    assert.equal(await pop2.getByRole('button').count(), 1, 'only Cancel');
    await pop2.getByRole('button', { name: 'Cancel' }).click();
    assert.equal(await pop2.count(), 0);
    assert.match(page.url(), /create-invoice/, 'still on the invoice, nothing lost');
  } finally {
    await rules('approval');
  }
  noProblems(staffPage);
  noProblems();
});
