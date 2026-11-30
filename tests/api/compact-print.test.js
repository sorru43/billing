// Module 7: compact wholesale invoice print (PDF side). 30 lines on one A4 page with totals, 100 lines on
// at most 3 pages, header repeated, totals only on the last page, one line per item, settings.
import { test, before, after, describe } from 'node:test';
import assert from 'node:assert/strict';
import { startServer, Api, ADMIN, expectStatus, today } from '../lib/harness.js';
import * as fx from '../lib/fixtures.js';
import { pdfPages, pageCount } from '../lib/pdf.js';

let srv;
let admin;
let prods;

const LONG = 'Swisher Sweets Cigarillos Grape 2 for 99c Pouch Display Box of 30 Pouches Extra Long Name';
before(async () => {
  srv = await startServer({ name: 'billing_autotest_print' });
  admin = await new Api(srv.url).login(ADMIN.email, ADMIN.password);
  const cat = await fx.category(admin, 'Tobacco Print');
  const brand = expectStatus(await admin.post('/brands', { name: 'Swisher Print' }), 201, 'brand').data;
  prods = [];
  for (const [i, name] of [LONG, 'Backwoods Honey Berry 5pk', 'Bic Classic Lighters 50ct Tray', 'Raw Classic King Size Slim'].entries()) {
    const r = await admin.post('/products', {
      name, cost: 1, selling_price: 5 + i, top_customer_price: 5 + i, jobber_price: 5 + i, quantity: 100000,
      category_id: cat.id, brand_id: i === 0 ? brand.id : null, barcode: `81000000${1000 + i}`,
    });
    prods.push(expectStatus(r, 201, 'product').data);
  }
});
after(async () => {
  await srv?.stop();
});

const pdfOf = async (id) => {
  const r = await admin.get(`/invoices/${id}/pdf`);
  assert.equal(r.status, 200, 'pdf');
  assert.match(r.headers.get('content-type'), /application\/pdf/);
  return Buffer.from(await r.res.arrayBuffer());
};

// An invoice with `n` lines (cycling the products), optional discount / tax on some lines.
async function bigInvoice(n, { customer, discount = false, tax = false, payment, notes = '' } = {}) {
  const items = Array.from({ length: n }, (_, i) => ({
    productId: prods[i % prods.length].id, quantity: 1 + (i % 9), rate: 2.5 + (i % 5),
    ...(discount && i % 4 === 0 ? { discount: 1 } : {}), ...(tax && i % 3 === 0 ? { taxRate: 6.625 } : {}),
  }));
  const body = {
    invoiceDate: today(), customerName: customer ? customer.name : 'Walk-in Print', customerId: customer?.id || null,
    customerAddress: customer?.address || '', customerPhone: customer?.phone || '',
    priceLevel: 'selling', items, payment: payment || { isNotPaid: true }, notes,
  };
  return expectStatus(await admin.post('/invoices', body), 201, 'invoice').data;
}

const ROW = /^(\d+) (\S+) (.+?) ([\d,]+) ([\d,]+\.\d\d)(?: ([\d,]+\.\d\d))*$/; // # code description qty price … amount

describe('settings', () => {
  test('defaults: compact, one-line names, nothing next to the name, no terms', async () => {
    assert.deepEqual((await admin.get('/settings/print')).data, { layout: 'compact', wrapNames: false, showUnderName: 'none', terms: '' });
  });

  test('saving checks the values; staff can read but not change them', async () => {
    expectStatus(await admin.put('/settings/print', { layout: 'tiny' }), 422, 'bad layout');
    expectStatus(await admin.put('/settings/print', { layout: 'compact', showUnderName: 'sku' }), 422, 'bad showUnderName');
    expectStatus(await admin.put('/settings/print', { layout: 'compact', terms: 'x'.repeat(2001) }), 422, 'terms too long');
    expectStatus(await admin.put('/settings/print', { layout: 'compact', wrapNames: 'yes' }), 422, 'wrapNames not boolean');
    const staff = await fx.staff(admin, srv.url, { invoices: { view: true } });
    assert.equal((await staff.get('/settings/print')).data.layout, 'compact');
    expectStatus(await staff.put('/settings/print', { layout: 'classic' }), 403, 'staff cannot change');
    const r = expectStatus(await admin.put('/settings/print', { layout: 'compact', terms: '  Net 30  ' }), 200, 'save');
    assert.equal(r.data.terms, 'Net 30', 'trimmed');
    expectStatus(await admin.put('/settings/print', { layout: 'compact' }), 200, 'reset');
  });
});

