// Stock count by location (REQ-15) in a headless browser: the count box opened from a cell of Stock by
// Location (the difference, a count against stock that changed meanwhile), the stock take page (scan or
// pick into a list, one Save, a line whose stock changed), who gets them, and the reason list in Settings.
// Own database and port: billing_autotest_stock_count_ui on 3752.
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { startServer, Api, ADMIN, expectStatus, today } from '../lib/harness.js';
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
// a product with `n` units at `loc`
const product = async (name, n, loc, barcode) => {
  const p = await fx.product(api, { name, quantity: 0, categoryId: cat.id });
  if (barcode) {
    expectStatus(await api.put(`/products/${p.id}`, { name, cost: 5, selling_price: 10, top_customer_price: 10, jobber_price: 10, category_id: cat.id, barcode }), 200);
  }
  if (n) await fx.countAt(api, p.id, loc.id, n, 'Set up for the test');
  return p.id;
};
const sell = async (productId, loc, quantity) => expectStatus(await api.post('/invoices', {
  invoiceDate: today(), customerName: 'UI Count Walk-in', customerId: null, priceLevel: 'selling', locationId: loc.id,
  items: [{ productId, quantity, rate: 10 }], payment: { isNotPaid: true },
}), 201, 'sale');
const counts = async (productId) => (await srv.db.query(
  `SELECT delta, balance_after, adjust_reason, note FROM stock_movements
    WHERE product_id = $1 AND reason = 'adjustment' AND note <> 'Set up for the test' ORDER BY created_at`,
  [productId],
)).rows.map((m) => [m.delta, m.balance_after, m.adjust_reason, m.note]);

