// Staff pay (REQ-12): pay type and amount per staff member, preset hours, Settings → Staff pay, marking the
// days of hourly staff, pay-out with overtime / breaks / rounding (exact figures), monthly salary entries,
// the "Automatic salary entries" switch, and who may do what (roles, location-tied staff, Location Manager).
// Marked days are fixed past dates: the week of Monday 2 March 2026 and the weeks after it.
// Own database billing_autotest_staff_pay, port 3751.
import { test, before, after, describe } from 'node:test';
import assert from 'node:assert/strict';
import { startServer, Api, ADMIN, expectStatus, today, daysAgo } from '../lib/harness.js';
import * as fx from '../lib/fixtures.js';

const { NO_MONEY } = await import('../../server/src/modules.js');

let srv;
let admin;
let cats;
let n = 0;

const DEFAULTS = { dailyMarking: true, overtimeAfterHours: 40, overtimeMultiplier: 1.5, breakDeduction: false, breakAfterHours: 6, breakMinutes: 30, roundTo: 0 };
const settings = async (extra = {}) => expectStatus(await admin.put('/settings/staff-pay', { ...DEFAULTS, ...extra }), 200, 'staff pay settings').data;
const hourly = async (extra = {}) => expectStatus(await admin.post('/staff', {
  name: `Hourly ${++n}`, payType: 'hourly', hourlyRate: 20, shiftFrom: '09:00', shiftTo: '17:00', startDate: '2026-01-01', ...extra,
}), 201, 'hourly staff').data;
const mark = (api, s, day, body = { present: true }) => api.put(`/staff-attendance/${s.id}/${day}`, body);
const present = async (s, day, from, to) => expectStatus(await mark(admin, s, day, { present: true, from, to }), 200, `mark ${day}`).data;
const preview = (api, s, from, to) => api.get('/staff-attendance/payout', { staffId: s.id, from, to });
const worked = async (s, from, to) => expectStatus(await preview(admin, s, from, to), 200, 'work out').data;
const payOut = (api, s, from, to, extra = {}) => api.post('/staff-attendance/payout', { staffId: s.id, from, to, payMethod: 'cash', ...extra });
// works the total out and pays exactly it
const pay = async (s, from, to) => {
  const p = await worked(s, from, to);
  return expectStatus(await payOut(admin, s, from, to, { computedTotal: p.total, amount: p.total }), 201, 'pay out').data;
};
const dayView = async (api, day) => expectStatus(await api.get('/staff-attendance', { day }), 200, 'day view').data;
const markedOn = async (s, day) => (await dayView(admin, day)).staff.find((x) => x.id === s.id).marked;
const entries = async (s) => (await admin.get('/expenses', { staff: s.id, limit: 100 })).data.expenses;
const runJob = () => admin.get('/expenses');
// Monday to Friday of the week starting `monday`, each the same hours
const week = async (s, monday, from, to) => {
  for (let i = 0; i < 5; i++) await present(s, addDays(monday, i), from, to);
};
const addDays = (day, k) => {
  const d = new Date(`${day}T00:00:00Z`);
  d.setUTCDate(d.getUTCDate() + k);
  return d.toISOString().slice(0, 10);
};

before(async () => {
  srv = await startServer({ name: 'billing_autotest_staff_pay', port: 3751 });
  admin = await new Api(srv.url).login(ADMIN.email, ADMIN.password);
  cats = Object.fromEntries((await admin.get('/expense-categories')).data.map((c) => [c.name, c]));
});
after(async () => {
  await srv?.stop();
});

describe('Settings → Staff pay', () => {
  test('starts with daily marking off, overtime after 40 hours at 1.5, no break deduction, no rounding', async () => {
    assert.deepEqual((await admin.get('/settings/staff-pay')).data, { ...DEFAULTS, dailyMarking: false });
  });

  test('with daily marking off the day view is empty and nothing can be marked or paid out; pay is recorded by hand', async () => {
    const s = await hourly();
    const view = await dayView(admin, '2026-03-02');
    assert.equal(view.dailyMarking, false);
    assert.deepEqual(view.staff, []);
    const r = await mark(admin, s, '2026-03-02');
    assert.equal(r.status, 422);
    assert.match(r.message, /Daily marking is off/);
    assert.equal((await preview(admin, s, '2026-03-02', '2026-03-08')).status, 422);
    assert.equal((await payOut(admin, s, '2026-03-02', '2026-03-08', { computedTotal: 0, amount: 10 })).status, 422);
    const byHand = expectStatus(await admin.post('/expenses', {
      categoryId: cats.Salaries.id, staffId: s.id, title: 'Hours 2–8 March', amount: 312.5, expenseDate: today(), status: 'paid', payMethod: 'cash',
    }), 201).data;
    assert.deepEqual([byHand.staffId, byHand.isSalary, byHand.amount], [s.id, true, 312.5]);
  });

  test('saves only the fields sent; refuses values out of range; needs Settings edit', async () => {
    const saved = expectStatus(await admin.put('/settings/staff-pay', { dailyMarking: true, roundTo: 15 }), 200).data;
    assert.deepEqual(saved, { ...DEFAULTS, roundTo: 15 });
    const bad = [
      { overtimeAfterHours: 0 }, { overtimeAfterHours: 169 }, { overtimeAfterHours: '' }, { overtimeMultiplier: 0.5 }, { overtimeMultiplier: 6 },
      { breakAfterHours: 25 }, { breakMinutes: 241 }, { breakMinutes: 12.5 }, { breakMinutes: '' }, { roundTo: 10 }, { dailyMarking: 'yes' },
    ];
    for (const b of bad) assert.equal((await admin.put('/settings/staff-pay', b)).status, 422, JSON.stringify(b));
    const clerk = await fx.staff(admin, srv.url, { staff_attendance: { view: true, edit: true }, settings: { view: true } });
    assert.equal((await clerk.put('/settings/staff-pay', { dailyMarking: false })).status, 403);
    assert.equal((await clerk.get('/settings/staff-pay')).data.roundTo, 15, 'anyone signed in reads it');
    await settings();
  });
});

describe('pay type and amount on a staff member', () => {
  test('a staff member saved the old way is Weekly with automatic entries on', async () => {
    const s = expectStatus(await admin.post('/staff', { name: 'Old Way', weeklySalary: 640 }), 201).data;
    assert.deepEqual([s.payType, s.weeklySalary, s.hourlyRate, s.monthlySalary, s.autoSalary], ['weekly', 640, 0, 0, true]);
    assert.deepEqual([s.shiftFrom, s.shiftTo, s.breakMinutes], ['', '', null]);
  });

  test('each pay type asks for its own amount', async () => {
    for (const [payType, field] of [['hourly', 'hourlyRate'], ['weekly', 'weeklySalary'], ['monthly', 'monthlySalary']]) {
      const r = await admin.post('/staff', { name: 'No Amount', payType });
      assert.equal(r.status, 422, payType);
      assert.deepEqual(Object.keys(r.body.errors), [field]);
    }
    assert.equal((await admin.post('/staff', { name: 'Odd Type', payType: 'daily', weeklySalary: 5 })).status, 422);
    assert.equal((await admin.post('/staff', { name: 'Below Zero', payType: 'hourly', hourlyRate: -1 })).status, 422);
    const s = expectStatus(await admin.post('/staff', { name: 'Mona Monthly', payType: 'monthly', monthlySalary: 3200.456, startDate: daysAgo(-40) }), 201).data;
    assert.deepEqual([s.payType, s.monthlySalary], ['monthly', 3200.46]);
  });

  test('a changed pay type keeps the amounts of the other types', async () => {
    const s = await hourly({ name: 'Type Changer', hourlyRate: 18.5, weeklySalary: 700, autoSalary: false });
    const m = expectStatus(await admin.put(`/staff/${s.id}`, { name: 'Type Changer', payType: 'monthly', monthlySalary: 2800, autoSalary: false }), 200).data;
    assert.deepEqual([m.payType, m.hourlyRate, m.weeklySalary, m.monthlySalary], ['monthly', 18.5, 700, 2800]);
  });

  test('preset hours need both times, a real clock time, and two different times; a break of 0 to 240 minutes', async () => {
    const base = { name: 'Preset Check', payType: 'hourly', hourlyRate: 15 };
    const cases = [
      [{ shiftFrom: '09:00' }, 'shiftTo'], [{ shiftTo: '17:00' }, 'shiftFrom'], [{ shiftFrom: '9am', shiftTo: '17:00' }, 'shiftFrom'],
      [{ shiftFrom: '09:00', shiftTo: '24:00' }, 'shiftTo'], [{ shiftFrom: '08:00', shiftTo: '08:00' }, 'shiftTo'],
      [{ breakMinutes: -5 }, 'breakMinutes'], [{ breakMinutes: 300 }, 'breakMinutes'], [{ breakMinutes: 7.5 }, 'breakMinutes'],
    ];
    for (const [extra, field] of cases) {
      const r = await admin.post('/staff', { ...base, ...extra });
      assert.equal(r.status, 422, JSON.stringify(extra));
      assert.ok(r.body.errors[field], `${JSON.stringify(extra)} -> ${JSON.stringify(r.body.errors)}`);
    }
    const s = expectStatus(await admin.post('/staff', { ...base, shiftFrom: '22:00', shiftTo: '06:00', breakMinutes: 0 }), 201).data;
    assert.deepEqual([s.shiftFrom, s.shiftTo, s.breakMinutes], ['22:00', '06:00', 0]);
    const blank = expectStatus(await admin.put(`/staff/${s.id}`, { ...base, breakMinutes: '' }), 200).data;
    assert.deepEqual([blank.shiftFrom, blank.shiftTo, blank.breakMinutes], ['', '', null]);
  });

  test('pay type and amount are set with Staff edit, not with Staff view alone', async () => {
    const s = await hourly({ name: 'Rights Check' });
    const viewer = await fx.staff(admin, srv.url, { staff: { view: true } });
    const editor = await fx.staff(admin, srv.url, { staff: { view: true, edit: true } });
    const body = { name: 'Rights Check', payType: 'weekly', weeklySalary: 555, autoSalary: false };
    assert.equal((await viewer.put(`/staff/${s.id}`, body)).status, 403);
    assert.equal((await viewer.post('/staff', body)).status, 403);
    const saved = expectStatus(await editor.put(`/staff/${s.id}`, body), 200).data;
    assert.deepEqual([saved.payType, saved.weeklySalary], ['weekly', 555]);
  });
});

