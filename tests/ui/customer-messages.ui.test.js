// Customer Messages in a headless browser (REQ-21): pick the message, see who gets it, read the preview,
// send to the ticked customers, and find it under Sent messages.
// Own database and port: billing_autotest_customer_messages_ui on 3739.
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { startServer, Api, ADMIN, expectStatus, today, daysAgo } from '../lib/harness.js';
import * as fx from '../lib/fixtures.js';
import { fakeSmtp, smtpEnv } from '../lib/smtp.js';
import { launch, newPage, loginUI, shot, toast } from '../lib/browser.js';

const TEST_ADDRESS = 'messages-tests@inbox.test';

let box;
let srv;
let api;
let browser;
let page;
let owes;
let owesToo;
let quiet;
let away;

const bill = async (c, p, amount, invoiceDate = today(), payment = { isNotPaid: true }) => expectStatus(await api.post('/invoices', {
  invoiceDate, customerName: c.name, customerId: c.id, priceLevel: 'selling', items: [{ productId: p.id, quantity: 1, rate: amount }], payment,
}), 201, 'invoice');

before(async () => {
  box = await fakeSmtp();
  srv = await startServer({ name: 'billing_autotest_customer_messages_ui', port: 3739, env: { ...smtpEnv(box), CUSTOMER_EMAIL_TO: TEST_ADDRESS } });
  api = await new Api(srv.url).login(ADMIN.email, ADMIN.password);
  const p = await fx.product(api, { name: 'Message UI Widget', quantity: 1000 });
  owes = await fx.customer(api, { name: 'Ava Owes', email: 'ava@customers.test' });
  owesToo = await fx.customer(api, { name: 'Ben Owes', email: 'ben@customers.test' });
  quiet = await fx.customer(api, { name: 'Cal Paid Up', email: 'cal@customers.test' });
  away = await fx.customer(api, { name: 'Dee Away', email: 'dee@customers.test' });
  await bill(owes, p, 120);
  await bill(owesToo, p, 35.5);
  await bill(quiet, p, 10, today(), { cash: 10 });
  await bill(away, p, 10, daysAgo(120), { cash: 10 });
  browser = await launch();
  page = await newPage(browser);
  await loginUI(page, srv.url, ADMIN.email, ADMIN.password);
});
after(async () => {
  await browser?.close();
  await srv?.stop();
  box?.server.close();
});

const noProblems = (p = page) => assert.deepEqual(p.problems, [], 'no console errors or page errors');
const recipientRows = () => page.getByTestId('message-recipients').locator('tbody tr');

