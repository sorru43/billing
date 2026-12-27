// Independent QA for Module 3 (credit limit) screens: credit bar, sales-rule popup per mode / role,
// approval request → decide → save, declined / expired / changed invoice, editing over the limit,
// Settings → Sales Rules, the customer form, phone width. Own database and port: billing_autotest_qa_credit_ui on 3775.
// Round 2: the bugs found in round 1 are fixed; these are now ordinary checks.
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { startServer, Api, ADMIN, expectStatus } from '../lib/harness.js';
import * as fx from '../lib/fixtures.js';
import { launch, newPage, loginUI, shot, toast, clearDrafts } from '../lib/browser.js';

let srv;
let api;
let browser;
let page; // admin
let staffPage;
let staff;
let prod;

const STAFF_PERMS = {
  invoices: { create: true, view: true, edit: true }, invoices_unpaid: { view: true, edit: true }, customers: { view: true, edit: true },
  invoice_history: { view: true },
};

before(async () => {
  srv = await startServer({ name: 'billing_autotest_qa_credit_ui', port: 3775 });
  api = await new Api(srv.url).login(ADMIN.email, ADMIN.password);
  prod = await fx.product(api, { name: 'QA Credit UI Box', price: 60, quantity: 100000 });
  staff = await fx.staff(api, srv.url, STAFF_PERMS);
  browser = await launch();
  page = await newPage(browser);
  await loginUI(page, srv.url, ADMIN.email, ADMIN.password);
  staffPage = await newPage(browser);
  await loginUI(staffPage, srv.url, staff.username, staff.password);
});
after(async () => {
  await browser?.close();
  await srv?.stop();
});

const go = (p, pg = page) => pg.goto(`${srv.url}${p}`);
const noProblems = (pg = page) => assert.deepEqual(pg.problems, [], 'no console errors or page errors');
const rules = async (mode, minutes = 60) => expectStatus(await api.put('/settings/sales-rules', { creditLimitMode: mode, approvalMinutes: minutes }), 200, 'rules');
let n = 0;
const uname = (p) => `${p} N${n++}T${Date.now()}`;
async function limited(type, value, prefix = 'QA UI Cust') {
  const name = uname(prefix);
  const c = await fx.customer(api, { name });
  expectStatus(await api.put(`/customers/${c.id}`, { name, creditLimitType: type, creditLimitValue: value }), 200, 'limit');
  return c;
}
const qty = (pg) => pg.locator('tbody input[type="number"][step="1"]').first();
async function startInvoice(pg, c, quantity = 1) {
  await clearDrafts(pg);
  await go('/admin/invoices/create-invoice', pg);
  await pg.getByPlaceholder(/Search saved customers/).fill(c.name);
  await pg.getByRole('button', { name: new RegExp(c.name) }).first().click();
  await pg.getByPlaceholder('Search name or scan barcode...').first().fill('QA Credit UI');
  await pg.getByRole('button', { name: /QA Credit UI Box/ }).first().click();
  if (quantity !== 1) await qty(pg).fill(String(quantity));
}
async function saveUnpaid(pg) {
  await pg.getByRole('button', { name: /^Next/ }).click();
  await pg.getByRole('button', { name: /^Not Paid/ }).first().click();
  await pg.getByRole('button', { name: /^Done/ }).click();
}
const popup = (pg) => pg.getByTestId('rule-popup');
const requestRow = (pg, c) => pg.getByTestId('rule-approvals').locator('div.py-2', { hasText: c.name });

