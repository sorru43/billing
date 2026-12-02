// Module 4 in a headless browser: Settings → Licence Types (category checklist), the "Requires" line on
// Categories, licences on the customer form and page, the invoice popup (lines, "Remove these lines",
// admin approve), warn mode, the New Invoice note and the dashboard card.
// Own database and port: billing_autotest_licence_ui on 3773.
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { startServer, Api, ADMIN, expectStatus, daysAgo } from '../lib/harness.js';
import * as fx from '../lib/fixtures.js';
import { launch, newPage, loginUI, shot, toast } from '../lib/browser.js';

// dates as the screens show them (auth.jsx formatDate, en-GB)
const fmt = (d) => new Date(`${d}T00:00:00`).toLocaleDateString('en-GB', { day: '2-digit', month: 'short', year: 'numeric' });

let srv;
let api;
let browser;
let page; // admin
let staffPage;
let cig;
let candy;

before(async () => {
  srv = await startServer({ name: 'billing_autotest_licence_ui', port: 3773 });
  api = await new Api(srv.url).login(ADMIN.email, ADMIN.password);
  cig = await fx.category(api, 'Cigarettes UI');
  candy = await fx.category(api, 'Candy UI');
  await fx.product(api, { name: 'Marlboro UI Red 20s', price: 12, quantity: 100000, categoryId: cig.id });
  await fx.product(api, { name: 'Gummy UI Bears', price: 2, quantity: 100000, categoryId: candy.id });
  const staff = await fx.staff(api, srv.url, {
    invoices: { create: true }, invoices_unpaid: { view: true, edit: true }, customers: { view: true }, invoice_history: { view: true },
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
const rules = async (licenceMode) => expectStatus(await api.put('/settings/sales-rules', { creditLimitMode: 'approval', licenceMode, approvalMinutes: 60, expiryWarningDays: 30 }), 200, 'rules');

async function startInvoice(p, customerName, productNames) {
  await p.goto(`${srv.url}/admin/invoices/create-invoice`);
  await p.getByPlaceholder(/Search saved customers/).fill(customerName);
  await p.getByRole('button', { name: new RegExp(customerName) }).first().click();
  for (const [i, name] of productNames.entries()) {
    if (i > 0) await p.getByRole('button', { name: /Add New Row/ }).click();
    const box = p.getByPlaceholder('Search name or scan barcode...').nth(i);
    await box.fill(name);
    await p.getByRole('button', { name: new RegExp(name) }).first().click();
  }
}
async function saveUnpaid(p) {
  await p.getByRole('button', { name: /^Next/ }).click();
  await p.getByRole('button', { name: /^Not Paid/ }).first().click();
  await p.getByRole('button', { name: /^Done/ }).click();
}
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

test('Settings → Licence Types: add one with its categories; Categories shows "Requires"', async () => {
  await page.goto(`${srv.url}/admin/settings/company-settings`);
  const box = page.getByTestId('licence-types-settings');
  await box.getByRole('button', { name: 'Add licence type' }).click();
  await page.locator('#lt-name').fill('Tobacco Licence UI');
  await page.getByLabel('Search categories').fill('Cigar');
  await page.getByTestId('lt-categories').getByLabel('Cigarettes UI').check();
  await shot(page, 'lic-01-type-form');
  await page.locator('form:has(#lt-name)').getByRole('button', { name: /Save|Create|Add/ }).click();
  await toast(page, /Licence type created/);
  await box.getByText('Needed for: Cigarettes UI').waitFor();
  await page.goto(`${srv.url}/admin/categories`);
  await page.getByTestId('category-needs').getByText('Requires: Tobacco Licence UI').waitFor();
  noProblems();
});

test('customer form: add a licence; the customer page shows it with its state', async () => {
  const c = await fx.customer(api, { name: 'Licensed Store UI' });
  await editCustomer(page, 'Licensed Store UI');
  const sec = page.getByTestId('customer-licences');
  await sec.getByRole('button', { name: 'Add licence' }).click();
  await sec.getByLabel('Licence type 1').selectOption({ label: 'Tobacco Licence UI' });
  await sec.getByLabel('Licence number 1').fill('TOB-UI-1');
  await sec.getByLabel('Expiry date 1').fill(daysAgo(-10));
  await shot(page, 'lic-02-customer-form');
  await page.getByRole('button', { name: /Save|Update/ }).last().click();
  await toast(page, /Customer updated/);
  await page.goto(`${srv.url}/admin/customers/${c.id}`);
  const chips = page.getByTestId('licence-chips');
  await chips.waitFor();
  assert.match(await chips.innerText(), /Tobacco Licence UI\s*#TOB-UI-1[\s\S]*Expires in 10 days/);
  noProblems();
});

test('customer form: "+ New type" adds a licence type on the spot (Settings editors only) and puts it on the licence', async () => {
  const c = await fx.customer(api, { name: 'New Type Store UI' });
  await editCustomer(page, 'New Type Store UI');
  const sec = page.getByTestId('customer-licences');
  await sec.getByRole('button', { name: 'Add licence' }).click();
  await sec.getByRole('button', { name: '+ New type' }).click();
  const name = sec.getByLabel('New licence type name');
  await name.fill('Alcohol Licence UI');
  await name.press('Enter'); // adds the type, does not save the customer
  await toast(page, /Licence type created/);
  assert.equal(await sec.getByLabel('Licence type 1').locator('option:checked').innerText(), 'Alcohol Licence UI');
  assert.equal(await page.getByTestId('customer-licences').count(), 1, 'the form is still open');
  await sec.getByLabel('Licence number 1').fill('ALC-UI-1');
  await page.getByRole('button', { name: /Save|Update/ }).last().click();
  await toast(page, /Customer updated/);
  const held = (await api.get(`/customers/${c.id}/licences`)).data;
  assert.equal((held.licences || held)[0].licenceType, 'Alcohol Licence UI');
  // a duplicate name is refused with the server's message
  await editCustomer(page, 'New Type Store UI');
  await sec.getByRole('button', { name: '+ New type' }).click();
  await sec.getByLabel('New licence type name').fill('alcohol licence ui');
  await sec.getByRole('button', { name: 'Add type' }).click();
  await toast(page, /already exists/);
  await page.keyboard.press('Escape');

  // staff who edit licences but not settings get no "+ New type"
  const clerk = await fx.staff(api, srv.url, { customers: { view: true, edit: true }, customer_licences: { view: true, edit: true } });
  const clerkPage = await newPage(browser);
  await loginUI(clerkPage, srv.url, clerk.username, clerk.password);
  await editCustomer(clerkPage, 'New Type Store UI');
  await clerkPage.getByTestId('customer-licences').waitFor();
  assert.equal(await clerkPage.getByRole('button', { name: '+ New type' }).count(), 0);
  await clerkPage.close();
  noProblems();
});

test('no licence: the popup lists the line; "Remove these lines" drops it and the rest saves', async () => {
  await rules('approval');
  await fx.customer(api, { name: 'Unlicensed Store UI' });
  await startInvoice(staffPage, 'Unlicensed Store UI', ['Gummy UI Bears', 'Marlboro UI Red']);
  await saveUnpaid(staffPage);
  const pop = staffPage.getByTestId('rule-popup');
  await pop.waitFor();
  assert.match(await pop.innerText(), /Licence missing or expired – Unlicensed Store UI/);
  assert.match(await pop.getByTestId('licence-lines').innerText(), /Line 2 "Marlboro UI Red 20s" \(Cigarettes UI\) needs Tobacco Licence UI: not on file/);
  await shot(staffPage, 'lic-03-popup');
  await pop.getByRole('button', { name: 'Remove these lines' }).click();
  await toast(staffPage, /1 line removed/);
  assert.equal(await staffPage.getByText('Marlboro UI Red 20s').count(), 0, 'the line is gone');
  await saveUnpaid(staffPage);
  await staffPage.waitForURL(/\/admin\/invoices\/view\//);
  noProblems(staffPage);
});

test('expired licence: New Invoice shows a note; the admin approves with a reason', async () => {
  const c = await fx.customer(api, { name: 'Expired Store UI' });
  const types = (await api.get('/licence-types')).data;
  const tob = types.find((t) => t.name === 'Tobacco Licence UI');
  expectStatus(await api.put(`/customers/${c.id}/licences`, { licences: [{ licenceTypeId: tob.id, licenceNumber: 'OLD-1', expiryDate: daysAgo(2) }] }), 200, 'expired');
  await startInvoice(page, 'Expired Store UI', ['Marlboro UI Red']);
  const note = page.getByTestId('licence-note');
  await note.waitFor();
  assert.match(await note.innerText(), new RegExp(`Tobacco Licence UI #OLD-1: expired ${fmt(daysAgo(2))}`));
  await saveUnpaid(page);
  const pop = page.getByTestId('rule-popup');
  await pop.waitFor();
  assert.match(await pop.getByTestId('licence-lines').innerText(), new RegExp(`#OLD-1 expired ${fmt(daysAgo(2))}`));
  await pop.getByLabel(/Reason/).fill('Renewal shown in store');
  await pop.getByRole('button', { name: 'Approve & continue' }).click();
  await page.waitForURL(/\/admin\/invoices\/view\//);
  noProblems();
});

test('Sales Rules: licence "Warning only" lets staff save anyway; the dashboard lists licences running out', async () => {
  await page.goto(`${srv.url}/admin/settings/company-settings`);
  const box = page.getByTestId('sales-rules-settings');
  await box.getByRole('radiogroup', { name: 'Licence missing / expired' }).getByRole('radio', { name: /Warning only/ }).check();
  await box.getByLabel(/Warn about a licence/).fill('15');
  await box.scrollIntoViewIfNeeded();
  await shot(page, 'lic-04-sales-rules');
  await box.getByRole('button', { name: /Save|Update/ }).click();
  await toast(page, /Sales rules saved/);
  try {
    await fx.customer(api, { name: 'Warn Lic Store UI' });
    await startInvoice(staffPage, 'Warn Lic Store UI', ['Marlboro UI Red']);
    await saveUnpaid(staffPage);
    const pop = staffPage.getByTestId('rule-popup');
    await pop.waitFor();
    await pop.getByRole('button', { name: 'Save anyway' }).click();
    await staffPage.waitForURL(/\/admin\/invoices\/view\//);

    await page.goto(`${srv.url}/admin`);
    const card = page.getByTestId('dash-licences');
    await card.waitFor();
    assert.match(await card.innerText(), /Licensed Store UI · Tobacco Licence UI #TOB-UI-1/);
    await shot(page, 'lic-05-dashboard');
  } finally {
    await rules('approval');
  }
  noProblems(staffPage);
  noProblems();
});
