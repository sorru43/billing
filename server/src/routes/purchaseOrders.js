import { Router } from 'express';
import { z } from 'zod';
import { query, tx } from '../db.js';
import { requirePerm } from '../auth.js';
import { h, ok, fail, validate, paging, pagination, isUuid, likeEscape, isoDate } from '../http.js';
import { purchaseOrderPdf } from '../pdf.js';
import { sendMail, escapeHtml } from '../mailer.js';
import { getSetting } from '../settings.js';
import { stockScope, ownLocation, ownQtySql, seesPrices, withoutPrices, withoutCosts, NO_LOCATION } from '../locationScope.js';

// Purchase orders: what we plan to order from a vendor, priced at cost, so the total
// is known before ordering. A PO never touches stock or vendor balances. Receiving it
// (Receiving Inventory → "Receive this PO") creates a normal receiving and closes the PO.
// Uses the `receiving` permission (same people who receive stock and manage vendors).

const r = Router();
const round2 = (n) => Math.round(Number(n) * 100) / 100;

const itemsSchema = z
  .array(
    z.object({
      productId: z.string().uuid(),
      quantity: z.coerce.number().int('Whole numbers only').min(1, 'At least 1').max(1e7),
      cost: z.coerce.number().min(0, 'Cost cannot be negative').max(1e9).optional(),
    }),
  )
  .min(1, 'Add at least one product')
  .max(1000);
const dateSchema = isoDate;
// Deliver-to location: where the goods will be received (empty = the default receive location).
const locationSchema = z.string().uuid('Choose a location').optional().or(z.literal('')).or(z.null()).transform((v) => v || null);

const schema = z.object({
  vendorId: z.string().uuid('Choose a vendor'),
  orderDate: dateSchema,
  notes: z.string().max(5000).default(''),
  locationId: locationSchema,
  items: itemsSchema,
});

// One order split into a PO per vendor (see "Split by vendor" on the create screen).
const batchSchema = z.object({
  orderDate: dateSchema,
  notes: z.string().max(5000).default(''),
  locationId: locationSchema,
  orders: z.array(z.object({ vendorId: z.string().uuid('Choose a vendor'), items: itemsSchema })).min(1, 'Add at least one product').max(100),
});

// Insert one PO inside a transaction. Returns { po } or { errors }. storedCost: each line at the product's
// stored cost, whatever was sent (someone who doesn't see prices, whose screen sends 0).
async function insertPo(client, { vendorId, orderDate, notes, locationId, fixedLocation = false, items: rawItems }, userId, errPrefix = 'items', storedCost = false) {
  const vendor = (await client.query(`SELECT id, name FROM vendors WHERE id=$1`, [vendorId])).rows[0];
  if (!vendor) return { errors: { vendorId: 'Vendor not found' } };
  if (locationId && !(await client.query(`SELECT 1 FROM locations WHERE id=$1 AND status`, [locationId])).rows.length) {
    return { errors: { locationId: fixedLocation ? 'Your location is turned off: ask office staff to order' : 'Choose a location that is turned on' } };
  }
  // One line per product (the same product picked twice is merged).
  const merged = new Map();
  for (const it of rawItems) {
    const prev = merged.get(it.productId);
    merged.set(it.productId, prev ? { ...prev, quantity: prev.quantity + it.quantity } : { ...it });
  }
  const ids = [...merged.keys()];
  const { rows: prods } = await client.query(
    `SELECT id, name, barcode, cost FROM products WHERE id = ANY($1::uuid[])`, [ids],
  );
  const byId = Object.fromEntries(prods.map((p) => [p.id, p]));
  const items = [];
  let total = 0;
  for (const [i, it] of [...merged.values()].entries()) {
    const p = byId[it.productId];
    if (!p) return { errors: { [`${errPrefix}.${i}.productId`]: 'Product not found' } };
    const cost = round2(storedCost ? Number(p.cost) : it.cost ?? Number(p.cost));
    const amount = round2(cost * it.quantity);
    total += amount;
    items.push({ productId: p.id, name: p.name, barcode: p.barcode || '', quantity: it.quantity, cost, amount });
  }
  const n = (await client.query(`SELECT nextval('purchase_order_seq') AS n`)).rows[0].n;
  const { rows } = await client.query(
    `INSERT INTO purchase_orders (po_number, vendor_id, vendor_name, order_date, items, total, notes, created_by, location_id)
     VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9) RETURNING *`,
    [`PO_${String(n).padStart(6, '0')}`, vendor.id, vendor.name, orderDate, JSON.stringify(items), round2(total), notes, userId, locationId || null],
  );
  return { po: rows[0] };
}

