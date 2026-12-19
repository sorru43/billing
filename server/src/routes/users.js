import { Router } from 'express';
import bcrypt from 'bcryptjs';
import { z } from 'zod';
import { query, tx } from '../db.js';
import { requirePerm, requireSuperAdmin, publicUser } from '../auth.js';
import { h, ok, fail, validate, paging, pagination, isUuid, likeEscape } from '../http.js';
import { getSetting } from '../settings.js';
import { ownLocation } from '../locationScope.js';
import { assignableRoleIds } from './roles.js';
import { PIN_FORMAT, hashPin } from '../minPrice.js';

const r = Router();

// Staff sign in with a username (an employee code like 1023 works too) or an email: at least one.
// Usernames can't contain "@", so a login name is never both (routes/auth.js).
const username = z
  .string()
  .trim()
  .max(50, 'Employee code is too long (max 50)')
  .regex(/^[A-Za-z0-9._-]+$/, 'Use letters, numbers, dot, dash or underscore (no spaces)')
  .optional()
  .or(z.literal(''))
  .or(z.null())
  .transform((v) => v || null);
const email = z
  .string()
  .trim()
  .toLowerCase()
  .max(200)
  .email('Enter a valid email')
  .optional()
  .or(z.literal(''))
  .or(z.null())
  .transform((v) => v || null);
const password = z.string().min(10, 'Use at least 10 characters').max(200);

const base = {
  firstName: z.string().trim().min(1, 'First name is required').max(100),
  lastName: z.string().trim().max(100).default(''),
  username,
  email,
  phone: z.string().trim().max(30).default(''),
  roleId: z.string().uuid('Select a role'),
  status: z.boolean().default(true),
  // Tied to a location: sells from it, moves stock only in or out of it, and (a Location Manager, or
  // billing staff unless Settings say otherwise) sees only its stock. Left out on an edit = unchanged.
  locationId: z.string().uuid('Choose a location').or(z.literal('')).or(z.null()).transform((v) => v || null).optional(),
};
const needLogin = [(b) => Boolean(b.username || b.email), { message: 'Enter an employee code or an email', path: ['username'] }];
const createSchema = z.object({ ...base, password }).refine(...needLogin);
// The sign-in details of a new user whose role and location are set by the caller (routes/locations.js
// "Create manager login"), under the same rules as here.
export const loginSchema = z
  .object({ firstName: base.firstName, lastName: base.lastName, username, email, phone: base.phone, password })
  .refine(...needLogin);
const updateSchema = z
  .object({
    ...base,
    password: z.string().max(200).optional().or(z.literal('')).refine((v) => !v || v.length >= 10, 'Use at least 10 characters'),
  })
  .refine(...needLogin);

const SELECT = `SELECT u.*, r.role_name, l.name AS location_name FROM users u LEFT JOIN roles r ON r.id = u.role_id
  LEFT JOIN locations l ON l.id = u.location_id`;

// A unique login already used, or (23503) the location being tied to was deleted after it was checked.
export function taken(e, res) {
  if (e.code === '23503' && e.constraint === 'users_location_id_fkey') {
    fail(res, 422, 'That location was just deleted', { locationId: 'That location was just deleted' });
    return true;
  }
  if (e.code !== '23505') return false;
  if (e.constraint === 'users_username_uq') fail(res, 422, 'Employee code already in use', { username: 'Another user already has this employee code' });
  else fail(res, 422, 'Email already in use', { email: 'A user with this email already exists' });
  return true;
}

// Staff users only: the super admin account is not listed or editable here.
r.get('/', requirePerm('users', 'view'), h(async (req, res) => {
  const { limit, page, offset, search } = paging(req);
  const params = [];
  let where = `WHERE u.user_type = 2`;
  if (search) {
    params.push(likeEscape(search));
    where += ` AND (u.first_name ILIKE $1 OR u.last_name ILIKE $1 OR u.email ILIKE $1 OR u.username ILIKE $1 OR u.phone ILIKE $1)`;
  }
  // someone tied to a location lists only the staff tied there, the ones they may change
  const own = ownLocation(req);
  if (own) {
    params.push(own);
    where += ` AND u.location_id = $${params.length}`;
  }
  const total = (await query(`SELECT count(*)::int n FROM users u ${where}`, params)).rows[0].n;
  const { rows } = await query(`${SELECT} ${where} ORDER BY u.created_at DESC LIMIT ${limit} OFFSET ${offset}`, params);
  // mayChange: whether this user may edit, reset or delete the row (the rule tiedRefusal applies)
  const mine = own ? await assignableRoleIds(req) : null;
  const manager = own ? await getSetting('location_manager_role') : null;
  const mayChange = (u) => !onSelf(req, u.id) && !managerOnOthers(req, u.id) && !tiedRule(req, own, u, mine, manager);
  ok(res, { users: rows.map((u) => ({ ...publicUser(u), mayChange: mayChange(u) })), pagination: pagination(total, page, limit) });
}));

