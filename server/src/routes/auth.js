import { Router } from 'express';
import { logoVersions } from '../logos.js';
import bcrypt from 'bcryptjs';
import rateLimit from 'express-rate-limit';
import { z } from 'zod';
import { query } from '../db.js';
import jwt from 'jsonwebtoken';
import { config } from '../config.js';
import { COOKIE, issueSession, clearSession, publicUser, requireAuth } from '../auth.js';
import { h, ok, fail, validate } from '../http.js';
import { getSetting } from '../settings.js';
import { seesPrices, seesCost, ownLocation } from '../locationScope.js';
import { PIN_FORMAT, hashPin } from '../minPrice.js';

const r = Router();

// Brute-force protection: 10 attempts per 15 minutes per IP + email.
const loginLimiter = rateLimit({
  windowMs: 15 * 60 * 1000,
  limit: 10,
  standardHeaders: 'draft-7',
  legacyHeaders: false,
  keyGenerator: (req) => `${req.ip}|${String(req.body?.email || '').toLowerCase()}`,
  message: { success: false, message: 'Too many login attempts. Try again in 15 minutes.' },
});

// A fixed dummy hash so unknown emails take as long as wrong passwords (no user enumeration by timing).
const DUMMY_HASH = bcrypt.hashSync('not-a-real-password', 12);

// "email" is the login name: an email, or a staff username / employee code (usernames have no "@",
// so the two never clash). The field keeps its old name so older browser tabs still sign in.
const loginSchema = z.object({
  email: z.string().trim().toLowerCase().min(1, 'Enter your employee code or email').max(200),
  password: z.string().min(1).max(200),
  remember: z.boolean().optional(),
});

r.post('/login', loginLimiter, h(async (req, res) => {
  const body = validate(loginSchema, req.body, res);
  if (!body) return;
  const { rows } = await query(
    `SELECT u.*, r.role_name FROM users u LEFT JOIN roles r ON r.id = u.role_id
      WHERE ${body.email.includes('@') ? 'lower(u.email) = $1' : 'lower(u.username) = $1'}`,
    [body.email],
  );
  const user = rows[0];
  const valid = await bcrypt.compare(body.password, user?.password_hash || DUMMY_HASH);
  if (!user || !valid) return fail(res, 401, 'Invalid username or password');
  if (!user.status) return fail(res, 403, 'This account is disabled. Contact your administrator.');
  issueSession(res, user, body.remember);
  ok(res, { user: publicUser(user) }, 'Login successful');
}));

// Logout revokes the token on the server (token_version bump), so a copied
// session cookie stops working too. This signs the user out on every device.
r.post('/logout', h(async (req, res) => {
  const token = req.cookies?.[COOKIE];
  if (token) {
    try {
      const payload = jwt.verify(token, config.jwtSecret, { algorithms: ['HS256'] });
      await query(`UPDATE users SET token_version = token_version + 1 WHERE id = $1 AND token_version = $2`, [payload.sub, payload.v]);
    } catch { /* expired or invalid token: nothing to revoke */ }
  }
  clearSession(res);
  ok(res, null, 'Logged out');
}));

// Current user, permissions, and the app-wide display settings the UI needs.
r.get('/me', requireAuth, h(async (req, res) => {
  const company = await getSetting('company');
  // seesPrices: whether cost and the price levels are sent to this user (locationScope.js), so the
  // screens can leave out the columns and inputs; seesCost: the same for cost alone (REQ-11.10)
  // ownLocation: where the server holds this user (locationScope.js), the nil id for a Location
  // Manager with none, so the screens agree with it
  ok(res, {
    user: publicUser(req.user), permissions: req.permissions, company, logos: await logoVersions(), seesPrices: seesPrices(req),
    seesCost: seesCost(req), ownLocation: ownLocation(req),
  });
}));

