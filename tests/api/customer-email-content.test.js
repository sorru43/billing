// Customer emails, 11 December (REQ-19.07 to REQ-19.11): what the automatic email sends (amounts only, or
// the invoice / quotation itself with its PDF), the wait before sending as a setting, the email log, the
// note on a save when the customer gets no email, and a Gmail account saved in Settings as the sender.
// Own database billing_autotest_customer_email_content (port 3799). Two fake mail servers: the server's
// own (SMTP_* in .env) and one standing in for Gmail (GMAIL_SMTP_*), so each test sees which one sent.
import { test, before, after, describe } from 'node:test';
import assert from 'node:assert/strict';
import { startServer, Api, ADMIN, expectStatus, today } from '../lib/harness.js';
import * as fx from '../lib/fixtures.js';
import { fakeSmtp, smtpEnv, plainText, attachmentBytes } from '../lib/smtp.js';

const DELAY_SECONDS = 2;
const APP_PASSWORD = 'abcdefghijklmnop';

let server; // the server's own mail server
let gmail; // stands in for smtp.gmail.com
let srv;
let admin;
let prod;

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
async function until(check, what, ms = 10000) {
  for (const end = Date.now() + ms; ;) {
    const v = await check();
    if (v) return v;
    if (Date.now() > end) throw new Error(`timed out waiting for ${what}`);
    await sleep(50);
  }
}

let seq = 0;
const customer = async (extra = {}) => {
  seq += 1;
  return expectStatus(await admin.post('/customers', { name: `Content Customer ${seq}`, email: `cc${seq}@customers.test`, ...extra }), 201, 'customer').data;
};
const bill = (c, amount) => ({
  invoiceDate: today(), customerName: c.name, customerId: c.id, priceLevel: 'selling',
  items: [{ productId: prod.id, quantity: 1, rate: amount }], payment: { isNotPaid: true },
});
const quote = (c, amount) => ({
  quoteDate: today(), customerName: c ? c.name : 'Walk-in Quote', customerId: c ? c.id : null, priceLevel: 'selling',
  items: [{ productId: prod.id, quantity: 1, rate: amount }],
});
const rows = async (c) => (await srv.db.query(`SELECT * FROM customer_balance_emails WHERE customer_id = $1 ORDER BY created_at, id`, [c.id])).rows;
const parse = (raw) => ({
  raw,
  from: raw.match(/^From: (.*)$/m)?.[1],
  subject: raw.match(/^Subject: (.*)$/m)?.[1],
  text: plainText(raw),
});
const mailsTo = (box, address) => box.mails.filter((m) => m.includes(`\nTo: ${address}\n`)).map(parse);
async function deliver(c) {
  await srv.db.query(`UPDATE customer_balance_emails SET send_after = now() WHERE customer_id = $1 AND status = 'pending'`, [c.id]);
  await until(async () => !(await rows(c)).some((r) => r.status === 'pending' || r.status === 'sending'), 'the email job');
}
async function told(c, step, box = server) {
  const before = mailsTo(box, c.email).length;
  const out = await step();
  await deliver(c);
  const mails = mailsTo(box, c.email);
  assert.equal(mails.length, before + 1, 'one email');
  return { mail: mails.at(-1), out };
}
const settings = (body) => admin.put('/settings/email', body);

before(async () => {
  server = await fakeSmtp();
  gmail = await fakeSmtp();
  srv = await startServer({
    name: 'billing_autotest_customer_email_content',
    port: 3799,
    env: {
      ...smtpEnv(server), BALANCE_EMAIL_DELAY_SECONDS: String(DELAY_SECONDS),
      GMAIL_SMTP_HOST: '127.0.0.1', GMAIL_SMTP_PORT: String(gmail.port), GMAIL_SMTP_SECURE: 'false',
    },
  });
  admin = await new Api(srv.url).login(ADMIN.email, ADMIN.password);
  prod = await fx.product(admin, { name: 'Content Widget', quantity: 100000 });
  expectStatus(await settings({ customerBalanceEmails: true }), 200, 'switch on');
});
after(async () => {
  await srv?.stop();
  server?.server.close();
  gmail?.server.close();
});

