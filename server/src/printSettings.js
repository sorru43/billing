// How invoices print (Settings → Invoice Print). Stored in settings under "print".
//   layout        compact (default: 30+ lines per A4 page, light type) | classic (the older big layout)
//   wrapNames     false: a long product name is cut to one line with "…"; true: it may take two lines
//   showUnderName none | category | brand: shown in grey next to the product name
//   terms         printed at the bottom of the last page, next to the totals
import { getSetting } from './settings.js';

export const PRINT_LAYOUTS = ['compact', 'classic'];
export const SHOW_UNDER_NAME = ['none', 'category', 'brand'];
export const TERMS_MAX = 2000;
// Raw print (settings key "rawPrint"): what the "Raw print" button on a quotation or an invoice puts on
// paper, one true / false per part. The normal Print and the PDF are never changed by it, and nothing is
// taken off the quotation or invoice.
// Parts, in the order Settings lists them, and what each is when never saved: by default only
// the item lines with their prices and the totals.
export const RAW_PARTS = {
  logo: false, // the shop's logo
  company: false, // shop name, address, phone, tax number
  title: false, // the word QUOTATION / INVOICE
  number: false, // the quotation / invoice number
  dates: false, // date and valid until / due date
  billTo: false, // the Bill To box (customer name, address, phone)
  shipTo: false, // the Ship To box
  caption: false, // the slim line over the items: shop · number · customer
  lineNo: true, // the # column
  itemCode: true, // the Item Code column
  prices: true, // Unit Price, Disc, Tax and Amount columns
  counts: true, // "Total items · Total qty"
  totals: true, // Subtotal, Discount, Tax, Total
  payments: false, // on an invoice: paid, pending clearance, Balance Due, status
  notes: false, // the quotation's notes
  terms: false, // the quotation's terms
  watermark: false, // Settings → Watermark
};
export const rawParts = (v) => Object.fromEntries(Object.entries(RAW_PARTS).map(([k, d]) => [k, typeof v?.[k] === 'boolean' ? v[k] : d]));

export async function printSettings() {
  const s = await getSetting('print');
  return {
    layout: PRINT_LAYOUTS.includes(s.layout) ? s.layout : 'compact',
    wrapNames: s.wrapNames === true,
    showUnderName: SHOW_UNDER_NAME.includes(s.showUnderName) ? s.showUnderName : 'none',
    terms: typeof s.terms === 'string' ? s.terms.slice(0, TERMS_MAX) : '',
  };
}

export async function rawPrintSettings() {
  return rawParts(await getSetting('rawPrint'));
}
