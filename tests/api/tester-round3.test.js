// Independent QA, round 3: the Unpaid report's date range (screen data and emailed report) and the
// product import's error list when tx() re-runs it after a deadlock.
// Own server (with a fake SMTP server so /reports/send really sends), database billing_autotest_qa_r3, port 3791.
import { test, before, after, describe } from 'node:test';
import assert from 'node:assert/strict';
import net from 'node:net';
import path from 'node:path';
import { spawn, execFileSync } from 'node:child_process';
import { createRequire } from 'node:module';
import { ROOT, Api, ADMIN, ADMIN_URL, expectStatus, today, daysAgo, slotted } from '../lib/harness.js';
import * as fx from '../lib/fixtures.js';

const pg = createRequire(path.join(ROOT, 'server', 'package.json'))('pg');
const { name: DB, port: PORT } = slotted('billing_autotest_qa_r3', 3791);
const dbUrl = ADMIN_URL.replace(/\/[^/]*$/, `/${DB}`);

// A tiny SMTP server that accepts everything and keeps each message.
function fakeSmtp() {
  const mails = [];
  const server = net.createServer((sock) => {
    sock.setEncoding('utf8');
    let buf = '';
    let inData = false;
    let msg = '';
    sock.write('220 qa ESMTP\r\n');
    sock.on('data', (chunk) => {
      buf += chunk;
      let i;
      while ((i = buf.indexOf('\r\n')) >= 0) {
        const line = buf.slice(0, i);
        buf = buf.slice(i + 2);
        if (inData) {
          if (line === '.') {
            inData = false;
            mails.push(msg);
            msg = '';
            sock.write('250 OK queued\r\n');
          } else msg += `${line.startsWith('..') ? line.slice(1) : line}\n`;
          continue;
        }
        const cmd = line.slice(0, 4).toUpperCase();
        if (cmd === 'EHLO') sock.write('250-qa\r\n250-AUTH PLAIN\r\n250 8BITMIME\r\n');
        else if (cmd === 'HELO') sock.write('250 qa\r\n');
        else if (cmd === 'AUTH') sock.write('235 2.7.0 OK\r\n');
        else if (cmd === 'DATA') { inData = true; sock.write('354 go\r\n'); }
        else if (cmd === 'QUIT') { sock.write('221 bye\r\n'); sock.end(); }
        else sock.write('250 OK\r\n');
      }
    });
    sock.on('error', () => {});
  });
  return new Promise((resolve) => server.listen(0, '127.0.0.1', () => resolve({ server, mails, port: server.address().port })));
}

// The text of one attachment (by file-name pattern) in a raw MIME message.
function attachment(raw, nameRe) {
  const lines = raw.split('\n');
  const at = lines.findIndex((l) => nameRe.test(l));
  if (at < 0) return null;
  let start = at;
  while (start < lines.length && lines[start].trim() !== '') start++;
  let enc = '';
  for (let k = at - 6; k < start; k++) if (/Content-Transfer-Encoding:\s*(\S+)/i.test(lines[k] || '')) enc = RegExp.$1.toLowerCase();
  const body = [];
  for (let k = start + 1; k < lines.length && !lines[k].startsWith('--'); k++) body.push(lines[k]);
  if (enc === 'base64') return Buffer.from(body.join(''), 'base64').toString('utf8');
  if (enc === 'quoted-printable') return body.join('\n').replace(/=\n/g, '').replace(/=([0-9A-F]{2})/g, (_, h) => String.fromCharCode(parseInt(h, 16)));
  return body.join('\n');
}

let proc;
let smtp;
let db;
let admin;
let prod;
let log = '';

async function adminSql(sql) {
  const c = new pg.Client({ connectionString: ADMIN_URL });
  await c.connect();
  try { return await c.query(sql); } finally { await c.end(); }
}

