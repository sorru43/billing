// Client changes of 19 December in a headless browser:
// - a barcode scanner typing into a list's search box (Matrix Items, Products) finds the item, also a
//   variant's barcode and the 13-digit EAN form of a 12-digit UPC;
// - Matrix item form: Enter in the variant grid moves to the next variant instead of saving; Save keeps
//   the page open (a new item opens as its own edit page);
// - "Invoice saved" popup (create-only cashier): Print opens the print window straight away with the
//   invoice copy, like a quotation's Print, instead of the PDF in a new tab.
// Own database and port: billing_autotest_client_dec19_ui on 3741.
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { startServer, Api, ADMIN, expectStatus } from '../lib/harness.js';
import * as fx from '../lib/fixtures.js';
import { launch, newPage, loginUI } from '../lib/browser.js';

let srv;
let api;
let browser;
let page; // admin
let cat;

const variant = (option1, barcode = '') => ({ option1, barcode, quantity: 20, cost: 4, selling_price: 10, top_customer_price: 10, jobber_price: 10 });
async function matrix(name, values, barcodes = {}) {
  const made = expectStatus(await api.post('/matrices', {
    name, category_id: cat.id, attr1_name: 'Flavour', attr1_values: values, cost: 4, selling_price: 10, top_customer_price: 10, jobber_price: 10,
    variants: values.map((v) => variant(v, barcodes[v])),
  }), 201, 'create matrix').data;
  return made.id;
}
const go = async (path, p = page) => {
  await p.goto(`${srv.url}${path}`);
  await p.waitForLoadState('networkidle');
};
// What a USB scanner does: the whole code in a few milliseconds, then Enter.
const scan = async (box, code, p = page) => {
  await box.click();
  await p.keyboard.type(code, { delay: 0 });
  await p.keyboard.press('Enter');
};
const noProblems = (p = page) => assert.deepEqual(p.problems, [], 'no console errors or page errors');

before(async () => {
  srv = await startServer({ name: 'billing_autotest_client_dec19_ui', port: 3741 });
  api = await new Api(srv.url).login(ADMIN.email, ADMIN.password);
  cat = await fx.category(api);
  browser = await launch();
  page = await newPage(browser);
  await loginUI(page, srv.url, ADMIN.email, ADMIN.password);
});
after(async () => {
  await browser?.close();
  await srv?.stop();
});

test('Matrix Items search: a scanned variant barcode finds its matrix, UPC or EAN form', async () => {
  await matrix('D19 Vape Alpha', ['Mint', 'Mango'], { Mint: '012345678905', Mango: '88100002' });
  await matrix('D19 Vape Beta', ['Grape'], { Grape: '88100003' });
  await go('/admin/matrix');
  const box = page.getByPlaceholder(/Search name, barcode/);
  await scan(box, '88100002');
  await page.waitForFunction(() => /88100002/.test(location.search));
  await page.getByText('D19 Vape Alpha').waitFor();
  assert.equal(await box.inputValue(), '88100002', 'every digit of the scan is kept, in order');
  await page.getByText('D19 Vape Beta').waitFor({ state: 'detached' }); // the list narrowed to the match

  // the 13-digit EAN form of the Mint variant's 12-digit UPC
  await box.fill('');
  await scan(box, '0012345678905');
  await page.waitForFunction(() => /0012345678905/.test(location.search));
  await page.getByText('D19 Vape Alpha').waitFor();
  assert.equal(await box.inputValue(), '0012345678905');
  await page.getByText('D19 Vape Beta').waitFor({ state: 'detached' }); // the list narrowed to the match
  noProblems();
});

test('Products search: fast scans keep every digit and find the product', async () => {
  const p = expectStatus(await api.post('/products', {
    name: 'D19 Lighter', category_id: cat.id, cost: 1, selling_price: 3, top_customer_price: 3, jobber_price: 3, quantity: 5, barcode: '99300017', status: true,
  }), 201, 'product').data;
  await fx.product(api, { name: 'D19 Other' });
  await go('/admin/products');
  const box = page.getByPlaceholder(/Search by name, barcode/);
  for (let i = 0; i < 3; i++) {
    await box.fill('');
    await scan(box, '99300017');
    await page.waitForFunction(() => new URLSearchParams(location.search).get('search') === '99300017');
    assert.equal(await box.inputValue(), '99300017', `scan ${i + 1}: digits kept`);
  }
  await page.getByText('D19 Lighter').first().waitFor();
  await page.getByText('D19 Other').waitFor({ state: 'detached' });
  assert.ok(p.id);
  noProblems();
});

