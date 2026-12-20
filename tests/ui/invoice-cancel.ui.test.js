// Invoice cancel and delete in a headless browser (REQ-10.01 to REQ-10.08): Cancel invoice on the list and
// on the invoice while its 5 minutes last, the Cancelled badge and filter, the stock history line, Delete
// only on paid invoices, and a server refusal shown on screen.
// Own database and port: billing_autotest_cancel_ui on 3795.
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
let prod;

const at = async (productId) =>
  (await srv.db.query(`SELECT quantity FROM product_stock WHERE product_id = $1 AND location_id = $2`, [productId, main.id])).rows[0]?.quantity ?? 0;
let seq = 0;
const invoice = async (extra = {}) => expectStatus(await api.post('/invoices', {
  invoiceDate: today(), customerName: `UI Cancel ${seq++}`, customerId: null, priceLevel: 'selling',
  items: [{ productId: prod.id, quantity: 2, rate: 10 }], payment: { isNotPaid: true }, ...extra,
}), 201).data;
const age = (inv, interval) => srv.db.query(`UPDATE invoices SET created_at = now() - $2::interval WHERE id = $1`, [inv.id, interval]);

before(async () => {
  srv = await startServer({ name: 'billing_autotest_cancel_ui', port: 3795 });
  api = await new Api(srv.url).login(ADMIN.email, ADMIN.password);
  main = (await api.get('/locations/options')).data.find((l) => l.isDefault);
  prod = await fx.product(api, { name: 'UI Cancel Widget', quantity: 50 });
  browser = await launch();
  page = await newPage(browser);
  await loginUI(page, srv.url, ADMIN.email, ADMIN.password);
});
after(async () => {
  await browser?.close();
  await srv?.stop();
});

const noProblems = () => assert.deepEqual(page.problems, [], 'no console errors or page errors');
const row = (inv) => page.locator('tbody tr').filter({ hasText: inv.invoiceNumber });
// the names in a row's action menu, left open
const menu = async (inv) => {
  await row(inv).getByRole('button', { name: 'Actions' }).click();
  await page.getByRole('button', { name: 'View', exact: true }).waitFor();
  return page.locator('ul').filter({ has: page.getByRole('button', { name: 'View', exact: true }) }).getByRole('button').allInnerTexts();
};
const closeMenu = () => page.mouse.click(5, 5);
const openList = async (search) => {
  await page.goto(`${srv.url}/admin/invoices`);
  // the unfiltered first page can already hold the row (here it is often the only invoice), so wait for the
  // searched list's own answer: its reload would close a menu opened before it
  const searched = page.waitForResponse((r) => r.url().includes('/api/invoices?') && new URL(r.url()).searchParams.get('search') === search);
  await page.getByPlaceholder('Search by invoice ID or customer...').fill(search);
  await searched;
  await page.waitForFunction((t) => {
    const rows = [...document.querySelectorAll('tbody tr')];
    return rows.length > 0 && rows.every((tr) => tr.innerText.includes(t));
  }, search);
};

