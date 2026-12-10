import { Router } from 'express';
import { z } from 'zod';
import { query, tx } from '../db.js';
import { requirePerm, can } from '../auth.js';
import { h, ok, fail, validate, paging, pagination, isUuid, likeEscape } from '../http.js';
import { getSetting } from '../settings.js';
import { stockScope, seesCost, ownLocation, untiedOnly } from '../locationScope.js';
import { loginSchema, insertUser, taken } from './users.js';

// Warehouses and shops (Module 8). One location is the default: it takes stock when nothing else is
// chosen, and it can be neither turned off nor deleted. A location with any history is turned off,
// never deleted, so old invoices and movements keep pointing at it.
const r = Router();
// Staff tied to a location edit its own details only: which locations exist, which are on, which is the
// default, whether one sells and who manages it decide what staff may see or do (plan §10.7).
const TIED_NO = untiedOnly('Only an admin or office staff can add, delete, turn on or off, or set the default location');

const text = (max) => z.string().trim().max(max).default('');
const schema = z.object({
  code: z.string().trim().min(1, 'Code is required').max(20).regex(/^[A-Za-z0-9_-]+$/, 'Letters, numbers, - and _ only'),
  name: z.string().trim().min(1, 'Name is required').max(120),
  type: z.enum(['warehouse', 'shop'], { errorMap: () => ({ message: 'Choose warehouse or shop' }) }),
  addressLine1: text(200),
  addressLine2: text(200),
  city: text(100),
  state: text(100),
  postalCode: text(20),
  country: z.string().trim().min(1).max(100).default('USA'),
  phone: text(30),
  email: z.string().trim().max(200).email('Enter a valid email').or(z.literal('')).default(''),
  contactPerson: text(120),
  managerUserId: z.string().uuid().or(z.literal('')).or(z.null()).transform((v) => v || null).optional(),
  mapUrl: z.string().trim().max(500).url('Enter a full link (https://…)').or(z.literal('')).default(''),
  openingHours: text(500),
  // a warehouse sells only when this is on; a shop always sells
  canSell: z.boolean().optional(),
  notes: text(5000),
  status: z.boolean().default(true),
});
// Staff tied to a location may leave out what only an admin changes, so a form opened before an admin
// turned the location off (or changed its type) still saves its details.
const tiedSchema = schema.extend({ type: schema.shape.type.optional(), status: z.boolean().optional() });

const out = (x) => ({
  id: x.id, code: x.code, name: x.name, type: x.type,
  addressLine1: x.address_line1, addressLine2: x.address_line2, city: x.city, state: x.state, postalCode: x.postal_code,
  country: x.country, phone: x.phone, email: x.email, contactPerson: x.contact_person,
  managerUserId: x.manager_user_id, managerName: x.manager_name || '',
  mapUrl: x.map_url, openingHours: x.opening_hours, canSell: x.can_sell, isDefault: x.is_default, notes: x.notes, status: x.status,
  productCount: x.product_count ?? 0, unitCount: x.unit_count ?? 0, stockValue: Number(x.stock_value ?? 0),
  createdAt: x.created_at, updatedAt: x.updated_at,
});

// Someone who sees one location (stockScope) gets the stock figures of that one only, and no stock
// value (it is at cost) without "See cost prices".
async function outFor(req) {
  const scope = await stockScope(req);
  const prices = seesCost(req);
  return (x) => {
    const o = out(x);
    if (scope && x.id !== scope.id) Object.assign(o, { productCount: null, unitCount: null, stockValue: null });
    if (!prices) delete o.stockValue;
    return o;
  };
}

