// Invoice watermark (Module 5): Settings → Watermark. Stored in settings under "watermark"; the image
// is kept with the logos (logos.js, kind "watermark").
//   enabled  on / off
//   type     text | image
//   text     the words to print (text only)
//   opacity  0.03 – 0.30 (default 0.08): never so dark that it covers the invoice
//   size     % of the page width the text (or image) spans, 10 – 100 (default 60)
//   angle    0 | -35 | -45 degrees (text only; negative goes up to the right)
//   color    #rrggbb (text only)
//   applyTo  which documents print it: invoice, quotation
import { z } from 'zod';
import { getSetting } from './settings.js';
import { getPdfImage } from './logos.js';

export const WATERMARK_TYPES = ['text', 'image'];
export const WATERMARK_ANGLES = [0, -35, -45];
export const WATERMARK_DOCS = ['invoice', 'quotation'];
export const WATERMARK_TEXT_MAX = 60;
export const OPACITY = { min: 0.03, max: 0.3, def: 0.08 };
export const SIZE = { min: 10, max: 100, def: 60 };

export const DEFAULT_WATERMARK = {
  enabled: false,
  type: 'text',
  text: '',
  opacity: OPACITY.def,
  size: SIZE.def,
  angle: -35,
  color: '#000000',
  applyTo: [...WATERMARK_DOCS],
};

const COLOR = /^#[0-9a-f]{6}$/i;
// One line: line breaks, tabs and other control characters become single spaces.
const oneLine = (s) => s.replace(/[\u0000-\u001f\u007f]+/g, ' ').replace(/\s+/g, ' ').trim();
// Hebrew / Arabic letters. A watermark may be right-to-left, but not mixed with Latin, Greek or Cyrillic
// letters or digits: the PDF lays a right-to-left line out as one reversed run, which would turn those
// round (the browser reorders them properly), so the two copies would differ.
export const RTL_TEXT = /[\u0590-\u08ff\ufb1d-\ufdff\ufe70-\ufeff]/;
const LTR_OR_DIGIT = /[0-9A-Za-z\u00c0-\u024f\u0370-\u03ff\u0400-\u04ff]/;
export const mixedDirections = (s) => RTL_TEXT.test(s) && LTR_OR_DIGIT.test(s);
const clamp = (n, lo, hi) => Math.min(hi, Math.max(lo, n));

// The saved settings, every field checked (a bad or missing value falls back to the default).
export async function watermarkSettings() {
  const s = (await getSetting('watermark')) || {};
  const num = (v) => (typeof v === 'number' && Number.isFinite(v) ? v : null);
  return {
    enabled: s.enabled === true,
    type: WATERMARK_TYPES.includes(s.type) ? s.type : DEFAULT_WATERMARK.type,
    text: typeof s.text === 'string' ? oneLine(s.text).slice(0, WATERMARK_TEXT_MAX) : '',
    opacity: num(s.opacity) == null ? OPACITY.def : clamp(Math.round(s.opacity * 100) / 100, OPACITY.min, OPACITY.max),
    size: num(s.size) == null ? SIZE.def : clamp(Math.round(s.size), SIZE.min, SIZE.max),
    angle: WATERMARK_ANGLES.includes(s.angle) ? s.angle : DEFAULT_WATERMARK.angle,
    color: typeof s.color === 'string' && COLOR.test(s.color) ? s.color.toLowerCase() : DEFAULT_WATERMARK.color,
    applyTo: Array.isArray(s.applyTo) ? WATERMARK_DOCS.filter((d) => s.applyTo.includes(d)) : [...WATERMARK_DOCS],
  };
}

export const watermarkSchema = z.object({
  enabled: z.boolean(),
  type: z.enum(WATERMARK_TYPES),
  text: z.preprocess(
    (v) => (typeof v === 'string' ? oneLine(v) : v),
    z.string().max(WATERMARK_TEXT_MAX, `Watermark text can be at most ${WATERMARK_TEXT_MAX} characters`).default(''),
  ),
  opacity: z.number().min(OPACITY.min, 'Opacity must be at least 3%').max(OPACITY.max, 'Opacity can be at most 30%'),
  size: z.number().int().min(SIZE.min, `Size must be at least ${SIZE.min}%`).max(SIZE.max, `Size can be at most ${SIZE.max}%`),
  angle: z.number().refine((a) => WATERMARK_ANGLES.includes(a), 'Angle must be 0°, -35° or -45°').default(-35),
  color: z.string().regex(COLOR, 'Colour must look like #000000').default('#000000'),
  applyTo: z.array(z.enum(WATERMARK_DOCS)).default([...WATERMARK_DOCS]),
});

// What a document of kind `doc` should print, ready for pdf.js: null when there is nothing to draw
// (off, not for this document, no text, or no image uploaded).
export async function watermarkFor(doc = 'invoice') {
  const s = await watermarkSettings();
  if (!s.enabled || !s.applyTo.includes(doc)) return null;
  if (s.type === 'text') return s.text ? { ...s } : null;
  const img = await getPdfImage('watermark').catch(() => null);
  return img ? { ...s, image: img.buffer } : null;
}
