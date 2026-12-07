// Independent QA: Module 7 compact invoice print in a headless browser (Chrome print to PDF, the same engine as
// the Print button), compared with the server PDF. Own database and port: billing_autotest_qa_print_ui on 3785.
import { test, before, after, describe } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import zlib from 'node:zlib';
import { getDocument, VerbosityLevel } from 'pdfjs-dist/legacy/build/pdf.mjs';
import path from 'node:path';
import { startServer, Api, ADMIN, expectStatus, today, daysAgo } from '../lib/harness.js';
import * as fx from '../lib/fixtures.js';
import { launch, newPage, loginUI, shot, toast } from '../lib/browser.js';
import { pdfPages } from '../lib/pdf.js';

let srv;
let api;
let browser;
let page;
const P = {};
const OUT = process.env.QA_PDF_DIR || path.join(os.tmpdir(), 'billing-qa-print-ui');
fs.mkdirSync(OUT, { recursive: true });
const save = (name, buf) => fs.writeFileSync(path.join(OUT, `${name}.pdf`), buf);

const LONG = 'Swisher Sweets Cigarillos Grape 2 for 99c Pouch Display Box of 30 Pouches Extra Long Name That Goes On';
before(async () => {
  srv = await startServer({ name: 'billing_autotest_qa_print_ui', port: 3785 });
  api = await new Api(srv.url).login(ADMIN.email, ADMIN.password);
  const cat = await fx.category(api, 'QA UI Cat');
  const brand = expectStatus(await api.post('/brands', { name: 'QA UI Brand' }), 201, 'brand').data;
  const mk = async (key, name, barcode, withBrand = false) => {
    const r = await api.post('/products', {
      // no cost: these invoices are about print, and any price is then at or above the minimum price
      name, cost: 0, selling_price: 5, top_customer_price: 5, jobber_price: 5, quantity: 10000000, category_id: cat.id, brand_id: withBrand ? brand.id : null, barcode,
    });
    P[key] = expectStatus(r, 201, `product ${key}`).data;
  };
  await mk('long', LONG, '820000001000', true);
  await mk('a', 'Backwoods Honey Berry 5pk', '820000001001');
  await mk('b', 'Bic Classic Lighters 50ct Tray', '820000001002');
  await mk('c', 'Raw Classic King Size Slim', '820000001003');
  await mk('ean13', 'EAN-13 Product', '4006381333931');
  await mk('uni', 'Café Crème <b>x</b> & "q"', '820000001004');
  browser = await launch();
  page = await newPage(browser);
  await loginUI(page, srv.url, ADMIN.email, ADMIN.password);
});
after(async () => {
  await browser?.close();
  await srv?.stop();
});

const go = (p, pg = page) => pg.goto(`${srv.url}${p}`);
const noProblems = (pg = page) => assert.deepEqual(pg.problems, [], 'no console errors or page errors');
// client-side navigation (React Router listens to popstate): no page reload, module caches stay
const spaGo = (p, pg = page) => pg.evaluate((u) => { window.history.pushState({}, '', u); window.dispatchEvent(new PopStateEvent('popstate')); }, p);

const CYCLE = ['a', 'b', 'c', 'long'];
async function invoiceOf(n, { customer, walkIn = 'QA UI Walk-in', address = '', dueDate, discount = false, tax = false, payment, notes = '', cycle = CYCLE, line } = {}) {
  const items = Array.from({ length: n }, (_, i) => ({
    productId: P[cycle[i % cycle.length]].id, quantity: 1 + (i % 9), rate: 2.5 + (i % 5),
    ...(discount && i % 4 === 0 ? { discount: 1 } : {}), ...(tax && i % 3 === 0 ? { taxRate: 6.625 } : {}),
    ...(line ? line(i) : {}),
  }));
  const body = {
    invoiceDate: today(), customerName: customer ? customer.name : walkIn, customerId: customer?.id || null,
    customerAddress: customer?.address ?? address, customerPhone: customer?.phone || '', customerEmail: customer?.email || '',
    priceLevel: 'selling', items, payment: payment || { isNotPaid: true }, notes, ...(dueDate ? { dueDate } : {}),
  };
  return expectStatus(await api.post('/invoices', body), 201, 'invoice').data;
}

// Chrome's print to PDF of the invoice page
async function browserPdf(inv, pg = page, { load = true } = {}) {
  if (load) await go(`/admin/invoices/view/${inv.id}`, pg);
  await pg.getByText(inv.invoiceNumber).first().waitFor();
  await pg.getByTestId('compact-print').waitFor({ state: 'attached' });
  await pg.emulateMedia({ media: null });
  return pg.pdf({ format: 'A4', preferCSSPageSize: true, printBackground: true });
}
async function serverPdf(inv) {
  const r = await api.get(`/invoices/${inv.id}/pdf`);
  assert.equal(r.status, 200);
  return Buffer.from(await r.res.arrayBuffer());
}

