import { Router } from 'express';
import { z } from 'zod';
import { requirePerm } from '../auth.js';
import { h, ok, fail, validate, isoDate, isUuid } from '../http.js';
import { getSetting } from '../settings.js';
import { localDay } from '../balance.js';
import {
  KINDS, PLACEHOLDERS, TEMPLATES, IDLE_DAY_CHOICES, thisMonth, recipients, compose, queueMessages, batches, batchMessages, unknownPlaceholders,
} from '../customerMessages.js';

// Customer Messages (REQ-21): customerMessages.js.
const r = Router();

const who = {
  kind: z.enum(KINDS, { message: 'Choose which message to send' }),
  asOf: isoDate.optional(),
  idleDays: z.coerce.number().int('Enter whole days').min(1, 'Enter at least 1 day').max(3650, 'Enter 3650 days or fewer').optional(),
  month: z.string().regex(/^\d{4}-(0[1-9]|1[0-2])$/, 'Choose a month').optional(),
};
const notLater = [(m) => !m.month || m.month <= thisMonth(), { path: ['month'], message: 'The month cannot be after this one' }];
const whoSchema = z.object(who)
  .refine((m) => !m.asOf || m.asOf <= localDay(), { path: ['asOf'], message: 'The date cannot be after today' })
  .refine((m) => m.kind !== 'come_back' || m.idleDays, { path: ['idleDays'], message: 'Enter how many days without buying' })
  .refine(...notLater);

const placeholdersOk = (s) => !unknownPlaceholders(s).length;
const placeholderMessage = (s) => `${unknownPlaceholders(s).join(', ')} is not one of ${PLACEHOLDERS.map((p) => `{${p}}`).join(', ')}`;
const messageSchema = z.object({
  ...who,
  subject: z.string().trim().min(1, 'Enter a subject').max(200, 'Keep the subject to 200 characters'),
  body: z.string().trim().min(1, 'Write the message').max(5000, 'Keep the message to 5000 characters'),
  customerIds: z.array(z.string().uuid()).max(10000).optional(),
  all: z.boolean().optional(),
})
  .refine((m) => !m.asOf || m.asOf <= localDay(), { path: ['asOf'], message: 'The date cannot be after today' })
  .refine((m) => m.kind !== 'come_back' || m.idleDays, { path: ['idleDays'], message: 'Enter how many days without buying' })
  .refine(...notLater)
  .superRefine((m, ctx) => {
    if (!placeholdersOk(m.subject)) ctx.addIssue({ code: 'custom', path: ['subject'], message: placeholderMessage(m.subject) });
    if (!placeholdersOk(m.body)) ctx.addIssue({ code: 'custom', path: ['body'], message: placeholderMessage(m.body) });
    if (m.kind === 'balance' && !m.body.includes('{balance}')) {
      ctx.addIssue({ code: 'custom', path: ['body'], message: 'Keep {balance} in the message: it is where each customer\'s amount goes' });
    }
    if (m.kind === 'monthly' && !m.body.includes('{breakdown}')) {
      ctx.addIssue({ code: 'custom', path: ['body'], message: 'Keep {breakdown} in the message: it is where each customer\'s bills and payments go' });
    }
  });

r.get('/templates', requirePerm('customer_messages', 'view'), h(async (req, res) => {
  // the last 12 months, this one first
  const months = Array.from({ length: 12 }, (_, i) => {
    const d = new Date(`${thisMonth()}-01T00:00:00Z`);
    d.setUTCMonth(d.getUTCMonth() - i);
    return d.toISOString().slice(0, 7);
  });
  ok(res, { templates: TEMPLATES, placeholders: PLACEHOLDERS, idleDayChoices: IDLE_DAY_CHOICES, today: localDay(), months });
}));

// Every active customer, and whether this message would go to them (and why not).
r.get('/recipients', requirePerm('customer_messages', 'view'), h(async (req, res) => {
  const q = validate(whoSchema, req.query, res);
  if (!q) return;
  const list = await recipients(q);
  ok(res, { customers: list, sendable: list.filter((c) => c.sendable).length });
}));

// What one customer would get (the first one it goes to, when none is named).
r.post('/preview', requirePerm('customer_messages', 'view'), h(async (req, res) => {
  const b = validate(messageSchema, req.body, res);
  if (!b) return;
  const list = (await recipients(b)).filter((c) => c.sendable);
  const id = isUuid(req.body.customerId) ? req.body.customerId : null;
  const customer = (id && list.find((c) => c.id === id)) || list.find((c) => !b.customerIds || b.customerIds.includes(c.id));
  if (!customer) return ok(res, null, 'No customer gets this message');
  ok(res, { customer: { id: customer.id, name: customer.name, email: customer.email }, ...compose(customer, b, await getSetting('company')) });
}));

r.post('/', requirePerm('customer_messages', 'create'), h(async (req, res) => {
  const b = validate(messageSchema, req.body, res);
  if (!b) return;
  if (!b.all && !b.customerIds?.length) return fail(res, 422, 'Choose who gets the message', { customerIds: 'Tick at least one customer, or send to all' });
  const done = await queueMessages(b, b.all ? null : b.customerIds, req.user.id);
  if (!done.queued) {
    return fail(res, 422, done.left.length ? `No email sent: ${done.left.map((c) => `${c.name} (${c.reason.toLowerCase()})`).join(', ')}` : 'No customer gets this message');
  }
  const n = done.queued;
  const leftOut = done.left.length ? `. Not sent to ${done.left.length}: ${done.left.slice(0, 5).map((c) => `${c.name} (${c.reason.toLowerCase()})`).join(', ')}${done.left.length > 5 ? ', …' : ''}` : '';
  ok(res, done, `${n} email${n === 1 ? '' : 's'} on the way${leftOut}`, 201);
}));

r.get('/batches', requirePerm('customer_messages', 'view'), h(async (req, res) => {
  ok(res, { batches: await batches() });
}));

r.get('/batches/:id', requirePerm('customer_messages', 'view'), h(async (req, res) => {
  if (!isUuid(req.params.id)) return fail(res, 404, 'Not found');
  ok(res, { messages: await batchMessages(req.params.id) });
}));

export default r;
