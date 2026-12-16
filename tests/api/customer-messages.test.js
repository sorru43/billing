// Customer Messages, 17 December (REQ-21.01 to REQ-21.07): an email sent by hand to every customer it applies
// to, or the ones ticked: what they owe as of a day, or that it has been a while since they last bought.
import { test, before, after, describe } from 'node:test';
import assert from 'node:assert/strict';
import { startServer, Api, ADMIN, expectStatus, today, daysAgo } from '../lib/harness.js';
import * as fx from '../lib/fixtures.js';
import { fakeSmtp, smtpEnv, plainText } from '../lib/smtp.js';

let box;
let srv;
let admin;
let prod;
let company;

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
async function until(check, what, ms = 20000) {
  for (const end = Date.now() + ms; ;) {
    const v = await check();
    if (v) return v;
    if (Date.now() > end) throw new Error(`timed out waiting for ${what}`);
    await sleep(100);
  }
}

let seq = 0;
const customer = async (extra = {}) => {
  seq += 1;
  return expectStatus(await admin.post('/customers', { name: `Message Customer ${seq}`, email: `mc${seq}@customers.test`, ...extra }), 201, 'customer').data;
};
const bill = async (c, amount, invoiceDate = today(), payment = { isNotPaid: true }) => expectStatus(await admin.post('/invoices', {
  invoiceDate, customerName: c.name, customerId: c.id, priceLevel: 'selling',
  items: [{ productId: prod.id, quantity: 1, rate: amount }], payment,
}), 201, 'invoice').data;
const mailsTo = (address) => box.mails.filter((m) => m.includes(`\nTo: ${address}\n`)).map((raw) => ({
  raw, subject: raw.match(/^Subject: (.*)$/m)?.[1], text: plainText(raw),
}));
const recipients = async (q) => expectStatus(await admin.get('/customer-messages/recipients', q), 200).data.customers;
const row = (list, c) => list.find((x) => x.id === c.id);
const balanceText = { subject: 'Your balance with {company}', body: 'Hello {name},\n\nAs of {date}, you owe {balance}.' };
const dayText = (d) => new Date(`${d}T00:00:00Z`).toLocaleDateString('en-GB', { day: '2-digit', month: 'short', year: 'numeric', timeZone: 'UTC' });

before(async () => {
  box = await fakeSmtp();
  srv = await startServer({ name: 'billing_autotest_customer_messages', port: 3735, env: smtpEnv(box) });
  admin = await new Api(srv.url).login(ADMIN.email, ADMIN.password);
  prod = await fx.product(admin, { name: 'Message Widget', quantity: 100000 });
  company = expectStatus(await admin.get('/settings/company'), 200).data.companyName;
});
after(async () => {
  await srv?.stop();
  box?.server.close();
});

describe('who an unpaid balance message is for (REQ-21.02)', () => {
  test('a customer who owes gets it; one who owes nothing, has no address or is turned off does not, and says why', async () => {
    const owes = await customer();
    await bill(owes, 100);
    const paid = await customer();
    await bill(paid, 40, today(), { cash: 40 });
    const noEmail = await customer({ email: '' });
    await bill(noEmail, 50);
    const off = await customer({ balanceEmails: false });
    await bill(off, 30);
    const list = await recipients({ kind: 'balance' });
    assert.deepEqual(row(list, owes), { id: owes.id, name: owes.name, email: owes.email, balance: 100, lastPurchase: today(), sendable: true, reason: '' });
    assert.deepEqual([row(list, paid).sendable, row(list, paid).reason], [false, 'Owes nothing']);
    assert.deepEqual([row(list, noEmail).sendable, row(list, noEmail).reason], [false, 'No email address']);
    assert.deepEqual([row(list, off).sendable, row(list, off).reason], [false, 'Turned off for emails']);
  });

  test('as of a day: bills dated after it are left out, and a check waiting to clear counts as paid', async () => {
    const c = await customer();
    await bill(c, 40, daysAgo(10));
    await bill(c, 60);
    expectStatus(await admin.post(`/customers/${c.id}/payments`, { amount: 25, paymentMethod: 'check', reference: 'MSG-1' }), 200, 'check');
    assert.equal(row(await recipients({ kind: 'balance' }), c).balance, 75);
    assert.equal(row(await recipients({ kind: 'balance', asOf: daysAgo(5) }), c).balance, 15);
    assert.equal(row(await recipients({ kind: 'balance', asOf: daysAgo(20) }), c).reason, 'Owes nothing');
  });

  test('a date after today, or not a date, is refused', async () => {
    const tomorrow = new Date(Date.now() + 86400000).toLocaleDateString('en-CA');
    assert.equal((await admin.get('/customer-messages/recipients', { kind: 'balance', asOf: tomorrow })).status, 422);
    assert.equal((await admin.get('/customer-messages/recipients', { kind: 'balance', asOf: '2026-02-30' })).status, 422);
    assert.equal((await admin.get('/customer-messages/recipients', { kind: 'soon' })).status, 422);
  });
});

