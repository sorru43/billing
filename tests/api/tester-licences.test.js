// Independent QA for Module 4 (customer licences linked to categories, through the sales-rule engine).
// Own database billing_autotest_qa_licence_r2, port 3765.
import { test, before, after, describe } from 'node:test';
import assert from 'node:assert/strict';
import { startServer, Api, ADMIN, expectStatus, today, daysAgo } from '../lib/harness.js';
import * as fx from '../lib/fixtures.js';

let srv;
let admin;
let staff; // makes and edits invoices, reads customers, types prices
const CAT = {};
const P = {};
const T = {};

before(async () => {
  srv = await startServer({ name: 'billing_autotest_qa_licence_r2', port: 3765 });
  admin = await new Api(srv.url).login(ADMIN.email, ADMIN.password);
  for (const k of ['Cigarettes', 'Cigars', 'Vape', 'Candy', 'Snuff', 'Hookah']) {
    CAT[k] = await fx.category(admin, `QA ${k}`);
    P[k] = await fx.product(admin, { name: `QA ${k} Item`, price: 10, quantity: 1e6, categoryId: CAT[k].id });
  }
  P.Orphan = await fx.product(admin, { name: 'QA Orphan Item', price: 10, quantity: 1e6, categoryId: CAT.Hookah.id });
  await srv.db.query(`UPDATE products SET category_id = NULL WHERE id = $1`, [P.Orphan.id]);
  const mk = async (name, cats) => expectStatus(await admin.post('/licence-types', { name, categoryIds: cats.map((k) => CAT[k].id) }), 201, `type ${name}`).data;
  T.Tobacco = await mk('QA Tobacco Licence', ['Cigarettes', 'Cigars']);
  T.Resale = await mk('QA Resale Cert', ['Cigars']); // Cigars need both Tobacco and Resale
  T.Vape = await mk('QA Vape Permit', ['Vape']);
  staff = await fx.staff(admin, srv.url, {
    invoices: { create: true }, invoices_unpaid: { view: true, edit: true }, invoice_history: { view: true }, invoice_prices: { view: true },
    customers: { view: true },
  });
  await setRules('approval');
});
after(async () => {
  await srv?.stop();
});

async function setRules(licenceMode, creditLimitMode = 'approval', extra = {}) {
  return expectStatus(await admin.put('/settings/sales-rules', { creditLimitMode, licenceMode, approvalMinutes: 60, expiryWarningDays: 30, ...extra }), 200, 'rules');
}
const line = (k, extra = {}) => ({ productId: P[k].id, quantity: 1, rate: 10, ...extra });
const draft = (c, keys, extra = {}) => ({
  invoiceDate: today(), customerName: c ? c.name : 'QA Walk-in Store', customerId: c ? c.id : null, priceLevel: 'selling',
  items: keys.map((k) => (typeof k === 'string' ? line(k) : k)), payment: { isNotPaid: true }, ...extra,
});
const lic = (typeKey, licenceNumber, expiryDate = null) => ({ licenceTypeId: T[typeKey].id, licenceNumber, expiryDate });
async function setLic(c, list) {
  return expectStatus(await admin.put(`/customers/${c.id}/licences`, { licences: list }), 200, 'set licences').data;
}
const lines = (r) => r.body.problems.find((p) => p.rule === 'licence').details.lines.map((l) => [l.line, l.licenceType, l.status]);
const logFor = async (invoiceId) => (await srv.db.query(`SELECT * FROM rule_overrides_log WHERE invoice_id = $1`, [invoiceId])).rows;

