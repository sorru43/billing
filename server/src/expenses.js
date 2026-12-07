// Expenses + staff salaries (Module 2). Money going out: fixed (rent, salaries) or variable, how it was
// paid, and the "due" entries a job makes each period: one salary per active weekly staff member per week
// (Settings → Expenses: the day the week starts and the pay day), one per monthly staff member per
// calendar month (due on its last day), and one per recurring expense (rent...) per week / month / year.
// Hourly staff get none: they are paid out from their marked hours (staffPay.js). The job is safe to run
// any number of times: nothing is made for a period that an existing entry already overlaps (also after
// the week start day, a pay type or a frequency changes, or when a salary for that period was recorded by
// hand), and a cancelled one is not made again.
import { z } from 'zod';
import { query } from './db.js';
import { getSetting } from './settings.js';
import { can } from './auth.js';
import { localDay } from './balance.js';

// how money goes out (the Pay Vendor list): cash, the bank account types, card, other
export const EXPENSE_METHODS = ['cash', 'check', 'zelle', 'wire', 'ach', 'card', 'other'];
export const METHOD_NAMES = { cash: 'Cash', check: 'Check', zelle: 'Zelle', wire: 'Wire', ach: 'ACH', card: 'Card', other: 'Other' };
export const EXPENSE_KINDS = ['fixed', 'variable'];
export const FREQUENCIES = ['weekly', 'monthly', 'yearly'];

// Settings → Expenses. Weekdays are 1 (Monday) to 7 (Sunday).
export async function expenseSettings(db = null) {
  const s = (await getSetting('expenses', db)) || {};
  const day = (v, d) => (Number.isInteger(Number(v)) && Number(v) >= 1 && Number(v) <= 7 ? Number(v) : d);
  return { salaryWeekStart: day(s.salaryWeekStart, 1), salaryPayDay: day(s.salaryPayDay, 5) };
}

// ---- dates (YYYY-MM-DD, the store's own day) ---------------------------------------------------------
const asDate = (d) => new Date(`${String(d).slice(0, 10)}T00:00:00Z`);
const iso = (d) => d.toISOString().slice(0, 10);
export const addDays = (day, n) => {
  const d = asDate(day);
  d.setUTCDate(d.getUTCDate() + n);
  return iso(d);
};
const weekdayOf = (day) => ((asDate(day).getUTCDay() + 6) % 7) + 1; // 1 = Monday
const MONTHS = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'];
const short = (day) => `${String(day).slice(8, 10)} ${MONTHS[Number(String(day).slice(5, 7)) - 1]}`;
const lastOfMonth = (y, m) => iso(new Date(Date.UTC(y, m, 0))); // m: 1..12

// The salary week holding `day`: { start, end, payDay }.
export function salaryWeek(day, { salaryWeekStart, salaryPayDay }) {
  const start = addDays(day, -((weekdayOf(day) - salaryWeekStart + 7) % 7));
  return { start, end: addDays(start, 6), payDay: addDays(start, (salaryPayDay - salaryWeekStart + 7) % 7) };
}
export const daysLabel = (from, to) => `${short(from)} – ${short(to)} ${to.slice(0, 4)}`;
export const weekLabel = (w) => `week ${daysLabel(w.start, w.end)}`;
// The calendar month holding `day`. A monthly salary is due on the month's last day.
export function salaryMonth(day) {
  const y = Number(day.slice(0, 4));
  const m = Number(day.slice(5, 7));
  const end = lastOfMonth(y, m);
  return { start: `${day.slice(0, 7)}-01`, end, payDay: end, label: `${MONTHS[m - 1]} ${y}` };
}

