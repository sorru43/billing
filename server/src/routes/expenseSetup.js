// The setup behind expenses (Module 2): expense categories, staff (payroll people paid by the hour, the
// week or the month, not logins) and recurring expenses (rent, insurance...). Saving staff or a recurring
// expense makes the current period's due entry straight away (generateDueExpenses), instead of waiting
// for the hourly job.
import { Router } from 'express';
import { z } from 'zod';
import { query, tx } from '../db.js';
import { requirePerm, can } from '../auth.js';
import { h, ok, fail, validate, paging, pagination, isUuid, likeEscape, isoDate } from '../http.js';
import {
  EXPENSE_METHODS, EXPENSE_KINDS, FREQUENCIES, generateDueExpenses, expenseOut, EXPENSE_SELECT, seesSalaries, locationField, locationProblem,
} from '../expenses.js';
import { localDay } from '../balance.js';
import { PAY_TYPES, isClock } from '../staffPay.js';

const round2 = (n) => Math.round(Number(n) * 100) / 100;
const day = (d) => (d ? String(d).slice(0, 10) : null);
const optDate = isoDate.optional().or(z.literal('')).or(z.null()).transform((v) => v || null);
const uniqueName = (e, what) => (e.code === '23505' ? { status: 422, message: `${what} with this name already exists`, errors: { name: `${what} with this name already exists` } } : null);

// ---- categories -------------------------------------------------------------------------------------------
export const categoryRoutes = Router();
const mayReadSetup = (req) => can(req, 'expenses', 'view') || can(req, 'expenses', 'create') || can(req, 'expenses', 'edit') || can(req, 'staff', 'view');
const catOut = (c) => ({ id: c.id, name: c.name, kind: c.kind, isSalary: c.is_salary, status: c.status, expenseCount: Number(c.expense_count) || 0 });

categoryRoutes.get('/', h(async (req, res) => {
  if (!mayReadSetup(req)) return fail(res, 403, 'You do not have permission to do this');
  const { rows } = await query(
    `SELECT c.*, (SELECT count(*) FROM expenses e WHERE e.category_id = c.id) AS expense_count FROM expense_categories c ORDER BY c.kind, lower(c.name)`,
  );
  // how many salaries were paid is salary information too
  const hide = !seesSalaries(req);
  ok(res, rows.map((c) => catOut(hide && c.is_salary ? { ...c, expense_count: 0 } : c)));
}));

const catSchema = z.object({
  name: z.string().trim().min(1, 'Enter a name').max(100),
  kind: z.enum(EXPENSE_KINDS, { message: 'Choose Fixed or Variable' }),
  status: z.boolean().default(true),
});
async function saveCategory(req, res, id) {
  const b = validate(catSchema, req.body, res);
  if (!b) return;
  try {
    let row;
    if (id) {
      const old = (await query(`SELECT * FROM expense_categories WHERE id = $1`, [id])).rows[0];
      if (!old) return fail(res, 404, 'Category not found');
      // the built-in Salaries category is always fixed and on (salary entries go to it)
      if (old.is_salary && (b.kind !== 'fixed' || !b.status)) return fail(res, 422, 'The Salaries category is always Fixed and on');
      row = (await query(`UPDATE expense_categories SET name = $1, kind = $2, status = $3 WHERE id = $4 RETURNING *`, [b.name, b.kind, b.status, id])).rows[0];
    } else {
      row = (await query(`INSERT INTO expense_categories (name, kind, status) VALUES ($1, $2, $3) RETURNING *`, [b.name, b.kind, b.status])).rows[0];
    }
    ok(res, catOut(row), id ? 'Category updated' : 'Category added', id ? 200 : 201);
  } catch (e) {
    const dup = uniqueName(e, 'A category');
    if (dup) return fail(res, dup.status, dup.message, dup.errors);
    throw e;
  }
}
categoryRoutes.post('/', requirePerm('expenses', 'edit'), h((req, res) => saveCategory(req, res, null)));
categoryRoutes.put('/:id', requirePerm('expenses', 'edit'), h((req, res) => (isUuid(req.params.id) ? saveCategory(req, res, req.params.id) : fail(res, 404, 'Category not found'))));
categoryRoutes.delete('/:id', requirePerm('expenses', 'delete'), h(async (req, res) => {
  if (!isUuid(req.params.id)) return fail(res, 404, 'Category not found');
  const c = (await query(`SELECT * FROM expense_categories WHERE id = $1`, [req.params.id])).rows[0];
  if (!c) return fail(res, 404, 'Category not found');
  if (c.is_salary) return fail(res, 409, "The Salaries category can't be deleted");
  const used = (await query(
    `SELECT (SELECT count(*) FROM expenses WHERE category_id = $1)::int + (SELECT count(*) FROM recurring_expenses WHERE category_id = $1)::int AS n`,
    [c.id],
  )).rows[0].n;
  if (used) return fail(res, 409, `"${c.name}" is used by ${used} expense${used === 1 ? '' : 's'} or recurring expense${used === 1 ? '' : 's'}. Turn it off instead.`);
  await query(`DELETE FROM expense_categories WHERE id = $1`, [c.id]);
  ok(res, null, 'Category deleted');
}));