describe('rule logic', () => {
  test('a category linked to two types needs both; holding one lists only the other', async () => {
    const c = await fx.customer(admin);
    let r = await staff.post('/invoices', draft(c, ['Cigars']));
    assert.equal(r.status, 409);
    assert.deepEqual(lines(r), [[1, 'QA Resale Cert', 'missing'], [1, 'QA Tobacco Licence', 'missing']]);
    await setLic(c, [lic('Tobacco', 'TOB-1')]);
    r = await staff.post('/invoices', draft(c, ['Cigars']));
    assert.equal(r.status, 409);
    assert.deepEqual(lines(r), [[1, 'QA Resale Cert', 'missing']]);
    await setLic(c, [lic('Tobacco', 'TOB-1'), lic('Resale', 'RS-1', daysAgo(-100))]);
    expectStatus(await staff.post('/invoices', draft(c, ['Cigars'])), 201, 'both held');
  });

  test('two licences of the same type, one expired and one valid: passes; both expired names the latest', async () => {
    const c = await fx.customer(admin);
    await setLic(c, [lic('Vape', 'VP-OLD', daysAgo(400)), lic('Vape', 'VP-NEW', daysAgo(-40))]);
    expectStatus(await staff.post('/invoices', draft(c, ['Vape'])), 201, 'one valid');
    await setLic(c, [lic('Vape', 'VP-OLD', daysAgo(400)), lic('Vape', 'VP-MID', daysAgo(10))]);
    const r = await staff.post('/invoices', draft(c, ['Vape']));
    assert.equal(r.status, 409);
    const l = r.body.problems[0].details.lines[0];
    assert.equal(l.status, 'expired');
    assert.equal(l.number, 'VP-MID');
    assert.equal(l.expiry, daysAgo(10));
    assert.match(r.body.problems[0].message, new RegExp(`Line 1 "QA Vape Item" \\(QA Vape\\) needs QA Vape Permit: #VP-MID expired ${daysAgo(10)}`));
  });

  test('expiry on the invoice date passes; the day before is blocked and says expired', async () => {
    const c = await fx.customer(admin);
    await setLic(c, [lic('Vape', 'VP-T', today())]);
    expectStatus(await staff.post('/invoices', draft(c, ['Vape'])), 201, 'last day');
    await setLic(c, [lic('Vape', 'VP-Y', daysAgo(1))]);
    const r = await staff.post('/invoices', draft(c, ['Vape']));
    assert.equal(r.status, 409);
    assert.deepEqual(lines(r), [[1, 'QA Vape Permit', 'expired']]);
  });

  test('the invoice date counts, not today: a future-dated invoice past the expiry is blocked; one dated before the expiry passes', async () => {
    const c = await fx.customer(admin);
    await setLic(c, [lic('Vape', 'VP-F', daysAgo(-5))]);
    let r = await staff.post('/invoices', draft(c, ['Vape'], { invoiceDate: daysAgo(-6) }));
    assert.equal(r.status, 409, 'dated after the expiry');
    expectStatus(await staff.post('/invoices', draft(c, ['Vape'], { invoiceDate: daysAgo(-5) })), 201, 'dated on the expiry');
    await setLic(c, [lic('Vape', 'VP-P', daysAgo(3))]);
    r = await staff.post('/invoices', draft(c, ['Vape'], { invoiceDate: daysAgo(5) }));
    assert.equal(r.status, 201, 'backdated before the expiry: per spec "expiry >= invoice date"');
  });

  test('no category, a category needing no licence: no check', async () => {
    const c = await fx.customer(admin);
    expectStatus(await staff.post('/invoices', draft(c, ['Orphan', 'Candy', 'Hookah'])), 201, 'nothing licensed');
  });

  test('type turned off is not checked; turned on again it is; unlinking the category stops the check', async () => {
    const t = expectStatus(await admin.post('/licence-types', { name: 'QA Snuff Licence', categoryIds: [CAT.Snuff.id] }), 201, 'snuff').data;
    const c = await fx.customer(admin);
    assert.equal((await staff.post('/invoices', draft(c, ['Snuff']))).status, 409);
    expectStatus(await admin.put(`/licence-types/${t.id}`, { name: t.name, status: false, categoryIds: [CAT.Snuff.id] }), 200, 'off');
    expectStatus(await staff.post('/invoices', draft(c, ['Snuff'])), 201, 'off: no check');
    expectStatus(await admin.put(`/licence-types/${t.id}`, { name: t.name, status: true, categoryIds: [CAT.Snuff.id] }), 200, 'on');
    assert.equal((await staff.post('/invoices', draft(c, ['Snuff']))).status, 409);
    expectStatus(await admin.put(`/licence-types/${t.id}`, { name: t.name, status: true, categoryIds: [] }), 200, 'unlinked');
    expectStatus(await staff.post('/invoices', draft(c, ['Snuff'])), 201, 'unlinked: no check');
    expectStatus(await admin.del(`/licence-types/${t.id}`), 200, 'delete unused');
  });

  test('a product in a category that was turned off is still checked', async () => {
    const cat = await fx.category(admin, 'QA Off Cat');
    const p = await fx.product(admin, { name: 'QA Off Cat Item', price: 10, quantity: 1000, categoryId: cat.id });
    const t = expectStatus(await admin.post('/licence-types', { name: 'QA Off Cat Licence', categoryIds: [cat.id] }), 201, 't').data;
    await srv.db.query(`UPDATE categories SET status = false WHERE id = $1`, [cat.id]);
    const c = await fx.customer(admin);
    const r = await staff.post('/invoices', { ...draft(c, []), items: [{ productId: p.id, quantity: 1, rate: 10 }] });
    assert.equal(r.status, 409);
    await admin.put(`/licence-types/${t.id}`, { name: t.name, status: false, categoryIds: [] });
  });

  test('same product on two lines and mixed lines: each flagged line has its own number', async () => {
    const c = await fx.customer(admin);
    await setLic(c, [lic('Vape', 'VP-M')]);
    const r = await staff.post('/invoices', draft(c, ['Candy', 'Cigarettes', 'Vape', 'Candy', 'Cigarettes', 'Cigars']));
    assert.equal(r.status, 409);
    assert.deepEqual(lines(r), [
      [2, 'QA Tobacco Licence', 'missing'],
      [5, 'QA Tobacco Licence', 'missing'],
      [6, 'QA Resale Cert', 'missing'],
      [6, 'QA Tobacco Licence', 'missing'],
    ]);
    const msg = r.body.problems[0].message;
    assert.match(msg, /Line 2 "QA Cigarettes Item" \(QA Cigarettes\) needs QA Tobacco Licence: not on file/);
    assert.match(msg, /Line 5 "QA Cigarettes Item"/);
    // with the flagged lines removed, the rest saves
    expectStatus(await staff.post('/invoices', draft(c, ['Candy', 'Vape', 'Candy'])), 201, 'rest saves');
  });

  test('walk-in: a licensed item is "no licence"; candy alone passes', async () => {
    const r = await staff.post('/invoices', draft(null, ['Candy', 'Vape']));
    assert.equal(r.status, 409);
    assert.equal(r.body.problems[0].title, 'Licence missing or expired – QA Walk-in Store');
    assert.deepEqual(lines(r), [[2, 'QA Vape Permit', 'missing']]);
    assert.equal(r.body.canRequestApproval, true);
    expectStatus(await staff.post('/invoices', draft(null, ['Candy'])), 201, 'walk-in candy');
  });

  test('a refused invoice writes nothing: no invoice, no stock change, no payment, no number used, no log', async () => {
    const c = await fx.customer(admin);
    const count = async (sql) => (await srv.db.query(sql)).rows[0].n;
    const before = {
      inv: await count(`SELECT count(*)::int n FROM invoices`),
      pay: await count(`SELECT count(*)::int n FROM customer_payments`),
      log: await count(`SELECT count(*)::int n FROM rule_overrides_log`),
      qty: (await srv.db.query(`SELECT quantity FROM products WHERE id = $1`, [P.Vape.id])).rows[0].quantity,
      num: (await admin.get('/invoices/next-number')).data.invoiceNumber,
    };
    const r = await staff.post('/invoices', draft(c, ['Vape'], { payment: { cash: 5 } }));
    assert.equal(r.status, 409);
    const r2 = await admin.post('/invoices', draft(c, ['Vape'], { payment: { cash: 5 } }));
    assert.equal(r2.status, 409);
    assert.equal(await count(`SELECT count(*)::int n FROM invoices`), before.inv);
    assert.equal(await count(`SELECT count(*)::int n FROM customer_payments`), before.pay);
    assert.equal(await count(`SELECT count(*)::int n FROM rule_overrides_log`), before.log);
    assert.equal((await srv.db.query(`SELECT quantity FROM products WHERE id = $1`, [P.Vape.id])).rows[0].quantity, before.qty);
    assert.equal((await admin.get('/invoices/next-number')).data.invoiceNumber, before.num);
  });
});

