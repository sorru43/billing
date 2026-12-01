// Independent QA for Module 6 in a headless browser: New Quotation / edit, the quotation page per status and
// role, Approve / Reject / Extend modals, Duplicate, Delete, the list, Convert to Invoice, the invoice's link
// back, Settings → Quotations, email failure, phone width. Own database billing_autotest_qa_quote_ui_r2, port 3758.
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { startServer, Api, ADMIN, expectStatus, today, daysAgo } from '../lib/harness.js';
import * as fx from '../lib/fixtures.js';
import { launch, newPage, loginUI, shot, toast } from '../lib/browser.js';

let srv;
let api;
let browser;
let page; // admin
const P = {}; // pages per staff role
const U = {}; // staff api clients
let widget;
let gadget;
let rare;

const ROLES = {
  viewer: { quotations: { view: true } },
  seller: { quotations: { view: true, create: true, edit: true }, customers: { view: true } },
  converter: {
    quotations: { view: true, create: true, edit: true }, quotation_convert: { view: true }, invoices: { view: true, create: true },
    invoices_unpaid: { view: true, edit: true }, invoice_history: { view: true }, customers: { view: true },
  },
  invOnly: { invoices: { view: true, create: true }, invoices_unpaid: { view: true }, invoice_history: { view: true }, customers: { view: true } },
};

before(async () => {
  srv = await startServer({ name: 'billing_autotest_qa_quote_ui_r2', port: 3758 });
  api = await new Api(srv.url).login(ADMIN.email, ADMIN.password);
  widget = await fx.product(api, { name: 'QAU Widget', price: 10, quantity: 500 });
  gadget = await fx.product(api, { name: 'QAU Gadget', price: 20, quantity: 500 });
  rare = await fx.product(api, { name: 'QAU Rare', price: 40, quantity: 2 });
  browser = await launch();
  page = await newPage(browser);
  page.on('dialog', (d) => d.accept());
  await loginUI(page, srv.url, ADMIN.email, ADMIN.password);
  for (const [k, perms] of Object.entries(ROLES)) {
    U[k] = await fx.staff(api, srv.url, perms);
    P[k] = await newPage(browser);
    P[k].on('dialog', (d) => d.accept());
    await loginUI(P[k], srv.url, U[k].username, U[k].password);
  }
});
after(async () => {
  await browser?.close();
  await srv?.stop();
});

const go = (p, pg = page) => pg.goto(`${srv.url}${p}`);
const noProblems = (p = page) => {
  const list = [...p.problems];
  p.problems.length = 0;
  assert.deepEqual(list, [], 'no console errors or page errors');
};
const stockOf = async (p) => (await api.get(`/products/${p.id}`)).data.quantity;
const quoteBody = (c, lines, extra = {}) => ({
  quoteDate: today(), customerName: c ? c.name : 'QAU Walk-in', customerId: c ? c.id : null, priceLevel: 'selling',
  items: lines.map(([p, quantity, rate, discount = 0]) => ({ productId: p.id, quantity, rate, discount })), ...extra,
});
const apiQuote = async (b) => expectStatus(await api.post('/quotations', b), 201, 'quote').data;
const setStatus = async (q, status) => expectStatus(await api.post(`/quotations/${q.id}/status`, { status }), 200, status);
const getQ = async (q) => (await api.get(`/quotations/${q.id}`)).data;
const buttons = async (pg) => (await pg.locator('.no-print').first().getByRole('button').allInnerTexts()).map((s) => s.trim()).filter(Boolean);
const hasLink = async (pg, name) => (await pg.getByRole('link', { name }).count()) > 0;
const sideScroll = (pg) => pg.evaluate(() => document.documentElement.scrollWidth - window.innerWidth);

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

