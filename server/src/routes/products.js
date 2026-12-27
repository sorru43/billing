import express, { Router } from 'express';
import { z } from 'zod';
import { query, tx } from '../db.js';
import { requirePerm, can, writesQuotes } from '../auth.js';
import { h, ok, fail, validate, paging, pagination, isUuid, likeEscape } from '../http.js';
import { toCsv } from '../pdf.js';
import {
  ALERT_SQL, LOCATION_ALERT_SQL, DEFAULT_ALERT, FORM_CHANGE_REFUSED, OPENING_BELOW_ZERO, reorderAnywhereSql, stockPerLocation, setStockAt, setTotalStock, stockAt, receiveLocation, defaultLocationId, unitsElsewhere, elsewhereMessage, onTheWayRefusal,
} from '../stock.js';
import { parseCsv } from './customers.js';
import { lookupBarcode, LookupError, barcodeVariants, findInBarcodeList, validCheckDigit } from '../barcodeLookup.js';
import { groupVariants, saveMatrixGroups } from '../matrixGroups.js';
import { LOWER_MARGIN_REFUSED, mayLowerMargin, lowersMargin, shopMinProfit, profitOf, asksLess, LOWER_COST_REFUSED, mayLowerCost, lowersCost } from '../minPrice.js';
import { stockScope, ownLocation, OWN_ALERT, ownQtySql, stockedAtSql, seesCost, hiddenPrices, withoutPrices, storedPrices, omitPrices } from '../locationScope.js';

const r = Router();

const price = (label) =>
  z.coerce.number({ error: `${label} must be a number` }).min(0, `${label} cannot be negative`).max(1e11);

const alertLevel = z.preprocess(
  (v) => (v === '' || v === undefined ? null : v),
  z.coerce.number().int('Alert level must be a whole number').min(0, 'Alert level cannot be negative').max(1e9).nullable(),
).default(null);

const schema = z.object({
  name: z.string().trim().min(1, 'Name is required').max(200),
  cost: price('Cost'),
  selling_price: price('Selling price'),
  top_customer_price: price('Top customer price'),
  jobber_price: price('Jobber price'),
  // New product: its opening stock (0 when left out). An edit never changes stock: the edit form doesn't
  // send it, and a value other than what the form showed is refused (Adjust stock changes it).
  quantity: z.coerce.number().int('Quantity must be a whole number').min(-1e9).max(1e9).optional(),
  barcode: z.string().trim().max(64).regex(/^[A-Za-z0-9\-_.]*$/, 'Barcode may only contain letters, numbers, - _ .').default(''),
  description: z.string().max(5000).default(''),
  category_id: z.string().uuid('Category is required'),
  // optional: blank = no brand
  brand_id: z.preprocess((v) => (v === '' || v === undefined ? null : v), z.string().uuid('Choose a brand').nullable()).default(null),
  status: z.boolean().default(true),
  // blank = use the default alert level
  low_stock_alert: alertLevel,
});

// The price fields someone doesn't see (locationScope.js hiddenPrices: the cost, or all of them) are not
// taken from them: a new product starts at 0 there, an edit keeps what is stored.
const schemaWithout = (hidden) => schema.omit(omitPrices(hidden));
// Create also takes where the opening stock goes (default: the default receive location).
const openingAt = { location_id: z.string().uuid('Choose a location').optional().or(z.literal('')).or(z.null()).transform((v) => v || null) };

const COLS = `p.*, c.name AS category_name, b.name AS brand_name, m.name AS matrix_name, m.status AS matrix_status`;
const FROM = `FROM products p LEFT JOIN categories c ON c.id = p.category_id LEFT JOIN brands b ON b.id = p.brand_id
  LEFT JOIN product_matrices m ON m.id = p.matrix_id`;
const SELECT = `SELECT ${COLS} ${FROM}`;
// For a user who sees one location (locationScope.js), `quantity` is what it holds and `alertLevel` its
// own level (as on the grid), read from bind parameter `param`; the product total is never selected.
const ownAlertSql = (param) =>
  `(SELECT ${LOCATION_ALERT_SQL} FROM product_stock s WHERE s.product_id = p.id AND s.location_id = ${param})`;
const selectFor = (scope, param) =>
  (scope ? `SELECT ${COLS}, ${ownQtySql(param)} AS own_qty, ${ownAlertSql(param)} AS own_alert ${FROM}` : SELECT);

const out = (p) => ({
  id: p.id,
  name: p.name,
  cost: p.cost,
  selling_price: p.selling_price,
  top_customer_price: p.top_customer_price,
  jobber_price: p.jobber_price,
  quantity: p.own_qty ?? p.quantity,
  barcode: p.barcode || '',
  description: p.description,
  category_id: p.category_id,
  category: p.category_id ? { id: p.category_id, name: p.category_name } : null,
  brand_id: p.brand_id,
  brand: p.brand_id ? { id: p.brand_id, name: p.brand_name } : null,
  status: p.status,
  low_stock_alert: p.low_stock_alert,
  alertLevel: p.own_alert ?? p.low_stock_alert ?? DEFAULT_ALERT,
  matrix: p.matrix_id ? { id: p.matrix_id, name: p.matrix_name, option1: p.option1, option2: p.option2 } : null,
  createdAt: p.created_at,
  updatedAt: p.updated_at,
});
// `out`, without the price fields this user doesn't see (locationScope.js hiddenPrices).
const outFor = (req) => {
  const hidden = hiddenPrices(req);
  return hidden.length ? (p) => withoutPrices(out(p), hidden) : out;
};