describe('edits', () => {
  test('a licensed line added to an old invoice is checked (only that line); old licensed lines are not, even with new qty / price / date', async () => {
    const c = await fx.customer(admin);
    await setLic(c, [lic('Tobacco', 'TOB-E', daysAgo(-3))]);
    const inv = expectStatus(await staff.post('/invoices', draft(c, ['Cigarettes', 'Candy'])), 201, 'made').data;
    await setLic(c, [lic('Tobacco', 'TOB-E', daysAgo(2))]); // expired since
    expectStatus(await staff.put(`/invoices/${inv.id}`, draft(c, [line('Cigarettes', { quantity: 4, rate: 12 }), 'Candy'], { invoiceDate: daysAgo(-1) })), 200, 'old line kept');
    const r = await staff.put(`/invoices/${inv.id}`, draft(c, ['Cigarettes', 'Candy', 'Vape']));
    assert.equal(r.status, 409);
    assert.deepEqual(lines(r), [[3, 'QA Vape Permit', 'missing']]);
  });

  test('a walk-in invoice with candy: adding a licensed line is checked', async () => {
    const inv = expectStatus(await staff.post('/invoices', draft(null, ['Candy'])), 201, 'walk-in').data;
    const r = await staff.put(`/invoices/${inv.id}`, draft(null, ['Candy', 'Cigarettes']));
    assert.equal(r.status, 409);
    assert.deepEqual(lines(r), [[2, 'QA Tobacco Licence', 'missing']]);
  });

  test('moving an invoice to another customer checks every line', async () => {
    const a = await fx.customer(admin);
    const b = await fx.customer(admin);
    await setLic(a, [lic('Tobacco', 'TOB-A')]);
    const inv = expectStatus(await staff.post('/invoices', draft(a, ['Candy', 'Cigarettes'])), 201, 'for A').data;
    const r = await staff.put(`/invoices/${inv.id}`, draft(b, ['Candy', 'Cigarettes']));
    assert.equal(r.status, 409);
    assert.match(r.body.problems[0].title, new RegExp(b.name));
    assert.deepEqual(lines(r), [[2, 'QA Tobacco Licence', 'missing']]);
    assert.equal(r.body.canRequestApproval, true);
    // B holds it: the move passes
    await setLic(b, [lic('Tobacco', 'TOB-B')]);
    expectStatus(await staff.put(`/invoices/${inv.id}`, draft(b, ['Candy', 'Cigarettes'])), 200, 'B licensed');
  });

  test('staff can get an admin approval for moving an invoice to an unlicensed customer', async () => {
    const a = await fx.customer(admin);
    const b = await fx.customer(admin);
    await setLic(a, [lic('Tobacco', 'TOB-A2')]);
    const inv = expectStatus(await staff.post('/invoices', draft(a, ['Cigarettes'])), 201, 'for A').data;
    const body = draft(b, ['Cigarettes']);
    const r = await staff.put(`/invoices/${inv.id}`, body);
    assert.equal(r.status, 409);
    assert.equal(r.body.canRequestApproval, true, 'the popup offers "Request admin approval"');
    const ask = await staff.post('/invoices/rule-approvals', { ...body, invoiceId: inv.id });
    assert.equal(ask.status, 201, `asking for the approval the popup offers: got ${ask.status} "${ask.message}"`);
    expectStatus(await admin.post(`/rule-approvals/${ask.data.id}/decide`, { approve: true }), 200, 'approve');
    expectStatus(await staff.put(`/invoices/${inv.id}`, { ...body, approvalId: ask.data.id }), 200, 'moved with approval');
  });

  test('edit approval: staff ask with invoiceId, admin approves, the edit saves and is logged with both names', async () => {
    const c = await fx.customer(admin);
    const inv = expectStatus(await staff.post('/invoices', draft(c, ['Candy'])), 201, 'made').data;
    const body = draft(c, ['Candy', 'Vape']);
    const r = await staff.put(`/invoices/${inv.id}`, body);
    assert.equal(r.status, 409);
    const ask = expectStatus(await staff.post('/invoices/rule-approvals', { ...body, invoiceId: inv.id, note: 'permit coming' }), 201, 'ask').data;
    expectStatus(await admin.post(`/rule-approvals/${ask.id}/decide`, { approve: true, note: 'ok once' }), 200, 'approve');
    expectStatus(await staff.put(`/invoices/${inv.id}`, { ...body, approvalId: ask.id }), 200, 'edit saved');
    const [log, ...more] = await logFor(inv.id);
    assert.equal(more.length, 0, 'logged once');
    assert.deepEqual(log.rules, ['licence']);
    assert.equal(log.mode, 'approval');
    assert.ok(log.approved_by && log.requested_by && log.approved_by !== log.requested_by);
    assert.equal(log.approval_id, ask.id);
    assert.match(log.reason, /permit coming/);
  });
});