const listOut = (x) => ({
  id: x.id, poNumber: x.po_number, vendorId: x.vendor_id, vendorName: x.vendor_name, orderDate: x.order_date,
  status: x.status, total: Number(x.total), itemCount: Array.isArray(x.items) ? x.items.length : 0,
  receivingId: x.receiving_id, locationId: x.location_id || null, locationName: x.location_name || null, createdAt: x.created_at, emailedAt: x.emailed_at || null, emailedTo: x.emailed_to || '',
});

r.get('/', requirePerm('receiving', 'view'), h(async (req, res) => {
  const { limit, page, offset, search } = paging(req);
  const conds = [];
  const params = [];
  if (search) {
    params.push(likeEscape(search));
    conds.push(`(po_number ILIKE $${params.length} OR vendor_name ILIKE $${params.length})`);
  }
  if (isUuid(req.query.vendorId)) {
    params.push(req.query.vendorId);
    conds.push(`vendor_id = $${params.length}`);
  }
  if (['open', 'received', 'cancelled'].includes(req.query.status)) {
    params.push(req.query.status);
    conds.push(`status = $${params.length}`);
  }
  // staff tied to a location see the orders delivering there, and those with no deliver-to (received
  // wherever the receiver is)
  const own = ownLocation(req);
  if (own) {
    params.push(own);
    conds.push(`(location_id = $${params.length} OR location_id IS NULL)`);
  }
  const where = conds.length ? `WHERE ${conds.join(' AND ')}` : '';
  const total = (await query(`SELECT count(*)::int n FROM purchase_orders ${where}`, params)).rows[0].n;
  const { rows } = await query(
    `SELECT po.*, (SELECT l.name FROM locations l WHERE l.id = po.location_id) AS location_name,
            (SELECT rc.location_id FROM receivings rc WHERE rc.id = po.receiving_id) AS receiving_location
       FROM purchase_orders po ${where} ORDER BY po.created_at DESC LIMIT ${limit} OFFSET ${offset}`,
    params,
  );
  // nor which receiving it was, when another location received a shared order
  if (own) for (const x of rows) if (x.receiving_location !== own) x.receiving_id = null;
  const shown = seesPrices(req) ? listOut : (x) => withoutCosts(listOut(x));
  ok(res, { purchaseOrders: rows.map(shown), pagination: pagination(total, page, limit) });
}));

