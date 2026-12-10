// Shared money-in / money-out settlement for customers and vendors.
//
// A payment is applied to the bill it was taken against first (if any), then to
// the oldest open bills (FIFO). Whatever is left after every bill is cleared is
// kept as credit on the customer/vendor and used up automatically by their next
// invoice/receiving. Nothing a person pays is ever dropped.
//
// Customer payments by a method that needs clearing (cheque, wire, ACH: setting payments.clearanceMethods)
// are saved as 'pending' and settle nothing until clearPayment(); a cheque taken to the bank is 'deposited'
// on the way, and still settles nothing. Each cleared customer payment records what it paid in
// payment_allocations, so bouncing it later takes back exactly that.
// A customer's "bills" are their invoices plus customer_adjustments (money owed that is not an
// invoice, e.g. a bounced cheque whose invoice was already archived).
//
// A cheque we give a vendor pays its receivings when it is handed over and then waits like a customer's
// (pending, deposited, cleared or bounced): vendorCheques.js. A bounce takes back what it paid.
//
// Every function takes a pg client that is already inside a transaction.

import { startRetentionWindow } from './archive.js';
import { getSetting } from './settings.js';
import { returnMoney } from './returnMoney.js';

export const round2 = (n) => Math.round(Number(n) * 100) / 100;

// --- Clearance setting ------------------------------------------------------------------------

// check, zelle, bank_transfer (wire) and ach are the "Bank Account" types on screen.
export const CUSTOMER_METHODS = ['cash', 'check', 'zelle', 'bank_transfer', 'ach', 'card', 'other'];
// An ACH can come back from the bank like a cheque, so it waits for clearing too (unless Settings says not).
export const DEFAULT_CLEARANCE = ['check', 'bank_transfer', 'ach'];
export const PAYMENT_STATUSES = ['pending', 'deposited', 'cleared', 'bounced', 'cancelled'];
// Not in the bank yet: a payment in one of these pays nothing. WAITING_SQL follows a status column.
export const WAITING_STATUSES = ['pending', 'deposited'];
export const WAITING_SQL = `IN ('pending', 'deposited')`;
export const isWaiting = (status) => WAITING_STATUSES.includes(status);
// A customer's cheque to take to the bank: still pending, and the date written on it (else the day it was
// received) has come. `p`: the customer_payments alias; `day`: the bind parameter of the store's day.
export const chequeToDepositSql = (p, day) =>
  `${p}.status = 'pending' AND ${p}.payment_method IN ('check', 'cheque') AND coalesce(${p}.cheque_date, ${p}.payment_date) <= ${day}::date`;
// Older screens and rows say "cheque" / "bank".
export const normalizeMethod = (m) => ({ cheque: 'check', bank: 'bank_transfer', wire: 'bank_transfer' })[m] || m;

export async function paymentSettings(db = null) {
  const s = await getSetting('payments', db);
  const list = Array.isArray(s.clearanceMethods) ? s.clearanceMethods.filter((m) => CUSTOMER_METHODS.includes(m)) : DEFAULT_CLEARANCE;
  return { clearanceMethods: list };
}
// 'pending' when this method waits for the bank, else 'cleared'.
// `db`: the transaction's client when called inside one (see getSetting)
export async function statusForMethod(method, db = null) {
  return (await paymentSettings(db)).clearanceMethods.includes(normalizeMethod(method)) ? 'pending' : 'cleared';
}

// --- Settlement -------------------------------------------------------------------------------

const invoiceAfter = async (client, id, paid, status) => {
  await client.query(`UPDATE customer_sales_records SET paid_amount = $1, status = $2 WHERE invoice_id = $3`, [paid, status, id]);
  if (status === 'paid') await startRetentionWindow(client, id);
};

const SIDES = {
  customer: {
    owner: 'customers',
    bills: 'invoices',
    ownerCol: 'customer_id',
    date: 'invoice_date',
    number: 'invoice_number',
    kind: 'invoice',
    // invoices also mirror into the permanent sales ledger, and a fully paid invoice
    // starts its retention window (archived and deleted when it ends) from now
    after: invoiceAfter,
  },
  vendor: {
    owner: 'vendors',
    bills: 'receivings',
    ownerCol: 'vendor_id',
    date: 'received_date',
    number: 'receiving_number',
    kind: 'receiving',
    after: async () => {},
  },
};

export const billStatus = (paid, total) => (paid >= total && total > 0 ? 'paid' : paid > 0 ? 'partial' : 'unpaid');

// The permanent sales record of an archived (deleted) invoice: `delta` more (or, negative, less) is paid on it.
async function moveSaleRecord(client, invoiceId, delta) {
  await client.query(
    `UPDATE customer_sales_records
        SET paid_amount = least(total, greatest(0, paid_amount + $1)),
            status = CASE WHEN least(total, greatest(0, paid_amount + $1)) >= total AND total > 0 THEN 'paid'
                          WHEN greatest(0, paid_amount + $1) > 0 THEN 'partial' ELSE 'unpaid' END
      WHERE invoice_id = $2`,
    [round2(delta), invoiceId],
  );
}

