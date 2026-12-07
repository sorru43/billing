import { Router } from 'express';
import { z } from 'zod';
import { query, tx } from '../db.js';
import { requirePerm } from '../auth.js';
import { h, ok, fail, validate, paging, pagination, likeEscape, blankUuid, conditions } from '../http.js';
import { LOCATION_ALERT_SQL, adjustReasons, moveStock } from '../stock.js';
import { barcodeVariants } from '../barcodeLookup.js';
import { toCsv } from '../pdf.js';
import { stockScope, ownLocation } from '../locationScope.js';

// Stock by Location (Module 8): every active product against the turned-on locations, with a Total of
// the columns shown. Someone who sees one location (locationScope.js) gets only its column.
// Also counting stock: the new count of products at a location, with a reason and a note.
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

// ---- counting stock (REQ-15) -------------------------------------------------------------------------
const OWN_ONLY = 'You can only count stock at your own location';

// The products a stock take can add: active ones by name or barcode, with what the location holds now.
r.get('/count/products', requirePerm('stock_adjustments', 'create'), h(async (req, res) => {
  const b = validate(z.object({
    locationId: z.string({ message: 'Choose a location' }).uuid('Choose a location'),
    q: z.string().trim().max(100).optional().default(''),
  }), req.query, res);
  if (!b) return;
  const own = ownLocation(req);
  if (own && own !== b.locationId) return fail(res, 403, OWN_ONLY);
  const codes = barcodeVariants(b.q);
  const { rows } = await query(
    `SELECT p.id, p.name, p.barcode, coalesce(s.quantity, 0) AS quantity
       FROM products p LEFT JOIN product_matrices m ON m.id = p.matrix_id
       LEFT JOIN product_stock s ON s.product_id = p.id AND s.location_id = $1
      WHERE p.status AND (p.matrix_id IS NULL OR m.status) AND ($2 = '' OR p.name ILIKE $3 OR p.barcode = ANY($4::text[]))
      ORDER BY (p.barcode = ANY($4::text[])) DESC NULLS LAST, lower(p.name), p.id LIMIT 15`,
    [b.locationId, b.q, likeEscape(b.q), codes],
  );
  // exact: the barcode typed or scanned is this product's, so the screen adds it without a pick
  ok(res, rows.map((p) => ({ id: p.id, name: p.name, barcode: p.barcode || '', quantity: p.quantity, exact: Boolean(p.barcode && codes.includes(p.barcode)) })));
}));

const COUNT = 'Type the count: a whole number, 0 or more';
const RELOAD = 'Reload the stock and count again';
// a number, or a whole number typed as text; anything else (true, "", "3 boxes") is refused, not coerced
const counted = z.preprocess(
  (v) => (typeof v === 'string' && /^\s*\d+\s*$/.test(v) ? Number(v) : v),
  z.number({ message: COUNT }).int(COUNT).min(0, COUNT).max(1e6, 'At most 1,000,000'),
);
const countSchema = z.object({
  lines: z.array(z.object({
    productId: z.string({ message: 'Select a product' }).uuid('Select a product'),
    locationId: z.string({ message: 'Choose a location' }).uuid('Choose a location'),
    count: counted,
    // what the screen showed when the count was typed (below zero after out-of-stock selling)
    seen: z.number({ message: RELOAD }).int(RELOAD),
    // both are needed only on a line that changes the stock
    reasonKey: z.string().trim().max(80).optional().default(''),
    note: z.string().trim().max(500, 'At most 500 characters').optional().default(''),
  }), { message: 'Add at least one product' }).min(1, 'Add at least one product').max(500, 'At most 500 products in one save'),
});

