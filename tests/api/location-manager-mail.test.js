// Module 8: what a Location Manager sends by email carries no cost or prices (a purchase order emailed
// by a manager given Receiving view). Its own server with a fake SMTP server so the mail can be read.
// Own database billing_autotest_managers_mail, port 3769.
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { startServer, Api, ADMIN, expectStatus, today } from '../lib/harness.js';
import * as fx from '../lib/fixtures.js';
import { fakeSmtp, smtpEnv, attachmentBytes, plainText } from '../lib/smtp.js';
import { pdfPages } from '../lib/pdf.js';

let srv;
let smtp;
let admin;

before(async () => {
  smtp = await fakeSmtp();
  srv = await startServer({ name: 'billing_autotest_managers_mail', port: 3769, env: smtpEnv(smtp) });
  admin = await new Api(srv.url).login(ADMIN.email, ADMIN.password);
});
after(async () => {
  await srv?.stop();
  smtp?.server.close();
});

test("a Location Manager's emailed purchase order has quantities but no cost, line totals or order total", async () => {
  const shop = expectStatus(await admin.post('/locations', { code: 'MAILSHOP', name: 'Mail Shop', type: 'shop' }), 201).data;
  const p = await fx.product(admin, { name: 'Mail PO Widget', quantity: 0, cost: 7.25 });
  const v = expectStatus(await admin.post('/vendors', { name: 'Mail Vendor', email: 'vendor@test.local' }), 201).data;
  const po = expectStatus(await admin.post('/purchase-orders', { vendorId: v.id, orderDate: today(), locationId: shop.id, items: [{ productId: p.id, quantity: 4 }] }), 201).data;
  const send = async (api) => {
    const before = smtp.mails.length;
    expectStatus(await api.post(`/purchase-orders/${po.id}/email`, { to: 'vendor@test.local' }), 200, 'emailed');
    assert.equal(smtp.mails.length, before + 1);
    const raw = smtp.mails.at(-1);
    return { text: plainText(raw), pdf: (await pdfPages(attachmentBytes(raw, /filename="?PO_\d+\.pdf/))).map((pg) => pg.text).join('\n') };
  };

  const full = await send(admin);
  assert.match(full.text, /total \$29\.00/, 'the admin sends the total');
  assert.match(full.pdf, /Order Total/);
  assert.match(full.pdf, /7\.25/);

  const mgr = await fx.locationManager(admin, srv.url, shop, { receiving: { view: true } });
  try {
    const bare = await send(mgr);
    assert.match(bare.text, /1 items, 4 units\)/);
    assert.doesNotMatch(bare.text, /total|\$/i, 'no total in the message');
    assert.match(bare.pdf, /Mail PO Widget/);
    assert.doesNotMatch(bare.pdf, /Order Total|Cost|7\.25|29\.00/, 'no cost column, line totals or order total in the PDF');
  } finally {
    await mgr.restore();
  }
});

test('the emailed purchase order says where it delivers, with the address, and nothing when it goes anywhere', async () => {
  const depot = expectStatus(await admin.post('/locations', {
    code: 'MAILDEP', name: 'Mail Depot', type: 'warehouse', addressLine1: '12 Dock Road', city: 'Springfield', state: 'IL', postalCode: '62701',
  }), 201).data;
  const p = await fx.product(admin, { name: 'Mail Deliver Widget', quantity: 0, cost: 2 });
  const v = expectStatus(await admin.post('/vendors', { name: 'Mail Deliver Vendor', email: 'vendor@test.local' }), 201).data;
  const pdfOf = async (extra) => {
    const po = expectStatus(await admin.post('/purchase-orders', { vendorId: v.id, orderDate: today(), items: [{ productId: p.id, quantity: 1 }], ...extra }), 201).data;
    expectStatus(await admin.post(`/purchase-orders/${po.id}/email`, { to: 'vendor@test.local' }), 200, 'emailed');
    return (await pdfPages(attachmentBytes(smtp.mails.at(-1), /filename="?PO_\d+\.pdf/))).map((pg) => pg.text).join('\n');
  };
  const there = await pdfOf({ locationId: depot.id });
  assert.match(there, /Deliver To/);
  assert.match(there, /Mail Depot/);
  assert.match(there, /12 Dock Road/);
  assert.match(there, /Springfield, IL, 62701/);
  const anywhere = await pdfOf({});
  assert.doesNotMatch(anywhere, /Deliver To|Mail Depot/);
});
