// Stock per location (Module 8). Every change to a product's stock goes through moveStock: it updates
// the location's row, the product's total (products.quantity, kept as the sum over all locations so lists
// and reports read one number) and writes a stock_movements row, in the caller's transaction.
import { getSetting } from './settings.js';
import { stockedAtSql } from './locationScope.js';

// Low stock alert level: each product can set its own; otherwise the default applies.
export const DEFAULT_ALERT = 5;
// SQL for a product row aliased `p`.
export const ALERT_SQL = `COALESCE(p.low_stock_alert, ${DEFAULT_ALERT})`;
// At one location: its own level, else the product's, else the default. For a product_stock row aliased
// `s` (left joined, so a location that never held the product falls back) and its product `p`.
export const LOCATION_ALERT_SQL = `COALESCE(s.low_stock_alert, p.low_stock_alert, ${DEFAULT_ALERT})`;

// Low at any turned-on location (REQ-16.01): above zero and at or below that location's alert level, else
// the product's. Zero is out of stock, not low. For a product row aliased `p`.
// level: SQL for one number to compare with instead of the alert levels (the report's own threshold).
export const lowAnywhereSql = (level = LOCATION_ALERT_SQL) =>
  `EXISTS (SELECT 1 FROM product_stock s JOIN locations l ON l.id = s.location_id AND l.status
            WHERE s.product_id = p.id AND s.quantity > 0 AND s.quantity <= ${level})`;
// To reorder: at or below the alert (zero too: an empty shelf needs it most) at any turned-on location
// that stocks the product, or out of stock altogether.
export const reorderAnywhereSql = `(p.quantity <= 0 OR EXISTS (
    SELECT 1 FROM product_stock s JOIN locations l ON l.id = s.location_id AND l.status
     WHERE s.product_id = p.id AND s.quantity <= ${LOCATION_ALERT_SQL} AND ${stockedAtSql('l.id')}))`;

// What the low-stock lists show beside the total (REQ-16.02): the turned-on locations, default first, and
// for each product what every one of them holds, the alert level that applies there, where it is low, and
// where it is to reorder (at or below the alert, zero too, at a location that stocks it: stockedAtSql).
// only: one location's id, for someone who sees one location.
export async function stockPerLocation(db, productIds, only = null) {
  const locations = (await db.query(
    `SELECT id, name FROM locations WHERE status ${only ? 'AND id = $1' : ''} ORDER BY is_default DESC, lower(name)`, only ? [only] : [],
  )).rows;
  const byProduct = new Map(productIds.map((id) => [id, { stock: {}, alerts: {}, low: [], reorder: [] }]));
  if (!productIds.length || !locations.length) return { locations, byProduct };
  const { rows } = await db.query(
    `SELECT p.id AS product_id, l.id AS location_id, coalesce(s.quantity, 0) AS quantity, ${LOCATION_ALERT_SQL} AS alert,
            ${stockedAtSql('l.id')} AS stocked
       FROM products p CROSS JOIN locations l LEFT JOIN product_stock s ON s.product_id = p.id AND s.location_id = l.id
      WHERE p.id = ANY($1::uuid[]) AND l.id = ANY($2::uuid[])`,
    [productIds, locations.map((l) => l.id)],
  );
  for (const c of rows) {
    const cell = byProduct.get(c.product_id);
    cell.stock[c.location_id] = c.quantity;
    cell.alerts[c.location_id] = c.alert;
    if (c.quantity > 0 && c.quantity <= c.alert) cell.low.push(c.location_id);
    if (c.stocked && c.quantity <= c.alert) cell.reorder.push(c.location_id);
  }
  return { locations, byProduct };
}

// Why stock moved. Shown in the history and the stock movement report.
export const MOVE_REASONS = ['opening', 'invoice', 'invoice_edit', 'invoice_cancel', 'return', 'receiving', 'transfer_out', 'transfer_in', 'transfer_cancel', 'adjustment',
  // two-step transfers (routes/transferSteps.js): between dispatch and receipt the units are at neither location
  'transfer_dispatch', 'transfer_receive', 'transfer_return', 'transfer_write_off'];
export const REASON_NAMES = {
  opening: 'Opening stock',
  invoice: 'Sale',
  invoice_edit: 'Invoice edit',
  invoice_cancel: 'Invoice cancelled',
  return: 'Return',
  receiving: 'Receiving',
  transfer_out: 'Transfer out',
  transfer_in: 'Transfer in',
  transfer_cancel: 'Transfer cancelled',
  adjustment: 'Adjustment',
  transfer_dispatch: 'Transfer dispatched',
  transfer_receive: 'Transfer received',
  transfer_return: 'Returned to sender',
  transfer_write_off: 'Lost in transit',
};

