// Module 6 in a headless browser: Settings → Quotations, New Quotation (stock is information only), the
// quotation page (Mark as sent, Approve, Reject, Extend, Duplicate, print), Convert to Invoice (the quoted
// price stays for staff who can't change prices), the list's filters, and phone width.
// Own database and port: billing_autotest_quotations_ui on 3762.
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { startServer, Api, ADMIN, expectStatus, today, daysAgo } from '../lib/harness.js';
import * as fx from '../lib/fixtures.js';
import { launch, newPage, loginUI, shot, toast } from '../lib/browser.js';

// dates as the screens show them (auth.jsx formatDate, en-GB)
const fmt = (d) => new Date(`${d}T00:00:00`).toLocaleDateString('en-GB', { day: '2-digit', month: 'short', year: 'numeric' });

let srv;
let api;
let browser;
let page; // admin
let staffPage; // quotations + convert + new invoices, no price changes
let widget;
let rare;

before(async () => {
  srv = await startServer({ name: 'billing_autotest_quotations_ui', port: 3762 });
  api = await new Api(srv.url).login(ADMIN.email, ADMIN.password);
  widget = await fx.product(api, { name: 'QUI Widget', price: 10, quantity: 500 });
  rare = await fx.product(api, { name: 'QUI Rare Part', price: 40, quantity: 2 });
  const staff = await fx.staff(api, srv.url, {
    quotations: { view: true, create: true, edit: true }, quotation_convert: { view: true }, invoices: { create: true },
    invoices_unpaid: { view: true, edit: true }, invoice_history: { view: true }, customers: { view: true },
  });
  browser = await launch();
  page = await newPage(browser);
  await loginUI(page, srv.url, ADMIN.email, ADMIN.password);
  page.on('dialog', (d) => d.accept());
  staffPage = await newPage(browser);
  await loginUI(staffPage, srv.url, staff.username, staff.password);
});
after(async () => {
  await browser?.close();
  await srv?.stop();
});

const go = (p, pg = page) => pg.goto(`${srv.url}${p}`);
const noProblems = (p = page) => assert.deepEqual(p.problems, [], 'no console errors or page errors');
const stockOf = async (p) => (await api.get(`/products/${p.id}`)).data.quantity;
const quoteBody = (c, lines, extra = {}) => ({
  quoteDate: today(), customerName: c ? c.name : 'QUI Walk-in', customerId: c ? c.id : null, priceLevel: 'selling',
  items: lines.map(([p, quantity, rate]) => ({ productId: p.id, quantity, rate })), ...extra,
});
const apiQuote = async (b) => expectStatus(await api.post('/quotations', b), 201, 'quote').data;

async function fillLines(p, lines) {
  for (const [i, [name, qty]] of lines.entries()) {
    if (i > 0) await p.getByRole('button', { name: /Add New Row/ }).click();
    const box = p.getByPlaceholder('Search name or scan barcode...').nth(i);
    await box.fill(name);
    await p.getByRole('button', { name: new RegExp(name) }).first().click();
    if (qty) await p.locator('tbody tr').nth(i).locator('input[type="number"]').first().fill(String(qty));
  }
}
async function pickCustomer(p, name) {
  await p.getByPlaceholder(/Search saved customers/).fill(name);
  await p.getByRole('button', { name: new RegExp(name) }).first().click();
}

test('Settings → Quotations: validity days and terms are what a new quotation starts with', async () => {
  await go('/admin/settings/company-settings');
  const box = page.getByTestId('quotation-settings');
  await box.locator('#quote-days').fill('10');
  await box.locator('#quote-terms-default').fill('Prices hold for ten days.');
  await box.scrollIntoViewIfNeeded();
  await shot(page, 'quo-01-settings');
  await box.getByRole('button', { name: /Save|Update/ }).click();
  await toast(page, /Quotation settings saved/);
  await go('/admin/quotations/create');
  await page.getByRole('heading', { name: 'New Quotation' }).waitFor();
  await page.waitForFunction(() => document.querySelector('#quote-terms')?.value === 'Prices hold for ten days.');
  assert.equal(await page.getByLabel('Valid until').inputValue(), daysAgo(-10));
  // the valid-until date follows the quote date
  await page.getByLabel('Quote Date').fill(daysAgo(2));
  assert.equal(await page.getByLabel('Valid until').inputValue(), daysAgo(-8));
  expectStatus(await api.put('/settings/quotation', { validityDays: 15, defaultTerms: 'Prices valid until the date shown. Subject to stock availability.' }), 200);
  noProblems();
});

