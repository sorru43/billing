import { query } from './db.js';
import { getSetting } from './settings.js';
import { WAITING_SQL } from './balance.js';
import { config } from './config.js';
import { renderInvoicePdf } from './invoicePrint.js';
import { sendMail, escapeHtml } from './mailer.js';

const fmt = (sym, n) => `${sym}${Number(n).toLocaleString('en-US', { minimumFractionDigits: 2, maximumFractionDigits: 2 })}`;
const hoursText = (h) => `${h} hour${h === 1 ? '' : 's'}`;

// The retention window counts from the moment an invoice becomes fully paid, so an invoice
// paid days after it was made can still be reprinted or emailed before it is archived.
// Call this whenever an invoice's status changes to 'paid'. `db` is a pg client or { query }.
export const startRetentionWindow = (db, invoiceId) =>
  db.query(`UPDATE invoices SET expires_at = now() + make_interval(hours => $1) WHERE id = $2`, [
    config.invoiceRetentionHours,
    invoiceId,
  ]);

// `pending`: cheques / wires on this invoice not cleared yet (shown on the PDF, not counted as paid).
export async function invoiceEmail(inv, to, { archive, pending = [] }) {
  const company = await getSetting('company');
  const sym = company.currencySymbol || '$';
  const pdf = await renderInvoicePdf(inv, { pending });
  const subject = archive
    ? `[Archive] Invoice ${inv.invoice_number} – ${inv.customer_name}`
    : `Invoice ${inv.invoice_number} from ${company.companyName || 'us'}`;
  const intro = archive
    ? `This invoice was paid in full more than ${hoursText(config.invoiceRetentionHours)} ago and has been removed from the billing app. This email is now the only copy.`
    : `Please find your invoice attached.`;
  await sendMail({
    to,
    subject,
    text: `${intro}\n\nInvoice: ${inv.invoice_number}\nCustomer: ${inv.customer_name}\nTotal: ${fmt(sym, inv.total)}\nStatus: ${inv.status}`,
    html: `<p>${escapeHtml(intro)}</p>
      <table cellpadding="4" style="font-family:sans-serif;font-size:14px">
        <tr><td><b>Invoice</b></td><td>${escapeHtml(inv.invoice_number)}</td></tr>
        <tr><td><b>Customer</b></td><td>${escapeHtml(inv.customer_name)}</td></tr>
        <tr><td><b>Total</b></td><td>${escapeHtml(fmt(sym, inv.total))}</td></tr>
        <tr><td><b>Status</b></td><td>${escapeHtml(inv.status)}</td></tr>
      </table>`,
    attachments: [{ filename: `${inv.invoice_number}.pdf`, content: pdf, contentType: 'application/pdf' }],
  });
}

// Email the invoice to the private archive address, then hard-delete it.
// The delete only happens after the email is accepted by the SMTP server, so a
// mail outage never loses an invoice: it stays and is retried.
export async function archiveAndDelete(id) {
  const { rows } = await query(`SELECT * FROM invoices WHERE id = $1`, [id]);
  const inv = rows[0];
  if (!inv) return { ok: false, error: 'Invoice not found' };
  // Only fully paid invoices are ever removed; anything with a balance owed is kept.
  if (inv.status !== 'paid') return { ok: false, error: 'Invoice has a balance owed; kept' };
  const { archiveEmail } = config;
  if (!archiveEmail) {
    const error = 'No archive email is configured on the server (ARCHIVE_EMAIL in server/.env).';
    await query(`UPDATE invoices SET archive_error = $1 WHERE id = $2`, [error, id]);
    return { ok: false, error };
  }
  try {
    await invoiceEmail(inv, archiveEmail, { archive: true });
  } catch (e) {
    const error = `Email failed: ${String(e.message).slice(0, 300)}`;
    await query(`UPDATE invoices SET archive_attempts = archive_attempts + 1, archive_error = $1 WHERE id = $2`, [error, id]);
    return { ok: false, error };
  }
  // Ensure the permanent sales ledger marks the active invoice as deleted, but preserves all sales values
  await query(`UPDATE customer_sales_records SET invoice_deleted = true WHERE invoice_id = $1 OR (invoice_id IS NULL AND invoice_number = $2)`, [id, inv.invoice_number]);
  await query(`DELETE FROM invoices WHERE id = $1 AND status = 'paid'`, [id]);
  return { ok: true };
}

// When a paid invoice's retention window ends (INVOICE_RETENTION_HOURS after it was paid) it is
// emailed to ARCHIVE_EMAIL and then deleted. If the email fails it is kept and retried on the next run.
let running = false;
let warnedNoArchive = false;
export async function purgeExpiredInvoices() {
  if (running) return;
  // Without an archive address nothing can be archived, so nothing is deleted: say so once, not
  // once per invoice every run (that filled the logs with thousands of identical lines).
  if (!config.archiveEmail) {
    if (!warnedNoArchive) console.log('[purge] off: no ARCHIVE_EMAIL in server/.env, so paid invoices are kept');
    warnedNoArchive = true;
    return;
  }
  running = true;
  try {
    // An invoice with a cheque / wire still waiting (pending or deposited) is kept until that payment is cleared,
    // bounced or cancelled.
    const { rows } = await query(
      `SELECT i.id, i.invoice_number FROM invoices i
        WHERE i.expires_at <= now() AND i.status = 'paid'
          AND NOT EXISTS (SELECT 1 FROM customer_payments p WHERE p.invoice_id = i.id AND p.status ${WAITING_SQL})
        ORDER BY i.expires_at LIMIT 50`,
    );
    for (const { id, invoice_number } of rows) {
      const r = await archiveAndDelete(id);
      console.log(`[purge] ${invoice_number}: ${r.ok ? 'emailed to archive and deleted' : r.error}`);
    }
    // A cancelled invoice was never a sale: after the same window it goes without an archive email.
    await query(`DELETE FROM invoices WHERE status = 'cancelled' AND expires_at <= now()`);
  } catch (e) {
    console.error('[purge] failed', e);
  } finally {
    running = false;
  }
}
