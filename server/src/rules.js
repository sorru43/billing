// Sales rules (Module 3 credit limit; Module 4 licences will join): checks an invoice must pass before it
// is saved, and what happens when one fails, per Settings → Sales Rules:
//   block     nobody can save it (change the limit, or the invoice)
//   warn      anyone can save it once they have seen the warning (the request says acknowledge: [rule])
//   approval  an admin saves it with a reason (override); staff ask an admin (rule_approvals) and save
//             with the approval's id once it is approved. An approval is for one exact invoice: the
//             customer, lines, quantities and prices (draftHash) must not change after it is asked for.
// Every invoice let through a failed check is logged (rule_overrides_log).
//
// The checks run inside the invoice transaction, after the totals are worked out and before anything is
// written: a refused invoice changes nothing.
import crypto from 'node:crypto';
import { getSetting } from './settings.js';

export const RULE_MODES = ['block', 'warn', 'approval'];
export const CREDIT_LIMIT_TYPES = ['none', 'invoice_count', 'amount'];
export const RULE_NAMES = { credit_limit: 'Credit limit' };
const round2 = (n) => Math.round(n * 100) / 100;
const money = (n) => `$${round2(n).toLocaleString('en-US', { minimumFractionDigits: 2, maximumFractionDigits: 2 })}`;

// Settings → Sales Rules.
export async function salesRules() {
  const s = (await getSetting('sales_rules')) || {};
  const minutes = Number(s.approvalMinutes);
  return {
    creditLimitMode: RULE_MODES.includes(s.creditLimitMode) ? s.creditLimitMode : 'approval',
    approvalMinutes: Number.isInteger(minutes) && minutes >= 5 && minutes <= 1440 ? minutes : 60,
  };
}

// A customer's credit: the limit and what counts against it. `excludeInvoiceId`: an invoice being edited
// (its old amount is replaced by the new one). Outstanding is worked out as on the customer screen:
// what open invoices and charges still owe, less credit notes and the credit balance. A pending cheque
// does not count as paid until it clears.
export async function creditStatus(db, customerId, { excludeInvoiceId = null } = {}) {
  const { rows } = await db.query(
    `SELECT c.id, c.name, c.credit_limit_type, c.credit_limit_value, c.credit_balance,
       -- open = still owes something (a $0 invoice is saved as unpaid but owes nothing)
       (SELECT count(*)::int FROM invoices i WHERE i.customer_id = c.id AND i.status <> 'paid' AND i.total - coalesce(i.paid_amount, 0) > 0
         AND i.id IS DISTINCT FROM $2::uuid) AS open_count,
       (SELECT count(DISTINCT p.invoice_id)::int FROM customer_payments p JOIN invoices i ON i.id = p.invoice_id
         WHERE i.customer_id = c.id AND p.status = 'pending' AND i.status <> 'paid' AND i.total - coalesce(i.paid_amount, 0) > 0
           AND i.id IS DISTINCT FROM $2::uuid) AS pending_open,
       (SELECT coalesce(sum(i.total - coalesce(i.paid_amount, 0)), 0) FROM invoices i
         WHERE i.customer_id = c.id AND i.status <> 'paid' AND i.id IS DISTINCT FROM $2::uuid) AS inv_owed,
       (SELECT coalesce(sum(a.amount - a.paid_amount), 0) FROM customer_adjustments a WHERE a.customer_id = c.id AND a.status <> 'paid') AS adj_owed,
       (SELECT coalesce(sum(total), 0) FROM returns rt WHERE rt.customer_id = c.id AND rt.settlement = 'credit' AND NOT rt.applied) AS credits
     FROM customers c WHERE c.id = $1`,
    [customerId, excludeInvoiceId],
  );
  if (!rows.length) return null;
  const c = rows[0];
  const type = CREDIT_LIMIT_TYPES.includes(c.credit_limit_type) ? c.credit_limit_type : 'none';
  const limit = type === 'none' || c.credit_limit_value == null ? null : Number(c.credit_limit_value);
  const creditBalance = round2(Number(c.credit_balance) || 0);
  const outstanding = round2(Number(c.inv_owed) + Number(c.adj_owed) - Number(c.credits) - creditBalance);
  const used = type === 'invoice_count' ? c.open_count : outstanding;
  return {
    customerId: c.id,
    customerName: c.name,
    type,
    limit,
    openCount: c.open_count,
    pendingOpenCount: c.pending_open,
    outstanding,
    creditBalance,
    usedPercent: limit > 0 ? Math.round((Math.max(0, used) / limit) * 1000) / 10 : null,
  };
}