const SELECT = `
  SELECT l.*, trim(u.first_name || ' ' || u.last_name) AS manager_name,
         (SELECT count(*) FROM product_stock s WHERE s.location_id = l.id AND s.quantity > 0)::int AS product_count,
         (SELECT coalesce(sum(GREATEST(s.quantity, 0)), 0) FROM product_stock s WHERE s.location_id = l.id)::int AS unit_count,
         (SELECT coalesce(sum(GREATEST(s.quantity, 0) * p.cost), 0) FROM product_stock s JOIN products p ON p.id = s.product_id
           WHERE s.location_id = l.id) AS stock_value
    FROM locations l LEFT JOIN users u ON u.id = l.manager_user_id`;

r.get('/', requirePerm('locations', 'view'), h(async (req, res) => {
  const { limit, page, offset, search } = paging(req);
  const conds = [];
  const params = [];
  if (search) {
    params.push(likeEscape(search));
    conds.push(`(l.name ILIKE $1 OR l.code ILIKE $1 OR l.city ILIKE $1)`);
  }
  if (['warehouse', 'shop'].includes(req.query.type)) {
    params.push(req.query.type);
    conds.push(`l.type = $${params.length}`);
  }
  if (req.query.status === 'active') conds.push('l.status');
  if (req.query.status === 'inactive') conds.push('NOT l.status');
  const where = conds.length ? `WHERE ${conds.join(' AND ')}` : '';
  const total = (await query(`SELECT count(*)::int n FROM locations l ${where}`, params)).rows[0].n;
  const { rows } = await query(
    `${SELECT} ${where} ORDER BY l.is_default DESC, lower(l.name) LIMIT ${limit} OFFSET ${offset}`,
    params,
  );
  ok(res, { locations: rows.map(await outFor(req)), pagination: pagination(total, page, limit) });
}));

// Turned-on locations for pickers (invoice, receiving, returns, purchase orders, product form).
r.get('/options', h(async (req, res) => {
  const allowed = ['locations', 'products', 'receiving', 'returns', 'invoices_unpaid', 'invoices_paid', 'expenses', 'staff', 'transfers', 'stock_locations',
    'report_inventory', 'report_low_stock', 'report_out_of_stock', 'report_stock_movement', 'report_transfers'].some((s) => can(req, s, 'view'))
    || can(req, 'invoices', 'create') || can(req, 'expenses', 'create') || can(req, 'users', 'create') || can(req, 'users', 'edit');
  if (!allowed) return fail(res, 403, 'You do not have permission to do this');
  const { rows } = await query(
    `SELECT id, code, name, type, can_sell, is_default FROM locations WHERE status ORDER BY is_default DESC, lower(name)`,
  );
  ok(res, rows.map((x) => ({ id: x.id, code: x.code, name: x.name, type: x.type, canSell: x.can_sell, isDefault: x.is_default })));
}));

// Active staff for the manager picker on the location form: only what the picker needs (no logins,
// emails or role names), with whether each holds the Location Manager role and where they are tied.
r.get('/managers', untiedOnly("Only an admin or office staff can change a location's manager"), h(async (req, res) => {
  if (!can(req, 'locations', 'create') && !can(req, 'locations', 'edit')) return fail(res, 403, 'You do not have permission to do this');
  const managerRole = await getSetting('location_manager_role');
  const { rows } = await query(
    `SELECT u.id, u.first_name, u.last_name, u.location_id, u.role_id, l.name AS location_name
       FROM users u LEFT JOIN locations l ON l.id = u.location_id
      WHERE u.user_type = 2 AND u.status ORDER BY lower(u.first_name), lower(u.last_name) LIMIT 500`,
  );
  ok(res, rows.map((u) => ({
    id: u.id, name: [u.first_name, u.last_name].filter(Boolean).join(' '), locationId: u.location_id || null, locationName: u.location_name || null,
    isLocationManager: Boolean(managerRole) && u.role_id === managerRole,
  })));
}));

r.get('/:id', requirePerm('locations', 'view'), h(async (req, res) => {
  if (!isUuid(req.params.id)) return fail(res, 404, 'Location not found');
  const { rows } = await query(`${SELECT} WHERE l.id = $1`, [req.params.id]);
  if (!rows.length) return fail(res, 404, 'Location not found');
  ok(res, (await outFor(req))(rows[0]));
}));

