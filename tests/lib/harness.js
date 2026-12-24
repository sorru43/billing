// Test harness: a fresh throwaway Postgres database, the real API server on its own port, and a small
// cookie-keeping API client. Nothing here touches the dev database in server/.env.
//
// Needs a local Postgres where the test user may create databases: TEST_PG_ADMIN_URL, or else the
// login in server/.env's DATABASE_URL (only its user / password / host are used: tests connect to the
// "postgres" database to create their own throwaway ones, never to the dev database itself).
import { spawn, execFileSync } from 'node:child_process';
import fs from 'node:fs';
import { createRequire } from 'node:module';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

export const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..');
const SERVER = path.join(ROOT, 'server');
const TESTS = path.join(ROOT, 'tests');
const pg = createRequire(path.join(SERVER, 'package.json'))('pg');
pg.types.setTypeParser(1700, (v) => (v === null ? null : Number(v)));
pg.types.setTypeParser(1082, (v) => v);

function adminUrl() {
  if (process.env.TEST_PG_ADMIN_URL) return process.env.TEST_PG_ADMIN_URL;
  let env = '';
  try {
    env = fs.readFileSync(path.join(SERVER, '.env'), 'utf8');
  } catch {
    throw new Error('Set TEST_PG_ADMIN_URL (e.g. postgres://user:pass@localhost:5432/postgres) or add DATABASE_URL to server/.env');
  }
  const m = env.match(/^DATABASE_URL\s*=\s*["']?([^"'\r\n]+)/m);
  if (!m) throw new Error('No DATABASE_URL in server/.env: set TEST_PG_ADMIN_URL');
  return m[1].trim().replace(/\/[^/?]*(\?.*)?$/, '/postgres');
}
export const ADMIN_URL = adminUrl();
export const ADMIN = { email: 'admin@test.local', password: 'Admin-Test-12345' };

const dbUrl = (name) => ADMIN_URL.replace(/\/[^/]*$/, `/${name}`);

async function recreateDb(name) {
  const c = new pg.Client({ connectionString: ADMIN_URL });
  await c.connect();
  try {
    await c.query(`DROP DATABASE IF EXISTS ${name} WITH (FORCE)`);
    await c.query(`CREATE DATABASE ${name}`);
  } finally {
    await c.end();
  }
}

async function dropDb(name) {
  const c = new pg.Client({ connectionString: ADMIN_URL });
  await c.connect();
  try {
    await c.query(`DROP DATABASE IF EXISTS ${name} WITH (FORCE)`);
  } finally {
    await c.end();
  }
}

// Start a server on a fresh database. Returns { url, db, stop }.
// keep: leave the database after stop (for looking at it by hand).
// TEST_SLOT=1..9 runs a second copy of the suites beside the first on the same Postgres: its databases
// get a _s<slot> suffix and its servers move up <slot> × 1000 ports.
const SLOT = Number(process.env.TEST_SLOT || 0);
// The same move for the few files that start their own server instead of using startServer.
export const slotted = (name, port) => (SLOT ? { name: `${name}_s${SLOT}`, port: port + SLOT * 1000 } : { name, port });

// env: more variables for the server (SMTP_* for a test that reads the mail sent).
export async function startServer({ name = 'billing_autotest', port = 3799, keep = false, env: extraEnv = {} } = {}) {
  if (SLOT) {
    name = `${name}_s${SLOT}`;
    port += SLOT * 1000;
  }
  await recreateDb(name);
  const env = {
    PATH: process.env.PATH,
    SystemRoot: process.env.SystemRoot,
    NODE_ENV: 'test',
    PORT: String(port),
    DATABASE_URL: dbUrl(name),
    JWT_SECRET: 'test-secret-test-secret-test-secret-0123456789',
    SETTINGS_ENC_KEY: '0'.repeat(64),
    PUBLIC_ORIGIN: `http://127.0.0.1:${port}`,
    ALLOWED_ORIGINS: `http://127.0.0.1:${port},http://localhost:${port}`,
    ADMIN_EMAIL: ADMIN.email,
    ADMIN_PASSWORD: ADMIN.password,
    ADMIN_FIRST_NAME: 'Test',
    ADMIN_LAST_NAME: 'Admin',
    INVOICE_RETENTION_HOURS: '48',
    ARCHIVE_EMAIL: '',
    ...extraEnv,
  };
  // cwd = tests/, so dotenv finds no .env and only the values above are used.
  execFileSync(process.execPath, [path.join(SERVER, 'src', 'migrate.js')], { cwd: TESTS, env, stdio: 'pipe' });
  const proc = spawn(process.execPath, [path.join(SERVER, 'src', 'index.js')], { cwd: TESTS, env, stdio: ['ignore', 'pipe', 'pipe'] });
  let log = '';
  proc.stdout.on('data', (d) => { log += d; });
  proc.stderr.on('data', (d) => { log += d; });
  const url = `http://127.0.0.1:${port}`;
  for (let i = 0; ; i++) {
    try {
      await fetch(`${url}/api/auth/me`);
      break;
    } catch {
      if (i > 100 || proc.exitCode != null) throw new Error(`Server did not start:\n${log}`);
      await new Promise((r) => setTimeout(r, 100));
    }
  }
  const db = new pg.Pool({ connectionString: dbUrl(name), max: 3 });
  return {
    url,
    db,
    log: () => log,
    running: () => proc.exitCode === null && proc.signalCode === null,
    // Run the migrations again on this database (they are written to be re-run on every deploy).
    migrate: () => execFileSync(process.execPath, [path.join(SERVER, 'src', 'migrate.js')], { cwd: TESTS, env, stdio: 'pipe' }),
    async stop() {
      await db.end();
      proc.kill();
      await new Promise((r) => (proc.exitCode != null ? r() : proc.once('exit', r)));
      if (!keep) await dropDb(name);
    },
  };
}

// API client that keeps the session cookie, like the browser does.
export class Api {
  constructor(base) {
    this.base = base;
    this.cookie = '';
  }

  async req(method, url, body) {
    const res = await fetch(`${this.base}/api${url}`, {
      method,
      headers: {
        'X-Requested-With': 'XMLHttpRequest',
        ...(body !== undefined ? { 'Content-Type': 'application/json' } : {}),
        ...(this.cookie ? { Cookie: this.cookie } : {}),
      },
      body: body !== undefined ? JSON.stringify(body) : undefined,
    });
    for (const c of res.headers.getSetCookie?.() || []) {
      const [pair] = c.split(';');
      if (pair.startsWith('billing_session=')) this.cookie = pair.endsWith('=') ? '' : pair;
    }
    const type = res.headers.get('content-type') || '';
    const json = type.includes('json') ? await res.json() : null;
    return { status: res.status, body: json, data: json?.data, message: json?.message, headers: res.headers, res };
  }

  get(url, params) {
    const qs = params ? `?${new URLSearchParams(Object.entries(params).filter(([, v]) => v !== undefined && v !== ''))}` : '';
    return this.req('GET', url + qs);
  }
  post(url, body = {}) { return this.req('POST', url, body); }
  put(url, body = {}) { return this.req('PUT', url, body); }
  patch(url, body = {}) { return this.req('PATCH', url, body); }
  del(url) { return this.req('DELETE', url); }

  async login(email, password) {
    const r = await this.post('/auth/login', { email, password });
    if (r.status !== 200) throw new Error(`Login failed for ${email}: ${r.status} ${r.message}`);
    return this;
  }
}

// Throws with the server's message when a call did not return the expected status.
export function expectStatus(r, status, what = '') {
  if (r.status !== status) {
    throw new Error(`${what || 'request'}: expected ${status}, got ${r.status} ${r.message || ''} ${JSON.stringify(r.body?.errors || '')}`);
  }
  return r;
}

export const today = () => new Date().toLocaleDateString('en-CA');
export const daysAgo = (n) => {
  const d = new Date();
  d.setDate(d.getDate() - n);
  return d.toLocaleDateString('en-CA');
};
