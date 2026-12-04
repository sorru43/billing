// Module 8 in a headless browser: "Create manager login" on Warehouses & Shops and the Manager column,
// the manager's own view (their nav, their location's stock, their transfers, no billing pages), the
// manager picker on the location form, and adding by matrix grid on New Transfer.
// Own database and port: billing_autotest_managers_ui on 3772.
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
let wh1;
let shop;
let cat;
const MANAGER = { username: 'shopmgr', password: 'Shop-Manager-123' };

const at = async (productId, locationId) =>
  (await srv.db.query(`SELECT quantity FROM product_stock WHERE product_id = $1 AND location_id = $2`, [productId, locationId])).rows[0]?.quantity ?? 0;
const location = async (body) => expectStatus(await api.post('/locations', { canSell: true, ...body }), 201, 'location').data;
// a product counted at each location given: [[loc, n], ...]
const product = async (name, counts) => {
  const id = (await fx.product(api, { name, quantity: 0, categoryId: cat.id })).id;
  for (const [loc, n] of counts) {
    expectStatus(await api.put(`/products/${id}`, {
      name, cost: 5, selling_price: 10, top_customer_price: 10, jobber_price: 10, category_id: cat.id, quantity: n, location_id: loc.id,
    }), 200, 'count');
  }
  return id;
};

