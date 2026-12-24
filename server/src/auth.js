import jwt from 'jsonwebtoken';
import { config } from './config.js';
import { query } from './db.js';
import { MODULE_SLUGS, INVOICE_STATUS_SLUGS, REPORT_SLUGS, MONEY_MODULES, NO_MONEY } from './modules.js';

const MONEY = new Set(MONEY_MODULES);

export const COOKIE = 'billing_session';
const SESSION_HOURS = 12;

export function issueSession(res, user, remember) {
  const token = jwt.sign({ sub: user.id, v: user.token_version }, config.jwtSecret, {
    expiresIn: remember ? '7d' : `${SESSION_HOURS}h`,
    algorithm: 'HS256',
  });
  res.cookie(COOKIE, token, {
    httpOnly: true, // not readable by page scripts, so XSS cannot steal it
    secure: config.env === 'production',
    sameSite: 'strict',
    path: '/',
    ...(remember ? { maxAge: 7 * 24 * 3600 * 1000 } : {}),
  });
}

export function clearSession(res) {
  res.clearCookie(COOKIE, { path: '/', sameSite: 'strict', secure: config.env === 'production', httpOnly: true });
}

// Public shape of a user: never includes the password hash.
export function publicUser(u) {
  return {
    id: u.id,
    firstName: u.first_name,
    lastName: u.last_name,
    email: u.email || '',
    username: u.username || '',
    phone: u.phone,
    user_type: u.user_type,
    roleId: u.role_id,
    roleName: u.role_name ?? null,
    locationId: u.location_id || null,
    locationName: u.location_name ?? null,
    // has an approval PIN (minPrice.js); the PIN itself is never sent
    hasApprovalPin: Boolean(u.approval_pin_hash),
    status: u.status,
    createdAt: u.created_at,
  };
}

export async function loadPermissions(user) {
  const perms = {};
  if (user.user_type === 1) {
    for (const slug of MODULE_SLUGS) perms[slug] = { view: true, create: true, edit: true, delete: true };
    return perms;
  }
  if (!user.role_id) return perms;
  const { rows } = await query(
    `SELECT rp.* FROM role_permissions rp JOIN roles r ON r.id = rp.role_id
      WHERE rp.role_id = $1 AND r.status = true`,
    [user.role_id],
  );
  for (const r of rows) {
    // a Location Manager never holds a money module, whatever the role was given (modules.js)
    if (user.is_location_manager === true && MONEY.has(r.module_slug)) continue;
    perms[r.module_slug] = { view: r.can_view, create: r.can_create, edit: r.can_edit, delete: r.can_delete };
  }
  // Invoices are seen / edited / deleted per status (Unpaid, Paid rows), and reports per report. The
  // pages and the general checks still ask for "invoices" and "reports": those come from the rows.
  const any = (slugs, action) => slugs.some((s) => Boolean(perms[s]?.[action]));
  perms.invoices = {
    view: any(INVOICE_STATUS_SLUGS, 'view'),
    create: Boolean(perms.invoices?.create),
    edit: any(INVOICE_STATUS_SLUGS, 'edit'),
    delete: any(INVOICE_STATUS_SLUGS, 'delete'),
  };
  const reportSlugs = Object.values(REPORT_SLUGS);
  perms.reports = { view: any(reportSlugs, 'view'), create: any(reportSlugs, 'create'), edit: false, delete: false };
  return perms;
}

export async function requireAuth(req, res, next) {
  const token = req.cookies?.[COOKIE];
  if (!token) return res.status(401).json({ success: false, message: 'Not authenticated' });
  let payload;
  try {
    payload = jwt.verify(token, config.jwtSecret, { algorithms: ['HS256'] });
  } catch {
    clearSession(res);
    return res.status(401).json({ success: false, message: 'Session expired' });
  }
  try {
    const { rows } = await query(
      `SELECT u.*, r.role_name, l.name AS location_name,
              coalesce(u.role_id::text = (SELECT value #>> '{}' FROM settings WHERE key = 'location_manager_role'), false) AS is_location_manager
         FROM users u LEFT JOIN roles r ON r.id = u.role_id LEFT JOIN locations l ON l.id = u.location_id WHERE u.id = $1`,
      [payload.sub],
    );
    const user = rows[0];
    // Disabled users and sessions from before a password change are rejected.
    if (!user || !user.status || user.token_version !== payload.v) {
      clearSession(res);
      return res.status(401).json({ success: false, message: 'Session expired' });
    }
    req.user = user;
    req.permissions = await loadPermissions(user);
  } catch (e) {
    // The session could not be checked (the database is restarting): an error to try again after, not a sign-out.
    return next(e);
  }
  next();
}

export function can(req, slug, action) {
  return req.user?.user_type === 1 || Boolean(req.permissions?.[slug]?.[action]);
}

// Making or editing a quotation (Module 6): the quotation screen's product / customer pickers are open to it.
export const writesQuotes = (req) => can(req, 'quotations', 'create') || can(req, 'quotations', 'edit');

export const requirePerm = (slug, action) => (req, res, next) =>
  can(req, slug, action)
    ? next()
    : res.status(403).json({ success: false, message: isManager(req) && MONEY.has(slug) ? NO_MONEY : 'You do not have permission to do this' });

const isManager = (req) => req.user?.user_type !== 1 && req.user?.is_location_manager === true;
// Whole routers that are billing or money (index.js): refused to a Location Manager before any route.
export const noMoney = (req, res, next) => (isManager(req) ? res.status(403).json({ success: false, message: NO_MONEY }) : next());

export const requireSuperAdmin = (req, res, next) =>
  req.user?.user_type === 1 ? next() : res.status(403).json({ success: false, message: 'Admin only' });

// CSRF defence in depth on top of SameSite=Strict: state-changing requests must
// carry a custom header (which cross-site forms cannot set) and a same-site Origin.
export function csrfGuard(req, res, next) {
  if (['GET', 'HEAD', 'OPTIONS'].includes(req.method)) return next();
  if (req.get('X-Requested-With') !== 'XMLHttpRequest') {
    return res.status(403).json({ success: false, message: 'Bad request origin' });
  }
  const origin = req.get('Origin');
  if (origin && !config.allowedOrigins.includes(origin) && config.env === 'production') {
    return res.status(403).json({ success: false, message: 'Bad request origin' });
  }
  next();
}
