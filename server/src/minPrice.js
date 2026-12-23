// Minimum selling price (REQ-11). A product's minimum is its cost plus the profit it must make: its
// category's, in % of the cost or in $ on each unit, else the whole shop's (Settings → Minimum Profit),
// else none, which leaves the cost itself. A category set to 0 sells at cost whatever the shop's is.
// A matrix flavour uses its own cost and its own category.
// A line of an invoice or quotation priced below it needs one of:
//   the right   "Sell below minimum price" (or the admin): saves with a note
//   on the spot an approver signs on the staff member's screen with their login or approval PIN, and a note
//   later       the document is saved as Pending approval and waits for an approver (price_approvals)
// It is not a Settings mode like the credit limit and licences (rules.js): it always needs one of the three.
// Every sale let through is logged with the other sales rules (rules.js recordPass).
import crypto from 'node:crypto';
import bcrypt from 'bcryptjs';
import { z } from 'zod';
import { query, tx } from './db.js';
import { can, loadPermissions } from './auth.js';
import { seesCost } from './locationScope.js';
import { getSetting } from './settings.js';

// The shop's minimum profit: { kind: 'amount' | 'percent', value } with value null while none is set.
export const PROFIT_KINDS = ['amount', 'percent'];
export async function shopMinProfit(db = null) {
  const s = await getSetting('min_profit', db);
  const value = Number(s.value);
  const kind = PROFIT_KINDS.includes(s.kind) ? s.kind : 'amount';
  return { kind, value: s.value === null || s.value === undefined || !Number.isFinite(value) || value < 0 ? null : value };
}

const SHOP = (kind) => `coalesce((SELECT (value->>'value')::numeric FROM settings WHERE key = 'min_profit' AND value->>'kind' = '${kind}'), 0)`;
const OWN = `(c.min_margin_percent IS NOT NULL OR c.min_profit_amount IS NOT NULL)`;
// A product's minimum, over products `p` left joined to their category `c`.
export const MINIMUM_SQL = `round(
  p.cost * (1 + (CASE WHEN ${OWN} THEN coalesce(c.min_margin_percent, 0) ELSE ${SHOP('percent')} END) / 100)
  + (CASE WHEN ${OWN} THEN coalesce(c.min_profit_amount, 0) ELSE ${SHOP('amount')} END), 2)`;

// The profit a category's products must make, as { percent, amount }: its own, else the shop's.
export function profitOf(category, shop) {
  if (category && category.min_margin_percent != null) return { percent: Number(category.min_margin_percent), amount: 0 };
  if (category && category.min_profit_amount != null) return { percent: 0, amount: Number(category.min_profit_amount) };
  const value = shop.value ?? 0;
  return shop.kind === 'percent' ? { percent: value, amount: 0 } : { percent: 0, amount: value };
}
// Whether `to` asks less profit than `from` on a product that costs `cost`. Two of a kind compare as they
// are, so a cost still at 0 hides nothing; a % and a $ compare on the cost.
export function asksLess(from, to, cost) {
  if (!from.amount && !to.amount) return to.percent < from.percent;
  if (!from.percent && !to.percent) return to.amount < from.amount;
  const profit = (r) => Math.round(Number(cost) * r.percent + r.amount * 100);
  return profit(to) < profit(from);
}

// Which category a product sits in decides its minimum, so a move to a category with a lower margin takes
// what selling below the minimum takes: the right, or the admin. No margin, or no category, counts as 0.
export const LOWER_MARGIN_REFUSED = 'Only the admin or someone with "Sell below minimum price" can move a product to a category with a lower minimum margin';
export const mayLowerMargin = (req) => can(req, 'sell_below_minimum', 'view');
// Whether category `to` asks less profit than the one each product is in. `products`: [{ category_id, cost }].
export async function lowersMargin(db, products, to) {
  const ids = [...new Set([to, ...products.map((p) => p.category_id)].filter(Boolean))];
  const { rows } = await db.query(`SELECT id, min_margin_percent, min_profit_amount FROM categories WHERE id = ANY($1::uuid[])`, [ids]);
  const shop = await shopMinProfit(db);
  const of = (id) => profitOf(rows.find((c) => c.id === id), shop);
  return products.some((p) => asksLess(of(p.category_id), of(to), p.cost));
}

