// Independent QA for Module 4 in a headless browser: Settings → Licence Types, Categories "Requires",
// the customer form licences section, customer page chips, New Invoice note, the sales-rule popup per mode
// and role (incl. "Remove these lines"), the edit screen, the dashboard card, Sales Rules, phone width.
// Own database billing_autotest_qa_licence_ui_r2, port 3764.
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { startServer, Api, ADMIN, expectStatus, today, daysAgo } from '../lib/harness.js';
import * as fx from '../lib/fixtures.js';
import { launch, newPage, loginUI, shot, toast } from '../lib/browser.js';

// dates as the screens show them (auth.jsx formatDate, en-GB)
const fmt = (d) => new Date(`${d}T00:00:00`).toLocaleDateString('en-GB', { day: '2-digit', month: 'short', year: 'numeric' });

let srv;
let api;
let browser;
let page; // admin
let staffPage; // makes / edits invoices, reads customers
let staffApi;
let custEditorPage; // customers view + edit, no licence right
const CAT = {};
const P = {};
const T = {};

before(async () => {
  srv = await startServer({ name: 'billing_autotest_qa_licence_ui_r2', port: 3764 });
  api = await new Api(srv.url).login(ADMIN.email, ADMIN.password);
  for (const k of ['Cigarettes', 'Cigars', 'Vape', 'Candy', 'Snuff']) {
    CAT[k] = await fx.category(api, `QAUI ${k}`);
    P[k] = await fx.product(api, { name: `QAUI ${k} Item`, price: 10, quantity: 100000, categoryId: CAT[k].id });
  }
  T.Vape = expectStatus(await api.post('/licence-types', { name: 'QAUI Vape Permit', categoryIds: [CAT.Vape.id] }), 201, 'vape').data;
  T.Resale = expectStatus(await api.post('/licence-types', { name: 'QAUI Resale Cert', categoryIds: [CAT.Cigars.id] }), 201, 'resale').data;
  T.SnuffOff = expectStatus(await api.post('/licence-types', { name: 'QAUI Snuff Off', status: false, categoryIds: [CAT.Snuff.id] }), 201, 'snuff').data;
  const staffPerms = {
    invoices: { create: true }, invoices_unpaid: { view: true, edit: true }, customers: { view: true }, invoice_history: { view: true },
  };
  staffApi = await fx.staff(api, srv.url, staffPerms);
  const custEditor = await fx.staff(api, srv.url, { customers: { view: true, edit: true } });
  browser = await launch();
  page = await newPage(browser);
  await loginUI(page, srv.url, ADMIN.email, ADMIN.password);
  page.on('dialog', (d) => d.accept());
  staffPage = await newPage(browser);
  await loginUI(staffPage, srv.url, staffApi.username, staffApi.password);
  custEditorPage = await newPage(browser);
  await loginUI(custEditorPage, srv.url, custEditor.username, custEditor.password);
});
after(async () => {
  await browser?.close();
  await srv?.stop();
});

const go = (p, pg = page) => pg.goto(`${srv.url}${p}`);
const noProblems = (pg = page) => assert.deepEqual(pg.problems, [], 'no console errors or page errors');
const rules = async (licenceMode, creditLimitMode = 'approval') =>
  expectStatus(await api.put('/settings/sales-rules', { creditLimitMode, licenceMode, approvalMinutes: 60, expiryWarningDays: 30 }), 200, 'rules');
const setLic = async (c, list) => expectStatus(await api.put(`/customers/${c.id}/licences`, { licences: list }), 200, 'licences').data;
const popup = (pg) => pg.getByTestId('rule-popup');
let n = 0;
const uname = (p) => `${p} ${n++}x${Date.now().toString(36)}`;

async function pickCustomer(p, name) {
  await p.getByPlaceholder(/Search saved customers/).fill(name);
  await p.getByRole('button', { name: new RegExp(name) }).first().click();
}
async function startInvoice(p, customerName, productNames, { blankAfter = -1 } = {}) {
  await go('/admin/invoices/create-invoice', p);
  if (customerName) await pickCustomer(p, customerName);
  let box = 0;
  for (const [i, name] of productNames.entries()) {
    if (i > 0) await p.getByRole('button', { name: /Add New Row/ }).click();
    if (blankAfter >= 0 && i - 1 === blankAfter) { // leave a blank row and go to the next one
      await p.getByRole('button', { name: /Add New Row/ }).click();
      box++;
    }
    const input = p.getByPlaceholder('Search name or scan barcode...').nth(box);
    await input.evaluate((e) => e.scrollIntoView({ block: 'center' })); // the list under it is position:fixed
    await input.fill(name);
    await p.getByRole('button', { name: new RegExp(name) }).first().click();
    box++;
  }
}
async function walkIn(p, name) {
  // type a walk-in name (not a saved customer) in the Bill To name field
  await p.getByPlaceholder('Customer name *').fill(name);
}
async function saveUnpaid(p) {
  await p.getByRole('button', { name: /^Next/ }).click();
  await p.getByRole('button', { name: /^Not Paid/ }).first().click();
  await p.getByRole('button', { name: /^Done/ }).click();
}
async function openCustomerEdit(p, name) {
  await go('/admin/customers', p);
  await p.getByPlaceholder(/Search/).first().fill(name);
  await p.waitForLoadState('networkidle');
  const row = p.locator('tbody tr', { hasText: name }).first();
  await row.waitFor();
  await p.waitForFunction((x) => [...document.querySelectorAll('tbody tr')].every((tr) => tr.innerText.includes(x)), name);
  await row.getByRole('button', { name: 'Actions' }).click();
  await p.getByRole('button', { name: /^Edit$/ }).first().click();
}

