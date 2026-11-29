// Client's payment types: Cash, Bank Account (Check, Zelle, Wire, ACH), plus Card and Other.
// ACH is new: saved as "ach", waits for clearing by default (like a cheque / wire), works on
// New Invoice, Mark as Paid, Receive Payment, the filters, Settings and vendor payments.
import { test, before, after, describe } from 'node:test';
import assert from 'node:assert/strict';
import { startServer, Api, ADMIN, expectStatus } from '../lib/harness.js';
import * as fx from '../lib/fixtures.js';

let srv;
let admin;
let prod;

before(async () => {
  srv = await startServer({ name: 'billing_autotest_types' });
  admin = await new Api(srv.url).login(ADMIN.email, ADMIN.password);
  prod = await fx.product(admin, { price: 10, quantity: 100000 });
});
after(async () => {
  await srv?.stop();
});

const BANK_TYPE_MSG = /Choose the bank account type: Check, Zelle, Wire or ACH/;

describe('ACH', () => {
  test('default settings: Check, Wire and ACH wait for clearing', async () => {
    assert.deepEqual((await admin.get('/settings/payments')).data.clearanceMethods, ['check', 'bank_transfer', 'ach']);
  });

  test('New Invoice: ACH with a reference is pending; cash + Zelle count at once', async () => {
    const c = await fx.customer(admin);
    const inv = await fx.invoice(admin, {
      customer: c, product: prod, amount: 1000,
      payment: { cash: 100, zelle: 200, ach: 700, achReference: 'ACH-20931' },
    });
    assert.equal(inv.status, 'partial');
    assert.equal(inv.paidAmount, 300);
    assert.equal(inv.pendingAmount, 700);
    const pays = (await fx.getInvoice(admin, inv.id)).payments;
    const ach = pays.find((p) => p.method === 'ach');
    assert.ok(ach, 'an ACH payment is saved');
    assert.equal(ach.status, 'pending');
    assert.equal(ach.amount, 700);
    assert.equal(ach.reference, 'ACH-20931');
    const detail = expectStatus(await admin.get(`/payments/${ach.id}`), 200, 'payment').data;
    assert.match(detail.payment?.notes ?? detail.notes, /ACH Ref: ACH-20931/);
    assert.deepEqual(pays.map((p) => p.method).sort(), ['ach', 'cash', 'zelle']);
    assert.equal((await fx.balance(admin, c.id)).balance, 700);

    // clearing the ACH pays the invoice
    expectStatus(await admin.post(`/payments/${ach.id}/clear`, {}), 200, 'clear ACH');
    const after = await fx.getInvoice(admin, inv.id);
    assert.equal(after.status, 'paid');
    assert.equal((await fx.balance(admin, c.id)).balance, 0);
  });

  test('New Invoice: ACH with no reference is noted as "ACH"; Wire is noted as "Wire"', async () => {
    const inv = await fx.invoice(admin, { walkInName: 'Walk-in ACH', product: prod, amount: 90, payment: { ach: 40, wire: 50 } });
    const pays = (await fx.getInvoice(admin, inv.id)).payments;
    const notes = async (p) => { const d = expectStatus(await admin.get(`/payments/${p.id}`), 200, 'payment').data; return d.payment?.notes ?? d.notes; };
    assert.match(await notes(pays.find((p) => p.method === 'ach')), /: ACH$/);
    assert.match(await notes(pays.find((p) => p.method === 'bank_transfer')), /: Wire$/);
    assert.ok(pays.every((p) => p.status === 'pending'));
    assert.equal(inv.status, 'unpaid');
  });

  test('Mark as Paid and Receive Payment take ACH (pending), bounce takes it back', async () => {
    const c = await fx.customer(admin);
    const inv = await fx.invoice(admin, { customer: c, product: prod, amount: 300 });
    const r1 = expectStatus(await admin.patch(`/invoices/${inv.id}/status`, { status: 'paid', amount: 300, paymentMethod: 'ach', reference: 'T-1' }), 200, 'mark paid');
    assert.equal(r1.data.pending, true);
    const p1 = (await fx.getInvoice(admin, inv.id)).payments.find((p) => p.method === 'ach');
    assert.equal(p1.status, 'pending');

    const r2 = expectStatus(await admin.post(`/customers/${c.id}/payments`, { amount: 50, paymentMethod: 'ach', reference: 'T-2' }), 200, 'receive');
    assert.equal(r2.data.payment.status, 'pending');
    assert.equal(r2.data.payment.payment_method, 'ach');

    expectStatus(await admin.post(`/payments/${p1.id}/clear`, {}), 200, 'clear');
    assert.equal((await fx.getInvoice(admin, inv.id)).status, 'paid');
    expectStatus(await admin.post(`/payments/${p1.id}/bounce`, { reason: 'R01 insufficient funds' }), 200, 'bounce');
    const back = await fx.getInvoice(admin, inv.id);
    assert.equal(back.status, 'unpaid');
    assert.equal(back.bounced?.method, 'ach');
  });

  test('filters: history and pending lists filter by ACH', async () => {
    const c = await fx.customer(admin);
    await fx.invoice(admin, { customer: c, product: prod, amount: 60, payment: { ach: 60, achReference: 'F-1' } });
    await fx.invoice(admin, { customer: c, product: prod, amount: 70, payment: { wire: 70 } });
    const pend = (await admin.get('/payments/pending', { customerId: c.id, method: 'ach' })).data.payments;
    assert.equal(pend.length, 1);
    assert.equal(pend[0].reference, 'F-1');
    const hist = (await admin.get('/payments', { search: c.name, method: 'ach' })).data.payments;
    assert.equal(hist.length, 1);
    assert.equal(hist[0].method, 'ach');
    const wires = (await admin.get('/payments', { search: c.name, method: 'bank_transfer' })).data.payments;
    assert.equal(wires.length, 1);
  });

  test('Settings: untick ACH and it counts as paid at once', async () => {
    expectStatus(await admin.put('/settings/payments', { clearanceMethods: ['check', 'bank_transfer'] }), 200, 'save');
    try {
      const c = await fx.customer(admin);
      const inv = await fx.invoice(admin, { customer: c, product: prod, amount: 80, payment: { ach: 80 } });
      assert.equal(inv.status, 'paid');
      assert.equal((await fx.getInvoice(admin, inv.id)).payments[0].status, 'cleared');
    } finally {
      expectStatus(await admin.put('/settings/payments', { clearanceMethods: ['check', 'bank_transfer', 'ach'] }), 200, 'restore');
    }
    const r = expectStatus(await admin.put('/settings/payments', { clearanceMethods: ['ach', 'check', 'bank_transfer'] }), 200, 'any order');
    assert.deepEqual([...r.data.clearanceMethods].sort(), ['ach', 'bank_transfer', 'check']);
  });
});

