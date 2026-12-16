// Customer Messages (REQ-21): an email the office sends by hand to all its customers, or the ones it ticks.
//   balance    what each customer still owes on bills dated up to a day ("as of")
//   come_back  to customers who have not bought for a number of days
// The text is the office's own, with {placeholders} filled in per customer. Each email is written out when
// the office presses Send, so what goes is what the preview showed; a job then sends a few at a time.
// Customers with no address, or turned off for emails on their record, get nothing.

import { query, tx } from './db.js';
import { config } from './config.js';
import { getSetting } from './settings.js';
import { sendMail, escapeHtml } from './mailer.js';
import { localDay, round2 } from './balance.js';

export const KINDS = ['balance', 'come_back'];
export const PLACEHOLDERS = ['name', 'company', 'balance', 'date', 'last_purchase'];
export const TEMPLATES = {
  balance: {
    subject: 'Your balance with {company}',
    body: 'Hello {name},\n\nAs of {date}, your unpaid balance with {company} is {balance}.\n\nThank you,\n{company}',
  },
  come_back: {
    subject: 'We miss you at {company}',
    body: 'Hello {name},\n\nIt has been a while since your last order with us on {last_purchase}. We would love to see you again, and our latest stock and prices are ready whenever you are.\n\nThank you,\n{company}',
  },
};
export const IDLE_DAY_CHOICES = [30, 60, 90, 180, 365];

const BILLED = ['unpaid', 'partial', 'paid'];
const SETTLED_PAYMENT = ['cleared', 'bounced', 'cancelled'];
const RETRY_MINUTES = [5, 30];
const MAX_ATTEMPTS = RETRY_MINUTES.length + 1;
const CUT_OFF_MINUTES = 10;
// Each run of the job sends this many at most: a long list goes out over a few minutes instead of all at
// once, which Gmail and most mail servers refuse past a few dozen.
const PER_RUN = 10;

// Placeholders not in PLACEHOLDERS, as they are written ("{balanse}").
export const unknownPlaceholders = (text) =>
  [...new Set([...String(text).matchAll(/\{([a-z_]+)\}/gi)].map((m) => m[1]))].filter((k) => !PLACEHOLDERS.includes(k)).map((k) => `{${k}}`);

const fill = (text, values) => String(text).replace(/\{([a-z_]+)\}/gi, (whole, k) => (k in values ? values[k] : whole));

const dayText = (d) =>
  d ? new Date(`${String(d).slice(0, 10)}T00:00:00Z`).toLocaleDateString('en-GB', { day: '2-digit', month: 'short', year: 'numeric', timeZone: 'UTC' }) : '';

// Every active customer with what decides whether this message is for them.
//   balance: still owed on bills dated up to `asOf`, as the balance email counts it: open invoices and
//   charges less their credit, and less checks and wires handed over and still waiting to clear.
//   come_back: the day of their last bill (the sales record outlives an archived invoice).
// Each row: { id, name, email, balance, lastPurchase, sendable, reason }.
export async function recipients({ kind, asOf, idleDays }, db = { query }) {
  const day = asOf || localDay();
  const { rows } = await db.query(
    `SELECT c.id, c.name, c.email, c.balance_emails, c.credit_balance,
            coalesce(inv.open, 0) AS on_invoices, coalesce(adj.open, 0) AS adjustments,
            coalesce(rt.credit, 0) AS old_credits, coalesce(w.waiting, 0) AS waiting, lp.last_day
       FROM customers c
       LEFT JOIN (SELECT customer_id, sum(total - coalesce(paid_amount, 0)) AS open FROM invoices
                   WHERE status IN ('unpaid', 'partial') AND invoice_date <= $1::date GROUP BY customer_id) inv ON inv.customer_id = c.id
       LEFT JOIN (SELECT customer_id, sum(amount - paid_amount) AS open FROM customer_adjustments
                   WHERE status <> 'paid' AND adjustment_date <= $1::date GROUP BY customer_id) adj ON adj.customer_id = c.id
       LEFT JOIN (SELECT customer_id, sum(total) AS credit FROM returns
                   WHERE settlement = 'credit' AND NOT applied GROUP BY customer_id) rt ON rt.customer_id = c.id
       LEFT JOIN (SELECT customer_id, sum(amount) AS waiting FROM customer_payments
                   WHERE amount > 0 AND status <> ALL($2::text[]) GROUP BY customer_id) w ON w.customer_id = c.id
       LEFT JOIN (SELECT customer_id, max(invoice_date) AS last_day FROM customer_sales_records
                   WHERE status = ANY($3::text[]) GROUP BY customer_id) lp ON lp.customer_id = c.id
      WHERE c.status
      ORDER BY lower(c.name), c.id`,
    [day, SETTLED_PAYMENT, BILLED],
  );
  const cutoff = new Date(`${localDay()}T00:00:00Z`);
  cutoff.setUTCDate(cutoff.getUTCDate() - (idleDays || 0));
  return rows.map((c) => {
    const net = round2(Number(c.on_invoices) + Number(c.adjustments) - Number(c.old_credits) - Number(c.credit_balance));
    const balance = net > 0 ? Math.max(0, round2(net - Number(c.waiting))) : 0;
    const lastPurchase = c.last_day ? new Date(c.last_day).toISOString().slice(0, 10) : null;
    let reason = '';
    if (kind === 'balance' && !(balance > 0)) reason = 'Owes nothing';
    if (kind === 'come_back') {
      if (!lastPurchase) reason = 'Has never bought';
      else if (new Date(`${lastPurchase}T00:00:00Z`) > cutoff) reason = `Bought in the last ${idleDays} days`;
    }
    if (!reason && !c.email) reason = 'No email address';
    if (!reason && !c.balance_emails) reason = 'Turned off for emails';
    return { id: c.id, name: c.name, email: c.email, balance, lastPurchase, sendable: !reason, reason };
  });
}

