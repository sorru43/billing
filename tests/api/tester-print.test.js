// Independent QA: Module 7, compact wholesale invoice print (server PDF side, settings, email / archive PDF).
// Own server with a fake SMTP server and an archive address, database billing_autotest_qa_print, port 3786.
import { test, before, after, describe } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import net from 'node:net';
import zlib from 'node:zlib';
import os from 'node:os';
import path from 'node:path';
import { spawn, execFileSync } from 'node:child_process';
import { createRequire } from 'node:module';
import { getDocument, VerbosityLevel } from 'pdfjs-dist/legacy/build/pdf.mjs';
import { ROOT, Api, ADMIN, ADMIN_URL, expectStatus, today, daysAgo, slotted } from '../lib/harness.js';
import * as fx from '../lib/fixtures.js';
import { pdfPages, pageCount } from '../lib/pdf.js';

const pg = createRequire(path.join(ROOT, 'server', 'package.json'))('pg');
const { name: DB, port: PORT } = slotted('billing_autotest_qa_print', 3786);
const BASE = `http://127.0.0.1:${PORT}`;
const ARCHIVE = 'qa-archive@test.local';
const dbUrl = ADMIN_URL.replace(/\/[^/]*$/, `/${DB}`);
const OUT = process.env.QA_PDF_DIR || path.join(os.tmpdir(), 'billing-qa-print');
fs.mkdirSync(OUT, { recursive: true });
const save = (name, buf) => fs.writeFileSync(path.join(OUT, `${name}.pdf`), buf);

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

// A base64 attachment (by file-name pattern) of a raw MIME message, as a Buffer.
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
const P = {}; // products
let cat;
let brand;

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
  proc.kill();
  await new Promise((r) => (proc.exitCode != null ? r() : proc.once('exit', r)));
  proc = null;
}

const LONG = 'Swisher Sweets Cigarillos Grape 2 for 99c Pouch Display Box of 30 Pouches Extra Long Name That Goes On';
before(async () => {
  smtp = await fakeSmtp();
  await adminSql(`DROP DATABASE IF EXISTS ${DB} WITH (FORCE)`);
  await adminSql(`CREATE DATABASE ${DB}`);
  execFileSync(process.execPath, [path.join(ROOT, 'server', 'src', 'migrate.js')], { cwd: path.join(ROOT, 'tests'), env: ENV(), stdio: 'pipe' });
  await startProc();
  db = new pg.Pool({ connectionString: dbUrl, max: 3 });
  admin = await new Api(BASE).login(ADMIN.email, ADMIN.password);
  cat = await fx.category(admin, 'QA Tobacco Cat');
  brand = expectStatus(await admin.post('/brands', { name: 'QA Brand Co' }), 201, 'brand').data;
  const mk = async (key, name, barcode, { price = 5, withBrand = false } = {}) => {
    const r = await admin.post('/products', {
      // no cost: these invoices are about print, and any price is then at or above the minimum price
      name, cost: 0, selling_price: price, top_customer_price: price, jobber_price: price, quantity: 10000000,
      category_id: cat.id, brand_id: withBrand ? brand.id : null, barcode,
    });
    P[key] = expectStatus(r, 201, `product ${key}`).data;
  };
  await mk('long', LONG, '810000001000', { withBrand: true });
  await mk('a', 'Backwoods Honey Berry 5pk', '810000001001');
  await mk('b', 'Bic Classic Lighters 50ct Tray', '810000001002');
  await mk('c', 'Raw Classic King Size Slim', '810000001003');
  await mk('ean13', 'EAN-13 Product', '4006381333931');
  await mk('gtin14', 'GTIN-14 Case', '10012345678902');
  await mk('uni', 'Café Crème Brûlée Ñandú «Größe» 5″ & <b>x</b> "quoted" \'single\'', '810000001004');
  await mk('nocode', 'No Barcode Product', '');
});

after(async () => {
  await db?.end();
  await stopProc();
  smtp?.server.close();
  await adminSql(`DROP DATABASE IF EXISTS ${DB} WITH (FORCE)`);
});

// ---- helpers
const pdfOf = async (id, who = admin) => {
  const r = await who.get(`/invoices/${id}/pdf`);
  assert.equal(r.status, 200, `pdf: ${r.status} ${r.message || ''}`);
  assert.match(r.headers.get('content-type'), /application\/pdf/);
  return Buffer.from(await r.res.arrayBuffer());
};

// Text items with positions, per page (pdf points, y from the bottom).
async function pdfItems(buffer) {
  const doc = await getDocument({ data: new Uint8Array(buffer), verbosity: VerbosityLevel.ERRORS, disableFontFace: true, useSystemFonts: false }).promise;
  const pages = [];
  for (let n = 1; n <= doc.numPages; n++) {
    const page = await doc.getPage(n);
    const [x0, y0, x1, y1] = page.view;
    const { items } = await page.getTextContent();
    pages.push({
      w: x1 - x0, h: y1 - y0,
      items: items.filter((i) => i.str && i.str.trim()).map((i) => ({ s: i.str, x: i.transform[4], y: i.transform[5], w: i.width, h: i.height || Math.abs(i.transform[3]) })),
    });
  }
  await doc.destroy();
  return pages;
}

const PLAIN_CYCLE = ['a', 'b', 'c', 'long'];
// n lines cycling products; discount / tax on some lines; free extra fields.
async function invoiceOf(n, { customer, walkIn = 'QA Walk-in', address = '', phone = '', email = '', dueDate, discount = false, tax = false, payment, notes = '', cycle = PLAIN_CYCLE, line } = {}) {
  const items = Array.from({ length: n }, (_, i) => ({
    productId: P[cycle[i % cycle.length]].id, quantity: 1 + (i % 9), rate: 2.5 + (i % 5),
    ...(discount && i % 4 === 0 ? { discount: 1 } : {}), ...(tax && i % 3 === 0 ? { taxRate: 6.625 } : {}),
    ...(line ? line(i) : {}),
  }));
  const body = {
    invoiceDate: today(), customerName: customer ? customer.name : walkIn, customerId: customer?.id || null,
    customerAddress: customer?.address ?? address, customerPhone: customer?.phone ?? phone, customerEmail: customer?.email ?? email,
    priceLevel: 'selling', items, payment: payment || { isNotPaid: true }, notes, ...(dueDate ? { dueDate } : {}),
  };
  return expectStatus(await admin.post('/invoices', body), 201, 'invoice').data;
}

// A row line as pdfPages rebuilds it: "# code description qty price [disc] [tax] amount".
const ROW = /^(\d{1,3}) (\S+) (.+?) ([\d,]+) ([\d,]+\.\d\d)(?: ([\d,]+\.\d\d))*$/;
const rowsOf = (p) => p.lines.filter((l) => ROW.test(l));