before(async () => {
  smtp = await fakeSmtp();
  await adminSql(`DROP DATABASE IF EXISTS ${DB} WITH (FORCE)`);
  await adminSql(`CREATE DATABASE ${DB}`);
  const env = {
    PATH: process.env.PATH, SystemRoot: process.env.SystemRoot, NODE_ENV: 'test', PORT: String(PORT), DATABASE_URL: dbUrl,
    JWT_SECRET: 'test-secret-test-secret-test-secret-0123456789', SETTINGS_ENC_KEY: '0'.repeat(64),
    PUBLIC_ORIGIN: `http://127.0.0.1:${PORT}`, ALLOWED_ORIGINS: `http://127.0.0.1:${PORT},http://localhost:${PORT}`,
    ADMIN_EMAIL: ADMIN.email, ADMIN_PASSWORD: ADMIN.password, ADMIN_FIRST_NAME: 'Test', ADMIN_LAST_NAME: 'Admin',
    INVOICE_RETENTION_HOURS: '48', ARCHIVE_EMAIL: '',
    SMTP_HOST: '127.0.0.1', SMTP_PORT: String(smtp.port), SMTP_SECURE: 'false', SMTP_USER: 'qa', SMTP_PASSWORD: 'qa', EMAIL_FROM: 'qa@test.local',
  };
  const tests = path.join(ROOT, 'tests');
  execFileSync(process.execPath, [path.join(ROOT, 'server', 'src', 'migrate.js')], { cwd: tests, env, stdio: 'pipe' });
  proc = spawn(process.execPath, [path.join(ROOT, 'server', 'src', 'index.js')], { cwd: tests, env, stdio: ['ignore', 'pipe', 'pipe'] });
  proc.stdout.on('data', (d) => { log += d; });
  proc.stderr.on('data', (d) => { log += d; });
  for (let i = 0; ; i++) {
    try {
      await fetch(`http://127.0.0.1:${PORT}/api/auth/me`);
      break;
    } catch {
      if (i > 100 || proc.exitCode != null) throw new Error(`Server did not start:\n${log}`);
      await new Promise((r) => setTimeout(r, 100));
    }
  }
  db = new pg.Pool({ connectionString: dbUrl, max: 3 });
  admin = await new Api(`http://127.0.0.1:${PORT}`).login(ADMIN.email, ADMIN.password);
  prod = await fx.product(admin, { price: 10, quantity: 1000000 });
});

after(async () => {
  await db?.end();
  if (proc) {
    proc.kill();
    await new Promise((r) => (proc.exitCode != null ? r() : proc.once('exit', r)));
  }
  smtp?.server.close();
  await adminSql(`DROP DATABASE IF EXISTS ${DB} WITH (FORCE)`);
});

const pendingOf = async (invoiceId) => (await fx.getInvoice(admin, invoiceId)).payments.filter((p) => p.status === 'pending');
const numbers = (view) => view.rows.map((r) => r.number);