test('Invoices: Cancel invoice on a new unpaid invoice puts its stock back and leaves the row as Cancelled', async () => {
  const inv = await invoice();
  const before = await at(prod.id);
  await openList(inv.invoiceNumber);
  await row(inv).waitFor();
  const names = (await menu(inv)).map((s) => s.trim());
  assert.deepEqual(names, ['View', 'Email to Customer', 'Mark Paid', 'Cancel invoice'], 'Cancel, and no Delete on an unpaid invoice');
  await page.getByRole('button', { name: 'Cancel invoice' }).click();
  const dialog = page.getByRole('dialog');
  await dialog.waitFor();
  const text = await dialog.innerText();
  assert.match(text, new RegExp(`Cancel invoice ${inv.invoiceNumber}\\?`));
  assert.match(text, /Its stock goes back/);
  assert.match(text, /can't be undone/);
  await shot(page, 'cancel-01-confirm');

  // Keep invoice changes nothing
  await dialog.getByRole('button', { name: 'Keep invoice' }).click();
  await dialog.waitFor({ state: 'detached' });
  assert.equal(await at(prod.id), before);

  await menu(inv);
  await page.getByRole('button', { name: 'Cancel invoice' }).click();
  await page.getByRole('dialog').getByRole('button', { name: 'Cancel invoice' }).click();
  assert.match(await toast(page, /cancelled/), new RegExp(`Invoice ${inv.invoiceNumber} cancelled\\. Its stock is back\\.`));
  await row(inv).getByText('Cancelled', { exact: true }).waitFor();
  assert.equal(await at(prod.id), before + 2);
  assert.deepEqual((await menu(inv)).map((s) => s.trim()), ['View'], 'a cancelled invoice is only looked at');
  await closeMenu();

  // its own filter
  await page.getByRole('tab', { name: 'Cancelled' }).click();
  await row(inv).waitFor();
  await page.getByRole('tab', { name: 'Unpaid' }).click();
  await row(inv).waitFor({ state: 'detached' });
  await shot(page, 'cancel-02-list');

  await page.goto(`${srv.url}/admin/products/stock/${prod.id}`);
  const back = page.getByTestId('movement-row').filter({ hasText: 'Invoice cancelled' }).filter({ hasText: inv.invoiceNumber });
  await back.waitFor();
  assert.match(await back.innerText(), /\+2/);
  assert.equal(await back.getByRole('link', { name: inv.invoiceNumber }).count(), 1, 'the cancelled invoice is still there to open');
  noProblems();
});

test('the invoice page: Cancel invoice while the 5 minutes last, gone by itself when they end; a cancelled invoice offers nothing but print', async () => {
  const inv = await invoice();
  await age(inv, '4 minutes 56 seconds');
  await page.goto(`${srv.url}/admin/invoices/view/${inv.id}`);
  const cancelBtn = page.getByRole('button', { name: 'Cancel invoice' });
  await cancelBtn.waitFor();
  assert.equal(await page.getByRole('button', { name: 'Delete' }).count(), 0, 'no Delete on an unpaid invoice');
  // no reload: the button leaves when the window closes
  await cancelBtn.waitFor({ state: 'detached', timeout: 10000 });
  assert.equal(await page.getByRole('button', { name: 'Edit' }).count(), 1, 'the rest of the page stays');

  const fresh = await invoice();
  await page.goto(`${srv.url}/admin/invoices/view/${fresh.id}`);
  await cancelBtn.click();
  await page.getByRole('dialog').getByRole('button', { name: 'Cancel invoice' }).click();
  await toast(page, new RegExp(`Invoice ${fresh.invoiceNumber} cancelled`));
  await page.getByTestId('cancelled-note').waitFor();
  assert.match(await page.getByTestId('cancelled-note').innerText(), /This invoice was cancelled on .+ Its stock went back/);
  await page.getByRole('heading', { name: 'CANCELLED INVOICE' }).waitFor();
  for (const name of ['Cancel invoice', 'Edit', 'Email', 'Mark as Paid', 'Delete']) {
    assert.equal(await page.getByRole('button', { name, exact: true }).count(), 0, name);
  }
  assert.equal(await page.getByRole('button', { name: 'Print', exact: true }).count(), 1);
  assert.equal(await page.locator('.invoice-sheet').getByText('Balance Due').count(), 0, 'nothing is owed on it');
  // textContent: the printed copy is not shown on screen
  const printed = await page.getByTestId('compact-print').textContent();
  assert.match(printed, /CANCELLED INVOICE/);
  assert.match(printed, /Balance Due\$0\.00/);
  await shot(page, 'cancel-03-view');
  noProblems();
});

test('no Cancel on an old or a paid invoice; Delete only on a paid one', async () => {
  const old = await invoice();
  await age(old, '6 minutes');
  const paid = await invoice({ payment: { cash: 20 } });
  assert.equal(paid.status, 'paid');
  const part = await invoice({ payment: { cash: 5 } });

  await openList('UI Cancel');
  await row(paid).waitFor();
  assert.deepEqual((await menu(old)).map((s) => s.trim()), ['View', 'Email to Customer', 'Mark Paid']);
  await closeMenu();
  assert.deepEqual((await menu(part)).map((s) => s.trim()), ['View', 'Email to Customer', 'Mark Paid']);
  await closeMenu();
  assert.deepEqual((await menu(paid)).map((s) => s.trim()), ['View', 'Email to Customer', 'Mark Unpaid (Admin)', 'Delete Invoice']);
  await closeMenu();

  for (const [inv, del] of [[old, 0], [part, 0], [paid, 1]]) {
    await page.goto(`${srv.url}/admin/invoices/view/${inv.id}`);
    await page.getByRole('button', { name: 'Print', exact: true }).waitFor();
    assert.equal(await page.getByRole('button', { name: 'Cancel invoice' }).count(), 0, `${inv.status}: no Cancel`);
    assert.equal(await page.getByRole('button', { name: 'Delete' }).count(), del, `${inv.status}: Delete`);
  }
  noProblems();
});

test('a cancel the server refuses says why on screen, and the button goes', async () => {
  const inv = await invoice();
  await page.goto(`${srv.url}/admin/invoices/view/${inv.id}`);
  const cancelBtn = page.getByRole('button', { name: 'Cancel invoice' });
  await cancelBtn.waitFor();
  // a payment is taken elsewhere while this page is open
  expectStatus(await api.patch(`/invoices/${inv.id}/status`, { status: 'paid', amount: 5, paymentMethod: 'cash' }), 200, 'part payment');
  await cancelBtn.click();
  await page.getByRole('dialog').getByRole('button', { name: 'Cancel invoice' }).click();
  assert.match(await toast(page, /can't be cancelled/), new RegExp(`A payment has been recorded on ${inv.invoiceNumber}, so it can't be cancelled: record a return instead\\.`));
  await cancelBtn.waitFor({ state: 'detached' });
  assert.equal((await api.get(`/invoices/${inv.id}`)).data.status, 'partial');
  noProblems();
});

test('editing a quantity on an invoice whose location was turned off says why it is not saved', async () => {
  const shop = expectStatus(await api.post('/locations', { code: 'EDOFF', name: 'Edit Off Shop', type: 'shop', canSell: true }), 201, 'shop').data;
  const p = await fx.product(api, { name: 'UI Edit Off Widget', quantity: 0 });
  await fx.countAt(api, p.id, shop.id, 10);
  const inv = await invoice({ locationId: shop.id, items: [{ productId: p.id, quantity: 2, rate: 10 }] });
  expectStatus(await api.patch(`/locations/${shop.id}/status`, { status: false }), 200, 'turn the shop off');
  try {
    await page.goto(`${srv.url}/admin/invoices/edit/${inv.id}`);
    await page.getByRole('heading', { name: /Edit Invoice/ }).waitFor();
    await page.locator('tbody tr').first().locator('input[type="number"]').first().fill('5');
    await page.getByRole('button', { name: 'Save Changes' }).click();
    await toast(page, /^Choose a location that is turned on$/);
    assert.equal((await fx.getInvoice(api, inv.id)).items[0].quantity, 2);
    const { rows } = await srv.db.query(`SELECT quantity FROM product_stock WHERE product_id = $1 AND location_id = $2`, [p.id, shop.id]);
    assert.equal(rows[0].quantity, 8);
  } finally {
    expectStatus(await api.patch(`/locations/${shop.id}/status`, { status: true }), 200, 'turn the shop on');
  }
  noProblems();
});
