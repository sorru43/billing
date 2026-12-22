// The quotation screen's "Raw print" in a headless browser: Settings → Raw Print picks the parts, the button
// prints only those, and the normal Print stays complete. Chrome's print to PDF is read back.
// Own database and port: billing_autotest_raw_print_ui on 3821.
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { startServer, Api, ADMIN, expectStatus, today } from '../lib/harness.js';
import * as fx from '../lib/fixtures.js';
import { launch, newPage, loginUI, shot, toast } from '../lib/browser.js';
import { pdfPages } from '../lib/pdf.js';

let srv;
let api;
let browser;
let page;
let quote;
let shop;
let prods;

before(async () => {
  srv = await startServer({ name: 'billing_autotest_raw_print_ui', port: 3821 });
  api = await new Api(srv.url).login(ADMIN.email, ADMIN.password);
  shop = (await api.get('/settings/company')).data.companyName;
  const cat = await fx.category(api, 'Raw Print Tobacco');
  prods = [];
  for (const [i, name] of ['Raw Classic King Size Slim 50pk', 'Backwoods Honey Berry 5pk', 'Bic Classic Lighters 50ct Tray'].entries()) {
    prods.push(expectStatus(await api.post('/products', { name, cost: 1, selling_price: 10 + i, top_customer_price: 10, jobber_price: 10, quantity: 500, category_id: cat.id, barcode: `8830000${100 + i}` }), 201).data);
  }
  const c = await fx.customer(api, { name: 'Raw Print Smoke Shop' });
  quote = expectStatus(await api.post('/quotations', {
    quoteDate: today(), customerName: c.name, customerId: c.id, customerAddress: '77 Harbor Rd\nSpringfield IL', priceLevel: 'selling',
    notes: 'Deliver to the back door', items: prods.map((p, i) => ({ productId: p.id, quantity: 2 + i, rate: 10 + i })),
  }), 201, 'quotation').data;
  browser = await launch();
  page = await newPage(browser);
  await loginUI(page, srv.url, ADMIN.email, ADMIN.password);
});
after(async () => {
  await browser?.close();
  await srv?.stop();
});

const noProblems = () => assert.deepEqual(page.problems, [], 'no console errors or page errors');
// Chrome's print of the page as it is now, read back; kept in SHOTS_DIR to look at
async function printed(name) {
  await page.evaluate(() => document.fonts.ready);
  await page.emulateMedia({ media: null });
  const buf = await page.pdf({ format: 'A4', preferCSSPageSize: true, printBackground: true });
  if (process.env.SHOTS_DIR) {
    fs.mkdirSync(process.env.SHOTS_DIR, { recursive: true });
    fs.writeFileSync(path.join(process.env.SHOTS_DIR, `${name}.pdf`), buf);
  }
  return (await pdfPages(buf)).map((p) => p.text).join('\n');
}
async function openQuote() {
  await page.goto(`${srv.url}/admin/quotations/view/${quote.id}`);
  await page.getByText(quote.quoteNumber).first().waitFor();
  await page.getByTestId('compact-print').waitFor({ state: 'attached' });
  // the dialog can't open headless: Raw print's window.print() leaves the raw copy in place until "afterprint"
  await page.evaluate(() => {
    window.__prints = 0;
    window.print = () => { window.__prints += 1; };
  });
}
const finishPrint = () => page.evaluate(() => window.dispatchEvent(new Event('afterprint')));

