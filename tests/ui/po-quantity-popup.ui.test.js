// New Purchase Order in a headless browser: picking a product from the search asks how many in a popup
// that shows what is in stock. Enter adds the line and puts the cursor back in a search box, Escape
// cancels, and a product already on the order gets the quantity added to its line.
// Own database and port: billing_autotest_po_qty_ui on 3761.
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { startServer, Api, ADMIN, expectStatus } from '../lib/harness.js';
import * as fx from '../lib/fixtures.js';
import { launch, newPage, loginUI, shot } from '../lib/browser.js';

let srv;
let api;
let browser;
let page;
let vendor;
let bolt;
let nut;

const BOX = 'input[placeholder="Search name or scan barcode..."]';

before(async () => {
  srv = await startServer({ name: 'billing_autotest_po_qty_ui', port: 3761 });
  api = await new Api(srv.url).login(ADMIN.email, ADMIN.password);
  vendor = expectStatus(await api.post('/vendors', { name: 'UI Qty Vendor' }), 201).data;
  bolt = await fx.product(api, { name: 'UI Qty Bolt', cost: 2.5, quantity: 37 });
  nut = await fx.product(api, { name: 'UI Qty Nut', cost: 1, quantity: 0 });
  browser = await launch();
  page = await newPage(browser);
  await loginUI(page, srv.url, ADMIN.email, ADMIN.password);
});
after(async () => {
  await browser?.close();
  await srv?.stop();
});

const noProblems = () => assert.deepEqual(page.problems, [], 'no console errors or page errors');
const popup = () => page.getByRole('dialog', { name: 'Order quantity' });
const open = async () => {
  await page.goto(`${srv.url}/admin/purchase-orders/new?vendorId=${vendor.id}`);
  await page.locator(BOX).first().waitFor();
};
// type in a search box and click the product in its list
const search = async (box, name) => {
  await box.fill(name);
  await page.getByTestId('product-list').getByRole('button', { name }).click();
  await popup().waitFor();
};
// the filled lines of the one-vendor table: [name in the search box, order quantity]
const lines = async () => {
  const out = [];
  for (const row of await page.locator('tbody tr').all()) {
    const name = await row.locator(BOX).inputValue();
    if (name) out.push([name, await row.getByLabel('Order quantity').inputValue()]);
  }
  return out;
};
const focused = (locator) => locator.evaluate((el) => el === document.activeElement);

test('picking a product asks the quantity with the stock on hand; Enter adds the line and returns to the search', async () => {
  await open();
  await search(page.locator(BOX).first(), 'UI Qty Bolt');
  assert.equal(await popup().getByTestId('po-qty-product').innerText(), 'UI Qty Bolt');
  assert.equal(await popup().getByTestId('po-qty-stock').innerText(), '37');
  assert.equal(await popup().getByTestId('po-qty-on-order').count(), 0);
  const qty = popup().getByLabel('Quantity to order');
  assert.equal(await focused(qty), true, 'the cursor is in the quantity box');
  assert.equal(await qty.inputValue(), '1');
  assert.deepEqual(await lines(), [], 'nothing is added until the quantity is confirmed');
  await shot(page, 'po-qty-01-popup');
  await page.keyboard.type('12');
  await page.keyboard.press('Enter');
  await popup().waitFor({ state: 'hidden' });
  assert.deepEqual(await lines(), [['UI Qty Bolt', '12']]);
  assert.equal(page.url().includes('/purchase-orders/new'), true, 'Enter did not save the order');
  // the cursor is in the next (empty) line's search box: type the next product straight away
  const boxes = page.locator(BOX);
  assert.equal(await boxes.count(), 2);
  assert.equal(await focused(boxes.nth(1)), true, 'the cursor is back in a search box');
  await page.keyboard.type('UI Qty Nut');
  await page.getByTestId('product-list').getByRole('button', { name: 'UI Qty Nut' }).click();
  await popup().waitFor();
  assert.equal(await popup().getByTestId('po-qty-stock').innerText(), '0');
  assert.match(await popup().getByTestId('po-qty-stock').getAttribute('class'), /text-red-600/, 'none in stock is shown in red');
  await page.keyboard.type('5');
  await page.keyboard.press('Enter');
  await popup().waitFor({ state: 'hidden' });
  assert.deepEqual(await lines(), [['UI Qty Bolt', '12'], ['UI Qty Nut', '5']]);
  noProblems();
});

