import { Router } from 'express';
import { query } from '../db.js';
import { requirePerm, can } from '../auth.js';
import { visibleStatuses } from '../invoiceAccess.js';
import { h, ok } from '../http.js';
import { ALERT_SQL } from '../stock.js';

const r = Router();

r.get('/', requirePerm('dashboard', 'view'), h(async (req, res) => {
  const one = async (sql) => (await query(sql)).rows[0];
  const data = {};
  if (can(req, 'products', 'view')) {
    data.products = await one(`SELECT count(*)::int total,
        count(*) FILTER (WHERE quantity <= 0)::int out_of_stock,
        count(*) FILTER (WHERE quantity > 0 AND quantity <= ${ALERT_SQL})::int low_stock,
        COALESCE(sum(GREATEST(quantity,0) * cost),0) stock_value
      FROM products p`);
    data.lowStock = (await query(`SELECT p.id, p.name, p.quantity, ${ALERT_SQL} AS alert_level FROM products p WHERE p.quantity <= ${ALERT_SQL} ORDER BY p.quantity, p.name LIMIT 5`)).rows;
  }
  if (can(req, 'categories', 'view')) data.categories = (await one(`SELECT count(*)::int total FROM categories`)).total;
  // Sales figures and recent invoices are hidden from cashiers who can't open past invoices.
  // Only the invoices this role may see (Unpaid / Paid rows).
  if (can(req, 'invoices', 'view') && can(req, 'invoice_history', 'view')) {
    const statuses = visibleStatuses(req);
    data.invoices = (await query(`SELECT count(*)::int total, COALESCE(sum(total),0) amount,
        COALESCE(sum(total) FILTER (WHERE status='paid'),0) paid
      FROM invoices WHERE status = ANY($1::text[])`, [statuses])).rows[0];
    data.recentInvoices = (await query(
      `SELECT id, invoice_number, customer_name, total, status FROM invoices WHERE status = ANY($1::text[]) ORDER BY created_at DESC LIMIT 5`,
      [statuses],
    )).rows;
  }
  // Cheques / wires waiting for the bank (Pending Payments).
  if (can(req, 'payment_clearance', 'view')) {
    data.pendingPayments = await one(`SELECT count(*)::int count, coalesce(sum(amount), 0) AS amount,
        count(*) FILTER (WHERE payment_method IN ('check', 'cheque'))::int cheques
      FROM customer_payments WHERE status = 'pending'`);
  }
  if (can(req, 'users', 'view')) data.users = (await one(`SELECT count(*)::int total FROM users WHERE user_type=2`)).total;
  ok(res, data);
}));

export default r;
