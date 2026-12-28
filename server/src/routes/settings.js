import { Router } from 'express';
import { z } from 'zod';
import { requirePerm, requireSuperAdmin } from '../auth.js';
import { query } from '../db.js';
import { h, ok, fail, validate, paging, pagination } from '../http.js';
import express from 'express';
import { getSetting, setSetting, getSmtp } from '../settings.js';
import { untiedOnly, seesCost } from '../locationScope.js';
import {
  LOGO_KINDS, LOGO_MAX_BYTES, LOGO_TYPES, PDF_LOGO_KINDS, PDF_IMAGE_MAX_SIDE, sniffImage, saveLogo, deleteLogo, getLogo, pdfImageProblem,
} from '../logos.js';
import { watermarkSettings, watermarkSchema, WATERMARK_DOCS, mixedDirections } from '../watermark.js';
import { missingGlyphs } from '../pdf.js';
import { salesRules, RULE_MODES } from '../rules.js';
import { forecastSettings } from '../forecast.js';
import { shopMinProfit, PROFIT_KINDS } from '../minPrice.js';
import { moneyAmount } from '../minProfitField.js';
import { getLookupSettings, saveLookupSettings, testLookupSource } from '../barcodeLookup.js';
import { SOURCES } from '../barcodeProviders.js';
import { paymentSettings, CUSTOMER_METHODS } from '../balance.js';
import { printSettings, rawPrintSettings, rawParts, PRINT_LAYOUTS, RAW_PARTS, SHOW_UNDER_NAME, TERMS_MAX } from '../printSettings.js';
import { quotationSettings } from '../quotes.js';
import { expenseSettings } from '../expenses.js';
import { staffPaySettings, ROUND_TO } from '../staffPay.js';
import { balanceEmailSettings, DELAY_CHOICES, EMAIL_CONTENT, emailLog } from '../balanceEmail.js';
import { sendMail, checkSmtpLogin, escapeHtml } from '../mailer.js';
import { encrypt } from '../secrets.js';
import { config } from '../config.js';
import { adjustReasons } from '../stock.js';

const r = Router();
// Settings decide what everyone may see or do (the see-every-location switch among them): staff tied to a
// location read them but never change them (locationScope.js untiedOnly).
const tiedNo = untiedOnly('Only an admin or office staff can change settings');
r.use((req, res, next) => (req.method === 'GET' || req.method === 'HEAD' ? next() : tiedNo(req, res, next)));

r.get('/company', requirePerm('settings', 'view'), h(async (req, res) => {
  ok(res, { ...(await getSetting('company')), invoicePrefix: (await getSetting('invoice')).prefix || 'INV_' });
}));

const companySchema = z.object({
  companyName: z.string().trim().min(1, 'Company name is required').max(200),
  email: z.string().trim().max(200).email('Enter a valid email').or(z.literal('')),
  phone: z.string().trim().max(30).default(''),
  address: z.string().trim().max(1000).default(''),
  taxNumber: z.string().trim().max(50).default(''), // printed in the invoice header when set
  currencySymbol: z.string().trim().min(1).max(5).default('$'),
  invoicePrefix: z.string().trim().min(1).max(10).regex(/^[A-Za-z0-9_\-/]+$/, 'Letters, numbers, _ - / only'),
});

r.put('/company', requirePerm('settings', 'edit'), h(async (req, res) => {
  const b = validate(companySchema, req.body, res);
  if (!b) return;
  const { invoicePrefix, ...company } = b;
  await setSetting('company', company);
  await setSetting('invoice', { prefix: invoicePrefix });
  ok(res, null, 'Company settings saved');
}));

// Inventory rules. Anyone signed in may read them (the invoice screen needs them); only settings editors change them.
const inventoryOut = (s) => ({
  allowOutOfStockSales: s.allowOutOfStockSales === true,
  // empty = the default location (stock.js saleLocation / receiveLocation)
  defaultSaleLocation: s.defaultSaleLocation || null,
  defaultReceiveLocation: s.defaultReceiveLocation || null,
  // off (the default): billing staff tied to a location see stock only there (locationScope.js)
  staffSeeAllLocations: s.staffSeeAllLocations === true,
  // off: one price per product everywhere; on: a selling location may have its own (locationPrices.js)
  pricesPerLocation: s.pricesPerLocation === true,
  // off: a transfer moves stock at once; on: Dispatched, then Received (routes/transferSteps.js)
  twoStepTransfers: s.twoStepTransfers === true,
});
const locationField = z.string().uuid('Choose a location').or(z.literal('')).or(z.null()).transform((v) => v || null).optional();