// Staff have no profile: their name, email, employee code and password are set, and the password
// reset, by an admin on the Users page (routes/users.js). Only the admin account changes its own here.
const ownAccount = (req, res, next) =>
  req.user.user_type === 1 ? next() : fail(res, 403, 'Ask your admin to change your name, login or password');

const passwordSchema = z.object({
  currentPassword: z.string().min(1, 'Current password is required'),
  newPassword: z.string().min(10, 'Use at least 10 characters').max(200),
});

r.put('/password', requireAuth, ownAccount, h(async (req, res) => {
  const body = validate(passwordSchema, req.body, res);
  if (!body) return;
  if (!(await bcrypt.compare(body.currentPassword, req.user.password_hash))) {
    return fail(res, 422, 'Current password is incorrect', { currentPassword: 'Current password is incorrect' });
  }
  const hash = await bcrypt.hash(body.newPassword, 12);
  const { rows } = await query(
    `UPDATE users SET password_hash = $1, token_version = token_version + 1, updated_at = now() WHERE id = $2 RETURNING *`,
    [hash, req.user.id],
  );
  issueSession(res, rows[0], false); // other sessions are now invalid; keep this one
  ok(res, null, 'Password updated');
}));

// An approver's own PIN for approving a sale below the minimum on a staff member's screen (minPrice.js).
// Blank removes it. Needs the current password, like a password change; only someone who may approve has one.
const pinSchema = z.object({
  pin: PIN_FORMAT.or(z.literal('')),
  currentPassword: z.string().min(1, 'Current password is required'),
});
r.put('/approval-pin', requireAuth, h(async (req, res) => {
  if (req.user.user_type !== 1 && !req.permissions.sell_below_minimum?.view) return fail(res, 403, 'You do not have permission to do this');
  const body = validate(pinSchema, req.body, res);
  if (!body) return;
  if (!(await bcrypt.compare(body.currentPassword, req.user.password_hash))) {
    return fail(res, 422, 'Current password is incorrect', { pinPassword: 'Current password is incorrect' });
  }
  await query(`UPDATE users SET approval_pin_hash = $1, updated_at = now() WHERE id = $2`, [body.pin ? await hashPin(body.pin) : null, req.user.id]);
  ok(res, { hasApprovalPin: Boolean(body.pin) }, body.pin ? 'Approval PIN saved' : 'Approval PIN removed');
}));

const profileSchema = z.object({
  firstName: z.string().trim().min(1, 'First name is required').max(100),
  lastName: z.string().trim().max(100).default(''),
  phone: z.string().trim().max(30).default(''),
});

r.put('/profile', requireAuth, ownAccount, h(async (req, res) => {
  const body = validate(profileSchema, req.body, res);
  if (!body) return;
  const { rows } = await query(
    `UPDATE users SET first_name=$1, last_name=$2, phone=$3, updated_at=now() WHERE id=$4 RETURNING *`,
    [body.firstName, body.lastName, body.phone, req.user.id],
  );
  ok(res, publicUser(rows[0]), 'Profile updated');
}));

const emailSchema = z.object({
  email: z.string().trim().toLowerCase().email('Enter a valid email').max(200),
  currentPassword: z.string().min(1, 'Current password is required'),
});

// Change the login email. Needs the current password, like a password change.
r.put('/email', requireAuth, ownAccount, h(async (req, res) => {
  const body = validate(emailSchema, req.body, res);
  if (!body) return;
  if (!(await bcrypt.compare(body.currentPassword, req.user.password_hash))) {
    return fail(res, 422, 'Current password is incorrect', { emailPassword: 'Current password is incorrect' });
  }
  try {
    const { rows } = await query(
      `UPDATE users SET email = $1, updated_at = now() WHERE id = $2 RETURNING *`,
      [body.email, req.user.id],
    );
    ok(res, publicUser(rows[0]), 'Login email updated');
  } catch (e) {
    if (e.code === '23505') return fail(res, 422, 'Email already in use', { email: 'Another user already has this email' });
    throw e;
  }
}));

export default r;
