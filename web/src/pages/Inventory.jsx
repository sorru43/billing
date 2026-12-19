import { useCallback, useEffect, useRef, useState } from 'react';
import { Link, useSearchParams } from 'react-router';
import { toast } from 'react-toastify';
import { ArrowRightLeft, Boxes, SlidersHorizontal, Tag, Truck, X } from 'lucide-react';
import { api } from '../api.js';
import { useAuth, useMoney } from '../auth.jsx';
import { CancelButton, Field, ListToolbar, Loader, Modal, PageHeader, Pagination, SubmitButton, Table, TableState, inputCls } from '../components/ui.jsx';
import { useList } from '../components/useList.js';
import { LOCATION_TYPES } from '../components/Locations.jsx';
import { ScanBar, beep, useStoredFlag } from '../components/BarcodeScan.jsx';
import { StockCountModal } from '../components/StockCount.jsx';
import { refreshReminders } from '../components/Reminders.jsx';
import { isBelowMinimum } from '../prices.js';

// Inventory (server routes/inventory.js): a card per location with its goods and their value, and the
// goods of the card picked, where a qty or a price is changed and stock is sent to another location.
// ?location= is the card: a location's id, or "all" for every location together.
const LOT = 'all';
const selectCls = 'border border-gray-300 rounded-md px-2 py-2 text-sm bg-white text-gray-950 min-w-0';
const iconBtn = 'p-1.5 rounded-md border border-gray-200 text-gray-600 hover:border-purple-600 hover:text-purple-700 cursor-pointer disabled:opacity-40 disabled:cursor-not-allowed';
const LEVELS = [['selling_price', 'Selling price'], ['top_customer_price', 'Top customer price'], ['jobber_price', 'Jobber price']];
const units = (n) => `${n} unit${n === 1 ? '' : 's'}`;

function Card({ card, active, onPick }) {
  const money = useMoney();
  return (
    <button
      type="button"
      onClick={onPick}
      data-testid="inv-card"
      aria-pressed={active}
      className={`text-left rounded-lg border p-4 bg-white cursor-pointer transition-colors ${active ? 'border-purple-600 ring-1 ring-purple-600' : 'border-gray-200 hover:border-purple-300'}`}
    >
      <div className="flex items-start justify-between gap-2">
        <p className="font-bold text-gray-950 break-words">{card.name}</p>
        {card.locationId && (
          <span className="shrink-0 text-[11px] font-medium px-1.5 py-0.5 rounded-sm bg-gray-100 text-gray-600">
            {LOCATION_TYPES[card.type]}{card.type === 'warehouse' && card.canSell ? ' · sells' : ''}
          </span>
        )}
      </div>
      <p className="mt-2 text-sm text-gray-700" data-testid="inv-card-goods">
        <b className="text-gray-950">{card.products}</b> product{card.products === 1 ? '' : 's'} · <b className="text-gray-950">{card.units}</b> unit{card.units === 1 ? '' : 's'}
      </p>
      {card.retailValue !== undefined && (
        <p className="mt-1 text-sm text-gray-600">Retail value <b className="text-gray-950" data-testid="inv-card-retail">{money(card.retailValue)}</b></p>
      )}
      {card.costValue !== undefined && (
        <p className="text-sm text-gray-600">Cost value <b className="text-gray-950" data-testid="inv-card-cost">{money(card.costValue)}</b></p>
      )}
      {card.inTransit > 0 && (
        <p className="mt-1 flex items-center gap-1 text-xs text-amber-800" data-testid="inv-card-transit"><Truck size={13} /> {units(card.inTransit)} in transit{card.locationId ? ' to here' : ''}</p>
      )}
    </button>
  );
}

