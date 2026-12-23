// Minimum selling price in a headless browser (REQ-11): the category margin, the product form warning, the
// below-minimum popup on New Invoice (the right holder's note, an approver's login or PIN, Pending
// approval), the Pending Approvals page with its menu count, and a held quotation.
// Own database and port: billing_autotest_minprice_ui on 3734.
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { startServer, Api, ADMIN, expectStatus } from '../lib/harness.js';
import * as fx from '../lib/fixtures.js';
import { launch, newPage, loginUI, shot, toast } from '../lib/browser.js';

const SELLS = {
  invoices: { view: true, create: true }, invoices_unpaid: { view: true, edit: true }, invoice_history: { view: true },
  customers: { view: true }, products: { view: true, edit: true }, quotations: { view: true, create: true, edit: true },
};

let srv;
let api;
let browser;
let page; // admin
let staffPage; // sells; no "Sell below minimum price", no "See cost prices"
let approverPage;
let staff;
let approver;
let cat;
let lighter; // cost 10, priced 9.00 at every level: below its 12.00 minimum once the margin is 20 %

before(async () => {
  srv = await startServer({ name: 'billing_autotest_minprice_ui', port: 3734 });
  api = await new Api(srv.url).login(ADMIN.email, ADMIN.password);
  cat = await fx.category(api, 'Min UI Lighters');
  lighter = await fx.product(api, { name: 'Min UI Lighter Case', cost: 10, price: 9, quantity: 1000, categoryId: cat.id });
  await fx.customer(api, { name: 'Min UI Customer' });
  staff = await fx.staff(api, srv.url, { ...SELLS, product_cost: {} });
  approver = await fx.staff(api, srv.url, { sell_below_minimum: { view: true }, invoices: { view: true }, invoices_unpaid: { view: true } });
  browser = await launch();
  page = await newPage(browser);
  await loginUI(page, srv.url, ADMIN.email, ADMIN.password);
  staffPage = await newPage(browser);
  await loginUI(staffPage, srv.url, staff.username, staff.password);
  approverPage = await newPage(browser);
  await loginUI(approverPage, srv.url, approver.username, approver.password);
});
after(async () => {
  await browser?.close();
  await srv?.stop();
});

const noProblems = (p = page) => assert.deepEqual(p.problems, [], 'no console errors or page errors');
const stockOf = async () => Number((await api.get(`/products/${lighter.id}`)).data.quantity);
async function startInvoice(p, path = '/admin/invoices/create-invoice') {
  await p.goto(`${srv.url}${path}`);
  await p.getByPlaceholder(/Search saved customers/).fill('Min UI Customer');
  await p.getByRole('button', { name: /Min UI Customer/ }).first().click();
  await p.getByPlaceholder('Search name or scan barcode...').first().fill('Min UI Lighter');
  await p.getByRole('button', { name: /Min UI Lighter Case/ }).first().click();
}
async function saveUnpaid(p) {
  await p.getByRole('button', { name: /^Next/ }).click();
  await p.getByRole('button', { name: /^Not Paid/ }).first().click();
  await p.getByRole('button', { name: /^Done/ }).click();
}

test('Categories: the admin sets the minimum profit and the list shows it', async () => {
  await page.goto(`${srv.url}/admin/categories`);
  const row = page.locator('tbody tr', { hasText: 'Min UI Lighters' }).first();
  await row.waitFor();
  assert.match(await row.innerText(), /Cost\b(?! \+)/, 'no margin yet: the cost is the minimum');
  await row.getByRole('button', { name: 'Actions' }).click();
  await page.getByRole('button', { name: /^Edit$/ }).first().click();
  await page.getByLabel('Minimum profit: $ or %').selectOption('percent');
  await page.getByLabel('Minimum profit', { exact: true }).fill('20');
  await shot(page, 'minprice-01-category');
  await page.getByRole('button', { name: /Save|Update/ }).last().click();
  await toast(page, /Category updated/);
  await page.locator('tbody tr', { hasText: 'Cost + 20%' }).first().waitFor();
  assert.equal(Number((await api.get('/categories/options')).data.find((c) => c.id === cat.id).minMarginPercent), 20);
  noProblems();
});

