// Independent QA: Module 5, invoice watermark (settings API, image upload, PDF on every page, email and
// archive PDFs, report PDFs untouched). Own server with a fake SMTP server and an archive address:
// database billing_autotest_qa_wm, port 3781.
import { test, before, after, describe } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import zlib from 'node:zlib';
import { spawn, execFileSync } from 'node:child_process';
import { createRequire } from 'node:module';
import { getDocument, VerbosityLevel, OPS } from 'pdfjs-dist/legacy/build/pdf.mjs';
import { ROOT, Api, ADMIN, ADMIN_URL, expectStatus, today, daysAgo, slotted } from '../lib/harness.js';
import * as fx from '../lib/fixtures.js';
import { pdfPages } from '../lib/pdf.js';
import { solidPng } from '../lib/png.js';
import { launch } from '../lib/browser.js';

const pg = createRequire(path.join(ROOT, 'server', 'package.json'))('pg');
const { name: DB, port: PORT } = slotted('billing_autotest_qa_wm', 3781);
const BASE = `http://127.0.0.1:${PORT}`;
const ARCHIVE = 'qa-wm-archive@test.local';
const dbUrl = ADMIN_URL.replace(/\/[^/]*$/, `/${DB}`);
const OUT = process.env.QA_PDF_DIR || path.join(os.tmpdir(), 'billing-qa-wm');
fs.mkdirSync(OUT, { recursive: true });
const keep = (name, buf) => fs.writeFileSync(path.join(OUT, `${name}.pdf`), buf);

// ---- fake SMTP (accepts everything, keeps each raw message)
function fakeSmtp() {
  const mails = [];
  const server = net.createServer((sock) => {
    sock.setEncoding('utf8');
    let buf = '';
    let inData = false;
    let msg = '';
    sock.write('220 qa ESMTP\r\n');
    sock.on('data', (chunk) => {
      buf += chunk;
      let i;
      while ((i = buf.indexOf('\r\n')) >= 0) {
        const line = buf.slice(0, i);
        buf = buf.slice(i + 2);
        if (inData) {
          if (line === '.') {
            inData = false;
            mails.push(msg);
            msg = '';
            sock.write('250 OK queued\r\n');
          } else msg += `${line.startsWith('..') ? line.slice(1) : line}\n`;
          continue;
        }
        const cmd = line.slice(0, 4).toUpperCase();
        if (cmd === 'EHLO') sock.write('250-qa\r\n250-AUTH PLAIN\r\n250 8BITMIME\r\n');
        else if (cmd === 'HELO') sock.write('250 qa\r\n');
        else if (cmd === 'AUTH') sock.write('235 2.7.0 OK\r\n');
        else if (cmd === 'DATA') { inData = true; sock.write('354 go\r\n'); }
        else if (cmd === 'QUIT') { sock.write('221 bye\r\n'); sock.end(); }
        else sock.write('250 OK\r\n');
      }
    });
    sock.on('error', () => {});
  });
  return new Promise((resolve) => server.listen(0, '127.0.0.1', () => resolve({ server, mails, port: server.address().port })));
}

function attachmentBuf(raw, nameRe) {
  const lines = raw.split('\n');
  const at = lines.findIndex((l) => nameRe.test(l));
  if (at < 0) return null;
  let start = at;
  while (start < lines.length && lines[start].trim() !== '') start++;
  const body = [];
  for (let k = start + 1; k < lines.length && !lines[k].startsWith('--'); k++) body.push(lines[k].trim());
  return Buffer.from(body.join(''), 'base64');
}

let proc;
let smtp;
let db;
let admin;
let log = '';
let prod;

async function adminSql(sql) {
  const c = new pg.Client({ connectionString: ADMIN_URL });
  await c.connect();
  try { return await c.query(sql); } finally { await c.end(); }
}
const ENV = () => ({
  PATH: process.env.PATH, SystemRoot: process.env.SystemRoot, NODE_ENV: 'test', PORT: String(PORT), DATABASE_URL: dbUrl,
  JWT_SECRET: 'test-secret-test-secret-test-secret-0123456789', SETTINGS_ENC_KEY: '0'.repeat(64),
  PUBLIC_ORIGIN: BASE, ALLOWED_ORIGINS: `${BASE},http://localhost:${PORT}`,
  ADMIN_EMAIL: ADMIN.email, ADMIN_PASSWORD: ADMIN.password, ADMIN_FIRST_NAME: 'Test', ADMIN_LAST_NAME: 'Admin',
  INVOICE_RETENTION_HOURS: '48', ARCHIVE_EMAIL: ARCHIVE,
  SMTP_HOST: '127.0.0.1', SMTP_PORT: String(smtp.port), SMTP_SECURE: 'false', SMTP_USER: 'qa', SMTP_PASSWORD: 'qa', EMAIL_FROM: 'qa@test.local',
});
async function startProc() {
  log = '';
  proc = spawn(process.execPath, [path.join(ROOT, 'server', 'src', 'index.js')], { cwd: path.join(ROOT, 'tests'), env: ENV(), stdio: ['ignore', 'pipe', 'pipe'] });
  proc.stdout.on('data', (d) => { log += d; });
  proc.stderr.on('data', (d) => { log += d; });
  for (let i = 0; ; i++) {
    try {
      await fetch(`${BASE}/api/auth/me`);
      break;
    } catch {
      if (i > 100 || proc.exitCode != null) throw new Error(`Server did not start:\n${log}`);
      await new Promise((r) => setTimeout(r, 100));
    }
  }
}
async function stopProc() {
  if (!proc) return;
  if (proc.exitCode == null) {
    proc.kill();
    await new Promise((r) => (proc.exitCode != null ? r() : proc.once('exit', r)));
  }
  proc = null;
}
const alive = () => proc && proc.exitCode == null && proc.signalCode == null;

before(async () => {
  smtp = await fakeSmtp();
  await adminSql(`DROP DATABASE IF EXISTS ${DB} WITH (FORCE)`);
  await adminSql(`CREATE DATABASE ${DB}`);
  execFileSync(process.execPath, [path.join(ROOT, 'server', 'src', 'migrate.js')], { cwd: path.join(ROOT, 'tests'), env: ENV(), stdio: 'pipe' });
  await startProc();
  db = new pg.Pool({ connectionString: dbUrl, max: 3 });
  admin = await new Api(BASE).login(ADMIN.email, ADMIN.password);
  prod = await fx.product(admin, { name: 'QA Watermark Product', price: 5, quantity: 10000000 });
});

after(async () => {
  await db?.end();
  await stopProc();
  smtp?.server.close();
  await adminSql(`DROP DATABASE IF EXISTS ${DB} WITH (FORCE)`);
});

// ---- helpers
const WM = { enabled: true, type: 'text', text: 'QA MARK', opacity: 0.1, size: 60, angle: -35, color: '#000000', applyTo: ['invoice', 'quotation'] };
const OFF = { ...WM, enabled: false, text: '' };
const put = (body, api = admin) => api.put('/settings/watermark', body);
const save = async (body, what = 'save watermark') => expectStatus(await put(body), 200, what);
const getWm = async (api = admin) => expectStatus(await api.get('/settings/watermark'), 200, 'get watermark').data;

const upload = (buf, api = admin) => fetch(`${BASE}/api/settings/logo/watermark`, {
  method: 'PUT',
  headers: { 'X-Requested-With': 'XMLHttpRequest', 'Content-Type': 'application/octet-stream', ...(api?.cookie ? { Cookie: api.cookie } : {}) },
  body: buf,
});
async function withWm(body, fn) {
  await save(body);
  try { return await fn(); } finally { await save(OFF, 'reset watermark'); }
}
async function withPrint(body, fn) {
  expectStatus(await admin.put('/settings/print', body), 200, 'print settings');
  try { return await fn(); } finally { expectStatus(await admin.put('/settings/print', { layout: 'compact' }), 200, 'reset print'); }
}

const invoices = new Map();
async function invoice(n, extra = {}) {
  const items = Array.from({ length: n }, (_, i) => ({ productId: prod.id, quantity: 1 + (i % 5), rate: 5 }));
  return expectStatus(await admin.post('/invoices', {
    invoiceDate: today(), customerName: 'QA WM Walk-in', priceLevel: 'selling', items, payment: { isNotPaid: true }, ...extra,
  }), 201, 'invoice').data;
}
// one invoice per size, made once
async function inv(n) {
  if (!invoices.has(n)) invoices.set(n, await invoice(n));
  return invoices.get(n);
}
const pdfOf = async (id, who = admin) => {
  const r = await who.get(`/invoices/${id}/pdf`);
  assert.equal(r.status, 200, `pdf: ${r.status} ${r.message || ''}`);
  return Buffer.from(await r.res.arrayBuffer());
};

// Per page: { w, h, items: [{ s, x, y, angle, width, height }] } (PDF points, y up).
async function textItems(buf) {
  const doc = await getDocument({ data: new Uint8Array(buf), verbosity: VerbosityLevel.ERRORS, disableFontFace: true, useSystemFonts: false }).promise;
  const pages = [];
  for (let n = 1; n <= doc.numPages; n++) {
    const page = await doc.getPage(n);
    const [, , w, h] = page.view;
    const { items } = await page.getTextContent();
    pages.push({
      w, h,
      items: items.filter((it) => it.str).map((it) => {
        const [a, b, , , x, y] = it.transform;
        return { s: it.str, x, y, angle: (Math.atan2(b, a) * 180) / Math.PI, width: it.width, height: it.height, size: Math.hypot(a, b) };
      }),
    });
  }
  await doc.destroy();
  return pages;
}

const mul = (m, n) => [
  m[0] * n[0] + m[2] * n[1], m[1] * n[0] + m[3] * n[1],
  m[0] * n[2] + m[2] * n[3], m[1] * n[2] + m[3] * n[3],
  m[0] * n[4] + m[2] * n[5] + m[4], m[1] * n[4] + m[3] * n[5] + m[5],
];
const apply = (m, x, y) => [m[0] * x + m[2] * y + m[4], m[1] * x + m[3] * y + m[5]];
const hexOf = (args) => {
  if (typeof args === 'string') return args.toLowerCase();
  if (Array.isArray(args) && typeof args[0] === 'string') return args[0].toLowerCase();
  if (Array.isArray(args) && args.length >= 3) return `#${args.slice(0, 3).map((v) => Math.round(v <= 1 ? v * 255 : v).toString(16).padStart(2, '0')).join('')}`;
  return String(args);
};
// Per page: every image draw (its box in PDF points and the fill alpha at that moment) and every text
// show (the fill colour and alpha in force, and its characters).
async function paintOps(buf) {
  const doc = await getDocument({ data: new Uint8Array(buf), verbosity: VerbosityLevel.ERRORS }).promise;
  const out = [];
  for (let n = 1; n <= doc.numPages; n++) {
    const page = await doc.getPage(n);
    const [, , w, h] = page.view;
    const ops = await page.getOperatorList();
    let st = { ctm: [1, 0, 0, 1, 0, 0], alpha: 1, fill: '#000000', font: 0 };
    const stack = [];
    const imgs = [];
    const texts = [];
    for (let i = 0; i < ops.fnArray.length; i++) {
      const fn = ops.fnArray[i];
      const args = ops.argsArray[i];
      if (fn === OPS.save) stack.push({ ...st });
      else if (fn === OPS.restore) st = stack.pop() || st;
      else if (fn === OPS.transform) st.ctm = mul(st.ctm, args);
      else if (fn === OPS.setGState) {
        for (const [k, v] of args[0]) if (k === 'ca') st.alpha = v;
      } else if (fn === OPS.setFillRGBColor || fn === OPS.setFillGray) st.fill = hexOf(args);
      else if (fn === OPS.setFont) st.font = args[1];
      else if (fn === OPS.paintImageXObject || fn === OPS.paintInlineImageXObject) {
        const pts = [[0, 0], [1, 0], [0, 1], [1, 1]].map(([x, y]) => apply(st.ctm, x, y));
        const xs = pts.map((p) => p[0]);
        const ys = pts.map((p) => p[1]);
        imgs.push({ x0: Math.min(...xs), x1: Math.max(...xs), y0: Math.min(...ys), y1: Math.max(...ys), alpha: st.alpha });
      } else if (fn === OPS.showText) {
        const s = (args[0] || []).map((g) => (g && typeof g === 'object' ? g.unicode || '' : '')).join('');
        texts.push({ s, fill: st.fill, alpha: st.alpha, size: Math.abs(st.font) });
      }
    }
    out.push({ w, h, imgs, texts });
  }
  await doc.destroy();
  return out;
}

