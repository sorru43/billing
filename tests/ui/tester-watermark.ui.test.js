// Independent QA: Module 5, invoice watermark in a headless browser. Settings card (preview, phone width,
// upload / remove / change image, errors), browser print of every page (compact and classic, text and
// image), invisible and click-through on screen, another tab, a staff user, console errors.
// Own database and port: billing_autotest_qa_wm_ui on 3780.
import { test, before, after, describe } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import zlib from 'node:zlib';
import { getDocument, VerbosityLevel, OPS } from 'pdfjs-dist/legacy/build/pdf.mjs';
import { startServer, Api, ADMIN, expectStatus, today } from '../lib/harness.js';
import * as fx from '../lib/fixtures.js';
import { launch, newPage, loginUI, shot, toast } from '../lib/browser.js';
import { pdfPages, pdfTextItems } from '../lib/pdf.js';
import { solidPng } from '../lib/png.js';

let srv;
let api;
let browser;
let page;
let prod;
const DIR = process.env.SHOTS_DIR || path.join(os.tmpdir(), 'billing-qa-wm-ui');
fs.mkdirSync(DIR, { recursive: true });

before(async () => {
  srv = await startServer({ name: 'billing_autotest_qa_wm_ui', port: 3780 });
  api = await new Api(srv.url).login(ADMIN.email, ADMIN.password);
  prod = await fx.product(api, { name: 'QA WM UI Product', price: 5, quantity: 10000000 });
  browser = await launch();
  page = await newPage(browser);
  await loginUI(page, srv.url, ADMIN.email, ADMIN.password);
});
after(async () => {
  await browser?.close();
  await srv?.stop();
});

const WM = { enabled: true, type: 'text', text: 'QA UI MARK', opacity: 0.12, size: 60, angle: -35, color: '#000000', applyTo: ['invoice', 'quotation'] };
const OFF = { ...WM, enabled: false, text: '' };
const saveApi = async (body) => expectStatus(await api.put('/settings/watermark', body), 200, 'save watermark');
const uploadApi = async (buf) => {
  const r = await fetch(`${srv.url}/api/settings/logo/watermark`, {
    method: 'PUT', headers: { 'X-Requested-With': 'XMLHttpRequest', 'Content-Type': 'application/octet-stream', Cookie: api.cookie }, body: buf,
  });
  assert.equal(r.status, 200, `upload ${r.status}`);
  return (await r.json()).data.v;
};
const box = (p = page) => p.getByTestId('watermark-settings');
const tmpFile = (name, buf) => {
  const f = path.join(DIR, name);
  fs.writeFileSync(f, buf);
  return f;
};

const invoices = new Map();
async function invoice(n) {
  if (invoices.has(n)) return invoices.get(n);
  const items = Array.from({ length: n }, (_, i) => ({ productId: prod.id, quantity: 1 + (i % 5), rate: 5 }));
  const inv = expectStatus(await api.post('/invoices', {
    invoiceDate: today(), customerName: 'QA WM UI Walk-in', priceLevel: 'selling', items, payment: { isNotPaid: true },
  }), 201, 'invoice').data;
  invoices.set(n, inv);
  return inv;
}
async function openInvoice(p, inv) {
  await p.goto(`${srv.url}/admin/invoices/view/${inv.id}`);
  await p.getByText(inv.invoiceNumber).first().waitFor();
  await p.waitForLoadState('networkidle');
}
// Chrome print to PDF, as the Print button does
async function printNow(p, name) {
  await p.emulateMedia({ media: null });
  const buf = await p.pdf({ format: 'A4', preferCSSPageSize: true, printBackground: true });
  fs.writeFileSync(path.join(DIR, `${name}.pdf`), buf);
  return buf;
}
async function print(p, inv, name) {
  await openInvoice(p, inv);
  return printNow(p, name);
}

const mul = (m, n) => [
  m[0] * n[0] + m[2] * n[1], m[1] * n[0] + m[3] * n[1],
  m[0] * n[2] + m[2] * n[3], m[1] * n[2] + m[3] * n[3],
  m[0] * n[4] + m[2] * n[5] + m[4], m[1] * n[4] + m[3] * n[5] + m[5],
];
const apply = (m, x, y) => [m[0] * x + m[2] * y + m[4], m[1] * x + m[3] * y + m[5]];
// Per page: image draws (box in points, alpha) and text shows (alpha).
async function paintOps(buf) {
  const doc = await getDocument({ data: new Uint8Array(buf), verbosity: VerbosityLevel.ERRORS }).promise;
  const out = [];
  for (let n = 1; n <= doc.numPages; n++) {
    const pg = await doc.getPage(n);
    const [, , w, h] = pg.view;
    const ops = await pg.getOperatorList();
    let st = { ctm: [1, 0, 0, 1, 0, 0], alpha: 1, outer: 1 };
    const stack = [];
    const imgs = [];
    const texts = [];
    for (let i = 0; i < ops.fnArray.length; i++) {
      const fn = ops.fnArray[i];
      const args = ops.argsArray[i];
      if (fn === OPS.save || fn === OPS.beginGroup) stack.push({ ...st });
      else if (fn === OPS.paintFormXObjectBegin) {
        stack.push({ ...st });
        st = { ...st, outer: st.outer * st.alpha, alpha: 1 };
        if (Array.isArray(args?.[0]) && args[0].length === 6) st.ctm = mul(st.ctm, args[0]);
      } else if (fn === OPS.paintFormXObjectEnd || fn === OPS.endGroup) st = stack.pop() || st;
      else if (fn === OPS.restore) st = stack.pop() || st;
      else if (fn === OPS.transform) st.ctm = mul(st.ctm, args);
      else if (fn === OPS.setGState) {
        for (const [k, v] of args[0]) if (k === 'ca') st.alpha = v;
      } else if (fn === OPS.paintImageXObject || fn === OPS.paintInlineImageXObject) {
        const pts = [[0, 0], [1, 0], [0, 1], [1, 1]].map(([x, y]) => apply(st.ctm, x, y));
        const xs = pts.map((q) => q[0]);
        const ys = pts.map((q) => q[1]);
        imgs.push({ x0: Math.min(...xs), x1: Math.max(...xs), y0: Math.min(...ys), y1: Math.max(...ys), alpha: st.alpha * st.outer });
      } else if (fn === OPS.showText) {
        const s = (args[0] || []).map((g) => (g && typeof g === 'object' ? g.unicode || '' : '')).join('');
        texts.push({ s, alpha: st.alpha * st.outer });
      }
    }
    out.push({ w, h, imgs, texts });
  }
  await doc.destroy();
  return out;
}
const noProblems = (p = page) => assert.deepEqual(p.problems, [], 'no console errors or page errors');