test('product form: a yellow warning beside each price level below the minimum; it still saves', async () => {
  await page.goto(`${srv.url}/admin/products/edit/${lighter.id}`);
  const warn = (k) => page.getByTestId(`below-minimum-${k}`);
  await warn('selling_price').waitFor();
  assert.match(await warn('selling_price').innerText(), /Below the minimum price \$12\.00 \(cost \+ 20%\)/);
  assert.equal(await page.locator('[data-testid^="below-minimum-"]').count(), 3, 'all three levels are at 9.00');
  assert.equal(await warn('cost').count(), 0);
  // at the minimum the warning goes; one cent under it is back
  await page.locator('#top_customer_price').fill('12');
  assert.equal(await warn('top_customer_price').count(), 0);
  await page.locator('#top_customer_price').fill('11.99');
  await warn('top_customer_price').waitFor();
  await page.locator('#top_customer_price').fill('12');
  // the minimum follows the cost as it is typed
  await page.locator('#cost').fill('7.5');
  assert.equal(await page.locator('[data-testid^="below-minimum-"]').count(), 0, '7.50 + 20 % = 9.00');
  await page.locator('#cost').fill('10');
  await warn('jobber_price').waitFor();
  await shot(page, 'minprice-02-product-form');
  await page.getByRole('button', { name: /Save|Update/ }).last().click();
  await toast(page, /Product updated/);
  const saved = (await api.get(`/products/${lighter.id}`)).data;
  assert.deepEqual([Number(saved.selling_price), Number(saved.top_customer_price), Number(saved.jobber_price)], [9, 12, 9]);
  noProblems();
});

test('staff without "See cost prices": no Cost field, no Cost column and no warning on the product form', async () => {
  await staffPage.goto(`${srv.url}/admin/products`);
  await staffPage.locator('tbody tr', { hasText: 'Min UI Lighter Case' }).first().waitFor();
  const heads = await staffPage.locator('thead th').allInnerTexts();
  assert.ok(heads.some((h) => /Selling/i.test(h)) && !heads.some((h) => /^Cost$/i.test(h.trim())), heads.join(','));
  await staffPage.goto(`${srv.url}/admin/products/edit/${lighter.id}`);
  await staffPage.locator('#selling_price').waitFor();
  assert.equal(await staffPage.locator('#cost').count(), 0);
  assert.equal(await staffPage.locator('[data-testid^="below-minimum-"]').count(), 0);
  noProblems(staffPage);
});

