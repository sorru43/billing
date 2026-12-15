// Independent QA in a headless browser: the client's payment types (Cash | Bank Account → Check / Zelle /
// Wire / ACH | Credit / Debit | Other) on every payment screen. Own database and port:
// billing_autotest_qa_types_ui on 3788.
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { startServer, Api, ADMIN, expectStatus, today } from '../lib/harness.js';
import * as fx from '../lib/fixtures.js';
import { launch, newPage, loginUI, shot, toast } from '../lib/browser.js';

let srv;
let api;
let browser;
let page;
let prod;
// what the receivings buy: its cost follows them, which would put prod's invoices below the minimum price
let bought;
let cust;

before(async () => {
  srv = await startServer({ name: 'billing_autotest_qa_types_ui', port: 3788 });
  api = await new Api(srv.url).login(ADMIN.email, ADMIN.password);
  prod = await fx.product(api, { name: 'QA Types Widget', price: 40, quantity: 5000 });
  bought = await fx.product(api, { name: 'QA Types Bought Part', price: 40, quantity: 0 });
  cust = await fx.customer(api, { name: 'QA Types Buyer' });
  browser = await launch();
  page = await newPage(browser);
  await loginUI(page, srv.url, ADMIN.email, ADMIN.password);
});

after(async () => {
  await browser?.close();
  await srv?.stop();
});

const go = (path) => page.goto(`${srv.url}${path}`);
const noProblems = (p = page) => assert.deepEqual(p.problems, [], 'no console errors or page errors');
const radio = (name, p = page) => p.getByRole('radio', { name, exact: true });
const checked = async (name, p = page) => (await radio(name, p).getAttribute('aria-checked')) === 'true';
const modal = (p = page) => p.locator('form').filter({ has: p.getByRole('radiogroup', { name: 'Payment method' }) });
// the reference label shown right now, from the field that holds the method's reference input
const refLabel = async (p = page) => {
  const f = modal(p).locator('label', { has: p.locator('input[type="text"]') }).first();
  return (await f.count()) ? (await f.innerText()).split('\n')[0].trim() : null;
};
const noOverflow = async (p) => p.evaluate(() => document.documentElement.scrollWidth - document.documentElement.clientWidth);
const paysOf = async (invoiceId) => (await fx.getInvoice(api, invoiceId)).payments;

async function openNewInvoicePayment({ customer = true, qty = 1 } = {}) {
  await go('/admin/invoices/create-invoice');
  if (customer) {
    await page.getByPlaceholder(/Search saved customers/).fill('QA Types Buyer');
    await page.getByRole('button', { name: /QA Types Buyer/ }).first().click();
  } else {
    await page.getByPlaceholder('Customer name *').fill('QA Walk-in UI');
  }
  await page.getByPlaceholder('Search name or scan barcode...').first().fill('QA Types Widget');
  await page.getByRole('button', { name: /QA Types Widget/ }).first().click();
  if (qty !== 1) await page.locator('input[type="number"]').first().fill(String(qty));
  await page.getByRole('button', { name: /^(Next|Suivant)/ }).click();
  await page.getByRole('group', { name: 'Bank Account' }).waitFor();
}