// Apply `amount` to open bills of one owner. Returns { applied: [{ kind, id, number, applied, status }], leftover }.
// onlyFirst: pay the first bill and nothing else (staff tied to a location pay their own receiving only).
async function settle(client, side, ownerId, amount, firstBillId, onlyFirst = false) {
  const s = SIDES[side];
  const first = firstBillId || '00000000-0000-0000-0000-000000000000';
  const { rows: bills } = await client.query(
    `SELECT id, ${s.number} AS number, total, coalesce(paid_amount, 0) AS paid_amount, ${s.date} AS d, created_at
       FROM ${s.bills}
      WHERE ${s.ownerCol} = $1 AND status IN ('unpaid', 'partial') ${onlyFirst ? 'AND id = $2' : ''}
      ORDER BY (id = $2) DESC, ${s.date} ASC, created_at ASC
      FOR UPDATE`,
    [ownerId, first],
  );
  const open = bills.map((b) => ({ ...b, kind: s.kind, first: b.id === first }));
  if (side === 'customer') {
    const { rows: adj } = await client.query(
      `SELECT id, adjustment_number AS number, amount AS total, paid_amount, adjustment_date AS d, created_at, sales_invoice_id
         FROM customer_adjustments WHERE customer_id = $1 AND status <> 'paid'
        ORDER BY adjustment_date, created_at FOR UPDATE`,
      [ownerId],
    );
    open.push(...adj.map((a) => ({ ...a, kind: 'adjustment', first: false })));
    // Oldest first across invoices and adjustments; the bill it was taken against stays first.
    open.sort((a, b) => (b.first - a.first) || String(a.d).localeCompare(String(b.d)) || (new Date(a.created_at) - new Date(b.created_at)));
  }
  let remaining = round2(amount);
  const applied = [];
  for (const b of open) {
    if (remaining <= 0) break;
    const total = Number(b.total);
    const due = round2(total - Number(b.paid_amount));
    if (due <= 0) continue;
    const pay = Math.min(remaining, due);
    const paid = round2(Number(b.paid_amount) + pay);
    const status = billStatus(paid, total);
    if (b.kind === 'adjustment') {
      await client.query(`UPDATE customer_adjustments SET paid_amount = $1, status = $2 WHERE id = $3`, [paid, status, b.id]);
      if (b.sales_invoice_id) await moveSaleRecord(client, b.sales_invoice_id, pay);
    } else {
      await client.query(`UPDATE ${s.bills} SET paid_amount = $1, status = $2 WHERE id = $3`, [paid, status, b.id]);
      await s.after(client, b.id, paid, status);
    }
    applied.push({ kind: b.kind, id: b.id, number: b.number, applied: pay, status });
    remaining = round2(remaining - pay);
  }
  return { applied, leftover: Math.max(0, remaining) };
}

async function lockOwner(client, side, ownerId) {
  const { rows } = await client.query(`SELECT * FROM ${SIDES[side].owner} WHERE id = $1 FOR UPDATE`, [ownerId]);
  return rows[0] || null;
}

// Lock order everywhere: payment, customer, invoice(s), products, allocations. Anything that changes one
// invoice locks its customer first with this, so it never deadlocks with a clear / bounce of that customer.
export async function lockInvoice(client, invoiceId) {
  for (let i = 0; i < 3; i++) {
    const head = (await client.query(`SELECT customer_id FROM invoices WHERE id = $1`, [invoiceId])).rows[0];
    if (!head) return null;
    if (head.customer_id) await lockOwner(client, 'customer', head.customer_id);
    const inv = (await client.query(`SELECT * FROM invoices WHERE id = $1 FOR UPDATE`, [invoiceId])).rows[0];
    if (!inv || inv.customer_id === head.customer_id) return inv || null; // else its customer changed meanwhile: again
  }
  return (await client.query(`SELECT * FROM invoices WHERE id = $1 FOR UPDATE`, [invoiceId])).rows[0] || null;
}

async function recordAllocations(client, paymentId, applied, leftover) {
  for (const a of applied) {
    await client.query(
      `INSERT INTO payment_allocations (payment_id, invoice_id, adjustment_id, invoice_number, amount) VALUES ($1,$2,$3,$4,$5)`,
      [paymentId, a.kind === 'invoice' ? a.id : null, a.kind === 'adjustment' ? a.id : null, a.number, a.applied],
    );
  }
  if (leftover > 0) {
    await client.query(`INSERT INTO payment_allocations (payment_id, amount, to_credit) VALUES ($1,$2,true)`, [paymentId, leftover]);
  }
}

async function nextPaymentNumber(client) {
  const seq = (await client.query(`SELECT nextval('customer_payment_seq') AS n`)).rows[0].n;
  return `PAY_${String(seq).padStart(6, '0')}`;
}

async function insertPayment(client, p) {
  const { rows } = await client.query(
    `INSERT INTO customer_payments (payment_number, customer_id, customer_name, amount, payment_date, payment_method, reference, notes,
                                    created_by, status, invoice_id, bank_name, cheque_date, cleared_at)
     VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14) RETURNING *`,
    [await nextPaymentNumber(client), p.customerId || null, p.customerName, round2(p.amount), p.date, p.method, p.reference || '', p.notes || '',
     p.userId || null, p.status, p.invoiceId || null, p.bankName || '', p.chequeDate || null, p.status === 'cleared' ? p.date : null],
  );
  return rows[0];
}

export const logStatus = (client, paymentId, from, to, note, userId) =>
  client.query(
    `INSERT INTO payment_status_log (payment_id, from_status, to_status, note, changed_by) VALUES ($1,$2,$3,$4,$5)`,
    [paymentId, from, to, note || '', userId || null],
  );