// ------------------------------------------------------------------------------------------------
describe('Settings → Watermark card', () => {
  test('the preview follows angle, size, opacity and colour exactly', async () => {
    await saveApi(OFF);
    await page.goto(`${srv.url}/admin/settings/company-settings`);
    await box().getByText('Print a watermark').waitFor();
    await box().getByLabel('Print a watermark').check();
    await box().getByLabel('Watermark text').fill('PREVIEW CHECK');
    const art = box().getByTestId('wm-preview').locator('svg text');
    const problems = [];
    for (const [label, angle] of [[/Straight/, 0], [/Diagonal/, -35], [/Steep/, -45]]) {
      await box().getByRole('radio', { name: label }).check();
      const tr = await art.getAttribute('transform');
      if (!new RegExp(`rotate\\(${angle} `).test(tr)) problems.push(`angle ${angle}: ${tr}`);
    }
    // size: the text's own width in drawing units (mm of a 210 mm page)
    const size = box().getByLabel('Size');
    await size.focus();
    for (const want of [65, 70]) {
      await page.keyboard.press('ArrowRight');
      const shown = await box().getByTestId('wm-size-value').innerText();
      if (shown !== `${want}% of the page width`) problems.push(`size label ${shown}`);
      const w = await art.evaluate((el) => el.getBBox().width);
      if (Math.abs(w / 210 - want / 100) > 0.02) problems.push(`size ${want}: text ${(w / 210 * 100).toFixed(1)}% of the page`);
    }
    for (let i = 0; i < 30; i++) await page.keyboard.press('ArrowRight');
    if ((await box().getByTestId('wm-size-value').innerText()) !== '100% of the page width') problems.push('size max');
    const w100 = await art.evaluate((el) => el.getBBox().width);
    if (Math.abs(w100 - 210) > 4) problems.push(`size 100: ${w100}`);
    for (let i = 0; i < 30; i++) await page.keyboard.press('ArrowLeft');
    if ((await box().getByTestId('wm-size-value').innerText()) !== '10% of the page width') problems.push('size min');
    // opacity never under 3 %
    await box().getByLabel('Opacity').focus();
    for (let i = 0; i < 20; i++) await page.keyboard.press('ArrowLeft');
    if ((await box().getByTestId('wm-opacity-value').innerText()) !== '3%') problems.push('opacity min');
    if ((await box().getByTestId('wm-preview').locator('svg g').getAttribute('opacity')) !== '0.03') problems.push('opacity preview');
    await box().getByLabel('Colour').fill('#12ab34');
    if ((await art.getAttribute('fill')) !== '#12ab34') problems.push('colour');
    // the text is centred in the preview sheet
    const c = await art.evaluate((el) => { const b = el.getBBox(); return [b.x + b.width / 2, b.y + b.height / 2]; });
    if (Math.abs(c[0] - 105) > 1 || Math.abs(c[1] - 148.5) > 3) problems.push(`preview centre ${c}`);
    // the input stops at 60 characters
    await box().getByLabel('Watermark text').fill('X'.repeat(70));
    if ((await box().getByLabel('Watermark text').inputValue()).length !== 60) problems.push('maxLength');
    assert.deepEqual(problems, []);
    noProblems();
  });

  test('saving with Image chosen and no image: error shown, nothing saved', async () => {
    await page.goto(`${srv.url}/admin/settings/company-settings`);
    await box().getByText('Print a watermark').waitFor();
    await box().getByLabel('Print a watermark').check();
    await box().getByRole('radio', { name: 'Image' }).check();
    await box().getByText('No image yet.', { exact: false }).waitFor();
    await box().getByRole('button', { name: /Save|Update/ }).click();
    await toast(page, /Upload a watermark image first/);
    await box().getByText('Upload a watermark image first').first().waitFor();
    assert.equal((await api.get('/settings/watermark')).data.enabled, false, 'nothing saved');
  });

  test('a GIF renamed .png and a file over 1 MB are refused with a message', async () => {
    const gif = tmpFile('qa-fake.png', Buffer.concat([Buffer.from('GIF89a'), Buffer.alloc(40)]));
    await box().getByTestId('wm-file').setInputFiles(gif);
    await toast(page, /PNG or JPG/);
    const big = tmpFile('qa-big.png', Buffer.concat([solidPng(10, 10), Buffer.alloc(1024 * 1024 + 50)]));
    await box().getByTestId('wm-file').setInputFiles(big);
    await toast(page, /1 MB/);
    assert.equal((await api.get('/branding')).data.logos.watermark, null);
  });

  test('upload, preview centred, Change Image gives a new picture (new version), Remove takes it away', async () => {
    await box().getByTestId('wm-file').setInputFiles(tmpFile('qa-blue.png', solidPng(120, 40, [20, 60, 200, 255])));
    await toast(page, /Watermark image uploaded/);
    const img = box().getByTestId('wm-preview').locator('svg image');
    await img.waitFor({ state: 'attached' });
    const href1 = await img.getAttribute('href');
    // drawn centred in the sheet
    const pr = await box().getByTestId('wm-preview').boundingBox();
    const ir = await img.boundingBox();
    assert.ok(Math.abs(ir.x + ir.width / 2 - (pr.x + pr.width / 2)) < 2 && Math.abs(ir.y + ir.height / 2 - (pr.y + pr.height / 2)) < 2, 'preview image centred');
    await box().getByRole('button', { name: 'Change Image' }).waitFor();
    await box().getByTestId('wm-file').setInputFiles(tmpFile('qa-red.png', solidPng(40, 120, [200, 20, 20, 255])));
    await toast(page, /Watermark image uploaded/);
    await page.waitForFunction((h) => document.querySelector('[data-testid="wm-preview"] svg image')?.getAttribute('href') !== h, href1);
    const href2 = await img.getAttribute('href');
    assert.notEqual(href2, href1, 'new version in the URL');
    await box().getByRole('button', { name: /Save|Update/ }).click();
    await toast(page, /Watermark settings saved/);
    await box().scrollIntoViewIfNeeded();
    await shot(page, 'qa-wm-settings-image');

    page.once('dialog', (d) => d.accept());
    await box().getByRole('button', { name: 'Remove Image' }).click();
    await toast(page, /Watermark image removed/);
    await box().getByText('No image yet.', { exact: false }).waitFor();
    assert.equal(await box().getByTestId('wm-preview').locator('svg image').count(), 0, 'preview empty');
    // the watermark is still "on, image" but has nothing to print: the invoice must still open and print
    const inv = await invoice(5);
    const buf = await print(page, inv, 'qa-wm-removed-image');
    assert.equal(await page.getByTestId('print-watermark').count(), 0);
    assert.match((await pdfPages(buf)).map((p) => p.text).join('\n'), new RegExp(inv.invoiceNumber));
    noProblems();
    await saveApi(OFF);
  });

  test('phone width (390 px): the card fits, no sideways scroll', async () => {
    const phone = await newPage(browser, { viewport: { width: 390, height: 844 } });
    try {
      await loginUI(phone, srv.url, ADMIN.email, ADMIN.password);
      await phone.goto(`${srv.url}/admin/settings/company-settings`);
      await box(phone).getByText('Print a watermark').waitFor();
      await box(phone).scrollIntoViewIfNeeded();
      await shot(phone, 'qa-wm-phone');
      const m = await phone.evaluate(() => {
        const card = document.querySelector('[data-testid="watermark-settings"]').getBoundingClientRect();
        const wide = [...document.querySelectorAll('[data-testid="watermark-settings"] *')]
          .filter((el) => el.getBoundingClientRect().right > window.innerWidth + 1)
          .map((el) => `${el.tagName}.${el.className}`.slice(0, 60));
        return { sw: document.documentElement.scrollWidth, cw: document.documentElement.clientWidth, cardRight: card.right, vw: window.innerWidth, wide };
      });
      assert.ok(m.sw <= m.cw, `page scrolls sideways (${m.sw} > ${m.cw})`);
      assert.ok(m.cardRight <= m.vw, `card wider than the screen (${m.cardRight})`);
      assert.deepEqual(m.wide.slice(0, 5), [], 'nothing in the card sticks out');
      assert.deepEqual(phone.problems, []);
    } finally {
      await phone.context().close();
    }
  });
});