describe('modes', () => {
  test('block: nobody saves, not even an admin; approval requests are refused', async () => {
    await setRules('block');
    try {
      const c = await fx.customer(admin);
      let r = await staff.post('/invoices', draft(c, ['Vape']));
      assert.equal(r.status, 409);
      assert.equal(r.body.blocked, true);
      assert.ok(!r.body.canRequestApproval && !r.body.canOverride);
      r = await admin.post('/invoices', draft(c, ['Vape'], { override: { rules: ['licence'], reason: 'x' }, acknowledge: ['licence'] }));
      assert.equal(r.status, 409);
      assert.equal(r.body.blocked, true);
      r = await staff.post('/invoices/rule-approvals', draft(c, ['Vape']));
      assert.equal(r.status, 422);
      expectStatus(await staff.post('/invoices', draft(c, ['Candy'])), 201, 'candy still fine');
    } finally {
      await setRules('approval');
    }
  });

  test('warn: confirm and save; logged once with mode warn, requester, no approver', async () => {
    await setRules('warn');
    try {
      const c = await fx.customer(admin);
      let r = await staff.post('/invoices', draft(c, ['Vape']));
      assert.equal(r.status, 409);
      assert.equal(r.body.needsAcknowledge, true);
      assert.ok(!r.body.canOverride && !r.body.canRequestApproval);
      r = await admin.post('/invoices', draft(c, ['Vape']));
      assert.equal(r.body.needsAcknowledge, true);
      assert.ok(!r.body.canOverride, 'admin in warn: just Save anyway');
      const inv = expectStatus(await staff.post('/invoices', draft(c, ['Vape'], { acknowledge: ['licence'] })), 201, 'ack').data;
      const logs = await logFor(inv.id);
      assert.equal(logs.length, 1);
      assert.equal(logs[0].mode, 'warn');
      assert.equal(logs[0].approved_by, null);
      assert.ok(logs[0].requested_by);
      assert.deepEqual(logs[0].rules, ['licence']);
      const rep = expectStatus(await admin.get('/reports/view', { type: 'overrides' }), 200, 'report').data;
      const row = rep.rows.find((x) => x.invoice === inv.invoiceNumber);
      assert.ok(row, 'in the Overrides report');
      assert.equal(row.rule, 'Licence');
      assert.equal(row.mode, 'Warning accepted');
      assert.match(row.details, /needs QA Vape Permit: not on file/);
    } finally {
      await setRules('approval');
    }
  });

  test('approval, admin: a reason is needed; override must name the licence rule', async () => {
    const c = await fx.customer(admin);
    let r = await admin.post('/invoices', draft(c, ['Vape']));
    assert.equal(r.status, 409);
    assert.equal(r.body.canOverride, true);
    r = await admin.post('/invoices', draft(c, ['Vape'], { override: { rules: ['licence'], reason: '   ' } }));
    assert.equal(r.status, 409);
    assert.equal(r.body.needsReason, true);
    r = await admin.post('/invoices', draft(c, ['Vape'], { override: { rules: ['credit_limit'], reason: 'wrong rule' } }));
    assert.equal(r.status, 409);
    const inv = expectStatus(await admin.post('/invoices', draft(c, ['Vape'], { override: { rules: ['licence'], reason: 'Seen the permit' } })), 201, 'ok').data;
    const [log] = await logFor(inv.id);
    assert.equal(log.mode, 'approval');
    assert.equal(log.reason, 'Seen the permit');
    assert.ok(log.approved_by);
  });

  test('approval, staff: override ignored; approval for exactly that invoice, used once', async () => {
    const c = await fx.customer(admin);
    let r = await staff.post('/invoices', draft(c, ['Vape'], { override: { rules: ['licence'], reason: 'I say so' } }));
    assert.equal(r.status, 409);
    assert.equal(r.body.canRequestApproval, true);
    const ask = expectStatus(await staff.post('/invoices/rule-approvals', draft(c, ['Vape'])), 201, 'ask').data;
    expectStatus(await admin.post(`/rule-approvals/${ask.id}/decide`, { approve: true }), 200, 'approve');
    r = await staff.post('/invoices', draft(c, [line('Vape', { quantity: 2 })], { approvalId: ask.id }));
    assert.equal(r.status, 409, 'a changed line needs a new approval');
    r = await staff.post('/invoices', draft(c, ['Vape', 'Cigarettes'], { approvalId: ask.id }));
    assert.equal(r.status, 409, 'an added line needs a new approval');
    const inv = expectStatus(await staff.post('/invoices', draft(c, ['Vape'], { approvalId: ask.id })), 201, 'exact').data;
    r = await staff.post('/invoices', draft(c, ['Vape'], { approvalId: ask.id }));
    assert.equal(r.status, 409);
    assert.match(r.message, /already used/);
    assert.equal((await logFor(inv.id)).length, 1);
  });

  test('an approval asked for one customer cannot be used for another', async () => {
    const a = await fx.customer(admin);
    const b = await fx.customer(admin);
    const ask = expectStatus(await staff.post('/invoices/rule-approvals', draft(a, ['Vape'])), 201, 'ask').data;
    expectStatus(await admin.post(`/rule-approvals/${ask.id}/decide`, { approve: true }), 200, 'approve');
    const r = await staff.post('/invoices', draft(b, ['Vape'], { approvalId: ask.id }));
    assert.equal(r.status, 409);
  });

  test('credit limit and licence failing together: one refusal with both; one staff approval covers both; logged once with both rules', async () => {
    const c = await fx.customer(admin);
    expectStatus(await admin.put(`/customers/${c.id}`, { name: c.name, creditLimitType: 'amount', creditLimitValue: 5 }), 200, 'limit');
    const r = await staff.post('/invoices', draft(c, ['Vape']));
    assert.equal(r.status, 409);
    assert.deepEqual(r.body.problems.map((p) => p.rule).sort(), ['credit_limit', 'licence']);
    const ask = expectStatus(await staff.post('/invoices/rule-approvals', draft(c, ['Vape'])), 201, 'ask').data;
    const a = (await admin.get(`/rule-approvals/${ask.id}`)).data;
    assert.deepEqual([...a.rules].sort(), ['credit_limit', 'licence']);
    expectStatus(await admin.post(`/rule-approvals/${ask.id}/decide`, { approve: true }), 200, 'approve');
    const inv = expectStatus(await staff.post('/invoices', draft(c, ['Vape'], { approvalId: ask.id })), 201, 'both passed').data;
    const logs = await logFor(inv.id);
    assert.equal(logs.length, 1);
    assert.deepEqual([...logs[0].rules].sort(), ['credit_limit', 'licence']);
  });

  test('mixed modes: credit approval + licence warn needs approval and the warning confirmed; credit block + licence approval is blocked', async () => {
    const c = await fx.customer(admin);
    expectStatus(await admin.put(`/customers/${c.id}`, { name: c.name, creditLimitType: 'amount', creditLimitValue: 5 }), 200, 'limit');
    await setRules('warn', 'approval');
    try {
      const ask = expectStatus(await staff.post('/invoices/rule-approvals', draft(c, ['Vape'])), 201, 'ask').data;
      expectStatus(await admin.post(`/rule-approvals/${ask.id}/decide`, { approve: true }), 200, 'approve');
      let r = await staff.post('/invoices', draft(c, ['Vape'], { approvalId: ask.id }));
      assert.equal(r.status, 409);
      assert.equal(r.body.needsAcknowledge, true);
      expectStatus(await staff.post('/invoices', draft(c, ['Vape'], { approvalId: ask.id, acknowledge: ['licence'] })), 201, 'approved + acknowledged');
      await setRules('approval', 'block');
      r = await admin.post('/invoices', draft(c, ['Vape'], { override: { rules: ['credit_limit', 'licence'], reason: 'x' } }));
      assert.equal(r.status, 409);
      assert.equal(r.body.blocked, true);
    } finally {
      await setRules('approval');
    }
  });

  test('approval made, then the customer gets the licence: the invoice saves without needing it', async () => {
    const c = await fx.customer(admin);
    const ask = expectStatus(await staff.post('/invoices/rule-approvals', draft(c, ['Vape'])), 201, 'ask').data;
    expectStatus(await admin.post(`/rule-approvals/${ask.id}/decide`, { approve: true }), 200, 'approve');
    await setLic(c, [lic('Vape', 'VP-NOW')]);
    const inv = expectStatus(await staff.post('/invoices', draft(c, ['Vape'], { approvalId: ask.id })), 201, 'licensed now').data;
    assert.equal((await logFor(inv.id)).length, 0, 'nothing was let through');
  });
});

