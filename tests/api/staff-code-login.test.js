// Staff have no profile (owner's request): an employee signs in with an employee code (the username)
// and the password the admin gave them, and changes nothing of their own login. Only the admin's own
// account keeps a profile. The admin resets a staff password on Users, which signs them out everywhere.
// Own database billing_autotest_staff_code, port 3815.
import { test, before, after, describe } from 'node:test';
import assert from 'node:assert/strict';
import { startServer, Api, ADMIN, expectStatus } from '../lib/harness.js';
import * as fx from '../lib/fixtures.js';

let srv;
let admin;
let roleId;
let seq = 1;

const REFUSED = 'Ask your admin to change your name, login or password';
const PASSWORD = 'Given-By-Admin-1';
const row = async (id) => (await srv.db.query(`SELECT * FROM users WHERE id = $1`, [id])).rows[0];
const employee = async (extra = {}) => {
  const code = String(4100 + seq++);
  const user = expectStatus(await admin.post('/users', { firstName: 'Emp', lastName: code, username: code, password: PASSWORD, roleId, status: true, ...extra }), 201, 'employee').data;
  return { code, user };
};

before(async () => {
  srv = await startServer({ name: 'billing_autotest_staff_code', port: 3815 });
  admin = await new Api(srv.url).login(ADMIN.email, ADMIN.password);
  roleId = expectStatus(await admin.post('/roles', { roleName: 'Code Login Role', status: true }), 201).data.id;
  expectStatus(await admin.put(`/roles/${roleId}/permissions`, { permissions: { dashboard: { view: true, create: false, edit: false, delete: false } } }), 200);
});
after(async () => {
  await srv?.stop();
});

describe('employee code login', () => {
  test('an employee with no email is stored with a NULL email and signs in with the code, in any letter case', async () => {
    const { user } = await employee({ username: 'Emp-AB7', email: '' });
    assert.equal(user.email, '', 'the API sends a blank, never null');
    assert.equal((await row(user.id)).email, null, 'stored as NULL');
    const api = await new Api(srv.url).login('emp-ab7', PASSWORD);
    const me = expectStatus(await api.get('/auth/me'), 200).data.user;
    assert.equal(me.username, 'Emp-AB7');
    assert.equal(me.email, '');
    await new Api(srv.url).login('EMP-AB7', PASSWORD);
    assert.equal((await new Api(srv.url).post('/auth/login', { email: 'emp-ab7', password: 'Wrong-Password-1' })).status, 401);
  });

  test('several employees without an email can exist, and are listed and searched without a "null"', async () => {
    const a = await employee();
    const b = await employee();
    assert.equal((await row(a.user.id)).email, null);
    assert.equal((await row(b.user.id)).email, null);
    const list = expectStatus(await admin.get('/users', { limit: 100 }), 200).data.users;
    assert.ok(list.filter((u) => [a.user.id, b.user.id].includes(u.id)).every((u) => u.email === ''));
    assert.ok(!JSON.stringify(list).includes('null@'));
    const found = expectStatus(await admin.get('/users', { search: a.code }), 200).data.users;
    assert.deepEqual(found.map((u) => u.id), [a.user.id]);
  });

  test('clearing the email on an edit stores NULL again', async () => {
    const { code, user } = await employee({ email: 'emp.clear@example.com' });
    assert.equal((await row(user.id)).email, 'emp.clear@example.com');
    expectStatus(await admin.put(`/users/${user.id}`, { firstName: 'Emp', username: code, email: '', roleId, status: true }), 200);
    assert.equal((await row(user.id)).email, null);
  });

  test('the employee code is unique ignoring case, and one is needed when there is no email', async () => {
    await employee({ username: 'Kiosk9' });
    const again = await admin.post('/users', { firstName: 'Dup', username: 'KIOSK9', password: PASSWORD, roleId, status: true });
    assert.equal(again.status, 422);
    assert.match(again.body.errors.username, /already has this employee code/);
    const none = await admin.post('/users', { firstName: 'None', username: '', email: '', password: PASSWORD, roleId, status: true });
    assert.equal(none.status, 422);
    assert.ok(none.body.errors.username);
    assert.equal((await admin.post('/users', { firstName: 'At', username: 'a@b', password: PASSWORD, roleId, status: true })).status, 422, 'no "@" in a code');
  });

  test("a payment taken by an employee with no email names them, never 'null'", async () => {
    const seller = await fx.staff(admin, srv.url, { invoices: { view: true, create: true }, invoices_unpaid: { view: true }, invoices_paid: { view: true }, customers: { view: true }, products: { view: true } }, { firstName: 'Nomail', lastName: 'Seller' });
    const product = await fx.product(admin, { price: 50 });
    const customer = await fx.customer(admin);
    await fx.invoice(seller, { customer, product, amount: 50, payment: { bank: 50, bankReference: 'W-CODE-1', bankMethod: 'wire' } });
    const text = JSON.stringify(expectStatus(await admin.get('/payments', { limit: 100 }), 200).data);
    assert.ok(!/"null"|null@/.test(text));
    assert.match(text, /"recordedBy":"Nomail Seller"/);
  });
});

