import { Search } from 'lucide-react';

// Staff without "See full invoice and customer lists" find invoices and customers by searching: nothing
// is listed until the search holds this many letters or digits (the server counts the same way and
// sends nothing before, listSearch.js).
const MIN_SEARCH = 5;
export const searchTooShort = (search) => (search.match(/[\p{L}\p{N}]/gu) || []).length < MIN_SEARCH;

// Under a search-only list that matched more than the server sends (listSearch.js SEARCH_CAP).
export function NarrowSearch({ show }) {
  if (!show) return null;
  return <p data-testid="narrow-search" className="text-xs text-gray-500">Showing the newest 20 matches. Type more to narrow the search.</p>;
}

// Shown under the search bar in place of the list. `what`: "an invoice" / "a customer"; `by`: what the
// search matches.
export function SearchFirst({ what, by }) {
  return (
    <div data-testid="search-first" className="rounded-lg border border-dashed border-gray-300 bg-white px-4 py-10 text-center">
      <Search size={22} className="mx-auto text-gray-400" />
      <p className="mt-2 text-sm font-semibold text-gray-950">Search to find {what}</p>
      <p className="mt-1 text-xs text-gray-500">Type at least {MIN_SEARCH} letters or digits of {by}.</p>
    </div>
  );
}
