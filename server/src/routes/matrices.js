import { Router } from 'express';
import { z } from 'zod';
import { query, tx } from '../db.js';
import { requirePerm, can, writesQuotes } from '../auth.js';
import { h, ok, fail, validate, paging, pagination, isUuid, likeEscape } from '../http.js';
import { barcodeVariants } from '../barcodeLookup.js';
import { variantName, MAX_VALUES, MAX_VARIANTS } from '../matrixGroups.js';
import { LOWER_MARGIN_REFUSED, mayLowerMargin, lowersMargin, LOWER_COST_REFUSED, mayLowerCost, lowersCost } from '../minPrice.js';
import { setStockAt, stockAt, receiveLocation, FORM_CHANGE_REFUSED, OPENING_BELOW_ZERO, unitsElsewhere, elsewhereMessage, onTheWayRefusal } from '../stock.js';
import { stockScope, ownLocation, OWN_ALERT, ownQtySql, hiddenPrices, withoutPrices, storedPrices, omitPrices } from '../locationScope.js';

// Matrix items: a parent with one or two attributes (e.g. Flavor x Size). Each
// variant is stored as an ordinary product row (matrix_id, option1, option2), so
// it has its own barcode and stock and sells on invoices like any product.
const r = Router();

const price = (label) =>
  z.coerce.number({ error: `${label} must be a number` }).min(0, `${label} cannot be negative`).max(1e11);
const optName = z.string().trim().max(40);
// blank = use the default alert level (stock.js)
const alertLevel = z.preprocess(
  (v) => (v === '' || v === undefined ? null : v),
  z.coerce.number().int('Alert level must be a whole number').min(0, 'Alert level cannot be negative').max(1e9).nullable(),
).default(null);
const optionalUuid = (msg) => z.preprocess((v) => (v === '' || v === undefined ? null : v), z.string().uuid(msg).nullable()).default(null);
const optValue = z.string().trim().min(1, 'Value cannot be empty').max(60);

const variantSchema = z.object({
  id: z.string().uuid().optional(),
  option1: optValue,
  option2: z.string().trim().max(60).default(''),
  barcode: z.string().trim().max(64).regex(/^[A-Za-z0-9\-_.]*$/, 'Barcode may only contain letters, numbers, - _ .').default(''),
  // may be below zero when out-of-stock selling is on (sold before the stock was received).
  // Left out on an existing variant = keep its stock as it is now (see products.js); new variant: 0.
  quantity: z.coerce.number().int('Quantity must be a whole number').min(-1e9).max(1e9).optional(),
  cost: price('Cost'),
  selling_price: price('Selling price'),
  top_customer_price: price('Top customer price'),
  jobber_price: price('Jobber price'),
  status: z.boolean().default(true),
  low_stock_alert: alertLevel,
});