async function roleExists(id) {
  return (await query(`SELECT 1 FROM roles WHERE id=$1`, [id])).rowCount > 0;
}

// A location a user may be tied to: one that is turned on, or the one they already have.
async function locationProblem(id, current = null) {
  if (!id || id === current) return null;
  const loc = (await query(`SELECT status FROM locations WHERE id = $1`, [id])).rows[0];
  return loc?.status ? null : 'Choose a location that is turned on';
}

// Staff tied to a location manage only staff tied to the same location, and never make a Location
// Manager: assigning managers is for an admin or office staff (plan §10.7), or a tied user could make a
// login at another location and see its stock.
const OWN_STAFF_ONLY = 'You can only change staff at your own location';
const ADMIN_MAKES_MANAGERS = 'Only an admin can make a Location Manager';
// Nor do they give a role (or sign in as someone holding one) with a right their own role lacks
// (routes/roles.js assignableRoleIds): that would hand them the right through a second login.
const WITHIN_RIGHTS = 'You can only give a role with rights you have yourself';
const STRONGER_STAFF = 'You can only change staff whose rights you have yourself';

// A Location Manager runs stock: they add, change, reset or delete no login, whatever Users rights
// their role was given.
const NO_LOGINS = "A Location Manager can't add or change logins; ask office staff";
const managerOnOthers = (req, id) => req.user.user_type !== 1 && req.user.is_location_manager === true && id !== req.user.id;

// Staff never change their own name, email, employee code or password (nor move, untie or re-role
// themselves, which would widen what they see), whatever Users rights their role holds: an admin (or
// other staff with Users rights) does it for them (routes/auth.js refuses the same).
const NOT_YOURSELF = 'Ask your admin to change your name, login or password';
const onSelf = (req, id) => req.user.user_type !== 1 && id === req.user.id;

// A Location Manager not tied to a location would see every location's stock.
const NEEDS_LOCATION = 'A Location Manager must be tied to a location';
async function isManagerRole(roleId) {
  return roleId === (await getSetting('location_manager_role'));
}

// A staff user (user_type 2). `db`: a transaction's client when called inside one.
export async function insertUser(db, b) {
  const { rows } = await db.query(
    `INSERT INTO users (first_name,last_name,username,email,phone,password_hash,user_type,role_id,status,location_id)
     VALUES ($1,$2,$3,$4,$5,$6,2,$7,$8,$9) RETURNING *`,
    [b.firstName, b.lastName, b.username, b.email, b.phone, await bcrypt.hash(b.password, 12), b.roleId, b.status ?? true, b.locationId || null],
  );
  return rows[0];
}

r.post('/', requirePerm('users', 'create'), h(async (req, res) => {
  if (managerOnOthers(req, null)) return fail(res, 403, NO_LOGINS);
  const b = validate(createSchema, req.body, res);
  if (!b) return;
  if (!(await roleExists(b.roleId))) return fail(res, 422, 'Invalid role', { roleId: 'Role not found' });
  const own = ownLocation(req);
  if (own && (await isManagerRole(b.roleId))) return fail(res, 403, ADMIN_MAKES_MANAGERS);
  if (own && b.locationId !== own) return fail(res, 403, 'You can only add staff at your own location');
  if (own && !(await assignableRoleIds(req)).has(b.roleId)) return fail(res, 403, WITHIN_RIGHTS);
  const off = await locationProblem(b.locationId);
  // staff tied to it can't choose another, so they are told whom to ask
  const badLocation = (!b.locationId && (await isManagerRole(b.roleId)) && NEEDS_LOCATION) || (off && own ? 'Your location is turned off: ask office staff' : off);
  if (badLocation) return fail(res, 422, badLocation, { locationId: badLocation });
  try {
    ok(res, publicUser(await insertUser({ query }, b)), 'User created', 201);
  } catch (e) {
    if (!taken(e, res)) throw e;
  }
}));

