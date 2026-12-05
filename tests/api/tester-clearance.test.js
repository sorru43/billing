// Independent QA for Phase 1 (payment clearance). Own database and port so it never collides with the
// main suite: billing_autotest_qa_api on 3797. Tests named "BUG:" are expected to fail until fixed.
import { test, before, after, describe } from 'node:test';
import assert from 'node:assert/strict';
import { startServer, Api, ADMIN, expectStatus, today, daysAgo } from '../lib/harness.js';
import * as fx from '../lib/fixtures.js';

let srv;
let admin;
let prod;

before(async () => {
  srv = await startServer({ name: 'billing_autotest_qa_api', port: 3797 });
  admin = await new Api(srv.url).login(ADMIN.email, ADMIN.password);
  prod = await fx.product(admin, { price: 10, quantity: 1000000 });
});
after(async () => {
  await srv?.stop();
});

const cheque = (amount, number = '1049', extra = {}) => ({ check: amount, checkNumber: number, ...extra });
const pendingOf = async (invoiceId) => (await fx.getInvoice(admin, invoiceId)).payments.filter((p) => p.status === 'pending');
// Postgres deadlock lines the server logged (the API answers them with a 500).
const deadlocks = () => srv.log().split('\n').filter((l) => /deadlock|Process \d+ waits for/.test(l)).slice(0, 6).join(' | ');
const clear = async (id, body = {}) => expectStatus(await admin.post(`/payments/${id}/clear`, body), 200, 'clear');
const bounce = async (id, body = {}) => expectStatus(await admin.post(`/payments/${id}/bounce`, body), 200, 'bounce');
// An invoice of `qty` units at `rate` (so single units can be returned).
async function unitsInvoice(api, { customer, walkInName, qty = 10, rate = 100, payment }) {
  const body = {
    invoiceDate: today(),
    customerName: customer ? customer.name : walkInName,
    customerId: customer ? customer.id : null,
    priceLevel: 'selling',
    items: [{ productId: prod.id, quantity: qty, rate }],
    payment: payment || { isNotPaid: true },
  };
  return expectStatus(await api.post('/invoices', body), 201, 'create units invoice').data;
}
const editBody = (inv, { qty, rate, customer }) => ({
  invoiceDate: inv.invoiceDate,
  customerName: customer ? customer.name : inv.customerName,
  customerId: customer ? customer.id : inv.customerId || null,
  priceLevel: 'selling',
  items: [{ productId: prod.id, quantity: qty, rate }],
});

