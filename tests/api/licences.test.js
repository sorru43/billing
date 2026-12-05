// Module 4: customer licences linked to categories (licence types, customer licences, the invoice check
// through the sales-rule engine, expiry states, dashboard). Own database billing_autotest_licence, port 3774.
import { test, before, after, describe } from 'node:test';
import assert from 'node:assert/strict';
import { startServer, Api, ADMIN, expectStatus, today, daysAgo } from '../lib/harness.js';
import * as fx from '../lib/fixtures.js';

let srv;
let admin;
let staff;
let cats; // { cigarettes, cigars, vape, candy }
let P; // products per category
let tobacco; // licence type for cigarettes + cigars
let vapeType;

before(async () => {
  srv = await startServer({ name: 'billing_autotest_licence', port: 3774 });
  admin = await new Api(srv.url).login(ADMIN.email, ADMIN.password);
  cats = {};
  P = {};
  for (const k of ['Cigarettes', 'Cigars', 'Vape', 'Candy']) {
    cats[k] = await fx.category(admin, `${k} Lic`);
    P[k] = await fx.product(admin, { name: `${k} Lic Product`, price: 10, quantity: 1e6, categoryId: cats[k].id });
  }
  tobacco = expectStatus(await admin.post('/licence-types', { name: 'Tobacco Licence', categoryIds: [cats.Cigarettes.id, cats.Cigars.id] }), 201, 'type').data;
  vapeType = expectStatus(await admin.post('/licence-types', { name: 'Vape Permit', categoryIds: [cats.Vape.id] }), 201, 'type').data;
  staff = await fx.staff(admin, srv.url, {
    invoices: { create: true }, invoices_unpaid: { view: true, edit: true }, invoice_history: { view: true }, invoice_prices: { view: true }, customers: { view: true },
  });
});
after(async () => {
  await srv?.stop();
});

const rules = (licenceMode) => admin.put('/settings/sales-rules', { creditLimitMode: 'approval', licenceMode, approvalMinutes: 60, expiryWarningDays: 30 });
const draft = (c, lines, extra = {}) => ({
  invoiceDate: today(), customerName: c ? c.name : 'Lic Walk-in', customerId: c ? c.id : null, priceLevel: 'selling',
  items: lines.map((k) => ({ productId: P[k].id, quantity: 1, rate: 10 })), payment: { isNotPaid: true }, ...extra,
});
const setLicences = (c, licences) => admin.put(`/customers/${c.id}/licences`, { licences });

describe('licence types', () => {
  test('created with their categories; names unique; in-use types cannot be deleted; staff cannot change them', async () => {
    const list = expectStatus(await staff.get('/licence-types'), 200, 'list').data;
    const t = list.find((x) => x.id === tobacco.id);
    assert.deepEqual(t.categoryNames.sort(), ['Cigarettes Lic', 'Cigars Lic']);
    assert.equal((await admin.post('/licence-types', { name: 'tobacco licence' })).status, 422, 'same name, other case');
    assert.equal((await admin.post('/licence-types', { name: 'X', categoryIds: ['00000000-0000-0000-0000-000000000000'] })).status, 422);
    assert.equal((await staff.post('/licence-types', { name: 'Staff Type' })).status, 403);
    const tmp = expectStatus(await admin.post('/licence-types', { name: 'Temp Type' }), 201, 'tmp').data;
    const c = await fx.customer(admin);
    expectStatus(await setLicences(c, [{ licenceTypeId: tmp.id, licenceNumber: 'T-1' }]), 200, 'hold it');
    const del = await admin.del(`/licence-types/${tmp.id}`);
    assert.equal(del.status, 409);
    assert.match(del.message, /Turn it off/);
    expectStatus(await setLicences(c, []), 200, 'drop it');
    expectStatus(await admin.del(`/licence-types/${tmp.id}`), 200, 'delete');
  });
});

