// Customer balance emails (REQ-19.01 to REQ-19.06): the Settings switch and a customer's opt-out, what each
// change tells the customer (amounts only), one email for changes close together, the test address for the
// demo and staging, a failed send tried again and given up, and two senders at once sending once.
// Own databases billing_autotest_balance_email (port 3743) and billing_autotest_balance_email_to (3744).
// The server runs with a 2 second delay; most tests make their email due at once instead of waiting.
import { test, before, after, describe } from 'node:test';
import assert from 'node:assert/strict';
import { startServer, Api, ADMIN, expectStatus, today } from '../lib/harness.js';
import * as fx from '../lib/fixtures.js';
import { fakeSmtp, smtpEnv, plainText } from '../lib/smtp.js';

const DELAY_SECONDS = 2;
const PRODUCT = 'Balance Email Widget';

let smtp;
let srv;
let admin;
let prod;
let mailer; // server/src/balanceEmail.js on this test's database, as a second server process would run it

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
const customer = async (api = admin, extra = {}) => {
  seq += 1;
  return expectStatus(await api.post('/customers', { name: `Balance Customer ${seq}`, email: `c${seq}@customers.test`, ...extra }), 201, 'customer');
};

const bill = (c, amount, extra = {}) => ({
  invoiceDate: today(), customerName: c.name, customerId: c.id, priceLevel: 'selling',
  items: [{ productId: prod.id, quantity: 1, rate: amount }], payment: { isNotPaid: true }, ...extra,
});
const cheque = (amount) => ({ check: amount, checkNumber: '2204' });

const emailRows = async (db, c) =>
  (await db.query(`SELECT * FROM customer_balance_emails WHERE customer_id = $1 ORDER BY created_at, id`, [c.id])).rows;
const parse = (raw) => {
  const text = plainText(raw);
  return {
    raw,
    // the HTML part with its soft line breaks taken out
    flat: raw.replace(/=\n/g, ''),
    to: raw.match(/^To: (.*)$/m)?.[1],
    from: raw.match(/^From: (.*)$/m)?.[1],
    subject: raw.match(/^Subject: (.*)$/m)?.[1],
    text,
    // between the greeting and the company's name
    says: text.split('\n\n')[1],
  };
};
const mailsTo = (box, address) => box.mails.filter((m) => m.includes(`\nTo: ${address}\n`)).map(parse);

// Makes the customer's waiting email due now and waits until the job has dealt with it.
async function deliver(db, c) {
  await db.query(`UPDATE customer_balance_emails SET send_after = now() WHERE customer_id = $1 AND status = 'pending'`, [c.id]);
  await until(async () => !(await emailRows(db, c)).some((r) => r.status === 'pending' || r.status === 'sending'), 'the email job');
}
// The one email this step sent to the customer.
async function told(c, step) {
  const before = mailsTo(smtp, c.email).length;
  await step();
  await deliver(srv.db, c);
  const mails = mailsTo(smtp, c.email);
  assert.equal(mails.length, before + 1, 'one email');
  return mails.at(-1);
}
// The step queues nothing and sends nothing.
async function silent(c, step) {
  const rows = (await emailRows(srv.db, c)).length;
  const mails = mailsTo(smtp, c.email).length;
  await step();
  assert.equal((await emailRows(srv.db, c)).length, rows, 'no email queued');
  assert.equal(mailsTo(smtp, c.email).length, mails, 'no email sent');
}
const amountsOnly = (mail, ...numbers) => {
  for (const part of [mail.subject, mail.text, mail.raw]) {
    for (const n of numbers) assert.ok(!part.includes(n), `no document number ${n}`);
    assert.doesNotMatch(part, /INV_|RET_|PAY_|ADJ_/);
    assert.doesNotMatch(part, /widget/i);
  }
  assert.doesNotMatch(mail.raw, /Content-Disposition: attachment|application\/pdf/i);
};
const switchOn = (on, api = admin) => api.put('/settings/email', { customerBalanceEmails: on });
// a customer who owes one bill and has been told of it
async function owing(amount) {
  const c = (await customer()).data;
  let inv;
  await told(c, async () => { inv = expectStatus(await admin.post('/invoices', bill(c, amount)), 201, 'invoice').data; });
  return { c, inv };
}
const payOnAccount = async (c, amount, method = 'cash') =>
  expectStatus(await admin.post(`/customers/${c.id}/payments`, { amount, paymentMethod: method }), 200, 'payment').data.payment;

before(async () => {
  smtp = await fakeSmtp();
  srv = await startServer({
    name: 'billing_autotest_balance_email', port: 3743, env: { ...smtpEnv(smtp), BALANCE_EMAIL_DELAY_SECONDS: String(DELAY_SECONDS) },
  });
  admin = await new Api(srv.url).login(ADMIN.email, ADMIN.password);
  prod = await fx.product(admin, { name: PRODUCT, quantity: 100000 });
});
after(async () => {
  await mailer?.pool.end();
  await srv?.stop();
  smtp?.server.close();
});

