// Fast invoice (/admin/invoices/fast) in a headless browser: the New Invoice screen on one page for the
// scanner and keyboard. Scans (the same code twice = quantity 2), a scanner burst outside the code cell,
// Enter / Tab / arrows between cells, a typed quantity and price, Ctrl+Delete, F2 / F3 / F9 / F10, a matrix
// item from the search and a variant's barcode, the invoice as the API saved it (lines, totals, stock),
// the below-minimum and credit-limit popups, and a create-only cashier's "Invoice saved" popup.
// Own database and port: billing_autotest_fast_invoice_ui on 3820.
// FAST_INVOICE_SHOTS=<folder>: also writes built-*.png there (1440x900), to compare with the design.
import path from 'node:path';
import fs from 'node:fs';
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { startServer, Api, ADMIN, expectStatus } from '../lib/harness.js';
import * as fx from '../lib/fixtures.js';
import { launch, newPage, loginUI, shot, clearDrafts } from '../lib/browser.js';

const VIEW = { width: 1440, height: 900 };
const CODE = { lighter: '88100001', raw: '88100002', leaf: '88100003', cheap: '88100004', mint: '88200001', mango: '88200002' };

let srv;
let api;
let browser;
let page; // admin
let cashierPage; // may make invoices, nothing else: no invoice list, no price changes
let prod; // name -> product
let lakeside;

async function product(name, barcode, price, quantity, cost = 0) {
  const cat = await fx.category(api);
  return expectStatus(await api.post('/products', {
    name, barcode, cost, selling_price: price, top_customer_price: price, jobber_price: price, quantity, category_id: cat.id,
  }), 201, 'create product').data;
}
const stockOf = async (p) => Number((await api.get(`/products/${p.id}`)).data.quantity);

before(async () => {
  srv = await startServer({ name: 'billing_autotest_fast_invoice_ui', port: 3820 });
  api = await new Api(srv.url).login(ADMIN.email, ADMIN.password);
  prod = {
    lighter: await product('Fast Lighter Design 50ct', CODE.lighter, 39.99, 128),
    raw: await product('Fast Raw Classic King 50pk', CODE.raw, 32.5, 40),
    leaf: await product('Fast Grabba Leaf 25ct', CODE.leaf, 54, 2),
    cheap: await product('Fast Cheap Case', CODE.cheap, 9, 500, 10), // sold below its cost: below the minimum price
  };
  const cat = await fx.category(api);
  const variant = (option1, barcode) => ({ option1, barcode, quantity: 200, cost: 4, selling_price: 42, top_customer_price: 42, jobber_price: 42 });
  expectStatus(await api.post('/matrices', {
    name: 'Fast Vape Pod', category_id: cat.id, attr1_name: 'Flavour', attr1_values: ['Mint', 'Mango'], cost: 4, selling_price: 42, top_customer_price: 42, jobber_price: 42,
    variants: [variant('Mint', CODE.mint), variant('Mango', CODE.mango)],
  }), 201, 'create matrix');
  lakeside = expectStatus(await api.post('/customers', { name: 'Fast Lakeside Smoke Shop', address: '1180 Harbor Rd, Springfield IL 62704', phone: '2175550142' }), 201, 'customer').data;
  const limited = await fx.customer(api, { name: 'Fast Limit Customer' });
  expectStatus(await api.put(`/customers/${limited.id}`, { name: limited.name, creditLimitType: 'amount', creditLimitValue: 50 }), 200, 'limit');
  expectStatus(await api.put('/settings/sales-rules', { creditLimitMode: 'approval', approvalMinutes: 60 }), 200, 'rules');
  const cashier = await fx.staff(api, srv.url, { invoices: { create: true }, customers: { view: true } });
  browser = await launch();
  page = await newPage(browser, { viewport: VIEW });
  await loginUI(page, srv.url, ADMIN.email, ADMIN.password);
  cashierPage = await newPage(browser, { viewport: VIEW });
  await loginUI(cashierPage, srv.url, cashier.username, cashier.password);
});
after(async () => {
  await browser?.close();
  await srv?.stop();
});