test('Mark as Paid picker: every switch shows the right reference field, extras, note and button', async () => {
  const inv = await fx.invoice(api, { customer: cust, product: prod, amount: 120 });
  await go(`/admin/invoices/view/${inv.id}`);
  await page.getByRole('button', { name: 'Mark as Paid' }).click();
  const m = modal();
  await m.waitFor();
  // Cash: no reference, no note, plain button
  assert.equal(await checked('Cash'), true);
  assert.equal(await page.getByTestId('bank-types').count(), 0);
  assert.equal(await page.getByTestId('pending-note').count(), 0);
  await m.getByRole('button', { name: 'Record Payment' }).waitFor();

  const expect = {
    Check: { ref: 'Check Number', ph: 'e.g. 1049', cheque: true, note: /Check payments stay pending/ },
    Zelle: { ref: 'Zelle Confirmation #', ph: 'e.g. ZL-55210', cheque: false, note: null },
    Wire: { ref: 'Wire Reference #', ph: 'e.g. WIRE-884920', cheque: false, note: /Wire payments stay pending/ },
    ACH: { ref: 'ACH Reference / Trace #', ph: 'e.g. ACH-20931', cheque: false, note: /ACH payments stay pending/ },
  };
  await radio('Bank Account').click();
  assert.equal(await checked('Bank Account'), true);
  for (const t of Object.keys(expect)) assert.equal(await checked(t), false, `${t} not picked yet`);
  assert.equal(await page.getByTestId('pending-note').count(), 0, 'no note before a type is picked');
  for (const [type, e] of Object.entries(expect)) {
    await radio(type).click();
    assert.equal(await checked(type), true, type);
    assert.equal(await checked('Bank Account'), true, `${type}: Bank Account stays lit`);
    assert.equal(await page.getByPlaceholder(e.ph).count(), 1, `${type}: placeholder ${e.ph}`);
    assert.equal(await m.getByText(e.ref, { exact: true }).count(), 1, `${type}: label ${e.ref}`);
    assert.equal(await page.getByPlaceholder('e.g. TD Bank').count(), e.cheque ? 1 : 0, `${type}: bank field`);
    assert.equal(await page.getByLabel('Date on check').count(), e.cheque ? 1 : 0, `${type}: cheque date`);
    if (e.note) await page.getByTestId('pending-note').getByText(e.note).waitFor();
    else assert.equal(await page.getByTestId('pending-note').count(), 0, `${type}: no pending note`);
    await m.getByRole('button', { name: e.note ? 'Record as Pending' : 'Record Payment' }).waitFor();
  }
  // clicking Bank Account again while ACH is picked keeps ACH
  await radio('Bank Account').click();
  assert.equal(await checked('ACH'), true);
  // Card and Other close the bank types
  await radio('Credit / Debit').click();
  assert.equal(await page.getByTestId('bank-types').count(), 0);
  assert.equal(await page.getByPlaceholder('e.g. Auth #8832').count(), 1);
  await m.getByRole('button', { name: 'Record Payment' }).waitFor();
  await radio('Other').click();
  assert.equal(await page.getByPlaceholder('What was it paid with?').count(), 1);
  // back to Bank Account: asks for the type again
  await radio('Bank Account').click();
  await page.getByText('Bank account type: pick one').waitFor();
  await m.getByRole('button', { name: 'Record Payment' }).click();
  await page.getByText('Choose the bank account type: Check, Zelle, Wire or ACH').waitFor();
  assert.equal((await paysOf(inv.id)).length, 0, 'nothing saved');
  // choosing Cash also clears the message
  await radio('Cash').click();
  assert.equal(await page.getByText('Choose the bank account type').count(), 0);
  await page.getByLabel('Close modal').click();
  noProblems();
});