// The cost is the other half of the minimum, so lowering it on the product form, the matrix form or by
// import takes the same right. A raise is anyone's who edits products. A receiving saves the vendor's real
// price as the cost and is not asked (receivings.js).
export const LOWER_COST_REFUSED = 'Only the admin or someone with "Sell below minimum price" can lower a product\'s cost';
export const mayLowerCost = mayLowerMargin;
export const lowersCost = (stored, given) => Math.round(Number(given) * 100) < Math.round(Number(stored) * 100);

// All that staff without the right are told: never the cost or the minimum (REQ-11.06).
export const BELOW_MINIMUM = 'Below minimum price, needs approval';
const NEEDS_NOTE = 'Below the minimum price: add a note to save it';
const round2 = (n) => Math.round(n * 100) / 100;
const cents = (n) => Math.round(n * 100);
const amount = (n) => Number(n).toFixed(2);

// What the save sends once the popup is answered (web BelowMinimum.jsx).
export const belowMinimumField = z
  .object({
    note: z.string().trim().max(500).default(''),
    // save it as Pending approval
    pending: z.boolean().default(false),
    // an approver on this screen: their login and password, or themselves and their approval PIN
    approver: z
      .object({
        login: z.string().trim().toLowerCase().max(200).default(''),
        password: z.string().max(200).default(''),
        userId: z.string().uuid().optional().or(z.literal('')).or(z.null()).transform((v) => v || null),
        pin: z.string().trim().max(12).default(''),
      })
      .optional(),
  })
  .optional();

// What the customer pays for one unit of a line: its price less its discount.
const lineNet = (it) => {
  const gross = round2(Number(it.quantity) * Number(it.rate));
  return gross - Math.min(round2(Number(it.discount) || 0), gross);
};

// The lines priced below their minimum, as a sales-rule problem (rules.js), or null.
// `agreed`: lines already let through (the saved invoice being edited, the quotation being converted): a
// product keeps a price it had there, or a higher one, without asking again, for as many units as it had
// there. More units below the minimum than that ask again: a loss agreed on one unit is not agreed on a
// thousand.
export async function checkMinimumPrice(client, items, agreed = []) {
  const ids = [...new Set(items.map((it) => it.productId))];
  const { rows } = await client.query(
    `SELECT p.id, p.name, p.cost, ${MINIMUM_SQL} AS minimum
       FROM products p LEFT JOIN categories c ON c.id = p.category_id WHERE p.id = ANY($1::uuid[])`,
    [ids],
  );
  const byId = new Map(rows.map((p) => [p.id, p]));
  const passed = new Map(); // productId -> the lines it had there, as [{ unit, quantity }]
  for (const it of agreed || []) {
    const qty = Number(it.quantity) || 0;
    if (!qty) continue;
    if (!passed.has(it.productId)) passed.set(it.productId, []);
    passed.get(it.productId).push({ unit: lineNet(it) / qty, quantity: qty });
  }
  const unitOf = (it) => lineNet(it) / it.quantity;
  const isLow = (it) => byId.has(it.productId) && cents(lineNet(it)) < cents(Number(byId.get(it.productId).minimum) * it.quantity);
  const low = items.filter(isLow);
  // units of a product at `unit` or less: on this document now, and on the one already let through
  const unitsUpTo = (list, productId, unit) => list.filter((x) => x.productId === productId && x.unit <= unit + 1e-9).reduce((a, x) => a + x.quantity, 0);
  const now = low.map((it) => ({ productId: it.productId, unit: unitOf(it), quantity: it.quantity }));
  const lines = [];
  items.forEach((it, i) => {
    if (!isLow(it)) return;
    const p = byId.get(it.productId);
    const net = lineNet(it);
    const had = (passed.get(it.productId) || []).map((x) => ({ ...x, productId: it.productId }));
    const covered = unitsUpTo(had, it.productId, unitOf(it));
    if (covered > 0 && unitsUpTo(now, it.productId, unitOf(it)) <= covered + 1e-9) return;
    lines.push({
      line: i + 1, productId: p.id, product: p.name, quantity: it.quantity, price: round2(net / it.quantity),
      minimum: Number(p.minimum), cost: Number(p.cost),
    });
  });
  if (!lines.length) return null;
  const problem = { rule: 'min_price', mode: 'approval', title: 'Below minimum price', details: { lines } };
  return { ...problem, message: belowMinimumText(problem, true) };
}

