// Module 8 Stock by Location in a headless browser: filter the grid, start a transfer from a row (New
// Transfer pre-filled with the product and the suggested From and To), export to Excel; and the Stock
// movement report on the Reports page.
// Own database and port: billing_autotest_stockgrid_ui on 3741.
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import { startServer, Api, ADMIN, expectStatus } from '../lib/harness.js';
import * as fx from '../lib/fixtures.js';
import { launch, newPage, loginUI, shot, toast } from '../lib/browser.js';

let srv;
let api;
let browser;
let page;
let main;
let wh;
let cat;
let catName;

const at = async (productId, locationId) =>
  (await srv.db.query(`SELECT quantity FROM product_stock WHERE product_id = $1 AND location_id = $2`, [productId, locationId])).rows[0]?.quantity ?? 0;
const product = async (name, counts) => {
  const id = (await fx.product(api, { name, quantity: 0, categoryId: cat.id })).id;
  for (const [loc, n] of counts) await fx.countAt(api, id, loc.id, n);
  return id;
};

before(async () => {
  srv = await startServer({ name: 'billing_autotest_stockgrid_ui', port: 3741 });
  api = await new Api(srv.url).login(ADMIN.email, ADMIN.password);
  cat = await fx.category(api);
  catName = (await api.get('/categories/options')).data.find((c) => c.id === cat.id).name;
  main = (await api.get('/locations/options')).data.find((l) => l.isDefault);
  wh = expectStatus(await api.post('/locations', { code: 'GWH', name: 'Grid UI Warehouse', type: 'warehouse' }), 201).data;
  browser = await launch();
  page = await newPage(browser);
  await loginUI(page, srv.url, ADMIN.email, ADMIN.password);
});
after(async () => {
  await browser?.close();
  await srv?.stop();
});

const noProblems = () => assert.deepEqual(page.problems, [], 'no console errors or page errors');
const row = (text) => page.getByTestId('stock-row').filter({ hasText: text });

test('Stock by Location: filter the grid, start a pre-filled transfer from a refill row, export to Excel', async () => {
  const refillId = await product('UI Grid Refill', [[wh, 24]]);
  await product('UI Grid Stocked', [[main, 9], [wh, 2]]);
  await page.goto(`${srv.url}/admin/stock`);
  await page.getByRole('link', { name: 'Stock by Location' }).waitFor();
  await page.getByLabel('Category').selectOption({ label: catName });
  await row('UI Grid Stocked').waitFor();
  assert.equal(await page.getByTestId('stock-row').count(), 2);
  assert.deepEqual(await row('UI Grid Stocked').getByTestId('stock-cell').allInnerTexts(), ['9', '2']);
  assert.equal(await row('UI Grid Stocked').getByTestId('stock-total').innerText(), '11');
  assert.match(await row('UI Grid Stocked').getByTestId('stock-cell').last().getAttribute('class'), /amber/, 'two at the warehouse is low');

  await page.getByLabel('Show').selectOption('refill');
  await page.waitForFunction(() => document.querySelectorAll('[data-testid="stock-row"]').length === 1);
  assert.match(await page.getByTestId('stock-row').innerText(), /UI Grid Refill/);
  await shot(page, 'grid-01-refill');

  // the export carries the filters on screen
  const [download] = await Promise.all([page.waitForEvent('download'), page.getByRole('link', { name: 'Export to Excel' }).click()]);
  assert.match(download.suggestedFilename(), /^stock-by-location-\d{4}-\d{2}-\d{2}\.csv$/);
  const csv = fs.readFileSync(await download.path(), 'utf8');
  assert.equal(csv.charCodeAt(0), 0xfeff);
  assert.deepEqual(csv.slice(1).split('\n'), [
    `Product,Barcode,Category,Brand,${main.name},Grid UI Warehouse,Total`,
    `UI Grid Refill,,${catName},,0,24,24`,
  ]);

  await row('UI Grid Refill').getByRole('button', { name: 'Transfer' }).click();
  await page.waitForURL(/\/admin\/transfers\/new\?/);
  const url = new URL(page.url());
  assert.deepEqual([url.searchParams.get('product'), url.searchParams.get('from'), url.searchParams.get('to')], [refillId, wh.id, main.id]);
  const form = page.getByTestId('transfer-form');
  // the pickers show their value once the location list has loaded
  await page.waitForFunction(([from, to]) => document.querySelector('#trf-from')?.value === from && document.querySelector('#trf-to')?.value === to, [wh.id, main.id]);
  assert.equal(await page.getByPlaceholder('Search name or scan barcode...').first().inputValue(), 'UI Grid Refill');
  await page.waitForFunction(() => document.querySelector('[data-testid="trf-available"]')?.innerText.trim() === '24');
  await form.getByLabel('Quantity').first().fill('6');
  await form.getByRole('button', { name: 'Move Stock' }).click();
  await toast(page, /6 units moved from Grid UI Warehouse to/);
  assert.equal(await at(refillId, main.id), 6);
  assert.equal(await at(refillId, wh.id), 18);
  noProblems();
});