describe('customer licences', () => {
  test('saved as a list; each shows valid / expiring / expired; only licence editors change them', async () => {
    const c = await fx.customer(admin);
    const saved = expectStatus(await setLicences(c, [
      { licenceTypeId: tobacco.id, licenceNumber: 'TOB-1', expiryDate: daysAgo(-200) },
      { licenceTypeId: vapeType.id, licenceNumber: 'VP-9', expiryDate: daysAgo(-12) },
      { licenceTypeId: tobacco.id, licenceNumber: 'TOB-OLD', expiryDate: daysAgo(3) },
    ]), 200, 'save').data;
    const by = Object.fromEntries(saved.map((l) => [l.licenceNumber, l]));
    assert.equal(by['TOB-1'].state, 'valid');
    assert.equal(by['VP-9'].state, 'expiring');
    assert.equal(by['VP-9'].daysLeft, 12);
    assert.equal(by['TOB-OLD'].state, 'expired');
    assert.equal(expectStatus(await staff.get(`/customers/${c.id}/licences`), 200, 'staff reads').data.length, 3);
    assert.equal((await staff.put(`/customers/${c.id}/licences`, { licences: [] })).status, 403);
    const lic = await fx.staff(admin, srv.url, { customers: { view: true }, customer_licences: { view: true, edit: true } });
    expectStatus(await lic.put(`/customers/${c.id}/licences`, { licences: [{ licenceTypeId: tobacco.id, licenceNumber: 'TOB-2' }] }), 200, 'licence editor');
    const bad = await admin.put(`/customers/${c.id}/licences`, { licences: [{ licenceTypeId: tobacco.id, licenceNumber: '' }] });
    assert.equal(bad.status, 422);
  });
});