describe('staff have no profile', () => {
  test('staff are refused changing their own name, email or password; nothing changes', async () => {
    const { code, user } = await employee();
    const api = await new Api(srv.url).login(code, PASSWORD);
    const before = await row(user.id);
    const calls = [
      ['profile', () => api.put('/auth/profile', { firstName: 'Mine', lastName: 'Now', phone: '555' })],
      ['email', () => api.put('/auth/email', { email: 'mine@example.com', currentPassword: PASSWORD })],
      ['password', () => api.put('/auth/password', { currentPassword: PASSWORD, newPassword: 'My-Own-Password-1' })],
      // refused before the body is read
      ['password, bad body', () => api.put('/auth/password', {})],
    ];
    for (const [what, call] of calls) {
      const r = await call();
      assert.equal(r.status, 403, what);
      assert.equal(r.message, REFUSED, what);
    }
    const now = await row(user.id);
    for (const k of ['first_name', 'last_name', 'phone', 'email', 'username', 'password_hash', 'token_version']) assert.equal(now[k], before[k], k);
    expectStatus(await api.get('/auth/me'), 200, 'still signed in');
    await new Api(srv.url).login(code, PASSWORD);
  });

  test('staff with every Users right still cannot edit or reset their own login, and the list says so', async () => {
    const all = { view: true, create: true, edit: true, delete: true };
    const office = await fx.staff(admin, srv.url, { users: all });
    const other = await employee();
    const me = expectStatus(await office.get('/auth/me'), 200).data.user;
    const body = { firstName: 'Self', username: 'self-made', email: 'self@example.com', roleId: me.roleId, status: true, password: 'Self-Chosen-12345' };
    for (const [what, call] of [
      ['edit', () => office.put(`/users/${me.id}`, body)],
      ['reset', () => office.put(`/users/${me.id}/password`, { password: 'Self-Chosen-12345' })],
    ]) {
      const r = await call();
      assert.equal(r.status, 403, what);
      assert.equal(r.message, REFUSED, what);
    }
    const mine = await row(me.id);
    assert.equal(mine.first_name, 'Staff');
    assert.equal(mine.username, office.username);
    assert.equal(mine.email, null);
    const list = expectStatus(await office.get('/users', { limit: 100 }), 200).data.users;
    assert.equal(list.find((u) => u.id === me.id).mayChange, false, 'their own row');
    assert.equal(list.find((u) => u.id === other.user.id).mayChange, true, 'another employee');
    await new Api(srv.url).login(office.username, office.password);
  });

  test('the admin keeps their own profile, login email and password change', async () => {
    const me = expectStatus(await admin.get('/auth/me'), 200).data.user;
    expectStatus(await admin.put('/auth/profile', { firstName: me.firstName, lastName: me.lastName, phone: me.phone || '' }), 200, 'profile');
    expectStatus(await admin.put('/auth/email', { email: ADMIN.email, currentPassword: ADMIN.password }), 200, 'email');
    expectStatus(await admin.put('/auth/password', { currentPassword: ADMIN.password, newPassword: ADMIN.password }), 200, 'password');
    expectStatus(await admin.get('/auth/me'), 200, 'still signed in');
  });
});

describe('the admin resets a staff password', () => {
  test('Reset Password signs the employee out everywhere; only the new password works', async () => {
    const { code, user } = await employee();
    const phone = await new Api(srv.url).login(code, PASSWORD);
    const till = await new Api(srv.url).login(code, PASSWORD);
    const version = (await row(user.id)).token_version;
    const r = expectStatus(await admin.put(`/users/${user.id}/password`, { password: 'Reset-By-Admin-22' }), 200, 'reset');
    assert.match(r.message, /Password reset for Emp/);
    assert.equal((await row(user.id)).token_version, version + 1);
    assert.equal((await phone.get('/auth/me')).status, 401, 'first session is out');
    assert.equal((await till.get('/auth/me')).status, 401, 'second session is out');
    assert.equal((await new Api(srv.url).post('/auth/login', { email: code, password: PASSWORD })).status, 401, 'the old password is dead');
    await new Api(srv.url).login(code, 'Reset-By-Admin-22');
  });

  test('a new password typed on Edit User signs them out too; an edit without one does not', async () => {
    const { code, user } = await employee();
    const api = await new Api(srv.url).login(code, PASSWORD);
    const body = { firstName: 'Emp', lastName: 'Edited', username: code, email: '', roleId, status: true };
    expectStatus(await admin.put(`/users/${user.id}`, body), 200);
    expectStatus(await api.get('/auth/me'), 200, 'a plain edit keeps them signed in');
    expectStatus(await admin.put(`/users/${user.id}`, { ...body, password: 'Edit-Form-Reset-3' }), 200);
    assert.equal((await api.get('/auth/me')).status, 401);
    await new Api(srv.url).login(code, 'Edit-Form-Reset-3');
  });

  test('a short password is refused and the old one keeps working', async () => {
    const { code, user } = await employee();
    assert.equal((await admin.put(`/users/${user.id}/password`, { password: 'short' })).status, 422);
    await new Api(srv.url).login(code, PASSWORD);
  });

  test('staff without Users rights cannot reset anyone', async () => {
    const a = await employee();
    const b = await employee();
    const api = await new Api(srv.url).login(a.code, PASSWORD);
    assert.equal((await api.put(`/users/${b.user.id}/password`, { password: 'Taken-Over-12345' })).status, 403);
    await new Api(srv.url).login(b.code, PASSWORD);
  });
});

describe('sign-in rate limit', () => {
  test('ten wrong tries on one employee code lock it for a while, even for the right password', async () => {
    const { code } = await employee();
    for (let k = 0; k < 10; k++) assert.equal((await new Api(srv.url).post('/auth/login', { email: code, password: `Wrong-Password-${k}` })).status, 401);
    assert.equal((await new Api(srv.url).post('/auth/login', { email: code, password: PASSWORD })).status, 429);
  });
});