describe('compact PDF', () => {
  test('30 lines → one page with header, totals and "Page 1 of 1"', async () => {
    const inv = await bigInvoice(30, { notes: 'Deliver to the back door.' });
    const buf = await pdfOf(inv.id);
    assert.equal(pageCount(buf), 1);
    const [p] = await pdfPages(buf);
    assert.match(p.text, /INVOICE/);
    assert.match(p.text, new RegExp(inv.invoiceNumber));
    assert.match(p.text, /Page 1 of 1/);
    assert.match(p.text, /BILL TO[\s\S]*SHIP TO|SHIP TO[\s\S]*BILL TO/);
    assert.match(p.text, /# Item Code Description Qty Unit Price Amount/);
    assert.doesNotMatch(p.text, /Continued on next page/);
    assert.match(p.text, /Total items: 30/);
    assert.match(p.text, /Balance Due \$[\d,]+\.\d\d/);
    assert.match(p.text, /Deliver to the back door\./);
    const rows = p.lines.filter((l) => ROW.test(l));
    assert.equal(rows.length, 30, 'all 30 lines on page 1');
  });

  test('100 lines → at most 3 pages; header on every page; totals only on the last; every line once', async () => {
    const inv = await bigInvoice(100, { discount: true, tax: true });
    const buf = await pdfOf(inv.id);
    const pages = await pdfPages(buf);
    assert.ok(pages.length <= 3, `${pages.length} pages`);
    assert.ok(pages.length >= 2);
    const seen = [];
    pages.forEach((p, i) => {
      assert.match(p.text, /# Item Code Description Qty Unit Price Disc Tax Amount/, `column header on page ${i + 1}`);
      assert.match(p.text, new RegExp(`Page ${i + 1} of ${pages.length}`), `page number on page ${i + 1}`);
      const last = i === pages.length - 1;
      assert.equal(/Balance Due/.test(p.text), last, `totals only on the last page (page ${i + 1})`);
      assert.equal(/Continued on next page/.test(p.text), !last, `"Continued" on page ${i + 1}`);
      if (i > 0) assert.match(p.lines[0], new RegExp(`Invoice ${inv.invoiceNumber}`), 'slim line names the invoice');
      const rows = p.lines.filter((l) => ROW.test(l)).map((l) => Number(l.match(ROW)[1]));
      assert.ok(i === pages.length - 1 || rows.length >= 30, `at least 30 lines on page ${i + 1} (got ${rows.length})`);
      seen.push(...rows);
    });
    assert.deepEqual(seen, Array.from({ length: 100 }, (_, i) => i + 1), 'lines 1..100, in order, once each');
  });

  test('long names stay on one line, cut with "…"; no currency symbol on the lines', async () => {
    const inv = await bigInvoice(8);
    const [p] = await pdfPages(await pdfOf(inv.id));
    const rows = p.lines.filter((l) => ROW.test(l));
    assert.equal(rows.length, 8);
    const longRows = rows.filter((l) => l.includes('Swisher Sweets'));
    assert.ok(longRows.length >= 2);
    for (const l of longRows) assert.match(l, /Swisher Sweets.*…/, l);
    assert.ok(rows.every((l) => !l.includes('$')), 'no $ on item lines');
  });

  test('Disc and Tax columns only when some line has one', async () => {
    const plain = (await pdfPages(await pdfOf((await bigInvoice(3)).id)))[0].text;
    assert.match(plain, /Unit Price Amount/);
    assert.doesNotMatch(plain, /\bDisc\b|\bTax\b(?! No)/);
    const disc = (await pdfPages(await pdfOf((await bigInvoice(5, { discount: true })).id)))[0].text;
    assert.match(disc, /Unit Price Disc Amount/);
    assert.match(disc, /Discount −\$/);
    const tax = (await pdfPages(await pdfOf((await bigInvoice(4, { tax: true })).id)))[0].text;
    assert.match(tax, /Unit Price Tax Amount/);
  });

  test('Bill To: saved customer company and tax number; company tax number in the header', async () => {
    const c = expectStatus(await admin.post('/customers', { name: 'Print Buyer LLC', company: 'Buyer Holdings', taxNumber: 'TX-77', address: '55 Market St\nNewark NJ', phone: '555-0199' }), 201, 'customer').data;
    const company = (await admin.get('/settings/company')).data;
    expectStatus(await admin.put('/settings/company', { ...company, taxNumber: 'NJ-123456' }), 200, 'company tax');
    try {
      const inv = await bigInvoice(2, { customer: c });
      const full = (await admin.get(`/invoices/${inv.id}`)).data;
      assert.equal(full.customerCompany, 'Buyer Holdings');
      assert.equal(full.customerTaxNumber, 'TX-77');
      const [p] = await pdfPages(await pdfOf(inv.id));
      assert.match(p.text, /Tax No: NJ-123456/);
      assert.match(p.text, /Buyer Holdings/);
      assert.match(p.text, /Tax No: TX-77/);
      assert.match(p.text, /55 Market St/);
    } finally {
      expectStatus(await admin.put('/settings/company', { ...company, taxNumber: '' }), 200, 'restore');
    }
  });

  test('pending ACH shows on the totals, not counted as paid', async () => {
    const c = await fx.customer(admin);
    const inv = await bigInvoice(2, { customer: c, payment: { ach: 5, achReference: 'ACH-PRN' } });
    const [p] = await pdfPages(await pdfOf(inv.id));
    assert.match(p.text, /Pending clearance: ACH #ACH-PRN \$5\.00/);
    assert.match(p.text, new RegExp(`Balance Due \\$${Number(inv.total).toFixed(2)}`));
  });

  test('real-length pending references (15-digit ACH trace, 22-char wire ref) print in full', async () => {
    const c = await fx.customer(admin);
    const items = [{ productId: prods[1].id, quantity: 2000, rate: 10 }];
    const inv = expectStatus(await admin.post('/invoices', {
      invoiceDate: today(), customerName: c.name, customerId: c.id, priceLevel: 'selling', items,
      payment: { ach: 12345.67, achReference: '091000019876543', wire: 2345.67, wireReference: '20261130MMQFMP2K000123' },
    }), 201, 'invoice').data;
    const [p] = await pdfPages(await pdfOf(inv.id));
    const flat = p.text.replace(/\s+/g, '');
    // (the amount sits on the label's first line, so it may come between the method and a wrapped reference)
  assert.match(p.text, /Pending clearance: ACH/);
  assert.ok(flat.includes('#091000019876543'), p.text);
    assert.match(p.text, /Pending clearance: Wire/);
  assert.ok(flat.includes('#20261130MMQFMP2K000123'), p.text);
    assert.doesNotMatch(p.text, /#[\w]*…/, 'no reference cut');
    assert.match(p.text, /\$12,345\.67/);
  });

  test('settings: category / brand next to the name, two-line names, terms, classic layout', async () => {
    const inv = await bigInvoice(4);
    try {
      expectStatus(await admin.put('/settings/print', { layout: 'compact', showUnderName: 'category', terms: 'Goods remain ours until paid.' }), 200, 'category');
      let [p] = await pdfPages(await pdfOf(inv.id));
      assert.match(p.text, /Tobacco Print/);
      assert.match(p.text, /Terms[\s\S]*Goods remain ours until paid\./);
      const full = (await admin.get(`/invoices/${inv.id}`)).data;
      assert.equal(full.items[0].category, 'Tobacco Print');
      assert.equal(full.items[0].brand, 'Swisher Print');

      expectStatus(await admin.put('/settings/print', { layout: 'compact', showUnderName: 'brand' }), 200, 'brand');
      [p] = await pdfPages(await pdfOf(inv.id));
      assert.match(p.text, /Swisher Print/);
      assert.doesNotMatch(p.text, /Tobacco Print/);

      expectStatus(await admin.put('/settings/print', { layout: 'compact', wrapNames: true }), 200, 'wrap');
      [p] = await pdfPages(await pdfOf(inv.id));
      assert.ok(p.lines.some((l) => /Pouches/.test(l)), 'the long name goes on to a second line');

      expectStatus(await admin.put('/settings/print', { layout: 'classic' }), 200, 'classic');
      [p] = await pdfPages(await pdfOf(inv.id));
      assert.match(p.text, /Bill From/);
      assert.match(p.text, /Invoice Total/);
      assert.doesNotMatch(p.text, /Item Code/);
    } finally {
      expectStatus(await admin.put('/settings/print', { layout: 'compact' }), 200, 'reset');
    }
  });

  test('notes longer than a page run on to the next page in full, under "Notes (continued)"', async () => {
    const notes = Array.from({ length: 150 }, (_, i) => `Note line ${i + 1}`).join('\n');
    const inv = await bigInvoice(30, { notes });
    const pages = await pdfPages(await pdfOf(inv.id));
    assert.ok(pages.length >= 2, `${pages.length} pages`);
    const all = pages.map((p) => p.text).join('\n'); // (a note line can share its height with a totals line)
    for (let i = 1; i <= 150; i++) assert.match(all, new RegExp(`Note line ${i}\\b`), `Note line ${i} printed`);
    assert.equal(pages.filter((p) => /Balance Due/.test(p.text)).length, 1, 'totals printed once');
    assert.match(pages.at(-1).text, /Notes \(continued\)/);
    pages.forEach((p, i) => assert.match(p.text, new RegExp(`Page ${i + 1} of ${pages.length}`)));
  });

  test('the totals never sit alone on a page: the last lines go over with them', async () => {
    for (const n of [41, 42, 43, 44, 45]) {
      const inv = await bigInvoice(n, { notes: 'Two lines\nof notes' });
      const pages = await pdfPages(await pdfOf(inv.id));
      const last = pages.at(-1);
      assert.match(last.text, /Balance Due/);
      assert.ok(last.lines.some((l) => ROW.test(l)), `${n} lines: the last page has item lines (pages ${pages.length})`);
      assert.equal(pages.flatMap((p) => p.lines.filter((l) => ROW.test(l))).length, n, `${n} lines: every line once`);
    }
  });

  test('200 lines (the most an invoice takes) → every line printed, 30+ per page', async () => {
    const inv = await bigInvoice(200);
    const pages = await pdfPages(await pdfOf(inv.id));
    const counts = pages.map((p) => p.lines.filter((l) => ROW.test(l)).length);
    assert.equal(counts.reduce((a, b) => a + b, 0), 200);
    counts.slice(0, -1).forEach((n, i) => assert.ok(n >= 30, `page ${i + 1}: ${n} lines`));
    assert.ok(pages.length <= 5, `${pages.length} pages`);
  });
});