const marksOn = (pages, text) => pages.map((p) => p.items.filter((it) => it.s.includes(text)));
const allText = async (buf) => (await pdfPages(buf)).map((p) => p.text).join('\n');

// ------------------------------------------------------------------------------------------------
describe('settings API: validation edges', () => {
  test('opacity: 0.03 and 0.30 accepted; 0.031 rounds to 0.03; 0.299 to 0.3; out of range, null, strings rejected', async () => {
    assert.equal((await save({ ...WM, opacity: 0.03 })).data.opacity, 0.03);
    assert.equal((await save({ ...WM, opacity: 0.3 })).data.opacity, 0.3);
    assert.equal((await save({ ...WM, opacity: 0.031 })).data.opacity, 0.03);
    assert.equal((await getWm()).opacity, 0.03);
    assert.equal((await save({ ...WM, opacity: 0.299 })).data.opacity, 0.3);
    for (const bad of [0.0299, 0.3001, null, '0.1', 'NaN', true, [0.1], -0.1, 1]) {
      const r = await put({ ...WM, opacity: bad });
      assert.equal(r.status, 422, `opacity ${JSON.stringify(bad)}: ${r.status}`);
      assert.ok(r.body?.errors?.opacity, `error on the opacity field for ${JSON.stringify(bad)}`);
    }
    await save(OFF);
  });

  test('size: 10 and 100 accepted; 55.5, strings, 9, 101 rejected', async () => {
    assert.equal((await save({ ...WM, size: 10 })).data.size, 10);
    assert.equal((await save({ ...WM, size: 100 })).data.size, 100);
    for (const bad of [55.5, '60', 9, 101, null]) {
      const r = await put({ ...WM, size: bad });
      assert.equal(r.status, 422, `size ${JSON.stringify(bad)}`);
    }
    await save(OFF);
  });

  test('angle: 0 / -35 / -45 only, as numbers', async () => {
    for (const a of [0, -35, -45]) assert.equal((await save({ ...WM, angle: a })).data.angle, a);
    for (const bad of ['-35', 35, 45, -30, 90, null]) assert.equal((await put({ ...WM, angle: bad })).status, 422, `angle ${JSON.stringify(bad)}`);
    await save(OFF);
  });

  test('colour: #ABCDEF saved lowercase; short / named / missing # rejected', async () => {
    assert.equal((await save({ ...WM, color: '#ABCDEF' })).data.color, '#abcdef');
    assert.equal((await getWm()).color, '#abcdef');
    for (const bad of ['#abc', 'red', 'abcdef', '#abcdeg', '#abcdef0', '']) assert.equal((await put({ ...WM, color: bad })).status, 422, `colour ${bad}`);
    await save(OFF);
  });

  test('text: 60 characters accepted, 61 rejected, trimmed; unicode / RTL / symbols / HTML kept as typed (emoji: see the emoji test)', async () => {
    const t60 = 'W'.repeat(60);
    assert.equal((await save({ ...WM, text: t60 })).data.text, t60);
    assert.equal((await put({ ...WM, text: 'W'.repeat(61) })).status, 422);
    assert.equal((await save({ ...WM, text: `   ${t60}   ` })).data.text, t60, '60 plus spaces round it is fine');
    for (const t of ['Café Crème Ñandú', 'שלום עולם', 'مرحبا', 'PAID ✓ ★ € ©', '<script>alert(1)</script>', '"quoted" & \'single\'']) {
      const r = await save({ ...WM, text: t });
      assert.equal(r.data.text, t);
      assert.equal((await getWm()).text, t);
    }
    await save(OFF);
  });

  test('applyTo: duplicates collapse, an empty list is allowed and prints nothing, unknown documents rejected', async () => {
    await save({ ...WM, applyTo: ['invoice', 'invoice', 'quotation'] });
    assert.deepEqual((await getWm()).applyTo, ['invoice', 'quotation']);
    await save({ ...WM, applyTo: [] });
    assert.deepEqual((await getWm()).applyTo, []);
    const buf = await pdfOf((await inv(3)).id);
    assert.doesNotMatch(await allText(buf), /QA MARK/, 'applies to nothing: not printed');
    assert.equal((await put({ ...WM, applyTo: ['invoice', 'receipt'] })).status, 422);
    assert.equal((await put({ ...WM, applyTo: 'invoice' })).status, 422);
    await save(OFF);
  });

  test('a partial body is rejected; unknown fields are dropped; type must be text or image', async () => {
    assert.equal((await put({ enabled: false })).status, 422);
    assert.equal((await put({ ...WM, type: 'Text' })).status, 422);
    const r = await save({ ...WM, evil: 'x', image: 'data:...' });
    assert.equal(r.data.evil, undefined);
    assert.equal(r.data.image, undefined);
    const row = (await db.query(`SELECT value FROM settings WHERE key = 'watermark'`)).rows[0].value;
    assert.equal(row.evil, undefined, 'not stored');
    await save(OFF);
  });

  test('on + text + empty / whitespace text → 422 "Type the watermark text"; off + empty text saves', async () => {
    for (const t of ['', '   ', '\t']) {
      const r = await put({ ...WM, text: t });
      assert.equal(r.status, 422);
      assert.equal(r.message, 'Type the watermark text');
      assert.equal(r.body.errors.text, 'Type the watermark text');
    }
    await save({ ...OFF, text: '' });
  });
});

describe('settings API: rights', () => {
  test('signed out: 401 for read and save; any signed-in user may read; settings view cannot save; settings edit can', async () => {
    const anon = new Api(BASE);
    assert.equal((await anon.get('/settings/watermark')).status, 401);
    assert.equal((await anon.put('/settings/watermark', WM)).status, 401);
    assert.ok([401, 403].includes((await upload(solidPng(), null)).status), 'signed out cannot upload');
    assert.ok([401, 403].includes((await anon.del('/settings/logo/watermark')).status), 'signed out cannot remove');

    const nobody = await fx.staff(admin, BASE, { invoices: { view: true } });
    assert.equal((await getWm(nobody)).enabled, false, 'an invoice-only user can read it (needed to print)');

    const viewer = await fx.staff(admin, BASE, { settings: { view: true } });
    assert.equal((await put(WM, viewer)).status, 403);
    assert.equal((await upload(solidPng(), viewer)).status, 403);
    assert.equal((await viewer.del('/settings/logo/watermark')).status, 403);

    const editor = await fx.staff(admin, BASE, { settings: { view: true, edit: true } });
    expectStatus(await put({ ...WM, text: 'EDITOR' }, editor), 200, 'editor saves');
    assert.equal((await upload(solidPng(30, 30), editor)).status, 200, 'editor uploads');
    expectStatus(await editor.del('/settings/logo/watermark'), 200, 'editor removes');
    await save(OFF);
  });
});

describe('stored garbage falls back to the defaults', () => {
  const DEF = { enabled: false, type: 'text', text: '', opacity: 0.08, size: 60, angle: -35, color: '#000000', applyTo: ['invoice', 'quotation'] };
  const raw = (v) => db.query(`INSERT INTO settings (key, value) VALUES ('watermark', $1::jsonb) ON CONFLICT (key) DO UPDATE SET value = EXCLUDED.value`, [v]);

  test('wrong types everywhere → each field its default', async () => {
    await raw(JSON.stringify({ enabled: 'yes', type: 'stamp', text: 123, opacity: '0.5', size: 'big', angle: '-35', color: 'red', applyTo: 'invoice' }));
    assert.deepEqual(await getWm(), DEF);
    for (const v of ['null', '[]', '"str"', '42', '{}']) {
      await raw(v);
      assert.deepEqual(await getWm(), DEF, `stored ${v}`);
    }
  });

  test('out-of-range numbers are clamped; odd applyTo entries dropped; the PDF still renders', async () => {
    await raw(JSON.stringify({ enabled: true, type: 'text', text: 'GARBAGE OK', opacity: 5, size: 1000, angle: -45, color: '#ABCDEF', applyTo: ['invoice', 7, null, 'x'] }));
    const s = await getWm();
    assert.equal(s.opacity, 0.3);
    assert.equal(s.size, 100);
    assert.equal(s.color, '#abcdef');
    assert.deepEqual(s.applyTo, ['invoice']);
    const buf = await pdfOf((await inv(3)).id);
    assert.match(buf.toString('latin1'), /\/ca 0\.3\b/, 'clamped to 30%');
    assert.match(await allText(buf), /GARBAGE OK/);
    await raw(JSON.stringify({ enabled: true, type: 'text', text: '   ', opacity: -1, size: 0 }));
    assert.doesNotMatch(await allText(await pdfOf((await inv(3)).id)), /GARBAGE/, 'whitespace text: nothing');
    await raw(JSON.stringify({ enabled: true, type: 'image' }));
    await pdfOf((await inv(3)).id); // no image uploaded: still a PDF
    await save(OFF);
  });
});

