// Section 14 (REQ-14.01 to 14.06): staff without "See full invoice and customer lists" find invoices and
// customers by searching (5 letters or digits at least), by phone however it is typed; locked invoices
// reach them only through the search; the customer list leaves out Invoices Total and Paid.
// Own database billing_autotest_staff_search, port 3766.
import { test, before, after, describe } from 'node:test';
import assert from 'node:assert/strict';
import { startServer, Api, ADMIN, expectStatus, today } from '../lib/harness.js';
import * as fx from '../lib/fixtures.js';

let srv;
let admin;
let product;
let marigold; // phone saved as "+1 (555) 123-4567"
let quartz; // phone saved as "15557654321"
let marigoldInvoice;
let quartzInvoice;
let walkInInvoice;
let searcher; // sees past invoices, search-only
let cashier; // locked out of past invoices, search-only
let lister; // sees past invoices and the full lists
let lockedLister; // locked out of past invoices, sees the full lists

const SEES_INVOICES = { invoices_unpaid: { view: true }, invoices_paid: { view: true }, customers: { view: true }, dashboard: { view: true } };
const FULL_LISTS = { full_lists: { view: true } };

const newCustomer = async (body) => expectStatus(await admin.post('/customers', body), 201, 'customer').data;
const sell = async (api, bill, amount = 100) => expectStatus(await api.post('/invoices', {
  invoiceDate: today(), priceLevel: 'selling', customerId: null, customerPhone: '', customerAddress: '', ...bill,
  items: [{ productId: product.id, quantity: 1, rate: amount }], payment: { isNotPaid: true },
}), 201, 'invoice').data;
const invoices = async (api, search) => expectStatus(await api.get('/invoices', { search, limit: 100 }), 200, `invoices "${search}"`).data;
const customers = async (api, search) => expectStatus(await api.get('/customers', { search, limit: 100 }), 200, `customers "${search}"`).data;
const invoiceIds = async (api, search) => (await invoices(api, search)).invoices.map((i) => i.id);
const customerIds = async (api, search) => (await customers(api, search)).customers.map((c) => c.id);

before(async () => {
  srv = await startServer({ name: 'billing_autotest_staff_search', port: 3766 });
  admin = await new Api(srv.url).login(ADMIN.email, ADMIN.password);
  product = await fx.product(admin, { price: 100 });
  marigold = await newCustomer({ name: 'Marigold Traders', company: 'Marigold Wholesale', phone: '+1 (555) 123-4567', address: '42 Juniper Lane, Brampton' });
  quartz = await newCustomer({ name: 'Quartz Vape House', phone: '15557654321', address: '9 Birchwood Road' });
  marigoldInvoice = await sell(admin, { customerId: marigold.id, customerName: marigold.name, customerPhone: marigold.phone, customerAddress: marigold.address }, 250);
  quartzInvoice = await sell(admin, { customerId: quartz.id, customerName: quartz.name, customerPhone: quartz.phone, customerAddress: quartz.address }, 80);
  walkInInvoice = await sell(admin, { customerName: 'Ferdinand Okafor', customerPhone: '(555) 222-3333', customerAddress: '77 Cedar Crescent' }, 40);
  searcher = await fx.staff(admin, srv.url, { ...SEES_INVOICES, invoice_history: { view: true }, import_export: { view: true } });
  cashier = await fx.staff(admin, srv.url, { ...SEES_INVOICES, invoices: { create: true } });
  lister = await fx.staff(admin, srv.url, { ...SEES_INVOICES, ...FULL_LISTS, invoice_history: { view: true }, import_export: { view: true } });
  lockedLister = await fx.staff(admin, srv.url, { ...SEES_INVOICES, ...FULL_LISTS, invoices: { create: true } });
});
after(async () => {
  await srv?.stop();
});