test('Customer Messages: unpaid balance to the ticked customer, with the preview, the confirm and the sent list', async () => {
  await page.goto(`${srv.url}/admin`);
  await page.getByRole('link', { name: 'Customer Messages' }).click();
  await page.waitForURL(/\/admin\/customer-messages$/);
  await page.getByText(`On this server every customer email goes to ${TEST_ADDRESS} instead of the customer.`).waitFor();
  const who = page.getByTestId('message-who');
  await who.getByText('All customers it applies to (2)').waitFor();
  assert.deepEqual(await recipientRows().locator('td:nth-child(2)').allInnerTexts(), ['Ava Owes', 'Ben Owes']);
  assert.match(await recipientRows().first().innerText(), /\$120\.00/);
  await who.getByText(/Also show customers who won't get it/).click();
  assert.match(await recipientRows().filter({ hasText: 'Cal Paid Up' }).innerText(), /Owes nothing/);

  await who.getByText('Only the customers I tick').click();
  await page.getByRole('checkbox', { name: 'Ben Owes' }).check();
  const preview = page.getByTestId('message-preview');
  await preview.getByText('To: Ben Owes <ben@customers.test>').waitFor();
  assert.match(await preview.innerText(), /your unpaid balance with .* is \$35\.50\./);
  await page.locator('#message-body').fill('Hello {name}, you owe {balance}. {balanse}');
  await page.getByText(/\{balanse\} is not one of/).waitFor();
  await page.locator('#message-body').fill('Hello {name}, as of {date} you owe {balance}.');
  await preview.getByText(/Hello Ben Owes, as of .* you owe \$35\.50\./).waitFor();
  await shot(page, 'customer-messages-01-compose');

  await page.getByRole('button', { name: 'Send to 1 customer' }).click();
  const dialog = page.getByRole('dialog');
  await dialog.getByText('Email 1 customer?').waitFor();
  await dialog.getByRole('button', { name: 'Send' }).click();
  await toast(page, /1 email on the way/);
  const history = page.getByTestId('message-history');
  await history.locator('tbody tr').first().waitFor();
  await page.waitForFunction(() => {
    const cells = [...document.querySelectorAll('[data-testid="message-history"] tbody tr:first-child td')].map((td) => td.innerText.trim());
    return cells[4] === '1' && cells[5] === '0';
  }, null, { timeout: 20000 });
  assert.match(await history.locator('tbody tr').first().innerText(), /Your balance with Wise Hustlers\s+Unpaid balance as of/);
  assert.ok(box.mails.some((m) => m.includes(`\nTo: ${TEST_ADDRESS}\n`)), 'went to the test address');

  await history.locator('tbody tr').first().click();
  const sent = page.getByTestId('batch-messages');
  await sent.getByText('Ben Owes').waitFor();
  assert.match(await sent.innerText(), new RegExp(`Ben Owes\\s+${TEST_ADDRESS}\\s+Sent`));
  await sent.getByText('Ben Owes').click();
  await page.getByRole('dialog').getByText(/as of .* you owe \$35\.50\./).waitFor();
  await shot(page, 'customer-messages-02-sent');
  await page.getByRole('dialog').getByRole('button', { name: 'Close modal' }).click();
  noProblems();
});

test("Customer Messages: \"It's been a while\" lists who has not bought for the days chosen and swaps in its own text", async () => {
  await page.goto(`${srv.url}/admin/customer-messages`);
  await page.getByTestId('message-who').getByText(/All customers it applies to \(\d+\)/).waitFor();
  await page.getByText("It's been a while").click();
  assert.equal(await page.locator('#message-subject').inputValue(), 'We miss you at {company}');
  await page.locator('#idle-days').selectOption('90');
  await page.getByTestId('message-who').getByText('All customers it applies to (1)').waitFor();
  assert.deepEqual(await recipientRows().locator('td:nth-child(2)').allInnerTexts(), ['Dee Away']);
  await page.getByTestId('message-preview').getByText(/since your last order with us on/).waitFor();
  await page.getByRole('button', { name: 'Send to 1 customer' }).waitFor();
  noProblems();
});

test('Customer Messages: staff without it do not see it in the menu; view only cannot send', async () => {
  const viewer = await fx.staff(api, srv.url, { customer_messages: { view: true }, customers: { view: true } });
  const p = await newPage(browser);
  try {
    await loginUI(p, srv.url, viewer.username, viewer.password);
    await p.goto(`${srv.url}/admin/customer-messages`);
    await p.getByTestId('message-who').getByText(/All customers it applies to \(\d+\)/).waitFor();
    assert.equal(await p.getByRole('button', { name: /Send to/ }).count(), 0);
    noProblems(p);
  } finally {
    await p.context().close();
  }
  const other = await fx.staff(api, srv.url, { customers: { view: true } });
  const q = await newPage(browser);
  try {
    await loginUI(q, srv.url, other.username, other.password);
    await q.getByRole('link', { name: 'Customers' }).first().waitFor();
    assert.equal(await q.getByRole('link', { name: 'Customer Messages' }).count(), 0);
  } finally {
    await q.context().close();
  }
});

test('Customer Messages: Monthly breakdown shows each customer\'s month as a table, with the total owed', async () => {
  await page.goto(`${srv.url}/admin/customer-messages`);
  await page.getByTestId('message-who').getByText(/All customers it applies to \(\d+\)/).waitFor();
  await page.getByText('Monthly breakdown').click();
  assert.equal(await page.locator('#message-subject').inputValue(), 'Your {month} statement from {company}');
  await page.getByTestId('message-who').getByText('Only the customers I tick').click();
  await page.getByRole('checkbox', { name: 'Ava Owes' }).check();
  const preview = page.getByTestId('message-preview');
  await preview.locator('table').waitFor();
  const table = await preview.locator('table').innerText();
  assert.match(table, /Date\s+Bills\s+Received/);
  assert.match(table, /This month\s+\$120\.00\s+\$0\.00/);
  assert.match(await preview.innerText(), /Total owed \$120\.00/);
  await shot(page, 'customer-messages-03-monthly');
  const before = box.mails.length;
  await page.getByRole('button', { name: 'Send to 1 customer' }).click();
  await page.getByRole('dialog').getByRole('button', { name: 'Send' }).click();
  await toast(page, /1 email on the way/);
  await page.waitForFunction(() => document.querySelector('[data-testid="message-history"] tbody tr')?.innerText.includes('Monthly breakdown'));
  for (const end = Date.now() + 20000; box.mails.length === before && Date.now() < end;) await page.waitForTimeout(200);
  assert.match(box.mails.at(-1), /<table/);
  noProblems();
});