test('defaults: Raw print has the lines, prices and totals only; the normal Print keeps everything', async () => {
  await openQuote();
  const full = await printed('quote-normal-print');
  for (const s of [shop, 'QUOTATION', quote.quoteNumber, 'Raw Print Smoke Shop', 'BILL TO', 'Deliver to the back door']) assert.ok(full.includes(s), `normal print has ${s}`);

  await page.getByRole('button', { name: 'Raw print' }).click();
  await page.waitForFunction(() => window.__prints === 1);
  const raw = await printed('quote-raw-print-default');
  for (const s of [shop, 'QUOTATION', quote.quoteNumber, 'Raw Print Smoke Shop', 'Harbor Rd', 'BILL TO', 'SHIP TO', 'Date:', 'Deliver to the back door']) {
    assert.ok(!raw.includes(s), `"${s}" is not on the raw print`);
  }
  for (const s of ['Raw Classic King Size Slim 50pk', 'Bic Classic Lighters 50ct Tray', 'Unit Price', '8830000100', 'Total items: 3', 'Total']) assert.ok(raw.includes(s), `raw print has ${s}`);
  // the quotation's own total: 2×10 + 3×11 + 4×12 = 101
  assert.match(raw, /\$101\.00/);

  await finishPrint();
  const back = await printed('quote-after-raw');
  assert.ok(back.includes(quote.quoteNumber), 'after printing, the normal copy is back');
  noProblems();
});

test('Settings → Raw Print: the ticks decide what the button prints', async () => {
  try {
    await page.goto(`${srv.url}/admin/settings/company-settings`);
    const box = page.getByTestId('raw-print-settings');
    await box.getByLabel('Prices (Unit Price, Disc, Tax, Amount columns)').waitFor();
    assert.equal(await box.getByLabel('Logo').isChecked(), false);
    await box.getByLabel('Bill To (customer name, address, phone)').check();
    await box.getByLabel('Prices (Unit Price, Disc, Tax, Amount columns)').uncheck();
    await box.getByLabel('Item Code column').uncheck();
    await box.getByLabel('Notes').check();
    await box.getByRole('button', { name: /Save|Update/ }).click();
    await toast(page, /Raw print settings saved/);
    await box.scrollIntoViewIfNeeded();
    await shot(page, 'raw-print-settings');
    assert.equal((await api.get('/settings/raw-print')).data.billTo, true, 'saved');

    await openQuote();
    await page.getByRole('button', { name: 'Raw print' }).click();
    await page.waitForFunction(() => window.__prints === 1);
    const raw = await printed('quote-raw-print-custom');
    for (const s of ['BILL TO', 'Raw Print Smoke Shop', 'Harbor Rd', 'Deliver to the back door', 'Backwoods Honey Berry 5pk']) assert.ok(raw.includes(s), `has ${s}`);
    for (const s of ['SHIP TO', 'Unit Price', 'Amount', '8830000100', quote.quoteNumber, shop]) assert.ok(!raw.includes(s), `"${s}" is not printed`);
    await finishPrint();
    // the quotation itself still has every detail
    const q = (await api.get(`/quotations/${quote.id}`)).data;
    assert.equal(q.customerName, 'Raw Print Smoke Shop');
    assert.equal(q.items.length, 3);
  } finally {
    expectStatus(await api.put('/settings/raw-print', { billTo: false, prices: true, itemCode: true, notes: false }), 200, 'reset');
  }
  noProblems();
});

test('staff without settings rights see Raw Print read-only', async () => {
  const staff = await fx.staff(api, srv.url, { quotations: { view: true }, settings: { view: true } });
  const p2 = await newPage(browser);
  try {
    await loginUI(p2, srv.url, staff.username, staff.password);
    await p2.goto(`${srv.url}/admin/settings/company-settings`);
    const box = p2.getByTestId('raw-print-settings');
    await box.getByLabel('Logo').waitFor();
    assert.equal(await box.getByLabel('Logo').isDisabled(), true);
    assert.equal(await box.getByRole('button', { name: /Save|Update/ }).count(), 0);
  } finally {
    await p2.close();
  }
});

// ---- the invoice screen: the same button and the same ticks ----------------------------------------------