const dup = (e, res) => {
  if (e.code !== '23505') return false;
  fail(res, 422, 'Code already in use', { code: 'Another location already has this code' });
  return true;
};

async function managerProblem(id) {
  if (!id) return null;
  const u = (await query(`SELECT status FROM users WHERE id = $1`, [id])).rows[0];
  return u && u.status !== false ? null : 'Choose an active user';
}

// canSell left out: a new warehouse does not sell; an existing one keeps what it had.
const values = (b, currentCanSell = false, currentManager = null) => [
  b.code.toUpperCase(), b.name, b.type, b.addressLine1, b.addressLine2, b.city, b.state, b.postalCode, b.country, b.phone, b.email,
  b.contactPerson, b.managerUserId === undefined ? currentManager : b.managerUserId, b.mapUrl, b.openingHours, b.type === 'shop' ? true : b.canSell ?? currentCanSell, b.notes, b.status,
];

r.post('/', requirePerm('locations', 'create'), TIED_NO, h(async (req, res) => {
  const b = validate(schema, req.body, res);
  if (!b) return;
  const bad = await managerProblem(b.managerUserId);
  if (bad) return fail(res, 422, bad, { managerUserId: bad });
  try {
    const { rows } = await query(
      `INSERT INTO locations (code, name, type, address_line1, address_line2, city, state, postal_code, country, phone, email,
                              contact_person, manager_user_id, map_url, opening_hours, can_sell, notes, status)
       VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15,$16,$17,$18) RETURNING id`,
      values(b),
    );
    ok(res, (await outFor(req))((await query(`${SELECT} WHERE l.id = $1`, [rows[0].id])).rows[0]), 'Location created', 201);
  } catch (e) {
    if (!dup(e, res)) throw e;
  }
}));

r.put('/:id', requirePerm('locations', 'edit'), h(async (req, res) => {
  if (!isUuid(req.params.id)) return fail(res, 404, 'Location not found');
  const own = ownLocation(req);
  const b = validate(own ? tiedSchema : schema, req.body, res);
  if (!b) return;
  if (own && req.params.id !== own) return fail(res, 403, 'You can only edit your own location');
  const bad = await managerProblem(b.managerUserId);
  if (bad) return fail(res, 422, bad, { managerUserId: bad });
  const current = (await query(`SELECT type, status, is_default, can_sell, manager_user_id FROM locations WHERE id = $1`, [req.params.id])).rows[0];
  if (!current) return fail(res, 404, 'Location not found');
  if (own) {
    b.type ??= current.type;
    b.status ??= current.status;
  }
  const v = values(b, current.can_sell, current.manager_user_id);
  if (own && v[12] !== current.manager_user_id) return fail(res, 403, "Only an admin or office staff can change a location's manager");
  if (own && (b.type !== current.type || b.status !== current.status || v[15] !== current.can_sell)) {
    return fail(res, 403, 'Only an admin or office staff can turn a location on or off or change whether it sells');
  }
  if (current.is_default && !b.status) return fail(res, 422, 'The default location cannot be turned off', { status: 'Make another location the default first' });
  if (current.is_default && !v[15]) return fail(res, 422, 'The default location must sell', { canSell: 'Make another location the default first' });
  try {
    // Staff tied to a location save its details only: status, type, selling and manager keep what is
    // stored, even if an admin changed them since the check above.
    const { rowCount } = own
      ? await query(
        `UPDATE locations SET code=$1, name=$2, address_line1=$3, address_line2=$4, city=$5, state=$6, postal_code=$7, country=$8,
                phone=$9, email=$10, contact_person=$11, map_url=$12, opening_hours=$13, notes=$14, updated_at=now()
          WHERE id=$15`,
        [v[0], v[1], v[3], v[4], v[5], v[6], v[7], v[8], v[9], v[10], v[11], v[13], v[14], v[16], req.params.id],
      )
      // The default must stay on and selling even if it became the default since the check above.
      : await query(
        `UPDATE locations SET code=$1, name=$2, type=$3, address_line1=$4, address_line2=$5, city=$6, state=$7, postal_code=$8, country=$9,
                phone=$10, email=$11, contact_person=$12, manager_user_id=$13, map_url=$14, opening_hours=$15, can_sell=$16, notes=$17,
                status=$18, updated_at=now()
          WHERE id=$19 AND (NOT is_default OR ($18 AND $16))`,
        [...v, req.params.id],
      );
    if (!rowCount) return fail(res, 422, 'The default location must stay turned on and selling');
    ok(res, (await outFor(req))((await query(`${SELECT} WHERE l.id = $1`, [req.params.id])).rows[0]), 'Location updated');
  } catch (e) {
    if (!dup(e, res)) throw e;
  }
}));