describe('permissions and validation', () => {
  test('who may read and replace customer licences', async () => {
    const c = await fx.customer(admin);
    await setLic(c, [lic('Vape', 'VP-P')]);
    const cashier = await fx.staff(admin, srv.url, { invoices: { create: true } });
    assert.equal((await cashier.get(`/customers/${c.id}/licences`)).status, 200, 'invoice makers read them (New Invoice note)');
    assert.equal((await cashier.put(`/customers/${c.id}/licences`, { licences: [] })).status, 403);
    const nobody = await fx.staff(admin, srv.url, { products: { view: true } });
    assert.equal((await nobody.get(`/customers/${c.id}/licences`)).status, 403);
    const custEditor = await fx.staff(admin, srv.url, { customers: { view: true, edit: true } });
    assert.equal((await custEditor.put(`/customers/${c.id}/licences`, { licences: [] })).status, 403);
    const viewer = await fx.staff(admin, srv.url, { customer_licences: { view: true } });
    assert.equal((await viewer.get(`/customers/${c.id}/licences`)).status, 200);
    assert.equal((await viewer.put(`/customers/${c.id}/licences`, { licences: [] })).status, 403);
    const editor = await fx.staff(admin, srv.url, { customer_licences: { edit: true } });
    expectStatus(await editor.put(`/customers/${c.id}/licences`, { licences: [lic('Vape', 'VP-Q')] }), 200, 'licence editor');
    assert.equal((await new Api(srv.url).get(`/customers/${c.id}/licences`)).status, 401);
    // the list stays as it was after every refusal
    const now = (await admin.get(`/customers/${c.id}/licences`)).data;
    assert.deepEqual(now.map((l) => l.licenceNumber), ['VP-Q']);
  });

  test('customer licence rows are validated; a refused save keeps the old list', async () => {
    const c = await fx.customer(admin);
    await setLic(c, [lic('Vape', 'KEEP-1')]);
    const put = (licences) => admin.put(`/customers/${c.id}/licences`, { licences });
    assert.equal((await admin.get('/customers/not-a-uuid/licences')).status, 404);
    assert.equal((await admin.put('/customers/not-a-uuid/licences', { licences: [] })).status, 404);
    assert.equal((await admin.put('/customers/00000000-0000-4000-8000-000000000000/licences', { licences: [] })).status, 404);
    assert.equal((await put([{ licenceTypeId: '00000000-0000-4000-8000-000000000000', licenceNumber: 'X' }])).status, 422, 'unknown type');
    assert.equal((await put([{ licenceTypeId: 'nope', licenceNumber: 'X' }])).status, 422, 'bad type id');
    assert.equal((await put([lic('Vape', '   ')])).status, 422, 'blank number');
    assert.equal((await put([lic('Vape', 'X'.repeat(101))])).status, 422, 'long number');
    assert.equal((await put([lic('Vape', 'D-1', '2026-02-30')])).status, 422, 'not a date');
    assert.equal((await put([lic('Vape', 'D-1', '12/31/2026')])).status, 422, 'wrong format');
    assert.equal((await admin.put(`/customers/${c.id}/licences`, { licences: 'x' })).status, 422);
    assert.equal((await put(Array.from({ length: 51 }, (_, i) => lic('Vape', `N-${i}`)))).status, 422, '51 rows');
    assert.deepEqual((await admin.get(`/customers/${c.id}/licences`)).data.map((l) => l.licenceNumber), ['KEEP-1']);
    const fifty = expectStatus(await put(Array.from({ length: 50 }, (_, i) => lic('Vape', `N-${i}`))), 200, '50 rows').data;
    assert.equal(fifty.length, 50);
    const saved = expectStatus(await put([{ ...lic('Vape', '  VP-TRIM  '), expiryDate: '' }]), 200, 'empty expiry').data;
    assert.equal(saved[0].licenceNumber, 'VP-TRIM');
    assert.equal(saved[0].expiryDate, null);
    assert.equal(saved[0].state, 'valid');
  });

  test('licence types: who may change them; names unique (trimmed, any case); bad ids', async () => {
    const plain = await fx.staff(admin, srv.url, { customers: { view: true, edit: true } });
    const settingsEditor = await fx.staff(admin, srv.url, { settings: { view: true, edit: true } });
    assert.equal((await plain.get('/licence-types')).status, 200, 'any signed-in user reads');
    assert.equal((await new Api(srv.url).get('/licence-types')).status, 401);
    assert.equal((await plain.post('/licence-types', { name: 'QA Nope' })).status, 403);
    assert.equal((await plain.put(`/licence-types/${T.Vape.id}`, { name: 'QA Hacked' })).status, 403);
    assert.equal((await plain.del(`/licence-types/${T.Vape.id}`)).status, 403);
    const t = expectStatus(await settingsEditor.post('/licence-types', { name: 'QA Alcohol', description: 'beer & wine', categoryIds: [CAT.Hookah.id, CAT.Hookah.id] }), 201, 'settings editor').data;
    assert.deepEqual(t.categoryIds, [CAT.Hookah.id], 'duplicates dropped');
    assert.equal((await admin.post('/licence-types', { name: '  qa ALCOHOL ' })).status, 422, 'same name, trimmed, other case');
    assert.equal((await admin.put(`/licence-types/${t.id}`, { name: 'QA Vape Permit' })).status, 422, 'rename onto another');
    assert.equal((await admin.post('/licence-types', { name: '   ' })).status, 422);
    assert.equal((await admin.post('/licence-types', { name: 'QA Bad Cat', categoryIds: ['nope'] })).status, 422);
    assert.equal((await admin.put('/licence-types/nope', { name: 'X' })).status, 404);
    assert.equal((await admin.put('/licence-types/00000000-0000-4000-8000-000000000000', { name: 'QA Ghost' })).status, 404);
    assert.equal((await admin.del('/licence-types/nope')).status, 404);
    assert.equal((await admin.del('/licence-types/00000000-0000-4000-8000-000000000000')).status, 404);
    // held by customers: refused, even when turned off
    const c1 = await fx.customer(admin);
    const c2 = await fx.customer(admin);
    await setLic(c1, [{ licenceTypeId: t.id, licenceNumber: 'AL-1' }, { licenceTypeId: t.id, licenceNumber: 'AL-2' }]);
    await setLic(c2, [{ licenceTypeId: t.id, licenceNumber: 'AL-3' }]);
    const listed = (await admin.get('/licence-types')).data.find((x) => x.id === t.id);
    assert.equal(listed.customerCount, 2, 'customers, not licences');
    const del = await settingsEditor.del(`/licence-types/${t.id}`);
    assert.equal(del.status, 409);
    assert.match(del.message, /Turn it off/);
    await setLic(c1, []);
    await setLic(c2, []);
    expectStatus(await settingsEditor.del(`/licence-types/${t.id}`), 200, 'unused: deleted');
  });
});