// ------------------------------------------------------------------------------------------------
describe('browser print', () => {
  for (const layout of ['compact', 'classic']) {
    test(`${layout}: text watermark on every page of 1-, 3- and 5-page invoices, faint, turned, centred`, async () => {
      expectStatus(await api.put('/settings/print', { layout }), 200, layout);
      await saveApi(WM);
      try {
        const counts = [];
        const problems = [];
        for (const n of layout === 'compact' ? [5, 100, 199] : [3, 40, 150]) {
          const inv = await invoice(n);
          const buf = await print(page, inv, `qa-wm-${layout}-${n}`);
          const pages = await pdfTextItems(buf);
          counts.push(pages.length);
          const ops = await paintOps(buf);
          pages.forEach((p, i) => {
            const marks = p.items.filter((it) => it.s.includes('QA UI MARK'));
            const tag = `${layout} ${n} page ${i + 1}/${pages.length}`;
            if (marks.length !== 1) { problems.push(`${tag}: ${marks.length} marks`); return; }
            const m = marks[0];
            if (Math.abs(m.angle - 35) > 1) problems.push(`${tag}: angle ${m.angle.toFixed(1)}`);
            if (Math.abs(m.width / p.w - 0.6) > 0.04) problems.push(`${tag}: ${(m.width / p.w * 100).toFixed(1)}% wide`);
            const rad = (m.angle * Math.PI) / 180;
            const mx = m.x + (Math.cos(rad) * m.width) / 2;
            const my = m.y + (Math.sin(rad) * m.width) / 2;
            if (Math.abs(mx - p.w / 2) > 25 || Math.abs(my - p.h / 2) > 25) problems.push(`${tag}: centre ${mx.toFixed(0)},${my.toFixed(0)}`);
            const faint = ops[i].texts.filter((x) => x.alpha < 1);
            const word = faint.map((x) => x.s).join('');
            if (!word.includes('QA UI MARK') || faint.some((x) => Math.abs(x.alpha - 0.12) > 0.01)) problems.push(`${tag}: faint text "${word}" alpha ${[...new Set(faint.map((x) => x.alpha))]}`);
          });
        }
        console.log(`# ${layout} print pages: ${counts}`);
        assert.equal(counts[0], 1);
        assert.ok(counts[2] >= 4, `pages ${counts}`);
        assert.deepEqual(problems, []);
      } finally {
        expectStatus(await api.put('/settings/print', { layout: 'compact' }), 200, 'compact');
        await saveApi(OFF);
      }
      noProblems();
    });
  }

  test('image watermark (wide and tall pictures): every page, centred, inside the page, faint, both layouts', async () => {
    const problems = [];
    for (const [w, h] of [[400, 20], [20, 400]]) {
      await uploadApi(solidPng(w, h, [20, 60, 200, 255]));
      await saveApi({ ...WM, type: 'image', text: '', size: 60, opacity: 0.2 });
      for (const layout of ['compact', 'classic']) {
        expectStatus(await api.put('/settings/print', { layout }), 200, layout);
        const n = layout === 'compact' ? 199 : 150;
        // a full load picks up the new logo version
        const buf = await print(page, await invoice(n), `qa-wm-img-${w}x${h}-${layout}`);
        const pages = await paintOps(buf);
        if (pages.length < 4) problems.push(`${layout}: ${pages.length} pages`);
        pages.forEach((p, i) => {
          const tag = `${w}x${h} ${layout} page ${i + 1}`;
          const marks = p.imgs.filter((im) => im.alpha < 0.5);
          if (marks.length !== 1) { problems.push(`${tag}: ${marks.length} faint images`); return; }
          const m = marks[0];
          if (Math.abs(m.alpha - 0.2) > 0.01) problems.push(`${tag}: alpha ${m.alpha}`);
          if (Math.abs((m.x0 + m.x1) / 2 - p.w / 2) > 3 || Math.abs((m.y0 + m.y1) / 2 - p.h / 2) > 3) problems.push(`${tag}: not centred (${m.x0.toFixed(0)}-${m.x1.toFixed(0)} × ${m.y0.toFixed(0)}-${m.y1.toFixed(0)})`);
          if (m.x0 < -1 || m.y0 < -1 || m.x1 > p.w + 1 || m.y1 > p.h + 1) problems.push(`${tag}: off the page`);
          const s = Math.min((p.w * 0.6) / w, (p.h * 0.8) / h);
          if (Math.abs(m.x1 - m.x0 - w * s) > 3 || Math.abs(m.y1 - m.y0 - h * s) > 3) problems.push(`${tag}: ${(m.x1 - m.x0).toFixed(0)}×${(m.y1 - m.y0).toFixed(0)} expected ${(w * s).toFixed(0)}×${(h * s).toFixed(0)}`);
        });
      }
      expectStatus(await api.put('/settings/print', { layout: 'compact' }), 200, 'compact');
    }
    await saveApi(OFF);
    await api.del('/settings/logo/watermark');
    assert.deepEqual(problems, []);
    noProblems();
  });

  test('on screen: the layer is invisible, never takes a click, and the screen looks the same as with it off', async () => {
    const inv = await invoice(5);
    await saveApi(OFF);
    await openInvoice(page, inv);
    const before = await page.screenshot();
    await saveApi({ ...WM, opacity: 0.3, size: 100, angle: 0 });
    await openInvoice(page, inv);
    const layer = page.getByTestId('print-watermark');
    await layer.waitFor({ state: 'attached' });
    const st = await layer.evaluate((el) => {
      const cs = getComputedStyle(el);
      const r = el.getBoundingClientRect();
      const hit = document.elementFromPoint(r.left + r.width / 2, r.top + r.height / 2);
      return { vis: cs.visibility, pe: cs.pointerEvents, hitInLayer: el.contains(hit) };
    });
    assert.equal(st.vis, 'hidden');
    assert.equal(st.pe, 'none');
    assert.equal(st.hitInLayer, false, 'the middle of the screen is not the layer');
    const after = await page.screenshot();
    assert.ok(before.equals(after), 'screen unchanged by the watermark');
    // a button in the middle area still works: the Print button opens the print (stubbed)
    await page.evaluate(() => { window.__printed = 0; window.print = () => { window.__printed++; }; });
    const btn = page.getByRole('button', { name: /^Print/ }).first();
    if (await btn.count()) {
      await btn.click();
      assert.equal(await page.evaluate(() => window.__printed), 1, 'Print button reachable');
    }
    await saveApi(OFF);
    noProblems();
  });

  test('a staff user (invoice view only) prints with the watermark too', async () => {
    await saveApi({ ...WM, text: 'STAFF MARK' });
    const staff = await fx.staff(api, srv.url, { invoices: { view: true }, invoices_unpaid: { view: true }, invoices_paid: { view: true }, invoice_history: { view: true } });
    const sp = await newPage(browser);
    try {
      await loginUI(sp, srv.url, staff.username, staff.password);
      const inv = await invoice(100);
      const buf = await print(sp, inv, 'qa-wm-staff');
      const pages = await pdfPages(buf);
      assert.equal(pages.length, 3);
      pages.forEach((p, i) => assert.match(p.text, /STAFF MARK/, `page ${i + 1}`));
      assert.deepEqual(sp.problems, []);
    } finally {
      await sp.context().close();
      await saveApi(OFF);
    }
  });
});