const noProblems = (p = page) => assert.deepEqual(p.problems, [], 'no console errors or page errors');
const built = async (p, name) => {
  await shot(p, `fast-invoice-${name}`);
  const dir = process.env.FAST_INVOICE_SHOTS;
  if (!dir) return;
  fs.mkdirSync(dir, { recursive: true });
  await p.screenshot({ path: path.join(dir, `built-${name}.png`) });
};
const box = (p = page) => p.getByLabel('Item code', { exact: true });
const lines = (p = page) => p.getByTestId('fast-line');
const line = (name, p = page) => lines(p).filter({ hasText: name });
const qty = (name, p = page) => line(name, p).locator('[data-col="qty"]');
const rate = (name, p = page) => line(name, p).locator('[data-col="rate"]');
const onBox = (p = page) => p.waitForFunction(() => document.activeElement?.getAttribute('aria-label') === 'Item code');
const focused = (p = page) => p.evaluate(() => `${document.activeElement?.dataset.col || document.activeElement?.getAttribute('aria-label') || document.activeElement?.tagName}`);
const total = async (p = page) => (await p.getByTestId('fast-total').innerText()).trim();
// a code typed in the code cell, then Enter (what a scanner does with the cursor there)
async function scan(code, p = page) {
  await box(p).fill(code);
  await box(p).press('Enter');
}
async function open(p = page) {
  await clearDrafts(p);
  await p.goto(`${srv.url}/admin/invoices/fast`);
  await p.getByTestId('fast-invoice').waitFor();
  await onBox(p);
}
async function pickCustomer(name, p = page) {
  await p.keyboard.press('F2');
  await p.waitForFunction(() => /Search customer/.test(document.activeElement?.placeholder || ''));
  await p.keyboard.type(name);
  await p.getByRole('button', { name: new RegExp(name) }).first().click();
  await onBox(p);
}
// window.print can't open in a headless browser: note what would have printed
const stubPrint = (p) => p.evaluate(() => {
  window.__prints = [];
  window.print = () => {
    window.__prints.push(document.querySelector('.print-doc .cp')?.textContent || '');
    window.dispatchEvent(new Event('afterprint'));
  };
});
const savedInvoice = (p) => p.waitForResponse((r) => /\/api\/invoices$/.test(r.url()) && r.request().method() === 'POST' && r.status() === 201).then((r) => r.json()).then((j) => j.data);

test('the page: in the menu, linked from New Invoice, opens with the cursor in the code cell', async () => {
  await page.goto(`${srv.url}/admin/invoices/create-invoice`);
  await page.getByRole('link', { name: 'Fast invoice' }).first().waitFor();
  assert.equal(await page.locator('aside').getByRole('link', { name: 'Fast invoice' }).count(), 1, 'in the side menu');
  await page.locator('main').getByRole('link', { name: 'Fast invoice' }).click();
  await page.waitForURL(/\/admin\/invoices\/fast$/);
  await onBox();
  // the next number is asked for as the page opens
  await page.waitForFunction(() => /^INV_\d+$/.test([...document.querySelectorAll('input')].find((i) => i.labels?.[0]?.textContent.includes('Invoice Number') || i.getAttribute('aria-label') === 'Invoice Number')?.value || ''));
  assert.match(await page.getByLabel('Invoice Number').inputValue(), /^INV_\d+$/);
  assert.equal(await page.getByLabel('Price Level').inputValue(), 'Selling Price');
  assert.deepEqual(await page.locator('[data-testid="fast-grid"] thead th').allInnerTexts().then((a) => a.map((s) => s.trim().toUpperCase()).slice(0, 8)),
    ['#', 'ITEM CODE', 'DESCRIPTION', 'TAX', 'QTY', 'IN STOCK', 'UNIT PRICE', 'EXTENDED']);
  assert.match(await page.getByTestId('fast-keys').innerText(), /F2[\s\S]*F3[\s\S]*Enter[\s\S]*Tab[\s\S]*Ctrl[\s\S]*F9[\s\S]*F10/);
  assert.equal(await lines().count(), 0);
  await built(page, 'empty');
  await page.getByRole('link', { name: 'Classic view' }).click();
  await page.getByRole('heading', { name: 'New Invoice' }).waitFor();
  noProblems();
});

