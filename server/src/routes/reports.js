import { Router } from 'express';
import { z } from 'zod';
import { query } from '../db.js';
import { requirePerm, can } from '../auth.js';
import { REPORT_SLUGS, MONEY_MODULES, NO_MONEY } from '../modules.js';
import { h, ok, fail, validate, isoDate, isIsoDate, isUuid, likeEscape, BAD_DATE, blankUuid, conditions } from '../http.js';
import { getSetting } from '../settings.js';
import { ALERT_SQL, LOCATION_ALERT_SQL, MOVE_REASONS, REASON_NAMES, lowAnywhereSql, stockPerLocation } from '../stock.js';
import { reportPdf, toCsv, PRICE_LEVELS } from '../pdf.js';
import { sendMail } from '../mailer.js';
import { RETURN_SUMS } from '../returnMoney.js';
import { localDay, WAITING_SQL } from '../balance.js';
import { dayStart, storeDate } from '../storeDay.js';
import { stockScope, ownLocation, seesPrices, seesCost, stockedAtSql, NO_LOCATION } from '../locationScope.js';
import { seesSalaries, NOT_SALARY_SQL, METHOD_NAMES } from '../expenses.js';
import { RULE_NAMES } from '../rules.js';
import { belowMinimumText } from '../minPrice.js';
import { pricesPerLocation } from '../locationPrices.js';
import { activeUserOptions } from './users.js';
import { TRANSFER_STATUSES, TRANSFER_STATUS_NAMES } from './transfers.js';

// Reports are generated in memory, emailed as PDF + CSV, and discarded.
// Nothing about a report (contents, file, or history) is stored.
const r = Router();

export const REPORT_TYPES = {
  sales: 'Sales Report',
  unpaid: 'Unpaid Invoices Report',
  paid: 'Paid Invoices Report',
  inventory: 'Inventory Report',
  'low-stock': 'Low Stock Report',
  'out-of-stock': 'Out of Stock Report',
  'price-list': 'Price List',
  cheques: 'Cheque Register',
  overrides: 'Sales Rule Overrides',
  expenses: 'Expense Report',
  salaries: 'Salary Report',
  profit: 'Profit Snapshot',
  'stock-movement': 'Stock Movement Report',
  transfers: 'Transfer Report',
};

const schema = z.object({
  type: z.enum(Object.keys(REPORT_TYPES)),
  to: z.string().trim().toLowerCase().email('Enter a valid email').max(200),
  from: isoDate.optional().or(z.literal('')),
  until: isoDate.optional().or(z.literal('')),
  categoryId: blankUuid,
  // Inventory / Low / Out of stock: that location's quantities. Stock movement: movements there.
  locationId: blankUuid,
  // Stock movement report
  product: z.string().trim().max(100).optional().default(''),
  reason: z.enum(MOVE_REASONS).optional().or(z.literal('')),
  userId: blankUuid,
  // Transfer report ("from" / "until" are the dates, "to" the email)
  fromLocationId: blankUuid,
  toLocationId: blankUuid,
  status: z.enum(TRANSFER_STATUSES).optional().or(z.literal('')),
  // blank = each product's own low stock alert level
  threshold: z.preprocess((v) => (v === '' || v == null ? null : v), z.coerce.number().int().min(0).max(1e6).nullable()).default(null),
});

// The report options without the recipient: what GET /view takes.
const viewSchema = schema.omit({ to: true });

// Each report has its own role permission (modules.js): View = see it on screen, create = Send by Email.
// Salary amounts also need Staff view; the profit snapshot is the owner's (admins only).
// A Location Manager holds no money report (modules.js MONEY_MODULES, dropped by auth.js loadPermissions),
// so they get the stock reports, and are told why for the others.
const mayReport = (req, type, action) => can(req, REPORT_SLUGS[type], action) && (type !== 'salaries' || seesSalaries(req));
const refused = (req, type, verb) =>
  (req.user.is_location_manager === true && MONEY_MODULES.includes(REPORT_SLUGS[type]) ? NO_MONEY : `Your role can't ${verb} the ${REPORT_TYPES[type]}`);

const n2 = (n) => Number(n || 0).toLocaleString('en-US', { minimumFractionDigits: 2, maximumFractionDigits: 2 });
const r2 = (n) => Math.round(Number(n) * 100) / 100;

// Sales records for a period, each with what its returns did (returnMoney.js). Returns count against
// the invoice they were made on, whatever day the goods came back.
//   returned: value of the goods that came back
//   money:    what was really received and kept: the paid amount without the part that was a credit
//             return (goods, not money), minus cash refunded
async function salesRows(where, params, order) {
  const { rows } = await query(
    `SELECT csr.*, inv.id AS active_invoice_id, inv.price_level,
            coalesce(rt.returned, 0) AS returned, coalesce(rt.credited, 0) AS credited, coalesce(rt.refunded, 0) AS refunded,
            coalesce(pp.pending, 0) AS pending
       FROM customer_sales_records csr
       LEFT JOIN invoices inv ON inv.id = csr.invoice_id OR (csr.invoice_id IS NULL AND inv.invoice_number = csr.invoice_number)
       LEFT JOIN (SELECT invoice_id, ${RETURN_SUMS} FROM returns WHERE invoice_id IS NOT NULL GROUP BY invoice_id) rt ON rt.invoice_id = csr.invoice_id
       LEFT JOIN (${PENDING_BY_INVOICE}) pp ON pp.invoice_id = csr.invoice_id
       ${where}
      ORDER BY ${order}`,
    params,
  );
  return rows.map((r) => {
    const paid = Number(r.paid_amount || 0);
    return { ...r, returned: r2(r.returned), pending: r2(r.pending), money: r2(paid - Math.min(paid, Number(r.credited)) - Number(r.refunded)) };
  });
}

// Cheques / wires taken against each invoice and not cleared yet. They never count as paid.
const PENDING_BY_INVOICE = `SELECT invoice_id, sum(amount) AS pending FROM customer_payments WHERE status ${WAITING_SQL} AND invoice_id IS NOT NULL GROUP BY invoice_id`;


const MAX_ROWS = 5000;
const range = (b) => (b.from || b.until ? ` · ${b.from || 'any date'} → ${b.until || 'today'}` : ' · all dates');

