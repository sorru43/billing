import { Router } from 'express';
import { z } from 'zod';
import { query, tx } from '../db.js';
import { requirePerm, can, writesQuotes } from '../auth.js';
import { h, ok, fail, validate, paging, pagination, isUuid, likeEscape, blankUuid, conditions } from '../http.js';
import { ALERT_SQL, LOCATION_ALERT_SQL, saleLocation } from '../stock.js';
import { ownLocation, seesPrices, seesCost } from '../locationScope.js';
import { MINIMUM_SQL } from '../minPrice.js';
import { PRICE_LEVELS, pricesPerLocation, locationPriceMap } from '../locationPrices.js';
import { barcodeVariants } from '../barcodeLookup.js';
import { forecast, WINDOW_DAYS } from '../forecast.js';

// The Inventory page (REQ-18.01 to 18.04, 18.06): a card per turned-on location with its goods and their
// value, the goods of one card, and the price that applies there. Staff tied to a location get their own
// card only. Money follows the usual rules: no values or prices for a Location Manager (seesPrices), cost
// values and a product's minimum price only with "See cost prices" (seesCost). Stock on a card is what is on the shelf: a count below zero (sold
// before it was received) adds no units and no value.
const r = Router();

// A selling location's own selling price over the product's, for stock row `s` at location `l`, product `p`
// and its left joined location_prices row `lp`. `$1` is whether prices per location is on.
const OWN_PRICE_JOIN = `LEFT JOIN location_prices lp ON $1 AND l.can_sell AND lp.product_id = s.product_id AND lp.location_id = s.location_id`;
const PRICE_HERE = `coalesce(lp.selling_price, p.selling_price)`;

// ---- cards -------------------------------------------------------------------------------------------
// One grouped query: a row per turned-on location and, for someone who sees them all, one for the lot.
r.get('/cards', requirePerm('inventory', 'view'), h(async (req, res) => {
  const own = ownLocation(req);
  const perLocation = await pricesPerLocation();
  const { rows } = await query(
    `SELECT l.id, l.code, l.name, l.type, l.can_sell, l.is_default,
            (count(DISTINCT s.product_id) FILTER (WHERE s.quantity > 0))::int AS products,
            coalesce(sum(GREATEST(s.quantity, 0)), 0)::int AS units,
            coalesce(sum(GREATEST(s.quantity, 0) * ${PRICE_HERE}), 0) AS retail_value,
            coalesce(sum(GREATEST(s.quantity, 0) * p.cost), 0) AS cost_value
       FROM locations l
       LEFT JOIN product_stock s ON s.location_id = l.id
       LEFT JOIN products p ON p.id = s.product_id
       ${OWN_PRICE_JOIN}
      WHERE l.status AND ($2::uuid IS NULL OR l.id = $2)
      GROUP BY GROUPING SETS ((l.id, l.code, l.name, l.type, l.can_sell, l.is_default), ())
      ORDER BY (l.id IS NULL) DESC, l.is_default DESC, lower(l.name)`,
    [perLocation, own],
  );
  // on their way to each location: dispatched, not yet received (they count at neither end)
  const coming = new Map((await query(
    `SELECT to_location_id, sum(total_qty)::int AS units FROM stock_transfers WHERE status = 'dispatched' GROUP BY to_location_id`,
  )).rows.map((x) => [x.to_location_id, x.units]));
  const prices = seesPrices(req);
  const cost = seesCost(req);
  const card = (x) => ({
    locationId: x.id,
    name: x.id ? x.name : 'All locations',
    code: x.code || '',
    type: x.type || null,
    canSell: x.id ? x.can_sell : null,
    isDefault: x.is_default === true,
    products: x.products,
    units: x.units,
    inTransit: x.id ? coming.get(x.id) || 0 : [...coming.values()].reduce((a, n) => a + n, 0),
    ...(prices ? { retailValue: Number(x.retail_value) } : {}),
    ...(cost ? { costValue: Number(x.cost_value) } : {}),
  });
  // every turned-on location by name, for the transfer box: stock goes to locations they hold no card of
  const locations = (await query(`SELECT id, name FROM locations WHERE status ORDER BY is_default DESC, lower(name)`)).rows;
  ok(res, {
    // someone tied to a location has one card, so no card for the lot
    cards: rows.filter((x) => x.id || !own).map(card),
    locations,
    ownLocation: own,
    pricesPerLocation: perLocation,
  });
}));

