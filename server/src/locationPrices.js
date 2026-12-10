// Prices per location (REQ-18.06). With Settings → Inventory "Prices per location" on, a selling location
// may have its own price for a product at each price level (location_prices); a level left empty falls
// back to the product's price. A customer's own price still comes first (customerPrices.js autoRates).
import { getSetting } from './settings.js';

export const PRICE_LEVELS = ['selling_price', 'top_customer_price', 'jobber_price'];

// `db`: the transaction's client when inside one (settings.js).
export const pricesPerLocation = async (db = null) => (await getSetting('inventory', db)).pricesPerLocation === true;

// The levels a selling location prices itself. A location that stops selling keeps its rows, unread.
const OWN_PRICES = `SELECT lp.product_id, ${PRICE_LEVELS.map((level) => `lp.${level}`).join(', ')}
  FROM location_prices lp JOIN locations l ON l.id = lp.location_id AND l.can_sell WHERE lp.location_id = $1`;

// The one place a document's location enters its prices: the product rows an invoice or quotation is
// priced from get the location's own prices over the product's, before any price is read from them.
// Changes the rows in place. Nothing changes with the setting off, or without a location.
export async function atLocationPrices(db, products, locationId) {
  if (!locationId || !products.length || !(await pricesPerLocation(db))) return products;
  const { rows } = await db.query(`${OWN_PRICES} AND lp.product_id = ANY($2::uuid[])`, [locationId, products.map((p) => p.id)]);
  const own = new Map(rows.map((x) => [x.product_id, x]));
  for (const p of products) {
    const here = own.get(p.id);
    if (!here) continue;
    for (const level of PRICE_LEVELS) if (here[level] !== null) p[level] = here[level];
  }
  return products;
}

// productId -> the levels a location prices itself, for the invoice screen ({} with the setting off).
export async function locationPriceMap(db, locationId) {
  if (!locationId || !(await pricesPerLocation(db))) return {};
  const { rows } = await db.query(OWN_PRICES, [locationId]);
  return Object.fromEntries(rows.map((x) => [
    x.product_id,
    Object.fromEntries(PRICE_LEVELS.filter((level) => x[level] !== null).map((level) => [level, Number(x[level])])),
  ]));
}