r.get('/inventory', h(async (req, res) => {
  ok(res, inventoryOut(await getSetting('inventory')));
}));

// Only the fields sent change; the rest stay as they are.
r.put('/inventory', requirePerm('settings', 'edit'), h(async (req, res) => {
  const b = validate(z.object({
    allowOutOfStockSales: z.boolean().optional(),
    defaultSaleLocation: locationField,
    defaultReceiveLocation: locationField,
    staffSeeAllLocations: z.boolean().optional(),
    pricesPerLocation: z.boolean().optional(),
    twoStepTransfers: z.boolean().optional(),
  }), req.body, res);
  if (!b) return;
  if (Object.values(b).every((v) => v === undefined)) return fail(res, 422, 'Nothing to save');
  const errors = {};
  for (const key of ['defaultSaleLocation', 'defaultReceiveLocation']) {
    if (!b[key]) continue;
    const loc = (await query(`SELECT name, status, can_sell FROM locations WHERE id = $1`, [b[key]])).rows[0];
    if (!loc || !loc.status) errors[key] = 'Choose a location that is turned on';
    else if (key === 'defaultSaleLocation' && !loc.can_sell) errors[key] = `${loc.name} does not sell`;
  }
  if (Object.keys(errors).length) return fail(res, 422, 'Please fix the highlighted items', errors);
  const next = { ...(await getSetting('inventory')) };
  for (const [k, v] of Object.entries(b)) if (v !== undefined) next[k] = v;
  await setSetting('inventory', next);
  const onlyOversell = Object.keys(b).every((k) => k === 'allowOutOfStockSales' || b[k] === undefined) && b.allowOutOfStockSales !== undefined;
  const msg = onlyOversell ? (b.allowOutOfStockSales ? 'Out-of-stock selling turned ON' : 'Out-of-stock selling turned OFF') : 'Inventory settings saved';
  ok(res, inventoryOut(next), msg);
}));

// The reasons a stock count picks from (REQ-15.02, stock.js adjustReasons). Anyone signed in may read them
// (the count box lists them); settings editors change the list. A reason sent with its key keeps it, so a
// renamed reason is still the same one; a new reason gets a key made from its name.
r.get('/adjust-reasons', h(async (req, res) => {
  ok(res, { reasons: await adjustReasons() });
}));

const reasonKey = (name) => name.toLowerCase().replace(/[^a-z0-9]+/g, '_').replace(/^_+|_+$/g, '') || 'reason';

r.put('/adjust-reasons', requirePerm('settings', 'edit'), h(async (req, res) => {
  const b = validate(z.object({
    reasons: z.array(z.object({
      key: z.string().trim().max(80).optional().default(''),
      name: z.string({ message: 'Type the reason' }).trim().min(1, 'Type the reason').max(60, 'At most 60 characters'),
    }), { message: 'Keep at least one reason' }).min(1, 'Keep at least one reason').max(30, 'At most 30 reasons'),
  }), req.body, res);
  if (!b) return;
  const errors = {};
  const names = new Set();
  b.reasons.forEach((x, i) => {
    if (names.has(x.name.toLowerCase())) errors[`reasons.${i}.name`] = 'This reason is on the list twice';
    names.add(x.name.toLowerCase());
  });
  if (Object.keys(errors).length) return fail(res, 422, 'Please fix the highlighted fields', errors);
  const stored = new Set((await adjustReasons()).map((x) => x.key));
  const keys = new Set();
  const kept = b.reasons.map((x) => {
    const keep = stored.has(x.key) && !keys.has(x.key);
    if (keep) keys.add(x.key);
    return keep;
  });
  const reasons = b.reasons.map((x, i) => {
    if (kept[i]) return { key: x.key, name: x.name };
    let key = reasonKey(x.name);
    for (let n = 2; keys.has(key); n++) key = `${reasonKey(x.name)}_${n}`;
    keys.add(key);
    return { key, name: x.name };
  });
  await setSetting('adjust_reasons', { reasons });
  ok(res, { reasons }, 'Stock count reasons saved');
}));