// "Create manager login": a new user with the Location Manager role, tied to this location, made its
// manager, in one go. The sign-in details follow the same rules as the Users screen.
r.post('/:id/manager-login', requirePerm('locations', 'edit'), requirePerm('users', 'create'), h(async (req, res) => {
  if (!isUuid(req.params.id)) return fail(res, 404, 'Location not found');
  // assigning managers is an admin's (or office staff's): never someone tied to a location
  if (ownLocation(req)) return fail(res, 403, 'Only an admin can make a Location Manager');
  const b = validate(loginSchema, req.body, res);
  if (!b) return;
  const roleId = await getSetting('location_manager_role');
  const role = typeof roleId === 'string' && isUuid(roleId) ? (await query(`SELECT id, status FROM roles WHERE id = $1`, [roleId])).rows[0] : null;
  if (!role || !role.status) return fail(res, 422, 'The Location Manager role is missing or turned off. Check Roles & Permissions first.');
  try {
    const result = await tx(async (client) => {
      const loc = (await client.query(`SELECT id, name, status FROM locations WHERE id = $1 FOR UPDATE`, [req.params.id])).rows[0];
      if (!loc) return { status: 404, message: 'Location not found' };
      if (!loc.status) return { status: 422, message: `${loc.name} is turned off. Turn it on before giving it a manager.` };
      const user = await insertUser(client, { ...b, roleId: role.id, locationId: loc.id });
      await client.query(`UPDATE locations SET manager_user_id = $1, updated_at = now() WHERE id = $2`, [user.id, loc.id]);
      return { name: loc.name, login: user.username || user.email };
    });
    if (result.status) return fail(res, result.status, result.message);
    ok(res, (await outFor(req))((await query(`${SELECT} WHERE l.id = $1`, [req.params.id])).rows[0]), `Manager login created for ${result.name}: they sign in as ${result.login}`, 201);
  } catch (e) {
    if (!taken(e, res)) throw e;
  }
}));

r.patch('/:id/status', requirePerm('locations', 'edit'), TIED_NO, h(async (req, res) => {
  if (!isUuid(req.params.id)) return fail(res, 404, 'Location not found');
  if (typeof req.body?.status !== 'boolean') return fail(res, 422, 'Invalid status');
  const current = (await query(`SELECT is_default FROM locations WHERE id = $1`, [req.params.id])).rows[0];
  if (!current) return fail(res, 404, 'Location not found');
  if (current.is_default && !req.body.status) return fail(res, 422, 'The default location cannot be turned off. Make another location the default first.');
  const { rowCount } = await query(`UPDATE locations SET status = $1, updated_at = now() WHERE id = $2 AND ($1 OR NOT is_default)`, [req.body.status, req.params.id]);
  if (!rowCount) return fail(res, 422, 'The default location cannot be turned off. Make another location the default first.');
  ok(res, null, req.body.status ? 'Location turned on' : 'Location turned off');
}));