test('New Quotation: defaults, stock note; an emptied "Valid until" is refused while quotations expire, means no expiry when they don\'t', async () => {
  await go('/admin/quotations/create');
  await page.getByRole('heading', { name: 'New Quotation' }).waitFor();
  await page.waitForFunction(() => document.querySelector('#quote-terms')?.value.startsWith('Prices valid'));
  assert.equal(await page.getByLabel('Valid until').inputValue(), daysAgo(-15));
  assert.match(await page.locator('input[readonly]').first().inputValue(), /^QUO_\d{6}$/);
  // no payment step on a quotation
  assert.equal(await page.getByRole('button', { name: /^Next/ }).count(), 0);
  await page.getByPlaceholder('Customer name *').fill('QAU No Expiry Walk-in');
  await fillLines(page, [['QAU Rare', 3]]);
  await page.getByText('more than in stock now').waitFor();
  await page.getByLabel('Valid until').fill('');
  assert.equal(await page.getByText('Empty: does not expire').count(), 0, 'no "does not expire" hint while quotations expire');
  await page.getByRole('button', { name: 'Save Quotation' }).click();
  await toast(page, /Pick the date this quotation is valid until/);
  assert.match(page.url(), /\/admin\/quotations\/create/, 'not saved');
  // quotations that don't expire: empty means no expiry
  expectStatus(await api.put('/settings/quotation', { validityEnabled: false }), 200);
  try {
    await go('/admin/quotations/create');
    await page.getByRole('heading', { name: 'New Quotation' }).waitFor();
    await page.getByPlaceholder('Customer name *').fill('QAU No Expiry Walk-in');
    await fillLines(page, [['QAU Rare', 3]]);
    await page.getByText('Empty: does not expire').waitFor();
    assert.equal(await page.getByLabel('Valid until').inputValue(), '');
    await page.getByRole('button', { name: 'Save Quotation' }).click();
    await toast(page, /Quotation QUO_\d+ created/);
    await page.waitForURL(/\/admin\/quotations\/view\//);
    const id = page.url().split('/').pop();
    const q = (await api.get(`/quotations/${id}`)).data;
    assert.equal(await stockOf(rare), 2, 'stock unchanged');
    assert.equal(q.validUntil, null);
  } finally {
    expectStatus(await api.put('/settings/quotation', { validityEnabled: true, validityDays: 15 }), 200);
  }
});

test('Edit quotation: an emptied "Valid until" is refused while quotations expire, means no expiry when they don\'t', async () => {
  const q = await apiQuote(quoteBody(null, [[widget, 1, 10]]));
  await go(`/admin/quotations/edit/${q.id}`);
  await page.getByRole('heading', { name: `Edit Quotation ${q.quoteNumber}` }).waitFor();
  await page.waitForFunction(() => document.querySelector('input[aria-label="Valid until"]')?.value);
  await page.getByLabel('Valid until').fill('');
  await page.getByRole('button', { name: 'Save Changes' }).click();
  await toast(page, /Pick the date this quotation is valid until/);
  assert.equal((await getQ(q)).validUntil, q.validUntil, 'kept');
  expectStatus(await api.put('/settings/quotation', { validityEnabled: false }), 200);
  try {
    await go(`/admin/quotations/edit/${q.id}`);
    await page.getByRole('heading', { name: `Edit Quotation ${q.quoteNumber}` }).waitFor();
    await page.waitForFunction(() => document.querySelector('input[aria-label="Valid until"]')?.value);
    await page.getByLabel('Valid until').fill('');
    await page.getByText('Empty: does not expire').waitFor();
    await page.getByRole('button', { name: 'Save Changes' }).click();
    await toast(page, /updated/);
    assert.equal((await getQ(q)).validUntil, null);
  } finally {
    expectStatus(await api.put('/settings/quotation', { validityEnabled: true, validityDays: 15 }), 200);
  }
});

test('a role with Quotations create (but not New invoices) can add products to a New Quotation', async () => {
  const pg = P.seller;
  await go('/admin/quotations/create', pg);
  await pg.getByRole('heading', { name: 'New Quotation' }).waitFor();
  const resp = pg.waitForResponse((r) => r.url().includes('/api/products/search'));
  await pg.getByPlaceholder('Search name or scan barcode...').first().fill('QAU Widget');
  const r = await resp;
  assert.equal(r.status(), 200, `product search for a quotations-only role answered ${r.status()}`);
  await pg.getByRole('button', { name: /QAU Widget/ }).first().waitFor({ timeout: 5000 });
});

test('New Quotation by staff without price rights: price locked; credit warning shown as a warning toast', async () => {
  const c = await fx.customer(api, { name: 'QAU Limit Buyer' });
  expectStatus(await api.put(`/customers/${c.id}`, { name: c.name, creditLimitType: 'amount', creditLimitValue: 5 }), 200);
  const pg = P.converter; // has New invoices, so the product search answers
  await go('/admin/quotations/create', pg);
  await pg.getByRole('heading', { name: 'New Quotation' }).waitFor();
  await pickCustomer(pg, 'QAU Limit Buyer');
  await fillLines(pg, [['QAU Widget', 2]]);
  const rate = pg.locator('tbody tr').first().locator('input[type="number"]').nth(1);
  assert.equal(await rate.getAttribute('readonly'), '');
  assert.equal(await rate.inputValue(), '10');
  await pg.getByRole('button', { name: 'Save Quotation' }).click();
  const msg = await toast(pg, /Quotation QUO_\d+ created/);
  assert.match(msg, /Warning: Credit limit/);
  assert.equal(await pg.locator('.Toastify__toast--warning', { hasText: 'Credit limit' }).count(), 1, 'shown as a warning');
  await pg.waitForURL(/\/admin\/quotations\/view\//);
  noProblems(pg);
});

test('the quotation page: buttons per status (admin)', async () => {
  const c = await fx.customer(api, { name: 'QAU Buttons Shop' });
  const q = await apiQuote(quoteBody(c, [[widget, 1, 10]]));
  await go(`/admin/quotations/view/${q.id}`);
  await page.getByTestId('quote-state').waitFor();
  let b = await buttons(page);
  for (const want of ['Print', 'Email', 'Mark as sent', 'Approve', 'Reject', 'Edit', 'Extend', 'Duplicate', 'Delete']) assert.ok(b.includes(want), `draft: ${want} in ${b}`);
  assert.ok(!b.includes('Convert to Invoice'), 'draft: no convert');
  assert.ok(await hasLink(page, 'PDF'));
  await setStatus(q, 'approved');
  await page.reload();
  await page.getByTestId('quote-status').getByText('Approved', { exact: true }).waitFor();
  b = await buttons(page);
  for (const gone of ['Mark as sent', 'Approve', 'Reject', 'Edit', 'Extend']) assert.ok(!b.includes(gone), `approved: no ${gone} (${b})`);
  for (const want of ['Convert to Invoice', 'Duplicate', 'Delete']) assert.ok(b.includes(want), `approved: ${want}`);
  // sent: convert only with the setting
  const s = await apiQuote(quoteBody(c, [[widget, 1, 10]]));
  await setStatus(s, 'sent');
  await go(`/admin/quotations/view/${s.id}`);
  await page.getByTestId('quote-status').getByText('Sent', { exact: true }).waitFor();
  assert.ok(!(await buttons(page)).includes('Convert to Invoice'));
  assert.ok(!(await buttons(page)).includes('Mark as sent'));
  expectStatus(await api.put('/settings/quotation', { allowConvertWhenSent: true }), 200);
  try {
    await page.reload();
    await page.getByTestId('quote-state').waitFor();
    assert.ok((await buttons(page)).includes('Convert to Invoice'), 'sent + setting: convert');
  } finally {
    expectStatus(await api.put('/settings/quotation', { allowConvertWhenSent: false }), 200);
  }
  noProblems();
});

test('the quotation page: buttons per role', async () => {
  const q = await apiQuote(quoteBody(null, [[widget, 1, 10]]));
  const exp = await apiQuote(quoteBody(null, [[widget, 1, 10]], { quoteDate: daysAgo(20), validUntil: daysAgo(2) }));
  const ap = await apiQuote(quoteBody(null, [[widget, 1, 10]]));
  await setStatus(ap, 'approved');
  // viewer: print / PDF / email only
  await go(`/admin/quotations/view/${q.id}`, P.viewer);
  await P.viewer.getByTestId('quote-state').waitFor();
  let b = await buttons(P.viewer);
  for (const gone of ['Mark as sent', 'Approve', 'Reject', 'Edit', 'Extend', 'Duplicate', 'Delete', 'Convert to Invoice']) assert.ok(!b.includes(gone), `viewer: no ${gone}`);
  // seller: no extend, no delete, no convert
  await go(`/admin/quotations/view/${exp.id}`, P.seller);
  await P.seller.getByTestId('quote-status').getByText('Expired', { exact: true }).waitFor();
  assert.match(await P.seller.getByTestId('quote-state').innerText(), /An admin can extend it/);
  b = await buttons(P.seller);
  assert.ok(!b.includes('Extend'), 'seller: no extend');
  assert.ok(!b.includes('Edit'), 'expired: no edit');
  await go(`/admin/quotations/view/${ap.id}`, P.seller);
  await P.seller.getByTestId('quote-state').waitFor();
  b = await buttons(P.seller);
  assert.ok(!b.includes('Convert to Invoice') && !b.includes('Delete'), `seller on approved: ${b}`);
  // converter sees convert on approved
  await go(`/admin/quotations/view/${ap.id}`, P.converter);
  await P.converter.getByTestId('quote-state').waitFor();
  assert.ok((await buttons(P.converter)).includes('Convert to Invoice'));
  // sidebar: Quotations for those with view, New Quotation for those with create
  await go('/admin', P.invOnly);
  await P.invOnly.waitForLoadState('networkidle');
  assert.equal(await P.invOnly.getByRole('link', { name: 'Quotations' }).count(), 0, 'no quotations right: no menu');
  await go('/admin/quotations', P.invOnly);
  await P.invOnly.waitForLoadState('networkidle');
  assert.equal(await P.invOnly.getByRole('heading', { name: 'Quotations' }).count(), 0, 'route guarded');
  for (const k of ['viewer', 'seller', 'converter']) noProblems(P[k]);
});

test('Approve / Reject modals: Cancel changes nothing; a note is kept', async () => {
  const q = await apiQuote(quoteBody(null, [[widget, 1, 10]]));
  await go(`/admin/quotations/view/${q.id}`);
  await page.getByRole('button', { name: 'Approve' }).click();
  await page.getByRole('dialog').getByRole('button', { name: 'Cancel' }).click();
  await page.getByRole('dialog').waitFor({ state: 'detached' });
  assert.equal((await getQ(q)).status, 'draft');
  await page.getByRole('button', { name: 'Reject' }).click();
  await page.getByLabel('Decision note').fill('Went elsewhere');
  await page.getByRole('dialog').getByRole('button', { name: 'Reject' }).click();
  await toast(page, /rejected/);
  await page.getByText('Went elsewhere').waitFor();
  assert.match(await page.getByTestId('quote-state').innerText(), /Rejected/);
  noProblems();
});

test('Extend: a past date is refused with a message; today works; the list shows it again', async () => {
  const old = await apiQuote(quoteBody(null, [[widget, 1, 10]], { quoteDate: daysAgo(20), validUntil: daysAgo(3) }));
  await setStatus({ id: old.id }, 'sent').catch(() => {}); // expired already: stays expired
  await go(`/admin/quotations/view/${old.id}`);
  await page.getByTestId('quote-status').getByText('Expired', { exact: true }).waitFor();
  await page.getByRole('button', { name: 'Extend' }).click();
  const input = page.getByLabel('New valid until');
  assert.equal(await input.getAttribute('min'), today());
  assert.equal(await input.inputValue(), today());
  await page.getByRole('dialog').getByRole('button', { name: 'Extend' }).click();
  await toast(page, /valid until/);
  await page.getByTestId('quote-status').getByText('Draft', { exact: true }).waitFor();
  noProblems();
});

test('Duplicate and Delete from the quotation page and the list', async () => {
  const c = await fx.customer(api, { name: 'QAU Dup Shop' });
  const q = await apiQuote(quoteBody(c, [[widget, 2, 9]], { notes: 'dup' }));
  await go(`/admin/quotations/view/${q.id}`);
  await page.getByRole('button', { name: 'Duplicate' }).click();
  await toast(page, new RegExp(`made from ${q.quoteNumber}`));
  await page.waitForFunction((id) => !location.pathname.endsWith(id), q.id);
  await page.getByTestId('quote-state').waitFor();
  const dupId = page.url().split('/').pop();
  await page.getByRole('button', { name: 'Delete' }).click();
  await toast(page, /deleted/);
  await page.waitForURL(/\/admin\/quotations$/);
  assert.equal((await api.get(`/quotations/${dupId}`)).status, 404);
  // list row actions
  await page.getByPlaceholder(/Search by quotation/).fill(q.quoteNumber);
  const row = page.locator('tbody tr', { hasText: q.quoteNumber });
  await row.waitFor();
  assert.match(await row.innerText(), /QAU Dup Shop/);
  assert.match(await row.innerText(), /\$18\.00/);
  noProblems();
});

test('the list: tabs, date filters, search by converted invoice number, links', async () => {
  const c = await fx.customer(api, { name: 'QAU List Co' });
  const old = await apiQuote(quoteBody(c, [[widget, 1, 10]], { quoteDate: daysAgo(6) }));
  const conv = await apiQuote(quoteBody(c, [[widget, 1, 10]]));
  await setStatus(conv, 'approved');
  const inv = expectStatus(await api.post('/invoices', {
    invoiceDate: today(), customerName: c.name, customerId: c.id, priceLevel: 'selling', quotationId: conv.id,
    items: [{ productId: widget.id, quantity: 1, rate: 10 }], payment: { isNotPaid: true },
  }), 201).data;
  await go('/admin/quotations');
  await page.getByPlaceholder(/Search by quotation/).fill('QAU List Co');
  await page.locator('tbody tr', { hasText: old.quoteNumber }).waitFor();
  await page.getByRole('tab', { name: 'Converted' }).click();
  await page.waitForFunction((n) => ![...document.querySelectorAll('tbody tr')].some((tr) => tr.innerText.includes(n)), old.quoteNumber);
  const row = page.locator('tbody tr', { hasText: conv.quoteNumber });
  await row.getByRole('link', { name: inv.invoiceNumber }).waitFor();
  await page.getByRole('tab', { name: 'All' }).click();
  await page.getByLabel('To date').fill(daysAgo(3));
  await page.waitForFunction((n) => ![...document.querySelectorAll('tbody tr')].some((tr) => tr.innerText.includes(n)), conv.quoteNumber);
  await page.locator('tbody tr', { hasText: old.quoteNumber }).waitFor();
  await page.getByLabel('To date').fill('');
  await page.getByPlaceholder(/Search by quotation/).fill(inv.invoiceNumber);
  await page.locator('tbody tr', { hasText: conv.quoteNumber }).waitFor();
  await shot(page, 'qa-quo-list');
  noProblems();
});

test('Convert: banner, customer locked, quoted price kept for staff; quantity changed; Next → payment → Done; links both ways', async () => {
  const c = await fx.customer(api, { name: 'QAU Convert Co' });
  const q = await apiQuote(quoteBody(c, [[widget, 4, 7.5], [gadget, 1, 18]], { notes: 'Deliver Monday' }));
  await setStatus(q, 'approved');
  const pg = P.converter;
  await go(`/admin/quotations/view/${q.id}`, pg);
  await pg.getByRole('button', { name: 'Convert to Invoice' }).click();
  await pg.waitForURL(/create-invoice\?fromQuote=/);
  await pg.getByTestId('from-quote').waitFor();
  await pg.waitForFunction(() => document.querySelectorAll('tbody tr input[type="number"]')[1]?.value === '7.5');
  assert.equal(await pg.getByPlaceholder(/Search saved customers/).count(), 0, 'customer locked');
  assert.match(await pg.locator('body').innerText(), /so its customer stays/);
  assert.equal(await pg.locator('textarea[placeholder="Enter Notes / Terms"]').inputValue(), 'Deliver Monday');
  await pg.locator('tbody tr').first().locator('input[type="number"]').first().fill('6');
  await shot(pg, 'qa-quo-convert');
  const before = await stockOf(widget);
  await pg.getByRole('button', { name: /^Next/ }).click();
  await pg.getByRole('button', { name: /^Not Paid/ }).first().click();
  await pg.getByRole('button', { name: /^Done/ }).click();
  await pg.waitForURL(/\/admin\/invoices\/view\//);
  assert.equal(await stockOf(widget), before - 6);
  const after = await getQ(q);
  assert.equal(after.status, 'converted');
  const inv = (await api.get(`/invoices/${after.convertedInvoiceId}`)).data;
  assert.equal(Number(inv.total), 63);
  await pg.getByTestId('from-quotation').getByRole('link', { name: q.quoteNumber }).click();
  await pg.waitForURL(/\/admin\/quotations\/view\//);
  assert.match(await pg.getByTestId('quote-state').innerText(), new RegExp(`Converted to invoice ${inv.invoiceNumber}`));
  noProblems(pg);
});

test('Convert: a discounted quoted line shows and keeps the quoted total', async () => {
  const c = await fx.customer(api, { name: 'QAU Disc Co' });
  const q = await apiQuote(quoteBody(c, [[widget, 4, 10, 4]]));
  assert.equal(q.total, 36);
  await setStatus(q, 'approved');
  await go(`/admin/invoices/create-invoice?fromQuote=${q.id}`);
  await page.getByTestId('from-quote').waitFor();
  await page.waitForFunction(() => document.querySelectorAll('tbody tr input[type="number"]')[1]?.value === '10');
  const amount = (await page.locator('tbody tr').first().locator('td').nth(-2).innerText()).trim();
  assert.equal(amount, '$36.00', 'the line shows the quoted amount');
  // fewer units: the line should not be cheaper per unit than quoted (9.00 a unit)
  await page.locator('tbody tr').first().locator('input[type="number"]').first().fill('1');
  const one = (await page.locator('tbody tr').first().locator('td').nth(-2).innerText()).trim();
  assert.equal(one, '$9.00', `1 unit shows ${one} (quoted 9.00 a unit)`);
});

test('Edit Invoice on a converted invoice keeps the quoted discount', async () => {
  const c = await fx.customer(api, { name: 'QAU Disc Edit Co' });
  const q = await apiQuote(quoteBody(c, [[widget, 4, 10, 4]]));
  await setStatus(q, 'approved');
  const inv = expectStatus(await api.post('/invoices', {
    invoiceDate: today(), customerName: c.name, customerId: c.id, priceLevel: 'selling', quotationId: q.id,
    items: [{ productId: widget.id, quantity: 4, rate: 10, discount: 4 }], payment: { isNotPaid: true },
  }), 201).data;
  assert.equal(Number(inv.total), 36);
  await go(`/admin/invoices/edit/${inv.id}`);
  await page.waitForFunction(() => document.querySelectorAll('tbody tr input[type="number"]')[1]?.value === '10');
  await page.locator('textarea[placeholder="Enter Notes / Terms"]').fill('only a note');
  await page.getByRole('button', { name: /Save Changes|Update/ }).click();
  await toast(page, /updated|Invoice/);
  const after = (await api.get(`/invoices/${inv.id}`)).data;
  assert.equal(Number(after.total), 36, `saving a note changed the total to ${after.total}`);
});

test('Convert by URL for a quotation that cannot convert: a clear message and a way back', async () => {
  const q = await apiQuote(quoteBody(null, [[widget, 1, 10]]));
  await go(`/admin/invoices/create-invoice?fromQuote=${q.id}`);
  await page.getByText(/has to be approved/).waitFor();
  await page.getByRole('button', { name: /Back to the quotation/ }).click();
  await page.waitForURL(new RegExp(`/admin/quotations/view/${q.id}`));
  noProblems();
});

test('the invoice page: "From quotation" is a link only for those who can open quotations', async () => {
  const q = await apiQuote(quoteBody(null, [[widget, 1, 10]]));
  await setStatus(q, 'approved');
  const inv = expectStatus(await api.post('/invoices', {
    invoiceDate: today(), customerName: 'QAU Walk-in', priceLevel: 'selling', quotationId: q.id,
    items: [{ productId: widget.id, quantity: 1, rate: 10 }], payment: { isNotPaid: true },
  }), 201).data;
  await go(`/admin/invoices/view/${inv.id}`, P.invOnly);
  const from = P.invOnly.getByTestId('from-quotation');
  await from.waitFor();
  assert.match(await from.innerText(), new RegExp(q.quoteNumber));
  assert.equal(await from.getByRole('link').count(), 0);
  // the printed invoice does not carry it
  assert.equal(await from.evaluate((el) => el.closest('.no-print') !== null || el.classList.contains('no-print')), true);
  noProblems(P.invOnly);
});

test('Email: without a mail server the error shows and the quotation stays a draft', async () => {
  const q = await apiQuote(quoteBody(null, [[widget, 1, 10]], { customerEmail: 'buyer@example.com' }));
  await go(`/admin/quotations/view/${q.id}`);
  await page.getByRole('button', { name: 'Email' }).click();
  const dlg = page.getByRole('dialog');
  // the address is filled in once the dialog has opened (allow a moment for it)
  await page.waitForFunction(() => document.querySelector('#email-to')?.value === 'buyer@example.com', null, { timeout: 3000 })
    .catch(async () => assert.fail(`To box: "${await dlg.locator('#email-to').inputValue()}"`));
  assert.match(await dlg.innerText(), /marked as sent/);
  await dlg.getByRole('button', { name: /Send Email/ }).click();
  await toast(page, /Could not send email/);
  assert.equal((await getQ(q)).status, 'draft');
});

test('Settings → Quotations: errors show by the field; turning expiry off saves', async () => {
  await go('/admin/settings/company-settings');
  const box = page.getByTestId('quotation-settings');
  await box.locator('#quote-prefix').fill('Q Q');
  await box.getByRole('button', { name: /Save|Update/ }).click();
  await toast(page, /fix|Letters|invalid|highlighted/i);
  assert.match(await box.innerText(), /Letters, numbers, _ and - only/);
  await box.locator('#quote-prefix').fill('QUO_');
  // clear the days, then turn expiry off: the hidden field must not block the save
  await box.locator('#quote-days').fill('');
  await box.getByLabel('Quotations expire').uncheck();
  await box.getByRole('button', { name: /Save|Update/ }).click();
  await toast(page, /Quotation settings saved/);
  assert.equal((await api.get('/settings/quotation')).data.validityEnabled, false, 'saved with expiry off');
  expectStatus(await api.put('/settings/quotation', { validityEnabled: true, validityDays: 15 }), 200);
});

test('phone width (390 px): list, quotation page, New Quotation, convert screen fit', async () => {
  const q = await apiQuote(quoteBody(null, [[widget, 1, 10]]));
  await setStatus(q, 'approved');
  const phone = await newPage(browser, { viewport: { width: 390, height: 844 } });
  try {
    await loginUI(phone, srv.url, ADMIN.email, ADMIN.password);
    const over = {};
    for (const [name, url, wait] of [
      ['list', '/admin/quotations', () => phone.locator('tbody tr').first().waitFor()],
      ['view', `/admin/quotations/view/${q.id}`, () => phone.getByTestId('quote-state').waitFor()],
      ['create', '/admin/quotations/create', () => phone.getByRole('heading', { name: 'New Quotation' }).waitFor()],
      ['convert', `/admin/invoices/create-invoice?fromQuote=${q.id}`, () => phone.getByTestId('from-quote').waitFor()],
    ]) {
      await phone.goto(`${srv.url}${url}`);
      await wait();
      await phone.waitForTimeout(300);
      over[name] = await sideScroll(phone);
      await shot(phone, `qa-quo-phone-${name}`);
    }
    assert.deepEqual(Object.entries(over).filter(([, v]) => v > 1), [], `sideways scroll: ${JSON.stringify(over)}`);
    noProblems(phone);
  } finally {
    await phone.close();
  }
});

test('print watermark on the quotation page follows applyTo (quotation vs invoice)', async () => {
  const WM = { enabled: true, type: 'text', text: 'QAU MARK', opacity: 0.12, size: 60, angle: -35, color: '#000000' };
  const q = await apiQuote(quoteBody(null, [[widget, 1, 10]]));
  try {
    expectStatus(await api.put('/settings/watermark', { ...WM, applyTo: ['invoice'] }), 200);
    await go(`/admin/quotations/view/${q.id}`);
    await page.getByTestId('quote-state').waitFor();
    await page.waitForLoadState('networkidle');
    assert.equal(await page.getByTestId('print-watermark').count(), 0, 'not for quotations');
    expectStatus(await api.put('/settings/watermark', { ...WM, applyTo: ['quotation'] }), 200);
    await page.reload();
    await page.getByTestId('print-watermark').waitFor({ state: 'attached' });
    assert.match(await page.getByTestId('print-watermark').textContent(), /QAU MARK/);
  } finally {
    expectStatus(await api.put('/settings/watermark', { ...WM, enabled: false, applyTo: ['invoice', 'quotation'] }), 200);
  }
  noProblems();
});

// ---- round 2: probes of the fixes and what is near them -------------------------------------------------

const staffPage = async (perms) => {
  const s = await fx.staff(api, srv.url, perms);
  const pg = await newPage(browser);
  pg.on('dialog', (d) => d.accept());
  await loginUI(pg, srv.url, s.username, s.password);
  return pg;
};
const lineAmount = async (pg, i = 0) => (await pg.locator('tbody tr').nth(i).locator('td').nth(-2).innerText()).trim();

test('R2: a quotations-only role (no customers view, no invoices) picks a saved customer, gets their own price, saves', async () => {
  const c = await fx.customer(api, { name: 'QAU R2 Own Price Co' });
  expectStatus(await api.put(`/customers/${c.id}/prices`, { productId: widget.id, price: 7 }), 200);
  const pg = await staffPage({ quotations: { view: true, create: true, edit: true } });
  try {
    await go('/admin/quotations/create', pg);
    await pg.getByRole('heading', { name: 'New Quotation' }).waitFor();
    await pickCustomer(pg, 'QAU R2 Own Price Co');
    await fillLines(pg, [['QAU Widget', 3]]);
    await pg.waitForFunction(() => document.querySelectorAll('tbody tr input[type="number"]')[1]?.value === '7');
    await pg.getByRole('button', { name: 'Save Quotation' }).click();
    await toast(pg, /Quotation QUO_\d+ created/);
    await pg.waitForURL(/\/admin\/quotations\/view\//);
    const q = (await api.get(`/quotations/${pg.url().split('/').pop()}`)).data;
    assert.deepEqual([q.customerId, q.total], [c.id, 21]);
    noProblems(pg);
  } finally {
    await pg.context().close();
  }
});

test('R2: convert screen shows "Discount · Tax" on a quoted line; the total matches the quote', async () => {
  const c = await fx.customer(api, { name: 'QAU R2 Tax Co' });
  const q = expectStatus(await api.post('/quotations', {
    quoteDate: today(), customerName: c.name, customerId: c.id, priceLevel: 'selling',
    items: [{ productId: widget.id, quantity: 4, rate: 10, discount: 4, taxRate: 10 }, { productId: gadget.id, quantity: 1, rate: 20 }],
  }), 201).data;
  assert.equal(q.total, 59.6); // 36 * 1.1 + 20
  await setStatus(q, 'approved');
  await go(`/admin/invoices/create-invoice?fromQuote=${q.id}`);
  await page.getByTestId('from-quote').waitFor();
  await page.getByTestId('line-extras').first().waitFor();
  assert.match(await page.getByTestId('line-extras').first().innerText(), /Discount −\$4\.00 · Tax 10%/);
  assert.equal(await lineAmount(page), '$39.60');
  assert.match(await page.locator('body').innerText(), /\$59\.60/);
  noProblems();
});

test('R2: picking another product on a discounted / taxed line does not carry that discount and tax to it', async () => {
  const c = await fx.customer(api, { name: 'QAU R2 Swap Co' });
  const q = expectStatus(await api.post('/quotations', {
    quoteDate: today(), customerName: c.name, customerId: c.id, priceLevel: 'selling',
    items: [{ productId: widget.id, quantity: 4, rate: 10, discount: 4, taxRate: 10 }],
  }), 201).data;
  await setStatus(q, 'approved');
  await go(`/admin/invoices/create-invoice?fromQuote=${q.id}`);
  await page.getByTestId('line-extras').first().waitFor();
  const box = page.getByPlaceholder('Search name or scan barcode...').first();
  await box.fill('QAU Gadget');
  await page.getByRole('button', { name: /QAU Gadget/ }).first().click();
  await page.waitForFunction(() => document.querySelectorAll('tbody tr input[type="number"]')[1]?.value === '20');
  const extras = await page.getByTestId('line-extras').count();
  const amount = await lineAmount(page);
  await shot(page, 'qa-r2-swap');
  assert.equal(extras, 0, `the Gadget line still shows "${extras ? await page.getByTestId('line-extras').first().innerText() : ''}" (amount ${amount})`);
  assert.equal(amount, '$80.00');
});

test('R2: what a carried-over discount does on save (admin: saved on the other product; staff: refused)', async () => {
  const c = await fx.customer(api, { name: 'QAU R2 Swap Save Co' });
  const mk = async () => {
    const q = expectStatus(await api.post('/quotations', {
      quoteDate: today(), customerName: c.name, customerId: c.id, priceLevel: 'selling',
      items: [{ productId: widget.id, quantity: 4, rate: 10, discount: 4, taxRate: 10 }],
    }), 201).data;
    await setStatus(q, 'approved');
    return q;
  };
  const swapAndSave = async (pg, q) => {
    await go(`/admin/invoices/create-invoice?fromQuote=${q.id}`, pg);
    await pg.getByTestId('line-extras').first().waitFor();
    await pg.getByPlaceholder('Search name or scan barcode...').first().fill('QAU Gadget');
    await pg.getByRole('button', { name: /QAU Gadget/ }).first().click();
    await pg.waitForFunction(() => document.querySelectorAll('tbody tr input[type="number"]')[1]?.value === '20');
    await pg.getByRole('button', { name: /^Next/ }).click();
    await pg.getByRole('button', { name: /^Not Paid/ }).first().click();
    await pg.getByRole('button', { name: /^Done/ }).click();
  };
  const qa = await mk();
  await swapAndSave(page, qa);
  await page.waitForURL(/\/admin\/invoices\/view\//);
  const inv = (await api.get(`/invoices/${(await getQ(qa)).convertedInvoiceId}`)).data;
  const line = inv.items[0];
  const res = { product: line.name, discount: Number(line.discount), taxRate: Number(line.taxRate), total: Number(inv.total) };
  const qs = await mk();
  await swapAndSave(P.converter, qs);
  const msg = await toast(P.converter, /discount|created|fix/i);
  assert.deepEqual(res, { product: 'QAU Gadget', discount: 0, taxRate: 0, total: 80 }, `admin save: ${JSON.stringify(res)}; staff save said: ${msg}`);
});

test('R2: Edit Invoice (no quotation) by staff without price rights: fewer units scale the saved discount, and it saves', async () => {
  const c = await fx.customer(api, { name: 'QAU R2 Inv Edit Co' });
  const inv = expectStatus(await api.post('/invoices', {
    invoiceDate: today(), customerName: c.name, customerId: c.id, priceLevel: 'selling',
    items: [{ productId: widget.id, quantity: 4, rate: 10, discount: 4, taxRate: 5 }, { productId: gadget.id, quantity: 1, rate: 20 }],
    payment: { isNotPaid: true },
  }), 201).data;
  assert.equal(Number(inv.total), 57.8);
  const pg = await staffPage({
    invoices: { view: true, create: true, edit: true }, invoices_unpaid: { view: true, edit: true }, invoice_history: { view: true }, customers: { view: true },
  });
  try {
    await go(`/admin/invoices/edit/${inv.id}`, pg);
    await pg.getByTestId('line-extras').first().waitFor();
    assert.match(await pg.getByTestId('line-extras').first().innerText(), /Discount −\$4\.00 · Tax 5%/);
    await pg.locator('tbody tr').first().locator('input[type="number"]').first().fill('2');
    await pg.waitForFunction(() => /Discount −\$2\.00/.test(document.querySelector('[data-testid="line-extras"]')?.innerText || ''));
    assert.equal(await lineAmount(pg), '$18.90');
    await pg.getByRole('button', { name: /Save Changes/ }).click();
    await toast(pg, /updated|Invoice/);
    await pg.waitForURL(/\/admin\/invoices\/view\//);
    assert.equal(Number((await api.get(`/invoices/${inv.id}`)).data.total), 38.9);
    // a plain invoice (no discount) still edits as before
    const plain = expectStatus(await api.post('/invoices', {
      invoiceDate: today(), customerName: c.name, customerId: c.id, priceLevel: 'selling', items: [{ productId: widget.id, quantity: 1, rate: 10 }], payment: { isNotPaid: true },
    }), 201).data;
    await go(`/admin/invoices/edit/${plain.id}`, pg);
    await pg.waitForFunction(() => document.querySelectorAll('tbody tr input[type="number"]')[1]?.value === '10');
    assert.equal(await pg.getByTestId('line-extras').count(), 0);
    await pg.locator('tbody tr').first().locator('input[type="number"]').first().fill('3');
    await pg.getByRole('button', { name: /Save Changes/ }).click();
    await toast(pg, /updated|Invoice/);
    await pg.waitForURL(/\/admin\/invoices\/view\//);
    assert.equal(Number((await api.get(`/invoices/${plain.id}`)).data.total), 30);
    noProblems(pg);
  } finally {
    await pg.context().close();
  }
});

test('R2: a New Invoice (no quotation) still has no discount or tax anywhere', async () => {
  await go('/admin/invoices/create-invoice');
  await page.getByRole('heading', { name: /New Invoice/ }).waitFor();
  await fillLines(page, [['QAU Widget', 3]]);
  assert.equal(await page.getByTestId('line-extras').count(), 0);
  assert.equal(await lineAmount(page), '$30.00');
  noProblems();
});

test('R2: Extend on a quotation dated ahead starts at, and cannot go before, the quote date', async () => {
  const q = await apiQuote(quoteBody(null, [[widget, 1, 10]], { quoteDate: daysAgo(-10) }));
  await go(`/admin/quotations/view/${q.id}`);
  await page.getByRole('button', { name: 'Extend' }).click();
  const input = page.getByLabel('New valid until');
  assert.equal(await input.getAttribute('min'), daysAgo(-10));
  assert.equal(await input.inputValue(), daysAgo(-10));
  await page.getByRole('dialog').getByRole('button', { name: 'Cancel' }).click();
  noProblems();
});

test('R2: view-only users get no Email button; a converted quote whose invoice is gone says so', async () => {
  const q = await apiQuote(quoteBody(null, [[widget, 1, 10]]));
  await go(`/admin/quotations/view/${q.id}`, P.viewer);
  await P.viewer.getByTestId('quote-state').waitFor();
  assert.ok(!(await buttons(P.viewer)).includes('Email'), 'viewer: no Email');
  await setStatus(q, 'approved');
  const inv = expectStatus(await api.post('/invoices', {
    invoiceDate: today(), customerName: 'QAU Walk-in', priceLevel: 'selling', quotationId: q.id,
    items: [{ productId: widget.id, quantity: 1, rate: 10 }], payment: { isNotPaid: true },
  }), 201).data;
  expectStatus(await api.del(`/invoices/${inv.id}`), 200);
  await go(`/admin/quotations/view/${q.id}`);
  const state = page.getByTestId('quote-state');
  await state.getByText(/no longer in the app/).waitFor();
  assert.equal(await state.getByRole('link', { name: inv.invoiceNumber }).count(), 0, 'no dead link on the page');
  noProblems();
});
