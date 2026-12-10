// Expenses (Module 2): money going out, paid or not paid yet (due, with the day it should be paid by),
// with how it was paid and an optional bill / receipt.
// Due entries for salaries and recurring expenses are made by generateDueExpenses (expenses.js), which
// also runs when the list is opened. Salary entries are hidden from roles without Staff view.
import { Router } from 'express';
import express from 'express';
import { z } from 'zod';
import { query, tx } from '../db.js';
import { requirePerm, can } from '../auth.js';
import { h, ok, fail, validate, paging, pagination, isUuid, likeEscape, isoDate, isIsoDate } from '../http.js';
import { localDay } from '../balance.js';
import {
  EXPENSE_METHODS, EXPENSE_KINDS, expenseSettings, salaryWeek, generateDueExpenses, seesSalaries, NOT_SALARY_SQL, expenseOut, EXPENSE_SELECT,
  locationField, locationProblem,
} from '../expenses.js';

const r = Router();
const round2 = (n) => Math.round(Number(n) * 100) / 100;
const notFound = (res) => fail(res, 404, 'Expense not found');

const money = z.coerce.number({ message: 'Enter the amount' }).refine((n) => Number.isFinite(n), 'Enter the amount')
  .transform(round2).pipe(z.number().min(0.01, 'The amount must be more than 0').max(1e9, 'Amount is too large'));
const methodField = z.enum(EXPENSE_METHODS, { message: 'Choose how it was paid' });
const schema = z.object({
  categoryId: z.string({ message: 'Choose a category' }).uuid('Choose a category'),
  title: z.string().trim().min(1, 'Enter what it was for').max(200),
  payee: z.string().trim().max(200).default(''),
  amount: money,
  expenseDate: isoDate,
  status: z.enum(['paid', 'due'], { message: 'Choose Paid or Not paid' }).default('paid'),
  // the day a not-paid expense should be paid by (blank: its own date)
  dueDate: isoDate.optional().or(z.literal('')).or(z.null()).transform((v) => v || null),
  paidDate: isoDate.optional().or(z.literal('')).or(z.null()).transform((v) => v || null),
  payMethod: methodField.optional().or(z.literal('')).transform((v) => v || ''),
  reference: z.string().trim().max(100).default(''),
  notes: z.string().trim().max(2000).default(''),
  staffId: z.string().uuid().optional().or(z.literal('')).or(z.null()).transform((v) => v || null),
  locationId: locationField,
}).superRefine((b, ctx) => {
  if (b.status === 'paid' && !b.payMethod) ctx.addIssue({ code: 'custom', path: ['payMethod'], message: 'Choose how it was paid' });
});

// One expense the user may see (salary entries need Staff view), or null.
async function loadExpense(req, id, db = { query }) {
  if (!isUuid(id)) return null;
  const e = (await db.query(`${EXPENSE_SELECT} WHERE e.id = $1`, [id])).rows[0];
  if (!e) return null;
  if ((e.staff_id || e.is_salary) && !seesSalaries(req)) return null;
  return e;
}

// The category (and staff member) an expense is saved with: checks and the kind it copies.
async function checkLinks(client, req, b, currentLocation = null) {
  const badLocation = await locationProblem(client, b.locationId, currentLocation);
  if (badLocation) return { errors: { locationId: badLocation } };
  const cat = (await client.query(`SELECT * FROM expense_categories WHERE id = $1`, [b.categoryId])).rows[0];
  if (!cat) return { errors: { categoryId: 'Category not found' } };
  if (cat.is_salary || b.staffId) {
    if (!seesSalaries(req)) return { status: 403, message: 'Your role can\'t record salaries (it needs Staff view)' };
  }
  if (b.staffId) {
    const s = (await client.query(`SELECT id FROM staff WHERE id = $1`, [b.staffId])).rows[0];
    if (!s) return { errors: { staffId: 'Staff member not found' } };
  }
  return { cat };
}