// ---- staff ------------------------------------------------------------------------------------------------
export const staffRoutes = Router();
const staffOut = (s) => ({
  id: s.id,
  name: s.name,
  phone: s.phone,
  email: s.email,
  jobTitle: s.job_title,
  locationId: s.location_id,
  locationName: s.location_name || '',
  payType: s.pay_type,
  hourlyRate: Number(s.hourly_rate),
  weeklySalary: Number(s.weekly_salary),
  monthlySalary: Number(s.monthly_salary),
  autoSalary: s.auto_salary,
  shiftFrom: s.shift_from,
  shiftTo: s.shift_to,
  breakMinutes: s.break_minutes,
  payMethod: s.pay_method,
  startDate: day(s.start_date),
  endDate: day(s.end_date),
  notes: s.notes,
  status: s.status,
  paidTotal: s.paid_total != null ? Number(s.paid_total) : undefined,
  dueTotal: s.due_total != null ? Number(s.due_total) : undefined,
  createdAt: s.created_at,
});
const SUMS = `(SELECT coalesce(sum(amount), 0) FROM expenses e WHERE e.staff_id = s.id AND e.status = 'paid') AS paid_total,
  (SELECT coalesce(sum(amount), 0) FROM expenses e WHERE e.staff_id = s.id AND e.status = 'due') AS due_total, l.name AS location_name`;
const STAFF_FROM = 'staff s LEFT JOIN locations l ON l.id = s.location_id';
const staffWithLocation = async (id) => (await query(`SELECT s.*, l.name AS location_name FROM ${STAFF_FROM} WHERE s.id = $1`, [id])).rows[0];

staffRoutes.get('/', requirePerm('staff', 'view'), h(async (req, res) => {
  const { limit, page, offset, search } = paging(req);
  const conds = [];
  const params = [];
  if (search) { params.push(likeEscape(search)); conds.push(`(s.name ILIKE $1 OR s.job_title ILIKE $1 OR s.phone ILIKE $1 OR s.email ILIKE $1)`); }
  if (req.query.status === 'active') conds.push('s.status');
  if (req.query.status === 'inactive') conds.push('NOT s.status');
  if (isUuid(req.query.location)) { params.push(req.query.location); conds.push(`s.location_id = $${params.length}`); }
  const where = conds.length ? `WHERE ${conds.join(' AND ')}` : '';
  const total = (await query(`SELECT count(*)::int n FROM staff s ${where}`, params)).rows[0].n;
  const { rows } = await query(`SELECT s.*, ${SUMS} FROM ${STAFF_FROM} ${where} ORDER BY s.status DESC, lower(s.name) LIMIT ${limit} OFFSET ${offset}`, params);
  ok(res, { staff: rows.map(staffOut), pagination: pagination(total, page, limit) });
}));