describe('money math across bills', () => {
  test('cheque on A overflows to older B and C, credit partly spent, B archived, then bounced with a charge: owes goods + charge exactly', async () => {
    const c = await fx.customer(admin);
    const B = await fx.invoice(admin, { customer: c, product: prod, amount: 200, invoiceDate: daysAgo(10) });
    const C = await fx.invoice(admin, { customer: c, product: prod, amount: 300, invoiceDate: daysAgo(5) });
    const A = await fx.invoice(admin, { customer: c, product: prod, amount: 100, payment: cheque(1000, '777') });
    let bal = await fx.balance(admin, c.id);
    assert.equal(bal.balance, 600, 'pending cheque changes nothing');
    assert.equal(bal.pending, 1000);
    const [p] = await pendingOf(A.id);
    const r = await clear(p.id);
    assert.deepEqual(r.data.applied.map((a) => [a.number, a.applied]), [[A.invoiceNumber, 100], [B.invoiceNumber, 200], [C.invoiceNumber, 300]]);
    assert.equal(r.data.creditAdded, 400);
    const D = await fx.invoice(admin, { customer: c, product: prod, amount: 250 });
    assert.equal((await fx.getInvoice(admin, D.id)).status, 'paid', 'credit pays D');
    // archive B like archive.js does
    await srv.db.query(`UPDATE customer_sales_records SET invoice_deleted = true WHERE invoice_id = $1`, [B.id]);
    await srv.db.query(`DELETE FROM invoices WHERE id = $1`, [B.id]);
    const b = await bounce(p.id, { reason: 'NSF', bounceCharge: 25 });
    assert.equal(b.data.creditTaken, 150);
    // B is archived: owed as its own adjustment. The 250 of credit that paid D is traced to D, so D owes it again.
    assert.deepEqual(b.data.adjustments.map((x) => x.amount), [200], 'B (archived) 200');
    bal = await fx.balance(admin, c.id);
    // goods A100 + B200 + C300 + D250 + charge 25, nothing really paid
    assert.equal(bal.balance, 875);
    assert.equal(bal.creditBalance, 0);
    assert.equal((await fx.getInvoice(admin, A.id)).status, 'unpaid');
    assert.equal((await fx.getInvoice(admin, C.id)).status, 'unpaid');
    assert.equal((await fx.getInvoice(admin, D.id)).status, 'unpaid', 'D was paid by the bounced cheque\'s credit');
    // a later cash payment settles the open bills and adjustments; balance goes to 0
    expectStatus(await admin.post(`/customers/${c.id}/payments`, { amount: 875, paymentMethod: 'cash' }), 200, 'pay all');
    bal = await fx.balance(admin, c.id);
    assert.equal(bal.balance, 0);
    assert.equal(bal.creditBalance, 0);
  });

  test('invoice edited lower while its cheque is pending: clearing pays the new total, rest is credit; bouncing leaves exactly the new total owed', async () => {
    const c = await fx.customer(admin);
    const A = await unitsInvoice(admin, { customer: c, qty: 10, rate: 100, payment: cheque(1000, 'E1') });
    expectStatus(await admin.put(`/invoices/${A.id}`, editBody(A, { qty: 8, rate: 100 })), 200, 'edit lower');
    const [p] = await pendingOf(A.id);
    const r = await clear(p.id);
    assert.equal(r.data.creditAdded, 200);
    assert.equal((await fx.getInvoice(admin, A.id)).status, 'paid');
    await bounce(p.id);
    const bal = await fx.balance(admin, c.id);
    assert.equal(bal.balance, 800);
    assert.equal(bal.creditBalance, 0);
  });

  test('cleared cheque, then a credit return on the paid invoice, then bounce: owes goods kept', async () => {
    const c = await fx.customer(admin);
    const A = await unitsInvoice(admin, { customer: c, qty: 10, rate: 100, payment: cheque(1000, 'R1') });
    const [p] = await pendingOf(A.id);
    await clear(p.id);
    expectStatus(await admin.post('/returns', { invoiceId: A.id, settlement: 'credit', items: [{ productId: prod.id, quantity: 2 }] }), 201, 'return');
    await bounce(p.id);
    assert.equal((await fx.balance(admin, c.id)).balance, 800);
  });

  test('pending cheque, then a credit return, then clear and bounce: owes goods kept', async () => {
    const c = await fx.customer(admin);
    const A = await unitsInvoice(admin, { customer: c, qty: 10, rate: 100, payment: cheque(1000, 'R2') });
    expectStatus(await admin.post('/returns', { invoiceId: A.id, settlement: 'credit', items: [{ productId: prod.id, quantity: 2 }] }), 201, 'return');
    const [p] = await pendingOf(A.id);
    const r = await clear(p.id);
    assert.equal(r.data.creditAdded, 200, 'the part above what A still owed becomes credit');
    assert.equal((await fx.balance(admin, c.id)).balance, 0);
    await bounce(p.id);
    const bal = await fx.balance(admin, c.id);
    assert.equal(bal.balance, 800);
    assert.equal(bal.creditBalance, 0);
  });

  test('BUG: Mark Unpaid on an invoice paid from a cleared cheque\'s credit, then bouncing that cheque, charges the credit twice', async () => {
    const c = await fx.customer(admin);
    const A = await fx.invoice(admin, { customer: c, product: prod, amount: 1000, payment: cheque(1300, 'DBL') });
    const [p] = await pendingOf(A.id);
    const r = await clear(p.id);
    assert.equal(r.data.creditAdded, 300);
    const B = await fx.invoice(admin, { customer: c, product: prod, amount: 300 });
    assert.equal((await fx.getInvoice(admin, B.id)).status, 'paid', 'credit from the cheque pays B');
    expectStatus(await admin.patch(`/invoices/${B.id}/status`, { status: 'unpaid', paymentDate: today() }), 200, 'mark B unpaid');
    assert.equal((await fx.balance(admin, c.id)).balance, 300);
    await bounce(p.id);
    // The customer got goods A (1000) + B (300) and paid nothing: 1300. Mark Unpaid already took the
    // cheque's 300 credit back off B, so the bounce must not add it again as an adjustment.
    assert.equal((await fx.balance(admin, c.id)).balance, 1300);
  });

  test('two partial cheques and cash on one invoice, bounce the middle one: only its part is owed again', async () => {
    const c = await fx.customer(admin);
    const A = await fx.invoice(admin, { customer: c, product: prod, amount: 900 });
    const pay = async (amount, method) => expectStatus(await admin.patch(`/invoices/${A.id}/status`, { status: 'paid', amount, paymentMethod: method, reference: `${method}${amount}` }), 200, 'pay');
    await pay(300, 'check');
    await pay(300, 'check');
    await pay(300, 'cash');
    let inv = await fx.getInvoice(admin, A.id);
    assert.equal(inv.status, 'partial');
    assert.equal(inv.paidAmount, 300);
    assert.equal(inv.pendingAmount, 600);
    const [p1, p2] = inv.payments.filter((p) => p.status === 'pending');
    await clear(p1.id);
    await clear(p2.id);
    inv = await fx.getInvoice(admin, A.id);
    assert.equal(inv.status, 'paid');
    await bounce(p2.id);
    inv = await fx.getInvoice(admin, A.id);
    assert.equal(inv.paidAmount, 600);
    assert.equal(inv.status, 'partial');
    assert.equal((await fx.balance(admin, c.id)).balance, 300);
  });

  test('cents: three cheques of 33.33 on 99.99 clear to exactly paid, bounce one → 33.33 owed', async () => {
    const c = await fx.customer(admin);
    const A = await fx.invoice(admin, { customer: c, product: prod, amount: 99.99 });
    const ids = [];
    for (let i = 0; i < 3; i++) {
      const r = expectStatus(await admin.patch(`/invoices/${A.id}/status`, { status: 'paid', amount: 33.33, paymentMethod: 'check' }), 200, 'pay');
      ids.push(r.data.paymentNumber);
    }
    const pend = await pendingOf(A.id);
    for (const p of pend) await clear(p.id);
    const inv = await fx.getInvoice(admin, A.id);
    assert.equal(inv.status, 'paid');
    assert.equal(inv.paidAmount, 99.99);
    await bounce(pend[1].id);
    assert.equal((await fx.balance(admin, c.id)).balance, 33.33);
  });
});