// Payment clearance: which methods wait as "pending" until someone marks them cleared (balance.js).
// Anyone signed in may read it (payment screens say "pending until cleared"); settings editors change it.
r.get('/payments', h(async (req, res) => {
  ok(res, await paymentSettings());
}));

r.put('/payments', requirePerm('settings', 'edit'), h(async (req, res) => {
  const b = validate(z.object({ clearanceMethods: z.array(z.enum(CUSTOMER_METHODS)).max(CUSTOMER_METHODS.length) }), req.body, res);
  if (!b) return;
  const clearanceMethods = [...new Set(b.clearanceMethods)];
  await setSetting('payments', { clearanceMethods });
  ok(res, { clearanceMethods }, 'Payment settings saved');
}));

// Invoice print (Module 7): layout, long names, category / brand next to the name, terms. Anyone signed in
// may read it (the invoice screen prints with it); settings editors change it.
r.get('/print', h(async (req, res) => {
  ok(res, await printSettings());
}));

r.put('/print', requirePerm('settings', 'edit'), h(async (req, res) => {
  const b = validate(z.object({
    layout: z.enum(PRINT_LAYOUTS),
    wrapNames: z.boolean().default(false),
    showUnderName: z.enum(SHOW_UNDER_NAME).default('none'),
    terms: z.string().trim().max(TERMS_MAX, `Terms can be at most ${TERMS_MAX} characters`).default(''),
  }), req.body, res);
  if (!b) return;
  await setSetting('print', b);
  ok(res, b, 'Print settings saved');
}));

// Raw print (printSettings.js RAW_PARTS): what "Raw print" on a quotation or invoice shows. Anyone signed in may
// read it (those screens print with it); settings editors change it. Parts left out keep their value.
r.get('/raw-print', h(async (req, res) => {
  ok(res, await rawPrintSettings());
}));

r.put('/raw-print', requirePerm('settings', 'edit'), h(async (req, res) => {
  const b = validate(z.object(Object.fromEntries(Object.keys(RAW_PARTS).map((k) => [k, z.boolean().optional()]))).strict(), req.body, res);
  if (!b) return;
  const value = rawParts({ ...(await rawPrintSettings()), ...b });
  await setSetting('rawPrint', value);
  ok(res, value, 'Raw print settings saved');
}));

// Sales rules (rules.js): what happens when an invoice crosses a customer's credit limit, and how long
// an admin's approval stays usable. Anyone signed in may read it (the invoice screen explains the
// popup with it); settings editors change it.
r.get('/sales-rules', h(async (req, res) => {
  ok(res, await salesRules());
}));

// A whole number from a field; an emptied field is refused (it is not read as 0).
const wholeNumber = (message) => z.preprocess(
  (v) => (v === null || (typeof v === 'string' && v.trim() === '') ? Number.NaN : v),
  z.coerce.number({ message }).int(message),
);
// Fields left out keep their saved value.
r.put('/sales-rules', requirePerm('settings', 'edit'), h(async (req, res) => {
  const mode = z.enum(RULE_MODES, { message: 'Choose Block, Warning only or Admin approval' });
  const b = validate(z.object({
    creditLimitMode: mode.optional(),
    licenceMode: mode.optional(),
    expiryWarningDays: wholeNumber('Enter the number of days (0 to 365)').pipe(z.number().min(0, 'At least 0 days').max(365, 'At most 365 days')).optional(),
    approvalMinutes: wholeNumber('Enter the minutes (5 to 1440)')
      .pipe(z.number().min(5, 'At least 5 minutes').max(1440, 'At most 24 hours (1440 minutes)')).optional(),
  }), req.body, res);
  if (!b) return;
  const given = Object.fromEntries(Object.entries(b).filter(([, v]) => v !== undefined));
  await setSetting('sales_rules', { ...(await salesRules()), ...given });
  ok(res, await salesRules(), 'Sales rules saved');
}));

