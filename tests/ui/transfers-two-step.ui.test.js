// Two-step transfers in a headless browser (REQ-18.07 to 18.12): the Settings switch, New Transfer saving
// a draft or dispatching, the draft changed and dispatched, the receiving location told in the menu and
// on the Transfers page, a full and a short receipt, the admin sending a short receipt back, the admin
// cancelling after dispatch with a reason, and the statuses on the list.
// Own database and port: billing_autotest_twostep_ui on 3814.
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { startServer, Api, ADMIN, expectStatus } from '../lib/harness.js';
import * as fx from '../lib/fixtures.js';
import { launch, newPage, loginUI, shot, toast } from '../lib/browser.js';

let srv;
let api;
let browser;
let page;
let wh;
let shop;
let cat;
let receiver; // staff tied to the shop
let sender; // staff tied to the warehouse

const at = async (productId, loc) =>
  (await srv.db.query(`SELECT quantity FROM product_stock WHERE product_id = $1 AND location_id = $2`, [productId, loc.id])).rows[0]?.quantity ?? 0;
const location = async (code, name, type) => expectStatus(await api.post('/locations', { code, name, type, canSell: true }), 201, 'location').data;
const product = async (name, n) => {
  const id = (await fx.product(api, { name, quantity: 0, categoryId: cat.id })).id;
  await fx.countAt(api, id, wh.id, n);
  return id;
};
const mover = async (loc) => {
  const s = await fx.staff(api, srv.url, { transfers: { view: true, create: true } });
  await srv.db.query(`UPDATE users SET location_id = $1 WHERE username = $2`, [loc.id, s.username]);
  return s;
};
const dispatched = async (productId, quantity) => expectStatus(await api.post('/transfers', {
  fromLocationId: wh.id, toLocationId: shop.id, items: [{ productId, quantity }],
}), 201, 'dispatch').data;
const as = async (user) => {
  const pg = await newPage(browser);
  await loginUI(pg, srv.url, user.username, user.password);
  return pg;
};