describe('the switch and the opt-out (REQ-19.01)', () => {
  test('is off until turned on: a new bill queues and sends nothing', async () => {
    assert.deepEqual(expectStatus(await admin.get('/settings/email'), 200).data, {
      customerBalanceEmails: false, emailContent: 'balance', delayMinutes: null, defaultDelaySeconds: DELAY_SECONDS, testAddress: null,
      sender: { gmail: '', passwordSaved: false, serverAddress: 'qa@test.local' },
    });
    const c = (await customer()).data;
    await silent(c, async () => expectStatus(await admin.post('/invoices', bill(c, 120)), 201, 'invoice'));
    await sleep(DELAY_SECONDS * 1000 + 800);
    assert.equal(smtp.mails.length, 0);
  });

  test('the setting is read with Settings view and changed with Settings edit, never by staff tied to a location', async () => {
    const none = await fx.staff(admin, srv.url, { customers: { view: true } });
    const viewer = await fx.staff(admin, srv.url, { settings: { view: true } });
    const editor = await fx.staff(admin, srv.url, { settings: { view: true, edit: true } });
    const tied = await fx.staff(admin, srv.url, { settings: { view: true, edit: true } });
    const loc = (await admin.get('/locations/options')).data.find((l) => l.isDefault);
    await srv.db.query(`UPDATE users SET location_id = $1 WHERE username = $2`, [loc.id, tied.username]);

    expectStatus(await none.get('/settings/email'), 403, 'no Settings view');
    expectStatus(await viewer.get('/settings/email'), 200, 'Settings view');
    expectStatus(await switchOn(true, viewer), 403, 'view only');
    const refused = expectStatus(await switchOn(true, tied), 403, 'tied to a location');
    assert.equal(refused.message, 'Only an admin or office staff can change settings');
    assert.equal((await admin.get('/settings/email')).data.customerBalanceEmails, false);

    expectStatus(await editor.put('/settings/email', { customerBalanceEmails: 'yes' }), 422, 'not on or off');
    const on = expectStatus(await switchOn(true, editor), 200, 'Settings edit');
    assert.equal(on.message, 'Customer balance emails turned ON');
    assert.equal(on.data.customerBalanceEmails, true);
    assert.equal(expectStatus(await switchOn(false), 200).message, 'Customer balance emails turned OFF');
    expectStatus(await switchOn(true), 200, 'on for the tests below');
  });

  test('a customer is opted out on their record by whoever may edit customers; a save without the field keeps it', async () => {
    const c = (await customer()).data;
    assert.equal(c.balanceEmails, true);
    const viewer = await fx.staff(admin, srv.url, { customers: { view: true } });
    const editor = await fx.staff(admin, srv.url, { customers: { view: true, edit: true } });
    const record = { name: c.name, email: c.email };
    expectStatus(await viewer.put(`/customers/${c.id}`, { ...record, balanceEmails: false }), 403, 'view only');
    assert.equal((await admin.get(`/customers/${c.id}/balance`)).data.customer.balanceEmails, true);
    assert.equal(expectStatus(await editor.put(`/customers/${c.id}`, { ...record, balanceEmails: false }), 200, 'opt out').data.balanceEmails, false);
    assert.equal(expectStatus(await editor.put(`/customers/${c.id}`, record), 200, 'saved without it').data.balanceEmails, false);
    expectStatus(await editor.put(`/customers/${c.id}`, { ...record, balanceEmails: 'no' }), 422, 'not on or off');
    assert.equal(expectStatus(await editor.put(`/customers/${c.id}`, { ...record, balanceEmails: true }), 200, 'back in').data.balanceEmails, true);
    const out = (await customer(admin, { balanceEmails: false })).data;
    assert.equal(out.balanceEmails, false);
  });

  test('an opted-out customer, one without an email and a walk-in get nothing', async () => {
    const out = (await customer(admin, { balanceEmails: false })).data;
    await silent(out, async () => {
      expectStatus(await admin.post('/invoices', bill(out, 120)), 201, 'invoice');
      await payOnAccount(out, 50);
    });
    const noEmail = (await customer(admin, { email: '' })).data;
    await silent(noEmail, async () => expectStatus(await admin.post('/invoices', bill(noEmail, 120)), 201, 'invoice'));
    const before = (await srv.db.query(`SELECT count(*)::int AS n FROM customer_balance_emails`)).rows[0].n;
    expectStatus(await admin.post('/invoices', { ...bill({ name: 'Walk-in Balance', id: null }, 40), payment: { cash: 40 } }), 201, 'walk-in');
    assert.equal((await srv.db.query(`SELECT count(*)::int AS n FROM customer_balance_emails`)).rows[0].n, before);
  });

  test('opted out, or the switch turned off, while an email waits: it is not sent', async () => {
    const a = (await customer()).data;
    expectStatus(await admin.post('/invoices', bill(a, 120)), 201, 'invoice');
    expectStatus(await admin.put(`/customers/${a.id}`, { name: a.name, email: a.email, balanceEmails: false }), 200, 'opt out');
    await deliver(srv.db, a);
    const [rowA] = await emailRows(srv.db, a);
    assert.deepEqual([rowA.status, rowA.last_error], ['skipped', 'The customer was opted out']);

    const b = (await customer()).data;
    expectStatus(await admin.post('/invoices', bill(b, 120)), 201, 'invoice');
    expectStatus(await switchOn(false), 200);
    await deliver(srv.db, b);
    expectStatus(await switchOn(true), 200);
    const [rowB] = await emailRows(srv.db, b);
    assert.deepEqual([rowB.status, rowB.last_error], ['skipped', 'Balance emails were turned off']);
    assert.equal(mailsTo(smtp, a.email).length + mailsTo(smtp, b.email).length, 0);
  });
});

