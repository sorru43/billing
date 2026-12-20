// Matrix item limits: up to 200 values per attribute (the client has more than 60 flavours) and up to 1,000
// variants in one matrix item (two attributes multiply), with plain messages past either.
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { startServer, Api, ADMIN, expectStatus } from '../lib/harness.js';
import * as fx from '../lib/fixtures.js';

let srv;
let admin;
let cat;
before(async () => {
  srv = await startServer({ name: 'billing_autotest_matrix_limits' });
  admin = await new Api(srv.url).login(ADMIN.email, ADMIN.password);
  cat = await fx.category(admin);
});
after(async () => {
  await srv?.stop();
});

const prices = { cost: 4, selling_price: 10, top_customer_price: 10, jobber_price: 10 };
const flavours = (n) => Array.from({ length: n }, (_, i) => `FLAVOUR ${String(i + 1).padStart(3, '0')}`);
const body = (name, v1, v2 = []) => ({
  name, category_id: cat.id, attr1_name: 'Flavour', attr1_values: v1, ...(v2.length ? { attr2_name: 'Size', attr2_values: v2 } : {}), ...prices,
  variants: v1.flatMap((option1) => (v2.length ? v2 : ['']).map((option2) => ({ option1, option2, quantity: 1, ...prices }))),
});

test('200 flavours: saved, read back and saved again', async () => {
  const m = expectStatus(await admin.post('/matrices', body('Limit Vape 200', flavours(200))), 201, '200 values').data;
  const got = expectStatus(await admin.get(`/matrices/${m.id}`), 200).data;
  assert.equal(got.variants.length, 200);
  assert.equal(got.attr1_values.length, 200);
  // an edit with all 200 still saves
  const again = { ...body('Limit Vape 200', flavours(200)), variants: got.variants.map((v) => ({ id: v.id, option1: v.option1, option2: v.option2 || '', ...prices })) };
  expectStatus(await admin.put(`/matrices/${m.id}`, again), 200, 'edit 200');
});

test('more than 200 values: refused with a plain message', async () => {
  const r = await admin.post('/matrices', body('Limit Vape 201', flavours(201)));
  assert.equal(r.status, 422);
  assert.equal(r.body.errors.attr1_values, 'At most 200 values');
  const r2 = await admin.post('/matrices', body('Limit Vape 2x201', ['MINT'], flavours(201)));
  assert.equal(r2.status, 422);
  assert.equal(r2.body.errors.attr2_values, 'At most 200 values');
});

test('two attributes: 1,000 variants save, 1,001+ are refused', async () => {
  const sizes = (n) => Array.from({ length: n }, (_, i) => `S${i + 1}`);
  const ok = expectStatus(await admin.post('/matrices', body('Limit Grid 1000', flavours(40), sizes(25))), 201, '40 x 25').data;
  assert.equal(expectStatus(await admin.get(`/matrices/${ok.id}`), 200).data.variants.length, 1000);
  const r = await admin.post('/matrices', body('Limit Grid 1040', flavours(40), sizes(26)));
  assert.equal(r.status, 422);
  assert.equal(r.body.errors.variants, 'At most 1000 variants in one matrix item');
});