test('scanning: each code adds a line, the same code again adds 1, a burst outside the code cell still counts, stock is respected', async () => {
  await open();
  await pickCustomer('Fast Lakeside Smoke Shop');
  const bill = page.getByTestId('fast-bill-to');
  assert.equal(await bill.getByLabel('Customer name').inputValue(), 'Fast Lakeside Smoke Shop');
  assert.match(await bill.innerText(), /1180 Harbor Rd, Springfield IL 62704/);
  await page.getByTestId('fast-balance').waitFor();
  assert.match(await page.getByTestId('fast-balance').innerText(), /Balance \$0\.00/);

  await scan(CODE.lighter);
  await line('Fast Lighter Design 50ct').waitFor();
  await scan(CODE.raw);
  await line('Fast Raw Classic King 50pk').waitFor();
  await scan(CODE.lighter);
  await page.waitForFunction(() => document.querySelector('[data-testid="fast-line"] [data-col="qty"]')?.value === '2');
  assert.equal(await lines().count(), 2, 'the second scan of a code tops its line up');
  assert.match(await line('Fast Lighter Design 50ct').innerText(), new RegExp(`${CODE.lighter}[\\s\\S]*128[\\s\\S]*\\$79\\.98`));
  assert.equal(await focused(), 'Item code', 'the cursor is back in the code cell');
  assert.match(await page.getByTestId('fast-scan-status').innerText(), /Fast Lighter Design 50ct × 2/);
  assert.equal((await page.getByTestId('fast-pieces').innerText()).trim(), '3');
  assert.equal(await total(), '$112.48');

  // a scanner burst while the cursor is in the memo: the item is added, the memo keeps its text
  await page.getByLabel('Memo').fill('Deliver Friday');
  await page.keyboard.type(CODE.leaf, { delay: 0 });
  await page.keyboard.press('Enter');
  await line('Fast Grabba Leaf 25ct').waitFor();
  assert.equal(await page.getByLabel('Memo').inputValue(), 'Deliver Friday');
  await onBox();

  // 2 in stock: the third is refused with the usual popup, and the next scan closes it
  await scan(CODE.leaf);
  await page.waitForFunction(() => document.querySelectorAll('[data-testid="fast-line"]')[2]?.querySelector('[data-col="qty"]')?.value === '2');
  await scan(CODE.leaf);
  await page.getByRole('dialog').getByText(/only 2/i).first().waitFor();
  assert.equal(await qty('Fast Grabba Leaf 25ct').inputValue(), '2');
  await page.keyboard.press('Escape');
  await page.getByRole('dialog').waitFor({ state: 'detached' });
  await onBox();

  // an unknown barcode: the "not found" popup of New Invoice
  await scan('99999999');
  await page.getByRole('dialog').getByText(/99999999/).first().waitFor();
  await page.keyboard.press('Escape');
  await onBox();
  assert.equal(await lines().count(), 3);
  noProblems();
});

