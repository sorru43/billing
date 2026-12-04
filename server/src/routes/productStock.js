import { Router } from 'express';
import { z } from 'zod';
import { query, tx } from '../db.js';
import { requirePerm } from '../auth.js';
import { h, ok, fail, validate, paging, pagination, isUuid } from '../http.js';
import { getSetting } from '../settings.js';
import { ALERT_SQL, MOVE_REASONS, moveStock } from '../stock.js';

// A product's stock per location and its movement history (product page), and stock adjustments
// (Module 8). An adjustment is a signed change at one location with a reason, never below zero.
const isAdmin = (req) => req.user.user_type === 1;

// Staff tied to a location see only its stock when Settings → Inventory "staff see all locations" is off.
async function seenLocation(req) {
  if (isAdmin(req) || !req.user.location_id) return null;
  return (await getSetting('inventory'))?.staffSeeAllLocations === false ? req.user.location_id : null;
}

const productName = async (id) => (isUuid(id) ? (await query(`SELECT name FROM products WHERE id = $1`, [id])).rows[0]?.name : null);

// ---- mounted at /products ---------------------------------------------------------------------------
export const productStockRoutes = Router();

// Every turned-on location (0 where it has none), plus a turned-off one still holding stock.
productStockRoutes.get('/:id/stock', requirePerm('products', 'view'), h(async (req, res) => {
  if (!isUuid(req.params.id)) return fail(res, 404, 'Product not found');
  const p = (await query(`SELECT p.id, p.name, p.quantity, ${ALERT_SQL} AS alert_level FROM products p WHERE p.id = $1`, [req.params.id])).rows[0];
  if (!p) return fail(res, 404, 'Product not found');
  const own = await seenLocation(req);
  const params = [p.id];
  if (own) params.push(own);
  const { rows } = await query(
    `SELECT l.id, l.code, l.name, l.type, l.status, l.is_default, coalesce(s.quantity, 0) AS quantity,
            COALESCE(s.low_stock_alert, ${ALERT_SQL}) AS alert_level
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
    low: own ? null : p.quantity <= p.alert_level,
    locations: rows.map((l) => ({
      locationId: l.id, code: l.code, name: l.name, type: l.type, status: l.status, isDefault: l.is_default,
      quantity: l.quantity, alertLevel: l.alert_level, low: l.quantity <= l.alert_level,
    })),
  });
}));

// Newest first. Filters: location, reason. The history stays after the product is deleted, but the
// product page is gone with it, so only existing products are served here.
productStockRoutes.get('/:id/movements', requirePerm('products', 'view'), h(async (req, res) => {
  if (!(await productName(req.params.id))) return fail(res, 404, 'Product not found');
  const { limit, page, offset } = paging(req);
  const conds = ['m.product_id = $1'];
  const params = [req.params.id];
  const add = (sql, v) => { params.push(v); conds.push(sql.replaceAll('$?', `$${params.length}`)); };
  const own = await seenLocation(req);
  if (own) add('m.location_id = $?', own);
  if (isUuid(req.query.location)) add('m.location_id = $?', req.query.location);
  if (MOVE_REASONS.includes(req.query.reason)) add('m.reason = $?', req.query.reason);
  const where = `WHERE ${conds.join(' AND ')}`;
  const total = (await query(`SELECT count(*)::int n FROM stock_movements m ${where}`, params)).rows[0].n;
  const { rows } = await query(
    `SELECT m.*, l.name AS location_name, trim(concat(u.first_name, ' ', u.last_name)) AS user_name
       FROM stock_movements m JOIN locations l ON l.id = m.location_id LEFT JOIN users u ON u.id = m.user_id
      ${where} ORDER BY m.created_at DESC, m.id LIMIT ${limit} OFFSET ${offset}`,
    params,
  );
  ok(res, {
    movements: rows.map((m) => ({
      id: m.id, locationId: m.location_id, locationName: m.location_name, delta: m.delta, balanceAfter: m.balance_after,
      reason: m.reason, note: m.note, refType: m.ref_type, refId: m.ref_id, refNumber: m.ref_number,
      userName: m.user_name || '', createdAt: m.created_at,
    })),
    pagination: pagination(total, page, limit),
  });
}));

// ---- mounted at /stock ------------------------------------------------------------------------------
export const stockAdjustRoutes = Router();

const CHANGE = 'Type how many to add (+) or take off (−)';
const adjustSchema = z.object({
  productId: z.string({ message: 'Select a product' }).uuid('Select a product'),
  locationId: z.string({ message: 'Choose a location' }).uuid('Choose a location'),
  change: z.coerce.number({ message: CHANGE }).int('Whole numbers only').min(-1e6).max(1e6).refine((v) => v !== 0, CHANGE),
  reason: z.string({ message: 'Say why the stock changes' }).trim().min(1, 'Say why the stock changes').max(500),
});

stockAdjustRoutes.post('/adjust', requirePerm('stock_adjustments', 'create'), h(async (req, res) => {
  const b = validate(adjustSchema, req.body, res);
  if (!b) return;
  if (!isAdmin(req) && req.user.location_id && req.user.location_id !== b.locationId) {
    return fail(res, 403, 'You can only adjust stock at your own location');
  }
  const result = await tx(async (client) => {
    // the product, then its row at the location: the order every stock change locks in
    const p = (await client.query(`SELECT id, name FROM products WHERE id = $1 FOR UPDATE`, [b.productId])).rows[0];
    if (!p) return { status: 404, message: 'Product not found' };
    const loc = (await client.query(`SELECT id, name, status FROM locations WHERE id = $1`, [b.locationId])).rows[0];
    if (!loc || !loc.status) return { errors: { locationId: 'Choose a location that is turned on' } };
    const before = (await client.query(
      `SELECT quantity FROM product_stock WHERE product_id = $1 AND location_id = $2 FOR UPDATE`, [p.id, loc.id],
    )).rows[0]?.quantity ?? 0;
    if (b.change < 0 && before + b.change < 0) {
      return { errors: { change: `Only ${Math.max(before, 0)} of "${p.name}" at ${loc.name}: the stock can't go below zero` } };
    }
    const after = await moveStock(client, {
      productId: p.id, locationId: loc.id, delta: b.change, reason: 'adjustment', ref: { type: 'adjustment' }, userId: req.user.id, note: b.reason,
    });
    const total = (await client.query(`SELECT quantity FROM products WHERE id = $1`, [p.id])).rows[0].quantity;
    return { name: p.name, loc, before, after, total };
  });
  if (result.status) return fail(res, result.status, result.message);
  if (result.errors) return fail(res, 422, 'Please fix the highlighted fields', result.errors);
  ok(
    res,
    { productId: b.productId, locationId: result.loc.id, locationName: result.loc.name, before: result.before, quantity: result.after, total: result.total },
    `${result.name} at ${result.loc.name}: ${result.before} → ${result.after}`,
    201,
  );
}));