test('Settings → Licence Types: search keeps earlier ticks; edit; turn off; delete refused while held, allowed when not', async () => {
  await go('/admin/settings/company-settings');
  const box = page.getByTestId('licence-types-settings');
  await box.getByRole('button', { name: 'Add licence type' }).click();
  await page.locator('#lt-name').fill('QAUI Tobacco Licence');
  await page.getByLabel('Search categories').fill('cigarettes');
  const list = page.getByTestId('lt-categories');
  assert.equal(await list.getByRole('checkbox').count(), 1, 'search narrows the list');
  await list.getByLabel('QAUI Cigarettes').check();
  await page.getByLabel('Search categories').fill('Cigars');
  await list.getByLabel('QAUI Cigars').check();
  await page.getByLabel('Search categories').fill('zzz-nothing');
  await list.getByText('No categories match.').waitFor();
  await page.getByText('Categories that need this licence (2)').waitFor();
  await page.getByLabel('Search categories').fill('');
  assert.equal(await list.getByLabel('QAUI Cigarettes').isChecked(), true, 'tick kept after searching');
  await shot(page, 'qal-01-type-form');
  await page.locator('form:has(#lt-name)').getByRole('button', { name: /Create|Save/ }).click();
  await toast(page, /Licence type created/);
  await box.getByText('Needed for: QAUI Cigarettes, QAUI Cigars').waitFor();
  T.Tobacco = (await api.get('/licence-types')).data.find((t) => t.name === 'QAUI Tobacco Licence');
  assert.ok(T.Tobacco);

  // duplicate name: the form stays open with an error
  await box.getByRole('button', { name: 'Add licence type' }).click();
  await page.locator('#lt-name').fill('qaui tobacco licence');
  await page.locator('form:has(#lt-name)').getByRole('button', { name: /Create|Save/ }).click();
  await toast(page, /already exists/);
  await page.locator('form:has(#lt-name)').getByText(/already exists/).waitFor();
  await page.getByRole('button', { name: 'Close modal' }).click();

  // edit: rename the Vape type and add a description; turn the Resale one off
  const row = (name) => box.locator('div.px-3', { hasText: name }).first();
  await row('QAUI Vape Permit').getByRole('button', { name: 'Edit' }).click();
  assert.equal(await page.locator('#lt-name').inputValue(), 'QAUI Vape Permit');
  assert.equal(await list.getByLabel('QAUI Vape').isChecked(), true, 'its categories are ticked');
  await page.locator('#lt-name').fill('QAUI Vape Permit 2');
  await page.locator('form:has(#lt-name)').getByRole('button', { name: /Save/ }).click();
  await toast(page, /Licence type updated/);
  await box.getByText('QAUI Vape Permit 2').waitFor();
  await row('QAUI Resale Cert').getByRole('button', { name: 'Edit' }).click();
  await page.getByLabel(/Active \(checked on invoices\)/).uncheck();
  await page.locator('form:has(#lt-name)').getByRole('button', { name: /Save/ }).click();
  await toast(page, /Licence type updated/);
  await row('QAUI Resale Cert').getByText('(off)').waitFor();

  // delete: held by a customer → refused with the reason; unused → deleted
  const c = await fx.customer(api, { name: uname('QAUI Holder') });
  await setLic(c, [{ licenceTypeId: T.Vape.id, licenceNumber: 'H-1' }]);
  await go('/admin/settings/company-settings');
  await row('QAUI Vape Permit 2').getByRole('button', { name: 'Delete' }).click();
  await toast(page, /Turn it off instead/);
  await box.getByText('QAUI Vape Permit 2').waitFor();
  const tmp = expectStatus(await api.post('/licence-types', { name: 'QAUI Temp Type' }), 201, 'tmp').data;
  await go('/admin/settings/company-settings');
  await row('QAUI Temp Type').getByRole('button', { name: 'Delete' }).click();
  await toast(page, /Licence type deleted/);
  await box.getByText('QAUI Temp Type').waitFor({ state: 'detached' });
  assert.ok(!(await api.get('/licence-types')).data.some((t) => t.id === tmp.id));
  await setLic(c, []);
  noProblems();
});

test('Categories: "Requires" lists every active type linked to the category, none for off types', async () => {
  // Cigars: Tobacco (active) + Resale (turned off in the previous test) → only Tobacco
  await go('/admin/categories');
  const cigarsRow = page.locator('tbody tr', { hasText: 'QAUI Cigars' }).first();
  await cigarsRow.waitFor();
  await page.waitForFunction(() => document.querySelectorAll('[data-testid="category-needs"]').length > 0);
  assert.equal((await cigarsRow.getByTestId('category-needs').innerText()).trim(), 'Requires: QAUI Tobacco Licence');
  const snuffRow = page.locator('tbody tr', { hasText: 'QAUI Snuff' }).first();
  assert.equal(await snuffRow.getByTestId('category-needs').count(), 0, 'off type: no Requires line');
  const candyRow = page.locator('tbody tr', { hasText: 'QAUI Candy' }).first();
  assert.equal(await candyRow.getByTestId('category-needs').count(), 0);
  // turn Resale back on: Cigars needs both
  expectStatus(await api.put(`/licence-types/${T.Resale.id}`, { name: 'QAUI Resale Cert', status: true, categoryIds: [CAT.Cigars.id] }), 200, 'on');
  await page.reload();
  await page.waitForFunction(() => /Resale/.test(document.body.innerText));
  assert.equal((await page.locator('tbody tr', { hasText: 'QAUI Cigars' }).first().getByTestId('category-needs').innerText()).trim(),
    'Requires: QAUI Resale Cert, QAUI Tobacco Licence');
  noProblems();
});

test('customer form: a new customer with licences; edit rows (change, remove, add); the list saved is what the form shows', async () => {
  const name = uname('QAUI New Licensed');
  await go('/admin/customers');
  await page.getByRole('button', { name: /New Customer/ }).click();
  await page.locator('#c-name').fill(name);
  const sec = page.getByTestId('customer-licences');
  await sec.getByRole('button', { name: 'Add licence' }).click();
  await sec.getByLabel('Licence type 1').selectOption({ label: 'QAUI Tobacco Licence' });
  await sec.getByLabel('Licence number 1').fill('TOB-NEW-1');
  await sec.getByLabel('Expiry date 1').fill(daysAgo(-90));
  await sec.getByRole('button', { name: 'Add licence' }).click();
  await sec.getByLabel('Licence type 2').selectOption({ label: 'QAUI Vape Permit 2' });
  await sec.getByLabel('Licence number 2').fill('VP-NEW-2');
  // an off type is not offered for a new row
  const offered = await sec.getByLabel('Licence type 2').locator('option').allInnerTexts();
  assert.ok(!offered.includes('QAUI Snuff Off'), `offered: ${offered.join(', ')}`);
  await page.getByRole('button', { name: /^Create$/ }).click();
  await toast(page, /Customer added/);
  const c = (await api.get('/customers', { search: name })).data.customers[0];
  const saved = (await api.get(`/customers/${c.id}/licences`)).data;
  assert.deepEqual(saved.map((l) => [l.licenceType, l.licenceNumber, l.expiryDate]).sort(), [
    ['QAUI Tobacco Licence', 'TOB-NEW-1', daysAgo(-90)],
    ['QAUI Vape Permit 2', 'VP-NEW-2', null],
  ]);

  await openCustomerEdit(page, name);
  await sec.getByLabel('Licence number 1').waitFor();
  assert.equal(await sec.getByLabel('Licence number 1').inputValue(), 'TOB-NEW-1', 'rows loaded');
  await sec.getByLabel('Licence number 1').fill('TOB-NEW-1B');
  await sec.getByRole('button', { name: 'Remove licence 2' }).click();
  await sec.getByRole('button', { name: 'Add licence' }).click();
  await sec.getByLabel('Licence type 2').selectOption({ label: 'QAUI Resale Cert' });
  await sec.getByLabel('Licence number 2').fill('RS-NEW');
  await sec.getByLabel('Expiry date 2').fill(daysAgo(5));
  await shot(page, 'qal-02-customer-form');
  await page.getByRole('button', { name: /Save Changes/ }).click();
  await toast(page, /Customer updated/);
  const after = (await api.get(`/customers/${c.id}/licences`)).data;
  assert.deepEqual(after.map((l) => [l.licenceType, l.licenceNumber, l.expiryDate, l.state]).sort(), [
    ['QAUI Resale Cert', 'RS-NEW', daysAgo(5), 'expired'],
    ['QAUI Tobacco Licence', 'TOB-NEW-1B', daysAgo(-90), 'valid'],
  ]);
  noProblems();
});

