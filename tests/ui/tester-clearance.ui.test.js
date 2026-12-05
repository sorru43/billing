// Independent QA for Phase 1 screens. Own database and port: billing_autotest_qa_ui on 3796.
// Tests named "BUG:" are expected to fail until fixed.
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
  srv = await startServer({ name: 'billing_autotest_qa_ui', port: 3796 });
  api = await new Api(srv.url).login(ADMIN.email, ADMIN.password);
  prod = await fx.product(api, { name: 'QA Widget UI', price: 100, quantity: 5000 });
  acme = await fx.customer(api, { name: 'QA Acme UI' });
  browser = await launch();
  page = await newPage(browser);
  await loginUI(page, srv.url, ADMIN.email, ADMIN.password);
});

after(async () => {
  await browser?.close();
  await srv?.stop();
});

const go = (p, pg = page) => pg.goto(`${srv.url}${p}`);
const cheque = (amount, number) => ({ check: amount, checkNumber: number });
const noProblems = (pg = page) => assert.deepEqual(pg.problems, [], 'no console errors or page errors');
const overflowX = (pg) => pg.evaluate(() => document.documentElement.scrollWidth - document.documentElement.clientWidth);

// New Invoice up to the payment step: a saved customer (picked) or a walk-in name, one QA Widget ($100).
async function toPaymentStep(pg, { customer, walkIn }) {
  await go('/admin/invoices/create-invoice', pg);
  if (customer) {
    await pg.getByPlaceholder(/Search saved customers/).fill(customer.name);
    await pg.getByRole('button', { name: new RegExp(customer.name) }).first().click();
  } else {
    await pg.getByPlaceholder('Customer name *').fill(walkIn);
  }
  await pg.getByPlaceholder('Search name or scan barcode...').first().fill('QA Widget');
  await pg.getByRole('button', { name: /QA Widget UI/ }).first().click();
  await pg.getByRole('button', { name: /^Next/ }).click();
  await pg.getByTestId('payment-footer').waitFor();
}
const boxOf = (pg, label) => pg.locator('div.rounded-lg', { has: pg.getByLabel(label) }).last();

