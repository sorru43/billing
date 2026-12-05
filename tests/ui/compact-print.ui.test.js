// Module 7 in a headless browser: the invoice page prints the compact layout. Chrome's own print to PDF
// (page.pdf, the same engine as the Print button) is read back page by page.
// Own database and port: billing_autotest_print_ui on 3787.
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { startServer, Api, ADMIN, expectStatus, today } from '../lib/harness.js';
import * as fx from '../lib/fixtures.js';
import { launch, newPage, loginUI, shot, toast } from '../lib/browser.js';
import { pdfPages, pdfTextItems } from '../lib/pdf.js';

let srv;
let api;
let browser;
let page;
let prods;

// longer than the description column even now that it takes all the room the numbers leave
const LONG = 'Swisher Sweets Cigarillos Grape 2 for 99c Pouch Display Box of 30 Pouches Extra Long Name That Goes On And On Past The Column Edge';
before(async () => {
  srv = await startServer({ name: 'billing_autotest_print_ui', port: 3787 });
  api = await new Api(srv.url).login(ADMIN.email, ADMIN.password);
  const cat = await fx.category(api, 'Tobacco UI');
  prods = [];
  for (const [i, name] of [LONG, 'Backwoods Honey Berry 5pk', 'Bic Classic Lighters 50ct Tray'].entries()) {
    const r = await api.post('/products', {
      name, cost: 1, selling_price: 5 + i, top_customer_price: 5 + i, jobber_price: 5 + i, quantity: 100000, category_id: cat.id, barcode: `82000000${1000 + i}`,
    });
    prods.push(expectStatus(r, 201, 'product').data);
  }
  browser = await launch();
  page = await newPage(browser);
  await loginUI(page, srv.url, ADMIN.email, ADMIN.password);
});
after(async () => {
  await browser?.close();
  await srv?.stop();
});

const go = (path) => page.goto(`${srv.url}${path}`);
const noProblems = () => assert.deepEqual(page.problems, [], 'no console errors or page errors');

async function bigInvoice(n, { notes = '', payment } = {}) {
  const items = Array.from({ length: n }, (_, i) => ({ productId: prods[i % prods.length].id, quantity: 1 + (i % 9), rate: 2.5 + (i % 5) }));
  const body = { invoiceDate: today(), customerName: 'Print Walk-in', customerAddress: '9 Dock Rd\nNewark NJ', priceLevel: 'selling', items, payment: payment || { isNotPaid: true }, notes };
  return expectStatus(await api.post('/invoices', body), 201, 'invoice').data;
}

// Open the invoice and print it with Chrome to PDF (A4, CSS page size), returning the PDF.
async function printPdf(inv) {
  await go(`/admin/invoices/view/${inv.id}`);
  await page.getByText(inv.invoiceNumber).first().waitFor();
  await page.getByTestId('compact-print').waitFor({ state: 'attached' });
  await page.evaluate(() => document.fonts.ready);
  await page.emulateMedia({ media: null }); // page.pdf prints with print CSS unless screen is forced
  const buf = await page.pdf({ format: 'A4', preferCSSPageSize: true, printBackground: true });
  const dir = process.env.SHOTS_DIR || path.join(os.tmpdir(), 'billing-ui-shots');
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(path.join(dir, `print-${inv.items?.length || 0}-lines.pdf`), buf); // to look at
  return buf;
}
// ...and its pages' text
const printPages = async (inv) => pdfPages(await printPdf(inv));
const ROW = /^(\d+) (\d{6,}) (.+?) ([\d,]+) ([\d,]+\.\d\d) ([\d,]+\.\d\d)$/;

test('screen keeps its view; the compact copy only appears when printing', async () => {
  const inv = await bigInvoice(5);
  await go(`/admin/invoices/view/${inv.id}`);
  await page.locator('.invoice-sheet').waitFor();
  assert.equal(await page.getByTestId('compact-print').isVisible(), false, 'hidden on screen');
  await page.emulateMedia({ media: 'print' });
  try {
    assert.equal(await page.getByTestId('compact-print').isVisible(), true, 'shown on paper');
    assert.equal(await page.locator('.invoice-sheet').isVisible(), false, 'the screen sheet does not print');
    const fonts = await page.locator('.cp-table tbody td').first().evaluate((el) => {
      const s = getComputedStyle(el);
      return { size: s.fontSize, weight: s.fontWeight };
    });
    assert.equal(fonts.weight, '400', 'normal weight lines');
    assert.ok(Math.abs(parseFloat(fonts.size) - (8.5 * 96) / 72) < 0.5, `8.5pt text (got ${fonts.size})`);
    const head = await page.locator('.cp-cols th').first().evaluate((el) => getComputedStyle(el).fontWeight);
    assert.equal(head, '700', 'bold column headers');
    await shot(page, 'print-01-compact-print-media');
  } finally {
    await page.emulateMedia({ media: null });
  }
  noProblems();
});

