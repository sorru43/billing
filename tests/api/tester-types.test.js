// Independent QA: the client's payment types (Cash, Bank Account: Check / Zelle / Wire / ACH, plus Card and
// Other) through every money path, with ACH (new) as the focus. Own database and port:
// billing_autotest_qa_types on 3789.
import { test, before, after, describe } from 'node:test';
import assert from 'node:assert/strict';
import zlib from 'node:zlib';
import { startServer, Api, ADMIN, expectStatus, today } from '../lib/harness.js';
import * as fx from '../lib/fixtures.js';

let srv;
let admin;
let prod;

before(async () => {
  srv = await startServer({ name: 'billing_autotest_qa_types', port: 3789 });
  admin = await new Api(srv.url).login(ADMIN.email, ADMIN.password);
  prod = await fx.product(admin, { price: 10, quantity: 100000 });
});
after(async () => {
  await srv?.stop();
});

const BANK_TYPE_MSG = /Choose the bank account type: Check, Zelle, Wire or ACH/;
const DEFAULT = ['check', 'bank_transfer', 'ach'];
const restoreDefault = async () => expectStatus(await admin.put('/settings/payments', { clearanceMethods: DEFAULT }), 200, 'restore settings');
const pays = async (invoiceId) => (await fx.getInvoice(admin, invoiceId)).payments;
const byMethod = (list, m) => list.find((p) => p.method === m);
const notesOf = async (id) => expectStatus(await admin.get(`/payments/${id}`), 200, 'payment').data.notes;
const vendor = async (name = `QA Vendor ${Date.now()}${Math.random().toString(36).slice(2, 6)}`) =>
  expectStatus(await admin.post('/vendors', { name }), 201, 'vendor').data;
const receiving = async (v, cost = 100, { walkIn = false } = {}) => expectStatus(await admin.post('/receivings', {
  vendorId: walkIn ? null : v.id, vendorName: v.name, receivedDate: today(), priceRule: 'none',
  items: [{ productId: prod.id, quantity: 1, cost }],
}), 201, 'receiving').data;

// --- tiny PDF text reader (inflates the streams, maps glyphs back through each font's ToUnicode CMap) ---
function pdfText(buf) {
  const s = buf.toString('latin1');
  const objs = new Map();
  for (const m of s.matchAll(/(\d+) 0 obj\s*([\s\S]*?)endobj/g)) {
    const body = m[2];
    const si = body.search(/stream\r?\n/);
    let dict = body;
    let data = null;
    if (si >= 0) {
      dict = body.slice(0, si);
      const start = si + body.slice(si).match(/^stream\r?\n/)[0].length;
      let raw = Buffer.from(body.slice(start, body.lastIndexOf('endstream')), 'latin1');
      if (/FlateDecode/.test(dict)) {
        try { raw = zlib.inflateSync(raw); } catch { raw = zlib.inflateSync(raw.subarray(0, raw.length - 1)); }
      }
      data = raw.toString('latin1');
    }
    objs.set(Number(m[1]), { dict, data });
  }
  const hex = (h) => { let o = ''; for (let i = 0; i < h.length; i += 4) o += String.fromCharCode(parseInt(h.slice(i, i + 4), 16)); return o; };
  const cmapOf = (txt) => {
    const map = new Map();
    for (const b of txt.matchAll(/beginbfchar([\s\S]*?)endbfchar/g)) for (const x of b[1].matchAll(/<([0-9a-fA-F]+)>\s*<([0-9a-fA-F]+)>/g)) map.set(parseInt(x[1], 16), hex(x[2]));
    for (const b of txt.matchAll(/beginbfrange([\s\S]*?)endbfrange/g)) {
      for (const x of b[1].matchAll(/<([0-9a-fA-F]+)>\s*<([0-9a-fA-F]+)>\s*(\[[^\]]*\]|<[0-9a-fA-F]+>)/g)) {
        const lo = parseInt(x[1], 16);
        const hi = parseInt(x[2], 16);
        if (x[3].startsWith('[')) {
          const arr = [...x[3].matchAll(/<([0-9a-fA-F]+)>/g)].map((y) => hex(y[1]));
          for (let c = lo; c <= hi; c++) map.set(c, arr[c - lo]);
        } else {
          const base = parseInt(x[3].slice(1, -1), 16);
          for (let c = lo; c <= hi; c++) map.set(c, String.fromCharCode(base + c - lo));
        }
      }
    }
    return map;
  };
  const fontCmap = new Map();
  for (const [n, o] of objs) {
    const tu = o.dict.match(/\/ToUnicode (\d+) 0 R/);
    if (/\/Type \/Font/.test(o.dict) && tu && objs.get(Number(tu[1]))?.data) fontCmap.set(n, cmapOf(objs.get(Number(tu[1])).data));
  }
  let text = '';
  for (const [, o] of objs) {
    if (!/\/Type \/Page\b/.test(o.dict)) continue;
    const res = objs.get(Number(o.dict.match(/\/Resources (\d+) 0 R/)[1])).dict;
    const fonts = Object.fromEntries([...(res.match(/\/Font <<([\s\S]*?)>>/)?.[1] || '').matchAll(/\/(\w+) (\d+) 0 R/g)].map((x) => [x[1], Number(x[2])]));
    const content = objs.get(Number(o.dict.match(/\/Contents (\d+) 0 R/)[1])).data;
    let cmap = null;
    for (const t of content.matchAll(/\/(\w+) [\d.]+ Tf|\[((?:<[0-9a-fA-F]*>|\s|-?[\d.]+)*)\] TJ|<([0-9a-fA-F]*)> Tj|\bET\b/g)) {
      if (t[1]) cmap = fontCmap.get(fonts[t[1]]);
      else if (t[0] === 'ET') text += '\n';
      else {
        const parts = t[2] != null ? [...t[2].matchAll(/<([0-9a-fA-F]*)>|(-?[\d.]+)/g)] : [[null, t[3]]];
        for (const p of parts) {
          if (p[1] == null) { if (p[2] && Number(p[2]) < -200) text += ' '; continue; }
          for (let i = 0; i < p[1].length; i += 4) text += cmap?.get(parseInt(p[1].slice(i, i + 4), 16)) ?? '?';
        }
      }
    }
  }
  return text;
}
const invoicePdfText = async (id) => {
  const res = await fetch(`${srv.url}/api/invoices/${id}/pdf`, { headers: { Cookie: admin.cookie, 'X-Requested-With': 'XMLHttpRequest' } });
  assert.equal(res.status, 200);
  return pdfText(Buffer.from(await res.arrayBuffer()));
};

