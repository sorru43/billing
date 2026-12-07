import PDFDocument from 'pdfkit';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { getPdfImage } from './logos.js';
import { RTL_TEXT } from './watermark.js';

const ASSETS = path.join(path.dirname(fileURLToPath(import.meta.url)), '..', 'assets');
const FONT = path.join(ASSETS, 'DejaVuSans.ttf'); // Unicode font, used for all PDF text
const FONT_BOLD = path.join(ASSETS, 'DejaVuSans-Bold.ttf');
const LOGO = path.join(ASSETS, 'wise-logo.png');
const RED = '#cc1f1a';

// The custom invoice logo if one is set (fitted into a box so wide logos don't overlap the title).
async function drawLogo(doc, x, y, h) {
  try {
    const custom = await getPdfImage('invoice');
    if (custom) return void doc.image(custom.buffer, x, y, { fit: [h * 4.5, h] });
  } catch (e) {
    console.error('invoice logo failed, using default:', e.message);
  }
  doc.image(LOGO, x, y, { height: h });
}
const GRAY = '#4b5563';

export const PRICE_LEVELS = {
  selling: 'Selling Price',
  top_customer: 'Top Customer Price',
  jobber: 'Jobber Price',
};

const money = (sym, n) =>
  `${sym}${Number(n || 0).toLocaleString('en-US', { minimumFractionDigits: 2, maximumFractionDigits: 2 })}`;
const fmtDate = (d) =>
  d ? new Date(d).toLocaleDateString('en-GB', { day: '2-digit', month: 'short', year: 'numeric', timeZone: 'UTC' }) : '-';

function toBuffer(doc) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    doc.on('data', (c) => chunks.push(c));
    doc.on('end', () => resolve(Buffer.concat(chunks)));
    doc.on('error', reject);
    doc.end();
  });
}

function newDoc(layout = 'portrait', { bufferPages = false } = {}) {
  const doc = new PDFDocument({ size: 'A4', layout, margin: 40, bufferPages });
  doc.registerFont('body', FONT);
  doc.registerFont('bold', FONT_BOLD);
  doc.font('body');
  return doc;
}

// Simple table renderer with page breaks and a repeated header row.
function table(doc, { columns, rows, startY }) {
  const left = doc.page.margins.left;
  const width = doc.page.width - doc.page.margins.left - doc.page.margins.right;
  const totalW = columns.reduce((a, c) => a + c.width, 0);
  const cols = columns.map((c) => ({ ...c, w: (c.width / totalW) * width }));
  let y = startY;

  const header = () => {
    doc.font('bold').fontSize(9);
    // as tall as its longest label: a location's name in a narrow column takes two lines
    const h = Math.max(22, ...cols.map((c) => doc.heightOfString(c.label, { width: c.w - 12 }) + 11));
    doc.rect(left, y, width, h).fill('#111111');
    let x = left;
    doc.fillColor('#ffffff');
    for (const c of cols) {
      doc.text(c.label, x + 6, y + 6, { width: c.w - 12, align: c.align || 'left' });
      x += c.w;
    }
    y += h;
    doc.font('body').fillColor('#111111');
  };
  header();

  rows.forEach((r, i) => {
    doc.fontSize(9);
    const h = Math.max(20, ...cols.map((c) => doc.heightOfString(String(r[c.key] ?? ''), { width: c.w - 12 }) + 10));
    if (y + h > doc.page.height - doc.page.margins.bottom - 20) {
      doc.addPage();
      y = doc.page.margins.top;
      header();
    }
    if (i % 2 === 1) doc.rect(left, y, width, h).fill('#f3f4f6');
    let x = left;
    doc.fillColor('#111111');
    for (const c of cols) {
      doc.text(String(r[c.key] ?? ''), x + 6, y + 5, { width: c.w - 12, align: c.align || 'left' });
      x += c.w;
    }
    y += h;
  });
  if (rows.length === 0) {
    doc.fontSize(9).fillColor(GRAY).text('No records found', left, y + 8, { width, align: 'center' });
    y += 28;
  }
  return y;
}

const METHOD_NAMES = { check: 'Cheque', cheque: 'Cheque', bank_transfer: 'Wire', bank: 'Wire', wire: 'Wire', ach: 'ACH', zelle: 'Zelle', card: 'Card', cash: 'Cash', other: 'Other' };

// `pending`: cheques / wires taken on this invoice that have not cleared yet. They are listed as received
// but do not count as paid: Balance Due stays the full unpaid amount until they clear.
// `print`: Settings → Invoice Print (printSettings.js); `extras`: invoicePrintExtras() (invoicePrint.js).
// `watermark`: watermarkFor('invoice') (watermark.js), or null for none.
// `quote`: { validUntil, terms } prints a quotation (always the compact layout): QUOTATION, "Valid until",
// its own terms, and no payment lines (quotes.js quoteAsPrintable gives the row the invoice's shape).
export async function invoicePdf(inv, company, { pending = [], print = {}, extras = {}, watermark = null, quote = null } = {}) {
  if (print.layout === 'classic' && !quote) return classicInvoicePdf(inv, company, { pending, watermark });
  return compactInvoicePdf(inv, company, { pending, print, extras, watermark, quote });
}

// --- Watermark (Module 5) ----------------------------------------------------------------------------
const WATERMARK_MAX_FONT = 0.18; // of the page height (Watermark.jsx uses the same)