// Every stock change (stock_movements, written by stock.js moveStock), newest first. The totals cover every
// matching movement even when the list stops at MAX_ROWS.
async function stockMovementReport(b, req) {
  const f = conditions();
  const own = req ? (await stockScope(req))?.id : null;
  if (own) f.add('m.location_id = $?', own);
  if (b.locationId) f.add('m.location_id = $?', b.locationId);
  if (b.from) f.add(`m.created_at >= ${dayStart('$?::date')}`, b.from);
  if (b.until) f.add(`m.created_at < ${dayStart('$?::date + 1')}`, b.until);
  // by name too, so a product deleted since is still found
  if (b.product) f.add('(m.product_name ILIKE $? OR p.barcode ILIKE $?)', likeEscape(b.product));
  if (b.reason) f.add('m.reason = $?', b.reason);
  if (b.userId) f.add('m.user_id = $?', b.userId);
  const product = 'LEFT JOIN products p ON p.id = m.product_id';
  const [totals, list] = await Promise.all([
    query(
      `SELECT count(*)::int AS n, coalesce(sum(m.delta) FILTER (WHERE m.delta > 0), 0)::int AS units_in,
              coalesce(-sum(m.delta) FILTER (WHERE m.delta < 0), 0)::int AS units_out
         FROM stock_movements m ${product} ${f.where()}`,
      f.params,
    ),
    query(
      `SELECT m.*, p.barcode, l.name AS location_name, trim(concat(u.first_name, ' ', u.last_name)) AS user_name
         FROM stock_movements m JOIN locations l ON l.id = m.location_id LEFT JOIN users u ON u.id = m.user_id ${product}
        ${f.where()} ORDER BY m.created_at DESC, m.id LIMIT ${MAX_ROWS}`,
      f.params,
    ),
  ]);
  const t = totals.rows[0];
  const time = (d) => `${localDay(d)} ${d.toLocaleTimeString('en-GB', { hour: '2-digit', minute: '2-digit' })}`;
  return {
    subtitle: `Every stock change, newest first${range(b)}${t.n > MAX_ROWS ? ` · the first ${MAX_ROWS} of ${t.n} listed, totals count all` : ''}`,
    summary: [
      { label: 'Movements', value: t.n },
      { label: 'Units In', value: t.units_in },
      { label: 'Units Out', value: t.units_out },
      { label: 'Net', value: t.units_in - t.units_out },
    ],
    columns: [
      { key: 'date', label: 'Date', width: 13 },
      { key: 'product', label: 'Product', width: 20 },
      { key: 'location', label: 'Location', width: 12 },
      { key: 'reason', label: 'Reason', width: 11 },
      { key: 'reference', label: 'Reference', width: 11 },
      { key: 'in', label: 'In', width: 6, align: 'right' },
      { key: 'out', label: 'Out', width: 6, align: 'right' },
      { key: 'balance', label: 'Balance', width: 8, align: 'right' },
      { key: 'user', label: 'By', width: 13 },
    ],
    rows: list.rows.map((m) => ({
      date: time(new Date(m.created_at)),
      product: m.product_name,
      location: m.location_name,
      reason: (REASON_NAMES[m.reason] || m.reason) + (m.adjust_reason ? `: ${m.adjust_reason}` : ''),
      reference: m.ref_number || '',
      in: m.delta > 0 ? m.delta : '',
      out: m.delta < 0 ? -m.delta : '',
      balance: m.balance_after,
      user: m.user_name || '',
    })),
  };
}

// Stock transfers by transfer date, newest first, with the units each moved.
async function transferReport(b, req) {
  const f = conditions();
  const own = ownLocation(req);
  if (own) f.add('(t.from_location_id = $? OR t.to_location_id = $?)', own);
  if (b.fromLocationId) f.add('t.from_location_id = $?', b.fromLocationId);
  if (b.toLocationId) f.add('t.to_location_id = $?', b.toLocationId);
  if (b.status) f.add('t.status = $?', b.status);
  if (b.userId) f.add('t.created_by = $?', b.userId);
  if (b.from) f.add('t.transfer_date >= $?::date', b.from);
  if (b.until) f.add('t.transfer_date <= $?::date', b.until);
  const [totals, list] = await Promise.all([
    query(
      `SELECT count(*)::int AS n,
              coalesce(sum(t.total_qty - t.short_qty) FILTER (WHERE t.status IN ('completed', 'received')), 0)::int AS moved,
              (count(*) FILTER (WHERE t.status = 'dispatched'))::int AS in_transit,
              coalesce(sum(t.total_qty) FILTER (WHERE t.status = 'dispatched'), 0)::int AS in_transit_units,
              (count(*) FILTER (WHERE t.status = 'cancelled'))::int AS cancelled,
              coalesce(sum(t.total_qty) FILTER (WHERE t.status = 'cancelled'), 0)::int AS cancelled_units
         FROM stock_transfers t ${f.where()}`,
      f.params,
    ),
    query(
      `SELECT t.transfer_number, t.transfer_date, jsonb_array_length(t.items) AS lines, t.total_qty, t.status,
              fl.name AS from_name, tl.name AS to_name, trim(concat(u.first_name, ' ', u.last_name)) AS user_name
         FROM stock_transfers t
         JOIN locations fl ON fl.id = t.from_location_id
         JOIN locations tl ON tl.id = t.to_location_id
         LEFT JOIN users u ON u.id = t.created_by
        ${f.where()} ORDER BY t.transfer_date DESC, t.created_at DESC LIMIT ${MAX_ROWS}`,
      f.params,
    ),
  ]);
  const t = totals.rows[0];
  return {
    subtitle: `Stock transfers between locations${range(b)}${t.n > MAX_ROWS ? ` · the first ${MAX_ROWS} of ${t.n} listed, totals count all` : ''}`,
    summary: [
      { label: 'Transfers', value: t.n },
      { label: 'Units Moved', value: t.moved },
      // two-step transfers: dispatched and not yet received
      ...(t.in_transit ? [{ label: `In transit (${t.in_transit})`, value: `${t.in_transit_units} units` }] : []),
      { label: `Cancelled (${t.cancelled})`, value: `${t.cancelled_units} units` },
    ],
    columns: [
      { key: 'number', label: 'Transfer', width: 12 },
      { key: 'date', label: 'Date', width: 10 },
      { key: 'from', label: 'From', width: 17 },
      { key: 'to', label: 'To', width: 17 },
      { key: 'lines', label: 'Lines', width: 7, align: 'right' },
      { key: 'qty', label: 'Units', width: 8, align: 'right' },
      { key: 'status', label: 'Status', width: 10 },
      { key: 'user', label: 'By', width: 19 },
    ],
    rows: list.rows.map((x) => ({
      number: x.transfer_number,
      date: String(x.transfer_date).slice(0, 10),
      from: x.from_name,
      to: x.to_name,
      lines: x.lines,
      qty: x.total_qty,
      status: TRANSFER_STATUS_NAMES[x.status] || x.status,
      user: x.user_name || '',
    })),
  };
}