describe('who an "it has been a while" message is for (REQ-21.03)', () => {
  test('a customer whose last bill is older than the days chosen gets it; a recent buyer and one who never bought do not', async () => {
    const away = await customer();
    await bill(away, 20, daysAgo(100), { cash: 20 });
    const recent = await customer();
    await bill(recent, 20, daysAgo(100), { cash: 20 });
    await bill(recent, 20, daysAgo(3), { cash: 20 });
    const never = await customer();
    const list = await recipients({ kind: 'come_back', idleDays: 60 });
    assert.deepEqual([row(list, away).sendable, row(list, away).lastPurchase], [true, daysAgo(100)]);
    assert.deepEqual([row(list, recent).sendable, row(list, recent).reason], [false, 'Bought in the last 60 days']);
    assert.deepEqual([row(list, never).sendable, row(list, never).reason], [false, 'Has never bought']);
    assert.equal(row(await recipients({ kind: 'come_back', idleDays: 120 }), away).reason, 'Bought in the last 120 days');
    assert.equal((await admin.get('/customer-messages/recipients', { kind: 'come_back' })).status, 422, 'the days are needed');
  });
});

describe('sending (REQ-21.01, REQ-21.04, REQ-21.05)', () => {
  test('to all: every customer it applies to gets their own email, with their name and amount filled in', async () => {
    const sendable = (await recipients({ kind: 'balance' })).filter((c) => c.sendable);
    const before = box.mails.length;
    const r = expectStatus(await admin.post('/customer-messages', { kind: 'balance', all: true, ...balanceText }), 201);
    assert.equal(r.data.queued, sendable.length);
    assert.equal(r.message, `${sendable.length} emails on the way`);
    await until(() => box.mails.length >= before + sendable.length, 'every email');
    const c = sendable[0];
    const [mail] = mailsTo(c.email);
    assert.equal(mail.subject, `Your balance with ${company}`);
    assert.match(mail.text, new RegExp(`Hello ${c.name},\\s+As of ${dayText(today())}, you owe \\$${c.balance.toFixed(2)}\\.`));
  });

  test('to the ones ticked: only they get it, and a ticked customer it does not apply to is named in the answer', async () => {
    const owes = await customer();
    await bill(owes, 12.5);
    const quiet = await customer();
    const r = expectStatus(await admin.post('/customer-messages', { kind: 'balance', customerIds: [owes.id, quiet.id], ...balanceText }), 201);
    assert.equal(r.data.queued, 1);
    assert.equal(r.message, `1 email on the way. Not sent to 1: ${quiet.name} (owes nothing)`);
    const [mail] = await until(() => mailsTo(owes.email).length && mailsTo(owes.email), 'the email');
    assert.match(mail.text, /you owe \$12\.50\./);
    assert.equal(mailsTo(quiet.email).length, 0);
    const none = await admin.post('/customer-messages', { kind: 'balance', customerIds: [quiet.id], ...balanceText });
    assert.equal(none.status, 422);
    assert.equal(none.body.message, `No email sent: ${quiet.name} (owes nothing)`);
  });

  test('"it has been a while" fills in the day of the last purchase', async () => {
    const away = await customer();
    await bill(away, 20, daysAgo(200), { cash: 20 });
    expectStatus(await admin.post('/customer-messages', {
      kind: 'come_back', idleDays: 90, customerIds: [away.id], subject: 'We miss you, {name}', body: 'Your last order was on {last_purchase}.',
    }), 201);
    const [mail] = await until(() => mailsTo(away.email).length && mailsTo(away.email), 'the email');
    assert.equal(mail.subject, `We miss you, ${away.name}`);
    assert.match(mail.text, new RegExp(`Your last order was on ${dayText(daysAgo(200))}\\.`));
  });

  test('the preview is the email the first customer gets', async () => {
    const owes = await customer();
    await bill(owes, 7);
    const p = expectStatus(await admin.post('/customer-messages/preview', { kind: 'balance', customerIds: [owes.id], ...balanceText }), 200).data;
    assert.equal(p.customer.id, owes.id);
    assert.equal(p.text, `Hello ${owes.name},\n\nAs of ${dayText(today())}, you owe $7.00.`);
    const nobody = await customer();
    assert.equal(expectStatus(await admin.post('/customer-messages/preview', { kind: 'balance', customerIds: [nobody.id], ...balanceText }), 200).data, null);
  });

  test('a text with a placeholder that does not exist, a balance message without {balance}, or no one chosen is refused', async () => {
    const bad = await admin.post('/customer-messages', { kind: 'balance', all: true, subject: 'Hi', body: 'You owe {balanse}. {balance}' });
    assert.equal(bad.status, 422);
    assert.match(bad.body.errors.body, /\{balanse\} is not one of/);
    const missing = await admin.post('/customer-messages', { kind: 'balance', all: true, subject: 'Hi', body: 'Please pay.' });
    assert.match(missing.body.errors.body, /Keep \{balance\} in the message/);
    const nobody = await admin.post('/customer-messages', { kind: 'balance', ...balanceText });
    assert.equal(nobody.status, 422);
    assert.equal(nobody.body.errors.customerIds, 'Tick at least one customer, or send to all');
  });
});