test('keys: arrows, Enter and Tab move between cells; quantity and price are typed; Ctrl+Delete removes the line', async () => {
  // (continues the invoice above: Lighter × 2, Raw × 1, Leaf × 2)
  await box().press('ArrowUp');
  assert.equal(await focused(), 'qty');
  assert.equal(await page.evaluate(() => document.activeElement.value), '2', 'the last line');
  await page.keyboard.press('ArrowUp');
  await page.keyboard.press('ArrowUp');
  assert.equal(await page.evaluate(() => document.activeElement.getAttribute('aria-label')), 'Quantity: Fast Lighter Design 50ct');
  await page.keyboard.type('13'); // the cell's number is selected: typing replaces it
  await page.keyboard.press('Enter');
  assert.equal(await page.evaluate(() => document.activeElement.getAttribute('aria-label')), 'Unit price: Fast Lighter Design 50ct', 'Enter: the next cell');
  await page.keyboard.type('38.5');
  await page.keyboard.press('Enter');
  assert.equal(await focused(), 'Item code', 'after the price: back to the code cell');
  assert.equal(await qty('Fast Lighter Design 50ct').inputValue(), '13');
  assert.equal(await rate('Fast Lighter Design 50ct').inputValue(), '38.50');
  assert.equal((await line('Fast Lighter Design 50ct').getByTestId('fast-extended').innerText()).trim(), '$500.50');
  // a typed price for a saved customer offers to keep it as theirs, as on New Invoice: not this time
  await line('Fast Lighter Design 50ct').getByLabel('Keep as their price').uncheck();

  await qty('Fast Raw Classic King 50pk').focus();
  await page.keyboard.type('4');
  await page.keyboard.press('Tab');
  assert.equal(await page.evaluate(() => document.activeElement.getAttribute('aria-label')), 'Unit price: Fast Raw Classic King 50pk', 'Tab: the next column');
  await page.keyboard.press('ArrowDown');
  assert.equal(await page.evaluate(() => document.activeElement.getAttribute('aria-label')), 'Unit price: Fast Grabba Leaf 25ct');
  await page.keyboard.press('Tab');
  assert.equal(await focused(), 'Item code');
  assert.equal((await page.getByTestId('fast-pieces').innerText()).trim(), '19');
  assert.equal(await total(), '$738.50'); // 500.50 + 4 × 32.50 + 2 × 54.00

  await qty('Fast Grabba Leaf 25ct').focus();
  await page.keyboard.press('Control+Delete');
  await page.waitForFunction(() => document.querySelectorAll('[data-testid="fast-line"]').length === 2);
  assert.equal(await line('Fast Grabba Leaf 25ct').count(), 0);
  assert.equal(await focused(), 'Item code');
  assert.equal(await total(), '$630.50');
  noProblems();
});

test('F3 find item: a name adds the product; a matrix item opens its grid; a variant barcode adds the variant', async () => {
  await page.keyboard.press('F3');
  const find = page.getByRole('dialog', { name: 'Find item' });
  await find.getByLabel('Find item').fill('Grabba');
  await find.getByRole('button', { name: /Fast Grabba Leaf 25ct/ }).waitFor();
  await page.waitForTimeout(250); // the list is the one for what is typed
  await page.keyboard.press('Enter');
  await line('Fast Grabba Leaf 25ct').waitFor();
  assert.equal(await qty('Fast Grabba Leaf 25ct').inputValue(), '1');
  await onBox();

  // text that is no barcode, typed in the code cell: the search opens with it
  await scan('Fast Vape');
  await find.getByRole('button', { name: /Fast Vape Pod[\s\S]*Matrix/ }).click();
  const grid = page.getByRole('dialog', { name: 'Fast Vape Pod' });
  await grid.locator('input[aria-label^="Mint"]').fill('10');
  await grid.getByRole('button', { name: /Add to Invoice/ }).click();
  await line('Fast Vape Pod - Mint').waitFor();
  assert.equal(await qty('Fast Vape Pod - Mint').inputValue(), '10');
  await onBox();
  await scan(CODE.mango);
  await line('Fast Vape Pod - Mango').waitFor();
  assert.equal(await lines().count(), 5);
  assert.equal((await page.getByTestId('fast-pieces').innerText()).trim(), '29');
  assert.equal(await total(), '$1,146.50'); // 630.50 + 54 + 11 × 42
  await built(page, 'lines');
  await page.getByRole('button', { name: 'Full screen' }).click();
  await page.locator('aside').waitFor({ state: 'detached' });
  await built(page, 'lines-fullscreen');
  await page.getByRole('button', { name: 'Exit full screen' }).click();
  noProblems();
});