const matrixFields = {
  name: z.string().trim().min(1, 'Name is required').max(150),
  category_id: z.string().uuid('Category is required'),
  brand_id: optionalUuid('Choose a brand'),
  low_stock_alert: alertLevel,
  description: z.string().max(5000).default(''),
  status: z.boolean().default(true),
  attr1_name: optName.min(1, 'Attribute name is required'),
  attr1_values: z.array(optValue).min(1, 'Add at least one value').max(MAX_VALUES, `At most ${MAX_VALUES} values`),
  attr2_name: optName.default(''),
  attr2_values: z.array(optValue).max(MAX_VALUES, `At most ${MAX_VALUES} values`).default([]),
  cost: price('Cost'),
  selling_price: price('Selling price'),
  top_customer_price: price('Top customer price'),
  jobber_price: price('Jobber price'),
  variants: z.array(variantSchema).min(1, 'Add at least one variant').max(MAX_VARIANTS, `At most ${MAX_VARIANTS} variants in one matrix item`),
};
const checkMatrix = (b, ctx) => {
  const dup = (vals) => vals.find((v, i) => vals.findIndex((x) => x.toLowerCase() === v.toLowerCase()) !== i);
  const d1 = dup(b.attr1_values);
  if (d1) ctx.addIssue({ code: 'custom', path: ['attr1_values'], message: `"${d1}" is listed twice` });
  const d2 = dup(b.attr2_values);
  if (d2) ctx.addIssue({ code: 'custom', path: ['attr2_values'], message: `"${d2}" is listed twice` });
  if (b.attr2_name && !b.attr2_values.length) ctx.addIssue({ code: 'custom', path: ['attr2_values'], message: 'Add at least one value' });
  if (!b.attr2_name && b.attr2_values.length) ctx.addIssue({ code: 'custom', path: ['attr2_name'], message: 'Attribute name is required' });
  if (b.attr2_name && b.attr2_name.toLowerCase() === b.attr1_name.toLowerCase())
    ctx.addIssue({ code: 'custom', path: ['attr2_name'], message: 'Use a different name from the first attribute' });

  const v1 = new Set(b.attr1_values.map((v) => v.toLowerCase()));
  const v2 = new Set(b.attr2_values.map((v) => v.toLowerCase()));
  const seen = new Map();
  const barcodes = new Map();
  b.variants.forEach((v, i) => {
    if (!v1.has(v.option1.toLowerCase())) ctx.addIssue({ code: 'custom', path: ['variants', i, 'option1'], message: `"${v.option1}" is not a ${b.attr1_name} value` });
    if (b.attr2_name ? !v2.has(v.option2.toLowerCase()) : v.option2)
      ctx.addIssue({ code: 'custom', path: ['variants', i, 'option2'], message: `"${v.option2}" is not a ${b.attr2_name || 'second attribute'} value` });
    const key = `${v.option1.toLowerCase()}\u0000${v.option2.toLowerCase()}`;
    if (seen.has(key)) ctx.addIssue({ code: 'custom', path: ['variants', i, 'option1'], message: 'This combination is listed twice' });
    seen.set(key, i);
    if (v.barcode) {
      const bk = v.barcode.toLowerCase();
      if (barcodes.has(bk)) ctx.addIssue({ code: 'custom', path: ['variants', i, 'barcode'], message: `Same barcode as another variant` });
      barcodes.set(bk, i);
    }
  });
};

// The price fields someone doesn't see (locationScope.js hiddenPrices: the cost, or all of them) are not
// taken from them: see pricesFor below.
const schemaWithout = (hidden) => z
  .object({ ...matrixFields, variants: z.array(variantSchema.omit(omitPrices(hidden))).min(1, 'Add at least one variant').max(MAX_VARIANTS, `At most ${MAX_VARIANTS} variants in one matrix item`) })
  .omit(omitPrices(hidden))
  .superRefine(checkMatrix);

const outMatrix = (m) => ({
  id: m.id,
  name: m.name,
  category_id: m.category_id,
  category: m.category_id ? { id: m.category_id, name: m.category_name } : null,
  brand_id: m.brand_id,
  brand: m.brand_id ? { id: m.brand_id, name: m.brand_name } : null,
  low_stock_alert: m.low_stock_alert,
  description: m.description,
  status: m.status,
  attr1_name: m.attr1_name,
  attr1_values: m.attr1_values,
  attr2_name: m.attr2_name,
  attr2_values: m.attr2_values,
  cost: m.cost,
  selling_price: m.selling_price,
  top_customer_price: m.top_customer_price,
  jobber_price: m.jobber_price,
  createdAt: m.created_at,
  updatedAt: m.updated_at,
});

const outVariant = (p) => ({
  id: p.id,
  name: p.name,
  option1: p.option1,
  option2: p.option2,
  barcode: p.barcode || '',
  quantity: p.own_qty ?? p.quantity,
  cost: p.cost,
  selling_price: p.selling_price,
  top_customer_price: p.top_customer_price,
  jobber_price: p.jobber_price,
  description: p.description,
  status: p.status,
  low_stock_alert: p.low_stock_alert,
});

// The matrix and its variants without the price fields this user doesn't see.
const matrixFor = (req, m) => {
  const hidden = hiddenPrices(req);
  return hidden.length ? { ...withoutPrices(m, hidden), variants: m.variants.map((v) => withoutPrices(v, hidden)) } : m;
};

