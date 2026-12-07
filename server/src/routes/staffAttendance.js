// Staff hours and pay out (REQ-12.05 to 12.07): with daily marking on (Settings → Staff pay), each hourly
// staff member's day is marked Present with From and To, or Absent; a pay-out adds up the unpaid marked
// hours between two dates and saves them as one paid salary expense. Marking needs "Staff hours & pay
// out"; the rate and the pay-out are money, so they also need Staff view (expenses.js seesSalaries).
// Someone tied to a location sees and marks only the staff who work there.
import { Router } from 'express';
import { z } from 'zod';
import { query, tx } from '../db.js';
import { requirePerm } from '../auth.js';
import { h, ok, fail, validate, isUuid, isIsoDate, isoDate } from '../http.js';
import { localDay } from '../balance.js';
import { ownLocation } from '../locationScope.js';
import { EXPENSE_METHODS, EXPENSE_SELECT, addDays, daysLabel, expenseOut, expenseSettings, salaryWeek, seesSalaries } from '../expenses.js';
import { staffPaySettings, shiftMinutes, payFor, hoursText, isClock } from '../staffPay.js';

const r = Router();
const round2 = (n) => Math.round(Number(n) * 100) / 100;
const MARKING_OFF = 'Daily marking is off (Settings → Staff pay)';
const NEEDS_STAFF_VIEW = "Your role can't pay staff out (it needs Staff view)";

const withSettings = h(async (req, res, next) => {
  req.staffPay = await staffPaySettings();
  next();
});
const markingOn = [withSettings, (req, res, next) => (req.staffPay.dailyMarking ? next() : fail(res, 422, MARKING_OFF))];

// An hourly staff member the user may mark or pay: theirs when tied to a location. Null when there is none.
async function hourlyStaff(req, id, db = { query }, lock = '') {
  if (!isUuid(id)) return null;
  const own = ownLocation(req);
  const s = (await db.query(`SELECT * FROM staff WHERE id = $1${own ? ' AND location_id = $2' : ''}${lock}`, own ? [id, own] : [id])).rows[0];
  return s || null;
}
// Why `s` can't be marked or paid by the hour, or null.
const notHourly = (s) => (s.pay_type === 'hourly' ? null : `${s.name} is not paid by the hour`);
const noRate = (s) => notHourly(s) || (Number(s.hourly_rate) > 0 ? null : `Set ${s.name}'s hourly rate first (Staff)`);

const dayOut = (d, settings, ownBreak) => ({
  present: d.present,
  from: d.time_from,
  to: d.time_to,
  minutes: d.present ? shiftMinutes(d.time_from, d.time_to, settings, ownBreak) : 0,
  paid: Boolean(d.expense_id),
});

// ---- the day ------------------------------------------------------------------------------------------
// The hourly staff working on a day, each with what was marked. The rate only with Staff view.
r.get('/', requirePerm('staff_attendance', 'view'), withSettings, h(async (req, res) => {
  const today = localDay();
  const day = req.query.day === undefined ? today : req.query.day;
  if (!isIsoDate(day)) return fail(res, 422, 'Use a real date (YYYY-MM-DD)');
  const settings = req.staffPay;
  if (!settings.dailyMarking) return ok(res, { day, today, dailyMarking: false, staff: [] });
  const own = ownLocation(req);
  const { rows } = await query(
    `SELECT s.id, s.name, s.job_title, s.hourly_rate, s.pay_method, s.shift_from, s.shift_to, s.break_minutes, l.name AS location_name,
            d.present, d.time_from, d.time_to, d.expense_id, e.expense_number
       FROM staff s
       LEFT JOIN locations l ON l.id = s.location_id
       LEFT JOIN staff_days d ON d.staff_id = s.id AND d.work_day = $1::date
       LEFT JOIN expenses e ON e.id = d.expense_id
      WHERE s.pay_type = 'hourly' AND s.status AND s.start_date <= $1::date AND (s.end_date IS NULL OR s.end_date >= $1::date)
        ${own ? 'AND s.location_id = $2' : ''}
      ORDER BY lower(s.name)`,
    own ? [day, own] : [day],
  );
  const money = seesSalaries(req);
  ok(res, {
    day,
    today,
    dailyMarking: true,
    staff: rows.map((s) => ({
      id: s.id,
      name: s.name,
      jobTitle: s.job_title,
      locationName: s.location_name || '',
      shiftFrom: s.shift_from,
      shiftTo: s.shift_to,
      ...(money ? { hourlyRate: Number(s.hourly_rate), payMethod: s.pay_method } : {}),
      marked: s.present === null ? null : { ...dayOut(s, settings, s.break_minutes), ...(money && s.expense_number ? { expenseNumber: s.expense_number } : {}) },
    })),
  });
}));