// Why a count changed stock by hand (REQ-15.02). The admin edits the list in Settings; until then it is
// this one. A movement keeps the reason's name as it was when saved and its key, so a reason renamed or
// removed later still reads right in the history.
export const DEFAULT_ADJUST_REASONS = [
  { key: 'count_correction', name: 'Count correction' },
  { key: 'damaged', name: 'Damaged' },
  { key: 'expired', name: 'Expired' },
  { key: 'theft', name: 'Theft' },
  { key: 'other', name: 'Other' },
];
export async function adjustReasons(db = null) {
  const saved = (await getSetting('adjust_reasons', db)).reasons;
  return Array.isArray(saved) && saved.length ? saved : DEFAULT_ADJUST_REASONS;
}

// Units of these products held at locations other than `own` (a count below zero counts too). Staff tied
// to a location may not delete stock they can't see.
export async function unitsElsewhere(db, productIds, own) {
  const { rows } = await db.query(
    `SELECT coalesce(sum(abs(quantity)), 0)::int AS n FROM product_stock WHERE product_id = ANY($1::uuid[]) AND location_id <> $2`,
    [productIds, own],
  );
  return rows[0].n;
}
export const elsewhereMessage = (n) => `${n === 1 ? '1 unit is' : `${n} units are`} at other locations`;

// Why these products can't be deleted now, or null. Units on a dispatched transfer, and the missing units
// of a short receipt nobody has resolved yet, are in no location's count: with the product gone they
// would arrive, go back or be written off as nothing, and no stock history would show it.
export async function onTheWayRefusal(db, productIds) {
  if (!productIds.length) return null;
  const { rows } = await db.query(
    `SELECT t.transfer_number
       FROM stock_transfers t
      WHERE (t.status = 'dispatched' OR t.discrepancy = 'open')
        AND EXISTS (SELECT 1 FROM jsonb_array_elements(t.items) it WHERE (it->>'productId') = ANY($1::text[]))
      ORDER BY t.transfer_number LIMIT 3`,
    [productIds],
  );
  if (!rows.length) return null;
  const numbers = rows.map((t) => t.transfer_number).join(', ');
  return `Units of this are on a transfer that is not finished (${numbers}). Receive or resolve it first, or turn the product off instead of deleting it.`;
}

// What is at one location (0 when it never had any).
export async function stockAt(client, productId, locationId) {
  const { rows } = await client.query(`SELECT quantity FROM product_stock WHERE product_id = $1 AND location_id = $2`, [productId, locationId]);
  return rows[0]?.quantity ?? 0;
}

// Moves `delta` units in (+) or out (−) of a location. Locks the product, then its stock row at the
// location: always in that order, so callers that lock several products sorted by id never deadlock.
// Callers check availability first and say what is allowed with allowNegative (out-of-stock selling,
// sales only); this refuses anything else rather than let a location go below zero.
// adjustReason ({ key, name }): the reason picked for a count, kept beside its note.
// Returns the location's new quantity, or null when the product no longer exists.
export async function moveStock(client, { productId, locationId, delta, reason, ref = {}, userId = null, allowNegative = false, note = '', adjustReason = null }) {
  if (!delta) return null;
  const product = (await client.query(`SELECT name FROM products WHERE id = $1 FOR UPDATE`, [productId])).rows[0];
  if (!product) return null;
  await client.query(`INSERT INTO product_stock (product_id, location_id) VALUES ($1, $2) ON CONFLICT DO NOTHING`, [productId, locationId]);
  const before = (await client.query(`SELECT quantity FROM product_stock WHERE product_id = $1 AND location_id = $2 FOR UPDATE`, [productId, locationId])).rows[0].quantity;
  const after = before + delta;
  if (after < 0 && delta < 0 && !allowNegative) throw new Error(`Stock of ${product.name} would go below zero at location ${locationId}`);
  await client.query(`UPDATE product_stock SET quantity = $1, updated_at = now() WHERE product_id = $2 AND location_id = $3`, [after, productId, locationId]);
  await client.query(`UPDATE products SET quantity = quantity + $1, updated_at = now() WHERE id = $2`, [delta, productId]);
  await client.query(
    `INSERT INTO stock_movements (product_id, product_name, location_id, delta, balance_after, reason, ref_type, ref_id, ref_number, user_id, note,
                                  adjust_reason, adjust_reason_key)
     VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13)`,
    [productId, product.name, locationId, delta, after, reason, ref.type || '', ref.id || null, ref.number || '', userId, note,
      adjustReason?.name || '', adjustReason?.key || ''],
  );
  return after;
}

// A line in a product's history at a location that moves nothing. Units written off in transit left the
// sender when they were dispatched; the write-off is recorded where they came from.
export async function recordInHistory(client, { productId, productName, locationId, reason, ref = {}, userId = null, note = '' }) {
  await client.query(
    `INSERT INTO stock_movements (product_id, product_name, location_id, delta, balance_after, reason, ref_type, ref_id, ref_number, user_id, note)
     VALUES ($1, $2, $3, 0, $4, $5, $6, $7, $8, $9, $10)`,
    [productId, productName, locationId, await stockAt(client, productId, locationId), reason, ref.type || '', ref.id || null, ref.number || '', userId, note],
  );
}

