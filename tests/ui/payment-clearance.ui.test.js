// Phase 1 in a headless browser: the screens for cheque / wire clearance, driven like a user would.
// Data is set up through the API; every check is made on the page.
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
  srv = await startServer({ name: 'billing_autotest_ui', port: 3798 });
  api = await new Api(srv.url).login(ADMIN.email, ADMIN.password);
  prod = await fx.product(api, { name: 'Swisher Sweets UI', price: 25, quantity: 5000 });
  acme = await fx.customer(api, { name: 'Acme Wholesale UI' });
  browser = await launch();
  page = await newPage(browser);
  await loginUI(page, srv.url, ADMIN.email, ADMIN.password);
});

after(async () => {
  await browser?.close();
  await srv?.stop();
});

const go = (path) => page.goto(`${srv.url}${path}`);
const cheque = (amount, number) => ({ check: amount, checkNumber: number });
const noProblems = () => assert.deepEqual(page.problems, [], 'no console errors or page errors');

test('New Invoice: a cheque payment is shown as pending and the invoice stays unpaid', async () => {
  await go('/admin/invoices/create-invoice');
  await page.getByPlaceholder(/Search saved customers/).fill('Acme Wholesale UI');
  await page.getByRole('button', { name: /Acme Wholesale UI/ }).first().click();
  await page.getByPlaceholder('Search name or scan barcode...').first().fill('Swisher Sweets');
  await page.getByRole('button', { name: /Swisher Sweets UI/ }).first().click();
  await page.getByRole('button', { name: /^Next/ }).click();
  await page.getByLabel('Check amount').fill('25');
  await page.getByLabel('Check number').fill('1049');
  await page.getByLabel('Check bank').fill('TD Bank');
  const footer = page.getByTestId('payment-footer');
  await assert.doesNotReject(footer.getByText(/Pending clearance \(not counted yet\)/).waitFor());
  assert.match(await footer.innerText(), /Payment Status:\s*Pending clearance/);
  await shot(page, '01-new-invoice-cheque');
  await page.getByRole('button', { name: /^Done/ }).click();
  await page.waitForURL(/\/admin\/invoices\/view\//);
  await toast(page, /pending/i);
  await page.getByTestId('invoice-payments').waitFor();
  const body = await page.locator('.invoice-sheet').innerText();
  assert.match(body, /Unpaid/);
  assert.match(body, /Payment received \(pending clearance\): Cheque #1049/);
  assert.match(body, /Balance Due\s*\$25\.00/);
  assert.match(await page.getByText(/Cheque pending \$25\.00 \(#1049\)/).first().innerText(), /Cheque pending/);
  const row = page.getByTestId('invoice-payments').locator('tbody tr').first();
  assert.match(await row.innerText(), /Check[\s\S]*#1049[\s\S]*TD Bank[\s\S]*Pending/);
  await shot(page, '02-invoice-pending');
  noProblems();
});

test('Invoice page: Mark Cleared turns it Paid', async () => {
  const row = page.getByTestId('invoice-payments').locator('tbody tr').first();
  await row.getByRole('button', { name: 'Mark Cleared' }).click();
  const modal = page.getByTestId('clear-modal');
  await modal.getByPlaceholder('e.g. Bank statement 30 Nov').fill('UI test clear');
  await modal.getByRole('button', { name: 'Mark Cleared' }).click();
  await toast(page, /cleared/);
  await page.locator('.invoice-sheet').getByText('Paid', { exact: true }).first().waitFor();
  assert.match(await row.innerText(), /Cleared/);
  assert.doesNotMatch(await page.locator('.invoice-sheet').innerText(), /pending clearance/);
  noProblems();
});

test('Printing hides the payments table but keeps the pending line', async () => {
  const inv = await fx.invoice(api, { customer: acme, product: prod, amount: 100, payment: cheque(40, 'P-1') });
  await go(`/admin/invoices/view/${inv.id}`);
  await page.getByTestId('invoice-payments').waitFor();
  await page.emulateMedia({ media: 'print' });
  try {
    assert.equal(await page.getByTestId('invoice-payments').isVisible(), false, 'payments table is screen only');
    // the compact print copy (Module 7) carries the pending line on paper
    assert.equal(await page.getByTestId('print-pending-line').first().isVisible(), true, 'pending line prints');
    await shot(page, '03-invoice-print');
  } finally {
    await page.emulateMedia({ media: 'screen' });
  }
});

test('Mark as Paid by cheque: bank and cheque date fields, "Record as Pending"', async () => {
  const inv = await fx.invoice(api, { customer: acme, product: prod, amount: 300 });
  await go(`/admin/invoices/view/${inv.id}`);
  await page.getByRole('button', { name: 'Mark as Paid' }).click();
  // Check sits under Bank Account (client's payment types)
  await page.getByRole('radio', { name: 'Bank Account' }).click();
  await page.getByRole('radio', { name: 'Check' }).click();
  await page.getByPlaceholder('e.g. 1049').fill('5501');
  await page.getByPlaceholder('e.g. TD Bank').fill('BMO');
  await page.getByLabel('Date on cheque').fill('2026-11-28');
  await page.getByTestId('pending-note').waitFor();
  await shot(page, '04-mark-paid-cheque');
  await page.getByRole('button', { name: 'Record as Pending' }).click();
  await toast(page, /Pending clearance/);
  await page.getByText(/Cheque pending \$300\.00 \(#5501\)/).first().waitFor();
  const row = page.getByTestId('invoice-payments').locator('tbody tr').first();
  assert.match(await row.innerText(), /BMO/);
  // Cash: no pending note, normal button
  await page.getByRole('button', { name: 'Mark as Paid' }).click();
  await page.getByRole('radio', { name: 'Cash' }).click();
  assert.equal(await page.getByTestId('pending-note').count(), 0);
  await page.getByRole('button', { name: 'Record Payment' }).waitFor();
  await page.getByLabel('Close modal').click();
  noProblems();
});

test('Invoice list: "Has pending payment" tab and badges', async () => {
  await go('/admin/invoices');
  await page.getByRole('tab', { name: 'Has pending payment' }).click();
  await page.waitForURL(/status=pending/);
  // wait for the filtered list itself (the All list may still be on screen for a moment)
  await page.locator('table tbody', { hasText: /Cheque pending \$40\.00 \(#P-1\)/ }).waitFor();
  // wait for it too: reading the table once could catch it mid-refresh (empty)
  await page.locator('table tbody', { hasText: /Cheque pending \$300\.00/ }).waitFor();
  await page.getByRole('tab', { name: 'Partial' }).click();
  await page.waitForURL(/status=partial/);
  await shot(page, '05-invoice-list-pending');
  noProblems();
});

test('Pending Payments: totals, select all, bulk Mark Cleared', async () => {
  const c = await fx.customer(api, { name: 'Bulk Customer UI' });
  await fx.invoice(api, { customer: c, product: prod, amount: 200, payment: cheque(200, 'BULK-1') });
  await fx.invoice(api, { customer: c, product: prod, amount: 150, payment: { wire: 150, wireReference: 'WIRE-9' } });
  await go('/admin/payments/pending');
  await page.getByTestId('pending-table').getByText('BULK-1').waitFor();
  await page.getByPlaceholder(/Search customer, cheque/).fill('Bulk Customer UI');
  await page.getByTestId('pending-table').locator('tbody tr').nth(1).waitFor();
  await page.waitForFunction(() => document.querySelectorAll('[data-testid="pending-table"] tbody tr').length === 2);
  assert.match(await page.getByTestId('pending-total').innerText(), /\$350\.00/);
  await page.getByLabel('Select all').check();
  await shot(page, '06-pending-selected');
  await page.getByRole('button', { name: /Mark selected as Cleared \(2/ }).click();
  await page.getByTestId('clear-modal').getByRole('button', { name: 'Mark Cleared' }).click();
  await toast(page, /2 payments cleared/);
  await page.getByText('No payments waiting to clear').waitFor();
  assert.equal((await fx.balance(api, c.id)).balance, 0);
  noProblems();
});

test('Pending Payments: Mark Bounced with a bounce charge adds it to the customer', async () => {
  const c = await fx.customer(api, { name: 'Bounce Customer UI' });
  await fx.invoice(api, { customer: c, product: prod, amount: 500, payment: cheque(500, 'NSF-7') });
  await go('/admin/payments/pending?search=Bounce%20Customer%20UI');
  const row = page.getByTestId('pending-table').locator('tbody tr', { hasText: 'NSF-7' });
  await row.getByRole('button', { name: 'Mark Bounced' }).click();
  const modal = page.getByTestId('bounce-modal');
  await modal.getByPlaceholder('e.g. Insufficient funds (NSF)').fill('NSF');
  await modal.getByLabel('Bounce charge').fill('25');
  await shot(page, '07-bounce-modal');
  await modal.getByRole('button', { name: 'Mark Bounced' }).click();
  await toast(page, /marked bounced.*bounce charge 25\.00/);
  const bal = await fx.balance(api, c.id);
  assert.equal(bal.balance, 525);
  // customer page: adjustments tab and payment status
  await go(`/admin/customers/${c.id}`);
  await page.getByRole('button', { name: /Adjustments \(1\)/ }).click();
  assert.match(await page.getByTestId('adjustments').innerText(), /Bounce charge PAY_\d+ \(#NSF-7\)[\s\S]*\$25\.00/);
  await page.getByRole('button', { name: /Payment History/ }).click();
  assert.match(await page.locator('table').innerText(), /Bounced[\s\S]*NSF/);
  await page.getByRole('button', { name: /Unpaid Invoices/ }).click();
  await shot(page, '08-customer-after-bounce');
  noProblems();
});

test('Pending Payments: Mark Deposited shows "Pending (deposited …)" here and in Payment History', async () => {
  const c = await fx.customer(api, { name: 'Deposit Customer UI' });
  await fx.invoice(api, { customer: c, product: prod, amount: 300, payment: cheque(300, 'DEP-77') });
  await go('/admin/payments/pending?search=DEP-77');
  const row = page.getByTestId('pending-table').locator('tbody tr', { hasText: 'DEP-77' });
  await row.getByRole('button', { name: 'Mark Deposited' }).click();
  const modal = page.getByTestId('deposit-modal');
  assert.match(await modal.innerText(), /still counts as unpaid/);
  await modal.getByRole('button', { name: 'Mark Deposited' }).click();
  await toast(page, /deposited/);
  await assert.doesNotReject(row.getByTestId('deposited-note').waitFor());
  assert.match(await row.innerText(), /Change deposit date/);
  await go('/admin/payments?search=DEP-77');
  await assert.doesNotReject(page.getByTestId('deposited-note').first().waitFor());
  assert.match(await page.getByTestId('deposited-note').first().innerText(), /\(deposited \d{2} \w{3} \d{4}\)/);
  assert.equal((await fx.balance(api, c.id)).balance, 300, 'still owed');
  noProblems();
});

test('Payment History: status column, status filter and the Cleared / Pending / Bounced split', async () => {
  await go('/admin/payments');
  await page.locator('table tbody td', { hasText: /^PAY_/ }).first().waitFor();
  const totals = await page.getByTestId('history-totals').innerText();
  assert.match(totals, /Cleared: \$[\d,.]+/);
  assert.match(totals, /Bounced: \$500\.00/);
  await page.getByLabel('Payment status').selectOption('pending');
  await page.waitForURL(/status=pending/);
  await page.waitForFunction(() => [...document.querySelectorAll('table tbody tr')].every((tr) => /Pending/.test(tr.innerText)));
  await shot(page, '09-history-pending');
  noProblems();
});

test('Dashboard shows the pending payments card; sidebar has both Payments links', async () => {
  await go('/admin');
  const card = page.getByTestId('dash-pending');
  await card.waitFor();
  assert.match(await card.innerText(), /Pending cheques[\s\S]*\d/);
  await page.getByRole('button', { name: /^Payments/ }).click();
  await page.getByRole('link', { name: 'Pending Payments' }).waitFor();
  await page.getByRole('link', { name: 'Payment History' }).waitFor();
  noProblems();
});

test('Reports: Cheque Register lists cheques with status', async () => {
  await go('/admin/reports');
  await page.getByRole('button', { name: /Cheque Register/ }).click();
  await page.getByText('NSF-7').first().waitFor();
  const text = await page.locator('body').innerText();
  assert.match(text, /BULK-1[\s\S]*cleared/);
  await shot(page, '10-cheque-register');
  noProblems();
});

test('Settings → Payments: untick Check and cheques count as paid at once', async () => {
  await go('/admin/settings/company-settings');
  const box = page.getByTestId('payment-settings');
  await box.getByLabel('Check waits for clearing').waitFor();
  assert.equal(await box.getByLabel('Check waits for clearing').isChecked(), true);
  assert.equal(await box.getByLabel('Wire waits for clearing').isChecked(), true);
  assert.equal(await box.getByLabel('ACH waits for clearing').isChecked(), true);
  await box.getByLabel('Check waits for clearing').uncheck();
  await toast(page, /Payment settings saved/);
  try {
    const inv = await fx.invoice(api, { customer: acme, product: prod, amount: 10, payment: cheque(10, 'NOW') });
    assert.equal(inv.status, 'paid');
    // the invoice screen's payment step follows the setting too
    await go('/admin/invoices/create-invoice');
    await page.getByPlaceholder(/Search saved customers/).fill('Acme Wholesale UI');
    await page.getByRole('button', { name: /Acme Wholesale UI/ }).first().click();
    await page.getByPlaceholder('Search name or scan barcode...').first().fill('Swisher Sweets');
    await page.getByRole('button', { name: /Swisher Sweets UI/ }).first().click();
    await page.getByRole('button', { name: /^Next/ }).click();
    await page.getByLabel('Check amount').fill('25');
    const footer = await page.getByTestId('payment-footer').innerText();
    assert.match(footer, /Paid in Full/);
    assert.doesNotMatch(footer, /Pending clearance/);
    assert.equal(await page.getByText('pending until cleared').count(), 2, 'only Wire and ACH still wait');
  } finally {
    expectStatus(await api.put('/settings/payments', { clearanceMethods: ['check', 'bank_transfer', 'ach'] }), 200, 'restore');
  }
  noProblems();
});

test('A role without Payment clearance sees no Pending Payments page', async () => {
  const staffPage = await newPage(browser);
  try {
    const staff = await fx.staff(api, srv.url, { payment_history: { view: true } });
    await loginUI(staffPage, srv.url, staff.username, staff.password);
    await staffPage.goto(`${srv.url}/admin/payments/pending`);
    await staffPage.waitForURL(/unauthorized/);
    await staffPage.goto(`${srv.url}/admin/payments`);
    await staffPage.getByTestId('history-totals').waitFor();
    // no Mark Cleared / Bounced actions for this role
    assert.equal(await staffPage.getByRole('button', { name: 'Actions' }).count(), 0);
    assert.deepEqual(staffPage.problems, []);
  } finally {
    await staffPage.context().close();
  }
});

test('Pending Payments fits a phone screen', async () => {
  const phone = await newPage(browser, { viewport: { width: 390, height: 844 } });
  try {
    await loginUI(phone, srv.url, ADMIN.email, ADMIN.password);
    await phone.goto(`${srv.url}/admin/payments/pending`);
    await phone.getByTestId('pending-total').waitFor();
    const overflow = await phone.evaluate(() => document.documentElement.scrollWidth - document.documentElement.clientWidth);
    assert.ok(overflow <= 1, `page scrolls sideways by ${overflow}px`);
    await shot(phone, '11-pending-phone');
    assert.deepEqual(phone.problems, []);
  } finally {
    await phone.context().close();
  }
});