// The price that applies: the location's own (each level; blank = the product's) while it has its own,
// else the product's at every location (server PUT /inventory/prices/:productId).
function PriceEdit({ product, location, perLocation, onClose, onDone }) {
  const own = Boolean(location?.ownPrices);
  const start = Object.fromEntries(LEVELS.map(([k]) => [k, own ? (product.prices[k].own ?? '') : product.prices[k].product]));
  const [form, setForm] = useState(() => Object.fromEntries(Object.entries(start).map(([k, v]) => [k, String(v)])));
  const [errors, setErrors] = useState({});
  const [saving, setSaving] = useState(false);
  const money = useMoney();
  // A price under the minimum (cost + the category's margin; sent only with "See cost prices") still
  // saves, as on the product form: selling at it needs approval. A blank level sells at the product's.
  const low = (k) => isBelowMinimum(form[k].trim() === '' && own ? product.prices[k].product : form[k], product.minimum ?? null);
  const submit = async (e) => {
    e.preventDefault();
    const changed = Object.fromEntries(LEVELS.filter(([k]) => form[k].trim() !== String(start[k])).map(([k]) => [k, form[k].trim()]));
    if (!Object.keys(changed).length) return onClose();
    setSaving(true);
    try {
      const r = await api.put(`/inventory/prices/${product.id}`, { target: own ? 'location' : 'product', locationId: location?.id || null, prices: changed });
      toast.success(r.message);
      onDone();
      onClose();
    } catch (err) {
      setErrors(Object.fromEntries(Object.entries(err.errors || {}).map(([k, v]) => [k.replace('prices.', ''), v])));
      toast.error(err.message, { autoClose: 6000 });
    } finally {
      setSaving(false);
    }
  };
  return (
    <Modal isOpen onClose={onClose} title={own ? `Price at ${location.name}: ${product.name}` : `Price: ${product.name}`} size="md">
      <form onSubmit={submit} className="space-y-3" data-testid="price-form">
        <p className="text-sm text-gray-600" data-testid="price-scope">
          {own
            ? `Only at ${location.name}. Leave a level blank to use the product's price.`
            : `${location && perLocation ? `${location.name} does not sell, so it has no prices of its own. This is the` : 'The'} product's price, at every location.`}
        </p>
        {LEVELS.map(([k, label]) => (
          <Field key={k} label={label} required={!own} htmlFor={`price-${k}`} error={errors[k]}>
            <input
              id={`price-${k}`}
              type="number"
              min="0"
              step="0.01"
              required={!own}
              value={form[k]}
              onChange={(e) => setForm((f) => ({ ...f, [k]: e.target.value }))}
              placeholder={own ? `Product's: ${product.prices[k].product.toFixed(2)}` : undefined}
              className={`${inputCls} ${low(k) ? 'border-yellow-500 bg-yellow-50' : ''}`}
            />
            {low(k) && (
              <p className="mt-1 text-xs text-yellow-800" data-testid={`below-minimum-${k}`}>
                Below the minimum price {money(product.minimum)}. Selling at it needs approval.
              </p>
            )}
          </Field>
        ))}
        <div className="flex justify-end gap-2">
          <CancelButton onClick={onClose} />
          <SubmitButton isLoading={saving} mode="edit" />
        </div>
      </form>
    </Modal>
  );
}