// ---- list ---------------------------------------------------------------------------------------------
r.get('/', requirePerm('expenses', 'view'), h(async (req, res) => {
  await generateDueExpenses();
  const { limit, page, offset, search } = paging(req);
  const conds = [];
  const params = [];
  const add = (sql, v) => { params.push(v); conds.push(sql.replaceAll('$?', `$${params.length}`)); };
  const status = ['due', 'paid', 'cancelled'].includes(req.query.status) ? req.query.status : null;
  if (status) add('e.status = $?', status);
  else conds.push(`e.status <> 'cancelled'`);
  const today = localDay();
  if (req.query.overdue === '1') add(`e.status = 'due' AND e.due_date < $?::date`, today);
  if (isIsoDate(req.query.from)) add('e.expense_date >= $?::date', req.query.from);
  if (isIsoDate(req.query.to)) add('e.expense_date <= $?::date', req.query.to);
  if (isUuid(req.query.category)) add('e.category_id = $?', req.query.category);
  if (EXPENSE_KINDS.includes(req.query.kind)) add('e.kind = $?', req.query.kind);
  if (EXPENSE_METHODS.includes(req.query.method)) add('e.pay_method = $?', req.query.method);
  if (isUuid(req.query.staff)) add('e.staff_id = $?', req.query.staff);
  if (isUuid(req.query.location)) add('e.location_id = $?', req.query.location);
  else if (req.query.location === 'none') conds.push('e.location_id IS NULL');
  if (search) add(`(e.expense_number ILIKE $? OR e.title ILIKE $? OR e.payee ILIKE $? OR e.reference ILIKE $?)`, likeEscape(search));
  if (!seesSalaries(req)) conds.push(NOT_SALARY_SQL);
  const where = conds.length ? `WHERE ${conds.join(' AND ')}` : '';
  const totals = (await query(
    `SELECT count(*)::int AS n, coalesce(sum(e.amount), 0) AS total,
            coalesce(sum(e.amount) FILTER (WHERE e.kind = 'fixed'), 0) AS fixed,
            coalesce(sum(e.amount) FILTER (WHERE e.kind = 'variable'), 0) AS variable
       FROM expenses e ${where}`,
    params,
  )).rows[0];
  const { rows } = await query(
    `${EXPENSE_SELECT} ${where} ORDER BY ${status === 'due' ? 'e.due_date, e.created_at' : 'e.expense_date DESC, e.created_at DESC'} LIMIT ${limit} OFFSET ${offset}`,
    params,
  );
  // the cards: this week, this month, what is due now and what is overdue (whatever the filters). Due now
  // is what has reached its due date: a bill entered today that is due next month is not due yet.
  const settings = await expenseSettings();
  const w = salaryWeek(today, settings);
  const vis = seesSalaries(req) ? '' : ` AND ${NOT_SALARY_SQL}`;
  const cards = (await query(
    `SELECT coalesce(sum(e.amount) FILTER (WHERE e.expense_date BETWEEN $1::date AND $2::date), 0) AS week,
            coalesce(sum(e.amount) FILTER (WHERE date_trunc('month', e.expense_date) = date_trunc('month', $3::date)), 0) AS month,
            coalesce(sum(e.amount) FILTER (WHERE e.status = 'due' AND coalesce(e.due_date, e.expense_date) <= $3::date), 0) AS due_now,
            count(*) FILTER (WHERE e.status = 'due' AND coalesce(e.due_date, e.expense_date) <= $3::date)::int AS due_count,
            coalesce(sum(e.amount) FILTER (WHERE e.status = 'due' AND e.due_date < $3::date), 0) AS overdue,
            count(*) FILTER (WHERE e.status = 'due' AND e.due_date < $3::date)::int AS overdue_count
       FROM expenses e WHERE e.status <> 'cancelled'${vis}`,
    [w.start, w.end, today],
  )).rows[0];
  ok(res, {
    expenses: rows.map(expenseOut),
    pagination: pagination(totals.n, page, limit),
    totals: { total: Number(totals.total), fixed: Number(totals.fixed), variable: Number(totals.variable) },
    cards: { thisWeek: Number(cards.week), thisMonth: Number(cards.month), dueNow: Number(cards.due_now), dueCount: cards.due_count,
      overdue: Number(cards.overdue), overdueCount: cards.overdue_count, week: w },
  });
}));