r.get('/', requirePerm('products', 'view'), h(async (req, res) => {
  const { limit, page, offset, search } = paging(req);
  const conds = [];
  const params = [];
  if (search) {
    params.push(likeEscape(search), barcodeVariants(search));
    conds.push(`(p.name ILIKE $1 OR p.barcode ILIKE $1 OR p.barcode = ANY($2::text[]) OR c.name ILIKE $1 OR b.name ILIKE $1)`);
  }
  if (req.query.category && isUuid(req.query.category)) {
    params.push(req.query.category);
    conds.push(`p.category_id = $${params.length}`);
  }
  if (req.query.brand && isUuid(req.query.brand)) {
    params.push(req.query.brand);
    conds.push(`p.brand_id = $${params.length}`);
  }
  const where = conds.length ? `WHERE ${conds.join(' AND ')}` : '';
  const total = (await query(`SELECT count(*)::int n FROM products p LEFT JOIN categories c ON c.id=p.category_id LEFT JOIN brands b ON b.id=p.brand_id ${where}`, params)).rows[0].n;
  const scope = await stockScope(req);
  const { rows } = await query(
    `${selectFor(scope, `$${params.length + 1}`)} ${where} ORDER BY p.created_at DESC LIMIT ${limit} OFFSET ${offset}`,
    scope ? [...params, scope.id] : params,
  );
  const shape = outFor(req);
  // stockLocation: the one location the quantities are for (null = product totals)
  ok(res, { products: rows.map(shape), pagination: pagination(total, page, limit), stockLocation: scope });
}));

// Product picker for the invoice editor: active products matching name or barcode.
r.get('/search', h(async (req, res) => {
  if (!can(req, 'invoices', 'create') && !can(req, 'products', 'view') && !can(req, 'receiving', 'create') && !can(req, 'transfers', 'create') && !writesQuotes(req)) {
    return fail(res, 403, 'You do not have permission to do this');
  }
  const q = String(req.query.q || '').trim().slice(0, 100);
  const scope = await stockScope(req);
  const { rows } = await query(
    `${selectFor(scope, '$4')} WHERE p.status = true AND (p.matrix_id IS NULL OR m.status) AND ($1 = '' OR p.name ILIKE $2 OR p.barcode = ANY($3::text[]))
      ORDER BY (p.barcode = ANY($3::text[])) DESC, p.name LIMIT 15`,
    scope ? [q, likeEscape(q), barcodeVariants(q), scope.id] : [q, likeEscape(q), barcodeVariants(q)],
  );
  // Matrix parents come first (unless a barcode matched exactly): picking one opens the variant grid.
  const forms = barcodeVariants(q);
  const exact = rows.some((p) => p.barcode && forms.includes(p.barcode));
  const matrices = exact ? [] : (await query(
    `SELECT m.id, m.name, m.attr1_name, m.attr2_name,
            count(p.id)::int AS variant_count, coalesce(sum(${scope ? ownQtySql('$3') : 'p.quantity'}), 0)::int AS total_qty
       FROM product_matrices m JOIN products p ON p.matrix_id = m.id AND p.status
      WHERE m.status AND ($1 = '' OR m.name ILIKE $2)
      GROUP BY m.id ORDER BY m.name LIMIT 5`,
    scope ? [q, likeEscape(q), scope.id] : [q, likeEscape(q)],
  )).rows.map((m) => ({
    isMatrix: true, id: m.id, name: m.name, attributes: [m.attr1_name, m.attr2_name].filter(Boolean),
    variantCount: m.variant_count, quantity: m.total_qty,
  }));
  ok(res, [...matrices, ...rows.map(outFor(req))]);
}));

// Barcode scan on the invoice screen: the one active product with exactly this barcode.
// A 12-digit UPC and its 13-digit EAN form (leading 0) are the same code, so either matches.
// When only an inactive product has it, say so: the cashier can't sell it and can't add it again.
r.get('/scan', h(async (req, res) => {
  if (!can(req, 'invoices', 'create') && !can(req, 'products', 'view') && !can(req, 'receiving', 'create') && !can(req, 'transfers', 'create') && !writesQuotes(req)) {
    return fail(res, 403, 'You do not have permission to do this');
  }
  const code = String(req.query.code || '').trim().slice(0, 64);
  if (!code) return fail(res, 422, 'Scan or enter a barcode');
  const scope = await stockScope(req);
  const { rows } = await query(
    `${selectFor(scope, '$3')} WHERE p.barcode = ANY($1::text[]) ORDER BY (p.status AND (p.matrix_id IS NULL OR m.status)) DESC, (p.barcode = $2) DESC LIMIT 1`,
    scope ? [barcodeVariants(code), code, scope.id] : [barcodeVariants(code), code],
  );
  const p = rows[0];
  if (!p) {
    // Not a product: say what it is when the store's barcode list has it (reference only, no stock).
    const l = await findInBarcodeList(code);
    return ok(res, { product: null, inactive: false, listed: l && { barcode: l.barcode, name: l.name, brand: l.brand, size: l.size, image: l.image } });
  }
  const active = p.status && (!p.matrix_id || p.matrix_status);
  ok(res, active ? { product: outFor(req)(p), inactive: false } : { product: null, inactive: true, name: p.name });
}));

// An invoice taken off hold: its products as they are now (price, stock). One turned off is sent with
// active: false; a deleted one is not in the answer.
const linesSchema = z.object({ ids: z.array(z.string().uuid()).max(2000) });
r.post('/for-lines', h(async (req, res) => {
  if (!can(req, 'invoices', 'create') && !writesQuotes(req)) return fail(res, 403, 'You do not have permission to do this');
  const b = validate(linesSchema, req.body, res);
  if (!b) return;
  const scope = await stockScope(req);
  const { rows } = await query(`${selectFor(scope, '$2')} WHERE p.id = ANY($1::uuid[])`, scope ? [b.ids, scope.id] : [b.ids]);
  const shape = outFor(req);
  ok(res, rows.map((p) => ({ ...shape(p), active: p.status && (!p.matrix_id || p.matrix_status) })));
}));

