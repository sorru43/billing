// Module 5 in a headless browser: Settings → Watermark (live preview, save, image upload) and the
// watermark on every printed page (Chrome's print to PDF, read back). Own database and port:
// billing_autotest_wm_ui on 3783.
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { startServer, Api, ADMIN, expectStatus, today } from '../lib/harness.js';
import * as fx from '../lib/fixtures.js';
import { launch, newPage, loginUI, shot, toast } from '../lib/browser.js';
import { pdfPages } from '../lib/pdf.js';
import { solidPng } from '../lib/png.js';

let srv;
let api;
let browser;
let page;
let prod;

before(async () => {
  srv = await startServer({ name: 'billing_autotest_wm_ui', port: 3783 });
  api = await new Api(srv.url).login(ADMIN.email, ADMIN.password);
  prod = await fx.product(api, { name: 'Watermark UI Product', price: 5, quantity: 100000 });
  browser = await launch();
  page = await newPage(browser);
  await loginUI(page, srv.url, ADMIN.email, ADMIN.password);
});
after(async () => {
  await browser?.close();
  await srv?.stop();
});

const go = (p) => page.goto(`${srv.url}${p}`);
const noProblems = () => assert.deepEqual(page.problems, [], 'no console errors or page errors');
const OFF = { enabled: false, type: 'text', text: '', opacity: 0.08, size: 60, angle: -35, color: '#000000', applyTo: ['invoice', 'quotation'] };
// Pictures painted on each page (pdfjs operator lists).
async function imageDraws(buf) {
  const { getDocument, VerbosityLevel, OPS } = await import('pdfjs-dist/legacy/build/pdf.mjs');
  const doc = await getDocument({ data: new Uint8Array(buf), verbosity: VerbosityLevel.ERRORS }).promise;
  const out = [];
  for (let n = 1; n <= doc.numPages; n++) {
    const ops = await (await doc.getPage(n)).getOperatorList();
    out.push(ops.fnArray.filter((x) => x === OPS.paintImageXObject || x === OPS.paintInlineImageXObject).length);
  }
  await doc.destroy();
  return out;
}
const images = (buf) => (buf.toString('latin1').match(/\/Subtype\s*\/Image/g) || []).length;

async function invoice(n) {
  const items = Array.from({ length: n }, (_, i) => ({ productId: prod.id, quantity: 1 + (i % 5), rate: 5 }));
  return expectStatus(await api.post('/invoices', {
    invoiceDate: today(), customerName: 'Watermark UI Walk-in', priceLevel: 'selling', items, payment: { isNotPaid: true },
  }), 201, 'invoice').data;
}
// Open the invoice and print it with Chrome to PDF (A4): the raw PDF and its pages' text.
async function print(inv, name) {
  await go(`/admin/invoices/view/${inv.id}`);
  await page.getByText(inv.invoiceNumber).first().waitFor();
  await page.waitForLoadState('networkidle');
  await page.emulateMedia({ media: null });
  const buf = await page.pdf({ format: 'A4', preferCSSPageSize: true, printBackground: true });
  const dir = process.env.SHOTS_DIR || path.join(os.tmpdir(), 'billing-ui-shots');
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(path.join(dir, `${name}.pdf`), buf);
  return { buf, pages: await pdfPages(buf) };
}
const box = () => page.getByTestId('watermark-settings');

