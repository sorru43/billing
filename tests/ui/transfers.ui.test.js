// Module 8 screens in a headless browser: Warehouses & Shops (add, make default), New Transfer (scan or
// search a product, what From holds, a whole category at once, too many refused), the transfer page,
// cancelling as the admin, the history filters, and phone width.
// Own database and port: billing_autotest_transfers_ui on 3758.
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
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

const at = async (productId, locationId) =>
  (await srv.db.query(`SELECT quantity FROM product_stock WHERE product_id = $1 AND location_id = $2`, [productId, locationId])).rows[0]?.quantity ?? 0;
const product = async (name, n, loc, categoryId = cat.id) => {
  const id = (await fx.product(api, { name, quantity: 0, categoryId })).id;
  expectStatus(await api.put(`/products/${id}`, {
    name, cost: 5, selling_price: 10, top_customer_price: 10, jobber_price: 10, category_id: categoryId, quantity: n, location_id: loc.id,
  }), 200, 'count');
  return id;
};

before(async () => {
  srv = await startServer({ name: 'billing_autotest_transfers_ui', port: 3758 });
  api = await new Api(srv.url).login(ADMIN.email, ADMIN.password);
  cat = await fx.category(api);
  main = (await api.get('/locations/options')).data.find((l) => l.isDefault);
  browser = await launch();
  page = await newPage(browser);
  await loginUI(page, srv.url, ADMIN.email, ADMIN.password);
});
after(async () => {
  await browser?.close();
  await srv?.stop();
});

const go = (p, pg = page) => pg.goto(`${srv.url}${p}`);
const noProblems = (p = page) => assert.deepEqual(p.problems, [], 'no console errors or page errors');
const row = (text) => page.locator('tbody tr', { hasText: text });

test('Warehouses & Shops: add a warehouse; it lists with its stock; the default is marked', async () => {
  await go('/admin/locations');
  await row(main.name).getByText('Default').waitFor();
  await page.getByRole('button', { name: 'Add Location' }).click();
  const form = page.getByTestId('location-form');
  await form.getByLabel('Code').fill('wh1');
  await form.getByLabel('Name').fill('UI Warehouse');
  await form.getByLabel('Type').selectOption('warehouse');
  await form.getByLabel('City').fill('Edison');
  await shot(page, 'trf-01-location-form');
  await form.getByRole('button', { name: 'Add Location' }).click();
  await toast(page, /Location created/);
  const r = row('UI Warehouse');
  await r.waitFor();
  assert.match(await r.innerText(), /WH1[\s\S]*UI Warehouse[\s\S]*Warehouse[\s\S]*Edison/);
  wh = (await api.get('/locations/options')).data.find((l) => l.name === 'UI Warehouse');
  noProblems();
});