r.get('/:id', requirePerm('receiving', 'view'), h(async (req, res) => {
  if (!isUuid(req.params.id)) return fail(res, 404, 'Purchase order not found');
  const own = ownLocation(req);
  const { rows } = await query(
    `SELECT po.*, v.company AS vendor_company, v.email AS vendor_email, v.phone AS vendor_phone, v.address AS vendor_address,
            rc.receiving_number, rc.location_id AS receiving_location, l.name AS location_name
       FROM purchase_orders po
       LEFT JOIN vendors v ON v.id = po.vendor_id
       LEFT JOIN receivings rc ON rc.id = po.receiving_id
       LEFT JOIN locations l ON l.id = po.location_id
      WHERE po.id = $1 ${own ? 'AND (po.location_id = $2 OR po.location_id IS NULL)' : ''}`,
    own ? [req.params.id, own] : [req.params.id],
  );
  if (!rows.length) return fail(res, 404, 'Purchase order not found');
  const po = rows[0];
  // Current product data, so "Receive this PO" can fill the receiving screen.
  // Someone who sees one location gets its count, as on search.
  const ids = po.items.map((i) => i.productId);
  const scope = await stockScope(req);
  const products = ids.length
    ? (await query(
        `SELECT p.id, p.name, p.barcode, p.cost, p.selling_price, p.top_customer_price, p.jobber_price,
                ${scope ? ownQtySql('$2') : 'p.quantity'} AS quantity
           FROM products p WHERE p.id = ANY($1::uuid[])`,
        scope ? [ids, scope.id] : [ids],
      )).rows
    : [];
  // a Location Manager given Receiving view still sees no cost (locationScope.js seesPrices)
  const prices = seesPrices(req);
  const byId = Object.fromEntries(products.map((p) => [p.id, prices ? p : withoutPrices(p)]));
  // a shared order (no deliver-to) received at another location: they learn that, not which receiving
  const elsewhere = Boolean(own && po.receiving_id && po.receiving_location !== own);
  const body = {
    ...listOut(po),
    ...(elsewhere ? { receivingId: null } : {}),
    receivedElsewhere: elsewhere,
    notes: po.notes,
    receivingNumber: elsewhere ? null : po.receiving_number || null,
    vendor: { company: po.vendor_company || '', email: po.vendor_email || '', phone: po.vendor_phone || '', address: po.vendor_address || '' },
    // older orders stored an on-hand figure (the total, when an admin made them); no screen reads it
    items: po.items.map(({ onHand, ...i }) => ({ ...(prices ? i : withoutCosts(i)), product: byId[i.productId] || null })),
  };
  ok(res, prices ? body : withoutCosts(body));
}));

// Staff tied to a location order for it, or with no deliver-to (received wherever the receiver is),
// as their list shows them.
const OWN_ORDER = 'You can only order for your own location';
const otherLocation = (req, locationId) => Boolean(ownLocation(req) && locationId && locationId !== ownLocation(req));
// Where an order delivers: staff tied to a location order for it, sent or not (an order with no deliver-to
// is shared by every location, so theirs would reach the others). Others choose, or leave it to anywhere.
const deliverTo = (req, locationId) => {
  const own = ownLocation(req);
  if (own === NO_LOCATION.id) return { error: 'You have no location to order for (ask an admin)' };
  return own ? { locationId: own, fixedLocation: true } : { locationId: locationId || null, fixedLocation: false };
};
// whether a tied user may act on this order: it delivers to their location, or nowhere in particular
async function poInScope(req, id) {
  const own = ownLocation(req);
  if (!own) return true;
  return (await query(`SELECT 1 FROM purchase_orders WHERE id = $1 AND (location_id = $2 OR location_id IS NULL)`, [id, own])).rowCount > 0;
}

r.post('/', requirePerm('receiving', 'create'), h(async (req, res) => {
  const b = validate(schema, req.body, res);
  if (!b) return;
  if (otherLocation(req, b.locationId)) return fail(res, 422, OWN_ORDER, { locationId: OWN_ORDER });
  const to = deliverTo(req, b.locationId);
  if (to.error) return fail(res, 422, to.error, { locationId: to.error });
  const prices = seesPrices(req);
  const result = await tx(async (client) => insertPo(client, { ...b, ...to }, req.user.id, 'items', !prices));
  if (result.errors) return fail(res, 422, 'Please fix the highlighted items', result.errors);
  ok(res, prices ? listOut(result.po) : withoutCosts(listOut(result.po)), 'Purchase order created', 201);
}));

