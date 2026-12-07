// Matrix prices on an invoice in a headless browser (REQ-17.01, 17.02): "Set price for all?" on the line
// a price was typed on, "Use the price set for this matrix?" on a flavour added afterwards (search, scan
// and the matrix grid), on New Invoice, Edit Invoice and New Quotation. What was saved is read back
// through the API, and so are the product prices, which never change.
// Own database and port: billing_autotest_matrix_price_ui on 3736.
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { startServer, Api, ADMIN, expectStatus } from '../lib/harness.js';
import * as fx from '../lib/fixtures.js';
import { launch, newPage, loginUI, shot, toast } from '../lib/browser.js';

const FLAVOURS = ['Mint', 'Mango', 'Grape', 'Lemon', 'Peach'];
const BARCODE = { Mint: '77100001', Mango: '77100002', Grape: '77100003', Lemon: '77100004', Peach: '77100005' };

let srv;
let api;
let browser;
let page; // admin
let staffPage; // makes invoices, may not change prices
let vape; // the matrix
let flavour; // name -> product id
let other; // a second matrix, one flavour
let plain; // not in a matrix

const variant = (option1, barcode = '') => ({ option1, barcode, quantity: 200, cost: 4, selling_price: 10, top_customer_price: 10, jobber_price: 10 });
async function matrix(name, values, barcodes = {}) {
  const cat = await fx.category(api);
  const made = expectStatus(await api.post('/matrices', {
    name, category_id: cat.id, attr1_name: 'Flavour', attr1_values: values, cost: 4, selling_price: 10, top_customer_price: 10, jobber_price: 10,
    variants: values.map((v) => variant(v, barcodes[v])),
  }), 201, 'create matrix').data;
  const { variants } = expectStatus(await api.get(`/matrices/${made.id}`), 200, 'matrix').data;
  return { id: made.id, ids: Object.fromEntries(variants.map((v) => [v.option1, v.id])) };
}