describe('walk-ins and auto-matched customers', () => {
  test('BUG: walk-in return while its cheque is pending lets paid + pending exceed the total; clearing then leaves money unrecorded', async () => {
    const W = await unitsInvoice(admin, { walkInName: 'QA Walkin Return', qty: 10, rate: 100, payment: cheque(1000, 'WR1') });
    assert.equal(W.pendingAmount, 1000);
    const ret = await admin.post('/returns', { invoiceId: W.id, settlement: 'refund', items: [{ productId: prod.id, quantity: 2 }] });
    // Either refused, or (if accepted) the invoice must not end up owing less than what is pending on it.
    if (ret.status === 201) {
      const inv = await fx.getInvoice(admin, W.id);
      const [p] = await pendingOf(W.id);
      const r = await clear(p.id);
      assert.equal(r.data.unapplied, 0, `clearing left ${r.data.unapplied} of the cheque applied to nothing (paid ${inv.paidAmount} + pending ${inv.pendingAmount} > total ${inv.total})`);
    }
  });

  test('walk-in: cash and cheque Mark Paid at the same time never take more than the total', async () => {
    const W = await fx.invoice(admin, { walkInName: 'QA Walkin Race', product: prod, amount: 1000 });
    const rs = await Promise.all([
      admin.patch(`/invoices/${W.id}/status`, { status: 'paid', amount: 700, paymentMethod: 'cash' }),
      admin.patch(`/invoices/${W.id}/status`, { status: 'paid', amount: 700, paymentMethod: 'check', reference: 'RACE' }),
    ]);
    for (const r of rs) assert.ok([200, 422].includes(r.status), `status ${r.status} ${r.message}`);
    const inv = await fx.getInvoice(admin, W.id);
    assert.ok(inv.paidAmount + inv.pendingAmount <= 1000, `paid ${inv.paidAmount} + pending ${inv.pendingAmount}`);
    assert.equal(inv.paidAmount + inv.pendingAmount, 1000);
  });

  test('walk-in: cannot delete while a cheque is pending; after it bounced it is unpaid, so still not', async () => {
    const W = await fx.invoice(admin, { walkInName: 'QA Walkin Delete', product: prod, amount: 100, payment: cheque(100, 'WD') });
    expectStatus(await admin.del(`/invoices/${W.id}`), 409, 'delete with pending');
    const [p] = await pendingOf(W.id);
    await bounce(p.id);
    const refused = expectStatus(await admin.del(`/invoices/${W.id}`), 422, 'unpaid after bounce');
    assert.equal(refused.message, 'Only a paid invoice can be deleted. Cancel it within 5 minutes of creating it, or record a return.');
    expectStatus(await admin.get(`/invoices/${W.id}`), 200, 'still there');
  });

  test('walk-in: total cannot be edited below paid + pending', async () => {
    const W = await unitsInvoice(admin, { walkInName: 'QA Walkin Edit', qty: 10, rate: 100, payment: { cash: 300, ...cheque(500, 'WE') } });
    assert.equal(W.paidAmount, 300);
    expectStatus(await admin.put(`/invoices/${W.id}`, editBody(W, { qty: 7, rate: 100 })), 422, 'edit below paid+pending');
    expectStatus(await admin.put(`/invoices/${W.id}`, editBody(W, { qty: 8, rate: 100 })), 200, 'edit to paid+pending');
  });

  test('auto-matched customer (name typed, not picked): cheque above the total is capped and pending; clearing pays it with no credit', async () => {
    const c = await fx.customer(admin, { name: `QA Auto Match ${Date.now()}` });
    const body = {
      invoiceDate: today(), customerName: c.name, customerId: null, priceLevel: 'selling',
      items: [{ productId: prod.id, quantity: 1, rate: 1000 }], payment: { cash: 200, ...cheque(1500, 'AM1') },
    };
    const inv = expectStatus(await admin.post('/invoices', body), 201, 'create').data;
    assert.equal(inv.customerId, c.id);
    assert.equal(inv.paidAmount, 200);
    assert.equal(inv.pendingAmount, 800, 'cheque capped at what is left to pay');
    const [p] = await pendingOf(inv.id);
    const r = await clear(p.id);
    assert.equal(r.data.creditAdded, 0);
    assert.equal((await fx.getInvoice(admin, inv.id)).status, 'paid');
    assert.equal((await fx.balance(admin, c.id)).creditBalance, 0);
  });

  test('BUG: a customer payment can be pinned to another customer\'s / a walk-in invoice (invoiceId not checked)', async () => {
    const c1 = await fx.customer(admin);
    const W = await fx.invoice(admin, { walkInName: 'QA Walkin Foreign', product: prod, amount: 500 });
    const r = await admin.post(`/customers/${c1.id}/payments`, { amount: 500, paymentMethod: 'check', reference: 'X1', invoiceId: W.id });
    const w = await fx.getInvoice(admin, W.id);
    // Expected: refused (422), or at least not shown as / counted as pending on someone else's invoice.
    assert.ok(r.status === 422 || w.pendingAmount === 0, `c1's cheque shows as pending ${w.pendingAmount} on walk-in ${W.invoiceNumber}`);
    const cash = await admin.patch(`/invoices/${W.id}/status`, { status: 'paid', amount: 500, paymentMethod: 'cash' });
    assert.equal(cash.status, 200, `walk-in can no longer take its own cash: ${cash.message}`);
  });
});