// Send some of a product to another location (server POST /transfers): moved at once, or dispatched
// for the other end to receive when transfers take two steps.
// places: [{ id, name, quantity }], every turned-on location with what it holds, as far as the list
// knows; from: the card's location, fixed.
function SendStock({ product, places, from, twoStep, onClose, onDone }) {
  const { ownLocation } = useAuth();
  // tied staff dispatch only from their own location; one-step, they also bring stock in
  const fixedFrom = from || (ownLocation && twoStep ? ownLocation : '');
  const sources = places.filter((l) => l.quantity > 0);
  const [form, setForm] = useState({ fromLocationId: fixedFrom || sources[0]?.id || '', toLocationId: '', quantity: '1' });
  const [errors, setErrors] = useState({});
  const [saving, setSaving] = useState(false);
  const source = places.find((l) => l.id === form.fromLocationId);
  const targets = places.filter((l) => l.id !== form.fromLocationId && (!ownLocation || form.fromLocationId === ownLocation || l.id === ownLocation));
  const set = (k) => (e) => {
    const v = e.target.value;
    setForm((f) => ({ ...f, [k]: v, ...(k === 'fromLocationId' && v === f.toLocationId ? { toLocationId: '' } : {}) }));
    setErrors({});
  };
  const submit = async (e) => {
    e.preventDefault();
    setSaving(true);
    try {
      const r = await api.post('/transfers', { fromLocationId: form.fromLocationId, toLocationId: form.toLocationId, items: [{ productId: product.id, quantity: Number(form.quantity) }] });
      toast.success(r.message);
      refreshReminders();
      onDone();
      onClose();
    } catch (err) {
      const { 'items.0.quantity': quantity, 'items.0.productId': item, ...rest } = err.errors || {};
      setErrors({ ...rest, ...(quantity || item ? { quantity: quantity || item } : {}) });
      toast.error(err.message);
    } finally {
      setSaving(false);
    }
  };
  return (
    <Modal isOpen onClose={onClose} title={`Transfer: ${product.name}`} size="md">
      <form onSubmit={submit} className="space-y-3" data-testid="send-form">
        {fixedFrom ? (
          <p className="text-sm text-gray-700" data-testid="send-from">From <b className="text-gray-950">{source?.name}</b>: {source?.quantity ?? 0} there</p>
        ) : (
          <Field label="From" required htmlFor="send-from-select" error={errors.fromLocationId}>
            <select id="send-from-select" required value={form.fromLocationId} onChange={set('fromLocationId')} className={`${inputCls} bg-white`}>
              {!sources.length && <option value="">No location holds any</option>}
              {sources.map((l) => <option key={l.id} value={l.id}>{l.name} ({l.quantity})</option>)}
            </select>
          </Field>
        )}
        <Field label="To" required htmlFor="send-to" error={errors.toLocationId}>
          <select id="send-to" required value={form.toLocationId} onChange={set('toLocationId')} className={`${inputCls} bg-white`}>
            <option value="">Choose…</option>
            {targets.map((l) => <option key={l.id} value={l.id}>{l.name}</option>)}
          </select>
        </Field>
        <Field label="Qty" required htmlFor="send-qty" error={errors.quantity}>
          <input id="send-qty" type="number" required min="1" step="1" max={source ? Math.max(source.quantity, 1) : undefined} value={form.quantity} onChange={set('quantity')} className={inputCls} />
        </Field>
        {twoStep && <p className="text-xs text-gray-500" data-testid="send-two-step">The stock leaves {source?.name || 'the sender'} now and arrives when the other location marks it received.</p>}
        <div className="flex justify-end gap-2">
          <CancelButton onClick={onClose} />
          <SubmitButton isLoading={saving} icon={<ArrowRightLeft size={16} />}>{twoStep ? 'Dispatch' : 'Move Stock'}</SubmitButton>
        </div>
      </form>
    </Modal>
  );
}