before(async () => {
  srv = await startServer({ name: 'billing_autotest_matrix_price_ui', port: 3736 });
  api = await new Api(srv.url).login(ADMIN.email, ADMIN.password);
  vape = await matrix('MIP Vape', FLAVOURS, BARCODE);
  flavour = vape.ids;
  other = await matrix('MIP Pouch', ['Cola']);
  plain = await fx.product(api, { name: 'MIP Lighter', price: 7, quantity: 200 });
  const staff = await fx.staff(api, srv.url, { invoices: { create: true }, invoices_unpaid: { view: true }, customers: { view: true } });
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
const line = (i, p = page) => p.locator('tbody tr').nth(i);
const qty = (i, p = page) => line(i, p).locator('input[type="number"]').nth(0);
const price = (i, p = page) => line(i, p).locator('input[type="number"]').nth(1);
const all = (i, p = page) => line(i, p).getByTestId('matrix-price-all');
const ask = (i, p = page) => line(i, p).getByTestId('matrix-price-ask');
const prices = async (n, p = page) => Promise.all(Array.from({ length: n }, (_, i) => price(i, p).inputValue().then(Number)));
const pricesAre = async (want, p = page) => {
  await p.waitForFunction(
    (w) => {
      const rows = [...document.querySelectorAll('tbody tr')];
      return rows.length >= w.length && w.every((x, i) => Number(rows[i].querySelectorAll('input[type="number"]')[1]?.value) === x);
    },
    want,
  ).catch(() => {});
  assert.deepEqual(await prices(want.length, p), want);
};

// Adds a product by searching its name on the last line (a new line unless the screen is fresh).
async function add(name, p = page) {
  const boxes = p.getByPlaceholder('Search name or scan barcode...');
  if ((await boxes.last().inputValue()) !== '') await p.getByRole('button', { name: /Add New Row/ }).click();
  await boxes.last().fill(name);
  await p.getByRole('button', { name: new RegExp(`^${name}`) }).first().click();
}
const addFlavours = async (names, p = page) => {
  for (const n of names) await add(`MIP Vape - ${n}`, p);
};
// A scan as the scanner does it: the code and Enter in the scan box (scan mode stays on once switched on).
async function scan(code, p = page) {
  const box = p.getByLabel('Scan or type a barcode');
  if (!(await box.count())) await p.getByRole('button', { name: 'Scan barcodes' }).click();
  await box.fill(code);
  await box.press('Enter');
}
async function newInvoice(customerName, p = page) {
  await p.goto(`${srv.url}/admin/invoices/create-invoice`);
  await p.getByRole('heading', { name: 'New Invoice' }).waitFor();
  if (customerName) await p.getByPlaceholder('Customer name *').fill(customerName);
}
async function saveUnpaid(p = page) {
  await p.getByRole('button', { name: /^Next/ }).click();
  await p.getByRole('button', { name: /^Not Paid/ }).first().click();
  await p.getByRole('button', { name: /^Done/ }).click();
  await toast(p, /Invoice .* created/i);
}
// The saved invoice's lines as [product id, quantity, price].
async function saved(customerName) {
  const list = expectStatus(await api.get('/invoices', { search: customerName }), 200, 'invoices').data.invoices;
  assert.equal(list.length, 1, `one invoice for ${customerName}`);
  const inv = await fx.getInvoice(api, list[0].id);
  return { id: inv.id, lines: inv.items.map((it) => [it.productId, Number(it.quantity), Number(it.rate)]) };
}
// No product's own price moved: every flavour and the plain product are still what they were made with.
async function productPricesUnchanged() {
  for (const id of [...Object.values(flavour), other.ids.Cola]) {
    const p = expectStatus(await api.get(`/products/${id}`), 200, 'product').data;
    assert.deepEqual([p.selling_price, p.top_customer_price, p.jobber_price].map(Number), [10, 10, 10], `${p.name} keeps its prices`);
  }
  assert.equal(Number((await api.get(`/products/${plain.id}`)).data.selling_price), 7);
  const m = expectStatus(await api.get(`/matrices/${vape.id}`), 200, 'matrix').data;
  assert.equal(Number(m.selling_price), 10, 'the matrix item keeps its price');
}

test('"Set price for all?" ticked: every flavour of that matrix on the invoice takes the price, nothing else does', async () => {
  await newInvoice('MIP Ticked Walk-in');
  await addFlavours(['Mint', 'Mango', 'Grape']);
  await add('MIP Pouch - Cola');
  await add('MIP Lighter');
  assert.equal(await page.getByTestId('matrix-price-all').count(), 0, 'nothing is offered before a price is changed');

  await price(1).fill('8');
  await all(1).waitFor();
  assert.equal(await page.getByTestId('matrix-price-all').count(), 1, 'only by the line that was changed');
  assert.equal(await all(1).locator('input').isChecked(), false);
  await pricesAre([10, 8, 10, 10, 7]);

  await all(1).locator('input').check();
  await pricesAre([8, 8, 8, 10, 7]);
  // while it stays ticked the others follow what is typed
  await price(1).fill('8.5');
  await pricesAre([8.5, 8.5, 8.5, 10, 7]);
  await shot(page, 'mip-01-set-for-all');
  // unticked: the others go back to the prices they had
  await all(1).locator('input').uncheck();
  await pricesAre([10, 8.5, 10, 10, 7]);
  await all(1).locator('input').check();
  await pricesAre([8.5, 8.5, 8.5, 10, 7]);

  await saveUnpaid();
  const { lines } = await saved('MIP Ticked Walk-in');
  assert.deepEqual(lines, [[flavour.Mint, 1, 8.5], [flavour.Mango, 1, 8.5], [flavour.Grape, 1, 8.5], [other.ids.Cola, 1, 10], [plain.id, 1, 7]]);
  await productPricesUnchanged();
  noProblems();
});

test('"Set price for all?" left unticked: only the line that was changed takes the price', async () => {
  await newInvoice('MIP Unticked Walk-in');
  await addFlavours(['Mint', 'Mango', 'Grape']);
  await price(2).fill('6.25');
  await all(2).waitFor();
  await pricesAre([10, 10, 6.25]);
  // a price typed on another flavour moves the option to that line
  await price(0).fill('9');
  await all(0).waitFor();
  assert.equal(await page.getByTestId('matrix-price-all').count(), 1);
  await pricesAre([9, 10, 6.25]);

  await saveUnpaid();
  const { lines } = await saved('MIP Unticked Walk-in');
  assert.deepEqual(lines, [[flavour.Mint, 1, 9], [flavour.Mango, 1, 10], [flavour.Grape, 1, 6.25]]);
  await productPricesUnchanged();
  noProblems();
});

test('a flavour added afterwards asks "Use the price set for this matrix?": Yes takes it, No keeps its own price', async () => {
  await newInvoice('MIP Later Walk-in');
  await addFlavours(['Mint']);
  await price(0).fill('8');
  assert.equal(await page.getByTestId('matrix-price-all').count(), 0, 'one flavour alone has nothing to set for all');

  // by search: Yes
  await addFlavours(['Mango']);
  await ask(1).waitFor();
  assert.match(await ask(1).innerText(), /Use the price set for this matrix\?\s*\$8\.00/);
  await pricesAre([8, 10]);
  await shot(page, 'mip-02-ask');
  await ask(1).getByRole('button', { name: 'Yes' }).click();
  await pricesAre([8, 8]);
  assert.equal(await page.getByTestId('matrix-price-ask').count(), 0);

  // by scan: No
  await scan(BARCODE.Grape);
  await ask(2).waitFor();
  await ask(2).getByRole('button', { name: 'No' }).click();
  await pricesAre([8, 8, 10]);
  assert.equal(await page.getByTestId('matrix-price-ask').count(), 0);

  // from the matrix grid: each new flavour asks; a flavour already listed only gets more quantity
  await page.getByRole('button', { name: /Add New Row/ }).click();
  await page.getByPlaceholder('Search name or scan barcode...').last().fill('MIP Vape');
  await page.getByRole('button', { name: /^MIP Vape\s*Matrix · Flavour/ }).click();
  const grid = page.getByRole('dialog');
  await grid.getByLabel(/^Lemon/).fill('2');
  await grid.getByLabel(/^Peach/).fill('3');
  await grid.getByLabel(/^Mango/).fill('4');
  await grid.getByRole('button', { name: 'Add to Invoice' }).click();
  await ask(3).waitFor();
  await ask(4).waitFor();
  assert.equal(await page.getByTestId('matrix-price-ask').count(), 2, 'Lemon and Peach ask, Mango does not');
  assert.equal(await qty(1).inputValue(), '5');
  await ask(3).getByRole('button', { name: 'Yes' }).click();
  await ask(4).getByRole('button', { name: 'No' }).click();
  await pricesAre([8, 8, 10, 8, 10]);

  // a flavour of another matrix and a product outside any matrix never ask
  await add('MIP Pouch - Cola');
  await add('MIP Lighter');
  await pricesAre([8, 8, 10, 8, 10, 10, 7]);
  assert.equal(await page.getByTestId('matrix-price-ask').count(), 0);

  await saveUnpaid();
  const { lines } = await saved('MIP Later Walk-in');
  assert.deepEqual(lines, [
    [flavour.Mint, 1, 8], [flavour.Mango, 5, 8], [flavour.Grape, 1, 10], [flavour.Lemon, 2, 8], [flavour.Peach, 3, 10], [other.ids.Cola, 1, 10], [plain.id, 1, 7],
  ]);
  await productPricesUnchanged();
  noProblems();
});

test('more of a product already on the invoice does not ask, by search or by scan', async () => {
  await newInvoice('MIP Again Walk-in');
  await addFlavours(['Mint', 'Mango']);
  await price(0).fill('8');
  await all(0).waitFor();
  // Mango again by search: its line gets one more
  await page.getByRole('button', { name: /Add New Row/ }).click();
  await page.getByPlaceholder('Search name or scan barcode...').last().fill('MIP Vape - Mango');
  await page.getByRole('button', { name: /^MIP Vape - Mango/ }).first().click();
  await toast(page, /MIP Vape - Mango: quantity \+1/);
  // and by scan
  await scan(BARCODE.Mango);
  await page.waitForFunction(() => document.querySelectorAll('tbody tr')[1]?.querySelectorAll('input[type="number"]')[0]?.value === '3');
  assert.equal(await page.getByTestId('matrix-price-ask').count(), 0);
  await pricesAre([8, 10]);

  await saveUnpaid();
  const { lines } = await saved('MIP Again Walk-in');
  assert.deepEqual(lines, [[flavour.Mint, 1, 8], [flavour.Mango, 3, 10]]);
  noProblems();
});

test('with "Set price for all?" ticked, a flavour that answered No stays out when the price is typed over', async () => {
  await newInvoice('MIP Apart Walk-in');
  await addFlavours(['Mint', 'Mango']);
  await price(0).fill('8');
  await all(0).locator('input').check();
  await pricesAre([8, 8]);
  await addFlavours(['Grape', 'Lemon']);
  await ask(2).getByRole('button', { name: 'No' }).click();
  await ask(3).getByRole('button', { name: 'Yes' }).click();
  await price(0).fill('7.5');
  await pricesAre([7.5, 7.5, 10, 7.5]);

  await saveUnpaid();
  const { lines } = await saved('MIP Apart Walk-in');
  assert.deepEqual(lines, [[flavour.Mint, 1, 7.5], [flavour.Mango, 1, 7.5], [flavour.Grape, 1, 10], [flavour.Lemon, 1, 7.5]]);
  noProblems();
});

test('a user without "change prices" never sees the option or the question', async () => {
  await newInvoice('MIP Staff Walk-in', staffPage);
  await addFlavours(['Mint', 'Mango', 'Grape'], staffPage);
  assert.equal(await price(0, staffPage).getAttribute('readonly'), '');
  await price(0, staffPage).click();
  await staffPage.keyboard.type('5');
  await pricesAre([10, 10, 10], staffPage);
  assert.equal(await staffPage.getByTestId('matrix-price-all').count(), 0);
  assert.equal(await staffPage.getByTestId('matrix-price-ask').count(), 0);

  await saveUnpaid(staffPage);
  const { lines } = await saved('MIP Staff Walk-in');
  assert.deepEqual(lines, [[flavour.Mint, 1, 10], [flavour.Mango, 1, 10], [flavour.Grape, 1, 10]]);
  noProblems(staffPage);
});

test('a saved customer: each line set for all is kept as their price like a typed one, product prices unchanged', async () => {
  const keeps = await fx.customer(api, { name: 'MIP Keeps Shop' });
  await newInvoice();
  await page.getByPlaceholder(/Search saved customers/).fill('MIP Keeps Shop');
  await page.getByRole('button', { name: /MIP Keeps Shop/ }).first().click();
  await addFlavours(['Mint', 'Mango']);
  await price(0).fill('8');
  await all(0).locator('input').check();
  await pricesAre([8, 8]);
  for (const i of [0, 1]) assert.equal(await line(i).getByLabel('Keep as their price').isChecked(), true, 'as on a typed price');
  await saveUnpaid();
  // both flavours on the invoice went at 8, so the customer's price is kept for the matrix item (REQ-2 rule)
  const own = expectStatus(await api.get(`/customers/${keeps.id}/prices`), 200, 'their prices').data;
  assert.deepEqual(own.map((x) => [x.matrixId, Number(x.price)]), [[vape.id, 8]]);

  // "Keep as their price" unticked on every line: the invoice has the price, the customer keeps nothing
  const once = await fx.customer(api, { name: 'MIP Once Shop' });
  await newInvoice();
  await page.getByPlaceholder(/Search saved customers/).fill('MIP Once Shop');
  await page.getByRole('button', { name: /MIP Once Shop/ }).first().click();
  await addFlavours(['Mint', 'Mango']);
  await price(0).fill('8');
  await all(0).locator('input').check();
  await pricesAre([8, 8]);
  for (const i of [0, 1]) await line(i).getByLabel('Keep as their price').uncheck();
  await saveUnpaid();
  assert.deepEqual((await saved('MIP Once Shop')).lines, [[flavour.Mint, 1, 8], [flavour.Mango, 1, 8]]);
  assert.deepEqual(expectStatus(await api.get(`/customers/${once.id}/prices`), 200, 'their prices').data, []);
  await productPricesUnchanged();
  noProblems();
});

test('editing a saved invoice: nothing is remembered from its lines; a price typed now offers and asks as on a new one', async () => {
  const made = expectStatus(await api.post('/invoices', {
    invoiceDate: new Date().toLocaleDateString('en-CA'), customerName: 'MIP Edit Walk-in', customerId: null, priceLevel: 'selling',
    items: [{ productId: flavour.Mint, quantity: 1, rate: 8 }, { productId: flavour.Mango, quantity: 1, rate: 8 }], payment: { isNotPaid: true },
  }), 201, 'invoice').data;
  await page.goto(`${srv.url}/admin/invoices/edit/${made.id}`);
  await page.getByRole('heading', { name: /Edit Invoice/ }).waitFor();
  await pricesAre([8, 8]);
  assert.equal(await page.getByTestId('matrix-price-all').count(), 0);
  // both saved lines are at 8, yet a flavour added now takes its normal price without a question
  await addFlavours(['Grape']);
  await pricesAre([8, 8, 10]);
  assert.equal(await page.getByTestId('matrix-price-ask').count(), 0);

  await price(0).fill('7');
  await all(0).locator('input').check();
  await pricesAre([7, 7, 7]);
  await addFlavours(['Lemon']);
  await ask(3).getByRole('button', { name: 'Yes' }).click();
  await pricesAre([7, 7, 7, 7]);
  await page.getByRole('button', { name: 'Save Changes' }).click();
  await toast(page, /updated/i);
  const inv = await fx.getInvoice(api, made.id);
  assert.deepEqual(inv.items.map((it) => [it.productId, Number(it.rate)]), [[flavour.Mint, 7], [flavour.Mango, 7], [flavour.Grape, 7], [flavour.Lemon, 7]]);
  await productPricesUnchanged();
  noProblems();
});

test('a quotation works the same: set for all, then a later flavour asks', async () => {
  await page.goto(`${srv.url}/admin/quotations/create`);
  await page.getByRole('heading', { name: 'New Quotation' }).waitFor();
  await page.getByPlaceholder('Customer name *').fill('MIP Quote Walk-in');
  await addFlavours(['Mint', 'Mango']);
  await price(1).fill('9');
  await all(1).locator('input').check();
  await pricesAre([9, 9]);
  await addFlavours(['Grape']);
  await ask(2).getByRole('button', { name: 'No' }).click();
  await pricesAre([9, 9, 10]);
  await page.getByRole('button', { name: 'Save Quotation' }).click();
  await toast(page, /Quotation QUO_\d+ created/);
  const list = expectStatus(await api.get('/quotations', { search: 'MIP Quote Walk-in' }), 200, 'quotations').data.quotations;
  assert.equal(list.length, 1);
  const quote = expectStatus(await api.get(`/quotations/${list[0].id}`), 200, 'quotation').data;
  assert.deepEqual(quote.items.map((it) => [it.productId, Number(it.rate)]), [[flavour.Mint, 9], [flavour.Mango, 9], [flavour.Grape, 10]]);
  await productPricesUnchanged();
  noProblems();
});

test('a price set for all is checked against each flavour\'s own minimum at save: the popup names only the lines below theirs', async () => {
  // Mint costs 4 and Mango 9, so 8.00 for all is below the minimum on the Mango line only
  const cat = await fx.category(api);
  const made = expectStatus(await api.post('/matrices', {
    name: 'MIP Mixed', category_id: cat.id, attr1_name: 'Flavour', attr1_values: ['Mint', 'Mango'], cost: 4, selling_price: 10, top_customer_price: 10, jobber_price: 10,
    variants: [variant('Mint'), { ...variant('Mango'), cost: 9 }],
  }), 201, 'create matrix').data;
  const ids = Object.fromEntries(expectStatus(await api.get(`/matrices/${made.id}`), 200, 'matrix').data.variants.map((v) => [v.option1, v.id]));

  await newInvoice('MIP Minimum Walk-in');
  await add('MIP Mixed - Mint');
  await add('MIP Mixed - Mango');
  await price(0).fill('8');
  await all(0).locator('input').check();
  await pricesAre([8, 8]);
  await page.getByRole('button', { name: /^Next/ }).click();
  await page.getByRole('button', { name: /^Not Paid/ }).first().click();
  await page.getByRole('button', { name: /^Done/ }).click();
  const pop = page.getByTestId('below-minimum-popup');
  await pop.waitFor();
  const lines = await pop.getByTestId('below-minimum-lines').innerText();
  assert.match(lines, /MIP Mixed - Mango[\s\S]*\$8\.00[\s\S]*\$9\.00/);
  assert.doesNotMatch(lines, /Mint/, 'the Mint line is above its own minimum');
  await pop.getByLabel(/Note/).fill('One price for the case');
  await pop.getByRole('button', { name: 'Save below minimum' }).click();
  await toast(page, /Invoice .* created/i);
  assert.deepEqual((await saved('MIP Minimum Walk-in')).lines, [[ids.Mint, 1, 8], [ids.Mango, 1, 8]]);
  noProblems();
});