// locationId: variant quantities are what that location holds instead of the totals.
export async function loadMatrix(id, { locationId = null } = {}) {
  const { rows } = await query(
    `SELECT m.*, c.name AS category_name, b.name AS brand_name FROM product_matrices m
       LEFT JOIN categories c ON c.id = m.category_id LEFT JOIN brands b ON b.id = m.brand_id WHERE m.id = $1`,
    [id],
  );
  if (!rows.length) return null;
  const { rows: variants } = await query(
    `SELECT p.*${locationId ? `, ${ownQtySql('$2')} AS own_qty` : ''} FROM products p WHERE p.matrix_id = $1 ORDER BY p.created_at, p.name`,
    locationId ? [id, locationId] : [id],
  );
  return { ...outMatrix(rows[0]), variants: variants.map(outVariant) };
}

r.get('/', requirePerm('products', 'view'), h(async (req, res) => {
  const { limit, page, offset, search } = paging(req);
  // A scanned variant barcode finds its matrix (12-digit UPC and 13-digit EAN forms are the same code).
  const params = search ? [likeEscape(search), barcodeVariants(search)] : [];
  const where = search
    ? `WHERE m.name ILIKE $1 OR c.name ILIKE $1 OR m.attr1_name ILIKE $1 OR m.attr2_name ILIKE $1
         OR EXISTS (SELECT 1 FROM products v WHERE v.matrix_id = m.id AND (v.barcode = ANY($2::text[]) OR v.barcode ILIKE $1 OR v.name ILIKE $1))`
    : '';
  const total = (await query(`SELECT count(*)::int n FROM product_matrices m LEFT JOIN categories c ON c.id = m.category_id ${where}`, params)).rows[0].n;
  const scope = await stockScope(req);
  const qty = scope ? ownQtySql(`$${params.length + 1}`) : 'p.quantity';
  const { rows } = await query(
    `SELECT m.*, c.name AS category_name,
            (SELECT count(*)::int FROM products p WHERE p.matrix_id = m.id) AS variant_count,
            (SELECT coalesce(sum(${qty}), 0)::int FROM products p WHERE p.matrix_id = m.id) AS total_qty
       FROM product_matrices m LEFT JOIN categories c ON c.id = m.category_id
       ${where} ORDER BY m.created_at DESC LIMIT ${limit} OFFSET ${offset}`,
    scope ? [...params, scope.id] : params,
  );
  const hidden = hiddenPrices(req);
  ok(res, {
    matrices: rows.map((m) => ({ ...withoutPrices(outMatrix(m), hidden), variantCount: m.variant_count, totalQty: m.total_qty })),
    pagination: pagination(total, page, limit),
  });
}));

// Grid for the invoice editor: allowed for anyone who can make invoices.
r.get('/:id/grid', h(async (req, res) => {
  if (!can(req, 'invoices', 'create') && !can(req, 'products', 'view') && !writesQuotes(req)) return fail(res, 403, 'You do not have permission to do this');
  if (!isUuid(req.params.id)) return fail(res, 404, 'Matrix item not found');
  const scope = await stockScope(req);
  const m = await loadMatrix(req.params.id, { locationId: scope?.id });
  if (!m || !m.status) return fail(res, 404, 'Matrix item not found or inactive');
  ok(res, matrixFor(req, m));
}));

r.get('/:id', requirePerm('products', 'view'), h(async (req, res) => {
  if (!isUuid(req.params.id)) return fail(res, 404, 'Matrix item not found');
  const scope = await stockScope(req);
  const m = await loadMatrix(req.params.id, { locationId: scope?.id });
  if (!m) return fail(res, 404, 'Matrix item not found');
  ok(res, matrixFor(req, m));
}));

function pgError(e, res) {
  if (e.code !== '23505') return false;
  if (e.constraint === 'product_matrices_name_uq') {
    fail(res, 422, 'A matrix item with this name already exists', { name: 'A matrix item with this name already exists' });
    return true;
  }
  const code = /\(barcode\)=\(([^)]*)\)/.exec(e.detail || '')?.[1];
  fail(res, 422, code ? `Barcode ${code} is already used by another product` : 'Barcode already in use', { variants: 'A barcode is already used by another product' });
  return true;
}