// ------------------------------------------------------------------------------------------------
// "Another tab": a second tab of the same browser that was opened earlier and is used without a reload,
// the way staff leave the app open all day. Navigation is by clicking the app's own links.
describe('another tab', () => {
  async function clickTo(p, inv) {
    await p.getByRole('link', { name: 'Dashboard' }).first().click();
    await p.waitForURL((u) => /\/admin\/?$/.test(u.pathname));
    const link = p.locator(`a[href="/admin/invoices/view/${inv.id}"]`).first();
    await link.waitFor();
    await link.click();
    await p.waitForURL(new RegExp(`/admin/invoices/view/${inv.id}`));
    await p.getByText(inv.invoiceNumber).first().waitFor();
    await p.waitForLoadState('networkidle');
    await p.waitForTimeout(300);
  }
  const fresh = async () => {
    const items = [{ productId: prod.id, quantity: 1, rate: 5 }];
    return expectStatus(await api.post('/invoices', { invoiceDate: today(), customerName: 'QA WM Tab', priceLevel: 'selling', items, payment: { isNotPaid: true } }), 201, 'invoice').data;
  };

  test('text changed in another tab: the next invoice opened here prints the new text', async () => {
    await saveApi({ ...WM, text: 'OLD TEXT' });
    const a = await page.context().newPage();
    try {
      await openInvoice(a, await invoice(5)); // this tab has read the old settings
      const next = await fresh();
      await saveApi({ ...WM, text: 'NEW TEXT' }); // tab B (same call as its Save)
      await clickTo(a, next);
      const t = (await pdfPages(await printNow(a, 'qa-wm-tab-text'))).map((p) => p.text).join('\n');
      assert.match(t, /NEW TEXT/);
      assert.doesNotMatch(t, /OLD TEXT/);
    } finally {
      await a.close();
      await saveApi(OFF);
    }
  });

  test('image uploaded and switched on in another tab: an invoice opened here (no reload) prints it', async () => {
    await api.del('/settings/logo/watermark');
    await saveApi(OFF);
    const next = await fresh();
    const a = await page.context().newPage();
    try {
      await a.goto(`${srv.url}/admin/dashboard`);
      await a.waitForLoadState('networkidle');
      // tab B: upload a picture and turn the image watermark on
      await uploadApi(solidPng(100, 50, [20, 60, 200, 255]));
      await saveApi({ ...WM, type: 'image', text: '' });
      await clickTo(a, next);
      const buf = await printNow(a, 'qa-wm-tab-image');
      const [p] = await paintOps(buf);
      const marks = p.imgs.filter((im) => im.alpha < 0.5);
      const layer = await a.getByTestId('print-watermark').count();
      const r = await api.get(`/invoices/${next.id}/pdf`);
      assert.equal(r.status, 200);
      assert.ok(layer === 1 && marks.length === 1, `the image watermark prints in a tab opened before the upload (layer ${layer}, faint images ${marks.length})`);
    } finally {
      await a.close();
      await saveApi(OFF);
    }
  });

  test('Change Image in another tab: the next invoice opened here prints the new picture, not the old one', async () => {
    await uploadApi(solidPng(100, 50, [0, 0, 255, 255])); // blue
    await saveApi({ ...WM, type: 'image', text: '', opacity: 0.3 });
    const a = await page.context().newPage();
    try {
      await openInvoice(a, await invoice(5)); // shows and caches the blue picture
      await a.getByTestId('print-watermark').locator('img').waitFor({ state: 'attached' });
      const next = await fresh();
      await new Promise((r) => setTimeout(r, 10));
      await uploadApi(solidPng(100, 50, [255, 0, 0, 255])); // tab B: Change Image → red
      await clickTo(a, next);
      const img = a.getByTestId('print-watermark').locator('img');
      await img.waitFor({ state: 'attached' });
      await a.waitForFunction(() => document.querySelector('[data-testid="print-watermark"] img')?.complete);
      const rgb = await img.evaluate((el) => {
        const c = document.createElement('canvas');
        c.width = el.naturalWidth; c.height = el.naturalHeight;
        const g = c.getContext('2d');
        g.drawImage(el, 0, 0);
        return [...g.getImageData(1, 1, 1, 1).data].slice(0, 3);
      });
      assert.deepEqual(rgb, [255, 0, 0], 'the print uses the new picture');
    } finally {
      await a.close();
      await saveApi(OFF);
      await api.del('/settings/logo/watermark');
    }
  });
});

