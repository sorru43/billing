// Staff pay (REQ-12) in a headless browser: Settings → Staff pay, the staff form (pay type, amount, usual
// hours, own break, automatic entries), Staff Hours (Present / Absent, From and To) and Pay out, and what a
// role without Staff view or without the right gets.
// Own database and port: billing_autotest_staff_pay_ui on 3752.
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { startServer, Api, ADMIN, expectStatus } from '../lib/harness.js';
import * as fx from '../lib/fixtures.js';
import { launch, newPage, loginUI, shot, toast } from '../lib/browser.js';

let srv;
let api;
let browser;
let page; // admin
let hal; // hourly, $20, usually 09:00–17:00

before(async () => {
  srv = await startServer({ name: 'billing_autotest_staff_pay_ui', port: 3752 });
  api = await new Api(srv.url).login(ADMIN.email, ADMIN.password);
  hal = expectStatus(await api.post('/staff', {
    name: 'Hal UI', payType: 'hourly', hourlyRate: 20, shiftFrom: '09:00', shiftTo: '17:00', startDate: '2026-01-01',
  }), 201, 'hourly staff').data;
  browser = await launch();
  page = await newPage(browser);
  await loginUI(page, srv.url, ADMIN.email, ADMIN.password);
});
after(async () => {
  await browser?.close();
  await srv?.stop();
});

const go = (p, pg = page) => pg.goto(`${srv.url}${p}`);
const noProblems = (p = page) => assert.deepEqual(p.problems, [], 'no console errors or page errors');
const dayRow = (pg, name) => pg.getByTestId('staff-day').filter({ hasText: name });
const marked = async (day) => (await api.get('/staff-attendance', { day })).data.staff.find((s) => s.id === hal.id).marked;

test('Staff Hours says daily marking is off until Settings → Staff pay turns it on', async () => {
  await go('/admin/expenses/hours');
  await page.getByTestId('marking-off').waitFor();
  assert.match(await page.getByTestId('marking-off').innerText(), /Daily marking is off/);
  await go('/admin/settings/company-settings');
  const box = page.getByTestId('staff-pay-settings');
  await box.getByLabel(/Daily marking/).check();
  assert.equal(await box.getByLabel('Overtime after (hours a week)').inputValue(), '40');
  assert.equal(await box.getByLabel(/Overtime is paid at/).inputValue(), '1.5');
  await box.getByLabel('Take an unpaid break off long shifts').check();
  await box.getByLabel('Shifts longer than (hours)').fill('5');
  await box.getByLabel('Break (minutes)').fill('20');
  await box.getByLabel('Round each shift').selectOption({ label: 'Nearest 15 minutes' });
  await shot(page, 'staff-pay-01-settings');
  await box.getByRole('button', { name: /Save|Update/ }).click();
  await toast(page, /Staff pay settings saved/);
  assert.deepEqual((await api.get('/settings/staff-pay')).data, {
    dailyMarking: true, overtimeAfterHours: 40, overtimeMultiplier: 1.5, breakDeduction: true, breakAfterHours: 5, breakMinutes: 20, roundTo: 15,
  });
  expectStatus(await api.put('/settings/staff-pay', { breakDeduction: false, roundTo: 0 }), 200);
  noProblems();
});

