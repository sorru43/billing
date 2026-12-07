import { Router } from 'express';
import { z } from 'zod';
import { query, tx } from '../db.js';
import { requirePerm } from '../auth.js';
import { h, ok, fail, validate, paging, pagination, isUuid, conditions } from '../http.js';
import { stockScope, ownLocation } from '../locationScope.js';
import { ALERT_SQL, DEFAULT_ALERT, LOCATION_ALERT_SQL, MOVE_REASONS } from '../stock.js';

// A product's stock per location, its movement history and the per-location low-stock alert (product
// page, Module 8). Mounted at /products. Counting stock is in routes/stock.js.
const r = Router();

const productName = async (id) => (isUuid(id) ? (await query(`SELECT name FROM products WHERE id = $1`, [id])).rows[0]?.name : null);
const isLow = (qty, alert) => qty > 0 && qty <= alert;

// Every turned-on location (0 where it has none), plus a turned-off one still holding stock.
r.get('/:id/stock', requirePerm('products', 'view'), h(async (req, res) => {
  if (!isUuid(req.params.id)) return fail(res, 404, 'Product not found');
  const p = (await query(`SELECT p.id, p.name, p.quantity, p.low_stock_alert, ${ALERT_SQL} AS alert_level FROM products p WHERE p.id = $1`, [req.params.id])).rows[0];
  if (!p) return fail(res, 404, 'Product not found');
  const own = (await stockScope(req))?.id ?? null;
  const params = [p.id];
  if (own) params.push(own);
  const { rows } = await query(
    `SELECT l.id, l.code, l.name, l.type, l.status, l.is_default, coalesce(s.quantity, 0) AS quantity,
            s.low_stock_alert, ${LOCATION_ALERT_SQL} AS alert_level
       FROM products p CROSS JOIN locations l
       LEFT JOIN product_stock s ON s.product_id = p.id AND s.location_id = l.id
      WHERE p.id = $1 AND (l.status OR coalesce(s.quantity, 0) <> 0) ${own ? 'AND l.id = $2' : ''}
      ORDER BY l.is_default DESC, lower(l.name)`,
    params,
  );
  ok(res, {
    productId: p.id,
    name: p.name,
    // one location's staff do not see the business total
    total: own ? null : p.quantity,
    alertLevel: p.alert_level,
    low: own ? null : isLow(p.quantity, p.alert_level),
    locations: rows.map((l) => ({
      locationId: l.id, code: l.code, name: l.name, type: l.type, status: l.status, isDefault: l.is_default,
      quantity: l.quantity, lowStockAlert: l.low_stock_alert, alertLevel: l.alert_level, low: isLow(l.quantity, l.alert_level),
    })),
  });
}));

// One location's own low-stock alert for the product; null goes back to the product's level.
const alertSchema = z.object({
  lowStockAlert: z.number({ message: 'Type a whole number, or leave it blank' }).int('Whole numbers only').min(0, "Can't be below zero").max(1e9).nullable(),
});

r.put('/:id/stock/:locationId', requirePerm('products', 'edit'), h(async (req, res) => {
  if (!isUuid(req.params.id)) return fail(res, 404, 'Product not found');
  if (!isUuid(req.params.locationId)) return fail(res, 404, 'Location not found');
  const b = validate(alertSchema, req.body, res);
  if (!b) return;
  // staff tied to a location set only its alert, as with adjustments, whatever the location settings say
  const own = ownLocation(req);
  if (own && own !== req.params.locationId) return fail(res, 403, 'You can only set the alert at your own location');
  const result = await tx(async (client) => {
    // the product first, then its row at the location: the order every stock change locks in
    const p = (await client.query(`SELECT id, name, low_stock_alert FROM products WHERE id = $1 FOR UPDATE`, [req.params.id])).rows[0];
    if (!p) return { status: 404, message: 'Product not found' };
    const loc = (await client.query(`SELECT id, name FROM locations WHERE id = $1`, [req.params.locationId])).rows[0];
    if (!loc) return { status: 404, message: 'Location not found' };
    await client.query(
      `INSERT INTO product_stock (product_id, location_id, low_stock_alert) VALUES ($1, $2, $3)
       ON CONFLICT (product_id, location_id) DO UPDATE SET low_stock_alert = EXCLUDED.low_stock_alert, updated_at = now()`,
      [p.id, loc.id, b.lowStockAlert],
    );
    return { p, loc };
  });
  if (result.status) return fail(res, result.status, result.message);
  const alertLevel = b.lowStockAlert ?? result.p.low_stock_alert ?? DEFAULT_ALERT;
  ok(
    res,
    { productId: result.p.id, locationId: result.loc.id, lowStockAlert: b.lowStockAlert, alertLevel },
    `${result.p.name} at ${result.loc.name}: alert at ${alertLevel}${b.lowStockAlert === null ? " (the product's level)" : ''}`,
  );
}));

// Newest first. Filters: location, reason. The history stays after the product is deleted, but the
// product page is gone with it, so only existing products are served here.
r.get('/:id/movements', requirePerm('products', 'view'), h(async (req, res) => {
  if (!(await productName(req.params.id))) return fail(res, 404, 'Product not found');
  const { limit, page, offset } = paging(req);
  const { add, params, where: whereSql } = conditions(['m.product_id = $1'], [req.params.id]);
  const own = (await stockScope(req))?.id ?? null;
  if (own) add('m.location_id = $?', own);
  if (isUuid(req.query.location)) add('m.location_id = $?', req.query.location);
  if (MOVE_REASONS.includes(req.query.reason)) add('m.reason = $?', req.query.reason);
  const where = whereSql();
  const total = (await query(`SELECT count(*)::int n FROM stock_movements m ${where}`, params)).rows[0].n;
  const { rows } = await query(
    `SELECT m.*, l.name AS location_name, trim(concat(u.first_name, ' ', u.last_name)) AS user_name,
            t.from_location_id AS transfer_from, t.to_location_id AS transfer_to, i.id AS invoice_alive
       FROM stock_movements m JOIN locations l ON l.id = m.location_id LEFT JOIN users u ON u.id = m.user_id
       LEFT JOIN stock_transfers t ON m.ref_type = 'transfer' AND t.id = m.ref_id
       LEFT JOIN invoices i ON m.ref_type = 'invoice' AND i.id = m.ref_id
      ${where} ORDER BY m.created_at DESC, m.id LIMIT ${limit} OFFSET ${offset}`,
    params,
  );
  ok(res, {
    movements: rows.map((m) => ({
      id: m.id, locationId: m.location_id, locationName: m.location_name, delta: m.delta, balanceAfter: m.balance_after,
      reason: m.reason, adjustReason: m.adjust_reason, note: m.note, refType: m.ref_type, refNumber: m.ref_number,
      // an invoice deleted or archived since has no page: its number shows as plain text
      refId: m.ref_type === 'invoice' && !m.invoice_alive ? null : m.ref_id,
      // both ends, so the page links a transfer only for staff who may open it (transfers.js loadTransfer)
      transferEnds: m.transfer_from ? [m.transfer_from, m.transfer_to] : undefined,
      userName: m.user_name || '', createdAt: m.created_at,
    })),
    pagination: pagination(total, page, limit),
  });
}));

export default r;