describe('concurrency', () => {
  test('BUG: Mark Unpaid and bouncing the same cleared cheque at the same time deadlock (500); otherwise it is owed exactly once', async () => {
    for (let i = 0; i < 6; i++) {
      const c = await fx.customer(admin);
      const A = await fx.invoice(admin, { customer: c, product: prod, amount: 1000, payment: cheque(1000, `MU${i}`) });
      const [p] = await pendingOf(A.id);
      await clear(p.id);
      const rs = await Promise.all([
        admin.patch(`/invoices/${A.id}/status`, { status: 'unpaid', paymentDate: today() }),
        admin.post(`/payments/${p.id}/bounce`, {}),
      ]);
      for (const r of rs) assert.ok([200, 422].includes(r.status), `status ${r.status} ${r.message} · server: ${deadlocks()}`);
      assert.equal((await fx.balance(admin, c.id)).balance, 1000, `round ${i}`);
    }
  });

  test('overlapping bulk clears at the same time clear each payment once', async () => {
    const c = await fx.customer(admin);
    const ids = [];
    for (let i = 0; i < 6; i++) {
      const inv = await fx.invoice(admin, { customer: c, product: prod, amount: 100, payment: cheque(100, `BK${i}`) });
      ids.push((await pendingOf(inv.id))[0].id);
    }
    const rs = await Promise.all([
      admin.post('/payments/clear-bulk', { ids: ids.slice(0, 4) }),
      admin.post('/payments/clear-bulk', { ids: ids.slice(2, 6) }),
      admin.post('/payments/clear-bulk', { ids }),
    ]);
    for (const r of rs) expectStatus(r, 200, 'bulk');
    const cleared = rs.reduce((a, r) => a + r.data.cleared.length, 0);
    assert.equal(cleared, 6);
    const { rows } = await srv.db.query(`SELECT payment_id, count(*)::int n FROM payment_status_log WHERE payment_id = ANY($1::uuid[]) GROUP BY 1`, [ids]);
    assert.ok(rows.every((r) => r.n === 1));
    const bal = await fx.balance(admin, c.id);
    assert.equal(bal.balance, 0);
    assert.equal(bal.creditBalance, 0);
  });

  test('BUG: a return, an edit and a clear on the same invoice at the same time deadlock (500): lock order invoice→customer vs customer→invoice', async () => {
    const pairs = [];
    for (let i = 0; i < 12; i++) {
      const c = await fx.customer(admin);
      const A = await unitsInvoice(admin, { customer: c, qty: 10, rate: 100, payment: cheque(1000, `DL${i}`) });
      pairs.push({ c, A, p: (await pendingOf(A.id))[0] });
    }
    const results = await Promise.all(pairs.flatMap(({ A, p }) => [
      admin.post('/returns', { invoiceId: A.id, settlement: 'credit', items: [{ productId: prod.id, quantity: 1 }] }),
      admin.post(`/payments/${p.id}/clear`, {}),
      admin.put(`/invoices/${A.id}`, editBody(A, { qty: 10, rate: 100 })),
    ]));
    const errors = results.filter((r) => r.status >= 500).map((r) => `${r.status} ${r.message}`);
    assert.deepEqual(errors, [], `no 500s · server: ${deadlocks()}`);
    for (const { c } of pairs) {
      const bal = await fx.balance(admin, c.id);
      assert.ok(bal.balance >= 0);
    }
  });
});