test('Staff form: an hourly staff member with a rate, usual hours and their own break', async () => {
  await go('/admin/expenses/staff');
  await page.getByRole('button', { name: 'Add Staff' }).click();
  const form = page.getByTestId('staff-form');
  await form.getByLabel('Name').fill('Hana UI');
  assert.equal(await form.getByLabel('Pay type').inputValue(), 'weekly');
  await form.getByLabel(/Automatic salary entries/).waitFor();
  await form.getByLabel('Pay type').selectOption({ label: 'Hourly' });
  assert.equal(await form.getByLabel('Weekly salary').count(), 0);
  assert.equal(await form.getByLabel(/Automatic salary entries/).count(), 0, 'hourly staff get no automatic entries');
  await form.getByLabel('Hourly rate').fill('18.50');
  await form.getByLabel('Usual hours: from').fill('08:30');
  await form.getByLabel('Usual hours: to').fill('16:30');
  await form.getByLabel('Own break (minutes)').fill('45');
  await shot(page, 'staff-pay-02-hourly-form');
  await form.getByRole('button', { name: /Create|Save/ }).click();
  const said = await toast(page, /Hana UI added/);
  assert.doesNotMatch(said, /now due/);
  const row = page.locator('tbody tr', { hasText: 'Hana UI' });
  await row.waitFor();
  assert.match(await row.innerText(), /\$18\.50\s*\/ hour/);
  const s = (await api.get('/staff', { search: 'Hana UI' })).data.staff[0];
  assert.deepEqual([s.payType, s.hourlyRate, s.shiftFrom, s.shiftTo, s.breakMinutes], ['hourly', 18.5, '08:30', '16:30', 45]);
  noProblems();
});

