// Module 5: invoice watermark (settings, image upload, PDF on every page). Own database billing_autotest_wm.
import { test, before, after, describe } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { startServer, Api, ADMIN, expectStatus, today } from '../lib/harness.js';
import * as fx from '../lib/fixtures.js';
import { pdfPages, pdfTextItems } from '../lib/pdf.js';
import { solidPng, brokenPng, pngWith, jpegHeader } from '../lib/png.js';

let srv;
let admin;
let prod;

before(async () => {
  srv = await startServer({ name: 'billing_autotest_wm', port: 3784 });
  admin = await new Api(srv.url).login(ADMIN.email, ADMIN.password);
  prod = await fx.product(admin, { name: 'Watermark Test Product', price: 5, quantity: 100000 });
});
after(async () => {
  await srv?.stop();
});

const WM = { enabled: true, type: 'text', text: 'ACME DISTRIBUTORS', opacity: 0.12, size: 60, angle: -35, color: '#000000', applyTo: ['invoice', 'quotation'] };
const OFF = { ...WM, enabled: false };
const save = async (body, status = 200, what = 'save watermark') => expectStatus(await admin.put('/settings/watermark', body), status, what);

const upload = (buf, api = admin) => fetch(`${srv.url}/api/settings/logo/watermark`, {
  method: 'PUT',
  headers: { 'X-Requested-With': 'XMLHttpRequest', 'Content-Type': 'application/octet-stream', Cookie: api.cookie },
  body: buf,
});

async function invoice(n) {
  const items = Array.from({ length: n }, (_, i) => ({ productId: prod.id, quantity: 1 + (i % 5), rate: 5 }));
  return expectStatus(await admin.post('/invoices', {
    invoiceDate: today(), customerName: 'Watermark Walk-in', priceLevel: 'selling', items, payment: { isNotPaid: true },
  }), 201, 'invoice').data;
}
const pdfOf = async (id) => {
  const r = await admin.get(`/invoices/${id}/pdf`);
  assert.equal(r.status, 200);
  return Buffer.from(await r.res.arrayBuffer());
};
// set SHOTS_DIR to keep the PDFs for a look
const keep = (name, buf) => process.env.SHOTS_DIR && fs.writeFileSync(path.join(process.env.SHOTS_DIR, `${name}.pdf`), buf);
const images = (buf) => (buf.toString('latin1').match(/\/Subtype\s*\/Image/g) || []).length;

describe('settings', () => {
  test('defaults: off, text, 8% opacity, 60% wide, -35°, black, invoices and quotations', async () => {
    assert.deepEqual((await admin.get('/settings/watermark')).data, {
      enabled: false, type: 'text', text: '', opacity: 0.08, size: 60, angle: -35, color: '#000000', applyTo: ['invoice', 'quotation'],
    });
  });

  test('saving checks every value', async () => {
    const bad = [
      [{ ...WM, opacity: 0.31 }, /at most 30%/],
      [{ ...WM, opacity: 0.02 }, /at least 3%/],
      [{ ...WM, size: 5 }, /at least 10%/],
      [{ ...WM, size: 101 }, /at most 100%/],
      [{ ...WM, angle: 30 }, /Angle/],
      [{ ...WM, color: 'red' }, /Colour/],
      [{ ...WM, type: 'stamp' }, null],
      [{ ...WM, text: 'x'.repeat(61) }, /at most 60/],
      [{ ...WM, applyTo: ['purchase_order'] }, null],
      [{ ...WM, enabled: 'yes' }, null],
      [{ ...WM, text: '   ' }, /Type the watermark text/],
      [{ ...WM, type: 'image' }, /Upload a watermark image/],
    ];
    for (const [body, msg] of bad) {
      const r = await admin.put('/settings/watermark', body);
      assert.equal(r.status, 422, JSON.stringify(body));
      if (msg) assert.match(JSON.stringify(r.body), msg, JSON.stringify(body));
    }
    // off: empty text is fine (nothing prints)
    await save({ ...OFF, text: '' });
    const r = await save({ ...WM, text: '  ACME  ', color: '#AA0000' });
    assert.equal(r.data.text, 'ACME', 'trimmed');
    assert.equal(r.data.color, '#aa0000');
    assert.equal(r.message, 'Watermark settings saved');
    await save(OFF);
  });

  test('staff can read but not change it', async () => {
    const staff = await fx.staff(admin, srv.url, { invoices: { view: true } });
    assert.equal((await staff.get('/settings/watermark')).data.enabled, false);
    expectStatus(await staff.put('/settings/watermark', WM), 403, 'staff cannot save');
    assert.equal((await upload(solidPng(), staff)).status, 403, 'staff cannot upload');
    expectStatus(await new Api(srv.url).get('/settings/watermark'), 401, 'signed out');
  });
});

