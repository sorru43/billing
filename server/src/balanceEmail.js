// Customer balance emails (REQ-19): a short email to the customer when what they owe changes.
// Settings → Email → "What the email sends":
//   balance   (the default) amounts only: never an invoice number, a product or a PDF.
//   document  the same, plus each new bill's invoice number and its PDF, and a new quotation for the
//             customer with its PDF (event `quote`). The admin chose to send the documents themselves.
//
// The change itself only writes a row (queueBalanceEmail, in the change's own transaction), so saving
// never waits for the mail server. One row per customer waits at a time: a second change within the
// delay joins it, and a mistake undone within the delay (a bill cancelled, a payment entered by
// mistake) takes its line out again. A job sends the rows that are due; the amounts owed are worked
// out then, not when the row was written.
//
// A check or wire waiting to clear counts as received in these emails, so "Balance owed" already has
// it taken off and a bounce puts it back. Clearing it changes nothing the customer was told.

import { query, tx } from './db.js';
import { config } from './config.js';
import { getSetting } from './settings.js';
import { sendMail, escapeHtml } from './mailer.js';
import { likeEscape } from './http.js';
import { renderInvoicePdf, renderQuotationPdf } from './invoicePrint.js';
import { WAITING_STATUSES } from './balance.js';

const round2 = (n) => Math.round(Number(n) * 100) / 100;

// A failed send is tried again after these waits, then given up.
const RETRY_MINUTES = [5, 30];
const MAX_ATTEMPTS = RETRY_MINUTES.length + 1;
// Each change puts the send off by the delay again, but never past this many delays from the first.
const MAX_DELAYS = 5;
// A row still "sending" after this long was cut off mid-send (the server stopped). It may have gone
// out, so it is not sent again.
const CUT_OFF_MINUTES = 10;
const PER_RUN = 50;
// An invoice the customer is billed for. One waiting for approval (or cancelled) is not.
const BILLED = ['unpaid', 'partial', 'paid'];
const SETTLED_PAYMENT = ['cleared', 'bounced', 'cancelled'];

export const EMAIL_CONTENT = ['balance', 'document'];

// delaySeconds: Settings → Email "Wait before sending", 0 (right away) to an hour; null = the server's
// BALANCE_EMAIL_DELAY_SECONDS. Saved in whole minutes (delayMinutes) before the shorter choices came in.
export const DELAY_CHOICES = [0, 30, 60, 120, 300, 600, 900, 1800, 3600];
export async function balanceEmailSettings(db = null) {
  const e = await getSetting('email', db);
  let delay = null;
  if (Number.isInteger(e.delaySeconds)) delay = e.delaySeconds;
  else if (Number.isInteger(e.delayMinutes)) delay = e.delayMinutes * 60;
  return {
    customerBalanceEmails: e.customerBalanceEmails === true,
    emailContent: EMAIL_CONTENT.includes(e.emailContent) ? e.emailContent : 'balance',
    delaySeconds: delay,
  };
}
const delaySeconds = (settings) => settings.delaySeconds ?? config.balanceEmailDelaySeconds;

// --- Queueing -----------------------------------------------------------------------------------

const EVENT_FIELDS = {
  bill: ['invoiceId'],
  bill_changed: ['invoiceId'],
  bill_cancelled: ['invoiceId', 'amount'],
  return: ['credit', 'refund'],
  payment: ['paymentId', 'amount'],
  payment_returned: ['paymentId', 'amount', 'charge'],
  payment_reversed: ['paymentId', 'amount'],
  quote: ['quotationId'],
};