// ------------------------------------------------------------------------------------------------
let jpeg;
describe('watermark image upload', () => {
  before(async () => {
    // a real JPEG from the browser's encoder
    const browser = await launch();
    try {
      const page = await browser.newPage();
      const b64 = await page.evaluate(() => {
        const c = document.createElement('canvas');
        c.width = 90; c.height = 45;
        const g = c.getContext('2d');
        g.fillStyle = '#1060c0';
        g.fillRect(0, 0, 90, 45);
        return c.toDataURL('image/jpeg', 0.9).split(',')[1];
      });
      jpeg = Buffer.from(b64, 'base64');
    } finally {
      await browser.close();
    }
  });

  test('PNG and JPG accepted and served publicly with the right type and cache headers', async () => {
    const r1 = await upload(solidPng(50, 25));
    assert.equal(r1.status, 200);
    const v1 = (await r1.json()).data.v;
    const anonImg = await fetch(`${BASE}/api/branding/logo/watermark?v=${v1}`);
    assert.equal(anonImg.status, 200, 'public, like the logos');
    assert.equal(anonImg.headers.get('content-type'), 'image/png');
    assert.match(anonImg.headers.get('cache-control'), /immutable/);
    assert.equal(anonImg.headers.get('x-content-type-options'), 'nosniff');
    assert.match((await fetch(`${BASE}/api/branding/logo/watermark`)).headers.get('cache-control'), /no-cache/);

    await new Promise((r) => setTimeout(r, 5));
    const r2 = await upload(jpeg);
    assert.equal(r2.status, 200, `jpeg: ${r2.status}`);
    const v2 = (await r2.json()).data.v;
    assert.ok(v2 > v1, 'Change Image gives a new version');
    assert.equal((await admin.get('/branding')).data.logos.watermark, v2);
    const img = await fetch(`${BASE}/api/branding/logo/watermark?v=${v2}`);
    assert.equal(img.headers.get('content-type'), 'image/jpeg');
    assert.ok(Buffer.from(await img.arrayBuffer()).equals(jpeg), 'serves the new bytes');
  });

  test('WebP, GIF, SVG, a renamed text file, an empty body, a broken PNG are refused; > 1 MB refused', async () => {
    const webp = Buffer.concat([Buffer.from('RIFF'), Buffer.alloc(4), Buffer.from('WEBPVP8 '), Buffer.alloc(20)]);
    const gif = Buffer.concat([Buffer.from('GIF89a'), Buffer.alloc(30)]);
    const svg = Buffer.from('<svg xmlns="http://www.w3.org/2000/svg" width="10" height="10"><script>alert(1)</script></svg>');
    const txt = Buffer.from('hello, I am a text file renamed to watermark.png');
    const brokenPng = Buffer.concat([Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]), Buffer.from('garbage-garbage-garbage')]);
    const brokenJpg = Buffer.concat([Buffer.from([0xff, 0xd8, 0xff]), Buffer.from('not really a jpeg at all')]);
    for (const [name, buf] of [['webp', webp], ['gif', gif], ['svg', svg], ['txt', txt], ['broken png', brokenPng], ['broken jpg', brokenJpg], ['empty', Buffer.alloc(0)]]) {
      const r = await upload(buf);
      assert.equal(r.status, 422, `${name}: ${r.status}`);
    }
    // over 1 MB: a valid PNG header followed by padding
    const big = Buffer.concat([solidPng(10, 10), Buffer.alloc(1024 * 1024 + 10)]);
    const r = await upload(big);
    assert.ok([413, 422].includes(r.status), `> 1 MB: ${r.status}`);
    assert.ok(alive(), 'server still up');
    // the last good one is still there
    assert.equal((await fetch(`${BASE}/api/branding/logo/watermark`)).headers.get('content-type'), 'image/jpeg');
  });

  test('upload while the watermark is off is fine and changes nothing in the PDF', async () => {
    await save(OFF);
    const plain = await pdfOf((await inv(3)).id);
    assert.equal((await upload(solidPng(40, 40))).status, 200);
    const buf = await pdfOf((await inv(3)).id);
    const ops = await paintOps(buf);
    const opsPlain = await paintOps(plain);
    assert.deepEqual(ops.map((p) => p.imgs.length), opsPlain.map((p) => p.imgs.length), 'no extra image');
    assert.equal((await getWm()).enabled, false);
  });
});

// ------------------------------------------------------------------------------------------------
describe('invoice PDF: text watermark', () => {
  for (const layout of ['compact', 'classic']) {
    test(`${layout}: once on every page of 1-, 3- and 5-page invoices`, async () => {
      await withPrint({ layout }, () => withWm(WM, async () => {
        const sizes = layout === 'compact' ? [5, 100, 199] : [3, 40, 150];
        const counts = [];
        for (const n of sizes) {
          const buf = await pdfOf((await inv(n)).id);
          keep(`wm-${layout}-${n}`, buf);
          const pages = await textItems(buf);
          counts.push(pages.length);
          marksOn(pages, 'QA MARK').forEach((m, i) => assert.equal(m.length, 1, `${layout} ${n} lines: page ${i + 1}/${pages.length} has ${m.length}`));
          // the opacity is in force for every watermark draw
          const ops = await paintOps(buf);
          ops.forEach((p, i) => {
            const t = p.texts.filter((x) => x.s.includes('QA MARK'));
            assert.equal(t.length, 1, `page ${i + 1} draws it once`);
            assert.equal(t[0].alpha, 0.1, `page ${i + 1} alpha ${t[0].alpha}`);
          });
        }
        assert.equal(counts[0], 1);
        assert.ok(counts[1] >= 2 && counts[2] >= 4, `pages: ${counts}`);
        console.log(`# ${layout} page counts: ${counts}`);
      }));
    });
  }

  test('rotation goes up to the right; size % and centring hold at 10 / 60 / 100 % for each angle', async () => {
    const id = (await inv(5)).id;
    const problems = [];
    for (const angle of [0, -35, -45]) {
      for (const size of [10, 60, 100]) {
        await save({ ...WM, text: 'ACME DISTRIBUTORS', angle, size });
        const [p] = await textItems(await pdfOf(id));
        const m = p.items.find((it) => it.s.includes('ACME DISTRIBUTORS'));
        if (!m) { problems.push(`${angle}/${size}: missing`); continue; }
        if (Math.abs(m.angle + angle) > 0.5) problems.push(`${angle}/${size}: angle ${m.angle.toFixed(1)}`);
        if (Math.abs(m.width / p.w - size / 100) > 0.02) problems.push(`${angle}/${size}: width ${(m.width / p.w * 100).toFixed(1)}%`);
        // centre of the capitals (baseline middle moved up by ~0.36 em, perpendicular to the baseline)
        const rad = (m.angle * Math.PI) / 180;
        const up = 0.36 * m.size;
        const cx = m.x + (Math.cos(rad) * m.width) / 2 - Math.sin(rad) * up;
        const cy = m.y + (Math.sin(rad) * m.width) / 2 + Math.cos(rad) * up;
        if (Math.hypot(cx - p.w / 2, cy - p.h / 2) > Math.max(4, 0.08 * m.size)) problems.push(`${angle}/${size}: centre ${cx.toFixed(0)},${cy.toFixed(0)}`);
      }
    }
    await save(OFF);
    assert.deepEqual(problems, []);
  });

  test('long 60-character text at 100 %: the whole text box stays on the page at every angle', async () => {
    const id = (await inv(5)).id;
    const text = 'WIDE '.repeat(12).trim().padEnd(60, 'W');
    const problems = [];
    for (const angle of [0, -35, -45]) {
      await save({ ...WM, text, angle, size: 100 });
      const [p] = await textItems(await pdfOf(id));
      const m = p.items.find((it) => it.s.startsWith('WIDE'));
      const rad = (m.angle * Math.PI) / 180;
      const ux = [Math.cos(rad), Math.sin(rad)];
      const uy = [-Math.sin(rad), Math.cos(rad)];
      const asc = 0.76 * m.size; // capitals
      const corners = [[0, 0], [m.width, 0], [0, asc], [m.width, asc]].map(([a, b]) => [m.x + ux[0] * a + uy[0] * b, m.y + ux[1] * a + uy[1] * b]);
      for (const [x, y] of corners) if (x < -1 || x > p.w + 1 || y < -1 || y > p.h + 1) problems.push(`${angle}°: corner ${x.toFixed(0)},${y.toFixed(0)} off the page`);
    }
    await save(OFF);
    assert.deepEqual(problems, []);
  });

  test('a short word at 100 % is not taller than the page (sized by width only)', async () => {
    const id = (await inv(5)).id;
    const problems = [];
    for (const text of ['I', '1', 'PAID']) {
      await save({ ...WM, text, angle: 0, size: 100 });
      const [p] = await paintOps(await pdfOf(id));
      const m = p.texts.filter((x) => x.s === text && x.alpha < 1)[0];
      const capH = 0.73 * m.size;
      if (capH > p.h * 0.9) problems.push(`"${text}" at 100%: font ${m.size.toFixed(0)} pt, capitals ${capH.toFixed(0)} pt tall on an ${p.h.toFixed(0)} pt page`);
    }
    await save(OFF);
    assert.deepEqual(problems, []);
  });

  test('colour is applied to the watermark, opacity 3 % and 30 % in the raw PDF', async () => {
    const id = (await inv(5)).id;
    await save({ ...WM, color: '#AA0000', opacity: 0.03 });
    let buf = await pdfOf(id);
    let [p] = await paintOps(buf);
    let t = p.texts.find((x) => x.s.includes('QA MARK'));
    assert.equal(t.fill, '#aa0000');
    assert.equal(t.alpha, 0.03);
    assert.match(buf.toString('latin1'), /\/ca 0\.03\b/);
    await save({ ...WM, color: '#00ff00', opacity: 0.3 });
    buf = await pdfOf(id);
    [p] = await paintOps(buf);
    t = p.texts.find((x) => x.s.includes('QA MARK'));
    assert.equal(t.fill, '#00ff00');
    assert.equal(t.alpha, 0.3);
    // the invoice text itself keeps full opacity and its own colour
    const others = p.texts.filter((x) => !x.s.includes('QA MARK') && x.s.trim());
    assert.ok(others.length > 10);
    assert.ok(others.every((x) => x.alpha === 1), 'invoice text not faded');
    assert.ok(others.every((x) => x.fill !== '#00ff00'), 'invoice text not recoloured');
    await save(OFF);
  });

  test('the invoice text extracts exactly the same with the watermark (positions and words)', async () => {
    for (const layout of ['compact', 'classic']) {
      await withPrint({ layout }, async () => {
        const id = (await inv(100)).id;
        await save(OFF);
        const plain = await textItems(await pdfOf(id));
        await save({ ...WM, text: 'ZQX WATERMARK' });
        const marked = await textItems(await pdfOf(id));
        await save(OFF);
        assert.equal(marked.length, plain.length, `${layout}: same page count`);
        marked.forEach((p, i) => {
          const rest = p.items.filter((it) => !it.s.includes('ZQX WATERMARK')).map((it) => `${it.s}@${it.x.toFixed(1)},${it.y.toFixed(1)}`);
          const base = plain[i].items.map((it) => `${it.s}@${it.x.toFixed(1)},${it.y.toFixed(1)}`);
          assert.deepEqual(rest, base, `${layout} page ${i + 1}`);
        });
      });
    }
  });

  test('unicode, RTL, symbols and HTML-like text render without breaking the PDF', async () => {
    const id = (await inv(5)).id;
    for (const text of ['Café Crème Ñandú', 'שלום עולם', 'PAID ✓ ★ € ©', '<b>x</b> & "q"']) {
      await save({ ...WM, text });
      const buf = await pdfOf(id);
      const t = await allText(buf);
      assert.match(t, /Balance Due/, `${text}: invoice intact`);
    }
    await save({ ...WM, text: 'Café Crème Ñandú' });
    assert.match(await allText(await pdfOf(id)), /Café Crème Ñandú/);
    await save({ ...WM, text: '<b>x</b> & "q"' });
    assert.match(await allText(await pdfOf(id)), /<b>x<\/b> & "q"/);
    await save(OFF);
  });

  test('line breaks, tabs and runs of spaces (API) become single spaces: saved, read back and printed on one line', async () => {
    const r = await save({ ...WM, text: '  LINE ONE\nLINE\t\tTWO \r\n  END ' });
    assert.equal(r.data.text, 'LINE ONE LINE TWO END');
    assert.equal((await getWm()).text, 'LINE ONE LINE TWO END');
    const [p] = await textItems(await pdfOf((await inv(5)).id));
    const m = p.items.filter((it) => it.s.includes('LINE ONE'));
    assert.equal(m.length, 1);
    assert.equal(m[0].s, 'LINE ONE LINE TWO END');
    assert.ok(Math.abs(m[0].width / p.w - 0.6) < 0.02, `60% wide (${(m[0].width / p.w * 100).toFixed(1)}%)`);
    // a stored value with line breaks (written before this rule) is read back as one line too
    await db.query(`UPDATE settings SET value = jsonb_set(value, '{text}', to_jsonb($1::text)) WHERE key = 'watermark'`, ['OLD\nSTORED\u0007TEXT']);
    assert.equal((await getWm()).text, 'OLD STORED TEXT');
    // 60 is counted after the clean-up
    assert.equal((await save({ ...WM, text: `${'A'.repeat(30)}\n\n\n\n${'B'.repeat(29)}` })).data.text.length, 60);
    await save(OFF);
  });

  test('turning it off removes every trace (no text, no transparency state)', async () => {
    const id = (await inv(100)).id;
    await save(OFF);
    const plain = await pdfOf(id);
    const hasCaBefore = /\/ca /.test(plain.toString('latin1'));
    await save(WM);
    assert.match(await allText(await pdfOf(id)), /QA MARK/);
    await save({ ...WM, enabled: false });
    const off = await pdfOf(id);
    assert.doesNotMatch(await allText(off), /QA MARK/);
    assert.equal(/\/ca /.test(off.toString('latin1')), hasCaBefore, 'no opacity state left behind');
    await save(OFF);
  });
});