test('Matrix form: Enter in the grid moves to the next barcode and saves nothing; Save stays on the page', async () => {
  const id = await matrix('D19 Pouch', ['Cola', 'Lime', 'Berry']);
  await go(`/admin/matrix/edit/${id}`);
  const barcodes = page.locator('tbody tr td:nth-child(3) input');
  await barcodes.first().waitFor();
  await barcodes.nth(0).fill('');
  await scan(barcodes.nth(0), '55100001');
  assert.equal(await page.evaluate(() => document.activeElement?.value ?? null), await barcodes.nth(1).inputValue(), 'focus moved to the next row');
  await page.keyboard.press('Control+A');
  await page.keyboard.type('55100002', { delay: 0 });
  await page.keyboard.press('Enter');
  await page.keyboard.press('Control+A');
  await page.keyboard.type('55100003', { delay: 0 });
  await page.keyboard.press('Enter'); // last row: stays there
  await page.waitForTimeout(300);
  assert.match(page.url(), new RegExp(`/admin/matrix/edit/${id}$`), 'Enter did not leave the page');
  let saved = expectStatus(await api.get(`/matrices/${id}`), 200, 'matrix').data;
  assert.deepEqual(saved.variants.map((v) => v.barcode).filter(Boolean), [], 'nothing saved by Enter');

  await page.getByRole('button', { name: /^Save Changes/ }).click();
  await page.getByText('Matrix item updated').first().waitFor();
  assert.match(page.url(), new RegExp(`/admin/matrix/edit/${id}$`), 'still on the edit page after saving');
  saved = expectStatus(await api.get(`/matrices/${id}`), 200, 'matrix').data;
  assert.deepEqual(saved.variants.map((v) => v.barcode).sort(), ['55100001', '55100002', '55100003']);
  assert.equal(await barcodes.nth(2).inputValue(), '55100003', 'the form shows what was saved');
  noProblems();
});

test('Matrix form: a new item opens as its own edit page after Save, and the next Save updates it', async () => {
  await go('/admin/matrix/new');
  await page.locator('#name').fill('D19 New Matrix');
  await page.locator('#category_id').selectOption({ label: cat.name });
  await page.locator('#attr1_name').fill('Flavour');
  for (const k of ['cost', 'selling_price', 'top_customer_price', 'jobber_price']) await page.locator(`#${k}`).fill(k === 'cost' ? '4' : '10');
  await page.getByPlaceholder(/Type a value and press Enter/).fill('Kiwi');
  await page.keyboard.press('Enter'); // adds the value; never saves the form
  await page.locator('tbody tr').first().waitFor();
  assert.match(page.url(), /\/admin\/matrix\/new$/);
  await page.getByRole('button', { name: /^Create$/ }).click();
  await page.waitForURL(/\/admin\/matrix\/edit\/[0-9a-f-]{36}$/);
  const id = page.url().split('/').pop();
  const before = expectStatus(await api.get('/matrices', { search: 'D19 New Matrix' }), 200, 'list').data.matrices;
  assert.equal(before.length, 1);
  await page.getByRole('button', { name: /^Save Changes/ }).click();
  await page.getByText('Matrix item updated').first().waitFor();
  const after = expectStatus(await api.get('/matrices', { search: 'D19 New Matrix' }), 200, 'list').data.matrices;
  assert.equal(after.length, 1, 'the second Save updated it, no copy made');
  assert.equal(after[0].id, id);
  noProblems();
});

test('Invoice saved popup: Print opens the print window with the invoice, not the PDF', async () => {
  const prod = await fx.product(api, { name: 'D19 Print Box', price: 12 });
  const c = await fx.customer(api, { name: 'D19 Print Customer' });
  const staff = await fx.staff(api, srv.url, { invoices: { create: true }, customers: { view: true } });
  const sp = await newPage(browser);
  await loginUI(sp, srv.url, staff.username, staff.password);
  await go('/admin/invoices/create-invoice', sp);
  await sp.getByPlaceholder(/Search saved customers/).fill(c.name);
  await sp.getByRole('button', { name: new RegExp(c.name) }).first().click();
  await sp.getByPlaceholder('Search name or scan barcode...').first().fill(prod.name || 'D19 Print Box');
  await sp.getByRole('button', { name: /D19 Print Box/ }).first().click();
  await sp.getByRole('button', { name: /^Next/ }).click();
  await sp.getByRole('button', { name: /^Not Paid/ }).first().click();
  await sp.getByRole('button', { name: /^Done/ }).click();
  await sp.getByText(/Invoice saved/).first().waitFor();

  await sp.evaluate(() => {
    window.__prints = [];
    window.print = () => {
      const cp = document.querySelector('.print-doc .cp');
      window.__prints.push({ copy: Boolean(cp), text: cp?.textContent || '', only: document.body.classList.contains('printing-doc') });
      window.dispatchEvent(new Event('afterprint'));
    };
  });
  const printed = sp.waitForResponse((r) => /\/api\/invoices\/[^/]+\/printed$/.test(r.url()) && r.request().method() === 'POST');
  await sp.getByRole('button', { name: /^Print$/ }).click();
  assert.equal((await printed).status(), 200, 'marked printed first');
  await sp.waitForFunction(() => window.__prints.length === 1);
  const [p] = await sp.evaluate(() => window.__prints);
  assert.ok(p.copy, 'the invoice copy is on the page while printing');
  assert.ok(p.only, 'only the invoice copy prints');
  assert.match(p.text, /D19 Print Box/);
  assert.match(p.text, /D19 Print Customer/);
  assert.equal(await sp.evaluate(() => document.body.classList.contains('printing-doc')), false, 'page back to normal after printing');
  assert.equal(await sp.getByRole('link', { name: /Open as PDF/ }).count(), 1, 'PDF still on offer');
  assert.deepEqual(sp.problems, []);
  await sp.close();
});