// The waiting email's events with one more. A later event about the same bill or payment replaces or
// removes the earlier one, so the email says what is true when it goes.
function withEvent(events, e) {
  const others = (types, key) => events.filter((x) => !(types.includes(x.type) && x[key] === e[key]));
  const has = (type, key) => events.some((x) => x.type === type && x[key] === e[key]);
  switch (e.type) {
    case 'bill':
      return [...others(['bill', 'bill_changed'], 'invoiceId'), e];
    case 'bill_changed':
      // not told of the bill yet: it is read when the email goes, so it already shows the change
      return has('bill', 'invoiceId') ? events : [...others(['bill_changed'], 'invoiceId'), e];
    case 'bill_cancelled':
      // never told of the bill: nothing to take back
      return has('bill', 'invoiceId') ? others(['bill'], 'invoiceId') : [...others(['bill_changed'], 'invoiceId'), e];
    case 'quote':
      return [...others(['quote'], 'quotationId'), e];
    case 'payment_reversed':
      return e.paymentId && has('payment', 'paymentId') ? others(['payment'], 'paymentId') : [...events, e];
    default:
      return [...events, e];
  }
}

async function queue(db, customerId, event) {
  const fields = EVENT_FIELDS[event.type];
  if (!fields) throw new Error(`Unknown balance email event ${event.type}`);
  const settings = await balanceEmailSettings(db);
  if (!settings.customerBalanceEmails) return;
  if (event.type === 'quote' && settings.emailContent !== 'document') return;
  const delay = delaySeconds(settings);
  const customer = (await db.query(`SELECT email, balance_emails FROM customers WHERE id = $1`, [customerId])).rows[0];
  if (!customer || !customer.email || !customer.balance_emails) return;
  if (event.type === 'bill' || event.type === 'bill_changed') {
    const inv = (await db.query(`SELECT status, total, customer_id FROM invoices WHERE id = $1`, [event.invoiceId])).rows[0];
    if (!inv || inv.customer_id !== customerId || !BILLED.includes(inv.status)) return;
    if (event.type === 'bill_changed' && event.previousTotal != null && round2(event.previousTotal) === round2(inv.total)) return;
  }
  if (event.type === 'quote') {
    // held for a price below the minimum: it goes once an approver lets it through (priceApprovals.js)
    const q = (await db.query(`SELECT customer_id, price_approval FROM quotations WHERE id = $1`, [event.quotationId])).rows[0];
    if (!q || q.customer_id !== customerId || q.price_approval) return;
  }
  const e = { type: event.type };
  for (const f of fields) if (event[f] != null) e[f] = f.endsWith('Id') ? event[f] : round2(event[f]);

  // Twice at most: a second pass only when another save added this customer's waiting row meanwhile.
  for (let pass = 0; pass < 2; pass++) {
    const row = (await db.query(
      `SELECT id, events, attempts FROM customer_balance_emails WHERE customer_id = $1 AND status = 'pending' FOR UPDATE`, [customerId],
    )).rows[0];
    const events = withEvent(row?.events || [], e);
    if (row) {
      if (!events.length) {
        await db.query(`DELETE FROM customer_balance_emails WHERE id = $1`, [row.id]);
      } else {
        // A new bill always waits the whole delay from now, also on a row waiting for a retry or past the
        // cap: it can still be cancelled for 5 minutes, and must not be emailed inside them. Any other
        // change leaves a retry its time, keeps to the cap, and never brings the send forward.
        await db.query(
          `UPDATE customer_balance_emails
              SET events = $2,
                  send_after = CASE WHEN $5 THEN greatest(send_after, now() + make_interval(secs => $3))
                                    WHEN attempts > 0 THEN send_after
                                    ELSE greatest(send_after, least(now() + make_interval(secs => $3), created_at + make_interval(secs => $4))) END
            WHERE id = $1`,
          [row.id, JSON.stringify(events), delay, delay * MAX_DELAYS, e.type === 'bill'],
        );
      }
      return;
    }
    if (!events.length) return;
    const added = await db.query(
      `INSERT INTO customer_balance_emails (customer_id, events, send_after) VALUES ($1, $2, now() + make_interval(secs => $3))
       ON CONFLICT (customer_id) WHERE status = 'pending' DO NOTHING`,
      [customerId, JSON.stringify(events), delay],
    );
    if (added.rowCount) return;
  }
}