// The email one customer gets: { subject, text, html }.
export function compose(customer, { subject, body, asOf }, company) {
  const symbol = company.currencySymbol || '$';
  const values = {
    name: customer.name,
    company: company.companyName || '',
    balance: `${symbol}${round2(customer.balance).toLocaleString('en-US', { minimumFractionDigits: 2, maximumFractionDigits: 2 })}`,
    date: dayText(asOf || localDay()),
    last_purchase: dayText(customer.lastPurchase),
  };
  const text = fill(body, values);
  const html = text.split(/\n{2,}/).map((p) => `<p>${escapeHtml(p).replace(/\n/g, '<br>')}</p>`).join('');
  return { subject: fill(subject, values).replace(/\s+/g, ' ').trim(), text, html };
}

// Writes out one email per customer it is for and queues them. `customerIds`: the ones ticked; null for
// all of them. { batchId, queued, left: [{ name, reason }] } (left: ticked, but not for this message).
export async function queueMessages(message, customerIds, userId) {
  const company = await getSetting('company');
  return tx(async (client) => {
    const all = await recipients(message, client);
    const picked = customerIds ? all.filter((c) => customerIds.includes(c.id)) : all;
    const going = picked.filter((c) => c.sendable);
    const left = customerIds ? picked.filter((c) => !c.sendable).map((c) => ({ name: c.name, reason: c.reason })) : [];
    if (!going.length) return { batchId: null, queued: 0, left };
    const batch = (await client.query(
      `INSERT INTO customer_message_batches (kind, subject, body, as_of, idle_days, created_by) VALUES ($1, $2, $3, $4, $5, $6) RETURNING id`,
      [message.kind, message.subject, message.body, message.kind === 'balance' ? message.asOf || localDay() : null,
        message.kind === 'come_back' ? message.idleDays : null, userId],
    )).rows[0];
    const mails = going.map((c) => ({ c, mail: compose(c, message, company) }));
    await client.query(
      `INSERT INTO customer_messages (batch_id, customer_id, customer_name, recipient, subject, body)
       SELECT $1, x.customer_id, x.customer_name, x.recipient, x.subject, x.body
         FROM jsonb_to_recordset($2::jsonb) AS x(customer_id uuid, customer_name text, recipient text, subject text, body text)`,
      [batch.id, JSON.stringify(mails.map(({ c, mail }) => ({
        customer_id: c.id, customer_name: c.name, recipient: c.email, subject: mail.subject, body: mail.text,
      })))],
    );
    return { batchId: batch.id, queued: going.length, left };
  });
}

// --- Sending ---------------------------------------------------------------------------------------

const NOT_KNOWN = 'The mail server did not confirm this email after taking it; it may have gone out, so it was not sent again';