async function build(b, sym, req = null) {
  const money = (n) => `${sym}${n2(n)}`;
  // Someone who sees one location gets its count in the stock reports, whatever location was asked for.
  const seen = req && ['inventory', 'low-stock', 'out-of-stock'].includes(b.type) ? await stockScope(req) : null;
  if (seen) b = { ...b, locationId: seen.id };
  // With a location, the stock reports read that location's quantity and its own alert level, else the product's.
  const atLocation = b.locationId && b.type !== 'price-list';
  const QTY = atLocation ? 'coalesce(s.quantity, 0)' : 'p.quantity';
  // What is on a shelf, for units and values: with no location each location's shelf counts on its own,
  // as on the Inventory page, so a count below zero at one takes nothing off the stock at another.
  const SHELF = atLocation
    ? 'GREATEST(coalesce(s.quantity, 0), 0)'
    : '(SELECT coalesce(sum(GREATEST(ps.quantity, 0)), 0)::int FROM product_stock ps WHERE ps.product_id = p.id)';
  const ALERT = atLocation ? LOCATION_ALERT_SQL : ALERT_SQL;
  const ownPrices = await pricesPerLocation();
  const productRows = async (extra) => {
    const params = [];
    const bind = (v) => { params.push(v); return `$${params.length}`; };
    const loc = atLocation ? bind(b.locationId) : null;
    // The selling value is what the Inventory page calls the retail value: with prices per location on,
    // each selling location's shelf at its own price where it has one, else at the product's.
    const ownPrice = (location) => `LEFT JOIN locations l ON l.id = ${location}
        LEFT JOIN location_prices lp ON ${bind(ownPrices)} AND l.can_sell AND lp.product_id = p.id AND lp.location_id = l.id`;
    const PRICE_HERE = 'coalesce(lp.selling_price, p.selling_price)';
    const join = atLocation ? `LEFT JOIN product_stock s ON s.product_id = p.id AND s.location_id = ${loc} ${ownPrice(loc)}` : '';
    // price_here: at one location, the price that applies there
    const priced = atLocation
      ? `${PRICE_HERE} AS price_here, ${SHELF} * ${PRICE_HERE} AS selling_value`
      : `p.selling_price AS price_here, (SELECT coalesce(sum(GREATEST(ps.quantity, 0) * ${PRICE_HERE}), 0)
           FROM product_stock ps ${ownPrice('ps.location_id')} WHERE ps.product_id = p.id) AS selling_value`;
    // someone who sees one location gets the products stocked there, as on the dashboard: a count, or stock moved there
    const stocked = seen ? `AND ${stockedAtSql(loc)}` : '';
    const cat = b.categoryId ? `AND p.category_id = ${bind(b.categoryId)}` : '';
    return (await query(
      `SELECT p.*, ${QTY} AS stock_qty, ${SHELF} AS shelf_qty, ${priced}, c.name AS category_name
         FROM products p LEFT JOIN categories c ON c.id = p.category_id
        ${join} WHERE true ${cat} ${stocked} ${extra} ORDER BY p.name`,
      params,
    )).rows;
  };

  if (b.type === 'sales') {
    const params = [];
    let where = 'WHERE true';
    if (b.from) { params.push(b.from); where += ` AND csr.invoice_date >= $${params.length}`; }
    if (b.until) { params.push(b.until); where += ` AND csr.invoice_date <= $${params.length}`; }
    const rows = await salesRows(where, params, 'csr.invoice_date DESC, csr.invoice_number DESC');
    const revenue = rows.reduce((a, i) => a + Number(i.total), 0);
    const returned = rows.reduce((a, i) => a + i.returned, 0);
    const paid = rows.reduce((a, i) => a + i.money, 0);
    const owed = rows.reduce((a, i) => a + Math.max(0, Number(i.total) - Number(i.paid_amount || 0)), 0);
    const pending = rows.reduce((a, i) => a + i.pending, 0);
    return {
      subtitle: `Sales ${b.from || 'any date'} → ${b.until || 'today'} (includes permanent sales records even if invoice was purged)`,
      summary: [
        { label: 'Total Sales Count', value: rows.length },
        { label: 'Total Sale Value', value: money(revenue) },
        { label: 'Returns', value: money(returned) },
        { label: 'Net Sales', value: money(revenue - returned) },
        { label: 'Collected (cleared)', value: money(paid) },
        { label: 'Pending Clearance', value: money(pending) },
        { label: 'Total Unpaid', value: money(owed) },
      ],
      columns: [
        { key: 'number', label: 'Invoice ID', width: 14 },
        { key: 'date', label: 'Date', width: 11 },
        { key: 'customer', label: 'Customer', width: 22 },
        { key: 'level', label: 'Price Level', width: 14 },
        { key: 'items', label: 'Items', width: 7, align: 'right' },
        { key: 'total', label: 'Total Sale', width: 14, align: 'right' },
        { key: 'returned', label: 'Returned', width: 12, align: 'right' },
        { key: 'paid', label: 'Paid', width: 12, align: 'right' },
        { key: 'status', label: 'Status', width: 9 },
      ],
      rows: rows.map((i) => ({
        number: i.invoice_number,
        date: new Date(i.invoice_date).toISOString().slice(0, 10),
        customer: i.customer_name,
        level: i.price_level ? (PRICE_LEVELS[i.price_level] || i.price_level) : 'Standard',
        items: Array.isArray(i.items) ? i.items.reduce((a, it) => a + (it.quantity || 1), 0) : 0,
        total: money(i.total),
        returned: i.returned > 0 ? money(i.returned) : '',
        paid: money(i.money),
        status: i.status,
      })),
    };
  }

  // What customers still owe now: every invoice not fully paid (part-paid included), oldest first.
  // Optional dates limit it by invoice date.
  if (b.type === 'unpaid') {
    const params = [];
    let where = `WHERE i.status IN ('unpaid', 'partial')`;
    if (b.from) { params.push(b.from); where += ` AND i.invoice_date >= $${params.length}`; }
    if (b.until) { params.push(b.until); where += ` AND i.invoice_date <= $${params.length}`; }
    const { rows } = await query(
      `SELECT i.invoice_number, i.invoice_date, i.due_date, i.customer_name, i.total, coalesce(i.paid_amount, 0) AS paid,
              coalesce(pp.pending, 0) AS pending,
              CASE WHEN i.due_date < CURRENT_DATE THEN CURRENT_DATE - i.due_date ELSE 0 END AS days_late
         FROM invoices i LEFT JOIN (${PENDING_BY_INVOICE}) pp ON pp.invoice_id = i.id ${where}
        ORDER BY i.invoice_date, i.created_at`,
      params,
    );
    // Money owed that is not an invoice (a bounced cheque whose invoice was archived, a bounce charge).
    const aParams = [];
    let aWhere = `WHERE a.status <> 'paid'`;
    if (b.from) { aParams.push(b.from); aWhere += ` AND a.adjustment_date >= $${aParams.length}`; }
    if (b.until) { aParams.push(b.until); aWhere += ` AND a.adjustment_date <= $${aParams.length}`; }
    const adj = (await query(
      `SELECT a.adjustment_number AS invoice_number, a.adjustment_date AS invoice_date, NULL::date AS due_date, c.name AS customer_name,
              a.amount AS total, a.paid_amount AS paid, 0 AS pending, 0 AS days_late, a.reason, a.created_at
         FROM customer_adjustments a JOIN customers c ON c.id = a.customer_id ${aWhere}`,
      aParams,
    )).rows;
    const invoiceCount = rows.length;
    if (adj.length) {
      rows.push(...adj);
      rows.sort((x, y) => String(x.invoice_date).localeCompare(String(y.invoice_date)) || (new Date(x.created_at || 0) - new Date(y.created_at || 0)));
    }
    const total = rows.reduce((a, i) => a + Number(i.total), 0);
    const paid = rows.reduce((a, i) => a + Number(i.paid), 0);
    const pending = rows.reduce((a, i) => a + Number(i.pending), 0);
    return {
      subtitle: `Invoices still owed${adj.length ? ' (and other amounts owed: ADJ_ rows)' : ''}${b.from || b.until ? ` · invoice date ${b.from || 'any'} → ${b.until || 'today'}` : ' · all dates'} · owed counts cleared money only`,
      summary: [
        { label: 'Unpaid Invoices', value: invoiceCount },
        ...(adj.length ? [{ label: 'Other Amounts Owed', value: adj.length }] : []),
        { label: 'Invoiced', value: money(total) },
        { label: 'Paid So Far (cleared)', value: money(paid) },
        { label: 'Pending Clearance', value: money(pending) },
        { label: 'Still Owed', value: money(total - paid) },
      ],
      columns: [
        { key: 'number', label: 'Invoice ID', width: 13 },
        { key: 'date', label: 'Date', width: 10 },
        { key: 'due', label: 'Due', width: 10 },
        { key: 'customer', label: 'Customer', width: 21 },
        { key: 'total', label: 'Total', width: 11, align: 'right' },
        { key: 'paid', label: 'Paid', width: 11, align: 'right' },
        { key: 'pending', label: 'Pending', width: 11, align: 'right' },
        { key: 'owed', label: 'Owed', width: 11, align: 'right' },
        { key: 'late', label: 'Days Late', width: 8, align: 'right' },
      ],
      rows: rows.map((i) => ({
        number: i.invoice_number,
        date: String(i.invoice_date).slice(0, 10),
        due: i.due_date ? String(i.due_date).slice(0, 10) : '-',
        customer: i.reason ? `${i.customer_name} · ${i.reason}` : i.customer_name,
        total: money(i.total),
        paid: money(i.paid),
        pending: Number(i.pending) > 0 ? money(i.pending) : '',
        owed: money(Number(i.total) - Number(i.paid)),
        late: i.days_late > 0 ? i.days_late : '',
      })),
    };
  }

  // Expenses (Module 2) by expense date: paid ones grouped by category (fixed first, then variable) with a
  // subtotal each; the summary splits them fixed / variable and by how they were paid. Due ones are counted
  // apart (not paid yet). Salary entries only for roles with Staff view.
  if (b.type === 'expenses') {
    const params = [];
    let where = `WHERE e.status IN ('paid', 'due')`;
    if (b.from) { params.push(b.from); where += ` AND e.expense_date >= $${params.length}`; }
    if (b.until) { params.push(b.until); where += ` AND e.expense_date <= $${params.length}`; }
    if (req && !seesSalaries(req)) where += ` AND ${NOT_SALARY_SQL}`;
    const { rows } = await query(
      `SELECT e.*, c.name AS category_name FROM expenses e JOIN expense_categories c ON c.id = e.category_id ${where}
        ORDER BY e.kind, lower(c.name), e.expense_date, e.expense_number`,
      params,
    );
    const paid = rows.filter((x) => x.status === 'paid');
    const due = rows.filter((x) => x.status === 'due');
    const sum = (list) => r2(list.reduce((a, x) => a + Number(x.amount), 0));
    const byMethod = new Map();
    for (const x of paid) byMethod.set(x.pay_method, r2((byMethod.get(x.pay_method) || 0) + Number(x.amount)));
    const out = [];
    let cat = null;
    let catRows = [];
    const flush = () => {
      if (!catRows.length) return;
      out.push({ number: '', date: '', category: '', title: `Subtotal – ${cat}`, payee: '', method: '', reference: '', amount: money(sum(catRows)) });
    };
    for (const x of paid) {
      if (x.category_name !== cat) { flush(); cat = x.category_name; catRows = []; }
      catRows.push(x);
      out.push({
        number: x.expense_number,
        date: String(x.expense_date).slice(0, 10),
        category: `${x.category_name} (${x.kind === 'fixed' ? 'Fixed' : 'Variable'})`,
        title: x.title,
        payee: x.payee || '',
        method: METHOD_NAMES[x.pay_method] || x.pay_method || '',
        reference: x.reference || '',
        amount: money(x.amount),
      });
    }
    flush();
    return {
      subtitle: `Expenses paid${b.from || b.until ? ` · ${b.from || 'any date'} → ${b.until || 'today'}` : ' · all dates'}, by category`,
      summary: [
        { label: 'Paid', value: money(sum(paid)) },
        { label: 'Fixed', value: money(sum(paid.filter((x) => x.kind === 'fixed'))) },
        { label: 'Variable', value: money(sum(paid.filter((x) => x.kind === 'variable'))) },
        ...[...byMethod].sort((a, b2) => b2[1] - a[1]).map(([m, v]) => ({ label: `By ${METHOD_NAMES[m] || m || 'unknown'}`, value: money(v) })),
        { label: `Due, not paid yet (${due.length})`, value: money(sum(due)) },
      ],
      columns: [
        { key: 'number', label: 'Expense', width: 11 },
        { key: 'date', label: 'Date', width: 10 },
        { key: 'category', label: 'Category', width: 15 },
        { key: 'title', label: 'For', width: 24 },
        { key: 'payee', label: 'Paid to', width: 13 },
        { key: 'method', label: 'Method', width: 8 },
        { key: 'reference', label: 'Reference', width: 9 },
        { key: 'amount', label: 'Amount', width: 10, align: 'right' },
      ],
      rows: out,
    };
  }

  // Salaries (Module 2): per staff member and week, paid and due (Staff view needed, see mayReport).
  if (b.type === 'salaries') {
    const params = [];
    let where = `WHERE e.staff_id IS NOT NULL AND e.status IN ('paid', 'due')`;
    if (b.from) { params.push(b.from); where += ` AND coalesce(e.period_end, e.expense_date) >= $${params.length}`; }
    if (b.until) { params.push(b.until); where += ` AND coalesce(e.period_start, e.expense_date) <= $${params.length}`; }
    const { rows } = await query(
      `SELECT e.*, s.name AS staff_name FROM expenses e JOIN staff s ON s.id = e.staff_id ${where}
        ORDER BY lower(s.name), e.period_start NULLS LAST, e.expense_date`,
      params,
    );
    const sum = (list) => r2(list.reduce((a, x) => a + Number(x.amount), 0));
    return {
      subtitle: `Salaries per staff member and week${b.from || b.until ? ` · ${b.from || 'any date'} → ${b.until || 'today'}` : ' · all dates'}`,
      summary: [
        { label: 'Staff', value: new Set(rows.map((x) => x.staff_id)).size },
        { label: 'Paid', value: money(sum(rows.filter((x) => x.status === 'paid'))) },
        { label: 'Due', value: money(sum(rows.filter((x) => x.status === 'due'))) },
      ],
      columns: [
        { key: 'staff', label: 'Staff', width: 18 },
        { key: 'week', label: 'Week', width: 20 },
        { key: 'amount', label: 'Amount', width: 11, align: 'right' },
        { key: 'status', label: 'Status', width: 8 },
        { key: 'paid', label: 'Paid on', width: 10 },
        { key: 'method', label: 'Method', width: 9 },
        { key: 'reference', label: 'Reference', width: 11 },
        { key: 'number', label: 'Expense', width: 11 },
      ],
      rows: rows.map((x) => ({
        staff: x.staff_name,
        week: x.period_start ? `${String(x.period_start).slice(0, 10)} → ${String(x.period_end).slice(0, 10)}` : String(x.expense_date).slice(0, 10),
        amount: money(x.amount),
        status: x.status === 'paid' ? 'Paid' : 'Due',
        paid: x.paid_date ? String(x.paid_date).slice(0, 10) : '',
        method: x.status === 'paid' ? METHOD_NAMES[x.pay_method] || x.pay_method : '',
        reference: x.reference || '',
        number: x.expense_number,
      })),
    };
  }

  // Profit snapshot (owner): sales of the period (invoice date), minus money refunded for returns made in
  // it, minus the expenses paid in it (by expense date). Invoices count when made, paid or not, and stock
  // bought is not taken off: the report says so rather than passing as a full profit and loss.
  if (b.type === 'profit') {
    const range = (col) => {
      const parts = [];
      const params = [];
      if (b.from) { params.push(b.from); parts.push(`${col} >= $${params.length}::date`); }
      if (b.until) { params.push(b.until); parts.push(`${col} <= $${params.length}::date`); }
      return { sql: parts.length ? ` AND ${parts.join(' AND ')}` : '', params };
    };
    const s = range('invoice_date');
    const sales = Number((await query(`SELECT coalesce(sum(total), 0) AS n FROM customer_sales_records WHERE true${s.sql}`, s.params)).rows[0].n);
    // a return's day is the store's day (the server's time zone, like localDay), not the database's
    const rt = range(storeDate('created_at'));
    const refunds = Number((await query(
      `SELECT coalesce(sum(coalesce(refund_amount, CASE WHEN settlement = 'refund' THEN total ELSE 0 END)), 0) AS n FROM returns WHERE true${rt.sql}`,
      rt.params,
    )).rows[0].n);
    const ex = range('expense_date');
    const { rows: exp } = await query(
      `SELECT kind, coalesce(sum(amount), 0) AS n FROM expenses WHERE status = 'paid'${ex.sql} GROUP BY kind`,
      ex.params,
    );
    const fixed = Number(exp.find((x) => x.kind === 'fixed')?.n || 0);
    const variable = Number(exp.find((x) => x.kind === 'variable')?.n || 0);
    const profit = r2(sales - refunds - fixed - variable);
    const line = (item, amount) => ({ item, amount: money(amount) });
    return {
      subtitle: `Sales invoiced − refunds − paid expenses (stock bought not taken off)${b.from || b.until ? ` · ${b.from || 'any date'} → ${b.until || 'today'}` : ' · all dates'}`,
      summary: [
        { label: 'Sales', value: money(sales) },
        { label: 'Expenses paid', value: money(fixed + variable) },
        { label: 'Profit', value: money(profit) },
      ],
      columns: [
        { key: 'item', label: 'Item', width: 70 },
        { key: 'amount', label: 'Amount', width: 30, align: 'right' },
      ],
      rows: [
        line('Sales (invoice totals)', sales),
        line('− Refunds on returns', refunds),
        line('− Fixed expenses paid', fixed),
        line('− Variable expenses paid', variable),
        line('Profit', profit),
      ],
    };
  }

  // Sales rule overrides (rules.js): every invoice let through a failed check, who asked, who approved, why.
  if (b.type === 'overrides') {
    const params = [];
    let where = 'WHERE true';
    if (b.from) { params.push(b.from); where += ` AND l.created_at >= $${params.length}::date`; }
    if (b.until) { params.push(b.until); where += ` AND l.created_at < $${params.length}::date + 1`; }
    const { rows } = await query(
      `SELECT l.*, trim(concat(a.first_name, ' ', a.last_name)) AS approved_name, trim(concat(q.first_name, ' ', q.last_name)) AS requested_name
         FROM rule_overrides_log l
         LEFT JOIN users a ON a.id = l.approved_by
         LEFT JOIN users q ON q.id = l.requested_by
        ${where} ORDER BY l.created_at DESC LIMIT 5000`,
      params,
    );
    const names = RULE_NAMES;
    // a sale below the minimum is told with its price; the minimum only to those who see cost
    const cost = !req || seesCost(req);
    const detail = (p) => (p.rule === 'min_price' ? belowMinimumText(p, cost) : p.message);
    return {
      subtitle: `Invoices and quotations saved past a sales rule (credit limit, licences, minimum price)${b.from || b.until ? ` · ${b.from || 'any date'} → ${b.until || 'today'}` : ' · all dates'}`,
      summary: [
        { label: 'Invoices', value: rows.length },
        { label: 'Warnings accepted', value: rows.filter((x) => x.mode === 'warn').length },
        { label: 'Approved', value: rows.filter((x) => x.mode === 'approval').length },
      ],
      columns: [
        { key: 'date', label: 'Date', width: 10 },
        { key: 'invoice', label: 'Invoice', width: 11 },
        { key: 'customer', label: 'Customer', width: 16 },
        { key: 'rule', label: 'Rule', width: 10 },
        { key: 'details', label: 'Details', width: 26 },
        { key: 'mode', label: 'How', width: 9 },
        { key: 'approvedBy', label: 'Approved by', width: 11 },
        { key: 'requestedBy', label: 'Asked by', width: 11 },
        { key: 'reason', label: 'Reason', width: 16 },
      ],
      rows: rows.map((l) => ({
        date: localDay(new Date(l.created_at)),
        invoice: l.invoice_number || '',
        customer: l.customer_name || '',
        rule: (l.rules || []).map((x) => names[x] || x).join(', '),
        details: (Array.isArray(l.problems) ? l.problems : []).map(detail).join(' | '),
        mode: l.mode === 'warn' ? 'Warning accepted' : (l.rules || []).includes('min_price') ? 'Approved' : 'Admin approved',
        approvedBy: l.approved_name || '',
        requestedBy: l.requested_name || '',
        reason: l.reason || '',
      })),
    };
  }

  // Cheque register: every cheque received (by payment date) with its clearance status.
  if (b.type === 'cheques') {
    const params = [];
    let where = `WHERE p.payment_method IN ('check', 'cheque') AND p.amount > 0`;
    if (b.from) { params.push(b.from); where += ` AND p.payment_date >= $${params.length}`; }
    if (b.until) { params.push(b.until); where += ` AND p.payment_date <= $${params.length}`; }
    const { rows } = await query(
      `SELECT p.*, i.invoice_number FROM customer_payments p LEFT JOIN invoices i ON i.id = p.invoice_id ${where}
        ORDER BY p.payment_date DESC, p.created_at DESC`,
      params,
    );
    const sum = (s) => rows.filter((x) => x.status === s).reduce((a, x) => a + Number(x.amount), 0);
    const count = (s) => rows.filter((x) => x.status === s).length;
    return {
      subtitle: `Cheques received${b.from || b.until ? ` · ${b.from || 'any date'} → ${b.until || 'today'}` : ' · all dates'}`,
      summary: [
        { label: 'Cheques', value: rows.length },
        { label: `Pending (${count('pending')})`, value: money(sum('pending')) },
        { label: `Deposited (${count('deposited')})`, value: money(sum('deposited')) },
        { label: `Cleared (${count('cleared')})`, value: money(sum('cleared')) },
        { label: `Bounced (${count('bounced')})`, value: money(sum('bounced')) },
        { label: `Cancelled (${count('cancelled')})`, value: money(sum('cancelled')) },
      ],
      columns: [
        { key: 'number', label: 'Payment', width: 11 },
        { key: 'date', label: 'Received', width: 10 },
        { key: 'customer', label: 'Customer', width: 18 },
        { key: 'cheque', label: 'Cheque #', width: 10 },
        { key: 'bank', label: 'Bank', width: 11 },
        { key: 'chequeDate', label: 'Cheque Date', width: 10 },
        { key: 'invoice', label: 'Invoice', width: 11 },
        { key: 'amount', label: 'Amount', width: 10, align: 'right' },
        { key: 'status', label: 'Status', width: 9 },
      ],
      rows: rows.map((p) => ({
        number: p.payment_number,
        date: String(p.payment_date).slice(0, 10),
        customer: p.customer_name,
        cheque: p.reference || '',
        bank: p.bank_name || '',
        chequeDate: p.cheque_date ? String(p.cheque_date).slice(0, 10) : '',
        invoice: p.invoice_number || '',
        amount: money(p.amount),
        status: p.status === 'cleared' && p.cleared_at ? `cleared ${String(p.cleared_at).slice(0, 10)}`
          : p.status === 'bounced' || p.status === 'cancelled' ? `${p.status}${p.bounced_at ? ` ${String(p.bounced_at).slice(0, 10)}` : ''}` : p.status,
      })),
    };
  }

  // Invoices paid in full, from the permanent sales record (so archived or deleted ones still count).
  // Optional dates limit it by invoice date.
  if (b.type === 'paid') {
    const params = [];
    let where = `WHERE csr.status = 'paid'`;
    if (b.from) { params.push(b.from); where += ` AND csr.invoice_date >= $${params.length}`; }
    if (b.until) { params.push(b.until); where += ` AND csr.invoice_date <= $${params.length}`; }
    const { rows } = await query(
      `SELECT csr.invoice_number, csr.invoice_date, csr.customer_name, csr.total, csr.paid_amount
         FROM customer_sales_records csr ${where}
        ORDER BY csr.invoice_date DESC, csr.created_at DESC`,
      params,
    );
    const total = rows.reduce((a, i) => a + Number(i.total), 0);
    return {
      subtitle: `Invoices paid in full${b.from || b.until ? ` · invoice date ${b.from || 'any'} → ${b.until || 'today'}` : ' · all dates'}`,
      summary: [
        { label: 'Paid Invoices', value: rows.length },
        { label: 'Total', value: money(total) },
      ],
      columns: [
        { key: 'number', label: 'Invoice ID', width: 16 },
        { key: 'date', label: 'Date', width: 12 },
        { key: 'customer', label: 'Customer', width: 34 },
        { key: 'total', label: 'Total', width: 14, align: 'right' },
        { key: 'paid', label: 'Paid', width: 14, align: 'right' },
      ],
      rows: rows.map((i) => ({
        number: i.invoice_number,
        date: String(i.invoice_date).slice(0, 10),
        customer: i.customer_name,
        total: money(i.total),
        paid: money(i.paid_amount),
      })),
    };
  }

  if (b.type === 'stock-movement') return stockMovementReport(b, req);
  if (b.type === 'transfers') return transferReport(b, req);

  // Low with no location picked: low at any location (REQ-16.01), each location's count beside the total.
  const anywhere = b.type === 'low-stock' && !atLocation;
  const level = b.threshold == null ? ALERT : b.threshold;
  const extra = {
    inventory: '',
    'price-list': 'AND p.status = true',
    'low-stock': anywhere ? `AND ${lowAnywhereSql(b.threshold ?? undefined)}` : `AND ${QTY} > 0 AND ${QTY} <= ${level}`,
    'out-of-stock': `AND ${QTY} <= 0`,
  }[b.type];
  const rows = await productRows(extra);
  const perLocation = anywhere ? await stockPerLocation({ query }, rows.map((p) => p.id)) : null;
  // with one location its column would only repeat the total
  const locationColumns = perLocation && perLocation.locations.length > 1 ? perLocation.locations : [];
  const place = !atLocation ? ''
    : b.locationId === NO_LOCATION.id ? NO_LOCATION.name
      : (await query(`SELECT name FROM locations WHERE id = $1`, [b.locationId])).rows[0]?.name || 'unknown location';

  if (b.type === 'price-list') {
    return {
      subtitle: 'Active products and their three price levels',
      summary: [{ label: 'Products', value: rows.length }],
      columns: [
        { key: 'name', label: 'Product', width: 26 },
        { key: 'barcode', label: 'Barcode', width: 14 },
        { key: 'category', label: 'Category', width: 14 },
        { key: 'p1', label: 'Selling', width: 12, align: 'right' },
        { key: 'p2', label: 'Top Customer', width: 13, align: 'right' },
        { key: 'p3', label: 'Jobber', width: 12, align: 'right' },
      ],
      rows: rows.map((p) => ({
        name: p.name, barcode: p.barcode || '', category: p.category_name || 'N/A',
        p1: money(p.selling_price), p2: money(p.top_customer_price), p3: money(p.jobber_price),
      })),
    };
  }

  const stockValue = rows.reduce((a, p) => a + p.shelf_qty * p.cost, 0);
  const retailValue = rows.reduce((a, p) => a + Number(p.selling_value), 0);
  // no cost, selling price or value for someone who doesn't see prices; cost and the value at cost
  // also need "See cost prices"
  const prices = !req || seesPrices(req);
  const cost = !req || seesCost(req);
  const hidden = new Set(prices ? (cost ? [] : ['cost', 'value']) : ['cost', 'selling', 'value']);
  const report = {
    subtitle: {
      inventory: 'All products with stock on hand and valuation',
      'low-stock': (b.threshold == null ? 'Products at or below their own alert level' : `Products with 1–${b.threshold} units left`)
        + (locationColumns.length ? ' at any location' : ''),
      'out-of-stock': 'Products with no stock',
    }[b.type] + (place ? ` · at ${place}` : ''),
    summary: [
      { label: 'Products', value: rows.length },
      { label: 'Units in Stock', value: rows.reduce((a, p) => a + p.shelf_qty, 0) },
      { label: 'Stock Value (Cost)', value: money(stockValue) },
      { label: 'Stock Value (Selling)', value: money(retailValue) },
    ],
    columns: [
      { key: 'name', label: 'Product', width: 24 },
      { key: 'barcode', label: 'Barcode', width: 13 },
      { key: 'category', label: 'Category', width: 13 },
      // wide enough for the longest word of the location's name; the PDF heading wraps between words
      ...locationColumns.map((l) => ({
        key: `at_${l.id}`, label: l.name, align: 'right', width: Math.min(18, Math.max(9, ...l.name.split(/\s+/).map((w) => w.length + 4))),
      })),
      { key: 'qty', label: locationColumns.length ? 'Total' : 'Quantity', width: 9, align: 'right' },
      { key: 'cost', label: 'Cost', width: 11, align: 'right' },
      { key: 'selling', label: 'Selling', width: 11, align: 'right' },
      { key: 'value', label: 'Stock Value', width: 12, align: 'right' },
    ],
    rows: rows.map((p) => ({
      name: p.name, barcode: p.barcode || '', category: p.category_name || 'N/A', qty: p.stock_qty,
      ...Object.fromEntries(locationColumns.map((l) => [`at_${l.id}`, perLocation.byProduct.get(p.id).stock[l.id]])),
      ...(cost ? { cost: money(p.cost), value: money(p.shelf_qty * p.cost) } : {}),
      ...(prices ? { selling: money(p.price_here) } : {}),
    })),
  };
  if (!hidden.size) return report;
  return {
    ...report,
    summary: report.summary.filter((x) => (prices ? x.label !== 'Stock Value (Cost)' : !x.label.startsWith('Stock Value'))),
    columns: report.columns.filter((c) => !hidden.has(c.key)),
  };
}