describe('states, settings, dashboard', () => {
  test('licence states on the customer: valid / expiring (within the warning days) / expired', async () => {
    const c = await fx.customer(admin);
    await setLic(c, [
      lic('Vape', 'S-NULL'), lic('Vape', 'S-TODAY', today()), lic('Vape', 'S-30', daysAgo(-30)), lic('Vape', 'S-31', daysAgo(-31)), lic('Vape', 'S-PAST', daysAgo(1)),
    ]);
    const by = Object.fromEntries((await admin.get(`/customers/${c.id}/licences`)).data.map((l) => [l.licenceNumber, l]));
    assert.deepEqual([by['S-NULL'].state, by['S-NULL'].daysLeft], ['valid', null]);
    assert.deepEqual([by['S-TODAY'].state, by['S-TODAY'].daysLeft], ['expiring', 0]);
    assert.deepEqual([by['S-30'].state, by['S-30'].daysLeft], ['expiring', 30]);
    assert.equal(by['S-31'].state, 'valid');
    assert.deepEqual([by['S-PAST'].state, by['S-PAST'].daysLeft], ['expired', -1]);
    await setRules('approval', 'approval', { expiryWarningDays: 0 });
    try {
      const by0 = Object.fromEntries((await admin.get(`/customers/${c.id}/licences`)).data.map((l) => [l.licenceNumber, l]));
      assert.equal(by0['S-30'].state, 'valid');
    } finally {
      await setRules('approval');
    }
  });

  test('Sales Rules validation: modes and expiry days', async () => {
    const put = (body) => admin.put('/settings/sales-rules', { creditLimitMode: 'approval', licenceMode: 'approval', approvalMinutes: 60, expiryWarningDays: 30, ...body });
    assert.equal((await put({ licenceMode: 'bogus' })).status, 422);
    assert.equal((await put({ expiryWarningDays: -1 })).status, 422);
    assert.equal((await put({ expiryWarningDays: 366 })).status, 422);
    assert.equal((await put({ expiryWarningDays: 1.5 })).status, 422);
    expectStatus(await put({ expiryWarningDays: 365 }), 200, '365');
    expectStatus(await put({ expiryWarningDays: 0 }), 200, '0');
    const staffPut = await staff.put('/settings/sales-rules', { creditLimitMode: 'warn', licenceMode: 'warn' });
    assert.equal(staffPut.status, 403);
    await setRules('approval');
  });

  test('Sales Rules: an emptied expiry-days field is refused, not saved as 0', async () => {
    const r = await admin.put('/settings/sales-rules', { creditLimitMode: 'approval', licenceMode: 'approval', approvalMinutes: 60, expiryWarningDays: '' });
    try {
      assert.equal(r.status, 422, `got ${r.status}, saved expiryWarningDays=${r.data?.expiryWarningDays}`);
    } finally {
      await setRules('approval');
    }
  });

  test('dashboard: who sees the card; turned-off types left out', async () => {
    const c = await fx.customer(admin, { name: 'QA Dash Store' });
    const off = expectStatus(await admin.post('/licence-types', { name: 'QA Dash Off', status: false }), 201, 'off type').data;
    await setLic(c, [lic('Vape', 'DASH-SOON', daysAgo(-7)), { licenceTypeId: off.id, licenceNumber: 'DASH-OFF', expiryDate: daysAgo(-3) }]);
    const d = (await admin.get('/dashboard')).data;
    const mine = d.licencesExpiring.list.filter((l) => l.customerName === 'QA Dash Store').map((l) => l.licenceNumber);
    assert.deepEqual(mine, ['DASH-SOON']);
    const dashOnly = await fx.staff(admin, srv.url, { dashboard: { view: true } });
    assert.equal((await dashOnly.get('/dashboard')).data.licencesExpiring, undefined, 'no customer rights: no card');
    const licViewer = await fx.staff(admin, srv.url, { dashboard: { view: true }, customer_licences: { view: true } });
    assert.ok((await licViewer.get('/dashboard')).data.licencesExpiring, 'licence viewer sees it');
  });

  test('dashboard: a licence about to expire is among the first shown even when old expired ones exist', async () => {
    // 6 customers whose licences ran out long ago (and were never cleaned up) + one running out in 3 days
    for (let i = 0; i < 6; i++) {
      const old = await fx.customer(admin, { name: `QA Old Expired ${i}` });
      await setLic(old, [lic('Vape', `OLD-${i}`, daysAgo(300 + i))]);
    }
    const soon = await fx.customer(admin, { name: 'QA Soon Store' });
    await setLic(soon, [lic('Tobacco', 'SOON-3', daysAgo(-3))]);
    const list = (await admin.get('/dashboard')).data.licencesExpiring.list;
    const firstFive = list.slice(0, 5).map((l) => l.licenceNumber); // the dashboard card shows the first 5
    assert.ok(firstFive.includes('SOON-3'), `card shows ${firstFive.join(', ')}`);
  });

  test('dashboard: a licence already renewed (a valid one of the same type is on file) is not listed as expiring', async () => {
    const c = await fx.customer(admin, { name: 'QA Renewed Store' });
    await setLic(c, [lic('Tobacco', 'REN-OLD', daysAgo(20)), lic('Tobacco', 'REN-NEW', daysAgo(-365))]);
    const list = (await admin.get('/dashboard')).data.licencesExpiring.list;
    assert.deepEqual(list.filter((l) => l.customerName === 'QA Renewed Store').map((l) => l.licenceNumber), []);
  });

  test('approval requests list names the walk-in customer the request is for', async () => {
    const ask = expectStatus(await staff.post('/invoices/rule-approvals', draft(null, ['Vape'], { customerName: 'QA Walkin Bob' })), 201, 'ask').data;
    const a = (await admin.get('/rule-approvals')).data.find((x) => x.id === ask.id);
    assert.ok(a);
    assert.match(a.customerName, /QA Walkin Bob/, `customerName was "${a.customerName}"`);
  });
});