const clock = z.string().trim().refine((v) => v === '' || isClock(v), 'Use a time like 09:00').default('');
const markSchema = z.object({ present: z.boolean({ message: 'Choose Present or Absent' }), from: clock, to: clock });

// Mark one day: Present with From and To (left out: the staff member's preset hours), or Absent.
r.put('/:staffId/:day', requirePerm('staff_attendance', 'edit'), markingOn, h(async (req, res) => {
  const { day } = req.params;
  if (!isIsoDate(day)) return fail(res, 422, 'Use a real date (YYYY-MM-DD)');
  const b = validate(markSchema, req.body, res);
  if (!b) return;
  const s = await hourlyStaff(req, req.params.staffId);
  if (!s) return fail(res, 404, 'Staff member not found');
  if (notHourly(s)) return fail(res, 422, notHourly(s));
  if (day > localDay()) return fail(res, 422, "A day that hasn't come yet can't be marked");
  if (day < s.start_date || (s.end_date && day > s.end_date)) return fail(res, 422, `${s.name} didn't work here on that day`);
  const from = b.present ? b.from || s.shift_from : '';
  const to = b.present ? b.to || s.shift_to : '';
  if (b.present) {
    const errors = {};
    if (!from) errors.from = 'Enter the From time';
    if (!to) errors.to = 'Enter the To time';
    // the same time both ends would read as a 24-hour shift
    if (from && from === to) errors.to = "From and To can't be the same time";
    if (Object.keys(errors).length) return fail(res, 422, 'Please fix the highlighted fields', errors);
  }
  const { rows } = await query(
    `INSERT INTO staff_days (staff_id, work_day, present, time_from, time_to, marked_by) VALUES ($1, $2, $3, $4, $5, $6)
     ON CONFLICT (staff_id, work_day) DO UPDATE
        SET present = EXCLUDED.present, time_from = EXCLUDED.time_from, time_to = EXCLUDED.time_to, marked_by = EXCLUDED.marked_by, updated_at = now()
      WHERE staff_days.expense_id IS NULL
     RETURNING *`,
    [s.id, day, b.present, from, to, req.user.id],
  );
  if (!rows.length) return fail(res, 409, "This day is already paid out, so it can't be changed");
  ok(res, dayOut(rows[0], req.staffPay, s.break_minutes), `${s.name} marked ${b.present ? 'present' : 'absent'}`);
}));

// ---- pay out ------------------------------------------------------------------------------------------
const mayPayOut = [requirePerm('staff_attendance', 'edit'), (req, res, next) => (seesSalaries(req) ? next() : fail(res, 403, NEEDS_STAFF_VIEW)), markingOn];
const MAX_RANGE_DAYS = 366;
const range = (b) => {
  if (b.to < b.from) return { to: "The To date can't be before the From date" };
  if (b.to > addDays(b.from, MAX_RANGE_DAYS)) return { to: 'Pay out at most a year at a time' };
  return null;
};

// The unpaid marked days of `s` between two dates and what they come to, with the weeks around them for
// the overtime count. `lock`: inside the pay-out's transaction.
async function workOut(db, s, { from, to }, settings, lock = false) {
  const week = await expenseSettings(db);
  const first = salaryWeek(from, week).start;
  const last = salaryWeek(to, week).end;
  const { rows } = await db.query(
    `SELECT work_day, time_from, time_to, expense_id FROM staff_days
      WHERE staff_id = $1 AND present AND work_day BETWEEN $2::date AND $3::date ORDER BY work_day${lock ? ' FOR UPDATE' : ''}`,
    [s.id, first, last],
  );
  const days = rows.map((d) => ({ day: d.work_day, from: d.time_from, to: d.time_to, paid: Boolean(d.expense_id) }));
  return payFor(days, { from, to, rate: Number(s.hourly_rate), ownBreak: s.break_minutes }, settings, week);
}
const payOut = (s, b, pay, settings) => ({
  staffId: s.id,
  staffName: s.name,
  from: b.from,
  to: b.to,
  hourlyRate: Number(s.hourly_rate),
  overtimeMultiplier: settings.overtimeMultiplier,
  ...pay,
});

