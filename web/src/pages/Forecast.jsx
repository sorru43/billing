import { useEffect, useState } from 'react';
import { Link } from 'react-router';
import { api } from '../api.js';
import { formatDate, useAuth } from '../auth.jsx';
import { useI18n } from '../i18n.jsx';
import { ListToolbar, PageHeader, Pagination, Table, TableState } from '../components/ui.jsx';
import { useList } from '../components/useList.js';

// What to reorder, when and how many, from what sold lately (server forecast.js). The cards count the products
// per status and filter the list. By category (?view=category): a line per category, which opens its products. The days it counts with are in Settings → Forecast.
const STATUS = {
  now: { key: 'forecast.now', text: 'Order now', card: 'border-red-200 bg-red-50 text-red-800', on: 'ring-2 ring-red-500', badge: 'bg-red-100 text-red-800' },
  soon: { key: 'forecast.soon', text: 'Within 7 days', card: 'border-amber-200 bg-amber-50 text-amber-900', on: 'ring-2 ring-amber-500', badge: 'bg-amber-100 text-amber-900' },
  ok: { key: 'forecast.ok', text: 'Enough stock', card: 'border-emerald-200 bg-emerald-50 text-emerald-800', on: 'ring-2 ring-emerald-500', badge: 'bg-emerald-100 text-emerald-800' },
  none: { key: 'forecast.none', text: 'No sales', card: 'border-gray-200 bg-white text-gray-700', on: 'ring-2 ring-gray-500', badge: 'bg-gray-100 text-gray-600' },
};
const FEW_DAYS = 7; // fewer days of sales than this is a rough guess, and says so
const selectCls = 'border border-gray-300 rounded-md px-2 py-2 text-sm bg-white text-gray-950 min-w-0';
const num = 'px-4 py-2 text-right tabular-nums whitespace-nowrap';

// A line per category. A count opens the category's products with that status, the name all of them.
function ByCategory({ rows, loading, onOpen }) {
  const { t } = useI18n();
  const headers = [
    t('forecast.category', 'Category'), t('forecast.products', 'Products'), ...['now', 'soon', 'ok', 'none'].map((k) => t(STATUS[k].key, STATUS[k].text)),
    t('forecast.per_day', 'Sold a day'), t('forecast.stock', 'In stock'), t('forecast.on_order', 'On order'), t('forecast.qty_now', 'Qty to order now'),
  ];
  return (
    <Table headers={headers.map((h, i) => (i < 1 ? h : <span key={h} className="block text-right">{h}</span>))}>
      {!loading && rows.map((c) => (
        <tr key={c.id || 'none'} data-testid="forecast-category" className="border-b border-gray-100 hover:bg-gray-50">
          <td className="px-4 py-3 min-w-[10rem]">
            <button type="button" onClick={() => onOpen(c)} className="cursor-pointer text-left font-medium text-gray-950 hover:text-purple-700 hover:underline break-words">{c.name || t('forecast.no_category', 'No category')}</button>
          </td>
          <td className={num}>{c.products}</td>
          {['now', 'soon', 'ok', 'none'].map((k) => (
            <td key={k} className={num}>
              {c[k] ? (
                <button type="button" aria-label={`${c.name}: ${t(STATUS[k].key, STATUS[k].text)} ${c[k]}`} onClick={() => onOpen(c, k)} className={`min-w-8 cursor-pointer rounded-full px-2 py-1 text-xs font-semibold hover:ring-2 hover:ring-gray-300 ${STATUS[k].badge}`}>{c[k]}</button>
              ) : <span className="text-gray-400">–</span>}
            </td>
          ))}
          <td className={num}>{c.perDay || '–'}</td>
          <td className={num}>{c.stock}</td>
          <td className={num}>{c.onOrder || '–'}</td>
          <td className={`${num} font-bold`}>{c.orderQty || '–'}</td>
        </tr>
      ))}
      <TableState loading={loading} empty={!rows.length} colSpan={headers.length} emptyText={t('forecast.empty', 'No products match')} />
    </Table>
  );
}