// Money received from a customer. Records one payment row; a cleared one settles bills and stores any
// excess as credit, a pending one (cheque / wire) waits for clearPayment.
// `status` may be given; otherwise it follows the method (payments.clearanceMethods).
export async function receiveCustomerPayment(client, {
  customerId, amount, method, date, reference = '', notes = '', userId, invoiceId, bankName = '', chequeDate = null, status,
}) {
  const customer = await lockOwner(client, 'customer', customerId);
  if (!customer) return { error: 'Customer not found', status: 404 };
  if (invoiceId) {
    // Only one of this customer's own invoices: a walk-in's or someone else's would show it as pending there.
    const own = (await client.query(`SELECT customer_id, status, invoice_number FROM invoices WHERE id = $1`, [invoiceId])).rows[0];
    if (!own || own.customer_id !== customer.id) return { error: "That invoice isn't one of this customer's invoices", status: 422 };
    if (own.status === 'cancelled') return { error: `Invoice ${own.invoice_number} was cancelled, so it can't be paid`, status: 422 };
    if (own.status === 'pending_approval') return { error: `Invoice ${own.invoice_number} is waiting for approval, so it can't be paid`, status: 422 };
  }
  const m = normalizeMethod(method);
  const st = status || (await statusForMethod(m, client));
  const payment = await insertPayment(client, {
    customerId: customer.id, customerName: customer.name, amount, date, method: m, reference, notes, userId,
    status: st, invoiceId, bankName, chequeDate,
  });
  if (st === 'pending') {
    return { payment, applied: [], creditAdded: 0, creditBalance: round2(customer.credit_balance), pending: true };
  }
  const { applied, leftover } = await settle(client, 'customer', customer.id, amount, invoiceId);
  if (leftover > 0) {
    await client.query(`UPDATE customers SET credit_balance = credit_balance + $1 WHERE id = $2`, [leftover, customer.id]);
  }
  await recordAllocations(client, payment.id, applied, leftover);
  return { payment, applied, creditAdded: leftover, creditBalance: round2(Number(customer.credit_balance) + leftover), pending: false };
}

// Payments taken against one invoice that have not cleared yet (cheques / wires, deposited or not).
export async function pendingOnInvoice(db, invoiceId) {
  const { rows } = await db.query(
    `SELECT coalesce(sum(amount), 0) AS amount FROM customer_payments WHERE invoice_id = $1 AND status ${WAITING_SQL}`,
    [invoiceId],
  );
  return round2(rows[0].amount);
}

// Put `amount` on one walk-in invoice (locked row `inv`); returns what was really applied.
async function applyToWalkIn(client, inv, amount) {
  const total = Number(inv.total);
  const paidBefore = round2(Number(inv.paid_amount) || 0);
  const take = Math.max(0, Math.min(round2(amount), round2(total - paidBefore)));
  if (take <= 0) return { take: 0, status: inv.status };
  const paid = round2(paidBefore + take);
  const status = billStatus(paid, total);
  await client.query(`UPDATE invoices SET paid_amount = $1, status = $2 WHERE id = $3`, [paid, status, inv.id]);
  await client.query(`UPDATE customer_sales_records SET paid_amount = $1, status = $2 WHERE invoice_id = $3`, [paid, status, inv.id]);
  if (status === 'paid' && inv.status !== 'paid') await startRetentionWindow(client, inv.id);
  inv.paid_amount = paid;
  inv.status = status;
  return { take, status };
}

// Money for a walk-in invoice (no saved customer). There is no account to keep extra money on, so it is
// capped at what the invoice still owes after its pending payments. `inv` is the invoice row, locked FOR UPDATE.
// Returns { payment, recorded, capped, pending } or { error }.
export async function receiveWalkInPayment(client, inv, {
  amount, method, date, reference = '', notes = '', userId, bankName = '', chequeDate = null, status,
}) {
  const m = normalizeMethod(method);
  const st = status || (await statusForMethod(m, client));
  const room = Math.max(0, round2(Number(inv.total) - (Number(inv.paid_amount) || 0) - (await pendingOnInvoice(client, inv.id))));
  const recorded = Math.min(round2(amount), room);
  if (recorded <= 0) return { recorded: 0, capped: round2(amount), pending: st === 'pending' };
  const payment = await insertPayment(client, {
    customerId: null, customerName: inv.customer_name, amount: recorded, date, method: m, reference, notes, userId,
    status: st, invoiceId: inv.id, bankName, chequeDate,
  });
  if (st === 'cleared') {
    const { take, status: newStatus } = await applyToWalkIn(client, inv, recorded);
    if (take > 0) {
      await recordAllocations(client, payment.id, [{ kind: 'invoice', id: inv.id, number: inv.invoice_number, applied: take, status: newStatus }], 0);
    }
  }
  return { payment, recorded, capped: round2(amount - recorded), pending: st === 'pending' };
}

// --- Clearing and reversing -------------------------------------------------------------------

const fail = (status, error) => ({ status, error });