describe('the permission', () => {
  test('"See full invoice and customer lists" is a view-only row that no role holds until it is given', async () => {
    const groups = expectStatus(await admin.get('/roles/modules'), 200, 'modules').data;
    const row = groups.flatMap((g) => g.children).find((m) => m.slug === 'full_lists');
    assert.equal(row.moduleName, 'See full invoice and customer lists');
    assert.deepEqual(row.actions, ['view']);
    const role = (await admin.get('/roles', { limit: 100 })).data.roles.find((r) => r.roleName === 'Location Manager');
    const perms = expectStatus(await admin.get(`/roles/${role.id}/permissions`), 200).data.permissions;
    assert.ok(!perms.full_lists?.view, 'the seeded role is search-only');
  });
});

describe('without the right: nothing until five letters or digits are typed', () => {
  test('the invoice list is empty with no search and with a short one, and lists the matches from five', async () => {
    for (const search of ['', 'Mari', 'INV_', '000', 'Mar i']) {
      const data = await invoices(searcher, search);
      assert.deepEqual(data.invoices, [], `"${search}"`);
      assert.equal(data.pagination.total, 0, `"${search}" counts nothing`);
    }
    assert.deepEqual(await invoiceIds(searcher, 'Marig'), [marigoldInvoice.id]);
  });

  test('the customer list is empty with no search and with a short one, and lists the matches from five', async () => {
    for (const search of ['', 'Quar', 'Q', '5551']) {
      const data = await customers(searcher, search);
      assert.deepEqual(data.customers, [], `"${search}"`);
      assert.equal(data.pagination.total, 0, `"${search}" counts nothing`);
    }
    assert.deepEqual(await customerIds(searcher, 'Quart'), [quartz.id]);
  });

  test('spaces and punctuation are not counted, so brackets and dashes can not stand in for a search', async () => {
    for (const search of ['(55) -', '+1 () -', '%%%%%', '_____', '55 5-']) {
      assert.deepEqual(await invoiceIds(searcher, search), [], `invoices "${search}"`);
      assert.deepEqual(await customerIds(searcher, search), [], `customers "${search}"`);
    }
  });

  test('a page or a status tab asked for by hand gives nothing either', async () => {
    for (const params of [{ page: 2 }, { status: 'unpaid' }, { limit: 100, search: 'Inv' }]) {
      assert.deepEqual(expectStatus(await searcher.get('/invoices', params), 200).data.invoices, [], JSON.stringify(params));
    }
    assert.deepEqual(expectStatus(await searcher.get('/customers', { credit: 'near' }), 200).data.customers, []);
  });
});

describe('what the search matches', () => {
  test('an invoice by its number, the customer name, the address and the phone', async () => {
    assert.deepEqual(await invoiceIds(searcher, marigoldInvoice.invoiceNumber), [marigoldInvoice.id], 'number');
    assert.deepEqual(await invoiceIds(searcher, 'quartz vape'), [quartzInvoice.id], 'name, any case');
    assert.deepEqual(await invoiceIds(searcher, 'Juniper Lane'), [marigoldInvoice.id], 'address');
    assert.deepEqual(await invoiceIds(searcher, '555-222-3333'), [walkInInvoice.id], 'phone of a walk-in');
    assert.deepEqual(await invoiceIds(searcher, 'Cedar Cres'), [walkInInvoice.id], 'address of a walk-in');
    assert.deepEqual(await invoiceIds(searcher, 'Nobody Here'), []);
  });

  test('a customer by name, company, address and phone', async () => {
    assert.deepEqual(await customerIds(searcher, 'marigold tr'), [marigold.id], 'name, any case');
    assert.deepEqual(await customerIds(searcher, 'Wholesale'), [marigold.id], 'company');
    assert.deepEqual(await customerIds(searcher, 'Birchwood'), [quartz.id], 'address');
    assert.deepEqual(await customerIds(searcher, '765-4321'), [quartz.id], 'phone');
    assert.deepEqual(await customerIds(searcher, 'Nobody Here'), []);
  });

  test('the number of one invoice finds that invoice only, and the status tab narrows a search', async () => {
    assert.equal(marigoldInvoice.invoiceNumber === quartzInvoice.invoiceNumber, false);
    assert.deepEqual(await invoiceIds(searcher, quartzInvoice.invoiceNumber), [quartzInvoice.id]);
    const paid = expectStatus(await searcher.get('/invoices', { search: 'Marigold', status: 'paid' }), 200).data.invoices;
    assert.deepEqual(paid, [], 'it is unpaid');
  });
});