describe('permissions on every new endpoint', () => {
  test('no clearance rights / view only / edit only / history only', async () => {
    const c = await fx.customer(admin);
    const A = await fx.invoice(admin, { customer: c, product: prod, amount: 100, payment: cheque(100, 'PM1') });
    const [p] = await pendingOf(A.id);
    const B = await fx.invoice(admin, { customer: c, product: prod, amount: 100, payment: { cash: 100 } });
    const cleared = (await fx.getInvoice(admin, B.id)).payments[0];

    const none = await fx.staff(admin, srv.url, { dashboard: { view: true }, invoices: { view: true }, invoices_unpaid: { view: true, edit: true } });
    for (const [m, u, body] of [
      ['get', '/payments/pending'], ['get', '/payments'], ['get', `/payments/${p.id}`],
      ['post', `/payments/${p.id}/clear`, {}], ['post', `/payments/${p.id}/bounce`, {}], ['post', `/payments/${p.id}/cancel`, {}],
      ['post', '/payments/clear-bulk', { ids: [p.id] }], ['put', '/settings/payments', { clearanceMethods: [] }],
      ['get', '/reports/view?type=cheques'],
    ]) {
      const r = await none[m](u, body);
      assert.equal(r.status, 403, `${m} ${u} without rights → ${r.status}`);
    }
    expectStatus(await none.get('/settings/payments'), 200, 'anyone reads the setting');
    assert.equal((await none.get('/dashboard')).data.pendingPayments, undefined, 'no pending card');

    const view = await fx.staff(admin, srv.url, { payment_clearance: { view: true } });
    expectStatus(await view.get('/payments/pending'), 200, 'view list');
    expectStatus(await view.get(`/payments/${p.id}`), 200, 'view one');
    for (const u of [`/payments/${p.id}/clear`, `/payments/${p.id}/bounce`, `/payments/${p.id}/cancel`]) {
      assert.equal((await view.post(u, {})).status, 403, u);
    }
    assert.equal((await view.post('/payments/clear-bulk', { ids: [p.id] })).status, 403);
    assert.equal((await view.get('/payments')).status, 403, 'history needs Payment History');

    const edit = await fx.staff(admin, srv.url, { payment_clearance: { view: true, edit: true } });
    assert.equal((await edit.post(`/payments/${cleared.id}/cancel`, {})).status, 403, 'cancel a cleared one: admin only');
    assert.equal((await edit.post(`/payments/${cleared.id}/bounce`, { bounceCharge: 10 })).status, 403, 'bounce a cleared one: admin only');
    expectStatus(await edit.post(`/payments/${p.id}/cancel`, { reason: 'typo' }), 200, 'cancel pending');
    assert.equal((await edit.post(`/payments/${p.id}/clear`, {})).status, 409, 'cancelled cannot clear');
    assert.equal((await edit.post(`/payments/${p.id}/bounce`, {})).status, 409, 'cancelled cannot bounce');
    assert.equal((await fx.balance(admin, c.id)).balance, 100);

    const hist = await fx.staff(admin, srv.url, { payment_history: { view: true } });
    expectStatus(await hist.get('/payments'), 200, 'history');
    expectStatus(await hist.get(`/payments/${p.id}`), 200, 'history detail');
    assert.equal((await hist.get('/payments/pending')).status, 403);
  });
});

