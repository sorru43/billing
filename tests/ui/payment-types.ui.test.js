// Client's payment types in a headless browser: Cash | Bank Account (Check, Zelle, Wire, ACH) | Card | Other
// on Mark as Paid, Receive Payment, New Invoice, Pay Vendor, the method filters and Settings.
// Own database and port: billing_autotest_types_ui on 3790.
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { startServer, Api, ADMIN, expectStatus } from '../lib/harness.js';
import * as fx from '../lib/fixtures.js';
import { launch, newPage, loginUI, shot, toast } from '../lib/browser.js';

let srv;
let api;
let browser;
let page;
let prod;
let acme;

before(async () => {
  srv = await startServer({ name: 'billing_autotest_types_ui', port: 3790 });
  api = await new Api(srv.url).login(ADMIN.email, ADMIN.password);
  prod = await fx.product(api, { name: 'Types Product UI', price: 25, quantity: 5000 });
  acme = await fx.customer(api, { name: 'Types Customer UI' });
  browser = await launch();
  page = await newPage(browser);
  await loginUI(page, srv.url, ADMIN.email, ADMIN.password);
});

after(async () => {
  await browser?.close();
  await srv?.stop();
});

const go = (path) => page.goto(`${srv.url}${path}`);
const noProblems = () => assert.deepEqual(page.problems, [], 'no console errors or page errors');
const radios = async (groupName) =>
  page.getByRole('radiogroup', { name: groupName }).getByRole('radio').allInnerTexts().then((a) => a.map((s) => s.trim()));