// The credit-limit problem for an invoice that leaves `newOwed` owing (its total less what is paid now in
// cleared money), or null. An invoice that adds nothing to what the customer owes never fails.
export async function checkCreditLimit(db, { customerId, newOwed, excludeInvoiceId = null, mode }) {
  if (!customerId || !(newOwed > 0)) return null;
  const st = await creditStatus(db, customerId, { excludeInvoiceId });
  if (!st || st.type === 'none' || !(st.limit > 0)) return null;
  const details = {
    customerName: st.customerName, type: st.type, limit: st.limit, outstanding: st.outstanding,
    openCount: st.openCount, pendingOpenCount: st.pendingOpenCount, thisInvoice: round2(newOwed),
  };
  if (st.type === 'invoice_count') {
    // the customer's credit balance may pay this invoice in full: then it does not stay open
    if (round2(newOwed - Math.max(0, st.creditBalance)) <= 0) return null;
    if (st.openCount + 1 <= st.limit) return null;
    return {
      rule: 'credit_limit',
      mode,
      title: `Credit limit reached – ${st.customerName}`,
      message: `${st.customerName} already has ${st.openCount} open invoice${st.openCount === 1 ? '' : 's'}; the limit is ${st.limit}.`,
      details: { ...details, overBy: st.openCount + 1 - st.limit },
    };
  }
  const after = round2(st.outstanding + newOwed);
  if (after <= st.limit) return null;
  const overBy = round2(after - st.limit);
  return {
    rule: 'credit_limit',
    mode,
    title: `Credit limit reached – ${st.customerName}`,
    message: `Limit ${money(st.limit)} · Outstanding ${money(st.outstanding)} · This invoice ${money(newOwed)} · Over by ${money(overBy)}`,
    details: { ...details, overBy },
  };
}

// All the checks for an invoice. `newOwed`: what it leaves owing; `owedBefore`: for an edit, what it owed
// before (an edit is checked only when it owes more than before). `rules`: salesRules(), loaded by the
// caller BEFORE its transaction: reading settings from the pool while a transaction holds a connection can
// starve the pool under load (every request then hangs).
export async function checkInvoiceRules(db, { customerId, newOwed, owedBefore = null, excludeInvoiceId = null, rules }) {
  if (!rules) throw new Error('checkInvoiceRules needs the sales rules (load them before the transaction)');
  const problems = [];
  if (owedBefore == null || newOwed > owedBefore) {
    const credit = await checkCreditLimit(db, { customerId, newOwed, excludeInvoiceId, mode: rules.creditLimitMode });
    if (credit) problems.push(credit);
  }
  return problems;
}

// The exact invoice an approval is for: customer, the invoice being edited (if any), what it leaves owing
// (so the payment can't change after the admin saw the numbers), every line's product, quantity, price,
// discount and tax rate.
export function draftHash(customerId, items, invoiceId = null, owed = 0) {
  const key = JSON.stringify([
    customerId || null,
    invoiceId || null,
    round2(Number(owed) || 0),
    items.map((it) => [it.productId, Number(it.quantity), round2(Number(it.rate) || 0), round2(Number(it.discount) || 0), Number(it.taxRate) || 0]),
  ]);
  return crypto.createHash('sha256').update(key).digest('hex');
}