describe('the monthly breakdown (REQ-21.08)', () => {
  const lastMonth = () => {
    const d = new Date(`${today().slice(0, 7)}-01T00:00:00Z`);
    d.setUTCMonth(d.getUTCMonth() - 1);
    return d.toISOString().slice(0, 7);
  };
  const pay = async (c, amount, paymentDate) =>
    expectStatus(await admin.post(`/customers/${c.id}/payments`, { amount, paymentMethod: 'cash', paymentDate }), 200, 'payment');
  const monthly = { subject: 'Your {month} statement', body: 'Hello {name},\n\n{breakdown}' };

  test("the client's example: each bill and each payment of the month, by day, and the total owed", async () => {
    const m = lastMonth();
    const c = await customer();
    const day = (d) => `${m}-${String(d).padStart(2, '0')}`;
    await bill(c, 200, day(2));
    await bill(c, 100, day(3));
    await pay(c, 150, day(4));
    for (const [d, amount] of [[5, 30], [6, 30], [7, 20], [8, 30]]) await bill(c, amount, day(d));
    await pay(c, 50, day(9));
    await bill(c, 30, day(10));
    await bill(c, 30, day(11));
    await pay(c, 20, day(12));
    const st = row(await recipients({ kind: 'monthly', month: m }), c).statement;
    assert.deepEqual([st.before, st.bills, st.received, st.total], [0, 470, 220, 250]);
    assert.deepEqual(st.lines.map((l) => l.bill || -l.received), [200, 100, -150, 30, 30, 20, 30, -50, 30, 30, -20]);

    expectStatus(await admin.post('/customer-messages', { kind: 'monthly', month: m, customerIds: [c.id], ...monthly }), 201);
    const [mail] = await until(() => mailsTo(c.email).length && mailsTo(c.email), 'the email');
    const name = new Date(`${m}-01T00:00:00Z`).toLocaleDateString('en-US', { month: 'long', year: 'numeric', timeZone: 'UTC' });
    assert.equal(mail.subject, `Your ${name} statement`);
    assert.match(mail.text, /Date\s+Bills\s+Received/);
    assert.match(mail.text, new RegExp(`${dayText(day(4))}\\s+\\$150\\.00`));
    assert.match(mail.text, /This month\s+\$470\.00\s+\$220\.00/);
    assert.match(mail.text, /Total owed: \$250\.00/);
    assert.match(mail.raw, /<table/, 'the html part has the table');
  });

  test('what was owed before the month comes first, and what happened after it is not in the total', async () => {
    const m = lastMonth();
    const c = await customer();
    await bill(c, 40, daysAgo(70));
    await bill(c, 100, `${m}-15`);
    await pay(c, 60, `${m}-20`);
    await bill(c, 25, today());
    await pay(c, 10, today());
    const st = row(await recipients({ kind: 'monthly', month: m }), c).statement;
    assert.deepEqual([st.before, st.bills, st.received, st.total], [40, 100, 60, 80]);
    const now = row(await recipients({ kind: 'monthly' }), c).statement;
    assert.equal(now.total, 95, 'this month ends at what is owed now');
  });

  test('a customer with nothing that month and nothing owed does not get one; a later month or no {breakdown} is refused', async () => {
    const c = await customer();
    assert.equal(row(await recipients({ kind: 'monthly', month: lastMonth() }), c).reason, 'Nothing that month and owes nothing');
    const next = new Date(`${today().slice(0, 7)}-01T00:00:00Z`);
    next.setUTCMonth(next.getUTCMonth() + 1);
    assert.equal((await admin.get('/customer-messages/recipients', { kind: 'monthly', month: next.toISOString().slice(0, 7) })).status, 422);
    const r = await admin.post('/customer-messages', { kind: 'monthly', all: true, subject: 'x', body: 'Hello {name}' });
    assert.match(r.body.errors.body, /Keep \{breakdown\} in the message/);
  });
});