test('Mark as Paid: cheque bank typed, then switched to ACH: saved as ACH without the check bank', async () => {
  const inv = await fx.invoice(api, { customer: cust, product: prod, amount: 80 });
  await go(`/admin/invoices/view/${inv.id}`);
  await page.getByRole('button', { name: 'Mark as Paid' }).click();
  await radio('Bank Account').click();
  await radio('Check').click();
  await page.getByPlaceholder('e.g. TD Bank').fill('Wells');
  await radio('ACH').click();
  await page.getByPlaceholder('e.g. ACH-20931').fill('ACH-SW-1');
  await modal().getByRole('button', { name: 'Record as Pending' }).click();
  await toast(page, /Pending clearance/);
  await page.getByText(/ACH pending \$80\.00 \(#ACH-SW-1\)/).first().waitFor();
  const [p] = await paysOf(inv.id);
  assert.equal(p.method, 'ach');
  assert.equal(p.bankName, '', 'the check bank is not saved on an ACH');
  assert.equal(p.status, 'pending');
  // print line and payments table
  assert.match(await page.locator('.invoice-sheet').innerText(), /Payment received \(pending clearance\): ACH #ACH-SW-1/);
  assert.match(await page.getByTestId('invoice-payments').locator('tbody tr').first().innerText(), /ACH[\s\S]*#ACH-SW-1[\s\S]*Pending/);
  noProblems();
});

test('ACH on the invoice page: Mark Bounced → red "ACH bounced" badge; invoice owed again', async () => {
  const row = page.getByTestId('invoice-payments').locator('tbody tr').first();
  await row.getByRole('button', { name: 'Mark Bounced' }).click();
  const bm = page.getByTestId('bounce-modal');
  await bm.waitFor();
  assert.match(await bm.innerText(), /ACH/);
  await bm.getByPlaceholder('e.g. Insufficient funds (NSF)').fill('R01');
  await bm.getByRole('button', { name: 'Mark Bounced' }).click();
  await toast(page, /bounced/);
  await page.getByText(/ACH bounced #ACH-SW-1/).first().waitFor();
  assert.match(await row.innerText(), /Bounced/);
  noProblems();
});

test('keyboard only: Tab to Bank Account, Enter, Tab to ACH, Space picks it', async () => {
  const inv = await fx.invoice(api, { customer: cust, product: prod, amount: 40 });
  await go(`/admin/invoices/view/${inv.id}`);
  await page.getByRole('button', { name: 'Mark as Paid' }).click();
  await radio('Cash').focus();
  await page.keyboard.press('Tab');
  assert.equal(await page.evaluate(() => document.activeElement?.innerText.trim()), 'Bank Account');
  await page.keyboard.press('Enter');
  await page.getByTestId('bank-types').waitFor();
  assert.equal(await page.evaluate(() => document.activeElement?.innerText.trim()), 'Bank Account', 'focus stays on Bank Account');
  // Credit / Debit, Other, Check, Zelle, Wire, ACH
  for (let i = 0; i < 6; i++) await page.keyboard.press('Tab');
  assert.equal(await page.evaluate(() => document.activeElement?.innerText.trim()), 'ACH');
  await page.keyboard.press('Space');
  assert.equal(await checked('ACH'), true);
  await page.getByTestId('pending-note').getByText(/ACH payments/).waitFor();
  await page.getByLabel('Close modal').click();
  noProblems();
});

test('Receive Payment (customer list): Bank Account needs a type; ACH with no invoice is pending and listed as ACH', async () => {
  const c = await fx.customer(api, { name: 'QA Receive ACH' });
  await fx.invoice(api, { customer: c, product: prod, amount: 90 });
  await go('/admin/customers?search=QA%20Receive%20ACH');
  await page.getByRole('row', { name: /QA Receive ACH/ }).getByRole('button', { name: /Receive Payment|Update Balance/ }).first().click();
  const m = modal();
  await m.waitFor();
  await m.getByPlaceholder('0.00').fill('90');
  await radio('Bank Account').click();
  await m.getByRole('button', { name: /^Record Payment/ }).click();
  await page.getByText('Choose the bank account type: Check, Zelle, Wire or ACH').waitFor();
  assert.equal((await fx.balance(api, c.id)).pending, 0, 'nothing saved');
  await radio('ACH').click();
  assert.equal(await page.getByText('Choose the bank account type').count(), 0, 'message gone once a type is picked');
  await m.getByPlaceholder('e.g. ACH-20931').fill('RCV-ACH-1');
  await m.getByRole('button', { name: 'Record as Pending ($90.00)' }).click();
  await toast(page, /Pending clearance/);
  const bal = await fx.balance(api, c.id);
  assert.equal(bal.pending, 90);
  assert.equal(bal.balance, 90);
  await go(`/admin/customers/${c.id}`);
  await page.getByRole('button', { name: /^Payment History \(/ }).click();
  const row = page.locator('tbody tr', { hasText: '#RCV-ACH-1' });
  await row.waitFor();
  assert.match(await row.innerText(), /ACH[\s\S]*Pending/);
  noProblems();
});

test('customer page "Mark Paid" on one invoice by Zelle: counted at once, not pending', async () => {
  const c = await fx.customer(api, { name: 'QA Zelle Now' });
  const inv = await fx.invoice(api, { customer: c, product: prod, amount: 55 });
  await go(`/admin/customers/${c.id}`);
  await page.getByRole('button', { name: 'Mark Paid' }).first().click();
  await radio('Bank Account').click();
  await radio('Zelle').click();
  assert.equal(await page.getByTestId('pending-note').count(), 0);
  await page.getByPlaceholder('e.g. ZL-55210').fill('ZL-UI-9');
  await modal().getByRole('button', { name: 'Record Payment' }).click();
  await toast(page, /recorded/);
  const after = await fx.getInvoice(api, inv.id);
  assert.equal(after.status, 'paid');
  assert.equal(after.payments[0].method, 'zelle');
  noProblems();
});

test('Pay Vendor: opens on Check, Bank Account without a type is refused, Wire then shows as "Wire"', async () => {
  const v = expectStatus(await api.post('/vendors', { name: 'QA Types Vendor' }), 201, 'vendor').data;
  expectStatus(await api.post('/receivings', {
    vendorId: v.id, vendorName: v.name, receivedDate: today(), priceRule: 'none', items: [{ productId: bought.id, quantity: 1, cost: 300 }],
  }), 201, 'receiving');
  await go(`/admin/vendors/${v.id}`);
  await page.getByRole('button', { name: /^Pay Vendor/ }).click();
  assert.equal(await checked('Check'), true);
  assert.equal(await checked('Bank Account'), true);
  await page.getByText('Check Number').waitFor();
  await radio('Cash').click();
  assert.equal(await page.getByTestId('bank-types').count(), 0);
  await page.getByText('Reference / Memo').waitFor();
  await radio('Bank Account').click();
  await page.getByText('Bank account type: pick one').waitFor();
  await page.getByPlaceholder('0.00').fill('100');
  await page.getByRole('button', { name: /Confirm Payment/ }).click();
  await toast(page, /Choose the bank account type: Check, Zelle, Wire or ACH/);
  assert.equal(expectStatus(await api.get(`/vendors/${v.id}/statement`), 200, 'st').data.payments.length, 0, 'nothing saved');
  await radio('Wire').click();
  await page.getByText('Wire Reference #').waitFor();
  await page.getByPlaceholder('e.g. WIRE-884920').fill('VW-1');
  await shot(page, 'qa-types-pay-vendor-wire');
  await page.getByRole('button', { name: /Confirm Payment/ }).click();
  await toast(page, /recorded via Wire/);
  await page.getByRole('button', { name: /^Payments \(/ }).click();
  const row = page.locator('tbody tr', { hasText: 'VW-1' });
  await row.waitFor();
  assert.match(await row.innerText(), /\bWire\b/);
  noProblems();
});

test('Pay one receiving from the vendor page by ACH: history says "ACH"', async () => {
  await page.getByRole('button', { name: /^Pending \(/ }).first().click();
  await page.getByRole('button', { name: 'Pay', exact: true }).first().click();
  await radio('ACH').click();
  await page.getByPlaceholder('e.g. ACH-20931').fill('VR-ACH');
  await page.getByRole('button', { name: /Confirm Payment/ }).click();
  await toast(page, /recorded via ACH/);
  await page.getByRole('button', { name: /^Payments \(/ }).click();
  const row = page.locator('tbody tr', { hasText: 'VR-ACH' });
  await row.waitFor();
  assert.match(await row.innerText(), /\bACH\b/);
  noProblems();
});

test('New Invoice (walk-in): cash + ACH "Full" fills the rest; footer shows it pending; saved as ACH', async () => {
  await openNewInvoicePayment({ customer: false, qty: 3 });
  await page.getByLabel('Cash amount').fill('20');
  const achBox = page.getByRole('group', { name: 'Bank Account' }).locator('div', { has: page.getByLabel('ACH amount') }).filter({ hasText: 'ACH' }).last();
  await achBox.getByRole('button', { name: /Full/ }).click();
  assert.equal(await page.getByLabel('ACH amount').inputValue(), '100');
  await page.getByLabel('ACH reference').fill('WALK-ACH');
  const footer = page.getByTestId('payment-footer');
  assert.match(await footer.innerText(), /Total Paid:\s*\$120\.00/);
  assert.match(await footer.innerText(), /Pending clearance \(not counted yet\):\s*\$100\.00/);
  assert.match(await footer.innerText(), /Balance Due:\s*\$100\.00/);
  assert.match(await footer.innerText(), /Payment Status:\s*Pending clearance/);
  // only Check, Wire and ACH say they wait
  assert.equal(await page.getByText('pending until cleared').count(), 3);
  await shot(page, 'qa-types-new-invoice-walkin-ach');
  await page.getByRole('button', { name: /^Done/ }).click();
  await page.waitForURL(/\/admin\/invoices\/view\//);
  const t = await toast(page, /created/);
  await page.getByText(/ACH pending \$100\.00 \(#WALK-ACH\)/).first().waitFor();
  const id = page.url().split('/').pop();
  const ps = await paysOf(id);
  assert.deepEqual(ps.map((p) => [p.method, p.amount, p.status]).sort(), [['ach', 100, 'pending'], ['cash', 20, 'cleared']]);
  page.lastToast = t;
  noProblems();
});

test('fixed: New Invoice toast says "pending clearance", not "cheque / wire"', async () => {
  assert.ok(page.lastToast, 'the previous test saved an invoice');
  assert.doesNotMatch(page.lastToast, /\bchecks?\b|cheque|wire/i, `toast: "${page.lastToast}"`);
  assert.match(page.lastToast, /^Invoice INV_\d+ created\. \$100\.00 is pending clearance: the invoice counts it once it clears$/);
});

test('New Invoice: "Full" on ACH with nothing else entered puts the whole total there', async () => {
  await openNewInvoicePayment({ customer: true });
  const achBox = page.getByRole('group', { name: 'Bank Account' }).locator('div', { has: page.getByLabel('ACH amount') }).filter({ hasText: 'ACH' }).last();
  await achBox.getByRole('button', { name: 'Full ($40.00)' }).click();
  assert.equal(await page.getByLabel('ACH amount').inputValue(), '40');
  assert.match(await page.getByTestId('payment-footer').innerText(), /Pending clearance \(not counted yet\):\s*\$40\.00/);
  // switching it to Zelle (instant) changes the status to paid in full
  await page.getByLabel('ACH amount').fill('');
  await page.getByLabel('Zelle amount').fill('40');
  assert.match(await page.getByTestId('payment-footer').innerText(), /Payment Status:\s*Paid in Full/);
  noProblems();
});

test('New Invoice payment step in French: Compte bancaire, ACH, Référence ACH (optionnel)', async () => {
  await page.evaluate(() => localStorage.setItem('billing_lang', 'fr'));
  try {
    await openNewInvoicePayment({ customer: true });
    const group = page.getByRole('group', { name: 'Bank Account' });
    const text = await group.innerText();
    assert.match(text, /Compte bancaire/i);
    assert.match(text, /Chèque/);
    assert.match(text, /Zelle/);
    assert.match(text, /Virement/);
    assert.match(text, /\bACH\b/);
    assert.equal(await page.getByPlaceholder('Référence ACH (optionnel)').count(), 1);
    assert.equal(await page.getByPlaceholder('Référence du virement (optionnel)').count(), 1);
    assert.match(text, /en attente d'encaissement/);
    await page.getByLabel('ACH amount').fill('40');
    const footer = await page.getByTestId('payment-footer').innerText();
    assert.match(footer, /En attente d'encaissement \(pas encore compté\)/);
    assert.doesNotMatch(footer, /Pending clearance/);
    // no English left on the Bank Account group
    assert.doesNotMatch(text, /Bank Account|Check|Wire reference|ACH reference|pending until cleared/);
    await shot(page, 'qa-types-new-invoice-fr');
  } finally {
    await page.evaluate(() => localStorage.setItem('billing_lang', 'en'));
  }
  noProblems();
});

test('Settings: untick ACH → screens stop saying it waits (same session and after reload); tick again', async () => {
  await go('/admin/settings/company-settings');
  const box = page.getByTestId('payment-settings');
  const ach = box.getByLabel('ACH waits for clearing');
  await ach.waitFor();
  await ach.uncheck();
  await toast(page, /Payment settings saved/);
  try {
    assert.equal(await ach.isChecked(), false);
    const inv = await fx.invoice(api, { customer: cust, product: prod, amount: 40 });
    // in-app navigation (no reload): the cached setting was refreshed
    await page.evaluate((u) => { window.history.pushState({}, '', u); window.dispatchEvent(new PopStateEvent('popstate')); }, `/admin/invoices/view/${inv.id}`);
    await page.getByRole('button', { name: 'Mark as Paid' }).click();
    await radio('Bank Account').click();
    await radio('ACH').click();
    assert.equal(await page.getByTestId('pending-note').count(), 0, 'no pending note for ACH now');
    await modal().getByRole('button', { name: 'Record Payment' }).waitFor();
    await page.getByLabel('Close modal').click();
    await page.reload();
    await page.getByRole('button', { name: 'Mark as Paid' }).click();
    await radio('Bank Account').click();
    await radio('ACH').click();
    assert.equal(await page.getByTestId('pending-note').count(), 0, 'after reload too');
    await modal().getByRole('button', { name: 'Record Payment' }).click();
    await toast(page, /recorded/);
    assert.equal((await fx.getInvoice(api, inv.id)).status, 'paid');
  } finally {
    await go('/admin/settings/company-settings');
    await page.getByTestId('payment-settings').getByLabel('ACH waits for clearing').check();
    await toast(page, /Payment settings saved/);
  }
  assert.deepEqual((await api.get('/settings/payments')).data.clearanceMethods.sort(), ['ach', 'bank_transfer', 'check']);
  noProblems();
});

test('fixed: every method ticked to wait names itself in the note; badge and print line name it too', async () => {
  expectStatus(await api.put('/settings/payments', { clearanceMethods: ['cash', 'check', 'zelle', 'bank_transfer', 'ach', 'card', 'other'] }), 200, 'all wait');
  try {
    const inv = await fx.invoice(api, { customer: cust, product: prod, amount: 40 });
    await go(`/admin/invoices/view/${inv.id}`);
    await page.getByRole('button', { name: 'Mark as Paid' }).click();
    const notes = {};
    for (const [top, sub] of [['Cash'], ['Bank Account', 'Check'], ['Bank Account', 'Zelle'], ['Bank Account', 'Wire'], ['Bank Account', 'ACH'], ['Credit / Debit'], ['Other']]) {
      await radio(top).click();
      if (sub) await radio(sub).click();
      notes[sub || top] = (await page.getByTestId('pending-note').innerText()).trim();
      await modal().getByRole('button', { name: 'Record as Pending' }).waitFor();
    }
    const first = Object.fromEntries(Object.entries(notes).map(([k, v]) => [k, v.split(' payments stay pending')[0]]));
    assert.deepEqual(first, { Cash: 'Cash', Check: 'Check', Zelle: 'Zelle', Wire: 'Wire', ACH: 'ACH', 'Credit / Debit': 'Card', Other: 'Other' });
    for (const n of Object.values(notes)) assert.doesNotMatch(n, /Payment payments/);
    // record the Zelle: the badge and the print line say Zelle
    await radio('Bank Account').click();
    await radio('Zelle').click();
    await page.getByPlaceholder('e.g. ZL-55210').fill('ZL-PEND');
    await modal().getByRole('button', { name: 'Record as Pending' }).click();
    await toast(page, /Pending clearance/);
    await page.getByText(/Zelle pending \$40\.00 \(#ZL-PEND\)/).first().waitFor();
    assert.match(await page.locator('.invoice-sheet').innerText(), /Payment received \(pending clearance\): Zelle #ZL-PEND/);
    // an "Other" payment waiting: badge says Payment (no "Other pending" noun on badges), no errors
    const inv2 = await fx.invoice(api, { customer: cust, product: prod, amount: 40 });
    expectStatus(await api.patch(`/invoices/${inv2.id}/status`, { status: 'paid', amount: 40, paymentMethod: 'other', reference: 'GIFT' }), 200, 'other');
    await go(`/admin/invoices/view/${inv2.id}`);
    const badge = await page.getByText(/pending \$40\.00 \(#GIFT\)/).first().innerText();
    assert.match(badge.trim(), /^Payment pending \$40\.00 \(#GIFT\)$/);
    // the print line names it "Other", the same as the PDF
    assert.match(await page.locator('.invoice-sheet').innerText(), /Payment received \(pending clearance\): Other #GIFT/);
    noProblems();
  } finally {
    expectStatus(await api.put('/settings/payments', { clearanceMethods: ['check', 'bank_transfer', 'ach'] }), 200, 'restore');
  }
});

test('Payment History: old "bank" rows read "Wire" and filter under Wire; ACH filter shows only ACH', async () => {
  const c = await fx.customer(api, { name: 'QA Legacy Rows' });
  await srv.db.query(
    `INSERT INTO customer_payments (payment_number, customer_id, customer_name, amount, payment_date, payment_method, reference, notes, status, cleared_at)
     VALUES ('PAY_LEG_1', $1, $2, 7, CURRENT_DATE, 'bank', 'LEG-BANK', 'old', 'cleared', CURRENT_DATE),
            ('PAY_LEG_2', $1, $2, 8, CURRENT_DATE, 'cheque', 'LEG-CHQ', 'old', 'cleared', CURRENT_DATE)`,
    [c.id, c.name]);
  await fx.invoice(api, { customer: c, product: prod, amount: 40, payment: { ach: 40, achReference: 'LEG-ACH' } });
  await go(`/admin/payments?search=QA%20Legacy%20Rows`);
  const legRow = page.locator('tbody tr', { hasText: 'LEG-BANK' });
  await legRow.waitFor();
  assert.match(await legRow.innerText(), /\bWire\b/);
  assert.doesNotMatch(await legRow.innerText(), /\bbank\b/);
  assert.match(await page.locator('tbody tr', { hasText: 'LEG-CHQ' }).innerText(), /\bCheck\b/);
  await page.getByLabel('Payment method').selectOption('bank_transfer');
  await page.waitForURL(/method=bank_transfer/);
  await page.waitForFunction(() => document.querySelectorAll('tbody tr').length === 1 && /LEG-BANK/.test(document.querySelector('tbody').innerText));
  await page.getByLabel('Payment method').selectOption('ach');
  await page.waitForURL(/method=ach/);
  await page.waitForFunction(() => document.querySelectorAll('tbody tr').length === 1 && /LEG-ACH/.test(document.querySelector('tbody').innerText));
  assert.match(await page.locator('tbody tr').first().innerText(), /\bACH\b[\s\S]*Pending/);
  // customer page labels the old row the same way
  await go(`/admin/customers/${c.id}`);
  await page.getByRole('button', { name: /^Payment History \(/ }).click();
  assert.match(await page.locator('tbody tr', { hasText: 'LEG-BANK' }).innerText(), /\bWire\b/);
  noProblems();
});

test('Pending Payments: ACH filter, label, and bulk clear of an ACH with a check', async () => {
  const c = await fx.customer(api, { name: 'QA Bulk ACH' });
  const a = await fx.invoice(api, { customer: c, product: prod, amount: 40, payment: { ach: 40, achReference: 'BULK-ACH' } });
  await fx.invoice(api, { customer: c, product: prod, amount: 80, quantity: 2, payment: { check: 80, checkNumber: 'BULK-CHQ' } });
  await go('/admin/payments/pending?search=QA%20Bulk%20ACH');
  const table = page.getByTestId('pending-table');
  await table.getByText('BULK-ACH').waitFor();
  await table.getByText('BULK-CHQ').waitFor();
  assert.match(await table.locator('tbody tr', { hasText: 'BULK-ACH' }).innerText(), /\bACH\b/);
  await page.getByLabel('Payment method').selectOption('ach');
  await page.waitForURL(/method=ach/);
  await page.waitForFunction(() => !/BULK-CHQ/.test(document.querySelector('[data-testid="pending-table"]').innerText));
  assert.match(await page.getByTestId('pending-total').innerText(), /\$40\.00/);
  await page.getByLabel('Payment method').selectOption('');
  await table.getByText('BULK-CHQ').waitFor();
  await page.getByLabel('Select all').check();
  await page.getByRole('button', { name: /Mark selected as Cleared \(2 · \$120\.00\)/ }).click();
  await page.getByTestId('clear-modal').getByRole('button', { name: 'Mark Cleared' }).click();
  await toast(page, /2 payments cleared/);
  assert.equal((await fx.getInvoice(api, a.id)).status, 'paid');
  assert.equal((await fx.balance(api, c.id)).balance, 0);
  noProblems();
});

test('Invoice list: "Has pending payment" tab shows the ACH badge', async () => {
  const inv = await fx.invoice(api, { customer: cust, product: prod, amount: 40, payment: { ach: 40, achReference: 'TAB-ACH' } });
  await go('/admin/invoices');
  await page.getByRole('tab', { name: 'Has pending payment' }).click();
  await page.waitForURL(/status=pending/);
  const row = page.locator('table tbody tr', { hasText: inv.invoiceNumber });
  await row.waitFor();
  assert.match(await row.innerText(), /ACH pending \$40\.00 \(#TAB-ACH\)/);
  noProblems();
});

test('phone width 375: Receive Payment, Pay Vendor and the New Invoice payment step do not scroll sideways', async () => {
  const phone = await newPage(browser, { viewport: { width: 375, height: 812 } });
  try {
    await loginUI(phone, srv.url, ADMIN.email, ADMIN.password);
    // Receive Payment on the customer page
    await phone.goto(`${srv.url}/admin/customers/${cust.id}`);
    await phone.getByRole('button', { name: 'Receive Payment' }).first().click();
    await phone.getByRole('radio', { name: 'Bank Account' }).click();
    await phone.getByRole('radio', { name: 'ACH' }).click();
    assert.ok((await noOverflow(phone)) <= 1, 'Receive Payment overflows');
    const tops = await phone.getByRole('radiogroup', { name: 'Bank account type' }).getByRole('radio')
      .evaluateAll((els) => els.map((e) => Math.round(e.getBoundingClientRect().top)));
    assert.equal(new Set(tops).size, 1, `bank types on one row: ${tops}`);
    const right = await phone.getByRole('radiogroup', { name: 'Bank account type' }).evaluate((el) => el.getBoundingClientRect().right);
    assert.ok(right <= 375, `bank types end at ${right}px`);
    await shot(phone, 'qa-types-phone-receive');
    await phone.getByLabel('Close modal').click();
    // Pay Vendor
    const v = expectStatus(await api.post('/vendors', { name: 'QA Phone Vendor' }), 201, 'vendor').data;
    await phone.goto(`${srv.url}/admin/vendors/${v.id}`);
    await phone.getByRole('button', { name: /^Pay Vendor/ }).click();
    await phone.getByRole('radio', { name: 'ACH' }).click();
    assert.ok((await noOverflow(phone)) <= 1, 'Pay Vendor overflows');
    await shot(phone, 'qa-types-phone-pay-vendor');
    // New Invoice payment step
    await phone.goto(`${srv.url}/admin/invoices/create-invoice`);
    await phone.getByPlaceholder('Customer name *').fill('QA Phone Walk-in');
    await phone.getByPlaceholder('Search name or scan barcode...').first().fill('QA Types Widget');
    await phone.getByRole('button', { name: /QA Types Widget/ }).first().click();
    await phone.getByRole('button', { name: /^Next/ }).click();
    await phone.getByRole('group', { name: 'Bank Account' }).waitFor();
    await phone.getByLabel('ACH amount').fill('40');
    assert.ok((await noOverflow(phone)) <= 1, 'New Invoice payment step overflows');
    await shot(phone, 'qa-types-phone-new-invoice');
    assert.deepEqual(phone.problems, []);
  } finally {
    await phone.context().close();
  }
});

// --- round 2 ---------------------------------------------------------------------------------------

test('round 2: Pay Vendor on a short phone (375×667) scrolls inside the screen and can be confirmed', async () => {
  const phone = await newPage(browser, { viewport: { width: 375, height: 667 } });
  try {
    await loginUI(phone, srv.url, ADMIN.email, ADMIN.password);
    const v = expectStatus(await api.post('/vendors', { name: 'QA Short Phone Vendor' }), 201, 'vendor').data;
    expectStatus(await api.post('/receivings', {
      vendorId: v.id, vendorName: v.name, receivedDate: today(), priceRule: 'none', items: [{ productId: bought.id, quantity: 1, cost: 60 }],
    }), 201, 'receiving');
    await phone.goto(`${srv.url}/admin/vendors/${v.id}`);
    await phone.getByRole('button', { name: /^Pay Vendor/ }).click();
    const dialog = phone.locator('div.max-w-lg', { has: phone.getByRole('radiogroup', { name: 'Payment method' }) });
    await dialog.waitFor();
    await phone.waitForTimeout(250); // let the zoom-in finish
    const box = await dialog.boundingBox();
    assert.ok(box.y >= 0, `dialog top ${box.y} is on screen`);
    assert.ok(box.y + box.height <= 667 + 0.5, `dialog bottom ${box.y + box.height} is on screen`);
    await phone.getByRole('heading', { name: /Pay Vendor: QA Short Phone Vendor/ }).waitFor();
    await phone.getByRole('radio', { name: 'ACH', exact: true }).click();
    await phone.getByPlaceholder('e.g. ACH-20931').fill('SE-ACH');
    const confirm = phone.getByRole('button', { name: /Confirm Payment of \$60\.00/ });
    await confirm.scrollIntoViewIfNeeded();
    const b = await confirm.boundingBox();
    assert.ok(b.y >= 0 && b.y + b.height <= 667, `Confirm button reachable (at ${b.y})`);
    assert.ok((await noOverflow(phone)) <= 1, 'no sideways scroll');
    await shot(phone, 'qa-types-r2-pay-vendor-667');
    await confirm.click();
    await toast(phone, /recorded via ACH/);
    const st = expectStatus(await api.get(`/vendors/${v.id}/statement`), 200, 'st').data;
    assert.deepEqual(st.payments.map((p) => [p.payment_method, p.reference, Number(p.amount)]), [['ach', 'SE-ACH', 60]]);
    assert.deepEqual(phone.problems, []);
  } finally {
    await phone.context().close();
  }
});

test('round 2: Pay Vendor on desktop still sits in the middle and is not cut', async () => {
  const v = expectStatus(await api.post('/vendors', { name: 'QA Desk Vendor' }), 201, 'vendor').data;
  await go(`/admin/vendors/${v.id}`);
  await page.getByRole('button', { name: /^Pay Vendor/ }).click();
  const dialog = page.locator('div.max-w-lg', { has: page.getByRole('radiogroup', { name: 'Payment method' }) });
  await dialog.waitFor();
  await page.waitForTimeout(250);
  const box = await dialog.boundingBox();
  const inner = await dialog.evaluate((el) => ({ sh: el.scrollHeight, ch: el.clientHeight }));
  assert.ok(box.y > 0 && box.y + box.height < 900, `dialog ${box.y}..${box.y + box.height}`);
  assert.ok(inner.sh <= inner.ch + 1, `no inner scroll on a tall screen (${inner.sh} > ${inner.ch})`);
  await page.getByRole('button', { name: 'Cancel', exact: true }).click();
  noProblems();
});

test('round 2: customer page, Reports and the Unpaid description no longer say "cheque / wire"', async () => {
  const c = await fx.customer(api, { name: 'QA Wording R2' });
  await fx.invoice(api, { customer: c, product: prod, amount: 40, payment: { ach: 40, achReference: 'R2-ACH' } });
  await go(`/admin/customers/${c.id}`);
  await page.getByText('$40.00 pending clearance (not counted yet)').waitFor();
  assert.doesNotMatch(await page.locator('body').innerText(), /(check|cheque) \/ wire/i);
  await go('/admin/reports');
  const pend = page.getByTestId('sales-pending');
  await pend.waitFor();
  assert.match(await pend.innerText(), /^\+ \$[\d,.]+ pending clearance \(not counted yet\)$/);
  const body = await page.locator('body').innerText();
  assert.match(body, /any payment \(cheque, wire, ACH\) pending clearance on it/);
  assert.doesNotMatch(body, /(check|cheque) \/ wire/i);
  noProblems();
});

test('round 2: French: header translated; ACH badge in French; pending note in French (wording noted)', async (t) => {
  const inv = await fx.invoice(api, { customer: cust, product: prod, amount: 40, payment: { ach: 40, achReference: 'FR-ACH' } });
  await page.evaluate(() => localStorage.setItem('billing_lang', 'fr'));
  try {
    await openNewInvoicePayment({ customer: true });
    await page.getByText('(Choisissez le mode et le montant)').waitFor();
    assert.equal(await page.getByText('(Select method & amount)').count(), 0);
    await go(`/admin/invoices/view/${inv.id}`);
    await page.getByText(/ACH en attente 40,00/).first().waitFor();
    // Mark as Paid note for ACH and for Other (Other ticked for the check)
    const other = await fx.invoice(api, { customer: cust, product: prod, amount: 40 });
    expectStatus(await api.put('/settings/payments', { clearanceMethods: ['check', 'bank_transfer', 'ach', 'other'] }), 200, 'other waits');
    try {
      await go(`/admin/invoices/view/${other.id}`);
      await page.getByRole('button', { name: /Mark as Paid|Marquer/ }).first().click();
      await radio('Bank Account').click();
      await radio('ACH').click();
      const achNote = (await page.getByTestId('pending-note').innerText()).trim();
      await radio('Other').click();
      const otherNote = (await page.getByTestId('pending-note').innerText()).trim();
      page.frNotes = { achNote, otherNote };
      await shot(page, 'qa-types-r2-fr-note');
      await page.getByLabel('Close modal').click();
      assert.match(achNote, /^ACH .*restent en attente/);
      assert.match(otherNote, /^Autres .*restent en attente/);
      // cosmetic (reported, not failed): the noun is put in front of a full French sentence,
      // so it reads "ACH Les paiements restent…" / "Autres Les paiements restent…"
      for (const n of [achNote, otherNote]) if (/^\S+ Les paiements/.test(n)) t.diagnostic(`French note reads: "${n}"`);
    } finally {
      expectStatus(await api.put('/settings/payments', { clearanceMethods: ['check', 'bank_transfer', 'ach'] }), 200, 'restore');
    }
  } finally {
    await page.evaluate(() => localStorage.setItem('billing_lang', 'en'));
  }
  noProblems();
});