describe('a new bill (REQ-19.02, REQ-19.03)', () => {
  test('no old balance: today\'s bill only, from the company, with no invoice number, product or PDF', async () => {
    const c = (await customer()).data;
    let inv;
    const mail = await told(c, async () => { inv = expectStatus(await admin.post('/invoices', bill(c, 120)), 201, 'invoice').data; });
    assert.equal(mail.says, "Today's bill $120.00.");
    assert.equal(mail.subject, 'Your balance with Wise Hustlers');
    assert.equal(mail.from, 'Wise Hustlers <qa@test.local>');
    assert.equal(mail.text, `Hello ${c.name},\n\nToday's bill $120.00.\n\nWise Hustlers\n`);
    assert.match(mail.raw, /Content-Type: text\/html/);
    assert.ok(mail.flat.includes(`<p>Hello ${c.name},</p><p>Today&#39;s bill $120.00.</p><p>Wise Hustlers</p>`));
    amountsOnly(mail, inv.invoiceNumber);
    const [row] = await emailRows(srv.db, c);
    assert.deepEqual([row.status, row.attempts, row.recipient, row.sent_to, row.subject], ['sent', 1, c.email, c.email, mail.subject]);
    assert.equal(row.body, mail.text);
  });

  test('an old balance owed: today\'s bill and the total owed', async () => {
    const { c } = await owing(250.5);
    const mail = await told(c, async () => expectStatus(await admin.post('/invoices', bill(c, 1120)), 201, 'invoice'));
    assert.equal(mail.says, "Today's bill $1,120.00. Total owed $1,370.50.");
    assert.equal((await fx.balance(admin, c.id)).balance, 1370.5);
  });

  test('paid at once: the total, marked Paid, and nothing else, by cash or by a cheque still to clear', async () => {
    const { c } = await owing(250);
    const cash = await told(c, async () => expectStatus(await admin.post('/invoices', bill(c, 120, { payment: { cash: 120 } })), 201, 'invoice'));
    assert.equal(cash.says, "Today's bill $120.00. Paid.");
    const byCheque = await told(c, async () => expectStatus(await admin.post('/invoices', bill(c, 75, { payment: cheque(75) })), 201, 'invoice'));
    assert.equal(byCheque.says, "Today's bill $75.00. Paid.");
  });

  test('part paid at once, or part covered by credit: today\'s bill and what is still owed', async () => {
    const c = (await customer()).data;
    const part = await told(c, async () => expectStatus(await admin.post('/invoices', bill(c, 100, { payment: { cash: 40 } })), 201, 'invoice'));
    assert.equal(part.says, "Today's bill $100.00. Total owed $60.00.");

    const d = (await customer()).data;
    const credit = await told(d, () => payOnAccount(d, 30));
    assert.equal(credit.says, 'Payment received $30.00. Credit balance $30.00.');
    const covered = await told(d, async () => expectStatus(await admin.post('/invoices', bill(d, 100)), 201, 'invoice'));
    assert.equal(covered.says, "Today's bill $100.00. Total owed $70.00.");
  });

  test('an edit after the email went: the new amount; an edit that leaves the total alone says nothing', async () => {
    const { c, inv } = await owing(120);
    const mail = await told(c, async () => expectStatus(await admin.put(`/invoices/${inv.id}`, bill(c, 80)), 200, 'edit'));
    assert.equal(mail.says, 'Your bill was changed to $80.00. Total owed $80.00.');
    amountsOnly(mail, inv.invoiceNumber);
    await silent(c, async () => expectStatus(await admin.put(`/invoices/${inv.id}`, bill(c, 80, { notes: 'Leave at the back door' })), 200, 'edit notes'));
  });

  test('an invoice moved to another customer: cancelled for the one, a new bill for the other', async () => {
    const { c: first, inv } = await owing(120);
    const second = (await customer()).data;
    expectStatus(await admin.put(`/invoices/${inv.id}`, bill(second, 120)), 200, 'move');
    await deliver(srv.db, first);
    await deliver(srv.db, second);
    assert.equal(mailsTo(smtp, first.email).at(-1).says, 'A bill of $120.00 was cancelled. Balance owed $0.00.');
    assert.deepEqual(mailsTo(smtp, second.email).map((m) => m.says), ["Today's bill $120.00."]);
  });

  test('an invoice waiting for approval sends nothing and counts nowhere until it is approved; a rejected one never does', async () => {
    const { c } = await owing(50);
    // costs 400, so 300 is below its minimum; the seller may not sell at that price and leaves it for an approver
    const costly = await fx.product(admin, { name: 'Balance Email Costly', cost: 400, price: 500, quantity: 100 });
    const seller = await fx.staff(admin, srv.url, { invoices: { create: true }, invoice_prices: { view: true }, customers: { view: true }, products: { view: true } });
    const held = async () => expectStatus(await seller.post('/invoices', {
      ...bill(c, 300), items: [{ productId: costly.id, quantity: 1, rate: 300 }], belowMinimum: { pending: true, note: 'Asked for a deal' },
    }), 201, 'held').data;
    const decide = async (inv, approve) => {
      const request = expectStatus(await admin.get('/price-approvals'), 200, 'waiting').data.find((a) => a.documentId === inv.id);
      expectStatus(await admin.post(`/price-approvals/${request.id}/decide`, { approve, note: approve ? 'Agreed' : 'Too low' }), 200, 'decide');
    };

    let waiting;
    await silent(c, async () => { waiting = await held(); });
    assert.equal(waiting.status, 'pending_approval');
    const paid = await told(c, () => payOnAccount(c, 20));
    assert.equal(paid.says, 'Payment received $20.00. Balance owed $30.00.');

    const approved = await told(c, () => decide(waiting, true));
    assert.equal(approved.says, "Today's bill $300.00. Total owed $330.00.");
    amountsOnly(approved, waiting.invoiceNumber);

    await silent(c, async () => decide(await held(), false));
    assert.equal((await fx.balance(admin, c.id)).balance, 330);
  });
});