// ------------------------------------------------------------------------------------------------

describe('Settings → Payments', () => {
  test('fresh database: Check, Wire and ACH wait; anyone signed in may read it', async () => {
    assert.deepEqual((await admin.get('/settings/payments')).data.clearanceMethods, DEFAULT);
    const cashier = await fx.staff(admin, srv.url, { invoices: { view: true, create: true } });
    assert.deepEqual(expectStatus(await cashier.get('/settings/payments'), 200, 'cashier read').data.clearanceMethods, DEFAULT);
    expectStatus(await cashier.put('/settings/payments', { clearanceMethods: [] }), 403, 'cashier may not change it');
    assert.deepEqual((await admin.get('/settings/payments')).data.clearanceMethods, DEFAULT);
  });

  test('saved order is kept, duplicates collapse, bad values are refused', async () => {
    try {
      const r = expectStatus(await admin.put('/settings/payments', { clearanceMethods: ['ach', 'check', 'ach', 'check'] }), 200, 'dupes');
      assert.deepEqual(r.data.clearanceMethods, ['ach', 'check']);
      assert.deepEqual((await admin.get('/settings/payments')).data.clearanceMethods, ['ach', 'check']);
      for (const bad of [['bank_account'], ['wire'], ['ACH'], ['cheque'], ['bank'], 'ach', [1], null]) {
        const x = await admin.put('/settings/payments', { clearanceMethods: bad });
        assert.equal(x.status, 422, `refuses ${JSON.stringify(bad)}`);
      }
      assert.equal((await admin.put('/settings/payments', {})).status, 422, 'missing list');
      assert.deepEqual((await admin.get('/settings/payments')).data.clearanceMethods, ['ach', 'check'], 'unchanged by the bad saves');
      // too long a list (all seven + dupes) is refused by max(); seven distinct are fine
      const all = ['cash', 'check', 'zelle', 'bank_transfer', 'ach', 'card', 'other'];
      expectStatus(await admin.put('/settings/payments', { clearanceMethods: all }), 200, 'all seven');
    } finally {
      await restoreDefault();
    }
  });

  test('an older saved setting without "ach" is respected: ACH counts as paid at once', async () => {
    await srv.db.query(`INSERT INTO settings (key, value) VALUES ('payments', $1) ON CONFLICT (key) DO UPDATE SET value = EXCLUDED.value`,
      [JSON.stringify({ clearanceMethods: ['check', 'bank_transfer'] })]);
    try {
      assert.deepEqual((await admin.get('/settings/payments')).data.clearanceMethods, ['check', 'bank_transfer']);
      const c = await fx.customer(admin);
      const inv = await fx.invoice(admin, { customer: c, product: prod, amount: 120, payment: { ach: 70, wire: 50 } });
      assert.equal(inv.paidAmount, 70, 'ACH counted now');
      assert.equal(inv.pendingAmount, 50, 'wire still waits');
      assert.equal(byMethod(await pays(inv.id), 'ach').status, 'cleared');
      // Mark as Paid and Receive Payment follow the same stored setting
      const inv2 = await fx.invoice(admin, { customer: c, product: prod, amount: 40 });
      const r = expectStatus(await admin.patch(`/invoices/${inv2.id}/status`, { status: 'paid', amount: 40, paymentMethod: 'ach' }), 200, 'mark paid');
      assert.equal(r.data.pending, false);
      assert.equal((await fx.getInvoice(admin, inv2.id)).status, 'paid');
      const r2 = expectStatus(await admin.post(`/customers/${c.id}/payments`, { amount: 5, paymentMethod: 'ach' }), 200, 'receive');
      assert.equal(r2.data.payment.status, 'cleared');
      // junk in a stored setting is ignored, not trusted
      await srv.db.query(`UPDATE settings SET value = $1 WHERE key = 'payments'`, [JSON.stringify({ clearanceMethods: ['ach', 'bank_account', 'foo'] })]);
      assert.deepEqual((await admin.get('/settings/payments')).data.clearanceMethods, ['ach']);
    } finally {
      await restoreDefault();
    }
  });

  test('empty list: every method, ACH included, counts at once; ticking ACH again makes it wait', async () => {
    expectStatus(await admin.put('/settings/payments', { clearanceMethods: [] }), 200, 'none wait');
    try {
      const c = await fx.customer(admin);
      const inv = await fx.invoice(admin, { customer: c, product: prod, amount: 90, payment: { ach: 30, check: 30, wire: 30 } });
      assert.equal(inv.status, 'paid');
      assert.ok((await pays(inv.id)).every((p) => p.status === 'cleared'));
      expectStatus(await admin.put('/settings/payments', { clearanceMethods: ['ach'] }), 200, 'ACH only');
      const inv2 = await fx.invoice(admin, { customer: c, product: prod, amount: 90, payment: { ach: 30, check: 30, wire: 30 } });
      assert.equal(inv2.paidAmount, 60);
      assert.equal(inv2.pendingAmount, 30);
      assert.equal(byMethod(await pays(inv2.id), 'ach').status, 'pending');
    } finally {
      await restoreDefault();
    }
  });
});

