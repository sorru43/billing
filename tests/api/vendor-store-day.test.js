// A part of a vendor's credit spent on a receiving is dated by the store's day (the server's time zone, as the
// reports date things: storeDay.js), not the database's. The server here runs at UTC+14.
// Own database billing_autotest_vendor_day, port 3781.
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { startServer, Api, ADMIN, expectStatus, today } from '../lib/harness.js';
import * as fx from '../lib/fixtures.js';

let srv;
let admin;

before(async () => {
  srv = await startServer({ name: 'billing_autotest_vendor_day', port: 3781, env: { TZ: 'Pacific/Kiritimati' } });
  admin = await new Api(srv.url).login(ADMIN.email, ADMIN.password);
});
after(async () => {
  await srv?.stop();
});

test("credit spent on a tied clerk's receiving reads as the store's day", async () => {
  const cat = await fx.category(admin);
  const shop = expectStatus(await admin.post('/locations', { code: 'DAY1', name: 'Day Shop', type: 'shop', canSell: true }), 201).data;
  const p = await fx.product(admin, { name: 'Day Widget', quantity: 0, categoryId: cat.id });
  const v = expectStatus(await admin.post('/vendors', { name: 'Day Vendor' }), 201).data;
  const body = { vendorId: v.id, vendorName: v.name, receivedDate: today(), priceRule: 'none', locationId: shop.id, items: [{ productId: p.id, quantity: 1, cost: 5 }] };
  const first = expectStatus(await admin.post('/receivings', body), 201).data;
  expectStatus(await admin.patch(`/receivings/${first.id}/status`, { status: 'paid', amount: 20, paymentMethod: 'cash', paymentDate: '2026-01-15' }), 200);
  const second = expectStatus(await admin.post('/receivings', body), 201).data;
  // 10:30 UTC on 1 June is 00:30 on 2 June at UTC+14, and 1 June (or earlier) for a database at UTC+13 or less
  await srv.db.query(`UPDATE vendor_payment_allocations SET created_at = '2026-06-01 10:30:00+00' WHERE receiving_id = $1 AND from_credit`, [second.id]);
  const clerk = await fx.staff(admin, srv.url, { receiving: { view: true } });
  await srv.db.query(`UPDATE users SET location_id = $1 WHERE username = $2`, [shop.id, clerk.username]);
  const rows = expectStatus(await clerk.get(`/vendors/${v.id}/statement`), 200).data.payments;
  const spent = rows.find((x) => x.from_credit);
  assert.equal(spent.payment_date, '2026-06-02');
  assert.equal(rows.find((x) => !x.from_credit).payment_date, '2026-01-15', 'a payment keeps its own date');
});
