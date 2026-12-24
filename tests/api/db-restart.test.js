// Postgres restarts on its own now and then (a server update). Every connection the app holds is cut; the app
// must stay up, fail only what was being saved at that moment, and work again by itself.
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { startServer, Api, ADMIN, expectStatus } from '../lib/harness.js';
import * as fx from '../lib/fixtures.js';

let srv;
let admin;
before(async () => {
  srv = await startServer({ name: 'billing_autotest_db_restart' });
  admin = await new Api(srv.url).login(ADMIN.email, ADMIN.password);
});
after(async () => {
  await srv?.stop();
});

const wait = (ms) => new Promise((r) => setTimeout(r, ms));
const until = async (check, what) => {
  for (let i = 0; i < 100; i++) {
    if (await check()) return;
    await wait(50);
  }
  throw new Error(`timed out: ${what}`);
};

// Cuts the app's connections as a restart does: the same error (57P01) on each. Returns how many.
const cut = async (db) => (await db.query(
  `SELECT pg_terminate_backend(pid) FROM pg_stat_activity
    WHERE datname = current_database() AND pid <> ALL($1::int[])`, [[(await db.query('SELECT pg_backend_pid() AS pid')).rows[0].pid]],
)).rowCount;

// Is a request of the app waiting for what `db` holds? Inside a transaction Postgres goes on showing the list of
// connections as first read, so it is cleared before each look.
const someoneWaits = async (db) => {
  await db.query('SELECT pg_stat_clear_snapshot()');
  return (await db.query(
    `SELECT 1 FROM pg_locks l JOIN pg_stat_activity a ON a.pid = l.pid WHERE a.datname = current_database() AND NOT l.granted`,
  )).rowCount > 0;
};

test('connections cut while idle: the app stays up and the next request works', async () => {
  await Promise.all(Array.from({ length: 6 }, () => admin.get('/products')));
  const me = await srv.db.connect();
  try {
    assert.ok((await cut(me)) >= 1, 'the app had connections to cut');
  } finally {
    me.release();
  }
  await until(() => !srv.running() || /database connection lost/.test(srv.log()), 'the app noticed');
  assert.ok(srv.running(), `the app went down:\n${srv.log()}`);
  expectStatus(await admin.get('/products'), 200, 'after the cut');
});

test('connection cut in the middle of a save: that save fails whole, the app stays up, saving again works', async () => {
  const c = await fx.customer(admin);
  const p = await fx.product(admin, { quantity: 10 });
  const body = {
    invoiceDate: new Date().toLocaleDateString('en-CA'), customerName: c.name, customerId: c.id, priceLevel: 'selling',
    items: [{ productId: p.id, quantity: 2, rate: 10 }], payment: { isNotPaid: true },
  };
  const count = async () => (await srv.db.query('SELECT count(*)::int AS n FROM invoices')).rows[0].n;
  const stock = async () => (await srv.db.query('SELECT quantity FROM products WHERE id = $1', [p.id])).rows[0].quantity;

  // hold the product's row, so the save stops half way through, waiting for it
  const me = await srv.db.connect();
  let saving;
  try {
    await me.query('BEGIN');
    await me.query('SELECT 1 FROM products WHERE id = $1 FOR UPDATE', [p.id]);
    saving = admin.post('/invoices', body).catch((e) => ({ status: 0, message: e.message }));
    await until(() => someoneWaits(me), 'the save waits for the row');
    await cut(me);
    await me.query('ROLLBACK');
  } finally {
    me.release();
  }
  const r = await saving;
  await wait(200);
  assert.ok(srv.running(), `the app went down:\n${srv.log()}`);
  assert.equal(r.status, 500);
  assert.equal(r.message, 'Something went wrong. Please try again.');
  assert.equal(await count(), 0, 'nothing half saved');
  assert.equal(await stock(), 10);

  expectStatus(await admin.post('/invoices', body), 201, 'saving again');
  assert.equal(await count(), 1);
  assert.equal(await stock(), 8);
});

test('connection cut while the session is being checked: an error to try again after, not a sign-out', async () => {
  const me = await srv.db.connect();
  let asking;
  try {
    await me.query('BEGIN');
    await me.query('LOCK TABLE users IN ACCESS EXCLUSIVE MODE');
    asking = admin.get('/products');
    await until(() => someoneWaits(me), 'the check waits');
    await cut(me);
    await me.query('ROLLBACK');
  } finally {
    me.release();
  }
  assert.equal((await asking).status, 500);
  expectStatus(await admin.get('/products'), 200, 'still signed in');
  assert.ok(srv.running());
});

test('a session that is not valid is still refused', async () => {
  const bad = new Api(srv.url);
  assert.equal((await bad.get('/products')).status, 401);
  bad.cookie = 'billing_session=not-a-session';
  const r = await bad.get('/products');
  assert.equal(r.status, 401);
  assert.equal(r.message, 'Session expired');
  assert.equal(bad.cookie, '', 'the bad cookie is cleared');
});
