import { query } from './db.js';
import { config } from './config.js';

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

// SMTP comes only from the server's .env (no in-app override).
export function getSmtp() {
  return config.smtpDefaults;
}
