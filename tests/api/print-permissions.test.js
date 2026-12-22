// Role Permissions "Print whole invoice" (Print, PDF) and "Print raw invoice" (Raw print): what the server
// allows each role, and the one-time upgrade that gives both to the roles that already used invoices.
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { startServer, Api, ADMIN, expectStatus, today } from '../lib/harness.js';
import * as fx from '../lib/fixtures.js';

let srv;
let admin;
let inv;
const SEES = { invoices: { create: true }, invoices_unpaid: { view: true }, invoice_history: { view: true }, invoice_prices: { view: true } };
before(async () => {
  srv = await startServer({ name: 'billing_autotest_print_permissions' });
  admin = await new Api(srv.url).login(ADMIN.email, ADMIN.password);
  const p = await fx.product(admin, { quantity: 50 });
  inv = expectStatus(await admin.post('/invoices', {
    invoiceDate: today(), customerName: 'Print Rights Buyer', priceLevel: 'selling', items: [{ productId: p.id, quantity: 1, rate: 5 }],
  }), 201, 'invoice').data;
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

test('both rows are on the Role Permissions screen, view only, under Invoices', async () => {
  const groups = expectStatus(await admin.get('/roles/modules'), 200).data;
  const rows = groups.find((g) => g.moduleName === 'Invoices').children.filter((c) => c.slug.startsWith('invoice_print'));
  assert.deepEqual(rows.map((r) => [r.moduleName, r.actions]), [['Print whole invoice', ['view']], ['Print raw invoice', ['view']]]);
});

test('upgrade: roles that make or see invoices get both once; others get neither; an untick stays', async () => {
  const newRole = async (name, permissions) => {
    const r = expectStatus(await admin.post('/roles', { roleName: name, status: true }), 201).data;
    expectStatus(await admin.put(`/roles/${r.id}/permissions`, { permissions }), 200);
    return r.id;
  };
  const maker = await newRole('Up maker', { invoices: { view: false, create: true, edit: false, delete: false } });
  const viewer = await newRole('Up viewer', { invoices_paid: { view: true, create: false, edit: false, delete: false } });
  const stock = await newRole('Up stock', { products: { view: true, create: false, edit: false, delete: false } });
  const has = async (id) => (await srv.db.query(
    `SELECT module_slug FROM role_permissions WHERE role_id = $1 AND module_slug LIKE 'invoice_print%' AND can_view ORDER BY 1`, [id])).rows.map((r) => r.module_slug);
  await srv.db.query(`DELETE FROM role_permissions WHERE module_slug LIKE 'invoice_print%'`);
  await srv.db.query(`DELETE FROM settings WHERE key = 'perm_invoice_print_2026_12_22'`);
  srv.migrate();
  assert.deepEqual(await has(maker), ['invoice_print', 'invoice_print_raw']);
  assert.deepEqual(await has(viewer), ['invoice_print', 'invoice_print_raw']);
  assert.deepEqual(await has(stock), []);
  await srv.db.query(`DELETE FROM role_permissions WHERE role_id = $1 AND module_slug = 'invoice_print'`, [maker]);
  srv.migrate();
  assert.deepEqual(await has(maker), ['invoice_print_raw'], 'the next deploy does not tick it again');
});