// The layout checks that must hold for every compact PDF.
function structure(pages, inv, n, { cols = /# Item Code Description Qty Unit Price/ } = {}) {
  const problems = [];
  const seen = [];
  pages.forEach((p, i) => {
    const last = i === pages.length - 1;
    const rows = rowsOf(p);
    if (!new RegExp(`Page ${i + 1} of ${pages.length}`).test(p.text)) problems.push(`page ${i + 1}: no "Page ${i + 1} of ${pages.length}"`);
    if (!new RegExp(`Invoice ${inv.invoiceNumber}`).test(p.text)) problems.push(`page ${i + 1}: no slim line`);
    if (rows.length && !cols.test(p.text)) problems.push(`page ${i + 1}: no column header`);
    if (/Balance Due/.test(p.text) !== last) problems.push(`page ${i + 1}: totals ${last ? 'missing on' : 'on a non-'}last page`);
    if (/Continued on next page/.test(p.text) === last) problems.push(`page ${i + 1}: "Continued" ${last ? 'on the last page' : 'missing'}`);
    if (!last && rows.length < 30) problems.push(`page ${i + 1}: only ${rows.length} lines on a non-last page`);
    if (p.lines.length < 3) problems.push(`page ${i + 1}: (nearly) blank page`);
    if (last && !rows.length) problems.push(`page ${i + 1}: the totals are alone on the last page`);
    seen.push(...rows.map((l) => Number(l.match(ROW)[1])));
  });
  const want = Array.from({ length: n }, (_, i) => i + 1);
  if (JSON.stringify(seen) !== JSON.stringify(want)) problems.push(`lines printed: ${seen.length} (want ${n}); first diff at ${seen.findIndex((v, i) => v !== want[i])}`);
  return problems;
}

// Nothing is drawn (text-wise) outside the sheet or inside its 8 mm edge.
function offPage(itemsPages) {
  const bad = [];
  const edge = 8 * 72 / 25.4 - 0.6;
  itemsPages.forEach((p, i) => {
    for (const it of p.items) {
      if (it.x < edge || it.x + it.w > p.w - edge + 0.01 || it.y < edge - 3 || it.y + it.h > p.h - edge + 2) bad.push(`page ${i + 1}: "${it.s.slice(0, 40)}" at x=${it.x.toFixed(1)}..${(it.x + it.w).toFixed(1)} y=${it.y.toFixed(1)}`);
    }
  });
  return bad;
}

// Text items that overlap one another on a page (two strings drawn on top of each other).
function overlaps(itemsPages) {
  const bad = [];
  itemsPages.forEach((p, n) => {
    const its = p.items;
    for (let i = 0; i < its.length; i++) {
      for (let j = i + 1; j < its.length; j++) {
        const a = its[i];
        const b = its[j];
        const ox = Math.min(a.x + a.w, b.x + b.w) - Math.max(a.x, b.x);
        const oy = Math.min(a.y + a.h * 0.75, b.y + b.h * 0.75) - Math.max(a.y, b.y);
        if (ox > 1 && oy > 1.5) bad.push(`page ${n + 1}: "${a.s.slice(0, 30)}" / "${b.s.slice(0, 30)}"`);
      }
    }
  });
  return bad;
}

const money = (s) => Number(String(s).replace(/[^\d.]/g, ''));
const totalsOf = (text) => {
  const get = (re) => { const m = text.match(re); return m ? money(m[1]) : null; };
  return {
    subtotal: get(/Subtotal \$([\d,]+\.\d\d)/),
    discount: get(/Discount −\$([\d,]+\.\d\d)/),
    tax: get(/(?:^|\s)Tax \$([\d,]+\.\d\d)/m),
    total: get(/(?:^|\s)Total \$([\d,]+\.\d\d)/m),
    paid: get(/Paid \(cleared\) \$([\d,]+\.\d\d)/),
    balance: get(/Balance Due \$([\d,]+\.\d\d)/),
    status: (text.match(/Status: (\w+)/) || [])[1] || null,
  };
};

let custN = 0;
async function richCustomer(extra = {}) {
  return expectStatus(await admin.post('/customers', {
    name: `QA Rich Buyer ${Date.now().toString(36)}`, company: 'Rich Buyer Holdings LLC', taxNumber: 'TX-998877',
    address: '1200 Industrial Parkway Unit 14\nBuilding C Loading Dock 3\nNewark NJ 07102', phone: '555-0100', email: `buyer${++custN}@test.local`, ...extra,
  }), 201, 'rich customer').data;
}
async function withCompany(patch, fn) {
  const company = (await admin.get('/settings/company')).data;
  expectStatus(await admin.put('/settings/company', { ...company, ...patch }), 200, 'company');
  try { return await fn(); } finally { expectStatus(await admin.put('/settings/company', company), 200, 'company restore'); }
}
async function withPrint(s, fn) {
  expectStatus(await admin.put('/settings/print', { layout: 'compact', ...s }), 200, 'print settings');
  try { return await fn(); } finally { expectStatus(await admin.put('/settings/print', { layout: 'compact' }), 200, 'print reset'); }
}
const RICH_COMPANY = {
  companyName: 'QA Wholesale Distribution Company Inc', address: '77 Commerce Way Suite 400\nWarehouse District\nEdison NJ 08817',
  phone: '732-555-0123', email: 'sales@qa-wholesale.test', taxNumber: 'NJ-1234567890',
};

// ------------------------------------------------------------------------------------------------
describe('page budget at the boundaries', () => {
  const NS = [30, 35, 36, 37, 38, 39, 40, 50, 51, 52, 87, 88, 89, 100, 150, 200];

  test('plain walk-in header: structure holds and page counts at every boundary', async (t) => {
    const report = [];
    const problems = [];
    for (const n of NS) {
      const inv = await invoiceOf(n);
      const buf = await pdfOf(inv.id);
      const pages = await pdfPages(buf);
      assert.equal(pageCount(buf), pages.length);
      report.push(`${n}:${pages.length}p[${pages.map((p) => rowsOf(p).length).join(',')}]`);
      for (const p of structure(pages, inv, n)) problems.push(`${n} lines: ${p}`);
      if (n === 30 && pages.length !== 1) problems.push(`30 lines → ${pages.length} pages`);
      if (n === 100 && pages.length > 3) problems.push(`100 lines → ${pages.length} pages`);
      if (n === 200) save('qa-200-plain', buf);
    }
    t.diagnostic(report.join(' '));
    assert.deepEqual(problems, []);
  });

  test('rich header (company + customer details, due date) with discount and tax: structure and budget', async (t) => {
    await withCompany(RICH_COMPANY, async () => {
      const c = await richCustomer();
      const report = [];
      const problems = [];
      for (const n of NS) {
        const inv = await invoiceOf(n, { customer: c, discount: true, tax: true, dueDate: daysAgo(-30) });
        const buf = await pdfOf(inv.id);
        const pages = await pdfPages(buf);
        report.push(`${n}:${pages.length}p[${pages.map((p) => rowsOf(p).length).join(',')}]`);
        for (const p of structure(pages, inv, n, { cols: /# Item Code Description Qty Unit Price Disc Tax Amount/ })) problems.push(`${n} lines: ${p}`);
        if (n === 30 && pages.length !== 1) problems.push(`30 lines → ${pages.length} pages`);
        if (n === 100 && pages.length > 3) problems.push(`100 lines → ${pages.length} pages`);
        const items = await pdfItems(buf);
        for (const b of offPage(items)) problems.push(`${n} lines: off the page: ${b}`);
        if (n === 30) save('qa-30-rich', buf);
        if (n === 37 || n === 38) save(`qa-${n}-rich`, buf);
      }
      t.diagnostic(report.join(' '));
      assert.deepEqual(problems, []);
    });
  });

  test('30 lines, rich header, a part payment, a pending cheque and short notes + terms still fit on one page', async (t) => {
    await withCompany(RICH_COMPANY, async () => {
      await withPrint({ terms: 'Payment due within 30 days. Goods remain our property until paid in full.' }, async () => {
        const c = await richCustomer();
        const inv = await invoiceOf(30, {
          customer: c, discount: true, tax: true, dueDate: daysAgo(-30), notes: 'Deliver to dock 3.\nCall before arriving.',
          payment: { cash: 20, check: 30, checkNumber: '100234' },
        });
        const buf = await pdfOf(inv.id);
        save('qa-30-rich-paid-pending', buf);
        const pages = await pdfPages(buf);
        t.diagnostic(`pages ${pages.length}, rows ${pages.map((p) => rowsOf(p).length)}`);
        assert.equal(pages.length, 1, `30 lines → ${pages.length} pages (totals pushed off page 1)`);
      });
    });
  });

  test('30 lines with a full header, discount/tax and 3 pending payments (cheque, wire, ACH) fit on one page (round-1 bug)', async (t) => {
    await withCompany(RICH_COMPANY, async () => {
      const c = await richCustomer();
      const inv = await invoiceOf(30, {
        customer: c, discount: true, tax: true, dueDate: daysAgo(-30), notes: 'Deliver to dock 3.',
        payment: { cash: 10, check: 10, checkNumber: '7001', wire: 10, wireReference: 'W-1', ach: 10, achReference: 'A-1' },
      });
      const buf = await pdfOf(inv.id);
      const pages = await pdfPages(buf);
      t.diagnostic(`pages ${pages.length}, rows ${pages.map((p) => rowsOf(p).length)}`);
      assert.equal(pages.length, 1, `30 lines → ${pages.length} pages`);
      assert.deepEqual(structure(pages, inv, 30, { cols: /Disc Tax Amount/ }), []);
    });
  });

  test('30 lines with a full header and 6 lines of notes + 3 lines of terms fit on one page (round-1 bug)', async (t) => {
    await withCompany(RICH_COMPANY, async () => {
      await withPrint({ terms: 'Payment due within 30 days.\nGoods remain our property until paid in full.\nReturns within 7 days with receipt.' }, async () => {
        const c = await richCustomer();
        const notes = ['Deliver to dock 3.', 'Call 555-0100 before arriving.', 'Pallets shrink-wrapped.', 'No deliveries after 4 pm.', 'Ask for Maria at receiving.', 'PO #44120'].join('\n');
        const inv = await invoiceOf(30, { customer: c, dueDate: daysAgo(-30), notes });
        const buf = await pdfOf(inv.id);
        save('qa-30-rich-notes-terms', buf);
        const pages = await pdfPages(buf);
        t.diagnostic(`pages ${pages.length}, rows ${pages.map((p) => rowsOf(p).length)}`);
        assert.equal(pages.length, 1, `30 lines → ${pages.length} pages`);
      });
    });
  });

  test('the totals never land alone on a page: up to 3 lines go over with them (34-46 lines, notes)', async (t) => {
    const report = [];
    const problems = [];
    for (let n = 34; n <= 46; n++) {
      const inv = await invoiceOf(n, { notes: 'Note line one.\nNote line two.\nNote line three.' });
      const pages = await pdfPages(await pdfOf(inv.id));
      report.push(`${n}:[${pages.map((p) => rowsOf(p).length)}]`);
      for (const p of structure(pages, inv, n)) problems.push(`${n} lines: ${p}`);
      if (pages.length > 1 && rowsOf(pages.at(-1)).length > 3) {
        const prev = rowsOf(pages.at(-2)).length;
        if (prev < 40) problems.push(`${n} lines: page ${pages.length - 1} has only ${prev} lines`);
      }
    }
    t.diagnostic(report.join(' '));
    assert.deepEqual(problems, []);
  });
});

// ------------------------------------------------------------------------------------------------
describe('rows: one line each, nothing cut that matters', () => {
  test('long names cut with "…" stay on one line; every row has the same height', async () => {
    const inv = await invoiceOf(12, { cycle: ['long'] });
    const buf = await pdfOf(inv.id);
    const [p] = await pdfPages(buf);
    const rows = rowsOf(p);
    assert.equal(rows.length, 12);
    for (const l of rows) assert.match(l, /Swisher Sweets.*…/);
    assert.ok(!p.lines.some((l) => /Extra Long Name That Goes On/.test(l)), 'the rest of the name is not printed on another line');
    // rows are evenly spaced (5.2 mm)
    const [pi] = await pdfItems(buf);
    const ys = [...new Set(pi.items.filter((i) => /^\d{1,2}$/.test(i.s) && i.x < 60).map((i) => Math.round(i.y * 10) / 10))].sort((a, b) => b - a);
    const gaps = ys.slice(1).map((y, i) => Math.round((ys[i] - y) * 10) / 10);
    assert.ok(gaps.every((g) => Math.abs(g - 5.2 * 72 / 25.4) < 0.3), `row gaps ${gaps}`);
  });

  test('3-digit line numbers (200 lines) print in full', async () => {
    const inv = await invoiceOf(200);
    const pages = await pdfPages(await pdfOf(inv.id));
    const nums = pages.flatMap((p) => rowsOf(p).map((l) => l.match(ROW)[1]));
    assert.ok(nums.includes('100') && nums.includes('200'), 'line 100 and 200 printed');
  });

  test('a 13-digit EAN / 14-digit GTIN item code prints in full (round-1 bug)', async () => {
    const inv = await invoiceOf(2, { cycle: ['ean13', 'gtin14'] });
    const buf = await pdfOf(inv.id);
    save('qa-long-codes', buf);
    const [p] = await pdfPages(buf);
    assert.ok(p.text.includes('4006381333931'), `EAN-13 not printed in full: ${p.lines.find((l) => /^1 /.test(l))}`);
    assert.ok(p.text.includes('10012345678902'), `GTIN-14 not printed in full: ${p.lines.find((l) => /^2 /.test(l))}`);
  });

  test('big but allowed quantities / prices / discount / tax print in full on the rows (round-1 bug)', async () => {
    // quantity up to 1,000,000 is allowed; a $12,000 line discount and a five-figure tax are plausible on a wholesale line
    const inv = await invoiceOf(3, {
      cycle: ['a'],
      line: (i) => [
        { quantity: 250000, rate: 0.5 },
        { quantity: 1000, rate: 1234567.89 },
        { quantity: 2000, rate: 99.99, discount: 12000, taxRate: 7 },
      ][i],
    });
    const buf = await pdfOf(inv.id);
    save('qa-big-numbers', buf);
    const [p] = await pdfPages(buf);
    const full = (await admin.get(`/invoices/${inv.id}`)).data;
    const fmt = (n, d = 2) => Number(n).toLocaleString('en-US', { minimumFractionDigits: d, maximumFractionDigits: d });
    const missing = [];
    const want = [
      ['qty 250,000', fmt(250000, 0)],
      ['price 1,234,567.89', fmt(1234567.89)],
      ['amount', fmt(full.items[1].amount)],
      ['discount 12,000.00', fmt(12000)],
      ['tax', fmt(full.items[2].tax)],
    ];
    const rows = rowsOf(p).join('\n'); // on the item rows, not the totals block
    for (const [what, s] of want) if (!rows.includes(s)) missing.push(`${what} (${s})`);
    assert.deepEqual(missing, [], `not printed in full on the rows: ${missing.join(', ')}\nrows:\n${rows}`);
  });

  test('a line break in a line description prints as a space (round-1 bug)', async () => {
    const inv = await invoiceOf(4, { cycle: ['a'], line: (i) => (i === 0 ? { description: 'Flavour: Honey\nCase of 10\nExpiry 2027' } : {}) });
    const buf = await pdfOf(inv.id);
    save('qa-desc-newline', buf);
    const pages = await pdfPages(buf);
    const items = await pdfItems(buf);
    const ov = overlaps(items);
    const stray = pages[0].lines.filter((l) => /Case of 10|Expiry 2027/.test(l) && !/^1 /.test(l));
    assert.deepEqual({ stray, ov }, { stray: [], ov: [] }, 'the description stays on row 1 (one line), nothing drawn over other rows');
    assert.match(pages[0].text, /Honey Case of 10/, 'the line break becomes a space (as on screen / in the browser print), not nothing');
  });

  test('a product with no barcode prints an empty code cell; unicode and HTML-like characters print as typed', async () => {
    const inv = await invoiceOf(2, { cycle: ['nocode', 'uni'] });
    const [p] = await pdfPages(await pdfOf(inv.id));
    assert.ok(p.lines.some((l) => /^1 No Barcode Product/.test(l)), p.lines.join('\n'));
    assert.match(p.text, /Café Crème Brûlée Ñandú «Größe» 5″ & <b>x<\/b> "quoted" 'si/);
  });

  test('showUnderName category / brand, product without a brand, wrapNames with and without extra', async () => {
    const inv = await invoiceOf(4, { cycle: ['long', 'a'] });
    await withPrint({ showUnderName: 'brand' }, async () => {
      const [p] = await pdfPages(await pdfOf(inv.id));
      const rows = rowsOf(p);
      assert.equal(rows.length, 4);
      assert.ok(rows.filter((l) => l.includes('QA Brand Co')).length === 2, rows.join('\n'));
      assert.ok(rows.filter((l) => /Backwoods/.test(l)).every((l) => !l.includes('QA Brand Co')), 'no brand → nothing next to the name');
    });
    await withPrint({ showUnderName: 'category', wrapNames: true }, async () => {
      const buf = await pdfOf(inv.id);
      save('qa-wrap-category', buf);
      const [p] = await pdfPages(buf);
      assert.equal(p.lines.filter((l) => l.includes('QA Tobacco Cat')).length, 4);
      assert.ok(p.lines.some((l) => /Pouches/.test(l) && !/^\d/.test(l)), 'second line of the long name');
      assert.deepEqual(overlaps(await pdfItems(buf)), []);
    });
    await withPrint({ wrapNames: true }, async () => {
      // a short name with wrapNames on still takes one line
      const short = await invoiceOf(30, { cycle: ['a', 'b'] });
      const pages = await pdfPages(await pdfOf(short.id));
      assert.equal(pages.length, 1, 'short names: 30 lines still on one page with wrapNames on');
    });
  });
});

// ------------------------------------------------------------------------------------------------
describe('header and boxes', () => {
  test('walk-in with no address / phone / email and no due date: no empty lines, no "Due:", no stray "·"', async () => {
    const inv = await invoiceOf(2, { walkIn: 'Bare Walk-in' });
    const [p] = await pdfPages(await pdfOf(inv.id));
    assert.doesNotMatch(p.text, /Due:/);
    assert.doesNotMatch(p.text, /Tax No:/);
    assert.match(p.text, /BILL TO/);
    assert.ok(!p.lines.some((l) => /^·|· *$|· ·/.test(l)), p.lines.join('\n'));
    assert.match(p.text, /Page 1 of 1/);
  });

  test('due date prints; company tax number + customer company / tax number print', async () => {
    await withCompany(RICH_COMPANY, async () => {
      const c = await richCustomer();
      const inv = await invoiceOf(2, { customer: c, dueDate: '2027-01-15' });
      const [p] = await pdfPages(await pdfOf(inv.id));
      assert.match(p.text, /Due: 15 Jan 2027/);
      assert.match(p.text, /Tax No: NJ-1234567890/);
      assert.match(p.text, /Rich Buyer Holdings LLC/);
      assert.match(p.text, /Tax No: TX-998877/);
      assert.match(p.text, /555-0100 · buyer\d+@test\.local/);
      assert.match(p.text, /732-555-0123 · sales@qa-wholesale\.test/);
    });
  });

  test('very long company / customer names and addresses are cut, never off the page or over other text', async () => {
    const longName = 'Very Long Customer Business Name Wholesale Retail Smoke Shop And Convenience Store Number 12345 '.repeat(2).trim().slice(0, 200);
    const c = await richCustomer({ name: longName, company: 'C'.repeat(200), address: `${'Long Street Address '.repeat(20)}\n${'x'.repeat(300)}\nCity`, email: `${'e'.repeat(60)}@test.local` });
    await withCompany({ ...RICH_COMPANY, companyName: 'Company Name '.repeat(15).trim(), address: `${'Addr '.repeat(60)}\nLine 2\nLine 3`, taxNumber: 'T'.repeat(50) }, async () => {
      const inv = await invoiceOf(40, { customer: c, discount: true, tax: true, dueDate: '2027-01-15' });
      const buf = await pdfOf(inv.id);
      save('qa-long-header', buf);
      const items = await pdfItems(buf);
      assert.deepEqual(offPage(items), []);
      assert.deepEqual(overlaps(items), []);
      const pages = await pdfPages(buf);
      // (the slim line is checked on its own below)
      assert.deepEqual(structure(pages, inv, 40, { cols: /Disc Tax Amount/ }).filter((s) => !/slim line/.test(s)), []);
    });
  });

  test('a long company name never pushes the invoice number out of the slim line (round-1 bug)', async () => {
    const name = 'Wise Hustlers Wholesale Distribution and Smoke Shop Supply Company of New Jersey Limited Liability Company';
    await withCompany({ companyName: name }, async () => {
      const inv = await invoiceOf(60);
      const buf = await pdfOf(inv.id);
      save('qa-long-company-slim', buf);
      const pages = await pdfPages(buf);
      const slim = pages.map((p) => p.lines.find((l) => l.startsWith('Wise Hustlers Wholesale'))).filter(Boolean);
      const missing = pages.map((p, i) => (new RegExp(`Invoice ${inv.invoiceNumber}`).test(p.text) ? null : `page ${i + 1}: ${slim[i] || '(no slim line)'}`)).filter(Boolean);
      assert.deepEqual(missing, [], `the invoice number is missing from the slim line (company name ${name.length} chars, max allowed 200)`);
    });
  });

  test('a 4th address line (company and customer) prints (round-1 bug)', async () => {
    const c = await richCustomer({ address: 'Attn: Receiving\n1200 Industrial Parkway\nNewark NJ 07102\nUSA' });
    await withCompany({ ...RICH_COMPANY, address: 'QA Wholesale\n77 Commerce Way\nEdison NJ 08817\nUnited States' }, async () => {
      const inv = await invoiceOf(2, { customer: c });
      const [p] = await pdfPages(await pdfOf(inv.id));
      const missing = [];
      if (!/\bUSA\b/.test(p.text)) missing.push('customer address line 4 "USA"');
      if (!/United States/.test(p.text)) missing.push('company address line 4 "United States"');
      assert.deepEqual(missing, [], 'address lines dropped from the print');
    });
  });

  test('every page names the company, invoice and customer in the slim line; pages 2+ have "Page x of N" top right', async () => {
    const inv = await invoiceOf(120);
    const buf = await pdfOf(inv.id);
    const items = await pdfItems(buf);
    items.forEach((p, i) => {
      const num = p.items.find((it) => it.s.includes(`Page ${i + 1} of ${items.length}`));
      assert.ok(num, `page number on page ${i + 1}`);
      assert.ok(num.x + num.w > p.w - 40, `page number at the right on page ${i + 1}`);
      if (i > 0) assert.ok(num.y > p.h - 40, `page number at the top on page ${i + 1}`);
      const cont = p.items.find((it) => it.s.includes('Continued on next page'));
      if (i < items.length - 1) assert.ok(cont && cont.y < 40, `"Continued" at the bottom of page ${i + 1}`);
    });
  });
});

// ------------------------------------------------------------------------------------------------
describe('notes and terms', () => {
  test('long invoice notes print in full (round-1 bug)', async () => {
    const notes = `${'Delivery instructions: use the rear entrance, ring twice, pallets go to bay four. '.repeat(25)}END-OF-NOTES`;
    assert.ok(notes.length < 5000);
    const inv = await invoiceOf(5, { notes });
    const buf = await pdfOf(inv.id);
    save('qa-long-notes', buf);
    const pages = await pdfPages(buf);
    const all = pages.map((p) => p.text).join('\n');
    assert.match(all, /END-OF-NOTES/, 'the end of the notes is not printed');
  });

  test('terms up to 2000 chars print in full (round-1 bug)', async () => {
    const terms = `${'All goods remain the property of the seller until paid in full. Claims within 48 hours. '.repeat(20).slice(0, 1980)} END-TERMS`;
    assert.ok(terms.length <= 2000);
    await withPrint({ terms }, async () => {
      const inv = await invoiceOf(5);
      const buf = await pdfOf(inv.id);
      save('qa-long-terms', buf);
      const all = (await pdfPages(buf)).map((p) => p.text).join('\n');
      assert.match(all, /END-TERMS/, 'the end of the terms is not printed');
    });
  });

  test('notes with 12 short lines print every line (round-1 bug)', async () => {
    const notes = Array.from({ length: 12 }, (_, i) => `Note line ${i + 1}`).join('\n');
    const inv = await invoiceOf(5, { notes });
    const all = (await pdfPages(await pdfOf(inv.id))).map((p) => p.text).join('\n');
    const missing = Array.from({ length: 12 }, (_, i) => `Note line ${i + 1}`).filter((s) => !new RegExp(`${s}\\b`).test(all));
    assert.deepEqual(missing, []);
  });

  test('terms only on the last page; multi-line terms keep their line breaks', async () => {
    await withPrint({ terms: 'Term one.\nTerm two.\nTerm three.' }, async () => {
      const inv = await invoiceOf(90);
      const pages = await pdfPages(await pdfOf(inv.id));
      pages.forEach((p, i) => assert.equal(/Term one\./.test(p.text), i === pages.length - 1, `terms on page ${i + 1}`));
      const last = pages.at(-1);
      assert.ok(last.lines.some((l) => /Term two\./.test(l) && !/Term one/.test(l)), 'line breaks kept');
    });
  });
});

// ------------------------------------------------------------------------------------------------
describe('money on the print matches the invoice', () => {
  const check = async (inv, extra = {}) => {
    const full = (await admin.get(`/invoices/${inv.id}`)).data;
    const pages = await pdfPages(await pdfOf(inv.id));
    const last = pages.at(-1).text;
    const t = totalsOf(last);
    const due = full.status === 'paid' ? 0 : Math.max(0, Math.round((full.total - full.paidAmount) * 100) / 100);
    assert.equal(t.subtotal, Number(full.subtotal), 'subtotal');
    assert.equal(t.discount, Number(full.discountTotal) > 0 ? Number(full.discountTotal) : null, 'discount');
    assert.equal(t.tax, Number(full.taxTotal) > 0 ? Number(full.taxTotal) : null, 'tax');
    assert.equal(t.total, Number(full.total), 'total');
    assert.equal(t.paid, full.paidAmount > 0 ? Number(full.paidAmount) : null, 'paid');
    assert.equal(t.balance, due, 'balance due');
    assert.equal(t.status, String(full.status).toUpperCase(), 'status');
    const pend = (full.payments || []).filter((p) => p.status === 'pending');
    assert.equal((last.match(/Pending clearance:/g) || []).length, pend.length, 'one pending line each');
    for (const p of pend) assert.ok(last.includes(`$${Number(p.amount).toFixed(2)}`), `pending ${p.amount}`);
    for (const re of extra.has || []) assert.match(last, re);
    return { full, last };
  };

  test('unpaid with discount + tax', async () => {
    await check(await invoiceOf(10, { discount: true, tax: true }));
  });
  test('partly paid in cash (partial)', async () => {
    const inv = await invoiceOf(6, { payment: { cash: 10 } });
    const { full } = await check(inv);
    assert.equal(full.status, 'partial');
  });
  test('paid in full: Balance Due $0.00, status PAID', async () => {
    const amt = (await invoiceOf(1)).total; // size of a 1-line invoice
    const inv = await invoiceOf(1, { payment: { cash: amt } });
    const { full, last } = await check(inv);
    assert.equal(full.status, 'paid');
    assert.match(last, /Balance Due \$0\.00/);
  });
  test('pending ACH + pending cheque + cash: pending listed, not counted as paid', async () => {
    const c = await fx.customer(admin);
    const inv = await invoiceOf(5, { customer: c, payment: { cash: 3, check: 4, checkNumber: 'CHK-77', ach: 5, achReference: 'ACH-QA' } });
    await check(inv, { has: [/Pending clearance: Cheque #CHK-77 \$4\.00/, /Pending clearance: ACH #ACH-QA \$5\.00/, /Paid \(cleared\) \$3\.00/] });
  });
  test('many pending payments (8 cheques) all listed on the totals, nothing off the page', async () => {
    const c = await fx.customer(admin);
    const inv = await invoiceOf(30, { customer: c });
    for (let i = 0; i < 8; i++) {
      expectStatus(await admin.post(`/customers/${c.id}/payments`, { amount: 1 + i, paymentMethod: 'check', reference: `Q-${i}`, invoiceId: inv.id }), 200, 'cheque');
    }
    const buf = await pdfOf(inv.id);
    save('qa-many-pending', buf);
    await check(inv);
    assert.deepEqual(offPage(await pdfItems(buf)), []);
  });
  test('cheque cleared later: counted as paid, no longer pending', async () => {
    const c = await fx.customer(admin);
    const inv = await invoiceOf(2, { customer: c, payment: { check: 5, checkNumber: 'CLR-1' } });
    const full = (await admin.get(`/invoices/${inv.id}`)).data;
    const pay = full.payments.find((p) => p.status === 'pending');
    expectStatus(await admin.post(`/payments/${pay.id}/clear`, {}), 200, 'clear');
    const { last } = await check(inv);
    assert.doesNotMatch(last, /Pending clearance/);
    assert.match(last, /Paid \(cleared\) \$5\.00/);
  });
  test('huge totals print in full in the totals block', async () => {
    const inv = await invoiceOf(2, { cycle: ['a'], line: () => ({ quantity: 1000000, rate: 99999.99 }) });
    const { last } = await check(inv);
    assert.match(last, /Total \$199,999,980,000\.00/);
  });
});

// ------------------------------------------------------------------------------------------------
describe('settings API', () => {
  test('GET /settings/print needs a session; any signed-in user may read it; changes need settings edit', async () => {
    const anon = new Api(BASE);
    assert.equal((await anon.get('/settings/print')).status, 401);
    const noPerms = await fx.staff(admin, BASE, {});
    assert.equal((await noPerms.get('/settings/print')).status, 200, 'a user without any right still reads it (the invoice screen prints with it)');
    const viewer = await fx.staff(admin, BASE, { settings: { view: true } });
    expectStatus(await viewer.put('/settings/print', { layout: 'classic' }), 403, 'settings view only');
    const editor = await fx.staff(admin, BASE, { settings: { view: true, edit: true } });
    expectStatus(await editor.put('/settings/print', { layout: 'compact', terms: 'Editor terms' }), 200, 'settings editor');
    assert.equal((await admin.get('/settings/print')).data.terms, 'Editor terms');
    expectStatus(await admin.put('/settings/print', { layout: 'compact' }), 200, 'reset');
  });

  test('validation', async () => {
    expectStatus(await admin.put('/settings/print', {}), 422, 'no layout');
    expectStatus(await admin.put('/settings/print', { layout: 'COMPACT' }), 422, 'case');
    expectStatus(await admin.put('/settings/print', { layout: 'compact', showUnderName: 'sku' }), 422, 'showUnderName');
    expectStatus(await admin.put('/settings/print', { layout: 'compact', wrapNames: 1 }), 422, 'wrapNames number');
    expectStatus(await admin.put('/settings/print', { layout: 'compact', terms: 123 }), 422, 'terms number');
    expectStatus(await admin.put('/settings/print', { layout: 'compact', terms: 'x'.repeat(2001) }), 422, 'terms 2001');
    const r = expectStatus(await admin.put('/settings/print', { layout: 'classic', wrapNames: true, showUnderName: 'brand', terms: 'x'.repeat(2000) }), 200, 'terms 2000');
    assert.deepEqual(r.data, { layout: 'classic', wrapNames: true, showUnderName: 'brand', terms: 'x'.repeat(2000) });
    assert.deepEqual((await admin.get('/settings/print')).data, r.data, 'saved');
    expectStatus(await admin.put('/settings/print', { layout: 'compact' }), 200, 'reset');
    assert.deepEqual((await admin.get('/settings/print')).data, { layout: 'compact', wrapNames: false, showUnderName: 'none', terms: '' });
  });

  test('a garbage "print" row in the settings table falls back to the defaults (no 500)', async () => {
    const { rows } = await db.query(`SELECT column_name FROM information_schema.columns WHERE table_name = 'settings'`);
    const colsHave = rows.map((r) => r.column_name);
    const valueCol = colsHave.includes('value') ? 'value' : colsHave.find((c) => c !== 'key' && c !== 'updated_at');
    await db.query(`UPDATE settings SET ${valueCol} = $1 WHERE key = 'print'`, [JSON.stringify({ layout: 'weird', wrapNames: 'yes', showUnderName: 5, terms: 7 })]);
    assert.deepEqual((await admin.get('/settings/print')).data, { layout: 'compact', wrapNames: false, showUnderName: 'none', terms: '' });
    const inv = await invoiceOf(2);
    await pdfOf(inv.id);
    expectStatus(await admin.put('/settings/print', { layout: 'compact' }), 200, 'reset');
  });

  test('company tax number: 50 chars OK, 51 refused, trimmed, returned by GET', async () => {
    const company = (await admin.get('/settings/company')).data;
    try {
      expectStatus(await admin.put('/settings/company', { ...company, taxNumber: 'x'.repeat(51) }), 422, '51');
      expectStatus(await admin.put('/settings/company', { ...company, taxNumber: `  ${'y'.repeat(50)}  ` }), 200, '50 padded');
      assert.equal((await admin.get('/settings/company')).data.taxNumber, 'y'.repeat(50));
      assert.equal((await admin.get('/auth/me')).data.company.taxNumber, 'y'.repeat(50), 'the browser copy gets it from /auth/me');
    } finally {
      expectStatus(await admin.put('/settings/company', { ...company, taxNumber: '' }), 200, 'restore');
    }
  });

  test('classic layout: the old PDF, and switching back to compact works at once', async () => {
    const inv = await invoiceOf(40, { notes: 'Classic notes' });
    await withPrint({ layout: 'classic', terms: 'Classic terms', showUnderName: 'category' }, async () => {
      const buf = await pdfOf(inv.id);
      save('qa-classic-40', buf);
      const all = (await pdfPages(buf)).map((p) => p.text).join('\n');
      assert.match(all, /Bill From/);
      assert.match(all, /Invoice Total/);
      assert.match(all, /Classic notes/);
      assert.doesNotMatch(all, /Item Code|Page 1 of|Continued on next page/);
    });
    const all = (await pdfPages(await pdfOf(inv.id))).map((p) => p.text).join('\n');
    assert.match(all, /Item Code/);
    assert.match(all, /Page 1 of/);
  });
});

// ------------------------------------------------------------------------------------------------
describe('GET /invoices/:id extras', () => {
  test('walk-in: empty customerCompany / customerTaxNumber; lines carry category and brand ("" when none)', async () => {
    const inv = await invoiceOf(2, { cycle: ['long', 'a'] });
    const full = (await admin.get(`/invoices/${inv.id}`)).data;
    assert.equal(full.customerCompany, '');
    assert.equal(full.customerTaxNumber, '');
    assert.equal(full.items[0].category, 'QA Tobacco Cat');
    assert.equal(full.items[0].brand, 'QA Brand Co');
    assert.equal(full.items[1].brand, '');
  });

  test('a product deleted after the sale: the invoice and its PDF still open', async () => {
    const p = await fx.product(admin, { name: 'Soon Deleted Product', price: 3 });
    const items = [{ productId: p.id, quantity: 2, rate: 3 }, { productId: P.a.id, quantity: 1, rate: 2 }];
    const inv = expectStatus(await admin.post('/invoices', { invoiceDate: today(), customerName: 'Del Walk-in', priceLevel: 'selling', items, payment: { isNotPaid: true } }), 201, 'invoice').data;
    const del = await admin.del(`/products/${p.id}`);
    assert.ok([200, 204, 409, 422].includes(del.status), `delete product: ${del.status}`);
    const full = expectStatus(await admin.get(`/invoices/${inv.id}`), 200, 'get').data;
    assert.equal(full.items.length, 2);
    const [pg1] = await pdfPages(await pdfOf(inv.id));
    assert.match(pg1.text, /Soon Deleted Product/);
  });

  test('a staff user with invoice view only gets the compact PDF too', async () => {
    const staff = await fx.staff(admin, BASE, { invoices: { view: true }, invoices_unpaid: { view: true }, invoices_paid: { view: true }, invoice_history: { view: true } });
    const inv = await invoiceOf(3);
    const r = await staff.get(`/invoices/${inv.id}/pdf`);
    if (r.status !== 200) return assert.fail(`staff PDF: ${r.status} ${r.message}`);
    const [p] = await pdfPages(Buffer.from(await r.res.arrayBuffer()));
    assert.match(p.text, /Item Code/);
  });
});

// ------------------------------------------------------------------------------------------------
describe('email and archive PDFs use the same layout', () => {
  test('emailed invoice: compact PDF attached (same pages as the download); classic when set', async () => {
    const inv = await invoiceOf(60, { discount: true });
    const before = smtp.mails.length;
    expectStatus(await admin.post(`/invoices/${inv.id}/email`, { to: 'buyer@test.local' }), 200, 'email');
    assert.equal(smtp.mails.length, before + 1);
    const att = attachmentBuf(smtp.mails.at(-1), new RegExp(`filename="?${inv.invoiceNumber}\\.pdf`));
    assert.ok(att && att.length > 1000, 'pdf attachment');
    const mailed = await pdfPages(att);
    const down = await pdfPages(await pdfOf(inv.id));
    assert.equal(mailed.length, down.length);
    assert.deepEqual(structure(mailed, inv, 60, { cols: /Disc Amount/ }), []);
    await withPrint({ layout: 'classic' }, async () => {
      expectStatus(await admin.post(`/invoices/${inv.id}/email`, { to: 'buyer@test.local' }), 200, 'email classic');
      const c = await pdfPages(attachmentBuf(smtp.mails.at(-1), new RegExp(`filename="?${inv.invoiceNumber}\\.pdf`)));
      assert.match(c.map((p) => p.text).join('\n'), /Bill From/);
    });
  });

  test('report PDFs (emailed) still render (pdf.js table renderer untouched)', async () => {
    const before = smtp.mails.length;
    expectStatus(await admin.post('/reports/send', { type: 'unpaid', to: 'qa-reports@test.local', from: daysAgo(10), until: today() }), 200, 'report send');
    assert.equal(smtp.mails.length, before + 1);
    const att = attachmentBuf(smtp.mails.at(-1), /filename="?unpaid-report-[\d-]+\.pdf/);
    const pages = await pdfPages(att);
    assert.ok(pages.length >= 1);
  });

  test('archive email (paid invoice past its retention) carries the compact PDF with terms and category', async () => {
    expectStatus(await admin.put('/settings/print', { layout: 'compact', terms: 'Archive terms QA', showUnderName: 'category' }), 200, 'print');
    try {
      const amt = (await invoiceOf(45)).total;
      const inv = await invoiceOf(45, { payment: { cash: amt } });
      assert.equal(inv.status, 'paid');
      await db.query(`UPDATE invoices SET expires_at = now() - interval '1 hour' WHERE id = $1`, [inv.id]);
      const before = smtp.mails.length;
      await stopProc();
      await startProc(); // the purge runs at start-up
      for (let i = 0; i < 50 && smtp.mails.length === before; i++) await new Promise((r) => setTimeout(r, 100));
      const mail = smtp.mails.slice(before).find((m) => m.includes(`[Archive] Invoice ${inv.invoiceNumber}`) || m.includes(inv.invoiceNumber));
      assert.ok(mail, `archive mail sent (log: ${log.slice(-400)})`);
      const att = attachmentBuf(mail, new RegExp(`filename="?${inv.invoiceNumber}\\.pdf`));
      save('qa-archive', att);
      const pages = await pdfPages(att);
      assert.deepEqual(structure(pages, inv, 45), []);
      const all = pages.map((p) => p.text).join('\n');
      assert.match(all, /Archive terms QA/);
      assert.match(all, /QA Tobacco Cat/);
      assert.match(all, /Status: PAID/);
      admin = await new Api(BASE).login(ADMIN.email, ADMIN.password);
    } finally {
      admin = await new Api(BASE).login(ADMIN.email, ADMIN.password);
      expectStatus(await admin.put('/settings/print', { layout: 'compact' }), 200, 'reset');
    }
  });
});

// ================================================================================================
// Round 2: what the fixes could have broken.
// A PNG of w×h (solid colour with a darker stripe), for custom invoice logos.
function png(w, h) {
  const raw = Buffer.alloc((w * 4 + 1) * h);
  for (let y = 0; y < h; y++) {
    raw[y * (w * 4 + 1)] = 0;
    for (let x = 0; x < w; x++) {
      const o = y * (w * 4 + 1) + 1 + x * 4;
      const dark = (x + y) % 40 < 20;
      raw[o] = dark ? 20 : 200; raw[o + 1] = 60; raw[o + 2] = dark ? 160 : 40; raw[o + 3] = 255;
    }
  }
  const chunk = (type, data) => {
    const len = Buffer.alloc(4); len.writeUInt32BE(data.length);
    const td = Buffer.concat([Buffer.from(type), data]);
    const crc = Buffer.alloc(4); crc.writeUInt32BE(zlib.crc32(td) >>> 0);
    return Buffer.concat([len, td, crc]);
  };
  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(w, 0); ihdr.writeUInt32BE(h, 4); ihdr[8] = 8; ihdr[9] = 6; ihdr[10] = 0; ihdr[11] = 0; ihdr[12] = 0;
  return Buffer.concat([Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]), chunk('IHDR', ihdr), chunk('IDAT', zlib.deflateSync(raw)), chunk('IEND', Buffer.alloc(0))]);
}
async function setLogo(buf) {
  const res = await fetch(`${BASE}/api/settings/logo/invoice`, {
    method: 'PUT', headers: { 'X-Requested-With': 'XMLHttpRequest', 'Content-Type': 'image/png', Cookie: admin.cookie }, body: buf,
  });
  assert.equal(res.status, 200, `logo upload: ${res.status} ${await res.text()}`);
}
const resetLogo = async () => expectStatus(await admin.del('/settings/logo/invoice'), 200, 'logo reset');
const MMPT = 72 / 25.4;
const LEFT = 8 * MMPT;
const RIGHT = 595.28 - 8 * MMPT;

describe('round 2: header with logos and long company details', () => {
  const LONG_CO = {
    companyName: 'Wise Hustlers Wholesale Distribution and Smoke Shop Supply Company of New Jersey Limited Liability Company',
    address: `${'1200 Very Long Industrial Parkway Building '.repeat(4)}\nSuite 400\nEdison NJ 08817\nUnited States of America\nSixth line`,
    phone: '732-555-0123 ext 4455', email: `${'accounts.receivable.department'.repeat(2)}@qa-wholesale-distribution.test`, taxNumber: 'T'.repeat(50),
  };
  for (const [name, w, h] of [['wide', 1200, 100], ['tall', 100, 600], ['square', 300, 300]]) {
    test(`${name} custom logo (${w}x${h}) with long company details: details beside the logo, nothing overlaps or leaves the page`, async () => {
      await setLogo(png(w, h));
      try {
        await withCompany(LONG_CO, async () => {
          const c = await richCustomer();
          const inv = await invoiceOf(40, { customer: c, discount: true, tax: true, dueDate: '2027-01-15', notes: 'Short note.' });
          const buf = await pdfOf(inv.id);
          save(`r2-logo-${name}`, buf);
          const items = await pdfItems(buf);
          assert.deepEqual(offPage(items), []);
          assert.deepEqual(overlaps(items), []);
          const p1 = items[0];
          const co = p1.items.find((i) => i.s.startsWith('Wise Hustlers Wholesale'));
          const scale = Math.min((12 * MMPT * 3.5) / w, (12 * MMPT) / h);
          assert.ok(co, 'company name printed');
          assert.ok(co.x >= LEFT + w * scale + 4, `company name right of the logo (x ${co.x.toFixed(1)}, logo ends ${(LEFT + w * scale).toFixed(1)})`);
          // the company block stays clear of the INVOICE / number / dates column (150 pt)
          const fromLines = p1.items.filter((i) => i.y > p1.h - 120 && i.x < 300 && !/BILL TO|SHIP TO/.test(i.s));
          for (const i of fromLines) assert.ok(i.x + i.w <= RIGHT - 150 + 1, `"${i.s.slice(0, 30)}" runs into the right column (${(i.x + i.w).toFixed(1)})`);
          const pages = await pdfPages(buf);
          const text = pages.map((p) => p.text).join('\n');
          assert.match(text, /United States of America, Sixth line/, '5th address line joined onto the 4th');
          assert.match(text, new RegExp(inv.invoiceNumber));
          assert.deepEqual(structure(pages, inv, 40, { cols: /Disc Tax Amount/ }), []);
        });
      } finally {
        await resetLogo();
      }
    });
  }

  test('no company address / phone / email / tax: header still tidy, page 1 holds at least 43 lines', async () => {
    await withCompany({ companyName: 'Bare Co', address: '', phone: '', email: '', taxNumber: '' }, async () => {
      const inv = await invoiceOf(46, { walkIn: 'Bare Walk-in' });
      const buf = await pdfOf(inv.id);
      const pages = await pdfPages(buf);
      assert.ok(rowsOf(pages[0]).length >= 43, `page 1 lines: ${rowsOf(pages[0]).length}`);
      assert.deepEqual(structure(pages, inv, 46), []);
      assert.deepEqual(overlaps(await pdfItems(buf)), []);
    });
  });
});

describe('round 2: carried lines at every boundary', () => {
  const runRange = async (t, ns, opts, label) => {
    const report = [];
    const problems = [];
    for (const n of ns) {
      const inv = await invoiceOf(n, opts());
      const buf = await pdfOf(inv.id);
      const pages = await pdfPages(buf);
      report.push(`${n}:[${pages.map((p) => rowsOf(p).length)}]`);
      for (const p of structure(pages, inv, n, { cols: /# Item Code Description Qty Unit Price/ })) problems.push(`${n}: ${p}`);
      if (pages.length > 1) {
        const lastRows = rowsOf(pages.at(-1)).length;
        if (lastRows > 0 && lastRows <= 3 && rowsOf(pages.at(-2)).length < 30) problems.push(`${n}: page before the carried lines has ${rowsOf(pages.at(-2)).length} lines`);
      }
      for (const b of offPage(await pdfItems(buf))) problems.push(`${n}: off the page: ${b}`);
    }
    t.diagnostic(`${label}: ${report.join(' ')}`);
    return problems;
  };

  test('rich header + discount/tax + notes + terms + cash + pending cheque: 28-60 and 80-100 lines', async (t) => {
    await withCompany(RICH_COMPANY, async () => {
      await withPrint({ terms: 'Payment due within 30 days.\nGoods remain ours until paid.' }, async () => {
        const c = await richCustomer();
        const opts = () => ({ customer: c, discount: true, tax: true, dueDate: daysAgo(-30), notes: 'Deliver to dock 3.\nCall before arriving.\nPO 4411', payment: { cash: 5, check: 5, checkNumber: 'R2-1' } });
        const ns = [...Array.from({ length: 33 }, (_, i) => 28 + i), ...Array.from({ length: 21 }, (_, i) => 80 + i)];
        assert.deepEqual(await runRange(t, ns, opts, 'rich'), []);
      });
    });
  });

  test('plain header, no notes: 40-56 and 90-100 lines', async (t) => {
    const ns = [...Array.from({ length: 17 }, (_, i) => 40 + i), ...Array.from({ length: 11 }, (_, i) => 90 + i)];
    assert.deepEqual(await runRange(t, ns, () => ({}), 'plain'), []);
  });

  test('two-line names (every name long) with category: 20-40 lines, rows never overlap', async (t) => {
    await withPrint({ wrapNames: true, showUnderName: 'category' }, async () => {
      const report = [];
      const problems = [];
      for (let n = 20; n <= 40; n++) {
        const inv = await invoiceOf(n, { cycle: ['long'], notes: 'Two-line names test.' });
        const buf = await pdfOf(inv.id);
        const pages = await pdfPages(buf);
        const items = await pdfItems(buf);
        report.push(`${n}:[${pages.map((p) => rowsOf(p).length)}]`);
        const nums = pages.flatMap((p) => rowsOf(p).map((l) => Number(l.match(ROW)[1])));
        if (JSON.stringify(nums) !== JSON.stringify(Array.from({ length: n }, (_, i) => i + 1))) problems.push(`${n}: lines ${nums.length}`);
        if (!rowsOf(pages.at(-1)).length) problems.push(`${n}: totals alone`);
        if (!/Balance Due/.test(pages.at(-1).text)) problems.push(`${n}: no totals on the last page`);
        for (const b of overlaps(items)) problems.push(`${n}: overlap ${b}`);
        for (const b of offPage(items)) problems.push(`${n}: off ${b}`);
      }
      t.diagnostic(report.join(' '));
      assert.deepEqual(problems, []);
    });
  });
});

describe('round 2: very long notes and terms', () => {
  test('5000-char notes + 2000-char terms: every word printed in order, run on to the next page, nothing below the edge', async () => {
    let notes = '';
    for (let i = 0; ; i++) { const w = `w${i}`; if ((notes + w).length > 4990) break; notes += `${w} `; }
    notes = notes.trim();
    const noteWords = notes.split(' ');
    const terms = Array.from({ length: 400 }, (_, i) => `t${i}`).join(' ').slice(0, 1999).replace(/ \S*$/, '');
    await withPrint({ terms }, async () => {
      const inv = await invoiceOf(40, { notes });
      const buf = await pdfOf(inv.id);
      save('r2-long-notes', buf);
      const pages = await pdfPages(buf);
      const items = await pdfItems(buf);
      assert.deepEqual(offPage(items), []);
      assert.deepEqual(overlaps(items), []);
      const all = pages.map((p) => p.lines.join(' ')).join(' ');
      assert.deepEqual(all.match(/\bw\d+\b/g) || [], noteWords, 'every note word once, in order');
      assert.deepEqual(all.match(/\bt\d+\b/g) || [], terms.split(' '), 'every term word once, in order');
      pages.forEach((p, i) => {
        assert.match(p.text, new RegExp(`Page ${i + 1} of ${pages.length}`));
        assert.match(p.text, new RegExp(`Invoice ${inv.invoiceNumber}`));
        assert.equal(/Continued on next page/.test(p.text), i < pages.length - 1, `"Continued" on page ${i + 1}`);
      });
      assert.match(all, /Balance Due/);
    });
  });

  test('notes of 800+ one-word lines (5000 chars): all lines printed across the pages, no blank page', async (t) => {
    const notes = Array.from({ length: 1000 }, (_, i) => `n${String(i).padStart(3, '0')}`).join('\n').slice(0, 4999).replace(/\n\S*$/, '');
    const want = notes.split('\n');
    const inv = await invoiceOf(5, { notes });
    const buf = await pdfOf(inv.id);
    save('r2-notes-many-lines', buf);
    const pages = await pdfPages(buf);
    t.diagnostic(`${want.length} note lines → ${pages.length} pages`);
    const got = pages.flatMap((p) => p.lines.flatMap((l) => l.match(/\bn\d{3}\b/g) || []));
    assert.deepEqual(got, want);
    pages.forEach((p, i) => assert.ok(p.lines.length >= 3, `page ${i + 1} blank`));
    assert.deepEqual(offPage(await pdfItems(buf)), []);
  });

  test('a "Notes" / "Terms" heading is never left alone at the bottom of a page (round-2 bug)', async () => {
    const problems = [];
    await withPrint({ terms: 'Term A\nTerm B' }, async () => {
      for (let k = 40; k <= 110; k += 2) {
        const notes = Array.from({ length: k }, (_, i) => `Note ${i}`).join('\n');
        const inv = await invoiceOf(30, { notes });
        const buf = await pdfOf(inv.id);
        const pages = await pdfPages(buf);
        pages.slice(0, -1).forEach((p, i) => {
          const body = p.lines.filter((l) => !/Continued on next page|^Page \d+ of/.test(l));
          const lastLine = (body.at(-1) || '').trim();
          if (/(^|\s)(Notes|Terms)$/.test(lastLine)) {
            problems.push(`${k} note lines: page ${i + 1} ends with "${lastLine}"`);
            save(`r2-orphan-${k}`, buf);
          }
        });
      }
    });
    assert.deepEqual(problems, []);
  });
});
describe('round 2: slim line and column widths at the extremes', () => {
  test('200-char company and customer names: the invoice number is in every slim line, nothing overlaps "Page x of N"', async () => {
    const c = await richCustomer({ name: `Customer ${'Very Long Name '.repeat(14)}`.slice(0, 200).trim() });
    await withCompany({ companyName: `Company ${'Extremely Long Legal Name '.repeat(8)}`.slice(0, 200).trim() }, async () => {
      const inv = await invoiceOf(120, { customer: c });
      const buf = await pdfOf(inv.id);
      save('r2-slim-long', buf);
      const pages = await pdfPages(buf);
      pages.forEach((p, i) => assert.ok(p.lines.some((l) => l.includes(`Invoice ${inv.invoiceNumber}`) && l.startsWith('Company')), `slim line with the number on page ${i + 1}`));
      const items = await pdfItems(buf);
      assert.deepEqual(overlaps(items), []);
      assert.deepEqual(offPage(items), []);
    });
  });

  test('extreme but allowed numbers: every value printed in full, nothing off the page, the description keeps some room', async () => {
    const inv = await invoiceOf(4, {
      cycle: ['gtin14', 'a', 'ean13', 'b'],
      line: (i) => [
        { quantity: 1000000, rate: 499999.99, discount: 99999999999.99, taxRate: 100 },
        { quantity: 9, rate: 9999999999.99 },
        { quantity: 999999, rate: 0.01 },
        { quantity: 1, rate: 0 },
      ][i],
    });
    const full = (await admin.get(`/invoices/${inv.id}`)).data;
    const buf = await pdfOf(inv.id);
    save('r2-extreme', buf);
    const [p] = await pdfPages(buf);
    const rows = rowsOf(p).join('\n');
    const fmt = (n, d = 2) => Number(n).toLocaleString('en-US', { minimumFractionDigits: d, maximumFractionDigits: d });
    const missing = [];
    for (const it of full.items) {
      for (const s of [fmt(it.quantity, 0), fmt(it.rate), fmt(it.amount), ...(Number(it.discount) > 0 ? [fmt(it.discount)] : []), ...(Number(it.tax) > 0 ? [fmt(it.tax)] : []), it.barcode]) {
        if (!rows.includes(s)) missing.push(s);
      }
    }
    assert.deepEqual(missing, [], `not in full:\n${rows}`);
    const items = await pdfItems(buf);
    assert.deepEqual(offPage(items), []);
    assert.deepEqual(overlaps(items), []);
    assert.equal(rowsOf(p).length, 4, rows);
    assert.ok(rowsOf(p).every((l) => /[A-Za-z]{3}/.test(l.match(ROW)[3])), `descriptions still readable:\n${rows}`);
  });

  test('a 64-character item code is cut with "…" at the code column cap; the rest of the row is intact', async () => {
    const code = `${'ABCDEFGHIJ'.repeat(6)}1234`;
    const p64 = expectStatus(await admin.post('/products', { name: 'Long Code Product', cost: 1, selling_price: 5, top_customer_price: 5, jobber_price: 5, quantity: 1000, category_id: cat.id, barcode: code }), 201, 'p').data;
    const inv = expectStatus(await admin.post('/invoices', { invoiceDate: today(), customerName: 'Code Walk-in', priceLevel: 'selling', items: [{ productId: p64.id, quantity: 3, rate: 4 }], payment: { isNotPaid: true } }), 201, 'inv').data;
    const buf = await pdfOf(inv.id);
    const [p] = await pdfPages(buf);
    const row = p.lines.find((l) => /^1 /.test(l));
    assert.match(row, /^1 ABCDEFGHIJ\S*… Long Code Product 3 4\.00 12\.00$/, row);
    assert.deepEqual(overlaps(await pdfItems(buf)), []);
  });
});

describe('round 2: long pending reference on the PDF', () => {
  test('a 100-char pending reference prints in full over several lines; the amount prints in full inside the page', async () => {
    // (round 3: references were cut with "…"; they now wrap, as in the browser print)
    const c = await fx.customer(admin);
    const ref = `REF${'1'.repeat(97)}`;
    const inv = await invoiceOf(3, { customer: c, payment: { ach: 5, achReference: ref } });
    const buf = await pdfOf(inv.id);
    const [p] = await pdfPages(buf);
    const at = p.lines.findIndex((l) => l.includes('Pending clearance'));
    assert.match(p.lines[at], /Pending clearance: ACH.* \$5\.00$/, p.lines[at]);
    assert.ok(p.lines.slice(at, at + 5).join('').replace(/\s+/g, '').includes(`#${ref}`), p.lines.slice(at, at + 5).join(' | '));
    assert.doesNotMatch(p.text, /REF1+…/);
    const items = await pdfItems(buf);
    assert.deepEqual(offPage(items), []);
    assert.deepEqual(overlaps(items), []);
  });
});