before(async () => {
  srv = await startServer({ name: 'billing_autotest_stock_count_ui', port: 3752 });
  api = await new Api(srv.url).login(ADMIN.email, ADMIN.password);
  cat = await fx.category(api);
  main = (await api.get('/locations/options')).data.find((l) => l.isDefault);
  wh = expectStatus(await api.post('/locations', { code: 'UICWH', name: 'UI Count Warehouse', type: 'warehouse', canSell: true }), 201).data;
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
const gridRow = (name, pg = page) => pg.getByTestId('stock-row').filter({ hasText: name });
const takeLine = (name, pg = page) => pg.getByTestId('take-line').filter({ hasText: name });
// the product box of the stock take: type, then Enter as a scanner does
const scan = async (code, pg = page) => {
  await pg.getByLabel('Add a product to the stock take').fill(code);
  await pg.getByLabel('Add a product to the stock take').press('Enter');
};

test('Stock by Location: a click on a count opens the count box there; the difference shows before saving and the grid follows', async () => {
  const id = await product('UI Count Grid Widget', 12, wh);
  await go('/admin/stock?search=UI+Count+Grid');
  const row = gridRow('UI Count Grid Widget');
  await row.getByRole('button', { name: '12' }).click();
  const form = page.getByTestId('count-form');
  assert.equal(await form.getByTestId('count-product').innerText(), 'UI Count Grid Widget');
  assert.equal(await form.getByLabel('Location').inputValue(), wh.id, 'the location of the cell clicked');
  assert.equal(await form.getByTestId('count-difference').innerText(), 'In stock: 12');
  await form.getByLabel('Counted').fill('12');
  assert.equal(await form.getByTestId('count-difference').innerText(), 'Same as in stock: nothing changes');
  assert.equal(await form.getByRole('button', { name: 'Save Count' }).isDisabled(), true);
  await form.getByLabel('Counted').fill('15');
  assert.equal(await form.getByTestId('count-difference').innerText(), '12 → 15 (+3)');
  await form.getByLabel('Reason').selectOption({ label: 'Other' });
  await form.getByRole('button', { name: 'Save Count' }).click();
  await form.getByText('Add a note: say what happened').waitFor();
  assert.equal(await at(id, wh.id), 12, '"Other" without a note saves nothing');
  await form.getByLabel('Note').fill('Three found behind the shelf');
  await shot(page, 'count-01-box');
  await form.getByRole('button', { name: 'Save Count' }).click();
  await toast(page, /UI Count Grid Widget at UI Count Warehouse: 12 → 15/);
  await row.getByRole('button', { name: '15' }).waitFor();
  assert.equal(await row.getByTestId('stock-total').innerText(), '15');
  assert.deepEqual(await counts(id), [[3, 15, 'Other', 'Three found behind the shelf']]);
  noProblems();
});

test('a sale while the count box is open: nothing is saved, the box shows the stock now and the new difference, then it saves', async () => {
  const id = await product('UI Count Raced Widget', 10, wh);
  await go('/admin/stock?search=UI+Count+Raced');
  await gridRow('UI Count Raced Widget').getByRole('button', { name: '10' }).click();
  const form = page.getByTestId('count-form');
  await form.getByLabel('Counted').fill('9');
  await form.getByLabel('Reason').selectOption({ label: 'Damaged' });
  await form.getByLabel('Note').fill('One cracked');
  await sell(id, wh, 2);
  await form.getByRole('button', { name: 'Save Count' }).click();
  const changed = form.getByTestId('count-changed');
  await changed.waitFor();
  assert.equal(await changed.innerText(), 'The stock of UI Count Raced Widget at UI Count Warehouse changed to 8 meanwhile. Nothing was saved: check the count and save again.');
  assert.equal(await at(id, wh.id), 8, 'the sale stands and the count was not saved');
  assert.equal(await form.getByTestId('count-difference').innerText(), '8 → 9 (+1)');
  await form.getByLabel('Counted').fill('7');
  assert.equal(await form.getByTestId('count-difference').innerText(), '8 → 7 (−1)');
  await form.getByRole('button', { name: 'Save Count' }).click();
  await toast(page, /UI Count Raced Widget at UI Count Warehouse: 8 → 7/);
  assert.deepEqual(await counts(id), [[-1, 7, 'Damaged', 'One cracked']]);
  noProblems();
});

test('a stock take: products scanned and picked into one list, each difference shown, and one Save writes every line', async () => {
  const scanned = await product('UI Take Scanned', 10, wh, '036000291452');
  const picked = await product('UI Take Picked', 4, wh);
  const right = await product('UI Take Right', 7, wh);
  await go('/admin/stock');
  await page.getByRole('link', { name: 'Stock take' }).click();
  await page.waitForURL(/\/admin\/stock\/count$/);
  // the grid's own Location filter is still on screen until the stock take page has rendered
  await page.getByRole('heading', { name: 'Stock Take' }).waitFor();
  await page.getByLabel('Location').selectOption(wh.id);
  assert.equal(await page.getByRole('button', { name: 'Save Stock Take' }).isDisabled(), true, 'nothing to save yet');

  await scan('036000291452');
  await takeLine('UI Take Scanned').waitFor();
  assert.equal(await takeLine('UI Take Scanned').getByTestId('take-seen').innerText(), '10');
  await page.waitForFunction(() => document.activeElement?.getAttribute('aria-label') === 'Counted UI Take Scanned');
  await page.keyboard.type('8');
  await page.keyboard.press('Enter');
  await page.waitForFunction(() => document.activeElement?.getAttribute('aria-label') === 'Add a product to the stock take');
  assert.equal(await page.getByTestId('take-line').count(), 1, 'Enter in a count goes back to the scan box and saves nothing');
  assert.equal(await at(scanned, wh.id), 10);

  await page.getByLabel('Add a product to the stock take').fill('UI Take Pick');
  await page.getByTestId('take-results').getByRole('button', { name: /UI Take Picked/ }).click();
  await page.getByLabel('Counted UI Take Picked').fill('6');
  await scan('UI Take Right');
  await page.getByLabel('Counted UI Take Right').fill('7');
  await scan('036000291452');
  assert.equal(await page.getByTestId('take-line').count(), 3, 'a product scanned again stays one line');
  assert.equal(await page.getByLabel('Location').isDisabled(), true, 'the location is fixed while the list has lines');

  assert.equal(await takeLine('UI Take Scanned').getByTestId('take-difference').innerText(), '10 → 8 (−2)');
  assert.equal(await takeLine('UI Take Picked').getByTestId('take-difference').innerText(), '4 → 6 (+2)');
  assert.equal(await takeLine('UI Take Right').getByTestId('take-difference').innerText(), 'No change');
  assert.equal(await page.getByTestId('take-summary').innerText(), '3 products at UI Count Warehouse · 2 differ from the stock');

  await page.getByRole('button', { name: 'Save Stock Take' }).click();
  await page.getByText('Choose a reason', { exact: true }).last().waitFor();
  await page.getByText('Add a note: say what happened').waitFor();
  assert.deepEqual([await at(scanned, wh.id), await at(picked, wh.id)], [10, 4], 'nothing saved without a reason and a note');

  await page.getByLabel('Reason for every line').selectOption({ label: 'Count correction' });
  await page.getByLabel('Note for every line').fill('December stock take');
  await page.getByLabel('Reason for UI Take Scanned').selectOption({ label: 'Theft' });
  await page.getByLabel('Note for UI Take Scanned').fill('Two missing from the display');
  await shot(page, 'count-02-stock-take');
  await page.getByRole('button', { name: 'Save Stock Take' }).click();
  await toast(page, /Stock take saved: 2 of 3 counts changed the stock/);
  await page.getByTestId('take-saved').waitFor();
  assert.equal(await page.getByTestId('take-line').count(), 0, 'the list is cleared');
  assert.deepEqual([await at(scanned, wh.id), await at(picked, wh.id), await at(right, wh.id)], [8, 6, 7]);
  assert.deepEqual(await counts(scanned), [[-2, 8, 'Theft', 'Two missing from the display']]);
  assert.deepEqual(await counts(picked), [[2, 6, 'Count correction', 'December stock take']]);
  assert.deepEqual(await counts(right), [], 'a count that matches writes nothing');
  noProblems();
});

test('a stock take with a line whose stock changed: nothing is saved, the line is marked with the stock now, and it saves once checked', async () => {
  const sold = await product('UI Take Sold Meanwhile', 10, wh);
  const other = await product('UI Take Untouched', 5, wh);
  await go('/admin/stock/count');
  await page.getByLabel('Location').selectOption(wh.id);
  await scan('UI Take Sold Meanwhile');
  await page.getByLabel('Counted UI Take Sold Meanwhile').fill('10');
  await scan('UI Take Untouched');
  await page.getByLabel('Counted UI Take Untouched').fill('4');
  await page.getByLabel('Reason for every line').selectOption({ label: 'Damaged' });
  await page.getByLabel('Note for every line').fill('Checked on Monday');
  await sell(sold, wh, 3);
  await page.getByRole('button', { name: 'Save Stock Take' }).click();
  await toast(page, /The stock of 1 product changed while you were counting\. Nothing was saved/);
  const line = takeLine('UI Take Sold Meanwhile');
  await line.getByTestId('take-changed').waitFor();
  assert.equal(await line.getByTestId('take-seen').innerText(), '7');
  assert.equal(await line.getByTestId('take-difference').innerText(), '7 → 10 (+3)');
  assert.equal(await takeLine('UI Take Untouched').getByTestId('take-changed').count(), 0);
  assert.deepEqual([await at(sold, wh.id), await at(other, wh.id)], [7, 5], 'the other line was not saved either');

  await page.getByLabel('Counted UI Take Sold Meanwhile').fill('7');
  await line.getByTestId('take-changed').waitFor({ state: 'detached' });
  await page.getByRole('button', { name: 'Save Stock Take' }).click();
  await toast(page, /Stock take saved: 1 of 2 counts changed the stock/);
  assert.deepEqual([await at(sold, wh.id), await at(other, wh.id)], [7, 4]);
  noProblems();
});

test('without Stock adjustments the counts are plain numbers and there is no stock take; a tied counter counts their own location', async () => {
  const id = await product('UI Count Rights Widget', 6, wh);
  const viewer = await fx.staff(api, srv.url, { stock_locations: { view: true } });
  const plain = await newPage(browser);
  await loginUI(plain, srv.url, viewer.username, viewer.password);
  await go('/admin/stock?search=UI+Count+Rights', plain);
  await gridRow('UI Count Rights Widget', plain).waitFor();
  assert.equal(await gridRow('UI Count Rights Widget', plain).getByRole('button', { name: '6' }).count(), 0);
  assert.equal(await plain.getByRole('link', { name: 'Stock take' }).count(), 0);
  await go('/admin/stock/count', plain);
  await plain.waitForURL(/\/admin\/unauthorized$/);
  noProblems(plain);
  await plain.context().close();

  const counter = await fx.staff(api, srv.url, { stock_locations: { view: true }, stock_adjustments: { create: true } });
  await srv.db.query(`UPDATE users SET location_id = $1 WHERE username = $2`, [wh.id, counter.username]);
  const tied = await newPage(browser, { viewport: { width: 390, height: 844 } });
  await loginUI(tied, srv.url, counter.username, counter.password);
  await go('/admin/stock/count', tied);
  await tied.getByTestId('take-own-location').getByText('UI Count Warehouse').waitFor();
  assert.equal(await tied.locator('select#take-location').count(), 0, 'no location to pick');
  await scan('UI Count Rights Widget', tied);
  await tied.getByLabel('Counted UI Count Rights Widget').fill('5');
  await tied.getByLabel('Reason for every line').selectOption({ label: 'Expired' });
  await tied.getByLabel('Note for every line').fill('Past its date');
  await shot(tied, 'count-03-phone');
  assert.ok(await tied.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth + 1), 'no sideways scroll on a phone');
  await tied.getByRole('button', { name: 'Save Stock Take' }).click();
  await toast(tied, /UI Count Rights Widget at UI Count Warehouse: 6 → 5/);
  assert.equal(await at(id, wh.id), 5);
  noProblems(tied);
  await tied.context().close();
});

test('Settings: the admin renames, adds and removes count reasons, and the count box offers the new list', async () => {
  const id = await product('UI Count Reasons Widget', 3, main);
  await go('/admin/settings/company-settings');
  const card = page.getByTestId('stock-reasons');
  await card.getByTestId('stock-reason').first().waitFor();
  const names = () => card.locator('[data-testid="stock-reason"] input').evaluateAll((els) => els.map((el) => el.value));
  assert.deepEqual(await names(), ['Count correction', 'Damaged', 'Expired', 'Theft', 'Other']);
  try {
    await card.getByLabel('Reason 2').fill('Broken or damaged');
    await card.getByRole('button', { name: 'Remove Expired' }).click();
    await card.getByRole('button', { name: 'Add a reason' }).click();
    await card.getByLabel('Reason 5').fill('Theft');
    await card.getByRole('button', { name: 'Save Reasons' }).click();
    await card.getByText('This reason is on the list twice').waitFor();
    await card.getByLabel('Reason 5').fill('Sample given away');
    await shot(page, 'count-04-reasons');
    await card.getByRole('button', { name: 'Save Reasons' }).click();
    await toast(page, /Stock count reasons saved/);
    await page.reload();
    await card.getByTestId('stock-reason').first().waitFor();
    assert.deepEqual(await names(), ['Count correction', 'Broken or damaged', 'Theft', 'Other', 'Sample given away']);

    await go(`/admin/products/stock/${id}`);
    await page.getByRole('button', { name: 'Adjust' }).click();
    const form = page.getByTestId('count-form');
    await form.getByLabel('Reason').locator('option', { hasText: 'Sample given away' }).waitFor({ state: 'attached' });
    assert.deepEqual(
      await form.getByLabel('Reason').locator('option').allInnerTexts(),
      ['Choose a reason', 'Count correction', 'Broken or damaged', 'Theft', 'Other', 'Sample given away'],
    );
    await form.getByLabel('Counted').fill('2');
    await form.getByLabel('Reason').selectOption({ label: 'Sample given away' });
    await form.getByLabel('Note').fill('To the rep');
    await form.getByRole('button', { name: 'Save Count' }).click();
    await toast(page, /UI Count Reasons Widget at .*: 3 → 2/);
    await page.getByTestId('movement-row').filter({ hasText: 'Adjustment: Sample given away · To the rep' }).waitFor();
    noProblems();
  } finally {
    expectStatus(await api.put('/settings/adjust-reasons', { reasons: [
      { key: 'count_correction', name: 'Count correction' }, { key: 'damaged', name: 'Damaged' }, { name: 'Expired' },
      { key: 'theft', name: 'Theft' }, { key: 'other', name: 'Other' },
    ] }), 200, 'the starting list again');
  }
});

test('a settings viewer reads the reasons but gets no Save, Add or Remove', async () => {
  const viewer = await fx.staff(api, srv.url, { settings: { view: true } });
  const pg = await newPage(browser);
  await loginUI(pg, srv.url, viewer.username, viewer.password);
  await go('/admin/settings/company-settings', pg);
  const card = pg.getByTestId('stock-reasons');
  await card.getByTestId('stock-reason').first().waitFor();
  assert.equal(await card.getByLabel('Reason 1').isDisabled(), true);
  assert.equal(await card.getByRole('button').count(), 0);
  noProblems(pg);
  await pg.context().close();
});