// One line of text per problem, for the overrides report and the approvers' list.
export const belowMinimumText = (problem, withMinimum) =>
  (problem.details?.lines || [])
    .map((l) => `Line ${l.line} "${l.product}" at ${amount(l.price)}${withMinimum ? ` (minimum ${amount(l.minimum)})` : ''}`)
    .join(' · ');

// The problem as this user may see it: without "See cost prices" only which lines, never the numbers.
export function problemFor(req, problem) {
  if (seesCost(req)) return problem;
  return {
    rule: problem.rule, mode: problem.mode, title: BELOW_MINIMUM, message: '',
    details: { lines: problem.details.lines.map(({ line, productId, product }) => ({ line, productId, product })) },
  };
}

// ---- approval on the spot ---------------------------------------------------------------------------

// Guessing an approver's PIN or password from a staff screen. Tries are counted in the database, so every
// server process and browser tab shares them:
//   a staff member gets TRIES_PER_APPROVER on one approver and TRIES_PER_STAFF over all of them in
//   WINDOW_MINUTES (their own tries only, so one member can't lock an approver for the others);
//   an approver takes TRIES_PER_DAY wrong tries in 24 hours from everyone together, which keeps a
//   6-digit PIN out of reach of slow guessing. A run of wrong tries shows on the bell (reminders.js).
// A good sign-on lifts that staff member's 15-minute lock on the approver and nothing else: their wrong
// tries are marked cleared, and still count towards the approver's day and the bell. Deleting them gave a
// staff member a fresh round of guesses with every real approval.
// A login that does not exist is counted under what was typed, with the same limits, so the answer never
// tells a real login from a made-up one.
const WINDOW_MINUTES = 15;
export const TRIES_PER_APPROVER = 5;
const TRIES_PER_STAFF = 10;
const TRIES_PER_DAY = 15;
const TOO_MANY = `Too many wrong tries. Wait ${WINDOW_MINUTES} minutes, or save it as Pending approval.`;
const TOO_MANY_TODAY = 'Too many wrong tries on this approver today. Save it as Pending approval, or ask another approver.';
// one answer for a wrong login, a wrong PIN and someone who may not approve: it tells a guesser nothing
const NOT_APPROVED = "Wrong login or PIN, or that person can't approve a sale below the minimum";
// Compared for a login or PIN that is not there, at the cost of the real hash on that path (a password 12,
// a PIN 10), so the answer takes as long either way and its time does not tell whether a login exists.
const DUMMY_PASSWORD_HASH = bcrypt.hashSync('not-a-real-secret', 12);
const DUMMY_PIN_HASH = bcrypt.hashSync('not-a-real-secret', 10);

// Who a try was aimed at: the approver, or for a login that does not exist what was typed (hashed).
const targetKey = (target, typed) => (target ? target.id : `?${crypto.createHash('sha256').update(String(typed || '')).digest('hex')}`);