describe('what the email sends (REQ-19.07)', () => {
  test('starts as Balance only: no invoice number, no PDF, and a quotation is not emailed', async () => {
    assert.equal(expectStatus(await admin.get('/settings/email'), 200).data.emailContent, 'balance');
    const c = await customer();
    const { mail, out } = await told(c, async () => expectStatus(await admin.post('/invoices', bill(c, 40)), 201).data);
    assert.ok(!mail.raw.includes(out.invoiceNumber), 'no invoice number');
    assert.doesNotMatch(mail.raw, /application\/pdf/i);
    expectStatus(await admin.post('/quotations', quote(c, 25)), 201);
    assert.equal((await rows(c)).filter((r) => r.status === 'pending').length, 0, 'no quotation email queued');
  });

  test('The whole invoice or quote: a new bill names its number and attaches its PDF', async () => {
    expectStatus(await settings({ emailContent: 'document' }), 200);
    const c = await customer();
    const { mail, out } = await told(c, async () => expectStatus(await admin.post('/invoices', bill(c, 55)), 201).data);
    assert.match(mail.subject, new RegExp(`^Invoice ${out.invoiceNumber} from `));
    assert.match(mail.text, new RegExp(`Invoice ${out.invoiceNumber}, today's bill \\$55\\.00\\.`));
    const pdf = attachmentBytes(mail.raw, new RegExp(`${out.invoiceNumber}\\.pdf`));
    assert.ok(pdf && pdf.subarray(0, 5).toString() === '%PDF-', 'the invoice PDF is attached');
  });

  test('two bills in one email attach both; a bill cancelled before the send is left out', async () => {
    const c = await customer();
    const before = mailsTo(server, c.email).length;
    const a = expectStatus(await admin.post('/invoices', bill(c, 10)), 201).data;
    const b = expectStatus(await admin.post('/invoices', bill(c, 20)), 201).data;
    const x = expectStatus(await admin.post('/invoices', bill(c, 30)), 201).data;
    expectStatus(await admin.post(`/invoices/${x.id}/cancel`, { reason: 'typed twice' }), 200, 'cancel');
    await deliver(c);
    const mail = mailsTo(server, c.email).slice(before);
    assert.equal(mail.length, 1);
    assert.ok(attachmentBytes(mail[0].raw, new RegExp(`${a.invoiceNumber}\\.pdf`)));
    assert.ok(attachmentBytes(mail[0].raw, new RegExp(`${b.invoiceNumber}\\.pdf`)));
    assert.ok(!mail[0].raw.includes(`${x.invoiceNumber}.pdf`), 'the cancelled bill is not attached');
    assert.match(mail[0].text, /Total owed \$30\.00\./);
  });

  test('a quotation for a customer is emailed with its PDF and no balance line; one with no customer is not', async () => {
    const c = await customer();
    const { mail, out } = await told(c, async () => expectStatus(await admin.post('/quotations', quote(c, 25)), 201).data);
    assert.match(mail.subject, new RegExp(`^Quotation ${out.quoteNumber} from `));
    assert.match(mail.text, new RegExp(`Quotation ${out.quoteNumber} \\$25\\.00`));
    assert.doesNotMatch(mail.text, /owed|Credit balance/);
    const pdf = attachmentBytes(mail.raw, new RegExp(`${out.quoteNumber}\\.pdf`));
    assert.ok(pdf && pdf.subarray(0, 5).toString() === '%PDF-', 'the quotation PDF is attached');
    const mails = server.mails.length;
    expectStatus(await admin.post('/quotations', quote(null, 25)), 201);
    await sleep(DELAY_SECONDS * 1000 + 500);
    assert.equal(server.mails.length, mails, 'no email for a quotation with no customer');
  });

  test('a quotation deleted before the send is not emailed', async () => {
    const c = await customer();
    const q = expectStatus(await admin.post('/quotations', quote(c, 12)), 201).data;
    expectStatus(await admin.del(`/quotations/${q.id}`), 200);
    await deliver(c);
    assert.equal(mailsTo(server, c.email).length, 0);
    assert.equal((await rows(c)).at(-1).status, 'skipped');
  });

  test('back to Balance only: a quotation is not emailed and a bill carries no PDF', async () => {
    expectStatus(await settings({ emailContent: 'balance' }), 200);
    const c = await customer();
    expectStatus(await admin.post('/quotations', quote(c, 12)), 201);
    assert.equal((await rows(c)).length, 0);
    const { mail } = await told(c, async () => expectStatus(await admin.post('/invoices', bill(c, 9)), 201).data);
    assert.doesNotMatch(mail.raw, /application\/pdf/i);
  });

  test('refuses an unknown choice', async () => {
    assert.equal((await settings({ emailContent: 'everything' })).status, 422);
  });
});