describe('marking a day', () => {
  test('Present fills in the preset hours; From and To can be changed; Absent clears them', async () => {
    const s = await hourly();
    const a = expectStatus(await mark(admin, s, '2026-03-02'), 200).data;
    assert.deepEqual(a, { present: true, from: '09:00', to: '17:00', minutes: 480, paid: false });
    const b = expectStatus(await mark(admin, s, '2026-03-02', { present: true, from: '10:30', to: '16:45' }), 200).data;
    assert.deepEqual([b.from, b.to, b.minutes], ['10:30', '16:45', 375]);
    const half = expectStatus(await mark(admin, s, '2026-03-02', { present: true, to: '13:00' }), 200).data;
    assert.deepEqual([half.from, half.to, half.minutes], ['09:00', '13:00', 240], 'a time left out is the preset one');
    const c = expectStatus(await mark(admin, s, '2026-03-02', { present: false, from: '10:30', to: '16:45' }), 200).data;
    assert.deepEqual(c, { present: false, from: '', to: '', minutes: 0, paid: false });
    assert.deepEqual(await markedOn(s, '2026-03-02'), c);
    assert.equal(await markedOn(s, '2026-03-03'), null, 'a day nobody marked');
  });

  test('without preset hours Present needs From and To', async () => {
    const s = await hourly({ shiftFrom: '', shiftTo: '' });
    const r = await mark(admin, s, '2026-03-02');
    assert.equal(r.status, 422);
    assert.deepEqual(Object.keys(r.body.errors).sort(), ['from', 'to']);
    assert.equal((await mark(admin, s, '2026-03-02', { present: true, from: '08:00', to: '08:00' })).status, 422, 'the same time twice');
    assert.equal((await mark(admin, s, '2026-03-02', { present: true, from: '8', to: '12:00' })).status, 422);
    assert.equal((await mark(admin, s, '2026-03-02', { from: '08:00', to: '12:00' })).status, 422, 'Present or Absent must be said');
    expectStatus(await mark(admin, s, '2026-03-02', { present: true, from: '08:00', to: '12:00' }), 200);
  });

  test('refuses a day that has not come, a day before they started or after they left, and staff not paid by the hour', async () => {
    const s = await hourly({ startDate: '2026-03-02', endDate: '2026-03-20' });
    const future = await mark(admin, s, daysAgo(-1));
    assert.equal(future.status, 422);
    assert.match(future.message, /hasn't come yet/);
    assert.equal((await mark(admin, s, '2026-03-01')).status, 422, 'before the start date');
    assert.equal((await mark(admin, s, '2026-03-21')).status, 422, 'after the end date');
    expectStatus(await mark(admin, s, '2026-03-20'), 200);
    const open = await hourly();
    expectStatus(await mark(admin, open, today()), 200, 'today can be marked');
    const weekly = expectStatus(await admin.post('/staff', { name: 'Weekly Marked', weeklySalary: 500, autoSalary: false, startDate: '2026-01-01' }), 201).data;
    const no = await mark(admin, weekly, '2026-03-02', { present: true, from: '09:00', to: '17:00' });
    assert.equal(no.status, 422);
    assert.match(no.message, /not paid by the hour/);
    assert.equal((await mark(admin, { id: '00000000-0000-4000-8000-000000000000' }, '2026-03-02')).status, 404);
    assert.equal((await mark(admin, s, '2026-02-30')).status, 422);
  });

  test('the day view lists the hourly staff working that day, not weekly or monthly ones, the inactive or those not started', async () => {
    const tag = `View${++n}`;
    const working = await hourly({ name: `${tag} working` });
    await hourly({ name: `${tag} later`, startDate: '2026-04-01' });
    await hourly({ name: `${tag} off`, status: false });
    await admin.post('/staff', { name: `${tag} weekly`, weeklySalary: 400, autoSalary: false, startDate: '2026-01-01' });
    const view = await dayView(admin, '2026-03-04');
    const mine = view.staff.filter((x) => x.name.startsWith(tag));
    assert.deepEqual(mine.map((x) => x.name), [`${tag} working`]);
    assert.deepEqual(mine[0], { id: working.id, name: `${tag} working`, jobTitle: '', locationName: '', shiftFrom: '09:00', shiftTo: '17:00', salaryBooked: false, hourlyRate: 20, payMethod: 'cash', marked: null });
    assert.equal(view.today, today());
    assert.equal((await admin.get('/staff-attendance', { day: 'yesterday' })).status, 422);
  });
});

describe('hours of a shift', () => {
  test('a shift whose To is earlier than its From ends the next day and belongs to the day it starts', async () => {
    const s = await hourly({ hourlyRate: 10 });
    assert.equal((await present(s, '2026-03-03', '22:00', '06:00')).minutes, 480);
    assert.equal((await present(s, '2026-03-04', '18:30', '00:15')).minutes, 345);
    assert.equal((await present(s, '2026-03-05', '00:00', '23:59')).minutes, 1439);
    const one = await worked(s, '2026-03-03', '2026-03-03');
    assert.deepEqual(one.days, [{ day: '2026-03-03', from: '22:00', to: '06:00', minutes: 480, overtimeMinutes: 0 }]);
    assert.equal(one.total, 80);
    assert.equal((await worked(s, '2026-03-04', '2026-03-04')).total, 57.5, '5.75 h × $10');
  });

  test('the nights the clocks change count by the clock: 22:00 to 06:00 is 8 hours', async () => {
    const s = await hourly({ hourlyRate: 10 });
    assert.equal((await present(s, '2026-03-07', '22:00', '06:00')).minutes, 480, 'clocks go forward on 8 March 2026');
    assert.equal((await present(s, '2026-10-31', '22:00', '06:00')).minutes, 480, 'clocks go back on 1 November 2026');
    assert.equal((await worked(s, '2026-03-07', '2026-03-07')).total, 80);
    assert.equal((await worked(s, '2026-10-31', '2026-10-31')).total, 80);
  });

  test('rounding to 15 minutes: 8 h 07 goes down to 8 h, 8 h 08 goes up to 8 h 15', async () => {
    await settings({ roundTo: 15 });
    const s = await hourly();
    assert.equal((await present(s, '2026-03-02', '09:00', '17:07')).minutes, 480);
    assert.equal((await present(s, '2026-03-03', '09:00', '17:08')).minutes, 495);
    assert.equal((await present(s, '2026-03-04', '09:00', '17:00')).minutes, 480);
    const p = await worked(s, '2026-03-02', '2026-03-04');
    assert.equal(p.regularMinutes, 1455);
    assert.equal(p.total, 485, '24.25 h × $20');
    await settings();
    assert.equal((await markedOn(s, '2026-03-02')).minutes, 487, 'the marked times are kept; rounding off counts them as they are');
  });

  test('rounding to 30 minutes: a quarter of an hour goes up, 14 minutes go down', async () => {
    await settings({ roundTo: 30 });
    const s = await hourly();
    assert.equal((await present(s, '2026-03-02', '09:00', '17:15')).minutes, 510);
    assert.equal((await present(s, '2026-03-03', '09:00', '17:14')).minutes, 480);
    assert.equal((await present(s, '2026-03-04', '09:00', '17:44')).minutes, 510);
    assert.equal((await present(s, '2026-03-05', '09:00', '17:45')).minutes, 540);
    await settings();
  });

  test('the break comes off only a shift longer than the hours set: 6 h keeps all, 6 h 01 loses 30 minutes', async () => {
    await settings({ breakDeduction: true });
    const s = await hourly();
    assert.equal((await present(s, '2026-03-02', '09:00', '15:00')).minutes, 360);
    assert.equal((await present(s, '2026-03-03', '09:00', '15:01')).minutes, 331);
    assert.equal((await present(s, '2026-03-04', '09:00', '17:00')).minutes, 450);
    const p = await worked(s, '2026-03-02', '2026-03-04');
    assert.equal(p.regularMinutes, 1141);
    assert.equal(p.total, 380.33, '1141 min × $20 / 60 = 380.333');
    await settings({ breakDeduction: true, breakAfterHours: 4.5, breakMinutes: 45 });
    assert.equal((await markedOn(s, '2026-03-02')).minutes, 315, 'over 4.5 h now, 45 minutes off');
    await settings();
    assert.equal((await markedOn(s, '2026-03-03')).minutes, 361, 'deduction off');
  });

  test("a staff member's own break length replaces the Settings' one; 0 takes nothing off", async () => {
    await settings({ breakDeduction: true });
    const own = await hourly({ breakMinutes: 45 });
    const none = await hourly({ breakMinutes: 0 });
    assert.equal((await present(own, '2026-03-02', '09:00', '17:00')).minutes, 435);
    assert.equal((await present(own, '2026-03-03', '09:00', '15:00')).minutes, 360, 'not over 6 h: no break');
    assert.equal((await present(none, '2026-03-02', '09:00', '17:00')).minutes, 480);
    await settings();
  });

  test('a shift is rounded first, then the break is taken off', async () => {
    await settings({ roundTo: 30, breakDeduction: true });
    const s = await hourly();
    assert.equal((await present(s, '2026-03-02', '09:00', '15:14')).minutes, 360, '6 h 14 rounds to 6 h: no break');
    assert.equal((await present(s, '2026-03-03', '09:00', '15:15')).minutes, 360, '6 h 15 rounds to 6 h 30, less 30 minutes');
    assert.equal((await present(s, '2026-03-04', '09:00', '14:50')).minutes, 360, '5 h 50 rounds to 6 h: no break');
    await settings();
  });
});

describe('overtime', () => {
  test('45 hours in a week at $20: 40 regular and 5 at 1.5 = $950.00', async () => {
    const s = await hourly();
    await week(s, '2026-03-02', '08:00', '17:00');
    const p = await worked(s, '2026-03-02', '2026-03-08');
    assert.deepEqual([p.regularMinutes, p.overtimeMinutes, p.regularPay, p.overtimePay, p.total], [2400, 300, 800, 150, 950]);
    assert.deepEqual(p.days.map((d) => d.overtimeMinutes), [0, 0, 0, 0, 300], 'the overtime falls on the Friday');
    assert.deepEqual([p.hourlyRate, p.overtimeMultiplier, p.staffName], [20, 1.5, s.name]);
  });

  test('each week is counted on its own: 45 h then 40 h is 5 h of overtime, not 45', async () => {
    const s = await hourly();
    await week(s, '2026-03-02', '08:00', '17:00');
    await week(s, '2026-03-09', '09:00', '17:00');
    const p = await worked(s, '2026-03-02', '2026-03-15');
    assert.deepEqual([p.regularMinutes, p.overtimeMinutes, p.total], [4800, 300, 1750]);
  });

  test('a week paid in two parts comes to the same as the week paid in one', async () => {
    const whole = await hourly();
    const parts = await hourly();
    for (const s of [whole, parts]) await week(s, '2026-03-02', '08:00', '17:00');
    const one = await pay(whole, '2026-03-02', '2026-03-08');
    assert.equal(one.amount, 950);
    const first = await pay(parts, '2026-03-02', '2026-03-04');
    assert.equal(first.amount, 540, 'Monday to Wednesday: 27 h, none over 40');
    const rest = await worked(parts, '2026-03-05', '2026-03-08');
    assert.deepEqual([rest.regularMinutes, rest.overtimeMinutes, rest.regularPay, rest.overtimePay, rest.total], [780, 300, 260, 150, 410],
      'Thursday and Friday: the 27 h already paid count towards the 40');
    const second = await pay(parts, '2026-03-05', '2026-03-08');
    assert.equal(first.amount + second.amount, one.amount);
  });

  test('days of the week outside the dates picked count towards the 40 hours', async () => {
    const s = await hourly();
    await week(s, '2026-03-02', '08:00', '17:00');
    const friday = await worked(s, '2026-03-06', '2026-03-06');
    assert.deepEqual([friday.regularMinutes, friday.overtimeMinutes, friday.total], [240, 300, 230], '4 h × $20 + 5 h × $30');
    const monday = await worked(s, '2026-03-02', '2026-03-02');
    assert.deepEqual([monday.regularMinutes, monday.overtimeMinutes, monday.total], [540, 0, 180]);
  });

  test('the threshold and the multiplier come from Settings; the week from Settings → Expenses', async () => {
    const s = await hourly({ hourlyRate: 17.35 });
    await week(s, '2026-03-02', '08:00', '17:00');
    await settings({ overtimeAfterHours: 37.5, overtimeMultiplier: 2 });
    const p = await worked(s, '2026-03-02', '2026-03-08');
    assert.deepEqual([p.regularMinutes, p.overtimeMinutes], [2250, 450]);
    assert.deepEqual([p.regularPay, p.overtimePay, p.total], [650.63, 260.25, 910.88], '37.5 h × 17.35 = 650.625; 7.5 h × 34.70 = 260.25');
    await settings({ overtimeMultiplier: 1 });
    assert.equal((await worked(s, '2026-03-02', '2026-03-08')).total, 780.75, 'a multiplier of 1 pays 45 h at the normal rate');
    // weeks starting on Thursday: Mon–Wed (27 h) and Thu–Fri (18 h) fall in different weeks
    await settings();
    expectStatus(await admin.put('/settings/expenses', { salaryWeekStart: 4 }), 200);
    try {
      assert.equal((await worked(s, '2026-03-02', '2026-03-08')).overtimeMinutes, 0);
    } finally {
      expectStatus(await admin.put('/settings/expenses', { salaryWeekStart: 1 }), 200);
    }
  });
});

describe('pay out', () => {
  test('saves one paid salary expense for the staff member; the amount can be changed before saving', async () => {
    const s = await hourly({ payMethod: 'zelle' });
    await present(s, '2026-03-02', '09:00', '17:00');
    await present(s, '2026-03-03', '09:00', '13:00');
    expectStatus(await mark(admin, s, '2026-03-04', { present: false }), 200);
    const p = await worked(s, '2026-03-01', '2026-03-07');
    assert.deepEqual([p.total, p.days.length], [240, 2]);
    assert.equal((await dayView(admin, '2026-03-02')).staff.find((x) => x.id === s.id).payMethod, 'zelle');
    const r = expectStatus(await payOut(admin, s, '2026-03-01', '2026-03-07', { computedTotal: 240, amount: 225.5, payMethod: 'check', reference: '1204', notes: 'Less the advance' }), 201);
    assert.match(r.message, new RegExp(`^${s.name} paid out for 2 days \\(EXP_\\d{6}\\)$`));
    const e = r.data;
    assert.equal(e.amount, 225.5);
    assert.deepEqual([e.status, e.payMethod, e.reference, e.paidDate, e.expenseDate], ['paid', 'check', '1204', today(), today()]);
    assert.deepEqual([e.categoryId, e.kind, e.isSalary, e.staffId, e.payee], [cats.Salaries.id, 'fixed', true, s.id, s.name]);
    assert.deepEqual([e.periodStart, e.periodEnd], [null, null]);
    assert.equal(e.title, `Salary – ${s.name} – 01 Mar – 07 Mar 2026`);
    assert.equal(e.notes, '12.00 h at 20.00 = 240.00\nLess the advance');
    assert.deepEqual((await entries(s)).map((x) => x.id), [e.id]);
    const one = expectStatus(await admin.get(`/staff/${s.id}`), 200).data;
    assert.equal(one.paidTotal, 225.5);
  });

  test('the note says the overtime hours', async () => {
    const s = await hourly();
    await week(s, '2026-03-02', '08:00', '17:00');
    const e = await pay(s, '2026-03-02', '2026-03-08');
    assert.equal(e.notes, '40.00 h at 20.00 + 5.00 h overtime ×1.5 = 950.00');
  });

  test('is refused when the hours no longer come to the total that was shown', async () => {
    const s = await hourly();
    await present(s, '2026-03-02', '09:00', '17:00');
    const p = await worked(s, '2026-03-02', '2026-03-08');
    assert.equal(p.total, 160);
    await present(s, '2026-03-03', '09:00', '17:00');
    const stale = await payOut(admin, s, '2026-03-02', '2026-03-08', { computedTotal: 160, amount: 160 });
    assert.equal(stale.status, 409);
    assert.match(stale.message, /hours changed/);
    assert.deepEqual(await entries(s), [], 'nothing was saved');
    assert.equal((await markedOn(s, '2026-03-02')).paid, false);
    expectStatus(await payOut(admin, s, '2026-03-02', '2026-03-08', { computedTotal: 320, amount: 320 }), 201);
  });

  test('a day paid out is not paid again and can no longer be changed', async () => {
    const s = await hourly();
    await present(s, '2026-03-02', '09:00', '17:00');
    await present(s, '2026-03-03', '09:00', '17:00');
    const e = await pay(s, '2026-03-02', '2026-03-02');
    const paid = (await dayView(admin, '2026-03-02')).staff.find((x) => x.id === s.id).marked;
    assert.deepEqual([paid.paid, paid.expenseNumber], [true, e.expenseNumber]);
    const again = await payOut(admin, s, '2026-03-02', '2026-03-02', { computedTotal: 0, amount: 160 });
    assert.equal(again.status, 422);
    assert.match(again.message, /no unpaid hours/);
    const change = await mark(admin, s, '2026-03-02', { present: true, from: '09:00', to: '20:00' });
    assert.equal(change.status, 409);
    assert.match(change.message, /already paid out/);
    assert.equal((await mark(admin, s, '2026-03-02', { present: false })).status, 409);
    const next = await worked(s, '2026-03-02', '2026-03-08');
    assert.deepEqual(next.days.map((d) => d.day), ['2026-03-03'], 'only the day not yet paid');
    assert.equal(next.total, 160);
    expectStatus(await payOut(admin, s, '2026-03-02', '2026-03-08', { computedTotal: 160, amount: 160 }), 201);
    assert.equal((await entries(s)).length, 2, 'a second pay-out of the same staff member is its own expense');
  });

  test('two pay-outs sent together pay the days once', async () => {
    const s = await hourly();
    await week(s, '2026-03-02', '09:00', '17:00');
    const body = { computedTotal: 800, amount: 800 };
    const sent = await Promise.all([1, 2, 3].map(() => payOut(admin, s, '2026-03-02', '2026-03-08', body)));
    assert.deepEqual(sent.map((r) => r.status).sort(), [201, 422, 422]);
    assert.equal((await entries(s)).length, 1);
  });

  test('deleting the pay-out expense frees its days to be changed and paid again', async () => {
    const s = await hourly();
    await present(s, '2026-03-02', '09:00', '17:00');
    const e = await pay(s, '2026-03-02', '2026-03-08');
    const gone = expectStatus(await admin.del(`/expenses/${e.id}`), 200);
    assert.match(gone.message, /deleted/);
    assert.deepEqual(await entries(s), []);
    assert.equal((await markedOn(s, '2026-03-02')).paid, false);
    await present(s, '2026-03-02', '09:00', '18:00');
    const again = await pay(s, '2026-03-02', '2026-03-08');
    assert.equal(again.amount, 180);
  });

  test('a pay-out that put right the overtime of days paid earlier is not deleted while they are paid; one that changed no earlier day is', async () => {
    await settings();
    // premium owed: Tuesday to Friday paid, then Monday marked, so Friday's 10 h are overtime after all
    const owed = await hourly({ name: 'Owed Premium' });
    for (let i = 1; i < 5; i++) await present(owed, addDays('2026-03-02', i), '08:00', '18:00');
    const first = await pay(owed, '2026-03-03', '2026-03-06');
    assert.equal(first.amount, 800);
    await present(owed, '2026-03-02', '08:00', '18:00');
    const monday = await pay(owed, '2026-03-02', '2026-03-02');
    assert.equal(monday.amount, 300, 'Monday and the premium owed on Friday');
    const r = await admin.del(`/expenses/${monday.id}`);
    assert.equal(r.status, 409);
    assert.equal(r.message, `Pay-out ${monday.expenseNumber} also corrected the overtime of a day paid earlier (2026-03-06), so it can't be deleted. Correct it with a new pay-out instead.`);
    assert.equal((await entries(owed)).length, 2, 'both pay-outs stand');
    assert.equal((await markedOn(owed, '2026-03-02')).paid, true, 'and Monday stays paid');
    const settled = await worked(owed, '2026-03-02', '2026-03-08');
    assert.deepEqual([settled.days.length, settled.owedOvertimeMinutes, settled.total], [0, 0, 0], 'the week is settled at 1,100');

    // premium paid too much: Friday paid with overtime, then Monday turns Absent and it comes off Tuesday to Thursday
    const over = await hourly({ name: 'Overpaid Premium' });
    await week(over, '2026-03-02', '08:00', '18:00');
    const friday = await pay(over, '2026-03-06', '2026-03-06');
    assert.equal(friday.amount, 300);
    expectStatus(await mark(admin, over, '2026-03-02', { present: false }), 200);
    const rest = await pay(over, '2026-03-03', '2026-03-05');
    assert.equal(rest.amount, 500, '600 less the 100 paid too much on Friday');
    const refused = await admin.del(`/expenses/${rest.id}`);
    assert.equal(refused.status, 409);
    assert.match(refused.message, /corrected the overtime of a day paid earlier \(2026-03-06\)/);
    assert.equal((await worked(over, '2026-03-02', '2026-03-08')).total, 0, 'nothing is owed either way');

    // the earlier pay-out changed no other day: it deletes, but its Friday still carries the premium Monday's
    // pay-out paid, so it is paid again only once that pay-out is gone too (else the week comes to 1,200)
    expectStatus(await admin.del(`/expenses/${first.id}`), 200, 'the pay-out that corrected nothing');
    const held = await payOut(admin, owed, '2026-03-03', '2026-03-06', { computedTotal: 900, amount: 900 });
    assert.equal(held.status, 409);
    assert.equal(held.message, `Pay-out ${monday.expenseNumber} put right the overtime of 2026-03-06 when it was paid before. Delete that pay-out first, then pay these days again.`);
    assert.equal((await entries(owed)).length, 1, 'nothing saved');
    // Friday is unpaid now, so nothing rests on Monday's pay-out and it deletes
    expectStatus(await admin.del(`/expenses/${monday.id}`), 200, 'nothing rests on it now');
    const again = await pay(owed, '2026-03-02', '2026-03-08');
    assert.equal(again.amount, 1100, '40 h plain and 10 h overtime, paid once');
    const left = await worked(owed, '2026-03-02', '2026-03-08');
    assert.deepEqual([left.days.length, left.owedOvertimeMinutes, left.overpaidOvertimeMinutes, left.total], [0, 0, 0, 0]);
  });

  test('a day whose pay-out was deleted keeps the overtime another pay-out took back for it until that one goes too', async () => {
    await settings();
    const s = await hourly({ name: 'Paid Again' });
    await week(s, '2026-03-02', '08:00', '18:00');
    const friday = await pay(s, '2026-03-06', '2026-03-06');
    assert.equal(friday.amount, 300, 'all overtime');
    expectStatus(await mark(admin, s, '2026-03-02', { present: false }), 200, 'Monday absent');
    const rest = await pay(s, '2026-03-03', '2026-03-05');
    assert.equal(rest.amount, 500, '600 less the 100 paid too much on Friday');
    expectStatus(await admin.del(`/expenses/${friday.id}`), 200, 'the Friday pay-out, entered by mistake');
    const p = await worked(s, '2026-03-06', '2026-03-06');
    const refused = await payOut(admin, s, '2026-03-06', '2026-03-06', { computedTotal: p.total, amount: p.total });
    assert.equal(refused.status, 409, 'paying Friday alone would come to 700 for a week worth 800');
    assert.equal(refused.message, `Pay-out ${rest.expenseNumber} put right the overtime of 2026-03-06 when it was paid before. Delete that pay-out first, then pay these days again.`);
    assert.equal((await entries(s)).length, 1, 'nothing saved');
    expectStatus(await admin.del(`/expenses/${rest.id}`), 200, 'Friday is unpaid, so the correction rests on nothing');
    const all = await pay(s, '2026-03-02', '2026-03-08');
    assert.equal(all.amount, 800, 'Tuesday to Friday, 40 h × $20');
    assert.equal((await worked(s, '2026-03-02', '2026-03-08')).total, 0);
  });

  test('refuses dates the wrong way round, more than a year, no amount, no method, staff not hourly or without a rate', async () => {
    const s = await hourly();
    await present(s, '2026-03-02', '09:00', '17:00');
    assert.equal((await preview(admin, s, '2026-03-08', '2026-03-02')).status, 422);
    assert.equal((await preview(admin, s, '2025-01-01', '2026-03-02')).status, 422);
    assert.equal((await preview(admin, s, '2026-03-02', '')).status, 422);
    assert.equal((await preview(admin, { id: 'x' }, '2026-03-02', '2026-03-08')).status, 422);
    for (const bad of [{ amount: 0 }, { amount: '' }, { amount: -5 }, { payMethod: '' }, { payMethod: 'barter' }, { computedTotal: undefined }, { paidDate: '2026-02-30' }]) {
      assert.equal((await payOut(admin, s, '2026-03-02', '2026-03-08', { computedTotal: 160, amount: 160, ...bad })).status, 422, JSON.stringify(bad));
    }
    const free = await hourly({ hourlyRate: 0 });
    await present(free, '2026-03-02', '09:00', '17:00');
    const noRate = await preview(admin, free, '2026-03-02', '2026-03-08');
    assert.equal(noRate.status, 422);
    assert.match(noRate.message, /hourly rate first/);
    const weekly = expectStatus(await admin.post('/staff', { name: 'Weekly Payout', weeklySalary: 500, autoSalary: false }), 201).data;
    assert.equal((await preview(admin, weekly, '2026-03-02', '2026-03-08')).status, 422);
    assert.equal((await payOut(admin, weekly, '2026-03-02', '2026-03-08', { computedTotal: 0, amount: 50 })).status, 422);
    assert.deepEqual(await entries(s), []);
  });

  test('a pay-out on another day is dated that day', async () => {
    const s = await hourly();
    await present(s, '2026-03-02', '09:00', '17:00');
    const e = expectStatus(await payOut(admin, s, '2026-03-02', '2026-03-02', { computedTotal: 160, amount: 160, paidDate: '2026-03-06' }), 201).data;
    assert.deepEqual([e.paidDate, e.expenseDate], ['2026-03-06', '2026-03-06']);
  });
});

describe('deleting a staff member with marked days', () => {
  test('is refused while present days are not paid out; absent days and an empty sheet do not stop it', async () => {
    await settings();
    const s = await hourly({ name: 'Owed Hours' });
    for (const day of ['2026-03-02', '2026-03-03', '2026-03-04']) await present(s, day, '08:00', '16:00');
    assert.equal((await worked(s, '2026-03-02', '2026-03-08')).total, 480);
    const r = await admin.del(`/staff/${s.id}`);
    assert.equal(r.status, 409);
    assert.equal(r.message, 'Owed Hours has 3 marked days not paid out yet. Pay them out or mark them absent first, or set an end date instead.');
    assert.equal((await worked(s, '2026-03-02', '2026-03-08')).total, 480, 'the hours are still there');
    for (const day of ['2026-03-02', '2026-03-03']) expectStatus(await mark(admin, s, day, { present: false }), 200);
    assert.match((await admin.del(`/staff/${s.id}`)).message, /has 1 marked day not paid out yet/);
    expectStatus(await mark(admin, s, '2026-03-04', { present: false }), 200);
    expectStatus(await admin.del(`/staff/${s.id}`), 200, 'only absent days left');
  });

  test('the pay type of hourly staff is not changed while present days are not paid out; once they are paid or absent it is', async () => {
    await settings();
    const s = await hourly({ name: 'Owed Then Weekly' });
    for (const day of ['2026-03-02', '2026-03-03', '2026-03-04']) await present(s, day, '08:00', '16:00');
    const to = (body) => admin.put(`/staff/${s.id}`, { name: s.name, ...body });
    for (const body of [{ payType: 'weekly', weeklySalary: 700 }, { payType: 'monthly', monthlySalary: 3000 }]) {
      const r = await to(body);
      assert.equal(r.status, 409, body.payType);
      assert.equal(r.message, 'Owed Then Weekly has 3 marked days not paid out yet. Pay them out or mark them absent first, then change the pay type.');
    }
    const kept = (await srv.db.query(`SELECT pay_type, weekly_salary::float AS weekly FROM staff WHERE id = $1`, [s.id])).rows[0];
    assert.deepEqual(kept, { pay_type: 'hourly', weekly: 0 }, 'nothing of the refused change is saved');
    assert.deepEqual(await entries(s), [], 'and no salary is booked');
    assert.equal((await worked(s, '2026-03-02', '2026-03-08')).total, 480, 'the hours can still be paid');
    // staying hourly, everything else saves
    expectStatus(await to({ payType: 'hourly', hourlyRate: 22, notes: 'A raise' }), 200, 'a new rate');
    expectStatus(await mark(admin, s, '2026-03-02', { present: false }), 200, 'absent');
    await pay(s, '2026-03-03', '2026-03-03');
    assert.match((await to({ payType: 'weekly', weeklySalary: 700 })).message, /has 1 marked day not paid out yet/);
    await pay(s, '2026-03-04', '2026-03-04');
    const changed = expectStatus(await to({ payType: 'weekly', weeklySalary: 700, autoSalary: false }), 200, 'all paid or absent').data;
    assert.equal(changed.payType, 'weekly');
    // staff who are not hourly have no such days and change freely
    expectStatus(await to({ payType: 'monthly', monthlySalary: 3000, autoSalary: false }), 200, 'weekly to monthly');
  });

  test('hourly staff are not turned off while present days are not paid out; once they are paid or absent they are', async () => {
    await settings();
    const s = await hourly({ name: 'Owed Then Off' });
    for (const day of ['2026-03-02', '2026-03-03']) await present(s, day, '08:00', '16:00');
    const save = (body) => admin.put(`/staff/${s.id}`, { name: s.name, payType: 'hourly', hourlyRate: 20, ...body });
    const r = await save({ status: false });
    assert.equal(r.status, 409);
    assert.equal(r.message, 'Owed Then Off has 2 marked days not paid out yet. Pay them out or mark them absent first, then turn them off.');
    assert.equal((await srv.db.query(`SELECT status FROM staff WHERE id = $1`, [s.id])).rows[0].status, true, 'still on');
    assert.ok((await dayView(admin, '2026-03-02')).staff.some((x) => x.id === s.id), 'and still on Staff Hours, where the days are paid out');
    expectStatus(await save({ status: true, notes: 'Leaving soon' }), 200, 'staying on, everything else saves');
    expectStatus(await mark(admin, s, '2026-03-02', { present: false }), 200, 'absent');
    assert.match((await save({ status: false })).message, /has 1 marked day not paid out yet/);
    await pay(s, '2026-03-03', '2026-03-03');
    assert.equal(expectStatus(await save({ status: false }), 200, 'all paid or absent').data.status, false);
    expectStatus(await save({ status: false, notes: 'Left' }), 200, 'someone already off is still edited');
    // weekly and monthly staff have no such days and are turned off freely
    const weekly = expectStatus(await admin.post('/staff', { name: 'Weekly Then Off', weeklySalary: 500, autoSalary: false }), 201).data;
    expectStatus(await admin.put(`/staff/${weekly.id}`, { name: weekly.name, weeklySalary: 500, autoSalary: false, status: false }), 200);
  });

  test('once the days are paid out the salary entry keeps them from being deleted', async () => {
    await settings();
    const s = await hourly({ name: 'Paid Hours' });
    await present(s, '2026-03-02', '08:00', '16:00');
    await pay(s, '2026-03-02', '2026-03-02');
    const r = await admin.del(`/staff/${s.id}`);
    assert.equal(r.status, 409);
    assert.match(r.message, /has 1 salary entry/);
  });
});

describe('who may mark and pay out', () => {
  let s;
  before(async () => {
    await settings();
    s = await hourly({ name: 'Rights Hourly' });
    await present(s, '2026-03-02', '09:00', '17:00');
  });

  test('without the right: no day view, no marking, no pay-out', async () => {
    const none = await fx.staff(admin, srv.url, { staff: { view: true, edit: true }, expenses: { view: true, create: true, edit: true } });
    assert.equal((await none.get('/staff-attendance', { day: '2026-03-02' })).status, 403);
    assert.equal((await mark(none, s, '2026-03-03')).status, 403);
    assert.equal((await preview(none, s, '2026-03-02', '2026-03-08')).status, 403);
    assert.equal((await payOut(none, s, '2026-03-02', '2026-03-08', { computedTotal: 160, amount: 160 })).status, 403);
  });

  test('view only: sees the day, marks nothing', async () => {
    const viewer = await fx.staff(admin, srv.url, { staff_attendance: { view: true } });
    const row = (await dayView(viewer, '2026-03-02')).staff.find((x) => x.id === s.id);
    assert.equal(row.marked.minutes, 480);
    assert.equal((await mark(viewer, s, '2026-03-03')).status, 403);
    assert.equal((await preview(viewer, s, '2026-03-02', '2026-03-08')).status, 403);
  });

  test('view and edit without Staff view: marks the days, never sees the rate, the pay-out or its expense number', async () => {
    const marker = await fx.staff(admin, srv.url, { staff_attendance: { view: true, edit: true } });
    const paid = await hourly({ name: 'Rights Paid' });
    await present(paid, '2026-03-02', '09:00', '17:00');
    await pay(paid, '2026-03-02', '2026-03-02');
    expectStatus(await mark(marker, s, '2026-03-03'), 200);
    const view = await dayView(marker, '2026-03-02');
    const row = view.staff.find((x) => x.id === s.id);
    assert.ok(!('hourlyRate' in row) && !('payMethod' in row), 'no rate');
    const paidRow = view.staff.find((x) => x.id === paid.id);
    assert.deepEqual(paidRow.marked, { present: true, from: '09:00', to: '17:00', minutes: 480, paid: true });
    const p = await preview(marker, s, '2026-03-02', '2026-03-08');
    assert.equal(p.status, 403);
    assert.match(p.message, /needs Staff view/);
    assert.equal((await payOut(marker, s, '2026-03-02', '2026-03-08', { computedTotal: 320, amount: 320 })).status, 403);
    assert.deepEqual(await entries(s), []);
  });

  test('edit with Staff view pays out, without any Expenses right', async () => {
    const payer = await fx.staff(admin, srv.url, { staff_attendance: { view: true, edit: true }, staff: { view: true } });
    const row = (await dayView(payer, '2026-03-02')).staff.find((x) => x.id === s.id);
    assert.equal(row.hourlyRate, 20);
    const p = expectStatus(await preview(payer, s, '2026-03-02', '2026-03-02'), 200).data;
    assert.equal(p.total, 160);
    const e = expectStatus(await payOut(payer, s, '2026-03-02', '2026-03-02', { computedTotal: 160, amount: 160 }), 201).data;
    assert.equal(e.createdByName, 'Staff');
    assert.equal((await payer.get('/expenses')).status, 403, 'the pay-out gives no way into Expenses');
  });

  test('someone tied to a location sees, marks and pays only the staff who work there', async () => {
    const east = expectStatus(await admin.post('/locations', { code: 'PAYEAST', name: 'Pay East', type: 'shop' }), 201).data;
    const west = expectStatus(await admin.post('/locations', { code: 'PAYWEST', name: 'Pay West', type: 'shop' }), 201).data;
    const atEast = await hourly({ name: 'Scope East', locationId: east.id });
    const atWest = await hourly({ name: 'Scope West', locationId: west.id });
    const nowhere = await hourly({ name: 'Scope Whole Business' });
    for (const x of [atEast, atWest]) await present(x, '2026-03-02', '09:00', '17:00');
    const tied = await fx.staff(admin, srv.url, { staff_attendance: { view: true, edit: true }, staff: { view: true } });
    const user = (await admin.get('/users', { search: tied.username })).data.users[0];
    const { id, createdAt, roleName, locationName, ...rest } = user;
    expectStatus(await admin.put(`/users/${id}`, { ...rest, locationId: east.id }), 200, 'tie the user to Pay East');
    const names = (await dayView(tied, '2026-03-02')).staff.map((x) => x.name).filter((x) => x.startsWith('Scope'));
    assert.deepEqual(names, ['Scope East']);
    expectStatus(await mark(tied, atEast, '2026-03-03'), 200);
    assert.equal((await mark(tied, atWest, '2026-03-03')).status, 404);
    assert.equal((await mark(tied, nowhere, '2026-03-03')).status, 404);
    assert.equal((await preview(tied, atWest, '2026-03-02', '2026-03-08')).status, 404);
    assert.equal((await payOut(tied, atWest, '2026-03-02', '2026-03-08', { computedTotal: 160, amount: 160 })).status, 404);
    const p = expectStatus(await preview(tied, atEast, '2026-03-02', '2026-03-08'), 200).data;
    const e = expectStatus(await payOut(tied, atEast, '2026-03-02', '2026-03-08', { computedTotal: p.total, amount: p.total }), 201).data;
    assert.deepEqual([e.amount, e.locationId], [320, east.id], "the expense is booked at the staff member's location");
    assert.equal((await dayView(admin, '2026-03-02')).staff.filter((x) => x.name.startsWith('Scope')).length, 3, 'office staff see everyone');
  });

  test('a Location Manager is refused whatever rights the role is given', async () => {
    const loc = expectStatus(await admin.post('/locations', { code: 'PAYMGR', name: 'Pay Managed', type: 'shop' }), 201).data;
    const theirs = await hourly({ name: 'Managed Hourly', locationId: loc.id });
    const mgr = await fx.locationManager(admin, srv.url, loc, { staff_attendance: { view: true, edit: true }, staff: { view: true, edit: true } });
    try {
      const calls = [
        await mgr.get('/staff-attendance', { day: '2026-03-02' }),
        await mark(mgr, theirs, '2026-03-02'),
        await preview(mgr, theirs, '2026-03-02', '2026-03-08'),
        await payOut(mgr, theirs, '2026-03-02', '2026-03-08', { computedTotal: 0, amount: 10 }),
      ];
      for (const r of calls) {
        assert.equal(r.status, 403);
        assert.equal(r.message, NO_MONEY);
      }
      const me = (await mgr.get('/auth/me')).data;
      assert.ok(!me.permissions.staff_attendance?.view, 'the screens get no right either');
      assert.equal(await markedOn(theirs, '2026-03-02'), null);
    } finally {
      await mgr.restore();
    }
  });
});

describe('automatic salary entries', () => {
  const monthStart = () => `${today().slice(0, 7)}-01`;
  const monthEnd = () => {
    const [y, m] = today().split('-').map(Number);
    return new Date(Date.UTC(y, m, 0)).toISOString().slice(0, 10);
  };
  const MONTHS = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'];
  const all = async (s) => (await admin.get('/expenses', { staff: s.id, limit: 100, status: '' })).data.expenses;

  test('a monthly staff member gets one due entry for the month, on its last day, however often the job runs', async () => {
    const r = expectStatus(await admin.post('/staff', { name: 'Mia Monthly', payType: 'monthly', monthlySalary: 3000, payMethod: 'ach', startDate: '2026-01-01' }), 201);
    assert.match(r.message, /This month's salary is now due/);
    const s = r.data;
    await runJob();
    await runJob();
    expectStatus(await admin.put(`/staff/${s.id}`, { name: 'Mia Monthly', payType: 'monthly', monthlySalary: 3300, payMethod: 'ach' }), 200);
    const rows = await all(s);
    assert.equal(rows.length, 1);
    const e = rows[0];
    assert.deepEqual([e.amount, e.status, e.payMethod, e.kind, e.categoryId], [3000, 'due', 'ach', 'fixed', cats.Salaries.id]);
    assert.deepEqual([e.periodStart, e.periodEnd, e.expenseDate], [monthStart(), monthEnd(), monthEnd()]);
    assert.equal(e.title, `Salary – Mia Monthly – ${MONTHS[Number(today().slice(5, 7)) - 1]} ${today().slice(0, 4)}`);
    expectStatus(await admin.post(`/expenses/${e.id}/pay`, { paidDate: today(), method: 'ach' }), 200);
    await runJob();
    assert.equal((await all(s)).length, 1, 'a paid month is not made again');
  });

  test('a cancelled month is not made again', async () => {
    const s = expectStatus(await admin.post('/staff', { name: 'Cancelled Month', payType: 'monthly', monthlySalary: 2000 }), 201).data;
    const [e] = await all(s);
    const r = expectStatus(await admin.del(`/expenses/${e.id}`), 200);
    assert.match(r.message, /cancelled/);
    await runJob();
    assert.deepEqual((await all(s)).map((x) => x.status), []);
    assert.deepEqual((await admin.get('/expenses', { staff: s.id, status: 'cancelled' })).data.expenses.map((x) => x.id), [e.id]);
  });

  test('someone starting or leaving within the month gets the whole month; none before they start, after they left, at 0 or inactive', async () => {
    const full = [
      { name: 'Month Starter', startDate: today() },
      { name: 'Month Leaver', startDate: '2026-01-01', endDate: monthStart() },
    ];
    for (const c of full) {
      const s = expectStatus(await admin.post('/staff', { payType: 'monthly', monthlySalary: 2400, ...c }), 201).data;
      assert.deepEqual((await all(s)).map((x) => x.amount), [2400], c.name);
    }
    const none = [
      { name: 'Month Later', startDate: addDays(monthEnd(), 1) },
      { name: 'Month Gone', startDate: '2025-01-01', endDate: addDays(monthStart(), -1) },
      { name: 'Month Zero', monthlySalary: 0 },
      { name: 'Month Off', status: false },
    ];
    for (const c of none) {
      const s = expectStatus(await admin.post('/staff', { payType: 'monthly', monthlySalary: 2400, ...c }), 201).data;
      assert.deepEqual(await all(s), [], c.name);
    }
  });

  test('hourly staff get no automatic entry; a monthly one gets no weekly entry', async () => {
    const h = await hourly({ name: 'No Auto Hourly', weeklySalary: 500, monthlySalary: 2000 });
    const m = expectStatus(await admin.post('/staff', { name: 'Monthly Only', payType: 'monthly', monthlySalary: 2000, weeklySalary: 500 }), 201).data;
    await runJob();
    assert.deepEqual(await all(h), []);
    assert.deepEqual((await all(m)).map((x) => x.periodStart), [monthStart()]);
  });

  test('"Automatic salary entries" off stops the weekly and the monthly entry; on again, this period is made', async () => {
    const w = expectStatus(await admin.post('/staff', { name: 'Manual Weekly', weeklySalary: 600, autoSalary: false }), 201);
    assert.doesNotMatch(w.message, /now due/);
    const m = expectStatus(await admin.post('/staff', { name: 'Manual Monthly', payType: 'monthly', monthlySalary: 2500, autoSalary: false }), 201).data;
    assert.equal(w.data.autoSalary, false);
    await runJob();
    assert.deepEqual(await all(w.data), []);
    assert.deepEqual(await all(m), []);
    expectStatus(await admin.put(`/staff/${w.data.id}`, { name: 'Manual Weekly', weeklySalary: 600, autoSalary: true }), 200);
    expectStatus(await admin.put(`/staff/${m.id}`, { name: 'Manual Monthly', payType: 'monthly', monthlySalary: 2500, autoSalary: true }), 200);
    assert.deepEqual((await all(w.data)).map((x) => x.amount), [600]);
    assert.deepEqual((await all(m)).map((x) => x.amount), [2500]);
    expectStatus(await admin.put(`/staff/${m.id}`, { name: 'Manual Monthly', payType: 'monthly', monthlySalary: 2500, autoSalary: false }), 200);
    await runJob();
    assert.equal((await all(m)).length, 1, 'an entry already made stays');
  });

  test('after a switch from Weekly to Monthly the first monthly entry is for the first month no weekly entry reaches into', async () => {
    const s = expectStatus(await admin.post('/staff', { name: 'Switcher', weeklySalary: 500, startDate: '2026-01-01' }), 201).data;
    const [weekly] = await all(s);
    assert.equal(weekly.amount, 500);
    const r = expectStatus(await admin.put(`/staff/${s.id}`, { name: 'Switcher', payType: 'monthly', monthlySalary: 2100 }), 200);
    assert.doesNotMatch(r.message, /now due/);
    await runJob();
    assert.deepEqual((await all(s)).map((x) => x.id), [weekly.id], 'this month already has a weekly entry: no monthly one on top');
    // the same person a month on: their last weekly entry lies wholly in the month before
    const before = addDays(monthStart(), -10);
    await srv.db.query(`UPDATE expenses SET period_start = $2::date - 6, period_end = $2, expense_date = $2 WHERE id = $1`, [weekly.id, before]);
    await runJob();
    await runJob();
    const rows = await all(s);
    assert.equal(rows.length, 2);
    const monthly = rows.find((x) => x.id !== weekly.id);
    assert.deepEqual([monthly.amount, monthly.periodStart, monthly.periodEnd], [2100, monthStart(), monthEnd()]);
  });

  test('a weekly entry that reaches into the month from the week before still holds the monthly one back', async () => {
    const s = expectStatus(await admin.post('/staff', { name: 'Straddler', weeklySalary: 500, startDate: '2026-01-01' }), 201).data;
    const [weekly] = await all(s);
    await srv.db.query(`UPDATE expenses SET period_start = $2::date - 4, period_end = $2::date + 2, expense_date = $2 WHERE id = $1`, [weekly.id, monthStart()]);
    expectStatus(await admin.put(`/staff/${s.id}`, { name: 'Straddler', payType: 'monthly', monthlySalary: 2100 }), 200);
    await runJob();
    assert.deepEqual((await all(s)).map((x) => x.id), [weekly.id]);
  });

  test('a pay-out this month holds back the monthly entry of someone switched from Hourly to Monthly', async () => {
    const s = await hourly({ name: 'Hourly To Monthly', startDate: daysAgo(400) });
    await present(s, today(), '09:00', '17:00');
    const paid = await pay(s, today(), today());
    expectStatus(await admin.put(`/staff/${s.id}`, { name: 'Hourly To Monthly', payType: 'monthly', monthlySalary: 2100 }), 200);
    await runJob();
    assert.deepEqual((await all(s)).map((x) => x.id), [paid.id]);
  });

  test("a pay-out made this week for last week's day does not hold back this week's salary", async () => {
    await settings();
    const s = await hourly({ name: 'Late Paid Weekly', startDate: daysAgo(400) });
    await present(s, daysAgo(7), '09:00', '17:00');
    const paid = await pay(s, daysAgo(7), daysAgo(7));
    assert.equal(paid.expenseDate, today(), 'paid today, for a day of last week');
    expectStatus(await admin.put(`/staff/${s.id}`, { name: s.name, payType: 'weekly', weeklySalary: 700 }), 200, 'to weekly');
    await runJob();
    const rows = await all(s);
    assert.deepEqual(rows.map((x) => x.amount).sort((a, b) => a - b), [160, 700]);
    assert.equal(rows.find((x) => x.id !== paid.id).status, 'due');
  });

  test("a pay-out made this month for last month's day does not hold back this month's salary", async () => {
    await settings();
    const s = await hourly({ name: 'Late Paid Monthly', startDate: daysAgo(400) });
    const lastMonth = addDays(monthStart(), -3);
    await present(s, lastMonth, '09:00', '17:00');
    const paid = await pay(s, lastMonth, lastMonth);
    expectStatus(await admin.put(`/staff/${s.id}`, { name: s.name, payType: 'monthly', monthlySalary: 3000 }), 200, 'to monthly');
    await runJob();
    const monthly = (await all(s)).filter((x) => x.id !== paid.id);
    assert.deepEqual(monthly.map((x) => [x.amount, x.periodStart, x.periodEnd]), [[3000, monthStart(), monthEnd()]]);
  });

  test('a pay-out made earlier for a day of this month still holds the monthly entry back', async () => {
    await settings();
    const s = await hourly({ name: 'Paid Before', startDate: daysAgo(400) });
    await present(s, today(), '09:00', '17:00');
    const paid = await pay(s, today(), today());
    // as if it had been paid out last month, ahead of the day
    await srv.db.query(`UPDATE expenses SET expense_date = $2, paid_date = $2 WHERE id = $1`, [paid.id, addDays(monthStart(), -3)]);
    expectStatus(await admin.put(`/staff/${s.id}`, { name: s.name, payType: 'monthly', monthlySalary: 3000 }), 200, 'to monthly');
    await runJob();
    assert.deepEqual((await all(s)).map((x) => x.id), [paid.id]);
  });
});

describe('existing data', () => {
  test('running the migrations again keeps pay types, marked days and settings', async () => {
    const s = await hourly({ name: 'Migrated Twice' });
    await present(s, '2026-03-02', '09:00', '17:00');
    srv.migrate();
    const one = expectStatus(await admin.get(`/staff/${s.id}`), 200).data;
    assert.deepEqual([one.payType, one.hourlyRate, one.shiftFrom], ['hourly', 20, '09:00']);
    assert.equal((await markedOn(s, '2026-03-02')).minutes, 480);
    assert.equal((await admin.get('/settings/staff-pay')).data.dailyMarking, true);
  });

  test('staff from before the change are Weekly with the salary they had', async () => {
    const { rows } = await srv.db.query(
      `INSERT INTO staff (name, weekly_salary) VALUES ('Before The Change', 480) RETURNING pay_type, hourly_rate, monthly_salary, auto_salary, shift_from, break_minutes`,
    );
    assert.deepEqual(rows[0], { pay_type: 'weekly', hourly_rate: 0, monthly_salary: 0, auto_salary: true, shift_from: '', break_minutes: null });
    await runJob();
    const s = (await admin.get('/staff', { search: 'Before The Change' })).data.staff[0];
    assert.deepEqual([s.payType, s.weeklySalary, s.dueTotal], ['weekly', 480, 480]);
  });
});

describe('a week paid out of day order', () => {
  test('earlier days marked after the later ones were paid: the overtime premium owed on the paid days is paid with them', async () => {
    await settings();
    const whole = await hourly();
    const parts = await hourly();
    // Monday, Tuesday, Thursday, Friday and Saturday, 12 hours each: 60 h, 20 of them overtime
    const early = ['2026-03-02', '2026-03-03'];
    const late = ['2026-03-05', '2026-03-06', '2026-03-07'];
    for (const day of [...early, ...late]) await present(whole, day, '08:00', '20:00');
    const one = await pay(whole, '2026-03-02', '2026-03-08');
    assert.equal(one.amount, 1400, '40 h × $20 + 20 h × $30');

    for (const day of late) await present(parts, day, '08:00', '20:00');
    const first = await pay(parts, '2026-03-05', '2026-03-07');
    assert.equal(first.amount, 720, '36 h, none over 40 yet');
    for (const day of early) await present(parts, day, '08:00', '20:00');
    const p = await worked(parts, '2026-03-02', '2026-03-03');
    assert.deepEqual([p.regularMinutes, p.overtimeMinutes, p.regularPay], [1440, 0, 480], 'Monday and Tuesday are the first 24 h of the week');
    assert.deepEqual([p.owedOvertimeMinutes, p.owedOvertimePay, p.total], [1200, 200, 680], '20 h of the paid days are overtime now: $10 more an hour');
    assert.equal(p.correctedDays, undefined);
    const second = await pay(parts, '2026-03-02', '2026-03-03');
    assert.equal(first.amount + second.amount, one.amount);
    assert.match(second.notes, /overtime premium on 20\.00 h of days already paid/);
    // the premium is owed once
    const after = await worked(parts, '2026-03-02', '2026-03-08');
    assert.deepEqual([after.days.length, after.owedOvertimeMinutes, after.total], [0, 0, 0]);
    assert.equal((await payOut(admin, parts, '2026-03-02', '2026-03-08', { computedTotal: 0, amount: 1 })).status, 422);
  });

  test('a premium owed with no unpaid day left in the dates can still be paid out', async () => {
    await settings();
    const s = await hourly();
    for (const day of ['2026-03-05', '2026-03-06', '2026-03-07']) await present(s, day, '08:00', '20:00');
    await pay(s, '2026-03-05', '2026-03-07');
    for (const day of ['2026-03-02', '2026-03-03']) await present(s, day, '08:00', '20:00');
    const p = await worked(s, '2026-03-05', '2026-03-07');
    assert.deepEqual([p.days.length, p.owedOvertimeMinutes, p.total], [0, 1200, 200]);
    const e = await pay(s, '2026-03-05', '2026-03-07');
    assert.equal(e.amount, 200);
    const rest = await worked(s, '2026-03-02', '2026-03-03');
    assert.deepEqual([rest.owedOvertimeMinutes, rest.total], [0, 480], 'Monday and Tuesday are paid at the plain rate');
  });

  test('an earlier day changed to Absent after the Friday was paid as overtime: the premium paid too much comes off the next pay-out', async () => {
    await settings();
    const s = await hourly();
    await week(s, '2026-03-02', '08:00', '18:00');
    const friday = await pay(s, '2026-03-06', '2026-03-06');
    assert.equal(friday.amount, 300, 'the last 10 of 50 hours, all overtime');
    expectStatus(await mark(admin, s, '2026-03-02', { present: false }), 200, 'Monday absent');
    const p = await worked(s, '2026-03-03', '2026-03-05');
    assert.deepEqual([p.regularMinutes, p.overtimeMinutes, p.regularPay], [1800, 0, 600]);
    assert.deepEqual([p.overpaidOvertimeMinutes, p.overpaidOvertimePay, p.owedOvertimeMinutes, p.total], [600, 100, 0, 500],
      'the week is 40 h now: the Friday was paid $10 an hour too much');
    assert.equal((await payOut(admin, s, '2026-03-03', '2026-03-05', { computedTotal: 600, amount: 600 })).status, 409, 'the total without the deduction is refused');
    const rest = await pay(s, '2026-03-03', '2026-03-05');
    assert.equal(friday.amount + rest.amount, 800, '40 h × $20');
    assert.match(rest.notes, /− overtime premium paid too much on 10\.00 h of days already paid = 500\.00/);
    // it comes off once
    const after = await worked(s, '2026-03-02', '2026-03-08');
    assert.deepEqual([after.days.length, after.overpaidOvertimeMinutes, after.total], [0, 0, 0]);
    const { rows } = await srv.db.query(`SELECT regular_minutes, overtime_minutes FROM staff_days WHERE staff_id = $1 AND work_day = '2026-03-06'`, [s.id]);
    assert.deepEqual(rows, [{ regular_minutes: 600, overtime_minutes: 0 }], 'the Friday is kept as paid at the plain rate');
  });

  test('an earlier day made shorter takes back only the overtime that is gone', async () => {
    await settings();
    const s = await hourly();
    await week(s, '2026-03-02', '08:00', '18:00');
    await pay(s, '2026-03-06', '2026-03-06');
    await present(s, '2026-03-02', '08:00', '13:00');
    const p = await worked(s, '2026-03-02', '2026-03-05');
    assert.deepEqual([p.regularMinutes, p.overpaidOvertimeMinutes, p.overpaidOvertimePay, p.total], [2100, 300, 50, 650], '45 h in the week: 5 of the 10 paid as overtime are plain');
  });

  test('overtime paid too much is not paid out on its own, and is refused while the dates come to no more than it', async () => {
    await settings();
    const s = await hourly();
    await week(s, '2026-03-02', '08:00', '18:00');
    await pay(s, '2026-03-06', '2026-03-06');
    expectStatus(await mark(admin, s, '2026-03-02', { present: false }), 200, 'Monday absent');
    await present(s, '2026-03-03', '08:00', '12:00');
    const none = await worked(s, '2026-03-06', '2026-03-06');
    assert.deepEqual([none.days.length, none.overpaidOvertimePay, none.total], [0, 100, -100]);
    const empty = await payOut(admin, s, '2026-03-06', '2026-03-06', { computedTotal: -100, amount: 1 });
    assert.equal(empty.status, 422);
    assert.match(empty.message, /has no unpaid hours between these dates/);
    const tuesday = await worked(s, '2026-03-03', '2026-03-03');
    assert.deepEqual([tuesday.regularPay, tuesday.overpaidOvertimePay, tuesday.total], [80, 100, -20]);
    const short = await payOut(admin, s, '2026-03-03', '2026-03-03', { computedTotal: -20, amount: 1 });
    assert.equal(short.status, 422);
    assert.match(short.message, /was paid 100\.00 too much overtime on days already paid, and these dates come to no more than that\. Pay out more days/);
    assert.deepEqual(await entries(s).then((x) => x.length), 1, 'nothing saved');
    const rest = await pay(s, '2026-03-03', '2026-03-05');
    assert.equal(rest.amount, 380, '24 h × $20 less the $100');
  });
});

describe('Settings changed after a pay-out', () => {
  // Monday to Thursday, 10 hours each, paid with overtime after 40 hours: $800, no overtime
  const fourDaysPaid = async () => {
    await settings();
    const s = await hourly();
    for (let i = 0; i < 4; i++) await present(s, addDays('2026-03-02', i), '08:00', '18:00');
    assert.equal((await pay(s, '2026-03-02', '2026-03-05')).amount, 800);
    return s;
  };

  test('each paid day keeps its plain and overtime minutes and the overtime line it was paid under; migrating again keeps them', async () => {
    const s = await hourly();
    await settings({ roundTo: 30, breakDeduction: true });
    try {
      await week(s, '2026-03-02', '08:00', '18:10');
      await pay(s, '2026-03-02', '2026-03-08');
    } finally {
      await settings();
    }
    srv.migrate();
    const { rows } = await srv.db.query(
      `SELECT regular_minutes, overtime_minutes, overtime_after_minutes FROM staff_days WHERE staff_id = $1 ORDER BY work_day`, [s.id]);
    // 10 h 10 rounds to 10 h, less the 30-minute break: 9 h 30 a day, 47 h 30 in the week
    assert.deepEqual(rows.map((d) => [d.regular_minutes, d.overtime_minutes]), [[570, 0], [570, 0], [570, 0], [570, 0], [120, 450]]);
    assert.deepEqual([...new Set(rows.map((d) => d.overtime_after_minutes))], [2400]);
  });

  test('overtime lowered to 30 hours bills no premium on the days already paid; the Friday is all overtime', async () => {
    const s = await fourDaysPaid();
    await settings({ overtimeAfterHours: 30 });
    try {
      await present(s, '2026-03-06', '08:00', '18:00');
      const p = await worked(s, '2026-03-06', '2026-03-06');
      assert.deepEqual([p.owedOvertimeMinutes, p.overpaidOvertimeMinutes], [0, 0]);
      assert.deepEqual([p.regularMinutes, p.overtimeMinutes, p.total], [0, 600, 300]);
      assert.equal((await pay(s, '2026-03-06', '2026-03-06')).amount, 300);
    } finally {
      await settings();
    }
  });

  test('overtime raised to 45 hours takes nothing back from a Friday paid as overtime', async () => {
    await settings();
    const s = await hourly();
    await week(s, '2026-03-02', '08:00', '18:00');
    await pay(s, '2026-03-06', '2026-03-06');
    await settings({ overtimeAfterHours: 45 });
    try {
      const p = await worked(s, '2026-03-02', '2026-03-05');
      assert.deepEqual([p.regularMinutes, p.overtimeMinutes, p.overpaidOvertimeMinutes, p.owedOvertimeMinutes, p.total], [2400, 0, 0, 0, 800]);
    } finally {
      await settings();
    }
  });

  test('a break rule added later leaves the paid days at the hours they were paid for', async () => {
    const s = await fourDaysPaid();
    await settings({ breakDeduction: true });
    try {
      await present(s, '2026-03-06', '08:00', '18:00');
      const p = await worked(s, '2026-03-06', '2026-03-06');
      assert.deepEqual([p.regularMinutes, p.overtimeMinutes, p.overtimePay, p.owedOvertimeMinutes, p.total], [0, 570, 285, 0, 285],
        'the 40 h paid still fill the week: all 9 h 30 of the Friday are overtime');
    } finally {
      await settings();
    }
  });

  test('a day marked later still brings the premium on the paid days, counted with the line they were paid under', async () => {
    await settings();
    const s = await hourly();
    for (const day of ['2026-03-05', '2026-03-06', '2026-03-07']) await present(s, day, '08:00', '20:00');
    await pay(s, '2026-03-05', '2026-03-07');
    await settings({ overtimeAfterHours: 30 });
    try {
      for (const day of ['2026-03-02', '2026-03-03']) await present(s, day, '08:00', '20:00');
      const p = await worked(s, '2026-03-02', '2026-03-03');
      assert.deepEqual([p.regularMinutes, p.overtimeMinutes, p.owedOvertimeMinutes, p.owedOvertimePay, p.total], [1440, 0, 1200, 200, 680],
        'the 24 h marked since push 20 h of the paid days past the 40 they were paid under');
    } finally {
      await settings();
    }
  });

  test('a day paid before its minutes were kept counts as the Settings count it now', async () => {
    const s = await fourDaysPaid();
    await srv.db.query(`UPDATE staff_days SET regular_minutes = NULL, overtime_after_minutes = NULL WHERE staff_id = $1`, [s.id]);
    await settings({ overtimeAfterHours: 30 });
    try {
      const p = await worked(s, '2026-03-02', '2026-03-05');
      assert.deepEqual([p.days.length, p.owedOvertimeMinutes, p.total], [0, 600, 100]);
    } finally {
      await settings();
    }
  });
});

describe('hourly pay and a salary already booked', () => {
  const lastWeek = () => addDays(today(), -7);

  test('a day inside the booked week of someone switched from Weekly to Hourly is not marked or paid by the hour', async () => {
    await settings();
    const s = expectStatus(await admin.post('/staff', { name: 'Weekly Then Hourly', weeklySalary: 800, startDate: '2026-01-01' }), 201).data;
    const [salary] = await entries(s);
    assert.equal(salary.amount, 800);
    expectStatus(await admin.put(`/staff/${s.id}`, { name: s.name, payType: 'hourly', hourlyRate: 20, shiftFrom: '09:00', shiftTo: '17:00' }), 200, 'to hourly');
    const r = await mark(admin, s, today());
    assert.equal(r.status, 422);
    assert.match(r.message, /salary for .* is already booked, so that day can't be paid by the hour/);
    const row = (await dayView(admin, today())).staff.find((x) => x.id === s.id);
    assert.deepEqual([row.salaryBooked, row.marked], [true, null]);
    // the week before has no booked salary: hourly from there on
    expectStatus(await mark(admin, s, lastWeek()), 200, 'a day of last week');
    assert.equal((await dayView(admin, lastWeek())).staff.find((x) => x.id === s.id).salaryBooked, false);
    const p = await worked(s, lastWeek(), today());
    assert.deepEqual([p.days.map((d) => d.day), p.total], [[lastWeek()], 160]);
    // a cancelled salary frees its days
    expectStatus(await admin.del(`/expenses/${salary.id}`), 200, 'cancel the salary');
    expectStatus(await mark(admin, s, today()), 200, 'today, once the salary is cancelled');
  });

  test('hours marked before a switch to Weekly are not paid out on top of the week that was booked', async () => {
    await settings();
    const s = await hourly();
    expectStatus(await mark(admin, s, today()), 200, 'mark today');
    // switched while the day was unpaid, as could be done before the change was refused
    await srv.db.query(`UPDATE staff SET pay_type = 'weekly', weekly_salary = 800 WHERE id = $1`, [s.id]);
    await runJob();
    assert.equal((await entries(s)).length, 1, 'the week is booked');
    expectStatus(await admin.put(`/staff/${s.id}`, { name: s.name, payType: 'hourly', hourlyRate: 20 }), 200, 'back to hourly');
    const p = await worked(s, today(), today());
    assert.deepEqual([p.days, p.salaried, p.total], [[], [today()], 0]);
    const r = await payOut(admin, s, today(), today(), { computedTotal: 0, amount: 160 });
    assert.equal(r.status, 422);
    assert.match(r.message, /inside a salary that is already booked/);
    assert.equal((await entries(s)).length, 1);
  });
});
