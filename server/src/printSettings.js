// How invoices print (Settings → Invoice Print). Stored in settings under "print".
//   layout        compact (default: 30+ lines per A4 page, light type) | classic (the older big layout)
//   wrapNames     false: a long product name is cut to one line with "…"; true: it may take two lines
//   showUnderName none | category | brand: shown in grey next to the product name
//   terms         printed at the bottom of the last page, next to the totals
import { getSetting } from './settings.js';

export const PRINT_LAYOUTS = ['compact', 'classic'];
export const SHOW_UNDER_NAME = ['none', 'category', 'brand'];
export const TERMS_MAX = 2000;

export async function printSettings() {
  const s = await getSetting('print');
  return {
    layout: PRINT_LAYOUTS.includes(s.layout) ? s.layout : 'compact',
    wrapNames: s.wrapNames === true,
    showUnderName: SHOW_UNDER_NAME.includes(s.showUnderName) ? s.showUnderName : 'none',
    terms: typeof s.terms === 'string' ? s.terms.slice(0, TERMS_MAX) : '',
  };
}