// One person with their salary entries (newest first) and totals.
staffRoutes.get('/:id', requirePerm('staff', 'view'), h(async (req, res) => {
  if (!isUuid(req.params.id)) return fail(res, 404, 'Staff member not found');
  const s = (await query(`SELECT s.*, ${SUMS} FROM ${STAFF_FROM} WHERE s.id = $1`, [req.params.id])).rows[0];
  if (!s) return fail(res, 404, 'Staff member not found');
  const { rows } = await query(`${EXPENSE_SELECT} WHERE e.staff_id = $1 ORDER BY e.period_start DESC NULLS LAST, e.expense_date DESC LIMIT 520`, [s.id]);
  ok(res, { ...staffOut(s), entries: rows.map(expenseOut) });
}));

// The amount of a pay type: the one of the chosen type is required; one left out keeps what is stored.
const payAmount = (what) => z.preprocess((v) => (v === '' || v === null ? undefined : v),
  z.coerce.number({ message: `Enter ${what}` }).refine(Number.isFinite, `Enter ${what}`)
    .transform(round2).pipe(z.number().min(0, "The amount can't be below 0").max(1e7, 'The amount is too large')).optional());
const PAY_AMOUNT = { hourly: ['hourlyRate', 'the hourly rate'], weekly: ['weeklySalary', 'the weekly salary'], monthly: ['monthlySalary', 'the monthly salary'] };
const clock = z.string().trim().refine((v) => v === '' || isClock(v), 'Use a time like 09:00').default('');

const staffSchema = z.object({
  name: z.string().trim().min(1, 'Enter the name').max(200),
  phone: z.string().trim().max(30).default(''),
  email: z.string().trim().max(200).email('Invalid email').optional().or(z.literal('')).transform((v) => v || ''),
  jobTitle: z.string().trim().max(100).default(''),
  locationId: locationField,
  payType: z.enum(PAY_TYPES, { message: 'Choose Hourly, Weekly or Monthly' }).default('weekly'),
  hourlyRate: payAmount('the hourly rate'),
  weeklySalary: payAmount('the weekly salary'),
  monthlySalary: payAmount('the monthly salary'),
  autoSalary: z.boolean().default(true),
  shiftFrom: clock,
  shiftTo: clock,
  breakMinutes: z.preprocess((v) => (v === '' || v === undefined ? null : v),
    z.coerce.number({ message: 'Enter the minutes' }).int('Whole minutes only').min(0, 'At least 0').max(240, 'At most 240').nullable()),
  payMethod: z.enum(EXPENSE_METHODS, { message: 'Choose how they are paid' }).default('cash'),
  startDate: isoDate.optional().or(z.literal('')).transform((v) => v || null),
  endDate: optDate,
  notes: z.string().trim().max(2000).default(''),
  status: z.boolean().default(true),
}).superRefine((b, ctx) => {
  if (b.endDate && b.startDate && b.endDate < b.startDate) ctx.addIssue({ code: 'custom', path: ['endDate'], message: "The end date can't be before the start date" });
  const [field, what] = PAY_AMOUNT[b.payType];
  if (b[field] === undefined) ctx.addIssue({ code: 'custom', path: [field], message: `Enter ${what}` });
  if (Boolean(b.shiftFrom) !== Boolean(b.shiftTo)) ctx.addIssue({ code: 'custom', path: [b.shiftFrom ? 'shiftTo' : 'shiftFrom'], message: 'Enter both From and To, or neither' });
  else if (b.shiftFrom && b.shiftFrom === b.shiftTo) ctx.addIssue({ code: 'custom', path: ['shiftTo'], message: "From and To can't be the same time" });
});
// Said after adding someone the job has just made an entry for.
async function nowDue(id, payType) {
  const due = (await query(`SELECT 1 FROM expenses WHERE staff_id = $1 AND status = 'due' LIMIT 1`, [id])).rows.length;
  return due ? `. This ${payType === 'monthly' ? 'month' : 'week'}'s salary is now due` : '';
}