// Sets a location's stock to a counted number: the difference is recorded as an adjustment.
export async function setStockAt(client, { productId, locationId, quantity, ref = {}, userId = null, reason = 'adjustment' }) {
  if (!(await client.query(`SELECT 1 FROM products WHERE id = $1 FOR UPDATE`, [productId])).rows.length) return null;
  const current = await stockAt(client, productId, locationId);
  return moveStock(client, { productId, locationId, delta: quantity - current, reason, ref, userId, allowNegative: true });
}

// Sets the product's total (all locations) to a number, the way the product form, the matrix grid and
// the import show it: the difference goes to one location. A new product's total is simply its count there.
export async function setTotalStock(client, { productId, locationId, quantity, ref = {}, userId = null, reason = 'adjustment' }) {
  const product = (await client.query(`SELECT quantity FROM products WHERE id = $1 FOR UPDATE`, [productId])).rows[0];
  if (!product) return null;
  return moveStock(client, { productId, locationId, delta: quantity - product.quantity, reason, ref, userId, allowNegative: true });
}

// The product and matrix forms never change an existing product's stock: that takes a count with a
// reason and a note (REQ-8.13, REQ-15.02).
export const FORM_CHANGE_REFUSED = "Change stock with Adjust stock on the product's stock page";
// The forms take a quantity below zero only to send back what an edit showed (a product sold before its
// stock was received). Opening stock is a count of what is on the shelf.
export const OPENING_BELOW_ZERO = "Opening stock can't be below zero";

// ---- which location ---------------------------------------------------------------------------------
export async function defaultLocationId(client) {
  return (await client.query(`SELECT id FROM locations WHERE is_default`)).rows[0]?.id || null;
}

// The setting's location while it is still usable (turned on, and selling for the sale default).
async function settingLocation(client, key) {
  const id = (await getSetting('inventory', client))[key];
  if (!id) return null;
  const sql = key === 'defaultSaleLocation' ? `SELECT id FROM locations WHERE id = $1 AND status AND can_sell` : `SELECT id FROM locations WHERE id = $1 AND status`;
  return (await client.query(sql, [id])).rows[0]?.id || null;
}

export const doesNotSell = (name) => `${name} does not sell: choose a shop or a warehouse that sells`;

// Where an invoice sells from. `own` (locationScope.js ownLocation): staff tied to a location always sell
// from it, and an untied Location Manager's matches no location; anyone else picks one, or gets
// Settings → Inventory "default sale location", else the default location.
// Returns { id } or { error } (unknown, turned off, or a location that does not sell).
export async function saleLocation(client, own, requested) {
  let id = own || requested;
  if (!id) id = (await settingLocation(client, 'defaultSaleLocation')) || (await defaultLocationId(client));
  const loc = (await client.query(`SELECT id, name, status, can_sell FROM locations WHERE id = $1`, [id])).rows[0];
  if (!loc || !loc.status) return { error: 'Choose a location that is turned on' };
  if (!loc.can_sell) return { error: doesNotSell(loc.name) };
  return { id: loc.id, name: loc.name };
}

// productId -> quantity at one location, for the products given.
export async function stockByProduct(client, productIds, locationId) {
  const { rows } = await client.query(
    `SELECT product_id, quantity FROM product_stock WHERE location_id = $1 AND product_id = ANY($2::uuid[])`,
    [locationId, productIds],
  );
  return new Map(rows.map((r) => [r.product_id, r.quantity]));
}

// Where received goods go: the one asked for, else `preferred` (the purchase order's deliver-to, the
// invoice's location for a return) while it is still turned on, else Settings → Inventory "default
// receive location", else the default location.
// needOn: false when no stock moves there (a return restocking nothing), so a turned-off one is fine.
// offMessage: what to say when it is turned off (staff tied to it can't choose another).
export async function receiveLocation(client, requested, preferred = null, { needOn = true, offMessage = null } = {}) {
  const kept = !requested && preferred
    ? (await client.query(`SELECT id FROM locations WHERE id = $1 AND status`, [preferred])).rows[0]?.id
    : null;
  const id = requested || kept || (await settingLocation(client, 'defaultReceiveLocation')) || (await defaultLocationId(client));
  const loc = (await client.query(`SELECT id, status FROM locations WHERE id = $1`, [id])).rows[0];
  if (!loc) return { error: 'Choose a location that is turned on' };
  if (!loc.status && needOn) return { error: offMessage || 'Choose a location that is turned on' };
  return { id: loc.id };
}

// ---- consistency -----------------------------------------------------------------------------------
// Products whose total no longer equals the sum of their locations (should never happen: every change
// goes through moveStock). Logged by the daily check in index.js.
export async function stockMismatches(db) {
  const { rows } = await db.query(
    `SELECT p.id, p.name, p.quantity, coalesce(sum(s.quantity), 0)::int AS by_location
       FROM products p LEFT JOIN product_stock s ON s.product_id = p.id
      GROUP BY p.id HAVING p.quantity <> coalesce(sum(s.quantity), 0)`,
  );
  return rows;
}