// ------------------------------------------------------------------------------------------------
describe('invoice PDF: image watermark', () => {
  const box = async (buf) => (await paintOps(buf)).map((p) => ({ w: p.w, h: p.h, imgs: p.imgs }));
  const wmImg = (p) => p.imgs.filter((im) => im.alpha < 1);

  test('wide, tall and square images: centred, inside the page, size % wide or 80 % tall, faint, on every page', async () => {
    const id = (await inv(100)).id;
    const problems = [];
    for (const [w, h] of [[400, 10], [10, 400], [100, 100], [60, 30]]) {
      for (const size of [30, 60, 100]) {
        assert.equal((await upload(solidPng(w, h, [20, 60, 200, 255]))).status, 200);
        await save({ ...WM, type: 'image', text: '', size, opacity: 0.2 });
        const buf = await pdfOf(id);
        if (w === 10 && size === 60) keep('wm-image-tall', buf);
        const pages = await box(buf);
        if (pages.length !== 3) problems.push(`${w}x${h}: ${pages.length} pages`);
        pages.forEach((p, i) => {
          const marks = wmImg(p);
          if (marks.length !== 1) { problems.push(`${w}x${h}@${size} page ${i + 1}: ${marks.length} faint images`); return; }
          const m = marks[0];
          const bw = m.x1 - m.x0;
          const bh = m.y1 - m.y0;
          const tag = `${w}x${h}@${size} page ${i + 1}`;
          if (Math.abs(m.alpha - 0.2) > 0.001) problems.push(`${tag}: alpha ${m.alpha}`);
          if (Math.abs((m.x0 + m.x1) / 2 - p.w / 2) > 1 || Math.abs((m.y0 + m.y1) / 2 - p.h / 2) > 1) problems.push(`${tag}: not centred (${m.x0.toFixed(0)}-${m.x1.toFixed(0)}, ${m.y0.toFixed(0)}-${m.y1.toFixed(0)})`);
          if (m.x0 < -0.5 || m.y0 < -0.5 || m.x1 > p.w + 0.5 || m.y1 > p.h + 0.5) problems.push(`${tag}: off the page`);
          const boxW = (p.w * size) / 100;
          const boxH = p.h * 0.8;
          const s = Math.min(boxW / w, boxH / h);
          if (Math.abs(bw - w * s) > 1 || Math.abs(bh - h * s) > 1) problems.push(`${tag}: ${bw.toFixed(0)}x${bh.toFixed(0)} expected ${(w * s).toFixed(0)}x${(h * s).toFixed(0)}`);
        });
      }
    }
    await save(OFF);
    assert.deepEqual(problems, []);
  });

  test('a JPEG watermark is drawn too, embedded once for the whole PDF', async () => {
    assert.equal((await upload(jpeg)).status, 200);
    await save({ ...WM, type: 'image', text: '' });
    const buf = await pdfOf((await inv(199)).id);
    const pages = await box(buf);
    assert.ok(pages.length >= 4, `${pages.length} pages`);
    pages.forEach((p, i) => assert.equal(wmImg(p).length, 1, `page ${i + 1}`));
    const dct = (buf.toString('latin1').match(/\/DCTDecode/g) || []).length;
    assert.equal(dct, 1, 'the JPEG is embedded once');
    await save(OFF);
  });

  test('classic layout: image on every page', async () => {
    assert.equal((await upload(solidPng(80, 40))).status, 200);
    await withPrint({ layout: 'classic' }, () => withWm({ ...WM, type: 'image', text: '' }, async () => {
      const pages = await box(await pdfOf((await inv(75)).id));
      assert.ok(pages.length >= 3);
      pages.forEach((p, i) => assert.equal(wmImg(p).length, 1, `page ${i + 1}`));
    }));
  });

  test('removing the image while type=image is on: PDF still renders, nothing drawn; saving again asks for an image', async () => {
    assert.equal((await upload(solidPng(80, 40))).status, 200);
    await save({ ...WM, type: 'image', text: '' });
    expectStatus(await admin.del('/settings/logo/watermark'), 200, 'remove');
    const s = await getWm();
    assert.equal(s.enabled, true);
    assert.equal(s.type, 'image');
    const buf = await pdfOf((await inv(100)).id);
    (await box(buf)).forEach((p, i) => assert.equal(wmImg(p).length, 0, `page ${i + 1}: nothing`));
    const r = await put({ ...WM, type: 'image', text: '' });
    assert.equal(r.status, 422);
    assert.equal(r.message, 'Upload a watermark image first');
    assert.equal((await fetch(`${BASE}/api/branding/logo/watermark`)).status, 404);
    await save(OFF);
  });
});

// ------------------------------------------------------------------------------------------------
describe('email, archive and report PDFs', () => {
  test('emailed invoice PDF carries the watermark on every page (and none once off)', async () => {
    const i3 = await inv(100);
    await withWm({ ...WM, text: 'EMAIL MARK' }, async () => {
      const before = smtp.mails.length;
      expectStatus(await admin.post(`/invoices/${i3.id}/email`, { to: 'buyer@test.local' }), 200, 'email');
      assert.equal(smtp.mails.length, before + 1);
      const att = attachmentBuf(smtp.mails.at(-1), new RegExp(`filename="?${i3.invoiceNumber}\\.pdf`));
      keep('wm-email', att);
      const pages = await textItems(att);
      assert.equal(pages.length, 3);
      marksOn(pages, 'EMAIL MARK').forEach((m, i) => assert.equal(m.length, 1, `page ${i + 1}`));
    });
    expectStatus(await admin.post(`/invoices/${i3.id}/email`, { to: 'buyer@test.local' }), 200, 'email off');
    const att = attachmentBuf(smtp.mails.at(-1), new RegExp(`filename="?${i3.invoiceNumber}\\.pdf`));
    assert.doesNotMatch(await allText(att), /EMAIL MARK/);
  });

  test('report PDFs (emailed) never get the watermark', async () => {
    await withWm({ ...WM, text: 'REPORT MARK' }, async () => {
      const before = smtp.mails.length;
      expectStatus(await admin.post('/reports/send', { type: 'unpaid', to: 'qa-reports@test.local', from: daysAgo(10), until: today() }), 200, 'report send');
      assert.equal(smtp.mails.length, before + 1);
      const att = attachmentBuf(smtp.mails.at(-1), /filename="?unpaid-report-[\d-]+\.pdf/);
      assert.ok(att, 'report attached');
      assert.doesNotMatch(await allText(att), /REPORT MARK/);
      assert.doesNotMatch(att.toString('latin1'), /\/ca 0\.1\b/);
    });
  });

  test('archive email (paid invoice past retention) carries the watermark on every page', async () => {
    await save({ ...WM, text: 'ARCHIVE MARK' });
    try {
      const amt = (await invoice(100)).total;
      const paid = await invoice(100, { payment: { cash: amt } });
      assert.equal(paid.status, 'paid');
      await db.query(`UPDATE invoices SET expires_at = now() - interval '1 hour' WHERE id = $1`, [paid.id]);
      const before = smtp.mails.length;
      await stopProc();
      await startProc(); // the purge runs at start-up
      for (let i = 0; i < 80 && !smtp.mails.slice(before).some((m) => m.includes(paid.invoiceNumber)); i++) await new Promise((r) => setTimeout(r, 100));
      const mail = smtp.mails.slice(before).find((m) => m.includes(paid.invoiceNumber));
      assert.ok(mail, `archive mail sent (log: ${log.slice(-400)})`);
      const att = attachmentBuf(mail, new RegExp(`filename="?${paid.invoiceNumber}\\.pdf`));
      keep('wm-archive', att);
      const pages = await textItems(att);
      assert.equal(pages.length, 3);
      marksOn(pages, 'ARCHIVE MARK').forEach((m, i) => assert.equal(m.length, 1, `page ${i + 1}`));
    } finally {
      admin = await new Api(BASE).login(ADMIN.email, ADMIN.password);
      await save(OFF);
    }
  });
});

// ================================================================================================
// Round 2: damaged and unusual pictures (watermark and invoice logo), short words, emoji, applyTo.
// ================================================================================================

// ---- PNG builder: any colour type / bit depth / interlace, optional PLTE / tRNS, and ways to damage it
const ADAM7 = [[0, 0, 8, 8], [4, 0, 8, 8], [0, 4, 4, 8], [2, 0, 4, 4], [0, 2, 2, 4], [1, 0, 2, 2], [0, 1, 1, 2]];
const CH = { 0: 1, 2: 3, 3: 1, 4: 2, 6: 4 };
function pngChunk(type, data, badCrc = false) {
  const len = Buffer.alloc(4);
  len.writeUInt32BE(data.length);
  const body = Buffer.concat([Buffer.from(type, 'latin1'), data]);
  const crc = Buffer.alloc(4);
  crc.writeUInt32BE(badCrc ? 0xdeadbeef : zlib.crc32(body) >>> 0);
  return Buffer.concat([len, body, crc]);
}
function packRow(vals, depth) {
  if (depth === 8) return Buffer.from(vals);
  if (depth === 16) {
    const b = Buffer.alloc(vals.length * 2);
    vals.forEach((v, i) => b.writeUInt16BE(v, i * 2));
    return b;
  }
  const b = Buffer.alloc(Math.ceil((vals.length * depth) / 8));
  let bit = 0;
  for (const v of vals) {
    b[bit >> 3] |= v << (8 - depth - (bit & 7));
    bit += depth;
  }
  return b;
}
function makePng({
  w = 48, h = 24, color = 6, depth = 8, interlace = 0, plte = null, trns = null, idats = 1, ihdrColor, ihdrDepth, ihdrInterlace,
  rawTail = null, filterByte = 0, cutRaw = 0, cutZ = 0, badAdler = false, badCrc = false, noIend = false, noIdat = false, afterIend = null,
} = {}) {
  const n = CH[color] || 3;
  const max = (1 << Math.min(depth, 16)) - 1;
  const value = (x, y, c) => {
    if (color === 3) return (x + y) % (plte ? plte.length / 3 : 2);
    if ((color === 4 && c === 1) || (color === 6 && c === 3)) return Math.round(max * 0.8); // alpha
    return Math.round((((x * 5 + y * 3 + c * 40) % 64) / 63) * max);
  };
  const rows = [];
  for (const [x0, y0, dx, dy] of interlace ? ADAM7 : [[0, 0, 1, 1]]) {
    const pw = Math.ceil((w - x0) / dx);
    const ph = Math.ceil((h - y0) / dy);
    if (pw <= 0 || ph <= 0) continue;
    for (let j = 0; j < ph; j++) {
      const vals = [];
      for (let i = 0; i < pw; i++) for (let c = 0; c < n; c++) vals.push(value(x0 + i * dx, y0 + j * dy, c));
      rows.push(Buffer.concat([Buffer.from([rows.length === 0 ? filterByte : 0]), packRow(vals, depth)]));
    }
  }
  let raw = Buffer.concat(rows);
  if (cutRaw) raw = raw.subarray(0, raw.length - cutRaw);
  if (rawTail) raw = Buffer.concat([raw, rawTail]);
  let z = zlib.deflateSync(raw);
  if (badAdler) { z = Buffer.from(z); z[z.length - 1] ^= 0xff; }
  if (cutZ) z = z.subarray(0, z.length - cutZ);
  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(w, 0);
  ihdr.writeUInt32BE(h, 4);
  ihdr[8] = ihdrDepth ?? depth;
  ihdr[9] = ihdrColor ?? color;
  ihdr[12] = ihdrInterlace ?? interlace;
  const parts = [Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]), pngChunk('IHDR', ihdr)];
  if (plte) parts.push(pngChunk('PLTE', Buffer.from(plte)));
  if (trns) parts.push(pngChunk('tRNS', Buffer.from(trns)));
  if (!noIdat) {
    const step = Math.ceil(z.length / idats);
    for (let k = 0; k < z.length; k += step) parts.push(pngChunk('IDAT', z.subarray(k, k + step), badCrc));
  }
  if (!noIend) parts.push(pngChunk('IEND', Buffer.alloc(0)));
  if (afterIend) parts.push(afterIend);
  return Buffer.concat(parts);
}
const PAL4 = [255, 0, 0, 0, 120, 255, 20, 160, 40, 250, 200, 0];