// The one rule for staff tied to location `own` changing stored user `u` (id, location_id, role_id):
// only staff at their own location, and (anyone but themselves) only staff whose role they could give,
// never a Location Manager. null when they may, else why not. mine: the role ids they may give;
// manager: the Location Manager role (both looked up by the caller, once).
function tiedRule(req, own, u, mine, manager) {
  if (!own) return null;
  if ((u.location_id ?? null) !== own) return OWN_STAFF_ONLY;
  if (u.id === req.user.id) return null;
  if (u.role_id === manager) return 'Only an admin can change a Location Manager';
  return mine.has(u.role_id) ? null : STRONGER_STAFF;
}

async function tiedRefusal(req, u) {
  const own = ownLocation(req);
  if (!own) return null;
  return tiedRule(req, own, u, await assignableRoleIds(req), await getSetting('location_manager_role'));
}

// The stored user, locked until the change commits, so the checks hold for the row that changes.
const lockUser = async (client, id) =>
  (await client.query(`SELECT id, location_id, role_id FROM users WHERE id = $1 AND user_type = 2 FOR UPDATE`, [id])).rows[0];
const NOT_FOUND = { status: 404, message: 'User not found' };

r.put('/:id', requirePerm('users', 'edit'), h(async (req, res) => {
  if (!isUuid(req.params.id)) return fail(res, 404, 'User not found');
  if (onSelf(req, req.params.id)) return fail(res, 403, NOT_YOURSELF);
  if (managerOnOthers(req, req.params.id)) return fail(res, 403, NO_LOGINS);
  const b = validate(updateSchema, req.body, res);
  if (!b) return;
  if (!(await roleExists(b.roleId))) return fail(res, 422, 'Invalid role', { roleId: 'Role not found' });
  const hash = b.password ? await bcrypt.hash(b.password, 12) : null;
  const own = ownLocation(req);
  try {
    const result = await tx(async (client) => {
      const stored = await lockUser(client, req.params.id);
      if (!stored) return NOT_FOUND;
      const refused = await tiedRefusal(req, stored);
      if (refused) return { status: 403, message: refused };
      const current = stored.location_id ?? null;
      const locationAfter = b.locationId === undefined ? current : b.locationId;
      if (own && locationAfter !== own) return { status: 403, message: OWN_STAFF_ONLY };
      if (own && b.roleId !== stored.role_id) {
        if (await isManagerRole(b.roleId)) return { status: 403, message: ADMIN_MAKES_MANAGERS };
        if (!(await assignableRoleIds(req)).has(b.roleId)) return { status: 403, message: WITHIN_RIGHTS };
      }
      if (!locationAfter && (await isManagerRole(b.roleId))) return { status: 422, message: NEEDS_LOCATION, errors: { locationId: NEEDS_LOCATION } };
      const params = [b.firstName, b.lastName, b.username, b.email, b.phone, b.roleId, b.status, req.params.id];
      let more = '';
      if (hash) {
        params.push(hash);
        more = `, password_hash = $${params.length}`;
      }
      if (b.locationId !== undefined) {
        const badLocation = await locationProblem(b.locationId, current);
        if (badLocation) return { status: 422, message: badLocation, errors: { locationId: badLocation } };
        params.push(b.locationId);
        more += `, location_id = $${params.length}`;
      }
      // A new password or disabling the user cuts off their existing sessions (one token_version bump;
      // token_version may only be assigned once in the statement).
      const { rows } = await client.query(
        `UPDATE users SET first_name=$1,last_name=$2,username=$3,email=$4,phone=$5,role_id=$6,status=$7,
                token_version = token_version + CASE WHEN (status AND NOT $7) OR ${hash ? 'true' : 'false'} THEN 1 ELSE 0 END,
                updated_at=now() ${more}
          WHERE id=$8 AND user_type = 2 RETURNING *`,
        params,
      );
      return { user: rows[0] };
    });
    if (result.status) return fail(res, result.status, result.message, result.errors);
    ok(res, publicUser(result.user), 'User updated');
  } catch (e) {
    if (!taken(e, res)) throw e;
  }
}));