// The category, brand and matrix pickers of the goods list.
r.get('/filters', requirePerm('inventory', 'view'), h(async (req, res) => {
  const [categories, brands, matrices] = await Promise.all([
    query(`SELECT id, name FROM categories WHERE status ORDER BY lower(name)`),
    query(`SELECT id, name FROM brands WHERE status ORDER BY lower(name)`),
    query(`SELECT id, name FROM product_matrices WHERE status ORDER BY lower(name) LIMIT 1000`),
  ]);
  ok(res, { categories: categories.rows, brands: brands.rows, matrices: matrices.rows });
}));

// ---- forecast ----------------------------------------------------------------------------------------
// What to reorder, when and how many (forecast.js). Units only, no money. Staff tied to a location get its
// stock and sales alone. The most urgent first; the counts per status follow the other filters.
const forecastFilters = z.object({
  category: blankUuid,
  brand: blankUuid,
  status: z.enum(['now', 'soon', 'ok', 'none']).optional().or(z.literal('')).transform((v) => v || null),
});
const URGENCY = { now: 0, soon: 1, ok: 2, none: 3 };
r.get('/forecast', requirePerm('inventory', 'view'), h(async (req, res) => {
  const { limit, page, offset, search } = paging(req);
  const b = validate(forecastFilters, req.query, res);
  if (!b) return;
  const { settings, rows } = await forecast(ownLocation(req));
  const word = search.toLowerCase();
  const codes = search ? barcodeVariants(search) : [];
  const everywhere = rows.filter((x) => (!b.brand || x.brand_id === b.brand)
    && (!word || x.name.toLowerCase().includes(word) || (x.barcode || '').toLowerCase().includes(word) || codes.includes(x.barcode)));
  const found = everywhere.filter((x) => !b.category || x.category_id === b.category);
  const counts = { now: 0, soon: 0, ok: 0, none: 0 };
  for (const x of found) counts[x.status]++;
  // the same per category, whichever one is picked: how many products per status, and what to order now
  const byCategory = new Map();
  for (const x of everywhere) {
    if (!byCategory.has(x.category_id)) byCategory.set(x.category_id, { id: x.category_id, name: x.category || '', products: 0, now: 0, soon: 0, ok: 0, none: 0, perDay: 0, stock: 0, onOrder: 0, orderQty: 0 });
    const c = byCategory.get(x.category_id);
    c.products++;
    c[x.status]++;
    c.perDay += x.perDay;
    c.stock += x.stock;
    c.onOrder += x.onOrder;
    if (x.status === 'now') c.orderQty += x.orderQty;
  }
  const categories = [...byCategory.values()].map((c) => ({ ...c, perDay: Math.round(c.perDay * 100) / 100 }))
    .sort((a, z2) => z2.now - a.now || z2.soon - a.soon || z2.perDay - a.perDay || a.name.localeCompare(z2.name));
  const list = found.filter((x) => !b.status || x.status === b.status)
    .sort((a, z2) => URGENCY[a.status] - URGENCY[z2.status] || (a.daysLeft ?? 0) - (z2.daysLeft ?? 0) || z2.orderQty - a.orderQty || a.name.localeCompare(z2.name));
  ok(res, {
    settings: { ...settings, windowDays: WINDOW_DAYS },
    counts,
    categories,
    products: list.slice(offset, offset + limit).map((x) => ({
      id: x.id, name: x.name, barcode: x.barcode || '', category: x.category || '', brand: x.brand || '',
      stock: x.stock, onOrder: x.onOrder, sold: x.sold, days: x.days, perDay: Math.round(x.perDay * 100) / 100,
      daysLeft: x.daysLeft, orderBy: x.orderBy, orderQty: x.orderQty, status: x.status,
    })),
    pagination: pagination(list.length, page, limit),
  });
}));