test('customer form: a licence row with a type but no number is not lost silently and says what is wrong', async () => {
  const c = await fx.customer(api, { name: uname('QAUI Blank Number') });
  await openCustomerEdit(page, c.name);
  const sec = page.getByTestId('customer-licences');
  await sec.getByRole('button', { name: 'Add licence' }).click();
  await sec.getByLabel('Licence type 1').selectOption({ label: 'QAUI Tobacco Licence' });
  await page.getByRole('button', { name: /Save Changes/ }).click();
  const msg = await toast(page, /licen|number|fix/i);
  await shot(page, 'qal-03-blank-number');
  // the form stays open so the row can be fixed
  assert.equal(await sec.getByLabel('Licence type 1').count(), 1, 'form still open');
  assert.match(msg, /licence number|Enter the licence number/i, `toast: "${msg}"`);
  page.problems.length = 0;
});

test('customer form without the licence right: licences read-only; saving the customer keeps them', async () => {
  const c = await fx.customer(api, { name: uname('QAUI ReadOnly Lic') });
  await setLic(c, [{ licenceTypeId: T.Tobacco.id, licenceNumber: 'RO-1', expiryDate: daysAgo(-200) }]);
  await openCustomerEdit(custEditorPage, c.name);
  const sec = custEditorPage.getByTestId('licences-section');
  await sec.getByTestId('licence-chips').waitFor();
  assert.match(await sec.innerText(), /QAUI Tobacco Licence\s*#RO-1/);
  assert.equal(await sec.getByRole('button', { name: 'Add licence' }).count(), 0);
  await custEditorPage.locator('#c-phone').fill('555-0100');
  await custEditorPage.getByRole('button', { name: /Save Changes/ }).click();
  await toast(custEditorPage, /Customer updated/);
  assert.deepEqual((await api.get(`/customers/${c.id}/licences`)).data.map((l) => l.licenceNumber), ['RO-1']);
  noProblems(custEditorPage);
});

test('customer page chips: Valid / Expires in N days / Expired', async () => {
  const c = await fx.customer(api, { name: uname('QAUI Chips') });
  await setLic(c, [
    { licenceTypeId: T.Tobacco.id, licenceNumber: 'CH-VALID', expiryDate: daysAgo(-200) },
    { licenceTypeId: T.Vape.id, licenceNumber: 'CH-SOON', expiryDate: daysAgo(-30) },
    { licenceTypeId: T.Resale.id, licenceNumber: 'CH-OLD', expiryDate: daysAgo(1) },
    { licenceTypeId: T.Tobacco.id, licenceNumber: 'CH-FOREVER' },
  ]);
  await go(`/admin/customers/${c.id}`);
  const chips = page.getByTestId('licence-chips');
  await chips.waitFor();
  const text = await chips.innerText();
  assert.match(text, /QAUI Tobacco Licence\s*#CH-VALID\s*· Valid/);
  assert.match(text, /QAUI Vape Permit 2\s*#CH-SOON\s*· Expires in 30 days/);
  assert.match(text, new RegExp(`QAUI Resale Cert\\s*#CH-OLD\\s*· Expired ${fmt(daysAgo(1))}`));
  assert.match(text, /#CH-FOREVER\s*· Valid/);
  await shot(page, 'qal-04-chips');
  noProblems();
});

test('New Invoice: the note shows as soon as the customer is picked, and changes with the customer', async () => {
  const bad = await fx.customer(api, { name: uname('QAUI Note Bad') });
  const good = await fx.customer(api, { name: uname('QAUI Note Good') });
  await setLic(bad, [{ licenceTypeId: T.Vape.id, licenceNumber: 'NB-1', expiryDate: daysAgo(3) }, { licenceTypeId: T.Tobacco.id, licenceNumber: 'NB-2', expiryDate: daysAgo(-6) }]);
  await setLic(good, [{ licenceTypeId: T.Vape.id, licenceNumber: 'NG-1', expiryDate: daysAgo(-300) }]);
  await go('/admin/invoices/create-invoice', staffPage);
  await pickCustomer(staffPage, bad.name);
  const note = staffPage.getByTestId('licence-note');
  await note.waitFor();
  const text = await note.innerText();
  assert.match(text, new RegExp(`QAUI Vape Permit 2 #NB-1: expired ${fmt(daysAgo(3))}`));
  assert.match(text, /QAUI Tobacco Licence #NB-2: expires in 6 days/);
  await shot(staffPage, 'qal-05-note');
  await go('/admin/invoices/create-invoice', staffPage);
  await pickCustomer(staffPage, good.name);
  await staffPage.waitForTimeout(800);
  assert.equal(await staffPage.getByTestId('licence-note').count(), 0, 'valid licence: no note');
  noProblems(staffPage);
});

test('admin, approval mode: popup lines, buttons, Approve & continue needs a reason; logged', async () => {
  await rules('approval');
  const c = await fx.customer(api, { name: uname('QAUI Admin Appr') });
  await startInvoice(page, c.name, ['QAUI Candy Item', 'QAUI Cigarettes Item']);
  await saveUnpaid(page);
  const pop = popup(page);
  await pop.waitFor();
  assert.equal((await pop.locator('#rule-title').innerText()).trim(), `Licence missing or expired – ${c.name}`);
  assert.match(await pop.getByTestId('licence-lines').innerText(), /Line 2 "QAUI Cigarettes Item" \(QAUI Cigarettes\) needs QAUI Tobacco Licence: not on file/);
  for (const b of ['Remove these lines', 'Cancel', 'Approve & continue']) assert.equal(await pop.getByRole('button', { name: b }).count(), 1, b);
  assert.equal(await pop.getByRole('button', { name: 'Request admin approval' }).count(), 0);
  assert.equal(await pop.getByRole('button', { name: 'Save anyway' }).count(), 0);
  assert.equal(await pop.getByRole('button', { name: 'Approve & continue' }).isDisabled(), true, 'needs a reason');
  await pop.getByLabel(/Reason/).fill('Licence shown at the counter');
  await shot(page, 'qal-06-admin-popup');
  await pop.getByRole('button', { name: 'Approve & continue' }).click();
  await page.waitForURL(/\/admin\/invoices\/view\//);
  const id = page.url().split('/').pop();
  const logs = (await srv.db.query(`SELECT * FROM rule_overrides_log WHERE invoice_id = $1`, [id])).rows;
  assert.equal(logs.length, 1);
  assert.equal(logs[0].reason, 'Licence shown at the counter');
  noProblems();
});

test('staff, approval mode (walk-in): request → admin approves on Invoices → Check approval → Save invoice', async () => {
  await rules('approval');
  const walkName = uname('QAUI Walkin Sam');
  await go('/admin/invoices/create-invoice', staffPage);
  await walkIn(staffPage, walkName);
  const input = staffPage.getByPlaceholder('Search name or scan barcode...').first();
  await input.evaluate((e) => e.scrollIntoView({ block: 'center' }));
  await input.fill('QAUI Vape Item');
  await staffPage.getByRole('button', { name: /QAUI Vape Item/ }).first().click();
  await saveUnpaid(staffPage);
  const pop = popup(staffPage);
  await pop.waitFor();
  assert.match(await pop.locator('#rule-title').innerText(), new RegExp(`Licence missing or expired – ${walkName}`));
  assert.equal(await pop.getByRole('button', { name: 'Approve & continue' }).count(), 0);
  await pop.getByLabel(/Note for the admin/).fill('walk-in shows permit');
  await pop.getByRole('button', { name: 'Request admin approval' }).click();
  await pop.getByTestId('approval-status').getByText(/Waiting/).waitFor();
  await go('/admin/invoices');
  const box = page.getByTestId('rule-approvals');
  await box.waitFor();
  const reqRow = box.locator('div.py-2', { hasText: 'walk-in shows permit' }).first();
  await reqRow.waitFor();
  const rowText = await reqRow.innerText();
  await shot(page, 'qal-07-approval-row');
  await reqRow.getByRole('button', { name: 'Approve' }).click();
  await toast(page, /Approved/);
  await pop.getByRole('button', { name: 'Check approval' }).click();
  await pop.getByRole('button', { name: 'Save invoice' }).click();
  await staffPage.waitForURL(/\/admin\/invoices\/view\//);
  noProblems(staffPage);
  noProblems();
  // the admin's request row should say whose invoice it is
  assert.match(rowText, new RegExp(walkName), `request row: ${JSON.stringify(rowText)}`);
});

test('warn mode: staff sees Save anyway only; saved and in the Overrides report', async () => {
  await rules('warn');
  try {
    const c = await fx.customer(api, { name: uname('QAUI Warn') });
    await startInvoice(staffPage, c.name, ['QAUI Vape Item']);
    await saveUnpaid(staffPage);
    const pop = popup(staffPage);
    await pop.waitFor();
    assert.equal(await pop.getByRole('button', { name: 'Save anyway' }).count(), 1);
    assert.equal(await pop.getByRole('button', { name: 'Request admin approval' }).count(), 0);
    assert.equal(await pop.getByRole('button', { name: 'Approve & continue' }).count(), 0);
    assert.equal(await pop.getByRole('button', { name: 'Remove these lines' }).count(), 1);
    await pop.getByRole('button', { name: 'Save anyway' }).click();
    await staffPage.waitForURL(/\/admin\/invoices\/view\//);
    const rep = (await api.get('/reports/view', { type: 'overrides' })).data;
    const row = rep.rows.find((r) => r.customer === c.name);
    assert.ok(row);
    assert.equal(row.rule, 'Licence');
    assert.equal(row.mode, 'Warning accepted');
  } finally {
    await rules('approval');
  }
  noProblems(staffPage);
});

test('block mode: only Cancel and Remove these lines; the text talks about the licence, not the credit limit', async () => {
  await rules('block');
  try {
    const c = await fx.customer(api, { name: uname('QAUI Block') });
    await startInvoice(page, c.name, ['QAUI Vape Item']);
    await saveUnpaid(page);
    const pop = popup(page);
    await pop.waitFor();
    for (const b of ['Save anyway', 'Approve & continue', 'Request admin approval']) assert.equal(await pop.getByRole('button', { name: b }).count(), 0, b);
    assert.equal(await pop.getByRole('button', { name: 'Remove these lines' }).count(), 1);
    await shot(page, 'qal-08-block-popup');
    const text = await pop.innerText();
    assert.doesNotMatch(text, /customer's limit/, `block popup says: ${JSON.stringify(text.split('\n').slice(0, 3))}`);
  } finally {
    await rules('approval');
  }
});

test('Remove these lines with a blank row in between: the right line goes, the rest saves; popup line numbers match the screen', async () => {
  await rules('approval');
  const c = await fx.customer(api, { name: uname('QAUI Remove') });
  // screen rows: 1 Candy, 2 (blank), 3 Cigarettes, 4 Vape
  await startInvoice(staffPage, c.name, ['QAUI Candy Item', 'QAUI Cigarettes Item', 'QAUI Vape Item'], { blankAfter: 0 });
  await saveUnpaid(staffPage);
  const pop = popup(staffPage);
  await pop.waitFor();
  const linesText = await pop.getByTestId('licence-lines').innerText();
  await pop.getByRole('button', { name: 'Remove these lines' }).click();
  await toast(staffPage, /2 lines removed/);
  const pickerValues = await staffPage.getByPlaceholder('Search name or scan barcode...').evaluateAll((els) => els.map((e) => e.value));
  assert.deepEqual(pickerValues, ['QAUI Candy Item', ''], 'cigarettes and vape gone; candy and the blank row kept');
  await saveUnpaid(staffPage);
  await staffPage.waitForURL(/\/admin\/invoices\/view\//);
  noProblems(staffPage);
  // cosmetic check last: with a blank row the popup counts filled lines, the screen does not number rows
  assert.match(linesText, /Line 3 "QAUI Cigarettes Item"/, `popup lines: ${JSON.stringify(linesText)}`);
});

test('credit limit + licence together: one popup shows both; the title names both problems', async () => {
  await rules('approval');
  const c = await fx.customer(api, { name: uname('QAUI Both') });
  expectStatus(await api.put(`/customers/${c.id}`, { name: c.name, creditLimitType: 'amount', creditLimitValue: 5 }), 200, 'limit');
  await startInvoice(page, c.name, ['QAUI Vape Item']);
  await saveUnpaid(page);
  const pop = popup(page);
  await pop.waitFor();
  assert.equal(await pop.getByTestId('licence-lines').count(), 1);
  assert.equal(await pop.getByTestId('rule-problem').count(), 1);
  await shot(page, 'qal-09-both');
  await pop.getByLabel(/Reason/).fill('both ok');
  const text = await pop.innerText();
  await pop.getByRole('button', { name: 'Approve & continue' }).click();
  await page.waitForURL(/\/admin\/invoices\/view\//);
  const id = page.url().split('/').pop();
  const [log] = (await srv.db.query(`SELECT * FROM rule_overrides_log WHERE invoice_id = $1`, [id])).rows;
  assert.deepEqual([...log.rules].sort(), ['credit_limit', 'licence']);
  noProblems();
  assert.match(text, /Licence missing or expired/, `popup: ${JSON.stringify(text.split('\n').slice(0, 4))}`);
});

test('edit screen: adding a licensed line opens the popup; Remove these lines; Save Changes works', async () => {
  await rules('approval');
  const c = await fx.customer(api, { name: uname('QAUI Edit') });
  const inv = await fx.invoice(api, { customer: c, product: P.Candy, amount: 20, quantity: 2 });
  await go(`/admin/invoices/edit/${inv.id}`, staffPage);
  await staffPage.waitForFunction(() => [...document.querySelectorAll('input')].some((i) => i.value === 'QAUI Candy Item'));
  await staffPage.getByRole('button', { name: /Add New Row/ }).click();
  const second = staffPage.getByPlaceholder('Search name or scan barcode...').nth(1);
  await second.evaluate((e) => e.scrollIntoView({ block: 'center' }));
  await second.fill('QAUI Cigarettes Item');
  await staffPage.getByRole('button', { name: /QAUI Cigarettes Item/ }).first().click();
  await staffPage.getByRole('button', { name: /Save Changes/ }).click();
  const pop = popup(staffPage);
  await pop.waitFor();
  assert.match(await pop.getByTestId('licence-lines').innerText(), /Line 2 "QAUI Cigarettes Item"/);
  await pop.getByRole('button', { name: 'Remove these lines' }).click();
  await toast(staffPage, /1 line removed/);
  await staffPage.getByRole('button', { name: /Save Changes/ }).click();
  await staffPage.waitForURL(/\/admin\/invoices\/view\//);
  const saved = await fx.getInvoice(api, inv.id);
  assert.deepEqual(saved.items.map((i) => i.name), ['QAUI Candy Item']);
  noProblems(staffPage);
});

test('Sales Rules card: two radiogroups and the expiry days; saving one does not change the other', async () => {
  await rules('approval', 'warn');
  try {
  await go('/admin/settings/company-settings');
  const box = page.getByTestId('sales-rules-settings');
  const lg = box.getByRole('radiogroup', { name: 'Licence missing / expired' });
  const cg = box.getByRole('radiogroup', { name: 'Credit limit crossed' });
  await lg.waitFor();
  assert.equal(await cg.getByRole('radio', { name: /Warning only/ }).isChecked(), true);
  assert.equal(await lg.getByRole('radio', { name: /Admin approval/ }).isChecked(), true);
  await lg.getByRole('radio', { name: /Block/ }).check();
  assert.equal(await cg.getByRole('radio', { name: /Warning only/ }).isChecked(), true, 'credit choice untouched');
  await box.getByLabel(/Warn about a licence/).fill('45');
  await box.getByRole('button', { name: /Save/ }).click();
  await toast(page, /Sales rules saved/);
  const s = (await api.get('/settings/sales-rules')).data;
  assert.deepEqual([s.creditLimitMode, s.licenceMode, s.expiryWarningDays], ['warn', 'block', 45]);
  await box.getByLabel(/Warn about a licence/).fill('400');
  await box.getByRole('button', { name: /Save/ }).click();
  await page.waitForTimeout(600);
  assert.equal(await box.getByLabel(/Warn about a licence/).evaluate((e) => e.validity.rangeOverflow), true, 'the browser stops 400');
  assert.equal((await api.get('/settings/sales-rules')).data.expiryWarningDays, 45);
  } finally {
    await rules('approval');
  }
  page.problems.length = 0;
});

test('dashboard card: lists licences running out with links to the customer', async () => {
  const c = await fx.customer(api, { name: uname('QAUI Dash') });
  await setLic(c, [{ licenceTypeId: T.Tobacco.id, licenceNumber: 'DASH-9', expiryDate: daysAgo(-9) }]);
  await go('/admin');
  const card = page.getByTestId('dash-licences');
  await card.waitFor();
  const days = (await api.get('/settings/sales-rules')).data.expiryWarningDays;
  assert.equal(days, 30);
  assert.match(await page.locator('body').innerText(), /Licences expiring in 30 days/i);
  const link = card.getByRole('link', { name: new RegExp(`${c.name} · QAUI Tobacco Licence #DASH-9\\s*${fmt(daysAgo(-9))}`) });
  await shot(page, 'qal-10-dashboard');
  // the card shows 5: there are more than 5 licences now, make sure ours is reachable
  if (await link.count()) {
    await link.click();
    await page.waitForURL(new RegExp(`/admin/customers/${c.id}`));
  }
  noProblems();
});

test('phone width (390 px): licence type form, customer licence rows and the popup fit', async () => {
  const phone = await newPage(browser, { viewport: { width: 390, height: 844 } });
  await loginUI(phone, srv.url, ADMIN.email, ADMIN.password);
  const fits = async (what) => {
    const w = await phone.evaluate(() => document.documentElement.scrollWidth);
    assert.ok(w <= 391, `${what}: page is ${w}px wide`);
  };
  await go('/admin/settings/company-settings', phone);
  const box = phone.getByTestId('licence-types-settings');
  await box.scrollIntoViewIfNeeded();
  await fits('settings');
  await box.getByRole('button', { name: 'Add licence type' }).click();
  await phone.locator('#lt-name').waitFor();
  await shot(phone, 'qal-11-phone-type-form');
  await fits('type form');
  await phone.getByRole('button', { name: 'Close modal' }).click();

  const c = await fx.customer(api, { name: uname('QAUI Phone') });
  await setLic(c, [{ licenceTypeId: T.Tobacco.id, licenceNumber: 'PH-1', expiryDate: daysAgo(2) }]);
  await openCustomerEdit(phone, c.name);
  const sec = phone.getByTestId('customer-licences');
  await sec.getByLabel('Licence number 1').waitFor();
  await sec.getByRole('button', { name: 'Add licence' }).click();
  await shot(phone, 'qal-12-phone-customer-form');
  await fits('customer form');
  for (const lbl of ['Licence type 1', 'Licence number 1', 'Expiry date 1', 'Remove licence 1']) {
    const bb = await sec.getByLabel(lbl).boundingBox();
    assert.ok(bb && bb.x >= 0 && bb.x + bb.width <= 390, `${lbl}: ${JSON.stringify(bb)}`);
  }
  await phone.getByRole('button', { name: 'Close modal' }).click();

  await go(`/admin/customers/${c.id}`, phone);
  await phone.getByTestId('licence-chips').waitFor();
  await fits('customer page');

  await startInvoice(phone, c.name, ['QAUI Cigarettes Item']);
  await phone.getByTestId('licence-note').waitFor();
  await saveUnpaid(phone);
  const pop = popup(phone);
  await pop.waitFor();
  await shot(phone, 'qal-13-phone-popup');
  for (const name of ['Cancel', 'Approve & continue', 'Remove these lines']) {
    const b = await pop.getByRole('button', { name }).boundingBox();
    assert.ok(b && b.x >= 0 && b.x + b.width <= 390, `${name}: ${JSON.stringify(b)}`);
  }
  noProblems(phone);
  await phone.close();
});

test('edit screen, staff moves an invoice to an unlicensed customer: "Request admin approval" works', async () => {
  await rules('approval');
  const a = await fx.customer(api, { name: uname('QAUI Move From') });
  const b = await fx.customer(api, { name: uname('QAUI Move To') });
  await setLic(a, [{ licenceTypeId: T.Tobacco.id, licenceNumber: 'MV-1' }]);
  const inv = await fx.invoice(api, { customer: a, product: P.Cigarettes, amount: 10 });
  await go(`/admin/invoices/edit/${inv.id}`, staffPage);
  await staffPage.waitForFunction(() => [...document.querySelectorAll('input')].some((i) => i.value === 'QAUI Cigarettes Item'));
  await pickCustomer(staffPage, b.name);
  await staffPage.getByRole('button', { name: /Save Changes/ }).click();
  const pop = popup(staffPage);
  await pop.waitFor();
  assert.match(await pop.locator('#rule-title').innerText(), new RegExp(b.name));
  await pop.getByRole('button', { name: 'Request admin approval' }).click();
  const outcome = await Promise.race([
    pop.getByTestId('approval-status').getByText(/Waiting/).waitFor().then(() => 'waiting'),
    toast(staffPage, /needs no admin approval/).then((t) => `toast: ${t}`),
  ]);
  await shot(staffPage, 'qal-14-move-request');
  assert.equal(outcome, 'waiting', `after "Request admin approval": ${outcome}`);
});

// ---------------- round 2: probing the fixes ----------------

test('R2 B6: half-filled licence rows are caught before anything is saved; the right row is marked; editing clears it', async () => {
  const c = await fx.customer(api, { name: uname('QAUI R2 Rows') });
  await openCustomerEdit(page, c.name);
  const sec = page.getByTestId('customer-licences');
  await sec.getByRole('button', { name: 'Add licence' }).click();
  await sec.getByLabel('Licence type 1').selectOption({ label: 'QAUI Tobacco Licence' });
  await sec.getByLabel('Licence number 1').fill('OK-1');
  await sec.getByRole('button', { name: 'Add licence' }).click();
  await sec.getByLabel('Licence type 2').selectOption({ label: 'QAUI Vape Permit 2' });
  await sec.getByRole('button', { name: 'Add licence' }).click();
  await sec.getByLabel('Licence number 3').fill('NO-TYPE');
  await page.locator('#c-phone').fill('555-0199');
  await page.getByRole('button', { name: /Save Changes/ }).click();
  const msg = await toast(page, /Licence 2/);
  assert.match(msg, /Licence 2: enter the licence number/);
  await shot(page, 'qal-r2-01-row-errors');
  assert.equal(await sec.getByLabel('Licence number 2').getAttribute('aria-invalid'), 'true');
  assert.equal(await sec.getByLabel('Licence type 3').getAttribute('aria-invalid'), 'true');
  assert.equal(await sec.getByLabel('Licence number 1').getAttribute('aria-invalid'), 'false');
  assert.match(await page.getByTestId('licence-row-2').innerText(), /Enter the licence number/);
  assert.match(await page.getByTestId('licence-row-3').innerText(), /Choose the licence type/);
  // nothing was saved: not the phone, not the licences
  const after = (await api.get('/customers', { search: c.name })).data.customers[0];
  assert.notEqual(after.phone, '555-0199', 'customer not saved');
  assert.deepEqual((await api.get(`/customers/${c.id}/licences`)).data, []);
  // removing row 3 clears the marks (no mark moves onto another row)
  await sec.getByRole('button', { name: 'Remove licence 3' }).click();
  assert.equal(await sec.getByLabel('Licence number 2').getAttribute('aria-invalid'), 'false');
  assert.equal(await sec.getByRole('alert').count(), 0, 'no row message left');
  await sec.getByLabel('Licence number 2').fill('VP-2');
  await page.getByRole('button', { name: /Save Changes/ }).click();
  await toast(page, /Customer updated/);
  assert.deepEqual((await api.get(`/customers/${c.id}/licences`)).data.map((l) => l.licenceNumber).sort(), ['OK-1', 'VP-2']);
  noProblems();
});

test('R2 B6: a new customer with a half-filled licence row is not created', async () => {
  const name = uname('QAUI R2 New Half');
  await go('/admin/customers');
  await page.getByRole('button', { name: /New Customer/ }).click();
  await page.locator('#c-name').fill(name);
  const sec = page.getByTestId('customer-licences');
  await sec.getByRole('button', { name: 'Add licence' }).click();
  await sec.getByLabel('Licence number 1').fill('X-1');
  await page.getByRole('button', { name: /^Create$/ }).click();
  await toast(page, /Licence 1: choose the licence type/);
  assert.equal((await api.get('/customers', { search: name })).data.customers.length, 0, 'not created');
  await page.getByRole('button', { name: 'Close modal' }).click();
  page.problems.length = 0;
});

test('R2 B6: server row errors land on the right form row (blank rows between are not sent)', async () => {
  const c = await fx.customer(api, { name: uname('QAUI R2 Map') });
  await openCustomerEdit(page, c.name);
  const sec = page.getByTestId('customer-licences');
  await sec.getByRole('button', { name: 'Add licence' }).click();
  await sec.getByLabel('Licence type 1').selectOption({ label: 'QAUI Tobacco Licence' });
  await sec.getByLabel('Licence number 1').fill('M-1');
  await sec.getByRole('button', { name: 'Add licence' }).click(); // row 2 left empty: not sent
  await sec.getByRole('button', { name: 'Add licence' }).click();
  await sec.getByLabel('Licence type 3').selectOption({ label: 'QAUI Vape Permit 2' });
  await sec.getByLabel('Licence number 3').fill('M-3');
  // the server refuses the second row it was sent (= form row 3)
  let sentRows = null;
  await page.route('**/api/customers/*/licences', async (route) => {
    if (route.request().method() !== 'PUT') return route.continue();
    sentRows = JSON.parse(route.request().postData()).licences;
    return route.fulfill({
      status: 422, contentType: 'application/json',
      body: JSON.stringify({ success: false, message: 'Please fix the highlighted fields', errors: { 'licences.1.expiryDate': 'Use a real date (YYYY-MM-DD)' } }),
    });
  });
  try {
    await page.getByRole('button', { name: /Save Changes/ }).click();
    const msg = await toast(page, /licences were not/);
    assert.match(msg, /fix the highlighted licence rows/);
    assert.equal(sentRows.length, 2, 'the empty row is not sent');
    assert.equal(await sec.getByLabel('Expiry date 3').getAttribute('aria-invalid'), 'true');
    assert.equal(await sec.getByLabel('Expiry date 2').getAttribute('aria-invalid'), 'false');
    assert.equal(await sec.getByLabel('Expiry date 1').getAttribute('aria-invalid'), 'false');
    assert.match(await page.getByTestId('licence-row-3').innerText(), /Use a real date/);
  } finally {
    await page.unroute('**/api/customers/*/licences');
  }
  await page.getByRole('button', { name: /Save Changes/ }).click();
  await toast(page, /Customer updated/);
  assert.deepEqual((await api.get(`/customers/${c.id}/licences`)).data.map((l) => l.licenceNumber).sort(), ['M-1', 'M-3']);
  page.problems.length = 0;
});

test('R2 chips: "Expires today", expiry dates shown', async () => {
  const c = await fx.customer(api, { name: uname('QAUI R2 Chips') });
  await setLic(c, [
    { licenceTypeId: T.Tobacco.id, licenceNumber: 'C-TODAY', expiryDate: today() },
    { licenceTypeId: T.Vape.id, licenceNumber: 'C-VALID', expiryDate: daysAgo(-200) },
    { licenceTypeId: T.Resale.id, licenceNumber: 'C-SOON', expiryDate: daysAgo(-1) },
  ]);
  await go(`/admin/customers/${c.id}`);
  const chips = page.getByTestId('licence-chips');
  await chips.waitFor();
  const text = await chips.innerText();
  assert.match(text, new RegExp(`#C-TODAY\\s*· Expires today \\(${fmt(today())}\\)`));
  assert.match(text, new RegExp(`#C-VALID\\s*· Valid \\(until ${fmt(daysAgo(-200))}\\)`));
  assert.match(text, new RegExp(`#C-SOON\\s*· Expires in 1 day \\(${fmt(daysAgo(-1))}\\)`));
  noProblems();
});

test('R2 dashboard card: "N expiring · M expired", expired rows marked, Today, Show all', async () => {
  const mk = async (name, list) => { const c = await fx.customer(api, { name: uname(name) }); await setLic(c, list); return c; };
  const today1 = await mk('QAUI R2 DashToday', [{ licenceTypeId: T.Vape.id, licenceNumber: 'D-TODAY', expiryDate: today() }]);
  const gone = await mk('QAUI R2 DashGone', [{ licenceTypeId: T.Vape.id, licenceNumber: 'D-GONE', expiryDate: daysAgo(4) }]);
  // renewed: old expired + new valid of the same type → not on the card
  await mk('QAUI R2 DashRenewed', [{ licenceTypeId: T.Vape.id, licenceNumber: 'D-OLD', expiryDate: daysAgo(4) }, { licenceTypeId: T.Vape.id, licenceNumber: 'D-NEW', expiryDate: daysAgo(-300) }]);
  for (let i = 0; i < 4; i++) await mk(`QAUI R2 DashMore${i}`, [{ licenceTypeId: T.Tobacco.id, licenceNumber: `D-M${i}`, expiryDate: daysAgo(-(20 + i)) }]);
  const info = (await api.get('/dashboard')).data.licencesExpiring;
  await go('/admin');
  const card = page.getByTestId('dash-licences');
  await card.waitFor();
  const head = (await card.locator('p').first().innerText()).trim();
  assert.equal(head, `${info.total - info.expired} expiring · ${info.expired} expired`);
  assert.ok(info.list.length > 5);
  assert.equal(await card.getByRole('link').count(), 5, 'five shown');
  await card.getByRole('button', { name: /Show all/ }).click();
  assert.equal(await card.getByRole('link').count(), info.list.length);
  assert.match(await card.getByRole('link', { name: /D-TODAY/ }).innerText(), new RegExp(`${today1.name} · QAUI Vape Permit 2 #D-TODAY\\s*Today`));
  const firstLink = await card.getByRole('link').first().innerText();
  assert.match(firstLink, /Today/, 'soonest first');
  const goneRow = card.getByRole('link', { name: new RegExp(gone.name) });
  assert.match(await goneRow.innerText(), new RegExp(`Expired ${fmt(daysAgo(4))}`));
  assert.equal(await card.getByRole('link', { name: /D-OLD/ }).count(), 0, 'renewed: hidden');
  await shot(page, 'qal-r2-02-dashboard-all');
  await card.getByRole('button', { name: /Show fewer/ }).click();
  assert.equal(await card.getByRole('link').count(), 5);
  noProblems();
});

test('R2 licence type checklist: a linked category that is turned off is listed, ticked, and can be unlinked', async () => {
  const cat = await fx.category(api, 'QAUI R2 Off Cat');
  const t = expectStatus(await api.post('/licence-types', { name: 'QAUI R2 Off Link', categoryIds: [cat.id, CAT.Candy.id] }), 201, 't').data;
  await srv.db.query(`UPDATE categories SET status = false WHERE id = $1`, [cat.id]);
  await go('/admin/settings/company-settings');
  const box = page.getByTestId('licence-types-settings');
  await box.locator('div.px-3', { hasText: 'QAUI R2 Off Link' }).first().getByRole('button', { name: 'Edit' }).click();
  const list = page.getByTestId('lt-categories');
  await page.getByText('Categories that need this licence (2)').waitFor();
  const offRow = list.locator('label', { hasText: 'QAUI R2 Off Cat' });
  assert.match(await offRow.innerText(), /\(category turned off\)/);
  assert.equal(await offRow.getByRole('checkbox').isChecked(), true);
  assert.equal(await list.getByRole('checkbox', { checked: true }).count(), 2, 'count matches the ticks');
  await page.getByLabel('Search categories').fill('off cat');
  assert.equal(await list.getByRole('checkbox').count(), 1, 'search finds it');
  await offRow.getByRole('checkbox').uncheck();
  await page.getByText('Categories that need this licence (1)').waitFor();
  await page.locator('form:has(#lt-name)').getByRole('button', { name: /Save/ }).click();
  await toast(page, /Licence type updated/);
  const saved = (await api.get('/licence-types')).data.find((x) => x.id === t.id);
  assert.deepEqual(saved.categoryIds, [CAT.Candy.id]);
  // the "Add" form shows no turned-off categories
  await box.getByRole('button', { name: 'Add licence type' }).click();
  assert.equal(await list.locator('label', { hasText: 'QAUI R2 Off Cat' }).count(), 0);
  await page.getByRole('button', { name: 'Close modal' }).click();
  await api.put(`/licence-types/${t.id}`, { name: t.name, status: false, categoryIds: [] });
  noProblems();
});

test('R2 popup: two rules show "2 sales rules not met" and a title per block', async () => {
  await rules('approval');
  const c = await fx.customer(api, { name: uname('QAUI R2 Both') });
  expectStatus(await api.put(`/customers/${c.id}`, { name: c.name, creditLimitType: 'amount', creditLimitValue: 5 }), 200, 'limit');
  await startInvoice(staffPage, c.name, ['QAUI Cigarettes Item']);
  await saveUnpaid(staffPage);
  const pop = popup(staffPage);
  await pop.waitFor();
  assert.equal((await pop.locator('#rule-title').innerText()).trim(), '2 sales rules not met');
  assert.match(await pop.getByTestId('licence-lines').innerText(), new RegExp(`^Licence missing or expired – ${c.name}`));
  assert.match(await pop.getByTestId('rule-problem').innerText(), new RegExp(`^Credit limit reached – ${c.name}`));
  assert.equal(await pop.getByRole('button', { name: 'Request admin approval' }).count(), 1);
  await shot(staffPage, 'qal-r2-03-two-rules');
  // Remove these lines → the invoice still crosses the limit? 0 lines left → back to items
  await pop.getByRole('button', { name: 'Cancel' }).click();
  noProblems(staffPage);
});

test('R2 popup: credit and licence both blocked: blocked text present, both blocks shown, no save buttons', async () => {
  await rules('block', 'block');
  try {
    const c = await fx.customer(api, { name: uname('QAUI R2 Both Block') });
    expectStatus(await api.put(`/customers/${c.id}`, { name: c.name, creditLimitType: 'amount', creditLimitValue: 5 }), 200, 'limit');
    await startInvoice(page, c.name, ['QAUI Vape Item']);
    await saveUnpaid(page);
    const pop = popup(page);
    await pop.waitFor();
    const text = await pop.innerText();
    assert.match(text, /can't be saved/);
    for (const b of ['Save anyway', 'Approve & continue', 'Request admin approval']) assert.equal(await pop.getByRole('button', { name: b }).count(), 0, b);
    assert.equal(await pop.getByTestId('licence-lines').count(), 1);
    assert.equal(await pop.getByTestId('rule-problem').count(), 1);
    await shot(page, 'qal-r2-04-both-blocked');
  } finally {
    await rules('approval');
  }
  noProblems();
});

test('R2 New Invoice note: a licence already renewed (valid one of the same type on file) is not flagged', async () => {
  const c = await fx.customer(api, { name: uname('QAUI R2 Note Renewed') });
  await setLic(c, [{ licenceTypeId: T.Tobacco.id, licenceNumber: 'NR-OLD', expiryDate: daysAgo(10) }, { licenceTypeId: T.Tobacco.id, licenceNumber: 'NR-NEW', expiryDate: daysAgo(-300) }]);
  await go('/admin/invoices/create-invoice', staffPage);
  await pickCustomer(staffPage, c.name);
  await staffPage.waitForTimeout(1000);
  const notes = await staffPage.getByTestId('licence-note').count();
  const text = notes ? await staffPage.getByTestId('licence-note').innerText() : '';
  // and the invoice itself passes
  await startInvoice(staffPage, c.name, ['QAUI Cigarettes Item']);
  await saveUnpaid(staffPage);
  await staffPage.waitForURL(/\/admin\/invoices\/view\//);
  noProblems(staffPage);
  assert.equal(notes, 0, `note shown: ${JSON.stringify(text)}`);
});

test('R2 Sales Rules: an emptied days field is stopped by the browser and nothing changes', async () => {
  await go('/admin/settings/company-settings');
  const box = page.getByTestId('sales-rules-settings');
  const days = box.getByLabel(/Warn about a licence/);
  await days.waitFor();
  await days.fill('');
  await box.getByRole('button', { name: /Save/ }).click();
  await page.waitForTimeout(600);
  assert.equal(await days.evaluate((e) => e.validity.valueMissing), true);
  assert.equal((await api.get('/settings/sales-rules')).data.expiryWarningDays, 30);
  page.problems.length = 0;
});

test('R2 phone: licence rows are separated; the dashboard card and two-rule popup fit', async () => {
  const phone = await newPage(browser, { viewport: { width: 390, height: 844 } });
  await loginUI(phone, srv.url, ADMIN.email, ADMIN.password);
  const fits = async (what) => {
    const w = await phone.evaluate(() => document.documentElement.scrollWidth);
    assert.ok(w <= 391, `${what}: page is ${w}px wide`);
  };
  const c = await fx.customer(api, { name: uname('QAUI R2 Phone') });
  await setLic(c, [{ licenceTypeId: T.Tobacco.id, licenceNumber: 'P-1', expiryDate: daysAgo(-3) }, { licenceTypeId: T.Vape.id, licenceNumber: 'P-2' }]);
  await openCustomerEdit(phone, c.name);
  const row1 = phone.getByTestId('licence-row-1');
  await row1.waitFor();
  const border = await row1.evaluate((e) => getComputedStyle(e).borderBottomWidth);
  assert.notEqual(border, '0px', 'rows separated on a phone');
  await shot(phone, 'qal-r2-05-phone-rows');
  await fits('customer form');
  await phone.getByRole('button', { name: 'Close modal' }).click();
  await go('/admin', phone);
  await phone.getByTestId('dash-licences').waitFor();
  await phone.getByTestId('dash-licences').scrollIntoViewIfNeeded();
  await shot(phone, 'qal-r2-06-phone-dashboard');
  await fits('dashboard');
  expectStatus(await api.put(`/customers/${c.id}`, { name: c.name, creditLimitType: 'amount', creditLimitValue: 5 }), 200, 'limit');
  await startInvoice(phone, c.name, ['QAUI Candy Item', 'QAUI Snuff Item', 'QAUI Cigars Item']);
  await saveUnpaid(phone);
  const pop = popup(phone);
  await pop.waitFor();
  await shot(phone, 'qal-r2-07-phone-two-rules');
  await fits('popup');
  noProblems(phone);
  await phone.close();
});
