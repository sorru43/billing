// Staff hours and pay out (REQ-12.05 to 12.07): with daily marking on (Settings → Staff pay), each hourly
// staff member's day is marked Present with From and To, or Absent; a pay-out adds up the unpaid marked
// hours between two dates and saves them as one paid salary expense. Marking needs "Staff hours & pay
// out"; the rate and the pay-out are money, so they also need Staff view (expenses.js seesSalaries).
// Someone tied to a location sees and marks only the staff who work there.
// A day inside a booked weekly or monthly salary (someone switched to hourly since) is already paid by
// that salary: it is not marked and not paid out, so no day is paid twice.
import { Router } from 'express';
import { z } from 'zod';
import { query, tx } from '../db.js';
import { requirePerm } from '../auth.js';
import { h, ok, fail, validate, isUuid, isIsoDate, isoDate, BAD_DATE } from '../http.js';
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

// A staff member the user may mark or pay (one at their own location, when tied to one), or null.
async function staffMember(req, id, db = { query }, lock = '') {
  if (!isUuid(id)) return null;
  const own = ownLocation(req);
  const s = (await db.query(`SELECT * FROM staff WHERE id = $1${own ? ' AND location_id = $2' : ''}${lock}`, own ? [id, own] : [id])).rows[0];
  return s || null;
}
// Why `s` can't be marked or paid by the hour, or null.
const notHourly = (s) => (s.pay_type === 'hourly' ? null : `${s.name} is not paid by the hour`);
const noRate = (s) => notHourly(s) || (Number(s.hourly_rate) > 0 ? null : `Set ${s.name}'s hourly rate first (Staff)`);

// The staff member's booked salary periods (not cancelled) that reach into `from`..`to`.
const BOOKED_SQL = `SELECT e.expense_number, e.period_start, e.period_end FROM expenses e
  WHERE e.staff_id = $1 AND e.status <> 'cancelled' AND e.period_start <= $3::date AND e.period_end >= $2::date ORDER BY e.period_start`;