async function newInvoice(a = api, extra = {}) {
  const list = prods;
  return expectStatus(await a.post('/invoices', {
    invoiceDate: today(), customerName: 'Raw Invoice Buyer', customerAddress: '5 Pier St\nPortland ME', priceLevel: 'selling',
    items: list.slice(0, 2).map((p, i) => ({ productId: p.id, quantity: 5, rate: a === api ? 4 : 10 + i })), notes: 'Invoice note here', ...extra,
  }), 201, 'invoice').data;
}
async function openInvoice(inv, p = page) {
  await p.goto(`${srv.url}/admin/invoices/view/${inv.id}`);
  await p.getByText(inv.invoiceNumber).first().waitFor();
  await p.evaluate(() => {
    window.__prints = 0;
    window.print = () => { window.__prints += 1; };
  });
}

test('invoice: Raw print keeps only the ticked parts; payment lines only when ticked; normal Print complete', async () => {
  const inv = await newInvoice(api, { payment: { cash: 15 } });
  await openInvoice(inv);
  const full = await printed('invoice-normal-print');
  for (const s of [shop, 'INVOICE', inv.invoiceNumber, 'Raw Invoice Buyer', 'BILL TO', 'Balance Due', 'Invoice note here']) assert.ok(full.includes(s), `normal print has ${s}`);

  await page.getByRole('button', { name: 'Raw print' }).click();
  await page.waitForFunction(() => window.__prints === 1);
  const raw = await printed('invoice-raw-print-default');
  for (const s of [shop, 'INVOICE', inv.invoiceNumber, 'Raw Invoice Buyer', 'Pier St', 'BILL TO', 'Date:', 'Balance Due', 'Paid', 'Invoice note here']) {
    assert.ok(!raw.includes(s), `"${s}" is not on the raw print`);
  }
  assert.match(raw, /Total\s*\$40\.00/);
  await finishPrint();

  try {
    expectStatus(await api.put('/settings/raw-print', { payments: true, number: true }), 200);
    await openInvoice(inv);
    await page.getByRole('button', { name: 'Raw print' }).click();
    await page.waitForFunction(() => window.__prints === 1);
    const withPay = await printed('invoice-raw-print-payments');
    for (const s of ['Balance Due', inv.invoiceNumber, '$25.00']) assert.ok(withPay.includes(s), `has ${s}`);
    assert.ok(!withPay.includes('Raw Invoice Buyer'), 'still no customer');
    await finishPrint();
  } finally {
    expectStatus(await api.put('/settings/raw-print', { payments: false, number: false }), 200, 'reset');
  }
  noProblems();
});

test('invoice: with the Classic print layout, Raw print still prints only the ticked parts', async () => {
  const inv = await newInvoice();
  try {
    expectStatus(await api.put('/settings/print', { layout: 'classic' }), 200);
    await openInvoice(inv);
    await page.locator('.invoice-sheet').waitFor();
    assert.equal(await page.getByTestId('compact-print').count(), 0, 'classic: no compact copy until Raw print');
    await page.getByRole('button', { name: 'Raw print' }).click();
    await page.waitForFunction(() => window.__prints === 1);
    const raw = await printed('invoice-raw-print-classic');
    assert.ok(!raw.includes(inv.invoiceNumber) && !raw.includes('Raw Invoice Buyer'), 'no number, no customer');
    assert.match(raw, /Total\s*\$40\.00/);
    await finishPrint();
    await page.getByTestId('compact-print').waitFor({ state: 'detached' });
  } finally {
    expectStatus(await api.put('/settings/print', { layout: 'compact' }), 200, 'reset');
  }
  noProblems();
});

test('invoice: for a cashier whose invoices lock on print, Raw print counts as the print', async () => {
  // sees and makes invoices, but not the invoice history: each invoice locks for them once printed
  const staff = await fx.staff(api, srv.url, { invoices: { view: true, create: true }, invoices_unpaid: { view: true }, customers: { view: true } });
  const inv = await newInvoice(staff);
  const sp = await newPage(browser);
  try {
    await loginUI(sp, srv.url, staff.username, staff.password);
    await openInvoice(inv, sp);
    const marked = sp.waitForResponse((r) => /\/api\/invoices\/[^/]+\/printed$/.test(r.url()) && r.request().method() === 'POST');
    await sp.getByRole('button', { name: 'Raw print' }).click();
    assert.equal((await marked).status(), 200, 'marked printed');
    await sp.waitForFunction(() => window.__prints === 1);
    await sp.getByText(/locks for you|locked/i).first().waitFor();
  } finally {
    await sp.close();
  }
});