describe('New Invoice payment step', () => {
  test('saved customer, every box at once: Check / Wire / ACH pending, the rest counted; notes per type', async () => {
    const c = await fx.customer(admin);
    const r = await admin.post('/invoices', {
      invoiceDate: today(), customerName: c.name, customerId: c.id, priceLevel: 'selling',
      items: [{ productId: prod.id, quantity: 1, rate: 1000 }],
      payment: {
        cash: 100, check: 150, checkNumber: '2001', checkBank: 'TD', zelle: 100, zelleReference: 'ZL-1',
        wire: 200, wireReference: 'WR-1', ach: 250, achReference: 'ACH-1', card: 200, cardReference: '4242',
      },
    });
    expectStatus(r, 201, 'create');
    assert.equal(r.data.paidAmount, 400, 'cash + zelle + card');
    assert.equal(r.data.pendingAmount, 600, 'check + wire + ach');
    assert.equal(r.data.status, 'partial');
    assert.match(r.message, /600\.00/);
    const list = await pays(r.data.id);
    assert.deepEqual(list.map((p) => p.method).sort(), ['ach', 'bank_transfer', 'card', 'cash', 'check', 'zelle']);
    const want = { cash: ['cleared', /: Cash$/], check: ['pending', /Check #2001/], zelle: ['cleared', /Zelle Ref: ZL-1/], bank_transfer: ['pending', /Wire Ref: WR-1/], ach: ['pending', /ACH Ref: ACH-1/], card: ['cleared', /Card Ref: 4242/] };
    for (const [m, [st, note]] of Object.entries(want)) {
      const p = byMethod(list, m);
      assert.equal(p.status, st, m);
      assert.match(await notesOf(p.id), note, m);
    }
    assert.equal(byMethod(list, 'ach').reference, 'ACH-1');
    const bal = await fx.balance(admin, c.id);
    assert.equal(bal.balance, 600);
    assert.equal(bal.pending, 600);
    // clear them all at once (bulk), the invoice is paid
    const ids = list.filter((p) => p.status === 'pending').map((p) => p.id);
    const bulk = expectStatus(await admin.post('/payments/clear-bulk', { ids }), 200, 'bulk clear');
    assert.equal(bulk.data.cleared.length, 3);
    assert.equal(bulk.data.failed.length, 0);
    assert.equal((await fx.getInvoice(admin, r.data.id)).status, 'paid');
    assert.equal((await fx.balance(admin, c.id)).balance, 0);
  });

  test('walk-in: money is capped at the total in box order (cash, check, zelle, wire, ACH, card)', async () => {
    const a = await fx.invoice(admin, { walkInName: 'QA Walk A', product: prod, amount: 100, payment: { cash: 60, ach: 60 } });
    assert.equal(a.paidAmount, 60);
    assert.equal(a.pendingAmount, 40, 'ACH capped at what is left');
    assert.equal(byMethod(await pays(a.id), 'ach').amount, 40);
    const b = await fx.invoice(admin, { walkInName: 'QA Walk B', product: prod, amount: 100, payment: { wire: 70, ach: 70 } });
    assert.equal(b.pendingAmount, 100);
    const bp = await pays(b.id);
    assert.equal(byMethod(bp, 'bank_transfer').amount, 70);
    assert.equal(byMethod(bp, 'ach').amount, 30);
    const c = await fx.invoice(admin, { walkInName: 'QA Walk C', product: prod, amount: 100, payment: { ach: 150 } });
    assert.equal(c.pendingAmount, 100);
    assert.equal(c.status, 'unpaid');
    // clearing the ACH pays the walk-in invoice
    expectStatus(await admin.post(`/payments/${byMethod(await pays(c.id), 'ach').id}/clear`, {}), 200, 'clear');
    assert.equal((await fx.getInvoice(admin, c.id)).status, 'paid');
  });

  test('picked customer: extra ACH waits, then pays older bills and the rest becomes credit; bounce takes it all back', async () => {
    const c = await fx.customer(admin);
    const old = await fx.invoice(admin, { customer: c, product: prod, amount: 50 });
    const inv = await fx.invoice(admin, { customer: c, product: prod, amount: 100, payment: { ach: 200, achReference: 'OVER-1' } });
    assert.equal(inv.pendingAmount, 200);
    assert.equal((await fx.balance(admin, c.id)).balance, 150, 'nothing counted yet');
    const ach = byMethod(await pays(inv.id), 'ach');
    const cl = expectStatus(await admin.post(`/payments/${ach.id}/clear`, {}), 200, 'clear');
    assert.equal(cl.data.creditAdded, 50);
    assert.equal((await fx.getInvoice(admin, inv.id)).status, 'paid');
    assert.equal((await fx.getInvoice(admin, old.id)).status, 'paid');
    const after = await fx.balance(admin, c.id);
    assert.equal(after.balance, 0);
    assert.equal(after.creditBalance, 50);
    expectStatus(await admin.post(`/payments/${ach.id}/bounce`, { reason: 'R01' }), 200, 'bounce');
    const back = await fx.balance(admin, c.id);
    assert.equal(back.balance, 150);
    assert.equal(back.creditBalance, 0);
    assert.equal((await fx.getInvoice(admin, inv.id)).bounced?.method, 'ach');
  });

  test('auto-matched customer (name typed, not picked): extra ACH is capped, not kept', async () => {
    const c = await fx.customer(admin, { name: `QA Auto ${Date.now()}` });
    const r = expectStatus(await admin.post('/invoices', {
      invoiceDate: today(), customerName: c.name, priceLevel: 'selling', items: [{ productId: prod.id, quantity: 1, rate: 100 }],
      payment: { ach: 180, achReference: 'AUTO' },
    }), 201, 'create');
    assert.equal(r.data.customerId, c.id, 'matched by name');
    assert.equal(r.data.pendingAmount, 100);
    assert.equal(byMethod(await pays(r.data.id), 'ach').amount, 100);
  });

  test('bad ACH input is refused; the placeholder "bank_account" is never saved', async () => {
    const base = { invoiceDate: today(), customerName: 'QA Walk Bad', priceLevel: 'selling', items: [{ productId: prod.id, quantity: 1, rate: 10 }] };
    assert.equal((await admin.post('/invoices', { ...base, payment: { ach: -5 } })).status, 422);
    assert.equal((await admin.post('/invoices', { ...base, payment: { ach: 'abc' } })).status, 422);
    assert.equal((await admin.post('/invoices', { ...base, payment: { ach: 5, achReference: 'x'.repeat(101) } })).status, 422);
    const r = expectStatus(await admin.post('/invoices', { ...base, payment: { bank_account: 10 } }), 201, 'unknown key');
    assert.equal((await pays(r.data.id)).length, 0);
    const { rows } = await srv.db.query(`SELECT count(*)::int n FROM customer_payments WHERE payment_method = 'bank_account'`);
    assert.equal(rows[0].n, 0);
  });
});

describe('Mark as Paid and Receive Payment', () => {
  test('Mark as Paid: legacy names are accepted and saved under today\'s ids', async () => {
    const c = await fx.customer(admin);
    for (const [sent, saved] of [['wire', 'bank_transfer'], ['bank', 'bank_transfer'], ['cheque', 'check'], ['ach', 'ach']]) {
      const inv = await fx.invoice(admin, { customer: c, product: prod, amount: 10 });
      const r = expectStatus(await admin.patch(`/invoices/${inv.id}/status`, { status: 'paid', amount: 10, paymentMethod: sent }), 200, sent);
      assert.equal(r.data.pending, true, `${sent} waits`);
      assert.equal((await pays(inv.id))[0].method, saved, sent);
    }
    for (const bad of ['bank_account', 'ACH', 'Bank Account', 'debit']) {
      const inv = await fx.invoice(admin, { customer: c, product: prod, amount: 10 });
      const r = await admin.patch(`/invoices/${inv.id}/status`, { status: 'paid', amount: 10, paymentMethod: bad });
      assert.equal(r.status, 422, bad);
      assert.equal((await pays(inv.id)).length, 0, `${bad}: nothing saved`);
    }
  });

  test('fixed: Receive Payment takes the legacy names Mark as Paid takes (wire / bank → Wire, cheque → Check)', async () => {
    const c = await fx.customer(admin);
    for (const [sent, saved] of [['cheque', 'check'], ['bank', 'bank_transfer'], ['wire', 'bank_transfer']]) {
      const r = await admin.post(`/customers/${c.id}/payments`, { amount: 1, paymentMethod: sent });
      assert.equal(r.status, 200, `${sent}: ${r.message}`);
      assert.equal(r.data.payment.payment_method, saved);
      assert.equal(r.data.pending, true, `${sent} waits like a cheque / wire`);
    }
    // the Wires saved through "wire" / "bank" filter as Wire; nothing is stored under the old names
    assert.equal((await admin.get('/payments', { customerId: c.id, method: 'bank_transfer' })).data.payments.length, 2);
    const { rows } = await srv.db.query(`SELECT count(*)::int n FROM customer_payments WHERE customer_id = $1 AND payment_method IN ('wire', 'bank', 'cheque')`, [c.id]);
    assert.equal(rows[0].n, 0);
    // still refused: the placeholder and other spellings; nothing saved
    for (const bad of ['bank_account', 'WIRE', 'Wire', 'debit']) {
      assert.equal((await admin.post(`/customers/${c.id}/payments`, { amount: 1, paymentMethod: bad })).status, 422, bad);
    }
    assert.equal((await fx.balance(admin, c.id)).pending, 3);
  });

  test('walk-in Mark as Paid by ACH: pending, capped by what is already pending', async () => {
    const inv = await fx.invoice(admin, { walkInName: 'QA Walk MP', product: prod, amount: 100 });
    const r1 = expectStatus(await admin.patch(`/invoices/${inv.id}/status`, { status: 'paid', amount: 70, paymentMethod: 'ach', reference: 'W-1' }), 200, 'first');
    assert.equal(r1.data.pending, true);
    assert.equal(r1.data.recorded, 70);
    const r2 = expectStatus(await admin.patch(`/invoices/${inv.id}/status`, { status: 'paid', amount: 70, paymentMethod: 'ach', reference: 'W-2' }), 200, 'second');
    assert.equal(r2.data.recorded, 30);
    assert.equal(r2.data.capped, 40);
    const r3 = await admin.patch(`/invoices/${inv.id}/status`, { status: 'paid', amount: 10, paymentMethod: 'cash' });
    assert.equal(r3.status, 422);
    assert.match(r3.message, /100\.00 is already pending/);
    const full = await fx.getInvoice(admin, inv.id);
    assert.equal(full.pendingAmount, 100);
    assert.equal(full.pendingCount, 2);
  });

  test('Receive Payment by ACH without an invoice: waits, then pays the oldest bill first', async () => {
    const c = await fx.customer(admin);
    const a = await fx.invoice(admin, { customer: c, product: prod, amount: 30 });
    const b = await fx.invoice(admin, { customer: c, product: prod, amount: 30 });
    const r = expectStatus(await admin.post(`/customers/${c.id}/payments`, { amount: 40, paymentMethod: 'ach', reference: 'NOINV' }), 200, 'receive');
    assert.equal(r.data.pending, true);
    assert.equal(r.data.payment.invoice_id, null);
    assert.match(r.message, /pending/);
    assert.equal((await fx.balance(admin, c.id)).pending, 40);
    const cl = expectStatus(await admin.post(`/payments/${r.data.payment.id}/clear`, {}), 200, 'clear');
    assert.deepEqual(cl.data.applied.map((x) => [x.number, x.applied]), [[a.invoiceNumber, 30], [b.invoiceNumber, 10]]);
    assert.equal((await fx.getInvoice(admin, a.id)).status, 'paid');
    assert.equal((await fx.getInvoice(admin, b.id)).status, 'partial');
  });

  test('Receive Payment by ACH on one invoice: that invoice first; bank fields ignored for ACH', async () => {
    const c = await fx.customer(admin);
    const a = await fx.invoice(admin, { customer: c, product: prod, amount: 30 });
    const b = await fx.invoice(admin, { customer: c, product: prod, amount: 30 });
    const r = expectStatus(await admin.post(`/customers/${c.id}/payments`, { amount: 30, paymentMethod: 'ach', invoiceId: b.id }), 200, 'receive');
    assert.equal(r.data.payment.invoice_id, b.id);
    assert.equal((await fx.getInvoice(admin, b.id)).pendingAmount, 30);
    expectStatus(await admin.post(`/payments/${r.data.payment.id}/clear`, {}), 200, 'clear');
    assert.equal((await fx.getInvoice(admin, b.id)).status, 'paid');
    assert.equal((await fx.getInvoice(admin, a.id)).status, 'unpaid');
  });
});

describe('clear / bounce / cancel / unpaid / delete / return with ACH', () => {
  test('cancel a pending ACH: nothing changes; bounce a pending ACH with a charge: owed as an adjustment', async () => {
    const c = await fx.customer(admin);
    const inv = await fx.invoice(admin, { customer: c, product: prod, amount: 100, payment: { ach: 100, achReference: 'CX' } });
    const p = byMethod(await pays(inv.id), 'ach');
    expectStatus(await admin.post(`/payments/${p.id}/cancel`, { reason: 'typo' }), 200, 'cancel');
    assert.equal((await fx.getInvoice(admin, inv.id)).status, 'unpaid');
    assert.equal((await fx.balance(admin, c.id)).balance, 100);
    assert.equal((await fx.balance(admin, c.id)).pending, 0);
    const r = expectStatus(await admin.patch(`/invoices/${inv.id}/status`, { status: 'paid', amount: 100, paymentMethod: 'ach', reference: 'CX-2' }), 200, 'again');
    assert.equal(r.data.pending, true);
    const p2 = (await pays(inv.id)).find((x) => x.status === 'pending');
    const b = expectStatus(await admin.post(`/payments/${p2.id}/bounce`, { reason: 'R02 closed', bounceCharge: 25 }), 200, 'bounce');
    assert.equal(b.data.charge?.amount ?? b.data.chargeAmount ?? 25, 25);
    const bal = await fx.balance(admin, c.id);
    assert.equal(bal.balance, 125);
    const inv2 = await fx.getInvoice(admin, inv.id);
    assert.equal(inv2.bounced.method, 'ach');
    assert.equal(inv2.bounced.reference, 'CX-2');
  });

  test('Mark Unpaid after a cleared ACH, then bounce it: owed once, not twice', async () => {
    const c = await fx.customer(admin);
    const inv = await fx.invoice(admin, { customer: c, product: prod, amount: 100, payment: { ach: 100 } });
    const p = byMethod(await pays(inv.id), 'ach');
    expectStatus(await admin.post(`/payments/${p.id}/clear`, {}), 200, 'clear');
    expectStatus(await admin.patch(`/invoices/${inv.id}/status`, { status: 'unpaid', paymentDate: today() }), 200, 'mark unpaid');
    assert.equal((await fx.balance(admin, c.id)).balance, 100);
    expectStatus(await admin.post(`/payments/${p.id}/bounce`, { reason: 'late return' }), 200, 'bounce');
    assert.equal((await fx.balance(admin, c.id)).balance, 100, 'not double-charged');
  });

  test('Mark Unpaid with only a pending ACH: nothing to take back; cash part reversed, ACH keeps waiting', async () => {
    const c = await fx.customer(admin);
    const inv = await fx.invoice(admin, { customer: c, product: prod, amount: 100, payment: { ach: 100 } });
    const r = await admin.patch(`/invoices/${inv.id}/status`, { status: 'unpaid' });
    assert.equal(r.status, 422);
    const inv2 = await fx.invoice(admin, { customer: c, product: prod, amount: 100, payment: { cash: 40, ach: 60 } });
    expectStatus(await admin.patch(`/invoices/${inv2.id}/status`, { status: 'unpaid' }), 200, 'unpaid');
    const after = await fx.getInvoice(admin, inv2.id);
    assert.equal(after.paidAmount, 0);
    assert.equal(after.pendingAmount, 60);
    expectStatus(await admin.post(`/payments/${byMethod(after.payments, 'ach').id}/clear`, {}), 200, 'clear');
    const done = await fx.getInvoice(admin, inv2.id);
    assert.equal(done.paidAmount, 60);
    assert.equal(done.status, 'partial');
  });

  test('fixed: delete invoice / customer blocked while an ACH is pending; message says "pending clearance", not "cheque / wire"', async () => {
    const c = await fx.customer(admin);
    const inv = await fx.invoice(admin, { customer: c, product: prod, amount: 50, payment: { ach: 50 } });
    const d = await admin.del(`/invoices/${inv.id}`);
    assert.equal(d.status, 409);
    const dc = await admin.del(`/customers/${c.id}`);
    assert.equal(dc.status, 409);
    assert.match(dc.message, /pending clearance/);
    assert.doesNotMatch(d.message, /cheque|wire/i, `delete message: "${d.message}"`);
    assert.equal(d.message, `50.00 is still pending clearance on ${inv.invoiceNumber}. Mark the payment cleared, bounced or cancelled first.`);
    // once it is cancelled the invoice deletes
    expectStatus(await admin.post(`/payments/${byMethod(await pays(inv.id), 'ach').id}/cancel`, {}), 200, 'cancel');
    expectStatus(await admin.del(`/invoices/${inv.id}`), 200, 'delete after cancel');
  });

  test('walk-in return while its ACH is pending is refused; allowed after it clears', async () => {
    const W = await fx.invoice(admin, { walkInName: 'QA Walk Ret', product: prod, amount: 100, quantity: 1, payment: { ach: 100, achReference: 'RET' } });
    const ret = { invoiceId: W.id, settlement: 'refund', items: [{ productId: prod.id, quantity: 1 }] };
    const r = await admin.post('/returns', ret);
    assert.equal(r.status, 422);
    assert.match(r.message, /pending clearance/);
    const p = byMethod(await pays(W.id), 'ach');
    expectStatus(await admin.post(`/payments/${p.id}/clear`, {}), 200, 'clear');
    expectStatus(await admin.post('/returns', ret), 201, 'return after clearing');
  });

  test('fixed: walk-in return refusal says "pending clearance", not "cheque / wire"', async () => {
    const W = await fx.invoice(admin, { walkInName: 'QA Walk Ret2', product: prod, amount: 100, quantity: 1, payment: { ach: 100 } });
    const r = await admin.post('/returns', { invoiceId: W.id, settlement: 'refund', items: [{ productId: prod.id, quantity: 1 }] });
    assert.equal(r.status, 422);
    assert.doesNotMatch(r.message, /cheque|wire/i, `return message: "${r.message}"`);
    assert.equal(r.message, '100.00 is still pending clearance on this walk-in invoice. Mark the payment cleared (or bounced) first, then make the return.');
  });

  test('fixed: New Invoice reply says "pending clearance"; nothing extra when nothing waits', async () => {
    const c = await fx.customer(admin);
    const r = expectStatus(await admin.post('/invoices', {
      invoiceDate: today(), customerName: c.name, customerId: c.id, priceLevel: 'selling', items: [{ productId: prod.id, quantity: 1, rate: 20 }],
      payment: { ach: 20 },
    }), 201, 'create');
    assert.doesNotMatch(r.message, /cheque|wire/i, `create message: "${r.message}"`);
    assert.equal(r.message, 'Invoice created. 20.00 is pending clearance: the invoice counts it as paid once it clears');
    const plain = expectStatus(await admin.post('/invoices', {
      invoiceDate: today(), customerName: c.name, customerId: c.id, priceLevel: 'selling', items: [{ productId: prod.id, quantity: 1, rate: 20 }],
      payment: { zelle: 20 },
    }), 201, 'zelle only');
    assert.equal(plain.message, 'Invoice created');
  });
});

describe('lists, filters, reports, PDF', () => {
  test('history and pending lists filter by ACH; totals and status split include it', async () => {
    const c = await fx.customer(admin, { name: `QA Filter ${Date.now()}` });
    await fx.invoice(admin, { customer: c, product: prod, amount: 60, payment: { ach: 60, achReference: 'FA-1' } });
    await fx.invoice(admin, { customer: c, product: prod, amount: 70, payment: { wire: 70, wireReference: 'FW-1' } });
    await fx.invoice(admin, { customer: c, product: prod, amount: 80, payment: { check: 80, checkNumber: 'FC-1' } });
    await fx.invoice(admin, { customer: c, product: prod, amount: 15, payment: { cash: 15 } });
    const h = (await admin.get('/payments', { customerId: c.id })).data;
    assert.equal(h.byStatus.pending.amount, 210);
    assert.equal(h.byStatus.cleared.amount, 15);
    assert.equal(h.totalAmount, 225);
    const hAch = (await admin.get('/payments', { customerId: c.id, method: 'ach' })).data;
    assert.deepEqual(hAch.payments.map((p) => p.reference), ['FA-1']);
    assert.equal(hAch.totalAmount, 60);
    const pAch = (await admin.get('/payments/pending', { customerId: c.id, method: 'ach' })).data;
    assert.deepEqual(pAch.payments.map((p) => p.reference), ['FA-1']);
    assert.equal(pAch.totalAmount, 60);
    const pAll = (await admin.get('/payments/pending', { customerId: c.id })).data;
    assert.equal(pAll.totalAmount, 210);
    // the placeholder is not a filter: it lists everything rather than nothing / an error
    const hb = await admin.get('/payments', { customerId: c.id, method: 'bank_account' });
    assert.equal(hb.status, 200);
    assert.equal(hb.data.payments.length, 4);
  });

  test('older rows saved as "bank" / "cheque" filter under Wire / Check', async () => {
    const c = await fx.customer(admin);
    const mk = async (method, ref) => srv.db.query(
      `INSERT INTO customer_payments (payment_number, customer_id, customer_name, amount, payment_date, payment_method, reference, notes, status, cleared_at)
       VALUES ($1, $2, $3, 5, CURRENT_DATE, $4, $5, 'old', 'cleared', CURRENT_DATE)`,
      [`PAY_OLD_${ref}`, c.id, c.name, method, ref]);
    await mk('bank', 'OLD-BANK');
    await mk('bank_transfer', 'OLD-BT');
    await mk('cheque', 'OLD-CHQ');
    const wires = (await admin.get('/payments', { customerId: c.id, method: 'bank_transfer' })).data.payments.map((p) => p.reference).sort();
    assert.deepEqual(wires, ['OLD-BANK', 'OLD-BT']);
    const checks = (await admin.get('/payments', { customerId: c.id, method: 'check' })).data.payments.map((p) => p.reference);
    assert.deepEqual(checks, ['OLD-CHQ']);
    assert.equal((await admin.get('/payments', { customerId: c.id, method: 'ach' })).data.payments.length, 0);
  });

  test('invoice list "pending" tab and badge fields for an ACH', async () => {
    const c = await fx.customer(admin);
    const inv = await fx.invoice(admin, { customer: c, product: prod, amount: 33, payment: { ach: 33, achReference: 'TAB-1' } });
    const tab = (await admin.get('/invoices', { status: 'pending', search: inv.invoiceNumber })).data.invoices;
    assert.equal(tab.length, 1);
    assert.equal(tab[0].pendingMethod, 'ach');
    assert.equal(tab[0].pendingAmount, 33);
    assert.equal(tab[0].pendingReference, 'TAB-1');
    const one = await fx.getInvoice(admin, inv.id);
    assert.equal(one.pendingMethod, 'ach');
    assert.equal(one.pendingCount, 1);
    // once cleared it leaves the tab
    expectStatus(await admin.post(`/payments/${byMethod(one.payments, 'ach').id}/clear`, {}), 200, 'clear');
    assert.equal((await admin.get('/invoices', { status: 'pending', search: inv.invoiceNumber })).data.invoices.length, 0);
  });

  test('Unpaid report shows the pending ACH apart from what is owed; dashboard counts it', async () => {
    const c = await fx.customer(admin, { name: `QA Unpaid ${Date.now()}` });
    const inv = await fx.invoice(admin, { customer: c, product: prod, amount: 200, payment: { cash: 50, ach: 120 } });
    const rep = (await admin.get('/reports/view', { type: 'unpaid' })).data;
    const row = rep.rows.find((x) => x.number === inv.invoiceNumber);
    assert.ok(row, 'listed');
    assert.equal(row.pending, '$120.00');
    assert.equal(row.owed, '$150.00');
    assert.equal(row.paid, '$50.00');
    const dash = (await admin.get('/dashboard')).data.pendingPayments;
    const { rows } = await srv.db.query(`SELECT count(*)::int n, coalesce(sum(amount),0)::float a FROM customer_payments WHERE status='pending'`);
    assert.equal(dash.count, rows[0].n);
    assert.equal(Number(dash.amount), rows[0].a);
  });

  test('invoice PDF lists the pending ACH (and a Wire) by name and keeps Balance Due', async () => {
    const c = await fx.customer(admin);
    const inv = await fx.invoice(admin, { customer: c, product: prod, amount: 500, payment: { cash: 100, ach: 250, achReference: 'PDF-ACH', wire: 50 } });
    const text = await invoicePdfText(inv.id);
    assert.match(text, /Received, pending clearance:\s*ACH #PDF-ACH/);
    assert.match(text, /Received, pending clearance:\s*Wire\n/);
    assert.match(text, /Balance Due\n\$400\.00/);
    assert.match(text, /Status: PARTIAL/);
  });

  test('customer statement lists the ACH with its status', async () => {
    const c = await fx.customer(admin);
    await fx.invoice(admin, { customer: c, product: prod, amount: 25, payment: { ach: 25, achReference: 'ST-1' } });
    const st = expectStatus(await admin.get(`/customers/${c.id}/statement`), 200, 'statement').data;
    const p = st.payments.find((x) => x.reference === 'ST-1');
    assert.equal(p.paymentMethod, 'ach');
    assert.equal(p.status, 'pending');
  });
});

describe('vendor side', () => {
  test('Pay Vendor saves each type as sent; "bank_account" is refused and saves nothing', async () => {
    const v = await vendor();
    await receiving(v, 1000);
    for (const m of ['cash', 'check', 'zelle', 'wire', 'ach', 'card', 'other']) {
      expectStatus(await admin.post(`/vendors/${v.id}/payments`, { amount: 10, paymentMethod: m, reference: `V-${m}` }), 200, m);
    }
    const bad = await admin.post(`/vendors/${v.id}/payments`, { amount: 10, paymentMethod: 'bank_account' });
    assert.equal(bad.status, 422);
    assert.match(bad.message, BANK_TYPE_MSG);
    const st = expectStatus(await admin.get(`/vendors/${v.id}/statement`), 200, 'statement').data;
    assert.deepEqual(st.payments.map((p) => p.payment_method).sort(), ['ach', 'card', 'cash', 'check', 'other', 'wire', 'zelle']);
    assert.equal(st.payments.find((p) => p.payment_method === 'ach').reference, 'V-ach');
    assert.equal(st.vendor?.totals?.paid ?? 70, 70);
  });

  test('Pay Receiving (saved vendor and walk-in vendor): "bank_account" refused; ACH works', async () => {
    const v = await vendor();
    const rc = await receiving(v, 100);
    const bad = await admin.patch(`/receivings/${rc.id}/status`, { status: 'paid', amount: 100, paymentMethod: 'bank_account' });
    assert.equal(bad.status, 422);
    assert.match(bad.message, BANK_TYPE_MSG);
    const { rows } = await srv.db.query(`SELECT count(*)::int n FROM vendor_payments WHERE payment_method = 'bank_account'`);
    assert.equal(rows[0].n, 0);
    expectStatus(await admin.patch(`/receivings/${rc.id}/status`, { status: 'paid', amount: 100, paymentMethod: 'ach', reference: 'RC-ACH' }), 200, 'ach');
    const one = (await srv.db.query(`SELECT payment_method, reference FROM vendor_payments WHERE receiving_id = $1`, [rc.id])).rows;
    assert.deepEqual(one, [{ payment_method: 'ach', reference: 'RC-ACH' }]);
    // a receiving with no saved vendor
    const w = await receiving({ name: 'QA Walk Vendor' }, 50, { walkIn: true });
    const bad2 = await admin.patch(`/receivings/${w.id}/status`, { status: 'paid', amount: 50, paymentMethod: 'bank_account' });
    assert.equal(bad2.status, 422);
    assert.equal((await srv.db.query(`SELECT paid_amount FROM receivings WHERE id = $1`, [w.id])).rows[0].paid_amount, 0);
    expectStatus(await admin.patch(`/receivings/${w.id}/status`, { status: 'paid', amount: 50, paymentMethod: 'wire' }), 200, 'wire');
  });
});

// Round 2: default dates are the store's own day (not the UTC date, which is a day behind from 00:00 to 05:30 in
// India), and the 30-day bounced badge agrees between the invoice list and one invoice.
describe('round 2: dates are the local day', () => {
  const daysBack = (n) => { const d = new Date(); d.setDate(d.getDate() - n); return d.toLocaleDateString('en-CA'); };
  const utcDay = () => new Date().toISOString().slice(0, 10);

  test('payments saved with no date get today (local) on every route', async (t) => {
    if (utcDay() !== today()) t.diagnostic(`ran while the UTC date (${utcDay()}) differs from the local date (${today()})`);
    const c = await fx.customer(admin);
    // Receive Payment
    const r1 = expectStatus(await admin.post(`/customers/${c.id}/payments`, { amount: 5, paymentMethod: 'cash' }), 200, 'receive');
    assert.equal(r1.data.payment.payment_date, today(), 'Receive Payment');
    // Mark as Paid, saved customer and walk-in
    const inv = await fx.invoice(admin, { customer: c, product: prod, amount: 30 });
    expectStatus(await admin.patch(`/invoices/${inv.id}/status`, { status: 'paid', amount: 30, paymentMethod: 'ach' }), 200, 'mark paid');
    const achPay = byMethod(await pays(inv.id), 'ach');
    assert.equal(achPay.paymentDate, today(), 'Mark as Paid (customer)');
    const w = await fx.invoice(admin, { walkInName: 'QA Walk Date', product: prod, amount: 20 });
    expectStatus(await admin.patch(`/invoices/${w.id}/status`, { status: 'paid', amount: 20, paymentMethod: 'cash' }), 200, 'walk-in paid');
    assert.equal((await pays(w.id))[0].paymentDate, today(), 'Mark as Paid (walk-in)');
    // Mark Unpaid's reversal row
    expectStatus(await admin.patch(`/invoices/${w.id}/status`, { status: 'unpaid' }), 200, 'mark unpaid');
    const rev = (await pays(w.id)).find((p) => p.amount < 0);
    assert.equal(rev.paymentDate, today(), 'Mark Unpaid reversal');
    // a pending ACH received just now: 0 days pending, clears today with the default date
    const pend = (await admin.get('/payments/pending', { customerId: c.id })).data.payments.find((p) => p.id === achPay.id);
    assert.equal(pend.daysPending, 0);
    expectStatus(await admin.post(`/payments/${achPay.id}/clear`, {}), 200, 'clear with default date');
    assert.equal((await admin.get(`/payments/${achPay.id}`)).data.clearedAt, today());
    // vendor side: Pay Vendor, Pay Receiving (saved and walk-in vendor), Mark Unpaid on a receiving
    const v = await vendor();
    await receiving(v, 100);
    expectStatus(await admin.post(`/vendors/${v.id}/payments`, { amount: 10, paymentMethod: 'ach' }), 200, 'pay vendor');
    const rc = await receiving(v, 50);
    expectStatus(await admin.patch(`/receivings/${rc.id}/status`, { status: 'paid', amount: 50, paymentMethod: 'wire' }), 200, 'pay receiving');
    const vp = (await srv.db.query(`SELECT payment_date FROM vendor_payments WHERE vendor_id = $1`, [v.id])).rows.map((x) => x.payment_date);
    assert.deepEqual(vp, [today(), today()], 'vendor payments');
    const wr = await receiving({ name: 'QA Walk Vendor Date' }, 40, { walkIn: true });
    expectStatus(await admin.patch(`/receivings/${wr.id}/status`, { status: 'paid', amount: 40, paymentMethod: 'check' }), 200, 'walk-in receiving');
    expectStatus(await admin.patch(`/receivings/${wr.id}/status`, { status: 'unpaid' }), 200, 'receiving unpaid');
    const wp = (await srv.db.query(`SELECT amount, payment_date FROM vendor_payments WHERE receiving_id = $1 ORDER BY amount DESC`, [wr.id])).rows;
    assert.deepEqual(wp.map((x) => [x.amount, x.payment_date]), [[40, today()], [-40, today()]], 'walk-in receiving pay + reversal');
  });

  test('a date that is sent is kept as sent (no shift), and a bad one is refused', async () => {
    const c = await fx.customer(admin);
    const r = expectStatus(await admin.post(`/customers/${c.id}/payments`, { amount: 5, paymentMethod: 'ach', paymentDate: daysBack(3) }), 200, 'dated');
    assert.equal(r.data.payment.payment_date, daysBack(3));
    const p = (await admin.get('/payments/pending', { customerId: c.id })).data.payments[0];
    assert.equal(p.daysPending, 3);
    assert.equal((await admin.get('/payments/pending', { customerId: c.id, olderThan: 3 })).data.payments.length, 1);
    assert.equal((await admin.get('/payments/pending', { customerId: c.id, olderThan: 4 })).data.payments.length, 0);
    assert.equal((await admin.post(`/customers/${c.id}/payments`, { amount: 5, paymentMethod: 'ach', paymentDate: '2026-02-30' })).status, 422);
    assert.equal((await admin.post(`/customers/${c.id}/payments`, { amount: 5, paymentMethod: 'ach', paymentDate: '' })).status, 422);
    const v = await vendor();
    assert.equal((await admin.post(`/vendors/${v.id}/payments`, { amount: 5, paymentMethod: 'ach', paymentDate: 'yesterday' })).status, 422);
  });

  test('bounced badge: the invoice list and one invoice agree on the 30-day edge', async () => {
    const c = await fx.customer(admin);
    const made = {};
    for (const n of [29, 30, 31]) {
      const inv = await fx.invoice(admin, { customer: c, product: prod, amount: 10, payment: { ach: 10, achReference: `EDGE-${n}` } });
      const p = byMethod(await pays(inv.id), 'ach');
      expectStatus(await admin.post(`/payments/${p.id}/bounce`, { reason: 'edge' }), 200, 'bounce');
      await srv.db.query(`UPDATE customer_payments SET bounced_at = $1 WHERE id = $2`, [daysBack(n), p.id]);
      made[n] = inv;
    }
    for (const [n, inv] of Object.entries(made)) {
      const listRow = (await admin.get('/invoices', { search: inv.invoiceNumber })).data.invoices[0];
      const one = await fx.getInvoice(admin, inv.id);
      const want = Number(n) <= 30;
      assert.equal(Boolean(listRow.bounced), want, `list, ${n} days ago`);
      assert.equal(Boolean(one.bounced), want, `one invoice, ${n} days ago`);
      if (want) assert.deepEqual(one.bounced, { method: 'ach', reference: `EDGE-${n}` });
    }
  });
});

describe('round 2: names and module label', () => {
  test('the role screen names the clearance right "Payment clearance (cheque / wire / ACH)"', async () => {
    const groups = expectStatus(await admin.get('/roles/modules'), 200, 'modules').data;
    assert.match(JSON.stringify(groups), /"moduleName":"Payment clearance \(cheque \/ wire \/ ACH\)"/);
  });

  test('Zelle / Card / Other ticked to wait: list badge and PDF name them', async () => {
    expectStatus(await admin.put('/settings/payments', { clearanceMethods: [...DEFAULT, 'zelle', 'card', 'other'] }), 200, 'more wait');
    try {
      const c = await fx.customer(admin);
      const inv = await fx.invoice(admin, { customer: c, product: prod, amount: 300, payment: { zelle: 100, zelleReference: 'Z-9', card: 100, cardReference: 'C-9', cash: 100 } });
      assert.equal(inv.paidAmount, 100);
      assert.equal(inv.pendingAmount, 200);
      const listRow = (await admin.get('/invoices', { search: inv.invoiceNumber })).data.invoices[0];
      assert.equal(listRow.pendingCount, 2);
      assert.equal(listRow.pendingMethod, 'zelle');
      const text = await invoicePdfText(inv.id);
      assert.match(text, /Received, pending clearance:\s*Zelle #Z-9/);
      assert.match(text, /Received, pending clearance:\s*Card #C-9/);
      const o = await fx.invoice(admin, { customer: c, product: prod, amount: 10 });
      const r = expectStatus(await admin.patch(`/invoices/${o.id}/status`, { status: 'paid', amount: 10, paymentMethod: 'other', reference: 'gift card' }), 200, 'other');
      assert.equal(r.data.pending, true);
    } finally {
      await restoreDefault();
    }
  });
});
