// Section 14 in a headless browser (REQ-14.01 to 14.06): the Invoices and Customers pages as staff
// without "See full invoice and customer lists" (a search bar, nothing listed before five letters or
// digits, a locked invoice found by phone and asked for), and as the admin and a role with the right.
// Own database and port: billing_autotest_staff_search_ui on 3767.
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { startServer, Api, ADMIN, expectStatus, today } from '../lib/harness.js';
import * as fx from '../lib/fixtures.js';
import { launch, newPage, loginUI, shot, toast } from '../lib/browser.js';

let srv;
let admin;
let browser;
let staffPage; // search-only cashier, locked out of past invoices
let adminPage;
let marigold;
let marigoldInvoice;
let quartzInvoice;

const CASHIER = { invoices: { create: true }, invoices_unpaid: { view: true }, invoices_paid: { view: true }, customers: { view: true, edit: true }, products: { view: true }, import_export: { view: true } };

const signedIn = async (login, password) => {
  const page = await newPage(browser);
  await loginUI(page, srv.url, login, password);
  return page;
};
const open = async (page, path) => {
  await page.goto(`${srv.url}/admin/${path}`);
  await page.getByRole('heading', { level: 1 }).waitFor();
};
const prompt = (page) => page.getByTestId('search-first');
const search = (page) => page.getByPlaceholder(/^Search by/);
const rows = (page) => page.locator('tbody tr');
const row = (page, text) => rows(page).filter({ hasText: text });
// textContent: the headings are shown in capitals by CSS
const headers = (page) => page.locator('thead th').allTextContents();
const noProblems = (page) => assert.deepEqual(page.problems, [], 'no console errors or page errors');

before(async () => {
  srv = await startServer({ name: 'billing_autotest_staff_search_ui', port: 3767 });
  admin = await new Api(srv.url).login(ADMIN.email, ADMIN.password);
  const product = await fx.product(admin, { name: 'Search UI Widget', price: 100 });
  const customer = async (body) => expectStatus(await admin.post('/customers', body), 201, 'customer').data;
  const sell = async (c, amount) => expectStatus(await admin.post('/invoices', {
    invoiceDate: today(), priceLevel: 'selling', customerId: c.id, customerName: c.name, customerPhone: c.phone, customerAddress: c.address,
    items: [{ productId: product.id, quantity: 1, rate: amount }], payment: { isNotPaid: true },
  }), 201, 'invoice').data;
  marigold = await customer({ name: 'Marigold Traders', phone: '+1 (555) 123-4567', address: '42 Juniper Lane, Brampton' });
  const quartz = await customer({ name: 'Quartz Vape House', phone: '15557654321', address: '9 Birchwood Road' });
  marigoldInvoice = await sell(marigold, 250);
  quartzInvoice = await sell(quartz, 80);
  browser = await launch();
  const cashier = await fx.staff(admin, srv.url, CASHIER);
  staffPage = await signedIn(cashier.username, cashier.password);
  adminPage = await signedIn(ADMIN.email, ADMIN.password);
});
after(async () => {
  await browser?.close();
  await srv?.stop();
});

test('Invoices as staff: a search bar and no list until five letters or digits are typed', async () => {
  const page = staffPage;
  await open(page, 'invoices');
  await prompt(page).waitFor();
  assert.match(await prompt(page).innerText(), /Search to find an invoice/);
  assert.match(await prompt(page).innerText(), /at least 5 letters or digits/);
  assert.equal(await page.locator('table').count(), 0, 'no list');
  await search(page).fill('Mari');
  await page.waitForTimeout(600);
  assert.equal(await prompt(page).count(), 1, 'four letters: still nothing');
  assert.equal(await page.locator('table').count(), 0);
  await shot(page, 'staff-search-01-invoices-empty');

  await search(page).fill('Marig');
  await row(page, marigoldInvoice.invoiceNumber).waitFor();
  assert.equal(await prompt(page).count(), 0);
  assert.equal(await rows(page).count(), 1, 'only the match');
  noProblems(page);
});

test('Invoices as staff: a locked invoice is found by phone however it is typed, and access is asked for from the result', async () => {
  const page = staffPage;
  for (const typed of ['5551234567', '15551234567', '+1 (555) 123-4567']) {
    await open(page, 'invoices');
    await search(page).fill(typed);
    await row(page, marigoldInvoice.invoiceNumber).waitFor();
    assert.equal(await rows(page).count(), 1, typed);
  }
  const found = row(page, marigoldInvoice.invoiceNumber);
  assert.match(await found.innerText(), /Locked/);
  assert.doesNotMatch(await found.innerText(), /250/, 'no amount on a locked row');
  await found.getByRole('button', { name: 'Actions' }).click();
  await page.getByRole('button', { name: 'Request access' }).click();
  assert.match(await toast(page, /Access requested/), /An admin needs to approve it/);
  await row(page, 'Access requested').waitFor();
  await shot(page, 'staff-search-02-locked-result');

  const me = (await srv.db.query(`SELECT user_id FROM invoice_access WHERE invoice_id = $1 AND status = 'requested'`, [marigoldInvoice.id])).rows[0];
  expectStatus(await admin.post(`/invoices/${marigoldInvoice.id}/access/${me.user_id}`, { approve: true }), 200, 'approve');
  await page.reload();
  const opened = row(page, marigoldInvoice.invoiceNumber);
  await opened.getByRole('link', { name: marigoldInvoice.invoiceNumber }).waitFor();
  assert.match(await opened.innerText(), /250/);
  noProblems(page);
});