test('F10 saves it unpaid and prints: the lines, totals and stock as the API has them; the next invoice starts on the same page', async () => {
  const before = { lighter: await stockOf(prod.lighter), raw: await stockOf(prod.raw), leaf: await stockOf(prod.leaf) };
  await stubPrint(page);
  const saving = savedInvoice(page);
  await page.keyboard.press('F10');
  const made = await saving;
  const pop = page.getByRole('dialog', { name: 'Invoice saved' });
  await pop.waitFor();
  await page.waitForFunction(() => window.__prints.length === 1);
  assert.match((await page.evaluate(() => window.__prints))[0], /Fast Lighter Design 50ct/, 'the print window opened with the invoice');
  assert.equal(await pop.getByRole('link', { name: 'Open the invoice' }).count(), 1, 'the admin may open it');

  const inv = await fx.getInvoice(api, made.id);
  assert.equal(inv.status, 'unpaid');
  assert.equal(inv.customerId, lakeside.id);
  assert.equal(inv.notes, 'Deliver Friday');
  assert.equal(Number(inv.total), 1146.5);
  assert.equal(Number(inv.paidAmount), 0);
  assert.deepEqual(inv.items.map((it) => [it.name, Number(it.quantity), Number(it.rate), Number(it.amount)]), [
    ['Fast Lighter Design 50ct', 13, 38.5, 500.5],
    ['Fast Raw Classic King 50pk', 4, 32.5, 130],
    ['Fast Grabba Leaf 25ct', 1, 54, 54],
    ['Fast Vape Pod - Mint', 10, 42, 420],
    ['Fast Vape Pod - Mango', 1, 42, 42],
  ]);
  assert.deepEqual({ lighter: await stockOf(prod.lighter), raw: await stockOf(prod.raw), leaf: await stockOf(prod.leaf) },
    { lighter: before.lighter - 13, raw: before.raw - 4, leaf: before.leaf - 1 }, 'stock moved');
  const prices = expectStatus(await api.get(`/customers/${lakeside.id}/prices`), 200, 'prices').data;
  assert.equal(prices.length, 0, '"Keep as their price" was unticked');

  await pop.getByRole('button', { name: 'Start next invoice' }).click();
  await onBox();
  assert.match(page.url(), /\/admin\/invoices\/fast$/);
  assert.equal(await lines().count(), 0);
  assert.equal(await page.getByLabel('Customer name').inputValue(), '');
  // the next number loads after the form clears
  await page.waitForFunction((n) => {
    const box = document.querySelector('input[aria-label="Invoice Number"]');
    return box && box.value && box.value !== n;
  }, made.invoiceNumber, { timeout: 10000 }).catch(() => {});
  assert.notEqual(await page.getByLabel('Invoice Number').inputValue(), made.invoiceNumber);
  noProblems();
});

test('F9 takes the payment in a window: cash in full saves the invoice paid', async () => {
  await page.keyboard.press('F9'); // nothing on the invoice yet
  await page.getByText('Add at least one product').waitFor();
  assert.equal(await page.getByRole('dialog').count(), 0);
  await scan(CODE.raw);
  await line('Fast Raw Classic King 50pk').waitFor();
  await page.keyboard.press('F9'); // no customer yet
  await page.getByText('Customer name is required').waitFor();
  await page.getByLabel('Customer name').fill('Fast Walk-in Joe');
  await page.getByLabel('Customer name').press('Enter');
  await onBox();
  await page.keyboard.press('F9');
  const pay = page.getByRole('dialog', { name: 'Payment' });
  await pay.waitFor();
  assert.match(await pay.innerText(), /\$32\.50[\s\S]*Fast Walk-in Joe/);
  await pay.getByRole('button', { name: /^Full/ }).first().click(); // cash
  assert.equal(await pay.getByLabel('Cash amount').inputValue(), '32.5');
  const saving = savedInvoice(page);
  await pay.getByRole('button', { name: 'Done' }).click();
  const made = await saving;
  await page.getByRole('dialog', { name: 'Invoice saved' }).waitFor();
  const inv = await fx.getInvoice(api, made.id);
  assert.deepEqual([inv.status, Number(inv.total), Number(inv.paidAmount), inv.customerName], ['paid', 32.5, 32.5, 'Fast Walk-in Joe']);
  await page.getByRole('button', { name: 'Start next invoice' }).click();
  await onBox();
  noProblems();
});