// Lookup product details for a barcode: free sources first, paid ones only if needed (see barcodeLookup.js).
r.get('/lookup-barcode', h(async (req, res) => {
  if (!can(req, 'products', 'view') && !can(req, 'products', 'create') && !can(req, 'products', 'edit') && !can(req, 'receiving', 'create')) {
    return fail(res, 403, 'You do not have permission to do this');
  }

  const barcode = String(req.query.barcode || '').trim();
  if (!barcode) return fail(res, 422, 'Enter a barcode to lookup');

  try {
    const result = await lookupBarcode(barcode);
    if (!result.found) {
      return ok(res, {
        found: false,
        barcode,
        message: result.message || 'Product not found in any barcode lookup source',
        warnings: result.warnings || [],
      });
    }

    // Try matching existing category in database
    let matchedCategory = null;
    if (result.product?.category) {
      const parts = result.product.category.split('>').map((p) => p.trim()).filter(Boolean);
      const candidates = [...parts.reverse(), result.product.brand].filter(Boolean);
      for (const cand of candidates) {
        const { rows } = await query(
          `SELECT id, name FROM categories WHERE name ILIKE $1 AND status = true LIMIT 1`,
          [`%${cand}%`],
        );
        if (rows.length) {
          matchedCategory = rows[0];
          break;
        }
      }
    }

    ok(res, {
      found: true,
      barcode,
      product: result.product,
      source: result.source,
      matchedCategory,
      cached: result.cached || false,
      warnings: result.warnings || [],
    });
  } catch (err) {
    if (!(err instanceof LookupError)) throw err;
    // Never 401 here: the web app treats 401 as "session expired" and signs the user out.
    const status = { NO_SOURCES: 400, INVALID_BARCODE: 422, QUOTA_EXCEEDED: 429 }[err.code] || 502;
    return fail(res, status, err.message || 'Failed to lookup barcode', { code: err.code });
  }
}));

const MAX_IMPORT_ROWS = 5000;
const norm = (s) => String(s || '').toLowerCase().replace(/[^a-z0-9]/g, '');

const HEADER_ALIASES = {
  name: ['name', 'productname', 'product', 'item', 'itemname', 'title'],
  category: ['category', 'categoryname', 'cat', 'group', 'productcategory'],
  brand: ['brand', 'brandname', 'make', 'manufacturer', 'company'],
  barcode: ['barcode', 'sku', 'code', 'upc', 'ean', 'productcode', 'itemcode', 'barcodeno'],
  cost: ['cost', 'costprice', 'purchaseprice', 'buyprice', 'unitcost'],
  sellingPrice: ['sellingprice', 'selling', 'price', 'retailprice', 'saleprice', 'unitprice'],
  topCustomerPrice: ['topcustomerprice', 'topcustomer', 'topcustomerprice2', 'pricelevel2', 'vip', 'vipprice', 'wholesaleprice', 'wholesale'],
  jobberPrice: ['jobberprice', 'jobber', 'jobberprice3', 'pricelevel3', 'dealerprice', 'dealer', 'trade', 'tradeprice'],
  quantity: ['quantity', 'qty', 'stock', 'inventory', 'count', 'units'],
  description: ['description', 'desc', 'details', 'notes'],
  status: ['status', 'active', 'state'],
};
const ALIAS_TO_FIELD = Object.fromEntries(
  Object.entries(HEADER_ALIASES).flatMap(([f, as]) => as.map((a) => [a, f]))
);

const parseStatus = (v) => !['inactive', 'disabled', 'no', 'false', '0', 'n', 'off'].includes(norm(v));
const clean = (v) => String(v ?? '').replace(/^'(?=[=+\-@])/, '').trim();

const parseNum = (v, def = 0) => {
  if (v === undefined || v === null || String(v).trim() === '') return def;
  const cleaned = String(v).replace(/[^0-9.-]/g, '');
  if (!cleaned) return def;
  const n = Number(cleaned);
  return isNaN(n) ? null : n;
};

const parseIntNum = (v, def = 0) => {
  if (v === undefined || v === null || String(v).trim() === '') return def;
  const cleaned = String(v).replace(/[^0-9.-]/g, '');
  if (!cleaned) return def;
  const n = parseInt(cleaned, 10);
  return isNaN(n) ? null : n;
};

const slugify = (text) =>
  String(text || '')
    .toLowerCase()
    .trim()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/(^-|-$)/g, '') || 'cat';

const EXPORT_COLUMNS = [
  { key: 'name', label: 'Product Name' },
  { key: 'category_name', label: 'Category' },
  { key: 'brand_name', label: 'Brand' },
  { key: 'barcode', label: 'Barcode' },
  { key: 'cost', label: 'Cost' },
  { key: 'selling_price', label: 'Selling Price' },
  { key: 'top_customer_price', label: 'Top Customer Price' },
  { key: 'jobber_price', label: 'Jobber Price' },
  { key: 'quantity', label: 'Quantity' },
  { key: 'description', label: 'Description' },
  { key: 'statusText', label: 'Status' },
];

// Someone who sees one location gets its count in the quantity column, and no price columns without prices.
r.get('/export', requirePerm('import_export', 'view'), requirePerm('products', 'view'), h(async (req, res) => {
  const scope = await stockScope(req);
  const hidden = hiddenPrices(req);
  const { rows } = await query(
    `SELECT p.*, c.name AS category_name, b.name AS brand_name${scope ? `, ${ownQtySql('$1')} AS own_qty` : ''}
     FROM products p
     LEFT JOIN categories c ON c.id = p.category_id
     LEFT JOIN brands b ON b.id = p.brand_id
     ORDER BY p.name ASC`,
    scope ? [scope.id] : [],
  );
  const money = (n) => Number(n || 0).toFixed(2);
  const csv = toCsv(
    EXPORT_COLUMNS.filter((c) => !hidden.includes(c.key)),
    rows.map((p) => ({
      ...withoutPrices(p),
      ...withoutPrices({ cost: money(p.cost), selling_price: money(p.selling_price), top_customer_price: money(p.top_customer_price), jobber_price: money(p.jobber_price) }, hidden),
      barcode: p.barcode || '',
      quantity: scope ? p.own_qty : p.quantity,
      category_name: p.category_name || '',
      brand_name: p.brand_name || '',
      statusText: p.status ? 'Active' : 'Inactive',
    }))
  );
  res.set('Content-Type', 'text/csv; charset=utf-8');
  res.set('Content-Disposition', `attachment; filename="products-${new Date().toISOString().slice(0, 10)}.csv"`);
  res.send('\ufeff' + csv);
}));

const IMPORT_TOTAL_REFUSED = 'Quantity is the business total here; change stock with Adjust stock';
const importQuantityRefused = (inFile, held) => `Quantity is ${inFile} in the file and ${held} in stock. ${FORM_CHANGE_REFUSED}`;

const importBody = express.text({ type: () => true, limit: '3mb' });

// Thrown to roll back a preview run of the import; carries its counts out of the transaction.
class PreviewRollback extends Error {
  constructor(summary) {
    super('preview');
    this.summary = summary;
  }
}