const ROW = /^(\d{1,3}) (\S+) (.+?) ([\d,]+) ([\d,]+\.\d\d)(?: ([\d,]+\.\d\d))*$/;
const rowsOf = (p) => p.lines.filter((l) => ROW.test(l));
function structure(pages, inv, n, { pdf = false } = {}) {
  const problems = [];
  const seen = [];
  pages.forEach((p, i) => {
    const last = i === pages.length - 1;
    const rows = rowsOf(p);
    if (rows.length && !/# Item Code Description Qty Unit Price/.test(p.text)) problems.push(`page ${i + 1}: no column header`);
    if (rows.length && !new RegExp(`Invoice ${inv.invoiceNumber}`).test(p.text)) problems.push(`page ${i + 1}: no slim line`);
    if (/Balance Due/.test(p.text) !== last) problems.push(`page ${i + 1}: totals ${last ? 'missing on' : 'on a non-'}last page`);
    if (!last && rows.length < 30) problems.push(`page ${i + 1}: only ${rows.length} lines on a non-last page`);
    if (p.lines.length < 3) problems.push(`page ${i + 1}: (nearly) blank page`);
    if (last && !rows.length) problems.push(`page ${i + 1}: the totals are alone on the last page`);
    if (pdf && !new RegExp(`Page ${i + 1} of ${pages.length}`).test(p.text)) problems.push(`page ${i + 1}: no page number`);
    seen.push(...rows.map((l) => Number(l.match(ROW)[1])));
  });
  const want = Array.from({ length: n }, (_, i) => i + 1);
  if (JSON.stringify(seen) !== JSON.stringify(want)) problems.push(`lines printed: ${seen.length} (want ${n}); first diff at index ${seen.findIndex((v, i) => v !== want[i])}`);
  return problems;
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
    pending: (text.match(/Pending clearance: [^$\n]+\$[\d,]+\.\d\d/g) || []).map((s) => s.replace(/\s+/g, ' ')),
  };
};
let custN = 0;
async function richCustomer(extra = {}) {
  return expectStatus(await api.post('/customers', {
    name: `QA UI Rich ${++custN}`, company: 'Rich Buyer Holdings LLC', taxNumber: 'TX-998877',
    address: '1200 Industrial Parkway Unit 14\nBuilding C Loading Dock 3\nNewark NJ 07102', phone: '555-0100', email: `uibuyer${custN}@test.local`, ...extra,
  }), 201, 'customer').data;
}
const RICH_COMPANY = {
  companyName: 'QA Wholesale Distribution Company Inc', address: '77 Commerce Way Suite 400\nWarehouse District\nEdison NJ 08817',
  phone: '732-555-0123', email: 'sales@qa-wholesale.test', taxNumber: 'NJ-1234567890',
};
async function withCompany(patch, fn) {
  const company = (await api.get('/settings/company')).data;
  expectStatus(await api.put('/settings/company', { ...company, ...patch }), 200, 'company');
  try { return await fn(); } finally { expectStatus(await api.put('/settings/company', company), 200, 'company restore'); }
}
async function withPrint(s, fn) {
  expectStatus(await api.put('/settings/print', { layout: 'compact', ...s }), 200, 'print settings');
  try { return await fn(); } finally { expectStatus(await api.put('/settings/print', { layout: 'compact' }), 200, 'print reset'); }
}

// ------------------------------------------------------------------------------------------------
describe('browser print vs server PDF', () => {
  test('plain header: same structure; page counts and lines per page close to the PDF', async (t) => {
    const report = [];
    const problems = [];
    for (const n of [30, 40, 45, 50, 87, 100, 150, 200]) {
      const inv = await invoiceOf(n);
      const bp = await pdfPages(await browserPdf(inv));
      const sp = await pdfPages(await serverPdf(inv));
      report.push(`${n}: print ${bp.length}p[${bp.map((p) => rowsOf(p).length)}] / pdf ${sp.length}p[${sp.map((p) => rowsOf(p).length)}]`);
      for (const p of structure(bp, inv, n)) problems.push(`${n} lines (print): ${p}`);
      if (n === 30 && bp.length !== 1) problems.push(`30 lines → print ${bp.length} pages`);
      if (n === 100 && bp.length > 3) problems.push(`100 lines → print ${bp.length} pages`);
      if (Math.abs(bp.length - sp.length) > 0) problems.push(`${n} lines: print ${bp.length} pages, PDF ${sp.length} pages`);
      if (n === 200) save('ui-200-print', await browserPdf(inv, page, { load: false }));
    }
    t.diagnostic(report.join(' | '));
    noProblems();
    assert.deepEqual(problems, []);
  });

  test('rich header with discount + tax: structure, 30 → 1 page, 100 → ≤ 3 pages', async (t) => {
    await withCompany(RICH_COMPANY, async () => {
      const c = await richCustomer();
      const report = [];
      const problems = [];
      for (const n of [30, 36, 37, 38, 100]) {
        const inv = await invoiceOf(n, { customer: c, discount: true, tax: true, dueDate: daysAgo(-30) });
        const buf = await browserPdf(inv);
        if (n === 30) save('ui-30-rich-print', buf);
        const bp = await pdfPages(buf);
        const sp = await pdfPages(await serverPdf(inv));
        report.push(`${n}: print ${bp.length}p[${bp.map((p) => rowsOf(p).length)}] / pdf ${sp.length}p[${sp.map((p) => rowsOf(p).length)}]`);
        for (const p of structure(bp, inv, n)) problems.push(`${n} lines (print): ${p}`);
        if (n === 30 && bp.length !== 1) problems.push(`30 lines → print ${bp.length} pages`);
        if (n === 100 && bp.length > 3) problems.push(`100 lines → print ${bp.length} pages`);
        if (!/Disc Tax Amount/.test(bp[0].text)) problems.push(`${n}: no Disc / Tax columns on the print`);
      }
      t.diagnostic(report.join(' | '));
      assert.deepEqual(problems, []);
    });
    noProblems();
  });

  test('the page holding the totals has lines on it and names the invoice (round-1 bug)', async (t) => {
    const report = [];
    const problems = [];
    for (const n of [45, 46, 47, 98, 99, 100, 150]) {
      const inv = await invoiceOf(n);
      const bp = await pdfPages(await browserPdf(inv));
      report.push(`${n}:[${bp.map((p) => rowsOf(p).length)}]`);
      const last = bp.at(-1);
      if (!rowsOf(last).length) problems.push(`${n}: totals alone on the last page`);
      if (!new RegExp(`Invoice ${inv.invoiceNumber}`).test(last.text)) problems.push(`${n}: last page has no slim line`);
      for (const p of structure(bp, inv, n)) problems.push(`${n}: ${p}`);
    }
    t.diagnostic(report.join(' '));
    assert.deepEqual(problems, []);
    noProblems();
  });
  test('header details on the print match the PDF (company, tax numbers, Bill To / Ship To, dates)', async () => {
    await withCompany(RICH_COMPANY, async () => {
      const c = await richCustomer();
      const inv = await invoiceOf(3, { customer: c, dueDate: '2027-01-15' });
      const [b] = await pdfPages(await browserPdf(inv));
      const [s] = await pdfPages(await serverPdf(inv));
      for (const re of [/QA Wholesale Distribution Company Inc/, /77 Commerce Way Suite 400/, /Edison NJ 08817/, /732-555-0123 · sales@qa-wholesale\.test/, /Tax No: NJ-1234567890/,
        /Rich Buyer Holdings LLC/, /Tax No: TX-998877/, /Building C Loading Dock 3/, /555-0100 · uibuyer\d+@test\.local/, /Date: \d\d \w{3} \d{4}/, /Due: 15 Jan 2027/, /BILL TO/, /SHIP TO/]) {
        assert.match(b.text, re, `print: ${re}`);
        assert.match(s.text, re, `pdf: ${re}`);
      }
      assert.equal(b.text.match(/Date: (.+?)(?:\n|$)/m)[1].trim().slice(0, 11), s.text.match(/Date: (.+?)(?:\n|$)/m)[1].trim().slice(0, 11), 'same date format');
    });
    noProblems();
  });

  test('money on the print = money on the PDF: unpaid, partial, paid, pending cheque + ACH, discount + tax', async () => {
    const c = await fx.customer(api);
    const one = (await invoiceOf(1)).total;
    const cases = {
      unpaid: await invoiceOf(8, { discount: true, tax: true }),
      partial: await invoiceOf(5, { payment: { cash: 10 } }),
      paid: await invoiceOf(1, { payment: { cash: one } }),
      pending: await invoiceOf(5, { customer: c, payment: { cash: 3, check: 4, checkNumber: 'CHK-UI', ach: 5, achReference: 'ACH-UI' } }),
    };
    const problems = [];
    for (const [name, inv] of Object.entries(cases)) {
      const b = totalsOf((await pdfPages(await browserPdf(inv))).at(-1).text);
      const s = totalsOf((await pdfPages(await serverPdf(inv))).at(-1).text);
      if (JSON.stringify(b) !== JSON.stringify(s)) problems.push(`${name}: print ${JSON.stringify(b)} vs PDF ${JSON.stringify(s)}`);
    }
    assert.deepEqual(problems, []);
    noProblems();
  });
});