test('the transfer link without the grid: the product is looked up', async () => {
  const id = await product('UI Grid Direct', [[wh, 3]]);
  await page.goto(`${srv.url}/admin/transfers/new?product=${id}&from=${wh.id}`);
  await page.waitForFunction(() => document.querySelector('[data-testid="trf-available"]')?.innerText.trim() === '3');
  assert.equal(await page.getByPlaceholder('Search name or scan barcode...').first().inputValue(), 'UI Grid Direct');
  noProblems();
});

test('Reports: the Stock movement report filters by location and product, with units in and out', async () => {
  await product('UI Move Report Item', [[wh, 15]]);
  await page.goto(`${srv.url}/admin/reports`);
  await page.getByRole('button', { name: /Stock Movement Report/ }).click();
  await page.getByLabel('Location').selectOption(wh.id);
  await page.getByLabel('Product (name or barcode)').fill('UI Move Report');
  await page.locator('tbody tr', { hasText: 'UI Move Report Item' }).waitFor();
  await page.waitForFunction(() => /Units In\s+15\s/i.test(document.body.innerText) && /Units Out\s+0\s/i.test(document.body.innerText));
  assert.equal(await page.locator('tbody tr').count(), 1);
  await page.getByRole('button', { name: /Inventory Report/ }).click();
  await page.getByLabel('Location').selectOption(wh.id);
  await page.getByLabel('Category Filter').selectOption({ label: catName });
  await page.getByText(/at Grid UI Warehouse/).waitFor();
  await shot(page, 'grid-02-reports');
  noProblems();
});

test('Returns and receivings name their location on the list and the view', async () => {
  const id = await product('UI Named Item', [[main, 4]]);
  const today = new Date().toISOString().slice(0, 10);
  const inv = expectStatus(await api.post('/invoices', {
    invoiceDate: today, customerName: 'Walk-in', customerId: null, priceLevel: 'selling', items: [{ productId: id, quantity: 2, rate: 10 }], payment: { isNotPaid: true },
  }), 201).data;
  const ret = expectStatus(await api.post('/returns', { invoiceId: inv.id, settlement: 'refund', locationId: wh.id, items: [{ productId: id, quantity: 1 }] }), 201).data;
  const v = expectStatus(await api.post('/vendors', { name: 'UI Named Vendor' }), 201).data;
  const rcv = expectStatus(await api.post('/receivings', {
    vendorId: v.id, vendorName: v.name, receivedDate: today, priceRule: 'none', locationId: wh.id, items: [{ productId: id, quantity: 1, cost: 5 }],
  }), 201).data;
  await page.goto(`${srv.url}/admin/returns`);
  await page.locator('tbody tr', { hasText: ret.returnNumber }).getByText('Grid UI Warehouse').waitFor();
  await page.goto(`${srv.url}/admin/returns/view/${ret.id}`);
  await page.getByTestId('return-location').getByText('Grid UI Warehouse').waitFor();
  await page.goto(`${srv.url}/admin/receiving`);
  await page.locator('tbody tr', { hasText: rcv.receivingNumber }).getByText('Grid UI Warehouse').waitFor();
  await page.goto(`${srv.url}/admin/receiving/view/${rcv.id}`);
  await page.getByTestId('receiving-location').getByText('Grid UI Warehouse').waitFor();
  noProblems();
});