r.post('/import', requirePerm('import_export', 'create'), requirePerm('products', 'create'), importBody, h(async (req, res) => {
  const mode = req.query.mode === 'update' ? 'update' : 'skip';
  const dryRun = req.query.dryRun === '1';
  if (mode === 'update' && !can(req, 'products', 'edit')) return fail(res, 403, 'Updating existing products needs edit permission');
  if (typeof req.body !== 'string' || !req.body.trim()) return fail(res, 422, 'The file is empty');

  const table = parseCsv(req.body).filter((row) => row.some((c) => String(c).trim() !== ''));
  if (table.length < 2) return fail(res, 422, 'The file needs a header row and at least one product');

  const header = table[0].map((h) => ALIAS_TO_FIELD[norm(h)] || null);
  if (!header.includes('name')) {
    return fail(res, 422, 'No product name column found. The first row must contain column headings such as Name or Product Name.');
  }

  const body = table.slice(1);
  if (body.length > MAX_IMPORT_ROWS) return fail(res, 422, `Too many rows (${body.length}). Import at most ${MAX_IMPORT_ROWS} at a time.`);

  const errors = [];
  const valid = [];
  const seenBarcodes = new Map();
  const seenNames = new Map();

  body.forEach((cells, i) => {
    const line = i + 2;
    const raw = {};
    header.forEach((f, j) => {
      if (f && raw[f] === undefined) raw[f] = clean(cells[j]);
    });

    const name = String(raw.name || '').trim();
    if (!name) {
      errors.push({ row: line, name: '—', message: 'Product name is required' });
      return;
    }
    if (name.length > 200) {
      errors.push({ row: line, name, message: 'Product name is too long (max 200)' });
      return;
    }

    let barcode = raw.barcode ? String(raw.barcode).trim() : '';
    if (/^\d(\.\d+)?e\+?\d+$/i.test(barcode)) {
      errors.push({ row: line, name, message: 'Barcode was turned into a number by Excel (like 8.42E+11). Format the column as Text and save again.' });
      return;
    }
    // Excel drops a UPC's leading 0 (012345678905 → 12345678905): put it back when the check digit confirms it.
    if (/^\d{11}$/.test(barcode) && validCheckDigit(`0${barcode}`)) barcode = `0${barcode}`;
    if (barcode && !/^[A-Za-z0-9\-_.]*$/.test(barcode)) {
      errors.push({ row: line, name, message: 'Barcode may only contain letters, numbers, - _ .' });
      return;
    }
    if (barcode.length > 64) {
      errors.push({ row: line, name, message: 'Barcode is too long (max 64)' });
      return;
    }

    const cost = parseNum(raw.cost, 0);
    if (cost === null || cost < 0 || cost > 1e11) {
      errors.push({ row: line, name, message: 'Cost must be a valid non-negative number' });
      return;
    }

    const sellingPrice = parseNum(raw.sellingPrice, 0);
    if (sellingPrice === null || sellingPrice < 0 || sellingPrice > 1e11) {
      errors.push({ row: line, name, message: 'Selling price must be a valid non-negative number' });
      return;
    }

    const topCustomerPrice = parseNum(raw.topCustomerPrice, sellingPrice);
    if (topCustomerPrice === null || topCustomerPrice < 0 || topCustomerPrice > 1e11) {
      errors.push({ row: line, name, message: 'Top customer price must be a valid non-negative number' });
      return;
    }

    const jobberPrice = parseNum(raw.jobberPrice, sellingPrice);
    if (jobberPrice === null || jobberPrice < 0 || jobberPrice > 1e11) {
      errors.push({ row: line, name, message: 'Jobber price must be a valid non-negative number' });
      return;
    }

    const quantity = parseIntNum(raw.quantity, 0);
    if (quantity === null || quantity < 0 || quantity > 1e9) {
      errors.push({ row: line, name, message: 'Quantity must be a valid non-negative whole number' });
      return;
    }

    const description = String(raw.description || '').slice(0, 5000);
    const categoryName = String(raw.category || '').trim();
    const brandName = String(raw.brand || '').trim().slice(0, 100);
    const status = raw.status === undefined ? true : parseStatus(raw.status);

    const barcodeKey = barcode ? barcode.toLowerCase() : null;
    const nameKey = name.toLowerCase();
    // Which of these the file really gives for this row. "Update existing" changes only those:
    // a missing column or a blank cell keeps the product's current value (it used to become 0).
    const filled = (f) => raw[f] !== undefined && raw[f] !== '';
    const given = {
      cost: filled('cost'), sellingPrice: filled('sellingPrice'), topCustomerPrice: filled('topCustomerPrice'),
      jobberPrice: filled('jobberPrice'), quantity: filled('quantity'), status: filled('status'),
    };

    if (barcodeKey && seenBarcodes.has(barcodeKey)) {
      errors.push({ row: line, name, message: `Same barcode as row ${seenBarcodes.get(barcodeKey)}` });
      return;
    }
    if (seenNames.has(nameKey)) {
      errors.push({ row: line, name, message: `Same product name as row ${seenNames.get(nameKey)}` });
      return;
    }

    if (barcodeKey) seenBarcodes.set(barcodeKey, line);
    seenNames.set(nameKey, line);

    valid.push({
      row: line,
      name,
      barcode,
      barcodeKey,
      nameKey,
      cost,
      sellingPrice,
      topCustomerPrice,
      jobberPrice,
      quantity,
      description,
      categoryName,
      brandName,
      status,
      given,
    });
  });

  // Someone tied to a location takes stock at that location only. When they see its stock, the file's
  // Quantity (from the export) is its count; when the Settings show them every location, it is the
  // total, which they can't change here. The price columns someone doesn't see (the cost, or all of
  // them) are ignored and new products start at 0 there, as on the product form.
  const own = ownLocation(req);
  const scope = await stockScope(req);
  const IMPORT_KEY = { cost: 'cost', selling_price: 'sellingPrice', top_customer_price: 'topCustomerPrice', jobber_price: 'jobberPrice' };
  const hidden = hiddenPrices(req).map((f) => IMPORT_KEY[f]);
  for (const item of valid) {
    for (const k of hidden) {
      item[k] = 0;
      item.given[k] = false;
    }
  }

  // Matrix items found in the file (filled in by run), for the preview.
  const grouped = new Map();
  let matrixItems = [];

  // A preview runs the real import and rolls it back, so its counts (matrix items included)
  // are exactly what the import will do.
  const checkedErrors = errors.length; // tx() may run the import again after a deadlock: it starts from here
  const run = async (client) => {
    // Quantities in the file are product totals: the difference goes to the default receive location.
    let importLoc;
    const importLocation = async () => {
      if (!importLoc) {
        const loc = await receiveLocation(client, null);
        importLoc = loc.id || (await defaultLocationId(client));
      }
      return importLoc;
    };
    const importRef = { type: 'import', number: 'Import' };
    // How a row's Quantity reaches stock. check() runs before the row writes anything; a message refuses it.
    // Only a product the import creates gets stock from the file (its opening stock). For a product that
    // exists, the file's Quantity is what the product form shows, and like the form it changes nothing:
    // the same number passes, another one refuses the row. Stock is changed with a count, which has a
    // right of its own, a reason and a note.
    let ownLoc;
    const stock = {
      async check(productId, quantity) {
        if (quantity === null || quantity === undefined) return null;
        if (!productId) {
          if (!quantity || !own) return null;
          ownLoc ||= await receiveLocation(client, own);
          return ownLoc.error || null;
        }
        if (scope) {
          const held = await stockAt(client, productId, own);
          return quantity === held ? null : importQuantityRefused(quantity, held);
        }
        const total = (await client.query(`SELECT quantity FROM products WHERE id = $1`, [productId])).rows[0]?.quantity;
        if (quantity === total) return null;
        return own ? IMPORT_TOTAL_REFUSED : importQuantityRefused(quantity, total);
      },
      async apply(productId, quantity, reason = 'adjustment') {
        if (quantity === null || quantity === undefined || reason !== 'opening') return;
        const at = { productId, quantity, reason, ref: importRef, userId: req.user.id };
        if (!own) return setTotalStock(client, { ...at, locationId: await importLocation() });
        if (quantity) return setStockAt(client, { ...at, locationId: ownLoc.id });
      },
    };
    errors.length = checkedErrors;
    grouped.clear();
    // 0. Rows named "BASE (FLAVOR)" become matrix items when 2+ rows share BASE or a matrix item
    //    named BASE exists (matrixGroups.js). The rest are imported as plain products below.
    const { rows: savedMatrices } = await client.query(`SELECT * FROM product_matrices`);
    const matrices = new Map(savedMatrices.map((m) => [m.name.toLowerCase(), m]));
    const { groups, singles, misfits } = groupVariants(valid, { existing: matrices });
    for (const { item, message } of misfits) errors.push({ row: item.row, name: item.name, message });
    for (const g of groups) for (const v of g.variants) grouped.set(v.item.row, { matrix: g.name, flavor: v.option2 ? `${v.option1} / ${v.option2}` : v.option1 });
    matrixItems = groups.map((g) => ({ name: g.name, variants: g.variants.length, strength: Boolean(g.attr2_name), existing: g.existing }));

    // 1. Categories
    const { rows: catRows } = await client.query(`SELECT id, lower(name) AS lname, slug, min_margin_percent, min_profit_amount FROM categories`);
    const catByName = new Map(catRows.map((c) => [c.lname, c.id]));
    // A row that moves an existing product to a category with a lower minimum margin is refused as the
    // product form refuses it (minPrice.js). A category the file creates has none of its
    // own, so the shop's.
    const shop = await shopMinProfit(client);
    const profitIn = new Map(catRows.map((c) => [c.id, profitOf(c, shop)]));
    const profit = (id) => profitIn.get(id) || profitOf(null, shop);
    const moveRefusal = (from, to, cost) => (!mayLowerMargin(req) && asksLess(profit(from), profit(to), cost) ? LOWER_MARGIN_REFUSED : null);
    // and so is a row that lowers an existing product's cost; `given`: the file's cost, null when it has none
    const costRefusal = (stored, given) => (given !== null && !mayLowerCost(req) && lowersCost(stored, given) ? LOWER_COST_REFUSED : null);
    const catSlugs = new Set(catRows.map((c) => c.slug));

    let defaultCatId = catRows[0]?.id;
    if (!defaultCatId) {
      const { rows: defCat } = await client.query(
        `INSERT INTO categories (name, slug, status) VALUES ('General', 'general', true) RETURNING id`
      );
      defaultCatId = defCat[0].id;
      catByName.set('general', defaultCatId);
      catSlugs.add('general');
    }

    for (const item of valid) {
      if (!item.categoryName) continue;
      const catKey = item.categoryName.toLowerCase();
      if (!catByName.has(catKey)) {
        let baseSlug = slugify(item.categoryName);
        let s = baseSlug;
        let counter = 1;
        while (catSlugs.has(s)) {
          s = `${baseSlug}-${counter++}`;
        }
        catSlugs.add(s);
        const { rows: newCat } = await client.query(
          `INSERT INTO categories (name, slug, status) VALUES ($1, $2, true) RETURNING id`,
          [item.categoryName, s]
        );
        catByName.set(catKey, newCat[0].id);
      }
    }

    // 1b. Brands (created on the fly, like categories). Blank brand = leave as is.
    const { rows: brandRows } = await client.query(`SELECT id, lower(name) AS lname FROM brands`);
    const brandByName = new Map(brandRows.map((b) => [b.lname, b.id]));
    for (const item of valid) {
      if (!item.brandName) continue;
      const key = item.brandName.toLowerCase();
      if (brandByName.has(key)) continue;
      const { rows: nb } = await client.query(`INSERT INTO brands (name) VALUES ($1) RETURNING id`, [item.brandName]);
      brandByName.set(key, nb[0].id);
    }

    // 2. Existing products
    const { rows: existingProds } = await client.query(
      `SELECT id, name, lower(name) AS lname, lower(barcode) AS lbarcode, category_id, matrix_id, cost FROM products`
    );
    const byBarcode = new Map();
    const byName = new Map();
    for (const p of existingProds) {
      if (p.lbarcode) byBarcode.set(p.lbarcode, p);
      if (p.lname) byName.set(p.lname, p);
    }
    // The rows the file updates are locked in id order up front, as every other stock path locks them.
    if (mode === 'update') {
      const toUpdate = [...new Set(singles.map((i) => ((i.barcodeKey && byBarcode.get(i.barcodeKey)) || byName.get(i.nameKey))?.id).filter(Boolean))].sort();
      await client.query(`SELECT id FROM products WHERE id = ANY($1::uuid[]) ORDER BY id FOR UPDATE`, [toUpdate]);
    }

    // 3. Matrix items, then plain products.
    const mx = await saveMatrixGroups(client, groups, {
      userId: req.user.id,
      mode,
      canMove: can(req, 'products', 'edit'),
      matrices,
      byBarcode,
      byName,
      categoryOf: (i) => (i.categoryName ? catByName.get(i.categoryName.toLowerCase()) : null),
      moveRefusal,
      costRefusal,
      brandOf: (i) => (i.brandName ? brandByName.get(i.brandName.toLowerCase()) : null),
      defaultCategoryId: defaultCatId,
      errors,
      stock,
    });
    let { created, updated, skipped } = mx;

    for (const item of singles) {
      let match = (item.barcodeKey && byBarcode.get(item.barcodeKey)) || byName.get(item.nameKey);

      if (match && mode === 'skip') {
        skipped++;
        continue;
      }

      const brandId = item.brandName ? brandByName.get(item.brandName.toLowerCase()) : null;
      const categoryId = item.categoryName
        ? catByName.get(item.categoryName.toLowerCase())
        : (match?.category_id || defaultCatId);

      if (match) {
        if (item.barcodeKey) {
          const barcodeOwner = byBarcode.get(item.barcodeKey);
          if (barcodeOwner && barcodeOwner.id !== match.id) {
            errors.push({
              row: item.row,
              name: item.name,
              message: `Barcode "${item.barcode}" is already held by "${barcodeOwner.name}"`,
            });
            continue;
          }
        }

        const stockError = item.given.quantity ? await stock.check(match.id, item.quantity) : null;
        if (stockError) {
          errors.push({ row: item.row, name: item.name, message: stockError });
          continue;
        }
        // a matrix variant keeps its category whatever the file says
        const moveError = (match.matrix_id ? null : moveRefusal(match.category_id, categoryId, match.cost))
          || costRefusal(match.cost, item.given.cost ? item.cost : null);
        if (moveError) {
          errors.push({ row: item.row, name: item.name, message: moveError });
          continue;
        }
        updated++;
        await client.query(
          // A matrix variant keeps its "Item - Flavor" name, category, brand and description (they
          // come from its matrix item); the file still updates its prices, stock, barcode and status.
          // Only what the file gives: a missing column or blank cell (null here) keeps the current value.
          `UPDATE products SET
             name = CASE WHEN matrix_id IS NULL THEN $1 ELSE name END,
             cost = COALESCE($2, cost),
             selling_price = COALESCE($3, selling_price),
             top_customer_price = COALESCE($4, top_customer_price),
             jobber_price = COALESCE($5, jobber_price),
             barcode = COALESCE(NULLIF($6, ''), barcode),
             description = CASE WHEN matrix_id IS NULL THEN COALESCE(NULLIF($7, ''), description) ELSE description END,
             category_id = CASE WHEN matrix_id IS NULL THEN COALESCE($8, category_id) ELSE category_id END,
             status = COALESCE($9, status),
             brand_id = CASE WHEN matrix_id IS NULL THEN COALESCE($11, brand_id) ELSE brand_id END,
             updated_at = now()
           WHERE id = $10`,
          [
            item.name,
            item.given.cost ? item.cost : null,
            item.given.sellingPrice ? item.sellingPrice : null,
            item.given.topCustomerPrice ? item.topCustomerPrice : null,
            item.given.jobberPrice ? item.jobberPrice : null,
            item.barcode || null,
            item.description,
            categoryId,
            item.given.status ? item.status : null,
            match.id,
            brandId,
          ]
        );
        if (item.given.quantity) await stock.apply(match.id, item.quantity);
      } else {
        if (item.barcodeKey) {
          const barcodeOwner = byBarcode.get(item.barcodeKey);
          if (barcodeOwner) {
            errors.push({
              row: item.row,
              name: item.name,
              message: `Barcode "${item.barcode}" is already held by "${barcodeOwner.name}"`,
            });
            continue;
          }
        }

        const stockError = await stock.check(null, item.quantity);
        if (stockError) {
          errors.push({ row: item.row, name: item.name, message: stockError });
          continue;
        }
        created++;
        const { rows: inserted } = await client.query(
          `INSERT INTO products (name, cost, selling_price, top_customer_price, jobber_price, quantity, barcode, description, category_id, status, brand_id)
           VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11) RETURNING id`,
          [
            item.name,
            item.cost,
            item.sellingPrice,
            item.topCustomerPrice,
            item.jobberPrice,
            0,
            item.barcode || null,
            item.description,
            categoryId,
            item.status,
            brandId,
          ]
        );

        await stock.apply(inserted[0].id, item.quantity, 'opening');
        const newEntry = { id: inserted[0].id, name: item.name, lname: item.nameKey, lbarcode: item.barcodeKey, category_id: categoryId };
        if (item.barcodeKey) byBarcode.set(item.barcodeKey, newEntry);
        byName.set(item.nameKey, newEntry);
      }
    }

    return {
      created,
      updated,
      skipped,
      matrices: { created: mx.matricesCreated, updated: mx.matricesUpdated, moved: mx.moved },
    };
  };

  let summary;
  try {
    summary = await tx(async (client) => {
      const out = await run(client);
      if (dryRun) throw new PreviewRollback(out);
      return out;
    });
  } catch (e) {
    if (!(e instanceof PreviewRollback)) throw e;
    summary = e.summary;
  }

  const columns = [...new Set(header.filter(Boolean))];
  const ignored = table[0].filter((h, j) => h.trim() && !header[j]);
  const result = {
    dryRun,
    mode,
    totalRows: body.length,
    ...summary,
    failed: errors.length,
    errors: errors.slice(0, 200),
    columns,
    ignoredColumns: ignored,
    preview: valid.slice(0, 5).map(({ row, barcodeKey, nameKey, given, ...p }) => ({
      ...withoutPrices(p, hidden),
      category: p.categoryName || 'General',
      brand: p.brandName || '',
      matrix: grouped.get(row)?.matrix || '',
      flavor: grouped.get(row)?.flavor || '',
    })),
    matrixItems: matrixItems.slice(0, 50),
    matrixItemCount: matrixItems.length,
  };

  const mx = summary.matrices;
  const matrixMsg = mx.created || mx.updated || mx.moved
    ? `; matrix items: ${mx.created} new, ${mx.updated} updated, ${mx.moved} products grouped`
    : '';
  const msg = dryRun
    ? 'Preview ready'
    : `Imported: ${summary.created} added, ${summary.updated} updated, ${summary.skipped} skipped, ${errors.length} with errors${matrixMsg}`;
  ok(res, result, msg);
}));

