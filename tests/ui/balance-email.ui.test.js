// Customer balance emails in a headless browser (REQ-19.01, REQ-19.06): the switch under Settings → Email,
// the line saying where the emails go, and the opt-out on the customer form.
// Own database and port: billing_autotest_balance_email_ui on 3748.
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { startServer, Api, ADMIN } from '../lib/harness.js';
import * as fx from '../lib/fixtures.js';
import { launch, newPage, loginUI, shot, toast } from '../lib/browser.js';

const TEST_ADDRESS = 'balance-tests@inbox.test';

let srv;
let api;
let browser;
let page;

before(async () => {
  srv = await startServer({ name: 'billing_autotest_balance_email_ui', port: 3748, env: { CUSTOMER_EMAIL_TO: TEST_ADDRESS } });
  api = await new Api(srv.url).login(ADMIN.email, ADMIN.password);
  browser = await launch();
  page = await newPage(browser);
  await loginUI(page, srv.url, ADMIN.email, ADMIN.password);
});
after(async () => {
  await browser?.close();
  await srv?.stop();
});

const noProblems = (p = page) => assert.deepEqual(p.problems, [], 'no console errors or page errors');
const emailCard = (p = page) => p.getByTestId('email-settings');
const settingOn = async () => (await api.get('/settings/email')).data.customerBalanceEmails;

test('Settings → Email: the switch starts off, says the emails go to customers, and turns on and off', async () => {
  await page.goto(`${srv.url}/admin/settings/company-settings`);
  const box = emailCard();
  await box.getByText('Email customers automatically').waitFor();
  const toggle = box.locator('#customer-balance-emails');
  assert.equal(await toggle.isChecked(), false);
  assert.match(await box.innerText(), /These emails go to your customers\./);
  assert.match(await box.innerText(), new RegExp(`On this server every customer email goes to ${TEST_ADDRESS} instead of the customer\\.`));
  await shot(page, 'balance-email-01-settings');

  await box.locator('label:has(#customer-balance-emails)').click();
  await toast(page, /Customer balance emails turned ON/);
  assert.equal(await toggle.isChecked(), true);
  assert.equal(await settingOn(), true);
  await page.reload();
  await emailCard().getByText('Email customers automatically').waitFor();
  assert.equal(await emailCard().locator('#customer-balance-emails').isChecked(), true, 'kept after a reload');

  await emailCard().locator('label:has(#customer-balance-emails)').click();
  await toast(page, /Customer balance emails turned OFF/);
  assert.equal(await settingOn(), false);
  noProblems();
});

test('Settings → Email: staff who may only view settings see the switch but cannot change it', async () => {
  const viewer = await fx.staff(api, srv.url, { settings: { view: true } });
  const p = await newPage(browser);
  try {
    await loginUI(p, srv.url, viewer.username, viewer.password);
    await p.goto(`${srv.url}/admin/settings/company-settings`);
    await emailCard(p).getByText('Email customers automatically').waitFor();
    assert.equal(await emailCard(p).locator('#customer-balance-emails').isDisabled(), true);
    noProblems(p);
  } finally {
    await p.context().close();
  }
});

async function openCustomer(name) {
  await page.goto(`${srv.url}/admin/customers`);
  await page.getByPlaceholder(/Search/).first().fill(name);
  const row = page.locator('tbody tr', { hasText: name }).first();
  await row.waitFor();
  await page.waitForFunction((n) => [...document.querySelectorAll('tbody tr')].every((tr) => tr.innerText.includes(n)), name);
  await row.getByRole('button', { name: 'Actions' }).click();
  await page.getByRole('button', { name: /^Edit$/ }).first().click();
  await page.getByTestId('balance-emails').waitFor();
}
const optOut = () => page.getByTestId('balance-emails');
const balanceEmailsOf = async (c) => (await api.get(`/customers/${c.id}/balance`)).data.customer.balanceEmails;

test('customer form: balance emails are on for a new customer, and one customer is opted out and back in', async () => {
  await page.goto(`${srv.url}/admin/customers`);
  await page.getByRole('button', { name: 'New Customer' }).click();
  await optOut().waitFor();
  assert.equal(await optOut().locator('#c-balance-emails').isChecked(), true, 'on for a new customer');
  assert.match(await optOut().innerText(), /Add an email address above: without one this customer gets no emails\./, 'no address yet');
  await page.locator('#c-email').fill('new@customers.test');
  assert.match(await optOut().innerText(), /Sent to the email above when the shop has them turned on in Settings\./);
  await page.keyboard.press('Escape');

  const name = `Opt Out Customer ${Date.now()}`;
  const c = await fx.customer(api, { name, email: 'opt-out@customers.test' });
  await openCustomer(name);
  assert.equal(await optOut().locator('#c-balance-emails').isChecked(), true);
  await optOut().locator('label').click();
  assert.match(await optOut().innerText(), /This customer gets no automatic emails\./);
  await shot(page, 'balance-email-02-customer');
  await page.getByRole('button', { name: /Save|Update/ }).last().click();
  await toast(page, /Customer updated/);
  assert.equal(await balanceEmailsOf(c), false);

  await openCustomer(name);
  assert.equal(await optOut().locator('#c-balance-emails').isChecked(), false, 'still off when the form is opened again');
  await optOut().locator('label').click();
  const saved = page.waitForResponse((r) => r.request().method() === 'PUT' && r.url().endsWith(`/customers/${c.id}`));
  await page.getByRole('button', { name: /Save|Update/ }).last().click();
  await saved;
  assert.equal(await balanceEmailsOf(c), true);
  noProblems();
});

test('Settings → Email: what the email sends, the wait, the Gmail sender and the log', async () => {
  await page.goto(`${srv.url}/admin/settings/company-settings`);
  const box = emailCard();
  await box.getByText('What the email sends').waitFor();
  assert.equal(await box.locator('input[name="email-content"][value="balance"]').isChecked(), true, 'Balance only to start');
  await box.getByText('The whole invoice or quote').click();
  await toast(page, /Email settings saved/);
  assert.equal((await api.get('/settings/email')).data.emailContent, 'document');

  await box.locator('#email-delay').selectOption({ label: 'Right away' });
  await toast(page, /Email settings saved/);
  assert.equal((await api.get('/settings/email')).data.delaySeconds, 0);
  assert.match(await box.innerText(), /emailed on its own, within a few seconds/);
  await box.locator('#email-delay').selectOption({ label: '10 minutes' });
  await toast(page, /Email settings saved/);
  assert.equal((await api.get('/settings/email')).data.delaySeconds, 600);

  const sender = page.getByTestId('email-sender');
  assert.match(await sender.innerText(), /Send emails from/);
  await sender.locator('#sender-gmail').fill('not-gmail@shop.test');
  await sender.locator('#sender-password').fill('abcdefghijklmnop');
  await sender.getByRole('button', { name: 'Check and save' }).click();
  await toast(page, /Please fix the highlighted fields/);
  assert.match(await sender.innerText(), /Enter a Gmail address/);

  await page.getByTestId('email-log').getByText(/No customer emails yet|Latest customer emails/).first().waitFor();
  await shot(page, 'balance-email-03-content');
  await page.reload();
  await emailCard().getByText('What the email sends').waitFor();
  assert.equal(await emailCard().locator('input[name="email-content"][value="document"]').isChecked(), true, 'kept after a reload');
  await api.put('/settings/email', { emailContent: 'balance' });
  noProblems();
});