test('Settings → Watermark: off by default; the preview follows every change', async () => {
  await go('/admin/settings/company-settings');
  await box().getByText('Print a watermark').waitFor();
  assert.equal(await box().getByLabel('Print a watermark').isChecked(), false);
  assert.equal(await box().getByRole('radio', { name: 'Text' }).isChecked(), true);
  assert.equal(await box().getByTestId('wm-opacity-value').innerText(), '8%');
  assert.equal(await box().getByTestId('wm-size-value').innerText(), '60% of the page width');
  assert.match(await box().getByTestId('wm-preview').innerText(), /Off: not printed/);

  await box().getByLabel('Print a watermark').check();
  await box().getByLabel('Watermark text').fill('ACME UI');
  const art = box().getByTestId('wm-preview').locator('svg text');
  assert.equal(await art.textContent(), 'ACME UI');
  assert.match(await art.getAttribute('transform'), /rotate\(-35 /);
  await box().getByRole('radio', { name: /Steep/ }).check();
  assert.match(await art.getAttribute('transform'), /rotate\(-45 /);
  // opacity with the keyboard: 8% → 12%
  await box().getByLabel('Opacity').focus();
  for (let i = 0; i < 4; i++) await page.keyboard.press('ArrowRight');
  assert.equal(await box().getByTestId('wm-opacity-value').innerText(), '12%');
  assert.equal(await box().getByTestId('wm-preview').locator('svg g').getAttribute('opacity'), '0.12');
  // never above 30%
  for (let i = 0; i < 40; i++) await page.keyboard.press('ArrowRight');
  assert.equal(await box().getByTestId('wm-opacity-value').innerText(), '30%');
  for (let i = 0; i < 18; i++) await page.keyboard.press('ArrowLeft');
  assert.equal(await box().getByTestId('wm-opacity-value').innerText(), '12%');
  await box().getByLabel('Colour').fill('#aa0000');
  assert.equal(await art.getAttribute('fill'), '#aa0000');
  await box().scrollIntoViewIfNeeded();
  await shot(page, 'wm-01-settings-text');
  await box().getByRole('button', { name: /Save|Update/ }).click();
  await toast(page, /Watermark settings saved/);

  // kept after a reload
  await page.reload();
  await box().getByText('Print a watermark').waitFor();
  assert.equal(await box().getByLabel('Print a watermark').isChecked(), true);
  assert.equal(await box().getByLabel('Watermark text').inputValue(), 'ACME UI');
  assert.equal(await box().getByTestId('wm-opacity-value').innerText(), '12%');
  assert.equal(await box().getByRole('radio', { name: /Steep/ }).isChecked(), true);
  noProblems();
});

test('saving "on" with no text shows the error', async () => {
  await box().getByLabel('Watermark text').fill('');
  await box().getByRole('button', { name: /Save|Update/ }).click();
  await toast(page, /Type the watermark text/);
  await box().getByText('Type the watermark text').first().waitFor();
  await page.reload();
  assert.equal(await box().getByLabel('Watermark text').inputValue(), 'ACME UI', 'nothing saved');
});

test('the text watermark prints on every page of a 3-page invoice; invisible on screen', async () => {
  const inv = await invoice(100);
  await go(`/admin/invoices/view/${inv.id}`);
  await page.getByText(inv.invoiceNumber).first().waitFor();
  const layer = page.getByTestId('print-watermark');
  await layer.waitFor({ state: 'attached' });
  assert.equal(await layer.isVisible(), false, 'not shown on screen');
  await page.emulateMedia({ media: 'print' });
  try {
    assert.equal(await layer.isVisible(), true, 'shown on paper');
    const style = await layer.evaluate((el) => getComputedStyle(el).position);
    assert.equal(style, 'fixed', 'one fixed layer: the browser repeats it on every page');
    const turn = await layer.locator('.wm-text').evaluate((el) => {
      const [a, b] = getComputedStyle(el).transform.match(/-?[\d.e-]+/g).map(Number);
      return Math.round((Math.atan2(b, a) * 180) / Math.PI);
    });
    assert.equal(turn, -45, 'turned as set (Steep, -45°)');
  } finally {
    await page.emulateMedia({ media: null });
  }
  const { pages } = await print(inv, 'wm-print-text-100');
  assert.equal(pages.length, 3, `${pages.length} pages`);
  pages.forEach((p, i) => assert.match(p.text, /ACME UI/, `watermark on page ${i + 1}`));
  // the invoice still reads the same under it
  assert.match(pages.at(-1).text, /Balance Due/);
  noProblems();
});

test('classic layout prints the watermark too', async () => {
  expectStatus(await api.put('/settings/print', { layout: 'classic' }), 200, 'classic');
  try {
    const { pages } = await print(await invoice(40), 'wm-print-classic');
    pages.forEach((p, i) => assert.match(p.text, /ACME UI/, `page ${i + 1}`));
  } finally {
    expectStatus(await api.put('/settings/print', { layout: 'compact' }), 200, 'compact');
  }
  noProblems();
});

test('image watermark: upload, preview, printed centred on every page', async () => {
  const inv = await invoice(100);
  const plain = await print(inv, 'wm-print-before-image');
  await go('/admin/settings/company-settings');
  await box().getByText('Print a watermark').waitFor();
  await box().getByRole('radio', { name: 'Image' }).check();
  await box().getByText('No image yet.', { exact: false }).waitFor();
  const file = path.join(os.tmpdir(), `wm-ui-${process.pid}.png`);
  fs.writeFileSync(file, solidPng(120, 60, [20, 60, 200, 255]));
  await box().getByTestId('wm-file').setInputFiles(file);
  await toast(page, /Watermark image uploaded/);
  const img = box().getByTestId('wm-preview').locator('svg image');
  await img.waitFor({ state: 'attached' });
  assert.match(await img.getAttribute('href'), /\/api\/branding\/logo\/watermark\?v=\d+/);
  await box().scrollIntoViewIfNeeded();
  await shot(page, 'wm-02-settings-image');
  await box().getByRole('button', { name: /Save|Update/ }).click();
  await toast(page, /Watermark settings saved/);

  const withImage = await print(inv, 'wm-print-image-100');
  assert.equal(withImage.pages.length, 3);
  assert.ok(images(withImage.buf) > images(plain.buf), `an image is added (${images(plain.buf)} → ${images(withImage.buf)})`);
  // drawn on every page: each page paints one picture more than without the watermark
  const before = await imageDraws(plain.buf);
  const after = await imageDraws(withImage.buf);
  after.forEach((n, i) => assert.equal(n, before[i] + 1, `page ${i + 1}: ${before[i]} → ${n} pictures`));
  // centred on the sheet, 60% of its width
  await page.setViewportSize({ width: 794, height: 1123 });
  await page.emulateMedia({ media: 'print' });
  try {
    const img = page.getByTestId('print-watermark').locator('img');
    assert.match(await img.getAttribute('src'), /\/api\/branding\/logo\/watermark\?v=\d+/);
    const r = await img.boundingBox();
    assert.ok(Math.abs(r.x + r.width / 2 - 397) < 2 && Math.abs(r.y + r.height / 2 - 561.5) < 2, `centred (${JSON.stringify(r)})`);
    assert.ok(Math.abs(r.width / 794 - 0.6) < 0.01, `60% wide (${r.width})`);
  } finally {
    await page.emulateMedia({ media: null });
    await page.setViewportSize({ width: 1366, height: 900 });
  }
  fs.rmSync(file, { force: true });
  noProblems();
});

test('turning it off removes it from the print', async () => {
  await go('/admin/settings/company-settings');
  await box().getByText('Print a watermark').waitFor();
  await box().getByLabel('Print a watermark').uncheck();
  await box().getByRole('button', { name: /Save|Update/ }).click();
  await toast(page, /Watermark settings saved/);
  const inv = await invoice(5);
  const { pages } = await print(inv, 'wm-print-off');
  assert.equal(await page.getByTestId('print-watermark').count(), 0);
  assert.doesNotMatch(pages.map((p) => p.text).join('\n'), /ACME UI/);
  noProblems();
});

test('a role that may only view settings sees the watermark settings read-only', async () => {
  const staffPage = await newPage(browser);
  try {
    const staff = await fx.staff(api, srv.url, { settings: { view: true } });
    await loginUI(staffPage, srv.url, staff.username, staff.password);
    await staffPage.goto(`${srv.url}/admin/settings/company-settings`);
    const b = staffPage.getByTestId('watermark-settings');
    await b.getByText('Print a watermark').waitFor();
    assert.equal(await b.getByLabel('Print a watermark').isDisabled(), true);
    assert.equal(await b.getByRole('button', { name: /Save|Update/ }).count(), 0);
    assert.deepEqual(staffPage.problems, []);
  } finally {
    await staffPage.context().close();
    expectStatus(await api.put('/settings/watermark', OFF), 200, 'reset');
  }
});
