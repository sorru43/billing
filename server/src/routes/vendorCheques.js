import { Router } from 'express';
import { z } from 'zod';
import { tx } from '../db.js';
import { requirePerm } from '../auth.js';
import { localDay } from '../balance.js';
import { ownLocation, seesCost } from '../locationScope.js';
import { h, ok, fail, validate, paging, pagination, isUuid, isoDate, likeEscape } from '../http.js';
import { VENDOR_CHEQUE_STATUSES, listCheques, chequesDue, chequeWithLog, setChequeStatus, statusMessage } from '../vendorCheques.js';

// Vendor Cheques: the cheques we gave vendors, with their status (vendorCheques.js). The list and the
// reminder need "Payment clearance" view, a status change needs its edit, as for customers' cheques
// (REQ-13.09). Staff tied to a location get the cheques that paid their location's receivings only.
// A cheque is what a receiving cost, so all of it also needs "See cost prices", as paying a vendor does.
const r = Router();
r.use((req, res, next) => (seesCost(req) ? next() : fail(res, 403, 'Only staff who see cost prices can see cheques to vendors')));

r.get('/', requirePerm('payment_clearance', 'view'), h(async (req, res) => {
  const { limit, page, offset, search } = paging(req);
  const own = ownLocation(req);
  const status = req.query.status === 'all' ? '' : VENDOR_CHEQUE_STATUSES.includes(req.query.status) ? req.query.status : 'waiting';
  const list = await listCheques({
    status,
    due: req.query.due === '1',
    vendorId: isUuid(req.query.vendorId) ? req.query.vendorId : null,
    search: search ? likeEscape(search) : '',
    own,
  }, { limit, offset });
  ok(res, { cheques: list.cheques, pagination: pagination(list.total, page, limit), totalAmount: list.amount, dueToday: await chequesDue(own) });
}));

r.get('/:id', requirePerm('payment_clearance', 'view'), h(async (req, res) => {
  const cheque = isUuid(req.params.id) ? await chequeWithLog(req.params.id, ownLocation(req)) : null;
  if (!cheque) return fail(res, 404, 'Cheque not found');
  ok(res, cheque);
}));

const statusSchema = z.object({
  status: z.enum(VENDOR_CHEQUE_STATUSES, { message: 'Choose Pending, Deposited, Cleared, Bounced or Cancelled' }),
  date: isoDate.optional().or(z.literal('')).transform((v) => v || localDay()),
  note: z.string().trim().max(500).default(''),
});

r.post('/:id/status', requirePerm('payment_clearance', 'edit'), h(async (req, res) => {
  if (!isUuid(req.params.id)) return fail(res, 404, 'Cheque not found');
  const b = validate(statusSchema, req.body, res);
  if (!b) return;
  const result = await tx((client) => setChequeStatus(client, req.params.id, {
    to: b.status, date: b.date, note: b.note, userId: req.user.id, isAdmin: req.user.user_type === 1, own: ownLocation(req),
  }));
  if (result.error) return fail(res, result.status, result.error);
  ok(res, {
    id: result.payment.id, paymentNumber: result.payment.payment_number, from: result.from, status: result.payment.status,
    reopened: result.reopened, creditTaken: result.creditTaken, notRestored: result.notRestored,
  }, statusMessage(result));
}));

export default r;