describe('phone search ignores how the number was typed', () => {
  const typed = ['+1 (555) 123-4567', '5551234567', '15551234567', '555.123.4567', '1-555-123-4567', '555 123 4567'];

  test('"+1 (555) 123-4567", "5551234567" and "15551234567" find the same customer', async () => {
    for (const search of typed) assert.deepEqual(await customerIds(searcher, search), [marigold.id], search);
  });

  test('and the same invoice', async () => {
    for (const search of typed) assert.deepEqual(await invoiceIds(searcher, search), [marigoldInvoice.id], search);
  });

  test('a phone saved with the country code and no formatting is found the same three ways', async () => {
    for (const search of ['+1 (555) 765-4321', '5557654321', '15557654321']) {
      assert.deepEqual(await customerIds(searcher, search), [quartz.id], search);
      assert.deepEqual(await invoiceIds(searcher, search), [quartzInvoice.id], search);
    }
  });

  test('part of a number matches, with or without the country code in front; another number does not', async () => {
    assert.deepEqual(await customerIds(searcher, '123-4567'), [marigold.id], 'the last seven digits');
    assert.deepEqual(await customerIds(searcher, '1 (555) 123'), [marigold.id], 'the start, typed with the 1');
    assert.deepEqual(await customerIds(searcher, '5551234568'), [], 'one digit off');
    assert.deepEqual(await invoiceIds(searcher, '+1 (555) 123-4568'), [], 'one digit off');
  });

  test('the phone is kept as digits without the leading 1 of an 11-digit number', async () => {
    const { rows } = await srv.db.query(`SELECT name, phone_digits FROM customers WHERE id = ANY($1::uuid[]) ORDER BY name`, [[marigold.id, quartz.id]]);
    assert.deepEqual(rows.map((r) => r.phone_digits), ['5551234567', '5557654321']);
    const inv = (await srv.db.query(`SELECT customer_phone_digits FROM invoices WHERE id = $1`, [walkInInvoice.id])).rows[0];
    assert.equal(inv.customer_phone_digits, '5552223333');
    // edited phones follow
    const { id, createdAt, ...body } = quartz;
    expectStatus(await admin.put(`/customers/${id}`, { ...body, phone: '1 (555) 765-4000' }), 200, 'change phone');
    assert.deepEqual(await customerIds(searcher, '5557654000'), [quartz.id]);
    assert.deepEqual(await customerIds(searcher, '5557654321'), []);
    expectStatus(await admin.put(`/customers/${id}`, { ...body, phone: quartz.phone }), 200, 'put it back');
  });

  test('the digits are indexed for "anywhere in the number", and running the migration again changes nothing', async () => {
    const indexes = async () => (await srv.db.query(
      `SELECT indexname FROM pg_indexes WHERE indexname IN ('customers_phone_digits_trgm', 'invoices_customer_phone_digits_trgm') ORDER BY 1`,
    )).rows.map((r) => r.indexname);
    assert.deepEqual(await indexes(), ['customers_phone_digits_trgm', 'invoices_customer_phone_digits_trgm']);
    srv.migrate();
    assert.deepEqual(await indexes(), ['customers_phone_digits_trgm', 'invoices_customer_phone_digits_trgm']);
    assert.deepEqual(await customerIds(searcher, '15551234567'), [marigold.id]);
    assert.deepEqual(await invoiceIds(searcher, '5551234567'), [marigoldInvoice.id]);
  });
});