describe('regressions', () => {
  test('no licence setup involved: invoices save as before, nothing logged', async () => {
    const c = await fx.customer(admin);
    const inv = expectStatus(await staff.post('/invoices', draft(c, ['Candy', 'Hookah'])), 201, 'plain').data;
    assert.equal((await logFor(inv.id)).length, 0);
    const edited = expectStatus(await staff.put(`/invoices/${inv.id}`, draft(c, [line('Candy', { quantity: 3 })])), 200, 'plain edit').data;
    assert.equal(edited.total, 30);
  });

  test('credit limit alone still behaves the same (only the credit problem; warn and block unchanged)', async () => {
    const c = await fx.customer(admin);
    expectStatus(await admin.put(`/customers/${c.id}`, { name: c.name, creditLimitType: 'amount', creditLimitValue: 5 }), 200, 'limit');
    let r = await staff.post('/invoices', draft(c, ['Candy']));
    assert.equal(r.status, 409);
    assert.deepEqual(r.body.problems.map((p) => p.rule), ['credit_limit']);
    assert.equal(r.body.canRequestApproval, true);
    await setRules('approval', 'warn');
    try {
      r = await staff.post('/invoices', draft(c, ['Candy']));
      assert.equal(r.body.needsAcknowledge, true);
      expectStatus(await staff.post('/invoices', draft(c, ['Candy'], { acknowledge: ['credit_limit'] })), 201, 'warn ack');
      await setRules('approval', 'block');
      r = await staff.post('/invoices', draft(c, ['Candy']));
      assert.equal(r.body.blocked, true);
      assert.match(r.body.message, /change the invoice or the customer's limit/);
    } finally {
      await setRules('approval');
    }
  });
});

describe('extra probes', () => {
  test('a fully paid invoice is still checked for licences (unlike the credit limit)', async () => {
    const c = await fx.customer(admin);
    const r = await staff.post('/invoices', draft(c, ['Vape'], { payment: { cash: 10 } }));
    assert.equal(r.status, 409);
    assert.deepEqual(r.body.problems.map((p) => p.rule), ['licence']);
  });

  test('a settings editor can load the category checklist for the licence type form', async () => {
    const settingsEditor = await fx.staff(admin, srv.url, { settings: { view: true, edit: true } });
    const r = await settingsEditor.get('/categories/options');
    assert.equal(r.status, 200, `GET /categories/options for a settings editor: ${r.status} ${r.message}`);
  });
});

describe('round 2: probing the fixes', () => {
  test('B1: moving a walk-in invoice onto an unlicensed saved customer: the approval can be asked and used', async () => {
    const b = await fx.customer(admin);
    const inv = expectStatus(await admin.post('/invoices', draft(null, ['Vape'], { override: { rules: ['licence'], reason: 'walk-in ok' } })), 201, 'walk-in').data;
    const body = draft(b, ['Vape']);
    const r = await staff.put(`/invoices/${inv.id}`, body);
    assert.equal(r.status, 409);
    assert.equal(r.body.canRequestApproval, true);
    const ask = await staff.post('/invoices/rule-approvals', { ...body, invoiceId: inv.id });
    assert.equal(ask.status, 201, `${ask.status} ${ask.message}`);
    expectStatus(await admin.post(`/rule-approvals/${ask.data.id}/decide`, { approve: true }), 200, 'approve');
    expectStatus(await staff.put(`/invoices/${inv.id}`, { ...body, approvalId: ask.data.id }), 200, 'moved');
  });

  test('B1: same customer, no new licensed product: still "needs no admin approval"; moving to a licensed customer too', async () => {
    const a = await fx.customer(admin);
    const b = await fx.customer(admin);
    await setLic(a, [lic('Tobacco', 'T-A')]);
    await setLic(b, [lic('Tobacco', 'T-B')]);
    const inv = expectStatus(await staff.post('/invoices', draft(a, ['Cigarettes'])), 201, 'made').data;
    await setLic(a, []); // licence gone since
    let ask = await staff.post('/invoices/rule-approvals', { ...draft(a, [line('Cigarettes', { quantity: 5 })]), invoiceId: inv.id });
    assert.equal(ask.status, 422, 'kept line: nothing to approve');
    ask = await staff.post('/invoices/rule-approvals', { ...draft(b, ['Cigarettes']), invoiceId: inv.id });
    assert.equal(ask.status, 422, 'B is licensed');
    // the approval's problems list every line for the new customer (what the admin sees)
    const c = await fx.customer(admin);
    const ask2 = expectStatus(await staff.post('/invoices/rule-approvals', { ...draft(c, ['Cigarettes', 'Vape']), invoiceId: inv.id }), 201, 'ask').data;
    const a2 = (await admin.get(`/rule-approvals/${ask2.id}`)).data;
    assert.deepEqual(a2.problems[0].details.lines.map((l) => l.line), [1, 2]);
  });

  test('B2: soonest first, then expired (most recent first); counts are not capped at 50', async () => {
    const before = (await admin.get('/dashboard')).data.licencesExpiring;
    const many = await fx.customer(admin, { name: 'QA Many Old' });
    const olds = [];
    for (let i = 0; i < 55; i++) {
      const c = await fx.customer(admin, { name: `QA R2 Old ${String(i).padStart(2, '0')}` });
      olds.push(c);
      await setLic(c, [lic('Vape', `R2-OLD-${i}`, daysAgo(500 + i))]);
    }
    await setLic(many, [lic('Tobacco', 'R2-SOON-2', daysAgo(-2)), lic('Vape', 'R2-SOON-0', today())]);
    const d = (await admin.get('/dashboard')).data.licencesExpiring;
    assert.equal(d.list.length, 50);
    assert.equal(d.total, before.total + 57);
    assert.equal(d.expired, before.expired + 55);
    assert.equal(d.list[0].licenceNumber, 'R2-SOON-0');
    assert.equal(d.list[0].daysLeft, 0);
    assert.equal(d.list[0].expired, false);
    assert.equal(d.list[1].licenceNumber, 'R2-SOON-2');
    assert.equal(d.list[1].daysLeft, 2);
    // not expired ones first, ascending; then expired ones, most recent first
    const firstExpired = d.list.findIndex((l) => l.expired);
    assert.ok(d.list.slice(0, firstExpired).every((l, i, a) => !l.expired && (i === 0 || a[i - 1].expiryDate <= l.expiryDate)));
    assert.ok(d.list.slice(firstExpired).every((l, i, a) => l.expired && (i === 0 || a[i - 1].expiryDate >= l.expiryDate)));
    for (const c of olds) await setLic(c, []);
    await setLic(many, []);
  });

  test('B3: renewals: a newer licence (or one that never expires) hides the old; a newer one also running out is listed once', async () => {
    const c1 = await fx.customer(admin, { name: 'QA R2 Renew Forever' });
    await setLic(c1, [lic('Tobacco', 'RF-OLD', daysAgo(5)), lic('Tobacco', 'RF-NEW')]);
    const c2 = await fx.customer(admin, { name: 'QA R2 Renew Soon' });
    await setLic(c2, [lic('Tobacco', 'RS-OLD', daysAgo(5)), lic('Tobacco', 'RS-NEW', daysAgo(-10)), lic('Vape', 'RS-VAPE', daysAgo(2))]);
    const list = (await admin.get('/dashboard')).data.licencesExpiring.list;
    assert.deepEqual(list.filter((l) => l.customerName === 'QA R2 Renew Forever'), []);
    const mine = list.filter((l) => l.customerName === 'QA R2 Renew Soon').map((l) => [l.licenceType, l.licenceNumber, l.expired]);
    assert.deepEqual(mine, [['QA Tobacco Licence', 'RS-NEW', false], ['QA Vape Permit', 'RS-VAPE', true]]);
  });

  test('B3: the expiry warning days still bound the list', async () => {
    const c = await fx.customer(admin, { name: 'QA R2 Window' });
    await setLic(c, [lic('Tobacco', 'W-IN', daysAgo(-30)), lic('Vape', 'W-OUT', daysAgo(-31))]);
    let list = (await admin.get('/dashboard')).data.licencesExpiring.list.filter((l) => l.customerName === 'QA R2 Window');
    assert.deepEqual(list.map((l) => l.licenceNumber), ['W-IN']);
    await admin.put('/settings/sales-rules', { expiryWarningDays: 31 });
    try {
      list = (await admin.get('/dashboard')).data.licencesExpiring.list.filter((l) => l.customerName === 'QA R2 Window');
      assert.deepEqual(list.map((l) => l.licenceNumber), ['W-IN', 'W-OUT']);
    } finally {
      await admin.put('/settings/sales-rules', { expiryWarningDays: 30 });
    }
  });

  test('B4: approval names: a saved customer from the customer row (credit-limit only too)', async () => {
    const c = await fx.customer(admin, { name: 'QA R2 Credit Only' });
    expectStatus(await admin.put(`/customers/${c.id}`, { name: c.name, creditLimitType: 'amount', creditLimitValue: 5 }), 200, 'limit');
    const ask = expectStatus(await staff.post('/invoices/rule-approvals', draft(c, ['Candy'])), 201, 'ask').data;
    const a = (await admin.get('/rule-approvals')).data.find((x) => x.id === ask.id);
    assert.equal(a.customerName, 'QA R2 Credit Only');
    const mine = (await staff.get(`/rule-approvals/${ask.id}`)).data;
    assert.equal(mine.customerName, 'QA R2 Credit Only');
  });

  test('B7: Sales Rules: fields left out keep their value; empty / null / non-numbers refused', async () => {
    await setRules('warn', 'block', { expiryWarningDays: 12, approvalMinutes: 90 });
    try {
      let s = expectStatus(await admin.put('/settings/sales-rules', { licenceMode: 'approval' }), 200, 'only licence').data;
      assert.deepEqual([s.creditLimitMode, s.licenceMode, s.expiryWarningDays, s.approvalMinutes], ['block', 'approval', 12, 90]);
      s = expectStatus(await admin.put('/settings/sales-rules', { creditLimitMode: 'warn' }), 200, 'only credit').data;
      assert.deepEqual([s.creditLimitMode, s.licenceMode, s.expiryWarningDays, s.approvalMinutes], ['warn', 'approval', 12, 90]);
      const bads = [{ expiryWarningDays: '' }, { expiryWarningDays: '  ' }, { expiryWarningDays: null }, { expiryWarningDays: 'abc' },
        { approvalMinutes: '' }, { approvalMinutes: null }, { expiryWarningDays: 2.5 }, { licenceMode: '' }];
      for (const bad of bads) {
        const r = await admin.put('/settings/sales-rules', bad);
        assert.equal(r.status, 422, `${JSON.stringify(bad)} gave ${r.status}`);
      }
      const r = await admin.put('/settings/sales-rules', { expiryWarningDays: '' });
      assert.match(JSON.stringify(r.body.errors), /Enter the number of days/);
      expectStatus(await admin.put('/settings/sales-rules', { expiryWarningDays: '7' }), 200, 'numeric string');
      s = (await admin.get('/settings/sales-rules')).data;
      assert.deepEqual([s.creditLimitMode, s.licenceMode, s.expiryWarningDays, s.approvalMinutes], ['warn', 'approval', 7, 90]);
      expectStatus(await admin.put('/settings/sales-rules', {}), 200, 'empty body changes nothing');
      assert.deepEqual((await admin.get('/settings/sales-rules')).data, s);
    } finally {
      await setRules('approval');
    }
  });

  test('B8: settings editors read the category options; settings viewers still cannot', async () => {
    const viewer = await fx.staff(admin, srv.url, { settings: { view: true } });
    assert.equal((await viewer.get('/categories/options')).status, 403);
    const editor = await fx.staff(admin, srv.url, { settings: { view: true, edit: true } });
    const opts = expectStatus(await editor.get('/categories/options'), 200, 'editor').data;
    assert.ok(opts.some((c) => c.id === CAT.Cigarettes.id));
    assert.equal((await editor.get('/categories')).status, 403, 'the full category list stays closed');
  });
});