test('Customers as staff: nothing listed before a search, then the match without Invoices Total and Paid', async () => {
  const page = staffPage;
  await open(page, 'customers');
  await prompt(page).waitFor();
  assert.match(await prompt(page).innerText(), /Search to find a customer/);
  assert.equal(await page.locator('table').count(), 0, 'no list');
  assert.equal(await page.getByRole('link', { name: 'Export', exact: true }).count(), 0, 'no export of the whole list');
  await shot(page, 'staff-search-03-customers-empty');

  await search(page).fill('(555) 123-4567');
  await row(page, 'Marigold Traders').waitFor();
  assert.equal(await rows(page).count(), 1);
  const cols = (await headers(page)).map((h) => h.trim());
  assert.ok(!cols.includes('Invoices Total') && !cols.includes('Paid'), `no Invoices Total / Paid in ${cols.join(', ')}`);
  for (const kept of ['Customer', 'Contact', 'Price Level', 'Owed', 'Credit Used', 'Update Balance', 'Status']) assert.ok(cols.includes(kept), kept);
  assert.match(await row(page, 'Marigold Traders').innerText(), /250/, 'what they owe stays');
  await shot(page, 'staff-search-04-customers-result');

  await row(page, 'Marigold Traders').getByRole('button', { name: 'Update Balance' }).first().click();
  const dialog = page.getByRole('dialog');
  await dialog.getByText('Total Owed', { exact: true }).waitFor();
  assert.equal(await dialog.getByText('Invoices Total', { exact: true }).count(), 0);
  assert.equal(await dialog.getByText('Total Paid', { exact: true }).count(), 0);

  await page.goto(`${srv.url}/admin/customers?search=Juniper+Lane`);
  await row(page, 'Marigold Traders').waitFor();
  assert.equal(await rows(page).count(), 1, 'found by address');
  noProblems(page);
});

test("a customer's own page: staff see Unpaid and Balance Owed, the admin also Invoices Total and Paid", async () => {
  const tile = (page, label) => page.locator('p.text-xs', { hasText: new RegExp(`^${label}$`) });
  await staffPage.goto(`${srv.url}/admin/customers/${marigold.id}`);
  await tile(staffPage, 'Balance Owed').waitFor();
  assert.equal(await tile(staffPage, 'Unpaid').count(), 1);
  assert.equal(await tile(staffPage, 'Invoices Total').count(), 0);
  assert.equal(await tile(staffPage, 'Paid').count(), 0);
  await shot(staffPage, 'staff-search-04b-customer-page');
  noProblems(staffPage);

  await adminPage.goto(`${srv.url}/admin/customers/${marigold.id}`);
  await tile(adminPage, 'Balance Owed').waitFor();
  assert.equal(await tile(adminPage, 'Invoices Total').count(), 1);
  assert.equal(await tile(adminPage, 'Paid').count(), 1);
  noProblems(adminPage);
});

test('New Invoice as staff: the customer picker offers nobody before typing and still finds a saved customer', async () => {
  const page = staffPage;
  await open(page, 'invoices/create-invoice');
  const picker = page.getByPlaceholder(/Search saved customers/);
  await picker.click();
  await page.getByText('Type a name or phone to find a saved customer').waitFor();
  assert.equal(await page.getByRole('button', { name: /Marigold Traders/ }).count(), 0);
  await picker.fill('Mar');
  await page.getByRole('button', { name: /Marigold Traders/ }).first().click();
  assert.equal(await page.getByPlaceholder('Customer name *').inputValue(), 'Marigold Traders');
  noProblems(page);
});

test('Invoices as admin: the full list straight away, and the search finds by phone', async () => {
  const page = adminPage;
  await open(page, 'invoices');
  await row(page, marigoldInvoice.invoiceNumber).waitFor();
  await row(page, quartzInvoice.invoiceNumber).waitFor();
  assert.equal(await prompt(page).count(), 0);
  await search(page).fill('555-765');
  await row(page, marigoldInvoice.invoiceNumber).waitFor({ state: 'detached' });
  assert.equal(await row(page, quartzInvoice.invoiceNumber).count(), 1);
  noProblems(page);
});

test('Customers as admin: the full list with Invoices Total and Paid, and Export', async () => {
  const page = adminPage;
  await open(page, 'customers');
  await row(page, 'Marigold Traders').waitFor();
  await row(page, 'Quartz Vape House').waitFor();
  assert.equal(await prompt(page).count(), 0);
  const cols = (await headers(page)).map((h) => h.trim());
  for (const col of ['Invoices Total', 'Paid', 'Owed']) assert.ok(cols.includes(col), col);
  assert.match(await row(page, 'Marigold Traders').innerText(), /1 invoices/);
  assert.equal(await page.getByRole('link', { name: 'Export', exact: true }).count(), 1);
  await row(page, 'Marigold Traders').getByRole('button', { name: 'Update Balance' }).first().click();
  await page.getByRole('dialog').getByText('Invoices Total', { exact: true }).waitFor();
  await shot(page, 'staff-search-05-customers-admin');
  noProblems(page);
});

test('a role given "See full invoice and customer lists" gets both lists like the admin', async () => {
  const lister = await fx.staff(admin, srv.url, { ...CASHIER, invoice_history: { view: true }, full_lists: { view: true } });
  const page = await signedIn(lister.username, lister.password);
  await open(page, 'invoices');
  await row(page, marigoldInvoice.invoiceNumber).waitFor();
  await row(page, quartzInvoice.invoiceNumber).waitFor();
  await open(page, 'customers');
  await row(page, 'Quartz Vape House').waitFor();
  const cols = (await headers(page)).map((h) => h.trim());
  assert.ok(cols.includes('Invoices Total') && cols.includes('Paid'));
  assert.equal(await prompt(page).count(), 0);
  noProblems(page);
  await page.context().close();
});
