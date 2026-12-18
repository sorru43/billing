import { useEffect, useState } from 'react';
import { Link, useNavigate } from 'react-router';
import { ArrowRightLeft, ClipboardList, FileSpreadsheet } from 'lucide-react';
import { api } from '../api.js';
import { useAuth } from '../auth.jsx';
import { ListToolbar, PageHeader, Pagination, Table, TableState } from '../components/ui.jsx';
import { useList } from '../components/useList.js';
import { NO_LOCATION_ID } from '../components/Locations.jsx';
import { StockCountModal } from '../components/StockCount.jsx';

// Products × locations (server routes/stock.js). Low cells are amber, empty ones grey. "Transfer" opens
// New Transfer with the product, and with the shop and warehouse the refill filter suggests. Those who
// hold Stock adjustments click a count to type the new one (components/StockCount.jsx), or start a stock take.
// two filters a row on a phone, side by side from md up
const selectCls = 'border border-gray-300 rounded-md px-2 py-2 text-sm bg-white text-gray-950 min-w-0 grow basis-[calc(50%-0.25rem)] md:grow-0 md:basis-auto';
const FILTERS = ['location', 'category', 'brand', 'filter'];

export default function StockByLocation() {
  const navigate = useNavigate();
  const { can, ownLocation } = useAuth();
  // { product, locationId }: the count box, opened from a cell
  const [counting, setCounting] = useState(null);
  const mayCount = can('stock_adjustments', 'create');
  const list = useList('/stock', 'products', FILTERS);
  const [cats, setCats] = useState([]);
  const [brands, setBrands] = useState([]);
  const [allLocations, setAllLocations] = useState([]);
  const [locationsLoaded, setLocationsLoaded] = useState(false);
  const [optionsFailed, setOptionsFailed] = useState(false);
  const columns = list.meta.locations || [];
  // the one location this user sees, as the server says (null = every location)
  const own = list.meta.stockLocation || null;
  // the options list only turned-on locations: the user's own missing from it is turned off
  // (a Location Manager with no location has none to be turned off: the server names it for them)
  const noLocation = own?.id === NO_LOCATION_ID;
  const ownOff = Boolean(own && !noLocation && locationsLoaded && !allLocations.some((l) => l.id === own.id));

  useEffect(() => {
    const fail = (set) => () => {
      set([]);
      setOptionsFailed(true);
    };
    api.get('/categories/options').then((r) => setCats(r.data)).catch(fail(setCats));
    api.get('/brands/options').then((r) => setBrands(r.data)).catch(fail(setBrands));
    api.get('/locations/options').then((r) => (setAllLocations(r.data), setLocationsLoaded(true))).catch(fail(setAllLocations));
  }, []);

  const exportHref = `/api/stock/export?${new URLSearchParams([
    ...FILTERS.map((k) => [k, list.filter(k)]),
    ['q', list.search],
  ].filter(([, v]) => v))}`;

  const transfer = (p) => {
    const q = new URLSearchParams({ product: p.id });
    if (p.refill) {
      q.set('from', p.refill.fromLocationId);
      q.set('to', p.refill.toLocationId);
    }
    navigate(`/admin/transfers/new?${q}`, { state: { product: { id: p.id, name: p.name, barcode: p.barcode } } });
  };

  const select = (key, label, all, options) => (
    <select aria-label={label} value={list.filter(key)} onChange={(e) => list.setFilter(key, e.target.value)} className={selectCls}>
      <option value="">{all}</option>
      {options.map((o) => <option key={o.id} value={o.id}>{o.name}</option>)}
    </select>
  );
  // one location's column is its own total
  const showTotal = !own;
  const headers = ['#', 'Product', ...columns.map((l) => l.name), ...(showTotal ? ['Total'] : []), ''];

  return (
    <div className="space-y-4">
      <PageHeader title="Stock by Location">
        {mayCount && (
          <Link to="/admin/stock/count" className="flex items-center gap-1 px-3 py-1 text-sm font-medium rounded-md border border-purple-600 text-purple-700 hover:bg-purple-50">
            <ClipboardList size={14} /> Stock take
          </Link>
        )}
        <a href={exportHref} download className="flex items-center gap-1 px-3 py-1 text-sm font-medium rounded-md border border-purple-600 text-purple-700 hover:bg-purple-50">
          <FileSpreadsheet size={14} /> Export to Excel
        </a>
      </PageHeader>
      <ListToolbar search={list.search} onSearch={list.setSearch} placeholder="Search name or barcode..." scan limit={list.limit} onLimit={list.setLimit}>
        <div className="flex flex-wrap gap-2 md:contents" data-testid="stock-filters">
          {!own && select('location', 'Location', 'All locations', allLocations)}
          {select('category', 'Category', 'All categories', cats)}
          {select('brand', 'Brand', 'All brands', brands)}
          <select aria-label="Show" value={list.filter('filter')} onChange={(e) => list.setFilter('filter', e.target.value)} className={selectCls}>
            <option value="">All products</option>
            <option value="low">Low at any location</option>
            <option value="refill">Refill: zero at a shop, warehouse has some</option>
          </select>
        </div>
      </ListToolbar>
      {optionsFailed && <p className="text-xs text-red-700" data-testid="stock-options-error">Some filters could not be loaded. Reload the page to try again.</p>}
      {own && <p className="text-xs text-gray-500" data-testid="stock-own">{noLocation ? `You see ${own.name}.` : `You see ${own.name} only.`}</p>}
      <Table headers={headers} stickyCol={1}>
        {!list.loading &&
          list.rows.map((p, i) => (
            <tr key={p.id} className="border-b border-gray-100 hover:bg-gray-50" data-testid="stock-row">
              <td className="px-3 py-1 text-sm text-gray-700">{(list.pagination.page - 1) * list.pagination.limit + i + 1}</td>
              <td className="px-3 py-2 text-sm sticky left-0 z-10 bg-white min-w-[9rem] max-w-[14rem] md:max-w-none shadow-[1px_0_0_#f3f4f6]" data-testid="stock-product">
                {can('products') ? (
                  <Link to={`/admin/products/stock/${p.id}`} className="font-medium text-gray-950 hover:text-purple-700 break-words">{p.name}</Link>
                ) : (
                  <p className="font-medium text-gray-950 break-words">{p.name}</p>
                )}
                <p className="text-xs text-gray-500 break-words">{[p.barcode, p.category, p.brand].filter(Boolean).join(' · ')}</p>
              </td>
              {columns.map((l) => {
                const n = p.stock[l.id];
                const low = p.low.includes(l.id);
                // staff tied to a location count only there, even when they see every column
                const countable = mayCount && (!ownLocation || ownLocation === l.id);
                return (
                  <td key={l.id} data-testid="stock-cell" title={low ? 'Low stock' : undefined}
                    className={`px-3 py-2 text-sm text-right tabular-nums ${low ? 'bg-amber-50 text-amber-800 font-semibold' : n <= 0 ? 'text-gray-400' : 'text-gray-700'}`}>
                    {countable ? (
                      <button type="button" onClick={() => setCounting({ product: p, locationId: l.id })} title={`Count ${p.name} at ${l.name}`}
                        className="px-1.5 py-0.5 -mx-1.5 rounded cursor-pointer underline decoration-dotted underline-offset-4 hover:ring-1 hover:ring-purple-300">
                        {n}
                      </button>
                    ) : n}
                  </td>
                );
              })}
              {showTotal && <td className="px-3 py-2 text-sm text-right font-semibold text-gray-950 tabular-nums" data-testid="stock-total">{p.total}</td>}
              <td className="px-3 py-1 whitespace-nowrap">
                {can('transfers', 'create') && (
                  <button type="button" onClick={() => transfer(p)} title={p.refill ? `${p.refill.fromName} → ${p.refill.toName}` : undefined}
                    className="flex items-center gap-1 px-2 py-1 text-xs font-semibold rounded-md border border-purple-600 text-purple-700 hover:bg-purple-50 cursor-pointer">
                    <ArrowRightLeft size={13} /> Transfer
                  </button>
                )}
              </td>
            </tr>
          ))}
        <TableState loading={list.loading} empty={!list.rows.length} colSpan={headers.length} emptyText={ownOff ? 'Your location is turned off' : 'No products match'} />
      </Table>
      <Pagination pagination={list.pagination} onPage={list.setPage} />
      {counting && (
        <StockCountModal
          product={counting.product}
          locations={columns.map((l) => ({ id: l.id, name: l.name, quantity: counting.product.stock[l.id] }))}
          locationId={counting.locationId}
          onClose={() => setCounting(null)}
          onDone={list.reload}
        />
      )}
    </div>
  );
}