staffRoutes.post('/', requirePerm('staff', 'create'), h(async (req, res) => {
  const b = validate(staffSchema, req.body, res);
  if (!b) return;
  const badLocation = await locationProblem({ query }, b.locationId);
  if (badLocation) return fail(res, 422, 'Please fix the highlighted fields', { locationId: badLocation });
  const { rows } = await query(
    `INSERT INTO staff (name, phone, email, job_title, weekly_salary, pay_method, start_date, end_date, notes, status, location_id,
                        pay_type, hourly_rate, monthly_salary, auto_salary, shift_from, shift_to, break_minutes)
     VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13, $14, $15, $16, $17, $18) RETURNING id`,
    [b.name, b.phone, b.email, b.jobTitle, b.weeklySalary ?? 0, b.payMethod, b.startDate || localDay(), b.endDate, b.notes, b.status, b.locationId,
      b.payType, b.hourlyRate ?? 0, b.monthlySalary ?? 0, b.autoSalary, b.shiftFrom, b.shiftTo, b.breakMinutes],
  );
  await generateDueExpenses();
  ok(res, staffOut(await staffWithLocation(rows[0].id)), `${b.name} added${await nowDue(rows[0].id, b.payType)}`, 201);
}));

// A new salary counts from the next week or month made: entries already made keep their amount (edit
// them by hand). A new hourly rate counts for every hour not yet paid out.
staffRoutes.put('/:id', requirePerm('staff', 'edit'), h(async (req, res) => {
  if (!isUuid(req.params.id)) return fail(res, 404, 'Staff member not found');
  const b = validate(staffSchema, req.body, res);
  if (!b) return;
  const kept = (await query(`SELECT start_date, location_id FROM staff WHERE id = $1`, [req.params.id])).rows[0];
  if (!kept) return fail(res, 404, 'Staff member not found');
  const badLocation = await locationProblem({ query }, b.locationId, kept.location_id);
  if (badLocation) return fail(res, 422, 'Please fix the highlighted fields', { locationId: badLocation });
  if (b.endDate && !b.startDate) {
    if (b.endDate < day(kept.start_date)) {
      return fail(res, 422, 'Please fix the highlighted fields', { endDate: "The end date can't be before the start date" });
    }
  }
  const out = await tx(async (client) => {
    const s = (await client.query(`SELECT name, pay_type, status FROM staff WHERE id = $1 FOR UPDATE`, [req.params.id])).rows[0];
    if (!s) return { status: 404, message: 'Staff member not found' };
    // Days marked Present and not paid out are hours owed, and only someone paid by the hour who is turned
    // on can be paid them, be marked absent or be seen on Staff Hours: they are settled before the pay type
    // changes or the person is turned off.
    const changesType = s.pay_type === 'hourly' && b.payType !== 'hourly';
    const turnsOff = s.pay_type === 'hourly' && s.status && !b.status;
    if (changesType || turnsOff) {
      const owed = (await client.query(`SELECT count(*)::int AS n FROM staff_days WHERE staff_id = $1 AND present AND expense_id IS NULL`, [req.params.id])).rows[0].n;
      if (owed) {
        return {
          status: 409,
          message: `${s.name} has ${owed} marked day${owed === 1 ? '' : 's'} not paid out yet. Pay them out or mark them absent first, then ${changesType ? 'change the pay type' : 'turn them off'}.`,
        };
      }
    }
    await client.query(
      `UPDATE staff SET name=$1, phone=$2, email=$3, job_title=$4, weekly_salary=coalesce($5, weekly_salary), pay_method=$6,
              start_date=coalesce($7, start_date), end_date=$8, notes=$9, status=$10, location_id=$11, pay_type=$13,
              hourly_rate=coalesce($14, hourly_rate), monthly_salary=coalesce($15, monthly_salary), auto_salary=$16, shift_from=$17, shift_to=$18,
              break_minutes=$19, updated_at=now()
        WHERE id=$12`,
      [b.name, b.phone, b.email, b.jobTitle, b.weeklySalary ?? null, b.payMethod, b.startDate, b.endDate, b.notes, b.status, b.locationId, req.params.id,
        b.payType, b.hourlyRate ?? null, b.monthlySalary ?? null, b.autoSalary, b.shiftFrom, b.shiftTo, b.breakMinutes],
    );
    return {};
  });
  if (out.status) return fail(res, out.status, out.message);
  await generateDueExpenses();
  ok(res, staffOut(await staffWithLocation(req.params.id)), `${b.name} updated`);
}));