r.get('/types', requirePerm('reports', 'view'), h(async (req, res) => {
  const types = Object.fromEntries(Object.entries(REPORT_TYPES).filter(([type]) => mayReport(req, type, 'view')));
  const canSend = Object.fromEntries(Object.keys(REPORT_TYPES).map((type) => [type, mayReport(req, type, 'create')]));
  // the one location whose stock this user's stock reports show, whatever location is picked (null = any)
  const stockLocation = await stockScope(req);
  // names for the "By" filter of the stock movement and transfer reports
  // the movement report follows whose stock the user sees; the transfer report, where they may move it
  const users = types['stock-movement'] ? await activeUserOptions(stockLocation?.id ?? null) : [];
  const transferUsers = types.transfers ? await activeUserOptions(ownLocation(req)) : [];
  ok(res, { types, canSend, users, transferUsers, stockLocation, defaultRecipient: req.user.email || '' });
}));

// Any report on screen (the Sales report has its own richer GET /sales).
r.get('/view', requirePerm('reports', 'view'), h(async (req, res) => {
  const b = validate(viewSchema, req.query, res);
  if (!b) return;
  if (!mayReport(req, b.type, 'view')) return fail(res, 403, refused(req, b.type, 'open'));
  const report = await build(b, '$', req);
  ok(res, { title: REPORT_TYPES[b.type], ...report });
}));

