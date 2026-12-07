// Staff pay (REQ-12): what an hourly staff member earned from the days marked for them. Weekly and monthly
// salaries are the job's (expenses.js). A day is marked with From and To on the store's clock; the hours
// of a shift are the time between them on that clock, so the night the clocks change counts the same as
// any other. Settings → Staff pay: daily marking on or off, overtime, the break taken off and rounding.
import { getSetting } from './settings.js';
import { salaryWeek } from './expenses.js';

export const PAY_TYPES = ['hourly', 'weekly', 'monthly'];
export const ROUND_TO = [0, 15, 30];
// 'HH:MM', 24-hour
export const isClock = (v) => typeof v === 'string' && /^([01]\d|2[0-3]):[0-5]\d$/.test(v);

export async function staffPaySettings(db = null) {
  const s = (await getSetting('staff_pay', db)) || {};
  const num = (v, d, min, max) => (typeof v === 'number' && v >= min && v <= max ? v : d);
  return {
    dailyMarking: s.dailyMarking === true,
    overtimeAfterHours: num(s.overtimeAfterHours, 40, 1, 168),
    overtimeMultiplier: num(s.overtimeMultiplier, 1.5, 1, 5),
    breakDeduction: s.breakDeduction === true,
    breakAfterHours: num(s.breakAfterHours, 6, 0, 24),
    breakMinutes: num(s.breakMinutes, 30, 0, 240),
    roundTo: ROUND_TO.includes(s.roundTo) ? s.roundTo : 0,
  };
}

const minuteOf = (clock) => Number(clock.slice(0, 2)) * 60 + Number(clock.slice(3, 5));

// The paid minutes of one shift: To earlier than From ends the next day; rounded to the nearest quarter
// or half hour (a half goes up) when rounding is on; then the break comes off a shift longer than the
// Settings' hours. `ownBreak`: the staff member's own break length, null for the Settings'.
export function shiftMinutes(from, to, settings, ownBreak = null) {
  let minutes = minuteOf(to) - minuteOf(from);
  if (minutes <= 0) minutes += 24 * 60;
  if (settings.roundTo) minutes = Math.floor(minutes / settings.roundTo + 0.5) * settings.roundTo;
  if (settings.breakDeduction && minutes > settings.breakAfterHours * 60) minutes = Math.max(0, minutes - (ownBreak ?? settings.breakMinutes));
  return minutes;
}

// What the unpaid days between `from` and `to` come to. `days`: every present day ({ day, from, to, paid,
// paidMinutes, paidOvertime, paidAfter }) of the salary weeks the range touches. Overtime is counted through
// each whole week in day order, days already paid and days outside the range included, so a week paid in
// two parts has the same overtime minutes as the week paid in one.
// A paid day counts as it was paid: its minutes (`paidMinutes`) and the overtime line of that pay-out
// (`paidAfter`, in minutes), so Settings changed since move nothing on it. Only days of its week marked or
// changed since can: a day marked after later days were paid pushes those paid days over the line, and
// the difference from what each was paid as overtime (`paidOvertime`) is owed as the premium alone (`owed`).
// The other way round, an unpaid day changed to fewer hours or Absent leaves later paid days with less
// overtime than they were paid: that premium was paid too much (`overpaid`) and comes off this pay-out.
export function payFor(days, { from, to, rate, ownBreak = null }, settings, week) {
  const limit = Math.round(settings.overtimeAfterHours * 60);
  const worked = new Map(); // week start -> minutes so far
  const lines = [];
  const correctedDays = [];
  let regular = 0;
  let overtime = 0;
  let owed = 0;
  let overpaid = 0;
  for (const d of [...days].sort((a, b) => (a.day < b.day ? -1 : 1))) {
    // a day paid before its minutes were kept counts as the Settings count it now
    const minutes = d.paid && d.paidMinutes != null ? d.paidMinutes : shiftMinutes(d.from, d.to, settings, ownBreak);
    const line = d.paid && d.paidAfter != null ? d.paidAfter : limit;
    const start = salaryWeek(d.day, week).start;
    const before = worked.get(start) || 0;
    worked.set(start, before + minutes);
    const over = Math.max(0, before + minutes - line) - Math.max(0, before - line);
    if (d.paid) {
      // a day paid before overtime was kept per day was paid as it counts now
      const short = over - (d.paidOvertime ?? over);
      if (short > 0) owed += short;
      else overpaid -= short;
      if (short) correctedDays.push({ day: d.day, minutes, overtimeMinutes: over });
      continue;
    }
    if (d.day < from || d.day > to) continue;
    regular += minutes - over;
    overtime += over;
    lines.push({ day: d.day, from: d.from, to: d.to, minutes, overtimeMinutes: over });
  }
  // whole cents and hundredths of the multiplier, so the halves round up exactly
  const rateCents = Math.round(rate * 100);
  const multiplier = Math.round(settings.overtimeMultiplier * 100);
  const regularPay = Math.round((regular * rateCents) / 60) / 100;
  const overtimePay = Math.round((overtime * rateCents * multiplier) / 6000) / 100;
  const owedPay = Math.round((owed * rateCents * (multiplier - 100)) / 6000) / 100;
  const overpaidPay = Math.round((overpaid * rateCents * (multiplier - 100)) / 6000) / 100;
  return {
    days: lines,
    regularMinutes: regular,
    overtimeMinutes: overtime,
    regularPay,
    overtimePay,
    // overtime on days already paid at the plain rate: the premium that is still owed on them
    owedOvertimeMinutes: owed,
    owedOvertimePay: owedPay,
    // overtime paid on days that are no longer overtime: the premium that comes off
    overpaidOvertimeMinutes: overpaid,
    overpaidOvertimePay: overpaidPay,
    correctedDays,
    total: Math.round((regularPay + overtimePay + owedPay - overpaidPay) * 100) / 100,
  };
}

// 2310 -> "38.50"
export const hoursText = (minutes) => (minutes / 60).toFixed(2);