// ---- goods -------------------------------------------------------------------------------------------
const goodsFilters = z.object({
  // one card's location, or "all" (or blank) for the lot
  location: z.string().uuid().or(z.literal('all')).or(z.literal('')).optional().transform((v) => (v && v !== 'all' ? v : null)),
  category: blankUuid,
  brand: blankUuid,
  matrix: blankUuid,
  // low: above zero and at or below the alert level (at any location, for the lot); out: none left
  stock: z.enum(['low', 'out']).optional().or(z.literal('')).transform((v) => v || null),
  sort: z.enum(['qty', 'value']).optional().or(z.literal('')).transform((v) => v || null),
  // a scanned code: that product only (a 12-digit UPC and its 13-digit EAN are one code)
  barcode: z.string().trim().max(64).optional().default(''),
});

// What the card's location(s) hold of product `p`. `$1`: prices per location on, `$2`: the one location
// or null for every turned-on one. One location's qty is its count as it stands, below zero included; for
// the lot a count below zero adds nothing, as on the card: netting it would hide stock that is on a shelf.
const HELD = `LEFT JOIN LATERAL (
    SELECT sum(CASE WHEN $2::uuid IS NULL THEN GREATEST(s.quantity, 0) ELSE s.quantity END)::int AS qty,
           sum(GREATEST(s.quantity, 0))::int AS units,
           sum(GREATEST(s.quantity, 0) * ${PRICE_HERE}) AS retail_value,
           bool_or(s.quantity > 0 AND s.quantity <= ${LOCATION_ALERT_SQL}) AS low,
           max(${LOCATION_ALERT_SQL}) AS alert
      FROM product_stock s
      JOIN locations l ON l.id = s.location_id AND l.status
      ${OWN_PRICE_JOIN}
     WHERE s.product_id = p.id AND ($2::uuid IS NULL OR s.location_id = $2)
  ) held ON true`;