r.get('/:id', requirePerm('expenses', 'view'), h(async (req, res) => {
  const e = await loadExpense(req, req.params.id);
  if (!e) return notFound(res);
  ok(res, expenseOut(e));
}));

// ---- add / edit / delete -------------------------------------------------------------------------------
r.post('/', requirePerm('expenses', 'create'), h(async (req, res) => {
  const b = validate(schema, req.body, res);
  if (!b) return;
  const result = await tx(async (client) => {
    const link = await checkLinks(client, req, b);
    if (!link.cat) return link;
    if (!link.cat.status) return { errors: { categoryId: 'This category is turned off' } };
    const paid = b.status === 'paid';
    const { rows } = await client.query(
      `INSERT INTO expenses (expense_number, category_id, kind, title, payee, amount, expense_date, status, paid_date, pay_method, reference, staff_id, notes, created_by,
                             location_id, due_date)
       VALUES ('EXP_' || lpad(nextval('expense_number_seq')::text, 6, '0'), $1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13, $14, $15) RETURNING id`,
      [b.categoryId, link.cat.kind, b.title, b.payee, b.amount, b.expenseDate, b.status, paid ? b.paidDate || b.expenseDate : null, b.payMethod,
        b.reference, b.staffId, b.notes, req.user.id, b.locationId, paid ? null : b.dueDate || b.expenseDate],
    );
    return { id: rows[0].id };
  });
  if (result.errors) return fail(res, 422, 'Please fix the highlighted fields', result.errors);
  if (!result.id) return fail(res, result.status, result.message);
  const e = await loadExpense(req, result.id);
  ok(res, expenseOut(e), `Expense ${e.expense_number} saved`, 201);
}));

r.put('/:id', requirePerm('expenses', 'edit'), h(async (req, res) => {
  const b = validate(schema, req.body, res);
  if (!b) return;
  const result = await tx(async (client) => {
    const e = await loadExpense(req, req.params.id, client);
    if (!e) return { status: 404, message: 'Expense not found' };
    if (e.status === 'cancelled') return { status: 422, message: `Expense ${e.expense_number} was cancelled, so it can't be changed` };
    // an automatic salary entry stays a salary of that staff member
    const staffId = e.staff_id || b.staffId;
    const link = await checkLinks(client, req, { ...b, staffId }, e.location_id);
    if (!link.cat) return link;
    if (e.staff_id && !link.cat.is_salary) return { errors: { categoryId: 'A salary entry stays in the salary category' } };
    const paid = b.status === 'paid';
    await client.query(
      `UPDATE expenses SET category_id=$1, kind=$2, title=$3, payee=$4, amount=$5, expense_date=$6, status=$7, paid_date=$8, pay_method=$9,
              reference=$10, staff_id=$11, notes=$12, location_id=$13, due_date=$14, updated_at=now()
        WHERE id=$15`,
      // a paid one keeps the due date it had; a not-paid one with none sent keeps its own, else its date
      [b.categoryId, link.cat.kind, b.title, b.payee, b.amount, b.expenseDate, b.status, paid ? b.paidDate || e.paid_date || b.expenseDate : null,
        b.payMethod, b.reference, staffId, b.notes, b.locationId, b.dueDate || e.due_date || (paid ? null : b.expenseDate), e.id],
    );
    return { id: e.id };
  });
  if (result.errors) return fail(res, 422, 'Please fix the highlighted fields', result.errors);
  if (!result.id) return fail(res, result.status, result.message);
  const e = await loadExpense(req, result.id);
  ok(res, expenseOut(e), `Expense ${e.expense_number} updated`);
}));