describe('watermark image (logo storage, kind "watermark")', () => {
  test('PNG / JPG only; served by branding; removed with DELETE', async () => {
    const webp = Buffer.concat([Buffer.from('RIFF'), Buffer.alloc(4), Buffer.from('WEBPVP8 '), Buffer.alloc(20)]);
    const r1 = await upload(webp);
    assert.equal(r1.status, 422);
    assert.match((await r1.json()).message, /PNG or JPG/);
    const r2 = await upload(Buffer.from('not an image at all'));
    assert.equal(r2.status, 422);

    assert.equal((await fetch(`${srv.url}/api/branding/logo/watermark`)).status, 404, 'nothing uploaded yet');
    const r3 = await upload(solidPng(60, 30));
    assert.equal(r3.status, 200);
    const { logos } = (await admin.get('/branding')).data;
    assert.ok(logos.watermark > 0, 'version listed');
    const img = await fetch(`${srv.url}/api/branding/logo/watermark?v=${logos.watermark}`);
    assert.equal(img.status, 200);
    assert.equal(img.headers.get('content-type'), 'image/png');

    expectStatus(await admin.del('/settings/logo/watermark'), 200, 'delete');
    assert.equal((await fetch(`${srv.url}/api/branding/logo/watermark`)).status, 404);
    assert.equal((await admin.get('/branding')).data.logos.watermark, null);
  });
});