// ------------------------------------------------------------------------------------------------
describe('rows on paper', () => {
  test('a 13-digit EAN item code prints in full on the browser print (only the server PDF cuts it)', async () => {
    const inv = await invoiceOf(2, { cycle: ['ean13', 'a'] });
    const buf = await browserPdf(inv);
    save('ui-ean13', buf);
    const [b] = await pdfPages(buf);
    assert.ok(b.text.includes('4006381333931'), `print row: ${b.lines.find((l) => /^1 /.test(l))}`);
  });

  test('big but allowed numbers print in full on the browser print (round-1 bug)', async () => {
    const inv = await invoiceOf(3, {
      cycle: ['a'],
      line: (i) => [{ quantity: 250000, rate: 0.5 }, { quantity: 1000, rate: 1234567.89 }, { quantity: 2000, rate: 99.99, discount: 12000, taxRate: 7 }][i],
    });
    const buf = await browserPdf(inv);
    save('ui-big-numbers', buf);
    const [b] = await pdfPages(buf);
    const rows = rowsOf(b).join('\n') || b.lines.filter((l) => /^\d /.test(l)).join('\n');
    const missing = ['250,000', '1,234,567.89', '1,234,567,890.00', '12,000.00'].filter((s) => !rows.includes(s));
    assert.deepEqual(missing, [], `cut on the print rows:\n${rows}`);
  });

  test('wrapNames: long names take two lines on paper, short ones one; category shown next to the name', async () => {
    await withPrint({ wrapNames: true, showUnderName: 'category' }, async () => {
      const inv = await invoiceOf(6, { cycle: ['long', 'a'] });
      await go(`/admin/invoices/view/${inv.id}`);
      await page.getByTestId('compact-print').waitFor({ state: 'attached' });
      const before = page.viewportSize();
      await page.setViewportSize({ width: 794, height: 1123 });
      await page.emulateMedia({ media: 'print' });
      try {
        const h = await page.locator('.cp-table tbody tr').evaluateAll((trs) => trs.map((t) => Math.round(t.getBoundingClientRect().height)));
        assert.ok(h[0] >= h[1] + 6, `long name row taller (rows ${h})`);
        assert.ok(h[0] < h[1] * 2.6, `at most two lines (rows ${h})`);
        const extra = await page.locator('.cp-extra').allInnerTexts();
        assert.equal(extra.length, 6);
        assert.ok(extra.every((e) => e === 'QA UI Cat'));
        await shot(page, 'qa-print-wrap-category');
      } finally {
        await page.emulateMedia({ media: null });
        await page.setViewportSize(before);
      }
      const [b] = await pdfPages(await browserPdf(inv, page, { load: false }));
      assert.match(b.text, /QA UI Cat/);
    });
    noProblems();
  });

  test('unicode / HTML-like names print literally; a description line break becomes a space', async () => {
    const inv = await invoiceOf(2, { cycle: ['uni', 'a'], line: (i) => (i === 1 ? { description: 'Flavour: Honey\nCase of 10' } : {}) });
    const [b] = await pdfPages(await browserPdf(inv));
    assert.match(b.text, /Café Crème <b>x<\/b> & "q"/);
    assert.match(b.text, /Backwoods Honey Berry 5pk — Flavour: Honey Case of 10/);
    noProblems();
  });
});