// The price fields someone doesn't see (`hidden`): an edit keeps what is stored (a new variant takes the
// matrix item's own), a new matrix item starts at 0. Locks the matrix row first.
async function pricesFor(client, b, id, hidden) {
  const stored = id ? (await client.query(`SELECT * FROM product_matrices WHERE id = $1 FOR UPDATE`, [id])).rows[0] : null;
  if (id && !stored) return false;
  const base = storedPrices(stored, hidden);
  const variants = id
    ? new Map((await client.query(`SELECT * FROM products WHERE matrix_id = $1 ORDER BY id`, [id])).rows.map((v) => [v.id, v]))
    : new Map();
  Object.assign(b, base);
  for (const v of b.variants) {
    const was = v.id && variants.get(v.id);
    Object.assign(v, was ? storedPrices(was, hidden) : base);
  }
  return true;
}

const sameAlert = (a, b) => (a ?? null) === (b ?? null);

// Create or update the matrix row and sync its variants in one transaction.
// An existing variant's quantity never changes here (Adjust stock does that); the same count passes.
// shownAt: the one location whose counts the form showed (stockScope), else the form showed totals.
// own: a tied user's location, where a new variant's opening stock goes, else the default receive location.
// lowerMargin: whether the user may move the item to a category with a lower minimum margin (minPrice.js).
// lowerCost: whether they may lower the cost of a variant that exists; the item's own cost only fills in new ones.
async function save(client, b, id, isAdmin, userId, { shownAt = null, own = null, lowerMargin = true, lowerCost = true } = {}) {
  let stored = null;
  if (id) {
    stored = (await client.query(`SELECT low_stock_alert, category_id, cost FROM product_matrices WHERE id = $1 FOR UPDATE`, [id])).rows[0];
    if (!stored) return { notFound: true };
    // a tied user keeps the matrix item's and existing variants' own alert levels as stored
    if (own && !sameAlert(b.low_stock_alert, stored.low_stock_alert)) return { alertRefused: true };
  }
  const vals = [b.name, b.category_id, b.description, b.status, b.attr1_name, JSON.stringify(b.attr1_values), b.attr2_name,
    JSON.stringify(b.attr2_values), b.cost, b.selling_price, b.top_customer_price, b.jobber_price, b.brand_id, b.low_stock_alert];
  let matrixId = id;
  if (id) {
    const { rowCount } = await client.query(
      `UPDATE product_matrices SET name=$1, category_id=$2, description=$3, status=$4, attr1_name=$5, attr1_values=$6, attr2_name=$7,
              attr2_values=$8, cost=$9, selling_price=$10, top_customer_price=$11, jobber_price=$12, brand_id=$13, low_stock_alert=$14,
              updated_at=now() WHERE id=$15`,
      [...vals, id],
    );
    if (!rowCount) return { notFound: true };
  } else {
    const { rows } = await client.query(
      `INSERT INTO product_matrices (name, category_id, description, status, attr1_name, attr1_values, attr2_name, attr2_values,
                                     cost, selling_price, top_customer_price, jobber_price, brand_id, low_stock_alert)
       VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14) RETURNING id`,
      vals,
    );
    matrixId = rows[0].id;
  }

  const { rows: existing } = await client.query(`SELECT id, quantity, low_stock_alert, category_id, cost FROM products WHERE matrix_id = $1 ORDER BY id FOR UPDATE`, [matrixId]);
  const existingIds = new Set(existing.map((p) => p.id));
  for (const v of b.variants) if (v.id && !existingIds.has(v.id)) return { badVariant: true };
  // every variant takes the item's category, so each one's own category is compared
  const before = stored ? [{ category_id: stored.category_id, cost: stored.cost }, ...existing] : [];
  if (!lowerMargin && before.some((p) => p.category_id !== b.category_id) && (await lowersMargin(client, before, b.category_id))) return { marginRefused: true };
  if (!lowerCost) {
    const costs = new Map(existing.map((p) => [p.id, p.cost]));
    if (b.variants.some((v) => v.id && lowersCost(costs.get(v.id), v.cost))) return { costRefused: true };
  }
  if (own) {
    const alerts = new Map(existing.map((p) => [p.id, p.low_stock_alert]));
    if (b.variants.some((v) => v.id && !sameAlert(v.low_stock_alert, alerts.get(v.id)))) return { alertRefused: true };
  }

  const totals = new Map(existing.map((p) => [p.id, p.quantity]));
  for (const v of b.variants) {
    if (!v.id || v.quantity === undefined || v.quantity === null) continue;
    const current = shownAt ? await stockAt(client, v.id, shownAt) : totals.get(v.id);
    if (v.quantity !== current) return { quantityRefused: true };
  }
  // where new variants' opening stock goes: it must be turned on, or nothing is saved
  let opening = null;
  if (b.variants.some((v) => !v.id && v.quantity)) {
    const loc = await receiveLocation(client, own);
    if (loc.error) return { openingError: loc.error };
    opening = loc.id;
  }

  const keep = new Set(b.variants.filter((v) => v.id).map((v) => v.id));
  const removed = [...existingIds].filter((pid) => !keep.has(pid));
  if (removed.length && !isAdmin.delete) return { forbidden: true };
  // a tied user can't remove variants holding stock at locations they don't see
  const elsewhere = removed.length && own ? await unitsElsewhere(client, removed, own) : 0;
  if (elsewhere) return { elsewhere };
  const onTheWay = await onTheWayRefusal(client, removed);
  if (onTheWay) return { onTheWay };
  if (removed.length) await client.query(`DELETE FROM products WHERE id = ANY($1::uuid[])`, [removed]);
  // Clear barcodes and options first so variants can swap them without tripping the unique indexes.
  await client.query(`UPDATE products SET barcode = NULL, option1 = id::text, option2 = '' WHERE matrix_id = $1`, [matrixId]);

  for (const v of b.variants) {
    const params = [variantName(b.name, v.option1, v.option2), v.cost, v.selling_price, v.top_customer_price, v.jobber_price,
      v.barcode || null, b.description, b.category_id, v.status, matrixId, v.option1, v.option2, b.brand_id, v.low_stock_alert];
    let productId = v.id;
    if (v.id) {
      await client.query(
        `UPDATE products SET name=$1, cost=$2, selling_price=$3, top_customer_price=$4, jobber_price=$5, barcode=$6,
                description=$7, category_id=$8, status=$9, matrix_id=$10, option1=$11, option2=$12, brand_id=$13, low_stock_alert=$14,
                updated_at=now() WHERE id=$15`,
        [...params, v.id],
      );
    } else {
      productId = (await client.query(
        `INSERT INTO products (name, cost, selling_price, top_customer_price, jobber_price, quantity, barcode, description, category_id,
                               status, matrix_id, option1, option2, brand_id, low_stock_alert)
         VALUES ($1,$2,$3,$4,$5,0,$6,$7,$8,$9,$10,$11,$12,$13,$14) RETURNING id`,
        params,
      )).rows[0].id;
    }
    if (!v.id && v.quantity && opening) {
      await setStockAt(client, { productId, locationId: opening, quantity: v.quantity, reason: 'opening', userId });
    }
  }
  return { id: matrixId };
}