before(async () => {
  srv = await startServer({ name: 'billing_autotest_twostep_ui', port: 3814 });
  api = await new Api(srv.url).login(ADMIN.email, ADMIN.password);
  cat = await fx.category(api);
  wh = await location('TWH', 'Step Warehouse', 'warehouse');
  shop = await location('TSH', 'Step Shop', 'shop');
  receiver = await mover(shop);
  sender = await mover(wh);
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
const status = (pg = page) => pg.getByTestId('transfer-status').first().innerText();
const pick = async (form, name, pg = page) => {
  await pg.getByPlaceholder('Search name or scan barcode...').first().fill(name);
  await pg.getByRole('button', { name: new RegExp(name) }).first().click();
  await form.getByTestId('trf-available').first().waitFor();
};

test('with the switch off New Transfer has one button; the admin turns it on in Settings → Inventory', async () => {
  await go(`/admin/transfers/new?from=${wh.id}`);
  const form = page.getByTestId('transfer-form');
  await form.getByRole('button', { name: 'Move Stock' }).waitFor();
  assert.equal(await form.getByRole('button', { name: 'Save Draft' }).count(), 0);

  await go('/admin/settings/company-settings');
  await page.locator('#two-step-transfers').waitFor({ state: 'attached' });
  assert.equal(await page.locator('#two-step-transfers').isChecked(), false);
  await page.locator('label:has(#two-step-transfers)').first().click();
  await toast(page, /Two-step transfers turned ON/);
  assert.equal((await api.get('/settings/inventory')).data.twoStepTransfers, true);
  await shot(page, 'step-01-setting');
  noProblems();
});

test('a draft moves nothing; changed and dispatched, the stock leaves the sender and is not at the receiver yet', async () => {
  const id = await product('Step Draft Widget', 20);
  await go(`/admin/transfers/new?from=${wh.id}`);
  const form = page.getByTestId('transfer-form');
  await form.locator('#trf-to').selectOption(shop.id);
  await pick(form, 'Step Draft Widget');
  await form.getByLabel('Quantity').first().fill('6');
  await shot(page, 'step-02-new');
  await form.getByRole('button', { name: 'Save Draft' }).click();
  await page.waitForURL(/\/admin\/transfers\/view\//);
  await page.getByTestId('transfer-draft').waitFor();
  assert.equal(await status(), 'Draft');
  assert.deepEqual([await at(id, wh), await at(id, shop)], [20, 0]);

  await page.getByRole('button', { name: 'Edit Draft' }).click();
  await page.waitForURL(/\/admin\/transfers\/edit\//);
  const edit = page.getByTestId('transfer-form');
  await edit.getByRole('heading', { name: /^Draft / }).waitFor();
  assert.equal(await edit.getByLabel('Quantity').first().inputValue(), '6');
  await edit.getByLabel('Quantity').first().fill('8');
  await edit.getByRole('button', { name: 'Dispatch' }).click();
  await page.waitForURL(/\/admin\/transfers\/view\//);
  await page.getByTestId('transfer-in-transit').waitFor();
  assert.equal(await status(), 'In transit');
  assert.match(await page.getByTestId('transfer-dispatched').innerText(), /Dispatched by/);
  assert.deepEqual([await at(id, wh), await at(id, shop)], [12, 0]);
  await shot(page, 'step-03-in-transit');
  noProblems();
});

test('the receiving location is told in the menu and on Transfers; all of it arrives and the transfer is Received', async () => {
  const id = await product('Step Full Widget', 10);
  const t = await dispatched(id, 4);
  const pg = await as(receiver);
  try {
    await go('/admin/transfers', pg);
    const notice = pg.getByTestId('transfer-notice');
    await notice.waitFor();
    assert.match(await notice.innerText(), /transfers? on the way to Step Shop/);
    assert.match(await pg.getByTestId('nav-transfers-waiting').innerText(), /^\d+$/);
    // and on the bell, among the reminders
    assert.match(await pg.getByTestId('reminder-count').innerText(), /^\d+$/);
    await pg.getByTestId('reminder-bell').click();
    assert.match(await pg.getByTestId('reminder-transfer_incoming').innerText(), /transfers? on the way to Step Shop/);
    await shot(pg, 'step-04-receiver-told');
    await pg.getByTestId('reminder-bell').click();
    await pg.getByTestId('reminder-list').waitFor({ state: 'detached' });
    await go(`/admin/transfers/view/${t.id}`, pg);
    await pg.getByRole('button', { name: 'Receive' }).click();
    const form = pg.getByTestId('receive-form');
    assert.equal(await form.getByLabel('Arrived of Step Full Widget').inputValue(), '4', 'starts at what was sent');
    await form.getByLabel('Arrived of Step Full Widget').fill('5');
    await form.getByRole('button', { name: 'Mark Received' }).click();
    assert.equal(await form.getByLabel('Arrived of Step Full Widget').evaluate((el) => el.validity.rangeOverflow), true, 'the box takes no more than was sent');
    assert.equal(await form.count(), 1, 'the form stays open');
    assert.equal(await at(id, shop), 0, 'more than was sent is refused');
    await form.getByLabel('Arrived of Step Full Widget').fill('4');
    await form.getByRole('button', { name: 'Mark Received' }).click();
    await toast(pg, /4 units received at Step Shop/);
    await pg.getByTestId('transfer-received').waitFor();
    assert.equal(await status(pg), 'Received');
    assert.equal(await pg.getByTestId('transfer-short').count(), 0);
    assert.deepEqual([await at(id, wh), await at(id, shop)], [6, 4]);
    noProblems(pg);
  } finally {
    await pg.close();
  }
});

test('a short receipt needs a note and is flagged; the admin sends the missing units back to the sender', async () => {
  const id = await product('Step Short Widget', 10);
  const t = await dispatched(id, 5);
  const pg = await as(receiver);
  try {
    await go(`/admin/transfers/view/${t.id}`, pg);
    await pg.getByRole('button', { name: 'Receive' }).click();
    const form = pg.getByTestId('receive-form');
    await form.getByLabel('Arrived of Step Short Widget').fill('3');
    assert.equal(await form.getByTestId('receive-short').innerText(), '2 units short');
    await form.getByRole('button', { name: 'Mark Received' }).click();
    await form.getByText('2 units short: say what is missing').waitFor();
    assert.equal(await at(id, shop), 0, 'nothing arrives without the note');
    await form.locator('#receive-note').fill('one box crushed');
    await shot(pg, 'step-05-short-receipt');
    await form.getByRole('button', { name: 'Mark Received' }).click();
    await toast(pg, /3 of 5 units received at Step Shop; 2 short/);
    assert.equal(await pg.getByTestId('transfer-short').innerText(), '2 short');
    assert.equal(await pg.getByRole('button', { name: 'Resolve Short Receipt' }).count(), 0, 'only the admin resolves');
    assert.deepEqual([await at(id, wh), await at(id, shop)], [5, 3]);
    noProblems(pg);
  } finally {
    await pg.close();
  }

  await go('/admin/transfers');
  const notice = page.getByTestId('transfer-notice').filter({ hasText: 'short receipt' });
  await notice.waitFor();
  assert.match(await notice.innerText(), /1 short receipt to resolve/);
  await notice.click();
  await page.waitForURL(/status=discrepancy/);
  await page.locator('tbody tr', { hasText: t.transferNumber }).waitFor();
  // only this transfer is left once the filtered list has loaded
  await page.waitForFunction((number) => {
    const rows = [...document.querySelectorAll('tbody tr')];
    return rows.length === 1 && rows[0].innerText.includes(number);
  }, t.transferNumber);
  await go(`/admin/transfers/view/${t.id}`);
  assert.match(await page.getByTestId('transfer-received').innerText(), /one box crushed/);
  assert.match((await page.getByTestId('transfer-line-received').first().innerText()).trim(), /^3/);
  await page.getByRole('button', { name: 'Resolve Short Receipt' }).click();
  const form = page.getByTestId('resolve-form');
  await form.getByRole('button', { name: 'Resolve' }).click();
  await form.getByText('Say what was decided').waitFor();
  await form.getByLabel(/Send back to Step Warehouse/).check();
  await form.locator('#resolve-note').fill('found on the van');
  await shot(page, 'step-06-resolve');
  await form.getByRole('button', { name: 'Resolve' }).click();
  await page.getByTestId('transfer-resolved').waitFor();
  assert.match(await page.getByTestId('transfer-resolved').innerText(), /found on the van/);
  assert.equal(await page.getByTestId('transfer-short').innerText(), '2 sent back');
  assert.deepEqual([await at(id, wh), await at(id, shop)], [7, 3]);
  noProblems();
});

test('after dispatch only the admin cancels, with a reason; the stock goes back to the sender', async () => {
  const id = await product('Step Cancel Widget', 9);
  const t = await dispatched(id, 9);
  const pg = await as(sender);
  try {
    await go(`/admin/transfers/view/${t.id}`, pg);
    await pg.getByTestId('transfer-in-transit').waitFor();
    assert.equal(await pg.getByRole('button', { name: 'Cancel Transfer' }).count(), 0);
    assert.equal(await pg.getByRole('button', { name: 'Receive' }).count(), 0, 'the sender does not receive');
  } finally {
    await pg.close();
  }
  await go(`/admin/transfers/view/${t.id}`);
  await page.getByRole('button', { name: 'Cancel Transfer' }).click();
  const reason = page.locator('#trf-cancel-reason');
  await reason.waitFor();
  assert.equal(await reason.getAttribute('required'), '', 'the reason is required');
  await reason.fill('sent to the wrong shop');
  await page.locator('form', { has: reason }).getByRole('button', { name: 'Cancel Transfer' }).click();
  await page.getByTestId('transfer-cancelled').waitFor();
  assert.match(await page.getByTestId('transfer-cancelled').innerText(), /sent to the wrong shop/);
  assert.equal(await status(), 'Cancelled');
  assert.deepEqual([await at(id, wh), await at(id, shop)], [9, 0]);
  noProblems();
});

test('staff tied to a location dispatch from it only: into it they save a draft, which the sender dispatches', async () => {
  const id = await product('Step Ask Widget', 12);
  const ask = await as(receiver);
  let url;
  try {
    await go(`/admin/transfers/new?from=${wh.id}&to=${shop.id}`, ask);
    const form = ask.getByTestId('transfer-form');
    assert.match(await form.getByTestId('trf-own-rule').innerText(), /dispatch stock from your own location only/);
    await pick(form, 'Step Ask Widget', ask);
    await form.getByLabel('Quantity').first().fill('2');
    assert.equal(await form.getByRole('button', { name: 'Dispatch' }).count(), 0);
    await form.getByRole('button', { name: 'Save Draft' }).click();
    await ask.waitForURL(/\/admin\/transfers\/view\//);
    await ask.getByTestId('transfer-draft').waitFor();
    assert.equal(await ask.getByRole('button', { name: 'Dispatch' }).count(), 0);
    url = new URL(ask.url()).pathname;
    noProblems(ask);
  } finally {
    await ask.close();
  }
  const send = await as(sender);
  try {
    await go(url, send);
    await send.getByRole('button', { name: 'Dispatch' }).click();
    await send.getByTestId('transfer-in-transit').waitFor();
    assert.deepEqual([await at(id, wh), await at(id, shop)], [10, 0]);
    noProblems(send);
  } finally {
    await send.close();
  }
});

test('the Transfers list shows each status and filters by it', async () => {
  await go('/admin/transfers');
  await page.getByLabel('Status').selectOption('dispatched');
  await page.waitForFunction(() => {
    const cells = [...document.querySelectorAll('[data-testid="transfer-status"]')];
    return cells.length > 0 && cells.every((c) => c.innerText === 'In transit');
  });
  await page.getByLabel('Status').selectOption('received');
  await page.waitForFunction(() => {
    const cells = [...document.querySelectorAll('[data-testid="transfer-status"]')];
    return cells.length === 2 && cells.every((c) => c.innerText === 'Received');
  });
  assert.equal(await page.getByTestId('transfer-short').innerText(), '2 sent back');
  await shot(page, 'step-07-list');
  noProblems();
});