staffRoutes.delete('/:id', requirePerm('staff', 'delete'), h(async (req, res) => {
  if (!isUuid(req.params.id)) return fail(res, 404, 'Staff member not found');
  const s = (await query(`SELECT * FROM staff WHERE id = $1`, [req.params.id])).rows[0];
  if (!s) return fail(res, 404, 'Staff member not found');
  const n = (await query(`SELECT count(*)::int AS n FROM expenses WHERE staff_id = $1`, [s.id])).rows[0].n;
  if (n) return fail(res, 409, `${s.name} has ${n} salary entr${n === 1 ? 'y' : 'ies'}. Set an end date or turn them off instead.`);
  // marked hours not paid out are money owed, and they would go with the person
  const owed = (await query(`SELECT count(*)::int AS n FROM staff_days WHERE staff_id = $1 AND present AND expense_id IS NULL`, [s.id])).rows[0].n;
  if (owed) {
    return fail(res, 409, `${s.name} has ${owed} marked day${owed === 1 ? '' : 's'} not paid out yet. Pay them out or mark them absent first, or set an end date instead.`);
  }
  await query(`DELETE FROM staff WHERE id = $1`, [s.id]);
  ok(res, null, `${s.name} deleted`);
}));

// ---- recurring expenses -----------------------------------------------------------------------------------
export const recurringRoutes = Router();
const recOut = (t) => ({
  id: t.id,
  categoryId: t.category_id,
  categoryName: t.category_name || '',
  kind: t.kind,
  title: t.title,
  payee: t.payee,
  amount: Number(t.amount),
  frequency: t.frequency,
  dayOfPeriod: t.day_of_period,
  payMethod: t.pay_method,
  locationId: t.location_id,
  locationName: t.location_name || '',
  startDate: day(t.start_date),
  endDate: day(t.end_date),
  notes: t.notes,
  status: t.status,
  lastDate: day(t.last_date),
});
const REC_SELECT = `SELECT t.*, c.name AS category_name, c.kind, l.name AS location_name,
    (SELECT max(e.expense_date) FROM expenses e WHERE e.recurring_id = t.id) AS last_date
  FROM recurring_expenses t JOIN expense_categories c ON c.id = t.category_id LEFT JOIN locations l ON l.id = t.location_id`;

recurringRoutes.get('/', requirePerm('expenses', 'view'), h(async (req, res) => {
  const { rows } = await query(`${REC_SELECT} ORDER BY t.status DESC, lower(t.title)`);
  ok(res, rows.map(recOut));
}));