async function handleSave(req, res, id) {
  const scope = await stockScope(req);
  const hidden = hiddenPrices(req);
  const b = validate(schemaWithout(hidden), req.body, res);
  if (!b) return;
  if (b.variants.some((v) => !v.id && v.quantity < 0)) return fail(res, 422, OPENING_BELOW_ZERO, { variants: OPENING_BELOW_ZERO });
  if (!(await query(`SELECT 1 FROM categories WHERE id=$1`, [b.category_id])).rowCount)
    return fail(res, 422, 'Invalid category', { category_id: 'Category not found' });
  if (b.brand_id && !(await query(`SELECT 1 FROM brands WHERE id=$1`, [b.brand_id])).rowCount)
    return fail(res, 422, 'Invalid brand', { brand_id: 'Brand not found' });
  let result;
  try {
    result = await tx(async (client) => {
      if (hidden.length && !(await pricesFor(client, b, id, hidden))) throw Object.assign(new Error('abort'), { result: { notFound: true } });
      const out = await save(client, b, id, { delete: can(req, 'products', 'delete') }, req.user.id, { shownAt: scope?.id, own: ownLocation(req), lowerMargin: mayLowerMargin(req), lowerCost: mayLowerCost(req) });
      if (!out.id) throw Object.assign(new Error('abort'), { result: out });
      return out;
    });
  } catch (e) {
    if (e.result) result = e.result;
    else if (pgError(e, res)) return;
    else throw e;
  }
  if (result.notFound) return fail(res, 404, 'Matrix item not found');
  if (result.badVariant) return fail(res, 422, 'A variant does not belong to this matrix item — reload and try again');
  if (result.forbidden) return fail(res, 403, 'Removing variants needs product delete permission');
  if (result.elsewhere) return fail(res, 422, elsewhereMessage(result.elsewhere), { variants: elsewhereMessage(result.elsewhere) });
  if (result.onTheWay) return fail(res, 409, result.onTheWay, { variants: result.onTheWay });
  if (result.alertRefused) return fail(res, 403, OWN_ALERT);
  if (result.marginRefused) return fail(res, 403, LOWER_MARGIN_REFUSED, { category_id: LOWER_MARGIN_REFUSED });
  if (result.costRefused) return fail(res, 403, LOWER_COST_REFUSED, { variants: LOWER_COST_REFUSED });
  if (result.openingError) return fail(res, 422, result.openingError, { variants: result.openingError });
  if (result.quantityRefused) return fail(res, 422, FORM_CHANGE_REFUSED, { variants: FORM_CHANGE_REFUSED });
  ok(res, { id: result.id }, id ? 'Matrix item updated' : 'Matrix item created', id ? 200 : 201);
}

