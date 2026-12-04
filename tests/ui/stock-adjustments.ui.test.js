// The product page's stock in a headless browser: stock per location with the low-stock alert, Adjust
// (too much refused, then saved with a reason), the history row it adds, the history filters and the
// link to a transfer, the Adjust button only for those with the right, and phone width.
// Own database and port: billing_autotest_stock_adjust_ui on 3747.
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
let productId;

const at = async (locationId) =>
  (await srv.db.query(`SELECT quantity FROM product_stock WHERE product_id = $1 AND location_id = $2`, [productId, locationId])).rows[0]?.quantity ?? 0;

before(async () => {
  srv = await startServer({ name: 'billing_autotest_stock_adjust_ui', port: 3747 });
  api = await new Api(srv.url).login(ADMIN.email, ADMIN.password);
  cat = await fx.category(api);
  main = (await api.get('/locations/options')).data.find((l) => l.isDefault);
  wh = expectStatus(await api.post('/locations', { code: 'UIWH', name: 'UI Adj Warehouse', type: 'warehouse' }), 201).data;
  productId = (await fx.product(api, { name: 'UI Adj Widget', quantity: 0, categoryId: cat.id })).id;
  expectStatus(await api.put(`/products/${productId}`, {
    name: 'UI Adj Widget', cost: 5, selling_price: 10, top_customer_price: 10, jobber_price: 10, category_id: cat.id, quantity: 12, location_id: wh.id,
  }), 200, 'count');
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
const stockRow = (name, pg = page) => pg.getByTestId('stock-row').filter({ hasText: name });
const history = (pg = page) => pg.getByTestId('movement-row');

test('product page: stock per location with the low-stock alert, and the total; zero is not low', async () => {
  await go(`/admin/products/edit/${productId}`);
  await stockRow('UI Adj Warehouse').waitFor();
  assert.equal(await stockRow('UI Adj Warehouse').getByTestId('stock-qty').innerText(), '12');
  assert.doesNotMatch(await stockRow('UI Adj Warehouse').innerText(), /Low stock/);
  assert.equal(await stockRow(main.name).getByTestId('stock-qty').innerText(), '0');
  assert.doesNotMatch(await stockRow(main.name).innerText(), /Low stock/, 'zero is out of stock, not low');
  assert.equal(await page.getByTestId('stock-total').innerText(), '12');
  noProblems();
});

test('Adjust from the product page: too much is refused, then it saves and the history shows the row', async () => {
  await go(`/admin/products/edit/${productId}`);
  await page.getByRole('button', { name: 'Adjust' }).click();
  const form = page.getByTestId('adjust-form');
  await form.getByLabel('Location').selectOption(wh.id);
  await form.getByLabel(/Change/).fill('-13');
  await form.getByLabel('Reason').fill('Damaged in the van');
  assert.equal(await page.getByTestId('adjust-preview').innerText(), "12 → -1 Stock can't go below zero.");
  await form.getByRole('button', { name: 'Save Adjustment' }).click();
  await form.getByText('Only 12 of "UI Adj Widget" at UI Adj Warehouse: the stock can\'t go below zero').waitFor();
  assert.equal(await at(wh.id), 12, 'nothing changed');

  await form.getByLabel(/Change/).fill('-3');
  await form.getByText(/^Only 12 of/).waitFor({ state: 'detached' });
  assert.equal(await page.getByTestId('adjust-preview').innerText(), '12 → 9');
  await shot(page, 'adj-01-modal');
  await form.getByRole('button', { name: 'Save Adjustment' }).click();
  await toast(page, /UI Adj Widget at UI Adj Warehouse: 12 → 9/);
  await page.waitForFunction(() => [...document.querySelectorAll('[data-testid="stock-row"]')]
    .some((r) => r.innerText.includes('UI Adj Warehouse') && r.querySelector('[data-testid="stock-qty"]').innerText === '9'));
  assert.equal(await page.getByTestId('stock-total').innerText(), '9');
  assert.equal(await page.locator('#quantity').inputValue(), '9', 'the form quantity follows the new total');
  const newest = history().first();
  await newest.filter({ hasText: 'Damaged in the van' }).waitFor();
  assert.match(await newest.innerText(), /UI Adj Warehouse\s+−3\s+9\s+Adjustment · Damaged in the van[\s\S]*Test Admin/);
  assert.equal(await at(wh.id), 9);
  await shot(page, 'adj-02-history');
  noProblems();
});

test('history filters by reason and location, and a transfer row links to the transfer', async () => {
  const t = expectStatus(await api.post('/transfers', {
    fromLocationId: wh.id, toLocationId: main.id, items: [{ productId, quantity: 2 }],
  }), 201).data;
  await go(`/admin/products/edit/${productId}`);
  await history().first().waitFor();
  assert.equal(await history().count(), 4, 'count, adjustment, transfer out and in');
  await page.getByLabel('Reason', { exact: true }).selectOption('adjustment');
  await page.waitForFunction(() => document.querySelectorAll('[data-testid="movement-row"]').length === 2);
  assert.ok((await history().allInnerTexts()).every((x) => /Adjustment/.test(x)));
  await page.getByLabel('Reason', { exact: true }).selectOption('');
  await page.getByLabel('Location', { exact: true }).selectOption(main.id);
  await page.waitForFunction(() => document.querySelectorAll('[data-testid="movement-row"]').length === 1);
  assert.match(await history().first().innerText(), /Transfer in/);
  await history().first().getByRole('link', { name: t.transferNumber }).click();
  await page.waitForURL(new RegExp(`/admin/transfers/view/${t.id}$`));
  noProblems();
});

test('edit form: Quantity is read-only; "Adjust stock" opens Adjust, and the field follows the saved change', async () => {
  await go(`/admin/products/edit/${productId}`);
  await stockRow('UI Adj Warehouse').waitFor();
  const qty = page.locator('#quantity');
  assert.equal(await qty.getAttribute('readonly'), '', 'read-only');
  const before = Number(await qty.inputValue());
  await page.getByRole('link', { name: 'Adjust stock' }).click();
  const form = page.getByTestId('adjust-form');
  await form.waitFor();
  await form.getByLabel('Location').selectOption(wh.id);
  await form.getByLabel(/Change/).fill('2');
  await form.getByLabel('Reason').fill('Found in the count');
  await form.getByRole('button', { name: 'Save Adjustment' }).click();
  await toast(page, /UI Adj Widget at UI Adj Warehouse/);
  await page.waitForFunction((n) => document.querySelector('#quantity').value === String(n), before + 2);

  // saving the form sends no quantity, so stock is untouched by a price edit
  await page.locator('#selling_price').fill('11');
  await page.getByRole('button', { name: 'Save Changes' }).click();
  await page.waitForURL(/\/admin\/products$/);
  const p = (await api.get(`/products/${productId}`)).data;
  assert.equal(p.selling_price, 11);
  assert.equal(p.quantity, before + 2);
  noProblems();
});

test('the per-location alert is edited in the stock table; blank goes back to the product level', async () => {
  await go(`/admin/products/edit/${productId}`);
  const row = stockRow('UI Adj Warehouse');
  await row.getByTestId('stock-alert').click();
  await row.getByLabel('Low stock alert at UI Adj Warehouse').fill('40');
  await row.getByLabel('Low stock alert at UI Adj Warehouse').press('Enter');
  await toast(page, /UI Adj Widget at UI Adj Warehouse: alert at 40/);
  await row.getByText('Low stock').waitFor();
  assert.equal(await row.getByTestId('stock-alert').innerText(), '40');
  await row.getByTestId('stock-alert').click();
  await row.getByLabel('Low stock alert at UI Adj Warehouse').fill('');
  await row.getByLabel('Low stock alert at UI Adj Warehouse').press('Enter');
  await toast(page, /alert at 5 \(the product's level\)/);
  await row.getByText('Low stock').waitFor({ state: 'detached' });
  noProblems();
});

test('the Adjust button shows only with Stock adjustments; phone width has no sideways scroll', async () => {
  const editor = await fx.staff(api, srv.url, { products: { view: true, create: true, edit: true } });
  const staffPage = await newPage(browser);
  await loginUI(staffPage, srv.url, editor.username, editor.password);
  await go(`/admin/products/edit/${productId}`, staffPage);
  await stockRow('UI Adj Warehouse', staffPage).waitFor();
  await history(staffPage).first().waitFor();
  assert.equal(await staffPage.getByRole('button', { name: 'Adjust' }).count(), 0);
  assert.equal(await staffPage.getByRole('link', { name: 'Adjust stock' }).count(), 0, 'no link on the read-only quantity either');
  assert.equal(await staffPage.locator('#quantity').getAttribute('readonly'), '');
  await staffPage.context().close();

  const phone = await newPage(browser, { viewport: { width: 390, height: 844 } });
  await loginUI(phone, srv.url, ADMIN.email, ADMIN.password);
  await go(`/admin/products/edit/${productId}`, phone);
  await history(phone).first().waitFor();
  await phone.getByRole('button', { name: 'Adjust' }).waitFor();
  await shot(phone, 'adj-03-phone');
  assert.ok(await phone.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth + 1), 'no sideways scroll');
  noProblems(phone);
  await phone.context().close();
});