test('Mark as Paid: Cash | Bank Account | Card | Other; Bank Account needs a type; ACH records as pending', async () => {
  const inv = await fx.invoice(api, { customer: acme, product: prod, amount: 300 });
  await go(`/admin/invoices/view/${inv.id}`);
  await page.getByRole('button', { name: 'Mark as Paid' }).click();
  assert.deepEqual(await radios('Payment method'), ['Cash', 'Bank Account', 'Credit / Debit', 'Other']);
  assert.equal(await page.getByTestId('bank-types').count(), 0, 'bank types hidden until Bank Account is picked');

  await page.getByRole('radio', { name: 'Bank Account' }).click();
  assert.deepEqual(await radios('Bank account type'), ['Check', 'Zelle', 'Wire', 'ACH']);
  assert.equal(await page.getByRole('radio', { name: 'Bank Account' }).getAttribute('aria-checked'), 'true');
  await page.getByText('Bank account type: pick one').waitFor();
  await shot(page, 'types-01-bank-account-open');

  // saving without a type: asked to pick one, nothing is recorded
  await page.getByRole('button', { name: 'Record Payment' }).click();
  await page.getByText('Choose the bank account type: Check, Zelle, Wire or ACH').waitFor();
  assert.equal((await fx.getInvoice(api, inv.id)).payments.length, 0);

  await page.getByRole('radio', { name: 'ACH' }).click();
  assert.equal(await page.getByText('Choose the bank account type').count(), 0, 'the message goes once a type is picked');
  await page.getByPlaceholder('e.g. ACH-20931').fill('ACH-UI-1');
  await page.getByTestId('pending-note').getByText(/ACH payments stay pending/).waitFor();
  await shot(page, 'types-02-ach-picked');
  await page.getByRole('button', { name: 'Record as Pending' }).click();
  await toast(page, /Pending clearance/);
  await page.getByText(/ACH pending \$300\.00 \(#ACH-UI-1\)/).first().waitFor();
  const row = page.getByTestId('invoice-payments').locator('tbody tr').first();
  assert.match(await row.innerText(), /ACH[\s\S]*Pending/);

  // switching back to Cash closes the bank types
  await page.getByRole('button', { name: 'Mark as Paid' }).click();
  await page.getByRole('radio', { name: 'Bank Account' }).click();
  await page.getByRole('radio', { name: 'Zelle' }).click();
  await page.getByRole('radio', { name: 'Cash' }).click();
  assert.equal(await page.getByTestId('bank-types').count(), 0);
  await page.getByLabel('Close modal').click();
  noProblems();
});

test('Receive Payment (customer page): Bank Account → Wire is pending, label says Wire', async () => {
  await fx.invoice(api, { customer: acme, product: prod, amount: 100 });
  await go(`/admin/customers/${acme.id}`);
  await page.getByRole('button', { name: 'Receive Payment' }).first().click();
  await page.getByRole('radio', { name: 'Bank Account' }).click();
  await page.getByRole('radio', { name: 'Wire' }).click();
  await page.getByText('Wire Reference #').waitFor();
  await page.getByPlaceholder('0.00').first().fill('100');
  await page.getByPlaceholder('e.g. WIRE-884920').fill('W-UI-7');
  await page.getByRole('button', { name: 'Record as Pending' }).click();
  await toast(page, /Pending clearance/);
  await page.getByRole('button', { name: /^Payment History \(/ }).click();
  await page.getByText('#W-UI-7').first().waitFor();
  const text = await page.locator('body').innerText();
  assert.match(text, /Wire[\s\S]*#W-UI-7/);
  assert.doesNotMatch(text, /Bank \/ Wire/);
  noProblems();
});

test('New Invoice: Bank Account group holds Check, Zelle, Wire, ACH; ACH counts as pending', async () => {
  await go('/admin/invoices/create-invoice');
  await page.getByPlaceholder(/Search saved customers/).fill('Types Customer UI');
  await page.getByRole('button', { name: /Types Customer UI/ }).first().click();
  await page.getByPlaceholder('Search name or scan barcode...').first().fill('Types Product');
  await page.getByRole('button', { name: /Types Product UI/ }).first().click();
  await page.getByRole('button', { name: /^Next/ }).click();
  const group = page.getByRole('group', { name: 'Bank Account' });
  await group.waitFor();
  for (const label of ['Check amount', 'Zelle amount', 'Wire amount', 'ACH amount']) {
    assert.equal(await group.getByLabel(label).count(), 1, `${label} is inside Bank Account`);
  }
  assert.equal(await group.getByLabel('Cash amount').count(), 0, 'Cash is not a bank type');
  assert.equal(await group.getByLabel('Card amount').count(), 0, 'Card is not a bank type');
  await page.getByLabel('ACH amount').fill('25');
  await page.getByLabel('ACH reference').fill('ACH-NEW-1');
  const footer = page.getByTestId('payment-footer');
  await footer.getByText(/Pending clearance \(not counted yet\)/).waitFor();
  assert.match(await footer.innerText(), /Payment Status:\s*Pending clearance/);
  await shot(page, 'types-03-new-invoice-bank-group');
  await page.getByRole('button', { name: /^Done/ }).click();
  await page.waitForURL(/\/admin\/invoices\/view\//);
  await page.getByText(/ACH pending \$25\.00 \(#ACH-NEW-1\)/).first().waitFor();
  assert.match(await page.locator('.invoice-sheet').innerText(), /Payment received \(pending clearance\): ACH/);
  noProblems();
});

test('Payment History and Pending filters list the bank types under "Bank Account"', async () => {
  for (const path of ['/admin/payments', '/admin/payments/pending']) {
    await go(path);
    const select = page.getByLabel('Payment method');
    await select.waitFor();
    const group = await select.evaluate((el) => {
      const g = el.querySelector('optgroup');
      return g ? { label: g.label, options: [...g.querySelectorAll('option')].map((o) => [o.value, o.textContent]) } : null;
    });
    assert.deepEqual(group, {
      label: 'Bank Account',
      options: [['check', 'Check'], ['zelle', 'Zelle'], ['bank_transfer', 'Wire'], ['ach', 'ACH']],
    }, path);
    await select.selectOption('ach');
    await page.waitForURL(/method=ach/);
    // the unfiltered list is still on screen for a moment: wait for the wire to leave, then check the ACH is there
    await page.waitForFunction(() => !document.body.innerText.includes('W-UI-7'), null, { timeout: 8000 });
    await page.getByText('ACH-UI-1').first().waitFor();
  }
  noProblems();
});

test('Settings → Payments: ACH is listed under Bank Account and waits for clearing', async () => {
  await go('/admin/settings/company-settings');
  const box = page.getByTestId('payment-settings');
  await box.getByLabel('ACH waits for clearing').waitFor();
  assert.equal(await box.getByLabel('ACH waits for clearing').isChecked(), true);
  assert.equal(await box.getByLabel('Zelle waits for clearing').isChecked(), false);
  const bankBox = box.getByRole('group', { name: 'Bank Account' });
  for (const m of ['Check', 'Zelle', 'Wire', 'ACH']) assert.equal(await bankBox.getByLabel(`${m} waits for clearing`).count(), 1, `${m} is under Bank Account`);
  for (const m of ['Cash', 'Credit / Debit', 'Other']) assert.equal(await bankBox.getByLabel(`${m} waits for clearing`).count(), 0, `${m} is not a bank type`);
  await bankBox.scrollIntoViewIfNeeded();
  await shot(page, 'types-05-settings');
  await box.getByLabel('ACH waits for clearing').uncheck();
  await toast(page, /Payment settings saved/);
  try {
    const inv = await fx.invoice(api, { customer: acme, product: prod, amount: 10, payment: { ach: 10 } });
    assert.equal(inv.status, 'paid');
  } finally {
    expectStatus(await api.put('/settings/payments', { clearanceMethods: ['check', 'bank_transfer', 'ach'] }), 200, 'restore');
  }
  noProblems();
});

test('Pay Vendor: same types; Bank Account → ACH; history shows "ACH"', async () => {
  const v = expectStatus(await api.post('/vendors', { name: 'Types Vendor UI' }), 201, 'vendor').data;
  await go(`/admin/vendors/${v.id}`);
  await page.getByRole('button', { name: /^Pay Vendor/ }).click();
  assert.deepEqual(await radios('Payment method'), ['Cash', 'Bank Account', 'Credit / Debit', 'Other']);
  // opens on Check (under Bank Account), as before
  assert.equal(await page.getByRole('radio', { name: 'Check' }).getAttribute('aria-checked'), 'true');
  await page.getByRole('radio', { name: 'ACH' }).click();
  await page.getByPlaceholder('0.00').fill('15');
  await page.getByPlaceholder('e.g. ACH-20931').fill('V-ACH-UI');
  await page.getByRole('button', { name: /Confirm Payment/ }).click();
  await toast(page, /recorded via ACH/);
  await page.getByRole('button', { name: /^Payments \(/ }).click();
  const row = page.locator('tbody tr', { hasText: 'V-ACH-UI' });
  await row.waitFor();
  assert.match(await row.innerText(), /\bACH\b/);
  noProblems();
});

test('phone width: the four bank types fit on one row without overflow', async () => {
  const phone = await newPage(browser, { viewport: { width: 375, height: 812 } });
  try {
    await loginUI(phone, srv.url, ADMIN.email, ADMIN.password);
    const inv = await fx.invoice(api, { customer: acme, product: prod, amount: 20 });
    await phone.goto(`${srv.url}/admin/invoices/view/${inv.id}`);
    await phone.getByRole('button', { name: 'Mark as Paid' }).first().click();
    await phone.getByRole('radio', { name: 'Bank Account' }).click();
    const tops = await phone.getByRole('radiogroup', { name: 'Bank account type' }).getByRole('radio')
      .evaluateAll((els) => els.map((e) => Math.round(e.getBoundingClientRect().top)));
    assert.equal(new Set(tops).size, 1, `one row, got tops ${tops}`);
    const overflow = await phone.evaluate(() => document.documentElement.scrollWidth > window.innerWidth);
    assert.equal(overflow, false, 'no sideways scroll');
    await shot(phone, 'types-04-phone');
    assert.deepEqual(phone.problems, []);
  } finally {
    await phone.context().close();
  }
});

test('short phone (375×667): Pay Vendor scrolls inside the screen, Confirm is reachable', async () => {
  const phone = await newPage(browser, { viewport: { width: 375, height: 667 } });
  try {
    await loginUI(phone, srv.url, ADMIN.email, ADMIN.password);
    const v = expectStatus(await api.post('/vendors', { name: 'Short Phone Vendor UI' }), 201, 'vendor').data;
    await phone.goto(`${srv.url}/admin/vendors/${v.id}`);
    await phone.getByRole('button', { name: /^Pay Vendor/ }).click();
    const heading = phone.getByRole('heading', { name: /Pay Vendor: Short Phone Vendor UI/ });
    const headBox = await heading.boundingBox();
    assert.ok(headBox && headBox.y >= 0, `header on screen (y=${headBox?.y})`);
    await phone.getByRole('radio', { name: 'ACH' }).click();
    await phone.getByPlaceholder('0.00').fill('5');
    const confirm = phone.getByRole('button', { name: /Confirm Payment/ });
    await confirm.scrollIntoViewIfNeeded();
    const box = await confirm.boundingBox();
    assert.ok(box && box.y >= 0 && box.y + box.height <= 667, `Confirm inside the screen after scrolling (y=${box?.y})`);
    await confirm.click();
    await toast(phone, /recorded via ACH/);
    await shot(phone, 'types-06-pay-vendor-short-phone');
    assert.deepEqual(phone.problems, []);
  } finally {
    await phone.context().close();
  }
});