test('credit bar: amount and count values with this invoice; the customer page shows it too', async () => {
  const c = await limited('amount', 100);
  await fx.invoice(api, { customer: c, product: prod, amount: 30 });
  await startInvoice(staffPage, c);
  const bar = staffPage.getByTestId('credit-bar');
  await bar.waitFor();
  await staffPage.waitForFunction(() => /with this invoice/.test(document.querySelector('[data-testid="credit-bar"]')?.innerText || ''));
  let text = await bar.innerText();
  assert.match(text, /\$30\.00 of \$100\.00 · with this invoice \$90\.00/);
  assert.doesNotMatch(text, /goes over/);
  await qty(staffPage).fill('2');
  await staffPage.waitForFunction(() => /\$150\.00/.test(document.querySelector('[data-testid="credit-bar"]')?.innerText || ''));
  text = await bar.innerText();
  assert.match(text, /goes over the customer's credit limit/);

  const cc = await limited('invoice_count', 2);
  await fx.invoice(api, { customer: cc, product: prod, amount: 60 });
  await startInvoice(staffPage, cc);
  await staffPage.getByTestId('credit-bar').waitFor();
  assert.match(await staffPage.getByTestId('credit-bar').innerText(), /1 of 2 open invoices/);
  await go(`/admin/customers/${cc.id}`, staffPage);
  await staffPage.getByTestId('credit-bar').waitFor();
  assert.match(await staffPage.getByTestId('credit-bar').innerText(), /1 of 2 open invoices/);
  noProblems(staffPage);
});

test('credit bar counts the credit balance: no "goes over" for an invoice the server lets through', async () => {
  await rules('approval');
  const c = await limited('amount', 100);
  expectStatus(await api.post(`/customers/${c.id}/payments`, { amount: 50, paymentMethod: 'cash' }), 200, 'credit 50');
  await startInvoice(staffPage, c, 2); // $120: -50 + 120 = 70, under the limit
  const bar = staffPage.getByTestId('credit-bar');
  await bar.waitFor();
  await staffPage.waitForFunction(() => /\$70\.00/.test(document.querySelector('[data-testid="credit-bar"]')?.innerText || ''));
  const text = await bar.innerText();
  await shot(staffPage, 'qa-credit-01-bar-with-credit');
  await saveUnpaid(staffPage);
  await staffPage.waitForURL(/\/admin\/invoices\/view\//);
  assert.doesNotMatch(text, /goes over the customer's credit limit/, `bar said: ${text.replace(/\s+/g, ' ')}`);
  assert.match(text, /\$0\.00 of \$100\.00 · with this invoice \$70\.00/);
});

test('popup per mode and role: admin approval (reason), admin warn, staff warn; count details show pending checks', async () => {
  await rules('approval');
  const c = await limited('invoice_count', 1);
  await fx.invoice(api, { customer: c, product: prod, amount: 60, payment: { check: 60, checkNumber: 'UI-P1' } });
  await startInvoice(page, c);
  await saveUnpaid(page);
  let pop = popup(page);
  await pop.waitFor();
  let text = await pop.innerText();
  assert.match(text, /Open now\s*1 \(1 with a check \/ wire pending\)/);
  assert.equal(await pop.getByRole('button', { name: 'Request admin approval' }).count(), 0);
  assert.equal(await pop.getByRole('button', { name: 'Save anyway' }).count(), 0);
  assert.equal(await pop.getByRole('button', { name: 'Approve & continue' }).isDisabled(), true);
  await pop.getByLabel(/Reason/).fill('   ');
  assert.equal(await pop.getByRole('button', { name: 'Approve & continue' }).isDisabled(), true, 'blank reason');
  await pop.getByRole('button', { name: 'Cancel' }).click();
  try {
    await rules('warn');
    const w = await limited('amount', 10);
    await startInvoice(page, w);
    await saveUnpaid(page);
    pop = popup(page);
    await pop.waitFor();
    text = await pop.innerText();
    assert.match(text, /Over by\s*\$50\.00/);
    assert.equal(await pop.getByLabel(/Reason/).count(), 0, 'no reason in warn mode');
    assert.equal(await pop.getByRole('button', { name: 'Approve & continue' }).count(), 0);
    await pop.getByRole('button', { name: 'Save anyway' }).click();
    await page.waitForURL(/\/admin\/invoices\/view\//);
    const logs = (await srv.db.query(`SELECT mode FROM rule_overrides_log WHERE customer_id = $1`, [w.id])).rows;
    assert.deepEqual(logs.map((l) => l.mode), ['warn']);
  } finally {
    await rules('approval');
  }
  noProblems();
});

test('declined: the note shows and "Ask again" sends a new request', async () => {
  await rules('approval');
  const c = await limited('amount', 50);
  await startInvoice(staffPage, c);
  await saveUnpaid(staffPage);
  const pop = popup(staffPage);
  await pop.waitFor();
  await pop.getByRole('button', { name: 'Request admin approval' }).click();
  await pop.getByTestId('approval-status').getByText(/Waiting for an admin/).waitFor();
  await go('/admin/invoices');
  const row = requestRow(page, c);
  await row.waitFor();
  await row.getByLabel('Note').fill('Not this time');
  await row.getByRole('button', { name: 'Decline' }).click();
  await toast(page, /Declined/);
  await pop.getByRole('button', { name: 'Check approval' }).click();
  await pop.getByTestId('approval-status').getByText(/Declined: Not this time/).waitFor();
  await shot(staffPage, 'qa-credit-02-declined');
  await pop.getByRole('button', { name: 'Ask again' }).click();
  await pop.getByTestId('approval-status').getByText(/Waiting for an admin/).waitFor();
  const open = (await srv.db.query(`SELECT status FROM rule_approvals WHERE customer_id = $1 ORDER BY requested_at`, [c.id])).rows.map((r) => r.status);
  assert.deepEqual(open, ['declined', 'requested']);
  await pop.getByRole('button', { name: 'Cancel' }).click();
  noProblems(staffPage);
  noProblems();
});

test('an approval that expired before "Save invoice": the popup says so and offers "Ask again"', async () => {
  await rules('approval');
  const c = await limited('amount', 50);
  await startInvoice(staffPage, c);
  await saveUnpaid(staffPage);
  const pop = popup(staffPage);
  await pop.waitFor();
  await pop.getByRole('button', { name: 'Request admin approval' }).click();
  await pop.getByTestId('approval-status').getByText(/Waiting/).waitFor();
  const { id } = (await srv.db.query(`SELECT id FROM rule_approvals WHERE customer_id = $1`, [c.id])).rows[0];
  expectStatus(await api.post(`/rule-approvals/${id}/decide`, { approve: true }), 200, 'approve');
  await pop.getByRole('button', { name: 'Check approval' }).click();
  await pop.getByTestId('approval-status').getByText(/Approved/).waitFor();
  // the staff member waits too long
  await srv.db.query(`UPDATE rule_approvals SET valid_until = now() - interval '1 minute' WHERE id = $1`, [id]);
  await pop.getByRole('button', { name: 'Save invoice' }).click();
  await staffPage.waitForTimeout(1500);
  const text = await staffPage.locator('body').innerText();
  await shot(staffPage, 'qa-credit-03-expired');
  assert.equal(await srv.db.query(`SELECT count(*)::int AS n FROM invoices WHERE customer_id = $1`, [c.id]).then((r) => r.rows[0].n), 0);
  assert.match(text, /expired/i, 'the user is told the approval expired');
  assert.equal(await pop.getByRole('button', { name: 'Ask again' }).count(), 1, '"Ask again" is offered');
  assert.match(await pop.getByTestId('approval-status').innerText(), /expired/);
  assert.equal(await pop.getByRole('button', { name: 'Save invoice' }).count(), 0, 'no dead "Save invoice"');
  await pop.getByRole('button', { name: 'Ask again' }).click();
  await pop.getByTestId('approval-status').getByText(/Waiting/).waitFor();
  await pop.getByRole('button', { name: 'Cancel' }).click();
  noProblems(staffPage);
});

test('after Cancel and a change, a new save opens a fresh popup (no old "Approved")', async () => {
  await rules('approval');
  const c = await limited('amount', 50);
  await startInvoice(staffPage, c);
  await saveUnpaid(staffPage);
  let pop = popup(staffPage);
  await pop.waitFor();
  await pop.getByRole('button', { name: 'Request admin approval' }).click();
  await pop.getByTestId('approval-status').getByText(/Waiting/).waitFor();
  const { id } = (await srv.db.query(`SELECT id FROM rule_approvals WHERE customer_id = $1`, [c.id])).rows[0];
  expectStatus(await api.post(`/rule-approvals/${id}/decide`, { approve: true }), 200, 'approve');
  await pop.getByRole('button', { name: 'Check approval' }).click();
  await pop.getByTestId('approval-status').getByText(/Approved/).waitFor();
  // the cashier cancels, goes back to the items and adds a second box: not the invoice that was approved
  await pop.getByRole('button', { name: 'Cancel' }).click();
  await staffPage.getByRole('button', { name: /^Back$/ }).click();
  await qty(staffPage).fill('2');
  await saveUnpaid(staffPage);
  pop = popup(staffPage);
  await pop.waitFor();
  await staffPage.waitForTimeout(300);
  await shot(staffPage, 'qa-credit-04-stale-approval');
  const status = (await pop.getByTestId('approval-status').count()) ? await pop.getByTestId('approval-status').innerText() : '';
  const offers = {
    request: await pop.getByRole('button', { name: 'Request admin approval' }).count(),
    save: await pop.getByRole('button', { name: 'Save invoice' }).count(),
  };
  assert.doesNotMatch(status, /Approved/, `the changed invoice ($120) shows: "${status}"`);
  assert.equal(offers.request, 1, `it offers a new request (offers: ${JSON.stringify(offers)})`);
  assert.equal(offers.save, 0);
  await pop.getByRole('button', { name: 'Cancel' }).click();
  noProblems(staffPage);
});

test('the staff screen picks up the decision by itself (checks every 10 s)', async () => {
  await rules('approval');
  const c = await limited('amount', 50);
  await startInvoice(staffPage, c);
  await saveUnpaid(staffPage);
  const pop = popup(staffPage);
  await pop.waitFor();
  await pop.getByRole('button', { name: 'Request admin approval' }).click();
  await pop.getByTestId('approval-status').getByText(/Waiting/).waitFor();
  const { id } = (await srv.db.query(`SELECT id FROM rule_approvals WHERE customer_id = $1`, [c.id])).rows[0];
  expectStatus(await api.post(`/rule-approvals/${id}/decide`, { approve: true, note: 'go ahead' }), 200, 'approve');
  await pop.getByTestId('approval-status').getByText(/Approved: go ahead/).waitFor({ timeout: 13000 });
  await pop.getByRole('button', { name: 'Save invoice' }).click();
  await staffPage.waitForURL(/\/admin\/invoices\/view\//);
  noProblems(staffPage);
});

test('editing an invoice over the limit: request → admin approves on Invoices → Check approval → Save invoice', async () => {
  await rules('approval');
  const c = await limited('amount', 100);
  const inv = await fx.invoice(api, { customer: c, product: prod, amount: 60 });
  await go(`/admin/invoices/edit/${inv.id}`, staffPage);
  await qty(staffPage).waitFor();
  await qty(staffPage).fill('2');
  await staffPage.getByRole('button', { name: /Save Changes/ }).click();
  const pop = popup(staffPage);
  await pop.waitFor();
  assert.match(await pop.innerText(), /This invoice\s*\$120\.00/);
  assert.match(await pop.innerText(), /Outstanding\s*\$0\.00/, 'its own old amount is not counted');
  await pop.getByLabel(/Note for the admin/).fill('edit: second box');
  await pop.getByRole('button', { name: 'Request admin approval' }).click();
  await pop.getByTestId('approval-status').getByText(/Waiting/).waitFor();
  await go('/admin/invoices');
  const row = requestRow(page, c);
  await row.waitFor();
  assert.match(await row.innerText(), /edit: second box/);
  await row.getByRole('button', { name: 'Approve' }).click();
  await toast(page, /Approved/);
  await pop.getByRole('button', { name: 'Check approval' }).click();
  await pop.getByRole('button', { name: 'Save invoice' }).click();
  await staffPage.waitForURL(/\/admin\/invoices\/view\//);
  const saved = await fx.getInvoice(api, inv.id);
  assert.equal(Number(saved.total), 120);
  const logs = (await srv.db.query(`SELECT invoice_id, approval_id FROM rule_overrides_log WHERE customer_id = $1`, [c.id])).rows;
  assert.equal(logs.length, 1);
  assert.equal(logs[0].invoice_id, inv.id);
  noProblems(staffPage);
  noProblems();
});

test('Settings → Sales Rules: minutes are checked, the choice is kept', async () => {
  await go('/admin/settings/company-settings');
  const box = page.getByTestId('sales-rules-settings');
  await box.waitFor();
  await box.getByLabel(/approval can be used for/).fill('3');
  await box.getByRole('button', { name: /Save|Update/ }).click();
  await page.waitForTimeout(500);
  assert.equal(await box.getByLabel(/approval can be used for/).evaluate((el) => el.validity.rangeUnderflow), true, 'the browser flags 3');
  assert.equal((await api.get('/settings/sales-rules')).data.approvalMinutes, 60, 'not saved');
  const creditGroup = box.getByRole('radiogroup', { name: 'Credit limit crossed' });
  await creditGroup.getByRole('radio', { name: /^Block/ }).check();
  await box.getByLabel(/approval can be used for/).fill('30');
  await box.getByRole('button', { name: /Save|Update/ }).click();
  await toast(page, /Sales rules saved/);
  await page.reload();
  await box.waitFor();
  await box.getByLabel(/approval can be used for/).waitFor();
  assert.equal(await box.getByLabel(/approval can be used for/).inputValue(), '30');
  assert.equal(await creditGroup.getByRole('radio', { name: /^Block/ }).isChecked(), true);
  await rules('approval');
  noProblems();
});

test('customer form: Max unpaid invoices, No limit, missing value; read-only for staff', async () => {
  const name = uname('QA Form');
  const c = await fx.customer(api, { name });
  const openEdit = async (pg) => {
    await go('/admin/customers', pg);
    await pg.getByPlaceholder(/Search/).first().fill(name);
    await pg.waitForLoadState('networkidle');
    const row = pg.locator('tbody tr', { hasText: name }).first();
    await row.waitFor();
    await pg.waitForFunction((nm) => [...document.querySelectorAll('tbody tr')].every((tr) => tr.innerText.includes(nm)), name);
    await row.getByRole('button', { name: 'Actions' }).click();
    await pg.getByRole('button', { name: /^Edit$/ }).first().click();
    return pg.getByTestId('credit-limit');
  };
  let box = await openEdit(page);
  await box.getByRole('radio', { name: 'Max unpaid invoices' }).check();
  await box.getByLabel(/Most unpaid invoices/).fill('2');
  await page.getByRole('button', { name: /Save|Update/ }).last().click();
  await toast(page, /Customer updated/);
  let st = (await api.get(`/customers/${c.id}/credit-status`)).data;
  assert.equal(st.type, 'invoice_count');
  assert.equal(st.limit, 2);

  box = await openEdit(staffPage);
  assert.match(await box.innerText(), /Up to 2 unpaid invoices/);
  await staffPage.getByRole('button', { name: /Cancel/ }).first().click();

  box = await openEdit(page);
  assert.equal(await box.getByRole('radio', { name: 'Max unpaid invoices' }).isChecked(), true, 'the saved type is shown');
  assert.equal(await box.getByLabel(/Most unpaid invoices/).inputValue(), '2');
  await box.getByRole('radio', { name: 'Max amount owed' }).check();
  await box.getByLabel(/Most they may owe/).fill('');
  await page.getByRole('button', { name: /Save|Update/ }).last().click();
  await page.getByText(/Enter the most the customer may owe/).first().waitFor();
  await box.getByRole('radio', { name: 'No limit' }).check();
  await page.getByRole('button', { name: /Save|Update/ }).last().click();
  await toast(page, /Customer updated/);
  st = (await api.get(`/customers/${c.id}/credit-status`)).data;
  assert.equal(st.type, 'none');
  noProblems();
  noProblems(staffPage);
});

test('phone width (390 px): the popup and the Sales Rules card fit', async () => {
  await rules('approval');
  const phone = await newPage(browser, { viewport: { width: 390, height: 844 } });
  await loginUI(phone, srv.url, staff.username, staff.password);
  const c = await limited('amount', 10);
  await startInvoice(phone, c);
  await saveUnpaid(phone);
  const pop = popup(phone);
  await pop.waitFor();
  await shot(phone, 'qa-credit-05-phone-popup');
  const dlg = await pop.locator('> div').boundingBox();
  assert.ok(dlg.x >= 0 && dlg.x + dlg.width <= 390, `popup box ${JSON.stringify(dlg)}`);
  for (const name of ['Cancel', 'Request admin approval']) {
    const b = await pop.getByRole('button', { name }).boundingBox();
    assert.ok(b && b.x >= 0 && b.x + b.width <= 390, `${name} button ${JSON.stringify(b)}`);
  }
  await phone.close();

  const adminPhone = await newPage(browser, { viewport: { width: 390, height: 844 } });
  await loginUI(adminPhone, srv.url, ADMIN.email, ADMIN.password);
  await go('/admin/settings/company-settings', adminPhone);
  const box = adminPhone.getByTestId('sales-rules-settings');
  await box.waitFor();
  await box.scrollIntoViewIfNeeded();
  await shot(adminPhone, 'qa-credit-06-phone-settings');
  const bb = await box.boundingBox();
  assert.ok(bb.x >= 0 && bb.x + bb.width <= 390, `settings card ${JSON.stringify(bb)}`);
  const over = await adminPhone.evaluate(() => document.documentElement.scrollWidth - document.documentElement.clientWidth);
  assert.ok(over <= 0, `page scrolls sideways by ${over}px`);
  noProblems(adminPhone);
  await adminPhone.close();
});

// --- Round 2: the hash with the payment, fresh vs kept popup state, the bar with credit, count changes ---

async function toPayment(pg, c, quantity = 1) {
  await startInvoice(pg, c, quantity);
  await pg.getByRole('button', { name: /^Next/ }).click();
}
const approveLatest = async (c) => {
  const { id } = (await srv.db.query(`SELECT id FROM rule_approvals WHERE customer_id = $1 AND status = 'requested' ORDER BY requested_at DESC LIMIT 1`, [c.id])).rows[0];
  expectStatus(await api.post(`/rule-approvals/${id}/decide`, { approve: true }), 200, 'approve');
  return id;
};

test('approval asked with a part payment (cash + cheque) is saved with that same payment', async () => {
  await rules('approval');
  const c = await limited('amount', 50);
  await toPayment(staffPage, c, 3); // $180
  await staffPage.getByLabel('Cash amount').fill('60');
  await staffPage.getByLabel('Check amount').fill('40');
  await staffPage.getByLabel('Check number').fill('UI-R2-1');
  await staffPage.getByRole('button', { name: /^Done/ }).click();
  const pop = popup(staffPage);
  await pop.waitFor();
  assert.match(await pop.innerText(), /This invoice\s*\$120\.00/, '$180 less $60 cash; the check is pending');
  await pop.getByRole('button', { name: 'Request admin approval' }).click();
  await pop.getByTestId('approval-status').getByText(/Waiting/).waitFor();
  const id = await approveLatest(c);
  await pop.getByRole('button', { name: 'Check approval' }).click();
  await pop.getByRole('button', { name: 'Save invoice' }).click();
  await staffPage.waitForURL(/\/admin\/invoices\/view\//);
  const inv = (await srv.db.query(`SELECT id, total, paid_amount FROM invoices WHERE customer_id = $1`, [c.id])).rows;
  assert.equal(inv.length, 1);
  assert.equal(Number(inv[0].total), 180);
  assert.equal(Number(inv[0].paid_amount), 60);
  const pend = (await srv.db.query(`SELECT amount FROM customer_payments WHERE invoice_id = $1 AND status = 'pending'`, [inv[0].id])).rows;
  assert.deepEqual(pend.map((p) => Number(p.amount)), [40]);
  assert.equal((await srv.db.query(`SELECT status FROM rule_approvals WHERE id = $1`, [id])).rows[0].status, 'used');
  noProblems(staffPage);
});

test('changing the payment after approval (cash → cheque) and saving again opens a fresh popup; nothing is saved', async () => {
  await rules('approval');
  const c = await limited('amount', 50);
  await toPayment(staffPage, c, 2); // $120
  await staffPage.getByLabel('Cash amount').fill('50');
  await staffPage.getByRole('button', { name: /^Done/ }).click();
  let pop = popup(staffPage);
  await pop.waitFor();
  await pop.getByRole('button', { name: 'Request admin approval' }).click();
  await pop.getByTestId('approval-status').getByText(/Waiting/).waitFor();
  await approveLatest(c);
  await pop.getByRole('button', { name: 'Check approval' }).click();
  await pop.getByTestId('approval-status').getByText(/Approved/).waitFor();
  // Cancel, then pay by check instead of cash: a new save gets a fresh popup (no stale "Approved")
  await pop.getByRole('button', { name: 'Cancel' }).click();
  await staffPage.getByLabel('Cash amount').fill('');
  await staffPage.getByLabel('Check amount').fill('50');
  await staffPage.getByRole('button', { name: /^Done/ }).click();
  pop = popup(staffPage);
  await pop.waitFor();
  assert.equal(await pop.getByTestId('approval-status').count(), 0, 'fresh popup');
  assert.equal(await pop.getByRole('button', { name: 'Request admin approval' }).count(), 1);
  assert.match(await pop.innerText(), /This invoice\s*\$120\.00/);
  await pop.getByRole('button', { name: 'Cancel' }).click();
  assert.equal(await srv.db.query(`SELECT count(*)::int AS n FROM invoices WHERE customer_id = $1`, [c.id]).then((r) => r.rows[0].n), 0);
  noProblems(staffPage);
});

test('kept state: refused while saving with an approval (used elsewhere) → message, "Ask again", new approval, saved', async () => {
  await rules('approval');
  const c = await limited('amount', 50);
  await startInvoice(staffPage, c);
  await saveUnpaid(staffPage);
  const pop = popup(staffPage);
  await pop.waitFor();
  await pop.getByLabel(/Note for the admin/).fill('first ask');
  await pop.getByRole('button', { name: 'Request admin approval' }).click();
  await pop.getByTestId('approval-status').getByText(/Waiting/).waitFor();
  const id = await approveLatest(c);
  await pop.getByRole('button', { name: 'Check approval' }).click();
  await pop.getByTestId('approval-status').getByText(/Approved/).waitFor();
  // the same approval is used from another tab first
  expectStatus(await staff.post('/invoices', {
    invoiceDate: new Date().toLocaleDateString('en-CA'), customerName: c.name, customerId: c.id, priceLevel: 'selling',
    items: [{ productId: prod.id, quantity: 1, rate: 60 }], payment: { isNotPaid: true }, approvalId: id,
  }), 201, 'used elsewhere');
  await pop.getByRole('button', { name: 'Save invoice' }).click();
  await pop.getByTestId('approval-status').getByText(/already used/).waitFor();
  await toast(staffPage, /already used/);
  // shown once, in the approval status above (the duplicate under the title was removed)
  assert.equal(await pop.getByTestId('rule-message').count(), 0);
  await shot(staffPage, 'qa-credit-r2-used');
  await pop.getByRole('button', { name: 'Ask again' }).click();
  await pop.getByTestId('approval-status').getByText(/Waiting/).waitFor();
  const asked = (await srv.db.query(`SELECT note FROM rule_approvals WHERE customer_id = $1 ORDER BY requested_at`, [c.id])).rows.map((r) => r.note);
  assert.deepEqual(asked, ['first ask', 'first ask'], 'the note is kept for the new request');
  await approveLatest(c);
  await pop.getByRole('button', { name: 'Check approval' }).click();
  await pop.getByRole('button', { name: 'Save invoice' }).click();
  await staffPage.waitForURL(/\/admin\/invoices\/view\//);
  assert.equal(await srv.db.query(`SELECT count(*)::int AS n FROM invoices WHERE customer_id = $1`, [c.id]).then((r) => r.rows[0].n), 2);
  noProblems(staffPage);
});

test('kept state for an admin: the mode turns to Block while the popup is open → blocked popup, Cancel only', async () => {
  await rules('approval');
  const c = await limited('amount', 50);
  await startInvoice(page, c);
  await saveUnpaid(page);
  const pop = popup(page);
  await pop.waitFor();
  await pop.getByLabel(/Reason/).fill('trusted');
  try {
    await rules('block');
    await pop.getByRole('button', { name: 'Approve & continue' }).click();
    await pop.getByText(/can't be saved/).first().waitFor();
    assert.equal(await pop.getByRole('button').count(), 1, 'only Cancel');
  } finally {
    await rules('approval');
  }
  await pop.getByRole('button', { name: 'Cancel' }).click();
  noProblems();
});

test('create-only cashier: after an approved invoice, "Next" gives a fresh popup for the next one', async () => {
  await rules('approval');
  const cashier = await fx.staff(api, srv.url, { invoices: { create: true } });
  const cp = await newPage(browser);
  await loginUI(cp, srv.url, cashier.username, cashier.password);
  const c = await limited('amount', 50);
  await startInvoice(cp, c);
  await saveUnpaid(cp);
  let pop = popup(cp);
  await pop.waitFor();
  await pop.getByRole('button', { name: 'Request admin approval' }).click();
  await pop.getByTestId('approval-status').getByText(/Waiting/).waitFor();
  await approveLatest(c);
  await pop.getByRole('button', { name: 'Check approval' }).click();
  await pop.getByRole('button', { name: 'Save invoice' }).click();
  await cp.getByText(/Invoice saved/).first().waitFor();
  await cp.getByRole('button', { name: /Start next invoice/ }).click();
  // next invoice for the same customer (still over)
  await cp.getByPlaceholder(/Search saved customers/).fill(c.name);
  await cp.getByRole('button', { name: new RegExp(c.name) }).first().click();
  await cp.getByPlaceholder('Search name or scan barcode...').first().fill('QA Credit UI');
  await cp.getByRole('button', { name: /QA Credit UI Box/ }).first().click();
  await saveUnpaid(cp);
  pop = popup(cp);
  await pop.waitFor();
  assert.equal(await pop.getByTestId('approval-status').count(), 0, 'no stale "Approved" from the last invoice');
  assert.equal(await pop.getByRole('button', { name: 'Request admin approval' }).count(), 1);
  assert.deepEqual(cp.problems, []);
  await cp.close();
});

test('credit bar: credit larger than the invoice; the edit screen shows the change; count on edit', async () => {
  const c = await limited('amount', 100);
  expectStatus(await api.post(`/customers/${c.id}/payments`, { amount: 200, paymentMethod: 'cash' }), 200, 'credit 200');
  await startInvoice(staffPage, c); // $60, customer has $200 credit
  const bar = staffPage.getByTestId('credit-bar');
  await bar.waitFor();
  await staffPage.waitForFunction(() => /with this invoice/.test(document.querySelector('[data-testid="credit-bar"]')?.innerText || ''));
  const credText = (await bar.innerText()).replace(/\s+/g, ' ');
  console.log(`[observation] bar with $200 credit and a $60 invoice: "${credText}"`);
  assert.doesNotMatch(credText, /goes over/);

  const e = await limited('amount', 100);
  const inv = await fx.invoice(api, { customer: e, product: prod, amount: 60 });
  await go(`/admin/invoices/edit/${inv.id}`, staffPage);
  await qty(staffPage).waitFor();
  const ebar = staffPage.getByTestId('credit-bar');
  await ebar.waitFor();
  assert.match(await ebar.innerText(), /\$60\.00 of \$100\.00/);
  assert.doesNotMatch(await ebar.innerText(), /with this invoice/, 'unchanged invoice: nothing added');
  await qty(staffPage).fill('2');
  await staffPage.waitForFunction(() => /with this invoice \$120\.00/.test(document.querySelector('[data-testid="credit-bar"]')?.innerText || ''));
  assert.match(await ebar.innerText(), /goes over/);
  await qty(staffPage).fill('1');

  const k = await limited('invoice_count', 1);
  const kinv = await fx.invoice(api, { customer: k, product: prod, amount: 60 });
  await go(`/admin/invoices/edit/${kinv.id}`, staffPage);
  await qty(staffPage).waitFor();
  await staffPage.getByTestId('credit-bar').waitFor();
  await qty(staffPage).fill('2');
  await staffPage.waitForTimeout(300);
  const ktext = await staffPage.getByTestId('credit-bar').innerText();
  assert.match(ktext, /1 of 1 open invoices/);
  assert.doesNotMatch(ktext, /goes over/, 'editing an open invoice does not add one');
  noProblems(staffPage);
});

test('count bar: a $0 invoice does not use a slot on the bar either', async () => {
  const c = await limited('invoice_count', 1);
  await fx.invoice(api, { customer: c, product: prod, amount: 0 });
  await startInvoice(staffPage, c);
  await staffPage.getByTestId('credit-bar').waitFor();
  const text = await staffPage.getByTestId('credit-bar').innerText();
  assert.match(text, /0 of 1 open invoices/);
  assert.doesNotMatch(text, /goes over/);
  await saveUnpaid(staffPage);
  await staffPage.waitForURL(/\/admin\/invoices\/view\//);
  noProblems(staffPage);
});
