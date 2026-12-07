// Cheques we give vendors (REQ-13.03, 13.04). A cheque pays its receivings the day it is handed over
// (balance.js payVendor), so the vendor is owed less at once, and then carries a status of its own:
// pending, deposited (the vendor banked it), cleared, or bounced / cancelled. A bounce or a cancel takes
// back exactly what the cheque paid, from vendor_payment_allocations: its receivings are owed again and
// credit it left with the vendor is removed. Every change is logged with its day and who made it.
import { query } from './db.js';
import { round2, billStatus, localDay, isCheque, WAITING_SQL, isWaiting } from './balance.js';

export const VENDOR_CHEQUE_STATUSES = ['pending', 'deposited', 'cleared', 'bounced', 'cancelled'];
const CHEQUE_SQL = `p.payment_method IN ('check', 'cheque') AND p.amount > 0`;

// Staff tied to a location follow the vendor payment rules (balance.js payVendor onlyAt): theirs is a
// cheque that paid receivings into their location and nothing else. `param`: the location's bind parameter.
const atLocationSql = (param) => `(
  EXISTS (SELECT 1 FROM vendor_payment_allocations a WHERE a.payment_id = p.id)
  AND NOT EXISTS (SELECT 1 FROM vendor_payment_allocations a LEFT JOIN receivings r ON r.id = a.receiving_id
                   WHERE a.payment_id = p.id AND r.location_id IS DISTINCT FROM ${param}))`;

// A cheque the vendor may bank: not cleared yet, and its date has come. `day`: the store's day parameter.
export const chequeDueSql = (day) => `p.status ${WAITING_SQL} AND coalesce(p.cheque_date, p.payment_date) <= ${day}::date`;

const SELECT = `SELECT p.*, r.receiving_number, trim(concat(u.first_name, ' ', u.last_name)) AS created_by_name,
    (SELECT trim(concat(lu.first_name, ' ', lu.last_name)) FROM vendor_payment_status_log l LEFT JOIN users lu ON lu.id = l.changed_by
      WHERE l.payment_id = p.id ORDER BY l.changed_at DESC LIMIT 1) AS changed_by_name
  FROM vendor_payments p
  LEFT JOIN receivings r ON r.id = p.receiving_id
  LEFT JOIN users u ON u.id = p.created_by`;

const day = (d) => (d ? String(d).slice(0, 10) : null);
export const chequeOut = (p, today = localDay()) => ({
  id: p.id,
  paymentNumber: p.payment_number,
  vendorId: p.vendor_id,
  vendorName: p.vendor_name,
  amount: Number(p.amount),
  paymentDate: day(p.payment_date),
  chequeDate: day(p.cheque_date || p.payment_date),
  reference: p.reference || '',
  notes: p.notes || '',
  receivingId: p.receiving_id,
  receivingNumber: p.receiving_number || null,
  status: p.status,
  depositedAt: day(p.deposited_at),
  clearedAt: day(p.cleared_at),
  bouncedAt: day(p.bounced_at),
  bounceReason: p.bounce_reason || '',
  // its date has come and it has not cleared: the money should be in the account
  due: isWaiting(p.status) && day(p.cheque_date || p.payment_date) <= today,
  recordedBy: p.created_by_name || '',
  changedBy: p.changed_by_name || '',
});

// The cheques of a list. filters: { vendorId, status ('waiting', one status, or blank for all), due, search,
// own (a tied user's location) }. Returns { conds, params } for a query over vendor_payments p.
export function chequeFilters({ vendorId = null, status = 'waiting', due = false, search = '', own = null } = {}) {
  const conds = [CHEQUE_SQL];
  const params = [];
  const add = (sql, v) => { params.push(v); conds.push(sql.replaceAll('$?', `$${params.length}`)); };
  if (vendorId) add('p.vendor_id = $?', vendorId);
  if (status === 'waiting') conds.push(`p.status ${WAITING_SQL}`);
  else if (VENDOR_CHEQUE_STATUSES.includes(status)) add('p.status = $?', status);
  if (due) add(chequeDueSql('$?'), localDay());
  if (search) add(`(p.payment_number ILIKE $? OR p.vendor_name ILIKE $? OR p.reference ILIKE $? OR p.notes ILIKE $?)`, search);
  if (own) add(atLocationSql('$?'), own);
  return { conds, params };
}