// Sales report endpoint with total sale value, date filters (today default, 7, month, custom)
// and permanent sales records retention even when invoices are deleted.
r.get('/sales', requirePerm('reports', 'view'), h(async (req, res) => {
  if (!mayReport(req, 'sales', 'view')) return fail(res, 403, refused(req, 'sales', 'open'));
  const pad = (n) => String(n).padStart(2, '0');
  const fmtDate = (d) => `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}`;

  const today = new Date();
  const todayStr = fmtDate(today);

  let period = req.query.period || 'today';
  let from = req.query.from;
  let until = req.query.until;
  for (const v of [from, until]) if (v && !isIsoDate(v)) return fail(res, 422, BAD_DATE);

  if (period === 'today') {
    from = req.query.from || todayStr;
    until = req.query.until || todayStr;
  } else if (period === '7') {
    const d7 = new Date();
    d7.setDate(d7.getDate() - 6);
    from = req.query.from || fmtDate(d7);
    until = req.query.until || todayStr;
  } else if (period === 'month') {
    const dMonth = new Date(today.getFullYear(), today.getMonth(), 1);
    from = req.query.from || fmtDate(dMonth);
    until = req.query.until || todayStr;
  } else if (period === 'custom') {
    from = from || todayStr;
    until = until || todayStr;
  } else {
    period = 'today';
    from = todayStr;
    until = todayStr;
  }

  const params = [];
  let where = 'WHERE true';
  if (from) {
    params.push(from);
    where += ` AND csr.invoice_date >= $${params.length}`;
  }
  if (until) {
    params.push(until);
    where += ` AND csr.invoice_date <= $${params.length}`;
  }
  if (req.query.customerId) {
    if (!isUuid(req.query.customerId)) return fail(res, 422, 'Unknown customer'); // was a 500
    params.push(req.query.customerId);
    where += ` AND csr.customer_id = $${params.length}`;
  }

  const rows = await salesRows(where, params, 'csr.invoice_date DESC, csr.created_at DESC');

  // Paid = money really received and kept (a credit return is goods, a refund went back out).
  // Owed still comes from the invoice's own balance, which a credit return has already lowered.
  const totalSales = rows.reduce((acc, r) => acc + Number(r.total || 0), 0);
  const totalReturned = r2(rows.reduce((acc, r) => acc + r.returned, 0));
  const totalPaid = rows.reduce((acc, r) => acc + r.money, 0);
  const totalOwed = r2(rows.reduce((acc, r) => acc + Math.max(0, Number(r.total) - Number(r.paid_amount || 0)), 0));
  // Cheques / wires received on these invoices but not cleared yet (not in totalPaid).
  const totalPending = r2(rows.reduce((acc, r) => acc + r.pending, 0));
  const salesCount = rows.length;
  const paidCount = rows.filter((r) => r.status === 'paid').length;
  const partialCount = rows.filter((r) => r.status === 'partial').length;
  const unpaidCount = rows.filter((r) => r.status === 'unpaid').length;
  const deletedInvoicesCount = rows.filter((r) => r.invoice_deleted || !r.active_invoice_id).length;

  // One key per customer: the saved customer, else the typed name (walk-ins with the same name group together).
  const customerKey = (r) => (r.customer_id ? `id:${r.customer_id}` : `name:${String(r.customer_name || '').trim().toLowerCase()}`);
  const sales = rows.map((r) => ({
    id: r.id,
    invoiceId: r.active_invoice_id || null,
    invoiceNumber: r.invoice_number,
    customerKey: customerKey(r),
    customerId: r.customer_id,
    customerName: r.customer_name,
    invoiceDate: typeof r.invoice_date === 'string' ? r.invoice_date.slice(0, 10) : new Date(r.invoice_date).toISOString().slice(0, 10),
    total: Number(r.total),
    returned: r.returned,
    paidAmount: r.money,
    pending: r.pending,
    balance: Math.max(0, Math.round((Number(r.total) - Number(r.paid_amount || 0)) * 100) / 100),
    status: r.status,
    invoiceDeleted: Boolean(r.invoice_deleted || !r.active_invoice_id),
    itemsCount: Array.isArray(r.items) ? r.items.reduce((sum, item) => sum + (Number(item.quantity) || 1), 0) : 0,
    items: r.items,
    createdAt: r.created_at,
  }));

  // Per customer for the period: what they bought, paid and still owe (the report's main table;
  // clicking a customer shows their invoices from `sales`).
  const byCustomer = new Map();
  for (const s of sales) {
    let c = byCustomer.get(s.customerKey);
    if (!c) {
      c = { key: s.customerKey, customerId: s.customerId, customerName: s.customerName, invoiceCount: 0, total: 0, returned: 0, paid: 0, pending: 0, owed: 0, lastDate: s.invoiceDate };
      byCustomer.set(s.customerKey, c);
    }
    c.invoiceCount += 1;
    c.total += s.total;
    c.returned += s.returned;
    c.paid += s.paidAmount;
    c.pending += s.pending;
    c.owed += s.balance;
    if (s.invoiceDate > c.lastDate) c.lastDate = s.invoiceDate;
  }
  const customers = [...byCustomer.values()]
    .map((c) => ({ ...c, total: r2(c.total), returned: r2(c.returned), paid: r2(c.paid), pending: r2(c.pending), owed: r2(c.owed) }))
    .sort((a, b) => b.total - a.total || a.customerName.localeCompare(b.customerName));

  ok(res, {
    customers,
    summary: {
      customerCount: customers.length,
      totalSales: Math.round(totalSales * 100) / 100,
      totalReturned,
      netSales: r2(totalSales - totalReturned),
      totalPaid: Math.round(totalPaid * 100) / 100,
      totalPending,
      totalOwed,
      salesCount,
      paidCount,
      partialCount,
      unpaidCount,
      deletedInvoicesCount,
      period,
      from,
      until,
    },
    sales,
  });
}));