// Counts this try. Returns { refuse: message } when a limit is used up, else { id } of the row it wrote.
async function countTry(target, typed, staffId) {
  const key = targetKey(target, typed);
  return tx(async (client) => {
    // one at a time per target and per staff member, so tries sent together are each counted
    for (const lock of [key, staffId].sort()) await client.query(`SELECT pg_advisory_xact_lock(hashtext($1))`, [lock]);
    await client.query(`DELETE FROM approval_attempts WHERE created_at < now() - interval '7 days'`);
    const { rows } = await client.query(
      `SELECT count(*) FILTER (WHERE target_key = $1)::int AS today,
              count(*) FILTER (WHERE target_key = $1 AND attempted_by = $2 AND cleared_at IS NULL AND created_at > now() - make_interval(mins => $3))::int AS on_target,
              count(*) FILTER (WHERE attempted_by = $2 AND cleared_at IS NULL AND created_at > now() - make_interval(mins => $3))::int AS by_staff
         FROM approval_attempts
        WHERE created_at > now() - interval '24 hours' AND (target_key = $1 OR attempted_by = $2)`,
      [key, staffId, WINDOW_MINUTES],
    );
    if (rows[0].on_target >= TRIES_PER_APPROVER || rows[0].by_staff >= TRIES_PER_STAFF) return { refuse: TOO_MANY };
    if (rows[0].today >= TRIES_PER_DAY) return { refuse: TOO_MANY_TODAY };
    const { rows: made } = await client.query(
      `INSERT INTO approval_attempts (approver_id, attempted_by, target_key) VALUES ($1, $2, $3) RETURNING id`,
      [target?.id || null, staffId, key],
    );
    return { id: made[0].id };
  });
}

const USER_SQL = `SELECT u.*, coalesce(u.role_id::text = (SELECT value #>> '{}' FROM settings WHERE key = 'location_manager_role'), false) AS is_location_manager
  FROM users u`;
// Holds "Sell below minimum price" now: the admin, or an active role with it (never a Location Manager).
const mayApprove = async (user) => user.user_type === 1 || Boolean((await loadPermissions(user)).sell_below_minimum?.view);

// Who signed on the staff member's screen (`approver`: belowMinimumField's), checked before the save's
// transaction: hashing a password must not hold row locks. Returns { approver: { id } } or { refuse }.
// The staff member's own login passes only if they hold the right themselves.
export async function verifyApprover(req, approver) {
  const refuse = (status, message) => ({ refuse: { status, body: { success: false, message } } });
  const byPin = Boolean(approver.pin);
  let target = null;
  if (byPin && approver.userId) target = (await query(`${USER_SQL} WHERE u.id = $1`, [approver.userId])).rows[0];
  else if (!byPin && approver.login) {
    target = (await query(`${USER_SQL} WHERE ${approver.login.includes('@') ? 'lower(u.email) = $1' : 'lower(u.username) = $1'}`, [approver.login])).rows[0];
  }
  const counted = await countTry(target, byPin ? approver.userId : approver.login, req.user.id);
  if (counted.refuse) return refuse(429, counted.refuse);
  const hash = byPin ? target?.approval_pin_hash : target?.password_hash;
  const good = await bcrypt.compare(byPin ? approver.pin : approver.password, hash || (byPin ? DUMMY_PIN_HASH : DUMMY_PASSWORD_HASH));
  if (!target || !hash || !good || !target.status || !(await mayApprove(target))) return refuse(403, NOT_APPROVED);
  // this try was right, so it is no wrong try; the wrong ones before it stay, cleared
  await query(`DELETE FROM approval_attempts WHERE id = $1`, [counted.id]);
  await query(`UPDATE approval_attempts SET cleared_at = now() WHERE approver_id = $1 AND attempted_by = $2 AND cleared_at IS NULL`, [target.id, req.user.id]);
  return { approver: { id: target.id } };
}

// Active approvers who have set a PIN, for the popup's "Approver" list.
export async function pinApprovers() {
  const { rows } = await query(
    `SELECT u.id, trim(concat(u.first_name, ' ', u.last_name)) AS name FROM users u
      WHERE u.status AND u.approval_pin_hash IS NOT NULL
        AND (u.user_type = 1 OR (
          EXISTS (SELECT 1 FROM role_permissions rp JOIN roles r ON r.id = rp.role_id
                   WHERE rp.role_id = u.role_id AND r.status AND rp.module_slug = 'sell_below_minimum' AND rp.can_view)
          AND u.role_id::text IS DISTINCT FROM (SELECT value #>> '{}' FROM settings WHERE key = 'location_manager_role')))
      ORDER BY lower(u.first_name), lower(u.last_name)`,
  );
  return rows;
}