describe('locked invoices come only through the search', () => {
  test('a cashier without "See past invoices" gets no invoices before searching', async () => {
    assert.deepEqual((await invoices(cashier, '')).invoices, []);
    assert.deepEqual((await invoices(cashier, 'INV')).invoices, []);
  });

  test('a search shows the locked invoice as number and customer only, and they ask for access from there', async () => {
    const [found] = (await invoices(cashier, marigoldInvoice.invoiceNumber)).invoices;
    assert.equal(found.id, marigoldInvoice.id);
    assert.equal(found.locked, true);
    assert.deepEqual(Object.keys(found).sort(), ['accessRequest', 'createdAt', 'customerName', 'id', 'invoiceDate', 'invoiceNumber', 'locked']);
    assert.equal((await cashier.get(`/invoices/${found.id}`)).data.locked, true, 'opening it is still locked');

    expectStatus(await cashier.post(`/invoices/${found.id}/access-request`), 200, 'request access');
    assert.equal((await invoices(cashier, '+1 (555) 123-4567')).invoices[0].accessRequest, 'requested', 'found by phone too');
    const me = (await cashier.get('/auth/me')).data.user;
    expectStatus(await admin.post(`/invoices/${found.id}/access/${me.id}`, { approve: true }), 200, 'approve');

    const [open] = (await invoices(cashier, 'Marigold')).invoices;
    assert.equal(open.locked, false);
    assert.equal(Number(open.total), 250);
    assert.equal(expectStatus(await cashier.get(`/invoices/${found.id}`), 200).data.invoiceNumber, marigoldInvoice.invoiceNumber);
    assert.deepEqual((await invoices(cashier, '')).invoices, [], 'an approved one is still not listed without a search');
  });

  test('the invoice they just made is found by search, open, and not listed without one', async () => {
    const mine = await sell(cashier, { customerName: 'Henrietta Bloom', customerPhone: '555-444-1212' });
    assert.deepEqual((await invoices(cashier, '')).invoices, []);
    const [found] = (await invoices(cashier, '5554441212')).invoices;
    assert.equal(found.id, mine.id);
    assert.equal(found.locked, false);
  });

  test('a locked invoice is matched by name, address and phone, never by an email the row does not show', async () => {
    const withEmail = await sell(admin, { customerName: 'Percival Stone', customerEmail: 'percival@stone.example', customerAddress: '5 Larch Way' });
    assert.deepEqual(await invoiceIds(cashier, 'Larch Way'), [withEmail.id]);
    assert.deepEqual(await invoiceIds(cashier, 'percival@stone'), []);
    assert.deepEqual(await invoiceIds(searcher, 'percival@stone'), [withEmail.id], 'someone who opens invoices sees the email, so may search it');
  });
});

describe('the customer list without the right', () => {
  test('leaves out Invoices Total, the invoice count and Paid, and keeps what the customer owes', async () => {
    const [c] = (await customers(searcher, 'Marigold')).customers;
    assert.equal(c.id, marigold.id);
    assert.deepEqual(Object.keys(c.totals).sort(), ['adjustments', 'balance', 'creditBalance', 'credits', 'pending', 'unpaid']);
    assert.equal(c.totals.balance, 250);
    assert.equal(c.phone, marigold.phone);
    assert.equal(c.address, marigold.address);
    assert.equal(c.creditLimitType, 'none', 'everything else stays');
  });

  test('the balance the Update Balance box reads leaves them out too', async () => {
    const totals = expectStatus(await searcher.get(`/customers/${marigold.id}/balance`), 200).data.totals;
    assert.equal(totals.total, undefined);
    assert.equal(totals.paid, undefined);
    assert.equal(totals.invoiceCount, undefined);
    assert.equal(totals.balance, 250);
  });
});