const recSchema = z.object({
  categoryId: z.string({ message: 'Choose a category' }).uuid('Choose a category'),
  title: z.string().trim().min(1, 'Enter a title').max(200),
  payee: z.string().trim().max(200).default(''),
  amount: z.coerce.number({ message: 'Enter the amount' }).refine(Number.isFinite, 'Enter the amount')
    .transform(round2).pipe(z.number().min(0.01, 'The amount must be more than 0').max(1e9, 'Amount is too large')),
  frequency: z.enum(FREQUENCIES, { message: 'Choose weekly, monthly or yearly' }),
  dayOfPeriod: z.coerce.number().int('Whole days only').min(1, 'At least 1').max(28, 'At most 28'),
  payMethod: z.enum(EXPENSE_METHODS, { message: 'Choose how it is paid' }).default('wire'),
  locationId: locationField,
  startDate: isoDate,
  endDate: optDate,
  notes: z.string().trim().max(2000).default(''),
  status: z.boolean().default(true),
}).superRefine((b, ctx) => {
  if (b.frequency === 'weekly' && b.dayOfPeriod > 7) ctx.addIssue({ code: 'custom', path: ['dayOfPeriod'], message: 'Pick a weekday (1 = Monday … 7 = Sunday)' });
  if (b.endDate && b.endDate < b.startDate) ctx.addIssue({ code: 'custom', path: ['endDate'], message: "The end date can't be before the start date" });
});

async function saveRecurring(req, res, id) {
  const b = validate(recSchema, req.body, res);
  if (!b) return;
  const result = await tx(async (client) => {
    const cat = (await client.query(`SELECT * FROM expense_categories WHERE id = $1`, [b.categoryId])).rows[0];
    if (!cat) return { errors: { categoryId: 'Category not found' } };
    if (cat.is_salary) return { errors: { categoryId: 'Salaries come from Staff (their weekly or monthly salary), not from a recurring expense' } };
    const current = id ? (await client.query(`SELECT location_id FROM recurring_expenses WHERE id = $1`, [id])).rows[0] : null;
    if (id && !current) return { status: 404, message: 'Recurring expense not found' };
    const badLocation = await locationProblem(client, b.locationId, current?.location_id);
    if (badLocation) return { errors: { locationId: badLocation } };
    const vals = [b.categoryId, b.title, b.payee, b.amount, b.frequency, b.dayOfPeriod, b.payMethod, b.startDate, b.endDate, b.notes, b.status, b.locationId];
    if (id) {
      const { rows } = await client.query(
        `UPDATE recurring_expenses SET category_id=$1, title=$2, payee=$3, amount=$4, frequency=$5, day_of_period=$6, pay_method=$7, start_date=$8,
                end_date=$9, notes=$10, status=$11, location_id=$12, updated_at=now() WHERE id=$13 RETURNING id`,
        [...vals, id],
      );
      if (!rows.length) return { status: 404, message: 'Recurring expense not found' };
      return { id };
    }
    const { rows } = await client.query(
      `INSERT INTO recurring_expenses (category_id, title, payee, amount, frequency, day_of_period, pay_method, start_date, end_date, notes, status, location_id)
       VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12) RETURNING id`,
      vals,
    );
    return { id: rows[0].id };
  });
  if (result.errors) return fail(res, 422, 'Please fix the highlighted fields', result.errors);
  if (!result.id) return fail(res, result.status, result.message);
  const made = await generateDueExpenses();
  const t = (await query(`${REC_SELECT} WHERE t.id = $1`, [result.id])).rows[0];
  ok(res, recOut(t), `${id ? 'Recurring expense updated' : 'Recurring expense added'}${made ? '. This period\'s entry is now due' : ''}`, id ? 200 : 201);
}
recurringRoutes.post('/', requirePerm('expenses', 'create'), h((req, res) => saveRecurring(req, res, null)));
recurringRoutes.put('/:id', requirePerm('expenses', 'edit'), h((req, res) => (isUuid(req.params.id) ? saveRecurring(req, res, req.params.id) : fail(res, 404, 'Recurring expense not found'))));
// The entries it already made stay (with their link cleared).
recurringRoutes.delete('/:id', requirePerm('expenses', 'delete'), h(async (req, res) => {
  if (!isUuid(req.params.id)) return fail(res, 404, 'Recurring expense not found');
  const { rows } = await query(`DELETE FROM recurring_expenses WHERE id = $1 RETURNING title`, [req.params.id]);
  if (!rows.length) return fail(res, 404, 'Recurring expense not found');
  ok(res, null, `"${rows[0].title}" deleted. The entries it already made stay.`);
}));