describe('round 2: safe pictures and text', () => {
  test('a damaged PNG is refused at upload (it would have stopped the server); so is one over 3000 px', async () => {
    const r1 = await upload(brokenPng());
    assert.equal(r1.status, 422);
    assert.match((await r1.json()).message, /could not be read/);
    const r2 = await upload(solidPng(3001, 2));
    assert.equal(r2.status, 422);
    assert.match((await r2.json()).message, /too large \(3001 × 2 px\)/);
    // the invoice logo goes into PDFs too: the same check
    const r3 = await fetch(`${srv.url}/api/settings/logo/invoice`, {
      method: 'PUT', headers: { 'X-Requested-With': 'XMLHttpRequest', 'Content-Type': 'application/octet-stream', Cookie: admin.cookie }, body: brokenPng(),
    });
    assert.equal(r3.status, 422);
    assert.equal((await admin.get('/branding')).data.logos.watermark, null, 'nothing stored');
  });

  test('a damaged picture already stored (from before the check) is left out; the PDF prints and the server stays up', async () => {
    const inv = await invoice(3);
    const bad = { mime: 'image/png', data: brokenPng().toString('base64'), v: Date.now() };
    for (const kind of ['watermark', 'invoice']) {
      await srv.db.query(`INSERT INTO settings (key, value) VALUES ($1, $2) ON CONFLICT (key) DO UPDATE SET value = EXCLUDED.value`, [`logo_${kind}`, bad]);
    }
    try {
      await save({ ...WM, type: 'image', text: '' });
      const buf = await pdfOf(inv.id);
      assert.match((await pdfPages(buf)).map((p) => p.text).join('\n'), /Balance Due/);
      assert.equal((await admin.get('/settings/watermark')).status, 200, 'server still up');
    } finally {
      await save(OFF);
      await srv.db.query(`DELETE FROM settings WHERE key IN ('logo_watermark', 'logo_invoice')`);
    }
  });

  test('text is one line (line breaks become spaces); emoji the PDF font lacks are refused; applyTo without repeats', async () => {
    let r = await save({ ...WM, text: 'LINE ONE\nLINE\tTWO', applyTo: ['invoice', 'invoice'] });
    assert.equal(r.data.text, 'LINE ONE LINE TWO');
    assert.deepEqual(r.data.applyTo, ['invoice']);
    r = await admin.put('/settings/watermark', { ...WM, text: 'PAID ✅ 🚚' });
    assert.equal(r.status, 422);
    assert.match(r.message, /can't print ✅ 🚚/);
    r = await save({ ...WM, text: 'PAID ✓ € Ñ' });
    assert.equal(r.data.text, 'PAID ✓ € Ñ');
    await save(OFF);
  });

  test('round 3: tiny interlaced PNGs, 0 px JPEGs and "zip bomb" PNGs are refused; bigger interlaced ones pass', async () => {
    const refused = async (buf, re, what) => {
      const r = await upload(buf);
      assert.equal(r.status, 422, what);
      assert.match((await r.json()).message, re, what);
    };
    // pdfkit misreads interlaced pictures up to 4 px wide (and would stop the server)
    for (const [w, h] of [[3, 2], [4, 4], [1, 9]]) await refused(pngWith({ w, h, interlace: 1 }), /not interlaced/, `interlaced ${w}x${h}`);
    await refused(jpegHeader(10, 0), /could not be read/, 'JPEG 0 px high');
    // 16 x 16 px whose pixel data inflates to 5 MB
    await refused(pngWith({ w: 16, h: 16, raw: Buffer.alloc(16 * 65 + 5e6) }), /could not be read/, 'inflates far beyond the picture');
    assert.equal((await upload(pngWith({ w: 5, h: 5, interlace: 1 }))).status, 200, 'interlaced 5x5 is fine');
    const r = await upload(pngWith({ w: 40, h: 30, interlace: 1 }));
    assert.equal(r.status, 200);
    try {
      await save({ ...WM, type: 'image', text: '' });
      const buf = await pdfOf((await invoice(2)).id);
      assert.equal(images(buf) >= 2, true, 'drawn');
    } finally {
      await save(OFF);
      expectStatus(await admin.del('/settings/logo/watermark'), 200, 'remove');
    }
  });

  test('right-to-left text keeps its word order in the PDF; mixed with Latin letters or digits it is refused', async () => {
    const inv = await invoice(2);
    try {
      for (const text of ['שלום עולם', 'שלום עולם טוב']) {
        await save({ ...WM, text, size: 60, angle: 0 });
        const [p] = await pdfTextItems(await pdfOf(inv.id));
        const runs = p.items.filter((it) => it.angle === 0 && it.y > p.h * 0.3 && it.y < p.h * 0.7 && /[\u0590-\u08ff\ufe70-\ufeff]/.test(it.s));
        assert.equal(runs.length, 1, `${text}: drawn as one run (${runs.map((r) => r.s)})`);
        // pdfjs reads it back in logical (typed) order: swapped words would read back swapped
        assert.equal(runs[0].s, text, 'words in order, space kept');
        assert.ok(Math.abs(runs[0].x + runs[0].width / 2 - p.w / 2) < 3, 'centred');
      }
      for (const text of ['PAID שלום', 'שלום 2026', 'مرحبا ACME']) {
        const r = await admin.put('/settings/watermark', { ...WM, text });
        assert.equal(r.status, 422, text);
        assert.match(r.message, /Hebrew or Arabic letters on their own/);
      }
    } finally {
      await save(OFF);
    }
  });

  test('a short word capped in height is still centred', async () => {
    const inv = await invoice(2);
    try {
      for (const text of ['PAID', 'I']) {
        await save({ ...WM, text, size: 100, angle: 0 });
        const [p] = await pdfTextItems(await pdfOf(inv.id));
        const m = p.items.find((it) => it.s === text && Math.abs(it.angle) < 1);
        assert.ok(Math.abs(m.x + m.width / 2 - p.w / 2) < 3, `"${text}" centred (middle at ${(m.x + m.width / 2).toFixed(1)} of ${p.w / 2})`);
      }
    } finally {
      await save(OFF);
    }
  });

  test('a short word at 100% stays within the page (no taller than 18% of it)', async () => {
    const inv = await invoice(2);
    try {
      await save({ ...WM, text: 'I', size: 100, angle: 0 });
      const [p] = await pdfTextItems(await pdfOf(inv.id));
      const m = p.items.find((it) => it.s === 'I' && Math.abs(it.angle) < 1);
      assert.ok(m, 'drawn');
      // pdfjs reports the run's length; for one capital I that is a fraction of its font size
      assert.ok(m.width < p.h * 0.18, `font capped (run ${m.width.toFixed(0)} pt)`);
    } finally {
      await save(OFF);
    }
  });
});

describe('invoice PDF', () => {
  test('text: on every page of a 3-page invoice, faint, diagonal, centred, 60% of the page wide', async () => {
    await save(WM);
    try {
      const inv = await invoice(100);
      const buf = await pdfOf(inv.id);
      keep('wm-text', buf);
      const pages = await pdfTextItems(buf);
      assert.equal(pages.length, 3, `${pages.length} pages`);
      pages.forEach((p, i) => {
        const marks = p.items.filter((it) => it.s.includes('ACME DISTRIBUTORS'));
        assert.equal(marks.length, 1, `one watermark on page ${i + 1}`);
        const m = marks[0];
        assert.ok(Math.abs(m.angle - 35) < 1, `goes up to the right at 35° (got ${m.angle.toFixed(1)}) on page ${i + 1}`);
        assert.ok(Math.abs(m.width / p.w - 0.6) < 0.03, `60% of the page wide (got ${(m.width / p.w * 100).toFixed(1)}%)`);
        // the text's middle is the page's middle
        const rad = (m.angle * Math.PI) / 180;
        const mx = m.x + (Math.cos(rad) * m.width) / 2;
        const my = m.y + (Math.sin(rad) * m.width) / 2;
        assert.ok(Math.abs(mx - p.w / 2) < 15 && Math.abs(my - p.h / 2) < 15, `centred (got ${mx.toFixed(0)},${my.toFixed(0)})`);
      });
      assert.match(buf.toString('latin1'), /\/ca 0\.12\b/, 'drawn at 12% opacity');
      // the invoice itself is untouched
      const text = (await pdfPages(buf)).map((p) => p.text).join('\n');
      assert.match(text, /Balance Due/);
    } finally {
      await save(OFF);
    }
  });

  test('angle presets 0° and -45°, size 30%', async () => {
    const inv = await invoice(3);
    try {
      await save({ ...WM, angle: 0, size: 30 });
      let [p] = await pdfTextItems(await pdfOf(inv.id));
      let m = p.items.find((it) => it.s.includes('ACME'));
      assert.ok(Math.abs(m.angle) < 0.5, `flat (got ${m.angle})`);
      assert.ok(Math.abs(m.width / p.w - 0.3) < 0.03, `30% wide (got ${(m.width / p.w * 100).toFixed(1)}%)`);
      await save({ ...WM, angle: -45 });
      [p] = await pdfTextItems(await pdfOf(inv.id));
      m = p.items.find((it) => it.s.includes('ACME'));
      assert.ok(Math.abs(m.angle - 45) < 1, `45° (got ${m.angle})`);
    } finally {
      await save(OFF);
    }
  });

  test('off, or not for invoices: no watermark', async () => {
    const inv = await invoice(3);
    await save(OFF);
    let text = (await pdfPages(await pdfOf(inv.id))).map((p) => p.text).join('\n');
    assert.doesNotMatch(text, /ACME DISTRIBUTORS/);
    await save({ ...WM, applyTo: ['quotation'] });
    text = (await pdfPages(await pdfOf(inv.id))).map((p) => p.text).join('\n');
    assert.doesNotMatch(text, /ACME DISTRIBUTORS/);
    await save(OFF);
  });

  test('image: one more picture on every page, centred; removing the image or turning it off takes it away', async () => {
    const inv = await invoice(100);
    const plain = await pdfOf(inv.id);
    const base = images(plain);
    assert.equal((await upload(solidPng(80, 40))).status, 200);
    try {
      await save({ ...WM, type: 'image', text: '' });
      const buf = await pdfOf(inv.id);
      keep('wm-image', buf);
      // embedded once for the whole PDF (2 objects: the picture and its transparency mask), not per page
      assert.equal(images(buf) - base, 2, 'the watermark image is embedded once');
      // drawn on each of the 3 pages: the image XObject is used by every page's content
      const pages = (await pdfPages(buf)).length;
      assert.equal(pages, 3);
      const uses = await imageUsesPerPage(buf);
      assert.ok(uses.every((n) => n >= 1), `image on every page (${uses})`);
      assert.match(buf.toString('latin1'), /\/ca 0\.12\b/);

      expectStatus(await admin.del('/settings/logo/watermark'), 200, 'remove image');
      assert.equal(images(await pdfOf(inv.id)), base, 'no image uploaded: nothing drawn');
    } finally {
      await save(OFF);
    }
    assert.equal(images(await pdfOf(inv.id)), base);
  });

  test('classic layout gets the watermark on every page too', async () => {
    expectStatus(await admin.put('/settings/print', { layout: 'classic' }), 200, 'classic');
    await save(WM);
    try {
      const inv = await invoice(60);
      const pages = await pdfTextItems(await pdfOf(inv.id));
      assert.ok(pages.length >= 2, `${pages.length} pages`);
      pages.forEach((p, i) => assert.equal(p.items.filter((it) => it.s.includes('ACME DISTRIBUTORS')).length, 1, `page ${i + 1}`));
    } finally {
      await save(OFF);
      expectStatus(await admin.put('/settings/print', { layout: 'compact' }), 200, 'reset');
    }
  });
});

// How many image draws ("Do" of an image XObject) each page makes, read with pdfjs operator lists.
async function imageUsesPerPage(buf) {
  const { getDocument, VerbosityLevel, OPS } = await import('pdfjs-dist/legacy/build/pdf.mjs');
  const doc = await getDocument({ data: new Uint8Array(buf), verbosity: VerbosityLevel.ERRORS }).promise;
  const out = [];
  for (let n = 1; n <= doc.numPages; n++) {
    const ops = await (await doc.getPage(n)).getOperatorList();
    // every page also has the logo on page 1 only; count all image draws and take away the logo's
    out.push(ops.fnArray.filter((f) => f === OPS.paintImageXObject).length - (n === 1 ? 1 : 0));
  }
  await doc.destroy();
  return out;
}
