// Staff have no profile, in a headless browser: the sign-in field asks for an employee code or email, an
// employee signed in with their code finds no Profile or Change Login anywhere and is sent away from the
// profile page, the admin keeps theirs, and the admin resets a staff password on Users.
// Own database and port: billing_autotest_staff_code_ui on 3816.
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { startServer, Api, ADMIN, expectStatus } from '../lib/harness.js';
import * as fx from '../lib/fixtures.js';
import { launch, newPage, loginUI, shot, toast } from '../lib/browser.js';

let srv;
let admin;
let browser;
let employee;

const noProblems = (page) => assert.deepEqual(page.problems, [], 'no console errors or page errors');

before(async () => {
  srv = await startServer({ name: 'billing_autotest_staff_code_ui', port: 3816 });
  admin = await new Api(srv.url).login(ADMIN.email, ADMIN.password);
  employee = await fx.staff(admin, srv.url, { dashboard: { view: true }, products: { view: true } }, { firstName: 'Cody', lastName: 'Till' });
  browser = await launch();
});
after(async () => {
  await browser?.close();
  await srv?.stop();
});

test('the sign-in page asks for an employee code or email', async () => {
  const page = await newPage(browser);
  try {
    await page.goto(`${srv.url}/admin/login`);
    await page.getByLabel('Employee code or email').waitFor();
    await shot(page, 'code-01-login');
    noProblems(page);
  } finally {
    await page.close();
  }
});

test('an employee signed in with their code has no Profile or Change Login, and the profile page sends them home', async () => {
  const page = await newPage(browser);
  try {
    await loginUI(page, srv.url, employee.username, employee.password);
    await page.getByTestId('dash-welcome').waitFor();
    assert.equal(await page.getByRole('link', { name: /Change Login|Profile/ }).count(), 0, 'no link on the dashboard or the menu');
    assert.equal(await page.getByLabel('Profile', { exact: true }).count(), 0, 'no Profile button under the menu');
    await page.locator('button[aria-haspopup="true"]').click();
    await page.getByRole('menuitem', { name: 'Logout' }).waitFor();
    assert.equal(await page.getByRole('menuitem').count(), 1, 'the menu holds Logout alone');
    await shot(page, 'code-02-staff-menu');
    await page.goto(`${srv.url}/admin/settings/profile`);
    await page.getByTestId('dash-welcome').waitFor();
    assert.ok(!page.url().includes('/settings/profile'));
    assert.equal(await page.locator('#change-login').count(), 0);
    noProblems(page);
  } finally {
    await page.close();
  }
});

test('the admin keeps Profile and Change Login, and resets a staff password on Users', async () => {
  const page = await newPage(browser);
  try {
    await loginUI(page, srv.url, ADMIN.email, ADMIN.password);
    await page.getByRole('link', { name: 'Change Login' }).first().waitFor();
    await page.goto(`${srv.url}/admin/settings/profile`);
    await page.locator('#change-login').waitFor();
    await page.goto(`${srv.url}/admin/users`);
    const row = page.locator('tbody tr').filter({ hasText: employee.username });
    await row.waitFor();
    await row.getByRole('button', { name: /Actions|More/ }).click();
    await page.getByRole('button', { name: 'Reset Password' }).click();
    await page.locator('#pw-new').fill('Reset-In-Browser-1');
    await shot(page, 'code-03-reset-password');
    await page.locator('form').getByRole('button', { name: 'Reset Password' }).click();
    await toast(page, /Password reset for Cody Till/);
    assert.equal((await employee.get('/auth/me')).status, 401, 'the employee is signed out');
    assert.equal((await new Api(srv.url).post('/auth/login', { email: employee.username, password: employee.password })).status, 401);
    expectStatus(await new Api(srv.url).post('/auth/login', { email: employee.username, password: 'Reset-In-Browser-1' }), 200, 'the new password');
    noProblems(page);
  } finally {
    await page.close();
  }
});