const bookedOver = async (db, staffId, from, to) => (await db.query(BOOKED_SQL, [staffId, from, to])).rows;
const coveredBy = (booked, day) => booked.find((x) => x.period_start <= day && x.period_end >= day);
const BOOKED = (s, x) => `${s.name}'s salary for ${daysLabel(x.period_start, x.period_end)} is already booked, so that day can't be paid by the hour`;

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
  if (!isIsoDate(day)) return fail(res, 422, BAD_DATE);
  const settings = req.staffPay;
  if (!settings.dailyMarking) return ok(res, { day, today, dailyMarking: false, staff: [] });
  const own = ownLocation(req);
  const { rows } = await query(
    `SELECT s.id, s.name, s.job_title, s.hourly_rate, s.pay_method, s.shift_from, s.shift_to, s.break_minutes, l.name AS location_name,
            d.present, d.time_from, d.time_to, d.expense_id, e.expense_number,
            EXISTS (SELECT 1 FROM expenses b WHERE b.staff_id = s.id AND b.status <> 'cancelled'
                     AND b.period_start <= $1::date AND b.period_end >= $1::date) AS salary_booked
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
      // the day is inside a salary already booked for them: nothing to mark
      salaryBooked: s.salary_booked,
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
  if (!isIsoDate(day)) return fail(res, 422, BAD_DATE);
  const b = validate(markSchema, req.body, res);
  if (!b) return;
  const s = await staffMember(req, req.params.staffId);
  if (!s) return fail(res, 404, 'Staff member not found');
  if (notHourly(s)) return fail(res, 422, notHourly(s));
  if (day > localDay()) return fail(res, 422, "A day that hasn't come yet can't be marked");
  if (day < s.start_date || (s.end_date && day > s.end_date)) return fail(res, 422, `${s.name} didn't work here on that day`);
  const booked = coveredBy(await bookedOver({ query }, s.id, day, day), day);
  if (booked) return fail(res, 422, BOOKED(s, booked));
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
// the overtime count. Days inside a booked salary are left out (`salaried`): that salary paid them.
// `lock`: inside the pay-out's transaction.
async function workOut(db, s, { from, to }, settings, lock = false) {
  const week = await expenseSettings(db);
  const first = salaryWeek(from, week).start;
  const last = salaryWeek(to, week).end;
  const { rows } = await db.query(
    `SELECT work_day, time_from, time_to, expense_id, regular_minutes, overtime_minutes, overtime_after_minutes FROM staff_days
      WHERE staff_id = $1 AND present AND work_day BETWEEN $2::date AND $3::date ORDER BY work_day${lock ? ' FOR UPDATE' : ''}`,
    [s.id, first, last],
  );
  const booked = await bookedOver(db, s.id, first, last);
  const hourly = rows.filter((d) => !coveredBy(booked, d.work_day));
  const days = hourly.map((d) => ({
    day: d.work_day,
    from: d.time_from,
    to: d.time_to,
    paid: Boolean(d.expense_id),
    paidMinutes: d.regular_minutes === null ? null : d.regular_minutes + d.overtime_minutes,
    paidOvertime: d.overtime_minutes,
    paidAfter: d.overtime_after_minutes,
  }));
  const salaried = rows.filter((d) => !d.expense_id && d.work_day >= from && d.work_day <= to && coveredBy(booked, d.work_day)).map((d) => d.work_day);
  return { ...payFor(days, { from, to, rate: Number(s.hourly_rate), ownBreak: s.break_minutes }, settings, week), salaried };
}
// the days kept on the server only: the paid days whose overtime the pay-out puts right
const shown = ({ correctedDays, ...pay }) => pay;
const payOut = (s, b, pay, settings) => ({
  staffId: s.id,
  staffName: s.name,
  from: b.from,
  to: b.to,
  hourlyRate: Number(s.hourly_rate),
  overtimeMultiplier: settings.overtimeMultiplier,
  ...shown(pay),
});

r.get('/payout', mayPayOut, h(async (req, res) => {
  const b = validate(z.object({ staffId: z.string().uuid('Choose a staff member'), from: isoDate, to: isoDate }), req.query, res);
  if (!b) return;
  const bad = range(b);
  if (bad) return fail(res, 422, 'Please fix the highlighted fields', bad);
  const s = await staffMember(req, b.staffId);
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
    const s = await staffMember(req, b.staffId, client, ' FOR UPDATE');
    if (!s) return { status: 404, message: 'Staff member not found' };
    if (noRate(s)) return { status: 422, message: noRate(s) };
    const pay = await workOut(client, s, b, settings, true);
    if (!pay.days.length && !pay.owedOvertimeMinutes) {
      return {
        status: 422,
        message: pay.salaried.length
          ? `${s.name}'s marked days between these dates are inside a salary that is already booked, so there is nothing to pay by the hour`
          : `${s.name} has no unpaid hours between these dates`,
      };
    }
    // overtime paid too much comes off a pay-out; with nothing left to pay there is none to take it off
    if (pay.overpaidOvertimeMinutes && pay.total <= 0) {
      return {
        status: 422,
        message: `${s.name} was paid ${pay.overpaidOvertimePay.toFixed(2)} too much overtime on days already paid, and these dates come to no more than that. Pay out more days: it comes off them.`,
      };
    }
    // a day whose first pay-out was deleted can still carry the overtime another pay-out put right on it;
    // paying it afresh would lose that, so the correcting pay-out goes first
    const held = (await client.query(
      `SELECT e.expense_number, to_char(c.work_day, 'YYYY-MM-DD') AS day FROM staff_day_corrections c JOIN expenses e ON e.id = c.expense_id
        WHERE c.staff_id = $1 AND c.work_day = ANY($2::date[]) ORDER BY c.work_day, e.expense_number LIMIT 1`,
      [s.id, pay.days.map((d) => d.day)],
    )).rows[0];
    if (held) {
      return {
        status: 409,
        message: `Pay-out ${held.expense_number} put right the overtime of ${held.day} when it was paid before. Delete that pay-out first, then pay these days again.`,
      };
    }
    if (pay.total !== b.computedTotal) return { status: 409, message: 'The hours changed since the total was worked out. Check the new total.' };
    const salaries = (await client.query(`SELECT id FROM expense_categories WHERE is_salary ORDER BY created_at LIMIT 1`)).rows[0];
    if (!salaries) return { status: 422, message: 'There is no Salaries category to save the pay-out in' };
    const paidDate = b.paidDate || localDay();
    const worked = `${hoursText(pay.regularMinutes)} h at ${Number(s.hourly_rate).toFixed(2)}`
      + `${pay.overtimeMinutes ? ` + ${hoursText(pay.overtimeMinutes)} h overtime ×${settings.overtimeMultiplier}` : ''}`
      + `${pay.owedOvertimeMinutes ? ` + overtime premium on ${hoursText(pay.owedOvertimeMinutes)} h of days already paid` : ''}`
      + `${pay.overpaidOvertimeMinutes ? ` − overtime premium paid too much on ${hoursText(pay.overpaidOvertimeMinutes)} h of days already paid` : ''} = ${pay.total.toFixed(2)}`;
    const { rows } = await client.query(
      `INSERT INTO expenses (expense_number, category_id, kind, title, payee, amount, expense_date, status, paid_date, pay_method, reference, staff_id, location_id, notes, created_by)
       VALUES ('EXP_' || lpad(nextval('expense_number_seq')::text, 6, '0'), $1, 'fixed', $2, $3, $4, $5, 'paid', $5, $6, $7, $8, $9, $10, $11) RETURNING id`,
      [salaries.id, `Salary – ${s.name} – ${daysLabel(b.from, b.to)}`, s.name, b.amount, paidDate, b.payMethod, b.reference, s.id, s.location_id,
        [worked, b.notes].filter(Boolean).join('\n'), req.user.id],
    );
    // each day keeps what it was paid as: its plain and overtime minutes and the overtime line of the day,
    // so the Settings of a later day never count it again
    await client.query(
      `UPDATE staff_days d SET expense_id = $1, regular_minutes = v.minutes - v.over, overtime_minutes = v.over, overtime_after_minutes = $6
         FROM unnest($3::date[], $4::int[], $5::int[]) AS v(day, minutes, over) WHERE d.staff_id = $2 AND d.work_day = v.day`,
      [rows[0].id, s.id, pay.days.map((d) => d.day), pay.days.map((d) => d.minutes), pay.days.map((d) => d.overtimeMinutes),
        Math.round(settings.overtimeAfterHours * 60)],
    );
    if (pay.correctedDays.length) {
      // kept with the pay-out: deleting it would leave these days with overtime nobody paid for (expenses.js)
      await client.query(
        `INSERT INTO staff_day_corrections (expense_id, staff_id, work_day) SELECT $1, $2, unnest($3::date[])`,
        [rows[0].id, s.id, pay.correctedDays.map((d) => d.day)],
      );
      await client.query(
        `UPDATE staff_days d SET regular_minutes = v.minutes - v.over, overtime_minutes = v.over
           FROM unnest($2::date[], $3::int[], $4::int[]) AS v(day, minutes, over) WHERE d.staff_id = $1 AND d.work_day = v.day`,
        [s.id, pay.correctedDays.map((d) => d.day), pay.correctedDays.map((d) => d.minutes), pay.correctedDays.map((d) => d.overtimeMinutes)],
      );
    }
    return { id: rows[0].id, name: s.name, days: pay.days.length };
  });
  if (!result.id) return fail(res, result.status, result.message);
  const e = (await query(`${EXPENSE_SELECT} WHERE e.id = $1`, [result.id])).rows[0];
  ok(res, expenseOut(e), `${result.name} paid out for ${result.days} day${result.days === 1 ? '' : 's'} (${e.expense_number})`, 201);
}));

export default r;