// ---- Role Permissions: "Print whole invoice" and "Print raw invoice" ------------------------------------

const buttons = async (p) => ({
  pdf: await p.getByRole('link', { name: /PDF/ }).count(),
  print: await p.getByRole('button', { name: 'Print', exact: true }).count(),
  raw: await p.getByRole('button', { name: 'Raw print' }).count(),
});

test('a raw-only worker gets the Raw print button alone, and the browser print gives no invoice', async () => {
  const inv = await newInvoice();
  const see = { invoices_unpaid: { view: true }, invoice_history: { view: true } };
  const worker = await fx.staff(api, srv.url, { ...see, invoice_print: { view: false } });
  const office = await fx.staff(api, srv.url, { ...see, invoice_print_raw: { view: false } });
  const sp = await newPage(browser);
  const op = await newPage(browser);
  try {
    await loginUI(sp, srv.url, worker.username, worker.password);
    for (const layout of ['compact', 'classic']) {
      expectStatus(await api.put('/settings/print', { layout }), 200);
      await openInvoice(inv, sp);
      assert.deepEqual(await buttons(sp), { pdf: 0, print: 0, raw: 1 }, layout);
      await sp.emulateMedia({ media: null });
      const ctrlP = (await pdfPages(await sp.pdf({ format: 'A4', preferCSSPageSize: true }))).map((p) => p.text).join('\n');
      assert.ok(!ctrlP.includes('Raw Invoice Buyer') && !ctrlP.includes(inv.invoiceNumber), `${layout}: no invoice on a browser print`);
      assert.match(ctrlP, /Use the Raw print button/);
      await sp.getByRole('button', { name: 'Raw print' }).click();
      await sp.waitForFunction(() => window.__prints === 1);
      const raw = (await pdfPages(await sp.pdf({ format: 'A4', preferCSSPageSize: true }))).map((p) => p.text).join('\n');
      assert.match(raw, /Total\s*\$40\.00/);
      assert.ok(!raw.includes('Raw Invoice Buyer') && !raw.includes('Use the Raw print button'), `${layout}: the raw copy only`);
      await sp.evaluate(() => window.dispatchEvent(new Event('afterprint')));
    }
    assert.deepEqual(sp.problems, []);
    await loginUI(op, srv.url, office.username, office.password);
    await openInvoice(inv, op);
    assert.deepEqual(await buttons(op), { pdf: 1, print: 1, raw: 0 }, 'whole only');
  } finally {
    expectStatus(await api.put('/settings/print', { layout: 'compact' }), 200, 'reset');
    await sp.close();
    await op.close();
  }
});

test('Fast invoice, raw-only worker: Save & Print (F10) prints the raw copy, and the popup offers Raw print only', async () => {
  const worker = await fx.staff(api, srv.url, { invoices: { create: true }, customers: { view: true }, products: { view: true }, invoice_print: { view: false } });
  const sp = await newPage(browser);
  try {
    await loginUI(sp, srv.url, worker.username, worker.password);
    await sp.goto(`${srv.url}/admin/invoices/fast`);
    await sp.getByLabel('Customer name').waitFor();
    await sp.evaluate(() => {
      window.__docs = [];
      window.print = () => {
        window.__docs.push(document.querySelector('.print-doc')?.textContent || '');
        window.dispatchEvent(new Event('afterprint'));
      };
    });
    await sp.getByLabel('Customer name').fill('Fast Raw Walkin');
    await sp.keyboard.press('Escape');
    await sp.getByLabel('Item code').last().click();
    await sp.keyboard.type('8830000100', { delay: 0 });
    await sp.keyboard.press('Enter');
    await sp.getByTestId('fast-line').first().waitFor();
    const marked = sp.waitForResponse((r) => /\/printed$/.test(r.url()));
    await sp.keyboard.press('F10');
    assert.equal((await marked).status(), 200);
    await sp.waitForFunction(() => window.__docs.length === 1);
    const [doc] = await sp.evaluate(() => window.__docs);
    assert.match(doc, /Raw Classic King Size Slim 50pk/);
    assert.ok(!doc.includes('Fast Raw Walkin') && !doc.includes(shop), 'no customer, no shop name');
    const pop = sp.getByRole('dialog', { name: 'Invoice saved' });
    assert.deepEqual(await buttons(pop), { pdf: 0, print: 0, raw: 1 });
    assert.deepEqual(sp.problems, []);
  } finally {
    await sp.close();
  }
});