describe('bad input never 500s', () => {
  test('lists with odd query strings', async () => {
    const qs = [
      '?search=a&search=b', '?olderThan=abc', '?olderThan=-5', '?olderThan=99999999', '?method=check&method=cash',
      '?from=2026-13-45', '?from=2026-02-30', '?until=2020-01-01&from=2026-01-01', '?page=x&limit=1000000', '?customerId=bad',
      '?customerId=a&customerId=b', '?status=bogus', '?status[]=pending', "?search=%27%3B%20DROP%20TABLE%20customer_payments%3B--",
      '?search=%25_%5C', '?from[]=2026-01-01',
    ];
    for (const base of ['/payments', '/payments/pending']) {
      for (const q of qs) {
        const r = await admin.req('GET', base + q);
        assert.ok(r.status < 500, `${base}${q} → ${r.status} ${r.message}`);
      }
    }
    for (const q of ['?status=pending&search=a&search=b', '?status=partial', '?status=pending', '?status=bogus']) {
      const r = await admin.req('GET', `/invoices${q}`);
      assert.ok(r.status < 500, `/invoices${q} → ${r.status} ${r.message}`);
    }
    const tbl = await srv.db.query(`SELECT to_regclass('customer_payments') AS t`);
    assert.ok(tbl.rows[0].t);
  });

  test('clear / bounce / cancel / bulk with bad bodies are 4xx', async () => {
    const c = await fx.customer(admin);
    const A = await fx.invoice(admin, { customer: c, product: prod, amount: 100, payment: cheque(100, 'BAD') });
    const [p] = await pendingOf(A.id);
    const cases = [
      ['post', `/payments/${p.id}/clear`, { clearedAt: 'abc' }],
      ['post', `/payments/${p.id}/clear`, { clearedAt: '2026-02-30' }],
      ['post', `/payments/${p.id}/clear`, { note: 'x'.repeat(501) }],
      ['post', `/payments/${p.id}/clear`, []],
      ['post', `/payments/${p.id}/bounce`, { bounceCharge: 'abc' }],
      ['post', `/payments/${p.id}/bounce`, { bounceCharge: -1 }],
      ['post', `/payments/${p.id}/bounce`, { bounceCharge: 2e6 }],
      ['post', `/payments/${p.id}/bounce`, { bouncedAt: '20261129' }],
      ['post', `/payments/${p.id}/cancel`, { cancelledAt: 5 }],
      ['post', '/payments/clear-bulk', { ids: 'x' }],
      ['post', '/payments/clear-bulk', { ids: [] }],
      ['post', '/payments/clear-bulk', { ids: ['not-a-uuid'] }],
      ['post', '/payments/clear-bulk', { ids: Array.from({ length: 201 }, () => p.id) }],
      ['post', '/payments/clear-bulk', {}],
      ['put', '/settings/payments', { clearanceMethods: ['bogus'] }],
      ['put', '/settings/payments', { clearanceMethods: 'check' }],
      ['put', '/settings/payments', {}],
      ['patch', `/invoices/${A.id}/status`, { status: 'paid', amount: 10, paymentMethod: 'bitcoin' }],
      ['patch', `/invoices/${A.id}/status`, { status: 'paid', amount: 10, paymentMethod: 'check', chequeDate: 'soon' }],
      ['patch', `/invoices/${A.id}/status`, { status: 'paid', amount: 'abc', paymentMethod: 'cash' }],
      ['post', `/customers/${c.id}/payments`, { amount: 10, paymentMethod: 'check', chequeDate: '2026-02-31' }],
    ];
    for (const [m, u, body] of cases) {
      const r = await admin[m](u, body);
      assert.ok(r.status >= 400 && r.status < 500, `${m} ${u} ${JSON.stringify(body).slice(0, 60)} → ${r.status} ${r.message}`);
    }
    // still pending, nothing changed
    assert.equal((await pendingOf(A.id)).length, 1);
    assert.equal((await fx.balance(admin, c.id)).balance, 100);
  });

  test('BUG (minor): a clear date in the future or before the payment was received is accepted by the server', async () => {
    const c = await fx.customer(admin);
    const A = await fx.invoice(admin, { customer: c, product: prod, amount: 100, payment: cheque(100, 'FUT') });
    const [p] = await pendingOf(A.id);
    const r = await admin.post(`/payments/${p.id}/clear`, { clearedAt: '2099-12-31' });
    assert.equal(r.status, 422, 'a payment cannot clear on 2099-12-31');
  });
});