describe('more print rules', () => {
  test('not applied to invoices (quotations only): nothing on the invoice print', async () => {
    await saveApi({ ...WM, text: 'QUOTE ONLY', applyTo: ['quotation'] });
    try {
      const inv = await invoice(5);
      const buf = await print(page, inv, 'qa-wm-quote-only');
      assert.equal(await page.getByTestId('print-watermark').count(), 0);
      assert.doesNotMatch((await pdfPages(buf)).map((p) => p.text).join('\n'), /QUOTE ONLY/);
    } finally {
      await saveApi(OFF);
    }
    noProblems();
  });

  test('image removed in another tab: the next invoice opened here no longer prints it (as the PDF)', async () => {
    await uploadApi(solidPng(100, 50, [0, 0, 255, 255]));
    await saveApi({ ...WM, type: 'image', text: '', opacity: 0.3 });
    const a = await page.context().newPage();
    try {
      await openInvoice(a, await invoice(5));
      await a.getByTestId('print-watermark').locator('img').waitFor({ state: 'attached' });
      const items = [{ productId: prod.id, quantity: 1, rate: 5 }];
      const next = expectStatus(await api.post('/invoices', { invoiceDate: today(), customerName: 'QA WM Tab', priceLevel: 'selling', items, payment: { isNotPaid: true } }), 201, 'invoice').data;
      expectStatus(await api.del('/settings/logo/watermark'), 200, 'tab B removes the image');
      await a.getByRole('link', { name: 'Dashboard' }).first().click();
      await a.waitForURL((u) => /\/admin\/?$/.test(u.pathname));
      await a.locator(`a[href="/admin/invoices/view/${next.id}"]`).first().click();
      await a.getByText(next.invoiceNumber).first().waitFor();
      await a.waitForLoadState('networkidle');
      await a.waitForTimeout(300);
      const [p] = await paintOps(await printNow(a, 'qa-wm-tab-removed'));
      const faint = p.imgs.filter((im) => im.alpha < 0.5).length;
      const pdfImgs = (await paintOps(Buffer.from(await (await api.get(`/invoices/${next.id}/pdf`)).res.arrayBuffer())))[0].imgs.filter((im) => im.alpha < 0.5).length;
      assert.equal(pdfImgs, 0, 'the PDF has no watermark');
      assert.equal(faint, 0, 'the removed picture is no longer printed');
    } finally {
      await a.close();
      await saveApi(OFF);
    }
  });
});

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