r.get('/goods', requirePerm('inventory', 'view'), h(async (req, res) => {
  const { limit, page, offset, search } = paging(req);
  const b = validate(goodsFilters, req.query, res);
  if (!b) return;
  const own = ownLocation(req);
  if (own && b.location && b.location !== own) return fail(res, 403, "You can only see your own location's goods");
  const locationId = own || b.location;
  const location = locationId
    ? (await query(`SELECT id, name, type, can_sell, status FROM locations WHERE id = $1`, [locationId])).rows[0]
    : null;
  if (locationId && (!location || !location.status)) return fail(res, 404, own ? 'Your location is turned off' : 'Location not found or turned off');
  const perLocation = await pricesPerLocation();
  const prices = seesPrices(req);
  const cost = seesCost(req);
  // its own prices apply at a selling location while prices per location is on
  const ownPrices = Boolean(location && location.can_sell && perLocation);

  // a product turned off since is still listed while some of it is on the shelf
  const f = conditions(['(p.status OR coalesce(held.qty, 0) <> 0)'], [perLocation, locationId]);
  if (b.category) f.add('p.category_id = $?', b.category);
  if (b.brand) f.add('p.brand_id = $?', b.brand);
  if (b.matrix) f.add('p.matrix_id = $?', b.matrix);
  if (b.barcode) f.add('p.barcode = ANY($?::text[])', barcodeVariants(b.barcode));
  if (search) {
    // a scanned code also matches its other UPC/EAN form
    f.params.push(likeEscape(search), barcodeVariants(search));
    const n = f.params.length;
    f.conds.push(`(p.name ILIKE $${n - 1} OR p.barcode ILIKE $${n - 1} OR p.barcode = ANY($${n}::text[]))`);
  }
  if (b.stock === 'low') f.conds.push('held.low');
  if (b.stock === 'out') f.conds.push('coalesce(held.qty, 0) <= 0');
  const from = `FROM products p ${HELD}`;
  const total = (await query(`SELECT count(*)::int n ${from} ${f.where()}`, f.params)).rows[0].n;
  const order = { qty: 'coalesce(held.qty, 0) DESC,', value: prices ? 'coalesce(held.retail_value, 0) DESC,' : '' }[b.sort] || '';
  const { rows } = await query(
    `SELECT p.id, p.name, p.barcode, p.status, p.cost, p.matrix_id, ${PRICE_LEVELS.map((level) => `p.${level}`).join(', ')},
            c.name AS category_name, br.name AS brand_name, m.name AS matrix_name,
            coalesce(held.qty, 0) AS qty, coalesce(held.units, 0) AS units, coalesce(held.retail_value, 0) AS retail_value,
            coalesce(held.low, false) AS low, coalesce(held.alert, ${ALERT_SQL}) AS alert, ${MINIMUM_SQL} AS minimum
       ${from}
       LEFT JOIN categories c ON c.id = p.category_id
       LEFT JOIN brands br ON br.id = p.brand_id
       LEFT JOIN product_matrices m ON m.id = p.matrix_id
      ${f.where()} ORDER BY ${order} lower(p.name), p.id LIMIT ${limit} OFFSET ${offset}`,
    f.params,
  );
  const ids = rows.map((p) => p.id);
  // the location's own levels, to show which price applies and for the price box
  const here = ownPrices && prices && ids.length
    ? new Map((await query(
      `SELECT product_id, ${PRICE_LEVELS.join(', ')} FROM location_prices WHERE location_id = $1 AND product_id = ANY($2::uuid[])`,
      [location.id, ids],
    )).rows.map((x) => [x.product_id, x]))
    : new Map();
  // for the lot: where each product is, so its qty can be changed or moved from the right place
  const spread = new Map();
  if (!location && ids.length) {
    const cells = (await query(
      `SELECT s.product_id, s.location_id, s.quantity FROM product_stock s JOIN locations l ON l.id = s.location_id AND l.status
        WHERE s.product_id = ANY($1::uuid[]) AND s.quantity <> 0`,
      [ids],
    )).rows;
    for (const c of cells) spread.set(c.product_id, [...(spread.get(c.product_id) || []), { locationId: c.location_id, quantity: c.quantity }]);
  }
  const goods = rows.map((p) => {
    const lp = here.get(p.id);
    const level = (k) => ({ product: Number(p[k]), own: lp && lp[k] !== null ? Number(lp[k]) : null });
    return {
      id: p.id,
      name: p.name,
      barcode: p.barcode || '',
      category: p.category_name || '',
      brand: p.brand_name || '',
      matrix: p.matrix_id ? { id: p.matrix_id, name: p.matrix_name } : null,
      status: p.status,
      quantity: p.qty,
      alertLevel: p.alert,
      low: p.low,
      ...(location ? {} : { byLocation: spread.get(p.id) || [] }),
      ...(prices ? {
        price: lp && lp.selling_price !== null ? Number(lp.selling_price) : Number(p.selling_price),
        prices: Object.fromEntries(PRICE_LEVELS.map((k) => [k, level(k)])),
        retailValue: Number(p.retail_value),
      } : {}),
      // minimum: what the price box warns below (REQ-11.09)
      ...(cost ? { cost: Number(p.cost), costValue: Math.round(p.units * Number(p.cost) * 100) / 100, minimum: Number(p.minimum) } : {}),
    };
  });
  ok(res, {
    goods,
    pagination: pagination(total, page, limit),
    location: location ? { id: location.id, name: location.name, type: location.type, canSell: location.can_sell, ownPrices } : null,
  });
}));

// ---- prices ------------------------------------------------------------------------------------------
// The levels a location prices itself, for the invoice and quotation screens: ?location, else where this
// user would sell from (stock.js saleLocation). {} with prices per location off.
r.get('/prices', h(async (req, res) => {
  if (!can(req, 'invoices', 'create') && !can(req, 'invoices', 'edit') && !writesQuotes(req)) return fail(res, 403, 'You do not have permission to do this');
  const loc = await saleLocation({ query }, ownLocation(req), isUuid(req.query.location) ? req.query.location : null);
  ok(res, { locationId: loc.id || null, prices: loc.id ? await locationPriceMap({ query }, loc.id) : {} });
}));

const amount = z.coerce.number({ message: 'Type a price' }).min(0, "A price can't be negative").max(1e11);
const blankAmount = z.preprocess((v) => (v === '' || v === undefined ? null : v), amount.nullable());
const priceSchema = z.object({
  // what the screen believes it is changing: one location's own prices, or the product's everywhere
  target: z.enum(['location', 'product']),
  locationId: z.string().uuid('Choose a location').or(z.literal('')).or(z.null()).transform((v) => v || null).optional(),
  // a level left out stays as it is; at a location, blank goes back to the product's price
  prices: z.object(Object.fromEntries(PRICE_LEVELS.map((k) => [k, blankAmount.optional()]))),
});