// Make this the default location (takes stock and sells when nothing else is chosen).
r.post('/:id/default', requirePerm('locations', 'edit'), TIED_NO, h(async (req, res) => {
  if (!isUuid(req.params.id)) return fail(res, 404, 'Location not found');
  const result = await tx(async (client) => {
    const loc = (await client.query(`SELECT name, status, can_sell FROM locations WHERE id = $1 FOR UPDATE`, [req.params.id])).rows[0];
    if (!loc) return { status: 404, message: 'Location not found' };
    if (!loc.status || !loc.can_sell) return { status: 422, message: `${loc.name} must be turned on and able to sell to be the default` };
    await client.query(`UPDATE locations SET is_default = false, updated_at = now() WHERE is_default AND id <> $1`, [req.params.id]);
    await client.query(`UPDATE locations SET is_default = true, updated_at = now() WHERE id = $1`, [req.params.id]);
    return { name: loc.name };
  });
  if (result.status) return fail(res, result.status, result.message);
  ok(res, null, `${result.name} is now the default location`);
}));

const TIED_HERE = (n) => `${n} user${n === 1 ? ' is' : 's are'} tied to this location. Move them to another location on the Users screen first.`;

r.delete('/:id', requirePerm('locations', 'delete'), TIED_NO, h(async (req, res) => {
  if (!isUuid(req.params.id)) return fail(res, 404, 'Location not found');
  // A user tied here after the count below (the Users screen does not lock the location) makes the delete
  // fail on the users' foreign key: the same answer as the count.
  const result = await tx(async (client) => {
    const loc = (await client.query(`SELECT is_default FROM locations WHERE id = $1 FOR UPDATE`, [req.params.id])).rows[0];
    if (!loc) return { status: 404, message: 'Location not found' };
    if (loc.is_default) return { status: 422, message: 'The default location cannot be deleted' };
    // Deleting would untie them and they would see every location's stock.
    const tied = (await client.query(`SELECT count(*)::int n FROM users WHERE location_id = $1`, [req.params.id])).rows[0].n;
    if (tied) return { status: 422, message: TIED_HERE(tied) };
    const used = (await client.query(
      `SELECT EXISTS (SELECT 1 FROM stock_movements WHERE location_id = $1)
           OR EXISTS (SELECT 1 FROM invoices WHERE location_id = $1)
           OR EXISTS (SELECT 1 FROM receivings WHERE location_id = $1)
           OR EXISTS (SELECT 1 FROM returns WHERE location_id = $1)
           OR EXISTS (SELECT 1 FROM purchase_orders WHERE location_id = $1)
           OR EXISTS (SELECT 1 FROM stock_transfers WHERE from_location_id = $1 OR to_location_id = $1)
           OR EXISTS (SELECT 1 FROM expenses WHERE location_id = $1)
           OR EXISTS (SELECT 1 FROM staff WHERE location_id = $1)
           OR EXISTS (SELECT 1 FROM recurring_expenses WHERE location_id = $1) AS used`,
      [req.params.id],
    )).rows[0].used;
    if (used) return { status: 422, message: 'This location has history (stock, documents, staff or expenses). Turn it off instead of deleting it.' };
    await client.query(`DELETE FROM product_stock WHERE location_id = $1`, [req.params.id]);
    await client.query(`DELETE FROM locations WHERE id = $1`, [req.params.id]);
    return {};
  }).catch(async (e) => {
    if (e.code !== '23503' || e.constraint !== 'users_location_id_fkey') throw e;
    const n = (await query(`SELECT count(*)::int n FROM users WHERE location_id = $1`, [req.params.id])).rows[0].n;
    return { status: 422, message: TIED_HERE(n || 1) };
  });
  if (result.status) return fail(res, result.status, result.message);
  ok(res, null, 'Location deleted');
}));

export default r;