// Products to reorder (purchase order screen). Filters:
//   show = alert (default: to reorder at any location, stock.js reorderAnywhereSql) | all (every quantity) | below (quantity < below)
//   category, brand = uuid filters
// Each product comes with what every turned-on location holds and the alert level there (REQ-16.02), so the
// screen shows a column per location and fills an order for where it delivers. Someone who sees one
// location gets that location only: its count is their quantity, and there is no total.
r.get('/low-stock', h(async (req, res) => {
  if (!can(req, 'products', 'view') && !can(req, 'receiving', 'view')) return fail(res, 403, 'You do not have permission');
  const show = ['alert', 'all', 'below'].includes(req.query.show) ? req.query.show : 'alert';
  const conds = ['p.status = true', '(p.matrix_id IS NULL OR m.status)'];
  const params = [];
  const scope = await stockScope(req);
  if (scope) params.push(scope.id);
  // one location: its count and its own alert level (else the product's)
  const qty = scope ? 'coalesce(s.quantity, 0)' : 'p.quantity';
  const alert = scope ? LOCATION_ALERT_SQL : ALERT_SQL;
  // at one location, only what is stocked there, as on the dashboard: a count, or stock moved there
  if (show === 'alert') conds.push(scope ? `${qty} <= ${alert} AND ${stockedAtSql('$1')}` : reorderAnywhereSql);
  if (show === 'below') {
    const n = Number(req.query.below);
    if (!Number.isInteger(n) || n < 0 || n > 1e9) return fail(res, 422, 'Type a whole number to show items with less than that quantity');
    params.push(n);
    conds.push(`${qty} < $${params.length}`);
  }
  for (const [key, col] of [['category', 'p.category_id'], ['brand', 'p.brand_id']]) {
    if (isUuid(req.query[key])) {
      params.push(req.query[key]);
      conds.push(`${col} = $${params.length}`);
    }
  }
  const { rows } = await query(
    `SELECT p.id, p.name, p.barcode, ${qty} AS quantity, p.cost, ${alert} AS alert_level, c.name AS category_name, b.name AS brand_name
       FROM products p LEFT JOIN categories c ON c.id = p.category_id LEFT JOIN brands b ON b.id = p.brand_id
       LEFT JOIN product_matrices m ON m.id = p.matrix_id
       ${scope ? 'LEFT JOIN product_stock s ON s.product_id = p.id AND s.location_id = $1' : ''}
      WHERE ${conds.join(' AND ')}
      ORDER BY ${show === 'all' ? 'p.name' : `(${qty} - ${alert}), p.name`} LIMIT 2000`,
    params,
  );
  const { locations, byProduct } = await stockPerLocation({ query }, rows.map((p) => p.id), scope?.id);
  const cost = seesCost(req);
  ok(res, {
    locations,
    stockLocation: scope,
    products: rows.map((p) => ({
      id: p.id, name: p.name, barcode: p.barcode || '', quantity: p.quantity, ...(cost ? { cost: Number(p.cost) } : {}),
      alertLevel: p.alert_level, category: p.category_name || '', brand: p.brand_name || '',
      ...byProduct.get(p.id),
    })),
  });
}));