r.get('/payout', mayPayOut, h(async (req, res) => {
  const b = validate(z.object({ staffId: z.string().uuid('Choose a staff member'), from: isoDate, to: isoDate }), req.query, res);
  if (!b) return;
  const bad = range(b);
  if (bad) return fail(res, 422, 'Please fix the highlighted fields', bad);
  const s = await hourlyStaff(req, b.staffId);
  if (!s) return fail(res, 404, 'Staff member not found');
  if (noRate(s)) return fail(res, 422, noRate(s));
  ok(res, payOut(s, b, await workOut({ query }, s, b, req.staffPay), req.staffPay));
}));

const payOutSchema = z.object({
  staffId: z.string().uuid('Choose a staff member'),
  from: isoDate,
  to: isoDate,
  // the total the screen showed: the pay-out is refused when the hours no longer come to it
  computedTotal: z.coerce.number({ message: 'Work out the total first' }).refine(Number.isFinite, 'Work out the total first').transform(round2),
  amount: z.coerce.number({ message: 'Enter the amount' }).refine(Number.isFinite, 'Enter the amount')
    .transform(round2).pipe(z.number().min(0.01, 'The amount must be more than 0').max(1e9, 'Amount is too large')),
  payMethod: z.enum(EXPENSE_METHODS, { message: 'Choose how it was paid' }),
  paidDate: isoDate.optional().or(z.literal('')).transform((v) => v || null),
  reference: z.string().trim().max(100).default(''),
  notes: z.string().trim().max(1500).default(''),
});

r.post('/payout', mayPayOut, h(async (req, res) => {
  const b = validate(payOutSchema, req.body, res);
  if (!b) return;
  const bad = range(b);
  if (bad) return fail(res, 422, 'Please fix the highlighted fields', bad);
  const settings = req.staffPay;
  const result = await tx(async (client) => {
    // the staff row is the lock: two pay-outs of one person never pay the same day
    const s = await hourlyStaff(req, b.staffId, client, ' FOR UPDATE');
    if (!s) return { status: 404, message: 'Staff member not found' };
    if (noRate(s)) return { status: 422, message: noRate(s) };
    const pay = await workOut(client, s, b, settings, true);
    if (!pay.days.length) return { status: 422, message: `${s.name} has no unpaid hours between these dates` };
    if (pay.total !== b.computedTotal) return { status: 409, message: 'The hours changed since the total was worked out. Check the new total.' };
    const salaries = (await client.query(`SELECT id FROM expense_categories WHERE is_salary ORDER BY created_at LIMIT 1`)).rows[0];
    if (!salaries) return { status: 422, message: 'There is no Salaries category to save the pay-out in' };
    const paidDate = b.paidDate || localDay();
    const worked = `${hoursText(pay.regularMinutes)} h at ${Number(s.hourly_rate).toFixed(2)}`
      + `${pay.overtimeMinutes ? ` + ${hoursText(pay.overtimeMinutes)} h overtime ×${settings.overtimeMultiplier}` : ''} = ${pay.total.toFixed(2)}`;
    const { rows } = await client.query(
      `INSERT INTO expenses (expense_number, category_id, kind, title, payee, amount, expense_date, status, paid_date, pay_method, reference, staff_id, location_id, notes, created_by)
       VALUES ('EXP_' || lpad(nextval('expense_number_seq')::text, 6, '0'), $1, 'fixed', $2, $3, $4, $5, 'paid', $5, $6, $7, $8, $9, $10, $11) RETURNING id`,
      [salaries.id, `Salary – ${s.name} – ${daysLabel(b.from, b.to)}`, s.name, b.amount, paidDate, b.payMethod, b.reference, s.id, s.location_id,
        [worked, b.notes].filter(Boolean).join('\n'), req.user.id],
    );
    await client.query(`UPDATE staff_days SET expense_id = $1 WHERE staff_id = $2 AND work_day = ANY($3::date[])`, [rows[0].id, s.id, pay.days.map((d) => d.day)]);
    return { id: rows[0].id, name: s.name, days: pay.days.length };
  });
  if (!result.id) return fail(res, result.status, result.message);
  const e = (await query(`${EXPENSE_SELECT} WHERE e.id = $1`, [result.id])).rows[0];
  ok(res, expenseOut(e), `${result.name} paid out for ${result.days} day${result.days === 1 ? '' : 's'} (${e.expense_number})`, 201);
}));

export default r;