describe('Unpaid report: date range with adjustments inside and outside it', () => {
  const ids = {};
  before(async () => {
    const c = await fx.customer(admin, { name: 'QA Unpaid Range' });
    // a bounce charge (ADJ) on a given day: a cheque received that day, bounced that day with a charge
    const chargeOn = async (days, ref) => {
      const inv = await fx.invoice(admin, { customer: c, product: prod, amount: 10, invoiceDate: daysAgo(days), payment: { check: 10, checkNumber: ref } });
      const [p] = await pendingOf(inv.id);
      const r = expectStatus(await admin.post(`/payments/${p.id}/bounce`, { bouncedAt: daysAgo(days), bounceCharge: 7 }), 200, 'bounce');
      return { invoice: inv.invoiceNumber, adj: r.data.charge.number };
    };
    ids.old = await chargeOn(40, 'OLD');
    ids.edge = await chargeOn(10, 'EDGE');
    ids.now = await chargeOn(0, 'NOW');
    // a paid adjustment never shows
    const paidOne = await chargeOn(0, 'PAIDADJ');
    ids.paidAdj = paidOne.adj;
    // mark it paid directly (a cash payment would settle the oldest bills first)
    await db.query(`UPDATE customer_adjustments SET paid_amount = amount, status = 'paid' WHERE adjustment_number = $1`, [ids.paidAdj]);
    // an archived invoice whose cleared cheque bounced today: an ADJ linked to the sale
    const arch = await fx.invoice(admin, { customer: c, product: prod, amount: 55, payment: { check: 55, checkNumber: 'ARCH' } });
    const [ap] = await pendingOf(arch.id);
    expectStatus(await admin.post(`/payments/${ap.id}/clear`, {}), 200, 'clear');
    await db.query(`UPDATE customer_sales_records SET invoice_deleted = true WHERE invoice_id = $1`, [arch.id]);
    await db.query(`DELETE FROM invoices WHERE id = $1`, [arch.id]);
    const b = expectStatus(await admin.post(`/payments/${ap.id}/bounce`, {}), 200, 'bounce archived');
    ids.archAdj = b.data.adjustments[0].number;
  });

  const view = async (q) => expectStatus(await admin.get('/reports/view', { type: 'unpaid', ...q }), 200, `unpaid ${JSON.stringify(q)}`).data;

  test('from..until keeps only what is inside, both ends inclusive', async () => {
    const v = await view({ from: daysAgo(10), until: today() });
    const n = numbers(v);
    for (const x of [ids.edge.adj, ids.now.adj, ids.archAdj, ids.edge.invoice, ids.now.invoice]) assert.ok(n.includes(x), `${x} missing`);
    for (const x of [ids.old.adj, ids.old.invoice, ids.paidAdj]) assert.ok(!n.includes(x), `${x} should be out`);
    const other = v.summary.find((s) => s.label === 'Other Amounts Owed');
    assert.equal(other?.value, 3);
  });

  test('from only / until only / a range with no adjustments / no range', async () => {
    assert.ok(!numbers(await view({ from: daysAgo(9) })).includes(ids.edge.adj), 'from is inclusive, not earlier');
    const untilOnly = numbers(await view({ until: daysAgo(30) }));
    assert.ok(untilOnly.includes(ids.old.adj) && untilOnly.includes(ids.old.invoice));
    assert.ok(!untilOnly.includes(ids.now.adj));
    const none = await view({ from: daysAgo(25), until: daysAgo(20) });
    assert.equal(none.summary.find((s) => s.label === 'Other Amounts Owed'), undefined);
    const all = numbers(await view({}));
    for (const x of [ids.old.adj, ids.edge.adj, ids.now.adj, ids.archAdj]) assert.ok(all.includes(x));
    assert.ok(!all.includes(ids.paidAdj));
    // Still Owed adds up the rows
    const v = await view({ from: daysAgo(10), until: today() });
    const owed = v.rows.reduce((a, r) => a + Number(String(r.owed).replace(/[$,]/g, '')), 0);
    const still = Number(String(v.summary.find((s) => s.label === 'Still Owed').value).replace(/[$,]/g, ''));
    assert.equal(Math.round(owed * 100), Math.round(still * 100));
  });

  test('POST /reports/send emails the same rows (PDF + CSV) for the same range', async () => {
    const before = smtp.mails.length;
    const r = expectStatus(await admin.post('/reports/send', { type: 'unpaid', to: 'qa-reports@test.local', from: daysAgo(10), until: today() }), 200, 'send');
    const v = await view({ from: daysAgo(10), until: today() });
    assert.equal(r.data.rows, v.rows.length);
    assert.equal(smtp.mails.length, before + 1);
    const raw = smtp.mails.at(-1);
    assert.match(raw, /unpaid-report-[\d-]+\.pdf/);
    const csv = attachment(raw, /filename="?unpaid-report-[\d-]+\.csv/);
    assert.ok(csv, 'csv attachment');
    for (const x of [ids.edge.adj, ids.now.adj, ids.archAdj]) assert.ok(csv.includes(x), `${x} missing from the emailed CSV`);
    for (const x of [ids.old.adj, ids.paidAdj, ids.old.invoice]) assert.ok(!csv.includes(x), `${x} should not be in the emailed CSV`);
    // until only, and bad dates
    expectStatus(await admin.post('/reports/send', { type: 'unpaid', to: 'qa-reports@test.local', until: daysAgo(30) }), 200, 'send until only');
    assert.ok(attachment(smtp.mails.at(-1), /filename="?unpaid-report-[\d-]+\.csv/).includes(ids.old.adj));
    assert.equal((await admin.post('/reports/send', { type: 'unpaid', to: 'qa-reports@test.local', from: '2026-02-30' })).status, 422);
    assert.equal((await admin.get('/reports/view', { type: 'unpaid', until: 'x' })).status, 422);
  });
});

describe('product import: preview and import list the same errors, also when tx() re-runs it', () => {
  const post = async (csv, q) => {
    const res = await fetch(`http://127.0.0.1:${PORT}/api/products/import?${new URLSearchParams(q)}`, {
      method: 'POST',
      headers: { 'X-Requested-With': 'XMLHttpRequest', 'Content-Type': 'text/csv', Cookie: admin.cookie },
      body: csv,
    });
    const j = await res.json();
    return { status: res.status, data: j.data, message: j.message };
  };
  let x;
  let y;
  before(async () => {
    // a saved matrix item with Flavor x Strength, so a row without a strength is a "misfit" error found inside run()
    const seed = 'name,cost,price,qty\nQA Juice R3 (Mint 3MG),1,2,5\nQA Juice R3 (Mint 6MG),1,2,5\n';
    const s = await post(seed, { mode: 'skip' });
    assert.equal(s.status, 200, s.message);
    x = await fx.product(admin, { name: 'QA Import X', price: 5, quantity: 10 });
    y = await fx.product(admin, { name: 'QA Import Y', price: 5, quantity: 10 });
  });
  const file = () => [
    'name,cost,price,qty',
    'QA Import Y,1,9,10', // updated first
    'QA Import X,1,9,10', // then this one
    ',1,2,3', // no name
    'QA Bad Cost,-5,2,3', // bad cost
    'QA Juice R3 (Berry),1,2,3', // no strength for the saved matrix item (found inside run)
    'QA Import New R3,1,2,3',
  ].join('\n');

  test('preview and real import give the same error count and messages', async () => {
    const pv = await post(file(), { mode: 'update', dryRun: '1' });
    assert.equal(pv.status, 200, pv.message);
    const im = await post(file(), { mode: 'update' });
    assert.equal(im.status, 200, im.message);
    assert.equal(pv.data.failed, 3);
    assert.equal(im.data.failed, pv.data.failed);
    assert.deepEqual(im.data.errors.map((e) => `${e.row} ${e.message}`), pv.data.errors.map((e) => `${e.row} ${e.message}`));
    assert.ok(pv.data.errors.some((e) => /no strength/.test(e.message)));
  });

  test('an import picked as a deadlock victim and re-run still lists each error once', async () => {
    const statDeadlocks = async () => {
      await db.query('SELECT pg_stat_clear_snapshot()');
      return Number((await db.query(`SELECT deadlocks FROM pg_stat_database WHERE datname = current_database()`)).rows[0].deadlocks);
    };
    const before0 = await statDeadlocks();
    // The import locks the rows it updates in id order. Hold the later one, let the import take the
    // earlier one and wait for ours, then ask for the earlier one: the import waited first, so Postgres
    // picks it as the victim after deadlock_timeout and tx() runs it again.
    const [first, second] = [x.id, y.id].sort();
    const cl = await db.connect();
    let im;
    try {
      await cl.query('BEGIN');
      await cl.query('SELECT 1 FROM products WHERE id = $1 FOR UPDATE', [second]);
      const started = Date.now();
      const pending = post(file(), { mode: 'update' });
      await new Promise((r) => setTimeout(r, 400));
      await cl.query('SELECT 1 FROM products WHERE id = $1 FOR UPDATE', [first]); // returns once the import is aborted
      await cl.query('ROLLBACK');
      im = await pending;
      im.ms = Date.now() - started;
    } finally {
      cl.release();
    }
    assert.equal(im.status, 200, `${im.status} ${im.message}`);
    await new Promise((r) => setTimeout(r, 700));
    const deadlocks = (await statDeadlocks()) - before0;
    assert.ok(deadlocks >= 1, `no deadlock happened (import took ${im.ms}ms), so the re-run path was not exercised`);
    const msgs = im.data.errors.map((e) => `${e.row} ${e.message}`);
    assert.equal(im.data.failed, 3, `errors after a re-run: ${JSON.stringify(msgs)}`);
    assert.equal(new Set(msgs).size, msgs.length, 'no error listed twice');
    assert.match(im.message, /3 with errors/);
  });
});
