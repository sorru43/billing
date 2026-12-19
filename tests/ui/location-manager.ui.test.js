// Module 8 in a headless browser: "Create manager login" on Warehouses & Shops and the Manager column,
// the manager's own view (their nav, their location's stock, their transfers, no billing pages), the
// manager picker on the location form, and adding by matrix grid on New Transfer.
// Own database and port: billing_autotest_managers_ui on 3772.
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { startServer, Api, ADMIN, expectStatus } from '../lib/harness.js';
import * as fx from '../lib/fixtures.js';
import { launch, newPage, loginUI, shot, toast } from '../lib/browser.js';

let srv;
let api;
let browser;
let page;
let main;
let wh1;
let shop;
let cat;
const MANAGER = { username: 'shopmgr', password: 'Shop-Manager-123' };

const at = async (productId, locationId) =>
  (await srv.db.query(`SELECT quantity FROM product_stock WHERE product_id = $1 AND location_id = $2`, [productId, locationId])).rows[0]?.quantity ?? 0;
const location = async (body) => expectStatus(await api.post('/locations', { canSell: true, ...body }), 201, 'location').data;
// a product counted at each location given: [[loc, n], ...]
const product = async (name, counts) => {
  const id = (await fx.product(api, { name, quantity: 0, categoryId: cat.id })).id;
  for (const [loc, n] of counts) await fx.countAt(api, id, loc.id, n);
  return id;
};