// ---- JPEG builder: a solid colour, 1 / 3 / 4 components, baseline or progressive, Adobe (CMYK),
// optional EXIF orientation; every block is DC only, so a tiny Huffman table is enough.
function huffCodes(bits, vals) {
  const codes = {};
  let code = 0;
  let k = 0;
  for (let len = 1; len <= 16; len++) {
    for (let i = 0; i < bits[len - 1]; i++) codes[vals[k++]] = [code++, len];
    code <<= 1;
  }
  return codes;
}
const DC_BITS = [0, 1, 5, 1, 1, 1, 1, 1, 1, 0, 0, 0, 0, 0, 0, 0];
const DC_VALS = [0, 1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11];
const AC_BITS = [1, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0];
const AC_VALS = [0];
const DC = huffCodes(DC_BITS, DC_VALS);
const AC = huffCodes(AC_BITS, AC_VALS);
function bitWriter() {
  const out = [];
  let acc = 0;
  let n = 0;
  const byte = (b) => { out.push(b); if (b === 0xff) out.push(0); };
  return {
    put(code, len) {
      for (let i = len - 1; i >= 0; i--) {
        acc = (acc << 1) | ((code >> i) & 1);
        if (++n === 8) { byte(acc); acc = 0; n = 0; }
      }
    },
    end() {
      if (n) byte(((acc << (8 - n)) | ((1 << (8 - n)) - 1)) & 0xff);
      return Buffer.from(out);
    },
  };
}
function putDc(bw, diff) {
  const a = Math.abs(diff);
  const s = a === 0 ? 0 : Math.floor(Math.log2(a)) + 1;
  bw.put(...DC[s]);
  if (s) bw.put(diff >= 0 ? diff : diff + (1 << s) - 1, s);
}
const seg = (marker, body) => {
  const len = Buffer.alloc(2);
  len.writeUInt16BE(body.length + 2);
  return Buffer.concat([Buffer.from([0xff, marker]), len, body]);
};
function makeJpeg({ w = 96, h = 48, samples = [80, 90, 240], progressive = false, adobe = null, orientation = null, sofComps, sofHeight, sofBits = 8, cutAfterSos = false, garbageScan = false } = {}) {
  const nf = samples.length;
  const parts = [Buffer.from([0xff, 0xd8])];
  if (orientation) {
    const tiff = Buffer.alloc(26);
    tiff.write('MM', 0, 'latin1');
    tiff.writeUInt16BE(42, 2);
    tiff.writeUInt32BE(8, 4);
    tiff.writeUInt16BE(1, 8); // one entry
    tiff.writeUInt16BE(0x0112, 10);
    tiff.writeUInt16BE(3, 12);
    tiff.writeUInt32BE(1, 14);
    tiff.writeUInt16BE(orientation, 18);
    tiff.writeUInt32BE(0, 22);
    parts.push(seg(0xe1, Buffer.concat([Buffer.from('Exif\0\0', 'latin1'), tiff])));
  } else if (adobe == null) {
    parts.push(seg(0xe0, Buffer.from([0x4a, 0x46, 0x49, 0x46, 0, 1, 1, 0, 0, 1, 0, 1, 0, 0])));
  }
  if (adobe != null) parts.push(seg(0xee, Buffer.from([0x41, 0x64, 0x6f, 0x62, 0x65, 0, 100, 0, 0, 0, 0, adobe])));
  parts.push(seg(0xdb, Buffer.concat([Buffer.from([0]), Buffer.alloc(64, 1)])));
  const sof = Buffer.alloc(6 + 3 * nf);
  sof[0] = sofBits;
  sof.writeUInt16BE(sofHeight ?? h, 1);
  sof.writeUInt16BE(w, 3);
  sof[5] = sofComps ?? nf;
  for (let c = 0; c < nf; c++) sof.set([c + 1, 0x11, 0], 6 + 3 * c);
  parts.push(seg(progressive ? 0xc2 : 0xc0, sof));
  parts.push(seg(0xc4, Buffer.from([0x00, ...DC_BITS, ...DC_VALS, 0x10, ...AC_BITS, ...AC_VALS])));
  const blocks = Math.ceil(w / 8) * Math.ceil(h / 8);
  const dcs = samples.map((v) => 8 * (v - 128));
  const sos = (comps, ss, se) => seg(0xda, Buffer.from([comps.length, ...comps.flatMap((c) => [c + 1, 0x00]), ss, se, 0]));
  const all = [...Array(nf).keys()];
  const scans = [];
  if (!progressive) {
    const bw = bitWriter();
    for (let b = 0; b < blocks; b++) for (const c of all) { putDc(bw, b === 0 ? dcs[c] : 0); bw.put(...AC[0]); }
    scans.push([sos(all, 0, 63), bw.end()]);
  } else {
    const bw = bitWriter();
    for (let b = 0; b < blocks; b++) for (const c of all) putDc(bw, b === 0 ? dcs[c] : 0);
    scans.push([sos(all, 0, 0), bw.end()]);
    for (const c of all) {
      const ac = bitWriter();
      for (let b = 0; b < blocks; b++) ac.put(...AC[0]); // EOB
      scans.push([sos([c], 1, 63), ac.end()]);
    }
  }
  for (const [head, data] of scans) {
    parts.push(head);
    if (cutAfterSos) return Buffer.concat(parts);
    parts.push(garbageScan ? Buffer.from(Array.from({ length: data.length + 40 }, (_, i) => (i * 37 + 11) % 255)) : data);
  }
  parts.push(Buffer.from([0xff, 0xd9]));
  return Buffer.concat(parts);
}
const cmyk = (c, m, y, k) => [255 - c, 255 - m, 255 - y, 255 - k]; // Adobe stores CMYK inverted
const ycc = ([r, g, b]) => [
  Math.round(0.299 * r + 0.587 * g + 0.114 * b),
  Math.round(128 - 0.168736 * r - 0.331264 * g + 0.5 * b),
  Math.round(128 + 0.5 * r - 0.418688 * g - 0.081312 * b),
];

const uploadTo = (kind, buf) => fetch(`${BASE}/api/settings/logo/${kind}`, {
  method: 'PUT',
  headers: { 'X-Requested-With': 'XMLHttpRequest', 'Content-Type': 'application/octet-stream', Cookie: admin.cookie },
  body: buf,
});
const faint = (p) => p.imgs.filter((im) => im.alpha < 1);
// After a failed request: if the server process ended, start it again (and sign in again).
async function recover() {
  // still answering: nothing to do
  await new Promise((r) => setTimeout(r, 50));
  if (alive()) {
    try {
      await fetch(`${BASE}/api/auth/me`);
      return false;
    } catch { /* going down */ }
  }
  for (let i = 0; i < 30 && alive(); i++) await new Promise((r) => setTimeout(r, 100));
  if (alive()) return false;
  await stopProc();
  await startProc();
  admin = await new Api(BASE).login(ADMIN.email, ADMIN.password);
  return true;
}
// A request that may take the server down: { r } or { died, error }.
async function guarded(fn) {
  try {
    return { r: await fn() };
  } catch (e) {
    return { error: e.cause?.code || e.message, died: await recover() };
  }
}
// The PDF renders: every page's drawing can be read and the invoice text is there.
async function readable(buf) {
  const ops = await paintOps(buf);
  const t = await allText(buf);
  return { ops, ok: /Balance Due/.test(t) && ops.length >= 1 };
}