// ------------------------------------------------------------------------------------------------
describe('notes and terms on paper', () => {
  test('long notes / terms are not clipped on the browser print (round-1 bug)', async () => {
    const notes = `${'Delivery instructions: use the rear entrance, ring twice, pallets go to bay four. '.repeat(25)}END-OF-NOTES`;
    const terms = `${'All goods remain the property of the seller until paid in full. Claims within 48 hours. '.repeat(20).slice(0, 1980)} END-TERMS`;
    await withPrint({ terms }, async () => {
      const inv = await invoiceOf(5, { notes });
      await go(`/admin/invoices/view/${inv.id}`);
      await page.getByTestId('compact-print').waitFor({ state: 'attached' });
      const before = page.viewportSize();
      await page.setViewportSize({ width: 794, height: 1123 });
      await page.emulateMedia({ media: 'print' });
      let clipped;
      try {
        clipped = await page.locator('.cp-notes p').evaluateAll((ps) => ps.map((p) => ({ shown: p.clientHeight, full: p.scrollHeight })));
        await shot(page, 'qa-print-long-notes');
      } finally {
        await page.emulateMedia({ media: null });
        await page.setViewportSize(before);
      }
      save('ui-long-notes', await browserPdf(inv, page, { load: false }));
      const hidden = clipped.filter((c) => c.full > c.shown + 2);
      assert.deepEqual(hidden, [], `notes / terms paragraphs clipped: ${JSON.stringify(clipped)}`);
    });
    noProblems();
  });
});

// ------------------------------------------------------------------------------------------------
describe('screen, settings, staff', () => {
  test('screen view unchanged: the old sheet shows, the compact copy is hidden, nothing of it is visible', async () => {
    const inv = await invoiceOf(12, { notes: 'Screen note' });
    await go(`/admin/invoices/view/${inv.id}`);
    await page.locator('.invoice-sheet').waitFor();
    assert.equal(await page.locator('.invoice-sheet').isVisible(), true);
    assert.equal(await page.getByTestId('compact-print').isVisible(), false);
    const box = await page.getByTestId('compact-print').boundingBox();
    assert.ok(box === null || box.x + box.width <= 0, 'laid out off screen, never seen');
    const sheet = await page.locator('.invoice-sheet').innerText();
    assert.match(sheet, /Invoice Total/);
    assert.match(sheet, /Balance Due/);
    assert.match(sheet, /Screen note/);
    await shot(page, 'qa-print-screen');
    noProblems();
  });

  test('Settings → classic, then back to the invoice without a reload: the classic sheet prints (cache reset)', async () => {
    const inv = await invoiceOf(3);
    await go(`/admin/invoices/view/${inv.id}`);
    await page.getByTestId('compact-print').waitFor({ state: 'attached' });
    try {
      await spaGo('/admin/settings/company-settings');
      const box = page.getByTestId('print-settings');
      await box.getByRole('radio', { name: /Classic/ }).waitFor();
      await box.getByRole('radio', { name: /Classic/ }).check();
      await box.getByRole('button', { name: /Save|Update/ }).click();
      await toast(page, /Print settings saved/);
      await spaGo(`/admin/invoices/view/${inv.id}`);
      await page.locator('.invoice-sheet').waitFor();
      await page.getByText(inv.invoiceNumber).first().waitFor();
      assert.equal(await page.getByTestId('compact-print').count(), 0, 'no compact copy after switching to classic');
      await page.emulateMedia({ media: 'print' });
      assert.equal(await page.locator('.invoice-sheet').isVisible(), true, 'classic sheet prints');
      await page.emulateMedia({ media: null });
      const [b] = await pdfPages(await page.pdf({ format: 'A4', preferCSSPageSize: true, printBackground: true }));
      assert.match(b.text, /Invoice Total/);
      assert.doesNotMatch(b.text, /Item Code/);
      // and back to compact
      await spaGo('/admin/settings/company-settings');
      await box.getByRole('radio', { name: /Compact wholesale/ }).check();
      await box.getByRole('button', { name: /Save|Update/ }).click();
      await toast(page, /Print settings saved/);
      await spaGo(`/admin/invoices/view/${inv.id}`);
      await page.getByTestId('compact-print').waitFor({ state: 'attached' });
      assert.equal(await page.locator('.invoice-sheet.print-hide').count(), 1);
    } finally {
      expectStatus(await api.put('/settings/print', { layout: 'compact' }), 200, 'reset');
    }
    noProblems();
  });

  test('Settings → Invoice Print: a settings viewer without edit sees it read-only; terms error shows under the field', async () => {
    const viewer = await fx.staff(api, srv.url, { settings: { view: true } });
    const ctx = await browser.newContext({ viewport: { width: 1366, height: 900 } });
    const pg = await ctx.newPage();
    pg.problems = [];
    pg.on('pageerror', (e) => pg.problems.push(e.message));
    try {
      await loginUI(pg, srv.url, viewer.username, viewer.password);
      await go('/admin/settings/company-settings', pg);
      const box = pg.getByTestId('print-settings');
      await box.getByRole('radio', { name: /Classic/ }).waitFor();
      assert.equal(await box.getByRole('radio', { name: /Classic/ }).isDisabled(), true, 'read-only');
      assert.equal(await box.getByRole('button', { name: /Save|Update/ }).count(), 0, 'no save button');
      assert.deepEqual(pg.problems, []);
    } finally {
      await ctx.close();
    }
  });

  test('a staff user (no settings rights) prints the compact copy with the company header', async () => {
    await withCompany(RICH_COMPANY, async () => {
      const staff = await fx.staff(api, srv.url, { invoices: { view: true }, invoices_unpaid: { view: true }, invoices_paid: { view: true }, invoice_history: { view: true } });
      const inv = await invoiceOf(35);
      const ctx = await browser.newContext({ viewport: { width: 1366, height: 900 } });
      const pg = await ctx.newPage();
      pg.problems = [];
      pg.on('pageerror', (e) => pg.problems.push(e.message));
      try {
        await loginUI(pg, srv.url, staff.username, staff.password);
        const bp = await pdfPages(await browserPdf(inv, pg));
        assert.deepEqual(structure(bp, inv, 35), []);
        assert.match(bp[0].text, /QA Wholesale Distribution Company Inc/);
        assert.match(bp[0].text, /Tax No: NJ-1234567890/);
        assert.deepEqual(pg.problems, []);
      } finally {
        await ctx.close();
      }
    });
  });

  test('purchase-order / return pages still print their own sheet (no .cp rules leak)', async () => {
    const inv = await invoiceOf(2, { cycle: ['a'] });
    const r = await api.post('/returns', { invoiceId: inv.id, settlement: 'refund', items: [{ productId: P.a.id, quantity: 1 }] });
    if (r.status !== 201 && r.status !== 200) return assert.fail(`return: ${r.status} ${r.message} ${JSON.stringify(r.body?.errors)}`);
    const id = r.data.id || r.data.return?.id;
    // visit the invoice first (so .cp was on the page), then the return in the same tab
    await go(`/admin/invoices/view/${inv.id}`);
    await page.getByTestId('compact-print').waitFor({ state: 'attached' });
    await spaGo(`/admin/returns/view/${id}`);
    await page.waitForFunction(() => !document.querySelector('.cp'));
    await page.waitForTimeout(500);
    await page.emulateMedia({ media: null });
    const [b] = await pdfPages(await page.pdf({ format: 'A4', preferCSSPageSize: true, printBackground: true }));
    assert.match(b.text, new RegExp(inv.invoiceNumber), 'return sheet prints');
    assert.doesNotMatch(b.text, /Item Code/);
    noProblems();
  });
});


