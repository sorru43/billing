// The product page's stock in a headless browser: stock per location with the low-stock alert, Adjust
// (the count box: the difference, a reason and a note needed, then saved), the history row it adds, the
// history filters and the link to a transfer, the Adjust button only for those with the right, and phone width.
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
  await fx.countAt(api, productId, wh.id, 12);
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

test('Adjust from the product page: the count box shows the difference, needs a reason and a note, then saves and the history shows the row', async () => {
  await go(`/admin/products/edit/${productId}`);
  await page.getByRole('button', { name: 'Adjust' }).click();
  const form = page.getByTestId('count-form');
  assert.equal(await form.getByTestId('count-product').innerText(), 'UI Adj Widget');
  await form.getByLabel('Location').selectOption(wh.id);
  assert.equal(await form.getByTestId('count-difference').innerText(), 'In stock: 12');
  await form.getByLabel('Counted').fill('9');
  assert.equal(await form.getByTestId('count-difference').innerText(), '12 → 9 (−3)');
  await form.getByRole('button', { name: 'Save Count' }).click();
  await form.getByText('Choose a reason', { exact: true }).last().waitFor();
  await form.getByText('Add a note: say what happened').waitFor();
  assert.equal(await at(wh.id), 12, 'nothing changed');

  await form.getByLabel('Reason').locator('option', { hasText: 'Theft' }).waitFor({ state: 'attached' });
  assert.deepEqual(await form.getByLabel('Reason').locator('option').allInnerTexts(), ['Choose a reason', 'Count correction', 'Damaged', 'Expired', 'Theft', 'Other']);
  await form.getByLabel('Reason').selectOption({ label: 'Damaged' });
  await form.getByLabel('Note').fill('Damaged in the van');
  await form.getByText('Add a note: say what happened').waitFor({ state: 'detached' });
  await shot(page, 'adj-01-modal');
  await form.getByRole('button', { name: 'Save Count' }).click();
  await toast(page, /UI Adj Widget at UI Adj Warehouse: 12 → 9/);
  await page.waitForFunction(() => [...document.querySelectorAll('[data-testid="stock-row"]')]
    .some((r) => r.innerText.includes('UI Adj Warehouse') && r.querySelector('[data-testid="stock-qty"]').innerText === '9'));
  assert.equal(await page.getByTestId('stock-total').innerText(), '9');
  assert.equal(await page.locator('#quantity').inputValue(), '9', 'the form quantity follows the new total');
  const newest = history().first();
  await newest.filter({ hasText: 'Damaged in the van' }).waitFor();
  assert.match(await newest.innerText(), /UI Adj Warehouse\s+−3\s+9\s+Adjustment: Damaged · Damaged in the van[\s\S]*Test Admin/);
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

test('edit form: Quantity is read-only; "Adjust stock" opens the count box, and the field follows the saved count', async () => {
  await go(`/admin/products/edit/${productId}`);
  await stockRow('UI Adj Warehouse').waitFor();
  const qty = page.locator('#quantity');
  assert.equal(await qty.getAttribute('readonly'), '', 'read-only');
  const before = Number(await qty.inputValue());
  await page.getByRole('link', { name: 'Adjust stock' }).click();
  const form = page.getByTestId('count-form');
  await form.waitFor();
  await form.getByLabel('Location').selectOption(wh.id);
  await form.getByLabel('Counted').fill(String((await at(wh.id)) + 2));
  await form.getByLabel('Reason').selectOption({ label: 'Count correction' });
  await form.getByLabel('Note').fill('Found in the count');
  await form.getByRole('button', { name: 'Save Count' }).click();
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

test('the count box offers a tied user only their own location, and says so when it is turned off', async () => {
  const shop = expectStatus(await api.post('/locations', { code: 'UIADJS', name: 'UI Adj Own Shop', type: 'shop' }), 201).data;
  const keeper = await fx.staff(api, srv.url, { products: { view: true }, stock_adjustments: { create: true }, invoices: { create: true } });
  await srv.db.query(`UPDATE users SET location_id = $1 WHERE username = $2`, [shop.id, keeper.username]);
  expectStatus(await api.put('/settings/inventory', { staffSeeAllLocations: true }), 200);
  const tied = await newPage(browser);
  try {
    await loginUI(tied, srv.url, keeper.username, keeper.password);
    await go(`/admin/products/stock/${productId}`, tied);
    await stockRow('UI Adj Warehouse', tied).waitFor();
    await tied.getByRole('button', { name: 'Adjust' }).click();
    const form = tied.getByTestId('count-form');
    const options = await form.getByLabel('Location').locator('option').allInnerTexts();
    assert.deepEqual(options, ['UI Adj Own Shop (0)'], 'their own location only, chosen');
    await form.getByLabel('Counted').fill('3');
    await form.getByLabel('Reason').selectOption({ label: 'Count correction' });
    await form.getByLabel('Note').fill('Delivery counted');
    await form.getByRole('button', { name: 'Save Count' }).click();
    await toast(tied, /UI Adj Widget at UI Adj Own Shop: 0 → 3/);
    assert.equal(await at(shop.id), 3);

    await fx.countAt(api, productId, shop.id, 0, 'Moved out');
    const shopRow = (await api.get(`/locations/${shop.id}`)).data;
    expectStatus(await api.put(`/locations/${shop.id}`, { code: shopRow.code, name: shopRow.name, type: 'shop', status: false }), 200, 'turn off');
    await tied.reload();
    await stockRow('UI Adj Warehouse', tied).waitFor();
    await tied.getByRole('button', { name: 'Adjust' }).click();
    await tied.getByTestId('count-own-off').getByText('Your location is turned off').waitFor();
    assert.equal(await tied.getByTestId('count-form').locator('#count-location').count(), 0, 'no empty picker');
    assert.equal(await tied.getByRole('button', { name: 'Save Count' }).count(), 0);
    noProblems(tied);
  } finally {
    expectStatus(await api.put('/settings/inventory', { staffSeeAllLocations: false }), 200);
    await tied.context().close();
  }
});

test('matrix form: an existing variant\'s quantity is read-only with a Stock link to its stock page', async () => {
  const made = expectStatus(await api.post('/matrices', {
    name: 'UI Adj Pod', category_id: cat.id, attr1_name: 'Flavor', attr1_values: ['Mint'],
    cost: 5, selling_price: 10, top_customer_price: 10, jobber_price: 10,
    variants: [{ option1: 'Mint', quantity: 6, cost: 5, selling_price: 10, top_customer_price: 10, jobber_price: 10 }],
  }), 201).data;
  const mint = (await api.get(`/matrices/${made.id}`)).data.variants[0];
  await go(`/admin/matrix/edit/${made.id}`);
  const qty = page.getByLabel('Quantity of Mint (read-only)');
  await qty.waitFor();
  assert.equal(await qty.isDisabled(), true);
  assert.equal(await qty.inputValue(), '6');
  await page.getByRole('link', { name: 'Stock of Mint' }).click();
  await page.waitForURL(new RegExp(`/admin/products/stock/${mint.id}$`));
  await page.getByTestId('product-stock-page').getByRole('heading', { name: /UI Adj Pod/ }).waitFor();
  noProblems();
});
