// Admin approvals for invoices that fail a sales rule (rules.js). Staff ask with
// POST /invoices/rule-approvals; an admin approves or declines here; the staff screen checks the
// request until it is decided, then saves the invoice with the approval's id (valid for
// Settings → Sales Rules → "approval valid for" minutes, for that exact invoice only).
import { Router } from 'express';
import { z } from 'zod';
import { query, tx } from '../db.js';
import { requireSuperAdmin } from '../auth.js';
import { h, ok, fail, validate, isUuid } from '../http.js';
import { salesRules } from '../rules.js';

const r = Router();

const out = (a) => ({
  id: a.id,
  customerId: a.customer_id,
  // a walk-in has no customer row: the name the request was made with is kept in its problems
  customerName: a.customer_name || (a.problems || []).map((p) => p.details?.customerName).find(Boolean) || '',
  rules: a.rules,
  problems: a.problems,
  draftTotal: Number(a.draft_total),
  status: a.status === 'approved' && a.valid_until && new Date(a.valid_until) < new Date() ? 'expired' : a.status,
  note: a.note,
  requestedBy: a.requested_by,
  requestedByName: a.requested_by_name || '',
  requestedAt: a.requested_at,
  decidedByName: a.decided_by_name || '',
  decidedAt: a.decided_at,
  decisionNote: a.decision_note,
  validUntil: a.valid_until,
  usedInvoiceId: a.used_invoice_id,
  editInvoiceId: a.invoice_id || null,
  editInvoiceNumber: a.edit_invoice_number || '',
});
const SELECT = `SELECT a.*, c.name AS customer_name, ei.invoice_number AS edit_invoice_number,
    trim(concat(u.first_name, ' ', u.last_name)) AS requested_by_name, trim(concat(d.first_name, ' ', d.last_name)) AS decided_by_name
  FROM rule_approvals a
  LEFT JOIN customers c ON c.id = a.customer_id
  LEFT JOIN users u ON u.id = a.requested_by
  LEFT JOIN users d ON d.id = a.decided_by
  LEFT JOIN invoices ei ON ei.id = a.invoice_id`;

// Admin: the requests (default: waiting for a decision), newest first.
r.get('/', requireSuperAdmin, h(async (req, res) => {
  const status = ['requested', 'approved', 'declined', 'used', 'all'].includes(req.query.status) ? req.query.status : 'requested';
  const { rows } = await query(
    `${SELECT} ${status === 'all' ? '' : 'WHERE a.status = $1'} ORDER BY a.requested_at DESC LIMIT 200`,
    status === 'all' ? [] : [status],
  );
  ok(res, rows.map(out));
}));

// The person who asked (or an admin): has it been decided?
r.get('/:id', h(async (req, res) => {
  if (!isUuid(req.params.id)) return fail(res, 404, 'Approval not found');
  const { rows } = await query(`${SELECT} WHERE a.id = $1`, [req.params.id]);
  const a = rows[0];
  if (!a || (req.user.user_type !== 1 && a.requested_by !== req.user.id)) return fail(res, 404, 'Approval not found');
  ok(res, out(a));
}));

const decideSchema = z.object({ approve: z.boolean(), note: z.string().trim().max(500).default('') });
r.post('/:id/decide', requireSuperAdmin, h(async (req, res) => {
  if (!isUuid(req.params.id)) return fail(res, 404, 'Approval not found');
  const b = validate(decideSchema, req.body, res);
  if (!b) return;
  const { approvalMinutes } = await salesRules();
  const result = await tx(async (client) => {
    const a = (await client.query(`SELECT * FROM rule_approvals WHERE id = $1 FOR UPDATE`, [req.params.id])).rows[0];
    if (!a) return { status: 404, message: 'Approval not found' };
    if (a.status !== 'requested') return { status: 409, message: `This request was already ${a.status === 'used' ? 'used' : a.status}` };
    await client.query(
      `UPDATE rule_approvals SET status = $1, decided_by = $2, decided_at = now(), decision_note = $3,
              valid_until = CASE WHEN $1 = 'approved' THEN now() + make_interval(mins => $4) END
        WHERE id = $5`,
      [b.approve ? 'approved' : 'declined', req.user.id, b.note, approvalMinutes, a.id],
    );
    return { ok: true };
  });
  if (!result.ok) return fail(res, result.status, result.message);
  const { rows } = await query(`${SELECT} WHERE a.id = $1`, [req.params.id]);
  ok(res, out(rows[0]), b.approve ? `Approved. It can be used for ${approvalMinutes} minutes.` : 'Declined');
}));

export default r;