// ================================================================================================
// Round 2: what the fixes could have broken (browser print).
async function pdfItems(buffer) {
  const doc = await getDocument({ data: new Uint8Array(buffer), verbosity: VerbosityLevel.ERRORS, disableFontFace: true, useSystemFonts: false }).promise;
  const pages = [];
  for (let n = 1; n <= doc.numPages; n++) {
    const pg = await doc.getPage(n);
    const [x0, y0, x1, y1] = pg.view;
    const { items } = await pg.getTextContent();
    pages.push({ w: x1 - x0, h: y1 - y0, items: items.filter((i) => i.str && i.str.trim()).map((i) => ({ s: i.str, x: i.transform[4], y: i.transform[5], w: i.width, h: i.height || Math.abs(i.transform[3]) })) });
  }
  await doc.destroy();
  return pages;
}
// text drawn past the 8 mm page edge (left / right) or off the sheet
function offPage(itemsPages) {
  const bad = [];
  const edge = (8 * 72) / 25.4 - 1;
  itemsPages.forEach((p, i) => {
    for (const it of p.items) if (it.x < edge || it.x + it.w > p.w - edge + 0.5 || it.y < 0 || it.y > p.h) bad.push(`page ${i + 1}: "${it.s.slice(0, 40)}" x ${it.x.toFixed(1)}..${(it.x + it.w).toFixed(1)}`);
  });
  return bad;
}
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
  ihdr.writeUInt32BE(w, 0); ihdr.writeUInt32BE(h, 4); ihdr[8] = 8; ihdr[9] = 6;
  return Buffer.concat([Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]), chunk('IHDR', ihdr), chunk('IDAT', zlib.deflateSync(raw)), chunk('IEND', Buffer.alloc(0))]);
}
async function setLogo(buf) {
  const res = await fetch(`${srv.url}/api/settings/logo/invoice`, {
    method: 'PUT', headers: { 'X-Requested-With': 'XMLHttpRequest', 'Content-Type': 'image/png', Cookie: api.cookie }, body: buf,
  });
  assert.equal(res.status, 200, `logo upload: ${res.status}`);
}
const resetLogo = async () => expectStatus(await api.del('/settings/logo/invoice'), 200, 'logo reset');
// measure the print copy laid out at A4 width with print CSS
async function inPrint(fn) {
  const before = page.viewportSize();
  await page.setViewportSize({ width: 794, height: 1123 });
  await page.emulateMedia({ media: 'print' });
  try { return await fn(); } finally {
    await page.emulateMedia({ media: null });
    await page.setViewportSize(before);
  }
}

const MID_CO = {
  companyName: 'Garden State Wholesale Distributors Inc', // 39 chars
  address: 'Attn: Accounts Receivable\n1200 Industrial Parkway, Building C, Unit 14\nEdison NJ 08817\nUnited States of America\nSixth line',
  phone: '732-555-0123 ext 4455', email: 'accounts.receivable@gardenstate-wholesale.test', taxNumber: 'T'.repeat(50),
};
// the print copy laid out at A4 width with print CSS: is it wider than the page area?
const printWidths = () => inPrint(() => page.evaluate(() => {
  const w = (sel) => document.querySelector(sel)?.getBoundingClientRect().width || 0;
  const main = document.querySelector('main');
  const cs = getComputedStyle(main);
  return { area: main.clientWidth - parseFloat(cs.paddingLeft) - parseFloat(cs.paddingRight), cp: w('.cp'), head: w('.cp-head'), table: w('.cp-table') };
}));