function Goods({ cards, locations, perLocation, twoStep, onChanged }) {
  const { can, seesPrices } = useAuth();
  const money = useMoney();
  const list = useList('/inventory/goods', 'goods', ['location', 'stock', 'sort', 'category', 'brand', 'matrix', 'barcode']);
  const [options, setOptions] = useState({ categories: [], brands: [], matrices: [] });
  const [acting, setActing] = useState(null); // { kind: 'qty' | 'price' | 'send', product }
  const [scanning, setScanning] = useState(false);
  const [sound, setSound] = useStoredFlag('inventory.scanSound', true);
  const [scanStatus, setScanStatus] = useState(null);
  const boxRef = useRef(null);
  const location = list.meta.location || null;
  const scanned = list.filter('barcode');
  const priced = seesPrices && list.rows.some((g) => g.price !== undefined);
  const costed = list.rows.some((g) => g.cost !== undefined);

  useEffect(() => {
    api.get('/inventory/filters').then((r) => setOptions(r.data)).catch(() => {});
  }, []);
  // what the last scan found, once the list has answered
  useEffect(() => {
    if (!scanned || list.loading) return;
    const found = list.rows[0];
    setScanStatus(found ? { ok: true, text: `✓ ${found.name}: ${found.quantity} here` } : { ok: false, text: `No product with barcode ${scanned} in this list` });
    if (sound) beep(Boolean(found));
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [scanned, list.loading]);

  const changed = () => {
    list.reload();
    onChanged();
  };
  // what each location holds of a row's product: the card's own count, or each location's for the lot
  const spread = (g) => locations.map((l) => ({
    id: l.id, name: l.name,
    quantity: location ? (l.id === location.id ? g.quantity : 0) : g.byLocation.find((x) => x.locationId === l.id)?.quantity ?? 0,
  }));
  // where its qty may be changed here: the card's location, or any location's card for the lot
  const held = (g) => spread(g).filter((l) => (location ? l.id === location.id : cards.some((c) => c.locationId === l.id)));

  const select = (key, label, all, items) => (
    <select aria-label={label} value={list.filter(key)} onChange={(e) => list.setFilter(key, e.target.value)} className={selectCls}>
      <option value="">{all}</option>
      {items.map((o) => <option key={o.id} value={o.id}>{o.name}</option>)}
    </select>
  );
  const headers = ['#', 'Product', 'Qty', ...(priced ? ['Price', 'Retail value'] : []), ...(costed ? ['Cost', 'Cost value'] : []), ''];

  return (
    <div className="space-y-3" data-testid="inv-goods">
      <h2 className="text-lg font-bold text-gray-950">{location ? `Goods at ${location.name}` : 'Goods at every location'}</h2>
      <ScanBar
        enabled={scanning}
        onToggle={(on) => {
          setScanning(on);
          setScanStatus(on ? { ok: true, text: 'Ready. Scan a product to find it in this list.' } : null);
          if (!on && scanned) list.setFilter('barcode', '');
        }}
        onScan={(code) => list.setFilter('barcode', code)}
        status={scanStatus}
        boxRef={boxRef}
        sound={sound}
        onSound={setSound}
        busy={Boolean(scanned) && list.loading}
      />
      <ListToolbar search={list.search} onSearch={list.setSearch} placeholder="Search name or SKU / barcode..." scan limit={list.limit} onLimit={list.setLimit}>
        <div className="flex flex-wrap gap-2" data-testid="inv-filters">
          <select aria-label="Stock" value={list.filter('stock')} onChange={(e) => list.setFilter('stock', e.target.value)} className={selectCls}>
            <option value="">All goods</option>
            <option value="low">Low stock</option>
            <option value="out">Out of stock</option>
          </select>
          <select aria-label="Sort" value={list.filter('sort')} onChange={(e) => list.setFilter('sort', e.target.value)} className={selectCls}>
            <option value="">By name</option>
            <option value="qty">Highest qty</option>
            {seesPrices && <option value="value">Highest value</option>}
          </select>
          {select('category', 'Category', 'All categories', options.categories)}
          {select('brand', 'Brand', 'All brands', options.brands)}
          {select('matrix', 'Matrix item', 'All matrix items', options.matrices)}
        </div>
      </ListToolbar>
      {scanned && (
        <p className="text-sm text-gray-700" data-testid="inv-scanned">
          Barcode <b className="text-gray-950">{scanned}</b>
          <button type="button" onClick={() => (list.setFilter('barcode', ''), setScanStatus(null))} className="ml-2 inline-flex items-center gap-0.5 text-purple-700 font-medium cursor-pointer"><X size={13} /> Show all</button>
        </p>
      )}
      <Table headers={headers}>
        {!list.loading &&
          list.rows.map((g, i) => (
            <tr key={g.id} className="border-b border-gray-100 hover:bg-gray-50" data-testid="inv-row">
              <td className="px-3 py-1 text-sm text-gray-700">{(list.pagination.page - 1) * list.pagination.limit + i + 1}</td>
              <td className="px-3 py-2 text-sm min-w-[10rem]">
                {can('products') ? (
                  <Link to={`/admin/products/stock/${g.id}`} className="font-medium text-gray-950 hover:text-purple-700 break-words">{g.name}</Link>
                ) : (
                  <p className="font-medium text-gray-950 break-words">{g.name}</p>
                )}
                <p className="text-xs text-gray-500 break-words">
                  {[g.barcode, g.category, g.brand, g.matrix?.name].filter(Boolean).join(' · ')}
                  {!g.status && <span className="ml-1 px-1 rounded-sm bg-gray-100 text-gray-600">turned off</span>}
                </p>
              </td>
              <td
                data-testid="inv-qty"
                title={g.low ? `Low stock (alert at ${g.alertLevel})` : undefined}
                className={`px-3 py-2 text-sm text-right tabular-nums ${g.low ? 'bg-amber-50 text-amber-800 font-semibold' : g.quantity <= 0 ? 'text-gray-400' : 'text-gray-950 font-semibold'}`}
              >
                {g.quantity}
              </td>
              {priced && (
                <>
                  <td className="px-3 py-2 text-sm text-right tabular-nums text-gray-700" data-testid="inv-price">
                    {money(g.price)}
                    {g.prices.selling_price.own !== null && <span className="block text-[11px] text-purple-700">this location's</span>}
                  </td>
                  <td className="px-3 py-2 text-sm text-right tabular-nums text-gray-700" data-testid="inv-retail">{money(g.retailValue)}</td>
                </>
              )}
              {costed && (
                <>
                  <td className="px-3 py-2 text-sm text-right tabular-nums text-gray-700">{money(g.cost)}</td>
                  <td className="px-3 py-2 text-sm text-right tabular-nums text-gray-700" data-testid="inv-cost-value">{money(g.costValue)}</td>
                </>
              )}
              <td className="px-3 py-1 whitespace-nowrap">
                <div className="flex gap-1 justify-end">
                  {can('stock_adjustments', 'create') && (
                    <button type="button" className={iconBtn} aria-label={`Change qty of ${g.name}`} title="Change qty" onClick={() => setActing({ kind: 'qty', product: g })}><SlidersHorizontal size={15} /></button>
                  )}
                  {priced && can('products', 'edit') && (
                    <button type="button" className={iconBtn} aria-label={`Change price of ${g.name}`} title="Change price" onClick={() => setActing({ kind: 'price', product: g })}><Tag size={15} /></button>
                  )}
                  {can('transfers', 'create') && locations.length > 1 && (
                    <button type="button" className={iconBtn} aria-label={`Transfer ${g.name}`} title="Transfer to another location" onClick={() => setActing({ kind: 'send', product: g })}><ArrowRightLeft size={15} /></button>
                  )}
                </div>
              </td>
            </tr>
          ))}
        <TableState loading={list.loading} empty={!list.rows.length} colSpan={headers.length} emptyText="No goods match" />
      </Table>
      <Pagination pagination={list.pagination} onPage={list.setPage} />
      {acting?.kind === 'qty' && <StockCountModal product={acting.product} locations={held(acting.product)} locationId={location?.id} onClose={() => setActing(null)} onDone={changed} />}
      {acting?.kind === 'price' && <PriceEdit product={acting.product} location={location} perLocation={perLocation} onClose={() => setActing(null)} onDone={changed} />}
      {acting?.kind === 'send' && (
        <SendStock product={acting.product} places={spread(acting.product)} from={location?.id || ''} twoStep={twoStep} onClose={() => setActing(null)} onDone={changed} />
      )}
    </div>
  );
}

export default function Inventory() {
  const [params, setParams] = useSearchParams();
  const [data, setData] = useState(null);
  const [error, setError] = useState('');
  const [twoStep, setTwoStep] = useState(false);
  const picked = params.get('location') || '';
  const load = useCallback(() => {
    api.get('/inventory/cards').then((r) => setData(r.data)).catch((e) => setError(e.message));
  }, []);
  useEffect(load, [load]);
  useEffect(() => {
    api.get('/settings/inventory').then((r) => setTwoStep(r.data.twoStepTransfers)).catch(() => {});
  }, []);
  // someone with one card has nothing to pick
  useEffect(() => {
    if (!picked && data?.cards.length === 1) setParams({ location: data.cards[0].locationId || LOT }, { replace: true });
  }, [picked, data, setParams]);

  if (error) return <p className="p-6 text-center text-red-600 font-semibold">{error}</p>;
  if (!data) return <Loader className="h-64" />;
  return (
    <div className="space-y-4">
      <PageHeader title="Inventory" />
      {data.cards.length === 0 ? (
        <p className="text-sm text-gray-600" data-testid="inv-none">{data.ownLocation ? 'Your location is turned off' : 'No location is turned on'}</p>
      ) : (
        <div className="grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-3 xl:grid-cols-4 gap-3" data-testid="inv-cards">
          {data.cards.map((c) => {
            const id = c.locationId || LOT;
            return <Card key={id} card={c} active={picked === id} onPick={() => setParams({ location: id })} />;
          })}
        </div>
      )}
      {picked ? (
        <Goods key={picked} cards={data.cards} locations={data.locations} perLocation={data.pricesPerLocation} twoStep={twoStep} onChanged={load} />
      ) : data.cards.length > 1 && (
        <p className="flex items-center gap-2 text-sm text-gray-500" data-testid="inv-pick"><Boxes size={16} /> Pick a card to see its goods.</p>
      )}
    </div>
  );
}