// An entry the job made (a salary week, a recurring period) is kept as cancelled, so the job doesn't make
// it again; any other expense is deleted.
r.delete('/:id', requirePerm('expenses', 'delete'), h(async (req, res) => {
  const e = await loadExpense(req, req.params.id);
  if (!e) return notFound(res);
  if (e.period_start && (e.staff_id || e.recurring_id)) {
    if (e.status === 'cancelled') return fail(res, 422, `Expense ${e.expense_number} is already cancelled`);
    await query(`UPDATE expenses SET status = 'cancelled', updated_at = now() WHERE id = $1`, [e.id]);
    return ok(res, { cancelled: true }, `Expense ${e.expense_number} cancelled (an automatic entry stays as cancelled, so it isn't made again)`);
  }
  const corrected = await tx(async (client) => {
    // the staff row is the pay-out's lock (staffAttendance.js)
    if (e.staff_id) await client.query(`SELECT id FROM staff WHERE id = $1 FOR UPDATE`, [e.staff_id]);
    const { rows } = await client.query(
      `SELECT to_char(c.work_day, 'YYYY-MM-DD') AS day FROM staff_day_corrections c
         JOIN staff_days d ON d.staff_id = c.staff_id AND d.work_day = c.work_day
        WHERE c.expense_id = $1 AND d.expense_id IS NOT NULL ORDER BY c.work_day`,
      [e.id],
    );
    if (!rows.length) await client.query(`DELETE FROM expenses WHERE id = $1`, [e.id]);
    return rows.map((d) => d.day);
  });
  // A pay-out that put right the overtime of days paid earlier paid, or took back, their premium. Those
  // days keep the corrected minutes, so with the pay-out gone the premium would never be worked out again.
  if (corrected.length) {
    return fail(res, 409, `Pay-out ${e.expense_number} also corrected the overtime of ${corrected.length === 1 ? 'a day' : 'days'} paid earlier (${corrected.join(', ')}), `
      + `so it can't be deleted. Correct it with a new pay-out instead.`);
  }
  ok(res, { deleted: true }, `Expense ${e.expense_number} deleted`);
}));

// ---- paying due expenses --------------------------------------------------------------------------------
const paySchema = z.object({
  paidDate: isoDate,
  method: methodField,
  reference: z.string().trim().max(100).default(''),
});

r.post('/:id/pay', requirePerm('expenses', 'edit'), h(async (req, res) => {
  const b = validate(paySchema, req.body, res);
  if (!b) return;
  const e = await loadExpense(req, req.params.id);
  if (!e) return notFound(res);
  const { rowCount } = await query(
    `UPDATE expenses SET status = 'paid', paid_date = $1, pay_method = $2, reference = $3, updated_at = now() WHERE id = $4 AND status = 'due'`,
    [b.paidDate, b.method, b.reference, e.id],
  );
  if (!rowCount) return fail(res, 422, `Expense ${e.expense_number} is ${e.status === 'due' ? 'no longer due' : e.status}`);
  ok(res, expenseOut(await loadExpense(req, e.id)), `Expense ${e.expense_number} paid`);
}));

// Pay many at once (e.g. all of this week's salaries in cash). Only due ones the user may see change.
r.post('/pay-bulk', requirePerm('expenses', 'edit'), h(async (req, res) => {
  const b = validate(paySchema.extend({ ids: z.array(z.string().uuid()).min(1, 'Pick at least one expense').max(500) }), req.body, res);
  if (!b) return;
  const vis = seesSalaries(req) ? '' : ` AND ${NOT_SALARY_SQL}`;
  const { rows } = await query(
    `UPDATE expenses e SET status = 'paid', paid_date = $1, pay_method = $2, reference = $3, updated_at = now()
      WHERE e.id = ANY($4::uuid[]) AND e.status = 'due'${vis}
      RETURNING e.amount`,
    [b.paidDate, b.method, b.reference, [...new Set(b.ids)]],
  );
  const total = round2(rows.reduce((a, x) => a + Number(x.amount), 0));
  const skipped = new Set(b.ids).size - rows.length;
  ok(res, { paid: rows.length, total, skipped },
    `${rows.length} expense${rows.length === 1 ? '' : 's'} paid (${total.toFixed(2)})${skipped ? `. ${skipped} skipped: not due` : ''}`);
}));

