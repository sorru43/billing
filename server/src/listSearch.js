import { can } from './auth.js';

// Search-only lists (REQ-14). Staff without "See full invoice and customer lists" get no invoice or
// customer rows until they search, and the search must hold MIN_SEARCH letters or digits. Spaces and
// punctuation don't count, or "(1) -" would pass as five characters and match nearly every phone.
const MIN_SEARCH = 5;
export const seesFullLists = (req) => can(req, 'full_lists', 'view');
const lettersAndDigits = (search) => (search.match(/[\p{L}\p{N}]/gu) || []).length;
export const mustSearchMore = (req, search) => !seesFullLists(req) && lettersAndDigits(search) < MIN_SEARCH;
export const SEARCH_ONLY = "Your role finds customers by searching, so it can't export the list";

// A search typed as a phone number, as LIKE patterns for a phone stored as digits only (migrate.js keeps
// customers.phone_digits and invoices.customer_phone_digits without the leading 1 of an 11-digit
// number). The digits may sit anywhere in the phone; a leading 1 may also be the country code, with the
// rest starting the number. null when the search is not a phone.
function phonePatterns(search) {
  if (!/^[\d\s+().-]+$/.test(search)) return null;
  const digits = search.replace(/\D/g, '');
  if (!digits) return null;
  return { anywhere: `%${digits}%`, afterCountryCode: digits.length > 1 && digits[0] === '1' ? `${digits.slice(1)}%` : null };
}

// SQL for "the search matches this digits-only phone column"; its values are added to `params`.
export function phoneMatchSql(column, search, params) {
  const p = phonePatterns(search);
  if (!p) return 'false';
  params.push(p.anywhere);
  let sql = `${column} LIKE $${params.length}`;
  if (p.afterCountryCode) {
    params.push(p.afterCountryCode);
    sql += ` OR ${column} LIKE $${params.length}`;
  }
  return `(${sql})`;
}