// Change the price that applies (REQ-18.04, 18.06): a selling location's own while prices per location
// is on, else the product's. Needs Products edit, like the product form.
r.put('/prices/:productId', requirePerm('inventory', 'view'), requirePerm('products', 'edit'), h(async (req, res) => {
  if (!seesPrices(req)) return fail(res, 403, 'Only staff who see prices can change a price');
  if (!isUuid(req.params.productId)) return fail(res, 404, 'Product not found');
  const b = validate(priceSchema, req.body, res);
  if (!b) return;
  const levels = PRICE_LEVELS.filter((k) => b.prices[k] !== undefined);
  if (!levels.length) return fail(res, 422, 'Nothing to save');
  const own = ownLocation(req);
  const result = await tx(async (client) => {
    const p = (await client.query(`SELECT id, name, ${PRICE_LEVELS.join(', ')} FROM products WHERE id = $1 FOR UPDATE`, [req.params.productId])).rows[0];
    if (!p) return { status: 404, message: 'Product not found' };
    const loc = b.locationId ? (await client.query(`SELECT id, name, can_sell, status FROM locations WHERE id = $1`, [b.locationId])).rows[0] : null;
    if (b.locationId && (!loc || !loc.status)) return { status: 404, message: 'Location not found or turned off' };
    const applies = loc && loc.can_sell && (await pricesPerLocation(client)) ? 'location' : 'product';
    // a screen opened before the setting or the location changed would price the wrong thing
    if (applies !== b.target) {
      return {
        status: 409,
        message: applies === 'product'
          ? `${loc ? `${loc.name} has no prices of its own now` : 'No location was chosen'}: this would change the price everywhere. Reload the page.`
          : `${loc.name} has its own prices now. Reload the page.`,
      };
    }
    if (applies === 'location') {
      if (own && own !== loc.id) return { status: 403, message: "You can only change your own location's prices" };
      const stored = (await client.query(`SELECT ${PRICE_LEVELS.join(', ')} FROM location_prices WHERE product_id = $1 AND location_id = $2 FOR UPDATE`, [p.id, loc.id])).rows[0];
      const next = Object.fromEntries(PRICE_LEVELS.map((k) => [k, b.prices[k] !== undefined ? b.prices[k] : stored?.[k] ?? null]));
      if (PRICE_LEVELS.every((k) => next[k] === null)) {
        await client.query(`DELETE FROM location_prices WHERE product_id = $1 AND location_id = $2`, [p.id, loc.id]);
      } else {
        await client.query(
          `INSERT INTO location_prices (product_id, location_id, ${PRICE_LEVELS.join(', ')}, updated_by) VALUES ($1, $2, $3, $4, $5, $6)
           ON CONFLICT (product_id, location_id) DO UPDATE SET selling_price = EXCLUDED.selling_price,
             top_customer_price = EXCLUDED.top_customer_price, jobber_price = EXCLUDED.jobber_price, updated_by = EXCLUDED.updated_by, updated_at = now()`,
          [p.id, loc.id, ...PRICE_LEVELS.map((k) => next[k]), req.user.id],
        );
      }
      return { name: p.name, at: loc.name, prices: Object.fromEntries(PRICE_LEVELS.map((k) => [k, { product: Number(p[k]), own: next[k] === null ? null : Number(next[k]) }])) };
    }
    const errors = {};
    for (const k of levels) if (b.prices[k] === null) errors[`prices.${k}`] = 'Type a price';
    if (Object.keys(errors).length) return { errors };
    const next = Object.fromEntries(PRICE_LEVELS.map((k) => [k, b.prices[k] !== undefined ? b.prices[k] : p[k]]));
    await client.query(
      `UPDATE products SET selling_price = $1, top_customer_price = $2, jobber_price = $3, updated_at = now() WHERE id = $4`,
      [...PRICE_LEVELS.map((k) => next[k]), p.id],
    );
    return { name: p.name, at: null, prices: Object.fromEntries(PRICE_LEVELS.map((k) => [k, { product: Number(next[k]), own: null }])) };
  });
  if (result.errors) return fail(res, 422, 'Please fix the highlighted fields', result.errors);
  if (result.status) return fail(res, result.status, result.message);
  ok(res, { productId: req.params.productId, target: b.target, prices: result.prices }, result.at ? `Price of ${result.name} at ${result.at} saved` : `Price of ${result.name} saved for every location`);
}));

export default r;