// The whole shop's minimum profit (minPrice.js): in $ on each unit or in % of the cost, for every category
// that has none of its own. It decides what staff may sell at, so only the admin changes it, and with a cost
// it gives the minimum away, so it is read with "See cost prices".
r.get('/min-profit', requirePerm('settings', 'view'), h(async (req, res) => {
  if (!seesCost(req)) return fail(res, 403, 'You do not have permission to do this');
  ok(res, await shopMinProfit());
}));
r.put('/min-profit', requireSuperAdmin, h(async (req, res) => {
  const b = validate(z.object({ kind: z.enum(PROFIT_KINDS, { message: 'Choose $ or %' }), value: moneyAmount })
    .refine((x) => x.kind !== 'percent' || (x.value ?? 0) <= 1000, { message: "Margin can't be over 1000%", path: ['value'] }), req.body, res);
  if (!b) return;
  await setSetting('min_profit', b);
  ok(res, await shopMinProfit(), 'Minimum profit saved');
}));

// The days the Forecast page counts with (forecast.js).
r.get('/forecast', h(async (req, res) => {
  ok(res, await forecastSettings());
}));
const wholeDays = (min, max) => z.coerce.number({ message: 'Type a number of days' }).int('Whole days only').min(min, `At least ${min}`).max(max, `At most ${max}`);
r.put('/forecast', requirePerm('settings', 'edit'), h(async (req, res) => {
  const b = validate(z.object({
    leadDays: z.preprocess((v) => (v === '' ? undefined : v), wholeDays(0, 365)),
    safetyDays: z.preprocess((v) => (v === '' ? undefined : v), wholeDays(0, 180)),
    coverDays: z.preprocess((v) => (v === '' ? undefined : v), wholeDays(1, 365)),
  }), req.body, res);
  if (!b) return;
  await setSetting('forecast', b);
  ok(res, await forecastSettings(), 'Forecast settings saved');
}));

// Quotations (Module 6): number prefix, how long a quotation stays valid (or never expires), the terms a new
// one starts with, and whether a sent (not yet approved) one may already become an invoice. Anyone signed
// in may read it (the quotation screen uses it); settings editors change it. Fields left out keep their value.
r.get('/quotation', h(async (req, res) => {
  ok(res, await quotationSettings());
}));

r.put('/quotation', requirePerm('settings', 'edit'), h(async (req, res) => {
  const days = z.preprocess(
    (v) => (v === null || (typeof v === 'string' && v.trim() === '') ? Number.NaN : v),
    z.coerce.number({ message: 'Enter the number of days (1 to 365)' }).int('Whole days only').min(1, 'At least 1 day').max(365, 'At most 365 days'),
  );
  const b = validate(z.object({
    prefix: z.string().trim().min(1, 'Enter a prefix').max(10, 'At most 10 characters').regex(/^[A-Za-z0-9_-]+$/, 'Letters, numbers, _ and - only').optional(),
    validityEnabled: z.boolean().optional(),
    validityDays: days.optional(),
    defaultTerms: z.string().max(5000, 'At most 5000 characters').optional(),
    allowConvertWhenSent: z.boolean().optional(),
  }), req.body, res);
  if (!b) return;
  const given = Object.fromEntries(Object.entries(b).filter(([, v]) => v !== undefined));
  await setSetting('quotation', { ...(await quotationSettings()), ...given });
  ok(res, await quotationSettings(), 'Quotation settings saved');
}));

// Expenses (Module 2): the day a salary week starts and the day salaries are paid (1 = Monday … 7 =
// Sunday). Anyone signed in may read it; settings editors change it. Fields left out keep their value.
r.get('/expenses', h(async (req, res) => {
  ok(res, await expenseSettings());
}));

r.put('/expenses', requirePerm('settings', 'edit'), h(async (req, res) => {
  const weekday = z.coerce.number({ message: 'Pick a day of the week' }).int('Pick a day of the week').min(1, 'Pick a day of the week').max(7, 'Pick a day of the week');
  const b = validate(z.object({ salaryWeekStart: weekday.optional(), salaryPayDay: weekday.optional() }), req.body, res);
  if (!b) return;
  const given = Object.fromEntries(Object.entries(b).filter(([, v]) => v !== undefined));
  await setSetting('expenses', { ...(await expenseSettings()), ...given });
  ok(res, await expenseSettings(), 'Expense settings saved');
}));