describe('the wait before sending (REQ-19.08)', () => {
  test('is one of the listed steps, from right away to an hour, and a new email waits that long', async () => {
    for (const bad of [-1, 45, 3601, 2.5, 'soon']) assert.equal((await settings({ delaySeconds: bad })).status, 422, `refuses ${bad}`);
    const saved = expectStatus(await settings({ delaySeconds: 300 }), 200).data;
    assert.equal(saved.delaySeconds, 300);
    const c = await customer();
    expectStatus(await admin.post('/invoices', bill(c, 14)), 201);
    const [row] = await rows(c);
    const wait = (new Date(row.send_after) - new Date(row.created_at)) / 1000;
    assert.ok(wait > 290 && wait < 310, `waits 5 minutes (${wait} s)`);
    await deliver(c);
  });

  test('right away: a new bill is due at once, and each change goes in an email of its own', async () => {
    expectStatus(await settings({ delaySeconds: 0 }), 200);
    const c = await customer();
    expectStatus(await admin.post('/invoices', bill(c, 14)), 201);
    const [row] = await rows(c);
    assert.ok(new Date(row.send_after) - new Date(row.created_at) < 1000, 'due as soon as it is queued');
    await deliver(c);
    expectStatus(await settings({ delaySeconds: 300 }), 200);
  });

  test('a wait saved in minutes before the shorter steps came in is still kept', async () => {
    await srv.db.query(`UPDATE settings SET value = value - 'delaySeconds' || '{"delayMinutes": 10}' WHERE key = 'email'`);
    assert.equal((await admin.get('/settings/email')).data.delaySeconds, 600);
    const s = expectStatus(await settings({ delaySeconds: 300 }), 200).data;
    assert.equal(s.delaySeconds, 300);
    assert.equal((await srv.db.query(`SELECT value ? 'delayMinutes' AS old FROM settings WHERE key = 'email'`)).rows[0].old, false, 'the old field is dropped');
  });

  test('saving one email setting keeps the others', async () => {
    expectStatus(await settings({ emailContent: 'document' }), 200);
    const s = expectStatus(await settings({ customerBalanceEmails: true }), 200).data;
    assert.deepEqual([s.customerBalanceEmails, s.emailContent, s.delaySeconds], [true, 'document', 300]);
    assert.equal((await settings({})).status, 422, 'nothing to save');
    expectStatus(await settings({ emailContent: 'balance' }), 200);
  });
});

describe('the save says when no email will go (REQ-19.10)', () => {
  test('a customer with no email address, or turned off, is named on the invoice and quotation saves', async () => {
    const none = await customer({ email: '' });
    const inv = await admin.post('/invoices', bill(none, 5));
    assert.match(inv.message, /No email sent: this customer has no email address/);
    const off = await customer({ balanceEmails: false });
    const off2 = await admin.get(`/customers/${off.id}`);
    if (off2.data.balanceEmails !== false) {
      expectStatus(await admin.put(`/customers/${off.id}`, { ...off2.data, name: off.name, balanceEmails: false }), 200, 'turn off');
    }
    assert.match((await admin.post('/invoices', bill(off, 5))).message, /No email sent: this customer is turned off for automatic emails/);
    // a quotation only when the email sends whole documents
    assert.doesNotMatch((await admin.post('/quotations', quote(none, 5))).message, /No email sent/);
    expectStatus(await settings({ emailContent: 'document' }), 200);
    assert.match((await admin.post('/quotations', quote(none, 5))).message, /No email sent: this customer has no email address/);
    expectStatus(await settings({ emailContent: 'balance' }), 200);
    // a customer who will get one: nothing added
    const yes = await customer();
    assert.doesNotMatch((await admin.post('/invoices', bill(yes, 5))).message, /No email/);
    // the switch off: nothing said
    expectStatus(await settings({ customerBalanceEmails: false }), 200);
    assert.doesNotMatch((await admin.post('/invoices', bill(none, 5))).message, /No email/);
    expectStatus(await settings({ customerBalanceEmails: true }), 200);
  });
});