describe('the admin and a role with the right see the lists as before', () => {
  test('every invoice is listed without a search, and a short search works', async () => {
    const all = (await invoices(admin, '')).invoices.map((i) => i.id);
    for (const inv of [marigoldInvoice, quartzInvoice, walkInInvoice]) assert.ok(all.includes(inv.id));
    assert.deepEqual((await invoices(lister, '')).invoices.map((i) => i.id), all);
    assert.deepEqual(await invoiceIds(lister, 'Mar'), [marigoldInvoice.id]);
    assert.deepEqual(await invoiceIds(admin, 'Qua'), [quartzInvoice.id]);
    assert.equal((await invoices(lister, '')).pagination.total, all.length);
  });

  test('every customer is listed with Invoices Total, the count and Paid', async () => {
    for (const api of [admin, lister]) {
      const list = (await customers(api, '')).customers;
      const c = list.find((x) => x.id === marigold.id);
      assert.ok(list.some((x) => x.id === quartz.id));
      assert.equal(c.totals.total, 250);
      assert.equal(c.totals.paid, 0);
      assert.equal(c.totals.invoiceCount, 1);
      assert.equal(c.totals.balance, 250);
      assert.deepEqual(await customerIds(api, 'Qua'), [quartz.id], 'a short search');
      assert.equal(expectStatus(await api.get(`/customers/${marigold.id}/balance`), 200).data.totals.total, 250);
    }
  });

  test('the search finds by phone and address for them as well', async () => {
    assert.deepEqual(await invoiceIds(admin, '15551234567'), [marigoldInvoice.id]);
    assert.deepEqual(await customerIds(lister, '(555) 123-4567'), [marigold.id]);
    assert.deepEqual(await customerIds(admin, 'Juniper'), [marigold.id]);
  });

  test('with the right and without "See past invoices", locked invoices are listed as before', async () => {
    const list = (await invoices(lockedLister, '')).invoices;
    const row = list.find((i) => i.id === quartzInvoice.id);
    assert.equal(row.locked, true);
    assert.equal(row.total, undefined);
    assert.equal(row.invoiceNumber, quartzInvoice.invoiceNumber);
  });

  test('giving a role the right turns its lists on, and taking it away turns them off', async () => {
    const api = await fx.staff(admin, srv.url, SEES_INVOICES);
    assert.deepEqual((await customers(api, '')).customers, []);
    const me = (await api.get('/auth/me')).data.user;
    const perms = expectStatus(await admin.get(`/roles/${me.roleId}/permissions`), 200).data.permissions;
    expectStatus(await admin.put(`/roles/${me.roleId}/permissions`, { permissions: { ...perms, full_lists: { view: true, create: false, edit: false, delete: false } } }), 200);
    assert.ok((await customers(api, '')).customers.length >= 2);
    expectStatus(await admin.put(`/roles/${me.roleId}/permissions`, { permissions: perms }), 200);
    assert.deepEqual((await customers(api, '')).customers, []);
  });
});

describe('other places that list invoices or customers', () => {
  test('the customer export is refused without the right and downloads with it', async () => {
    const refused = await searcher.get('/customers/export');
    assert.equal(refused.status, 403);
    assert.match(refused.message, /finds customers by searching/);
    const file = await lister.get('/customers/export');
    assert.equal(file.status, 200);
    assert.match(await file.res.text(), /Marigold Traders/);
  });

  test("New Invoice's customer picker offers nobody before a search, then finds by a short name or a phone", async () => {
    assert.deepEqual(expectStatus(await cashier.get('/customers/options'), 200).data, []);
    assert.deepEqual(expectStatus(await cashier.get('/customers/options', { search: 'Mar' }), 200).data.map((c) => c.id), [marigold.id]);
    assert.deepEqual(expectStatus(await cashier.get('/customers/options', { search: '5551234567' }), 200).data.map((c) => c.id), [marigold.id]);
    assert.deepEqual(expectStatus(await cashier.get('/customers/options', { search: 'Juniper' }), 200).data.map((c) => c.id), [marigold.id]);
    const picked = expectStatus(await cashier.get('/customers/options', { search: 'Mar' }), 200).data[0];
    assert.equal(picked.totals, undefined, 'the picker never carried totals');
    const offered = expectStatus(await lockedLister.get('/customers/options'), 200).data.map((c) => c.id);
    assert.ok(offered.includes(marigold.id) && offered.includes(quartz.id), 'with the right it offers the first customers as before');
  });

  test("the dashboard's recent invoices are left out without the right; its invoice figures stay", async () => {
    const without = expectStatus(await searcher.get('/dashboard'), 200).data;
    assert.equal(without.recentInvoices, undefined);
    assert.ok(without.invoices.total >= 3);
    const withRight = expectStatus(await lister.get('/dashboard'), 200).data;
    assert.ok(withRight.recentInvoices.length >= 3);
  });

  test("a customer's own page still lists that customer's invoices once the customer is found", async () => {
    const st = expectStatus(await searcher.get(`/customers/${marigold.id}/statement`), 200).data;
    assert.deepEqual(st.unpaid.map((i) => i.id), [marigoldInvoice.id]);
  });

  test("a customer's own page leaves out what they were invoiced and have paid in all; what they owe stays", async () => {
    const full = expectStatus(await lister.get(`/customers/${marigold.id}/statement`), 200).data.totals;
    assert.ok(full.invoiceCount >= 1 && full.total > 0, 'with the full lists the totals are there');
    assert.equal(typeof full.paid, 'number');
    for (const api of [searcher, cashier]) {
      const t = expectStatus(await api.get(`/customers/${marigold.id}/statement`), 200).data.totals;
      for (const k of ['invoiceCount', 'total', 'paid']) assert.ok(!(k in t), `${k} is left out`);
      assert.deepEqual([t.unpaid, t.balance], [full.unpaid, full.balance]);
    }
  });
});