// Staff pay (REQ-12.04, 12.09 to 12.11): daily marking of hourly staff on or off, the weekly hours before
// overtime and its multiplier (1 pays overtime at the normal rate), the break taken off a long shift, and
// rounding of each shift. Anyone signed in may read it; settings editors change it. Fields left out keep
// their value.
r.get('/staff-pay', h(async (req, res) => {
  ok(res, await staffPaySettings());
}));

r.put('/staff-pay', requirePerm('settings', 'edit'), h(async (req, res) => {
  // an emptied box is refused, not read as 0
  const number = (message) => z.preprocess((v) => (v === null || (typeof v === 'string' && v.trim() === '') ? Number.NaN : v), z.coerce.number({ message }));
  const b = validate(z.object({
    dailyMarking: z.boolean().optional(),
    overtimeAfterHours: number('Enter the weekly hours (1 to 168)').pipe(z.number().min(1, 'At least 1 hour').max(168, 'A week has 168 hours')).optional(),
    overtimeMultiplier: number('Enter the multiplier (1 to 5)').transform((n) => Math.round(n * 100) / 100)
      .pipe(z.number().min(1, 'At least 1 (the normal rate)').max(5, 'At most 5')).optional(),
    breakDeduction: z.boolean().optional(),
    breakAfterHours: number('Enter the hours (0 to 24)').pipe(z.number().min(0, 'At least 0').max(24, 'At most 24')).optional(),
    breakMinutes: number('Enter the minutes (0 to 240)').pipe(z.number().int('Whole minutes only').min(0, 'At least 0').max(240, 'At most 240')).optional(),
    roundTo: z.coerce.number().refine((n) => ROUND_TO.includes(n), 'Choose Off, 15 or 30 minutes').optional(),
  }), req.body, res);
  if (!b) return;
  const given = Object.fromEntries(Object.entries(b).filter(([, v]) => v !== undefined));
  await setSetting('staff_pay', { ...(await staffPaySettings()), ...given });
  ok(res, await staffPaySettings(), 'Staff pay settings saved');
}));

// Email (REQ-19): whether customers are sent an email when what they owe changes (balanceEmail.js), and
// what it sends: amounts only, or the invoice / quotation itself. Off until turned on. testAddress: where
// every customer email goes instead on this server (CUSTOMER_EMAIL_TO), if set.
// The sender: a Gmail account and its app password saved here (encrypted, never sent back), else the
// server's own SMTP_* in server/.env.
async function emailOut() {
  const e = await getSetting('email');
  const s = await balanceEmailSettings();
  return {
    ...s,
    defaultDelaySeconds: config.balanceEmailDelaySeconds,
    testAddress: config.customerEmailTo || null,
    sender: {
      gmail: e.senderGmail || '',
      passwordSaved: Boolean(e.senderPasswordEnc),
      serverAddress: config.smtpDefaults.host && config.smtpDefaults.user ? config.smtpDefaults.from : '',
    },
  };
}

r.get('/email', requirePerm('settings', 'view'), h(async (req, res) => {
  ok(res, await emailOut());
}));

// Any of the three; the others keep what they were.
r.put('/email', requirePerm('settings', 'edit'), h(async (req, res) => {
  const b = validate(z.object({
    customerBalanceEmails: z.boolean({ message: 'Choose on or off' }).optional(),
    emailContent: z.enum(EMAIL_CONTENT, { message: 'Choose what the email sends' }).optional(),
    delaySeconds: z.coerce.number({ message: 'Choose how long to wait' })
      .pipe(z.number().refine((n) => DELAY_CHOICES.includes(n), 'Choose how long to wait')).optional(),
  }), req.body, res);
  if (!b) return;
  const given = Object.fromEntries(Object.entries(b).filter(([, v]) => v !== undefined));
  if ('delaySeconds' in given) given.delayMinutes = undefined;
  if (!Object.keys(given).length) return fail(res, 422, 'Nothing to save');
  await setSetting('email', { ...(await getSetting('email')), ...given });
  const message = Object.keys(given).length === 1 && 'customerBalanceEmails' in given
    ? (given.customerBalanceEmails ? 'Customer balance emails turned ON' : 'Customer balance emails turned OFF')
    : 'Email settings saved';
  ok(res, await emailOut(), message);
}));