r.get('/:id', requirePerm('products', 'view'), h(async (req, res) => {
  if (!isUuid(req.params.id)) return fail(res, 404, 'Product not found');
  const scope = await stockScope(req);
  const { rows } = await query(`${selectFor(scope, '$2')} WHERE p.id = $1`, scope ? [req.params.id, scope.id] : [req.params.id]);
  if (!rows.length) return fail(res, 404, 'Product not found');
  ok(res, { ...outFor(req)(rows[0]), stockLocation: scope });
}));

async function categoryExists(id) {
  return (await query(`SELECT 1 FROM categories WHERE id=$1`, [id])).rowCount > 0;
}
async function brandExists(id) {
  return !id || (await query(`SELECT 1 FROM brands WHERE id=$1`, [id])).rowCount > 0;
}

function dupError(e, res) {
  if (e.code === '23505') {
    fail(res, 422, 'Barcode already in use', { barcode: 'Another product already has this barcode' });
    return true;
  }
  return false;
}

r.post('/', requirePerm('products', 'create'), h(async (req, res) => {
  const hidden = hiddenPrices(req);
  const b = validate(schemaWithout(hidden).extend(openingAt), req.body, res);
  if (!b) return;
  if (b.quantity < 0) return fail(res, 422, OPENING_BELOW_ZERO, { quantity: OPENING_BELOW_ZERO });
  Object.assign(b, storedPrices(null, hidden));
  if (!(await categoryExists(b.category_id))) return fail(res, 422, 'Invalid category', { category_id: 'Category not found' });
  if (!(await brandExists(b.brand_id))) return fail(res, 422, 'Invalid brand', { brand_id: 'Brand not found' });
  // A user tied to a location puts a new product's opening stock there, whatever the location settings say.
  const own = ownLocation(req);
  if (own) b.location_id = own;
  try {
    const out = await tx(async (client) => {
      // where the opening stock goes, checked only when there is some
      const loc = b.quantity ? await receiveLocation(client, b.location_id) : {};
      if (loc.error) return { error: loc.error };
      const { rows } = await client.query(
        `INSERT INTO products (name,cost,selling_price,top_customer_price,jobber_price,quantity,barcode,description,category_id,status,low_stock_alert,brand_id)
         VALUES ($1,$2,$3,$4,$5,0,$6,$7,$8,$9,$10,$11) RETURNING id`,
        [b.name, b.cost, b.selling_price, b.top_customer_price, b.jobber_price, b.barcode || null, b.description, b.category_id, b.status, b.low_stock_alert, b.brand_id],
      );
      if (b.quantity) await setStockAt(client, { productId: rows[0].id, locationId: loc.id, quantity: b.quantity, reason: 'opening', userId: req.user.id });
      return { id: rows[0].id };
    });
    // a tied user has no location field: the quantity is what can't be placed
    if (out.error) return fail(res, 422, out.error, { [own ? 'quantity' : 'location_id']: out.error });
    ok(res, { id: out.id }, 'Product created', 201);
  } catch (e) {
    if (!dupError(e, res)) throw e;
  }
}));