describe('what was sent (REQ-21.06)', () => {
  test('each send is listed with its counts, and its customers with where each email went', async () => {
    const c = await customer();
    await bill(c, 9);
    const r = expectStatus(await admin.post('/customer-messages', { kind: 'balance', customerIds: [c.id], ...balanceText }), 201);
    await until(() => mailsTo(c.email).length, 'the email');
    const list = await until(async () => {
      const b = expectStatus(await admin.get('/customer-messages/batches'), 200).data.batches.find((x) => x.id === r.data.batchId);
      return b?.sent === 1 && b;
    }, 'the counts');
    assert.deepEqual([list.kind, list.asOf, list.total, list.waiting, list.failed], ['balance', today(), 1, 0, 0]);
    const [m] = expectStatus(await admin.get(`/customer-messages/batches/${r.data.batchId}`), 200).data.messages;
    assert.deepEqual([m.customerName, m.to, m.status], [c.name, c.email, 'sent']);
    assert.match(m.body, /you owe \$9\.00\./);
  });

  test('a send the mail server refuses waits and is tried again', async () => {
    const c = await customer();
    await bill(c, 11);
    box.reject = true;
    let r;
    try {
      r = expectStatus(await admin.post('/customer-messages', { kind: 'balance', customerIds: [c.id], ...balanceText }), 201);
      const failed = await until(async () => {
        const [m] = (await admin.get(`/customer-messages/batches/${r.data.batchId}`)).data.messages;
        return m.note && m;
      }, 'the refusal');
      assert.equal(failed.status, 'pending');
      assert.match(failed.note, /try again later/);
    } finally {
      box.reject = false;
    }
    await srv.db.query(`UPDATE customer_messages SET send_after = now() WHERE batch_id = $1`, [r.data.batchId]);
    await until(() => mailsTo(c.email).length, 'the second try');
  });
});

describe('who may (REQ-21.07)', () => {
  test('no role has it until given; view shows the page and the list, create sends', async () => {
    const none = await fx.staff(admin, srv.url, { customers: { view: true } });
    assert.equal((await none.get('/customer-messages/recipients', { kind: 'balance' })).status, 403);
    const viewer = await fx.staff(admin, srv.url, { customer_messages: { view: true } });
    assert.equal((await viewer.get('/customer-messages/recipients', { kind: 'balance' })).status, 200);
    assert.equal((await viewer.get('/customer-messages/batches')).status, 200);
    assert.equal((await viewer.post('/customer-messages', { kind: 'balance', all: true, ...balanceText })).status, 403);
    const sender = await fx.staff(admin, srv.url, { customer_messages: { view: true, create: true } });
    const c = await customer();
    await bill(c, 3);
    assert.equal((await sender.post('/customer-messages', { kind: 'balance', customerIds: [c.id], ...balanceText })).status, 201);
  });
});