before(async () => {
  srv = await startServer({ name: 'billing_autotest_managers_ui', port: 3772 });
  api = await new Api(srv.url).login(ADMIN.email, ADMIN.password);
  cat = await fx.category(api);
  main = (await api.get('/locations/options')).data.find((l) => l.isDefault);
  wh1 = await location({ code: 'WH1', name: 'UI Mgr Warehouse', type: 'warehouse' });
  shop = await location({ code: 'SHOP1', name: 'UI Mgr Shop', type: 'shop' });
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
const row = (text, pg = page) => pg.locator('tbody tr', { hasText: text });

test('Warehouses & Shops: Create manager login makes a login tied to the shop, shown as its manager', async () => {
  await go('/admin/locations');
  await row('UI Mgr Shop').waitFor();
  await row('UI Mgr Shop').getByRole('button', { name: 'Actions' }).click();
  await page.getByRole('button', { name: 'Create manager login' }).click();
  const form = page.getByTestId('manager-login-form');
  await form.getByLabel('First name').fill('Maya');
  await form.getByLabel('Last name').fill('Ortiz');
  await form.getByLabel('Username / Employee code').fill(MANAGER.username);
  await form.getByLabel('Password').fill(MANAGER.password);
  await shot(page, 'mgr-01-create-login');
  await form.getByRole('button', { name: 'Create Login' }).click();
  await toast(page, /Manager login created for UI Mgr Shop: they sign in as shopmgr/);
  await page.waitForFunction(() => [...document.querySelectorAll('tbody tr')].some((tr) => /UI Mgr Shop[\s\S]*Maya Ortiz/.test(tr.innerText)));

  // the picker on the form has them, chosen
  await row('UI Mgr Shop').getByRole('button', { name: 'Actions' }).click();
  await page.getByRole('button', { name: /^Edit$/ }).first().click();
  const picker = page.getByTestId('location-form').getByLabel('Manager');
  await page.waitForFunction(() => document.querySelector('#loc-manager')?.selectedOptions[0]?.textContent.includes('Maya Ortiz'));
  assert.match(await picker.locator('option:checked').innerText(), /Maya Ortiz \(shopmgr\) · Location Manager/);
  await page.getByRole('button', { name: 'Close modal' }).click();
  noProblems();
});

test('a Location Manager sees only their nav and their own stock, never the total, and no billing pages', async () => {
  await product('UI Mgr Split Widget', [[wh1, 30], [shop, 7]]);
  await product('UI Mgr Short Item', [[wh1, 90], [shop, 1]]);
  const p = await product('UI Mgr Moved Item', [[wh1, 20]]);
  expectStatus(await api.post('/transfers', { fromLocationId: wh1.id, toLocationId: shop.id, items: [{ productId: p, quantity: 4 }] }), 201);
  expectStatus(await api.post('/transfers', { fromLocationId: wh1.id, toLocationId: main.id, items: [{ productId: p, quantity: 2 }] }), 201);

  const mgr = await newPage(browser);
  await loginUI(mgr, srv.url, MANAGER.username, MANAGER.password);
  const nav = mgr.locator('aside nav');
  await nav.getByText('Products', { exact: true }).waitFor();
  const navText = await nav.innerText();
  for (const shown of ['Dashboard', 'Products', 'Transfers']) assert.match(navText, new RegExp(shown), `${shown} in the nav`);
  for (const hidden of ['Invoices', 'Quotations', 'Customers', 'Payment', 'Returns', 'Receiv', 'Reports', 'Users', 'Warehouses & Shops', 'Expenses']) {
    assert.doesNotMatch(navText, new RegExp(hidden), `${hidden} not in the nav`);
  }

  // dashboard: the shop's stock and its transfers only
  await mgr.getByText('Inventory · UI Mgr Shop').waitFor();
  const low = mgr.getByTestId('dash-low-stock').locator('xpath=../..');
  await low.getByText('UI Mgr Short Item').waitFor();
  const transfers = mgr.getByTestId('dash-transfers');
  await transfers.getByText(/UI Mgr Warehouse → UI Mgr Shop/).waitFor();
  assert.doesNotMatch(await transfers.innerText(), new RegExp(main.name), 'a transfer elsewhere is not shown');
  assert.equal(await mgr.getByText(/Sales \(live invoices\)/).count(), 0);
  await shot(mgr, 'mgr-02-dashboard');

  await go('/admin/products', mgr);
  await mgr.getByRole('columnheader', { name: 'Qty at UI Mgr Shop' }).waitFor();
  const r = row('UI Mgr Split Widget', mgr);
  await r.waitFor();
  const cells = await r.locator('td').allInnerTexts();
  assert.ok(cells.includes('7'), 'the shop count');
  assert.ok(!cells.includes('37'), 'no total');
  await shot(mgr, 'mgr-03-products');

  for (const path of ['/admin/invoices', '/admin/quotations', '/admin/customers', '/admin/payments', '/admin/locations']) {
    await go(path, mgr);
    await mgr.getByText(/Unauthorized/).waitFor();
  }
  noProblems(mgr);
  await mgr.context().close();
});

test('New Transfer: add by matrix grid with what From holds; more than From holds cannot be added', async () => {
  const m = expectStatus(await api.post('/matrices', {
    name: 'UI Grid Pod', category_id: cat.id, attr1_name: 'Flavor', attr1_values: ['Mint', 'Berry'], attr2_name: 'Size', attr2_values: ['S', 'L'],
    cost: 5, selling_price: 10, top_customer_price: 9, jobber_price: 8,
    variants: [['Mint', 'S', 6], ['Mint', 'L', 0], ['Berry', 'S', 3], ['Berry', 'L', 2]].map(([option1, option2, quantity]) => ({
      option1, option2, quantity, cost: 5, selling_price: 10, top_customer_price: 9, jobber_price: 8,
    })),
  }), 201, 'matrix').data;
  const variants = (await api.get(`/matrices/${m.id}`)).data.variants;
  const id = (o1, o2) => variants.find((v) => v.option1 === o1 && v.option2 === o2).id;

  await go(`/admin/transfers/new?from=${main.id}`);
  const form = page.getByTestId('transfer-form');
  await form.locator('#trf-to').selectOption(wh1.id);
  await form.getByLabel('Or pick by matrix grid').selectOption({ label: 'UI Grid Pod' });
  await form.getByRole('button', { name: 'Open grid' }).click();
  const grid = page.getByRole('dialog', { name: 'UI Grid Pod' });
  await grid.getByText(`6 at ${main.name}`).waitFor();
  assert.equal(await grid.getByLabel('Mint L quantity').isDisabled(), true, 'nothing at From');
  assert.equal(await grid.getByText(/\$/).count(), 0, 'no prices on a transfer');
  await grid.getByLabel('Mint S quantity').fill('7');
  await grid.getByText(/more than what is at/).waitFor();
  assert.equal(await grid.getByRole('button', { name: 'Add to Transfer' }).isDisabled(), true);
  await grid.getByLabel('Mint S quantity').fill('4');
  await grid.getByLabel('Berry S quantity').fill('3');
  await shot(page, 'mgr-04-transfer-grid');
  await grid.getByRole('button', { name: 'Add to Transfer' }).click();
  await toast(page, /2 variants added/);
  await page.getByTestId('trf-total').getByText('2 lines · 7 units').waitFor();
  await form.getByRole('button', { name: 'Move Stock' }).click();
  await toast(page, /7 units moved from/);
  await page.waitForURL(/\/admin\/transfers\/view\//);
  assert.equal(await at(id('Mint', 'S'), wh1.id), 4);
  assert.equal(await at(id('Berry', 'S'), wh1.id), 3);
  assert.equal(await at(id('Mint', 'S'), main.id), 2);
  noProblems();
});
