// Reminders for the bell in the top bar and the dashboard (REQ-13.06, 13.07). One list of plain items,
// { type, count, amount, text, link }, so each kind of reminder is added here and nowhere else. A user
// gets only the kinds their rights cover.
import { query } from './db.js';
import { can } from './auth.js';
import { getSetting } from './settings.js';
import { localDay, round2, chequeToDepositSql } from './balance.js';
import { ownLocation, seesCost } from './locationScope.js';
import { chequesDue } from './vendorCheques.js';

const cheques = (n) => `${n} cheque${n === 1 ? '' : 's'}`;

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
  return items;
}