test('a price below the minimum: the below-minimum popup opens on the fast page and saves with a note', async () => {
  await open();
  await pickCustomer('Fast Lakeside Smoke Shop');
  await scan(CODE.cheap);
  await line('Fast Cheap Case').waitFor();
  await page.keyboard.press('F10');
  const pop = page.getByTestId('below-minimum-popup');
  await pop.waitFor();
  assert.match(await pop.getByTestId('below-minimum-lines').innerText(), /Fast Cheap Case[\s\S]*\$9\.00[\s\S]*\$10\.00/);
  await built(page, 'popup');
  await pop.getByLabel(/Note/).fill('Clearing old cases');
  await stubPrint(page);
  const saving = savedInvoice(page);
  await pop.getByRole('button', { name: 'Save below minimum' }).click();
  const made = await saving;
  await page.getByRole('dialog', { name: 'Invoice saved' }).waitFor();
  await page.waitForFunction(() => window.__prints.length === 1); // F10 asked for the print before the popup
  assert.equal(Number((await fx.getInvoice(api, made.id)).total), 9);
  noProblems();
});

test('over the credit limit: the credit bar warns and the sales-rule popup stops the save', async () => {
  await open();
  await pickCustomer('Fast Limit Customer');
  await scan(CODE.lighter);
  await scan(CODE.lighter);
  await page.waitForFunction(() => document.querySelector('[data-testid="fast-line"] [data-col="qty"]')?.value === '2');
  const bar = page.getByTestId('credit-bar');
  await bar.waitFor();
  assert.match(await bar.innerText(), /with this invoice \$79\.98[\s\S]*goes over the customer's credit limit/);
  assert.match(await page.getByTestId('fast-balance').innerText(), /Credit limit \$50\.00/);
  const before = await stockOf(prod.lighter);
  await page.keyboard.press('F10');
  const pop = page.getByTestId('rule-popup');
  await pop.waitFor();
  assert.match(await pop.innerText(), /Credit limit reached – Fast Limit Customer/);
  assert.match(await pop.innerText(), /Over by[\s\S]*\$29\.98/);
  await built(page, 'popup-credit');
  assert.equal(await stockOf(prod.lighter), before, 'nothing was saved');
  // the function keys wait while the popup is open
  await page.keyboard.press('F3');
  assert.equal(await page.getByRole('dialog', { name: 'Find item' }).count(), 0);
  noProblems();
});

test('a create-only cashier: no price changes, and the "Invoice saved" popup to print and start the next', async () => {
  const p = cashierPage;
  await open(p);
  assert.equal(await p.locator('aside').getByRole('link', { name: 'Fast invoice' }).count(), 1);
  await pickCustomer('Fast Lakeside Smoke Shop', p);
  await scan(CODE.raw, p);
  await scan(CODE.raw, p);
  await p.waitForFunction(() => document.querySelector('[data-testid="fast-line"] [data-col="qty"]')?.value === '2');
  assert.equal(await rate('Fast Raw Classic King 50pk', p).getAttribute('readonly'), '', "their role can't type a price");
  await qty('Fast Raw Classic King 50pk', p).focus();
  await p.keyboard.press('Enter');
  assert.equal(await focused(p), 'Item code', 'Enter skips the locked price');
  await stubPrint(p);
  const saving = savedInvoice(p);
  await p.keyboard.press('F10');
  const made = await saving;
  const pop = p.getByRole('dialog', { name: 'Invoice saved' });
  await pop.waitFor();
  assert.match(await pop.innerText(), new RegExp(`${made.invoiceNumber}[\\s\\S]*Fast Lakeside Smoke Shop · \\$65\\.00`));
  assert.match(await pop.innerText(), /Print it now\. After printing, an admin has to approve access/);
  assert.equal(await pop.getByRole('link', { name: 'Open the invoice' }).count(), 0);
  await p.waitForFunction(() => window.__prints.length === 1);
  const inv = await fx.getInvoice(api, made.id);
  assert.deepEqual([inv.status, Number(inv.total), inv.items.length, Number(inv.items[0].quantity)], ['unpaid', 65, 1, 2]);
  await pop.getByRole('button', { name: 'Start next invoice' }).click();
  await onBox(p);
  assert.equal(await lines(p).count(), 0);
  noProblems(p);
});

// ---- the Invoice / Quotation switch ----------------------------------------------------------------------

const sw = (p = page) => p.getByTestId('fast-switch');
const savedQuote = (p) => p.waitForResponse((r) => /\/api\/quotations$/.test(r.url()) && r.request().method() === 'POST' && r.status() === 201).then((r) => r.json()).then((j) => j.data);

test('the switch: Quotation keeps the customer and lines, saves a quotation and prints it; no stock or balance moves', async () => {
  await open();
  await sw().getByRole('button', { name: 'Invoice' }).waitFor();
  assert.equal(await sw().getByRole('button', { name: 'Invoice' }).getAttribute('aria-pressed'), 'true', 'it opens on Invoice');
  await pickCustomer('Fast Lakeside Smoke Shop');
  await scan(CODE.leaf);
  await line('Fast Grabba Leaf 25ct').waitFor();
  await sw().getByRole('button', { name: 'Quotation' }).click();
  await page.getByRole('heading', { name: 'Fast quotation' }).waitFor();
  await onBox();
  await page.waitForFunction(() => /^Q/.test(document.querySelector('[aria-label="Quotation Number"]')?.value || ''));
  assert.equal(await page.getByLabel('Customer name').inputValue(), 'Fast Lakeside Smoke Shop', 'the customer stays');
  assert.equal(await lines().count(), 1, 'the line stays');
  assert.equal(await page.getByRole('button', { name: /Take payment/ }).count(), 0, 'a quotation takes no payment');
  // more than is in stock is fine on a quotation
  const stock = await stockOf(prod.leaf);
  await qty('Fast Grabba Leaf 25ct').fill(String(stock + 3));
  await box().focus();
  await page.waitForTimeout(300); // the switch's colour change
  await built(page, 'quotation');

  const owed = await fx.balance(api, lakeside.id);
  const invoices = (await api.get('/invoices')).data.total ?? null;
  await stubPrint(page);
  const saving = savedQuote(page);
  await page.keyboard.press('F10');
  const made = await saving;
  const pop = page.getByRole('dialog', { name: 'Quotation saved' });
  await pop.waitFor();
  await page.waitForFunction(() => window.__prints.length === 1);
  const text = (await page.evaluate(() => window.__prints))[0];
  assert.match(text, /QUOTATION/);
  assert.match(text, /Fast Grabba Leaf 25ct/);
  assert.equal(await pop.getByRole('link', { name: 'Open the quotation' }).getAttribute('href'), `/admin/quotations/view/${made.id}`);
  assert.equal(await pop.getByRole('link', { name: 'Open as PDF' }).getAttribute('href'), `/api/quotations/${made.id}/pdf`);

  const q = expectStatus(await api.get(`/quotations/${made.id}`), 200, 'quotation').data;
  assert.equal(q.customerId, lakeside.id);
  assert.equal(Number(q.total), 54 * (stock + 3));
  assert.equal(await stockOf(prod.leaf), stock, 'no stock moved');
  assert.deepEqual(await fx.balance(api, lakeside.id), owed, 'nothing owed for it');
  assert.equal((await api.get('/invoices')).data.total ?? null, invoices, 'no invoice made');

  await pop.getByRole('button', { name: 'Start next quotation' }).click();
  await onBox();
  assert.equal(await lines().count(), 0);
  await page.getByRole('heading', { name: 'Fast quotation' }).waitFor(); // stays on Quotation
  noProblems();
});

test('F9 on a quotation saves without printing; switching back to Invoice brings its number, F9 payment and no valid-until date', async () => {
  await open();
  await sw().getByRole('button', { name: 'Quotation' }).click();
  await page.getByRole('heading', { name: 'Fast quotation' }).waitFor();
  await page.getByLabel('Customer name').fill('Fast Walkin Quote');
  await scan(CODE.lighter);
  await line('Fast Lighter Design 50ct').waitFor();
  await stubPrint(page);
  const saving = savedQuote(page);
  await page.keyboard.press('F9');
  await saving;
  const pop = page.getByRole('dialog', { name: 'Quotation saved' });
  await pop.waitFor();
  assert.equal(await page.evaluate(() => window.__prints.length), 0, 'not printed');
  await pop.getByRole('button', { name: 'Start next quotation' }).click();

  await scan(CODE.lighter);
  await line('Fast Lighter Design 50ct').waitFor();
  await sw().getByRole('button', { name: 'Invoice' }).click();
  await page.getByRole('heading', { name: 'Fast invoice' }).waitFor();
  await page.waitForFunction(() => /^INV/.test(document.querySelector('[aria-label="Invoice Number"]')?.value || ''));
  await page.waitForTimeout(300);
  assert.equal(await page.locator('#fast-due').inputValue(), '', 'the quotation date does not become the due date');
  assert.equal(await lines().count(), 1);
  await page.getByRole('button', { name: /Take payment/ }).waitFor();
  noProblems();
});

test('staff see the switch only when they may make both; quotation-only staff get the quotation page, with raw print if that is their right', async () => {
  await open(cashierPage);
  assert.equal(await sw(cashierPage).count(), 0, 'invoices only: no switch');
  await cashierPage.goto(`${srv.url}/admin/invoices/fast?type=quotation`);
  await cashierPage.getByRole('heading', { name: 'Fast invoice' }).waitFor();

  const quoter = await fx.staff(api, srv.url, { quotations: { view: true, create: true }, customers: { view: true }, quotation_print: { view: false } });
  const qp = await newPage(browser, { viewport: VIEW });
  try {
    await loginUI(qp, srv.url, quoter.username, quoter.password);
    await open(qp);
    await qp.getByRole('heading', { name: 'Fast quotation' }).waitFor();
    assert.equal(await sw(qp).count(), 0);
    await qp.getByLabel('Customer name').fill('Fast Raw Quote Buyer');
    await scan(CODE.lighter, qp);
    await line('Fast Lighter Design 50ct', qp).waitFor();
    await stubPrint(qp);
    await qp.keyboard.press('F10');
    await qp.waitForFunction(() => window.__prints.length === 1);
    const text = (await qp.evaluate(() => window.__prints))[0];
    assert.match(text, /Fast Lighter Design 50ct/);
    assert.ok(!text.includes('Fast Raw Quote Buyer') && !text.includes('QUOTATION'), 'the raw copy');
    const pop = qp.getByRole('dialog', { name: 'Quotation saved' });
    assert.equal(await pop.getByRole('link', { name: 'Open as PDF' }).count(), 0);
    assert.equal(await pop.getByRole('button', { name: 'Print', exact: true }).count(), 0);
    noProblems(qp);
  } finally {
    await qp.close();
  }
  noProblems(cashierPage);
});
