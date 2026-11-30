import zlib from 'node:zlib';
import PDFDocument from 'pdfkit';
import { getSetting, setSetting } from './settings.js';
import { query } from './db.js';

// Custom logos live in the settings table as { mime, data (base64), v }.
// "dashboard" = sidebar + login page; "invoice" = invoice screens, invoice PDF and report PDFs;
// "watermark" = the image watermark on printed invoices (Settings → Watermark, watermark.js).
export const LOGO_KINDS = ['dashboard', 'invoice', 'watermark'];
export const LOGO_MAX_BYTES = 1024 * 1024;
// pdfkit only embeds PNG/JPEG, so the invoice logo and the watermark are limited to those.
export const LOGO_TYPES = {
  dashboard: ['image/png', 'image/jpeg', 'image/webp'],
  invoice: ['image/png', 'image/jpeg'],
  watermark: ['image/png', 'image/jpeg'],
};
// Drawn into PDFs, so pdfkit must be able to open them.
export const PDF_LOGO_KINDS = ['invoice', 'watermark'];

// Identify the real type from magic bytes; the client's Content-Type is not trusted. SVG is never accepted.
export function sniffImage(buf) {
  if (buf.length > 8 && buf.subarray(0, 8).equals(Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]))) return 'image/png';
  if (buf.length > 3 && buf[0] === 0xff && buf[1] === 0xd8 && buf[2] === 0xff) return 'image/jpeg';
  if (buf.length > 12 && buf.toString('ascii', 0, 4) === 'RIFF' && buf.toString('ascii', 8, 12) === 'WEBP') return 'image/webp';
  return null;
}

const key = (kind) => `logo_${kind}`;

export async function getLogo(kind) {
  const v = await getSetting(key(kind));
  return v?.data ? { mime: v.mime, buffer: Buffer.from(v.data, 'base64'), v: v.v } : null;
}

export async function saveLogo(kind, mime, buffer) {
  const v = Date.now();
  await setSetting(key(kind), { mime, data: buffer.toString('base64'), v });
  return v;
}

export async function deleteLogo(kind) {
  await query('DELETE FROM settings WHERE key = $1', [key(kind)]);
}

// Versions only (no image data), for cache-busting URLs on the client.
export async function logoVersions() {
  const { rows } = await query(
    `SELECT key, (value->>'v')::bigint AS v FROM settings WHERE key = ANY($1)`,
    [LOGO_KINDS.map(key)],
  );
  const out = { dashboard: null, invoice: null, watermark: null };
  for (const r of rows) out[r.key.slice(5)] = Number(r.v) || null;
  return out;
}

// --- Pictures that go into PDFs (invoice logo, watermark) ---------------------------------------------
// pdfkit decodes the pixels of some PNGs (with transparency or interlacing) inside a zlib callback, where
// any error is thrown out of reach and stops the whole server. So a picture is checked in full first:
// every part present, the pixel data inflates, every row has a valid filter, and pdfkit can handle its
// bit depth. Returns why it can't be used, or null when it's fine.
export const PDF_IMAGE_MAX_SIDE = 3000; // px: enough for any logo, keeps each PDF quick and small
const CHANNELS = { 0: 1, 2: 3, 3: 1, 4: 2, 6: 4 };
const ADAM7 = [[0, 0, 8, 8], [4, 0, 8, 8], [0, 4, 4, 8], [2, 0, 4, 4], [0, 2, 2, 4], [1, 0, 2, 2], [0, 1, 1, 2]];
const UNREADABLE = 'This image could not be read. Try re-saving it as a standard PNG or JPG.';