// The current period of a recurring expense: { start, end, date (the day it is due), label }.
export function recurringPeriod(t, today, settings) {
  const day = Math.min(Math.max(Number(t.day_of_period) || 1, 1), t.frequency === 'weekly' ? 7 : 28);
  const y = Number(today.slice(0, 4));
  const m = Number(today.slice(5, 7));
  if (t.frequency === 'weekly') {
    const w = salaryWeek(today, settings);
    return { start: w.start, end: w.end, date: addDays(w.start, (day - settings.salaryWeekStart + 7) % 7), label: weekLabel(w) };
  }
  if (t.frequency === 'yearly') {
    const month = String(t.start_date).slice(5, 7);
    return { start: `${y}-01-01`, end: `${y}-12-31`, date: `${y}-${month}-${String(day).padStart(2, '0')}`, label: String(y) };
  }
  const mm = String(m).padStart(2, '0');
  return { start: `${y}-${mm}-01`, end: lastOfMonth(y, m), date: `${y}-${mm}-${String(day).padStart(2, '0')}`, label: `${MONTHS[m - 1]} ${y}` };
}

// ---- the job -----------------------------------------------------------------------------------------
// One due salary for every active staff member of this pay type working in the period, unless "Automatic
// salary entries" is off for them or an entry of theirs already covers any of its days. So after a switch
// from Weekly to Monthly the first monthly entry is for the first month no weekly entry reaches into.
// A pay-out of marked hours covers the days it paid, whenever it was made: one made this week for last
// week's days holds nothing back. A salary recorded by hand has no days, so it counts by its date.
async function bookSalaries(categoryId, payType, amountColumn, period, label) {
  const { rowCount } = await query(
    `INSERT INTO expenses (expense_number, category_id, kind, title, payee, amount, expense_date, period_start, period_end, status, due_date, pay_method, staff_id, location_id)
     SELECT 'EXP_' || lpad(nextval('expense_number_seq')::text, 6, '0'), $1, 'fixed',
            'Salary – ' || s.name || ' – ' || $5::text, s.name, s.${amountColumn}, $4::date, $2::date, $3::date, 'due', $4::date, s.pay_method, s.id, s.location_id
       FROM staff s
      WHERE s.status AND s.pay_type = $6 AND s.auto_salary AND s.${amountColumn} > 0
        AND s.start_date <= $3::date AND (s.end_date IS NULL OR s.end_date >= $2::date)
        AND NOT EXISTS (SELECT 1 FROM expenses e WHERE e.staff_id = s.id
              AND (e.period_start <= $3::date AND e.period_end >= $2::date
                   OR e.period_start IS NULL AND CASE
                        WHEN EXISTS (SELECT 1 FROM staff_days d WHERE d.expense_id = e.id)
                          THEN EXISTS (SELECT 1 FROM staff_days d WHERE d.expense_id = e.id AND d.work_day BETWEEN $2::date AND $3::date)
                        ELSE e.expense_date BETWEEN $2::date AND $3::date END))
     ON CONFLICT DO NOTHING`,
    [categoryId, period.start, period.end, period.payDay, label, payType],
  );
  return rowCount;
}

// The due entries of the current period: a salary for every active weekly staff member working in this
// week and every monthly one working in this month, and one per active recurring expense whose dates
// cover this period. Each is due on its own day (the pay day, the recurring expense's day). Returns how
// many it made.
export async function generateDueExpenses() {
  const settings = await expenseSettings();
  const today = localDay();
  const w = salaryWeek(today, settings);
  let made = 0;
  const salaries = (await query(`SELECT id FROM expense_categories WHERE is_salary ORDER BY created_at LIMIT 1`)).rows[0];
  if (salaries) {
    made += await bookSalaries(salaries.id, 'weekly', 'weekly_salary', w, weekLabel(w));
    const month = salaryMonth(today);
    made += await bookSalaries(salaries.id, 'monthly', 'monthly_salary', month, month.label);
  }
  const { rows: templates } = await query(
    `SELECT t.*, c.kind FROM recurring_expenses t JOIN expense_categories c ON c.id = t.category_id WHERE t.status AND c.status AND t.amount > 0`,
  );
  for (const t of templates) {
    const p = recurringPeriod(t, today, settings);
    const startDate = String(t.start_date).slice(0, 10);
    const endDate = t.end_date ? String(t.end_date).slice(0, 10) : null;
    const date = p.date < startDate ? startDate : p.date;
    // not due when it starts after this period or has ended before its due day
    if (startDate > p.end || (endDate && endDate < date)) continue;
    const { rowCount } = await query(
      `INSERT INTO expenses (expense_number, category_id, kind, title, payee, amount, expense_date, period_start, period_end, status, due_date, pay_method, recurring_id, location_id, notes)
       SELECT 'EXP_' || lpad(nextval('expense_number_seq')::text, 6, '0'), $1, $2, $3, $4, $5, $6::date, $7::date, $8::date, 'due', $6::date, $9, $10, $11, $12
        WHERE NOT EXISTS (SELECT 1 FROM expenses e WHERE e.recurring_id = $10 AND e.period_start <= $8::date AND e.period_end >= $7::date)
       ON CONFLICT DO NOTHING`,
      [t.category_id, t.kind, `${t.title} – ${p.label}`, t.payee, t.amount, date, p.start, p.end, t.pay_method, t.id, t.location_id, t.notes],
    );
    made += rowCount;
  }
  return made;
}

