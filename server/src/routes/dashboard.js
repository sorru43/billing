import { Router } from 'express';
import { query } from '../db.js';
import { requirePerm, can } from '../auth.js';
import { visibleStatuses } from '../invoiceAccess.js';
import { h, ok } from '../http.js';
import { ALERT_SQL, LOCATION_ALERT_SQL, lowAnywhereSql, stockPerLocation } from '../stock.js';
import { salesRules } from '../rules.js';
import { localDay, WAITING_SQL } from '../balance.js';
import { stockScope, seesCost, ownLocation, stockedAtSql } from '../locationScope.js';
import { seesFullLists } from '../listSearch.js';
import { seesSalaries, NOT_SALARY_SQL } from '../expenses.js';
import { remindersFor } from '../reminders.js';

const r = Router();

r.get('/', requirePerm('dashboard', 'view'), h(async (req, res) => {
  const one = async (sql) => (await query(sql)).rows[0];
  const data = {};
  // Active products only. A user who sees one location (locationScope.js) gets the products stocked
  // there, with its count and its own alert level, else the product's. Stocked: it holds some (or is
  // below zero), or stock has moved there; a row that only carries a location's alert is not stock.
  // Everyone else counts a product as low when it is low at any location (REQ-16.01).
  const scope = await stockScope(req);
  const qty = scope ? 's.quantity' : 'p.quantity';
  const alert = scope ? LOCATION_ALERT_SQL : ALERT_SQL;
  const from = scope ? 'products p JOIN product_stock s ON s.product_id = p.id AND s.location_id = $1' : 'products p';
  const scopeParams = scope ? [scope.id] : [];
  const stocked = scope ? ` AND ${stockedAtSql('$1')}` : '';
  const low = scope ? `${qty} > 0 AND ${qty} <= ${alert}` : lowAnywhereSql();
  if (can(req, 'products', 'view')) {
    data.stockLocation = scope;
    const counts = (await query(`SELECT count(*)::int total,
        count(*) FILTER (WHERE ${qty} <= 0)::int out_of_stock,
        count(*) FILTER (WHERE ${low})::int low_stock
      FROM ${from} WHERE p.status${stocked}`, scopeParams)).rows[0];
    // stock value is at cost, so only with "See cost prices"; like the Inventory report it takes
    // turned-off products too, since their stock is still on the shelf. Each location's shelf counts on
    // its own, as on the Inventory page: a count below zero at one takes nothing off the stock at another.
    if (seesCost(req)) {
      const shelves = scope ? from : 'products p JOIN product_stock s ON s.product_id = p.id';
      counts.stock_value = (await query(`SELECT COALESCE(sum(GREATEST(s.quantity,0) * p.cost),0) v FROM ${shelves}`, scopeParams)).rows[0].v;
    }
    data.products = counts;
    const lowest = (await query(
      `SELECT p.id, p.name, ${qty} AS quantity, ${alert} AS alert_level FROM ${from}
        WHERE p.status AND ${low} ORDER BY ${qty}, p.name LIMIT 5`,
      scopeParams,
    )).rows;
    // a column per location beside the total (REQ-16.02); one location's staff get theirs alone
    const { locations, byProduct } = await stockPerLocation({ query }, lowest.map((p) => p.id), scope?.id);
    data.stockColumns = locations;
    data.lowStock = lowest.map((p) => ({ ...p, stock: byProduct.get(p.id).stock, low: byProduct.get(p.id).low }));
  }
  // The latest transfers: someone tied to a location sees those in or out of it (as in routes/transfers.js).
  if (can(req, 'transfers', 'view')) {
    const own = ownLocation(req);
    data.recentTransfers = (await query(
      `SELECT t.id, t.transfer_number, t.transfer_date, t.total_qty, t.status, f.name AS from_name, tl.name AS to_name
         FROM stock_transfers t JOIN locations f ON f.id = t.from_location_id JOIN locations tl ON tl.id = t.to_location_id
        ${own ? 'WHERE t.from_location_id = $1 OR t.to_location_id = $1' : ''}
        ORDER BY t.transfer_date DESC, t.created_at DESC LIMIT 5`,
      own ? [own] : [],
    )).rows.map((t) => ({
      id: t.id, transferNumber: t.transfer_number, transferDate: String(t.transfer_date).slice(0, 10), totalQty: t.total_qty,
      status: t.status, fromName: t.from_name, toName: t.to_name,
    }));
  }
  if (can(req, 'categories', 'view')) data.categories = (await one(`SELECT count(*)::int total FROM categories`)).total;
  // Sales figures and recent invoices are hidden from cashiers who can't open past invoices.
  // Only the invoices this role may see (Unpaid / Paid rows).
  if (can(req, 'invoices', 'view') && can(req, 'invoice_history', 'view')) {
    const statuses = visibleStatuses(req);
    data.invoices = (await query(`SELECT count(*)::int total, COALESCE(sum(total),0) amount,
        COALESCE(sum(total) FILTER (WHERE status='paid'),0) paid
      FROM invoices WHERE status = ANY($1::text[])`, [statuses])).rows[0];
    // the latest invoices are a list: search-only staff find theirs on the Invoices page
    if (seesFullLists(req)) {
      data.recentInvoices = (await query(
        `SELECT id, invoice_number, customer_name, total, status FROM invoices WHERE status = ANY($1::text[]) ORDER BY created_at DESC LIMIT 5`,
        [statuses],
      )).rows;
    }
  }
  // Cheques / wires waiting for the bank (Pending Payments).
  if (can(req, 'payment_clearance', 'view')) {
    data.pendingPayments = await one(`SELECT count(*)::int count, coalesce(sum(amount), 0) AS amount,
        count(*) FILTER (WHERE payment_method IN ('check', 'cheque'))::int cheques
      FROM customer_payments WHERE status ${WAITING_SQL}`);
  }
  // Cheques to take to the bank today and our cheques vendors may bank today (also on the bell).
  data.reminders = await remindersFor(req);
  // Expenses not paid by their due date (REQ-13.02). Salary entries only with Staff view, as in the list.
  const salaries = seesSalaries(req) ? '' : ` AND ${NOT_SALARY_SQL}`;
  if (can(req, 'expenses', 'view')) {
    const o = (await query(
      `SELECT count(*)::int AS count, coalesce(sum(e.amount), 0) AS amount FROM expenses e WHERE e.status = 'due' AND e.due_date < $1::date${salaries}`,
      [localDay()],
    )).rows[0];
    data.overdueExpenses = { count: o.count, amount: Number(o.amount) };
  }
  // The money totals (REQ-13.08): what is waiting to go out and to come in. Staff tied to a location get
  // what their location owes vendors, as on the Vendors page (no credit: that is the office's). What
  // vendors are owed is at cost, so it also needs "See cost prices", as the Vendors page does.
  if (can(req, 'dashboard_money', 'view')) {
    const own = ownLocation(req);
    const e = (await query(
      `SELECT count(*)::int AS count, coalesce(sum(e.amount), 0) AS amount FROM expenses e WHERE e.status = 'due'${salaries}`,
    )).rows[0];
    const v = !seesCost(req) ? null : (await query(
      `SELECT count(*) FILTER (WHERE t.owed > 0)::int AS vendors, coalesce(sum(t.owed), 0) AS amount
         FROM (SELECT greatest(0, sum(greatest(0, x.total - coalesce(x.paid_amount, 0))) - ${own ? '0' : 'coalesce(max(v.credit_balance), 0)'}) AS owed
                 FROM receivings x LEFT JOIN vendors v ON v.id = x.vendor_id
                WHERE x.status <> 'paid' ${own ? 'AND x.location_id = $1' : ''}
                GROUP BY coalesce(x.vendor_id, x.id)) t`,
      own ? [own] : [],
    )).rows[0];
    const c = (await query(
      `SELECT count(*)::int AS count, coalesce(sum(amount), 0) AS amount FROM customer_payments
        WHERE status ${WAITING_SQL} AND payment_method IN ('check', 'cheque')`,
    )).rows[0];
    data.money = {
      pendingExpenses: { count: e.count, amount: Number(e.amount) },
      ...(v ? { owedToVendors: { vendors: v.vendors, amount: Number(v.amount) } } : {}),
      customerCheques: { count: c.count, amount: Number(c.amount) },
    };
  }
  // Customer licences running out (or already out) within Settings → Sales Rules → expiry warning days.
  // One row per customer and licence type, judged by the newest licence of that type the customer holds
  // (a renewed licence hides the old one). Soonest to run out first, then the ones already expired
  // (most recent first); `total` / `expired` count them all, the list stops at 50.
  if (can(req, 'customers', 'view') || can(req, 'customer_licences', 'view') || can(req, 'customer_licences', 'edit')) {
    const { expiryWarningDays } = await salesRules();
    const day = localDay();
    const { rows } = await query(
      `WITH best AS (
         SELECT DISTINCT ON (cl.customer_id, cl.licence_type_id) cl.customer_id, cl.licence_type_id, cl.licence_number, cl.expiry_date
           FROM customer_licences cl
          ORDER BY cl.customer_id, cl.licence_type_id, cl.expiry_date DESC NULLS FIRST
       )
       SELECT b.customer_id, c.name AS customer_name, lt.name AS licence_type, b.licence_number, b.expiry_date,
              b.expiry_date < $1::date AS expired,
              count(*) OVER () AS total, count(*) FILTER (WHERE b.expiry_date < $1::date) OVER () AS expired_total
         FROM best b JOIN customers c ON c.id = b.customer_id JOIN licence_types lt ON lt.id = b.licence_type_id AND lt.status
        WHERE b.expiry_date IS NOT NULL AND b.expiry_date <= $1::date + $2::int
        ORDER BY (b.expiry_date < $1::date), CASE WHEN b.expiry_date >= $1::date THEN b.expiry_date END, b.expiry_date DESC, lower(c.name)
        LIMIT 50`,
      [day, expiryWarningDays],
    );
    data.licencesExpiring = {
      days: expiryWarningDays,
      total: Number(rows[0]?.total) || 0,
      expired: Number(rows[0]?.expired_total) || 0,
      list: rows.map((l) => ({
        customerId: l.customer_id, customerName: l.customer_name, licenceType: l.licence_type, licenceNumber: l.licence_number,
        expiryDate: String(l.expiry_date).slice(0, 10), expired: l.expired,
        daysLeft: Math.round((Date.parse(String(l.expiry_date).slice(0, 10)) - Date.parse(day)) / 86400000),
      })),
    };
  }
  if (can(req, 'users', 'view')) {
    // someone tied to a location counts the staff tied there, as GET /users lists them
    const own = ownLocation(req);
    data.users = (await query(`SELECT count(*)::int total FROM users WHERE user_type = 2 ${own ? 'AND location_id = $1' : ''}`, own ? [own] : [])).rows[0].total;
  }
  ok(res, data);
}));

export default r;
