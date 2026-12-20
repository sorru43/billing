// Settings → Raw Print (GET / PUT /settings/raw-print): which parts the quotation screen's "Raw print" puts on
// paper. Defaults are the items with prices and totals only; a save changes only the parts sent.
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { startServer, Api, ADMIN, expectStatus } from '../lib/harness.js';
import * as fx from '../lib/fixtures.js';

let srv;
let admin;
before(async () => {
  srv = await startServer({ name: 'billing_autotest_raw_print' });
  admin = await new Api(srv.url).login(ADMIN.email, ADMIN.password);
});
after(async () => {
  await srv?.stop();
});

const DEFAULT = { logo: false, company: false, title: false, number: false, dates: false, billTo: false, shipTo: false, caption: false, lineNo: true, itemCode: true, prices: true, counts: true, totals: true, payments: false, notes: false, terms: false, watermark: false };

test('defaults: only the item lines, their prices and the totals', async () => {
  assert.deepEqual(expectStatus(await admin.get('/settings/raw-print'), 200).data, DEFAULT);
});

test('a save changes only the parts sent; the normal print settings are untouched', async () => {
  const before = (await admin.get('/settings/print')).data;
  const r = expectStatus(await admin.put('/settings/raw-print', { logo: true, prices: false }), 200, 'save');
  assert.equal(r.message, 'Raw print settings saved');
  assert.deepEqual(r.data, { ...DEFAULT, logo: true, prices: false });
  expectStatus(await admin.put('/settings/raw-print', { notes: true }), 200, 'second save');
  assert.deepEqual((await admin.get('/settings/raw-print')).data, { ...DEFAULT, logo: true, prices: false, notes: true }, 'earlier ticks kept');
  assert.deepEqual((await admin.get('/settings/print')).data, before);
  expectStatus(await admin.put('/settings/raw-print', DEFAULT), 200, 'reset');
});

test('only true / false, only known parts', async () => {
  expectStatus(await admin.put('/settings/raw-print', { logo: 'yes' }), 422, 'not boolean');
  expectStatus(await admin.put('/settings/raw-print', { secretPart: true }), 422, 'unknown part');
  assert.deepEqual((await admin.get('/settings/raw-print')).data, DEFAULT, 'nothing saved');
});

test('staff who see quotations can read it, but not change it', async () => {
  const staff = await fx.staff(admin, srv.url, { quotations: { view: true } });
  assert.deepEqual(expectStatus(await staff.get('/settings/raw-print'), 200).data, DEFAULT);
  expectStatus(await staff.put('/settings/raw-print', { logo: true }), 403, 'staff cannot change');
  expectStatus(await new Api(srv.url).get('/settings/raw-print'), 401, 'signed out');
});