test('New Invoice sells below zero only when the setting allows it, at the location it sells from', async () => {
  const id = await product('UI Oversell Item', [[main, 1]]);
  const quote = async () => {
    const q = expectStatus(await api.post('/quotations', {
      quoteDate: new Date().toISOString().slice(0, 10), customerName: 'UI Oversell', customerId: null, priceLevel: 'selling',
      items: [{ productId: id, quantity: 3, rate: 10 }],
    }), 201).data;
    expectStatus(await api.post(`/quotations/${q.id}/status`, { status: 'approved' }), 200);
    await page.goto(`${srv.url}/admin/invoices/create-invoice?fromQuote=${q.id}`);
    await page.getByTestId('from-quote').waitFor();
  };
  await quote();
  await page.getByText('not enough stock', { exact: false }).waitFor();
  expectStatus(await api.put('/settings/inventory', { allowOutOfStockSales: true }), 200);
  try {
    await quote();
    await page.getByText('selling more than in stock', { exact: false }).waitFor();
    await page.getByRole('button', { name: /^Next/ }).click();
    await page.getByRole('button', { name: /^Not Paid/ }).first().click();
    await page.getByRole('button', { name: /^Done/ }).click();
    await page.waitForURL(/\/admin\/invoices\/view\//);
    assert.equal(await at(id, main.id), -2);
  } finally {
    expectStatus(await api.put('/settings/inventory', { allowOutOfStockSales: false }), 200);
  }
  noProblems();
});

test("a deleted invoice's stock coming back reads Invoice deleted in the product's history", async () => {
  const id = await product('UI Deleted Sale', [[main, 5]]);
  const inv = expectStatus(await api.post('/invoices', {
    invoiceDate: new Date().toISOString().slice(0, 10), customerName: 'Walk-in', customerId: null, priceLevel: 'selling',
    items: [{ productId: id, quantity: 2, rate: 10 }], payment: { isNotPaid: true },
  }), 201).data;
  expectStatus(await api.del(`/invoices/${inv.id}`), 200);
  assert.equal(await at(id, main.id), 5);
  await page.goto(`${srv.url}/admin/products/stock/${id}`);
  const back = page.getByTestId('movement-row').filter({ hasText: 'Invoice deleted' });
  await back.waitFor();
  assert.match(await back.innerText(), /\+2/);
  assert.match(await back.innerText(), new RegExp(inv.invoiceNumber));
  // the invoice is gone, so neither its sale nor its delete links to it
  const rows = page.getByTestId('movement-row').filter({ hasText: inv.invoiceNumber });
  assert.equal(await rows.count(), 2);
  assert.equal(await rows.getByRole('link').count(), 0, 'plain text, no link to a missing invoice');
  noProblems();
});

test('Stock by Location at 390 px: the product column stays put while the locations scroll, filters wrap, the page never scrolls sideways', async () => {
  for (const [code, name] of [['GPH1', 'Grid Phone North'], ['GPH2', 'Grid Phone South'], ['GPH3', 'Grid Phone East']]) {
    expectStatus(await api.post('/locations', { code, name, type: 'shop', canSell: true }), 201);
  }
  await product('UI Grid Phone Item With A Long Name', [[main, 3], [wh, 8]]);
  const phone = await newPage(browser, { viewport: { width: 390, height: 844 } });
  await loginUI(phone, srv.url, ADMIN.email, ADMIN.password);
  await phone.goto(`${srv.url}/admin/stock?search=${encodeURIComponent('UI Grid Phone Item')}`);
  const r = phone.getByTestId('stock-row').filter({ hasText: 'UI Grid Phone Item' });
  await r.waitFor();
  // the sidebar folds away on a phone with a slide that headless Chrome may leave half done: skip it
  await phone.addStyleTag({ content: '*, *::before, *::after { transition: none !important; }' });
  await phone.waitForFunction(() => document.querySelector('aside').getBoundingClientRect().width <= 1);

  const pageWidth = await phone.evaluate(() => ({ scroll: document.documentElement.scrollWidth, client: document.documentElement.clientWidth }));
  assert.ok(pageWidth.scroll <= pageWidth.client, `no sideways page scroll (${pageWidth.scroll} > ${pageWidth.client})`);
  for (const box of await Promise.all((await phone.getByTestId('stock-filters').locator('select').all()).map((s) => s.boundingBox()))) {
    assert.ok(box.x >= 0 && box.x + box.width <= 390, 'each filter fits on the screen');
  }

  const cell = r.getByTestId('stock-product');
  const scroller = phone.locator('table').locator('xpath=..');
  const before = await cell.boundingBox();
  assert.ok(before.width >= 140, 'the product column keeps a readable width');
  const scrolled = await scroller.evaluate((el) => { el.scrollLeft = el.scrollWidth; return el.scrollLeft; });
  assert.ok(scrolled > 0, 'the locations scroll inside the grid');
  await phone.waitForTimeout(100);
  const after = await cell.boundingBox();
  const box = await scroller.boundingBox();
  assert.ok(after.x >= box.x && after.x <= box.x + 2, `the product column sticks to the left edge of the grid (${after.x} vs ${box.x})`);
  assert.ok(after.x <= before.x, 'and does not scroll away with the locations');
  await r.getByTestId('stock-total').waitFor();
  await shot(phone, 'grid-phone-390');
  assert.deepEqual(phone.problems, [], 'no console errors or page errors');
  await phone.context().close();
});