describe('the balance changes otherwise (REQ-19.04)', () => {
  test('an invoice cancelled after its email: the bill cancelled and what is owed now', async () => {
    const { c } = await owing(250);
    let inv;
    await told(c, async () => { inv = expectStatus(await admin.post('/invoices', bill(c, 120)), 201, 'invoice').data; });
    const mail = await told(c, async () => expectStatus(await admin.post(`/invoices/${inv.id}/cancel`), 200, 'cancel'));
    assert.equal(mail.says, 'A bill of $120.00 was cancelled. Balance owed $250.00.');
    amountsOnly(mail, inv.invoiceNumber);

    const { c: only, inv: single } = await owing(90);
    const none = await told(only, async () => expectStatus(await admin.post(`/invoices/${single.id}/cancel`), 200, 'cancel'));
    assert.equal(none.says, 'A bill of $90.00 was cancelled. Balance owed $0.00.');
  });

  test('a credit note: the credit and the new amount owed, or the credit balance it leaves', async () => {
    const c = (await customer()).data;
    let inv;
    await told(c, async () => {
      inv = expectStatus(await admin.post('/invoices', { ...bill(c, 10), items: [{ productId: prod.id, quantity: 10, rate: 10 }] }), 201, 'invoice').data;
    });
    let ret;
    const owed = await told(c, async () => {
      ret = expectStatus(await admin.post('/returns', { invoiceId: inv.id, settlement: 'credit', items: [{ productId: prod.id, quantity: 3 }] }), 201, 'return').data;
    });
    assert.equal(owed.says, 'Credit for returned goods $30.00. Balance owed $70.00.');
    amountsOnly(owed, inv.invoiceNumber, ret.returnNumber);

    const d = (await customer()).data;
    let paid;
    await told(d, async () => {
      paid = expectStatus(await admin.post('/invoices', { ...bill(d, 10, { payment: { cash: 100 } }), items: [{ productId: prod.id, quantity: 10, rate: 10 }] }), 201, 'invoice').data;
    });
    const credit = await told(d, async () => expectStatus(
      await admin.post('/returns', { invoiceId: paid.id, settlement: 'credit', items: [{ productId: prod.id, quantity: 3 }] }), 201, 'return',
    ));
    assert.equal(credit.says, 'Credit for returned goods $30.00. Credit balance $30.00.');
    assert.equal((await fx.balance(admin, d.id)).creditBalance, 30);
  });

  test('a refund paid back: the refund, and the part of a return that came off an unpaid bill', async () => {
    const c = (await customer()).data;
    let inv;
    await told(c, async () => {
      inv = expectStatus(await admin.post('/invoices', { ...bill(c, 10, { payment: { cash: 100 } }), items: [{ productId: prod.id, quantity: 10, rate: 10 }] }), 201, 'invoice').data;
    });
    const refund = await told(c, async () => expectStatus(
      await admin.post('/returns', { invoiceId: inv.id, settlement: 'refund', items: [{ productId: prod.id, quantity: 3 }] }), 201, 'refund',
    ));
    assert.equal(refund.says, 'Refund paid back $30.00. Balance owed $0.00.');

    const d = (await customer()).data;
    let part;
    await told(d, async () => {
      part = expectStatus(await admin.post('/invoices', { ...bill(d, 10, { payment: { cash: 20 } }), items: [{ productId: prod.id, quantity: 10, rate: 10 }] }), 201, 'invoice').data;
    });
    // 20 was paid, so 20 goes back in cash and the other 30 comes off what is owed
    const mixed = await told(d, async () => expectStatus(
      await admin.post('/returns', { invoiceId: part.id, settlement: 'refund', items: [{ productId: prod.id, quantity: 5 }] }), 201, 'refund',
    ));
    assert.equal(mixed.says, 'Credit for returned goods $30.00. Refund paid back $20.00. Balance owed $50.00.');
  });
});