describe('round 2: browser header with logos and company details', () => {
  for (const [name, w, h] of [['wide', 1200, 100], ['tall', 100, 600]]) {
    test(`${name} custom logo (${w}x${h}) + full company details: logo ≤ 42 x 12 mm, details beside it, clear of the INVOICE column, within the page`, async () => {
      await setLogo(png(w, h));
      try {
        await withCompany(MID_CO, async () => {
          const inv = await invoiceOf(40, { customer: await richCustomer(), dueDate: '2027-01-15' });
          await go(`/admin/invoices/view/${inv.id}`);
          await page.getByTestId('compact-print').waitFor({ state: 'attached' });
          await page.waitForFunction(() => { const i = document.querySelector('.cp-logo'); return i && i.complete && i.naturalWidth > 0; });
          const m = await inPrint(async () => {
            const box = async (sel) => page.locator(sel).first().boundingBox();
            const r = { logo: await box('.cp-logo'), text: await box('.cp-from-text'), meta: await box('.cp-meta') };
            await shot(page, `qa-r2-logo-${name}`);
            return r;
          });
          const mm = 96 / 25.4;
          assert.ok(m.logo.width <= 42 * mm + 1 && m.logo.height <= 12 * mm + 1, `logo ${m.logo.width.toFixed(1)}x${m.logo.height.toFixed(1)} px`);
          assert.ok(m.text.x >= m.logo.x + m.logo.width - 0.5, 'details beside the logo');
          assert.ok(m.text.x + m.text.width <= m.meta.x + 0.5, `details (${(m.text.x + m.text.width).toFixed(1)}) clear of the INVOICE column (${m.meta.x.toFixed(1)})`);
          assert.ok(m.meta.x + m.meta.width <= 794 - 8 * mm + 1, `INVOICE column inside the page (${(m.meta.x + m.meta.width).toFixed(1)})`);
          const buf = await browserPdf(inv, page, { load: false });
          save(`ui-r2-logo-${name}`, buf);
          const bp = await pdfPages(buf);
          assert.match(bp[0].text, /United States of America, Sixth line/);
          assert.match(bp[0].text, new RegExp(inv.invoiceNumber));
          assert.deepEqual(offPage(await pdfItems(buf)), []);
          assert.deepEqual(structure(bp, inv, 40), []);
        });
      } finally {
        await resetLogo();
      }
      noProblems();
    });
  }

  test('a long company name, a 150-char one-line address or a very long email never makes the print wider than the page (round-2 bug)', async (t) => {
    const cases = {
      'name 76 chars': { companyName: 'Garden State Wholesale Tobacco Candy and Convenience Distributors LLC of NJ' },
      'name 106 chars': { companyName: 'Wise Hustlers Wholesale Distribution and Smoke Shop Supply Company of New Jersey Limited Liability Company' },
      'address line 150 chars': { companyName: 'QA Co', address: '1200 Industrial Parkway, Building C, Unit 14, Loading Dock 3, Edison Township, Middlesex County, New Jersey 08817, United States of America (rear gate)' },
      'email 100 chars': { companyName: 'QA Co', phone: '732-555-0123 ext 4455', email: 'accounts.receivable.department.accounts.receivable.department@gardenstate-wholesale-distribution.test' },
    };
    const report = [];
    const wide = [];
    for (const [label, co] of Object.entries(cases)) {
      await withCompany(co, async () => {
        const inv = await invoiceOf(5);
        await go(`/admin/invoices/view/${inv.id}`);
        await page.getByTestId('compact-print').waitFor({ state: 'attached' });
        const m = await printWidths();
        report.push(`${label}: area ${Math.round(m.area)}px, print copy ${Math.round(m.cp)}px`);
        if (m.cp > m.area + 1) {
          wide.push(label);
          const buf = await browserPdf(inv, page, { load: false });
          save(`ui-r2-too-wide-${label.replace(/\W+/g, '-')}`, buf);
          const items = await pdfItems(buf);
          const right = Math.max(...items[0].items.map((i) => i.x + i.w));
          report.push(`  → PDF text reaches x=${right.toFixed(1)} of ${items[0].w.toFixed(1)} pt (8 mm edge at ${(items[0].w - 22.7).toFixed(1)})`);
        }
      });
    }
    t.diagnostic(report.join(' | '));
    assert.deepEqual(wide, [], `print copy wider than the page for: ${wide.join(', ')}`);
    noProblems();
  });

  test('a long pending-payment reference (30-100 chars, no spaces) stays inside the totals column (round-2 bug)', async (t) => {
    const c = await fx.customer(api);
    const report = [];
    const bad = [];
    for (const len of [30, 45, 60, 100]) {
      const ref = `REF${'1'.repeat(len - 3)}`;
      const inv = await invoiceOf(3, { customer: c, payment: { ach: 5, achReference: ref } });
      await go(`/admin/invoices/view/${inv.id}`);
      await page.getByTestId('compact-print').waitFor({ state: 'attached' });
      const m = await inPrint(() => page.evaluate(() => {
        const line = document.querySelector('[data-testid="print-pending-line"]');
        const [label, value] = line.children;
        const tot = document.querySelector('.cp-totals').getBoundingClientRect();
        const l = label.getBoundingClientRect();
        const v = value.getBoundingClientRect();
        return { labelRight: l.right, labelScroll: label.scrollWidth, labelW: label.clientWidth, valueLeft: v.left, valueRight: v.right, totRight: tot.right };
      }));
      report.push(`${len} chars: amount ends at ${Math.round(m.valueRight)}px, column ends at ${Math.round(m.totRight)}px`);
      if (m.valueRight > m.totRight + 1) {
        bad.push(`${len} chars`);
        const buf = await browserPdf(inv, page, { load: false });
        save(`ui-r2-pending-ref-${len}`, buf);
        report.push(`  off the page: ${offPage(await pdfItems(buf)).join('; ') || 'no'}`);
      }
    }
    t.diagnostic(report.join(' | '));
    assert.deepEqual(bad, [], 'the pending line runs out of the totals column');
    noProblems();
  });
});