test('a product already on the order: the popup says how many, and the quantity is added to its line', async () => {
  // carries on from the order above
  await search(page.locator(BOX).last(), 'UI Qty Bolt');
  assert.equal(await popup().getByTestId('po-qty-on-order').innerText(), '12');
  await popup().getByLabel('Quantity to add').fill('3');
  await popup().getByRole('button', { name: 'Add to order' }).click();
  await popup().waitFor({ state: 'hidden' });
  assert.deepEqual(await lines(), [['UI Qty Bolt', '15'], ['UI Qty Nut', '5']], 'no second line for the same product');
  assert.equal(await page.locator(BOX).last().inputValue(), '', 'the empty line stays empty');
  noProblems();
});

test('Escape cancels: nothing is added and the cursor goes back to the search box', async () => {
  const box = page.locator(BOX).last();
  await search(box, 'UI Qty Nut');
  await page.keyboard.type('9');
  await page.keyboard.press('Escape');
  await popup().waitFor({ state: 'hidden' });
  assert.deepEqual(await lines(), [['UI Qty Bolt', '15'], ['UI Qty Nut', '5']]);
  assert.equal(await focused(box), true);
  // a quantity that is not a whole number of 1 or more is not added
  await search(box, 'UI Qty Nut');
  await popup().getByLabel('Quantity to add').fill('0');
  await page.keyboard.press('Enter');
  await popup().getByText('Type a whole number, 1 or more').waitFor();
  assert.equal(await popup().getByRole('button', { name: 'Add to order' }).isDisabled(), true);
  await popup().getByRole('button', { name: 'Cancel' }).click();
  await popup().waitFor({ state: 'hidden' });
  assert.deepEqual(await lines(), [['UI Qty Bolt', '15'], ['UI Qty Nut', '5']]);
  noProblems();
});

test('the order saves with the quantities from the popup', async () => {
  await page.keyboard.press('Escape'); // the search list the cursor opened
  await page.getByRole('button', { name: 'Create', exact: true }).click();
  await page.waitForURL(/purchase-orders\/view\//);
  const id = page.url().split('/').pop();
  const po = expectStatus(await api.get(`/purchase-orders/${id}`), 200).data;
  assert.deepEqual(
    po.items.map((i) => [i.productId, Number(i.quantity)]).sort((a, b) => b[1] - a[1]),
    [[bolt.id, 15], [nut.id, 5]],
  );
  noProblems();
});

test('split by vendor: the one search box asks the quantity too and keeps the cursor', async () => {
  await open();
  await page.getByRole('button', { name: 'Split by vendor (automatic)' }).click();
  const box = page.locator(BOX);
  await search(box, 'UI Qty Bolt');
  assert.equal(await popup().getByTestId('po-qty-stock').innerText(), '37');
  await page.keyboard.type('4');
  await page.keyboard.press('Enter');
  await popup().waitFor({ state: 'hidden' });
  const row = page.locator('tbody tr', { hasText: 'UI Qty Bolt' });
  assert.equal(await row.getByLabel('Order quantity').inputValue(), '4');
  assert.equal(await focused(box), true);
  assert.equal(await box.inputValue(), '');
  await search(box, 'UI Qty Bolt');
  assert.equal(await popup().getByTestId('po-qty-on-order').innerText(), '4');
  await page.keyboard.type('6');
  await page.keyboard.press('Enter');
  await popup().waitFor({ state: 'hidden' });
  assert.equal(await page.locator('tbody tr', { hasText: 'UI Qty Bolt' }).count(), 1);
  assert.equal(await row.getByLabel('Order quantity').inputValue(), '10');
  noProblems();
});