// The server's own calendar day (not UTC), as YYYY-MM-DD.
export const localDay = (d = new Date()) => d.toLocaleDateString('en-CA');
// A clear / bounce / cancel date must be a real day: not after tomorrow (allowing for a time zone ahead of the
// server's) and not before the payment was received (or, for a cleared one, before it cleared).
function actionDateError(p, date, verb) {
  const tomorrow = localDay(new Date(Date.now() + 86400000));
  if (date > tomorrow) return `The ${verb} date can't be in the future`;
  const floor = verb !== 'cleared' && p.status === 'cleared' && p.cleared_at && p.cleared_at > p.payment_date ? p.cleared_at : p.payment_date;
  if (floor && date < floor) {
    return `The ${verb} date can't be before ${floor}, when ${p.payment_number} was ${floor === p.payment_date ? 'received' : 'cleared'}`;
  }
  return null;
}

async function lockPayment(client, id) {
  return (await client.query(`SELECT * FROM customer_payments WHERE id = $1 FOR UPDATE`, [id])).rows[0] || null;
}

// The day a pending cheque went to the bank: it becomes 'deposited', and still pays nothing until it
// clears. A blank day takes it back to pending (marked by mistake).
export async function depositPayment(client, paymentId, { depositedAt, userId }) {
  const p = await lockPayment(client, paymentId);
  if (!p) return fail(404, 'Payment not found');
  if (!isWaiting(p.status)) return fail(409, `${p.payment_number} is already ${p.status}`);
  if (depositedAt && depositedAt > localDay()) return { ...fail(422, 'The deposit date cannot be in the future'), field: true };
  if (depositedAt && depositedAt < String(p.payment_date).slice(0, 10)) {
    return { ...fail(422, 'The deposit date cannot be before the payment was received'), field: true };
  }
  const to = depositedAt ? 'deposited' : 'pending';
  await client.query(`UPDATE customer_payments SET status = $1, deposited_at = $2 WHERE id = $3`, [to, depositedAt, p.id]);
  await logStatus(client, p.id, p.status, to, depositedAt ? `Deposited ${depositedAt}` : 'Deposit date removed', userId);
  return { payment: { ...p, status: to, deposited_at: depositedAt } };
}

// A pending or deposited cheque / wire is now in the bank: it settles like a normal payment from here.
export async function clearPayment(client, paymentId, { clearedAt, userId, note = '' }) {
  const p = await lockPayment(client, paymentId);
  if (!p) return fail(404, 'Payment not found');
  if (!isWaiting(p.status)) return fail(409, `${p.payment_number} is already ${p.status}`);
  const dateError = actionDateError(p, clearedAt, 'cleared');
  if (dateError) return fail(422, dateError);
  const amount = round2(p.amount);
  let applied = [];
  let creditAdded = 0;
  let unapplied = 0;
  if (p.customer_id) {
    const customer = await lockOwner(client, 'customer', p.customer_id);
    if (!customer) return fail(404, 'Customer not found');
    const r = await settle(client, 'customer', customer.id, amount, p.invoice_id);
    applied = r.applied;
    creditAdded = r.leftover;
    if (creditAdded > 0) await client.query(`UPDATE customers SET credit_balance = credit_balance + $1 WHERE id = $2`, [creditAdded, customer.id]);
    await recordAllocations(client, p.id, applied, creditAdded);
  } else {
    const inv = p.invoice_id ? (await client.query(`SELECT * FROM invoices WHERE id = $1 FOR UPDATE`, [p.invoice_id])).rows[0] : null;
    if (!inv) return fail(422, `The invoice for walk-in payment ${p.payment_number} no longer exists, so there is nothing to clear it against`);
    const { take, status } = await applyToWalkIn(client, inv, amount);
    if (take > 0) {
      applied = [{ kind: 'invoice', id: inv.id, number: inv.invoice_number, applied: take, status }];
      await recordAllocations(client, p.id, applied, 0);
    }
    unapplied = round2(amount - take);
  }
  await client.query(`UPDATE customer_payments SET status = 'cleared', cleared_at = $1 WHERE id = $2`, [clearedAt, p.id]);
  await logStatus(client, p.id, p.status, 'cleared', note, userId);
  return { payment: { ...p, status: 'cleared', cleared_at: clearedAt }, applied, creditAdded, unapplied };
}

async function addAdjustment(client, { customerId, amount, reason, paymentId, date, userId, salesInvoiceId = null }) {
  const seq = (await client.query(`SELECT nextval('customer_adjustment_seq') AS n`)).rows[0].n;
  const { rows } = await client.query(
    `INSERT INTO customer_adjustments (adjustment_number, customer_id, amount, reason, payment_id, adjustment_date, created_by, sales_invoice_id)
     VALUES ($1,$2,$3,$4,$5,$6,$7,$8) RETURNING *`,
    [`ADJ_${String(seq).padStart(6, '0')}`, customerId, round2(amount), reason, paymentId || null, date, userId || null, salesInvoiceId],
  );
  return rows[0];
}

