// Client changes of 19 December, server side:
// - list searches take a scanned barcode: Matrix Items find the matrix of a variant's barcode, Products and
//   Inventory also match the 12-digit UPC / 13-digit EAN form of the code;
// - a cashier who can make invoices but not view them reads their own new invoice while its window is
//   open (the "Invoice saved" popup prints it), and nobody else's.
// Own database billing_autotest_client_dec19, port 3742.
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { startServer, Api, ADMIN, expectStatus } from '../lib/harness.js';
import * as fx from '../lib/fixtures.js';

let srv;
let admin;
let cat;
let alpha;
let beta;

const variant = (option1, barcode) => ({ option1, barcode, quantity: 5, cost: 4, selling_price: 10, top_customer_price: 10, jobber_price: 10 });
const matrix = async (name, values, barcodes) => expectStatus(await admin.post('/matrices', {
  name, category_id: cat.id, attr1_name: 'Flavour', attr1_values: values, cost: 4, selling_price: 10, top_customer_price: 10, jobber_price: 10,
  variants: values.map((v) => variant(v, barcodes[v] || '')),
}), 201, 'matrix').data;
const matrixNames = async (search) => expectStatus(await admin.get('/matrices', { search, limit: 50 }), 200, `matrices "${search}"`).data.matrices.map((m) => m.name).sort();

before(async () => {
  srv = await startServer({ name: 'billing_autotest_client_dec19', port: 3742 });
  admin = await new Api(srv.url).login(ADMIN.email, ADMIN.password);
  cat = await fx.category(admin);
  alpha = await matrix('D19A Alpha', ['Mint', 'Mango'], { Mint: '012345678905', Mango: '88200002' });
  beta = await matrix('D19A Beta', ['Grape'], { Grape: '88200003' });
});
after(async () => srv?.stop());

test('Matrix Items: a variant barcode finds its matrix, in either UPC or EAN form', async () => {
  assert.deepEqual(await matrixNames('88200002'), ['D19A Alpha']);
  assert.deepEqual(await matrixNames('88200003'), ['D19A Beta']);
  assert.deepEqual(await matrixNames('012345678905'), ['D19A Alpha']);
  assert.deepEqual(await matrixNames('0012345678905'), ['D19A Alpha'], 'EAN-13 form of the UPC');
  assert.deepEqual(await matrixNames('D19A'), ['D19A Alpha', 'D19A Beta'], 'name search unchanged');
  assert.deepEqual(await matrixNames('Grape'), ['D19A Beta'], 'a variant name finds it too');
  assert.deepEqual(await matrixNames('77777777'), []);
  assert.ok(alpha.id && beta.id);
});

test('Products and Inventory: the EAN form of a UPC finds the product', async () => {
  const p = expectStatus(await admin.post('/products', {
    name: 'D19A Lighter', category_id: cat.id, cost: 1, selling_price: 3, top_customer_price: 3, jobber_price: 3, quantity: 5, barcode: '036000291452', status: true,
  }), 201, 'product').data;
  for (const code of ['036000291452', '0036000291452', '6000291452']) {
    const list = expectStatus(await admin.get('/products', { search: code, limit: 50 }), 200, 'products').data.products;
    assert.ok(list.some((x) => x.id === p.id), `products "${code}"`);
  }
  const inv = expectStatus(await admin.get('/inventory/goods', { search: '0036000291452', limit: 50 }), 200, 'inventory').data;
  const rows = inv.products || inv.items || inv.rows || Object.values(inv).find(Array.isArray) || [];
  assert.ok(rows.some((x) => (x.id || x.productId) === p.id), 'inventory finds the EAN form');
});

test('create-only cashier: reads their own new invoice while its window is open, not others', async () => {
  const prod = await fx.product(admin, { price: 20 });
  const staff = await fx.staff(admin, srv.url, { invoices: { create: true }, customers: { view: true } });
  const cashier = await new Api(srv.url).login(staff.username, staff.password);
  const mine = await fx.invoice(cashier, { product: prod, amount: 20 });
  const other = await fx.invoice(admin, { product: prod, amount: 20 });
  const got = expectStatus(await cashier.get(`/invoices/${mine.id}`), 200, 'own new invoice').data;
  assert.equal(got.invoiceNumber, mine.invoiceNumber);
  assert.equal(got.items.length, 1);
  expectStatus(await cashier.get(`/invoices/${other.id}`), 403, 'someone else\'s invoice');
  expectStatus(await cashier.post(`/invoices/${mine.id}/printed`), 200, 'printed');
  // the window then closes after a short grace (invoiceAccess.js PRINT_GRACE_SECONDS), as before
});