// Sets what locations hold to the numbers counted: one line (Stock by Location, the product page) or a
// whole stock take, saved together or not at all. The count is the truth, but only against the stock the
// screen showed: when a sale or another change got in between, nothing is saved and the screen gets the
// new figures to check (409, `changed`). Each line that differs from the stock is its own stock movement,
// with its reason and note; a line that confirms the stock writes nothing and needs neither.
r.post('/count', requirePerm('stock_adjustments', 'create'), h(async (req, res) => {
  const b = validate(countSchema, req.body, res);
  if (!b) return;
  const own = ownLocation(req);
  if (own && b.lines.some((l) => l.locationId !== own)) return fail(res, 403, OWN_ONLY);
  const errors = {};
  const reasons = new Map((await adjustReasons()).map((x) => [x.key, x]));
  const listed = new Set();
  b.lines.forEach((l, i) => {
    const key = `${l.productId} ${l.locationId}`;
    if (listed.has(key)) errors[`lines.${i}.productId`] = 'This product is on the list twice';
    listed.add(key);
    if (l.count === l.seen) return;
    if (!reasons.has(l.reasonKey)) errors[`lines.${i}.reasonKey`] = l.reasonKey ? 'Choose a reason from the list' : 'Choose a reason';
    if (!l.note) errors[`lines.${i}.note`] = 'Add a note: say what happened';
  });
  if (Object.keys(errors).length) return fail(res, 422, 'Please fix the highlighted fields', errors);

  const productIds = [...new Set(b.lines.map((l) => l.productId))].sort();
  const locationIds = [...new Set(b.lines.map((l) => l.locationId))];
  const result = await tx(async (client) => {
    // every product in id order, then their rows at the locations: the order every stock change locks in
    const products = new Map((await client.query(
      `SELECT id, name FROM products WHERE id = ANY($1::uuid[]) ORDER BY id FOR UPDATE`, [productIds],
    )).rows.map((p) => [p.id, p]));
    const locations = new Map((await client.query(
      `SELECT id, name, status FROM locations WHERE id = ANY($1::uuid[])`, [locationIds],
    )).rows.map((l) => [l.id, l]));
    const held = new Map((await client.query(
      `SELECT product_id, location_id, quantity FROM product_stock
        WHERE product_id = ANY($1::uuid[]) AND location_id = ANY($2::uuid[]) ORDER BY product_id, location_id FOR UPDATE`,
      [productIds, locationIds],
    )).rows.map((s) => [`${s.product_id} ${s.location_id}`, s.quantity]));
    const bad = {};
    b.lines.forEach((l, i) => {
      if (!products.has(l.productId)) bad[`lines.${i}.productId`] = 'This product no longer exists';
      else if (!locations.get(l.locationId)?.status) bad[`lines.${i}.locationId`] = own ? 'Your location is turned off: ask office staff' : 'Choose a location that is turned on';
    });
    if (Object.keys(bad).length) return { errors: bad };
    const lines = b.lines.map((l, line) => ({
      ...l, line, name: products.get(l.productId).name, locationName: locations.get(l.locationId).name,
      before: held.get(`${l.productId} ${l.locationId}`) ?? 0,
    }));
    const changed = lines.filter((l) => l.before !== l.seen);
    if (changed.length) return { changed };
    for (const l of lines) {
      if (l.count === l.before) continue;
      await moveStock(client, {
        productId: l.productId, locationId: l.locationId, delta: l.count - l.before, reason: 'adjustment', ref: { type: 'adjustment' },
        userId: req.user.id, note: l.note, adjustReason: reasons.get(l.reasonKey),
      });
    }
    const totals = new Map((await client.query(`SELECT id, quantity FROM products WHERE id = ANY($1::uuid[])`, [productIds])).rows.map((p) => [p.id, p.quantity]));
    return { lines, totals };
  });
  if (result.errors) return fail(res, 422, 'Please fix the highlighted fields', result.errors);
  if (result.changed) {
    const [first] = result.changed;
    return res.status(409).json({
      success: false,
      message: b.lines.length === 1
        ? `The stock of ${first.name} at ${first.locationName} changed to ${first.before} meanwhile. Nothing was saved: check the count and save again.`
        : `The stock of ${result.changed.length === 1 ? '1 product' : `${result.changed.length} products`} changed while you were counting. Nothing was saved: check the lines marked and save again.`,
      changed: result.changed.map((l) => ({ line: l.line, productId: l.productId, locationId: l.locationId, quantity: l.before })),
    });
  }
  // the product total counts every location: not for someone who sees one (stockScope)
  const scoped = Boolean(await stockScope(req));
  const lines = result.lines.map((l) => ({
    productId: l.productId, name: l.name, locationId: l.locationId, locationName: l.locationName, before: l.before, quantity: l.count,
    ...(scoped ? {} : { total: result.totals.get(l.productId) }),
  }));
  const moved = lines.filter((l) => l.before !== l.quantity).length;
  const one = lines.length === 1 ? lines[0] : null;
  const message = one
    ? (moved ? `${one.name} at ${one.locationName}: ${one.before} → ${one.quantity}` : `${one.name} at ${one.locationName}: still ${one.quantity}, nothing changed`)
    : `Stock take saved: ${moved} of ${lines.length} counts changed the stock`;
  ok(res, { lines, moved }, message, moved ? 201 : 200);
}));

export default r;