describe('the Bank Account button before a type is picked', () => {
  test('"bank_account" is not a method anywhere', async () => {
    const c = await fx.customer(admin);
    const inv = await fx.invoice(admin, { customer: c, product: prod, amount: 40 });
    expectStatus(await admin.patch(`/invoices/${inv.id}/status`, { status: 'paid', amount: 40, paymentMethod: 'bank_account' }), 422, 'mark paid');
    expectStatus(await admin.post(`/customers/${c.id}/payments`, { amount: 40, paymentMethod: 'bank_account' }), 422, 'receive');
    assert.equal((await fx.getInvoice(admin, inv.id)).payments.length, 0, 'nothing saved');

    const v = expectStatus(await admin.post('/vendors', { name: `Vendor ACH ${Date.now()}` }), 201, 'vendor').data;
    const bad = expectStatus(await admin.post(`/vendors/${v.id}/payments`, { amount: 10, paymentMethod: 'bank_account' }), 422, 'vendor pay');
    assert.match(bad.message, BANK_TYPE_MSG);
    const ok = expectStatus(await admin.post(`/vendors/${v.id}/payments`, { amount: 10, paymentMethod: 'ach', reference: 'V-ACH' }), 200, 'vendor ACH');
    assert.ok(ok);
    const st = expectStatus(await admin.get(`/vendors/${v.id}/statement`), 200, 'statement').data;
    assert.equal(st.payments.length, 1);
    assert.equal(st.payments[0].payment_method, 'ach');
  });
});
