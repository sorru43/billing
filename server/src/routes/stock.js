import { Router } from 'express';
import { z } from 'zod';
import { query, tx } from '../db.js';
import { requirePerm } from '../auth.js';
import { h, ok, fail, validate, paging, pagination, likeEscape, blankUuid, conditions } from '../http.js';
import { LOCATION_ALERT_SQL, moveStock } from '../stock.js';
import { toCsv } from '../pdf.js';
import { stockScope, ownLocation } from '../locationScope.js';

// Stock by Location (Module 8): every active product against the turned-on locations, with a Total of
// the columns shown. Someone who sees one location (locationScope.js) gets only its column.
// Also stock adjustments: a signed change at one location with a reason, never below zero.
const r = Router();

const filters = z.object({
  location: blankUuid,
  category: blankUuid,
  brand: blankUuid,
  q: z.string().trim().max(100).optional().default(''),
  // low: at or below the alert level somewhere, above zero; refill: zero at a shop while a warehouse has some
  filter: z.enum(['low', 'refill']).optional().or(z.literal('')).transform((v) => v || null),
});

// The columns this user sees: the turned-on locations, default first, narrowed to ?location or their own.
async function columns(scope, b) {
  const only = scope?.id || b.location;
  const { rows } = await query(
    `SELECT id, code, name, type FROM locations WHERE status ${only ? 'AND id = $1' : ''} ORDER BY is_default DESC, lower(name)`,
    only ? [only] : [],
  );
  return rows;
}

function where(b, cols) {
  const { add, params, where: sql } = conditions(['p.status']);
  if (b.category) add('p.category_id = $?', b.category);
  if (b.brand) add('p.brand_id = $?', b.brand);
  if (b.q) add('(p.name ILIKE $? OR p.barcode ILIKE $?)', likeEscape(b.q));
  const shown = cols.map((c) => c.id);
  if (b.filter === 'low') {
    add(`EXISTS (SELECT 1 FROM product_stock s WHERE s.product_id = p.id AND s.location_id = ANY($?::uuid[])
                  AND s.quantity > 0 AND s.quantity <= ${LOCATION_ALERT_SQL})`, shown);
  }
  // A shop with no stock row has never held the product: that counts as zero. One side of the pair must
  // be a column shown, so staff tied to a location only see refills in or out of it.
  if (b.filter === 'refill') {
    add(`EXISTS (SELECT 1 FROM product_stock ws
                  JOIN locations w ON w.id = ws.location_id AND w.type = 'warehouse' AND w.status
                  JOIN locations sh ON sh.type = 'shop' AND sh.status
                  LEFT JOIN product_stock ss ON ss.location_id = sh.id AND ss.product_id = p.id
                 WHERE ws.product_id = p.id AND ws.quantity > 0 AND coalesce(ss.quantity, 0) <= 0
                   AND (sh.id = ANY($?::uuid[]) OR w.id = ANY($?::uuid[])))`, shown);
  }
  return { sql: sql(), params };
}

// A fixed few queries: the count, the products, their stock at the columns, the refill suggestion.
// own: a tied user's location; a refill suggestion then has it at one end, or there is none.
async function grid(scope, b, { limit, offset, own = null } = {}) {
  const cols = await columns(scope, b);
  const w = where(b, cols);
  const page = limit ? `LIMIT ${limit} OFFSET ${offset}` : '';
  const total = cols.length && limit ? (await query(`SELECT count(*)::int n FROM products p ${w.sql}`, w.params)).rows[0].n : 0;
  const products = cols.length
    ? (await query(
      `SELECT p.id, p.name, p.barcode, c.name AS category_name, br.name AS brand_name
         FROM products p LEFT JOIN categories c ON c.id = p.category_id LEFT JOIN brands br ON br.id = p.brand_id
        ${w.sql} ORDER BY lower(p.name), p.id ${page}`,
      w.params,
    )).rows
    : [];
  const ids = products.map((p) => p.id);
  const cells = ids.length
    ? (await query(
      `SELECT s.product_id, s.location_id, s.quantity, ${LOCATION_ALERT_SQL} AS alert
         FROM product_stock s JOIN products p ON p.id = s.product_id
        WHERE s.product_id = ANY($1::uuid[]) AND s.location_id = ANY($2::uuid[])`,
      [ids, cols.map((c) => c.id)],
    )).rows
    : [];
  // The shop to fill (default first, then by name) from the warehouse holding the most.
  const refill = b.filter === 'refill' && ids.length
    ? (await query(
      `SELECT DISTINCT ON (ws.product_id) ws.product_id, w.id AS from_id, w.name AS from_name, sh.id AS to_id, sh.name AS to_name
         FROM product_stock ws
         JOIN locations w ON w.id = ws.location_id AND w.type = 'warehouse' AND w.status
         JOIN locations sh ON sh.type = 'shop' AND sh.status
         LEFT JOIN product_stock ss ON ss.location_id = sh.id AND ss.product_id = ws.product_id
        WHERE ws.quantity > 0 AND coalesce(ss.quantity, 0) <= 0 AND (sh.id = ANY($1::uuid[]) OR w.id = ANY($1::uuid[]))
          AND ws.product_id = ANY($2::uuid[]) ${own ? 'AND (sh.id = $3 OR w.id = $3)' : ''}
        ORDER BY ws.product_id, sh.is_default DESC, lower(sh.name), ws.quantity DESC, lower(w.name)`,
      own ? [cols.map((c) => c.id), ids, own] : [cols.map((c) => c.id), ids],
    )).rows
    : [];
  const suggest = new Map(refill.map((x) => [x.product_id, { fromLocationId: x.from_id, fromName: x.from_name, toLocationId: x.to_id, toName: x.to_name }]));
  const byProduct = new Map();
  for (const c of cells) {
    if (!byProduct.has(c.product_id)) byProduct.set(c.product_id, []);
    byProduct.get(c.product_id).push(c);
  }
  const rows = products.map((p) => {
    const mine = byProduct.get(p.id) || [];
    const stock = Object.fromEntries(cols.map((c) => [c.id, 0]));
    for (const c of mine) stock[c.location_id] = c.quantity;
    return {
      id: p.id,
      name: p.name,
      barcode: p.barcode || '',
      category: p.category_name || '',
      brand: p.brand_name || '',
      stock,
      low: mine.filter((c) => c.quantity > 0 && c.quantity <= c.alert).map((c) => c.location_id),
      total: mine.reduce((a, c) => a + c.quantity, 0),
      refill: suggest.get(p.id) || null,
    };
  });
  return { cols, rows, total };
}

