import { useEffect, useMemo, useState } from 'react';
import { createPortal } from 'react-dom';
import { api } from '../api.js';
import { useAuth, logoUrl } from '../auth.jsx';

// Settings → Watermark (server watermark.js). Fetched again each time a page needs it; the last value is
// used meanwhile.
export const DEFAULT_WATERMARK = {
  enabled: false, type: 'text', text: '', opacity: 0.08, size: 60, angle: -35, color: '#000000', applyTo: ['invoice', 'quotation'],
};
let cached = null;
let loading = null;
export function useWatermarkSettings() {
  const [s, setS] = useState(cached || DEFAULT_WATERMARK);
  useEffect(() => {
    let live = true;
    loading ||= api.get('/settings/watermark')
      .then((r) => (cached = r.data))
      .catch(() => cached || DEFAULT_WATERMARK)
      .finally(() => { loading = null; });
    loading.then((v) => live && setS(v));
    return () => { live = false; };
  }, []);
  return s;
}
export const resetWatermarkSettings = (v) => {
  cached = v || null;
  loading = null;
};

// A4 in millimetres: the drawing's coordinates, so sizes match the PDF (pdf.js drawWatermark).
const PAGE_W = 210;
const PAGE_H = 297;
const FONT = "'DejaVu Sans', 'Segoe UI', Verdana, Arial, sans-serif";

// Text font size (mm) so it spans `size`% of the page width, but short words no taller than 18% of the
// page (they'd run off it). pdf.js drawWatermark uses the same rule.
function watermarkFontMm(text, size) {
  return text ? Math.min(((PAGE_W * size) / 100) * (100 / textWidth100(text)), PAGE_H * 0.18) : 0;
}
// Whether `text` at `size` hits that height limit (so a bigger size makes no difference).
export function watermarkCapped(text, size) {
  return !!text && ((PAGE_W * size) / 100) * (100 / textWidth100(text)) > PAGE_H * 0.18;
}

// Width of `text` in bold at 100 px, to size the text to `size`% of the page width.
let ctx = null;
function textWidth100(text) {
  try {
    ctx ||= document.createElement('canvas').getContext('2d');
    ctx.font = `700 100px ${FONT}`;
    return ctx.measureText(text).width || text.length * 60;
  } catch {
    return text.length * 60;
  }
}

// The watermark drawn on an A4 page (an SVG that scales to its box): the text centred and turned, or the
// image centred. Used by the print overlay and the live preview in Settings.
export function WatermarkArt({ wm, imageUrl, className = '' }) {
  const text = String(wm.text || '').trim();
  const fontSize = useMemo(() => watermarkFontMm(text, wm.size), [text, wm.size]);
  const cx = PAGE_W / 2;
  const cy = PAGE_H / 2;
  const imgW = (PAGE_W * wm.size) / 100;
  const imgH = PAGE_H * 0.8;
  return (
    <svg className={className} viewBox={`0 0 ${PAGE_W} ${PAGE_H}`} preserveAspectRatio="xMidYMid meet" aria-hidden="true">
      <g opacity={wm.opacity}>
        {wm.type === 'image' && imageUrl ? (
          <image href={imageUrl} x={cx - imgW / 2} y={cy - imgH / 2} width={imgW} height={imgH} preserveAspectRatio="xMidYMid meet" />
        ) : wm.type === 'text' && text ? (
          <text
            x={cx}
            y={cy}
            textAnchor="middle"
            dominantBaseline="central"
            fontFamily={FONT}
            fontWeight="700"
            fontSize={fontSize}
            fill={wm.color}
            transform={`rotate(${wm.angle} ${cx} ${cy})`}
          >
            {text}
          </text>
        ) : null}
      </g>
    </svg>
  );
}

// Whether `wm` draws anything for document `doc` (same rule as the server's watermarkFor).
export function watermarkShows(wm, doc, hasImage) {
  if (!wm?.enabled || !wm.applyTo?.includes(doc)) return false;
  return wm.type === 'text' ? !!String(wm.text || '').trim() : !!hasImage;
}

// The printed watermark: one fixed layer over the whole sheet, which the browser repeats on every
// printed page. Kept in the page (invisible) on screen so an image is loaded before printing.
// Plain HTML here, not the SVG above: Chrome drops turned SVG text from the repeated copies on pages 2+.
// The text is sized in mm so it spans `size`% of the 210 mm page, as in the PDF.
export default function PrintWatermark({ doc = 'invoice' }) {
  const wm = useWatermarkSettings();
  const { logos, refreshLogos } = useAuth();
  // the image may have been changed or removed (in another tab) since this tab loaded its logo list
  useEffect(() => {
    refreshLogos?.();
  }, [refreshLogos]);
  const v = logos?.watermark;
  const text = String(wm.text || '').trim();
  const fontMm = useMemo(() => watermarkFontMm(text, wm.size), [text, wm.size]);
  if (!watermarkShows(wm, doc, !!v)) return null;
  return createPortal(
    <div className="wm-print" data-testid="print-watermark">
      {wm.type === 'image' ? (
        <img src={logoUrl('watermark', v)} alt="" className="wm-img" style={{ width: `${wm.size}%`, opacity: wm.opacity }} />
      ) : (
        <div
          className="wm-text"
          style={{ fontFamily: FONT, fontSize: `${fontMm}mm`, color: wm.color, opacity: wm.opacity, transform: `rotate(${wm.angle}deg)` }}
        >
          {text}
        </div>
      )}
    </div>,
    document.body,
  );
}