// [name, picture, what the upload should say: 'ok' | 'unsupported' | 'unreadable' | 'big', its pixel size]
const PNG_CASES = () => [
  ['RGBA 8-bit', makePng({ color: 6, depth: 8 }), 'ok'],
  ['RGB 8-bit', makePng({ color: 2, depth: 8 }), 'ok'],
  ['RGBA 16-bit', makePng({ color: 6, depth: 16 }), 'ok'],
  ['RGB 16-bit', makePng({ color: 2, depth: 16 }), 'ok'],
  ['grey 1-bit', makePng({ color: 0, depth: 1 }), 'ok'],
  ['grey 4-bit', makePng({ color: 0, depth: 4 }), 'ok'],
  ['grey 8-bit', makePng({ color: 0, depth: 8 }), 'ok'],
  ['grey 16-bit', makePng({ color: 0, depth: 16 }), 'ok'],
  ['grey+alpha 8-bit', makePng({ color: 4, depth: 8 }), 'ok'],
  ['grey+alpha 16-bit', makePng({ color: 4, depth: 16 }), 'ok'],
  ['palette 8-bit', makePng({ color: 3, depth: 8, plte: PAL4 }), 'ok'],
  ['palette 4-bit', makePng({ color: 3, depth: 4, plte: PAL4 }), 'ok'],
  ['palette 1-bit', makePng({ color: 3, depth: 1, plte: PAL4.slice(0, 6) }), 'ok'],
  ['palette 8-bit + tRNS', makePng({ color: 3, depth: 8, plte: PAL4, trns: [0, 128, 255, 60] }), 'ok'],
  ['RGB 8-bit + tRNS', makePng({ color: 2, depth: 8, trns: [0, 0, 0, 0, 0, 0] }), 'ok'],
  ['grey 8-bit + tRNS', makePng({ color: 0, depth: 8, trns: [0, 0] }), 'ok'],
  ['interlaced RGBA 8-bit', makePng({ color: 6, depth: 8, interlace: 1, w: 37, h: 19 }), 'ok'],
  ['interlaced RGB 8-bit', makePng({ color: 2, depth: 8, interlace: 1, w: 37, h: 19 }), 'ok'],
  ['interlaced RGBA 16-bit', makePng({ color: 6, depth: 16, interlace: 1, w: 21, h: 13 }), 'ok'],
  ['interlaced palette 8-bit', makePng({ color: 3, depth: 8, plte: PAL4, interlace: 1, w: 30, h: 17 }), 'ok'],
  ['interlaced grey+alpha 8-bit, 1×1', makePng({ color: 4, depth: 8, interlace: 1, w: 1, h: 1 }), 'ok'],
  ['split over 5 IDAT chunks', makePng({ color: 6, idats: 5 }), 'ok'],
  ['wrong CRC on the pixel data', makePng({ color: 6, badCrc: true }), 'ok'],
  ['bytes after IEND', makePng({ color: 6, afterIend: Buffer.from('trailing junk') }), 'ok'],
  ['3000 × 2 px (the limit)', makePng({ color: 2, w: 3000, h: 2 }), 'ok'],
  ['palette 4-bit + tRNS', makePng({ color: 3, depth: 4, plte: PAL4, trns: [0, 255, 255, 255] }), 'unsupported'],
  ['palette 2-bit + tRNS', makePng({ color: 3, depth: 2, plte: PAL4, trns: [0] }), 'unsupported'],
  ['interlaced grey 1-bit', makePng({ color: 0, depth: 1, interlace: 1 }), 'unsupported'],
  ['interlaced palette 4-bit', makePng({ color: 3, depth: 4, plte: PAL4, interlace: 1 }), 'unsupported'],
  ['filter byte 5 in a row', makePng({ color: 6, filterByte: 5 }), 'unreadable'],
  ['pixel data cut short (still a whole zlib stream)', makePng({ color: 6, cutRaw: 10 }), 'unreadable'],
  ['zlib stream cut short', makePng({ color: 6, cutZ: 6 }), 'unreadable'],
  ['zlib checksum wrong', makePng({ color: 6, badAdler: true }), 'unreadable'],
  ['no IEND', makePng({ color: 6, noIend: true }), 'unreadable'],
  ['no IDAT', makePng({ color: 6, noIdat: true }), 'unreadable'],
  ['IHDR says RGBA, data is RGB', makePng({ color: 2, ihdrColor: 6 }), 'unreadable'],
  ['IHDR colour type 5', makePng({ color: 6, ihdrColor: 5 }), 'unreadable'],
  ['IHDR bit depth 3', makePng({ color: 0, depth: 4, ihdrDepth: 3 }), 'unreadable'],
  ['IHDR interlace 2', makePng({ color: 6, ihdrInterlace: 2 }), 'unreadable'],
  ['width 0', makePng({ color: 6, w: 0, h: 5 }), 'unreadable'],
  ['3001 × 2 px', makePng({ color: 2, w: 3001, h: 2 }), 'big'],
  ['2 × 3001 px', makePng({ color: 2, w: 2, h: 3001 }), 'big'],
];
const JPEG_CASES = () => [
  ['baseline YCbCr', makeJpeg({ samples: ycc([40, 90, 220]) }), 'ok'],
  ['baseline greyscale', makeJpeg({ samples: [90] }), 'ok'],
  ['baseline CMYK (Adobe)', makeJpeg({ samples: cmyk(255, 150, 0, 0), adobe: 0 }), 'ok'],
  ['progressive YCbCr', makeJpeg({ samples: ycc([40, 90, 220]), progressive: true }), 'ok'],
  ['progressive CMYK (Adobe)', makeJpeg({ samples: cmyk(255, 150, 0, 0), adobe: 0, progressive: true }), 'ok'],
  ['EXIF orientation 6 (turned)', makeJpeg({ samples: ycc([40, 90, 220]), orientation: 6, w: 120, h: 40 }), 'ok'],
  ['3001 px wide', makeJpeg({ samples: [90], w: 3001, h: 8 }), 'big'],
  // damaged: refused, or else the PDF must still print
  ['SOF says 2 components', makeJpeg({ samples: ycc([40, 90, 220]), sofComps: 2 }), 'any'],
  ['SOF 12-bit', makeJpeg({ samples: ycc([40, 90, 220]), sofBits: 12 }), 'any'],
  ['cut off after the scan header', makeJpeg({ samples: ycc([40, 90, 220]), cutAfterSos: true }), 'any'],
  ['garbage scan data', makeJpeg({ samples: ycc([40, 90, 220]), garbageScan: true }), 'any'],
];
const MSG = {
  unsupported: /PNG type is not supported/,
  unreadable: /could not be read/,
  big: /too large \(\d+ × \d+ px\)/,
};

