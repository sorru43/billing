// Reminders for the bell in the top bar and the dashboard (REQ-13.06, 13.07, REQ-18.08). One list of plain
// items, { type, count, text, link } and for money an amount, so each kind of reminder is added here and
// nowhere else. A user
// gets only the kinds their rights cover.
import { query } from './db.js';
import { can } from './auth.js';
import { getSetting } from './settings.js';
import { localDay, round2, chequeToDepositSql } from './balance.js';
import { ownLocation, seesCost } from './locationScope.js';
import { chequesDue } from './vendorCheques.js';

const cheques = (n) => `${n} cheque${n === 1 ? '' : 's'}`;

// Two-step transfers (REQ-18.08): transfers on their way to the user's location (every one in transit
// for staff not tied to a location) and, for the admin, short receipts to resolve. No amounts.
export async function transferNotices(req) {
  const own = ownLocation(req);
  const coming = (await query(
    `SELECT count(*)::int AS n, max(l.name) AS to_name FROM stock_transfers t JOIN locations l ON l.id = t.to_location_id
      WHERE t.status = 'dispatched' AND ($1::uuid IS NULL OR t.to_location_id = $1)`,
    [own],
  )).rows[0];
  const items = [];
  if (coming.n) {
    items.push({
      type: 'transfer_incoming',
      count: coming.n,
      text: own ? `${coming.n} transfer${coming.n === 1 ? '' : 's'} on the way to ${coming.to_name}` : `${coming.n} transfer${coming.n === 1 ? '' : 's'} in transit`,
      link: `/admin/transfers?status=dispatched${own ? `&to=${own}` : ''}`,
    });
  }
  if (req.user.user_type === 1) {
    const open = (await query(`SELECT count(*)::int AS n FROM stock_transfers WHERE discrepancy = 'open'`)).rows[0].n;
    if (open) {
      items.push({ type: 'transfer_discrepancy', count: open, text: `${open} short receipt${open === 1 ? '' : 's'} to resolve`, link: '/admin/transfers?status=discrepancy' });
    }
  }
  return items;
}

export async function remindersFor(req) {
  const items = [];
  // Cheques both ways, for the admin and roles with Payment clearance view.
  if (can(req, 'payment_clearance', 'view')) {
    const sym = (await getSetting('company')).currencySymbol || '$';
    const money = (n) => `${sym}${Number(n).toLocaleString('en-US', { minimumFractionDigits: 2, maximumFractionDigits: 2 })}`;
    // customers' cheques whose date has come and that are still pending: take them to the bank
    const mine = (await query(
      `SELECT count(*)::int AS count, coalesce(sum(p.amount), 0) AS amount FROM customer_payments p WHERE ${chequeToDepositSql('p', '$1')}`,
      [localDay()],
    )).rows[0];
    if (mine.count) {
      items.push({
        type: 'customer_cheques', count: mine.count, amount: round2(mine.amount),
        text: `${cheques(mine.count)} to deposit today (${money(mine.amount)})`, link: '/admin/payments/pending?toDeposit=1',
      });
    }
    // our cheques to vendors whose date has come and that have not cleared: the money must be in the
    // account. Vendor money, so only with "See cost prices" (routes/vendorCheques.js).
    const theirs = seesCost(req) ? await chequesDue(ownLocation(req)) : { count: 0 };
    if (theirs.count) {
      items.push({
        type: 'vendor_cheques', count: theirs.count, amount: theirs.amount,
        text: `${cheques(theirs.count)} (${money(theirs.amount)}) can be deposited today`, link: '/admin/vendor-cheques?due=1',
      });
    }
  }
  if (can(req, 'transfers', 'view')) items.push(...await transferNotices(req));
  return items;
}