describe('the email log (REQ-19.09)', () => {
  test('lists the latest emails with their status, address and reason; Settings view only', async () => {
    const { emails: log, pagination } = expectStatus(await admin.get('/settings/email/log', { limit: 50 }), 200).data;
    assert.ok(log.length >= 5);
    assert.equal(pagination.total >= log.length, true);
    const sent = log.find((e) => e.status === 'sent');
    assert.ok(sent.to.endsWith('@customers.test') && sent.subject && sent.sentAt && sent.customerName);
    const skipped = log.find((e) => e.status === 'skipped');
    assert.match(skipped.note, /\w/);
    const times = log.map((e) => new Date(e.queuedAt).getTime());
    assert.deepEqual(times, [...times].sort((a, b) => b - a), 'newest first');
    // a page at a time, and searched by address
    const second = expectStatus(await admin.get('/settings/email/log', { limit: 2, page: 2 }), 200).data;
    assert.deepEqual(second.emails.map((e) => e.id), log.slice(2, 4).map((e) => e.id));
    const found = expectStatus(await admin.get('/settings/email/log', { search: sent.to, limit: 100 }), 200).data.emails;
    assert.ok(found.some((e) => e.id === sent.id) && found.every((e) => e.to === sent.to));
    assert.equal((await admin.get('/settings/email/log', { search: 'no-such-%_address' })).data.pagination.total, 0);
    const none = await fx.staff(admin, srv.url, { customers: { view: true } });
    assert.equal((await none.get('/settings/email/log')).status, 403);
    const viewer = await fx.staff(admin, srv.url, { settings: { view: true } });
    expectStatus(await viewer.get('/settings/email/log'), 200);
  });
});

describe('the Email button follows "What the email sends" (REQ-19.12)', () => {
  const pdfIn = (raw) => /application\/pdf/.test(raw);
  const sentTo = async (address, step) => {
    const before = mailsTo(server, address).length;
    const out = await step();
    const mails = await until(() => (mailsTo(server, address).length > before ? mailsTo(server, address) : null), 'the email');
    return { mail: mails.at(-1), out };
  };

  test('Balance only: an invoice sends what the customer owes and no PDF', async () => {
    expectStatus(await settings({ emailContent: 'balance' }), 200);
    const c = await customer();
    expectStatus(await admin.post('/invoices', bill(c, 30)), 201);
    const inv = expectStatus(await admin.post('/invoices', bill(c, 14)), 201).data;
    assert.equal((await admin.get(`/invoices/${inv.id}/email`)).data.sends, 'balance');
    const { mail, out } = await sentTo('button1@office.test', () => admin.post(`/invoices/${inv.id}/email`, { to: 'button1@office.test' }));
    assert.equal(out.message, 'Balance emailed to button1@office.test');
    assert.match(mail.text, /Bill \$14\.00\. Balance owed \$44\.00\./);
    assert.doesNotMatch(mail.text, new RegExp(inv.invoiceNumber));
    assert.equal(pdfIn(mail.raw), false, 'no PDF');
  });

  test('Balance only: a quotation sends the balance, and stays a draft since the quotation was not sent', async () => {
    const c = await customer();
    expectStatus(await admin.post('/invoices', bill(c, 25)), 201);
    const q = expectStatus(await admin.post('/quotations', quote(c, 90)), 201).data;
    assert.equal((await admin.get(`/quotations/${q.id}/email`)).data.sends, 'balance');
    const { mail, out } = await sentTo('button2@office.test', () => admin.post(`/quotations/${q.id}/email`, { to: 'button2@office.test' }));
    assert.equal(out.message, 'Balance emailed to button2@office.test');
    assert.match(mail.text, /Balance owed \$25\.00\./);
    assert.equal(pdfIn(mail.raw), false, 'no PDF');
    assert.equal((await admin.get(`/quotations/${q.id}`)).data.status, 'draft');
  });

  test('Balance only: a walk-in sale has no balance to tell, so its PDF goes', async () => {
    const inv = await fx.invoice(admin, { walkInName: 'Walk-in Button', product: prod, amount: 12, payment: { cash: 12 } });
    assert.equal((await admin.get(`/invoices/${inv.id}/email`)).data.sends, 'document');
    const { mail, out } = await sentTo('button3@office.test', () => admin.post(`/invoices/${inv.id}/email`, { to: 'button3@office.test' }));
    assert.equal(out.message, 'Invoice emailed to button3@office.test');
    assert.equal(pdfIn(mail.raw), true);
  });

  test('The whole invoice or quote: the button sends the PDF, and a draft quotation is marked sent', async () => {
    expectStatus(await settings({ emailContent: 'document' }), 200);
    const c = await customer();
    const inv = expectStatus(await admin.post('/invoices', bill(c, 14)), 201).data;
    assert.equal((await admin.get(`/invoices/${inv.id}/email`)).data.sends, 'document');
    const { mail } = await sentTo('button4@office.test', () => admin.post(`/invoices/${inv.id}/email`, { to: 'button4@office.test' }));
    assert.equal(pdfIn(mail.raw), true);
    const q = expectStatus(await admin.post('/quotations', quote(c, 90)), 201).data;
    const sent = await sentTo('button5@office.test', () => admin.post(`/quotations/${q.id}/email`, { to: 'button5@office.test' }));
    assert.equal(pdfIn(sent.mail.raw), true);
    assert.equal((await admin.get(`/quotations/${q.id}`)).data.status, 'sent');
    expectStatus(await settings({ emailContent: 'balance' }), 200);
  });
});