describe('round 2: damaged and unusual pictures', () => {
  test('the damaged-pixel PNG (round 1 crash) is refused at upload; the server stays up', async () => {
    const r = await upload(makePng({ color: 6, badAdler: true }));
    assert.equal(r.status, 422);
    assert.match((await r.json()).message, /could not be read/);
    const bad = makePng({ color: 6 });
    // the round 1 file: IDAT bytes overwritten, CRC fixed
    let pos = 8;
    while (pos < bad.length) {
      const len = bad.readUInt32BE(pos);
      if (bad.toString('latin1', pos + 4, pos + 8) === 'IDAT') {
        bad.fill(0xab, pos + 8, pos + 8 + len);
        bad.writeUInt32BE(zlib.crc32(bad.subarray(pos + 4, pos + 8 + len)) >>> 0, pos + 8 + len);
      }
      pos += 12 + len;
    }
    assert.equal((await upload(bad)).status, 422);
    assert.ok(alive());
  });

  for (const kind of ['watermark', 'invoice']) {
    test(`${kind}: every PNG variant is accepted or refused as expected, and each accepted one prints in the PDF`, async () => {
      const problems = [];
      const id = (await inv(5)).id;
      for (const [name, buf, want] of PNG_CASES()) {
        const up = await guarded(() => uploadTo(kind, buf));
        if (!up.r) { problems.push(`${name}: upload failed (${up.error})${up.died ? ', SERVER DIED' : ''}`); continue; }
        const r = up.r;
        const body = await r.json().catch(() => ({}));
        if (want === 'ok') {
          if (r.status !== 200) { problems.push(`${name}: refused (${r.status} ${body.message})`); continue; }
          if (kind === 'watermark') await save({ ...WM, type: 'image', text: '', opacity: 0.2, size: 60 });
          const got = await guarded(() => admin.get(`/invoices/${id}/pdf`));
          if (!got.r) { problems.push(`${name}: PDF request failed (${got.error})${got.died ? ', SERVER DIED' : ''}`); continue; }
          const res = got.r;
          if (res.status !== 200) { problems.push(`${name}: PDF ${res.status}`); continue; }
          const pdf = Buffer.from(await res.res.arrayBuffer());
          const { ops, ok } = await readable(pdf);
          if (!ok) problems.push(`${name}: PDF unreadable`);
          if (kind === 'watermark') {
            const m = faint(ops[0]);
            if (m.length !== 1) problems.push(`${name}: ${m.length} watermark images`);
            else if (Math.abs((m[0].x0 + m[0].x1) / 2 - ops[0].w / 2) > 1 || Math.abs((m[0].y0 + m[0].y1) / 2 - ops[0].h / 2) > 1) problems.push(`${name}: not centred`);
          } else {
            // the custom logo (not the default) is drawn, with this picture's shape
            const [ow, oh] = [buf.readUInt32BE(16), buf.readUInt32BE(20)];
            const shaped = ops[0].imgs.filter((im) => im.alpha === 1 && Math.abs((im.x1 - im.x0) / (im.y1 - im.y0) - ow / oh) < 0.05 * (ow / oh));
            if (shaped.length !== 1) problems.push(`${name}: logo of shape ${ow}×${oh} drawn ${shaped.length} times`);
          }
        } else if (r.status !== 422 || !MSG[want].test(body.message || '')) {
          problems.push(`${name}: expected 422 ${MSG[want]}, got ${r.status} ${body.message}`);
        }
        if (await recover()) problems.push(`${name}: SERVER DIED`);
      }
      await save(OFF);
      await admin.del(`/settings/logo/${kind}`);
      assert.deepEqual(problems, []);
    });

    test(`${kind}: JPEG variants (greyscale, CMYK, progressive, EXIF-turned, damaged) never break the PDF`, async () => {
      const problems = [];
      const id = (await inv(5)).id;
      for (const [name, buf, want] of JPEG_CASES()) {
        const up = await guarded(() => uploadTo(kind, buf));
        if (!up.r) { problems.push(`${name}: upload failed (${up.error})${up.died ? ', SERVER DIED' : ''}`); continue; }
        const r = up.r;
        const body = await r.json().catch(() => ({}));
        if (want === 'big') {
          if (r.status !== 422 || !MSG.big.test(body.message || '')) problems.push(`${name}: expected "too large", got ${r.status} ${body.message}`);
          continue;
        }
        if (want === 'ok' && r.status !== 200) { problems.push(`${name}: refused (${r.status} ${body.message})`); continue; }
        if (r.status !== 200) continue; // a damaged one refused: fine
        if (kind === 'watermark') await save({ ...WM, type: 'image', text: '', opacity: 0.2, size: 60 });
        const got = await guarded(() => admin.get(`/invoices/${id}/pdf`));
        if (!got.r) { problems.push(`${name}: PDF request failed (${got.error})${got.died ? ', SERVER DIED' : ''}`); continue; }
        const res = got.r;
        if (res.status !== 200) { problems.push(`${name}: PDF ${res.status}`); continue; }
        const pdf = Buffer.from(await res.res.arrayBuffer());
        keep(`r2-${kind}-${name.replace(/\W+/g, '-')}`, pdf);
        let rd;
        try {
          rd = await readable(pdf);
        } catch (e) {
          problems.push(`${name}${want === 'any' ? ' (damaged, accepted)' : ''}: PDF can't be read: ${e.message}`);
          continue;
        }
        if (!rd.ok) problems.push(`${name}: PDF text missing`);
        if (/NaN|Infinity|undefined/.test(pdf.toString('latin1'))) problems.push(`${name}${want === 'any' ? ' (damaged, accepted)' : ''}: PDF contains NaN / undefined`);
        if (want === 'ok' && kind === 'watermark') {
          const m = faint(rd.ops[0]);
          if (m.length !== 1) problems.push(`${name}: ${m.length} watermark images`);
          else {
            const bw = m[0].x1 - m[0].x0;
            const bh = m[0].y1 - m[0].y0;
            if (Math.abs((m[0].x0 + m[0].x1) / 2 - rd.ops[0].w / 2) > 1 || Math.abs((m[0].y0 + m[0].y1) / 2 - rd.ops[0].h / 2) > 1) problems.push(`${name}: not centred`);
            if (/orientation 6/.test(name) && !(bh > bw * 2)) problems.push(`${name}: drawn ${bw.toFixed(0)}×${bh.toFixed(0)}, not turned upright`);
          }
        }
        if (await recover()) problems.push(`${name}: SERVER DIED`);
      }
      await save(OFF);
      await admin.del(`/settings/logo/${kind}`);
      assert.deepEqual(problems, []);
    });
  }

  for (const kind of ['watermark', 'invoice']) {
    test(`${kind}: a small interlaced PNG that pdfkit would misread is refused; 1×1 and 5 px+ ones print`, async () => {
      const problems = [];
      const id = (await inv(5)).id;
      for (const [w, h] of [[3, 2], [4, 4], [2, 20], [1, 9], [4, 1], [2, 2]]) {
        const up = await guarded(() => uploadTo(kind, makePng({ color: 6, depth: 8, interlace: 1, w, h })));
        if (!up.r) { problems.push(`${w}×${h}: upload failed (${up.error})`); continue; }
        const body = await up.r.json().catch(() => ({}));
        if (up.r.status !== 422 || !/not interlaced/.test(body.message || '')) problems.push(`interlaced RGBA ${w}×${h}: ${up.r.status} ${body.message}`);
      }
      for (const [w, h] of [[1, 1], [5, 5], [5, 1], [12, 3]]) {
        const up = await guarded(() => uploadTo(kind, makePng({ color: 6, depth: 8, interlace: 1, w, h })));
        if (!up.r || up.r.status !== 200) { problems.push(`interlaced RGBA ${w}×${h}: refused (${up.r?.status ?? up.error})`); continue; }
        if (kind === 'watermark') await save({ ...WM, type: 'image', text: '' });
        const got = await guarded(() => admin.get(`/invoices/${id}/pdf`));
        if (!got.r) problems.push(`interlaced RGBA ${w}×${h}: PDF request failed (${got.error})${got.died ? ' and the SERVER DIED' : ''}`);
        else if (got.r.status !== 200) problems.push(`interlaced RGBA ${w}×${h}: PDF ${got.r.status}`);
        else if (await recover()) problems.push(`interlaced RGBA ${w}×${h}: SERVER DIED after the PDF`);
      }
      await save(OFF);
      await admin.del(`/settings/logo/${kind}`);
      assert.deepEqual(problems, []);
    });

    test(`${kind}: a JPEG 0 px high or wide is refused at upload, and left out if already stored (PDF and email still work)`, async () => {
      for (const buf of [makeJpeg({ samples: ycc([40, 90, 220]), sofHeight: 0 }), makeJpeg({ samples: ycc([40, 90, 220]), w: 0 })]) {
        const r = await uploadTo(kind, buf);
        assert.equal(r.status, 422);
        assert.match((await r.json()).message, /could not be read/);
      }
      const id = (await inv(5)).id;
      await db.query(
        `INSERT INTO settings (key, value) VALUES ($1, $2::jsonb) ON CONFLICT (key) DO UPDATE SET value = EXCLUDED.value`,
        [`logo_${kind}`, JSON.stringify({ mime: 'image/jpeg', data: makeJpeg({ samples: ycc([40, 90, 220]), sofHeight: 0 }).toString('base64'), v: Date.now() + 7 })],
      );
      if (kind === 'watermark') await db.query(`INSERT INTO settings (key, value) VALUES ('watermark', $1::jsonb) ON CONFLICT (key) DO UPDATE SET value = EXCLUDED.value`, [JSON.stringify({ ...WM, type: 'image' })]);
      const problems = [];
      try {
        for (const layout of ['compact', 'classic']) {
          expectStatus(await admin.put('/settings/print', { layout }), 200, layout);
          const r = await admin.get(`/invoices/${id}/pdf`);
          if (r.status !== 200) problems.push(`${layout} PDF download: ${r.status} ${r.message || ''}`);
          else if ((await paintOps(Buffer.from(await r.res.arrayBuffer()))).some((p) => faint(p).length)) problems.push(`${layout}: watermark drawn`);
        }
        const before = smtp.mails.length;
        const e = await admin.post(`/invoices/${id}/email`, { to: 'buyer@test.local' });
        if (e.status !== 200 || smtp.mails.length !== before + 1) problems.push(`invoice email: ${e.status} ${e.message || ''}`);
      } finally {
        await admin.put('/settings/print', { layout: 'compact' });
        await save(OFF);
        await admin.del(`/settings/logo/${kind}`);
      }
      assert.deepEqual(problems, []);
    });
  }

  test('a damaged picture already stored (written before the check) is left out: the PDF prints, the logo falls back to the default', async () => {
    const id = (await inv(100)).id;
    const store = (kind, buf, v) => db.query(
      `INSERT INTO settings (key, value) VALUES ($1, $2::jsonb) ON CONFLICT (key) DO UPDATE SET value = EXCLUDED.value`,
      [`logo_${kind}`, JSON.stringify({ mime: 'image/png', data: buf.toString('base64'), v })],
    );
    const plain = await paintOps(await pdfOf(id));
    const problems = [];
    let v = Date.now();
    for (const [name, buf] of [
      ['zlib checksum wrong', makePng({ color: 6, badAdler: true })],
      ['palette 4-bit + tRNS (pdfkit cannot decode)', makePng({ color: 3, depth: 4, plte: PAL4, trns: [0, 255, 255, 255] })],
      ['interlaced grey 1-bit', makePng({ color: 0, depth: 1, interlace: 1 })],
    ]) {
      v += 1;
      await store('watermark', buf, v);
      await store('invoice', buf, v);
      await save({ ...WM, type: 'image', text: '' }).catch(() => {});
      await db.query(`INSERT INTO settings (key, value) VALUES ('watermark', $1::jsonb) ON CONFLICT (key) DO UPDATE SET value = EXCLUDED.value`, [JSON.stringify({ ...WM, type: 'image' })]);
      for (const layout of ['compact', 'classic']) {
        expectStatus(await admin.put('/settings/print', { layout }), 200, layout);
        let res;
        try {
          res = await admin.get(`/invoices/${id}/pdf`);
        } catch (e) {
          problems.push(`${name} ${layout}: request failed (${e.cause?.code || e.message})`);
          if (!alive()) { await startProc(); admin = await new Api(BASE).login(ADMIN.email, ADMIN.password); }
          continue;
        }
        if (res.status !== 200) { problems.push(`${name} ${layout}: ${res.status}`); continue; }
        const ops = await paintOps(Buffer.from(await res.res.arrayBuffer()));
        if (ops.some((p) => faint(p).length)) problems.push(`${name} ${layout}: watermark drawn`);
        if (layout === 'compact' && ops[0].imgs.length !== plain[0].imgs.length) problems.push(`${name}: page 1 has ${ops[0].imgs.length} images, default logo only expected ${plain[0].imgs.length}`);
        if (!ops[0].imgs.length) problems.push(`${name} ${layout}: no logo at all`);
      }
      if (!alive()) problems.push(`${name}: server died`);
    }
    expectStatus(await admin.put('/settings/print', { layout: 'compact' }), 200, 'compact');
    assert.match(log, /image left out of PDFs/, 'logged');
    await admin.del('/settings/logo/watermark');
    await admin.del('/settings/logo/invoice');
    await save(OFF);
    assert.deepEqual(problems, []);
  });

  test('the emailed invoice still goes out when a stored picture is damaged', async () => {
    const i5 = await inv(5);
    await db.query(
      `INSERT INTO settings (key, value) VALUES ('logo_watermark', $1::jsonb) ON CONFLICT (key) DO UPDATE SET value = EXCLUDED.value`,
      [JSON.stringify({ mime: 'image/png', data: makePng({ color: 6, badAdler: true }).toString('base64'), v: Date.now() + 999 })],
    );
    await db.query(`INSERT INTO settings (key, value) VALUES ('watermark', $1::jsonb) ON CONFLICT (key) DO UPDATE SET value = EXCLUDED.value`, [JSON.stringify({ ...WM, type: 'image' })]);
    try {
      const before = smtp.mails.length;
      expectStatus(await admin.post(`/invoices/${i5.id}/email`, { to: 'buyer@test.local' }), 200, 'email');
      assert.equal(smtp.mails.length, before + 1);
      assert.ok(alive());
    } finally {
      await admin.del('/settings/logo/watermark');
      await save(OFF);
    }
  });

  test('the dashboard logo is not limited by the PDF check (WebP and > 3000 px still accepted)', async () => {
    const webp = Buffer.concat([Buffer.from('RIFF'), Buffer.alloc(4), Buffer.from('WEBPVP8 '), Buffer.alloc(20)]);
    assert.equal((await uploadTo('dashboard', webp)).status, 200);
    assert.equal((await uploadTo('dashboard', makePng({ color: 2, w: 3200, h: 2 }))).status, 200);
    await admin.del('/settings/logo/dashboard');
  });

  test('pixel data that inflates far beyond the picture (a zlib bomb) is refused quickly, and left out if already stored', async () => {
    // 16 × 16 picture, then 150 MB of zeros in the same zlib stream: about 150 KB to upload
    const bomb = makePng({ color: 6, w: 16, h: 16, rawTail: Buffer.alloc(150 * 1024 * 1024) });
    const t0 = Date.now();
    const r = await upload(bomb);
    const tUp = Date.now() - t0;
    assert.equal(r.status, 422);
    assert.match((await r.json()).message, /could not be read/);
    assert.ok(tUp < 1000, `upload check took ${tUp} ms`);
    // a little trailing data (under the slack) is still fine
    assert.equal((await upload(makePng({ color: 6, w: 16, h: 16, rawTail: Buffer.alloc(500) }))).status, 200);
    // stored before the check: left out, and the PDF stays quick
    await db.query(
      `INSERT INTO settings (key, value) VALUES ('logo_watermark', $1::jsonb) ON CONFLICT (key) DO UPDATE SET value = EXCLUDED.value`,
      [JSON.stringify({ mime: 'image/png', data: bomb.toString('base64'), v: Date.now() + 11 })],
    );
    await db.query(`INSERT INTO settings (key, value) VALUES ('watermark', $1::jsonb) ON CONFLICT (key) DO UPDATE SET value = EXCLUDED.value`, [JSON.stringify({ ...WM, type: 'image' })]);
    try {
      const id = (await inv(5)).id;
      await pdfOf(id); // the first one checks the stored picture
      const t1 = Date.now();
      const ops = await paintOps(await pdfOf(id));
      const tPdf = Date.now() - t1;
      assert.equal(faint(ops[0]).length, 0, 'left out');
      assert.ok(tPdf < 1000, `PDF took ${tPdf} ms`);
    } finally {
      await admin.del('/settings/logo/watermark');
      await save(OFF);
    }
  });

});