describe('payments (REQ-19.05)', () => {
  test('a payment recorded on the account or on an invoice: the payment and the balance owed', async () => {
    const { c, inv } = await owing(120);
    let payment;
    const onAccount = await told(c, async () => { payment = await payOnAccount(c, 50); });
    assert.equal(onAccount.says, 'Payment received $50.00. Balance owed $70.00.');
    assert.equal(onAccount.subject, 'Your balance with Wise Hustlers');
    amountsOnly(onAccount, inv.invoiceNumber, payment.payment_number);
    const onInvoice = await told(c, async () => expectStatus(
      await admin.patch(`/invoices/${inv.id}/status`, { status: 'paid', amount: 30.25, paymentMethod: 'cash' }), 200, 'pay invoice',
    ));
    assert.equal(onInvoice.says, 'Payment received $30.25. Balance owed $39.75.');
    const over = await told(c, () => payOnAccount(c, 100));
    assert.equal(over.says, 'Payment received $100.00. Credit balance $60.25.');
  });

  test('a cheque counts as received while it waits to clear; clearing it sends nothing more', async () => {
    const { c } = await owing(120);
    let chequeIn;
    const received = await told(c, async () => { chequeIn = await payOnAccount(c, 50, 'check'); });
    assert.equal(received.says, 'Payment received $50.00. Balance owed $70.00.');
    // the books still show it owed until the bank clears it
    const books = await fx.balance(admin, c.id);
    assert.deepEqual([books.balance, books.pending], [120, 50]);
    await silent(c, async () => expectStatus(await admin.post(`/payments/${chequeIn.id}/clear`, {}), 200, 'clear'));
    assert.equal((await fx.balance(admin, c.id)).balance, 70);
  });

  test('a bounced cheque: "Payment of $X returned. Balance owed $Y.", with the bounce charge when one is added', async () => {
    const { c } = await owing(120);
    const waiting = await payOnAccount(c, 50, 'check');
    await deliver(srv.db, c);
    const bounced = await told(c, async () => expectStatus(await admin.post(`/payments/${waiting.id}/bounce`, {}), 200, 'bounce'));
    assert.equal(bounced.says, 'Payment of $50.00 returned. Balance owed $120.00.');
    amountsOnly(bounced, waiting.payment_number);

    const cleared = await payOnAccount(c, 50, 'check');
    expectStatus(await admin.post(`/payments/${cleared.id}/clear`, {}), 200, 'clear');
    await deliver(srv.db, c);
    const charged = await told(c, async () => expectStatus(await admin.post(`/payments/${cleared.id}/bounce`, { bounceCharge: 25 }), 200, 'bounce cleared'));
    assert.equal(charged.says, 'Payment of $50.00 returned. A charge of $25.00 was added. Balance owed $145.00.');
    assert.equal((await fx.balance(admin, c.id)).balance, 145);
  });

  test('a bill paid by a cheque that bounces: the customer owes it again', async () => {
    const c = (await customer()).data;
    let inv;
    const paid = await told(c, async () => { inv = expectStatus(await admin.post('/invoices', bill(c, 120, { payment: cheque(120) })), 201, 'invoice').data; });
    assert.equal(paid.says, "Today's bill $120.00. Paid.");
    const [p] = (await fx.getInvoice(admin, inv.id)).payments;
    const bounced = await told(c, async () => expectStatus(await admin.post(`/payments/${p.id}/bounce`, {}), 200, 'bounce'));
    assert.equal(bounced.says, 'Payment of $120.00 returned. Balance owed $120.00.');
  });

  test('a payment cancelled, or an invoice marked unpaid, after its email: the payment reversed and the balance owed', async () => {
    const { c } = await owing(120);
    let payment;
    await told(c, async () => { payment = await payOnAccount(c, 50); });
    const cancelled = await told(c, async () => expectStatus(await admin.post(`/payments/${payment.id}/cancel`, {}), 200, 'cancel payment'));
    assert.equal(cancelled.says, 'Payment of $50.00 reversed. Balance owed $120.00.');

    const d = (await customer()).data;
    let inv;
    await told(d, async () => { inv = expectStatus(await admin.post('/invoices', bill(d, 120, { payment: { cash: 120 } })), 201, 'invoice').data; });
    const unpaid = await told(d, async () => expectStatus(await admin.patch(`/invoices/${inv.id}/status`, { status: 'unpaid' }), 200, 'mark unpaid'));
    assert.equal(unpaid.says, 'Payment of $120.00 reversed. Balance owed $120.00.');
  });
});

describe('one email for changes close together (REQ-19.02)', () => {
  test('a bill fixed within the delay sends one email with the fixed amount, after the delay from the fix', async () => {
    const c = (await customer()).data;
    const inv = expectStatus(await admin.post('/invoices', bill(c, 120)), 201, 'invoice').data;
    const [first] = await emailRows(srv.db, c);
    assert.equal(first.status, 'pending');
    assert.equal(Math.round((first.send_after - first.created_at) / 1000), DELAY_SECONDS);
    await sleep(300);
    expectStatus(await admin.put(`/invoices/${inv.id}`, bill(c, 80)), 200, 'fix');
    const rows = await emailRows(srv.db, c);
    assert.equal(rows.length, 1);
    assert.deepEqual(rows[0].events, [{ type: 'bill', invoiceId: inv.id }]);
    assert.ok(rows[0].send_after - first.send_after >= 250, 'the wait starts again from the fix');
    assert.equal(mailsTo(smtp, c.email).length, 0, 'nothing in the request waited for the mail server');

    // left to the job's own timing
    await until(async () => (await emailRows(srv.db, c))[0].status === 'sent', 'the email after its delay');
    assert.deepEqual(mailsTo(smtp, c.email).map((m) => m.says), ["Today's bill $80.00."]);
    await sleep(DELAY_SECONDS * 1000 + 800);
    assert.equal(mailsTo(smtp, c.email).length, 1, 'sent once');
  });

  test('changes that keep coming do not put the email off for ever', async () => {
    const c = (await customer()).data;
    expectStatus(await admin.post('/invoices', bill(c, 120)), 201, 'invoice');
    // as if the first change was four and a half delays ago
    await srv.db.query(
      `UPDATE customer_balance_emails SET created_at = now() - make_interval(secs => $2), send_after = now() + interval '1 second' WHERE customer_id = $1`,
      [c.id, DELAY_SECONDS * 4.5],
    );
    await payOnAccount(c, 20);
    const [row] = await emailRows(srv.db, c);
    assert.equal(Math.round((row.send_after - row.created_at) / 1000), DELAY_SECONDS * 5);
    await deliver(srv.db, c);
  });

  test('a new bill waits the whole delay even when the email was already held to its limit; a later payment does not bring it forward', async () => {
    const c = (await customer()).data;
    expectStatus(await admin.post('/invoices', bill(c, 40)), 201, 'invoice');
    // as if the first change was an hour ago and the email is about to go
    await srv.db.query(
      `UPDATE customer_balance_emails SET created_at = now() - interval '1 hour', send_after = now() + interval '700 milliseconds' WHERE customer_id = $1`, [c.id],
    );
    const saved = Date.now();
    expectStatus(await admin.post('/invoices', bill(c, 120)), 201, 'a second bill');
    const [row] = await emailRows(srv.db, c);
    assert.ok(row.send_after - saved >= DELAY_SECONDS * 1000 - 100, `the whole delay from the new bill (${row.send_after - saved} ms)`);
    await payOnAccount(c, 10);
    const [after] = await emailRows(srv.db, c);
    assert.equal(after.send_after.getTime(), row.send_after.getTime(), 'the payment leaves the time alone');
    assert.equal(mailsTo(smtp, c.email).length, 0, 'nothing went meanwhile');
    await deliver(srv.db, c);
    assert.deepEqual(mailsTo(smtp, c.email).map((m) => m.says), ["Today's bill $40.00. Today's bill $120.00. Payment received $10.00. Total owed $150.00."]);
  });

  test('a bill and a payment within the delay read as one email, in the order they happened', async () => {
    const { c } = await owing(250);
    const mail = await told(c, async () => {
      expectStatus(await admin.post('/invoices', bill(c, 120)), 201, 'invoice');
      await payOnAccount(c, 50);
      const cheque1 = await payOnAccount(c, 20, 'check');
      expectStatus(await admin.post(`/payments/${cheque1.id}/bounce`, {}), 200, 'bounce');
      assert.equal((await emailRows(srv.db, c)).filter((r) => r.status === 'pending').length, 1);
    });
    assert.equal(mail.says, "Today's bill $120.00. Payment received $50.00. Payment received $20.00. Payment of $20.00 returned. Total owed $320.00.");
  });

  test('a mistake undone within the delay sends nothing: a bill cancelled, a payment cancelled', async () => {
    const c = (await customer()).data;
    const inv = expectStatus(await admin.post('/invoices', bill(c, 120)), 201, 'invoice').data;
    expectStatus(await admin.post(`/invoices/${inv.id}/cancel`), 200, 'cancel');
    assert.deepEqual(await emailRows(srv.db, c), []);

    const { c: d } = await owing(120);
    const mistake = await payOnAccount(d, 500);
    expectStatus(await admin.post(`/payments/${mistake.id}/cancel`, {}), 200, 'cancel payment');
    assert.equal((await emailRows(srv.db, d)).filter((r) => r.status === 'pending').length, 0);
    assert.equal(mailsTo(smtp, d.email).length, 1, 'only the first bill');

    // told of the bill, an edit waiting, then cancelled: the cancel is what is said
    const { c: e, inv: known } = await owing(120);
    const mail = await told(e, async () => {
      expectStatus(await admin.put(`/invoices/${known.id}`, bill(e, 80)), 200, 'edit');
      expectStatus(await admin.post(`/invoices/${known.id}/cancel`), 200, 'cancel');
    });
    assert.equal(mail.says, 'A bill of $80.00 was cancelled. Balance owed $0.00.');
  });
});