// Who sold each product before, and at what cost (from saved receivings with a vendor).
// Per product: one entry per vendor with that vendor's most recent cost, cheapest first;
// equal cost -> most recently bought first. The first entry is the suggested vendor.
r.post('/vendor-prices', requirePerm('receiving', 'view'), h(async (req, res) => {
  const ids = z.array(z.string().uuid()).max(2000).safeParse(req.body?.productIds);
  if (!ids.success) return fail(res, 422, 'Invalid product list');
  if (!ids.data.length) return ok(res, {});
  const { rows } = await query(
    `WITH lines AS (
       SELECT rc.vendor_id, (it->>'productId') AS product_id, (it->>'cost')::numeric AS cost,
              rc.received_date, rc.created_at
         FROM receivings rc CROSS JOIN LATERAL jsonb_array_elements(rc.items) it
        WHERE rc.vendor_id IS NOT NULL AND (it->>'productId') = ANY($1::text[])
     ), latest AS (
       SELECT DISTINCT ON (product_id, vendor_id) product_id, vendor_id, cost, received_date
         FROM lines ORDER BY product_id, vendor_id, received_date DESC, created_at DESC
     ), counts AS (
       SELECT product_id, vendor_id, count(*)::int AS times FROM lines GROUP BY product_id, vendor_id
     )
     SELECT l.product_id, l.vendor_id, v.name AS vendor_name, v.email AS vendor_email, l.cost, l.received_date, c.times
       FROM latest l JOIN counts c USING (product_id, vendor_id) JOIN vendors v ON v.id = l.vendor_id
      WHERE v.status = true
      ORDER BY l.product_id, l.cost ASC, l.received_date DESC, c.times DESC`,
    [ids.data],
  );
  // a Location Manager given these rights gets who sold each product and when, not at what cost
  const prices = seesPrices(req);
  const out = {};
  for (const x of rows) {
    (out[x.product_id] ||= []).push({
      vendorId: x.vendor_id, vendorName: x.vendor_name, vendorEmail: x.vendor_email || '',
      ...(prices ? { cost: Number(x.cost) } : {}), lastDate: x.received_date, times: x.times,
    });
  }
  ok(res, out);
}));

// Create one PO per vendor in a single transaction (all or nothing).
r.post('/batch', requirePerm('receiving', 'create'), h(async (req, res) => {
  const b = validate(batchSchema, req.body, res);
  if (!b) return;
  const vendorIds = b.orders.map((o) => o.vendorId);
  if (new Set(vendorIds).size !== vendorIds.length) return fail(res, 422, 'Each vendor can only have one order in a batch');
  if (otherLocation(req, b.locationId)) return fail(res, 422, OWN_ORDER, { locationId: OWN_ORDER });
  const to = deliverTo(req, b.locationId);
  if (to.error) return fail(res, 422, to.error, { locationId: to.error });
  const prices = seesPrices(req);
  let created;
  try {
    created = await tx(async (client) => {
      const list = [];
      for (const [i, o] of b.orders.entries()) {
        const r2 = await insertPo(client, { ...o, orderDate: b.orderDate, notes: b.notes, ...to }, req.user.id, `orders.${i}.items`, !prices);
        if (r2.errors) throw Object.assign(new Error('abort'), { errors: r2.errors });
        list.push(r2.po);
      }
      return list;
    });
  } catch (e) {
    if (e.errors) return fail(res, 422, 'Please fix the highlighted items', e.errors);
    throw e;
  }
  const emails = Object.fromEntries((await query(`SELECT id, email FROM vendors WHERE id = ANY($1::uuid[])`, [vendorIds])).rows.map((v) => [v.id, v.email || '']));
  const shown = (po) => (prices ? listOut(po) : withoutCosts(listOut(po)));
  ok(res, created.map((po) => ({ ...shown(po), vendorEmail: emails[po.vendor_id] || '' })), `${created.length} purchase order${created.length === 1 ? '' : 's'} created`, 201);
}));