// Admin resets a staff user's password at any time (no old password needed). It signs them out
// everywhere (token_version), so the new password is needed on their next sign-in.
r.put('/:id/password', requirePerm('users', 'edit'), h(async (req, res) => {
  if (!isUuid(req.params.id)) return fail(res, 404, 'User not found');
  if (onSelf(req, req.params.id)) return fail(res, 403, NOT_YOURSELF);
  if (managerOnOthers(req, req.params.id)) return fail(res, 403, NO_LOGINS);
  const b = validate(z.object({ password }), req.body, res);
  if (!b) return;
  const hash = await bcrypt.hash(b.password, 12);
  const result = await tx(async (client) => {
    const stored = await lockUser(client, req.params.id);
    if (!stored) return NOT_FOUND;
    const refused = await tiedRefusal(req, stored);
    if (refused) return { status: 403, message: refused };
    const { rows } = await client.query(
      `UPDATE users SET password_hash = $1, token_version = token_version + 1, updated_at = now() WHERE id = $2 RETURNING *`,
      [hash, req.params.id],
    );
    return { user: rows[0] };
  });
  if (result.status) return fail(res, result.status, result.message);
  const u = result.user;
  ok(res, null, `Password reset for ${[u.first_name, u.last_name].filter(Boolean).join(' ') || u.username || u.email}. They are signed out and need the new password.`);
}));

// The admin sets (or, with a blank, removes) a staff member's approval PIN (minPrice.js). Admin only:
// whoever knows an approver's PIN can approve their own sales below the minimum.
r.put('/:id/approval-pin', requireSuperAdmin, h(async (req, res) => {
  if (!isUuid(req.params.id)) return fail(res, 404, 'User not found');
  const b = validate(z.object({ pin: PIN_FORMAT.or(z.literal('')) }), req.body, res);
  if (!b) return;
  const { rows } = await query(
    `UPDATE users SET approval_pin_hash = $1, updated_at = now() WHERE id = $2 AND user_type = 2 RETURNING *`,
    [b.pin ? await hashPin(b.pin) : null, req.params.id],
  );
  if (!rows.length) return fail(res, 404, 'User not found');
  ok(res, { hasApprovalPin: Boolean(b.pin) }, b.pin ? 'Approval PIN saved' : 'Approval PIN removed');
}));

r.delete('/:id', requirePerm('users', 'delete'), h(async (req, res) => {
  if (!isUuid(req.params.id)) return fail(res, 404, 'User not found');
  if (managerOnOthers(req, req.params.id)) return fail(res, 403, NO_LOGINS);
  if (req.params.id === req.user.id) return fail(res, 422, 'You cannot delete your own account');
  const result = await tx(async (client) => {
    const stored = await lockUser(client, req.params.id);
    if (!stored) return NOT_FOUND;
    const refused = await tiedRefusal(req, stored);
    if (refused) return { status: 403, message: refused };
    await client.query(`DELETE FROM users WHERE id = $1`, [req.params.id]);
    return {};
  });
  if (result.status) return fail(res, result.status, result.message);
  ok(res, null, 'User deleted');
}));

// Active users (admins too) for the "By" filters of the transfer history and the stock reports. For
// someone tied to a location (`own`), only those who moved stock or made a transfer touching it, so the
// list names nobody they could not find there.
export async function activeUserOptions(own = null) {
  const touched = own
    ? `AND (EXISTS (SELECT 1 FROM stock_movements m WHERE m.user_id = u.id AND m.location_id = $1)
            OR EXISTS (SELECT 1 FROM stock_transfers t WHERE t.created_by = u.id AND (t.from_location_id = $1 OR t.to_location_id = $1)))`
    : '';
  const { rows } = await query(
    `SELECT u.id, trim(concat(u.first_name, ' ', u.last_name)) AS name FROM users u
      WHERE u.status ${touched} ORDER BY lower(u.first_name), lower(u.last_name)`,
    own ? [own] : [],
  );
  return rows;
}

export default r;