r.post('/', requirePerm('products', 'create'), h((req, res) => handleSave(req, res, null)));

r.put('/:id', requirePerm('products', 'edit'), h(async (req, res) => {
  if (!isUuid(req.params.id)) return fail(res, 404, 'Matrix item not found');
  // Adding new variants while editing is creating products.
  if ((req.body?.variants || []).some((v) => !v?.id) && !can(req, 'products', 'create'))
    return fail(res, 403, 'Adding variants needs product create permission');
  return handleSave(req, res, req.params.id);
}));

r.patch('/:id/status', requirePerm('products', 'edit'), h(async (req, res) => {
  if (!isUuid(req.params.id)) return fail(res, 404, 'Matrix item not found');
  // Variants keep their own status; a disabled matrix hides all of them from sale (see products search / invoices).
  if (typeof req.body?.status !== 'boolean') return fail(res, 422, 'Invalid status'); // missing used to mean "off"
  const { rowCount } = await query(`UPDATE product_matrices SET status=$1, updated_at=now() WHERE id=$2`, [req.body.status, req.params.id]);
  if (!rowCount) return fail(res, 404, 'Matrix item not found');
  ok(res, null, 'Matrix item status updated');
}));

r.delete('/:id', requirePerm('products', 'delete'), h(async (req, res) => {
  if (!isUuid(req.params.id)) return fail(res, 404, 'Matrix item not found');
  // Variants go with it (ON DELETE CASCADE); past invoices keep their own line snapshot. A tied user
  // can't delete variants holding stock at locations they don't see.
  const own = ownLocation(req);
  const out = await tx(async (client) => {
    if (!(await client.query(`SELECT id FROM product_matrices WHERE id = $1 FOR UPDATE`, [req.params.id])).rows.length) return { status: 404, message: 'Matrix item not found' };
    const ids = (await client.query(`SELECT id FROM products WHERE matrix_id = $1 ORDER BY id FOR UPDATE`, [req.params.id])).rows.map((v) => v.id);
    const n = own && ids.length ? await unitsElsewhere(client, ids, own) : 0;
    if (n) return { status: 422, message: elsewhereMessage(n) };
    const onTheWay = await onTheWayRefusal(client, ids);
    if (onTheWay) return { status: 409, message: onTheWay };
    await client.query(`DELETE FROM product_matrices WHERE id = $1`, [req.params.id]);
    return {};
  });
  if (out.status) return fail(res, out.status, out.message);
  ok(res, null, 'Matrix item deleted');
}));

export default r;
