// Low stock per location (REQ-16) in a headless browser: the column per location beside the total on the
// dashboard, in the purchase order's Low Inventory picker and on the Low stock report, "Fill up to alert
// level" filling for where the order delivers, and one location's staff seeing their location alone.
// Own database and port: billing_autotest_low_locations_ui on 3759.
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { startServer, Api, ADMIN, expectStatus } from '../lib/harness.js';
import * as fx from '../lib/fixtures.js';
import { launch, newPage, loginUI, shot } from '../lib/browser.js';

let srv;
let api;
let browser;
let page;
let main;
let wh;
let shop;
let cat;

const product = async (name, counts) => {
  const p = await fx.product(api, { name, quantity: 0, categoryId: cat.id });
  for (const [loc, n] of counts) await fx.countAt(api, p.id, loc.id, n);
  return p.id;
};

before(async () => {
  srv = await startServer({ name: 'billing_autotest_low_locations_ui', port: 3759 });
  api = await new Api(srv.url).login(ADMIN.email, ADMIN.password);
  cat = await fx.category(api, 'UI Low Category');
  main = (await api.get('/locations/options')).data.find((l) => l.isDefault);
  wh = expectStatus(await api.post('/locations', { code: 'UILOWWH', name: 'UI Low Warehouse', type: 'warehouse' }), 201).data;
  shop = expectStatus(await api.post('/locations', { code: 'UILOWSH', name: 'UI Low Shop', type: 'shop' }), 201).data;
  // Alpha is low at the warehouse; Beta under the shop's own level of 30; Gamma is fine everywhere
  await product('UI Low Alpha', [[wh, 3], [shop, 50]]);
  const beta = await product('UI Low Beta', [[wh, 100], [shop, 20]]);
  expectStatus(await api.put(`/products/${beta}/stock/${shop.id}`, { lowStockAlert: 30 }), 200);
  await product('UI Low Gamma', [[wh, 40], [shop, 40]]);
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
const cells = (row) => row.locator('td').allInnerTexts();
const picker = (pg = page) => pg.getByRole('dialog', { name: 'Low Inventory' });
const orderQty = (name, pg = page) => picker(pg).getByLabel(`Order quantity for ${name}`).inputValue();
const tied = async (perms, loc) => {
  const user = await fx.staff(api, srv.url, perms);
  await srv.db.query(`UPDATE users SET location_id = $1 WHERE username = $2`, [loc.id, user.username]);
  const pg = await newPage(browser);
  await loginUI(pg, srv.url, user.username, user.password);
  return pg;
};

test('dashboard: Low Stock lists each location\'s count with the low one marked, and the total', async () => {
  await go('/admin');
  const table = page.getByTestId('dash-low-table');
  await table.waitFor();
  assert.deepEqual(await table.locator('thead th').allInnerTexts(), ['PRODUCT', main.name.toUpperCase(), 'UI LOW SHOP', 'UI LOW WAREHOUSE', 'TOTAL']);
  const rows = table.getByTestId('dash-low-row');
  assert.deepEqual(await cells(rows.nth(0)), ['UI Low Alpha', '0', '50', '3', '53']);
  assert.deepEqual(await cells(rows.nth(1)), ['UI Low Beta', '0', '20', '100', '120']);
  assert.equal(await rows.count(), 2, 'Gamma is not low anywhere');
  assert.match(await rows.nth(0).locator('td').nth(3).getAttribute('class'), /text-yellow-700/, 'the warehouse cell is the low one');
  assert.doesNotMatch(await rows.nth(0).locator('td').nth(2).getAttribute('class'), /text-yellow-700/);
  await shot(page, 'low-01-dashboard');
  noProblems();
});

test('dashboard for staff tied to a location: their location\'s low stock, with no other column', async () => {
  const pg = await tied({ dashboard: { view: true }, products: { view: true } }, wh);
  await pg.getByTestId('dash-low-stock').waitFor();
  assert.match(await pg.getByTestId('dash-low-stock').innerText(), /Low Stock · UI Low Warehouse/);
  await pg.getByText('3 left').waitFor();
  assert.equal(await pg.getByTestId('dash-low-table').count(), 0);
  assert.equal(await pg.getByText('UI Low Beta').count(), 0, 'not low at the warehouse');
  noProblems(pg);
  await pg.context().close();
});

test('purchase order picker: a column per location and the total; Fill up to alert level fills for where the order delivers', async () => {
  await go('/admin/purchase-orders/new');
  await page.getByRole('button', { name: 'Low Inventory' }).click();
  await picker().getByTestId('low-row').first().waitFor();
  assert.deepEqual(await picker().getByTestId('low-location').allInnerTexts(), [main.name.toUpperCase(), 'UI LOW SHOP', 'UI LOW WAREHOUSE']);
  const row = (name) => picker().getByTestId('low-row').filter({ hasText: name });
  // product, category, brand, the three locations, total, alert, cost
  assert.deepEqual((await cells(row('UI Low Alpha'))).slice(3, 8), ['0', '50', '3', '53', '5']);
  assert.deepEqual((await cells(row('UI Low Beta'))).slice(3, 8), ['0', '20', '100', '120', '5']);
  assert.equal(await row('UI Low Gamma').count(), 0);
  await shot(page, 'low-02-picker');

  // delivering anywhere: what each location that needs it is short of
  assert.equal(await picker().getByTestId('fill-to-alert').innerText(), 'Fill quantities up to alert level');
  await picker().getByTestId('fill-to-alert').click();
  assert.deepEqual([await orderQty('UI Low Alpha'), await orderQty('UI Low Beta')], ['2', '10']);
  await picker().getByRole('button', { name: 'Cancel' }).click();

  await page.getByLabel('Deliver to').selectOption(shop.id);
  await page.getByRole('button', { name: 'Low Inventory' }).click();
  await picker().getByTestId('low-row').first().waitFor();
  assert.equal(await picker().getByTestId('fill-to-alert').innerText(), 'Fill quantities up to alert level at UI Low Shop');
  assert.deepEqual((await cells(row('UI Low Beta'))).slice(6, 8), ['120', '30'], 'the alert level is the shop\'s');
  await picker().getByTestId('fill-to-alert').click();
  assert.deepEqual([await orderQty('UI Low Alpha'), await orderQty('UI Low Beta')], ['', '10'], 'the shop has plenty of Alpha and is 10 short of Beta');
  await picker().getByRole('button', { name: 'All quantities' }).click();
  await row('UI Low Gamma').waitFor();
  await picker().getByTestId('fill-to-alert').click();
  assert.equal(await orderQty('UI Low Gamma'), '', 'nothing to fill above the alert level');
  await picker().getByRole('button', { name: 'Cancel' }).click();

  await page.getByLabel('Deliver to').selectOption(wh.id);
  await page.getByRole('button', { name: 'Low Inventory' }).click();
  await picker().getByTestId('low-row').first().waitFor();
  assert.equal(await picker().getByTestId('fill-to-alert').innerText(), 'Fill quantities up to alert level at UI Low Warehouse');
  await picker().getByTestId('fill-to-alert').click();
  assert.deepEqual([await orderQty('UI Low Alpha'), await orderQty('UI Low Beta')], ['2', ''], 'the warehouse is 2 short of Alpha');
  await picker().getByRole('button', { name: 'Add to Order' }).click();
  await page.getByText(/Order Total \(1 item, at cost\)/).waitFor();
  noProblems();
});

test('purchase order picker for staff tied to a shop: their count alone, and the fill is for their shop', async () => {
  const pg = await tied({ receiving: { view: true, create: true }, products: { view: true } }, shop);
  await go('/admin/purchase-orders/new', pg);
  await pg.getByRole('button', { name: 'Low Inventory' }).click();
  await picker(pg).getByTestId('low-row').first().waitFor();
  assert.equal(await picker(pg).getByTestId('low-location').count(), 0, 'no column for the other locations');
  assert.deepEqual(await picker(pg).getByTestId('low-row').locator('td:first-child').allInnerTexts(), ['UI Low Beta']);
  const texts = await cells(picker(pg).getByTestId('low-row').first());
  assert.deepEqual(texts.slice(3, 5), ['20', '30'], 'in stock at the shop and the shop\'s alert level');
  assert.equal(await picker(pg).getByTestId('fill-to-alert').innerText(), 'Fill quantities up to alert level');
  await picker(pg).getByTestId('fill-to-alert').click();
  assert.equal(await orderQty('UI Low Beta', pg), '10');
  noProblems(pg);
  await pg.context().close();
});

test('Low stock report on screen: a column per location and the total; one location picked shows its count alone', async () => {
  await go('/admin/reports');
  await page.getByRole('button', { name: /Low Stock Report/ }).click();
  await page.getByLabel('Category Filter').selectOption({ label: 'UI Low Category' });
  await page.getByText('Products at or below their own alert level at any location').waitFor();
  const alpha = page.locator('tbody tr', { hasText: 'UI Low Alpha' });
  await alpha.waitFor();
  const head = (await page.locator('thead th').allInnerTexts()).map((x) => x.trim().toUpperCase());
  const from = head.indexOf(main.name.toUpperCase());
  assert.deepEqual(head.slice(from, from + 4), [main.name.toUpperCase(), 'UI LOW SHOP', 'UI LOW WAREHOUSE', 'TOTAL']);
  assert.deepEqual((await cells(alpha)).slice(from, from + 4), ['0', '50', '3', '53']);
  assert.equal(await page.locator('tbody tr', { hasText: 'UI Low Beta' }).count(), 1);
  assert.equal(await page.locator('tbody tr', { hasText: 'UI Low Gamma' }).count(), 0);
  await shot(page, 'low-03-report');

  await page.getByLabel('Location').selectOption(shop.id);
  await page.getByText(/at UI Low Shop$/).waitFor();
  await page.locator('tbody tr', { hasText: 'UI Low Beta' }).waitFor();
  assert.equal(await page.locator('tbody tr', { hasText: 'UI Low Alpha' }).count(), 0, 'Alpha is not low at the shop');
  assert.ok(!(await page.locator('thead th').allInnerTexts()).some((x) => /UI LOW WAREHOUSE/i.test(x)), 'no column for the other locations');
  noProblems();
});