// Characters of `text` the bold PDF font can't draw (they'd print as empty boxes), e.g. emoji.
let glyphFont = null;
export function missingGlyphs(text) {
  if (!glyphFont) {
    const d = new PDFDocument({ autoFirstPage: false });
    d.registerFont('bold', FONT_BOLD);
    glyphFont = d.font('bold')._font.font;
  }
  return [...new Set([...String(text || '')].filter((ch) => ch.trim() && !glyphFont.hasGlyphForCodePoint(ch.codePointAt(0))))];
}
// Returns a function that draws the watermark on the current page, or null when there is none. It is
// drawn last on each page, faint (3–30%), over everything, so the striped rows and the white sheet can't
// hide it: text centred and turned by `angle` (negative goes up to the right) and `size`% of the page
// wide, or the image centred in a box `size`% of the page wide. The image is embedded once per PDF.
export function watermarker(doc, wm) {
  if (!wm) return null;
  let img = null;
  if (wm.image) {
    try {
      img = doc.openImage(wm.image);
    } catch (e) {
      console.error('watermark image failed:', e.message);
      return null;
    }
  } else if (!String(wm.text || '').trim()) {
    return null;
  }
  return () => {
    const PW = doc.page.width;
    const PH = doc.page.height;
    const w = (PW * wm.size) / 100;
    // keep the caller's text state: this runs between other drawing
    const keep = { x: doc.x, y: doc.y, font: doc._font, size: doc._fontSize };
    doc.save();
    doc.opacity(wm.opacity);
    if (img) {
      doc.image(img, (PW - w) / 2, PH * 0.1, { fit: [w, PH * 0.8], align: 'center', valign: 'center' });
    } else {
      const text = String(wm.text).trim();
      // Right-to-left text (Hebrew, Arabic) is laid out as one run: pdfkit otherwise lays out word by word
      // and puts the words left to right, which reverses their order. (Watermark text never mixes it with
      // Latin letters or digits: watermark.js refuses that.)
      const opts = RTL_TEXT.test(text) ? { features: [] } : {};
      doc.font('bold').fontSize(1);
      // as wide as `size`% of the page, but short words no taller than 18% of it (they'd run off the page)
      const fs = Math.min(w / doc.widthOfString(text, opts), PH * WATERMARK_MAX_FONT);
      doc.fontSize(fs).fillColor(wm.color || '#000000');
      doc.rotate(wm.angle || 0, { origin: [PW / 2, PH / 2] });
      // the middle of the capitals on the page's middle (measured: a capped word is narrower than w)
      doc.text(text, PW / 2 - doc.widthOfString(text, opts) / 2, PH / 2 - fs * 0.6, { lineBreak: false, ...opts });
    }
    doc.restore();
    doc._font = keep.font;
    doc._fontSize = keep.size;
    doc.x = keep.x;
    doc.y = keep.y;
  };
}

// --- Compact wholesale layout (Module 7) -------------------------------------------------------------
// A4 with 8 mm margins, 8.5 pt normal-weight text, 5.2 mm rows: 30+ lines on a page that also has the
// header and totals, about 50 on a continuation page. Bold only for the title, the invoice number, the
// column headers and Total / Balance Due. Pages 2+ start with one slim line and the repeated column
// header; "Page x of N" and "Continued on next page…" are written once the page count is known.
const MM = 72 / 25.4;
const C = {
  margin: 8 * MM,
  row: 5.2 * MM,
  head: 6 * MM,
  logo: 12 * MM,
  font: 8.5,
  small: 7.5,
  ink: '#111111',
  muted: '#555555',
  faint: '#888888',
  line: '#d4d4d4',
  zebra: '#f7f7f7',
  headFill: '#ececec',
  amber: '#92400e',
};
const ASCENT = 0.928; // DejaVu Sans: top of the text box to the baseline, per point of font size
const num = (n, d = 2) => Number(n || 0).toLocaleString('en-US', { minimumFractionDigits: d, maximumFractionDigits: d });

// Cut `s` to fit `w` points at the current font, ending in "…".
export function fitText(doc, s, w) {
  const str = String(s ?? '');
  if (doc.widthOfString(str) <= w) return str;
  let lo = 0, hi = str.length;
  while (lo < hi) {
    const mid = Math.ceil((lo + hi) / 2);
    if (doc.widthOfString(`${str.slice(0, mid).trimEnd()}…`) <= w) lo = mid;
    else hi = mid - 1;
  }
  return lo > 0 ? `${str.slice(0, lo).trimEnd()}…` : '…';
}

// Two lines at most: the first breaks at a space where it can, the second is cut with "…".
function twoLines(doc, s, w) {
  const str = String(s ?? '');
  if (doc.widthOfString(str) <= w) return [str];
  let cut = 0;
  for (let i = 1; i <= str.length; i++) {
    if (doc.widthOfString(str.slice(0, i)) > w) break;
    cut = i;
  }
  const space = str.lastIndexOf(' ', cut);
  const end = space > cut * 0.5 ? space : cut;
  return [str.slice(0, end).trimEnd(), fitText(doc, str.slice(end).trimStart(), w)];
}

// Word-wrap `s` into lines at most `w` points wide at the current font, keeping its own line breaks.
// A word longer than a whole line is broken where it has to be. Nothing is dropped.
export function wrapLines(doc, s, w) {
  const out = [];
  const fits = (t) => doc.widthOfString(t) <= w;
  for (const para of String(s ?? '').replace(/\t/g, ' ').split(/\r?\n/)) {
    let line = '';
    for (const word of para.split(/ +/).filter(Boolean)) {
      const next = line ? `${line} ${word}` : word;
      if (fits(next)) { line = next; continue; }
      if (line) out.push(line);
      line = word;
      while (!fits(line)) {
        let lo = 1, hi = line.length - 1;
        while (lo < hi) {
          const mid = Math.ceil((lo + hi) / 2);
          if (fits(line.slice(0, mid))) lo = mid;
          else hi = mid - 1;
        }
        out.push(line.slice(0, lo));
        line = line.slice(lo);
      }
    }
    out.push(line);
  }
  while (out.length && !out[out.length - 1]) out.pop();
  return out;
}

