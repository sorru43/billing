import { query } from './db.js';
import { config } from './config.js';
import { decrypt } from './secrets.js';

// `db`: a transaction's client, when called inside one: reading through the shared pool there could
// starve it (many transactions each holding a connection and waiting for another).
export async function getSetting(key, db = null) {
  const { rows } = await (db ? db.query('SELECT value FROM settings WHERE key = $1', [key]) : query('SELECT value FROM settings WHERE key = $1', [key]));
  return rows[0]?.value ?? {};
}

export async function setSetting(key, value) {
  await query(
    `INSERT INTO settings (key, value) VALUES ($1, $2)
     ON CONFLICT (key) DO UPDATE SET value = EXCLUDED.value`,
    [key, JSON.stringify(value)],
  );
}

// Who emails are sent as: the Gmail account saved in Settings → Email (its app password kept encrypted),
// else the server's own SMTP_* in server/.env. `source` says which.
export async function getSmtp(db = null) {
  const e = await getSetting('email', db);
  if (e.senderGmail && e.senderPasswordEnc) {
    let pass = '';
    try {
      pass = decrypt(e.senderPasswordEnc);
    } catch {
      pass = ''; // saved under another SETTINGS_ENC_KEY: fall back to the server's own
    }
    if (pass) return { ...config.gmailSmtp, user: e.senderGmail, pass, from: e.senderGmail, source: 'gmail' };
  }
  return { ...config.smtpDefaults, source: 'server' };
}