const colOut = (c) => ({ id: c.id, code: c.code, name: c.name, type: c.type });

r.get('/', requirePerm('stock_locations', 'view'), h(async (req, res) => {
  const { limit, page, offset, search } = paging(req);
  const b = validate(filters, { ...req.query, q: req.query.q ?? search }, res);
  if (!b) return;
  const scope = await stockScope(req);
  const g = await grid(scope, b, { limit, offset, own: ownLocation(req) });
  // stockLocation: the one location this user sees (null = every location), as on /products
  ok(res, { locations: g.cols.map(colOut), products: g.rows, pagination: pagination(g.total, page, limit), stockLocation: scope });
}));

// The filtered grid, every page, as a spreadsheet (CSV with a BOM so Excel opens it as UTF-8).
r.get('/export', requirePerm('stock_locations', 'view'), h(async (req, res) => {
  const b = validate(filters, { ...req.query, q: req.query.q ?? req.query.search ?? '' }, res);
  if (!b) return;
  const g = await grid(await stockScope(req), b, { own: ownLocation(req) });
  const csvColumns = [
    { key: 'name', label: 'Product' },
    { key: 'barcode', label: 'Barcode' },
    { key: 'category', label: 'Category' },
    { key: 'brand', label: 'Brand' },
    ...g.cols.map((c) => ({ key: c.id, label: c.name })),
    { key: 'total', label: 'Total' },
  ];
  const csv = toCsv(csvColumns, g.rows.map((x) => ({ ...x, ...x.stock })));
  res.set('Content-Type', 'text/csv; charset=utf-8');
  res.set('Content-Disposition', `attachment; filename="stock-by-location-${new Date().toISOString().slice(0, 10)}.csv"`);
  res.send('\ufeff' + csv);
}));

const CHANGE = 'Type how many to add (+) or take off (−)';
const adjustSchema = z.object({
  productId: z.string({ message: 'Select a product' }).uuid('Select a product'),
  locationId: z.string({ message: 'Choose a location' }).uuid('Choose a location'),
  // a number, or a whole number typed as text; anything else (true, "", "3abc") is refused, not coerced
  change: z.preprocess(
    (v) => (typeof v === 'string' && /^\s*[+-]?\d+\s*$/.test(v) ? Number(v) : v),
    z.number({ message: CHANGE }).int('Whole numbers only').min(-1e6).max(1e6).refine((v) => v !== 0, CHANGE),
  ),
  reason: z.string({ message: 'Say why the stock changes' }).trim().min(1, 'Say why the stock changes').max(500),
});

r.post('/adjust', requirePerm('stock_adjustments', 'create'), h(async (req, res) => {
  const b = validate(adjustSchema, req.body, res);
  if (!b) return;
  const own = ownLocation(req);
  if (own && own !== b.locationId) return fail(res, 403, 'You can only adjust stock at your own location');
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
  // the product total counts every location: not for someone who sees one (stockScope)
  const scoped = Boolean(await stockScope(req));
  ok(
    res,
    { productId: b.productId, locationId: result.loc.id, locationName: result.loc.name, before: result.before, quantity: result.after, ...(scoped ? {} : { total: result.total }) },
    `${result.name} at ${result.loc.name}: ${result.before} → ${result.after}`,
    201,
  );
}));

export default r;