before(async () => {
  srv = await startServer({ name: 'billing_autotest_managers_ui', port: 3772 });
  api = await new Api(srv.url).login(ADMIN.email, ADMIN.password);
  cat = await fx.category(api);
  main = (await api.get('/locations/options')).data.find((l) => l.isDefault);
  wh1 = await location({ code: 'WH1', name: 'UI Mgr Warehouse', type: 'warehouse' });
  shop = await location({ code: 'SHOP1', name: 'UI Mgr Shop', type: 'shop' });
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
const row = (text, pg = page) => pg.locator('tbody tr', { hasText: text });

test('Warehouses & Shops: Create manager login makes a login tied to the shop, shown as its manager', async () => {
  await go('/admin/locations');
  await row('UI Mgr Shop').waitFor();
  await row('UI Mgr Shop').getByRole('button', { name: 'Actions' }).click();
  await page.getByRole('button', { name: 'Create manager login' }).click();
  const form = page.getByTestId('manager-login-form');
  await form.getByLabel('First name').fill('Maya');
  await form.getByLabel('Last name').fill('Ortiz');
  await form.getByLabel('Employee code').fill(MANAGER.username);
  await form.getByLabel('Password').fill(MANAGER.password);
  await shot(page, 'mgr-01-create-login');
  await form.getByRole('button', { name: 'Create Login' }).click();
  await toast(page, /Manager login created for UI Mgr Shop: they sign in as shopmgr/);
  await page.waitForFunction(() => [...document.querySelectorAll('tbody tr')].some((tr) => /UI Mgr Shop[\s\S]*Maya Ortiz/.test(tr.innerText)));

  // the picker on the form has them, chosen
  await row('UI Mgr Shop').getByRole('button', { name: 'Actions' }).click();
  await page.getByRole('button', { name: /^Edit$/ }).first().click();
  const picker = page.getByTestId('location-form').getByLabel('Manager');
  await page.waitForFunction(() => document.querySelector('#loc-manager')?.selectedOptions[0]?.textContent.includes('Maya Ortiz'));
  assert.match(await picker.locator('option:checked').innerText(), /Maya Ortiz · Location Manager/);
  assert.equal(await page.getByTestId('manager-warning').count(), 0, 'a manager tied here needs no warning');
  await page.getByRole('button', { name: 'Close modal' }).click();
  noProblems();
});

test('Warehouses & Shops: the picker warns about someone who still sees every location; a second manager login is confirmed first', async () => {
  const role = expectStatus(await api.post('/roles', { roleName: 'UI Mgr Clerk', status: true }), 201, 'role').data;
  expectStatus(await api.post('/users', {
    firstName: 'Ravi', lastName: 'Untied', username: 'raviuntied', password: 'Ravi-Untied-123', roleId: role.id, status: true,
  }), 201, 'user');
  await go('/admin/locations');
  await row('UI Mgr Shop').getByRole('button', { name: 'Actions' }).click();
  await page.getByRole('button', { name: /^Edit$/ }).first().click();
  const form = page.getByTestId('location-form');
  await page.waitForFunction(() => [...(document.querySelector('#loc-manager')?.options || [])].some((o) => o.textContent.includes('Ravi Untied')));
  await form.getByLabel('Manager').selectOption({ label: 'Ravi Untied' });
  assert.equal(
    (await page.getByTestId('manager-warning').innerText()).trim(),
    'Ravi Untied is not tied to a location and sees every location.',
  );
  await shot(page, 'mgr-01b-picker-warning');
  await page.getByRole('button', { name: 'Close modal' }).click();

  await row('UI Mgr Shop').getByRole('button', { name: 'Actions' }).click();
  await page.getByRole('button', { name: 'Create manager login' }).click();
  const ask = page.getByRole('dialog').filter({ hasText: 'UI Mgr Shop already has a manager' });
  await ask.getByText(/Maya Ortiz manages UI Mgr Shop now/).waitFor();
  await ask.getByRole('button', { name: 'Cancel' }).click();
  assert.equal(await page.getByTestId('manager-login-form').count(), 0, 'cancelled: no login form');
  await row('UI Mgr Shop').getByRole('button', { name: 'Actions' }).click();
  await page.getByRole('button', { name: 'Create manager login' }).click();
  await ask.getByRole('button', { name: 'Create another login' }).click();
  await page.getByTestId('manager-login-form').waitFor();
  await page.getByRole('button', { name: 'Close modal' }).click();
  noProblems();
});

test('a Location Manager sees only their nav and their own stock, never the total, and no billing pages', async () => {
  await product('UI Mgr Split Widget', [[wh1, 30], [shop, 7]]);
  await product('UI Mgr Short Item', [[wh1, 90], [shop, 1]]);
  const p = await product('UI Mgr Moved Item', [[wh1, 20]]);
  expectStatus(await api.post('/transfers', { fromLocationId: wh1.id, toLocationId: shop.id, items: [{ productId: p, quantity: 4 }] }), 201);
  expectStatus(await api.post('/transfers', { fromLocationId: wh1.id, toLocationId: main.id, items: [{ productId: p, quantity: 2 }] }), 201);

  const mgr = await newPage(browser);
  await loginUI(mgr, srv.url, MANAGER.username, MANAGER.password);
  const nav = mgr.locator('aside nav');
  await nav.getByText('Products', { exact: true }).waitFor();
  const navText = await nav.innerText();
  for (const shown of ['Dashboard', 'Products', 'Transfers']) assert.match(navText, new RegExp(shown), `${shown} in the nav`);
  for (const hidden of ['Invoices', 'Quotations', 'Customers', 'Payment', 'Returns', 'Receiv', 'Reports', 'Users', 'Warehouses & Shops', 'Expenses']) {
    assert.doesNotMatch(navText, new RegExp(hidden), `${hidden} not in the nav`);
  }

  // dashboard: the shop's stock and its transfers only
  await mgr.getByText('Inventory · UI Mgr Shop').waitFor();
  const low = mgr.getByTestId('dash-low-stock').locator('xpath=../..');
  await low.getByText('UI Mgr Short Item').waitFor();
  const transfers = mgr.getByTestId('dash-transfers');
  await transfers.getByText(/UI Mgr Warehouse → UI Mgr Shop/).waitFor();
  assert.doesNotMatch(await transfers.innerText(), new RegExp(main.name), 'a transfer elsewhere is not shown');
  assert.equal(await mgr.getByText(/Sales \(live invoices\)/).count(), 0);
  assert.equal((await mgr.getByTestId('dash-welcome').innerText()).trim(), 'Welcome back! Stay on top of your stock today.', 'no invoices in the greeting');
  await shot(mgr, 'mgr-02-dashboard');

  await go('/admin/products', mgr);
  await mgr.getByRole('columnheader', { name: 'Qty at UI Mgr Shop' }).waitFor();
  const r = row('UI Mgr Split Widget', mgr);
  await r.waitFor();
  const cells = await r.locator('td').allInnerTexts();
  assert.ok(cells.includes('7'), 'the shop count');
  assert.ok(!cells.includes('37'), 'no total');
  await shot(mgr, 'mgr-03-products');

  for (const path of ['/admin/invoices', '/admin/quotations', '/admin/customers', '/admin/payments', '/admin/locations']) {
    await go(path, mgr);
    await mgr.getByText(/Unauthorized/).waitFor();
  }
  noProblems(mgr);
  await mgr.context().close();
});

test('a Location Manager opens a product\'s stock page read-only: their location only, no prices, no Adjust; the grid on a phone has no Total', async () => {
  const id = await product('UI Mgr Stock Page Item', [[wh1, 12], [shop, 5]]);
  const mgr = await newPage(browser);
  await loginUI(mgr, srv.url, MANAGER.username, MANAGER.password);
  await go('/admin/products?search=UI%20Mgr%20Stock%20Page', mgr);
  await row('UI Mgr Stock Page Item', mgr).getByRole('link', { name: /UI Mgr Stock Page Item/ }).click();
  await mgr.waitForURL(new RegExp(`/admin/products/stock/${id}$`));
  const head = mgr.getByTestId('product-stock-page');
  await head.getByRole('heading', { name: 'UI Mgr Stock Page Item' }).waitFor();
  const catName = (await api.get('/categories/options')).data.find((c) => c.id === cat.id).name;
  assert.match(await head.innerText(), new RegExp(catName), 'the category');
  assert.equal(await head.getByRole('link', { name: 'Edit' }).count(), 0, 'no edit right, no Edit link');
  const stock = mgr.getByTestId('product-stock');
  await stock.getByTestId('stock-row').first().waitFor();
  assert.equal(await stock.getByTestId('stock-row').count(), 1, 'their location only');
  assert.match(await stock.getByTestId('stock-row').innerText(), /UI Mgr Shop[\s\S]*5/);
  assert.equal(await stock.getByTestId('stock-total').count(), 0, 'no business total');
  assert.equal(await mgr.getByRole('button', { name: 'Adjust' }).count(), 0, 'no Adjust without the right');
  assert.equal(await mgr.getByText(/\$/).count(), 0, 'no prices anywhere on the page');
  await shot(mgr, 'mgr-03b-stock-page');

  await mgr.setViewportSize({ width: 390, height: 844 });
  await go('/admin/stock?search=UI%20Mgr%20Stock%20Page', mgr);
  const r = mgr.getByTestId('stock-row').filter({ hasText: 'UI Mgr Stock Page Item' });
  await r.waitFor();
  assert.deepEqual(await r.getByTestId('stock-cell').allInnerTexts(), ['5']);
  assert.equal(await mgr.getByTestId('stock-total').count(), 0, 'no Total column');
  assert.equal(await mgr.getByRole('columnheader', { name: 'Total' }).count(), 0);
  assert.equal(await mgr.getByLabel('Location').count(), 0, 'no location picker');
  const w = await mgr.evaluate(() => document.documentElement.scrollWidth - document.documentElement.clientWidth);
  assert.ok(w <= 0, 'no sideways page scroll');
  await shot(mgr, 'mgr-03c-grid-phone');
  noProblems(mgr);
  await mgr.context().close();
});

test('New Transfer: add by matrix grid with what From holds; more than From holds cannot be added', async () => {
  const m = expectStatus(await api.post('/matrices', {
    name: 'UI Grid Pod', category_id: cat.id, attr1_name: 'Flavor', attr1_values: ['Mint', 'Berry'], attr2_name: 'Size', attr2_values: ['S', 'L'],
    cost: 5, selling_price: 10, top_customer_price: 9, jobber_price: 8,
    variants: [['Mint', 'S', 6], ['Mint', 'L', 0], ['Berry', 'S', 3], ['Berry', 'L', 2]].map(([option1, option2, quantity]) => ({
      option1, option2, quantity, cost: 5, selling_price: 10, top_customer_price: 9, jobber_price: 8,
    })),
  }), 201, 'matrix').data;
  const variants = (await api.get(`/matrices/${m.id}`)).data.variants;
  const id = (o1, o2) => variants.find((v) => v.option1 === o1 && v.option2 === o2).id;

  await go(`/admin/transfers/new?from=${main.id}`);
  const form = page.getByTestId('transfer-form');
  await form.locator('#trf-to').selectOption(wh1.id);
  await form.getByLabel('Or pick by matrix grid').selectOption({ label: 'UI Grid Pod' });
  await form.getByRole('button', { name: 'Open grid' }).click();
  const grid = page.getByRole('dialog', { name: 'UI Grid Pod' });
  await grid.getByText(`6 at ${main.name}`).waitFor();
  assert.equal(await grid.getByLabel('Mint L quantity').isDisabled(), true, 'nothing at From');
  assert.equal(await grid.getByText(/\$/).count(), 0, 'no prices on a transfer');
  await grid.getByLabel('Mint S quantity').fill('7');
  await grid.getByText(/more than what is at/).waitFor();
  assert.equal(await grid.getByRole('button', { name: 'Add to Transfer' }).isDisabled(), true);
  await grid.getByLabel('Mint S quantity').fill('4');
  await grid.getByLabel('Berry S quantity').fill('3');
  await shot(page, 'mgr-04-transfer-grid');
  await grid.getByRole('button', { name: 'Add to Transfer' }).click();
  await toast(page, /2 variants added/);
  await page.getByTestId('trf-total').getByText('2 lines · 7 units').waitFor();
  // opened again, a cell takes only what is not on the list yet
  await form.getByRole('button', { name: 'Open grid' }).click();
  await grid.getByText(`6 at ${main.name} · 4 listed`).waitFor();
  await grid.getByLabel('Mint S quantity').fill('3');
  await grid.getByText(/more than what is at/).waitFor();
  assert.equal(await grid.getByRole('button', { name: 'Add to Transfer' }).isDisabled(), true);
  await grid.getByRole('button', { name: 'Cancel' }).click();
  await form.getByRole('button', { name: 'Move Stock' }).click();
  await toast(page, /7 units moved from/);
  await page.waitForURL(/\/admin\/transfers\/view\//);
  assert.equal(await at(id('Mint', 'S'), wh1.id), 4);
  assert.equal(await at(id('Berry', 'S'), wh1.id), 3);
  assert.equal(await at(id('Mint', 'S'), main.id), 2);
  noProblems();
});

test('Matrix form: staff tied to a location see the alerts read-only, and Apply to all keeps existing variants\' alerts', async () => {
  const prices = { cost: 1, selling_price: 2, top_customer_price: 2, jobber_price: 2 };
  const m = expectStatus(await api.post('/matrices', {
    name: 'UI Mgr Alert Matrix', category_id: cat.id, attr1_name: 'Size', attr1_values: ['S', 'M'], low_stock_alert: 4, ...prices,
    variants: [{ option1: 'S', low_stock_alert: 4, ...prices }, { option1: 'M', low_stock_alert: 6, ...prices }],
  }), 201).data;
  const seller = await fx.staff(api, srv.url, { products: { view: true, edit: true }, invoices: { create: true } });
  await srv.db.query(`UPDATE users SET location_id = $1 WHERE username = $2`, [shop.id, seller.username]);
  const pg = await newPage(browser);
  await loginUI(pg, srv.url, seller.username, seller.password);
  await go(`/admin/matrix/edit/${m.id}`, pg);
  await pg.locator('#low_stock_alert').waitFor();
  assert.equal(await pg.locator('#low_stock_alert').getAttribute('readonly'), '');
  await pg.getByLabel('Low stock alert of M (read-only)').waitFor();
  assert.ok(await pg.getByLabel('Low stock alert of M (read-only)').isDisabled());
  await pg.getByRole('button', { name: 'Apply to all variants' }).click();
  await pg.locator('form button[type="submit"]').click();
  await toast(pg, /Matrix item updated/);
  const alerts = (await srv.db.query(`SELECT option1, low_stock_alert FROM products WHERE matrix_id = $1 ORDER BY option1`, [m.id])).rows;
  assert.deepEqual(alerts.map((v) => [v.option1, v.low_stock_alert]), [['M', 6], ['S', 4]]);
  noProblems(pg);
  await pg.close();
});

test('Stock by Location: staff whose location is turned off are told so', async () => {
  const spot = await location({ code: 'OFF1', name: 'UI Mgr Off Spot', type: 'shop' });
  const keeper = await fx.staff(api, srv.url, { stock_locations: { view: true }, products: { view: true } });
  await srv.db.query(`UPDATE users SET location_id = $1 WHERE username = $2`, [spot.id, keeper.username]);
  expectStatus(await api.patch(`/locations/${spot.id}/status`, { status: false }), 200);
  try {
    const pg = await newPage(browser);
    await loginUI(pg, srv.url, keeper.username, keeper.password);
    await go('/admin/stock', pg);
    await pg.getByText('Your location is turned off').waitFor();
    await pg.close();
  } finally {
    expectStatus(await api.patch(`/locations/${spot.id}/status`, { status: true }), 200);
  }
});

test('staff tied to a location get no Settings or Roles pages, whatever their role holds', async () => {
  const s = await fx.staff(api, srv.url, { settings: { view: true, edit: true }, roles: { view: true, edit: true }, users: { view: true }, products: { view: true } });
  await srv.db.query(`UPDATE users SET location_id = $1 WHERE username = $2`, [shop.id, s.username]);
  const pg = await newPage(browser);
  await loginUI(pg, srv.url, s.username, s.password);
  await go('/admin/products', pg);
  await pg.locator('a[href="/admin/users"]').first().waitFor({ state: 'attached' });
  assert.equal(await pg.locator('a[href="/admin/roles"]').count(), 0, 'no Roles nav');
  assert.equal(await pg.locator('a[href="/admin/settings/company-settings"]').count(), 0, 'no Settings nav');
  for (const path of ['/admin/roles', '/admin/settings/company-settings']) {
    await go(path, pg);
    await pg.getByText('You don’t have access to this page').waitFor();
  }
  noProblems(pg);
  await pg.close();
});

test('Stock by Location names no location for a Location Manager who has none', async () => {
  const body = { firstName: 'No', lastName: 'Where', username: 'uinowhere', password: 'No-Where-12345' };
  expectStatus(await api.post(`/locations/${shop.id}/manager-login`, body), 201);
  await srv.db.query(`UPDATE users SET location_id = NULL WHERE username = $1`, [body.username]);
  const pg = await newPage(browser);
  await loginUI(pg, srv.url, body.username, body.password);
  await go('/admin/stock', pg);
  await pg.getByTestId('stock-own').getByText('You see no location (ask an admin).').waitFor();
  assert.equal(await pg.getByText('Your location is turned off').count(), 0);
  await pg.close();
});

test("Receive Stock names a tied clerk's own location; the stock page links only references they may open", async () => {
  const id = await product('UI Mgr Clerk Ref', [[shop, 5]]);
  const sold = expectStatus(await api.post('/invoices', {
    invoiceDate: new Date().toISOString().slice(0, 10), customerName: 'Walk-in', customerId: null, priceLevel: 'selling', locationId: shop.id,
    items: [{ productId: id, quantity: 1, rate: 10 }], payment: { isNotPaid: true },
  }), 201).data;
  const clerk = await fx.staff(api, srv.url, { receiving: { view: true, create: true }, products: { view: true } });
  await srv.db.query(`UPDATE users SET location_id = $1 WHERE username = $2`, [shop.id, clerk.username]);
  const pg = await newPage(browser);
  await loginUI(pg, srv.url, clerk.username, clerk.password);
  await go('/admin/receiving/new', pg);
  await pg.getByTestId('own-location').getByText('UI Mgr Shop').waitFor();
  await go(`/admin/products/stock/${id}`, pg);
  await pg.getByText(sold.invoiceNumber).waitFor();
  assert.equal(await pg.getByRole('link', { name: sold.invoiceNumber }).count(), 0, 'no Invoices right: plain text');
  assert.equal(await page.goto(`${srv.url}/admin/products/stock/${id}`).then(() => page.getByRole('link', { name: sold.invoiceNumber }).first().waitFor()).then(() => true), true, 'the admin gets the link');
  noProblems(pg);
  await pg.close();
});

test('a Location Manager given buying and billing rights sees no money, no Pay and no billing at all; Roles says why', async () => {
  const id = await product('UI Mgr Buy Widget', [[shop, 2]]);
  const vendor = expectStatus(await api.post('/vendors', { name: 'UI Mgr Buy Vendor' }), 201).data;
  const day = new Date().toISOString().slice(0, 10);
  const rcv = expectStatus(await api.post('/receivings', {
    vendorId: vendor.id, vendorName: vendor.name, receivedDate: day, priceRule: 'none', locationId: shop.id, items: [{ productId: id, quantity: 3, cost: 7 }],
  }), 201).data;
  const po = expectStatus(await api.post('/purchase-orders', { vendorId: vendor.id, orderDate: day, locationId: shop.id, items: [{ productId: id, quantity: 4 }] }), 201).data;
  const all = { view: true, create: true, edit: true, delete: true };
  const mgr = await fx.locationManager(api, srv.url, shop, { receiving: all, invoices: all, invoices_unpaid: all, invoice_history: { view: true }, quotations: all, returns: all, customers: all, full_lists: { view: true } });
  const customer = await fx.customer(api, { name: 'UI Mgr Owing Customer' });
  const pg = await newPage(browser);
  try {
    await loginUI(pg, srv.url, mgr.username, 'Manager-Test-12345');
    const noMoney = async (where) => {
      const text = await pg.locator('main').innerText();
      assert.doesNotMatch(text, /\$\s?\d|NaN/, `${where}: no money`);
      assert.doesNotMatch(text, /\bPay\b|Mark Unpaid/, `${where}: no Pay`);
    };
    await go('/admin/receiving', pg);
    await row(vendor.name, pg).first().waitFor();
    await noMoney('receivings');
    const paidWords = /\b(Unpaid|Partial|Paid)\b/;
    assert.equal(await pg.locator('thead th', { hasText: /^Status$/ }).count(), 0, 'no paid status column');
    assert.doesNotMatch(await pg.locator('tbody').innerText(), paidWords, 'receivings: no paid status');
    await go(`/admin/receiving/view/${rcv.id}`, pg);
    await pg.getByText('UI Mgr Buy Widget').first().waitFor();
    await noMoney('receiving view');
    assert.doesNotMatch(await pg.locator('main').innerText(), paidWords, 'receiving view: no paid status');
    await go('/admin/purchase-orders', pg);
    await row(po.poNumber, pg).first().waitFor();
    await noMoney('purchase orders');
    await go(`/admin/purchase-orders/view/${po.id}`, pg);
    await pg.getByText('UI Mgr Buy Widget').first().waitFor();
    await noMoney('purchase order view');
    await go(`/admin/receiving/new?po=${po.id}`, pg);
    await pg.getByText('Adjust quantities to what actually arrived; saving closes the PO.').waitFor();
    await go('/admin/receiving/new', pg);
    await pg.getByTestId('own-location').getByText('UI Mgr Shop').waitFor();
    assert.equal(await pg.getByText('Vendor Invoice Status').count(), 0, 'no paid status');
    assert.equal(await pg.getByText('When the new cost is higher than the old cost').count(), 0, 'no price rule');
    await noMoney('new receiving');
    await go('/admin/purchase-orders/new', pg);
    await pg.getByTestId('own-location').getByText('UI Mgr Shop').waitFor();
    assert.equal(await pg.locator('#po-location').count(), 0, 'no deliver-to picker: their location');
    await pg.getByRole('button', { name: 'Low Inventory' }).click();
    await pg.getByRole('button', { name: 'All quantities' }).click();
    await pg.getByLabel('Order quantity for UI Mgr Buy Widget').fill('2');
    await pg.getByText('1 product').first().waitFor();
    assert.doesNotMatch(await pg.locator('body').innerText(), /\$\s?\d|NaN/, 'the reorder list: no cost and no NaN');
    await pg.getByRole('button', { name: 'Add to Order' }).click();
    await noMoney('new purchase order');
    await go('/admin/customers', pg);
    await row(customer.name, pg).first().waitFor();
    await noMoney('customers');
    assert.equal(await pg.getByLabel('Credit limit').count(), 0, 'no credit filter');
    assert.equal(await pg.getByRole('link', { name: /UI Mgr Owing Customer/ }).count(), 0, 'no link to the statement');
    // the role's billing rights don't reach a Location Manager: no nav, no pages, no invoice figures
    await go('/admin/dashboard', pg);
    await pg.locator('main h1').first().waitFor();
    assert.equal(await pg.getByText('Recent Invoices').count(), 0, 'no recent invoices');
    assert.equal(await pg.getByText('Sales (live invoices)').count(), 0, 'no sales tile');
    for (const href of ['/admin/invoices', '/admin/quotations', '/admin/returns']) {
      assert.equal(await pg.locator(`a[href="${href}"]`).count(), 0, `no ${href} in the nav`);
    }
    for (const path of ['/admin/invoices', '/admin/quotations', '/admin/returns', '/admin/invoices/create-invoice']) {
      await go(path, pg);
      await pg.getByText('You don’t have access to this page').waitFor();
    }
    noProblems(pg);
    const role = (await api.get('/roles', { limit: 100 })).data.roles.find((r) => r.roleName === 'Location Manager');
    await go(`/admin/roles/permissions/${role.id}`);
    await page.getByTestId('manager-billing-note').getByText("don't apply to it").waitFor();
    await go('/admin/roles');
    await row('Location Manager').first().getByRole('button', { name: 'Actions' }).click();
    await page.getByRole('button', { name: 'Permissions' }).first().waitFor();
    assert.equal(await page.getByRole('button', { name: 'Delete' }).count(), 0, 'the Location Manager role has no Delete');
    await page.keyboard.press('Escape');
  } finally {
    await pg.close();
    await mgr.restore();
  }
});

test("a tied clerk pays a vendor per receiving at their location, never on account, and sees that location's figures", async () => {
  const id = await product('UI Mgr Pay Widget', [[shop, 2]]);
  const vendor = expectStatus(await api.post('/vendors', { name: 'UI Mgr Pay Vendor' }), 201).data;
  const day = new Date().toISOString().slice(0, 10);
  for (const [loc, cost] of [[wh1, 7], [shop, 5]]) {
    expectStatus(await api.post('/receivings', {
      vendorId: vendor.id, vendorName: vendor.name, receivedDate: day, priceRule: 'none', locationId: loc.id, items: [{ productId: id, quantity: 1, cost }],
    }), 201);
  }
  const clerk = await fx.staff(api, srv.url, { receiving: { view: true, edit: true } });
  await srv.db.query(`UPDATE users SET location_id = $1 WHERE username = $2`, [shop.id, clerk.username]);
  const pg = await newPage(browser);
  try {
    await loginUI(pg, srv.url, clerk.username, clerk.password);
    await go('/admin/vendors', pg);
    const line = row(vendor.name, pg).first();
    await line.waitFor();
    assert.match(await line.innerText(), /\$5\.00/, 'the Shop figure');
    assert.doesNotMatch(await line.innerText(), /\$12\.00/, 'not every location');
    assert.equal(await line.getByRole('button', { name: 'Pay', exact: true }).count(), 0, 'no Pay on account in the list');
    assert.equal(await pg.locator('thead th', { hasText: /^Pay$/ }).count(), 0, 'no Pay column');
    await go(`/admin/vendors/${vendor.id}`, pg);
    await pg.getByText('Owed to Vendor').waitFor();
    assert.equal(await pg.getByRole('button', { name: /Pay Vendor/ }).count(), 0, 'no Pay Vendor on account');
    assert.equal(await pg.getByText('Credit with Vendor').count(), 0, 'no credit: it is the office\'s');
    const pay = pg.locator('tbody').getByRole('button', { name: 'Pay', exact: true });
    assert.equal(await pay.count(), 1, 'Pay on their one receiving');
    await pay.click();
    await pg.locator('input[type="number"]').first().fill('8');
    await pg.getByText('A payment from your location pays this receiving only: at most $5.00.').waitFor();
    noProblems(pg);
  } finally {
    await pg.close();
  }
});

test('New Purchase Order: office staff choose where it delivers, or any location', async () => {
  const id = await product('UI Mgr Deliver Widget', [[shop, 1]]);
  const vendor = expectStatus(await api.post('/vendors', { name: 'UI Mgr Deliver Vendor' }), 201).data;
  await go(`/admin/purchase-orders/new?vendorId=${vendor.id}`);
  const pick = page.locator('#po-location');
  await pick.waitFor();
  assert.equal(await pick.inputValue(), '', 'any location to start');
  assert.equal(await page.getByTestId('own-location').count(), 0);
  await pick.selectOption({ label: 'UI Mgr Shop' });
  await page.getByRole('button', { name: 'Low Inventory' }).click();
  await page.getByRole('button', { name: 'All quantities' }).click();
  await page.getByLabel('Order quantity for UI Mgr Deliver Widget').fill('2');
  await page.getByRole('button', { name: 'Add to Order' }).click();
  await page.getByRole('button', { name: 'Create', exact: true }).click();
  await page.waitForURL(/purchase-orders\/view\//);
  await page.getByTestId('po-deliver-to').getByText('UI Mgr Shop').waitFor();
  const row = (await srv.db.query(`SELECT location_id FROM purchase_orders WHERE items::text LIKE $1`, [`%${id}%`])).rows[0];
  assert.equal(row.location_id, shop.id);
  noProblems();
});

test("New Purchase Order tells a tied clerk whose location is turned off why it isn't saved", async () => {
  const spot = await location({ code: 'UIOFF', name: 'UI Mgr Off Shop', type: 'shop' });
  await product('UI Mgr Off Widget', [[spot, 1]]);
  const vendor = expectStatus(await api.post('/vendors', { name: 'UI Mgr Off Vendor' }), 201).data;
  const clerk = await fx.staff(api, srv.url, { receiving: { view: true, create: true }, products: { view: true } });
  await srv.db.query(`UPDATE users SET location_id = $1 WHERE username = $2`, [spot.id, clerk.username]);
  const pg = await newPage(browser);
  try {
    await loginUI(pg, srv.url, clerk.username, clerk.password);
    await go(`/admin/purchase-orders/new?vendorId=${vendor.id}`, pg);
    await pg.getByRole('button', { name: 'Low Inventory' }).click();
    await pg.getByRole('button', { name: 'All quantities' }).click();
    await pg.getByLabel('Order quantity for UI Mgr Off Widget').fill('2');
    await pg.getByRole('button', { name: 'Add to Order' }).click();
    expectStatus(await api.patch(`/locations/${spot.id}/status`, { status: false }), 200);
    await pg.getByRole('button', { name: 'Create', exact: true }).click();
    await pg.locator('main').getByText('Your location is turned off: ask office staff to order').waitFor();
    assert.equal((await srv.db.query(`SELECT count(*)::int n FROM purchase_orders WHERE vendor_id = $1`, [vendor.id])).rows[0].n, 0);
  } finally {
    await pg.close();
    expectStatus(await api.patch(`/locations/${spot.id}/status`, { status: true }), 200);
  }
});

test("a cashier tied to a shop gets no Delete on an invoice sold elsewhere, in the view or the list", async () => {
  const id = await product('UI Mgr Inv Widget', [[shop, 5], [main, 5]]);
  const sell = async (loc) => expectStatus(await api.post('/invoices', {
    invoiceDate: new Date().toISOString().slice(0, 10), customerName: 'Walk-in', customerId: null, priceLevel: 'selling', locationId: loc.id,
    items: [{ productId: id, quantity: 1, rate: 10 }], payment: { cash: 10 },
  }), 201).data;
  // paid: only a paid invoice has Delete at all
  const away = await sell(main);
  const here = await sell(shop);
  const cashier = await fx.staff(api, srv.url, { invoices: { view: true }, invoices_paid: { view: true, delete: true }, invoice_history: { view: true }, full_lists: { view: true } });
  await srv.db.query(`UPDATE users SET location_id = $1 WHERE username = $2`, [shop.id, cashier.username]);
  const pg = await newPage(browser);
  try {
    await loginUI(pg, srv.url, cashier.username, cashier.password);
    await go(`/admin/invoices/view/${away.id}`, pg);
    await pg.getByText(away.invoiceNumber).first().waitFor();
    assert.equal(await pg.getByRole('button', { name: 'Delete' }).count(), 0, 'view: no Delete');
    await go(`/admin/invoices/view/${here.id}`, pg);
    await pg.getByRole('button', { name: 'Delete' }).waitFor();
    await go('/admin/invoices', pg);
    await row(away.invoiceNumber, pg).getByRole('button', { name: 'Actions' }).click();
    await pg.getByRole('button', { name: 'View' }).first().waitFor();
    assert.equal(await pg.getByRole('button', { name: 'Delete Invoice' }).count(), 0, 'list: no Delete');
    await pg.keyboard.press('Escape');
    await go('/admin/invoices', pg);
    await row(here.invoiceNumber, pg).getByRole('button', { name: 'Actions' }).click();
    await pg.getByRole('button', { name: 'Delete Invoice' }).waitFor();
  } finally {
    await pg.close();
  }
});

test('a tied clerk managing users gets no row actions on a Location Manager or on staff whose role they may not give', async () => {
  const clerk = await fx.staff(api, srv.url, { users: { view: true, create: true, edit: true, delete: true }, products: { view: true } });
  await srv.db.query(`UPDATE users SET location_id = $1 WHERE username = $2`, [shop.id, clerk.username]);
  const plain = await fx.staff(api, srv.url, { products: { view: true } });
  const strong = await fx.staff(api, srv.url, { products: { view: true, edit: true }, settings: { view: true } });
  await srv.db.query(`UPDATE users SET location_id = $1 WHERE username = ANY($2)`, [shop.id, [plain.username, strong.username]]);
  // a role turned off since is still theirs to manage (the server says so per row)
  await srv.db.query(`UPDATE roles SET status = false WHERE id = (SELECT role_id FROM users WHERE username = $1)`, [plain.username]);
  const mgr = await fx.locationManager(api, srv.url, shop);
  const pg = await newPage(browser);
  try {
    await loginUI(pg, srv.url, clerk.username, clerk.password);
    await go('/admin/users', pg);
    const actions = (name) => row(name, pg).getByRole('button', { name: 'Actions' });
    await row(plain.username, pg).waitFor();
    assert.equal(await actions(plain.username).count(), 1, 'staff whose role they may give');
    assert.equal(await actions(mgr.username).count(), 0, 'not the Location Manager');
    assert.equal(await actions(strong.username).count(), 0, 'not stronger staff');
    assert.equal(await actions(clerk.username).count(), 0, 'nor their own row: staff change no login of their own');
  } finally {
    await pg.close();
    await mgr.restore();
  }
});

test("a shared order received at another location reads so, with no link, for tied staff", async () => {
  const id = await product('UI Mgr Shared Widget', [[shop, 1]]);
  const vendor = expectStatus(await api.post('/vendors', { name: 'UI Mgr Shared Vendor' }), 201).data;
  const day = new Date().toISOString().slice(0, 10);
  const po = expectStatus(await api.post('/purchase-orders', { vendorId: vendor.id, orderDate: day, items: [{ productId: id, quantity: 1 }] }), 201).data;
  const rcv = expectStatus(await api.post('/receivings', {
    vendorId: vendor.id, vendorName: vendor.name, receivedDate: day, priceRule: 'none', locationId: wh1.id, purchaseOrderId: po.id, items: [{ productId: id, quantity: 1, cost: 5 }],
  }), 201).data;
  const clerk = await fx.staff(api, srv.url, { receiving: { view: true } });
  await srv.db.query(`UPDATE users SET location_id = $1 WHERE username = $2`, [shop.id, clerk.username]);
  const pg = await newPage(browser);
  try {
    await loginUI(pg, srv.url, clerk.username, clerk.password);
    await go(`/admin/purchase-orders/view/${po.id}`, pg);
    await pg.getByTestId('po-received-elsewhere').getByText('Received at another location').waitFor();
    assert.equal(await pg.getByText(rcv.receivingNumber).count(), 0, 'no receiving named');
  } finally {
    await pg.close();
  }
});

test('New Return tells a cashier whose location is turned off why restocking is refused', async () => {
  const spot = await location({ code: 'UIRET', name: 'UI Mgr Return Shop', type: 'shop' });
  const id = await product('UI Mgr Return Widget', [[spot, 3]]);
  const inv = expectStatus(await api.post('/invoices', {
    invoiceDate: new Date().toISOString().slice(0, 10), customerName: 'Walk-in', customerId: null, priceLevel: 'selling', locationId: spot.id,
    items: [{ productId: id, quantity: 1, rate: 10 }], payment: { isNotPaid: true },
  }), 201).data;
  const cashier = await fx.staff(api, srv.url, { returns: { view: true, create: true }, invoices: { view: true } });
  await srv.db.query(`UPDATE users SET location_id = $1 WHERE username = $2`, [spot.id, cashier.username]);
  expectStatus(await api.patch(`/locations/${spot.id}/status`, { status: false }), 200);
  const pg = await newPage(browser);
  try {
    await loginUI(pg, srv.url, cashier.username, cashier.password);
    await go('/admin/returns/new', pg);
    await pg.getByPlaceholder(/Invoice number/).fill(inv.invoiceNumber);
    await pg.getByRole('button', { name: 'Find' }).click();
    await pg.getByPlaceholder('max 1').fill('1');
    await pg.getByRole('button', { name: 'Save Return' }).click();
    await pg.locator('main').getByText('Your location is turned off: ask office staff').first().waitFor();
    assert.equal(await at(id, spot.id), 2, 'no stock moved: 3 less the 1 sold');
  } finally {
    await pg.close();
    expectStatus(await api.patch(`/locations/${spot.id}/status`, { status: true }), 200);
  }
});

test('stock history links a receiving or transfer only where a tied clerk may open it, with every location shown', async () => {
  const id = await product('UI Mgr History Widget', [[wh1, 10]]);
  const v = expectStatus(await api.post('/vendors', { name: 'UI Mgr History Vendor' }), 201).data;
  const receive = async (loc) => expectStatus(await api.post('/receivings', {
    vendorId: v.id, vendorName: v.name, receivedDate: new Date().toISOString().slice(0, 10), priceRule: 'none', locationId: loc.id,
    items: [{ productId: id, quantity: 1, cost: 5 }],
  }), 201).data.receivingNumber;
  const send = async (from, to) => expectStatus(await api.post('/transfers', {
    fromLocationId: from.id, toLocationId: to.id, items: [{ productId: id, quantity: 1 }],
  }), 201).data.transferNumber;
  const [hereRcv, awayRcv, inbound, away] = [await receive(shop), await receive(wh1), await send(wh1, shop), await send(wh1, main)];
  const clerk = await fx.staff(api, srv.url, { products: { view: true }, receiving: { view: true }, transfers: { view: true }, invoices: { create: true } });
  await srv.db.query(`UPDATE users SET location_id = $1 WHERE username = $2`, [shop.id, clerk.username]);
  expectStatus(await api.put('/settings/inventory', { staffSeeAllLocations: true }), 200);
  const pg = await newPage(browser);
  try {
    await loginUI(pg, srv.url, clerk.username, clerk.password);
    await go(`/admin/products/stock/${id}`, pg);
    const history = pg.getByTestId('movement-row');
    await history.filter({ hasText: away }).first().waitFor();
    const links = async (n) => pg.getByTestId('movement-row').getByRole('link', { name: n, exact: true }).count();
    assert.equal(await links(hereRcv), 1, 'received at their shop');
    assert.equal(await links(awayRcv), 0, 'received at the warehouse: plain text');
    assert.equal(await links(inbound), 2, 'into their shop: both ends link');
    assert.equal(await links(away), 0, 'neither end theirs');
    await history.getByRole('link', { name: inbound, exact: true }).first().click();
    await pg.getByText(inbound).first().waitFor();
    assert.ok(!(await pg.getByText('not found', { exact: false }).count()), 'the transfer opens');
    noProblems(pg);
  } finally {
    await pg.close();
    expectStatus(await api.put('/settings/inventory', { staffSeeAllLocations: false }), 200);
  }
});

test('New User shows a tied clerk their own location fixed, even when it is turned off', async () => {
  const spot = await location({ code: 'UIUSR', name: 'UI Mgr Users Off Shop', type: 'shop' });
  const clerk = await fx.staff(api, srv.url, { users: { view: true, create: true }, products: { view: true } });
  await srv.db.query(`UPDATE users SET location_id = $1 WHERE username = $2`, [spot.id, clerk.username]);
  expectStatus(await api.patch(`/locations/${spot.id}/status`, { status: false }), 200);
  const pg = await newPage(browser);
  try {
    await loginUI(pg, srv.url, clerk.username, clerk.password);
    await go('/admin/users', pg);
    await pg.getByRole('button', { name: 'New User' }).click();
    const picker = pg.locator('#u-location');
    assert.equal(await picker.inputValue(), spot.id, 'their location, not "Not tied to one"');
    assert.equal(await picker.locator('option:checked').innerText(), 'UI Mgr Users Off Shop (turned off)');
    assert.ok(await picker.isDisabled());
    noProblems(pg);
  } finally {
    await pg.close();
    expectStatus(await api.patch(`/locations/${spot.id}/status`, { status: true }), 200);
  }
});

test('staff without the Dashboard but with Stock by Location land on it', async () => {
  const s = await fx.staff(api, srv.url, { stock_locations: { view: true } });
  const pg = await newPage(browser);
  try {
    await loginUI(pg, srv.url, s.username, s.password);
    await go('/admin', pg);
    await pg.waitForURL(/\/admin\/stock$/);
    noProblems(pg);
  } finally {
    await pg.close();
  }
});

test('a Location Manager given every Users right gets no New User, Edit, Reset Password or Delete', async () => {
  const all = { view: true, create: true, edit: true, delete: true };
  const mgr = await fx.locationManager(api, srv.url, shop, { users: all });
  const pg = await newPage(browser);
  try {
    await loginUI(pg, srv.url, mgr.username, 'Manager-Test-12345');
    await go('/admin/users', pg);
    await row(mgr.username, pg).first().waitFor();
    assert.equal(await pg.getByRole('button', { name: 'New User' }).count(), 0, 'no New User');
    assert.equal(await pg.locator('main').getByRole('button', { name: /Actions|More/ }).count(), 0, 'no row actions');
    noProblems(pg);
  } finally {
    await pg.close();
    await mgr.restore();
  }
});