// The server's module in this process, on the same database and mail server: a second sender.
async function loadMailer() {
  if (mailer) return;
  Object.assign(process.env, smtpEnv(smtp), { DATABASE_URL: srv.db.options.connectionString, BALANCE_EMAIL_DELAY_SECONDS: String(DELAY_SECONDS) });
  process.env.JWT_SECRET ||= 'test-secret-test-secret-test-secret-0123456789';
  process.env.SETTINGS_ENC_KEY ||= '0'.repeat(64);
  const db = await import('../../server/src/db.js');
  mailer = { ...(await import('../../server/src/balanceEmail.js')), pool: db.pool, inTx: db.tx };
}

describe('sending (REQ-19.02)', () => {
  // The customer's waiting email made due, and the job's nth try at it finished.
  const attempt = async (c, n) => {
    await srv.db.query(`UPDATE customer_balance_emails SET send_after = now() WHERE customer_id = $1 AND status = 'pending'`, [c.id]);
    return until(async () => {
      const row = (await emailRows(srv.db, c)).at(-1);
      return row.attempts === n && row.status !== 'sending' ? row : null;
    }, `attempt ${n}`);
  };
  const minutesAway = (row) => Math.round((row.send_after - Date.now()) / 60000);

  test('a failed send is tried again later and goes once; the log names no customer address', async () => {
    const { c } = await owing(120);
    smtp.reject = true;
    try {
      await payOnAccount(c, 50);
      const first = await attempt(c, 1);
      assert.equal(first.status, 'pending');
      assert.match(first.last_error, /451/);
      assert.equal(minutesAway(first), 5);
      const second = await attempt(c, 2);
      assert.equal(second.status, 'pending');
      assert.equal(minutesAway(second), 30);
    } finally {
      smtp.reject = false;
    }
    const third = await attempt(c, 3);
    assert.deepEqual([third.status, third.last_error], ['sent', '']);
    assert.deepEqual(mailsTo(smtp, c.email).map((m) => m.says), ["Today's bill $120.00.", 'Payment received $50.00. Balance owed $70.00.']);
    assert.match(srv.log(), new RegExp(`balance email ${third.id}: attempt 2 of 3 failed`));
    assert.ok(!srv.log().includes(c.email), 'no customer address in the log');
  });

  test('three failed tries and it is given up: never sent later', async () => {
    const { c } = await owing(120);
    smtp.reject = true;
    let last;
    try {
      await payOnAccount(c, 50);
      await attempt(c, 1);
      await attempt(c, 2);
      last = await attempt(c, 3);
    } finally {
      smtp.reject = false;
    }
    assert.equal(last.status, 'failed');
    assert.match(last.last_error, /451/);
    assert.equal(last.recipient, c.email);
    await srv.db.query(`UPDATE customer_balance_emails SET send_after = now() WHERE customer_id = $1`, [c.id]);
    await sleep(1500);
    assert.equal((await emailRows(srv.db, c)).at(-1).status, 'failed');
    assert.equal(mailsTo(smtp, c.email).length, 1, 'only the first bill');
  });

  test('a connection lost after the mail server took the message: not sent again, and its lines join no later email', async () => {
    const { c } = await owing(120);
    smtp.dropAfterData = true;
    let row;
    try {
      await payOnAccount(c, 50);
      row = await attempt(c, 1);
    } finally {
      smtp.dropAfterData = false;
    }
    assert.equal(row.status, 'failed');
    assert.match(row.last_error, /did not confirm this email after taking it; it may have gone out, so it was not sent again/);
    assert.equal(row.recipient, c.email);
    assert.equal(mailsTo(smtp, c.email).length, 2, 'the mail server has it');
    await srv.db.query(`UPDATE customer_balance_emails SET send_after = now() WHERE customer_id = $1`, [c.id]);
    await sleep(1500);
    assert.deepEqual([(await emailRows(srv.db, c)).at(-1).status, mailsTo(smtp, c.email).length], ['failed', 2], 'no second copy');
    // the next change is told on its own: the payment is not repeated in it
    const next = await told(c, () => payOnAccount(c, 20));
    assert.equal(next.says, 'Payment received $20.00. Balance owed $50.00.');
    assert.match(srv.log(), new RegExp(`balance email ${row.id}: not confirmed by the mail server, not sent again`));
  });

  test('a connection lost before the mail server asked for the message is an ordinary failure: the email is tried again and arrives once', async () => {
    for (const command of ['MAIL', 'RCPT', 'DATA']) {
      const { c } = await owing(120);
      smtp.dropOn = command;
      let row;
      try {
        await payOnAccount(c, 50);
        row = await attempt(c, 1);
      } finally {
        smtp.dropOn = null;
      }
      assert.equal(row.status, 'pending', `lost on ${command}: waits for another try`);
      assert.doesNotMatch(row.last_error, /may have gone out/);
      assert.equal(mailsTo(smtp, c.email).length, 1, 'only the first bill reached the mail server');
      const second = await attempt(c, 2);
      assert.deepEqual([second.id, second.status, second.last_error], [row.id, 'sent', '']);
      assert.deepEqual(mailsTo(smtp, c.email).map((m) => m.says).slice(1), ['Payment received $50.00. Balance owed $70.00.']);
    }
  });

  test('a new bill joining an email that waits for a retry is not sent with the retry: it waits its own delay, so a cancel sends nothing', async () => {
    const { c } = await owing(40);
    smtp.reject = true;
    let failed;
    try {
      await payOnAccount(c, 10);
      failed = await attempt(c, 1);
    } finally {
      smtp.reject = false;
    }
    assert.equal(failed.status, 'pending');
    // the retry is half a second away when the bill is saved
    await srv.db.query(`UPDATE customer_balance_emails SET send_after = now() + interval '500 milliseconds' WHERE id = $1`, [failed.id]);
    const saved = Date.now();
    const inv = expectStatus(await admin.post('/invoices', bill(c, 120)), 201, 'a new bill').data;
    const joined = (await emailRows(srv.db, c)).at(-1);
    assert.deepEqual([joined.id, joined.attempts, joined.events.map((x) => x.type)], [failed.id, 1, ['payment', 'bill']]);
    assert.ok(joined.send_after - saved >= DELAY_SECONDS * 1000 - 100, `the whole delay from the new bill (${joined.send_after - saved} ms)`);
    await sleep(1000);
    assert.equal(mailsTo(smtp, c.email).length, 1, 'the retry time passed and nothing went');
    expectStatus(await admin.post(`/invoices/${inv.id}/cancel`), 200, 'cancel inside its 5 minutes');
    await deliver(srv.db, c);
    assert.deepEqual(mailsTo(smtp, c.email).map((m) => m.says), ["Today's bill $40.00.", 'Payment received $10.00. Balance owed $30.00.'], 'the cancelled bill was never mentioned');
  });

  test('a retry that is further off than the delay keeps its time when a new bill joins it', async () => {
    const { c } = await owing(40);
    smtp.reject = true;
    let failed;
    try {
      await payOnAccount(c, 10);
      failed = await attempt(c, 1);
    } finally {
      smtp.reject = false;
    }
    expectStatus(await admin.post('/invoices', bill(c, 120)), 201, 'a new bill');
    const joined = (await emailRows(srv.db, c)).at(-1);
    assert.equal(joined.send_after.getTime(), failed.send_after.getTime(), 'still 5 minutes after the failed try');
    await deliver(srv.db, c);
  });

  test('a change while a send is failing: its lines join the next email', async () => {
    const { c } = await owing(120);
    let open;
    smtp.gate = new Promise((r) => { open = r; });
    smtp.reject = true;
    try {
      await payOnAccount(c, 50);
      await srv.db.query(`UPDATE customer_balance_emails SET send_after = now() WHERE customer_id = $1 AND status = 'pending'`, [c.id]);
      await until(async () => (await emailRows(srv.db, c)).at(-1).status === 'sending', 'the send to start');
      await payOnAccount(c, 20); // saved while the mail server keeps the job waiting
      assert.deepEqual((await emailRows(srv.db, c)).map((r) => r.status), ['sent', 'sending', 'pending']);
      smtp.gate = null;
      open();
      await until(async () => (await emailRows(srv.db, c))[1].status === 'failed', 'the failed send');
    } finally {
      smtp.gate = null;
      open();
      smtp.reject = false;
    }
    const rows = await emailRows(srv.db, c);
    assert.match(rows[1].last_error, /its lines joined the next email/);
    await deliver(srv.db, c);
    assert.equal(mailsTo(smtp, c.email).at(-1).says, 'Payment received $50.00. Payment received $20.00. Balance owed $50.00.');
    assert.equal(mailsTo(smtp, c.email).length, 2);
  });

  test('a send cut off by a server stop is not sent again', async () => {
    const { c } = await owing(120);
    await payOnAccount(c, 50);
    await srv.db.query(
      `UPDATE customer_balance_emails SET status = 'sending', attempts = 1, claimed_at = now() - interval '11 minutes' WHERE customer_id = $1 AND status = 'pending'`,
      [c.id],
    );
    const row = await until(async () => (await emailRows(srv.db, c)).find((r) => r.status === 'failed'), 'the cut-off send to be given up');
    assert.match(row.last_error, /it may have gone out, so it was not sent again/);
    await sleep(1200);
    assert.equal(mailsTo(smtp, c.email).length, 1, 'only the first bill');
  });

  test('two senders at once on the same due emails: each goes once', async () => {
    await loadMailer();
    const customers = [];
    for (let i = 0; i < 6; i++) {
      const c = (await customer()).data;
      expectStatus(await admin.post('/invoices', bill(c, 10 + i)), 201, 'invoice');
      customers.push(c);
    }
    const ids = customers.map((c) => c.id);
    // kept from the server's own job until all six wait
    const held = await srv.db.query(
      `UPDATE customer_balance_emails SET send_after = now() + interval '1 hour' WHERE customer_id = ANY($1::uuid[]) AND status = 'pending'`, [ids],
    );
    assert.equal(held.rowCount, 6);
    await srv.db.query(`UPDATE customer_balance_emails SET send_after = now() WHERE customer_id = ANY($1::uuid[])`, [ids]);
    await Promise.all([1, 2, 3, 4].map(() => mailer.sendDueBalanceEmails()));
    await until(async () => (await srv.db.query(
      `SELECT count(*)::int AS n FROM customer_balance_emails WHERE customer_id = ANY($1::uuid[]) AND status = 'sent'`, [ids],
    )).rows[0].n === 6, 'all six sent');
    await sleep(800);
    for (const [i, c] of customers.entries()) {
      assert.deepEqual(mailsTo(smtp, c.email).map((m) => m.says), [`Today's bill $${10 + i}.00.`]);
      assert.deepEqual((await emailRows(srv.db, c)).map((r) => [r.status, r.attempts]), [['sent', 1]]);
    }
  });

  test('a problem in the email queue never stops the sale from saving', async () => {
    const c = (await customer()).data;
    await srv.db.query(`ALTER TABLE customer_balance_emails RENAME COLUMN events TO events_away`);
    try {
      expectStatus(await admin.post('/invoices', bill(c, 120)), 201, 'invoice saved');
      assert.equal((await fx.balance(admin, c.id)).balance, 120);
      assert.match(srv.log(), /balance email not queued/);
    } finally {
      await srv.db.query(`ALTER TABLE customer_balance_emails RENAME COLUMN events_away TO events`);
    }
  });

  test('the migration runs again over waiting and sent emails and keeps them', async () => {
    const before = (await srv.db.query(`SELECT count(*)::int AS n FROM customer_balance_emails`)).rows[0].n;
    assert.ok(before > 0);
    srv.migrate();
    assert.equal((await srv.db.query(`SELECT count(*)::int AS n FROM customer_balance_emails`)).rows[0].n, before);
    assert.equal((await admin.get('/settings/email')).data.customerBalanceEmails, true);
  });
});