test('quotation: a raw-only worker gets no Print, PDF or Email, and the browser print gives no quotation', async () => {
  const worker = await fx.staff(api, srv.url, { quotations: { view: true, edit: true }, quotation_print: { view: false }, quotation_email: { view: false } });
  const sp = await newPage(browser);
  try {
    await loginUI(sp, srv.url, worker.username, worker.password);
    await sp.goto(`${srv.url}/admin/quotations/view/${quote.id}`);
    await sp.getByRole('button', { name: 'Raw print' }).waitFor();
    await sp.evaluate(() => { window.__prints = 0; window.print = () => { window.__prints += 1; }; });
    assert.deepEqual(await buttons(sp), { pdf: 0, print: 0, raw: 1 });
    assert.equal(await sp.getByRole('button', { name: 'Email' }).count(), 0);
    await sp.emulateMedia({ media: null });
    const text = async () => (await pdfPages(await sp.pdf({ format: 'A4', preferCSSPageSize: true }))).map((p) => p.text).join('\n');
    const ctrlP = await text();
    assert.ok(!ctrlP.includes(quote.quoteNumber) && !ctrlP.includes('Raw Print Smoke Shop') && !ctrlP.includes('Raw Classic'), 'no quotation on a browser print');
    assert.match(ctrlP, /Use the Raw print button/);
    await sp.getByRole('button', { name: 'Raw print' }).click();
    await sp.waitForFunction(() => window.__prints === 1);
    const raw = await text();
    assert.match(raw, /\$101\.00/);
    assert.ok(!raw.includes('Raw Print Smoke Shop') && !raw.includes('Use the Raw print button'));
    assert.deepEqual(sp.problems, []);
  } finally {
    await sp.close();
  }
});

test('invoice: without "Email invoice" there is no Email on the invoice or in the list; the admin has both', async () => {
  const inv = await newInvoice();
  const worker = await fx.staff(api, srv.url, { invoices_unpaid: { view: true }, invoice_history: { view: true }, full_lists: { view: true }, invoice_email: { view: false } });
  const sp = await newPage(browser);
  try {
    await loginUI(sp, srv.url, worker.username, worker.password);
    for (const [p, n] of [[page, 1], [sp, 0]]) {
      await openInvoice(inv, p);
      assert.equal(await p.getByRole('button', { name: 'Email' }).count(), n);
      await p.goto(`${srv.url}/admin/invoices`);
      const row = p.locator('tr', { hasText: inv.invoiceNumber });
      await row.getByRole('button').last().click();
      await p.getByText('View', { exact: true }).last().waitFor();
      assert.equal(await p.getByText('Email to Customer').count(), n, 'list menu');
    }
    // the rows as the owner sees them: this worker's role, Email invoice unticked
    const { rows } = await srv.db.query('SELECT role_id FROM users WHERE username = $1', [worker.username]);
    await page.goto(`${srv.url}/admin/roles/permissions/${rows[0].role_id}`);
    for (const name of ['Print whole invoice', 'Print raw invoice', 'Email invoice', 'Print whole quotation', 'Print raw quotation', 'Email quotation']) await page.locator('td', { hasText: name }).first().waitFor();
    await page.locator('td', { hasText: 'Print raw quotation' }).first().scrollIntoViewIfNeeded();
    await shot(page, 'role-permissions');
  } finally {
    await sp.close();
  }
});
