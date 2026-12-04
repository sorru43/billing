import { query } from './db.js';
import { can } from './auth.js';
import { getSetting } from './settings.js';

// A Location Manager with no location (the Users screen refuses one; only a database edit makes it)
// sees nothing rather than everything: a location id that matches no row. requireAuth sets the flag.
export const NO_LOCATION = { id: '00000000-0000-0000-0000-000000000000', name: 'no location (ask an admin)' };
const untiedManager = (req) => req.user.user_type !== 1 && !req.user.location_id && req.user.is_location_manager === true;

// Whose stock a user sees (REQ-8.10). Admins and staff not tied to a location see every location.
// Anyone tied to a location sees only its stock, except billing staff (those who make invoices) when
// Settings → Inventory → staffSeeAllLocations is on. The setting never widens what a Location Manager
// sees, even one whose role is given Invoices create.
// Returns { id, name } of the one location, or null for all of them. A tie to a location that no longer
// exists still scopes to its id, which matches nothing: losing the row must never widen the view.
export async function stockScope(req) {
  if (req.user.user_type === 1) return null;
  if (untiedManager(req)) return NO_LOCATION;
  if (!req.user.location_id) return null;
  // the setting is for billing staff: a Location Manager given Invoices create still sees one location
  if (!req.user.is_location_manager && can(req, 'invoices', 'create') && (await getSetting('inventory')).staffSeeAllLocations === true) return null;
  const loc = (await query(`SELECT id, name FROM locations WHERE id = $1`, [req.user.location_id])).rows[0];
  return loc ? { id: loc.id, name: loc.name } : { id: req.user.location_id, name: '' };
}

// Where a user may move stock and whose transfers they see: their own location when tied to one,
// whatever the Settings say; null (anywhere) for admins and staff not tied to one.
export const ownLocation = (req) => {
  if (!req || req.user.user_type === 1) return null;
  return req.user.location_id || (untiedManager(req) ? NO_LOCATION.id : null);
};
// REQ-8.10: a Location Manager runs a location's stock and never bills, whatever billing rights their role
// was given. Their invoices, quotations and returns are read-only (and without prices).
export const NO_BILLING = "A Location Manager can't bill; ask office staff";
export const notManager = (req, res, next) =>
  req.user.user_type !== 1 && req.user.is_location_manager === true ? res.status(403).json({ success: false, message: NO_BILLING }) : next();

// What decides what a location's staff may see or do (inventory settings, roles, locations) is for an
// admin or untied office staff: someone tied to a location never changes it, whatever their role holds.
export const untiedOnly = (message) => (req, res, next) =>
  ownLocation(req) ? res.status(403).json({ success: false, message }) : next();

// Staff tied to a location set its alert on the product's stock (routes/productStock.js), never a
// product's or matrix item's own level.
export const OWN_ALERT = "Set your location's alert on the product's stock page";

// Cost and the price levels are hidden from the Location Manager role only (the role kept in settings):
// a manager runs a location's stock, not its prices. Everyone else keeps them, tied to a location or
// not, so a receiving clerk still enters purchase lines at cost.
// requireAuth reads the role setting once per request (is_location_manager).
export function seesPrices(req) {
  return req.user.user_type === 1 || req.user.is_location_manager !== true;
}

// The price fields of a product, matrix item or variant, left out for those who don't see prices.
const PRICE_FIELDS = ['cost', 'selling_price', 'top_customer_price', 'jobber_price'];
export const withoutPrices = (o) => Object.fromEntries(Object.entries(o).filter(([k]) => !PRICE_FIELDS.includes(k)));
// The price fields of a stored row, to keep them when its editor doesn't see prices; 0 without a row.
export const storedPrices = (row) => Object.fromEntries(PRICE_FIELDS.map((k) => [k, row ? row[k] : 0]));
// A purchase order's or receiving's money (its lines at cost, the prices a receiving set, totals and
// payments), left out likewise.
const COST_FIELDS = ['cost', 'oldCost', 'amount', 'oldPrices', 'newPrices', 'total', 'paidAmount', 'balance'];
export const withoutCosts = (o) => Object.fromEntries(Object.entries(o).filter(([k]) => !COST_FIELDS.includes(k)));
// For zod .omit(): a form schema without the price fields.
export const OMIT_PRICES = Object.fromEntries(PRICE_FIELDS.map((k) => [k, true]));

// A product `p` is stocked at the location in bind parameter `param` when its row `s` there has a count
// other than zero or stock has moved there; a row holding only an alert is not stock. Used by the
// dashboard, the reorder list and the stock reports of someone who sees one location.
export const stockedAtSql = (param) =>
  `(coalesce(s.quantity, 0) <> 0 OR EXISTS (SELECT 1 FROM stock_movements sm WHERE sm.product_id = p.id AND sm.location_id = ${param}))`;

// What the location in the bind parameter `param` holds of product row `p` (0 when it never had any).
export const ownQtySql = (param) =>
  `coalesce((SELECT s.quantity FROM product_stock s WHERE s.product_id = p.id AND s.location_id = ${param}), 0)`;