describe('staff tied to a location, and the Location Manager', () => {
  let shop;
  before(async () => {
    shop = expectStatus(await admin.post('/locations', { code: 'SRCH1', name: 'Search Shop', type: 'shop', canSell: true }), 201, 'location').data;
  });

  test('staff tied to a location are search-only like anyone else and find invoices as untied staff do', async () => {
    const tied = await fx.staff(admin, srv.url, { ...SEES_INVOICES, invoice_history: { view: true } }, { locationId: shop.id });
    assert.deepEqual((await invoices(tied, '')).invoices, []);
    assert.deepEqual((await customers(tied, '')).customers, []);
    assert.deepEqual(await invoiceIds(tied, '5551234567'), [marigoldInvoice.id]);
    assert.deepEqual(await customerIds(tied, 'Marigold'), [marigold.id]);
  });

  test('staff tied to a location with the right see the full lists', async () => {
    const tied = await fx.staff(admin, srv.url, { ...SEES_INVOICES, ...FULL_LISTS, invoice_history: { view: true } }, { locationId: shop.id });
    assert.ok((await invoices(tied, '')).invoices.some((i) => i.id === marigoldInvoice.id));
    assert.equal((await customers(tied, '')).customers.find((c) => c.id === marigold.id).totals.total, 250);
  });

  test('a Location Manager given Customers searches too, and still gets no money with or without the right', async () => {
    const mgr = await fx.locationManager(admin, srv.url, shop, { customers: { view: true } });
    try {
      assert.deepEqual((await customers(mgr, '')).customers, []);
      const [found] = (await customers(mgr, '15551234567')).customers;
      assert.equal(found.id, marigold.id);
      assert.equal(found.totals, undefined);
      assert.equal(found.creditLimitType, undefined);
      assert.equal((await mgr.get('/invoices', { search: 'Marigold' })).status, 403, 'no invoices for a manager');
    } finally {
      await mgr.restore();
    }
    const withRight = await fx.locationManager(admin, srv.url, shop, { customers: { view: true }, ...FULL_LISTS });
    try {
      const list = (await customers(withRight, '')).customers;
      assert.ok(list.some((c) => c.id === marigold.id));
      assert.ok(list.every((c) => c.totals === undefined));
    } finally {
      await withRight.restore();
    }
  });
});

