// The Inventory page in a headless browser (REQ-18.01 to 18.06): the menu link, a card for every location
// and one for all, a card's goods with the filters, search and a scanned barcode, the three row actions
// (qty with a reason and a note, price, transfer), a location's own prices on the page and on New
// Invoice, what staff tied to a location see, and the new names for the two kinds of location.
// Own database and port: billing_autotest_inventory_ui on 3813.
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
let shop;
let cat;
let widget;
let gadget;

const at = async (productId, locationId) =>
  (await srv.db.query(`SELECT quantity FROM product_stock WHERE product_id = $1 AND location_id = $2`, [productId, locationId])).rows[0]?.quantity ?? 0;
const location = async (code, name, type) => expectStatus(await api.post('/locations', { code, name, type, canSell: type === 'shop' }), 201, 'location').data;
const product = async (name, price, cost, stock) => {
  const p = await fx.product(api, { name, price, cost, quantity: 0, categoryId: cat.id });
  for (const [loc, n] of stock) await fx.countAt(api, p.id, loc.id, n);
  return p;
};
const settings = async (patch) => expectStatus(await api.put('/settings/inventory', patch), 200, 'settings');

before(async () => {
  srv = await startServer({ name: 'billing_autotest_inventory_ui', port: 3813 });
  api = await new Api(srv.url).login(ADMIN.email, ADMIN.password);
  cat = await fx.category(api);
  main = (await api.get('/locations/options')).data.find((l) => l.isDefault);
  wh = await location('IWH', 'Inv Warehouse', 'warehouse');
  shop = await location('ISH', 'Inv Shop', 'shop');
  widget = await product('Inv Widget', 10, 4, [[wh, 30], [shop, 5]]);
  gadget = await product('Inv Gadget', 25, 12, [[shop, 2]]);
  expectStatus(await api.put(`/products/${gadget.id}/stock/${shop.id}`, { lowStockAlert: 3 }), 200, 'alert level');
  expectStatus(await api.put(`/products/${widget.id}/stock/${shop.id}`, { lowStockAlert: 1 }), 200, 'alert level');
  await srv.db.query(`UPDATE products SET barcode = '880011223344' WHERE id = $1`, [gadget.id]);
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
const card = (name, pg = page) => pg.getByTestId('inv-card').filter({ has: pg.getByText(name, { exact: true }) });
const row = (name, pg = page) => pg.getByTestId('inv-row').filter({ hasText: name });
const digits = (s) => s.replace(/[^0-9.]/g, '');

test('the left menu opens Inventory: one card for all locations and one for each, with goods, units and values', async () => {
  await go('/admin');
  await page.getByRole('link', { name: 'Inventory', exact: true }).click();
  await page.waitForURL(/\/admin\/inventory$/);
  await page.getByTestId('inv-cards').waitFor();
  assert.equal(await page.getByTestId('inv-card').count(), 4, 'all + the default + the warehouse + the shop');
  assert.match(await page.getByTestId('inv-card').first().innerText(), /All locations/);
  const whCard = card('Inv Warehouse');
  assert.match(await whCard.innerText(), /Warehouse/);
  assert.match(await whCard.getByTestId('inv-card-goods').innerText(), /1 product[\s\S]*30 units/);
  assert.equal(digits(await whCard.getByTestId('inv-card-retail').innerText()), '300.00');
  assert.equal(digits(await whCard.getByTestId('inv-card-cost').innerText()), '120.00');
  const shopCard = card('Inv Shop');
  assert.match(await shopCard.innerText(), /Selling \(store\)/);
  assert.match(await shopCard.getByTestId('inv-card-goods').innerText(), /2 products[\s\S]*7 units/);
  assert.equal(digits(await shopCard.getByTestId('inv-card-retail').innerText()), '100.00');
  await page.getByTestId('inv-pick').waitFor();
  await shot(page, 'inv-01-cards');
  noProblems();
});

test('a card lists its goods; low stock, search and a scanned barcode narrow the list', async () => {
  await go('/admin/inventory');
  await card('Inv Shop').click();
  await page.waitForURL(new RegExp(`location=${shop.id}`));
  await page.getByRole('heading', { name: 'Goods at Inv Shop' }).waitFor();
  await row('Inv Widget').waitFor();
  assert.equal(await page.getByTestId('inv-row').count(), 2);
  assert.equal((await row('Inv Widget').getByTestId('inv-qty').innerText()).trim(), '5');
  assert.equal(digits(await row('Inv Gadget').getByTestId('inv-retail').innerText()), '50.00');

  await page.getByLabel('Stock', { exact: true }).selectOption('low');
  await page.waitForFunction(() => document.querySelectorAll('[data-testid="inv-row"]').length === 1);
  assert.match(await page.getByTestId('inv-row').innerText(), /Inv Gadget/);
  await page.getByLabel('Stock', { exact: true }).selectOption('');

  await page.getByPlaceholder('Search name or SKU / barcode...').fill('Inv Wid');
  await page.waitForFunction(() => {
    const rows = [...document.querySelectorAll('[data-testid="inv-row"]')];
    return rows.length === 1 && rows[0].innerText.includes('Inv Widget');
  });
  await page.getByPlaceholder('Search name or SKU / barcode...').fill('');

  await page.getByRole('button', { name: /scan/i }).first().click();
  const box = page.getByLabel('Scan or type a barcode');
  await box.fill('880011223344');
  await box.press('Enter');
  await page.getByTestId('inv-scanned').waitFor();
  await page.waitForFunction(() => {
    const rows = [...document.querySelectorAll('[data-testid="inv-row"]')];
    return rows.length === 1 && rows[0].innerText.includes('Inv Gadget');
  });
  await shot(page, 'inv-02-goods-scanned');
  await page.getByRole('button', { name: 'Show all' }).click();
  await page.waitForFunction(() => document.querySelectorAll('[data-testid="inv-row"]').length === 2);
  noProblems();
});

test('change qty: the count box of Stock by Location; it needs a reason and a note; saved, the row, the card and the history follow', async () => {
  await go(`/admin/inventory?location=${shop.id}`);
  await row('Inv Widget').getByRole('button', { name: 'Change qty of Inv Widget' }).click();
  const form = page.getByTestId('count-form');
  assert.equal(await form.getByTestId('count-product').innerText(), 'Inv Widget');
  assert.equal(await form.locator('#count-location').inputValue(), shop.id, 'the card\'s location');
  await form.locator('#count-count').fill('3');
  assert.match(await form.getByTestId('count-difference').innerText(), /5 → 3 \(−2\)/);
  // the reasons are the list Settings holds
  assert.deepEqual(await form.locator('#count-reason option').allInnerTexts(), ['Choose a reason', 'Count correction', 'Damaged', 'Expired', 'Theft', 'Other']);
  await form.locator('#count-reason').selectOption('damaged');
  await form.getByRole('button', { name: 'Save Count' }).click();
  await form.getByText('Add a note: say what happened').waitFor();
  assert.equal(await at(widget.id, shop.id), 5, 'nothing changes without a note');
  await form.locator('#count-note').fill('two crushed in the back room');
  await shot(page, 'inv-03-qty');
  await form.getByRole('button', { name: 'Save Count' }).click();
  await form.waitFor({ state: 'detached' });
  await page.waitForFunction(() => [...document.querySelectorAll('[data-testid="inv-row"]')].some((r) => r.innerText.includes('Inv Widget') && r.querySelector('[data-testid="inv-qty"]').innerText.trim() === '3'));
  assert.equal(await at(widget.id, shop.id), 3);
  assert.match(await card('Inv Shop').getByTestId('inv-card-goods').innerText(), /5 units/);
  const move = (await srv.db.query(`SELECT delta, adjust_reason, note FROM stock_movements WHERE product_id = $1 AND location_id = $2 ORDER BY created_at DESC LIMIT 1`, [widget.id, shop.id])).rows[0];
  assert.deepEqual([move.delta, move.adjust_reason, move.note], [-2, 'Damaged', 'two crushed in the back room']);
  noProblems();
});

test('change qty: a sale meanwhile is caught; the box shows the new qty and nothing is saved until counted again', async () => {
  await go(`/admin/inventory?location=${shop.id}`);
  await row('Inv Gadget').getByRole('button', { name: 'Change qty of Inv Gadget' }).click();
  const form = page.getByTestId('count-form');
  await form.locator('#count-count').fill('4');
  await form.locator('#count-reason').selectOption('count_correction');
  await form.locator('#count-note').fill('found two more');
  await fx.countAt(api, gadget.id, shop.id, 1);
  await form.getByRole('button', { name: 'Save Count' }).click();
  assert.match(await form.getByTestId('count-changed').innerText(), /changed to 1 meanwhile\. Nothing was saved/);
  assert.equal(await at(gadget.id, shop.id), 1);
  assert.match(await form.getByTestId('count-difference').innerText(), /1 → 4 \(\+3\)/);
  await fx.countAt(api, gadget.id, shop.id, 2);
  await form.getByRole('button', { name: 'Cancel' }).click();
  noProblems();
});

test('change price: with prices per location off it is the product\'s price everywhere', async () => {
  await go(`/admin/inventory?location=${shop.id}`);
  await row('Inv Widget').getByRole('button', { name: 'Change price of Inv Widget' }).click();
  const form = page.getByTestId('price-form');
  assert.match(await form.getByTestId('price-scope').innerText(), /at every location/);
  // it costs 4.00: a price under that is warned in yellow, as on the product form, and may still be saved
  await form.locator('#price-selling_price').fill('3.5');
  assert.match(await form.getByTestId('below-minimum-selling_price').innerText(), /Below the minimum price \$4\.00\. Selling at it needs approval/);
  assert.equal(await form.locator('[data-testid^="below-minimum-"]').count(), 1, 'the other levels are above it');
  await form.locator('#price-selling_price').fill('11');
  assert.equal(await form.locator('[data-testid^="below-minimum-"]').count(), 0);
  await form.getByRole('button', { name: 'Save Changes' }).click();
  await form.waitFor({ state: 'detached' });
  await page.waitForFunction(() => [...document.querySelectorAll('[data-testid="inv-row"]')].some((r) => r.innerText.includes('Inv Widget') && r.querySelector('[data-testid="inv-price"]').innerText.includes('11.00')));
  assert.equal(Number((await srv.db.query(`SELECT selling_price FROM products WHERE id = $1`, [widget.id])).rows[0].selling_price), 11);
  noProblems();
});

test('prices per location on: the shop gets its own price, the product keeps its own, and New Invoice follows the location sold from', async () => {
  await settings({ pricesPerLocation: true });
  try {
    await go(`/admin/inventory?location=${shop.id}`);
    await row('Inv Widget').getByRole('button', { name: 'Change price of Inv Widget' }).click();
    const form = page.getByTestId('price-form');
    assert.match(await form.getByTestId('price-scope').innerText(), /Only at Inv Shop/);
    await form.locator('#price-selling_price').fill('3');
    await form.getByTestId('below-minimum-selling_price').waitFor();
    await form.locator('#price-selling_price').fill('14.5');
    assert.equal(await form.locator('[data-testid^="below-minimum-"]').count(), 0);
    await shot(page, 'inv-04-location-price');
    await form.getByRole('button', { name: 'Save Changes' }).click();
    await form.waitFor({ state: 'detached' });
    await page.waitForFunction(() => [...document.querySelectorAll('[data-testid="inv-row"]')].some((r) => r.innerText.includes('Inv Widget') && r.querySelector('[data-testid="inv-price"]').innerText.includes('14.50')));
    assert.match(await row('Inv Widget').getByTestId('inv-price').innerText(), /this location's/);
    assert.equal(Number((await srv.db.query(`SELECT selling_price FROM products WHERE id = $1`, [widget.id])).rows[0].selling_price), 11, "the product's price stays");

    // the warehouse does not sell: it still shows, and changes, the product's price
    await card('Inv Warehouse').click();
    await page.getByRole('heading', { name: 'Goods at Inv Warehouse' }).waitFor();
    await row('Inv Widget').waitFor();
    assert.match(await row('Inv Widget').getByTestId('inv-price').innerText(), /11\.00/);
    await row('Inv Widget').getByRole('button', { name: 'Change price of Inv Widget' }).click();
    assert.match(await page.getByTestId('price-scope').innerText(), /does not sell/);
    await page.getByTestId('price-form').getByRole('button', { name: 'Cancel' }).click();

    await go('/admin/invoices/create-invoice');
    await page.locator('#inv-location').selectOption(shop.id);
    await page.getByPlaceholder('Search name or scan barcode...').first().fill('Inv Widget');
    await page.getByRole('button', { name: /Inv Widget/ }).first().click();
    const rate = page.locator('tbody tr').first().locator('input[type="number"]').nth(1);
    await page.waitForFunction((el) => Number(el.value) === 14.5, await rate.elementHandle());
    await page.locator('#inv-location').selectOption(main.id);
    await page.waitForFunction((el) => Number(el.value) === 11, await rate.elementHandle());
    await shot(page, 'inv-05-invoice-location-price');
    noProblems();
  } finally {
    await settings({ pricesPerLocation: false });
  }
});

test('the transfer icon moves a product to another location from the row', async () => {
  await go(`/admin/inventory?location=${wh.id}`);
  await row('Inv Widget').getByRole('button', { name: 'Transfer Inv Widget' }).click();
  const form = page.getByTestId('send-form');
  assert.match(await form.getByTestId('send-from').innerText(), /Inv Warehouse[\s\S]*30/);
  await form.locator('#send-to').selectOption(shop.id);
  await form.locator('#send-qty').fill('4');
  await shot(page, 'inv-06-transfer');
  await form.getByRole('button', { name: 'Move Stock' }).click();
  await toast(page, /4 units moved from Inv Warehouse to Inv Shop/);
  await page.waitForFunction(() => [...document.querySelectorAll('[data-testid="inv-row"]')].some((r) => r.innerText.includes('Inv Widget') && r.querySelector('[data-testid="inv-qty"]').innerText.trim() === '26'));
  assert.equal(await at(widget.id, wh.id), 26);
  assert.equal(await at(widget.id, shop.id), 7);
  noProblems();
});

test('staff tied to a location see their own card only, no cost value without "See cost prices", and no price icon without Products edit', async () => {
  const s = await fx.staff(api, srv.url, { inventory: { view: true }, products: { view: true }, transfers: { view: true, create: true }, product_cost: {} });
  await srv.db.query(`UPDATE users SET location_id = $1 WHERE username = $2`, [shop.id, s.username]);
  const pg = await newPage(browser);
  try {
    await loginUI(pg, srv.url, s.username, s.password);
    await go('/admin/inventory', pg);
    await pg.getByTestId('inv-cards').waitFor();
    assert.equal(await pg.getByTestId('inv-card').count(), 1);
    assert.match(await pg.getByTestId('inv-card').innerText(), /Inv Shop/);
    assert.equal(await pg.getByTestId('inv-card-retail').count(), 1);
    assert.equal(await pg.getByTestId('inv-card-cost').count(), 0);
    await row('Inv Widget', pg).waitFor();
    assert.equal(await pg.getByTestId('inv-cost-value').count(), 0);
    assert.equal(await pg.getByRole('button', { name: /^Change price of/ }).count(), 0);
    assert.equal(await pg.getByRole('button', { name: /^Change qty of/ }).count(), 0);
    assert.equal(await pg.getByRole('button', { name: 'Transfer Inv Widget' }).count(), 1);
    await shot(pg, 'inv-07-tied-staff');
    noProblems(pg);
  } finally {
    await pg.close();
  }
});

test('a Location Manager sees products and units only: no values, no price or cost columns, no sort by value, no price icon', async () => {
  const mgr = await fx.locationManager(api, srv.url, shop, { product_cost: { view: true }, products: { view: true, edit: true } });
  const pg = await newPage(browser);
  try {
    await loginUI(pg, srv.url, mgr.username, 'Manager-Test-12345');
    await go('/admin/inventory', pg);
    await pg.getByTestId('inv-cards').waitFor();
    assert.equal(await pg.getByTestId('inv-card').count(), 1);
    assert.match(await pg.getByTestId('inv-card-goods').innerText(), /2 products/);
    await row('Inv Widget', pg).waitFor();
    assert.match(await row('Inv Widget', pg).getByTestId('inv-qty').innerText(), /\d/);
    for (const id of ['inv-card-retail', 'inv-card-cost', 'inv-price', 'inv-retail', 'inv-cost-value']) assert.equal(await pg.getByTestId(id).count(), 0, `${id} is not shown`);
    assert.deepEqual(await pg.getByLabel('Sort', { exact: true }).locator('option').allInnerTexts(), ['By name', 'Highest qty']);
    assert.equal(await pg.getByRole('button', { name: /^Change price of/ }).count(), 0);
    assert.doesNotMatch(await pg.getByTestId('inv-goods').innerText(), /Price|Value|Cost/);
    await shot(pg, 'inv-08-location-manager');
    noProblems(pg);
  } finally {
    await pg.close();
    await mgr.restore();
  }
});

test('staff without the Inventory permission get no menu link and no page', async () => {
  const s = await fx.staff(api, srv.url, { products: { view: true } });
  const pg = await newPage(browser);
  try {
    await loginUI(pg, srv.url, s.username, s.password);
    await pg.getByRole('link', { name: 'Products', exact: true }).first().waitFor();
    assert.equal(await pg.getByRole('link', { name: 'Inventory', exact: true }).count(), 0);
    await go('/admin/inventory', pg);
    await pg.waitForURL(/\/admin\/unauthorized/);
  } finally {
    await pg.close();
  }
});

test('Warehouses & Shops names the two kinds "Selling (store)" and "Warehouse"', async () => {
  await go('/admin/locations');
  await page.locator('tbody tr', { hasText: 'Inv Shop' }).getByText('Selling (store)').waitFor();
  await page.locator('tbody tr', { hasText: 'Inv Warehouse' }).getByText('Warehouse', { exact: true }).waitFor();
  await page.getByRole('button', { name: 'Add Location' }).click();
  const options = await page.getByTestId('location-form').getByLabel('Type').locator('option').allInnerTexts();
  assert.deepEqual(options.filter(Boolean).sort(), ['Selling (store)', 'Warehouse']);
  noProblems();
});

test('Settings → Inventory: both switches start off and save', async () => {
  await go('/admin/settings/company-settings');
  const prices = page.locator('#prices-per-location');
  const steps = page.locator('#two-step-transfers');
  await prices.waitFor({ state: 'attached' });
  assert.deepEqual([await prices.isChecked(), await steps.isChecked()], [false, false]);
  await page.locator('label[for="prices-per-location"], label:has(#prices-per-location)').first().click();
  await toast(page, /Prices per location turned ON/);
  assert.equal((await api.get('/settings/inventory')).data.pricesPerLocation, true);
  await page.locator('label:has(#prices-per-location)').first().click();
  await toast(page, /Prices per location turned OFF/);
  assert.equal((await api.get('/settings/inventory')).data.pricesPerLocation, false);
  noProblems();
});