test('New Transfer: search a product, see what From holds, too many is refused, then it moves', async () => {
  const id = await product('UI Trf Widget', 40, wh);
  await go(`/admin/transfers/new?from=${wh.id}`);
  const form = page.getByTestId('transfer-form');
  await form.locator('#trf-to').selectOption(main.id);
  const box = page.getByPlaceholder('Search name or scan barcode...').first();
  await box.fill('UI Trf Widget');
  await page.getByRole('button', { name: /UI Trf Widget/ }).first().click();
  await page.waitForFunction(() => document.querySelector('[data-testid="trf-available"]')?.innerText.trim() === '40');
  await form.getByLabel('Quantity').first().fill('41');
  await form.getByRole('button', { name: 'Move Stock' }).click();
  await page.getByText('Only 40 of "UI Trf Widget" at UI Warehouse').waitFor();
  assert.equal(await at(id, wh.id), 40, 'nothing moved');
  await form.getByLabel('Quantity').first().fill('15');
  await form.getByLabel('Notes').fill('Refill the shop floor');
  await shot(page, 'trf-02-new');
  await form.getByRole('button', { name: 'Move Stock' }).click();
  await toast(page, /15 units moved from UI Warehouse to/);
  await page.waitForURL(/\/admin\/transfers\/view\//);
  assert.match(await page.getByTestId('transfer-route').innerText(), new RegExp(`UI Warehouse[\\s\\S]*${main.name}`));
  assert.equal(await at(id, wh.id), 25);
  assert.equal(await at(id, main.id), 15);
  assert.equal(await page.getByRole('link', { name: /Slip \(PDF\)/ }).getAttribute('href'), `/api/transfers/${page.url().split('/').pop()}/pdf`);
  noProblems();
});

test('a whole category at once: everything From holds of it, nothing it has none of', async () => {
  const c2 = await fx.category(api);
  await product('UI Cat Item A', 3, wh, c2.id);
  await product('UI Cat Item B', 7, wh, c2.id);
  await product('UI Cat Item C', 2, main, c2.id);
  const catName = (await api.get('/categories/options')).data.find((c) => c.id === c2.id).name;
  await go(`/admin/transfers/new?from=${wh.id}`);
  const form = page.getByTestId('transfer-form');
  await form.locator('#trf-to').selectOption(main.id);
  await form.getByLabel('Category to add').selectOption({ label: catName });
  await form.getByRole('button', { name: 'Add to list' }).click();
  await toast(page, /2 products added/);
  assert.equal(await page.getByTestId('trf-total').innerText(), '2 lines · 10 units');
  await form.getByRole('button', { name: 'Move Stock' }).click();
  await page.waitForURL(/\/admin\/transfers\/view\//);
  await page.getByTestId('transfer-route').waitFor();
  assert.equal(await page.locator('tbody tr').count(), 2);
  noProblems();
});

test('cancel as the admin: the stock goes back; the page says who and why', async () => {
  const id = await product('UI Undo Item', 9, wh);
  const t = expectStatus(await api.post('/transfers', { fromLocationId: wh.id, toLocationId: main.id, items: [{ productId: id, quantity: 9 }] }), 201).data;
  await go(`/admin/transfers/view/${t.id}`);
  await page.getByRole('button', { name: 'Cancel Transfer' }).click();
  await page.getByLabel('Reason').fill('Wrong shop');
  await page.getByRole('dialog').getByRole('button', { name: 'Cancel Transfer' }).click();
  await toast(page, /cancelled: the stock is back/);
  await page.getByTestId('transfer-cancelled').waitFor();
  assert.match(await page.getByTestId('transfer-cancelled').innerText(), /Cancelled by .*Wrong shop/);
  assert.equal(await page.getByRole('button', { name: 'Cancel Transfer' }).count(), 0);
  assert.equal(await at(id, wh.id), 9);
  noProblems();
});

test('history: filter by status and From; staff without cancel see no Cancel button', async () => {
  await go('/admin/transfers');
  await page.getByLabel('Status').selectOption('cancelled');
  await page.waitForFunction(() => document.querySelectorAll('tbody tr').length === 1 && /Cancelled/.test(document.querySelector('tbody tr').innerText));
  await page.getByLabel('Status').selectOption('');
  await page.getByLabel('From', { exact: true }).selectOption(main.id);
  await page.getByText('No transfers yet').waitFor();
  noProblems();

  const mover = await fx.staff(api, srv.url, { transfers: { view: true, create: true }, products: { view: true } });
  const staffPage = await newPage(browser);
  try {
    await loginUI(staffPage, srv.url, mover.username, mover.password);
    const t = (await api.get('/transfers', { status: 'completed' })).data.transfers[0];
    await staffPage.goto(`${srv.url}/admin/transfers/view/${t.id}`);
    await staffPage.getByTestId('transfer-route').waitFor();
    assert.equal(await staffPage.getByRole('button', { name: 'Cancel Transfer' }).count(), 0);
    await staffPage.getByRole('link', { name: 'Transfers' }).first().waitFor();
    noProblems(staffPage);
  } finally {
    await staffPage.close();
  }
});

test('phone width (390 px): New Transfer fits', async () => {
  const phone = await newPage(browser, { viewport: { width: 390, height: 844 } });
  try {
    await loginUI(phone, srv.url, ADMIN.email, ADMIN.password);
    await phone.goto(`${srv.url}/admin/transfers/new`);
    const form = phone.getByTestId('transfer-form');
    await form.waitFor();
    const b = await form.boundingBox();
    assert.ok(b.x >= 0 && b.x + b.width <= 390, `form ${JSON.stringify(b)}`);
    await shot(phone, 'trf-03-phone');
    noProblems(phone);
  } finally {
    await phone.close();
  }
});