describe('Send emails from: a Gmail account saved in Settings (REQ-19.11)', () => {
  test('takes only a Gmail address and a 16-letter app password, and checks the login before saving', async () => {
    const bad = [
      [{ gmail: 'shop@wise.test', appPassword: APP_PASSWORD }, /Gmail address/],
      [{ gmail: 'shop.owner@gmail.com', appPassword: 'short' }, /16-letter app password/],
      [{ gmail: 'shop.owner@gmail.com' }, /16-letter app password/],
    ];
    for (const [body, msg] of bad) {
      const r = await admin.put('/settings/email/sender', body);
      assert.equal(r.status, 422);
      assert.match(JSON.stringify([r.message, r.body?.errors]), msg);
    }
    gmail.badLogin = true;
    const refused = await admin.put('/settings/email/sender', { gmail: 'shop.owner@gmail.com', appPassword: APP_PASSWORD });
    gmail.badLogin = false;
    assert.equal(refused.status, 422);
    assert.match(refused.message, /Gmail did not accept this address and app password/);
    assert.equal(expectStatus(await admin.get('/settings/email'), 200).data.sender.gmail, '', 'nothing saved');
  });

  test('once saved, customer emails go from the Gmail account; the password is never sent back', async () => {
    const saved = expectStatus(await admin.put('/settings/email/sender', { gmail: 'Shop.Owner@gmail.com', appPassword: 'abcd efgh ijkl mnop' }), 200);
    assert.equal(saved.message, 'Emails now go from shop.owner@gmail.com');
    assert.deepEqual(saved.data.sender, { gmail: 'shop.owner@gmail.com', passwordSaved: true, serverAddress: 'qa@test.local' });
    const raw = JSON.stringify(expectStatus(await admin.get('/settings/email'), 200).data);
    assert.ok(!raw.includes(APP_PASSWORD) && !/senderPasswordEnc/.test(raw), 'no password in the answer');
    const stored = (await srv.db.query(`SELECT value FROM settings WHERE key = 'email'`)).rows[0].value;
    assert.ok(stored.senderPasswordEnc && !JSON.stringify(stored).includes(APP_PASSWORD), 'kept encrypted');
    const c = await customer();
    const { mail } = await told(c, async () => expectStatus(await admin.post('/invoices', bill(c, 8)), 201).data, gmail);
    assert.match(mail.from, /shop\.owner@gmail\.com/);
    // the same address with no password keeps the saved one
    expectStatus(await admin.put('/settings/email/sender', { gmail: 'shop.owner@gmail.com' }), 200);
    assert.equal(expectStatus(await admin.get('/settings/email'), 200).data.sender.passwordSaved, true);
  });

  test('a test email goes from the account in use', async () => {
    const before = gmail.mails.length;
    const r = expectStatus(await admin.post('/settings/email/test', { to: 'owner@shop.test' }), 200);
    assert.match(r.message, /Test email sent to owner@shop\.test from shop\.owner@gmail\.com/);
    assert.equal(gmail.mails.length, before + 1);
    assert.equal((await admin.post('/settings/email/test', { to: 'not-an-address' })).status, 422);
  });

  test('removing it sends from the server account again; only Settings edit may change it', async () => {
    const viewer = await fx.staff(admin, srv.url, { settings: { view: true } });
    assert.equal((await viewer.put('/settings/email/sender', { gmail: 'x.y@gmail.com', appPassword: APP_PASSWORD })).status, 403);
    assert.equal((await viewer.del('/settings/email/sender')).status, 403);
    assert.equal((await viewer.post('/settings/email/test', { to: 'owner@shop.test' })).status, 403);
    const r = expectStatus(await admin.del('/settings/email/sender'), 200);
    assert.match(r.message, /emails go from qa@test\.local again/);
    assert.deepEqual(r.data.sender, { gmail: '', passwordSaved: false, serverAddress: 'qa@test.local' });
    const c = await customer();
    await told(c, async () => expectStatus(await admin.post('/invoices', bill(c, 6)), 201).data, server);
    const s = expectStatus(await admin.get('/settings/email'), 200).data;
    assert.equal(s.customerBalanceEmails, true, 'the other settings are kept');
  });
});