test('admin below the minimum: the popup shows the price and the minimum, and saves with a note', async () => {
  await startInvoice(page);
  // said as soon as the price is there, before the save
  await page.getByTestId('line-below-minimum').getByText('Below the minimum price $12.00').waitFor();
  await saveUnpaid(page);
  const pop = page.getByTestId('below-minimum-popup');
  await pop.waitFor();
  assert.match(await pop.getByTestId('below-minimum-lines').innerText(), /Min UI Lighter Case[\s\S]*\$9\.00[\s\S]*\$12\.00/);
  assert.equal(await pop.getByTestId('below-minimum-approver').count(), 0, 'no approver needed');
  const save = pop.getByRole('button', { name: 'Save below minimum' });
  assert.equal(await save.isDisabled(), true, 'a note is needed');
  await pop.getByLabel(/Note/).fill('Clearing the old cases');
  await shot(page, 'minprice-03-admin-popup');
  await save.click();
  await toast(page, /Invoice INV_\d+ created/);
  await page.waitForURL(/\/admin\/invoices\/view\//);
  const row = (await api.get('/reports/view', { type: 'overrides' })).data.rows[0];
  assert.deepEqual([row.rule, row.reason], ['Minimum price', 'Clearing the old cases']);
  noProblems();
});

test('staff below the minimum: only "Below minimum price, needs approval"; an approver\'s login on their screen saves it', async () => {
  await startInvoice(staffPage);
  const note = staffPage.getByTestId('line-below-minimum');
  await note.waitFor();
  assert.equal(await note.innerText(), 'Below minimum price, needs approval');
  await shot(staffPage, 'minprice-04-staff-typing');
  await saveUnpaid(staffPage);
  const pop = staffPage.getByTestId('below-minimum-popup');
  await pop.waitFor();
  const text = await pop.innerText();
  assert.match(text, /Below minimum price, needs approval/);
  assert.match(await pop.getByTestId('below-minimum-lines').innerText(), /Line 1 "Min UI Lighter Case"/);
  assert.ok(!/12\.00|10\.00|Minimum\b|Cost/.test(text), `no minimum or cost for staff: ${text}`);
  const save = pop.getByRole('button', { name: 'Approve & save' });
  assert.equal(await save.isDisabled(), true);
  // their own login approves nothing
  await pop.getByLabel(/Approver's email or username/).fill(staff.username);
  await pop.getByLabel(/Approver's password/).fill(staff.password);
  await pop.getByLabel(/Note/).fill('Regular buyer');
  await save.click();
  await toast(staffPage, /Wrong login or PIN, or that person can't approve/);
  assert.equal(await pop.getByLabel(/Approver's password/).inputValue(), '', 'the password is cleared after a try');
  await pop.getByLabel(/Approver's email or username/).fill(approver.username);
  await pop.getByLabel(/Approver's password/).fill(approver.password);
  await shot(staffPage, 'minprice-04-staff-popup-login');
  await save.click();
  await toast(staffPage, /Invoice INV_\d+ created/);
  await staffPage.waitForURL(/\/admin\/invoices\/view\//);
  const log = (await srv.db.query(`SELECT l.reason, u.username FROM rule_overrides_log l JOIN users u ON u.id = l.approved_by ORDER BY l.created_at DESC LIMIT 1`)).rows[0];
  assert.deepEqual([log.reason, log.username], ['Regular buyer', approver.username]);
  noProblems(staffPage);
});

test('an approval PIN: the admin sets it on Users, the approver is picked on the staff screen; a wrong PIN is refused', async () => {
  await page.goto(`${srv.url}/admin/users`);
  const row = page.locator('tbody tr', { hasText: approver.username }).first();
  await row.waitFor();
  await row.getByRole('button', { name: 'Actions' }).click();
  await page.getByRole('button', { name: /^Approval PIN$/ }).first().click();
  await page.getByLabel(/New PIN/).fill('482600');
  await page.getByRole('button', { name: 'Save PIN' }).click();
  await toast(page, /Approval PIN saved/);

  await startInvoice(staffPage);
  await saveUnpaid(staffPage);
  const pop = staffPage.getByTestId('below-minimum-popup');
  await pop.waitFor();
  await pop.getByRole('radio', { name: 'Approval PIN' }).check();
  await pop.getByLabel('Approver', { exact: true }).selectOption({ label: 'Staff' });
  await pop.getByLabel('Approval PIN', { exact: true }).last().fill('0000');
  await pop.getByLabel(/Note/).fill('Counter sale');
  const save = pop.getByRole('button', { name: 'Approve & save' });
  await save.click();
  await toast(staffPage, /Wrong login or PIN/);
  await pop.locator('#approver-pin').fill('482600');
  await shot(staffPage, 'minprice-05-staff-popup-pin');
  await save.click();
  await toast(staffPage, /Invoice INV_\d+ created/);
  await staffPage.waitForURL(/\/admin\/invoices\/view\//);
  noProblems(staffPage);
  noProblems();
});

test('Pending approval: staff save it, the invoice page says so and offers no print or payment; the approver approves it from Pending Approvals', async () => {
  const before = await stockOf();
  await startInvoice(staffPage);
  await saveUnpaid(staffPage);
  const pop = staffPage.getByTestId('below-minimum-popup');
  await pop.waitFor();
  await pop.getByRole('tab', { name: 'Ask for approval later' }).click();
  await pop.getByTestId('below-minimum-pending').waitFor();
  assert.equal(await pop.getByTestId('below-minimum-approver').count(), 0);
  await pop.getByLabel(/Note for the approver/).fill('Wants a case price');
  await shot(staffPage, 'minprice-06-staff-popup-pending');
  await pop.getByRole('button', { name: 'Save as Pending approval' }).click();
  await toast(staffPage, /saved as Pending approval/);
  await staffPage.waitForURL(/\/admin\/invoices\/view\//);
  const note = staffPage.getByTestId('pending-approval-note');
  await note.waitFor();
  assert.match(await note.innerText(), /Pending approval[\s\S]*Wants a case price[\s\S]*stock is held/);
  for (const name of [/PDF/, /^Print$/, /Email/, /Mark as Paid/, /^Edit$/]) assert.equal(await staffPage.getByRole('button', { name }).or(staffPage.getByRole('link', { name })).count(), 0, `${name}`);
  assert.equal(await stockOf(), before - 1, 'the stock is held');
  await shot(staffPage, 'minprice-07-invoice-pending');
  // staff find invoices by searching (REQ-14.02): it is under its own tab
  await staffPage.goto(`${srv.url}/admin/invoices`);
  await staffPage.getByPlaceholder(/^Search by/).fill('Min UI Customer');
  await staffPage.getByRole('tab', { name: 'Pending approval' }).click();
  await staffPage.locator('tbody tr', { hasText: /pending approval/i }).first().waitFor();
  assert.equal(await staffPage.getByRole('link', { name: 'Pending Approvals' }).count(), 0, 'no menu entry for staff');

  // the approver: a count beside the menu entry, the list, a note is needed
  await approverPage.goto(`${srv.url}/admin`);
  const count = approverPage.getByTestId('price-approvals-count');
  await count.waitFor();
  assert.equal((await count.innerText()).trim(), '1');
  await approverPage.getByRole('link', { name: /Pending Approvals/ }).click();
  const card = approverPage.getByTestId('price-approval');
  await card.waitFor();
  assert.match(await card.innerText(), /Invoice INV_\d+ · Min UI Customer · \$9\.00[\s\S]*Wants a case price[\s\S]*Min UI Lighter Case[\s\S]*\$9\.00[\s\S]*\$12\.00[\s\S]*\$10\.00/);
  await shot(approverPage, 'minprice-08-pending-approvals');
  await card.getByRole('button', { name: 'Approve' }).click();
  await toast(approverPage, /Add a note/);
  await card.getByLabel(/Note for INV_/).fill('OK for a case');
  await card.getByRole('button', { name: 'Approve' }).click();
  await toast(approverPage, /approved: it is now an unpaid invoice/);
  await approverPage.getByTestId('price-approvals-empty').waitFor();
  await count.waitFor({ state: 'detached' });
  await approverPage.getByRole('tab', { name: 'Decided' }).click();
  await approverPage.getByTestId('price-approval').first().waitFor();
  assert.match(await approverPage.getByTestId('price-approval').first().innerText(), /Approved by Staff[\s\S]*OK for a case/i);
  const inv = (await srv.db.query(`SELECT status FROM invoices ORDER BY created_at DESC LIMIT 1`)).rows[0];
  assert.equal(inv.status, 'unpaid');
  assert.equal(await stockOf(), before - 1);
  noProblems(staffPage);
  noProblems(approverPage);
});

test('Pending Approvals: a rejected invoice is cancelled and its stock is back', async () => {
  const before = await stockOf();
  await startInvoice(staffPage);
  await saveUnpaid(staffPage);
  const pop = staffPage.getByTestId('below-minimum-popup');
  await pop.waitFor();
  await pop.getByRole('tab', { name: 'Ask for approval later' }).click();
  await pop.getByLabel(/Note for the approver/).fill('Try once more');
  await pop.getByRole('button', { name: 'Save as Pending approval' }).click();
  await toast(staffPage, /saved as Pending approval/);
  assert.equal(await stockOf(), before - 1);

  await approverPage.goto(`${srv.url}/admin/price-approvals`);
  const card = approverPage.getByTestId('price-approval');
  await card.waitFor();
  await card.getByLabel(/Note for INV_/).fill('Not this time');
  await card.getByRole('button', { name: 'Reject' }).click();
  await toast(approverPage, /rejected\. Its stock is back/);
  await approverPage.getByTestId('price-approvals-empty').waitFor();
  assert.equal(await stockOf(), before);
  // the staff member's invoice page now shows it cancelled, with the approver's note
  await staffPage.reload();
  await staffPage.getByTestId('cancelled-note').waitFor();
  assert.match(await staffPage.getByTestId('price-approval-note').innerText(), /rejected by Staff[\s\S]*Not this time/);
  noProblems(staffPage);
  noProblems(approverPage);
});

test('a quotation below the minimum saved as Pending approval is held: no PDF, Mark as sent or Approve until it is approved', async () => {
  await startInvoice(staffPage, '/admin/quotations/create');
  await staffPage.getByRole('button', { name: 'Save Quotation' }).click();
  const pop = staffPage.getByTestId('below-minimum-popup');
  await pop.waitFor();
  await pop.getByRole('tab', { name: 'Ask for approval later' }).click();
  assert.match(await pop.getByTestId('below-minimum-pending').innerText(), /not sent or converted until an approver approves/);
  await pop.getByLabel(/Note for the approver/).fill('Quote for 50 cases');
  await pop.getByRole('button', { name: 'Save as Pending approval' }).click();
  await toast(staffPage, /waits for approval/);
  await staffPage.waitForURL(/\/admin\/quotations\/view\//);
  const state = staffPage.getByTestId('quote-price-approval');
  await state.waitFor();
  assert.match(await state.innerText(), /Pending approval[\s\S]*Quote for 50 cases/);
  for (const name of [/PDF/, /^Print$/, /Mark as sent/, /^Approve$/]) assert.equal(await staffPage.getByRole('button', { name }).or(staffPage.getByRole('link', { name })).count(), 0, `${name}`);
  await shot(staffPage, 'minprice-09-quotation-pending');

  const id = staffPage.url().split('/').pop();
  const req = (await api.get('/price-approvals')).data.find((a) => a.documentId === id);
  expectStatus(await api.post(`/price-approvals/${req.id}/decide`, { approve: true, note: 'Fine' }), 200, 'approve');
  await staffPage.reload();
  await staffPage.getByRole('button', { name: /Mark as sent/ }).waitFor();
  assert.equal(await staffPage.getByTestId('quote-price-approval').count(), 0);
  noProblems(staffPage);
});

test('Settings: the shop\'s minimum profit in $; a typed price is warned about and cleared at once, on New and Fast invoice', async () => {
  const other = await fx.category(api, 'Min UI Wraps');
  await fx.product(api, { name: 'Min UI Dollar Wrap', cost: 1, price: 2, quantity: 100, categoryId: other.id });
  await page.goto(`${srv.url}/admin/settings/company-settings`);
  const card = page.getByTestId('min-profit-settings');
  await card.getByLabel('Minimum profit', { exact: true }).fill('0.25');
  assert.match(await card.getByTestId('min-profit-example').innerText(), /below \$10\.25/);
  assert.ok((await card.getByLabel('Minimum profit', { exact: true }).boundingBox()).width > 150, 'the number box has room');
  await card.scrollIntoViewIfNeeded();
  await shot(page, 'minprice-10-settings');
  await card.getByRole('button', { name: /Save|Update/ }).click();
  await toast(page, /Minimum profit saved/);
  await page.goto(`${srv.url}/admin/categories`);
  assert.match(await page.locator('tbody tr', { hasText: 'Min UI Wraps' }).first().innerText(), /Cost \+ \$0\.25/);

  await page.goto(`${srv.url}/admin/invoices/create-invoice`);
  await page.getByPlaceholder('Search name or scan barcode...').first().fill('Min UI Dollar');
  await page.getByRole('button', { name: /Min UI Dollar Wrap/ }).first().click();
  const price = page.locator('tbody input[step="0.01"]').first();
  const note = page.getByTestId('line-below-minimum');
  await price.fill('1.24');
  await note.getByText('Below the minimum price $1.25').waitFor();
  await price.fill('1.25');
  await note.waitFor({ state: 'detached' });

  await page.goto(`${srv.url}/admin/invoices/fast`);
  await page.getByLabel('Item code', { exact: true }).waitFor();
  await page.keyboard.press('F3');
  await page.getByRole('dialog', { name: 'Find item' }).getByLabel('Find item').fill('Min UI Dollar');
  await page.getByRole('button', { name: /Min UI Dollar Wrap/ }).first().click();
  await page.locator('input[data-col="rate"]').first().fill('1.1');
  await note.getByText('Below the minimum price $1.25').waitFor();
  await shot(page, 'minprice-11-fast');
  noProblems();
});