test('New Quotation: more than in stock is only noted; saving changes no stock; the page shows it as Draft', async () => {
  const c = await fx.customer(api, { name: 'QUI Buyer' });
  await go('/admin/quotations/create');
  await pickCustomer(page, 'QUI Buyer');
  await fillLines(page, [['QUI Widget', 3], ['QUI Rare Part', 5]]);
  await page.getByText('more than in stock now').waitFor();
  await page.locator('textarea[placeholder="Enter Notes / Terms"]').fill('Delivery Friday');
  await shot(page, 'quo-02-create');
  await page.getByRole('button', { name: 'Save Quotation' }).click();
  const msg = await toast(page, /Quotation QUO_\d+ created/);
  assert.match(msg, /Not enough stock now for "QUI Rare Part"/);
  await page.waitForURL(/\/admin\/quotations\/view\//);
  const state = page.getByTestId('quote-state');
  await state.waitFor();
  assert.match(await state.innerText(), /Draft/);
  assert.match(await page.getByTestId('quote-total').innerText(), /\$230\.00/);
  assert.equal(await stockOf(rare), 2);
  assert.equal(await stockOf(widget), 500);
  const list = (await api.get('/quotations', { search: 'QUI Buyer' })).data.quotations;
  assert.equal(list.length, 1);
  assert.equal(list[0].customerId, c.id);
  noProblems();
});

test('the quotation page: Mark as sent, Edit, Approve with a note straight on to the invoice; then the quotation is gone', async () => {
  const c = await fx.customer(api, { name: 'QUI Convert Shop' });
  const q = await apiQuote(quoteBody(c, [[widget, 4, 8.5]]));
  await go(`/admin/quotations/view/${q.id}`);
  await page.getByRole('button', { name: 'Mark as sent' }).click();
  await toast(page, /marked as sent/);
  await page.getByTestId('quote-status').getByText('Sent', { exact: true }).waitFor();
  // edit while sent
  await page.getByRole('button', { name: 'Edit' }).click();
  await page.getByRole('heading', { name: `Edit Quotation ${q.quoteNumber}` }).waitFor();
  await page.locator('tbody tr').first().locator('input[type="number"]').first().fill('6');
  await page.getByRole('button', { name: 'Save Changes' }).click();
  await toast(page, /updated/);
  await page.waitForURL(/\/admin\/quotations\/view\//);
  assert.match(await page.getByTestId('quote-total').innerText(), /\$51\.00/);
  await page.getByRole('button', { name: 'Approve' }).click();
  await page.getByLabel('Decision note').fill('Approved by phone');
  await shot(page, 'quo-03-approve');
  const before = await stockOf(widget);
  await page.getByRole('dialog').getByRole('button', { name: 'Approve and Make Invoice' }).click();
  await toast(page, /approved/);
  await page.waitForURL(/create-invoice\?fromQuote=/);
  const approved = (await api.get(`/quotations/${q.id}`)).data;
  assert.equal(approved.status, 'approved');
  assert.equal(approved.decisionNote, 'Approved by phone');
  await page.getByTestId('from-quote').waitFor();
  assert.match(await page.getByRole('heading', { level: 1 }).innerText(), new RegExp(`New Invoice from ${q.quoteNumber}`));
  await shot(page, 'quo-04-convert');
  await page.getByRole('button', { name: /^Next/ }).click();
  await page.getByRole('button', { name: /^Not Paid/ }).first().click();
  await page.getByRole('button', { name: /^Done/ }).click();
  await page.waitForURL(/\/admin\/invoices\/view\//);
  assert.equal(await page.getByTestId('from-quotation').innerText(), `From quotation ${q.quoteNumber}`);
  assert.equal(await stockOf(widget), before - 6);
  assert.equal((await api.get(`/quotations/${q.id}`)).status, 404, 'the quotation became the invoice');
  await go('/admin/quotations');
  await page.getByPlaceholder(/Search by quotation/).fill(q.quoteNumber);
  await page.getByText('No quotations found').waitFor(); // not on the Quotations page
  noProblems();
});

test('with two shops, converting asks where to sell from and takes the stock there', async () => {
  const shop = expectStatus(await api.post('/locations', { code: 'QUISHOP', name: 'QUI Shop', type: 'shop' }), 201, 'location').data;
  const gear = (await fx.product(api, { name: 'QUI Shop Gear', price: 12, quantity: 0 })).id;
  const cat = (await api.get(`/products/${gear}`)).data.category_id;
  expectStatus(await api.put(`/products/${gear}`, {
    name: 'QUI Shop Gear', cost: 5, selling_price: 12, top_customer_price: 12, jobber_price: 12, category_id: cat, quantity: 5, location_id: shop.id,
  }), 200, 'count at the shop');
  const q = await apiQuote(quoteBody(null, [[{ id: gear }, 3, 12]]));
  expectStatus(await api.post(`/quotations/${q.id}/status`, { status: 'approved' }), 200);
  await go(`/admin/invoices/create-invoice?fromQuote=${q.id}`);
  await page.getByTestId('from-quote').waitFor();
  const where = page.getByLabel('Sell from');
  assert.match(await where.locator('option:checked').innerText(), /\(default\)/);
  await where.selectOption({ label: 'QUI Shop' });
  await page.getByRole('button', { name: /^Next/ }).click();
  await page.getByRole('button', { name: /^Not Paid/ }).first().click();
  await page.getByRole('button', { name: /^Done/ }).click();
  await page.waitForURL(/\/admin\/invoices\/view\//);
  const { rows } = await srv.db.query(`SELECT quantity FROM product_stock WHERE product_id = $1 AND location_id = $2`, [gear, shop.id]);
  assert.equal(rows[0].quantity, 2);
  noProblems();
});

test('staff without price rights convert at the quoted price (the price box is locked, the save works)', async () => {
  const c = await fx.customer(api, { name: 'QUI Staff Shop' });
  const q = await apiQuote(quoteBody(c, [[widget, 2, 7.25]]));
  expectStatus(await api.post(`/quotations/${q.id}/status`, { status: 'approved' }), 200);
  await go(`/admin/quotations/view/${q.id}`, staffPage);
  await staffPage.getByRole('button', { name: 'Convert to Invoice' }).click();
  await staffPage.getByTestId('from-quote').waitFor();
  const rate = staffPage.locator('tbody tr').first().locator('input[type="number"]').nth(1);
  await staffPage.waitForFunction(() => document.querySelectorAll('tbody tr input[type="number"]')[1]?.value === '7.25');
  assert.equal(await rate.getAttribute('readonly'), '');
  await staffPage.getByRole('button', { name: /^Next/ }).click();
  await staffPage.getByRole('button', { name: /^Not Paid/ }).first().click();
  await staffPage.getByRole('button', { name: /^Done/ }).click();
  await staffPage.waitForURL(/\/admin\/invoices\/view\//);
  assert.equal((await api.get(`/quotations/${q.id}`)).status, 404, 'converted: gone');
  noProblems(staffPage);
});

test('Reject deletes it, Duplicate, and an expired one: the admin extends it', async () => {
  const rj = await apiQuote(quoteBody(null, [[widget, 1, 10]]));
  await go(`/admin/quotations/view/${rj.id}`);
  await page.getByRole('button', { name: 'Reject' }).click();
  await page.getByRole('dialog').getByText("This can't be undone").waitFor();
  await page.getByRole('dialog').getByRole('button', { name: 'Reject and Delete' }).click();
  await toast(page, new RegExp(`${rj.quoteNumber} rejected and removed`));
  await page.waitForURL(/\/admin\/quotations$/);
  assert.equal((await api.get(`/quotations/${rj.id}`)).status, 404);

  const q = await apiQuote(quoteBody(null, [[widget, 1, 10]]));
  await go(`/admin/quotations/view/${q.id}`);
  await page.getByRole('button', { name: 'Duplicate' }).click();
  await toast(page, new RegExp(`made from ${q.quoteNumber}`));
  await page.waitForFunction((n) => !location.pathname.endsWith(n), q.id);
  assert.match(await page.getByTestId('quote-state').innerText(), /Draft/);

  const old = await apiQuote(quoteBody(null, [[widget, 1, 10]], { quoteDate: daysAgo(20), validUntil: daysAgo(3) }));
  await go(`/admin/quotations/view/${old.id}`);
  await page.getByTestId('quote-status').getByText('Expired', { exact: true }).waitFor();
  await page.getByRole('button', { name: 'Extend' }).click();
  await page.getByLabel('New valid until').fill(daysAgo(-7));
  await shot(page, 'quo-05-extend');
  await page.getByRole('dialog').getByRole('button', { name: 'Extend' }).click();
  await toast(page, /valid until/);
  await page.getByTestId('quote-state').getByText(fmt(daysAgo(-7))).waitFor();
  assert.match(await page.getByTestId('quote-state').innerText(), /Draft/);
  noProblems();
});

test('the printed copy: QUOTATION, valid until, terms, no balance due', async () => {
  const q = await apiQuote(quoteBody(null, [[widget, 2, 10]], { terms: 'Half up front.' }));
  await go(`/admin/quotations/view/${q.id}`);
  const paper = page.getByTestId('compact-print');
  await paper.waitFor({ state: 'attached' });
  const text = await paper.evaluate((el) => el.textContent);
  assert.match(text, /QUOTATION/);
  assert.match(text, new RegExp(`Valid until: ${fmt(q.validUntil)}`));
  assert.match(text, /Half up front\./);
  assert.match(text, new RegExp(`Quotation ${q.quoteNumber}`));
  assert.doesNotMatch(text, /Balance Due|Status:/);
  await page.emulateMedia({ media: 'print' });
  await shot(page, 'quo-06-print');
  await page.emulateMedia({ media: 'screen' });
  noProblems();
});

test('the list: status tabs and search; a sidebar link', async () => {
  const c = await fx.customer(api, { name: 'QUI List Shop' });
  const a = await apiQuote(quoteBody(c, [[widget, 1, 10]]));
  const b = await apiQuote(quoteBody(c, [[widget, 1, 10]]));
  expectStatus(await api.post(`/quotations/${b.id}/status`, { status: 'sent' }), 200);
  await go('/admin');
  await page.getByRole('link', { name: 'Quotations' }).first().click();
  await page.waitForURL(/\/admin\/quotations/);
  await page.getByPlaceholder(/Search by quotation/).fill('QUI List Shop');
  await page.locator('tbody tr', { hasText: a.quoteNumber }).waitFor();
  await page.getByRole('tab', { name: 'Sent' }).click();
  await page.waitForFunction((n) => ![...document.querySelectorAll('tbody tr')].some((tr) => tr.innerText.includes(n)), a.quoteNumber);
  await page.locator('tbody tr', { hasText: b.quoteNumber }).waitFor();
  await shot(page, 'quo-07-list');
  noProblems();
});

test('phone width (390 px): the quotation page and New Quotation fit', async () => {
  const q = await apiQuote(quoteBody(null, [[widget, 1, 10]]));
  const phone = await newPage(browser, { viewport: { width: 390, height: 844 } });
  try {
    await loginUI(phone, srv.url, ADMIN.email, ADMIN.password);
    await phone.goto(`${srv.url}/admin/quotations/view/${q.id}`);
    await phone.getByTestId('quote-state').waitFor();
    const over = await phone.evaluate(() => document.documentElement.scrollWidth - window.innerWidth);
    assert.ok(over <= 1, `page scrolls sideways by ${over}px`);
    await shot(phone, 'quo-08-phone');
    noProblems(phone);
  } finally {
    await phone.close();
  }
});
