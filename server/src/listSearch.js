import { can } from './auth.js';

// Search-only lists (REQ-14). Staff without "See full invoice and customer lists" get no invoice or
// customer rows until they search, and the search must hold MIN_SEARCH letters or digits. Spaces and
// punctuation don't count, or "(1) -" would pass as five characters and match nearly every phone.
const MIN_SEARCH = 5;
export const seesFullLists = (req) => can(req, 'full_lists', 'view');
const lettersAndDigits = (search) => (search.match(/[\p{L}\p{N}]/gu) || []).length;
export const mustSearchMore = (req, search) => !seesFullLists(req) && lettersAndDigits(search) < MIN_SEARCH;
export const SEARCH_ONLY = "Your role finds customers by searching, so it can't export the list";

// A search is for finding one invoice or customer, so search-only staff get the newest SEARCH_CAP matches
// and no further pages: a common word (a city, "street") can't be paged through as the list.
export const SEARCH_CAP = 20;
export function searchPage(req, { limit, page, offset }) {
  return seesFullLists(req) ? { limit, page, offset } : { limit: SEARCH_CAP, page: 1, offset: 0 };
}
// The reply's paging for `total` matches, and for search-only staff whether there were more than they got.
export function searchPagination(req, total, page, limit) {
  if (seesFullLists(req)) return { pagination: { total, page, limit, totalPages: Math.ceil(total / limit) } };
  const shown = Math.min(total, limit);
  return { pagination: { total: shown, page: 1, limit, totalPages: shown ? 1 : 0 }, narrow: total > shown };
}

// An invoice search by search-only staff. Every invoice number starts with the prefix and zeros
// ("INV_000123"), so matching part of a number ("INV_00") would be the whole list: the number is matched
// whole only, and the prefix and leading zeros don't count towards MIN_SEARCH. Returns null for staff
// with the full lists; else { nothing } when there is not enough to search by, or { numbers, text }:
// the invoice numbers to match exactly (as typed, and with the prefix and zeros filled in) and whether
// the rest of the search (name, address, phone) may be matched too.
export function invoiceSearch(req, search, prefix) {
  if (seesFullLists(req)) return null;
  const lead = prefix.replace(/[^\p{L}\p{N}]+$/u, '');
  // "INV_12" and "inv 12" are typed with the prefix; "Invictus Traders" is a name
  const prefixed = Boolean(lead) && search.toLowerCase().startsWith(lead.toLowerCase()) && /^[\s_#-]*\d*$/.test(search.slice(lead.length));
  const rest = (prefixed ? search.slice(lead.length) : search).replace(/^[\s_#-]*0+/, '');
  const digits = rest.match(/^[\s_#-]*([1-9]\d*)$/);
  const number = digits ? `${prefix}${digits[1].padStart(6, '0')}` : null;
  const text = lettersAndDigits(rest) >= MIN_SEARCH;
  if (!text && !(prefixed && number)) return { nothing: true };
  return { numbers: [...new Set([search, number].filter(Boolean).map((n) => n.toUpperCase()))], text };
}

// SQL for "the search matches this email" for search-only staff: from the start of the address or inside
// the part before the @, so a domain ("gmail") does not list every customer who uses it. `like` is the
// escaped %search% already in `params` at place `at`.
export function emailMatchSql(column, like, at, params) {
  params.push(like.slice(1));
  return `(${column} ILIKE $${params.length} OR split_part(${column}, '@', 1) ILIKE $${at})`;
}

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