// Call inside the transaction that changes what a customer owes. `db` is that transaction's client.
// Events ({ type, … }):
//   bill             { invoiceId }                    an invoice was saved (or approved)
//   bill_changed     { invoiceId, previousTotal }     an invoice was edited
//   bill_cancelled   { invoiceId, amount }            an invoice was cancelled, or moved to another customer
//   return           { credit, refund }               a return: taken off what is owed, and / or paid back
//   payment          { paymentId, amount }            a payment was recorded
//   payment_returned { paymentId, amount, charge }    a check bounced
//   payment_reversed { paymentId, amount }            a payment was cancelled or marked not received
//   quote            { quotationId }                  a quotation was made for the customer (document mode only)
// A walk-in (no customerId) gets none. Nothing here stops the change it is called from: a failure to
// queue is logged and the change still saves.
export async function queueBalanceEmail(db, customerId, event) {
  if (!customerId) return;
  await db.query('SAVEPOINT balance_email');
  try {
    await queue(db, customerId, event);
    await db.query('RELEASE SAVEPOINT balance_email');
  } catch (e) {
    if (e?.code === '40P01') throw e; // a deadlock: the whole save is run again (db.js tx)
    await db.query('ROLLBACK TO SAVEPOINT balance_email');
    console.error('balance email not queued:', e.message);
  }
}

// --- What the email says --------------------------------------------------------------------------

// What the customer owes as they see it: open invoices and adjustments, less their credit and less
// cheques and wires handed over and still waiting to clear.
async function customerAccount(db, customerId) {
  const { rows } = await db.query(
    `SELECT c.name, c.email, c.balance_emails, c.credit_balance,
            (SELECT coalesce(sum(i.total - coalesce(i.paid_amount, 0)), 0) FROM invoices i
              WHERE i.customer_id = c.id AND i.status IN ('unpaid', 'partial')) AS on_invoices,
            (SELECT coalesce(sum(a.amount - a.paid_amount), 0) FROM customer_adjustments a WHERE a.customer_id = c.id AND a.status <> 'paid') AS adjustments,
            (SELECT coalesce(sum(rt.total), 0) FROM returns rt WHERE rt.customer_id = c.id AND rt.settlement = 'credit' AND NOT rt.applied) AS old_credits,
            (SELECT coalesce(sum(p.amount), 0) FROM customer_payments p
              WHERE p.customer_id = c.id AND p.amount > 0 AND p.status <> ALL($2::text[])) AS waiting
       FROM customers c WHERE c.id = $1`,
    [customerId, SETTLED_PAYMENT],
  );
  const c = rows[0];
  if (!c) return null;
  const net = round2(Number(c.on_invoices) + Number(c.adjustments) - Number(c.old_credits) - Number(c.credit_balance));
  return {
    name: c.name,
    email: c.email,
    balanceEmails: c.balance_emails,
    owed: net > 0 ? Math.max(0, round2(net - Number(c.waiting))) : 0,
    credit: net < 0 ? -net : 0,
  };
}

async function billsOf(db, row) {
  const ids = [...new Set(row.events.filter((e) => e.type === 'bill' || e.type === 'bill_changed').map((e) => e.invoiceId))];
  if (!ids.length) return new Map();
  const { rows } = await db.query(
    `SELECT i.*, coalesce(i.paid_amount, 0) AS paid_amount,
            (SELECT coalesce(sum(p.amount), 0) FROM customer_payments p
              WHERE p.invoice_id = i.id AND p.amount > 0 AND p.status <> ALL($4::text[])) AS waiting
       FROM invoices i WHERE i.id = ANY($1::uuid[]) AND i.customer_id = $2 AND i.status = ANY($3::text[])`,
    [ids, row.customer_id, BILLED, SETTLED_PAYMENT],
  );
  return new Map(rows.map((i) => [i.id, i]));
}

