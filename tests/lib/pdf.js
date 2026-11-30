// Read a PDF's text page by page (pdfjs-dist), so tests can check what is on each printed page.
import { getDocument, VerbosityLevel } from 'pdfjs-dist/legacy/build/pdf.mjs';

// [{ text, lines: [string] }] per page. Lines are rebuilt from the text positions (top to bottom).
export async function pdfPages(buffer) {
  const doc = await getDocument({ data: new Uint8Array(buffer), verbosity: VerbosityLevel.ERRORS, disableFontFace: true, useSystemFonts: false }).promise;
  const pages = [];
  for (let n = 1; n <= doc.numPages; n++) {
    const page = await doc.getPage(n);
    const { items } = await page.getTextContent();
    const rows = new Map();
    for (const it of items) {
      if (!it.str) continue;
      const y = Math.round(it.transform[5]);
      const key = [...rows.keys()].find((k) => Math.abs(k - y) <= 2) ?? y;
      if (!rows.has(key)) rows.set(key, []);
      rows.get(key).push({ x: it.transform[4], s: it.str });
    }
    const lines = [...rows.entries()]
      .sort((a, b) => b[0] - a[0])
      .map(([, parts]) => parts.sort((a, b) => a.x - b.x).map((p) => p.s).join(' ').replace(/\s+/g, ' ').trim())
      .filter(Boolean);
    pages.push({ text: lines.join('\n'), lines });
  }
  await doc.destroy();
  return pages;
}

// Per page: { w, h, items: [{ s, x, y, angle, width }] }: each text run with its position (PDF points,
// y up), its turn in degrees (positive = going up to the right) and its length along the baseline.
export async function pdfTextItems(buffer) {
  const doc = await getDocument({ data: new Uint8Array(buffer), verbosity: VerbosityLevel.ERRORS, disableFontFace: true, useSystemFonts: false }).promise;
  const pages = [];
  for (let n = 1; n <= doc.numPages; n++) {
    const page = await doc.getPage(n);
    const [, , w, h] = page.view;
    const { items } = await page.getTextContent();
    pages.push({
      w,
      h,
      items: items.filter((it) => it.str).map((it) => {
        const [a, b, , , x, y] = it.transform;
        return { s: it.str, x, y, angle: (Math.atan2(b, a) * 180) / Math.PI, width: it.width };
      }),
    });
  }
  await doc.destroy();
  return pages;
}

export const pageCount =(buffer) => (Buffer.from(buffer).toString('latin1').match(/\/Type\s*\/Page\b/g) || []).length;