r.put('/:id', requirePerm('products', 'edit'), h(async (req, res) => {
  if (!isUuid(req.params.id)) return fail(res, 404, 'Product not found');
  const hidden = hiddenPrices(req);
  const b = validate(schemaWithout(hidden), req.body, res);
  if (!b) return;
  if (!(await categoryExists(b.category_id))) return fail(res, 422, 'Invalid category', { category_id: 'Category not found' });
  if (!(await brandExists(b.brand_id))) return fail(res, 422, 'Invalid brand', { brand_id: 'Brand not found' });
  const owner = (await query(`SELECT matrix_id FROM products WHERE id=$1`, [req.params.id])).rows[0];
  if (owner?.matrix_id) return fail(res, 422, 'This is a matrix variant — edit it from its matrix item');
  // The quantity is compared with what the form showed: the one location's count, else the total.
  // The product-wide alert is not a tied user's to change.
  const own = ownLocation(req);
  const scope = await stockScope(req);
  try {
    const out = await tx(async (client) => {
      const stored = (await client.query(`SELECT * FROM products WHERE id = $1 FOR UPDATE`, [req.params.id])).rows[0];
      if (!stored) return { notFound: true };
      Object.assign(b, storedPrices(stored, hidden));
      if (own && b.low_stock_alert !== stored.low_stock_alert) return { status: 403, message: OWN_ALERT };
      if (b.category_id !== stored.category_id && !mayLowerMargin(req) && (await lowersMargin(client, [stored], b.category_id))) {
        return { status: 403, message: LOWER_MARGIN_REFUSED, errors: { category_id: LOWER_MARGIN_REFUSED } };
      }
      if (!mayLowerCost(req) && lowersCost(stored.cost, b.cost)) return { status: 403, message: LOWER_COST_REFUSED, errors: { cost: LOWER_COST_REFUSED } };
      // The form never changes stock: an adjustment is a signed change with a reason (Adjust stock).
      // The same count passes, so an older form that still sends it saves.
      if (b.quantity !== undefined) {
        const current = scope ? await stockAt(client, stored.id, scope.id) : stored.quantity;
        if (b.quantity !== current) return { quantity: FORM_CHANGE_REFUSED };
      }
      await client.query(
        `UPDATE products SET name=$1,cost=$2,selling_price=$3,top_customer_price=$4,jobber_price=$5,barcode=$6,
                description=$7,category_id=$8,status=$9,low_stock_alert=$10,brand_id=$11,updated_at=now() WHERE id=$12`,
        [b.name, b.cost, b.selling_price, b.top_customer_price, b.jobber_price, b.barcode || null, b.description, b.category_id, b.status, b.low_stock_alert, b.brand_id, req.params.id],
      );
      return {};
    });
    if (out.notFound) return fail(res, 404, 'Product not found');
    if (out.status) return fail(res, out.status, out.message, out.errors);
    if (out.quantity) return fail(res, 422, out.quantity, { quantity: out.quantity });
    ok(res, null, 'Product updated');
  } catch (e) {
    if (!dupError(e, res)) throw e;
  }
}));

