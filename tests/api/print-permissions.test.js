// Role Permissions for printing whole (Print, PDF), printing raw and emailing, for invoices and quotations: what
// the server allows each role, and the one-time upgrade that gives each role what it could do before.
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { startServer, Api, ADMIN, expectStatus, today } from '../lib/harness.js';
import * as fx from '../lib/fixtures.js';

let srv;
let admin;
let inv;
let quote;
const SEES = { invoices: { create: true }, invoices_unpaid: { view: true }, invoice_history: { view: true }, invoice_prices: { view: true } };
before(async () => {
  srv = await startServer({ name: 'billing_autotest_print_permissions' });
  admin = await new Api(srv.url).login(ADMIN.email, ADMIN.password);
  const p = await fx.product(admin, { quantity: 50 });
  inv = expectStatus(await admin.post('/invoices', {
    invoiceDate: today(), customerName: 'Print Rights Buyer', priceLevel: 'selling', items: [{ productId: p.id, quantity: 1, rate: 5 }],
  }), 201, 'invoice').data;
  quote = expectStatus(await admin.post('/quotations', {
    quoteDate: today(), customerName: 'Print Rights Buyer', priceLevel: 'selling', items: [{ productId: p.id, quantity: 1, rate: 5 }],
  }), 201, 'quotation').data;
});
after(async () => {
  await srv?.stop();
});

// [PDF, Print, Raw print]
async function tries(who) {
  const pdf = await fetch(`${srv.url}/api/invoices/${inv.id}/pdf`, { headers: { cookie: who.cookie } });
  return [pdf.status, (await who.post(`/invoices/${inv.id}/printed`)).status, (await who.post(`/invoices/${inv.id}/printed`, { raw: true })).status];
}

test('each role prints only what it is given; an admin always both', async () => {
  const role = (whole, raw) => fx.staff(admin, srv.url, { ...SEES, invoice_print: { view: whole }, invoice_print_raw: { view: raw } });
  assert.deepEqual(await tries(admin), [200, 200, 200], 'admin');
  assert.deepEqual(await tries(await role(true, true)), [200, 200, 200], 'both');
  assert.deepEqual(await tries(await role(true, false)), [200, 200, 403], 'whole only');
  const worker = await role(false, true);
  assert.deepEqual(await tries(worker), [403, 403, 200], 'raw only');
  assert.deepEqual(await tries(await role(false, false)), [403, 403, 403], 'neither');
  assert.equal((await worker.get(`/invoices/${inv.id}/pdf`)).message, "Your role can't print the whole invoice");
  expectStatus(await worker.get(`/invoices/${inv.id}`), 200, 'a raw-only role still opens the invoice');
});

// [what Email would send, the send itself with a bad address (422: past the permission, nothing sent)]
const emails = async (who, path) => [(await who.get(`${path}/email`)).status, (await who.post(`${path}/email`, { to: 'nobody' })).status];

test('emailing an invoice needs "Email invoice"; printing rights do not give it', async () => {
  const path = `/invoices/${inv.id}`;
  assert.deepEqual(await emails(admin, path), [200, 422], 'admin');
  assert.deepEqual(await emails(await fx.staff(admin, srv.url, SEES), path), [200, 422], 'with the right');
  const worker = await fx.staff(admin, srv.url, { ...SEES, invoice_email: { view: false } });
  assert.deepEqual(await emails(worker, path), [403, 403], 'without it');
  assert.equal((await worker.post(`${path}/email`, { to: 'a@example.com' })).message, "Your role can't email invoices");
});

test('quotations: the PDF needs "Print whole quotation", emailing "Email quotation"; invoice rights do not count', async () => {
  const path = `/quotations/${quote.id}`;
  const pdf = async (who) => (await fetch(`${srv.url}/api${path}/pdf`, { headers: { cookie: who.cookie } })).status;
  const Q = { quotations: { view: true, edit: true } };
  const all = await fx.staff(admin, srv.url, Q);
  assert.deepEqual([await pdf(all), ...(await emails(all, path))], [200, 200, 422]);
  const worker = await fx.staff(admin, srv.url, { ...Q, quotation_print: { view: false }, quotation_email: { view: false } });
  assert.deepEqual([await pdf(worker), ...(await emails(worker, path))], [403, 403, 403]);
  expectStatus(await worker.get(path), 200, 'still opens it');
  assert.equal((await admin.get(path)).data.status, 'draft', 'a refused email does not mark it as sent');
});

test('the rows are on the Role Permissions screen, view only, under Invoices', async () => {
  const groups = expectStatus(await admin.get('/roles/modules'), 200).data;
  const rows = groups.find((g) => g.moduleName === 'Invoices').children.filter((c) => /^(invoice|quotation)_(print|email)/.test(c.slug));
  assert.deepEqual(rows.map((r) => r.moduleName), ['Print whole invoice', 'Print raw invoice', 'Email invoice', 'Print whole quotation', 'Print raw quotation', 'Email quotation']);
  for (const r of rows) assert.deepEqual(r.actions, ['view'], r.moduleName);
});

test('upgrade: each role gets once what it could do before; an untick stays', async () => {
  const newRole = async (name, permissions) => {
    const r = expectStatus(await admin.post('/roles', { roleName: name, status: true }), 201).data;
    expectStatus(await admin.put(`/roles/${r.id}/permissions`, { permissions }), 200);
    return r.id;
  };
  const maker = await newRole('Up maker', { invoices: { view: false, create: true, edit: false, delete: false } });
  const viewer = await newRole('Up viewer', { invoices_paid: { view: true, create: false, edit: false, delete: false } });
  const stock = await newRole('Up stock', { products: { view: true, create: false, edit: false, delete: false } });
  const quoteViewer = await newRole('Up quote viewer', { quotations: { view: true, create: false, edit: false, delete: false } });
  const quoteEditor = await newRole('Up quote editor', { quotations: { view: true, create: true, edit: true, delete: false } });
  const has = async (id) => (await srv.db.query(
    `SELECT module_slug FROM role_permissions WHERE role_id = $1 AND module_slug ~ '^(invoice|quotation)_(print|email)' AND can_view ORDER BY 1`, [id])).rows.map((r) => r.module_slug);
  await srv.db.query(`DELETE FROM role_permissions WHERE module_slug ~ '^(invoice|quotation)_(print|email)'`);
  await srv.db.query(`DELETE FROM settings WHERE key = 'perm_invoice_print_2026_12_22'`);
  srv.migrate();
  assert.deepEqual(await has(maker), ['invoice_print', 'invoice_print_raw']);
  assert.deepEqual(await has(viewer), ['invoice_email', 'invoice_print', 'invoice_print_raw']);
  assert.deepEqual(await has(quoteViewer), ['quotation_print', 'quotation_print_raw']);
  assert.deepEqual(await has(quoteEditor), ['quotation_email', 'quotation_print', 'quotation_print_raw']);
  assert.deepEqual(await has(stock), []);
  await srv.db.query(`DELETE FROM role_permissions WHERE role_id = $1 AND module_slug = 'invoice_print'`, [maker]);
  srv.migrate();
  assert.deepEqual(await has(maker), ['invoice_print_raw'], 'the next deploy does not tick it again');
});