describe('the check on invoices', () => {
  test('no Tobacco Licence: a cigarette line is refused; a candy line alone passes', async () => {
    await rules('approval');
    const c = await fx.customer(admin, { name: 'No Licence Store' });
    expectStatus(await staff.post('/invoices', draft(c, ['Candy'])), 201, 'candy only');
    const r = await staff.post('/invoices', draft(c, ['Candy', 'Cigarettes']));
    assert.equal(r.status, 409);
    const [p] = r.body.problems;
    assert.equal(p.rule, 'licence');
    assert.equal(p.title, 'Licence missing or expired – No Licence Store');
    assert.deepEqual(p.details.lines.map((l) => [l.line, l.licenceType, l.status]), [[2, 'Tobacco Licence', 'missing']]);
    assert.match(p.message, /Line 2 "Cigarettes Lic Product" \(Cigarettes Lic\) needs Tobacco Licence: not on file/);
    assert.equal(r.body.canRequestApproval, true);
  });

  test('a licence that expired yesterday still refuses it (message says expired); one valid until next month passes', async () => {
    const c = await fx.customer(admin, { name: 'Expired Licence Store' });
    await setLicences(c, [{ licenceTypeId: tobacco.id, licenceNumber: 'TOB-77', expiryDate: daysAgo(1) }]);
    const r = await staff.post('/invoices', draft(c, ['Cigars']));
    assert.equal(r.status, 409);
    assert.match(r.body.problems[0].message, new RegExp(`needs Tobacco Licence: #TOB-77 expired ${daysAgo(1)}`));
    await setLicences(c, [{ licenceTypeId: tobacco.id, licenceNumber: 'TOB-78', expiryDate: daysAgo(-30) }]);
    expectStatus(await staff.post('/invoices', draft(c, ['Cigars'])), 201, 'valid now');
    // it expires today: still valid today
    await setLicences(c, [{ licenceTypeId: tobacco.id, licenceNumber: 'TOB-79', expiryDate: today() }]);
    expectStatus(await staff.post('/invoices', draft(c, ['Cigarettes'])), 201, 'valid on its last day');
  });

  test('every licence type linked to a category is needed; turned-off types are not checked', async () => {
    const both = expectStatus(await admin.post('/licence-types', { name: 'Resale Certificate', categoryIds: [cats.Cigars.id] }), 201, 'second').data;
    try {
      const c = await fx.customer(admin);
      await setLicences(c, [{ licenceTypeId: tobacco.id, licenceNumber: 'TOB-5' }]);
      const r = await staff.post('/invoices', draft(c, ['Cigars']));
      assert.equal(r.status, 409);
      assert.deepEqual(r.body.problems[0].details.lines.map((l) => l.licenceType), ['Resale Certificate']);
      expectStatus(await admin.put(`/licence-types/${both.id}`, { name: 'Resale Certificate', status: false, categoryIds: [cats.Cigars.id] }), 200, 'off');
      expectStatus(await staff.post('/invoices', draft(c, ['Cigars'])), 201, 'off: not checked');
    } finally {
      await admin.put(`/licence-types/${both.id}`, { name: 'Resale Certificate', status: false, categoryIds: [] });
    }
  });

  test('a walk-in buying a licensed item has no licence', async () => {
    const r = await staff.post('/invoices', draft(null, ['Vape']));
    assert.equal(r.status, 409);
    assert.match(r.body.problems[0].title, /Lic Walk-in/);
    expectStatus(await staff.post('/invoices', draft(null, ['Candy'])), 201, 'walk-in candy');
  });

  test('warn: anyone saves after confirming (logged); block: nobody, not even an admin', async () => {
    const c = await fx.customer(admin);
    await rules('warn');
    try {
      let r = await staff.post('/invoices', draft(c, ['Vape']));
      assert.equal(r.body.needsAcknowledge, true);
      const inv = expectStatus(await staff.post('/invoices', draft(c, ['Vape'], { acknowledge: ['licence'] })), 201, 'acknowledged').data;
      const log = (await srv.db.query(`SELECT * FROM rule_overrides_log WHERE invoice_id = $1`, [inv.id])).rows[0];
      assert.deepEqual(log.rules, ['licence']);
      assert.equal(log.mode, 'warn');
      await rules('block');
      r = await admin.post('/invoices', draft(c, ['Vape'], { override: { rules: ['licence'], reason: 'x' }, acknowledge: ['licence'] }));
      assert.equal(r.status, 409);
      assert.equal(r.body.blocked, true);
      assert.match(r.body.message, /remove those lines or add the customer's licence/);
    } finally {
      await rules('approval');
    }
  });

  test('admin approves with a reason; staff ask and save the approved invoice (a new date needs a new approval)', async () => {
    const c = await fx.customer(admin);
    expectStatus(await admin.post('/invoices', draft(c, ['Vape'], { override: { rules: ['licence'], reason: 'Permit in the post' } })), 201, 'admin');
    const req = expectStatus(await staff.post('/invoices/rule-approvals', draft(c, ['Vape'])), 201, 'ask').data;
    expectStatus(await admin.post(`/rule-approvals/${req.id}/decide`, { approve: true }), 200, 'approve');
    const r = await staff.post('/invoices', draft(c, ['Vape'], { approvalId: req.id, invoiceDate: daysAgo(1) }));
    assert.equal(r.status, 409, 'other date');
    expectStatus(await staff.post('/invoices', draft(c, ['Vape'], { approvalId: req.id })), 201, 'same invoice');
  });

  test('credit limit and licence together: both listed; the admin passes both with one reason', async () => {
    const c = await fx.customer(admin);
    expectStatus(await admin.put(`/customers/${c.id}`, { name: c.name, creditLimitType: 'amount', creditLimitValue: 5 }), 200, 'limit');
    let r = await admin.post('/invoices', draft(c, ['Cigarettes']));
    assert.deepEqual(r.body.problems.map((p) => p.rule).sort(), ['credit_limit', 'licence']);
    r = await admin.post('/invoices', draft(c, ['Cigarettes'], { override: { rules: ['credit_limit'], reason: 'only one' } }));
    assert.equal(r.status, 409, 'both rules must be passed');
    expectStatus(await admin.post('/invoices', draft(c, ['Cigarettes'], { override: { rules: ['credit_limit', 'licence'], reason: 'both' } })), 201, 'both');
  });

  test('editing: lines already on the invoice are not checked again; a licensed line added is', async () => {
    const c = await fx.customer(admin);
    await setLicences(c, [{ licenceTypeId: tobacco.id, licenceNumber: 'TOB-E', expiryDate: daysAgo(-5) }]);
    const inv = expectStatus(await staff.post('/invoices', draft(c, ['Cigarettes'])), 201, 'with licence').data;
    await setLicences(c, []); // licence removed later
    expectStatus(await staff.put(`/invoices/${inv.id}`, draft(c, ['Cigarettes'], { items: [{ productId: P.Cigarettes.id, quantity: 3, rate: 10 }] })), 200, 'more of the same line');
    const r = await staff.put(`/invoices/${inv.id}`, draft(c, ['Cigarettes', 'Vape']));
    assert.equal(r.status, 409);
    assert.deepEqual(r.body.problems[0].details.lines.map((l) => l.licenceType), ['Vape Permit']);
  });
});

describe('customer import / export', () => {
  const importCsv = async (api, csv, q = {}) => {
    const res = await fetch(`${srv.url}/api/customers/import?${new URLSearchParams({ mode: 'update', ...q })}`, {
      method: 'POST',
      headers: { 'X-Requested-With': 'XMLHttpRequest', 'Content-Type': 'text/csv', Cookie: api.cookie },
      body: csv,
    });
    return { status: res.status, ...(await res.json()) };
  };
  const exportCsv = async () => {
    const res = await fetch(`${srv.url}/api/customers/export`, { headers: { 'X-Requested-With': 'XMLHttpRequest', Cookie: admin.cookie } });
    return res.text();
  };
  const held = async (name) => {
    const id = (await srv.db.query(`SELECT id FROM customers WHERE name = $1`, [name])).rows[0].id;
    return (await admin.get(`/customers/${id}/licences`)).data.map((l) => `${l.licenceType}|${l.licenceNumber}|${l.expiryDate || ''}`).sort();
  };

  test('a Licences column adds them; the export writes them back the same way', async () => {
    const r = await importCsv(admin, 'Name,Email,Licences\nLic Import One,lic1@test.local,"Tobacco Licence: TOB-77 (2027-05-31); vape permit: VP-9"\n');
    assert.equal(r.status, 200, r.message);
    assert.equal(r.data.created, 1);
    assert.deepEqual(await held('Lic Import One'), ['Tobacco Licence|TOB-77|2027-05-31', 'Vape Permit|VP-9|']);
    const csv = await exportCsv();
    assert.match(csv.split('\n')[0], /Licences/);
    assert.match(csv, /Lic Import One,.*"?Tobacco Licence: TOB-77 \(2027-05-31\); Vape Permit: VP-9"?/);
  });

  test('update: a filled cell replaces the licences, a blank one keeps them; bad entries are row errors', async () => {
    await importCsv(admin, 'Name,Email,Licences\nLic Import Two,lic2@test.local,Tobacco Licence: OLD-1\n');
    assert.equal((await importCsv(admin, 'Name,Email,Licences\nLic Import Two,lic2@test.local,\n')).status, 200);
    assert.deepEqual(await held('Lic Import Two'), ['Tobacco Licence|OLD-1|']);
    await importCsv(admin, 'Name,Email,Licences\nLic Import Two,lic2@test.local,Vape Permit: NEW-2 (2028-01-01)\n');
    assert.deepEqual(await held('Lic Import Two'), ['Vape Permit|NEW-2|2028-01-01']);

    const bad = await importCsv(admin, [
      'Name,Email,Licences',
      'Lic Bad A,bada@test.local,Fishing Licence: F-1',
      'Lic Bad B,badb@test.local,Tobacco Licence: T-1 (2027-02-30)',
      'Lic Bad C,badc@test.local,just a number',
    ].join('\n'));
    assert.equal(bad.data.failed, 3);
    assert.match(bad.data.errors.map((e) => e.message).join(' | '), /"Fishing Licence" does not exist.*not a real date.*should look like/);
    assert.equal((await srv.db.query(`SELECT count(*)::int n FROM customers WHERE name LIKE 'Lic Bad%'`)).rows[0].n, 0);
  });

  test('re-importing keeps the notes of licences still listed; an expiry not written YYYY-MM-DD or a turned-off type is a row error', async () => {
    await importCsv(admin, 'Name,Email,Licences\nLic Import Notes,licn@test.local,"Tobacco Licence: KEEP-1; Vape Permit: DROP-2"\n');
    const id = (await srv.db.query(`SELECT id FROM customers WHERE name = 'Lic Import Notes'`)).rows[0].id;
    await srv.db.query(`UPDATE customer_licences SET notes = 'copy on file' WHERE customer_id = $1`, [id]);
    const r = await importCsv(admin, 'Name,Email,Licences\nLic Import Notes,licn@test.local,"tobacco licence: keep-1 (2029-01-01)"\n');
    assert.equal(r.status, 200, r.message);
    const { rows } = await srv.db.query(`SELECT licence_number, expiry_date, notes FROM customer_licences WHERE customer_id = $1`, [id]);
    assert.deepEqual(rows.map((x) => [x.licence_number, x.expiry_date, x.notes]), [['keep-1', '2029-01-01', 'copy on file']]);

    const off = expectStatus(await admin.post('/licence-types', { name: 'Old Permit' }), 201).data;
    expectStatus(await admin.put(`/licence-types/${off.id}`, { ...off, status: false }), 200);
    const bad = await importCsv(admin, [
      'Name,Email,Licences',
      'Lic Bad D,badd@test.local,Tobacco Licence: T-2 (31/01/2027)',
      'Lic Bad E,bade@test.local,Old Permit: OP-1',
    ].join('\n'));
    assert.equal(bad.data.failed, 2);
    assert.match(bad.data.errors.map((e) => e.message).join(' | '), /as YYYY-MM-DD.*"Old Permit" is turned off/);
  });

  test('without "Customer licences" edit the column is ignored, not imported', async () => {
    const importer = await fx.staff(admin, srv.url, { customers: { view: true, create: true, edit: true }, import_export: { view: true, create: true } });
    const r = await importCsv(importer, 'Name,Email,Licences\nLic Import Three,lic3@test.local,Tobacco Licence: X-1\n');
    assert.equal(r.status, 200, r.message);
    assert.deepEqual(r.data.ignoredColumns, ['Licences']);
    assert.deepEqual(await held('Lic Import Three'), []);
  });
});

describe('dashboard and settings', () => {
  test('Sales Rules keeps the licence mode and the expiry warning days; the dashboard lists licences running out', async () => {
    expectStatus(await admin.put('/settings/sales-rules', { creditLimitMode: 'approval', licenceMode: 'warn', approvalMinutes: 60, expiryWarningDays: 14 }), 200, 'save');
    const s = (await staff.get('/settings/sales-rules')).data;
    assert.equal(s.licenceMode, 'warn');
    assert.equal(s.expiryWarningDays, 14);
    assert.equal((await admin.put('/settings/sales-rules', { creditLimitMode: 'approval', expiryWarningDays: 400 })).status, 422);
    const c = await fx.customer(admin, { name: 'Dashboard Lic Store' });
    await setLicences(c, [
      { licenceTypeId: tobacco.id, licenceNumber: 'SOON', expiryDate: daysAgo(-10) },
      { licenceTypeId: vapeType.id, licenceNumber: 'LATER', expiryDate: daysAgo(-60) },
    ]);
    const d = expectStatus(await admin.get('/dashboard'), 200, 'dash').data;
    assert.equal(d.licencesExpiring.days, 14);
    const mine = d.licencesExpiring.list.filter((l) => l.customerName === 'Dashboard Lic Store');
    assert.deepEqual(mine.map((l) => l.licenceNumber), ['SOON']);
    await rules('approval');
  });
});