export default function Forecast() {
  const { t } = useI18n();
  const { can } = useAuth();
  const list = useList('/inventory/forecast', 'products', ['status', 'category', 'brand', 'view']);
  const [options, setOptions] = useState({ categories: [], brands: [] });
  useEffect(() => {
    api.get('/inventory/filters').then((r) => setOptions(r.data)).catch(() => {});
  }, []);
  const { counts, settings: s, categories = [] } = list.meta;
  const byCategory = list.filter('view') === 'category';
  // several filters at once: each is read back from the address bar, so one after the other is safe
  const go = (next) => Object.entries(next).forEach(([k, v]) => list.setFilter(k, v));
  const picked = list.filter('status');
  const select = (key, label, items) => (
    <select aria-label={label} value={list.filter(key)} onChange={(e) => list.setFilter(key, e.target.value)} className={selectCls}>
      <option value="">{label}</option>
      {items.map((o) => <option key={o.id} value={o.id}>{o.name}</option>)}
    </select>
  );
  const headers = [
    t('forecast.product', 'Product'), t('forecast.status', 'Status'), t('forecast.per_day', 'Sold a day'), t('forecast.stock', 'In stock'),
    t('forecast.on_order', 'On order'), t('forecast.lasts', 'Stock lasts'), t('forecast.order_by', 'Order by'), t('forecast.order_qty', 'Order qty'),
  ];
  return (
    <div className="space-y-4">
      <PageHeader title={t('forecast.title', 'Forecast')} />
      {s && (
        <p className="text-sm text-gray-600" data-testid="forecast-basis">
          {t('forecast.basis', 'From the sales of the last {window} days. Delivery {lead} days, safety {safety} days, each order lasts {cover} days.')
            .replace('{window}', s.windowDays).replace('{lead}', s.leadDays).replace('{safety}', s.safetyDays).replace('{cover}', s.coverDays)}
          {can('settings', 'edit') && <> <Link to="/admin/settings/company-settings#forecast" className="font-medium text-purple-700 hover:underline">{t('forecast.change', 'Change')}</Link></>}
        </p>
      )}
      <div className="grid grid-cols-2 lg:grid-cols-4 gap-3">
        {Object.entries(STATUS).map(([k, v]) => (
          <button
            key={k}
            type="button"
            aria-pressed={picked === k}
            data-testid={`forecast-card-${k}`}
            onClick={() => go({ status: picked === k ? '' : k, view: '' })}
            className={`min-w-0 rounded-lg border p-2 sm:p-4 text-left cursor-pointer ${v.card} ${picked === k ? v.on : ''}`}
          >
            <span className="block text-2xl font-bold tabular-nums">{counts?.[k] ?? '–'}</span>
            <span className="block break-words text-xs sm:text-sm font-medium">{t(v.key, v.text)}</span>
          </button>
        ))}
      </div>
      <div className="inline-flex rounded-lg border border-gray-300 bg-white p-1" role="group" aria-label={t('forecast.view', 'View')}>
        {[['', t('forecast.by_product', 'By product')], ['category', t('forecast.by_category', 'By category')]].map(([v, label]) => (
          <button
            key={v}
            type="button"
            aria-pressed={byCategory === Boolean(v)}
            onClick={() => go(v ? { view: v, status: '', category: '' } : { view: '' })}
            className={`rounded-md px-4 py-1.5 text-sm font-semibold cursor-pointer ${byCategory === Boolean(v) ? 'bg-purple-600 text-white' : 'text-gray-700 hover:bg-gray-100'}`}
          >
            {label}
          </button>
        ))}
      </div>
      <ListToolbar search={list.search} onSearch={list.setSearch} placeholder={t('forecast.search', 'Search name or SKU / barcode...')} scan limit={list.limit} onLimit={list.setLimit}>
        <div className="flex flex-wrap gap-2">
          {!byCategory && select('category', t('forecast.all_categories', 'All categories'), options.categories)}
          {select('brand', t('forecast.all_brands', 'All brands'), options.brands)}
        </div>
      </ListToolbar>
      {byCategory ? <ByCategory rows={categories} loading={list.loading} onOpen={(c, status = '') => go({ category: c.id || '', status, view: '' })} /> : <>
      <Table headers={headers.map((h, i) => (i < 2 ? h : <span key={h} className="block text-right">{h}</span>))}>
        {!list.loading && list.rows.map((p) => {
          const v = STATUS[p.status];
          const sells = p.status !== 'none';
          return (
            <tr key={p.id} data-testid="forecast-row" className="border-b border-gray-100 hover:bg-gray-50">
              <td className="px-4 py-2 min-w-[12rem]">
                {can('products') ? <Link to={`/admin/products/stock/${p.id}`} className="font-medium text-gray-950 hover:text-purple-700 break-words">{p.name}</Link> : <span className="font-medium break-words">{p.name}</span>}
                <p className="text-xs text-gray-500 break-words">{[p.barcode, p.category, p.brand].filter(Boolean).join(' · ')}</p>
              </td>
              <td className="px-4 py-2 whitespace-nowrap"><span className={`rounded-full px-2 py-1 text-xs font-semibold ${v.badge}`}>{t(v.key, v.text)}</span></td>
              <td className={num}>
                {sells ? (p.perDay < 0.01 ? '< 0.01' : p.perDay) : '–'}
                {sells && (
                  <span className={`block text-xs ${p.days < FEW_DAYS ? 'text-amber-700' : 'text-gray-500'}`}>
                    {t(p.days < FEW_DAYS ? 'forecast.few' : 'forecast.sold_in', p.days < FEW_DAYS ? 'only {days} day(s) of data' : '{sold} in {days} days').replace('{sold}', p.sold).replace('{days}', p.days)}
                  </span>
                )}
              </td>
              <td className={`${num} ${p.stock <= 0 ? 'text-red-600 font-semibold' : ''}`}>{p.stock}</td>
              <td className={num}>{p.onOrder || '–'}</td>
              <td className={num}>{sells ? t('forecast.days', '{n} day(s)').replace('{n}', p.daysLeft) : '–'}</td>
              <td className={num}>{p.status === 'now' ? t('forecast.today', 'Now') : p.orderBy ? formatDate(p.orderBy) : '–'}</td>
              <td className={`${num} font-bold`}>{p.orderQty || '–'}</td>
            </tr>
          );
        })}
        <TableState loading={list.loading} empty={!list.rows.length} colSpan={headers.length} emptyText={t('forecast.empty', 'No products match')} />
      </Table>
      <Pagination pagination={list.pagination} onPage={list.setPage} />
      </>}
      <p className="text-xs text-gray-500">{t('forecast.note', 'Order qty is what to order if you order today, less what is already on order. Days with an empty shelf are left out of "Sold a day". Seasons and holidays are not counted.')}</p>
    </div>
  );
}