test('30 lines print on one A4 page with the totals', async () => {
  const inv = await bigInvoice(30, { notes: 'Leave at the back door.' });
  const pages = await printPages(inv);
  assert.equal(pages.length, 1, `${pages.length} pages`);
  const p = pages[0];
  assert.match(p.text, /INVOICE/);
  assert.match(p.text, /# Item Code Description Qty Unit Price Amount/);
  assert.equal(p.lines.filter((l) => ROW.test(l)).length, 30);
  assert.match(p.text, /Total items: 30/);
  assert.match(p.text, /Balance Due/);
  assert.match(p.text, /Leave at the back door\./);
  noProblems();
});

test('100 lines: at most 3 pages, column header on every page, totals on the last, one line per item', async () => {
  const inv = await bigInvoice(100);
  const pages = await printPages(inv);
  assert.ok(pages.length <= 3 && pages.length >= 2, `${pages.length} pages`);
  const seen = [];
  pages.forEach((p, i) => {
    assert.match(p.text, /# Item Code Description Qty Unit Price Amount/, `header on page ${i + 1}`);
    assert.match(p.text, new RegExp(`Invoice ${inv.invoiceNumber}`), `slim line on page ${i + 1}`);
    const last = i === pages.length - 1;
    assert.equal(/Balance Due/.test(p.text), last, `totals only on the last page (page ${i + 1})`);
    const rows = p.lines.filter((l) => ROW.test(l)).map((l) => Number(l.match(ROW)[1]));
    if (!last) assert.ok(rows.length >= 30, `page ${i + 1}: ${rows.length} lines`);
    seen.push(...rows);
  });
  assert.deepEqual(seen, Array.from({ length: 100 }, (_, i) => i + 1));
  // on paper the long name is cut with "…" (it does not wrap)
  const longRows = pages.flatMap((p) => p.lines).filter((l) => ROW.test(l) && l.includes('Swisher Sweets'));
  assert.ok(longRows.length > 10);
  for (const l of longRows) assert.match(l, /Swisher Sweets.*…/, l);
  // every row has the same height, measured at A4 width (210 mm ≈ 794 px)
  const before = page.viewportSize();
  await page.setViewportSize({ width: 794, height: 1123 });
  await page.emulateMedia({ media: 'print' });
  try {
    const heights = await page.locator('.cp-table tbody tr:not(.cp-end-row)').evaluateAll((trs) => [...new Set(trs.map((t) => Math.round(t.getBoundingClientRect().height)))]);
    assert.equal(heights.length, 1, `one row height, got ${heights}`);
    assert.ok(heights[0] <= 21, `row ≈ 5.2 mm (got ${heights[0]}px)`);
    const cut = await page.locator('.cp-name').first().evaluate((el) => el.scrollWidth > el.clientWidth);
    assert.equal(cut, true, 'the long name is cut with an ellipsis');
  } finally {
    await page.emulateMedia({ media: null });
    await page.setViewportSize(before);
  }
  noProblems();
});

test('print and PDF agree: same lines on page 1, same page count', async () => {
  const inv = await bigInvoice(100);
  const browserPages = await printPages(inv);
  const r = await api.get(`/invoices/${inv.id}/pdf`);
  const serverPages = await pdfPages(Buffer.from(await r.res.arrayBuffer()));
  assert.equal(browserPages.length, serverPages.length, 'same number of pages');
  const firstRows = (pages) => pages[0].lines.filter((l) => /^\d+ \d{6,} /.test(l)).length;
  assert.ok(Math.abs(firstRows(browserPages) - firstRows(serverPages)) <= 3, `page 1 lines: print ${firstRows(browserPages)}, PDF ${firstRows(serverPages)}`);
  noProblems();
});

test('every printed page is numbered "Page x of N", like the PDF', async () => {
  const inv = await bigInvoice(100);
  const pages = await printPages(inv);
  assert.ok(pages.length >= 2, `${pages.length} pages`);
  pages.forEach((p, i) => assert.match(p.text, new RegExp(`Page ${i + 1} of ${pages.length}`), `page ${i + 1}`));
  const one = await printPages(await bigInvoice(3));
  assert.equal(one.length, 1);
  assert.match(one[0].text, /Page 1 of 1/);
  noProblems();
});

test('notes longer than a page print in full; the totals page is topped by the slim line', async () => {
  const notes = Array.from({ length: 150 }, (_, i) => `Note line ${i + 1}`).join('\n');
  const inv = await bigInvoice(30, { notes });
  const pages = await printPages(inv);
  assert.ok(pages.length >= 2, `${pages.length} pages`);
  const all = pages.flatMap((p) => p.lines).join('\n');
  const missing = Array.from({ length: 150 }, (_, i) => `Note line ${i + 1}`).filter((s) => !new RegExp(`${s}\\b`).test(all));
  assert.deepEqual(missing, [], 'every note line printed');
  // the money (kept whole) starts right under the lines; the notes run on below it, so no page is left empty
  assert.match(pages[0].text, /Balance Due/, 'money on page 1');
  assert.ok(pages[0].lines.includes('Note line 1'), 'notes start on page 1');
  pages.forEach((p, i) => assert.match(p.text, new RegExp(`Invoice ${inv.invoiceNumber}`), `slim line on page ${i + 1}`));
  noProblems();
});

test('the totals never print alone: the last lines go over with them', async () => {
  for (const n of [44, 46, 48]) {
    const pages = await printPages(await bigInvoice(n, { notes: 'Two lines\nof notes' }));
    const last = pages.at(-1);
    assert.match(last.text, /Balance Due/);
    assert.ok(last.lines.some((l) => ROW.test(l)), `${n} lines: item lines on the last page (${pages.length} pages)`);
    assert.equal(pages.flatMap((p) => p.lines.filter((l) => ROW.test(l))).length, n, `${n} lines: every line once`);
  }
  noProblems();
});

test('pending ACH prints on the totals, not as paid', async () => {
  const c = await fx.customer(api);
  const items = [{ productId: prods[1].id, quantity: 2, rate: 10 }];
  const inv = expectStatus(await api.post('/invoices', {
    invoiceDate: today(), customerName: c.name, customerId: c.id, priceLevel: 'selling', items, payment: { ach: 5, achReference: 'ACH-UIP' },
  }), 201, 'invoice').data;
  const [p] = await printPages(inv);
  assert.match(p.text, /Pending clearance: ACH #ACH-UIP \$5\.00/);
  assert.match(p.text, /Balance Due \$20\.00/);
  noProblems();
});

test('real-length pending references print in full (wrapped), the amounts inside the column', async () => {
  const c = await fx.customer(api);
  const items = [{ productId: prods[1].id, quantity: 2000, rate: 10 }];
  const inv = expectStatus(await api.post('/invoices', {
    invoiceDate: today(), customerName: c.name, customerId: c.id, priceLevel: 'selling', items,
    payment: { ach: 12345.67, achReference: '091000019876543', wire: 2345.67, wireReference: '20261130MMQFMP2K000123' },
  }), 201, 'invoice').data;
  const [p] = await printPages(inv);
  const flat = p.text.replace(/\s+/g, '');
  // (the amount sits on the label's first line, so it may come between the method and a wrapped reference)
  assert.match(p.text, /Pending clearance: ACH/);
  assert.ok(flat.includes('#091000019876543'), p.text);
  assert.match(p.text, /Pending clearance: Wire/);
  assert.ok(flat.includes('#20261130MMQFMP2K000123'), p.text);
  assert.doesNotMatch(p.text, /#\w*…/);
  noProblems();
});

// The counts, notes, terms and money sit at the foot of the last page, printed and as the PDF alike.
async function expectBlockAtFoot(n, notes = '') {
  const inv = await bigInvoice(n, { notes });
  const pdf = await api.get(`/invoices/${inv.id}/pdf`);
  const both = { print: await pdfTextItems(await printPdf(inv)), pdf: await pdfTextItems(Buffer.from(await pdf.res.arrayBuffer())) };
  assert.equal(both.print.length, both.pdf.length, `${n} lines: same page count printed and as the PDF`);
  for (const [kind, pages] of Object.entries(both)) {
    const last = pages.at(-1);
    const at = (re) => last.items.find((it) => re.test(it.s));
    const due = at(/^Balance Due$/);
    const count = at(/^Total items:/);
    assert.ok(due && count, `${kind} ${n} lines: totals and counts on the last page`);
    // PDF y grows upward: the status line sits just above the 8 mm bottom margin (22.7 pt)
    assert.ok(due.y < 60, `${kind} ${n} lines: Balance Due at ${due.y.toFixed(1)} pt from the bottom`);
    const subtotal = at(/^Subtotal$/);
    assert.ok(subtotal && Math.abs(count.y - subtotal.y) < 3, `${kind} ${n} lines: the counts sit level with Subtotal`);
    const status = at(/^Status:/);
    assert.ok(status.y > 22, `${kind} ${n} lines: inside the margin (${status.y.toFixed(1)})`);
    // no line row level with or under the block: line amounts print bare (2.50), the block's money with a $
    const strays = last.items.filter((it) => /^\d+\.\d\d$/.test(it.s) && it.y < subtotal.y + 4);
    assert.equal(strays.length, 0, `${kind} ${n}: no line row printed inside or under the block`);
  }
}

test('notes and totals sit at the foot of the last page, with 1 line or many, printed and as the PDF', async () => {
  for (const n of [1, 12, 29, 45, 100]) await expectBlockAtFoot(n, n === 12 ? 'Deliver to the back door' : '');
  noProblems();
});

test('...and with two-line names and terms on the block', async () => {
  expectStatus(await api.put('/settings/print', { layout: 'compact', wrapNames: true, terms: 'Goods remain ours until paid in full. Returns within 7 days with the invoice.' }), 200, 'print settings');
  try {
    for (const n of [1, 29]) await expectBlockAtFoot(n, 'Deliver to the back door');
  } finally {
    expectStatus(await api.put('/settings/print', { layout: 'compact' }), 200, 'reset');
  }
  noProblems();
});

test('Settings → Invoice Print: classic prints the old sheet; terms and category show on the compact one', async () => {
  await go('/admin/settings/company-settings');
  const box = page.getByTestId('print-settings');
  await box.getByText('Compact wholesale (recommended)').waitFor();
  assert.equal(await box.getByRole('radio', { name: /Compact wholesale/ }).isChecked(), true);
  await box.scrollIntoViewIfNeeded();
  await shot(page, 'print-02-settings');
  try {
    await box.getByRole('radio', { name: /Classic/ }).check();
    await box.getByRole('button', { name: /Save|Update/ }).click();
    await toast(page, /Print settings saved/);
    const inv = await bigInvoice(3);
    await go(`/admin/invoices/view/${inv.id}`);
    await page.locator('.invoice-sheet').waitFor();
    assert.equal(await page.getByTestId('compact-print').count(), 0, 'no compact copy with the classic layout');
    await page.emulateMedia({ media: 'print' });
    assert.equal(await page.locator('.invoice-sheet').isVisible(), true, 'the classic sheet prints');
    await page.emulateMedia({ media: null });

    await go('/admin/settings/company-settings');
    await box.getByRole('radio', { name: /Compact wholesale/ }).check();
    await box.getByLabel('Show next to the product name').selectOption('category');
    await box.getByLabel(/Terms/).fill('Goods remain ours until paid in full.');
    await box.getByRole('button', { name: /Save|Update/ }).click();
    await toast(page, /Print settings saved/);
    const inv2 = await bigInvoice(3);
    const [p] = await printPages(inv2);
    assert.match(p.text, /Tobacco UI/);
    assert.match(p.text, /Goods remain ours until paid in full\./);
  } finally {
    expectStatus(await api.put('/settings/print', { layout: 'compact' }), 200, 'reset');
  }
  noProblems();
});

test('Company tax number: saved in Settings, printed in the header', async () => {
  await go('/admin/settings/company-settings');
  await page.getByLabel('Tax Number (optional)').fill('NJ-777');
  await page.getByRole('button', { name: /Save|Update/ }).first().click();
  await toast(page, /Company settings saved/);
  try {
    const inv = await bigInvoice(2);
    const [p] = await printPages(inv);
    assert.match(p.text, /Tax No: NJ-777/);
  } finally {
    const company = (await api.get('/settings/company')).data;
    expectStatus(await api.put('/settings/company', { ...company, taxNumber: '' }), 200, 'restore');
  }
  noProblems();
});
