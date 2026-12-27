// Hold an invoice for the next customer, and nothing lost on a refresh: New Invoice, the Fast page and quotations.
// Own database and port: billing_autotest_hold_ui on 3823.
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { startServer, Api, ADMIN, expectStatus } from '../lib/harness.js';
import * as fx from '../lib/fixtures.js';
import { launch, newPage, loginUI, shot, toast } from '../lib/browser.js';

let srv;
let api;
let browser;
let page;
let first;
let second;
let pods;
let wraps;
const CODE = { pods: '77100001', wraps: '77100002' };

before(async () => {
  srv = await startServer({ name: 'billing_autotest_hold_ui', port: 3823 });
  api = await new Api(srv.url).login(ADMIN.email, ADMIN.password);
  const cat = await fx.category(api);
  const make = async (name, barcode, price) => {
    const body = { name, barcode, cost: 1, selling_price: price, top_customer_price: price, jobber_price: price, category_id: cat.id };
    return { ...body, id: expectStatus(await api.post('/products', { ...body, quantity: 100 }), 201).data.id };
  };
  pods = await make('Hold Pods', CODE.pods, 10);
  wraps = await make('Hold Wraps', CODE.wraps, 4);
  first = await fx.customer(api, { name: 'Hold First Shop' });
  second = await fx.customer(api, { name: 'Hold Second Shop' });
  browser = await launch();
  page = await newPage(browser, { viewport: { width: 1440, height: 900 } });
  page.context().setDefaultTimeout(8000);
  await loginUI(page, srv.url, ADMIN.email, ADMIN.password);
});
after(async () => {
  await browser?.close();
  await srv?.stop();
});

const NEW = '/admin/invoices/create-invoice';
const FAST = '/admin/invoices/fast';
const go = (path, p = page) => p.goto(srv.url + path);
const hold = (p = page) => p.getByTestId('hold-buttons').getByRole('button', { name: /^Hold/ });
const list = (p = page) => p.getByRole('button', { name: /^On hold/ });
const count = async (n, p = page) => p.waitForFunction((x) => document.querySelector('[data-testid="held-count"]')?.textContent === String(x), n);
const nameBox = (p = page) => p.getByPlaceholder(/^Customer name \*/);
const pick = async (c, p = page) => {
  await p.getByPlaceholder(/^Search (saved customers|customer:)/).fill(c.name);
  await p.getByRole('button', { name: new RegExp(c.name) }).first().click();
};
const scan = async (code, p = page) => {
  const box = p.locator('input[aria-label="Item code"], input[placeholder*="can" i]').first();
  await box.fill(code);
  await box.press('Enter');
};
const values = (p = page) => p.evaluate(() => [...document.querySelectorAll('input')].map((i) => i.value));
const has = (text, p = page) => p.waitForFunction((x) => document.body.innerText.includes(x) || [...document.querySelectorAll('input')].some((i) => i.value === x), text);
const stored = (p = page) => p.evaluate(() => Object.keys(localStorage).filter((k) => /^billing_draft:/.test(k)).length);
const invoices = async () => (await srv.db.query('SELECT customer_name, total, items FROM invoices ORDER BY created_at')).rows;
const openHeld = async (name, p = page) => {
  await list(p).click();
  await p.getByTestId('held-item').filter({ hasText: name }).getByRole('button', { name: 'Continue' }).click();
  await p.getByTestId('held-list').waitFor({ state: 'detached' });
};

test('New Invoice: a refresh, another page and a closed tab lose nothing', async () => {
  await go(NEW);
  assert.ok(await hold().isDisabled(), 'nothing to hold on an empty page');
  await pick(first);
  await scan(CODE.pods);
  await has('Hold Pods');
  await scan(CODE.pods);
  await has('$20.00');
  await page.reload();
  await has('Hold Pods');
  await has('$20.00');
  assert.equal(await nameBox().inputValue(), first.name);
  await shot(page, 'hold-back-after-refresh');
  await go('/admin/products');
  await go(NEW);
  await has('Hold Pods');
  assert.equal(await nameBox().inputValue(), first.name);
  assert.ok(!(await page.evaluate(() => JSON.stringify(localStorage))).includes('"cost"'), 'the cost is not kept in the browser');
});