// Six digits at least: with TRIES_PER_DAY, guessing one takes longer than anyone stays unnoticed.
export const PIN_FORMAT = z.string().regex(/^\d{6,8}$/, 'Use 6 to 8 digits');
export const hashPin = (pin) => bcrypt.hash(pin, 10);

// ---- deciding a save --------------------------------------------------------------------------------

// Whether a document with `problem` (checkMinimumPrice) may be saved by this request. `b.belowMinimum`
// is what the popup sent; `approver` is verifyApprover's, when someone signed on the spot.
// Returns { pass } (null without a problem; else what recordPass logs), { pending: { note } } to save it
// as Pending approval, or { refuse: { status, body } }. `canHold`: false where it can't wait (an edit of a
// saved invoice, a quotation being converted).
export function resolveBelowMinimum(req, b, problem, { approver = null, canHold = true } = {}) {
  if (!problem) return { pass: null };
  const sent = b.belowMinimum || {};
  const holds = can(req, 'sell_below_minimum', 'view');
  const refuse = (message, extra = {}) => ({
    refuse: {
      status: 409,
      body: {
        success: false, message, problems: [problemFor(req, problem)],
        belowMinimum: { canSave: holds, canApproveOnSpot: !holds, canHold: !holds && canHold, ...extra },
      },
    },
  });
  if (holds || approver) {
    if (!sent.note) return refuse(holds ? NEEDS_NOTE : BELOW_MINIMUM, { needsNote: true });
    return {
      pass: { mode: 'approval', rules: ['min_price'], requestedBy: req.user.id, approvedBy: holds ? req.user.id : approver.id, approvalId: null, reason: sent.note },
    };
  }
  if (sent.pending && canHold) {
    if (!sent.note) return refuse(BELOW_MINIMUM, { needsNote: true });
    return { pending: { note: sent.note } };
  }
  return refuse(BELOW_MINIMUM);
}

// The approver named in the request, verified, when there is one and the user needs one.
export async function approverOf(req, b) {
  const given = b.belowMinimum?.approver;
  if (!given || can(req, 'sell_below_minimum', 'view')) return {};
  return verifyApprover(req, given);
}

// A document saved as Pending approval joins the approvers' list. `doc`: { invoiceId } or { quotationId }.
export async function holdForApproval(client, req, doc, { number, customerId, customerName, total, locationId = null, problem, note }) {
  await client.query(
    `INSERT INTO price_approvals (invoice_id, quotation_id, doc_number, customer_id, customer_name, total, location_id, problem, note, requested_by)
     VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10)`,
    [doc.invoiceId || null, doc.quotationId || null, number, customerId, customerName || '', total, locationId, JSON.stringify(problem), note, req.user.id],
  );
}

// The latest request on a document, for its page: where it stands, who asked and who decided.
export async function approvalOf(db, doc) {
  const { rows } = await db.query(
    `SELECT a.status, a.note, a.requested_at, a.decided_at, a.decision_note,
            trim(concat(u.first_name, ' ', u.last_name)) AS requested_by_name, trim(concat(d.first_name, ' ', d.last_name)) AS decided_by_name
       FROM price_approvals a LEFT JOIN users u ON u.id = a.requested_by LEFT JOIN users d ON d.id = a.decided_by
      WHERE ${doc.invoiceId ? 'a.invoice_id' : 'a.quotation_id'} = $1 ORDER BY a.requested_at DESC LIMIT 1`,
    [doc.invoiceId || doc.quotationId],
  );
  const a = rows[0];
  if (!a) return null;
  return {
    status: a.status, note: a.note, requestedAt: a.requested_at, requestedByName: a.requested_by_name || '',
    decidedAt: a.decided_at, decidedByName: a.decided_by_name || '', decisionNote: a.decision_note,
  };
}