// The location an expense, staff member or recurring expense is saved with: blank is the business as a
// whole. A turned-off location can stay on a record that already had it, but is not picked anew.
export const locationField = z.string().uuid('Choose a location').optional().or(z.literal('')).or(z.null()).transform((v) => v || null);
export async function locationProblem(db, id, current = null) {
  if (!id || id === current) return null;
  const l = (await db.query(`SELECT status FROM locations WHERE id = $1`, [id])).rows[0];
  if (!l) return 'Location not found';
  return l.status ? null : 'This location is turned off';
}

// ---- who sees salaries -------------------------------------------------------------------------------
// Salary amounts are only for roles with Staff view (and admins): for everyone else salary entries are
// left out everywhere (lists, totals, reports). For a query over expenses aliased `e`.
export const seesSalaries = (req) => can(req, 'staff', 'view');
export const NOT_SALARY_SQL = `(e.staff_id IS NULL AND NOT EXISTS (SELECT 1 FROM expense_categories sc WHERE sc.id = e.category_id AND sc.is_salary))`;

const day = (d) => (d ? String(d).slice(0, 10) : null);
// Not paid and past its due date, by the store's day.
export const isOverdue = (e, today = localDay()) => e.status === 'due' && Boolean(e.due_date) && day(e.due_date) < today;
export const expenseOut = (e) => ({
  id: e.id,
  expenseNumber: e.expense_number,
  categoryId: e.category_id,
  categoryName: e.category_name || '',
  kind: e.kind,
  isSalary: Boolean(e.staff_id) || e.is_salary === true,
  title: e.title,
  payee: e.payee,
  amount: Number(e.amount),
  expenseDate: day(e.expense_date),
  periodStart: day(e.period_start),
  periodEnd: day(e.period_end),
  status: e.status,
  dueDate: day(e.due_date),
  overdue: isOverdue(e),
  paidDate: day(e.paid_date),
  payMethod: e.pay_method,
  reference: e.reference,
  staffId: e.staff_id,
  staffName: e.staff_name || '',
  recurringId: e.recurring_id,
  locationId: e.location_id,
  locationName: e.location_name || '',
  notes: e.notes,
  attachment: e.file_mime ? { name: e.file_name, mime: e.file_mime, size: Number(e.file_size) } : null,
  createdByName: e.created_by_name || '',
  createdAt: e.created_at,
  updatedAt: e.updated_at,
});

export const EXPENSE_SELECT = `SELECT e.*, c.name AS category_name, c.is_salary, s.name AS staff_name, l.name AS location_name,
    f.name AS file_name, f.mime AS file_mime, f.size AS file_size, trim(concat(u.first_name, ' ', u.last_name)) AS created_by_name
  FROM expenses e
  JOIN expense_categories c ON c.id = e.category_id
  LEFT JOIN staff s ON s.id = e.staff_id
  LEFT JOIN locations l ON l.id = e.location_id
  LEFT JOIN expense_files f ON f.expense_id = e.id
  LEFT JOIN users u ON u.id = e.created_by`;