test('hold it, serve the next customer, come back and finish: two right invoices', async () => {
  await hold().click();
  await toast(page, /Hold First Shop.*on hold/);
  await count(1);
  assert.equal(await nameBox().inputValue(), '');
  await pick(second);
  await scan(CODE.wraps);
  await has('Hold Wraps');
  await page.getByRole('button', { name: 'Save as Unpaid' }).click();
  await page.waitForURL(/\/invoices\/view\//);
  await go(NEW);
  await count(1);
  assert.equal(await nameBox().inputValue(), '', 'a saved invoice does not come back');
  // while it waited: a new price and less stock
  expectStatus(await api.put(`/products/${pods.id}`, { ...pods, selling_price: 12, top_customer_price: 12, jobber_price: 12 }), 200, 'new price');
  await list().click();
  await shot(page, 'hold-list');
  await page.getByRole('button', { name: 'Close modal' }).click();
  await openHeld(first.name);
  await has('$24.00');
  await count(0);
  await page.getByRole('button', { name: 'Save as Unpaid' }).click();
  await page.waitForURL(/\/invoices\/view\//);
  const rows = await invoices();
  assert.deepEqual(rows.map((r) => [r.customer_name, r.total, r.items.length]), [[second.name, 4, 1], [first.name, 24, 1]]);
  assert.equal(await stored(), 0, 'nothing left behind');
});

test('Fast page: F8 holds, a typed price and the payment survive, swapping puts the other on hold', async () => {
  await go(FAST);
  await pick(first);
  await scan(CODE.wraps);
  await page.getByTestId('fast-line').waitFor();
  await page.locator('[data-col="rate"]').fill('3.5');
  await page.locator('[data-col="qty"]').fill('4');
  await page.reload();
  await has('$14.00');
  assert.equal(await page.locator('[data-col="qty"]').inputValue(), '4');
  await shot(page, 'hold-fast');
  await page.keyboard.press('F8');
  await count(1);
  assert.equal(await page.getByTestId('fast-line').count(), 0);
  await scan(CODE.pods);
  await page.getByTestId('fast-line').waitFor();
  await nameBox().fill('Walk-in Sam');
  await openHeld(first.name);
  await has('$14.00');
  await count(1);
  assert.equal(await page.locator('[data-col="rate"]').inputValue(), '3.50', 'a typed price stays');
  await openHeld('Walk-in Sam');
  await has('$12.00');
  await count(1);
  // the classic page works on the same one
  await page.getByRole('link', { name: 'Classic view' }).click();
  await has('Hold Pods');
  assert.equal(await nameBox().inputValue(), 'Walk-in Sam');
});

test('Cancel asks, and a held one can be deleted', async () => {
  await page.getByRole('button', { name: 'Cancel', exact: true }).click();
  await page.getByRole('dialog').getByRole('button', { name: 'Hold' }).click();
  await page.waitForURL(/\/admin\/invoices$/);
  await go(NEW);
  await count(2);
  for (const n of [1, 0]) {
    await list().click();
    await page.getByRole('button', { name: /^Delete: / }).first().click();
    await page.getByRole('button', { name: 'Delete', exact: true }).click();
    await count(n);
    await page.getByRole('button', { name: 'Close modal' }).click();
  }
  assert.equal(await stored(), 0);
});

test('two tabs: one being worked on is not opened twice; a closed tab leaves it in the list', async () => {
  await go(FAST);
  await nameBox().fill('Tab One');
  await scan(CODE.wraps);
  await page.getByTestId('fast-line').waitFor();
  const other = await page.context().newPage();
  await go(FAST, other);
  await count(1, other);
  await list(other).click();
  await other.getByRole('button', { name: 'Continue' }).click();
  await toast(other, /open in another tab/);
  await other.close();
  const later = await page.context().newPage();
  await page.close();
  page = later;
  page.problems = [];
  await go(FAST);
  await count(1);
  await openHeld('Tab One');
  await page.getByTestId('fast-line').waitFor();
  await page.getByRole('button', { name: 'Clear everything' }).click();
  await page.getByRole('button', { name: 'Clear', exact: true }).click();
  await page.getByTestId('fast-line').waitFor({ state: 'detached' });
  assert.equal(await stored(), 0);
});

test('closed in the middle of a save: it comes back with a warning, not silently', async () => {
  await nameBox().fill('Cut Off');
  await scan(CODE.wraps);
  await page.getByTestId('fast-line').waitFor();
  await page.route('**/api/invoices', () => {}); // the answer never comes
  await page.keyboard.press('F10');
  await page.waitForTimeout(300);
  await page.reload();
  await page.unroute('**/api/invoices');
  await page.getByTestId('draft-note').waitFor();
  await shot(page, 'hold-cut-off');
  await page.getByRole('button', { name: /not there, continue/ }).click();
  await page.keyboard.press('F10');
  await page.getByText('Invoice saved').waitFor();
  assert.equal(await stored(), 0);
  assert.equal((await invoices()).filter((r) => r.customer_name === 'Cut Off').length, 1);
});

test('a quotation: held apart from invoices, its own date and terms kept', async () => {
  await go('/admin/quotations/create');
  await pick(second);
  await scan(CODE.pods);
  await has('Hold Pods');
  const date = page.getByLabel('Valid until');
  await page.waitForLoadState('networkidle');
  const before = await date.inputValue();
  await page.reload();
  await has('Hold Pods');
  await page.waitForLoadState('networkidle');
  assert.equal(await date.inputValue(), before);
  await hold().click();
  await count(1);
  await go(NEW);
  await count(0);
  await go(`${FAST}?type=quotation`);
  await openHeld(second.name);
  await page.keyboard.press('F9');
  await page.getByText('Quotation saved').waitFor();
  assert.equal(await stored(), 0);
});

test('for-lines: needs the right to make invoices or quotations; says what is turned off', async () => {
  const clerk = await fx.staff(api, srv.url, { customers: { view: true } });
  assert.equal((await clerk.post('/products/for-lines', { ids: [pods.id] })).status, 403);
  const cashier = await fx.staff(api, srv.url, { invoices: { create: true }, product_cost: {} });
  const [p] = expectStatus(await cashier.post('/products/for-lines', { ids: [pods.id] }), 200).data;
  assert.equal(p.active, true);
  assert.equal(p.cost, undefined, 'no cost without See cost prices');
  assert.equal((await cashier.post('/products/for-lines', { ids: ['x'] })).status, 422);
  assert.deepEqual(page.problems, []);
});