// "Send emails from": a Gmail address and an app password (Google Account → Security → App passwords).
// The login is checked with Gmail before it is saved. A blank password keeps the saved one for the same
// address.
const GMAIL = /^[a-z0-9._%+-]+@(gmail|googlemail)\.com$/;
r.put('/email/sender', requirePerm('settings', 'edit'), h(async (req, res) => {
  const b = validate(z.object({
    gmail: z.string({ message: 'Enter the Gmail address' }).trim().toLowerCase().regex(GMAIL, 'Enter a Gmail address (…@gmail.com)'),
    appPassword: z.string().max(100).default('').transform((v) => v.replace(/\s+/g, '')),
  }), req.body, res);
  if (!b) return;
  const saved = await getSetting('email');
  const keep = !b.appPassword && saved.senderPasswordEnc && saved.senderGmail === b.gmail;
  if (!keep && !/^[a-z]{16}$/i.test(b.appPassword)) {
    const msg = 'Enter the 16-letter app password Google gave you (not your Gmail password)';
    return fail(res, 422, msg, { appPassword: msg });
  }
  if (!keep) {
    try {
      await checkSmtpLogin({ ...config.gmailSmtp, user: b.gmail, pass: b.appPassword });
    } catch (e) {
      const msg = `Gmail did not accept this address and app password: ${e.response || e.message}`;
      return fail(res, 422, msg, { appPassword: 'Gmail did not accept it' });
    }
  }
  await setSetting('email', {
    ...saved,
    senderGmail: b.gmail,
    senderPasswordEnc: keep ? saved.senderPasswordEnc : encrypt(b.appPassword),
  });
  ok(res, await emailOut(), `Emails now go from ${b.gmail}`);
}));

r.delete('/email/sender', requirePerm('settings', 'edit'), h(async (req, res) => {
  const { senderGmail, senderPasswordEnc, ...rest } = await getSetting('email');
  await setSetting('email', rest);
  const out = await emailOut();
  ok(res, out, out.sender.serverAddress ? `Gmail removed: emails go from ${out.sender.serverAddress} again` : 'Gmail removed: no email account is set up now');
}));

// One short email from the account emails go from now, to see it arrive (and not in Spam).
r.post('/email/test', requirePerm('settings', 'edit'), h(async (req, res) => {
  const to = z.string().trim().email().max(200).safeParse(req.body?.to);
  if (!to.success) return fail(res, 422, 'Enter a valid email address', { to: 'Enter a valid email address' });
  const smtp = await getSmtp();
  const company = await getSetting('company');
  const name = company.companyName || 'the billing app';
  try {
    await sendMail({
      to: to.data,
      subject: `Test email from ${name}`,
      text: `This is a test email from ${name}. Emails to your customers will come from this address.`,
      html: `<p>This is a test email from ${escapeHtml(name)}. Emails to your customers will come from this address.</p>`,
    });
  } catch (e) {
    return fail(res, 502, `Could not send the test email: ${e.message}`);
  }
  ok(res, null, `Test email sent to ${to.data} from ${smtp.from}. If it isn't in the inbox in a minute, look in Spam.`);
}));

// The automatic customer emails, newest first: waiting, sent, skipped (and why) or failed (and why).
// `search`: a customer, an address or a subject.
r.get('/email/log', requirePerm('settings', 'view'), h(async (req, res) => {
  const { limit, page, offset, search } = paging(req);
  const { emails, total } = await emailLog({ limit, offset, search });
  ok(res, { emails, pagination: pagination(total, page, limit) });
}));

// Watermark (Module 5): text or image, opacity, size, angle, colour, which documents. Anyone signed in may
// read it (the invoice screen prints with it); settings editors change it.
r.get('/watermark', h(async (req, res) => {
  ok(res, await watermarkSettings());
}));

