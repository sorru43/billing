import 'dotenv/config';

function required(name) {
  const v = process.env[name];
  if (!v) throw new Error(`Missing required env var ${name}`);
  return v;
}

export const config = {
  env: process.env.NODE_ENV || 'development',
  port: Number(process.env.PORT || 3710),
  databaseUrl: required('DATABASE_URL'),
  jwtSecret: required('JWT_SECRET'),
  settingsEncKey: required('SETTINGS_ENC_KEY'),
  publicOrigin: process.env.PUBLIC_ORIGIN || 'http://localhost:3710',
  // Every origin allowed to make state-changing requests (comma-separated).
  // Lets the old and new domains both work during a domain move.
  allowedOrigins: (process.env.ALLOWED_ORIGINS || process.env.PUBLIC_ORIGIN || 'http://localhost:3710')
    .split(',').map((o) => o.trim().replace(/\/+$/, '')).filter(Boolean),
  // Paid invoices are kept this long after they are paid in full, then emailed to ARCHIVE_EMAIL and
  // deleted. Unpaid and part-paid invoices are never deleted.
  invoiceRetentionHours: Number(process.env.INVOICE_RETENTION_HOURS || 48),
  archiveEmail: (process.env.ARCHIVE_EMAIL || '').trim().toLowerCase(),
  // Customer balance emails (balanceEmail.js). CUSTOMER_EMAIL_TO: every automatic customer email goes to
  // this one address instead of the customer's. Set it on the demo and staging; leave it empty on the live site.
  customerEmailTo: (process.env.CUSTOMER_EMAIL_TO || '').trim().toLowerCase(),
  // How long a balance email waits after the change, so a quick fix sends one email, not two. Just over
  // the 5 minutes a new invoice can be cancelled in: a bill cancelled by mistake is never emailed.
  balanceEmailDelaySeconds: Math.max(1, Number(process.env.BALANCE_EMAIL_DELAY_SECONDS) || 360),
  // Settings → Email → "Send emails from": a Gmail account and its app password, saved in the app. The
  // server below is Gmail's; the GMAIL_SMTP_* variables exist only so tests can point it at a fake server.
  gmailSmtp: {
    host: process.env.GMAIL_SMTP_HOST || 'smtp.gmail.com',
    port: Number(process.env.GMAIL_SMTP_PORT || 465),
    secure: String(process.env.GMAIL_SMTP_SECURE || 'true') === 'true',
  },
  smtpDefaults: {
    host: process.env.SMTP_HOST || '',
    port: Number(process.env.SMTP_PORT || 465),
    secure: String(process.env.SMTP_SECURE || 'true') === 'true',
    user: process.env.SMTP_USER || '',
    pass: process.env.SMTP_PASSWORD || '',
    from: process.env.EMAIL_FROM || process.env.SMTP_USER || '',
  },
};