// Address lines, at most `max`: any more are joined onto the last one, so no line is dropped.
export function addressLines(s, max = 4) {
  const ls = String(s || '').split(/\r?\n/).map((x) => x.trim()).filter(Boolean);
  return ls.length > max ? [...ls.slice(0, max - 1), ls.slice(max - 1).join(', ')] : ls;
}

// The text of each cell of item line `i` (the description is drawn on its own).
export function compactCells(it, i) {
  return {
    n: String(i + 1),
    code: String(it.barcode || ''),
    qty: num(it.quantity, 0),
    rate: num(it.rate),
    disc: Number(it.discount) > 0 ? num(it.discount) : '',
    tax: Number(it.tax) > 0 ? num(it.tax) : '',
    amount: num(it.amount),
  };
}

const COLS = [
  { key: 'n', label: '#', min: 20, align: 'right' },
  { key: 'code', label: 'Item Code', min: 48, max: 130 },
  { key: 'desc', label: 'Description' },
  { key: 'qty', label: 'Qty', min: 30, align: 'right' },
  { key: 'rate', label: 'Unit Price', min: 50, align: 'right' },
  { key: 'disc', label: 'Disc', min: 40, align: 'right' },
  { key: 'tax', label: 'Tax', min: 40, align: 'right' },
  { key: 'amount', label: 'Amount', min: 56, align: 'right' },
];
const PAD = 6; // 3 pt each side of a cell
const DESC_MIN = 150;

// The table's columns, each as wide as its longest value, so numbers and standard barcodes are never
// cut (only an item code longer than 130 pt is). Disc and Tax only when some line has one. The
// description takes the rest; if huge numbers would leave it under 150 pt, the cell text gets smaller
// (down to 6 pt) instead. Returns { cols, font } with `font` the size for the cells other than the name.
export function compactColumns(doc, cells, width) {
  const hasDisc = cells.some((c) => c.disc);
  const hasTax = cells.some((c) => c.tax);
  const cols = COLS.filter((c) => (c.key !== 'disc' || hasDisc) && (c.key !== 'tax' || hasTax)).map((c) => ({ ...c }));
  const desc = cols.find((c) => c.key === 'desc');
  doc.font('bold').fontSize(8);
  const labelW = Object.fromEntries(cols.map((c) => [c.key, doc.widthOfString(c.label) + PAD]));
  doc.font('body').fontSize(C.font);
  const longest = {};
  for (const c of cols) {
    if (c === desc) continue;
    longest[c.key] = cells.reduce((m, r) => Math.max(m, doc.widthOfString(r[c.key])), 0);
  }
  const layout = (f) => {
    let used = 0;
    for (const c of cols) {
      if (c === desc) continue;
      c.w = Math.max(c.min, labelW[c.key], Math.ceil(longest[c.key] * (f / C.font)) + PAD + 1);
      if (c.max) c.w = Math.min(c.w, c.max);
      used += c.w;
    }
    desc.w = width - used;
  };
  let font = C.font;
  layout(font);
  while (desc.w < DESC_MIN && font > 6) {
    font -= 0.5;
    layout(font);
  }
  return { cols, font };
}

// The invoice logo (custom, else the default) fitted into maxW × h at (x, y). Returns the width it took.
async function drawCompactLogo(doc, x, y, h, maxW) {
  const sources = [];
  try {
    const custom = await getPdfImage('invoice');
    if (custom) sources.push(custom.buffer);
  } catch (e) {
    console.error('invoice logo failed, using default:', e.message);
  }
  sources.push(LOGO);
  for (const src of sources) {
    try {
      const img = doc.openImage(src);
      const s = Math.min(maxW / img.width, h / img.height);
      doc.image(img, x, y, { width: img.width * s, height: img.height * s });
      return img.width * s;
    } catch (e) {
      console.error('invoice logo failed:', e.message);
    }
  }
  return 0;
}