describe('the test address for the demo and staging (REQ-19.06)', () => {
  const TEST_ADDRESS = 'balance-tests@inbox.test';
  let box;
  let staging;
  let api;

  before(async () => {
    box = await fakeSmtp();
    staging = await startServer({
      name: 'billing_autotest_balance_email_to', port: 3744,
      env: { ...smtpEnv(box), BALANCE_EMAIL_DELAY_SECONDS: '1', CUSTOMER_EMAIL_TO: TEST_ADDRESS },
    });
    api = await new Api(staging.url).login(ADMIN.email, ADMIN.password);
    expectStatus(await switchOn(true, api), 200);
  });
  after(async () => {
    await staging?.stop();
    box?.server.close();
  });

  test('every customer email goes to the test address; the customer\'s own stays in the stored row only', async () => {
    assert.equal((await api.get('/settings/email')).data.testAddress, TEST_ADDRESS);
    const p = await fx.product(api, { name: PRODUCT, quantity: 100 });
    const c = (await customer(api)).data;
    expectStatus(await api.post('/invoices', { ...bill(c, 120), items: [{ productId: p.id, quantity: 1, rate: 120 }] }), 201, 'invoice');
    await deliver(staging.db, c);
    box.reject = true;
    try {
      expectStatus(await api.post(`/customers/${c.id}/payments`, { amount: 50, paymentMethod: 'cash' }), 200, 'payment');
      await staging.db.query(`UPDATE customer_balance_emails SET send_after = now() WHERE customer_id = $1 AND status = 'pending'`, [c.id]);
      await until(async () => (await emailRows(staging.db, c)).at(-1).attempts === 1 && (await emailRows(staging.db, c)).at(-1).status === 'pending', 'a failed send');
    } finally {
      box.reject = false;
    }
    await deliver(staging.db, c);

    assert.equal(mailsTo(box, c.email).length, 0, 'nothing to the customer');
    assert.deepEqual(mailsTo(box, TEST_ADDRESS).map((m) => m.says), ["Today's bill $120.00.", 'Payment received $50.00. Balance owed $70.00.']);
    for (const raw of box.mails) assert.ok(!raw.includes(c.email), 'the customer address is nowhere in the email');
    assert.deepEqual((await emailRows(staging.db, c)).map((r) => [r.status, r.recipient, r.sent_to]), [
      ['sent', c.email, TEST_ADDRESS], ['sent', c.email, TEST_ADDRESS],
    ]);
    assert.match(staging.log(), /balance email .* attempt 1 of 3 failed/);
    assert.ok(!staging.log().includes(c.email), 'no customer address in the log');
  });
});