// Email the PO (PDF attached) to the vendor or another address.
r.post('/:id/email', requirePerm('receiving', 'view'), h(async (req, res) => {
  if (!isUuid(req.params.id)) return fail(res, 404, 'Purchase order not found');
  const to = z.string().trim().email().max(200).safeParse(req.body?.to);
  if (!to.success) return fail(res, 422, 'Enter a valid email address', { to: 'Enter a valid email address' });
  if (!(await poInScope(req, req.params.id))) return fail(res, 404, 'Purchase order not found');
  const { rows } = await query(
    `SELECT po.*, v.company AS v_company, v.email AS v_email, v.phone AS v_phone, v.address AS v_address
       FROM purchase_orders po LEFT JOIN vendors v ON v.id = po.vendor_id WHERE po.id=$1`,
    [req.params.id],
  );
  if (!rows.length) return fail(res, 404, 'Purchase order not found');
  const po = rows[0];
  const company = await getSetting('company');
  // where it delivers, with the address, for the vendor (none: wherever the order says, or as agreed)
  const deliverTo = po.location_id ? (await query(`SELECT * FROM locations WHERE id = $1`, [po.location_id])).rows[0] || null : null;
  try {
    // a Location Manager given these rights sends quantities only (locationScope.js seesPrices)
    const prices = seesPrices(req);
    const pdf = await purchaseOrderPdf(po, { company: po.v_company, email: po.v_email, phone: po.v_phone, address: po.v_address }, company, { prices, deliverTo });
    const from = company.companyName || 'us';
    const units = po.items.reduce((a, i) => a + i.quantity, 0);
    const total = prices ? `, total $${Number(po.total).toFixed(2)}` : '';
    await sendMail({
      to: to.data,
      subject: `Purchase Order ${po.po_number} from ${from}`,
      text: `Hello ${po.vendor_name},\n\nPlease find attached purchase order ${po.po_number} (${po.items.length} items, ${units} units${total}).\n${po.notes ? `\nNotes: ${po.notes}\n` : ''}\nPlease confirm availability and delivery date.\n\nThank you,\n${from}`,
      html: `<p>Hello ${escapeHtml(po.vendor_name)},</p><p>Please find attached purchase order <b>${escapeHtml(po.po_number)}</b> (${po.items.length} items, ${units} units${prices ? `, total <b>$${Number(po.total).toFixed(2)}</b>` : ''}).</p>${po.notes ? `<p><b>Notes:</b> ${escapeHtml(po.notes)}</p>` : ''}<p>Please confirm availability and delivery date.</p><p>Thank you,<br>${escapeHtml(from)}</p>`,
      attachments: [{ filename: `${po.po_number}.pdf`, content: pdf, contentType: 'application/pdf' }],
    });
  } catch (e) {
    return fail(res, 502, `Could not send email: ${e.message}`);
  }
  await query(`UPDATE purchase_orders SET emailed_at = now(), emailed_to = $1 WHERE id = $2`, [to.data, po.id]);
  ok(res, { emailedAt: new Date().toISOString(), emailedTo: to.data }, `${po.po_number} emailed to ${to.data}`);
}));

// Cancel or re-open. A received PO can't change (its receiving already moved stock).
r.patch('/:id/status', requirePerm('receiving', 'edit'), h(async (req, res) => {
  if (!isUuid(req.params.id)) return fail(res, 404, 'Purchase order not found');
  const status = req.body?.status;
  if (!['open', 'cancelled'].includes(status)) return fail(res, 422, 'Invalid status');
  if (!(await poInScope(req, req.params.id))) return fail(res, 404, 'Purchase order not found');
  const { rows } = await query(
    `UPDATE purchase_orders SET status=$1, updated_at=now() WHERE id=$2 AND status <> 'received' RETURNING id`,
    [status, req.params.id],
  );
  if (!rows.length) return fail(res, 409, 'Purchase order not found or already received');
  ok(res, null, status === 'cancelled' ? 'Purchase order cancelled' : 'Purchase order re-opened');
}));

r.delete('/:id', requirePerm('receiving', 'delete'), h(async (req, res) => {
  if (!isUuid(req.params.id)) return fail(res, 404, 'Purchase order not found');
  if (!(await poInScope(req, req.params.id))) return fail(res, 404, 'Purchase order not found');
  const { rowCount } = await query(`DELETE FROM purchase_orders WHERE id=$1 AND status <> 'received'`, [req.params.id]);
  if (!rowCount) return fail(res, 409, 'Purchase order not found or already received');
  ok(res, null, 'Purchase order deleted');
}));

export default r;