describe('screens data, settings, PDF, delete guard', () => {
  test('invoice list tabs: partial and pending return only matching invoices', async () => {
    const c = await fx.customer(admin);
    const part = await fx.invoice(admin, { customer: c, product: prod, amount: 100, payment: { cash: 40 } });
    const pend = await fx.invoice(admin, { customer: c, product: prod, amount: 100, payment: cheque(100, 'TAB') });
    const partial = (await admin.get('/invoices', { status: 'partial', search: c.name, limit: 100 })).data.invoices;
    assert.deepEqual(partial.map((i) => i.id), [part.id]);
    const pending = (await admin.get('/invoices', { status: 'pending', search: c.name, limit: 100 })).data.invoices;
    assert.deepEqual(pending.map((i) => i.id), [pend.id]);
    const unpaid = (await admin.get('/invoices', { status: 'unpaid', search: c.name, limit: 100 })).data.invoices;
    assert.deepEqual(unpaid.map((i) => i.id), [pend.id]);
  });

  test('bounced badge shows for 30 days only', async () => {
    const c = await fx.customer(admin);
    // received 12 days ago (a bounce date can't be before the cheque was received)
    const A = await fx.invoice(admin, { customer: c, product: prod, amount: 100, payment: cheque(100, 'B30'), invoiceDate: daysAgo(12) });
    const [p] = await pendingOf(A.id);
    await bounce(p.id, { bouncedAt: daysAgo(10) });
    assert.deepEqual((await fx.getInvoice(admin, A.id)).bounced, { method: 'check', reference: 'B30' });
    await srv.db.query(`UPDATE customer_payments SET bounced_at = CURRENT_DATE - 31 WHERE id = $1`, [p.id]);
    assert.equal((await fx.getInvoice(admin, A.id)).bounced, null);
    const list = (await admin.get('/invoices', { search: A.invoiceNumber })).data.invoices;
    assert.equal(list[0].bounced, null);
  });

  test('settings: duplicates dropped; cash can be made to wait; reset', async () => {
    const r = expectStatus(await admin.put('/settings/payments', { clearanceMethods: ['check', 'check', 'bank_transfer', 'cash'] }), 200, 'save');
    assert.deepEqual(r.data.clearanceMethods, ['check', 'bank_transfer', 'cash']);
    try {
      const c = await fx.customer(admin);
      const inv = await fx.invoice(admin, { customer: c, product: prod, amount: 50, payment: { cash: 50 } });
      assert.equal(inv.pendingAmount, 50);
      assert.equal(inv.status, 'unpaid');
    } finally {
      expectStatus(await admin.put('/settings/payments', { clearanceMethods: ['check', 'bank_transfer', 'ach'] }), 200, 'reset');
    }
  });

  test('PDF renders with pending, cleared and bounced payments and a very long cheque reference', async () => {
    const c = await fx.customer(admin, { name: 'QA PDF Customer With A Rather Long Name Incorporated' });
    const A = await fx.invoice(admin, { customer: c, product: prod, amount: 900 });
    const long = 'REF-'.repeat(24);
    for (const [method, ref] of [['check', long], ['bank_transfer', 'WIRE-123'], ['check', 'BNC'], ['cash', '']]) {
      expectStatus(await admin.patch(`/invoices/${A.id}/status`, { status: 'paid', amount: 100, paymentMethod: method, reference: ref, bankName: 'B'.repeat(100) }), 200, 'pay');
    }
    const bnc = (await pendingOf(A.id)).find((p) => p.reference === 'BNC');
    await bounce(bnc.id);
    const res = await fetch(`${srv.url}/api/invoices/${A.id}/pdf`, { headers: { Cookie: admin.cookie, 'X-Requested-With': 'XMLHttpRequest' } });
    assert.equal(res.status, 200);
    assert.match(res.headers.get('content-type'), /pdf/);
    const buf = Buffer.from(await res.arrayBuffer());
    assert.ok(buf.length > 1000);
    assert.equal(buf.subarray(0, 4).toString(), '%PDF');
  });

  test('customer delete guard: owed adjustment blocks delete; paying it lets the delete through', async () => {
    const c = await fx.customer(admin);
    const r = expectStatus(await admin.post(`/customers/${c.id}/payments`, { amount: 100, paymentMethod: 'check' }), 200, 'pay');
    assert.equal(r.data.pending, true);
    let d = await admin.del(`/customers/${c.id}`);
    assert.equal(d.status, 409);
    assert.match(d.message, /pending/);
    await clear(r.data.payment.id);
    // credit 100 now blocks too
    assert.equal((await admin.del(`/customers/${c.id}`)).status, 409);
    // credit spent on an invoice, then the cheque bounces with a charge: that invoice is owed again (the credit
    // is traced to it) and the charge is an adjustment
    const inv = await fx.invoice(admin, { customer: c, product: prod, amount: 100 });
    await bounce(r.data.payment.id, { bounceCharge: 10 });
    assert.equal((await fx.getInvoice(admin, inv.id)).status, 'unpaid');
    assert.equal((await fx.balance(admin, c.id)).adjustments, 10);
    d = await admin.del(`/customers/${c.id}`);
    assert.equal(d.status, 409);
    assert.match(d.message, /invoice/);
    assert.match(d.message, /adjustment/);
    // paying it all lets the delete through
    expectStatus(await admin.post(`/customers/${c.id}/payments`, { amount: 110, paymentMethod: 'cash' }), 200, 'pay all');
    expectStatus(await admin.del(`/customers/${c.id}`), 200, 'delete once settled');
  });

  test('BUG: bouncing a cleared cheque after its invoice was archived still counts it as collected in the Sales report', async () => {
    const c = await fx.customer(admin);
    const A = await fx.invoice(admin, { customer: c, product: prod, amount: 400, payment: cheque(400, 'SALES-ARCH') });
    const [p] = await pendingOf(A.id);
    await clear(p.id);
    const sales = async () => expectStatus(await admin.get('/reports/sales', { period: 'today', customerId: c.id }), 200, 'sales').data.summary;
    assert.equal((await sales()).totalPaid, 400);
    await srv.db.query(`UPDATE customer_sales_records SET invoice_deleted = true WHERE invoice_id = $1`, [A.id]);
    await srv.db.query(`DELETE FROM invoices WHERE id = $1`, [A.id]);
    await bounce(p.id);
    assert.equal((await fx.balance(admin, c.id)).balance, 400, 'the customer owes it again (adjustment)');
    assert.equal((await sales()).totalPaid, 0, '"Collected (cleared)" must not include a cheque that bounced');
  });

  test('Payment History split and filters with a reversal row (Mark Unpaid) in the mix', async () => {
    const c = await fx.customer(admin);
    const A = await fx.invoice(admin, { customer: c, product: prod, amount: 100, payment: { cash: 100 } });
    expectStatus(await admin.patch(`/invoices/${A.id}/status`, { status: 'unpaid', paymentDate: today() }), 200, 'mark unpaid');
    const B = await fx.invoice(admin, { customer: c, product: prod, amount: 70, payment: cheque(70, 'PH') });
    const h = expectStatus(await admin.get('/payments', { customerId: c.id }), 200, 'history').data;
    assert.equal(h.byStatus.cleared.amount, 0, 'cash 100 and its reversal -100');
    assert.equal(h.byStatus.pending.amount, 70);
    const onlyPending = expectStatus(await admin.get('/payments', { customerId: c.id, status: 'pending' }), 200, 'filtered').data;
    assert.equal(onlyPending.payments.length, 1);
    assert.equal(onlyPending.byStatus.cleared.count, 2, 'split ignores the status filter');
    const search = expectStatus(await admin.get('/payments', { search: B.invoiceNumber }), 200, 'by invoice').data;
    assert.ok(search.payments.some((p) => p.reference === 'PH'));
  });
});