r.put('/watermark', requirePerm('settings', 'edit'), h(async (req, res) => {
  const b = validate(watermarkSchema, req.body, res);
  if (!b) return;
  b.color = b.color.toLowerCase();
  b.opacity = Math.round(b.opacity * 100) / 100;
  b.applyTo = WATERMARK_DOCS.filter((d) => b.applyTo.includes(d)); // no repeats, fixed order
  if (b.enabled && b.type === 'text' && !b.text) return fail(res, 422, 'Type the watermark text', { text: 'Type the watermark text' });
  if (mixedDirections(b.text)) {
    const msg = 'Use Hebrew or Arabic letters on their own: without Latin letters or digits in the same watermark.';
    return fail(res, 422, msg, { text: msg });
  }
  const missing = missingGlyphs(b.text);
  if (missing.length) {
    const msg = `The PDF can't print ${missing.join(' ')} (no such letter in its font). Use other characters.`;
    return fail(res, 422, msg, { text: msg });
  }
  if (b.enabled && b.type === 'image' && !(await getLogo('watermark'))) {
    return fail(res, 422, 'Upload a watermark image first', { image: 'Upload a watermark image first' });
  }
  await setSetting('watermark', b);
  ok(res, b, 'Watermark settings saved');
}));

const rawImage = express.raw({ type: () => true, limit: LOGO_MAX_BYTES });

r.put('/logo/:kind', requirePerm('settings', 'edit'), rawImage, h(async (req, res) => {
  const { kind } = req.params;
  if (!LOGO_KINDS.includes(kind)) return fail(res, 404, 'Not found');
  const buf = Buffer.isBuffer(req.body) ? req.body : Buffer.alloc(0);
  if (!buf.length) return fail(res, 422, 'Choose an image file');
  const mime = sniffImage(buf);
  if (!mime || !LOGO_TYPES[kind].includes(mime)) {
    const what = { invoice: 'Invoice logo', watermark: 'Watermark image' }[kind];
    return fail(res, 422, what ? `${what} must be a PNG or JPG image` : 'Logo must be a PNG, JPG or WebP image');
  }
  if (PDF_LOGO_KINDS.includes(kind)) {
    // The whole picture is checked: a damaged one would otherwise stop the server when a PDF is made.
    const problem = pdfImageProblem(buf, { maxSide: PDF_IMAGE_MAX_SIDE });
    if (problem) return fail(res, 422, problem);
  }
  const v = await saveLogo(kind, mime, buf);
  ok(res, { v }, 'Logo updated');
}));

r.delete('/logo/:kind', requirePerm('settings', 'edit'), h(async (req, res) => {
  if (!LOGO_KINDS.includes(req.params.kind)) return fail(res, 404, 'Not found');
  await deleteLogo(req.params.kind);
  ok(res, null, 'Logo reset to default');
}));

// Barcode lookup sources (free first, paid only when the free ones miss). Keys are returned masked.
r.get('/barcode-lookup', requirePerm('settings', 'view'), h(async (req, res) => {
  ok(res, await getLookupSettings());
}));

const sourceIds = SOURCES.map((s) => s.id);
const sourceSchema = z.object({ enabled: z.boolean().optional(), apiKey: z.string().max(200).optional() });
const lookupSettingsSchema = z.object({
  sources: z.object(Object.fromEntries(sourceIds.map((id) => [id, sourceSchema.optional()]))),
});

r.put('/barcode-lookup', requirePerm('settings', 'edit'), h(async (req, res) => {
  const b = validate(lookupSettingsSchema, req.body, res);
  if (!b) return;
  await saveLookupSettings(b.sources);
  ok(res, await getLookupSettings(), 'Barcode lookup settings saved');
}));

r.post('/barcode-lookup/test', requirePerm('settings', 'view'), h(async (req, res) => {
  const source = String(req.body?.source || '');
  if (!sourceIds.includes(source)) return fail(res, 422, 'Unknown lookup source');
  const apiKey = req.body?.apiKey ? String(req.body.apiKey).slice(0, 200) : null;
  const result = await testLookupSource(source, apiKey);
  if (!result.ok) return fail(res, 400, result.error || 'Lookup source test failed');
  ok(res, result, result.message);
}));

export default r;
