import { useEffect, useState } from 'react';
import { useNavigate } from 'react-router';
import { ArrowRightLeft, FileSpreadsheet } from 'lucide-react';
import { api } from '../api.js';
import { useAuth } from '../auth.jsx';
import { ListToolbar, PageHeader, Pagination, Table, TableState } from '../components/ui.jsx';
import { useList } from '../components/useList.js';

// Products × locations (server routes/stock.js). Low cells are amber, empty ones grey. "Transfer" opens
// New Transfer with the product, and with the shop and warehouse the refill filter suggests.
const selectCls = 'border border-gray-300 rounded-md px-2 py-2 text-sm bg-white text-gray-950';
const FILTERS = ['location', 'category', 'brand', 'filter'];

export default function StockByLocation() {
  const navigate = useNavigate();
  const { can, user } = useAuth();
  const list = useList('/stock', 'products', FILTERS);
  const [cats, setCats] = useState([]);
  const [brands, setBrands] = useState([]);
  const [allLocations, setAllLocations] = useState([]);
  const columns = list.meta.locations || [];
  const tied = user?.user_type !== 1 && Boolean(user?.locationId);

  useEffect(() => {
    api.get('/categories/options').then((r) => setCats(r.data)).catch(() => setCats([]));
    api.get('/brands/options').then((r) => setBrands(r.data)).catch(() => setBrands([]));
    api.get('/locations/options').then((r) => setAllLocations(r.data)).catch(() => setAllLocations([]));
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
  const headers = ['#', 'Product', ...columns.map((l) => l.name), 'Total', ''];

  return (
    <div className="space-y-4">
      <PageHeader title="Stock by Location">
        <a href={exportHref} download className="flex items-center gap-1 px-3 py-1 text-sm font-medium rounded-md border border-purple-600 text-purple-700 hover:bg-purple-50">
          <FileSpreadsheet size={14} /> Export to Excel
        </a>
      </PageHeader>
      <ListToolbar search={list.search} onSearch={list.setSearch} placeholder="Search name or barcode..." limit={list.limit} onLimit={list.setLimit}>
        {!tied && select('location', 'Location', 'All locations', allLocations)}
        {select('category', 'Category', 'All categories', cats)}
        {select('brand', 'Brand', 'All brands', brands)}
        <select aria-label="Show" value={list.filter('filter')} onChange={(e) => list.setFilter('filter', e.target.value)} className={selectCls}>
          <option value="">All products</option>
          <option value="low">Low at any location</option>
          <option value="refill">Refill: zero at a shop, warehouse has some</option>
        </select>
      </ListToolbar>
      {tied && <p className="text-xs text-gray-500">You see your own location only.</p>}
      <Table headers={headers}>
        {!list.loading &&
          list.rows.map((p, i) => (
            <tr key={p.id} className="border-b border-gray-100 hover:bg-gray-50" data-testid="stock-row">
              <td className="px-3 py-1 text-sm text-gray-700">{(list.pagination.page - 1) * list.pagination.limit + i + 1}</td>
              <td className="px-3 py-2 text-sm">
                <p className="font-medium text-gray-950">{p.name}</p>
                <p className="text-xs text-gray-500">{[p.barcode, p.category, p.brand].filter(Boolean).join(' · ')}</p>
              </td>
              {columns.map((l) => {
                const n = p.stock[l.id];
                const low = p.low.includes(l.id);
                return (
                  <td key={l.id} data-testid="stock-cell" title={low ? 'Low stock' : undefined}
                    className={`px-3 py-2 text-sm text-right tabular-nums ${low ? 'bg-amber-50 text-amber-800 font-semibold' : n <= 0 ? 'text-gray-400' : 'text-gray-700'}`}>
                    {n}
                  </td>
                );
              })}
              <td className="px-3 py-2 text-sm text-right font-semibold text-gray-950 tabular-nums" data-testid="stock-total">{p.total}</td>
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
        <TableState loading={list.loading} empty={!list.rows.length} colSpan={headers.length} emptyText="No products match" />
      </Table>
      <Pagination pagination={list.pagination} onPage={list.setPage} />
    </div>
  );
}