describe('a search is not the list by another road', () => {
  test('part of an invoice number finds nothing: the prefix and leading zeros are not a search', async () => {
    for (const api of [searcher, cashier]) {
      for (const search of ['INV_00', 'INV_0000', 'inv_000', 'INV 00000', 'NV_000', '_00000', '00000', 'INV_0']) {
        const data = await invoices(api, search);
        assert.deepEqual(data.invoices, [], `"${search}"`);
        assert.equal(data.pagination.total, 0, `"${search}" counts nothing`);
      }
    }
    assert.ok((await invoiceIds(lister, 'INV_00')).length >= 3, 'with the full lists a part of the number still matches');
  });

  test('a whole invoice number finds that invoice, with or without its zeros and in any case', async () => {
    const n = Number(quartzInvoice.invoiceNumber.replace(/\D/g, ''));
    for (const search of [quartzInvoice.invoiceNumber, quartzInvoice.invoiceNumber.toLowerCase(), `INV_${n}`, `inv ${n}`, `INV${n}`]) {
      assert.deepEqual(await invoiceIds(searcher, search), [quartzInvoice.id], `"${search}"`);
      assert.deepEqual(await invoiceIds(cashier, search), [quartzInvoice.id], `cashier "${search}"`);
    }
    assert.deepEqual(await invoiceIds(searcher, 'INV_999999'), []);
  });

  test('a name that starts like the invoice prefix is still found by name', async () => {
    const inv = await sell(admin, { customerName: 'Invictus Traders' });
    assert.deepEqual(await invoiceIds(searcher, 'Invic'), [inv.id]);
  });

  test("an email is matched from its start or before the @, never by its domain; the full lists match any part", async () => {
    const a = await newCustomer({ name: 'Hazel Underwood', email: 'hazel.underwood@gmail.com' });
    const b = await newCustomer({ name: 'Rowan Ashby', email: 'rowan@gmail.com' });
    for (const search of ['gmail', 'gmail.com', '@gmail', 'l.com']) {
      assert.deepEqual(await customerIds(searcher, search), [], `"${search}"`);
    }
    assert.deepEqual(await customerIds(searcher, 'hazel.underwood@gmail.com'), [a.id], 'the whole address');
    assert.deepEqual(await customerIds(searcher, 'hazel.under'), [a.id], 'part of what is before the @');
    assert.deepEqual(await customerIds(searcher, 'rowan@gm'), [b.id], 'the start of the address');
    assert.deepEqual((await customerIds(lister, 'gmail')).sort(), [a.id, b.id].sort());
    // the same for the email on an invoice, and for New Invoice's customer picker
    const inv = await sell(admin, { customerName: 'Hazel Underwood', customerEmail: 'hazel.underwood@gmail.com' });
    assert.deepEqual(await invoiceIds(searcher, 'gmail.com'), []);
    assert.deepEqual(await invoiceIds(searcher, 'hazel.under'), [inv.id]);
    const picked = async (search) => expectStatus(await cashier.get('/customers/options', { search }), 200, 'picker').data.map((c) => c.id);
    assert.deepEqual(await picked('gmail'), []);
    assert.deepEqual(await picked('rowan@'), [b.id]);
  });

  test('a common word gives the newest 20 matches and no further pages; the full lists page through them all', async () => {
    const made = [];
    for (let i = 0; i < 23; i++) {
      const c = await newCustomer({ name: `Cap Customer ${i}`, address: `${i} Sycamore Street` });
      made.push({ c, inv: await sell(admin, { customerId: c.id, customerName: c.name, customerAddress: c.address }) });
    }
    const newest = (key) => made.slice(3).map((m) => m[key].id).sort();
    for (const params of [{ search: 'Sycamore', limit: 100 }, { search: 'Sycamore', limit: 100, page: 2 }, { search: 'Sycamore' }]) {
      const inv = expectStatus(await searcher.get('/invoices', params), 200, 'invoices').data;
      assert.deepEqual(inv.invoices.map((i) => i.id).sort(), newest('inv'), JSON.stringify(params));
      assert.deepEqual([inv.pagination.total, inv.pagination.page, inv.pagination.totalPages, inv.narrow], [20, 1, 1, true]);
      const cust = expectStatus(await searcher.get('/customers', params), 200, 'customers').data;
      assert.deepEqual(cust.customers.map((c) => c.id).sort(), newest('c'), JSON.stringify(params));
      assert.deepEqual([cust.pagination.total, cust.pagination.page, cust.pagination.totalPages, cust.narrow], [20, 1, 1, true]);
    }
    assert.equal((await invoices(cashier, 'Sycamore')).invoices.length, 20, 'locked rows are capped the same');
    assert.equal((await invoices(searcher, 'Marig')).narrow, false);
    const all = await invoices(lister, 'Sycamore');
    assert.deepEqual([all.pagination.total, all.narrow], [23, undefined]);
    const second = expectStatus(await lister.get('/customers', { search: 'Sycamore', limit: 20, page: 2 }), 200).data;
    assert.equal(second.customers.length, 3);
  });
});