// Decide whether an invoice with `problems` may be saved. Returns { pass } (pass is null when there were
// no problems) or { refuse: { status, body } }. Uses (and locks) the approval row when one is given.
export async function resolveProblems(client, req, b, problems, { customerId, hash }) {
  if (!problems.length) return { pass: null };
  const isAdmin = req.user?.user_type === 1;
  const refuse = (message, extra = {}) => ({
    refuse: { status: 409, body: { success: false, message, problems, ...extra } },
  });
  if (problems.some((p) => p.mode === 'block')) {
    return refuse(`${problems.find((p) => p.mode === 'block').title}. This invoice can't be saved: change the invoice or the customer's limit.`, { blocked: true });
  }
  const approval = problems.filter((p) => p.mode === 'approval');
  const warn = problems.filter((p) => p.mode === 'warn');
  const pass = {
    mode: approval.length ? 'approval' : 'warn',
    rules: problems.map((p) => p.rule),
    requestedBy: req.user.id,
    approvedBy: null,
    approvalId: null,
    reason: '',
  };
  if (approval.length) {
    const overrideRules = new Set(b.override?.rules || []);
    if (isAdmin && b.override && approval.every((p) => overrideRules.has(p.rule))) {
      const reason = String(b.override.reason || '').trim();
      if (!reason) return refuse('Give a reason to approve this invoice.', { canOverride: true, needsReason: true });
      pass.approvedBy = req.user.id;
      pass.reason = reason;
    } else if (b.approvalId) {
      const { rows } = await client.query(`SELECT * FROM rule_approvals WHERE id = $1 FOR UPDATE`, [b.approvalId]);
      const a = rows[0];
      const why = !a ? 'not found'
        : a.status === 'used' ? 'already used for an invoice'
          : a.status !== 'approved' ? (a.status === 'declined' ? 'declined' : 'not approved yet')
            : new Date(a.valid_until) < new Date() ? 'expired'
              : a.requested_by !== req.user.id ? 'for someone else (only the person who asked can use it)'
                : a.customer_id !== customerId || a.draft_hash !== hash ? 'for a different invoice (the customer, lines, quantities, prices or payment changed)'
                  : !approval.every((p) => a.rules.includes(p.rule)) ? 'for a different check'
                    : '';
      if (why) return refuse(`The admin approval is ${why}. Ask for a new approval.`, { canRequestApproval: !isAdmin, canOverride: isAdmin, approvalProblem: why });
      pass.approvedBy = a.decided_by;
      pass.requestedBy = a.requested_by;
      pass.approvalId = a.id;
      pass.reason = [a.note, a.decision_note].filter(Boolean).join(' / ');
    } else {
      return refuse(`${approval[0].title}. ${isAdmin ? 'Approve it with a reason to save it.' : 'An admin has to approve this invoice.'}`, {
        canRequestApproval: !isAdmin,
        canOverride: isAdmin,
      });
    }
  }
  const acknowledged = new Set(b.acknowledge || []);
  if (warn.some((p) => !acknowledged.has(p.rule))) {
    return refuse(`${warn[0].title}. Confirm to save it anyway.`, { needsAcknowledge: true, canOverride: isAdmin && approval.length > 0 });
  }
  return { pass };
}

// After the invoice is saved: log the pass-through and use up the approval.
export async function recordPass(client, pass, { invoiceId, invoiceNumber, customerId, customerName, problems }) {
  if (!pass) return;
  await client.query(
    `INSERT INTO rule_overrides_log (invoice_id, invoice_number, customer_id, customer_name, rules, problems, mode, approved_by, requested_by, approval_id, reason)
     VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11)`,
    [invoiceId, invoiceNumber, customerId, customerName || '', pass.rules, JSON.stringify(problems), pass.mode, pass.approvedBy, pass.requestedBy,
      pass.approvalId, pass.reason],
  );
  if (pass.approvalId) {
    await client.query(`UPDATE rule_approvals SET status = 'used', used_invoice_id = $1 WHERE id = $2`, [invoiceId, pass.approvalId]);
  }
}