async function compactInvoicePdf(inv, company, { pending = [], print = {}, extras = {}, watermark = null, onPage, quote = null } = {}) {
  const sym = company.currencySymbol || '$';
  const doc = new PDFDocument({ size: 'A4', margin: 0, bufferPages: true });
  doc.registerFont('body', FONT);
  doc.registerFont('bold', FONT_BOLD);
  const PW = doc.page.width;
  const PH = doc.page.height;
  const L = C.margin;
  const W = PW - 2 * C.margin;
  const R = L + W;
  const end = PH - C.margin; // the last page has no "Continued…" line
  const bottom = end - 12; // room for "Continued on next page…"
  const items = Array.isArray(inv.items) ? inv.items : [];
  const info = extras.itemInfo || [];
  const cells = items.map(compactCells);
  const { cols, font: cellFont } = compactColumns(doc, cells, W);
  const txt = (s, x, y, o = {}) => doc.text(String(s ?? ''), x, y, { lineBreak: false, ...o });
  const pageTops = []; // per page: where its "Page x of N" goes
  onPage?.(doc);

  // ---- page 1 header: logo with the company beside it (left), INVOICE + number + dates (right)
  let y = C.margin;
  const logoW = await drawCompactLogo(doc, L, y, C.logo, C.logo * 3.5);
  const fx = L + (logoW ? logoW + 8 : 0);
  const fromW = R - 150 - fx; // 150 pt kept for INVOICE / number / dates
  let ly = y;
  doc.font('body').fontSize(11).fillColor(C.ink);
  txt(fitText(doc, company.companyName || '', fromW), fx, ly);
  ly += 14;
  doc.fontSize(C.small).fillColor(C.muted);
  for (const a of addressLines(company.address)) { txt(fitText(doc, a, fromW), fx, ly); ly += 9.5; }
  const contact = [company.phone, company.email].filter(Boolean).join(' · ');
  if (contact) { txt(fitText(doc, contact, fromW), fx, ly); ly += 9.5; }
  if (company.taxNumber) { txt(fitText(doc, `Tax No: ${company.taxNumber}`, fromW), fx, ly); ly += 9.5; }
  ly = Math.max(ly, y + C.logo);

  doc.font('bold').fontSize(14).fillColor(C.ink);
  txt(quote ? 'QUOTATION' : inv.status === 'cancelled' ? 'CANCELLED INVOICE' : 'INVOICE', L, y, { width: W, align: 'right' });
  let ry = y + 19;
  doc.fontSize(9.5);
  txt(inv.invoice_number, L, ry, { width: W, align: 'right' });
  ry += 13;
  doc.font('body').fontSize(C.font).fillColor(C.muted);
  txt(`Date: ${fmtDate(inv.invoice_date)}`, L, ry, { width: W, align: 'right' }); ry += 11;
  if (quote?.validUntil) { txt(`Valid until: ${fmtDate(quote.validUntil)}`, L, ry, { width: W, align: 'right' }); ry += 11; }
  if (inv.due_date) { txt(`Due: ${fmtDate(inv.due_date)}`, L, ry, { width: W, align: 'right' }); ry += 11; }
  pageTops.push({ x: L, y: ry, w: W, align: 'right' }); // "Page 1 of N"
  ry += 11;
  y = Math.max(ly, ry) + 4;

  // ---- Bill To | Ship To
  const boxW = (W - 8) / 2;
  const custAddress = addressLines(inv.customer_address);
  const billTo = [
    inv.customer_name,
    extras.customerCompany,
    ...custAddress,
    [inv.customer_phone, inv.customer_email].filter(Boolean).join(' · '),
    extras.customerTaxNumber ? `Tax No: ${extras.customerTaxNumber}` : '',
  ].filter(Boolean);
  const shipTo = [inv.customer_name, ...custAddress, extras.soldFrom ? `From: ${extras.soldFrom}` : ''].filter(Boolean);
  const boxH = 14 + Math.max(billTo.length, shipTo.length) * 10 + 4;
  const box = (x, title, lines) => {
    doc.lineWidth(0.5).strokeColor(C.line).rect(x, y, boxW, boxH).stroke();
    doc.font('bold').fontSize(7).fillColor(C.muted);
    txt(title, x + 6, y + 4);
    doc.font('body').fontSize(C.font).fillColor(C.ink);
    lines.forEach((s, i) => {
      if (i === 1) doc.fillColor(C.muted);
      txt(fitText(doc, s, boxW - 12), x + 6, y + 14 + i * 10);
    });
  };
  box(L, 'BILL TO', billTo);
  box(L + boxW + 8, 'SHIP TO', shipTo);
  y += boxH + 6;

  // ---- table
  // The slim line: company · Invoice X · customer. The invoice number always shows in full; the names
  // share what is left (90 pt stay free for "Page x of N" on pages 2+).
  const caption = (yy) => {
    doc.font('body').fontSize(C.small).fillColor(C.faint);
    const sep = ' · ';
    const invoice = `${quote ? 'Quotation' : 'Invoice'} ${inv.invoice_number}`;
    const names = [company.companyName, inv.customer_name].map((s) => String(s || '').trim());
    const shown = names.filter(Boolean).length;
    let room = W - 90 - doc.widthOfString(invoice) - shown * doc.widthOfString(sep);
    const need = names.map((s) => (s ? doc.widthOfString(s) : 0));
    const allow = [...need];
    if (need[0] + need[1] > room) {
      const half = room / 2;
      if (need[0] <= half) allow[1] = room - need[0];
      else if (need[1] <= half) allow[0] = room - need[1];
      else allow[0] = allow[1] = half;
    }
    const parts = [names[0] && fitText(doc, names[0], allow[0]), invoice, names[1] && fitText(doc, names[1], allow[1])];
    txt(parts.filter(Boolean).join(sep), L, yy);
    return yy + 11;
  };
  const tableHead = (yy) => {
    doc.rect(L, yy, W, C.head).fill(C.headFill);
    doc.font('bold').fontSize(8).fillColor(C.ink);
    let x = L;
    for (const c of cols) {
      txt(c.label, x + 3, yy + (C.head - 9.5) / 2, { width: c.w - 6, align: c.align || 'left' });
      x += c.w;
    }
    return yy + C.head;
  };
  const newPage = () => {
    doc.addPage({ size: 'A4', margin: 0 });
    onPage?.(doc);
    const top = C.margin;
    pageTops.push({ x: L, y: top, w: W, align: 'right' });
    return caption(top);
  };

  // page 1's number is in its header (pageTops[0]); its caption line carries none
  y = caption(y);
  y = tableHead(y);

  // each line's text and height first, so the page breaks can be planned
  const descCol = cols.find((c) => c.key === 'desc');
  const rows = items.map((it, i) => {
    const extra = print.showUnderName === 'category' ? info[i]?.category : print.showUnderName === 'brand' ? info[i]?.brand : '';
    // one line: a line break typed in the description becomes a space
    const main = [it.name, it.description].filter(Boolean).join(' — ').replace(/\s+/g, ' ').trim();
    doc.font('body').fontSize(7);
    const extraW = extra ? Math.min(doc.widthOfString(extra) + 6, descCol.w * 0.4) : 0;
    doc.fontSize(C.font);
    const mainW = descCol.w - 6 - extraW;
    const lines = print.wrapNames ? twoLines(doc, main, mainW) : [fitText(doc, main, mainW)];
    return { extra, extraW, lines, h: lines.length > 1 ? C.row + 10 : C.row };
  });
  const totalQty = items.reduce((a, it) => a + (Number(it.quantity) || 0), 0);

  // ---- the totals block (last page): counts / notes / terms on the left, money on the right
  const paid = Number(inv.paid_amount) || 0;
  const total = Number(inv.total) || 0;
  const due = Math.max(0, Math.round((total - paid) * 100) / 100);
  const money2 = (n) => `${sym}${num(n)}`;
  const rightRows = [
    ['Subtotal', money2(inv.subtotal)],
    ...(Number(inv.discount_total) > 0 ? [['Discount', `−${money2(inv.discount_total)}`]] : []),
    ...(Number(inv.tax_total) > 0 ? [['Tax', money2(inv.tax_total)]] : []),
    ['Total', money2(total), 'bold'],
    // a quotation asks for no money yet: no paid / pending / balance lines
    ...(quote ? [] : [
      ...(paid > 0 ? [['Paid (cleared)', money2(paid)]] : []),
      ...pending.map((p) => [`Pending clearance: ${METHOD_NAMES[p.method] || 'Payment'}${p.reference ? ` #${p.reference}` : ''}`, money2(p.amount), 'pending']),
      ['Balance Due', money2(inv.status === 'paid' || inv.status === 'cancelled' ? 0 : due), 'bold'],
    ]),
  ];
  const TW = 210;
  // a pending line wraps, so a long cheque / wire / ACH reference prints in full; the others are one line
  const rightLines = rightRows.map(([label, value, kind]) => {
    if (kind !== 'pending') return [label];
    doc.font('body').fontSize(C.small);
    return wrapLines(doc, label, TW - doc.widthOfString(value) - 8);
  });
  const rowH = (i) => (rightRows[i][2] === 'bold' ? 15 : 11 + (rightLines[i].length - 1) * 9);
  const rightH = rightRows.reduce((a, r, i) => a + rowH(i), 0) + (quote ? 0 : 11); // + the status line
  const leftW = W - TW - 16;
  // the left column, line by line: notes and terms are printed in full (never cut)
  doc.font('body').fontSize(C.small);
  const left = [{ kind: 'count', text: `Total items: ${items.length} · Total qty: ${num(totalQty, 0)}`, h: 12 }];
  for (const [title, body] of [['Notes', inv.notes], ['Terms', quote ? quote.terms : print.terms]]) {
    if (!String(body || '').trim()) continue;
    left.push({ kind: 'title', text: title, title, h: 10 });
    const ls = wrapLines(doc, body, leftW);
    ls.forEach((t, k) => left.push({ kind: 'body', text: t, title, h: k === ls.length - 1 ? 12 : 9 }));
  }
  const leftH = left.reduce((a, l) => a + l.h, 0);
  const blockH = Math.max(rightH, leftH);
  const freshTop = C.margin + 11; // under the slim line on a new page
  const rowsTop = C.margin + 11 + C.head; // under the slim line and the column header

  // ---- plan the page breaks. If the totals would land alone on a new page, the last few lines
  // (up to 3, never a page's only line) go over with them.
  const breaks = new Set();
  let sim = y;
  let lastStart = 0;
  rows.forEach((r, i) => {
    if (sim + r.h > bottom) { breaks.add(i); sim = rowsTop; lastStart = i; }
    sim += r.h;
  });
  if (rows.length && sim + 6 + blockH > end && blockH <= end - freshTop) {
    const carried = (k) => rows.slice(rows.length - k).reduce((a, r) => a + r.h, 0);
    let k = Math.min(3, rows.length - lastStart - 1);
    while (k > 0 && rowsTop + carried(k) + 6 + blockH > end) k--;
    if (k > 0) breaks.add(rows.length - k);
  }

  rows.forEach((r, i) => {
    const { extra, extraW, lines, h } = r;
    if (breaks.has(i) || y + h > bottom) {
      y = newPage();
      y = tableHead(y);
    }
    if (i % 2 === 1) doc.rect(L, y, W, h).fill(C.zebra);
    doc.moveTo(L, y + h).lineTo(R, y + h).lineWidth(0.3).strokeColor(C.line).stroke();
    const ty = y + (C.row - 9.9) / 2;
    const cty = ty + ASCENT * (C.font - cellFont); // smaller cell text sits on the same baseline
    let x = L;
    for (const c of cols) {
      if (c.key === 'desc') {
        doc.font('body').fontSize(C.font).fillColor(C.ink);
        lines.forEach((s, k) => txt(s, x + 3, ty + k * 10));
        if (extra) {
          doc.fontSize(7).fillColor(C.faint);
          txt(fitText(doc, extra, extraW - 4), x + 3, ty + 1, { width: c.w - 6, align: 'right' });
        }
      } else {
        doc.font('body').fontSize(cellFont).fillColor(c.key === 'n' || c.key === 'code' ? C.muted : C.ink);
        txt(fitText(doc, cells[i][c.key], c.w - 6), x + 3, cty, { width: c.w - 6, align: c.align || 'left' });
      }
      x += c.w;
    }
    y += h;
  });

  if (y + 6 + blockH > end) {
    // It doesn't fit under the last rows. Move it to a new page, unless it's taller than a whole page:
    // then it starts here (if the money fits) and the notes run on to the next page.
    if (blockH <= end - freshTop || y + 6 + rightH > bottom) y = newPage();
  }
  // The block sits at the foot of the last page, however few lines are above it. Notes too long to
  // finish on this page start right under the lines instead.
  y = y + 6 + blockH <= end ? end - blockH : y + 6;

  let sy = y;
  const sx = R - TW;
  rightRows.forEach(([label, value, kind], i) => {
    if (kind === 'bold') {
      doc.moveTo(sx, sy).lineTo(R, sy).lineWidth(0.6).strokeColor(C.ink).stroke();
      sy += 3;
      doc.font('bold').fontSize(9.5).fillColor(C.ink);
    } else if (kind === 'pending') {
      doc.font('body').fontSize(C.small).fillColor(C.amber);
    } else {
      doc.font('body').fontSize(C.font).fillColor(C.muted);
    }
    if (kind === 'pending') rightLines[i].forEach((t, k) => txt(t, sx, sy + k * 9));
    else txt(fitText(doc, label, TW - doc.widthOfString(value) - 8), sx, sy);
    txt(value, sx, sy, { width: TW, align: 'right' });
    sy += rowH(i) - (kind === 'bold' ? 3 : 0);
  });
  if (!quote) {
    doc.font('body').fontSize(C.small).fillColor(C.faint);
    txt(`Status: ${String(inv.status).toUpperCase()}`, sx, sy + 2, { width: TW, align: 'right' });
  }

  let ty = y;
  let restH = leftH;
  left.forEach((l, k) => {
    // break only when what is left can't finish on this page; a heading stays with its first line
    const need = l.kind === 'title' ? l.h + (left[k + 1]?.h || 0) : l.h;
    if (ty + restH > end && ty + need > bottom) {
      ty = newPage() + 2;
      if (l.kind === 'body') {
        doc.font('bold').fontSize(C.small).fillColor(C.ink);
        txt(`${l.title} (continued)`, L, ty);
        ty += 10;
      }
    }
    if (l.kind === 'title') doc.font('bold').fontSize(C.small).fillColor(C.ink);
    else doc.font('body').fontSize(C.small).fillColor(C.muted);
    txt(l.text, L, ty);
    ty += l.h;
    restH -= l.h;
  });

  // ---- page numbers, "continued" and the watermark now that the page count is known
  const stamp = watermarker(doc, watermark);
  const { start, count } = doc.bufferedPageRange();
  for (let p = 0; p < count; p++) {
    doc.switchToPage(start + p);
    stamp?.();
    const spot = pageTops[p];
    doc.font('body').fontSize(p === 0 ? C.font : C.small).fillColor(p === 0 ? C.muted : C.faint);
    if (spot) txt(`Page ${p + 1} of ${count}`, spot.x, spot.y, { width: spot.w, align: spot.align });
    if (p < count - 1) {
      doc.font('body').fontSize(C.small).fillColor(C.faint);
      txt('Continued on next page…', L, PH - C.margin - 9, { width: W, align: 'right' });
    }
  }
  return toBuffer(doc);
}

async function classicInvoicePdf(inv, company, { pending = [], watermark = null } = {}) {
  const sym = '$';
  const doc = newDoc('portrait', { bufferPages: !!watermark });
  const L = doc.page.margins.left;
  const W = doc.page.width - L - doc.page.margins.right;

  await drawLogo(doc, L, 36, 44);
  doc.font('bold').fontSize(22).fillColor('#111111').text(inv.status === 'cancelled' ? 'CANCELLED INVOICE' : 'INVOICE', L, 40, { width: W, align: 'right' });
  doc.font('body').fontSize(10).fillColor(GRAY)
    .text(`Invoice No: ${inv.invoice_number}`, L, 70, { width: W, align: 'right' })
    .text(`Invoice Date: ${fmtDate(inv.invoice_date)}`, { width: W, align: 'right' })
    .text(`Due Date: ${fmtDate(inv.due_date)}`, { width: W, align: 'right' });

  const boxY = 140;
  doc.font('bold').fontSize(11).fillColor(RED).text('Bill From', L, boxY);
  doc.font('body').fontSize(10).fillColor('#111111')
    .text(company.companyName || '', L, boxY + 16, { width: W / 2 - 10 })
    .fillColor(GRAY)
    .text([company.address, company.email, company.phone].filter(Boolean).join('\n'), { width: W / 2 - 10 });
  const leftEnd = doc.y;
  doc.font('bold').fontSize(11).fillColor(RED).text('Bill To', L + W / 2, boxY);
  doc.font('body').fontSize(10).fillColor('#111111')
    .text(inv.customer_name, L + W / 2, boxY + 16, { width: W / 2 })
    .fillColor(GRAY)
    .text([inv.customer_address, inv.customer_email, inv.customer_phone].filter(Boolean).join('\n'), { width: W / 2 });

  let y = Math.max(doc.y, leftEnd, boxY + 80) + 16;
  y = table(doc, {
    startY: y,
    columns: [
      { key: 'name', label: 'Item', width: 22 },
      { key: 'description', label: 'Description', width: 33 },
      { key: 'quantity', label: 'Quantity', width: 11, align: 'right' },
      { key: 'rate', label: 'Price', width: 14, align: 'right' },
      { key: 'amount', label: 'Total', width: 15, align: 'right' },
    ],
    rows: inv.items.map((it) => ({
      name: it.barcode ? `${it.name}\n${it.barcode}` : it.name,
      description: it.description || '',
      quantity: it.quantity,
      rate: money(sym, it.rate),
      amount: money(sym, it.amount),
    })),
  });

  if (y > doc.page.height - 200) {
    doc.addPage();
    y = doc.page.margins.top;
  }
  const sx = L + W - 230;
  y += 14;
  const line = (label, value, bold) => {
    doc.font(bold ? 'bold' : 'body').fontSize(bold ? 12 : 10).fillColor(bold ? '#111111' : GRAY);
    doc.text(label, sx, y, { width: 110 });
    doc.text(value, sx + 110, y, { width: 120, align: 'right' });
    y += bold ? 22 : 17;
  };
  doc.moveTo(sx, y).lineTo(sx + 230, y).lineWidth(1.5).strokeColor('#111111').stroke();
  y += 8;
  line('Invoice Total', money(sym, inv.total), true);
  const paid = Number(inv.paid_amount) || 0;
  if (paid > 0) line('Paid', money(sym, paid));
  for (const p of pending) {
    const what = `${METHOD_NAMES[p.method] || 'Payment'}${p.reference ? ` #${p.reference}` : ''}`;
    const label = `Received, pending clearance: ${what}`;
    doc.font('body').fontSize(9).fillColor('#b45309');
    const h = doc.heightOfString(label, { width: 150 }); // the label may wrap: move down by all of it
    doc.text(label, sx, y, { width: 150 });
    doc.text(money(sym, p.amount), sx + 150, y, { width: 80, align: 'right' });
    y += Math.max(h, 12) + 5;
  }
  const due = Math.round((Number(inv.total) - paid) * 100) / 100;
  if (inv.status !== 'paid' && inv.status !== 'cancelled' && due > 0) line('Balance Due', money(sym, due), true);
  doc.font('body').fontSize(10).fillColor(GRAY).text(`Status: ${String(inv.status).toUpperCase()}`, sx, y, { width: 230, align: 'right' });

  if (inv.notes) {
    doc.font('bold').fontSize(11).fillColor('#111111').text('Notes', L, y + 30);
    doc.font('body').fontSize(10).fillColor(GRAY).text(inv.notes, L, doc.y + 4, { width: W });
  }
  const stamp = watermarker(doc, watermark);
  if (stamp) {
    const { start, count } = doc.bufferedPageRange();
    for (let p = 0; p < count; p++) {
      doc.switchToPage(start + p);
      stamp();
    }
  }
  return toBuffer(doc);
}

// Purchase order sent to a vendor: our company as the buyer, priced at cost. prices false (a Location
// Manager sending it): quantities only, with no cost, line totals or order total.
// deliverTo: the location row the order delivers to, or null (no Deliver To block).
export async function purchaseOrderPdf(po, vendor, company, { prices = true, deliverTo = null } = {}) {
  const sym = '$';
  const doc = newDoc();
  const L = doc.page.margins.left;
  const W = doc.page.width - L - doc.page.margins.right;

  await drawLogo(doc, L, 36, 44);
  doc.font('bold').fontSize(20).fillColor('#111111').text('PURCHASE ORDER', L, 40, { width: W, align: 'right' });
  doc.font('body').fontSize(10).fillColor(GRAY)
    .text(`PO No: ${po.po_number}`, L, 70, { width: W, align: 'right' })
    .text(`Order Date: ${fmtDate(po.order_date)}`, { width: W, align: 'right' });

  const boxY = 130;
  doc.font('bold').fontSize(11).fillColor(RED).text('Ordered By', L, boxY);
  doc.font('body').fontSize(10).fillColor('#111111')
    .text(company.companyName || '', L, boxY + 16, { width: W / 2 - 10 })
    .fillColor(GRAY)
    .text([company.address, company.email, company.phone].filter(Boolean).join('\n'), { width: W / 2 - 10 });
  const leftEnd = doc.y;
  doc.font('bold').fontSize(11).fillColor(RED).text('Vendor', L + W / 2, boxY);
  doc.font('body').fontSize(10).fillColor('#111111')
    .text(po.vendor_name, L + W / 2, boxY + 16, { width: W / 2 })
    .fillColor(GRAY)
    .text([vendor.company, vendor.address, vendor.email, vendor.phone].filter(Boolean).join('\n'), { width: W / 2 });

  let y = Math.max(doc.y, leftEnd, boxY + 80) + 16;
  if (deliverTo) {
    doc.font('bold').fontSize(11).fillColor(RED).text('Deliver To', L, y);
    doc.font('body').fontSize(10).fillColor('#111111').text(deliverTo.name, L, y + 16, { width: W / 2 - 10 });
    const city = [deliverTo.city, deliverTo.state, deliverTo.postal_code].filter(Boolean).join(', ');
    doc.fillColor(GRAY).text([deliverTo.address_line1, deliverTo.address_line2, city, deliverTo.phone].filter(Boolean).join('\n'), { width: W / 2 - 10 });
    y = doc.y + 16;
  }
  y = table(doc, {
    startY: y,
    columns: [
      { key: 'n', label: '#', width: 5 },
      { key: 'name', label: 'Item', width: prices ? 40 : 58 },
      { key: 'barcode', label: 'Barcode', width: prices ? 18 : 24 },
      { key: 'quantity', label: 'Qty', width: prices ? 9 : 13, align: 'right' },
      ...(prices ? [{ key: 'cost', label: 'Cost', width: 13, align: 'right' }, { key: 'amount', label: 'Total', width: 15, align: 'right' }] : []),
    ],
    rows: po.items.map((it, i) => ({
      n: i + 1, name: it.name, barcode: it.barcode || '', quantity: it.quantity, cost: money(sym, it.cost), amount: money(sym, it.amount),
    })),
  });
  if (y > doc.page.height - 160) {
    doc.addPage();
    y = doc.page.margins.top;
  }
  const sx = L + W - 230;
  y += 14;
  if (prices) {
    doc.moveTo(sx, y).lineTo(sx + 230, y).lineWidth(1.5).strokeColor('#111111').stroke();
    y += 8;
    doc.font('bold').fontSize(12).fillColor('#111111').text('Order Total', sx, y, { width: 110 });
    doc.text(money(sym, po.total), sx + 110, y, { width: 120, align: 'right' });
  }
  if (po.notes) {
    doc.font('bold').fontSize(11).fillColor('#111111').text('Notes', L, y + 36);
    doc.font('body').fontSize(10).fillColor(GRAY).text(po.notes, L, doc.y + 4, { width: W });
  }
  return toBuffer(doc);
}

// A transfer slip: from / to with their addresses, the lines, and room to sign for the goods.
export async function transferPdf(t, from, to, company) {
  const doc = newDoc();
  const L = doc.page.margins.left;
  const W = doc.page.width - L - doc.page.margins.right;
  await drawLogo(doc, L, 36, 44);
  doc.font('bold').fontSize(20).fillColor('#111111').text('STOCK TRANSFER', L, 40, { width: W, align: 'right' });
  doc.font('body').fontSize(10).fillColor(GRAY)
    .text(`No: ${t.transferNumber}`, L, 70, { width: W, align: 'right' })
    .text(`Date: ${fmtDate(t.transferDate)}`, { width: W, align: 'right' });
  if (t.status === 'cancelled') doc.font('bold').fillColor(RED).text('CANCELLED', { width: W, align: 'right' });
  if (t.status === 'draft') doc.font('bold').fillColor(RED).text('DRAFT: NOT DISPATCHED', { width: W, align: 'right' });

  const boxY = 130;
  const place = (x, title, l) => {
    doc.font('bold').fontSize(11).fillColor(RED).text(title, x, boxY);
    doc.font('body').fontSize(10).fillColor('#111111').text(`${l.name} (${l.code})`, x, boxY + 16, { width: W / 2 - 10 });
    const city = [l.city, l.state, l.postal_code].filter(Boolean).join(', ');
    doc.fillColor(GRAY).text([l.address_line1, l.address_line2, city, l.phone].filter(Boolean).join('\n'), { width: W / 2 - 10 });
    return doc.y;
  };
  const fromEnd = place(L, 'From', from);
  const toEnd = place(L + W / 2, 'To', to);

  let y = Math.max(fromEnd, toEnd, boxY + 70) + 16;
  y = table(doc, {
    startY: y,
    columns: [
      { key: 'n', label: '#', width: 5 },
      { key: 'name', label: 'Item', width: 47 },
      { key: 'barcode', label: 'Barcode', width: 20 },
      { key: 'category', label: 'Category', width: 16 },
      { key: 'quantity', label: 'Qty', width: 9, align: 'right' },
    ],
    rows: t.items.map((it, i) => ({ n: i + 1, name: it.name, barcode: it.barcode, category: it.category, quantity: it.quantity })),
  });
  if (y > doc.page.height - 170) {
    doc.addPage();
    y = doc.page.margins.top;
  }
  y += 10;
  doc.font('bold').fontSize(11).fillColor('#111111').text(`Total: ${t.items.length} line${t.items.length === 1 ? '' : 's'}, ${t.totalQty} unit${t.totalQty === 1 ? '' : 's'}`, L, y, { width: W, align: 'right' });
  if (t.notes) {
    doc.font('bold').fontSize(10).text('Notes', L, y + 24);
    doc.font('body').fillColor(GRAY).text(t.notes, L, doc.y + 2, { width: W });
  }
  // The signature lines and their labels stay together on one page.
  let sy = t.notes ? doc.y + 40 : y + 60;
  if (sy + 30 > doc.page.height - doc.page.margins.bottom - 20) {
    doc.addPage();
    sy = doc.page.margins.top + 40;
  }
  doc.font('body').fontSize(9).fillColor(GRAY);
  doc.moveTo(L, sy).lineTo(L + 200, sy).lineWidth(0.5).strokeColor(GRAY).stroke();
  doc.moveTo(L + W - 200, sy).lineTo(L + W, sy).stroke();
  doc.text(`Sent by${t.createdByName ? ` (${t.createdByName})` : ''}`, L, sy + 4, { width: 200 });
  doc.text('Received by', L + W - 200, sy + 4, { width: 200 });
  doc.text(company.companyName || '', L, doc.page.height - doc.page.margins.bottom - 12, { width: W, align: 'center' });
  return toBuffer(doc);
}

export async function reportPdf({ title, subtitle, summary, columns, rows, company }) {
  const doc = newDoc('landscape');
  const L = doc.page.margins.left;
  const W = doc.page.width - L - doc.page.margins.right;
  await drawLogo(doc, L, 30, 36);
  doc.font('bold').fontSize(18).fillColor('#111111').text(title, L, 34, { width: W, align: 'right' });
  doc.font('body').fontSize(9).fillColor(GRAY)
    .text(subtitle, L, 58, { width: W, align: 'right' })
    .text(`${company.companyName || ''} · Generated ${new Date().toLocaleString('en-GB', { timeZone: 'UTC' })} UTC`, { width: W, align: 'right' });

  let y = 92;
  if (summary?.length) {
    const cw = W / summary.length;
    summary.forEach((s, i) => {
      const x = L + i * cw;
      doc.roundedRect(x + 2, y, cw - 4, 46, 6).strokeColor('#e5e7eb').stroke();
      doc.font('body').fontSize(8).fillColor(GRAY).text(s.label, x + 10, y + 8, { width: cw - 20 });
      doc.font('bold').fontSize(13).fillColor('#111111').text(String(s.value), x + 10, y + 22, { width: cw - 20 });
    });
    y += 60;
  }
  table(doc, { startY: y, columns, rows });
  return toBuffer(doc);
}

export function toCsv(columns, rows) {
  const esc = (v) => {
    let s = String(v ?? '');
    // Stop spreadsheet formula injection in text. A number is never a formula, and a quote would turn
    // a negative stock count into text.
    if (typeof v === 'string' && /^[=+\-@\t\r]/.test(s)) s = `'${s}`;
    return /[",\n]/.test(s) ? `"${s.replace(/"/g, '""')}"` : s;
  };
  return [columns.map((c) => esc(c.label)).join(','), ...rows.map((r) => columns.map((c) => esc(r[c.key])).join(','))].join('\n');
}