// Take back what a cleared payment paid: its invoices owe it again (as far as the money is still on them),
// credit it left is removed, and anything that can't go back on a bill becomes a debit adjustment on the
// customer: one per archived invoice (paying it pays that sale again in the sales records), one for the rest
// (credit already spent that can't be traced, or a payment from before tracking). The customer ends up
// owing exactly what was not paid.
async function undoClearedPayment(client, p, { date, userId, label }) {
  // Lock order everywhere: payment, customer, then invoices, then their allocations.
  const customer = p.customer_id ? await lockOwner(client, 'customer', p.customer_id) : null;
  await client.query(
    `SELECT id FROM invoices WHERE id IN (SELECT invoice_id FROM payment_allocations WHERE payment_id = $1) ORDER BY id FOR UPDATE`,
    [p.id],
  );
  const allocs = (await client.query(
    `SELECT * FROM payment_allocations WHERE payment_id = $1 ORDER BY created_at, id FOR UPDATE`,
    [p.id],
  )).rows;
  const reopened = [];
  const archived = new Map(); // invoice id -> { number, amount }
  let creditTaken = 0;
  let owed = 0;
  if (!allocs.length) {
    // Saved before payments recorded what they paid: the customer owes the whole amount again.
    if (!customer) {
      return fail(422, `${p.payment_number} was recorded before cheque tracking and isn't linked to a customer account. Use "Mark Unpaid" on its invoice instead.`);
    }
    owed = round2(p.amount);
  }
  for (const a of allocs) {
    // spent: credit this payment left that later paid other bills (those have their own rows)
    let left = round2(Number(a.amount) - Number(a.reversed) - Number(a.spent));
    if (left <= 0) continue;
    if (a.invoice_id) {
      const inv = (await client.query(`SELECT * FROM invoices WHERE id = $1 FOR UPDATE`, [a.invoice_id])).rows[0];
      if (inv) {
        const paid = round2(Number(inv.paid_amount) || 0);
        // Credit returns count in paid_amount but are goods, not this money: they stay.
        const kept = Math.min(paid, (await returnMoney(client, inv.id)).credited);
        const take = Math.min(left, Math.max(0, round2(paid - kept)));
        if (take > 0) {
          const newPaid = round2(paid - take);
          const status = billStatus(newPaid, Number(inv.total));
          await client.query(`UPDATE invoices SET paid_amount = $1, status = $2 WHERE id = $3`, [newPaid, status, inv.id]);
          await client.query(`UPDATE customer_sales_records SET paid_amount = $1, status = $2 WHERE invoice_id = $3`, [newPaid, status, inv.id]);
          reopened.push({ number: inv.invoice_number, amount: take, status });
          left = round2(left - take);
        }
      } else {
        // Archived: the sale is unpaid again in the sales records, and owed as its own adjustment.
        await moveSaleRecord(client, a.invoice_id, -left);
        const x = archived.get(a.invoice_id) || { number: a.invoice_number, amount: 0 };
        x.amount = round2(x.amount + left);
        archived.set(a.invoice_id, x);
        left = 0;
      }
    } else if (a.adjustment_id) {
      const adj = (await client.query(`SELECT * FROM customer_adjustments WHERE id = $1 FOR UPDATE`, [a.adjustment_id])).rows[0];
      if (adj) {
        const take = Math.min(left, round2(adj.paid_amount));
        if (take > 0) {
          const newPaid = round2(Number(adj.paid_amount) - take);
          await client.query(`UPDATE customer_adjustments SET paid_amount = $1, status = $2 WHERE id = $3`, [newPaid, billStatus(newPaid, Number(adj.amount)), adj.id]);
          if (adj.sales_invoice_id) await moveSaleRecord(client, adj.sales_invoice_id, -take);
          reopened.push({ number: adj.adjustment_number, amount: take });
          left = round2(left - take);
        }
      }
    } else if (a.to_credit && customer) {
      const take = Math.min(left, round2(customer.credit_balance));
      if (take > 0) {
        await client.query(`UPDATE customers SET credit_balance = credit_balance - $1 WHERE id = $2`, [take, customer.id]);
        customer.credit_balance = round2(Number(customer.credit_balance) - take);
        creditTaken = round2(creditTaken + take);
        left = round2(left - take);
      }
    }
    owed = round2(owed + left);
    await client.query(`UPDATE payment_allocations SET reversed = amount - spent WHERE id = $1`, [a.id]);
  }
  const adjustments = [];
  let lost = 0;
  const ref = `${p.payment_number}${p.reference ? ` (#${p.reference})` : ''}`;
  if (customer) {
    for (const [invoiceId, x] of archived) {
      adjustments.push(await addAdjustment(client, {
        customerId: customer.id, amount: x.amount, reason: `${label} ${ref}: invoice ${x.number} (archived)`,
        paymentId: p.id, date, userId, salesInvoiceId: invoiceId,
      }));
    }
    if (owed > 0) {
      adjustments.push(await addAdjustment(client, { customerId: customer.id, amount: owed, reason: `${label} ${ref}`, paymentId: p.id, date, userId }));
    }
    // Credit the customer still has goes to what they owe again.
    await useCustomerCredit(client, customer.id);
  } else {
    // walk-in whose invoice is gone: nowhere to record it (its sales record shows it unpaid)
    lost = round2(owed + [...archived.values()].reduce((s, x) => s + x.amount, 0));
  }
  return { reopened, creditTaken, adjustments, lost };
}

// Bounce (cheque returned / wire rejected) or cancel (entered by mistake) a payment.
// From pending or deposited nothing was settled, so only the status changes. From cleared (admin only) the money
// is taken back (undoClearedPayment). An optional bounce charge is added as a debit adjustment.
export async function reversePayment(client, paymentId, { to, date, reason = '', userId, isAdmin, bounceCharge = 0 }) {
  const p = await lockPayment(client, paymentId);
  if (!p) return fail(404, 'Payment not found');
  if (Number(p.amount) <= 0) return fail(422, `${p.payment_number} is a reversal entry, not a payment`);
  if (p.status === 'bounced' || p.status === 'cancelled') return fail(409, `${p.payment_number} is already ${p.status}`);
  if (p.status === 'cleared' && !isAdmin) return fail(403, `${p.payment_number} has already cleared. Only an admin can reverse it.`);
  if (bounceCharge > 0 && !p.customer_id) return fail(422, 'A bounce charge needs a saved customer: this payment is from a walk-in');
  const dateError = actionDateError(p, date, to === 'bounced' ? 'bounce' : 'cancel');
  if (dateError) return fail(422, dateError);
  let undone = { reopened: [], creditTaken: 0, adjustments: [], lost: 0 };
  if (p.status === 'cleared') {
    undone = await undoClearedPayment(client, p, { date, userId, label: to === 'bounced' ? 'Bounced payment' : 'Cancelled payment' });
    if (undone.error) return undone;
  }
  let charge = null;
  if (bounceCharge > 0) {
    charge = await addAdjustment(client, {
      customerId: p.customer_id, amount: bounceCharge, reason: `Bounce charge ${p.payment_number}${p.reference ? ` (#${p.reference})` : ''}`,
      paymentId: p.id, date, userId,
    });
    await useCustomerCredit(client, p.customer_id);
  }
  await client.query(`UPDATE customer_payments SET status = $1, bounced_at = $2, bounce_reason = $3 WHERE id = $4`, [to, date, reason, p.id]);
  await logStatus(client, p.id, p.status, to, reason, userId);
  return { payment: { ...p, status: to }, from: p.status, ...undone, charge };
}

// "Mark Unpaid" took `amount` of money back off an invoice: the payments that paid it must not be
// taken back again by a later bounce, so their allocations to this invoice count as reversed (newest first).
export async function markAllocationsReversed(client, invoiceId, amount) {
  let left = round2(amount);
  const { rows } = await client.query(
    `SELECT id, amount, reversed FROM payment_allocations WHERE invoice_id = $1 AND amount > reversed ORDER BY created_at DESC FOR UPDATE`,
    [invoiceId],
  );
  for (const a of rows) {
    if (left <= 0) break;
    const m = Math.min(left, round2(Number(a.amount) - Number(a.reversed)));
    await client.query(`UPDATE payment_allocations SET reversed = reversed + $1 WHERE id = $2`, [m, a.id]);
    left = round2(left - m);
  }
}

// --- Vendors and credit -------------------------------------------------------------------------

// What a vendor payment paid: one row per receiving (applied: [{ id, applied }]), and any leftover kept as credit.
export async function recordVendorAllocations(client, paymentId, applied, leftover = 0, userId = null) {
  for (const a of applied) {
    await client.query(
      `INSERT INTO vendor_payment_allocations (payment_id, receiving_id, amount, created_by) VALUES ($1,$2,$3,$4)`,
      [paymentId, a.id, round2(a.applied), userId || null],
    );
  }
  if (leftover > 0) {
    await client.query(
      `INSERT INTO vendor_payment_allocations (payment_id, amount, to_credit, created_by) VALUES ($1,$2,true,$3)`,
      [paymentId, round2(leftover), userId || null],
    );
  }
}

// Vendor credit spent on receivings came from earlier payments' leftovers (oldest first), as on the customer
// side (creditFromPayments): each receiving it paid gets a from_credit row of that payment.
async function creditFromVendorPayments(client, vendorId, applied) {
  const { rows: sources } = await client.query(
    `SELECT a.id, a.payment_id, round(a.amount - a.reversed - a.spent, 2) AS left_amount
       FROM vendor_payment_allocations a JOIN vendor_payments p ON p.id = a.payment_id
      WHERE p.vendor_id = $1 AND a.to_credit AND a.amount - a.reversed - a.spent > 0
      ORDER BY a.created_at, a.id
      FOR UPDATE OF a`,
    [vendorId],
  );
  let s = 0;
  for (const bill of applied) {
    let need = round2(bill.applied);
    while (need > 0 && s < sources.length) {
      const src = sources[s];
      const m = Math.min(need, round2(src.left_amount));
      if (m > 0) {
        await client.query(`UPDATE vendor_payment_allocations SET spent = spent + $1 WHERE id = $2`, [m, src.id]);
        await client.query(
          `INSERT INTO vendor_payment_allocations (payment_id, receiving_id, amount, from_credit) VALUES ($1,$2,$3,true)`,
          [src.payment_id, bill.id, m],
        );
        src.left_amount = round2(src.left_amount - m);
        need = round2(need - m);
      }
      if (src.left_amount <= 0) s += 1;
    }
    if (s >= sources.length) break;
  }
}

// "Mark Unpaid" on a receiving: it is owed again. Each part that paid it is taken back by where it came from:
// money taken against this receiving is reversed as a payment (a negative one in the history); a part that
// came from credit, or ran on from a payment taken against another receiving or on account, goes back to the
// vendor's credit, as it was before it paid this. A paid amount no allocation explains (from before them) is
// reversed as a payment, as it always was.
export async function unpayReceiving(client, receivingId, { date, userId }) {
  const head = (await client.query(`SELECT vendor_id FROM receivings WHERE id = $1`, [receivingId])).rows[0];
  if (!head) return { status: 404, message: 'Receiving not found' };
  if (head.vendor_id) await lockOwner(client, 'vendor', head.vendor_id);
  const rcv = (await client.query(`SELECT * FROM receivings WHERE id = $1 FOR UPDATE`, [receivingId])).rows[0];
  if (!rcv || rcv.vendor_id !== head.vendor_id) return { status: 409, message: 'This receiving changed meanwhile; try again' };
  const paid = round2(Number(rcv.paid_amount) || 0);
  if (!(paid > 0)) return { status: 422, message: 'Nothing has been paid on this receiving' };
  const { rows: parts } = await client.query(
    `SELECT a.id, a.payment_id, round(a.amount - a.reversed, 2) AS net, a.from_credit, p.receiving_id AS taken_against
       FROM vendor_payment_allocations a JOIN vendor_payments p ON p.id = a.payment_id
      WHERE a.receiving_id = $1 AND NOT a.to_credit AND a.amount > a.reversed
      ORDER BY a.created_at DESC, a.id DESC
      FOR UPDATE OF a`,
    [rcv.id],
  );
  let left = paid;
  let cash = 0;
  let toCredit = 0;
  for (const a of parts) {
    if (left <= 0) break;
    const m = Math.min(left, Number(a.net));
    await client.query(`UPDATE vendor_payment_allocations SET reversed = reversed + $1 WHERE id = $2`, [m, a.id]);
    if (rcv.vendor_id && (a.from_credit || a.taken_against !== rcv.id)) {
      await client.query(
        `INSERT INTO vendor_payment_allocations (payment_id, amount, to_credit, created_by) VALUES ($1,$2,true,$3)`,
        [a.payment_id, m, userId || null],
      );
      toCredit = round2(toCredit + m);
    } else {
      cash = round2(cash + m);
    }
    left = round2(left - m);
  }
  cash = round2(cash + left);
  await client.query(`UPDATE receivings SET status = 'unpaid', paid_amount = 0 WHERE id = $1`, [rcv.id]);
  if (toCredit > 0) await client.query(`UPDATE vendors SET credit_balance = credit_balance + $1 WHERE id = $2`, [toCredit, rcv.vendor_id]);
  if (cash > 0) {
    const seq = (await client.query(`SELECT nextval('vendor_payment_seq') AS n`)).rows[0].n;
    await client.query(
      `INSERT INTO vendor_payments (payment_number, vendor_id, vendor_name, amount, payment_date, payment_method, reference, notes, receiving_id, created_by)
       VALUES ($1, $2, $3, $4, $5, 'other', '', $6, $7, $8)`,
      [`VPAY_${String(seq).padStart(6, '0')}`, rcv.vendor_id, rcv.vendor_name, -cash, date,
       `Receiving ${rcv.receiving_number} marked unpaid: payment reversed`, rcv.id, userId || null],
    );
  }
  // A cheque not cleared yet that now pays nothing is cancelled with it, so it is not waited for (and
  // cannot be taken back a second time by its own status).
  const { rows: gone } = await client.query(
    `SELECT p.id, p.status FROM vendor_payments p
      WHERE p.id = ANY($1::uuid[]) AND p.status ${WAITING_SQL}
        AND NOT EXISTS (SELECT 1 FROM vendor_payment_allocations a WHERE a.payment_id = p.id AND a.amount > a.reversed)
      FOR UPDATE OF p`,
    [parts.map((a) => a.payment_id)],
  );
  const note = `Receiving ${rcv.receiving_number} marked unpaid`;
  for (const p of gone) {
    await client.query(`UPDATE vendor_payments SET status = 'cancelled', bounced_at = $1, bounce_reason = $2 WHERE id = $3`, [date, note, p.id]);
    await client.query(
      `INSERT INTO vendor_payment_status_log (payment_id, from_status, to_status, note, changed_on, changed_by) VALUES ($1,$2,'cancelled',$3,$4,$5)`,
      [p.id, p.status, note, date, userId || null],
    );
  }
  return { owed: paid, reversed: cash, toCredit };
}

// A vendor payment by cheque starts as pending, dated as written on it (else the day it was given); any
// other payment is cleared at once. The values for vendor_payments status and cheque_date.
export const isCheque = (method) => ['check', 'cheque'].includes(String(method));
export const vendorChequeStart = (method, date, chequeDate) => (isCheque(method) ? ['pending', chequeDate || date] : ['cleared', null]);

// Money paid to a vendor. Same rules as customers, except that a cheque pays its receivings at once and
// its status is followed afterwards (vendorCheques.js).
// onlyAt: a location's id when staff tied to it pay. The payment then goes to that one receiving at
// their location and no further: no other location's receivings, no credit on account.
export async function payVendor(client, {
  vendorId, amount, method, date, reference = '', notes = '', userId, receivingId, onlyAt = null, chequeDate = null,
}) {
  const vendor = await lockOwner(client, 'vendor', vendorId);
  if (!vendor) return { error: 'Vendor not found', status: 404 };
  if (receivingId) {
    const own = (await client.query(`SELECT vendor_id FROM receivings WHERE id = $1`, [receivingId])).rows[0];
    if (!own || own.vendor_id !== vendor.id) return { error: "That receiving isn't one of this vendor's receivings", status: 422 };
  }
  if (onlyAt) {
    const bill = (await client.query(
      `SELECT total, coalesce(paid_amount, 0) AS paid_amount FROM receivings WHERE id = $1 AND vendor_id = $2 AND location_id = $3 FOR UPDATE`,
      [receivingId, vendor.id, onlyAt],
    )).rows[0];
    if (!bill) return { error: 'Receiving not found', status: 404 };
    const due = round2(Number(bill.total) - Number(bill.paid_amount));
    if (round2(amount) > due) return { error: `Pay at most ${due.toFixed(2)}: a payment from your location pays this receiving only`, status: 422 };
  }
  const seq = (await client.query(`SELECT nextval('vendor_payment_seq') AS n`)).rows[0].n;
  const { rows } = await client.query(
    `INSERT INTO vendor_payments (payment_number, vendor_id, vendor_name, amount, payment_date, payment_method, reference, notes, receiving_id, created_by,
                                  status, cheque_date)
     VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12) RETURNING *`,
    [`VPAY_${String(seq).padStart(6, '0')}`, vendor.id, vendor.name, round2(amount), date, method, reference, notes, receivingId || null, userId || null,
     ...vendorChequeStart(method, date, chequeDate)],
  );
  const { applied, leftover } = await settle(client, 'vendor', vendor.id, amount, receivingId, Boolean(onlyAt));
  await recordVendorAllocations(client, rows[0].id, applied, leftover, userId);
  if (leftover > 0) {
    await client.query(`UPDATE vendors SET credit_balance = credit_balance + $1 WHERE id = $2`, [leftover, vendor.id]);
  }
  return { payment: rows[0], applied, creditAdded: leftover, creditBalance: round2(Number(vendor.credit_balance) + leftover) };
}

// Use up stored credit against open bills (called right after a new invoice/receiving is saved).
async function useCredit(client, side, ownerId, firstBillId, onlyFirst = false) {
  const owner = await lockOwner(client, side, ownerId);
  const credit = round2(owner?.credit_balance || 0);
  if (!owner || credit <= 0) return 0;
  const { applied, leftover } = await settle(client, side, ownerId, credit, firstBillId, onlyFirst);
  await client.query(`UPDATE ${SIDES[side].owner} SET credit_balance = $1 WHERE id = $2`, [leftover, ownerId]);
  if (side === 'customer' && applied.length) await creditFromPayments(client, ownerId, applied);
  if (side === 'vendor' && applied.length) await creditFromVendorPayments(client, ownerId, applied);
  return round2(credit - leftover);
}

// Credit that was spent on bills came (as far as it can be traced) from earlier payments' leftovers
// (to_credit allocations, oldest first). Each bill it paid is recorded against that payment, so bouncing
// the payment reopens those bills, and "Mark Unpaid" on one of them marks that part as already taken back.
// Credit from returns or edits has no payment behind it and is simply spent.
async function creditFromPayments(client, customerId, applied) {
  const { rows: sources } = await client.query(
    `SELECT a.id, a.payment_id, round(a.amount - a.reversed - a.spent, 2) AS left_amount
       FROM payment_allocations a JOIN customer_payments p ON p.id = a.payment_id
      WHERE p.customer_id = $1 AND p.status = 'cleared' AND a.to_credit AND a.amount - a.reversed - a.spent > 0
      ORDER BY a.created_at, a.id
      FOR UPDATE OF a`,
    [customerId],
  );
  let s = 0;
  for (const bill of applied) {
    let need = round2(bill.applied);
    while (need > 0 && s < sources.length) {
      const src = sources[s];
      const m = Math.min(need, round2(src.left_amount));
      if (m > 0) {
        await client.query(`UPDATE payment_allocations SET spent = spent + $1 WHERE id = $2`, [m, src.id]);
        await client.query(
          `INSERT INTO payment_allocations (payment_id, invoice_id, adjustment_id, invoice_number, amount, from_credit) VALUES ($1,$2,$3,$4,$5,true)`,
          [src.payment_id, bill.kind === 'invoice' ? bill.id : null, bill.kind === 'adjustment' ? bill.id : null, bill.number, m],
        );
        src.left_amount = round2(src.left_amount - m);
        need = round2(need - m);
      }
      if (src.left_amount <= 0) s += 1;
    }
    if (s >= sources.length) break;
  }
}

// An edit lowered an invoice's total below what was paid on it: the extra went to the customer's credit.
// The payments that paid it now hold that part as credit (newest first), so it is traced when it is spent.
export async function allocationsToCredit(client, invoiceId, amount) {
  let left = round2(amount);
  const { rows } = await client.query(
    `SELECT a.id, a.payment_id, a.amount, a.reversed FROM payment_allocations a JOIN customer_payments p ON p.id = a.payment_id
      WHERE a.invoice_id = $1 AND p.status = 'cleared' AND a.amount > a.reversed
      ORDER BY a.created_at DESC, a.id DESC FOR UPDATE OF a`,
    [invoiceId],
  );
  for (const a of rows) {
    if (left <= 0) break;
    const m = Math.min(left, round2(Number(a.amount) - Number(a.reversed)));
    await client.query(`UPDATE payment_allocations SET reversed = reversed + $1 WHERE id = $2`, [m, a.id]);
    await client.query(`INSERT INTO payment_allocations (payment_id, amount, to_credit) VALUES ($1,$2,true)`, [a.payment_id, m]);
    left = round2(left - m);
  }
}
export const useCustomerCredit = (client, customerId, invoiceId) => useCredit(client, 'customer', customerId, invoiceId);
// onlyThis: the credit pays this receiving and no other (a receiving saved by staff tied to a location)
export const useVendorCredit = (client, vendorId, receivingId, onlyThis = false) => useCredit(client, 'vendor', vendorId, receivingId, onlyThis);