async function send(row) {
  const to = config.customerEmailTo || row.recipient;
  const html = row.body.split(/\n{2,}/).map((p) => `<p>${escapeHtml(p).replace(/\n/g, '<br>')}</p>`).join('');
  try {
    await sendMail({ to, subject: row.subject, text: row.body, html });
  } catch (e) {
    const why = e?.mayHaveBeenSent ? NOT_KNOWN : String(e?.message || e).slice(0, 500);
    if (!e?.mayHaveBeenSent && row.attempts < MAX_ATTEMPTS) {
      await query(
        `UPDATE customer_messages SET status = 'pending', last_error = $2, send_after = now() + make_interval(mins => $3) WHERE id = $1 AND status = 'sending'`,
        [row.id, why, RETRY_MINUTES[row.attempts - 1]],
      );
    } else {
      await query(`UPDATE customer_messages SET status = 'failed', last_error = $2 WHERE id = $1 AND status = 'sending'`, [row.id, why]);
    }
    console.error(`customer message ${row.id}: attempt ${row.attempts} of ${MAX_ATTEMPTS} failed (${e?.code || e?.name || 'error'})`);
    return;
  }
  await query(
    `UPDATE customer_messages SET status = 'sent', sent_at = now(), sent_to = $2, last_error = '' WHERE id = $1 AND status = 'sending'`,
    [row.id, to],
  );
}

// As the balance emails (balanceEmail.js): each row is taken by one server process and marked "sending"
// before the mail server is spoken to, so a sent one is never sent twice.
export async function sendDueCustomerMessages() {
  await query(
    `UPDATE customer_messages SET status = 'failed', last_error = 'The server stopped while sending this; it may have gone out, so it was not sent again'
      WHERE status = 'sending' AND claimed_at < now() - make_interval(mins => $1)`,
    [CUT_OFF_MINUTES],
  );
  for (let n = 0; n < PER_RUN; n++) {
    const { rows } = await query(
      `UPDATE customer_messages SET status = 'sending', claimed_at = now(), attempts = attempts + 1
        WHERE id = (SELECT id FROM customer_messages WHERE status = 'pending' AND send_after <= now()
                     ORDER BY send_after, created_at FOR UPDATE SKIP LOCKED LIMIT 1)
        RETURNING id, recipient, subject, body, attempts`,
    );
    if (!rows.length) break;
    await send(rows[0]);
  }
}

export function startCustomerMessageJob() {
  const run = () => sendDueCustomerMessages().catch((e) => console.error('customer messages:', e.message));
  setInterval(run, 5000).unref();
}

// --- What was sent ----------------------------------------------------------------------------------

export async function batches(limit = 20) {
  const { rows } = await query(
    `SELECT b.id, b.kind, b.subject, b.as_of, b.idle_days, b.created_at,
            nullif(trim(concat(u.first_name, ' ', u.last_name)), '') AS sent_by,
            count(m.id)::int AS total,
            count(m.id) FILTER (WHERE m.status = 'sent')::int AS sent,
            count(m.id) FILTER (WHERE m.status = 'failed')::int AS failed,
            count(m.id) FILTER (WHERE m.status IN ('pending', 'sending'))::int AS waiting
       FROM customer_message_batches b
       LEFT JOIN users u ON u.id = b.created_by
       LEFT JOIN customer_messages m ON m.batch_id = b.id
      GROUP BY b.id, u.first_name, u.last_name
      ORDER BY b.created_at DESC LIMIT $1`,
    [limit],
  );
  // the subject as read, with what is the same for every customer filled in ({name} stays a placeholder)
  const company = (await getSetting('company')).companyName || '';
  return rows.map((b) => ({
    id: b.id, kind: b.kind, subject: fill(b.subject, { company }), asOf: b.as_of ? new Date(b.as_of).toISOString().slice(0, 10) : null,
    idleDays: b.idle_days, createdAt: b.created_at, sentBy: b.sent_by || '',
    total: b.total, sent: b.sent, failed: b.failed, waiting: b.waiting,
  }));
}

export async function batchMessages(batchId) {
  const { rows } = await query(
    `SELECT id, customer_id, customer_name, recipient, sent_to, subject, body, status, attempts, last_error, sent_at, created_at
       FROM customer_messages WHERE batch_id = $1 ORDER BY lower(customer_name), id`,
    [batchId],
  );
  return rows.map((m) => ({
    id: m.id, customerId: m.customer_id, customerName: m.customer_name, to: m.sent_to || m.recipient,
    subject: m.subject, body: m.body, status: m.status === 'sending' ? 'pending' : m.status,
    note: m.last_error, sentAt: m.sent_at,
  }));
}
