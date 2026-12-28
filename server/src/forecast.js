// What to reorder, when and how many (the Forecast page), from what sold lately.
//   sold a day  = (sales − returns) of the last WINDOW_DAYS ÷ the days it was in stock: a day with an empty
//                 shelf says nothing about demand, and a new product is judged on its own days only
//   available   = in stock + on open purchase orders + in transit between locations
//   order point = sold a day × (delivery + safety days). At or under it: order now. Under it within a week: soon
//   how many    = sold a day × (delivery + safety + cover days) − available
// Sales come from the stock history (stock.js), so an invoice edit or cancel counts too.
import { getSetting } from './settings.js';
import { query } from './db.js';
import { localDay } from './balance.js';
import { dayStart, storeDate } from './storeDay.js';

export const WINDOW_DAYS = 30;
export const SOON_DAYS = 7;
export const FORECAST_DEFAULTS = { leadDays: 7, safetyDays: 3, coverDays: 30 };
export const forecastSettings = async () => {
  const s = await getSetting('forecast');
  return Object.fromEntries(Object.entries(FORECAST_DEFAULTS).map(([k, v]) => [k, s[k] ?? v]));
};

const SALES = `('invoice', 'invoice_edit', 'invoice_cancel', 'return')`;
export const addDays = (day, n) => new Date(Date.parse(`${day}T00:00:00Z`) + n * 864e5).toISOString().slice(0, 10);
const up = (n) => Math.max(0, Math.ceil(n - 1e-9)); // 7 × 0.1 × 10 is 7, not 8

// Units sold and days in stock over the window. `moves`: day -> { net, sold, invoiced }; `stock`: the count now.
// Walked back from today: the count at the end of a day less what moved in it is what it started with. In
// stock: something was there at either end, or it sold. Below zero counts: sold before its delivery was entered.
export function soldAndDays(stock, moves, today) {
  let end = stock;
  let sold = 0;
  let days = 0;
  for (let i = 0; i < WINDOW_DAYS; i++) {
    const m = moves.get(addDays(today, -i)) || { net: 0, sold: 0, invoiced: 0 };
    const start = end - m.net;
    if (start !== 0 || end !== 0 || m.invoiced > 0) days++;
    sold += m.sold;
    end = start;
  }
  return { sold: Math.max(0, sold), days };
}

export function forecastOf({ stock, onOrder, sold, days }, { leadDays, safetyDays, coverDays }, today) {
  const perDay = days ? sold / days : 0;
  if (!perDay) return { perDay: 0, daysLeft: null, orderBy: null, orderQty: 0, status: 'none' };
  const available = stock + onOrder;
  const point = perDay * (leadDays + safetyDays);
  const wait = Math.floor((available - point) / perDay + 1e-9);
  const now = available <= point + 1e-9;
  return {
    perDay,
    daysLeft: Math.floor(Math.max(0, stock) / perDay + 1e-9),
    orderBy: now ? today : addDays(today, Math.min(wait, 3650)),
    orderQty: up(point + perDay * coverDays - available),
    status: now ? 'now' : wait <= SOON_DAYS ? 'soon' : 'ok',
  };
}

// Every active product with its forecast. locationId: one location's stock, sales and orders; null: all of them.
export async function forecast(locationId = null) {
  const today = localDay();
  const settings = await forecastSettings();
  const [products, moves, orders, transit] = await Promise.all([
    query(
      `SELECT p.id, p.name, p.barcode, p.category_id, p.brand_id, c.name AS category, b.name AS brand,
              coalesce((SELECT sum(s.quantity) FROM product_stock s JOIN locations l ON l.id = s.location_id AND l.status
                         WHERE s.product_id = p.id AND ($1::uuid IS NULL OR s.location_id = $1)), 0)::int AS stock
         FROM products p LEFT JOIN categories c ON c.id = p.category_id LEFT JOIN brands b ON b.id = p.brand_id
         LEFT JOIN product_matrices m ON m.id = p.matrix_id
        WHERE p.status AND (p.matrix_id IS NULL OR m.status)`,
      [locationId],
    ),
    query(
      `SELECT sm.product_id, ${storeDate('sm.created_at')}::text AS day, sum(sm.delta)::int AS net,
              coalesce(-sum(sm.delta) FILTER (WHERE sm.reason IN ${SALES}), 0)::int AS sold,
              coalesce(-sum(sm.delta) FILTER (WHERE sm.reason = 'invoice'), 0)::int AS invoiced
         FROM stock_movements sm JOIN locations l ON l.id = sm.location_id AND l.status
        WHERE sm.created_at >= ${dayStart('$2::date')} AND ($1::uuid IS NULL OR sm.location_id = $1)
        GROUP BY 1, 2`,
      [locationId, addDays(today, 1 - WINDOW_DAYS)],
    ),
    // one location: the orders that deliver there (one with no deliver-to may go anywhere)
    query(
      `SELECT i->>'productId' AS id, sum((i->>'quantity')::numeric)::int AS qty
         FROM purchase_orders po, jsonb_array_elements(po.items) i
        WHERE po.status = 'open' AND ($1::uuid IS NULL OR po.location_id = $1) GROUP BY 1`,
      [locationId],
    ),
    query(
      `SELECT i->>'productId' AS id, sum((i->>'quantity')::numeric)::int AS qty
         FROM stock_transfers t, jsonb_array_elements(t.items) i
        WHERE t.status = 'dispatched' AND ($1::uuid IS NULL OR t.to_location_id = $1) GROUP BY 1`,
      [locationId],
    ),
  ]);
  const byDay = new Map();
  for (const m of moves.rows) {
    if (!byDay.has(m.product_id)) byDay.set(m.product_id, new Map());
    byDay.get(m.product_id).set(m.day, m);
  }
  const coming = new Map();
  for (const x of [...orders.rows, ...transit.rows]) coming.set(x.id, (coming.get(x.id) || 0) + x.qty);
  const rows = products.rows.map((p) => {
    const onOrder = coming.get(p.id) || 0;
    const { sold, days } = soldAndDays(p.stock, byDay.get(p.id) || new Map(), today);
    return { ...p, onOrder, sold, days, ...forecastOf({ stock: p.stock, onOrder, sold, days }, settings, today) };
  });
  return { settings, rows };
}