// ================================================================================================
// Round 2
// ================================================================================================
describe('round 2: pictures in the browser print', () => {
  const cases = [
    ['palette 8-bit + tRNS', () => makePng({ color: 3, depth: 8, plte: PAL4, trns: [0, 128, 255, 60], w: 60, h: 30 }), [60, 30]],
    ['RGBA 16-bit', () => makePng({ color: 6, depth: 16, w: 60, h: 30 }), [60, 30]],
    ['interlaced RGBA 8-bit', () => makePng({ color: 6, depth: 8, interlace: 1, w: 61, h: 29 }), [61, 29]],
    ['grey+alpha 8-bit', () => makePng({ color: 4, depth: 8, w: 60, h: 30 }), [60, 30]],
    ['CMYK JPEG (Adobe)', () => makeJpeg({ samples: cmyk(255, 150, 0, 0), adobe: 0, w: 96, h: 48 }), [96, 48]],
    ['progressive JPEG', () => makeJpeg({ samples: ycc([40, 90, 220]), progressive: true, w: 96, h: 48 }), [96, 48]],
    ['greyscale JPEG', () => makeJpeg({ samples: [90], w: 96, h: 48 }), [96, 48]],
    ['EXIF-turned JPEG (orientation 6)', () => makeJpeg({ samples: ycc([40, 90, 220]), orientation: 6, w: 120, h: 40 }), [40, 120]],
  ];

  test('each odd picture loads on screen, prints once, centred, with the same shape as in the PDF', async () => {
    const inv = await invoice(5);
    const problems = [];
    for (const [name, make, [ew, eh]] of cases) {
      await uploadApi(make());
      await saveApi({ ...WM, type: 'image', text: '', opacity: 0.2, size: 40 });
      await openInvoice(page, inv);
      const img = page.getByTestId('print-watermark').locator('img');
      if (!(await img.count())) { problems.push(`${name}: no print layer`); continue; }
      await page.waitForFunction(() => document.querySelector('[data-testid="print-watermark"] img')?.complete);
      const nat = await img.evaluate((el) => [el.naturalWidth, el.naturalHeight]);
      if (nat[0] !== ew || nat[1] !== eh) problems.push(`${name}: browser decodes it as ${nat.join('×')}, expected ${ew}×${eh}`);
      const [p] = await paintOps(await printNow(page, `qa-r2-${name.replace(/\W+/g, '-')}`));
      const m = p.imgs.filter((im) => im.alpha < 0.5);
      if (m.length !== 1) { problems.push(`${name}: ${m.length} faint images in the print`); continue; }
      const cx = (m[0].x0 + m[0].x1) / 2;
      const cy = (m[0].y0 + m[0].y1) / 2;
      if (Math.abs(cx - p.w / 2) > 3 || Math.abs(cy - p.h / 2) > 3) problems.push(`${name}: print not centred`);
      // the server PDF draws it with the same shape
      const r = await api.get(`/invoices/${inv.id}/pdf`);
      const [q] = await paintOps(Buffer.from(await r.res.arrayBuffer()));
      const n = q.imgs.filter((im) => im.alpha < 0.5);
      if (n.length !== 1) { problems.push(`${name}: ${n.length} watermark images in the PDF`); continue; }
      const printShape = (m[0].x1 - m[0].x0) / (m[0].y1 - m[0].y0);
      const pdfShape = (n[0].x1 - n[0].x0) / (n[0].y1 - n[0].y0);
      if (Math.abs(printShape - pdfShape) > 0.05 * pdfShape) problems.push(`${name}: print shape ${printShape.toFixed(2)} vs PDF ${pdfShape.toFixed(2)}`);
      if (Math.abs((m[0].x1 - m[0].x0) / p.w - (n[0].x1 - n[0].x0) / q.w) > 0.02) problems.push(`${name}: print ${(100 * (m[0].x1 - m[0].x0) / p.w).toFixed(0)}% wide vs PDF ${(100 * (n[0].x1 - n[0].x0) / q.w).toFixed(0)}%`);
    }
    await saveApi(OFF);
    await api.del('/settings/logo/watermark');
    assert.deepEqual(problems, []);
    noProblems();
  });

  test('Settings: a picture the PDF cannot use is refused with its message, and nothing changes', async () => {
    await page.goto(`${srv.url}/admin/settings/company-settings`);
    await box().getByText('Print a watermark').waitFor();
    await box().getByRole('radio', { name: 'Image' }).check();
    for (const [file, buf, msg] of [
      ['qa-pal4-trns.png', makePng({ color: 3, depth: 4, plte: PAL4, trns: [0, 255, 255, 255] }), /PNG type is not supported/],
      ['qa-broken.png', makePng({ color: 6, badAdler: true }), /could not be read/],
      ['qa-huge.png', makePng({ color: 2, w: 3001, h: 2 }), /too large \(3001 × 2 px\)/],
    ]) {
      await box().getByTestId('wm-file').setInputFiles(tmpFile(file, buf));
      await toast(page, msg);
    }
    assert.equal((await api.get('/branding')).data.logos.watermark, null);
    await box().getByText('No image yet.', { exact: false }).waitFor();
    noProblems();
  });

  test('same tab: Change Image in Settings, then open an invoice from the menu: the new picture prints', async () => {
    await uploadApi(solidPng(100, 50, [0, 0, 255, 255]));
    await saveApi({ ...WM, type: 'image', text: '', opacity: 0.3 });
    await openInvoice(page, await invoice(5)); // caches the blue one
    const items = [{ productId: prod.id, quantity: 1, rate: 5 }];
    const inv = expectStatus(await api.post('/invoices', { invoiceDate: today(), customerName: 'QA WM Same Tab', priceLevel: 'selling', items, payment: { isNotPaid: true } }), 201, 'invoice').data;
    await page.goto(`${srv.url}/admin/settings/company-settings`);
    await box().getByText('Print a watermark').waitFor();
    await box().getByTestId('wm-file').setInputFiles(tmpFile('qa-green.png', solidPng(100, 50, [0, 200, 0, 255])));
    await toast(page, /Watermark image uploaded/);
    // to the invoice without a reload
    await page.getByRole('link', { name: 'Dashboard' }).first().click();
    await page.waitForURL((u) => /\/admin\/?$/.test(u.pathname));
    await page.locator(`a[href="/admin/invoices/view/${inv.id}"]`).first().click();
    await page.getByText(inv.invoiceNumber).first().waitFor();
    await page.waitForFunction(() => document.querySelector('[data-testid="print-watermark"] img')?.complete);
    const rgb = await page.getByTestId('print-watermark').locator('img').evaluate((el) => {
      const c = document.createElement('canvas');
      c.width = el.naturalWidth; c.height = el.naturalHeight;
      const g = c.getContext('2d');
      g.drawImage(el, 0, 0);
      return [...g.getImageData(1, 1, 1, 1).data].slice(0, 3);
    });
    assert.deepEqual(rgb, [0, 200, 0]);
    await saveApi(OFF);
    await api.del('/settings/logo/watermark');
    noProblems();
  });
});

