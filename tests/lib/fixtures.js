// Small builders for test data, all through the real API.
import { Api, expectStatus, today } from './harness.js';

let n = 0;
const uniq = (p) => `${p} ${Date.now().toString(36)}${(n++).toString(36)}`;

export async function category(api, name = uniq('Cat')) {
  return expectStatus(await api.post('/categories', { name }), 201, 'create category').data;
}

// No cost unless asked for, so any price is at or above its minimum price (server minPrice.js).
export async function product(api, { name = uniq('Product'), price = 10, cost = 0, quantity = 1000, categoryId } = {}) {
  const catId = categoryId || (await category(api)).id;
  const r = await api.post('/products', {
    name, cost, selling_price: price, top_customer_price: price, jobber_price: price, quantity, category_id: catId,
  });
  return expectStatus(r, 201, 'create product').data;
}

// A Location Manager of `loc` (made with "Create manager login"), signed in, after `extra` rights
// ({ slug: { view, create, edit, delete } }) were added to the Location Manager role. Call
// `restore()` afterwards to put the role's rights back.
export async function locationManager(admin, base, loc, extra = {}) {
  const role = (await admin.get('/roles', { limit: 100 })).data.roles.find((r) => r.roleName === 'Location Manager');
  const perms = expectStatus(await admin.get(`/roles/${role.id}/permissions`), 200, 'manager rights').data.permissions;
  const full = Object.fromEntries(Object.entries(extra).map(([slug, p]) => [slug, { view: false, create: false, edit: false, delete: false, ...p }]));
  expectStatus(await admin.put(`/roles/${role.id}/permissions`, { permissions: { ...perms, ...full } }), 200, 'add rights');
  const username = uniq('mgr').replace(/\s+/g, '').toLowerCase().slice(0, 30);
  const password = 'Manager-Test-12345';
  expectStatus(await admin.post(`/locations/${loc.id}/manager-login`, { firstName: 'Loc', lastName: 'Manager', username, password }), 201, 'manager login');
  const a = await new Api(base).login(username, password);
  a.username = username;
  a.restore = async () => expectStatus(await admin.put(`/roles/${role.id}/permissions`, { permissions: perms }), 200, 'restore rights');
  return a;
}

// Counts `n` of a product at a location: the only way stock changes by hand on an existing product (needs
// Stock adjustments, which the admin holds). Returns the count's answer, or undefined when nothing differs.
export async function countAt(api, productId, locationId, n, note = 'Stock count', reasonKey = 'count_correction') {
  const stock = expectStatus(await api.get(`/products/${productId}/stock`), 200, 'product stock').data;
  const now = stock.locations.find((l) => l.locationId === locationId)?.quantity ?? 0;
  if (n === now) return undefined;
  return expectStatus(await api.post('/stock/count', { lines: [{ productId, locationId, count: n, seen: now, reasonKey, note }] }), 201, 'count').data.lines[0];
}

export async function customer(api, { name = uniq('Customer'), email = '' } = {}) {
  return expectStatus(await api.post('/customers', { name, email }), 201, 'create customer').data;
}

// An invoice for `amount`: one line of `p`, priced so the total is `amount`.
// The admin may type any price. payment: the New Invoice payment object, or undefined = Not Paid.
export async function invoice(api, { customer: c, walkInName, product: p, amount = 1000, quantity = 1, payment, status, invoiceDate = today() }) {
  const body = {
    invoiceDate,
    customerName: c ? c.name : walkInName || 'Walk-in Joe',
    customerId: c ? c.id : null,
    priceLevel: 'selling',
    items: [{ productId: p.id, quantity, rate: Math.round((amount / quantity) * 100) / 100 }],
    payment: payment || { isNotPaid: true },
    ...(status ? { status } : {}),
  };
  return expectStatus(await api.post('/invoices', body), 201, 'create invoice').data;
}

export async function getInvoice(api, id) {
  return expectStatus(await api.get(`/invoices/${id}`), 200, 'get invoice').data;
}

export async function balance(api, customerId) {
  return expectStatus(await api.get(`/customers/${customerId}/balance`), 200, 'balance').data.totals;
}

// A staff role with exactly these rights ({ slug: { view, create, edit, delete } }), a user in it, logged in.
// "See cost prices" comes with it, as the roles made before that right existed got it; pass
// product_cost: {} for a role without it.
// So do the print and email rights for invoices and quotations; pass e.g. invoice_print: {} to leave one out.
// `user`: more fields for the user (locationId ties them to a location).
const PRINT_AND_EMAIL = Object.fromEntries(['invoice_print', 'invoice_print_raw', 'invoice_email', 'quotation_print', 'quotation_print_raw', 'quotation_email'].map((s) => [s, { view: true }]));
export async function staff(admin, base, perms, user = {}) {
  const role = expectStatus(await admin.post('/roles', { roleName: uniq('Role'), status: true }), 201, 'create role').data;
  const full = Object.fromEntries(Object.entries({ product_cost: { view: true }, ...PRINT_AND_EMAIL, ...perms }).map(([slug, p]) => [slug, { view: false, create: false, edit: false, delete: false, ...p }]));
  expectStatus(await admin.put(`/roles/${role.id}/permissions`, { permissions: full }), 200, 'set permissions');
  const username = uniq('user').replace(/\s+/g, '').toLowerCase().slice(0, 30);
  const password = 'Staff-Test-12345';
  expectStatus(await admin.post('/users', { firstName: 'Staff', username, password, roleId: role.id, status: true, ...user }), 201, 'create user');
  const a = await new Api(base).login(username, password);
  a.username = username;
  a.password = password;
  return a;
}