export function pdfImageProblem(buf, { maxSide = Infinity } = {}) {
  const tooBig = (w, h) => (w > maxSide || h > maxSide
    ? `This image is too large (${w} × ${h} px). Use one up to ${maxSide} px on each side.` : null);
  const mime = sniffImage(buf);
  if (mime === 'image/jpeg') {
    try {
      // pdfkit embeds JPEG data as it is (no decoding); reading the header is enough
      const img = new PDFDocument({ autoFirstPage: false }).openImage(buf);
      if (!(img.width >= 1 && img.height >= 1)) return UNREADABLE; // a 0 px side breaks every PDF
      return tooBig(img.width, img.height);
    } catch {
      return UNREADABLE;
    }
  }
  if (mime !== 'image/png') return UNREADABLE;
  let ihdr = null;
  let trns = false;
  const idat = [];
  for (let pos = 8; ;) {
    if (pos + 12 > buf.length) return UNREADABLE;
    const len = buf.readUInt32BE(pos);
    const type = buf.toString('latin1', pos + 4, pos + 8);
    if (pos + 12 + len > buf.length) return UNREADABLE;
    const data = buf.subarray(pos + 8, pos + 8 + len);
    if (type === 'IHDR' && len >= 13) {
      ihdr = { w: data.readUInt32BE(0), h: data.readUInt32BE(4), depth: data[8], color: data[9], interlace: data[12] };
    } else if (type === 'IDAT') idat.push(data);
    else if (type === 'tRNS') trns = true;
    else if (type === 'IEND') break;
    pos += 12 + len;
  }
  if (!ihdr || !idat.length) return UNREADABLE;
  const { w, h, depth, color, interlace } = ihdr;
  const channels = CHANNELS[color];
  if (!channels || ![1, 2, 4, 8, 16].includes(depth) || w < 1 || h < 1 || interlace > 1) return UNREADABLE;
  const big = tooBig(w, h);
  if (big) return big;
  const bpp = depth * channels; // bits per pixel
  // pdfkit decodes these itself and only handles whole bytes per pixel there
  const decoded = interlace === 1 || color === 4 || color === 6 || trns;
  if (decoded && bpp % 8 !== 0) return 'This PNG type is not supported. Re-save it as a standard 8-bit PNG.';
  // the rows the pixel data must hold (each starts with a filter type 0–4)
  const passes = [];
  for (const [x0, y0, dx, dy] of interlace === 1 ? ADAM7 : [[0, 0, 1, 1]]) {
    const pw = Math.ceil((w - x0) / dx);
    const ph = Math.ceil((h - y0) / dy);
    if (pw > 0 && ph > 0) passes.push({ ph, rowBytes: Math.ceil((pw * bpp) / 8) });
  }
  const expected = passes.reduce((a, s) => a + s.ph * (1 + s.rowBytes), 0);
  let raw;
  try {
    // never inflate (much) more than the picture needs: a tiny file can hold a huge stream
    raw = zlib.inflateSync(Buffer.concat(idat), { maxOutputLength: expected + 1024 });
  } catch {
    return UNREADABLE;
  }
  if (raw.length < expected) return UNREADABLE;
  let p = 0;
  for (const { ph, rowBytes } of passes) {
    for (let r = 0; r < ph; r++) {
      if (raw[p] > 4) return UNREADABLE;
      p += 1 + rowBytes;
    }
  }
  if (decoded) {
    // Read it the way pdfkit's decoder (png-js) does. Unlike the PNG rules, it reads a row marker for an
    // interlace pass that is 0 px wide (pictures up to 4 px wide) while data is left, misreads all that
    // follows and can stop the server. Refuse whatever it would read differently.
    const pixelBytes = bpp / 8;
    let q = 0;
    for (const [x0, y0, dx, dy] of interlace === 1 ? ADAM7 : [[0, 0, 1, 1]]) {
      const pw = Math.ceil((w - x0) / dx);
      const ph = Math.ceil((h - y0) / dy);
      for (let r = 0; r < ph && q < raw.length; r++) {
        if (pw <= 0) return 'This PNG type is not supported. Re-save it as a standard (not interlaced) PNG.';
        if (raw[q] > 4) return UNREADABLE;
        q += 1 + pixelBytes * pw;
      }
    }
  }
  return null;
}

// The stored picture for a PDF, or null when there is none or it can't be used safely (checked once per
// upload version; a bad one is logged and left out, so the PDF still prints).
const pdfImageOk = new Map();
export async function getPdfImage(kind) {
  const logo = await getLogo(kind);
  if (!logo) return null;
  const key = `${kind}:${logo.v}`;
  if (!pdfImageOk.has(key)) {
    const problem = pdfImageProblem(logo.buffer);
    if (problem) console.error(`${kind} image left out of PDFs: ${problem}`);
    pdfImageOk.set(key, !problem);
  }
  return pdfImageOk.get(key) ? logo : null;
}