test('BUG: typing a cheque amount, then "Full" on the Check box, saves the typed amount, not the one shown', async () => {
  await toPaymentStep(page, { customer: acme });
  await page.getByLabel('Check amount').fill('30');
  await page.getByLabel('Check number').fill('FULL-1');
  await boxOf(page, 'Check amount').getByRole('button', { name: /^Full/ }).click();
  const shown = await page.getByLabel('Check amount').inputValue();
  assert.equal(shown, '100', 'the box now shows the full amount');
  assert.match(await page.getByTestId('payment-footer').innerText(), /Pending clearance \(not counted yet\):\s*\$100\.00/);
  await shot(page, 'qa-01-full-check');
  await page.getByRole('button', { name: /^Done/ }).click();
  await page.waitForURL(/\/admin\/invoices\/view\//);
  const id = page.url().split('/').pop();
  const inv = await fx.getInvoice(api, id);
  assert.equal(inv.pendingAmount, 100, `screen showed a $100.00 cheque, server recorded ${inv.pendingAmount}`);
});

test('New Invoice, walk-in, mixed methods: cash + cheque + Zelle + wire', async () => {
  await toPaymentStep(page, { walkIn: 'QA Walk Mixed' });
  await page.getByLabel('Cash amount').fill('20');
  await page.getByLabel('Check amount').fill('30');
  await page.getByLabel('Check number').fill('MIX-1');
  await page.getByLabel('Zelle amount').fill('10');
  await page.getByLabel('Wire amount').fill('40');
  await page.getByLabel('Wire reference').fill('W-MIX');
  const footer = await page.getByTestId('payment-footer').innerText();
  assert.match(footer, /Total Paid:\s*\$100\.00/);
  assert.match(footer, /Pending clearance \(not counted yet\):\s*\$70\.00/);
  assert.match(footer, /Balance Due:\s*\$70\.00/);
  assert.match(footer, /Payment Status:\s*Pending clearance/);
  await page.getByRole('button', { name: /^Done/ }).click();
  await page.waitForURL(/\/admin\/invoices\/view\//);
  const inv = await fx.getInvoice(api, page.url().split('/').pop());
  assert.equal(inv.paidAmount, 30);
  assert.equal(inv.pendingAmount, 70);
  assert.equal(inv.status, 'partial');
  await page.getByText(/Payments pending \$70\.00/).first().waitFor();
  const rows = await page.getByTestId('invoice-payments').locator('tbody tr').allInnerTexts();
  assert.equal(rows.length, 4);
  noProblems();
});

test('Walk-in Mark as Paid with a cheque already pending: says how much more fits, records only that', async () => {
  const w = await fx.invoice(api, { walkInName: 'QA Walk Cap', product: prod, amount: 100, payment: cheque(60, 'CAP-1') });
  await go(`/admin/invoices/view/${w.id}`);
  await page.getByRole('button', { name: 'Mark as Paid' }).click();
  await page.getByText(/already pending clearance on this invoice, so at most \$40\.00 more/).waitFor();
  await page.getByRole('button', { name: 'Record Payment' }).click();
  const msg = await toast(page, /Payment of/);
  assert.match(msg, /\$40\.00/);
  const inv = await fx.getInvoice(api, w.id);
  assert.equal(inv.paidAmount, 40);
  assert.equal(inv.pendingAmount, 60);
  noProblems();
});

test('Admin bounces a cleared cheque from the invoice page: warning shown, invoice reopens, red badge', async () => {
  const inv = await fx.invoice(api, { customer: acme, product: prod, amount: 100, payment: cheque(100, 'CLR-B') });
  const p = (await fx.getInvoice(api, inv.id)).payments[0];
  expectStatus(await api.post(`/payments/${p.id}/clear`, {}), 200, 'clear');
  await go(`/admin/invoices/view/${inv.id}`);
  const row = page.getByTestId('invoice-payments').locator('tbody tr').first();
  await row.getByRole('button', { name: 'Mark Bounced (Admin)' }).click();
  const modal = page.getByTestId('bounce-modal');
  await modal.getByText(/already cleared\. It will be taken back/).waitFor();
  await modal.getByRole('button', { name: 'Mark Bounced' }).click();
  await toast(page, /marked bounced/);
  await page.getByText(/Cheque bounced #CLR-B/).first().waitFor();
  assert.equal((await fx.getInvoice(api, inv.id)).status, 'unpaid');
  assert.equal(await row.getByRole('button').count(), 0, 'a bounced payment has no actions');
  noProblems();
});

test('Staff with Payment clearance edit (not admin) on the invoice page: pending row has actions, cleared row none', async () => {
  const staffApi = await fx.staff(api, srv.url, {
    invoices: { view: true }, invoices_unpaid: { view: true, edit: true }, invoices_paid: { view: true }, invoice_history: { view: true },
    payment_clearance: { view: true, edit: true },
  });
  const inv = await fx.invoice(api, { customer: acme, product: prod, amount: 300 });
  for (const ref of ['ST-1', 'ST-2']) {
    expectStatus(await api.patch(`/invoices/${inv.id}/status`, { status: 'paid', amount: 100, paymentMethod: 'check', reference: ref }), 200, 'pay');
  }
  const pays = (await fx.getInvoice(api, inv.id)).payments;
  expectStatus(await api.post(`/payments/${pays.find((x) => x.reference === 'ST-1').id}/clear`, {}), 200, 'clear');
  const sp = await newPage(browser);
  try {
    await loginUI(sp, srv.url, staffApi.username, staffApi.password);
    await go(`/admin/invoices/view/${inv.id}`, sp);
    const table = sp.getByTestId('invoice-payments');
    await table.waitFor();
    const cleared = table.locator('tbody tr', { hasText: 'ST-1' });
    const pending = table.locator('tbody tr', { hasText: 'ST-2' });
    assert.equal(await cleared.getByRole('button').count(), 0, 'staff cannot take back a cleared payment');
    assert.deepEqual((await pending.getByRole('button').allInnerTexts()).map((s) => s.trim()), ['Mark Cleared', 'Mark Deposited', 'Mark Bounced', 'Cancel Payment']);
    await pending.getByRole('button', { name: 'Mark Cleared' }).click();
    await sp.getByTestId('clear-modal').getByRole('button', { name: 'Mark Cleared' }).click();
    await toast(sp, /cleared/);
    assert.equal(await pending.getByRole('button').count(), 0);
    assert.equal((await fx.getInvoice(api, inv.id)).paidAmount, 200);
    noProblems(sp);
  } finally {
    await sp.context().close();
  }
});

test('Pending Payments: older-than filter and date range', async () => {
  const c = await fx.customer(api, { name: 'QA Filter UI' });
  const old = await fx.invoice(api, { customer: c, product: prod, amount: 100, payment: cheque(100, 'OLD-9') });
  await fx.invoice(api, { customer: c, product: prod, amount: 100, payment: cheque(100, 'NEW-1') });
  const oldPay = (await fx.getInvoice(api, old.id)).payments[0];
  await srv.db.query(`UPDATE customer_payments SET payment_date = CURRENT_DATE - 20 WHERE id = $1`, [oldPay.id]);
  await go('/admin/payments/pending?search=QA%20Filter%20UI');
  await page.getByTestId('pending-table').getByText('NEW-1').waitFor();
  await page.getByLabel('Pending for').selectOption('14');
  await page.waitForURL(/olderThan=14/);
  await page.waitForFunction(() => !document.querySelector('[data-testid="pending-table"]').innerText.includes('NEW-1'));
  assert.match(await page.getByTestId('pending-table').innerText(), /OLD-9[\s\S]*20/);
  assert.match(await page.getByTestId('pending-total').innerText(), /\$100\.00/);
  noProblems();
});

test('Phone width (375px): payment step, invoice page, history, invoices list, settings and dashboard do not scroll sideways', async () => {
  const phone = await newPage(browser, { viewport: { width: 375, height: 812 } });
  try {
    await loginUI(phone, srv.url, ADMIN.email, ADMIN.password);
    const inv = await fx.invoice(api, { customer: acme, product: prod, amount: 100, payment: { cash: 10, check: 50, checkNumber: 'PHONE-LONG-REFERENCE-0000001', checkBank: 'A Very Long Bank Name Of Somewhere' } });
    const bad = [];
    for (const [name, path, ready] of [
      ['invoice page', `/admin/invoices/view/${inv.id}`, 'invoice-payments'],
      ['payment history', '/admin/payments', 'history-totals'],
      ['pending', '/admin/payments/pending', 'pending-total'],
      ['settings', '/admin/settings/company-settings', 'payment-settings'],
      ['dashboard', '/admin', 'dash-pending'],
    ]) {
      await go(path, phone);
      await phone.getByTestId(ready).waitFor();
      const o = await overflowX(phone);
      if (o > 1) bad.push(`${name}: ${o}px`);
      await shot(phone, `qa-phone-${name.replace(/\s+/g, '-')}`);
    }
    await go('/admin/invoices', phone);
    await phone.getByRole('tab', { name: 'Has pending payment' }).waitFor();
    if ((await overflowX(phone)) > 1) bad.push(`invoices list: ${await overflowX(phone)}px`);
    await shot(phone, 'qa-phone-invoices');
    // The product picker's result list is hard to reach at 375px (pre-existing, items step), so reach the
    // payment step at desktop width and then narrow the window.
    await phone.setViewportSize({ width: 1366, height: 900 });
    await toPaymentStep(phone, { customer: acme });
    await phone.getByLabel('Check amount').fill('40');
    await phone.setViewportSize({ width: 375, height: 812 });
    await phone.waitForTimeout(300);
    if ((await overflowX(phone)) > 1) bad.push(`payment step: ${await overflowX(phone)}px`);
    await shot(phone, 'qa-phone-payment-step');
    assert.deepEqual(bad, [], 'pages that scroll sideways');
    noProblems(phone);
  } finally {
    await phone.context().close();
  }
});

test('French: the Phase 1 screens show French labels', async () => {
  const fr = await newPage(browser);
  try {
    await fr.addInitScript(() => localStorage.setItem('billing_lang', 'fr'));
    await loginUI(fr, srv.url, ADMIN.email, ADMIN.password);
    await go('/admin/payments/pending', fr);
    await fr.getByTestId('pending-total').waitFor();
    const pend = await fr.locator('main, body').first().innerText();
    assert.match(pend, /En attente de la banque/);
    assert.doesNotMatch(pend, /Waiting for the bank|Days Pending|Mark Cleared|Mark Bounced/);
    const inv = await fx.invoice(api, { customer: acme, product: prod, amount: 100, payment: cheque(100, 'FR-1') });
    await go(`/admin/invoices/view/${inv.id}`, fr);
    await fr.getByTestId('invoice-payments').waitFor();
    const view = await fr.locator('body').innerText();
    assert.match(view, /Paiements sur cette facture/);
    assert.doesNotMatch(view, /Payments on this invoice|Payment received \(pending clearance\)|Mark Cleared/);
    await shot(fr, 'qa-fr-invoice');
    noProblems(fr);
  } finally {
    await fr.context().close();
  }
});

// Screens that are translated (Pending Payments, Payment History) have French for every new Phase 1 label.
// Settings, the Mark as Paid / Update Balance popups and Reports have never been translated (every label on them
// is English), so their new labels stay English with the rest of the screen rather than mixing two languages.
test('French: new Phase 1 labels on the translated payment screens', async () => {
  const fr = await newPage(browser);
  try {
    await fr.addInitScript(() => localStorage.setItem('billing_lang', 'fr'));
    await loginUI(fr, srv.url, ADMIN.email, ADMIN.password);
    const english = [];
    await go('/admin/payments/pending', fr);
    await fr.getByTestId('pending-table').waitFor();
    if (await fr.getByPlaceholder(/Search customer, cheque/).count()) english.push('Pending Payments: search placeholder');
    await go('/admin/payments', fr);
    await fr.getByTestId('history-totals').waitFor();
    const head = await fr.locator('table thead').innerText();
    for (const w of ['Reference / Notes', 'Recorded By', 'Invoice', 'Status', 'Customer']) if (head.includes(w)) english.push(`Payment History header "${w}"`);
    if (await fr.getByPlaceholder(/Search payment #/).count()) english.push('Payment History: search placeholder');
    if (/total \(cleared \+ pending\)/.test(await fr.getByTestId('history-totals').innerText())) english.push('Payment History: total label');
    await shot(fr, 'qa-fr-payments');
    assert.deepEqual(english, [], 'English text left on French screens');
    noProblems(fr);
  } finally {
    await fr.context().close();
  }
});

// ---- Round 2 -------------------------------------------------------------------------------------

test('BUG: Reports → Unpaid with a date range shows an error instead of the report', async () => {
  const c = await fx.customer(api, { name: 'QA Unpaid Dates UI' });
  const inv = await fx.invoice(api, { customer: c, product: prod, amount: 100, payment: cheque(100, 'UD-1') });
  const p = (await fx.getInvoice(api, inv.id)).payments[0];
  expectStatus(await api.post(`/payments/${p.id}/bounce`, { bounceCharge: 5 }), 200, 'bounce with charge');
  await go('/admin/reports');
  await page.getByRole('button', { name: /Unpaid/ }).first().click();
  await page.getByText(/INV_\d+/).first().waitFor();
  const from = new Date(Date.now() - 30 * 864e5).toLocaleDateString('en-CA');
  await page.locator('#r-from').fill(from);
  await page.waitForTimeout(1500);
  const errToast = await page.locator('.Toastify__toast--error').count();
  const body = await page.locator('body').innerText();
  await shot(page, 'qa-r2-unpaid-dates');
  assert.equal(errToast, 0, 'an error toast appeared');
  assert.match(body, /ADJ_\d+/, 'the report lists the bounce charge with a date range set');
});

test('Pending Payments: Cancel offered per row; ticked rows that leave the list are dropped from the selection', async () => {
  const c = await fx.customer(api, { name: 'QA Pick UI' });
  await fx.invoice(api, { customer: c, product: prod, amount: 100, payment: cheque(100, 'PK-CHQ') });
  await fx.invoice(api, { customer: c, product: prod, amount: 100, payment: { wire: 100, wireReference: 'PK-WIRE' } });
  await go('/admin/payments/pending?search=QA%20Pick%20UI');
  const table = page.getByTestId('pending-table');
  await table.getByText('PK-WIRE').waitFor();
  const row = table.locator('tbody tr', { hasText: 'PK-CHQ' });
  assert.deepEqual((await row.getByRole('button').allInnerTexts()).map((s) => s.trim()), ['Mark Cleared', 'Mark Deposited', 'Mark Bounced', 'Cancel Payment']);
  await page.getByLabel('Select all').check();
  await page.getByRole('button', { name: /Mark selected as Cleared \(2/ }).waitFor();
  await page.getByLabel('Payment method').selectOption('bank_transfer');
  await page.waitForURL(/method=bank_transfer/);
  await page.waitForFunction(() => !document.querySelector('[data-testid="pending-table"]').innerText.includes('PK-CHQ'));
  await page.getByRole('button', { name: /Mark selected as Cleared \(1/ }).waitFor();
  noProblems();
});

test('New Invoice: the cheque date has a visible label; a long reference is shortened in the badge', async () => {
  await toPaymentStep(page, { customer: acme });
  await page.getByLabel('Check amount').fill('100');
  const box = boxOf(page, 'Check amount');
  assert.match(await box.innerText(), /Cheque Date|Date on cheque/i);
  await page.getByLabel('Check number').fill('ABCDEFGHIJKLMNOPQRSTUVWXYZ-0123');
  await page.getByRole('button', { name: /^Done/ }).click();
  await page.waitForURL(/\/admin\/invoices\/view\//);
  const badge = page.getByText(/Cheque pending \$100\.00/).first();
  await badge.waitFor();
  const t = await badge.innerText();
  assert.ok(!t.includes('ABCDEFGHIJKLMNOPQRSTUVWXYZ-0123'), `badge shows the whole reference: ${t}`);
  noProblems();
});

test('Payment History: total says it covers cleared + pending and leaves bounced out', async () => {
  await go('/admin/payments');
  const totals = page.getByTestId('history-totals');
  await totals.waitFor();
  const txt = await totals.innerText();
  assert.match(txt, /cleared \+ pending/i);
  noProblems();
});

test('Reports → Unpaid on screen: from + until keep a new adjustment and drop an old one', async () => {
  const c = await fx.customer(api, { name: 'QA Unpaid Range UI' });
  const chargeOn = async (days, ref) => {
    const d = new Date(Date.now() - days * 864e5).toLocaleDateString('en-CA');
    const inv = await fx.invoice(api, { customer: c, product: prod, amount: 10, invoiceDate: d, payment: cheque(10, ref) });
    const p = (await fx.getInvoice(api, inv.id)).payments[0];
    return expectStatus(await api.post(`/payments/${p.id}/bounce`, { bouncedAt: d, bounceCharge: 3 }), 200, 'bounce').data.charge.number;
  };
  const oldAdj = await chargeOn(40, 'R-OLD');
  const newAdj = await chargeOn(2, 'R-NEW');
  await go('/admin/reports');
  await page.getByRole('button', { name: /Unpaid/ }).first().click();
  await page.getByText(oldAdj).first().waitFor();
  const day = (n) => new Date(Date.now() - n * 864e5).toLocaleDateString('en-CA');
  await page.locator('#r-from').fill(day(10));
  await page.locator('#r-until').fill(day(0));
  await page.waitForFunction((n) => !document.body.innerText.includes(n), oldAdj);
  await page.getByText(newAdj).first().waitFor();
  assert.equal(await page.locator('.Toastify__toast--error').count(), 0);
  assert.match(await page.locator('body').innerText(), /Other Amounts Owed/i);
  await shot(page, 'qa-r3-unpaid-range');
  noProblems();
});