export async function listCheques(filters, { limit = 100, offset = 0 } = {}) {
  const { conds, params } = chequeFilters(filters);
  const where = `WHERE ${conds.join(' AND ')}`;
  const totals = (await query(`SELECT count(*)::int AS n, coalesce(sum(p.amount), 0) AS amount FROM vendor_payments p ${where}`, params)).rows[0];
  const { rows } = await query(
    `${SELECT} ${where} ORDER BY coalesce(p.cheque_date, p.payment_date), p.created_at LIMIT ${limit} OFFSET ${offset}`,
    params,
  );
  const today = localDay();
  return { cheques: rows.map((p) => chequeOut(p, today)), total: totals.n, amount: round2(totals.amount) };
}

// One vendor's cheques that have not cleared, for the Pending tab of the vendor page.
export const waitingCheques = async ({ vendorId, own }) => (await listCheques({ vendorId, own, status: 'waiting' })).cheques;

// How many cheques may be banked today and what they add up to (the reminder, REQ-13.06).
export async function chequesDue(own = null) {
  const { conds, params } = chequeFilters({ due: true, own });
  const r = (await query(`SELECT count(*)::int AS count, coalesce(sum(p.amount), 0) AS amount FROM vendor_payments p WHERE ${conds.join(' AND ')}`, params)).rows[0];
  return { count: r.count, amount: round2(r.amount) };
}

export async function chequeWithLog(id, own = null) {
  const params = own ? [id, own] : [id];
  const p = (await query(`${SELECT} WHERE p.id = $1 AND ${CHEQUE_SQL} ${own ? `AND ${atLocationSql('$2')}` : ''}`, params)).rows[0];
  if (!p) return null;
  const { rows } = await query(
    `SELECT l.from_status, l.to_status, l.note, l.changed_on, l.changed_at, trim(concat(u.first_name, ' ', u.last_name)) AS by_name
       FROM vendor_payment_status_log l LEFT JOIN users u ON u.id = l.changed_by WHERE l.payment_id = $1 ORDER BY l.changed_at, l.id`,
    [id],
  );
  return { ...chequeOut(p), log: rows.map((l) => ({ from: l.from_status, to: l.to_status, note: l.note, on: day(l.changed_on), at: l.changed_at, by: l.by_name || '' })) };
}

const fail = (status, error) => ({ status, error });

// Take back what a cheque paid. The caller holds the locks, in the order of every change on this side
// (balance.js payVendor, unpayReceiving): vendor, receivings, then the payment and its allocations. Each receiving it paid, also through credit it left that was spent later, owes
// that part again; credit still unspent is taken off the vendor's credit.
async function takeBack(client, p) {
  const vendor = p.vendor_id ? (await client.query(`SELECT * FROM vendors WHERE id = $1 FOR UPDATE`, [p.vendor_id])).rows[0] : null;
  await client.query(
    `SELECT id FROM receivings WHERE id IN (SELECT receiving_id FROM vendor_payment_allocations WHERE payment_id = $1) ORDER BY id FOR UPDATE`,
    [p.id],
  );
  const { rows: allocs } = await client.query(`SELECT * FROM vendor_payment_allocations WHERE payment_id = $1 ORDER BY created_at, id FOR UPDATE`, [p.id]);
  const reopened = new Map(); // receiving id -> { number, amount, status }
  let creditTaken = 0;
  let notRestored = 0;
  for (const a of allocs) {
    // spent: credit this cheque left that later paid receivings (those have their own from_credit rows)
    let left = round2(Number(a.amount) - Number(a.reversed) - Number(a.spent));
    if (left <= 0) continue;
    if (a.receiving_id) {
      const rcv = (await client.query(`SELECT id, receiving_number, total, coalesce(paid_amount, 0) AS paid_amount FROM receivings WHERE id = $1`, [a.receiving_id])).rows[0];
      const take = rcv ? Math.min(left, round2(rcv.paid_amount)) : 0;
      if (take > 0) {
        const paid = round2(Number(rcv.paid_amount) - take);
        const status = billStatus(paid, Number(rcv.total));
        await client.query(`UPDATE receivings SET paid_amount = $1, status = $2 WHERE id = $3`, [paid, status, rcv.id]);
        const x = reopened.get(rcv.id) || { number: rcv.receiving_number, amount: 0 };
        reopened.set(rcv.id, { ...x, amount: round2(x.amount + take), status });
        left = round2(left - take);
      }
    } else if (a.to_credit && vendor) {
      const take = Math.min(left, round2(vendor.credit_balance));
      if (take > 0) {
        await client.query(`UPDATE vendors SET credit_balance = credit_balance - $1 WHERE id = $2`, [take, vendor.id]);
        vendor.credit_balance = round2(Number(vendor.credit_balance) - take);
        creditTaken = round2(creditTaken + take);
        left = round2(left - take);
      }
    }
    notRestored = round2(notRestored + left);
    await client.query(`UPDATE vendor_payment_allocations SET reversed = amount - spent WHERE id = $1`, [a.id]);
  }
  return { reopened: [...reopened.values()].sort((x, y) => x.number.localeCompare(y.number)), creditTaken, notRestored };
}