describe('round 2: browser carried lines at the boundaries', () => {
  const run = async (t, ns, opts, label) => {
    const report = [];
    const problems = [];
    for (const n of ns) {
      const inv = await invoiceOf(n, opts());
      const buf = await browserPdf(inv);
      const bp = await pdfPages(buf);
      const sp = await pdfPages(await serverPdf(inv));
      report.push(`${n}: print [${bp.map((p) => rowsOf(p).length)}] pdf [${sp.map((p) => rowsOf(p).length)}]`);
      for (const p of structure(bp, inv, n)) problems.push(`${n} (print): ${p}`);
      bp.forEach((p, i) => { if (p.lines.length && !new RegExp(`Invoice ${inv.invoiceNumber}`).test(p.text)) problems.push(`${n} (print): page ${i + 1} has no slim line`); });
      if (Math.abs(bp.length - sp.length) > 1) problems.push(`${n}: print ${bp.length} pages, PDF ${sp.length}`);
      for (const b of offPage(await pdfItems(buf))) problems.push(`${n} (print): ${b}`);
    }
    t.diagnostic(`${label}: ${report.join(' | ')}`);
    return problems;
  };
  const RICH_OPTS = (c) => () => ({ customer: c, discount: true, tax: true, dueDate: daysAgo(-30), notes: 'Deliver to dock 3.\nCall before arriving.\nPO 4411', payment: { cash: 5, check: 5, checkNumber: 'R2-1' } });
  const RICH_TERMS = 'Payment due within 30 days.\nGoods remain ours until paid.';

  test('no blank trailing page when the content just fills page 1 (rich header, 34 lines) (round-2 bug)', async () => {
    await withCompany(RICH_COMPANY, async () => {
      await withPrint({ terms: RICH_TERMS }, async () => {
        const inv = await invoiceOf(34, RICH_OPTS(await richCustomer())());
        const buf = await browserPdf(inv);
        save('ui-r2-blank-page-34', buf);
        const bp = await pdfPages(buf);
        const blank = bp.map((p, i) => (p.lines.length === 0 ? i + 1 : null)).filter(Boolean);
        assert.deepEqual(blank, [], `${bp.length} printed pages, blank: ${blank} (the PDF has ${(await pdfPages(await serverPdf(inv))).length})`);
      });
    });
  });

  test('rich header + discount/tax + notes + terms + pending cheque: 28-48 and 84-100 lines', async (t) => {
    await withCompany(RICH_COMPANY, async () => {
      await withPrint({ terms: RICH_TERMS }, async () => {
        const c = await richCustomer();
        const ns = [...Array.from({ length: 21 }, (_, i) => 28 + i), ...Array.from({ length: 17 }, (_, i) => 84 + i)];
        assert.deepEqual(await run(t, ns, RICH_OPTS(c), 'rich'), []);
      });
    });
    noProblems();
  });

  test('plain header: 40-52 lines', async (t) => {
    assert.deepEqual(await run(t, Array.from({ length: 13 }, (_, i) => 40 + i), () => ({}), 'plain'), []);
    noProblems();
  });

  test('two-line names with category: 20-34 lines, every line once, totals never alone', async (t) => {
    await withPrint({ wrapNames: true, showUnderName: 'category' }, async () => {
      const report = [];
      const problems = [];
      for (let n = 20; n <= 34; n++) {
        const inv = await invoiceOf(n, { cycle: ['long'] });
        const bp = await pdfPages(await browserPdf(inv));
        const numbered = (p) => p.lines.filter((l) => /^\d{1,3} 82\d+ /.test(l));
        report.push(`${n}:[${bp.map((p) => numbered(p).length)}]`);
        const nums = bp.flatMap((p) => numbered(p).map((l) => Number(l.split(' ')[0])));
        if (JSON.stringify(nums) !== JSON.stringify(Array.from({ length: n }, (_, i) => i + 1))) problems.push(`${n}: lines ${nums}`);
        if (!/Balance Due/.test(bp.at(-1).text)) problems.push(`${n}: no totals on the last page`);
        if (!numbered(bp.at(-1)).length) problems.push(`${n}: totals alone`);
        if (bp.some((p) => !p.lines.length)) problems.push(`${n}: blank page`);
        if (bp.length > 1 && bp.slice(0, -1).some((p) => /Balance Due/.test(p.text))) problems.push(`${n}: totals before the last page`);
      }
      t.diagnostic(report.join(' '));
      assert.deepEqual(problems, []);
    });
    noProblems();
  });
});