test('Staff form: a monthly salary is due this month; the automatic entries can be switched off', async () => {
  await go('/admin/expenses/staff');
  await page.getByRole('button', { name: 'Add Staff' }).click();
  const form = page.getByTestId('staff-form');
  await form.getByLabel('Name').fill('Mo UI');
  await form.getByLabel('Pay type').selectOption({ label: 'Monthly' });
  await form.getByLabel('Monthly salary').fill('3000');
  assert.equal(await form.getByLabel(/Automatic salary entries/).isChecked(), true);
  assert.equal(await form.getByLabel('Usual hours: from').count(), 0);
  await form.getByRole('button', { name: /Create|Save/ }).click();
  await toast(page, /Mo UI added\. This month's salary is now due/);
  const row = page.locator('tbody tr', { hasText: 'Mo UI' });
  await row.waitFor();
  assert.match(await row.innerText(), /\$3,000\.00\s*\/ month/);
  await page.getByRole('link', { name: /Mo UI/ }).click();
  await page.getByTestId('salary-entries').getByTestId('expense-status').getByText('due', { exact: true }).waitFor();
  assert.match(await page.getByTestId('staff-summary').innerText(), /Monthly salary\s*\$3,000\.00/);
  await page.getByRole('button', { name: 'Edit' }).click();
  const edit = page.getByTestId('staff-form');
  assert.equal(await edit.getByLabel('Monthly salary').inputValue(), '3000');
  await edit.getByLabel(/Automatic salary entries/).uncheck();
  await edit.getByRole('button', { name: /Save/ }).click();
  await toast(page, /Mo UI updated/);
  await page.getByTestId('staff-summary').getByText('No automatic entries').waitFor();
  const s = (await api.get('/staff', { search: 'Mo UI' })).data.staff[0];
  assert.deepEqual([s.payType, s.monthlySalary, s.autoSalary], ['monthly', 3000, false]);
  noProblems();
});

test('Staff Hours: Present fills in the usual hours, To can be changed, Absent clears the day', async () => {
  await go('/admin/expenses/hours?day=2026-03-02');
  const row = dayRow(page, 'Hal UI');
  await row.waitFor();
  assert.match(await row.innerText(), /usually 09:00–17:00/);
  assert.match(await row.getByTestId('day-hours').innerText(), /Not marked/);
  await row.getByRole('button', { name: 'Present' }).click();
  await toast(page, /Hal UI marked present/);
  assert.equal(await row.getByLabel('From, Hal UI').inputValue(), '09:00');
  assert.equal(await row.getByLabel('To, Hal UI').inputValue(), '17:00');
  assert.match(await row.getByTestId('day-hours').innerText(), /8\.00 h/);
  await row.getByLabel('To, Hal UI').fill('18:00');
  await row.getByLabel('To, Hal UI').blur();
  await row.getByTestId('day-hours').getByText('9.00 h').waitFor();
  assert.deepEqual(await marked('2026-03-02'), { present: true, from: '09:00', to: '18:00', minutes: 540, paid: false });
  await shot(page, 'staff-pay-03-hours');
  await page.getByRole('button', { name: 'Next day' }).click();
  await page.waitForURL(/day=2026-03-03/);
  const next = dayRow(page, 'Hal UI');
  await next.getByTestId('day-hours').getByText('Not marked').waitFor();
  await next.getByRole('button', { name: 'Absent' }).click();
  await toast(page, /Hal UI marked absent/);
  await next.getByTestId('day-hours').getByText('Absent').waitFor();
  assert.equal(await next.getByLabel('From, Hal UI').inputValue(), '');
  assert.equal((await marked('2026-03-03')).present, false);
  noProblems();
});

test('Staff Hours: the day picker stops at today', async () => {
  await go('/admin/expenses/hours');
  await page.getByTestId('staff-days').waitFor();
  assert.equal(await page.getByRole('button', { name: 'Next day' }).isDisabled(), true);
  await page.getByRole('button', { name: 'Previous day' }).click();
  await page.waitForURL(/day=\d{4}-\d{2}-\d{2}/);
  await page.getByRole('button', { name: 'Next day', disabled: false }).waitFor();
  await page.getByRole('button', { name: 'Next day' }).click();
  await page.waitForURL((u) => !u.searchParams.has('day'));
  noProblems();
});

test('Pay out: the hours and total of the dates picked, a changed amount, then the day shows Paid', async () => {
  await go('/admin/expenses/hours?day=2026-03-03');
  await dayRow(page, 'Hal UI').getByRole('button', { name: 'Pay out' }).click();
  const form = page.getByTestId('pay-out');
  assert.equal(await form.locator('#po-from').inputValue(), '2026-02-25');
  assert.equal(await form.locator('#po-to').inputValue(), '2026-03-03');
  await form.getByTestId('pay-out-days').waitFor();
  assert.match(await form.getByTestId('pay-out-days').innerText(), /02 Mar 2026\s+09:00 – 18:00\s+9\.00 h/);
  assert.match(await form.getByTestId('pay-out-total').innerText(), /9\.00 h × \$20\.00\s+\$180\.00[\s\S]*Total\s+\$180\.00/);
  assert.equal(await form.getByLabel('Amount to pay').inputValue(), '180.00');
  await form.locator('#po-from').fill('2026-03-03');
  await form.getByTestId('pay-out-empty').waitFor();
  assert.equal(await form.getByRole('button', { name: /^Pay / }).isDisabled(), true, 'nothing to pay on the Absent day');
  await form.locator('#po-from').fill('2026-03-01');
  await form.getByTestId('pay-out-days').waitFor();
  await form.getByLabel('Amount to pay').fill('175');
  await form.getByLabel('Notes').fill('Less a $5 advance');
  await shot(page, 'staff-pay-04-pay-out');
  await form.getByRole('button', { name: 'Pay $175.00' }).click();
  await toast(page, /Hal UI paid out for 1 day \(EXP_\d{6}\)/);
  await form.waitFor({ state: 'detached' });
  const e = (await api.get('/expenses', { staff: hal.id })).data.expenses[0];
  assert.deepEqual([e.amount, e.status, e.payMethod, e.title], [175, 'paid', 'cash', 'Salary – Hal UI – 01 Mar – 03 Mar 2026']);
  assert.equal(e.notes, '9.00 h at 20.00 = 180.00\nLess a $5 advance');
  await go('/admin/expenses/hours?day=2026-03-02');
  const row = dayRow(page, 'Hal UI');
  await row.getByText(`Paid · ${e.expenseNumber}`).waitFor();
  assert.equal(await row.getByRole('button', { name: 'Present' }).isDisabled(), true);
  assert.equal(await row.getByLabel('To, Hal UI').isDisabled(), true);
  await go('/admin/expenses');
  await page.locator('tbody tr', { hasText: 'Salary – Hal UI – 01 Mar – 03 Mar 2026' }).waitFor();
  noProblems();
});

test('Pay out: overtime paid too much on a day already paid shows as its own line and comes off the total', async () => {
  const ora = expectStatus(await api.post('/staff', {
    name: 'Ora UI', payType: 'hourly', hourlyRate: 20, shiftFrom: '08:00', shiftTo: '18:00', startDate: '2026-01-01',
  }), 201, 'hourly staff').data;
  // Monday to Friday of 6 April, 10 hours each; the Friday is paid as 10 hours of overtime, then Monday becomes Absent
  for (const day of ['2026-04-06', '2026-04-07', '2026-04-08', '2026-04-09', '2026-04-10']) {
    expectStatus(await api.put(`/staff-attendance/${ora.id}/${day}`, { present: true }), 200, `mark ${day}`);
  }
  expectStatus(await api.post('/staff-attendance/payout', { staffId: ora.id, from: '2026-04-10', to: '2026-04-10', computedTotal: 300, amount: 300, payMethod: 'cash' }), 201, 'pay the Friday');
  expectStatus(await api.put(`/staff-attendance/${ora.id}/2026-04-06`, { present: false }), 200, 'Monday absent');

  await go('/admin/expenses/hours?day=2026-04-10');
  await dayRow(page, 'Ora UI').getByRole('button', { name: 'Pay out' }).click();
  const form = page.getByTestId('pay-out');
  await form.getByTestId('pay-out-days').waitFor();
  const line = form.getByTestId('pay-out-overpaid-overtime');
  assert.match(await line.innerText(), /Overtime premium paid too much on 10\.00 h of days already paid\s+-\$100\.00/);
  assert.match(await form.getByTestId('pay-out-total').innerText(), /30\.00 h × \$20\.00\s+\$600\.00[\s\S]*Total\s+\$500\.00/);
  assert.equal(await form.getByLabel('Amount to pay').inputValue(), '500.00');
  await shot(page, 'staff-pay-06-overtime-paid-too-much');
  // the Friday alone has nothing left to pay: the deduction waits for a pay-out of that week
  await form.locator('#po-from').fill('2026-04-10');
  await form.getByTestId('pay-out-empty').waitFor();
  assert.match(await form.getByTestId('pay-out-overpaid-later').innerText(), /\$100\.00 of overtime premium was paid too much on days already paid\. It comes off the next pay-out of that week\./);
  assert.equal(await form.getByRole('button', { name: /^Pay / }).isDisabled(), true);
  await form.locator('#po-from').fill('2026-04-06');
  await form.getByTestId('pay-out-days').waitFor();
  await form.getByRole('button', { name: 'Pay $500.00' }).click();
  await toast(page, /Ora UI paid out for 3 days \(EXP_\d{6}\)/);
  await form.waitFor({ state: 'detached' });
  const e = (await api.get('/expenses', { staff: ora.id })).data.expenses.find((x) => x.amount === 500);
  assert.equal(e.notes, '30.00 h at 20.00 − overtime premium paid too much on 10.00 h of days already paid = 500.00');
  noProblems();
});

test('Pay out: dates that come to no more than the overtime paid too much can not be paid', async () => {
  const ned = expectStatus(await api.post('/staff', {
    name: 'Ned UI', payType: 'hourly', hourlyRate: 20, shiftFrom: '08:00', shiftTo: '18:00', startDate: '2026-01-01',
  }), 201, 'hourly staff').data;
  for (const day of ['2026-04-06', '2026-04-07', '2026-04-08', '2026-04-09', '2026-04-10']) {
    expectStatus(await api.put(`/staff-attendance/${ned.id}/${day}`, { present: true }), 200, `mark ${day}`);
  }
  expectStatus(await api.post('/staff-attendance/payout', { staffId: ned.id, from: '2026-04-10', to: '2026-04-10', computedTotal: 300, amount: 300, payMethod: 'cash' }), 201, 'pay the Friday');
  expectStatus(await api.put(`/staff-attendance/${ned.id}/2026-04-06`, { present: false }), 200, 'Monday absent');
  expectStatus(await api.put(`/staff-attendance/${ned.id}/2026-04-07`, { present: true, from: '08:00', to: '12:00' }), 200, 'a short Tuesday');

  await go('/admin/expenses/hours?day=2026-04-07');
  await dayRow(page, 'Ned UI').getByRole('button', { name: 'Pay out' }).click();
  const form = page.getByTestId('pay-out');
  await form.getByTestId('pay-out-too-little').waitFor();
  assert.match(await form.getByTestId('pay-out-total').innerText(), /4\.00 h × \$20\.00\s+\$80\.00[\s\S]*-\$100\.00[\s\S]*Total\s+-\$20\.00/);
  assert.equal(await form.getByLabel('Amount to pay').inputValue(), '');
  assert.equal(await form.getByRole('button', { name: /^Pay / }).isDisabled(), true);
  await form.locator('#po-to').fill('2026-04-09');
  await form.getByTestId('pay-out-too-little').waitFor({ state: 'detached' });
  assert.match(await form.getByTestId('pay-out-total').innerText(), /Total\s+\$380\.00/);
  assert.equal(await form.getByRole('button', { name: 'Pay $380.00' }).isDisabled(), false);
  noProblems();
});

test('a role that marks hours without Staff view: no rate, no Pay out; without the right: no page', async () => {
  const marker = await fx.staff(api, srv.url, { staff_attendance: { view: true, edit: true } });
  const other = await fx.staff(api, srv.url, { expenses: { view: true } });
  const markerPage = await newPage(browser);
  const otherPage = await newPage(browser);
  try {
    await loginUI(markerPage, srv.url, marker.username, marker.password);
    await markerPage.waitForURL(/\/admin\/expenses\/hours/);
    await markerPage.getByRole('link', { name: 'Staff Hours' }).waitFor();
    assert.equal(await markerPage.getByRole('link', { name: 'Staff & Salaries' }).count(), 0);
    await go('/admin/expenses/hours?day=2026-03-04', markerPage);
    const row = dayRow(markerPage, 'Hal UI');
    await row.waitFor();
    assert.equal(await row.getByRole('button', { name: 'Pay out' }).count(), 0);
    assert.doesNotMatch(await row.innerText(), /\$20\.00/);
    await row.getByRole('button', { name: 'Present' }).click();
    await toast(markerPage, /Hal UI marked present/);
    assert.equal((await marked('2026-03-04')).minutes, 480);
    noProblems(markerPage);

    await loginUI(otherPage, srv.url, other.username, other.password);
    await go('/admin/expenses/hours', otherPage);
    await otherPage.waitForURL(/\/admin\/unauthorized/);
    noProblems(otherPage);
  } finally {
    await markerPage.close();
    await otherPage.close();
  }
});

test('phone width (390 px): Staff Hours and Pay out fit', async () => {
  const phone = await newPage(browser, { viewport: { width: 390, height: 844 } });
  try {
    await loginUI(phone, srv.url, ADMIN.email, ADMIN.password);
    await phone.goto(`${srv.url}/admin/expenses/hours?day=2026-03-04`);
    await dayRow(phone, 'Hal UI').waitFor();
    assert.equal(await phone.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth), true, 'the page does not scroll sideways');
    await dayRow(phone, 'Hal UI').getByRole('button', { name: 'Pay out' }).click();
    const form = phone.getByTestId('pay-out');
    await form.getByTestId('pay-out-total').waitFor();
    const box = await form.boundingBox();
    assert.ok(box.x >= 0 && box.x + box.width <= 390, `form ${JSON.stringify(box)}`);
    await shot(phone, 'staff-pay-05-phone');
    noProblems(phone);
  } finally {
    await phone.close();
  }
});