r.patch('/:id/status', requirePerm('products', 'edit'), h(async (req, res) => {
  if (!isUuid(req.params.id)) return fail(res, 404, 'Product not found');
  // A missing or non-true/false status used to switch the product off.
  if (typeof req.body?.status !== 'boolean') return fail(res, 422, 'Invalid status');
  const { rowCount } = await query(`UPDATE products SET status=$1, updated_at=now() WHERE id=$2`, [req.body.status, req.params.id]);
  if (!rowCount) return fail(res, 404, 'Product not found');
  ok(res, null, 'Product status updated');
}));

// Set only the low stock alert level. Works for matrix variants too (e.g. one flavor),
// which can't go through the full product form.
r.patch('/:id/alert', requirePerm('products', 'edit'), h(async (req, res) => {
  if (!isUuid(req.params.id)) return fail(res, 404, 'Product not found');
  if (ownLocation(req)) return fail(res, 403, OWN_ALERT);
  const parsed = alertLevel.safeParse(req.body?.lowStockAlert);
  if (!parsed.success) return fail(res, 422, parsed.error.issues[0]?.message || 'Invalid alert level');
  const { rowCount } = await query(`UPDATE products SET low_stock_alert=$1, updated_at=now() WHERE id=$2`, [parsed.data, req.params.id]);
  if (!rowCount) return fail(res, 404, 'Product not found');
  ok(res, { lowStockAlert: parsed.data, alertLevel: parsed.data ?? DEFAULT_ALERT }, 'Alert level saved');
}));

r.delete('/:id', requirePerm('products', 'delete'), h(async (req, res) => {
  if (!isUuid(req.params.id)) return fail(res, 404, 'Product not found');
  const own = ownLocation(req);
  const out = await tx(async (client) => {
    if (!(await client.query(`SELECT id FROM products WHERE id = $1 FOR UPDATE`, [req.params.id])).rows.length) return { status: 404, message: 'Product not found' };
    const n = own ? await unitsElsewhere(client, [req.params.id], own) : 0;
    if (n) return { status: 422, message: elsewhereMessage(n) };
    const onTheWay = await onTheWayRefusal(client, [req.params.id]);
    if (onTheWay) return { status: 409, message: onTheWay };
    await client.query(`DELETE FROM products WHERE id = $1`, [req.params.id]);
    return {};
  });
  if (out.status) return fail(res, out.status, out.message);
  ok(res, null, 'Product deleted');
}));

export default r;