// Checks and wires on this invoice still waiting to clear, as the invoice PDF lists them.
async function pendingOn(db, invoiceId) {
  const { rows } = await db.query(
    `SELECT p.amount, p.payment_method, p.reference FROM customer_payments p
      WHERE (p.invoice_id = $1 OR EXISTS (SELECT 1 FROM payment_allocations a WHERE a.payment_id = p.id AND a.invoice_id = $1))
        AND p.status = ANY($2::text[]) ORDER BY p.created_at`,
    [invoiceId, WAITING_STATUSES],
  );
  return rows.map((p) => ({ amount: Number(p.amount), method: p.payment_method, reference: p.reference || '' }));
}

// The quotations in the email, as they are now: one deleted, turned into an invoice, held for approval or
// moved to another customer since is left out.
async function quotesOf(db, row) {
  const ids = [...new Set(row.events.filter((e) => e.type === 'quote').map((e) => e.quotationId))];
  if (!ids.length) return new Map();
  const { rows } = await db.query(
    `SELECT * FROM quotations WHERE id = ANY($1::uuid[]) AND customer_id = $2 AND price_approval IS NULL AND status IN ('draft', 'sent', 'approved')`,
    [ids, row.customer_id],
  );
  return new Map(rows.map((q) => [q.id, q]));
}