r.post('/send', requirePerm('reports', 'create'), h(async (req, res) => {
  const b = validate(schema, req.body, res);
  if (!b) return;
  if (!mayReport(req, b.type, 'create')) return fail(res, 403, refused(req, b.type, 'email'));
  const company = await getSetting('company');
  const report = await build(b, '$', req);
  const title = REPORT_TYPES[b.type];
  const pdf = await reportPdf({ title, company, ...report });
  const csv = toCsv(report.columns, report.rows);
  const stamp = new Date().toISOString().slice(0, 10);
  try {
    await sendMail({
      to: b.to,
      subject: `${title} – ${company.companyName || 'Billing'} – ${stamp}`,
      text: `${title}\n${report.subtitle}\n\n${report.summary.map((s) => `${s.label}: ${s.value}`).join('\n')}\n\nPDF and CSV attached. This report is not stored in the app.`,
      attachments: [
        { filename: `${b.type}-report-${stamp}.pdf`, content: pdf, contentType: 'application/pdf' },
        { filename: `${b.type}-report-${stamp}.csv`, content: csv, contentType: 'text/csv' },
      ],
    });
  } catch (e) {
    return fail(res, 502, `Could not send the report: ${e.message}`);
  }
  ok(res, { rows: report.rows.length }, `${title} sent to ${b.to}`);
}));

export default r;