describe('round 2: text in the browser', () => {
  test('short word "PAID" at 100 %: preview and print agree on the size and are centred (PDF width reported)', async () => {
    await saveApi({ ...WM, text: 'PAID', size: 100, angle: 0 });
    const inv = await invoice(5);
    try {
      const buf = await print(page, inv, 'qa-r2-paid-100');
      const [p] = await pdfTextItems(buf);
      const m = p.items.filter((it) => it.s === 'PAID')[0];
      assert.ok(m, 'PAID printed');
      const printW = m.width / p.w;
      const r = await api.get(`/invoices/${inv.id}/pdf`);
      const [q] = await pdfTextItems(Buffer.from(await r.res.arrayBuffer()));
      const n = q.items.filter((it) => it.s === 'PAID').sort((a, b) => b.width - a.width)[0];
      const pdfW = n.width / q.w;
      // print centred
      const mx = m.x + m.width / 2;
      assert.ok(Math.abs(mx - p.w / 2) < 6, `print centre off by ${(mx - p.w / 2).toFixed(0)} pt`);
      // the PDF draws it in DejaVu Sans Bold, the browser in its own bold font: once capped, widths differ
      console.log(`# PAID at 100 %: print ${(printW * 100).toFixed(1)}% vs PDF ${(pdfW * 100).toFixed(1)}% of the page width`);
      // preview: same share of the sheet, centred
      await page.goto(`${srv.url}/admin/settings/company-settings`);
      await box().getByText('Print a watermark').waitFor();
      const art = box().getByTestId('wm-preview').locator('svg text');
      const bb = await art.evaluate((el) => { const b = el.getBBox(); return { x: b.x, w: b.width }; });
      assert.ok(Math.abs(bb.w / 210 - printW) < 0.02, `preview ${(bb.w / 210 * 100).toFixed(1)}% vs print ${(printW * 100).toFixed(1)}%`);
      assert.ok(Math.abs(bb.x + bb.w / 2 - 105) < 1.5, 'preview centred');
      // what the size label promises
      const label = await box().getByTestId('wm-size-value').innerText();
      console.log(`# size label "${label}"; printed ${(printW * 100).toFixed(0)}% / PDF ${(pdfW * 100).toFixed(0)}% of the page width`);
    } finally {
      await saveApi(OFF);
    }
    noProblems();
  });

  test('Settings: emoji in the text → the message under the field, nothing saved', async () => {
    await saveApi({ ...WM, text: 'BEFORE' });
    await page.goto(`${srv.url}/admin/settings/company-settings`);
    await box().getByText('Print a watermark').waitFor();
    await box().getByLabel('Watermark text').fill('PAID ✅');
    await box().getByRole('button', { name: /Save|Update/ }).click();
    await toast(page, /can't print ✅/);
    await box().getByText(/can't print ✅/).first().waitFor();
    assert.equal((await api.get('/settings/watermark')).data.text, 'BEFORE');
    await saveApi(OFF);
    noProblems();
  });
});

// ================================================================================================
// Round 3
// ================================================================================================
describe('round 3', () => {
  test('Settings: the "stops growing" note shows only when the text is capped, and only for text', async () => {
    await saveApi({ ...WM, text: 'PAID', size: 30 });
    await page.goto(`${srv.url}/admin/settings/company-settings`);
    await box().getByText('Print a watermark').waitFor();
    const note = box().getByTestId('wm-size-capped');
    assert.equal(await note.count(), 0, 'PAID at 30%: no note');
    const size = box().getByLabel('Size');
    await size.focus();
    // walk the slider up: where does the note appear, and where does the PDF stop growing?
    let noteAt = null;
    for (let v = 35; v <= 100; v += 5) {
      await page.keyboard.press('ArrowRight');
      if (noteAt == null && (await note.count())) noteAt = v;
    }
    assert.ok(noteAt != null, 'note shown at 100%');
    assert.match(await note.innerText(), /no taller than 18% of the page/);
    let pdfStops = null;
    let last = 0;
    const inv = await invoice(5);
    for (let v = 30; v <= 100; v += 5) {
      await saveApi({ ...WM, text: 'PAID', size: v, angle: 0 });
      const r = await api.get(`/invoices/${inv.id}/pdf`);
      const [q] = await pdfTextItems(Buffer.from(await r.res.arrayBuffer()));
      const wdt = q.items.filter((it) => it.s === 'PAID').sort((a, b) => b.width - a.width)[0].width;
      if (pdfStops == null && Math.abs(wdt - last) < 0.5) pdfStops = v - 5;
      last = wdt;
    }
    console.log(`# "PAID": the Settings note appears from ${noteAt}%, the PDF stops growing after ${pdfStops}%`);
    // long text never capped; Image type hides the note
    await box().getByLabel('Watermark text').fill('ACME DISTRIBUTORS');
    assert.equal(await note.count(), 0, 'long text: no note');
    await box().getByLabel('Watermark text').fill('PAID');
    await box().getByRole('radio', { name: 'Image' }).check();
    assert.equal(await note.count(), 0, 'image: no note');
    await saveApi(OFF);
    noProblems();
  });

  test('browser print: text centred at every angle, short (capped) and long words, sizes 30 / 70 / 100 %', async () => {
    const inv = await invoice(5);
    const problems = [];
    for (const text of ['PAID', 'ACME DISTRIBUTORS']) {
      for (const angle of [0, -35, -45]) {
        for (const size of [30, 70, 100]) {
          await saveApi({ ...WM, text, size, angle });
          const [p] = await pdfTextItems(await print(page, inv, `qa-r3-${text.slice(0, 4)}-${size}-${-angle}`));
          const m = p.items.filter((it) => it.s === text)[0];
          const tag = `${text} ${size}% ${angle}°`;
          if (!m) { problems.push(`${tag}: not printed`); continue; }
          const rad = (m.angle * Math.PI) / 180;
          const mx = m.x + (Math.cos(rad) * m.width) / 2;
          const my = m.y + (Math.sin(rad) * m.width) / 2;
          // the baseline's middle sits a little below the centre, perpendicular to the text
          const dx = mx - p.w / 2;
          const dy = my - p.h / 2;
          const along = Math.abs(dx * Math.cos(rad) + dy * Math.sin(rad));
          if (along > 4) problems.push(`${tag}: ${along.toFixed(1)} pt off centre along the text`);
          if (Math.abs(m.angle + angle) > 1) problems.push(`${tag}: angle ${m.angle.toFixed(1)}`);
        }
      }
    }
    await saveApi(OFF);
    assert.deepEqual(problems, []);
    noProblems();
  });

  test('Settings: a small interlaced PNG is refused with its message; a 5 px one is taken', async () => {
    await page.goto(`${srv.url}/admin/settings/company-settings`);
    await box().getByText('Print a watermark').waitFor();
    await box().getByRole('radio', { name: 'Image' }).check();
    await box().getByTestId('wm-file').setInputFiles(tmpFile('qa-int-3x2.png', makePng({ color: 6, interlace: 1, w: 3, h: 2 })));
    await toast(page, /not interlaced/);
    assert.equal((await api.get('/branding')).data.logos.watermark, null);
    await box().getByTestId('wm-file').setInputFiles(tmpFile('qa-int-5x5.png', makePng({ color: 6, interlace: 1, w: 5, h: 5 })));
    await toast(page, /Watermark image uploaded/);
    await api.del('/settings/logo/watermark');
    noProblems();
  });
});