// { skip: why } or { to, recipient, subject, text, html, attachments }.
async function compose(db, row) {
  const settings = await balanceEmailSettings(db);
  if (!settings.customerBalanceEmails) return { skip: 'Balance emails were turned off' };
  const documents = settings.emailContent === 'document';
  const account = await customerAccount(db, row.customer_id);
  if (!account) return { skip: 'The customer was deleted' };
  if (!account.balanceEmails) return { skip: 'The customer was opted out' };
  if (!account.email) return { skip: 'The customer has no email address' };
  const company = await getSetting('company', db);
  const symbol = company.currencySymbol || '$';
  const money = (n) => `${symbol}${round2(n).toLocaleString('en-US', { minimumFractionDigits: 2, maximumFractionDigits: 2 })}`;
  const bills = await billsOf(db, row);
  const quotes = documents ? await quotesOf(db, row) : new Map();

  const said = [];
  const attachments = [];
  const attached = { bills: [], quotes: [] };
  let billed = 0;
  let loneBill = null;
  let owedLines = 0; // events about money (a quotation alone is not)
  for (const e of row.events) {
    if (e.type === 'bill' || e.type === 'bill_changed') {
      const inv = bills.get(e.invoiceId);
      if (!inv) continue; // cancelled, deleted or another customer's since
      billed += 1;
      owedLines += 1;
      const named = documents ? `Invoice ${inv.invoice_number}` : null;
      if (e.type === 'bill' || documents) {
        const total = round2(inv.total);
        const paid = total > 0 && round2(total - Number(inv.paid_amount) - Number(inv.waiting)) <= 0;
        if (e.type === 'bill') {
          said.push(`${named ? `${named}, today's bill` : "Today's bill"} ${money(total)}.${paid ? ' Paid.' : ''}`);
          loneBill = { total, paid };
        } else {
          said.push(`${named} was changed to ${money(inv.total)}.`);
        }
        if (documents && !attached.bills.includes(inv.invoice_number)) {
          attached.bills.push(inv.invoice_number);
          attachments.push({
            filename: `${inv.invoice_number}.pdf`,
            content: await renderInvoicePdf(inv, { pending: await pendingOn(db, inv.id) }),
            contentType: 'application/pdf',
          });
        }
      } else {
        said.push(`Your bill was changed to ${money(inv.total)}.`);
      }
    } else if (e.type === 'quote') {
      const q = quotes.get(e.quotationId);
      if (!q || attached.quotes.includes(q.quote_number)) continue;
      const valid = q.valid_until ? `, valid until ${String(q.valid_until).slice(0, 10)}` : '';
      said.push(`Quotation ${q.quote_number} ${money(q.total)}${valid}.`);
      attached.quotes.push(q.quote_number);
      attachments.push({ filename: `${q.quote_number}.pdf`, content: await renderQuotationPdf(q), contentType: 'application/pdf' });
      continue;
    } else if (e.type === 'bill_cancelled') {
      said.push(`A bill of ${money(e.amount)} was cancelled.`);
    } else if (e.type === 'return') {
      if (e.credit > 0) said.push(`Credit for returned goods ${money(e.credit)}.`);
      if (e.refund > 0) said.push(`Refund paid back ${money(e.refund)}.`);
    } else if (e.type === 'payment') {
      said.push(`Payment received ${money(e.amount)}.`);
    } else if (e.type === 'payment_returned') {
      said.push(`Payment of ${money(e.amount)} returned.`);
      if (e.charge > 0) said.push(`A charge of ${money(e.charge)} was added.`);
    } else if (e.type === 'payment_reversed') {
      said.push(`Payment of ${money(e.amount)} reversed.`);
    }
  }
  if (!said.length) return { skip: 'Nothing left to tell the customer' };
  owedLines += row.events.filter((e) => !['bill', 'bill_changed', 'quote'].includes(e.type)).length;

  // A new bill alone: paid at once says only that; with nothing else owed it says only the bill.
  // A quotation alone changes nothing owed: no balance line.
  const billOnly = row.events.length === 1 && loneBill && (loneBill.paid || (account.owed === loneBill.total && !account.credit));
  if (!billOnly && owedLines) {
    said.push(account.credit > 0 ? `Credit balance ${money(account.credit)}.` : `${billed ? 'Total owed' : 'Balance owed'} ${money(account.owed)}.`);
  }

  const companyName = company.companyName || '';
  const message = said.join(' ');
  const from = companyName ? ` from ${companyName}` : '';
  let subject = companyName ? `Your balance with ${companyName}` : 'Your account balance';
  if (attached.bills.length === 1 && !attached.quotes.length) subject = `Invoice ${attached.bills[0]}${from}`;
  else if (attached.quotes.length === 1 && !attached.bills.length && !owedLines) subject = `Quotation ${attached.quotes[0]}${from}`;
  else if (attachments.length) subject = `Your documents${from}`;
  return {
    recipient: account.email,
    to: config.customerEmailTo || account.email,
    subject,
    attachments,
    text: `Hello ${account.name},\n\n${message}\n${companyName ? `\n${companyName}\n` : ''}`,
    html: `<p>Hello ${escapeHtml(account.name)},</p><p>${escapeHtml(message)}</p>${companyName ? `<p>${escapeHtml(companyName)}</p>` : ''}`,
  };
}

// --- Sending ---------------------------------------------------------------------------------------

// Back to waiting for another try, or failed for good. A newer waiting email for the same customer takes
// this one's lines instead: it carries the balance as it is then.
// When the connection was lost after the whole message was handed to the mail server (mailer.js), nobody
// knows whether it went out: it is not tried again and its lines join no other email, since the customer
// is never told the same thing twice.
const NOT_KNOWN = 'The mail server did not confirm this email after taking it; it may have gone out, so it was not sent again';
async function sendFailed(row, mail, error) {
  if (error?.mayHaveBeenSent) {
    await query(
      `UPDATE customer_balance_emails SET status = 'failed', last_error = $2, recipient = $3, subject = $4, body = $5 WHERE id = $1 AND status = 'sending'`,
      [row.id, NOT_KNOWN, mail?.recipient || '', mail?.subject || '', mail?.text || ''],
    );
    console.error(`balance email ${row.id}: not confirmed by the mail server, not sent again`);
    return;
  }
  const why = String(error?.message || error).slice(0, 500);
  for (let pass = 0; ; pass++) {
    try {
      await tx(async (client) => {
        const stored = [row.id, why, mail?.recipient || '', mail?.subject || '', mail?.text || ''];
        const giveUp = (note = '') => client.query(
          `UPDATE customer_balance_emails SET status = 'failed', last_error = $2::text || $6::text, recipient = $3, subject = $4, body = $5
            WHERE id = $1 AND status = 'sending'`,
          [...stored, note],
        );
        if (row.attempts >= MAX_ATTEMPTS) return giveUp();
        const next = (await client.query(
          `SELECT id FROM customer_balance_emails WHERE customer_id = $1 AND status = 'pending' FOR UPDATE`, [row.customer_id],
        )).rows[0];
        if (next) {
          await client.query(`UPDATE customer_balance_emails SET events = $2::jsonb || events WHERE id = $1`, [next.id, JSON.stringify(row.events)]);
          return giveUp(' (its lines joined the next email)');
        }
        return client.query(
          `UPDATE customer_balance_emails
              SET status = 'pending', send_after = now() + make_interval(mins => $6), last_error = $2, recipient = $3, subject = $4, body = $5
            WHERE id = $1 AND status = 'sending'`,
          [...stored, RETRY_MINUTES[row.attempts - 1]],
        );
      });
      break;
    } catch (e) {
      // a save queued this customer's next email between the check and the update: look again, once
      if (e?.code !== '23505' || pass) throw e;
    }
  }
  // no address here: the customer's stays in the row
  console.error(`balance email ${row.id}: attempt ${row.attempts} of ${MAX_ATTEMPTS} failed (${error?.code || error?.name || 'error'})`);
}

async function send(row) {
  let mail;
  try {
    mail = await compose({ query }, row);
    if (mail.skip) {
      await query(`UPDATE customer_balance_emails SET status = 'skipped', last_error = $2 WHERE id = $1 AND status = 'sending'`, [row.id, mail.skip]);
      return;
    }
    await sendMail({ to: mail.to, subject: mail.subject, text: mail.text, html: mail.html, attachments: mail.attachments });
  } catch (e) {
    await sendFailed(row, mail, e);
    return;
  }
  await query(
    `UPDATE customer_balance_emails
        SET status = 'sent', sent_at = now(), last_error = '', recipient = $2, sent_to = $3, subject = $4, body = $5
      WHERE id = $1 AND status = 'sending'`,
    [row.id, mail.recipient, mail.to, mail.subject, mail.text],
  );
}

// Sends every email that is due. Safe to run from several server processes at once: each row is taken
// by one of them (SKIP LOCKED) and marked "sending" before the mail server is spoken to, so a sent one
// is never sent again.
export async function sendDueBalanceEmails() {
  await query(
    `UPDATE customer_balance_emails SET status = 'failed', last_error = 'The server stopped while sending this; it may have gone out, so it was not sent again'
      WHERE status = 'sending' AND claimed_at < now() - make_interval(mins => $1)`,
    [CUT_OFF_MINUTES],
  );
  for (let n = 0; n < PER_RUN; n++) {
    const { rows } = await query(
      `UPDATE customer_balance_emails SET status = 'sending', claimed_at = now(), attempts = attempts + 1
        WHERE status = 'pending'
          AND id = (SELECT id FROM customer_balance_emails WHERE status = 'pending' AND send_after <= now()
                     ORDER BY send_after FOR UPDATE SKIP LOCKED LIMIT 1)
        RETURNING id, customer_id, events, attempts`,
    );
    if (!rows.length) break;
    await send(rows[0]);
  }
}

export function startBalanceEmailJob() {
  const run = () => sendDueBalanceEmails().catch((e) => console.error('balance emails:', e.message));
  // often enough that "Right away" goes within seconds; each run is one indexed look at the waiting rows
  const seconds = Math.min(5, Math.max(0.5, config.balanceEmailDelaySeconds / 4));
  setInterval(run, seconds * 1000).unref();
}

// --- Said on the save -------------------------------------------------------------------------------

// What the save's message adds when an email is on but this customer won't get one: '' otherwise.
// `kind`: 'invoice' or 'quotation' (a quotation is emailed only when the email sends whole documents).
export async function noEmailNote(customerId, kind = 'invoice') {
  if (!customerId) return '';
  const settings = await balanceEmailSettings();
  if (!settings.customerBalanceEmails) return '';
  if (kind === 'quotation' && settings.emailContent !== 'document') return '';
  const c = (await query(`SELECT email, balance_emails FROM customers WHERE id = $1`, [customerId])).rows[0];
  if (!c) return '';
  if (!c.balance_emails) return '. No email sent: this customer is turned off for automatic emails';
  if (!c.email) return '. No email sent: this customer has no email address';
  return '';
}

// --- The log (Settings → Email) ----------------------------------------------------------------------

export async function emailLog({ limit = 50, offset = 0, search = '' } = {}) {
  const from = `FROM customer_balance_emails e LEFT JOIN customers c ON c.id = e.customer_id
      WHERE ($1 = '' OR concat_ws(' ', c.name, coalesce(e.sent_to, e.recipient, c.email), e.subject) ILIKE $1)`;
  const like = search ? likeEscape(search) : '';
  const total = (await query(`SELECT count(*)::int AS n ${from}`, [like])).rows[0].n;
  const { rows } = await query(
    `SELECT e.id, e.status, e.created_at, e.send_after, e.sent_at, e.attempts, e.last_error, e.recipient, e.sent_to, e.subject,
            c.name AS customer_name, c.email AS customer_email
       ${from}
      ORDER BY e.created_at DESC, e.id LIMIT $2 OFFSET $3`,
    [like, limit, offset],
  );
  const emails = rows.map((r) => ({
    id: r.id,
    status: r.status,
    customerName: r.customer_name || '',
    to: r.sent_to || r.recipient || r.customer_email || '',
    subject: r.subject || '',
    queuedAt: r.created_at,
    sendAfter: r.status === 'pending' ? r.send_after : null,
    sentAt: r.sent_at,
    attempts: r.attempts,
    note: r.last_error || '',
  }));
  return { emails, total };
}

// --- The Email button on an invoice or quotation ------------------------------------------------------

// With "What the email sends" on Balance only, the Email button sends what the customer owes instead
// of the PDF, to the address typed in. Null for a sale with no customer account (a walk-in): there is no
// balance to tell, and the document goes as before. `invoice`: the invoice row the button was pressed on.
export async function balanceOnlyEmail(customerId, { invoice = null } = {}) {
  if ((await balanceEmailSettings()).emailContent !== 'balance' || !customerId) return null;
  const account = await customerAccount({ query }, customerId);
  if (!account) return null;
  const company = await getSetting('company');
  const symbol = company.currencySymbol || '$';
  const money = (n) => `${symbol}${round2(n).toLocaleString('en-US', { minimumFractionDigits: 2, maximumFractionDigits: 2 })}`;
  const said = [];
  if (invoice) {
    const total = round2(invoice.total);
    said.push(`Bill ${money(total)}.${invoice.status === 'paid' ? ' Paid.' : ''}`);
  }
  said.push(account.credit > 0 ? `Credit balance ${money(account.credit)}.` : `Balance owed ${money(account.owed)}.`);
  const companyName = company.companyName || '';
  const message = said.join(' ');
  return {
    subject: companyName ? `Your balance with ${companyName}` : 'Your account balance',
    text: `Hello ${account.name},\n\n${message}\n${companyName ? `\n${companyName}\n` : ''}`,
    html: `<p>Hello ${escapeHtml(account.name)},</p><p>${escapeHtml(message)}</p>${companyName ? `<p>${escapeHtml(companyName)}</p>` : ''}`,
  };
}