// ------------------------------------------------------------------------------------------------
describe('round 2: text rules', () => {
  test('short words are capped in height but stay centred and as wide as the cap allows', async () => {
    const id = (await inv(5)).id;
    const problems = [];
    for (const text of ['PAID', 'COPY', 'I']) {
      for (const size of [60, 100]) {
        for (const angle of [0, -35]) {
          await save({ ...WM, text, size, angle });
          const [p] = await textItems(await pdfOf(id));
          const m = p.items.filter((it) => it.s === text).sort((a, b) => b.size - a.size)[0];
          if (!m) { problems.push(`${text} ${size}% ${angle}°: not found`); continue; }
          if (m.size > p.h * 0.18 + 0.5) problems.push(`${text} ${size}%: font ${m.size.toFixed(0)} pt over the cap`);
          const rad = (m.angle * Math.PI) / 180;
          const up = 0.36 * m.size;
          const cx = m.x + (Math.cos(rad) * m.width) / 2 - Math.sin(rad) * up;
          const cy = m.y + (Math.sin(rad) * m.width) / 2 + Math.cos(rad) * up;
          const off = Math.hypot(cx - p.w / 2, cy - p.h / 2);
          if (off > 8) problems.push(`${text} ${size}% ${angle}°: ${(m.width / p.w * 100).toFixed(0)}% wide, centre ${off.toFixed(0)} pt from the page centre (${(cx - p.w / 2).toFixed(0)}, ${(cy - p.h / 2).toFixed(0)})`);
        }
      }
    }
    await save(OFF);
    assert.deepEqual(problems, []);
  });

  test('text the PDF font cannot draw (emoji, CJK) is refused with the characters named; other scripts and symbols pass', async () => {
    for (const [t, chars] of [['PAID ✅ 🚚', ['✅', '🚚']], ['发票 PAID', ['发', '票']], ['👍🏽 OK', ['👍']]]) {
      const r = await put({ ...WM, text: t });
      assert.equal(r.status, 422, t);
      for (const c of chars) assert.ok(r.message.includes(c), `${t}: ${r.message}`);
      assert.equal(r.body.errors.text, r.message);
    }
    // also when off (nothing printed yet, but it would be later)
    assert.equal((await put({ ...OFF, text: 'DRAFT 🚚' })).status, 422);
    for (const t of ['Ελληνικά', 'Кириллица', 'ÀÉÎÕÜ ß ø', 'שלום', 'مرحبا', '✓ ★ € © ® ™ № °', 'Café — «x» “y”']) {
      expectStatus(await put({ ...WM, text: t }), 200, t);
    }
    await save(OFF);
  });

  test('an emoji with a variation selector (✔️ as phones type it) gets a readable message', async () => {
    const r = await put({ ...WM, text: '✔️ PAID' });
    if (r.status === 200) {
      // accepted: it must then print without an empty box (the selector draws nothing)
      const [p] = await paintOps(await pdfOf((await inv(5)).id));
      const t = p.texts.filter((x) => x.alpha < 1).map((x) => x.s).join('');
      assert.match(t, /PAID/);
    } else {
      assert.equal(r.status, 422);
      // every character named in the message must be visible (not just an invisible selector)
      const named = r.message.replace(/^The PDF can't print /, '').replace(/ \(no such letter.*$/, '').split(' ').filter(Boolean);
      assert.ok(named.every((c) => /\S/u.test(c) && !/^[︀-️‍]+$/u.test(c)), `message names an invisible character: ${JSON.stringify(r.message)} (${named.map((c) => `U+${c.codePointAt(0).toString(16).toUpperCase()}`).join(' ')})`);
    }
    await save(OFF);
  });

  test('applyTo is returned without repeats, in a fixed order', async () => {
    const r = await save({ ...WM, applyTo: ['quotation', 'invoice', 'quotation', 'invoice'] });
    assert.deepEqual(r.data.applyTo, ['invoice', 'quotation']);
    const row = (await db.query(`SELECT value FROM settings WHERE key = 'watermark'`)).rows[0].value;
    assert.deepEqual(row.applyTo, ['invoice', 'quotation']);
    await save(OFF);
  });
});

// ================================================================================================
// Round 3: the png-js replay, JPEG edge cases, centring everywhere
// ================================================================================================
describe('round 3', () => {
  test('interlaced PNGs 1–12 px (RGBA and palette + tRNS, real pixel data): refused only where pdfkit would misread; every accepted one prints', async () => {
    const problems = [];
    const id = (await inv(5)).id;
    const accepted = [];
    for (const [label, opts] of [['RGBA', { color: 6, depth: 8 }], ['palette+tRNS', { color: 3, depth: 8, plte: PAL4, trns: [0, 128, 255, 60] }], ['grey 16-bit', { color: 0, depth: 16 }]]) {
      for (let w = 1; w <= 12; w++) {
        for (let h = 1; h <= 12; h++) {
          const up = await guarded(() => upload(makePng({ ...opts, interlace: 1, w, h })));
          if (!up.r) { problems.push(`${label} ${w}×${h}: upload failed (${up.error})`); continue; }
          const body = await up.r.json().catch(() => ({}));
          const want = w >= 5 || (w === 1 && h === 1);
          if (want && up.r.status !== 200) problems.push(`${label} ${w}×${h}: refused (${body.message})`);
          if (!want && (up.r.status !== 422 || !/not interlaced/.test(body.message || ''))) problems.push(`${label} ${w}×${h}: ${up.r.status} ${body.message}`);
          if (want && up.r.status === 200 && (h === 1 || h === 7 || h === 12 || w === 1)) accepted.push([label, opts, w, h]);
        }
      }
    }
    for (const [label, opts, w, h] of accepted) {
      await upload(makePng({ ...opts, interlace: 1, w, h }));
      await save({ ...WM, type: 'image', text: '', opacity: 0.2 });
      const got = await guarded(() => admin.get(`/invoices/${id}/pdf`));
      if (!got.r) { problems.push(`${label} ${w}×${h}: PDF request failed (${got.error})${got.died ? ' and the SERVER DIED' : ''}`); continue; }
      if (got.r.status !== 200) { problems.push(`${label} ${w}×${h}: PDF ${got.r.status}`); continue; }
      const [p] = await paintOps(Buffer.from(await got.r.res.arrayBuffer()));
      if (faint(p).length !== 1) problems.push(`${label} ${w}×${h}: ${faint(p).length} watermark images`);
    }
    await save(OFF);
    await admin.del('/settings/logo/watermark');
    assert.ok(alive());
    assert.deepEqual(problems, []);
  });

  test('JPEG EXIF orientations 1–8 (and broken EXIF): drawn upright, centred, inside the page', async () => {
    const id = (await inv(5)).id;
    const c = ycc([40, 90, 220]);
    const broken = (fn) => { const j = Buffer.from(makeJpeg({ samples: c, orientation: 6, w: 120, h: 40 })); fn(j); return j; };
    const problems = [];
    const cases = [
      ...[1, 2, 3, 4, 5, 6, 7, 8].map((o) => [`orientation ${o}`, makeJpeg({ samples: c, orientation: o, w: 120, h: 40 }), o > 4]),
      ['orientation 9 (invalid)', makeJpeg({ samples: c, orientation: 9, w: 120, h: 40 }), false],
      ['EXIF IFD offset past the end', broken((j) => j.writeUInt32BE(0x7fffffff, 12 + 4)), false],
      ['EXIF bad byte order', broken((j) => j.write('XX', 12, 'latin1')), false],
      ['1 × 1', makeJpeg({ samples: c, w: 1, h: 1 }), false],
    ];
    for (const [name, buf, portrait] of cases) {
      const r = await upload(buf);
      if (r.status !== 200) { problems.push(`${name}: ${r.status}`); continue; }
      await save({ ...WM, type: 'image', text: '', opacity: 0.2 });
      const [p] = await paintOps(await pdfOf(id));
      const m = faint(p);
      if (m.length !== 1) { problems.push(`${name}: ${m.length} images`); continue; }
      const bw = m[0].x1 - m[0].x0;
      const bh = m[0].y1 - m[0].y0;
      if (name !== '1 × 1' && (bh > bw) !== portrait) problems.push(`${name}: drawn ${bw.toFixed(0)}×${bh.toFixed(0)}`);
      if (Math.abs((m[0].x0 + m[0].x1) / 2 - p.w / 2) > 1 || Math.abs((m[0].y0 + m[0].y1) / 2 - p.h / 2) > 1) problems.push(`${name}: not centred`);
      if (m[0].x0 < -1 || m[0].y0 < -1 || m[0].x1 > p.w + 1 || m[0].y1 > p.h + 1) problems.push(`${name}: off the page`);
    }
    await save(OFF);
    await admin.del('/settings/logo/watermark');
    assert.deepEqual(problems, []);
  });

  test('text centred, sized and on the page at every angle and size (10–100 %), short and long words', async () => {
    const id = (await inv(5)).id;
    const problems = [];
    for (const text of ['I', 'PAID', 'DRAFT', 'ACME DISTRIBUTORS', 'Кириллица', 'W'.repeat(60)]) {
      for (const angle of [0, -35, -45]) {
        for (let size = 10; size <= 100; size += 10) {
          await save({ ...WM, text, size, angle });
          const [p] = await textItems(await pdfOf(id));
          const m = p.items.filter((it) => it.s === text).sort((a, b) => b.size - a.size)[0];
          const tag = `${text.slice(0, 10)} ${size}% ${angle}°`;
          if (!m) { problems.push(`${tag}: not found`); continue; }
          const rad = (m.angle * Math.PI) / 180;
          const up = 0.36 * m.size;
          const cx = m.x + (Math.cos(rad) * m.width) / 2 - Math.sin(rad) * up;
          const cy = m.y + (Math.sin(rad) * m.width) / 2 + Math.cos(rad) * up;
          if (Math.hypot(cx - p.w / 2, cy - p.h / 2) > 3 + 0.06 * m.size) problems.push(`${tag}: centre off by (${(cx - p.w / 2).toFixed(0)}, ${(cy - p.h / 2).toFixed(0)}) pt`);
          const capped = m.size > p.h * 0.18 - 0.5;
          if (m.size > p.h * 0.18 + 0.5) problems.push(`${tag}: font over the cap`);
          if (!capped && Math.abs(m.width / p.w - size / 100) > 0.01) problems.push(`${tag}: ${(m.width / p.w * 100).toFixed(1)}% wide`);
          if (Math.abs(m.angle + angle) > 0.5) problems.push(`${tag}: angle ${m.angle.toFixed(1)}`);
          const ux = [Math.cos(rad), Math.sin(rad)];
          const uy = [-Math.sin(rad), Math.cos(rad)];
          for (const [a, b] of [[0, -0.24 * m.size], [m.width, -0.24 * m.size], [0, 0.76 * m.size], [m.width, 0.76 * m.size]]) {
            const x = m.x + ux[0] * a + uy[0] * b;
            const y = m.y + ux[1] * a + uy[1] * b;
            if (x < -1 || x > p.w + 1 || y < -1 || y > p.h + 1) { problems.push(`${tag}: off the page at ${x.toFixed(0)},${y.toFixed(0)}`); break; }
          }
        }
      }
    }
    await save(OFF);
    assert.deepEqual(problems, []);
  });

  test('RTL text with two or more words (Hebrew): the PDF keeps the space between the words and the word order', async () => {
    const id = (await inv(5)).id;
    const problems = [];
    // what pdfkit's shaper (fontkit) gives for the whole line, left to right, is the right visual order
    for (const [text, visual] of [['שלום עולם', 'םלוע םולש'], ['שלום עולם טוב', 'בוט םלוע םולש']]) {
      await save({ ...WM, text, size: 80, angle: 0 });
      const [p] = await paintOps(await pdfOf(id));
      const drawn = p.texts.filter((x) => x.alpha < 1).map((x) => x.s).join('');
      if (drawn !== visual) problems.push(`"${text}" drawn left to right as "${drawn}", expected "${visual}"`);
    }
    await save(OFF);
    assert.deepEqual(problems, []);
  });
});
