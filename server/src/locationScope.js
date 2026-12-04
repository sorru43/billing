import { query } from './db.js';
import { can } from './auth.js';
import { getSetting } from './settings.js';

// Whose stock a user sees (REQ-8.10). Admins and staff not tied to a location see every location.
// Anyone tied to a location sees only its stock, except billing staff (those who make invoices) when
// Settings → Inventory → staffSeeAllLocations is on. A Location Manager never makes invoices, so the
// setting never widens what a manager sees.
// Returns { id, name } of the one location, or null for all of them. A tie to a location that no longer
// exists still scopes to its id, which matches nothing: losing the row must never widen the view.
export async function stockScope(req) {
  if (req.user.user_type === 1 || !req.user.location_id) return null;
  if (can(req, 'invoices', 'create') && (await getSetting('inventory')).staffSeeAllLocations === true) return null;
  const loc = (await query(`SELECT id, name FROM locations WHERE id = $1`, [req.user.location_id])).rows[0];
  return loc ? { id: loc.id, name: loc.name } : { id: req.user.location_id, name: '' };
}

// What the location in the bind parameter `param` holds of product row `p` (0 when it never had any).
export const ownQtySql = (param) =>
  `coalesce((SELECT s.quantity FROM product_stock s WHERE s.product_id = p.id AND s.location_id = ${param}), 0)`;