// ---- bill / receipt -------------------------------------------------------------------------------------
export const FILE_MAX_BYTES = 5 * 1024 * 1024;
const rawFile = express.raw({ type: () => true, limit: FILE_MAX_BYTES });
// the real type from the first bytes (the browser's Content-Type is not trusted)
function sniffFile(buf) {
  if (buf.length > 8 && buf.subarray(0, 8).equals(Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]))) return 'image/png';
  if (buf.length > 3 && buf[0] === 0xff && buf[1] === 0xd8 && buf[2] === 0xff) return 'image/jpeg';
  if (buf.length > 12 && buf.toString('ascii', 0, 4) === 'RIFF' && buf.toString('ascii', 8, 12) === 'WEBP') return 'image/webp';
  if (buf.length > 5 && buf.toString('ascii', 0, 5) === '%PDF-') return 'application/pdf';
  return null;
}
const mayAttach = (req, res, next) =>
  (can(req, 'expenses', 'edit') || can(req, 'expenses', 'create') ? next() : fail(res, 403, 'You do not have permission to do this'));

r.put('/:id/attachment', mayAttach, rawFile, h(async (req, res) => {
  const e = await loadExpense(req, req.params.id);
  if (!e) return notFound(res);
  // someone who may only add expenses attaches to their own
  if (!can(req, 'expenses', 'edit') && e.created_by !== req.user.id) return fail(res, 403, 'You do not have permission to do this');
  const buf = Buffer.isBuffer(req.body) ? req.body : Buffer.alloc(0);
  if (!buf.length) return fail(res, 422, 'Choose a file');
  const mime = sniffFile(buf);
  if (!mime) return fail(res, 422, 'Use a photo (JPG, PNG, WebP) or a PDF');
  const name = String(req.get('X-File-Name') || '').replace(/[^\w.\- ]/g, '_').slice(0, 120) || `receipt.${mime.split('/')[1]}`;
  await query(
    `INSERT INTO expense_files (expense_id, name, mime, size, data) VALUES ($1, $2, $3, $4, $5)
     ON CONFLICT (expense_id) DO UPDATE SET name = EXCLUDED.name, mime = EXCLUDED.mime, size = EXCLUDED.size, data = EXCLUDED.data, created_at = now()`,
    [e.id, name, mime, buf.length, buf],
  );
  ok(res, { name, mime, size: buf.length }, 'Receipt saved');
}));

r.get('/:id/attachment', requirePerm('expenses', 'view'), h(async (req, res) => {
  const e = await loadExpense(req, req.params.id);
  if (!e) return notFound(res);
  const f = (await query(`SELECT * FROM expense_files WHERE expense_id = $1`, [e.id])).rows[0];
  if (!f) return fail(res, 404, 'No receipt on this expense');
  res.set({
    'Content-Type': f.mime,
    'Content-Disposition': `inline; filename="${f.name.replace(/"/g, '')}"`,
    'Cache-Control': 'no-store',
    'X-Content-Type-Options': 'nosniff',
  });
  res.send(f.data);
}));

r.delete('/:id/attachment', requirePerm('expenses', 'edit'), h(async (req, res) => {
  const e = await loadExpense(req, req.params.id);
  if (!e) return notFound(res);
  const { rowCount } = await query(`DELETE FROM expense_files WHERE expense_id = $1`, [e.id]);
  if (!rowCount) return fail(res, 404, 'No receipt on this expense');
  ok(res, null, 'Receipt removed');
}));

export default r;