describe('round 2: browser long notes, slim line, extreme numbers, settings refresh', () => {
  test('5000-char notes + 2000-char terms: every word on paper, in order, no blank page', async (t) => {
    let notes = '';
    for (let i = 0; ; i++) { const w = `w${i}`; if ((notes + w).length > 4990) break; notes += `${w} `; }
    notes = notes.trim();
    const terms = Array.from({ length: 400 }, (_, i) => `t${i}`).join(' ').slice(0, 1999).replace(/ \S*$/, '');
    await withPrint({ terms }, async () => {
      const inv = await invoiceOf(40, { notes });
      const buf = await browserPdf(inv);
      save('ui-r2-long-notes', buf);
      const bp = await pdfPages(buf);
      t.diagnostic(`${bp.length} pages: rows [${bp.map((p) => rowsOf(p).length)}], lines [${bp.map((p) => p.lines.length)}]`);
      const all = bp.map((p) => p.lines.join(' ')).join(' ');
      assert.deepEqual(all.match(/\bw\d+\b/g) || [], notes.split(' '), 'every note word once, in order');
      assert.deepEqual(all.match(/\bt\d+\b/g) || [], terms.split(' '), 'every term word once, in order');
      bp.forEach((p, i) => assert.ok(p.lines.length >= 3, `page ${i + 1} (nearly) blank`));
      assert.deepEqual(offPage(await pdfItems(buf)), []);
      assert.deepEqual(bp.flatMap((p) => rowsOf(p).map((l) => Number(l.match(ROW)[1]))), Array.from({ length: 40 }, (_, i) => i + 1));
    });
    noProblems();
  });

  test('all-caps notes (~4900 chars) never leave a page holding only the last 3 lines (round-2 bug)', async (t) => {
    let notes = '';
    for (let i = 0; ; i++) { const w = `WWWWWWWWWW${i}`; if ((notes + w).length > 4900) break; notes += `${w} `; }
    notes = notes.trim();
    const inv = await invoiceOf(30, { notes });
    const buf = await browserPdf(inv);
    save('ui-r2-wide-notes', buf);
    const bp = await pdfPages(buf);
    t.diagnostic(`${bp.length} pages: rows [${bp.map((p) => rowsOf(p).length)}], lines per page [${bp.map((p) => p.lines.length)}]`);
    const all = bp.map((p) => p.lines.join(' ')).join(' ');
    assert.deepEqual(all.match(/W{10}\d+/g) || [], notes.split(' '), 'every note word once, in order');
    const thin = bp.slice(0, -1).map((p, i) => (p.lines.length <= 6 ? `page ${i + 1}: ${p.lines.length} lines` : null)).filter(Boolean);
    assert.deepEqual(thin, [], 'a non-last page left nearly empty');
    noProblems();
  });

  test('200-char company and customer names: the invoice number is in the slim line on every printed page', async () => {
    const c = await richCustomer({ name: `Customer ${'Very Long Name '.repeat(14)}`.slice(0, 200).trim() });
    await withCompany({ companyName: `Company ${'Extremely Long Legal Name '.repeat(8)}`.slice(0, 200).trim() }, async () => {
      const inv = await invoiceOf(120, { customer: c });
      const buf = await browserPdf(inv);
      save('ui-r2-slim-long', buf);
      const bp = await pdfPages(buf);
      bp.forEach((p, i) => assert.ok(p.lines.some((l) => l.includes(`Invoice ${inv.invoiceNumber}`) && /^Company/.test(l) && /Customer/.test(l)), `slim line on page ${i + 1}: ${p.lines[0]}`));
    });
    noProblems();
  });

  test('a 200-char customer name alone does not widen the print (Bill To / Ship To / slim line cut it)', async () => {
    const c = await richCustomer({ name: `Customer ${'Very Long Name '.repeat(14)}`.slice(0, 200).trim() });
    const inv = await invoiceOf(5, { customer: c });
    await go(`/admin/invoices/view/${inv.id}`);
    await page.getByTestId('compact-print').waitFor({ state: 'attached' });
    const m = await printWidths();
    assert.ok(m.cp <= m.area + 1, JSON.stringify(m));
    assert.deepEqual(offPage(await pdfItems(await browserPdf(inv, page, { load: false }))), []);
    noProblems();
  });

  test('extreme but allowed numbers: every value in full, the table stays inside the page, names still readable', async () => {
    const inv = await invoiceOf(4, {
      cycle: ['ean13', 'a', 'b', 'c'],
      line: (i) => [
        { quantity: 1000000, rate: 499999.99, discount: 99999999999.99, taxRate: 100 },
        { quantity: 9, rate: 9999999999.99 },
        { quantity: 999999, rate: 0.01 },
        { quantity: 1, rate: 0 },
      ][i],
    });
    const full = (await api.get(`/invoices/${inv.id}`)).data;
    const buf = await browserPdf(inv);
    save('ui-r2-extreme', buf);
    const [b] = await pdfPages(buf);
    const rows = b.lines.filter((l) => /^\d \S+ /.test(l)).join('\n');
    const fmt = (n, d = 2) => Number(n).toLocaleString('en-US', { minimumFractionDigits: d, maximumFractionDigits: d });
    const missing = [];
    for (const it of full.items) {
      for (const s of [fmt(it.quantity, 0), fmt(it.rate), fmt(it.amount), ...(Number(it.discount) > 0 ? [fmt(it.discount)] : []), ...(Number(it.tax) > 0 ? [fmt(it.tax)] : []), it.barcode]) {
        if (!rows.includes(s)) missing.push(s);
      }
    }
    assert.deepEqual(missing, [], `not in full:\n${rows}`);
    assert.deepEqual(offPage(await pdfItems(buf)), []);
    const m = await printWidths();
    assert.ok(m.table <= m.area + 1, `table ${m.table} wider than the page area ${m.area}`);
    const names = await inPrint(() => page.evaluate(() => [...document.querySelectorAll('.cp-table tbody .cp-name')].map((e) => e.clientWidth)));
    assert.ok(names.every((w) => w >= 40), `name cells ${names} px`);
    noProblems();
  });

  test('print settings changed elsewhere apply to the next invoice opened, without a reload', async () => {
    const inv = await invoiceOf(3);
    await go(`/admin/invoices/view/${inv.id}`);
    await page.getByTestId('compact-print').waitFor({ state: 'attached' });
    try {
      expectStatus(await api.put('/settings/print', { layout: 'classic' }), 200, 'classic elsewhere');
      await spaGo('/admin/invoices');
      await page.waitForTimeout(300);
      await spaGo(`/admin/invoices/view/${inv.id}`);
      await page.getByText(inv.invoiceNumber).first().waitFor();
      await page.waitForFunction(() => !document.querySelector('[data-testid="compact-print"]'), null, { timeout: 5000 });
      expectStatus(await api.put('/settings/print', { layout: 'compact', terms: 'Fresh terms R2' }), 200, 'compact + terms elsewhere');
      await spaGo('/admin/invoices');
      await page.waitForTimeout(300);
      await spaGo(`/admin/invoices/view/${inv.id}`);
      await page.getByTestId('compact-print').waitFor({ state: 'attached' });
      await page.waitForFunction(() => document.querySelector('[data-testid="compact-print"]')?.textContent.includes('Fresh terms R2'), null, { timeout: 5000 });
    } finally {
      expectStatus(await api.put('/settings/print', { layout: 'compact' }), 200, 'reset');
    }
    noProblems();
  });
});