const VERBS = { pending: 'put back to pending', deposited: 'marked deposited', cleared: 'marked cleared', bounced: 'marked bounced', cancelled: 'cancelled' };

// Change a vendor cheque's status. Pending and deposited may go either way between themselves, on to
// cleared, or to bounced / cancelled; a cleared one is taken back by an admin only; bounced and cancelled
// are final. `own`: the location of staff tied to one, who change only their location's cheques.
export async function setChequeStatus(client, paymentId, { to, date, note = '', userId, isAdmin, own = null }) {
  const head = (await client.query(`SELECT vendor_id FROM vendor_payments WHERE id = $1`, [paymentId])).rows[0];
  if (!head) return fail(404, 'Cheque not found');
  if (head.vendor_id) await client.query(`SELECT id FROM vendors WHERE id = $1 FOR UPDATE`, [head.vendor_id]);
  await client.query(
    `SELECT id FROM receivings WHERE id IN (SELECT receiving_id FROM vendor_payment_allocations WHERE payment_id = $1) ORDER BY id FOR UPDATE`,
    [paymentId],
  );
  const p = (await client.query(`SELECT p.* FROM vendor_payments p WHERE p.id = $1 FOR UPDATE`, [paymentId])).rows[0];
  if (!p) return fail(404, 'Cheque not found');
  if (own && !(await client.query(`SELECT 1 FROM vendor_payments p WHERE p.id = $1 AND ${atLocationSql('$2')}`, [p.id, own])).rowCount) {
    return fail(404, 'Cheque not found');
  }
  if (Number(p.amount) <= 0) return fail(422, `${p.payment_number} is a reversal entry, not a payment`);
  if (!isCheque(p.payment_method)) return fail(422, `${p.payment_number} was not paid by cheque, so it has no status to change`);
  if (p.status === 'bounced' || p.status === 'cancelled' || p.status === to) return fail(409, `${p.payment_number} is already ${p.status}`);
  if (to === 'pending' && p.status !== 'deposited') return fail(409, `${p.payment_number} has already ${p.status}`);
  if (p.status === 'cleared') {
    if (to === 'deposited') return fail(409, `${p.payment_number} has already cleared`);
    if (!isAdmin) return fail(403, `${p.payment_number} has already cleared. Only an admin can reverse it.`);
  }
  const given = String(p.payment_date).slice(0, 10);
  if (to !== 'pending') {
    // not after tomorrow (a time zone ahead of the server's), not before the cheque was given
    if (date > localDay(new Date(Date.now() + 86400000))) return fail(422, "The date can't be in the future");
    if (date < given) return fail(422, `The date can't be before ${given}, when ${p.payment_number} was given`);
  }
  const reverses = to === 'bounced' || to === 'cancelled';
  const undone = reverses ? await takeBack(client, p) : { reopened: [], creditTaken: 0, notRestored: 0 };
  if (to === 'deposited') await client.query(`UPDATE vendor_payments SET status = 'deposited', deposited_at = $1 WHERE id = $2`, [date, p.id]);
  else if (to === 'pending') await client.query(`UPDATE vendor_payments SET status = 'pending', deposited_at = NULL WHERE id = $1`, [p.id]);
  else if (to === 'cleared') await client.query(`UPDATE vendor_payments SET status = 'cleared', cleared_at = $1 WHERE id = $2`, [date, p.id]);
  else await client.query(`UPDATE vendor_payments SET status = $1, bounced_at = $2, bounce_reason = $3 WHERE id = $4`, [to, date, note, p.id]);
  await client.query(
    `INSERT INTO vendor_payment_status_log (payment_id, from_status, to_status, note, changed_on, changed_by) VALUES ($1,$2,$3,$4,$5,$6)`,
    [p.id, p.status, to, note, to === 'pending' ? null : date, userId || null],
  );
  return { payment: { ...p, status: to }, from: p.status, ...undone };
}

// What a status change did, in words for the toast.
export function statusMessage(r) {
  const parts = [];
  if (r.reopened.length) parts.push(`owed again on ${r.reopened.map((x) => `${x.number} (${x.amount.toFixed(2)})`).join(', ')}`);
  if (r.creditTaken > 0) parts.push(`${r.creditTaken.toFixed(2)} taken off our credit with the vendor`);
  if (r.notRestored > 0) parts.push(`${r.notRestored.toFixed(2)} could not be put back: the receiving it paid has changed since`);
  return `${r.payment.payment_number} ${VERBS[r.payment.status]}${parts.length ? `: ${parts.join('; ')}` : ''}`;
}
