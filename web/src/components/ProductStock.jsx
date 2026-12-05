import { useCallback, useEffect, useState } from 'react';
import { Link } from 'react-router';
import { toast } from 'react-toastify';
import { SlidersHorizontal } from 'lucide-react';
import { api } from '../api.js';
import { formatDateTime, useAuth } from '../auth.jsx';
import { REASON_LABELS } from '../stockReasons.js';
import { CancelButton, Field, Loader, Modal, Pagination, SubmitButton, Table, TableState, inputCls } from './ui.jsx';

// The product page's stock per location (with each location's own low-stock alert), its movement history
// and the Adjust action (server routes/productStock.js, routes/stock.js /adjust).
// reference type → [page path, the right that opens it]
const REF_PATHS = { invoice: ['invoices', 'invoices'], transfer: ['transfers', 'transfers'], receiving: ['receiving', 'receiving'], return: ['returns', 'returns'] };
const selectCls = 'border border-gray-300 rounded-md px-2 py-1.5 text-sm bg-white';
const signed = (n) => (n > 0 ? `+${n}` : String(n).replace('-', '−'));
const lowBadge = <span className="inline-flex px-2 py-0.5 rounded-sm text-xs font-medium bg-amber-100 text-amber-800">Low stock</span>;

// Staff tied to a location open a receiving there only, and a transfer with either end there
// (server receivings.js GET /:id, transfers.js loadTransfer); others get the number as plain text.
const opensAt = (m) => (m.refType === 'receiving' ? [m.locationId] : m.refType === 'transfer' ? m.transferEnds || [m.locationId] : null);

function Reference({ m }) {
  const { can, ownLocation } = useAuth();
  const [path, slug] = REF_PATHS[m.refType] || [];
  const ends = opensAt(m);
  if (path && m.refId && can(slug, 'view') && (!ownLocation || !ends || ends.includes(ownLocation))) return <Link to={`/admin/${path}/view/${m.refId}`} className="text-purple-600 font-semibold">{m.refNumber || 'Open'}</Link>;
  return m.refNumber || '—';
}

// A location's own alert level, typed in place; blank goes back to the product's level.
function AlertCell({ productId, row, canEdit, onSaved }) {
  const [editing, setEditing] = useState(false);
  const [value, setValue] = useState('');
  const own = row.lowStockAlert != null;
  const save = async () => {
    setEditing(false);
    const v = value.trim();
    if (v === (own ? String(row.lowStockAlert) : '')) return;
    if (v !== '' && !/^\d+$/.test(v)) return toast.error('Type a whole number, or leave it blank');
    try {
      const r = await api.put(`/products/${productId}/stock/${row.locationId}`, { lowStockAlert: v === '' ? null : Number(v) });
      toast.success(r.message, { autoClose: 1500 });
      onSaved();
    } catch (e) {
      toast.error(e.message);
    }
  };
  if (!canEdit) return <span data-testid="stock-alert">{row.alertLevel}</span>;
  if (editing)
    return (
      <input
        autoFocus
        type="number"
        min="0"
        step="1"
        placeholder="product's"
        value={value}
        onChange={(e) => setValue(e.target.value)}
        onBlur={save}
        onKeyDown={(e) => {
          if (e.key === 'Enter') e.currentTarget.blur();
          if (e.key === 'Escape') setEditing(false);
        }}
        className="w-20 px-1.5 py-1 border border-purple-400 rounded text-sm focus:outline-none focus:ring-1 focus:ring-purple-600"
        aria-label={`Low stock alert at ${row.name}`}
      />
    );
  return (
    <button
      type="button"
      onClick={() => (setValue(own ? String(row.lowStockAlert) : ''), setEditing(true))}
      title="Click to set this location's alert level (blank = the product's)"
      data-testid="stock-alert"
      className={`px-1.5 py-0.5 rounded text-sm cursor-pointer hover:ring-1 hover:ring-purple-300 ${own ? 'bg-purple-50 text-purple-700 font-semibold' : 'text-gray-700'}`}
    >
      {row.alertLevel}
    </button>
  );
}

// own: the location of a user tied to one, the only place they may adjust (server routes/stock.js).
function AdjustModal({ productId, locations, own, onClose, onDone }) {
  const open = locations.filter((l) => l.status && (!own || l.locationId === own));
  const [form, setForm] = useState({ locationId: open[0]?.locationId || '', change: '', reason: '' });
  const [errors, setErrors] = useState({});
  const [saving, setSaving] = useState(false);
  const set = (k) => (e) => {
    setForm((f) => ({ ...f, [k]: e.target.value }));
    setErrors(({ [k]: _, ...rest }) => rest);
  };
  const current = open.find((l) => l.locationId === form.locationId)?.quantity ?? 0;
  const change = Number(form.change);
  const preview = form.change !== '' && Number.isInteger(change) && change !== 0 ? current + change : null;
  const submit = async (e) => {
    e.preventDefault();
    setErrors({});
    setSaving(true);
    try {
      const r = await api.post('/stock/adjust', { productId, ...form });
      toast.success(r.message);
      onDone();
      onClose();
    } catch (err) {
      setErrors(err.errors || {});
      toast.error(err.message);
    } finally {
      setSaving(false);
    }
  };
  return (
    <Modal isOpen onClose={onClose} title="Adjust Stock" size="md">
      <form onSubmit={submit} className="space-y-3" data-testid="adjust-form">
        <Field label="Location" required htmlFor="adj-location" error={errors.locationId}>
          {own && !open.length ? (
            <p className="text-sm text-red-700" data-testid="adjust-own-off">Your location is turned off</p>
          ) : (
            <select id="adj-location" required value={form.locationId} onChange={set('locationId')} className={`${inputCls} bg-white`}>
              {open.map((l) => <option key={l.locationId} value={l.locationId}>{l.name} ({l.quantity})</option>)}
            </select>
          )}
        </Field>
        <Field label="Change (+ add, − take off)" required htmlFor="adj-change" error={errors.change}>
          <input id="adj-change" type="number" step="1" required value={form.change} onChange={set('change')} className={inputCls} placeholder="e.g. -3" />
        </Field>
        <p className="text-sm text-gray-600" data-testid="adjust-preview">
          {preview === null ? `Now ${current}.` : `${current} → ${preview}`}
          {preview !== null && preview < 0 && <span className="text-red-600"> Stock can't go below zero.</span>}
        </p>
        <Field label="Reason" required htmlFor="adj-reason" error={errors.reason}>
          <input id="adj-reason" required maxLength={500} value={form.reason} onChange={set('reason')} className={inputCls} placeholder="e.g. damaged, lost, found in the count" />
        </Field>
        <div className="flex justify-end gap-2">
          <CancelButton onClick={onClose} />
          {open.length > 0 && <SubmitButton isLoading={saving}>Save Adjustment</SubmitButton>}
        </div>
      </form>
    </Modal>
  );
}

// adjustRequest: a number that opens the Adjust box each time it goes up (the product form's link).
// onQuantity: told the quantity this user sees (the total, or their one location's count) after each load.
export default function ProductStock({ productId, onQuantity, adjustRequest = 0 }) {
  const { can, ownLocation: own } = useAuth();
  const [stock, setStock] = useState(null);
  const [stockError, setStockError] = useState('');
  const [moves, setMoves] = useState({ movements: [], pagination: {} });
  const [loading, setLoading] = useState(true);
  const [filters, setFilters] = useState({ location: '', reason: '', page: 1 });
  const [adjusting, setAdjusting] = useState(false);
  const mayAdjust = can('stock_adjustments', 'create');

  const loadStock = useCallback(() => {
    setStockError('');
    api.get(`/products/${productId}/stock`).then((r) => {
      setStock(r.data);
      const seen = r.data.total ?? (r.data.locations.length === 1 ? r.data.locations[0].quantity : null);
      if (seen != null) onQuantity?.(seen);
    }).catch((e) => setStockError(e.message || 'Could not load the stock'));
  }, [productId, onQuantity]);
  const loadMoves = useCallback(() => {
    setLoading(true);
    api.get(`/products/${productId}/movements`, { ...filters, limit: 10 })
      .then((r) => setMoves(r.data))
      .catch((e) => toast.error(e.message))
      .finally(() => setLoading(false));
  }, [productId, filters]);
  useEffect(loadStock, [loadStock]);
  useEffect(loadMoves, [loadMoves]);
  useEffect(() => {
    if (adjustRequest > 0 && mayAdjust) setAdjusting(true);
  }, [adjustRequest, mayAdjust]);
  const setFilter = (k) => (e) => setFilters((f) => ({ ...f, [k]: e.target.value, page: 1 }));

  if (stockError) {
    return (
      <div className="p-4 bg-white border border-gray-200 rounded-lg text-sm" data-testid="product-stock-error">
        <span className="text-red-700">Stock could not be loaded: {stockError}</span>
        <button type="button" onClick={loadStock} className="ml-2 px-2 py-1 rounded-md border border-purple-600 text-purple-700 font-semibold hover:bg-purple-50 cursor-pointer">
          Retry
        </button>
      </div>
    );
  }
  if (!stock) {
    return (
      <div className="p-4 bg-white border border-gray-200 rounded-lg flex items-center gap-2 text-sm text-gray-600" data-testid="product-stock-loading">
        <Loader /> Loading stock…
      </div>
    );
  }
  const headers = ['When', 'Location', 'Change', 'Balance', 'Reason', 'Reference', 'By'];
  const reload = () => {
    loadStock();
    loadMoves();
  };
  return (
    <div className="space-y-4">
      <div className="p-4 bg-white border border-gray-200 rounded-lg space-y-3" data-testid="product-stock" id="product-stock">
        <div className="flex flex-wrap justify-between items-center gap-2">
          <h2 className="text-lg font-bold text-gray-950">Stock by Location</h2>
          {mayAdjust && (
            <button type="button" onClick={() => setAdjusting(true)} className="flex items-center gap-1 px-3 py-1.5 text-sm font-medium rounded-md border border-purple-300 text-purple-700 hover:bg-purple-50 cursor-pointer">
              <SlidersHorizontal size={15} /> Adjust
            </button>
          )}
        </div>
        <Table headers={['Location', 'Quantity', 'Alert at', '']}>
          {stock.locations.map((l) => (
            <tr key={l.locationId} className="border-b border-gray-100 text-sm text-gray-700" data-testid="stock-row">
              <td className="px-4 py-2 text-gray-950">
                {l.name}
                {l.isDefault && <span className="ml-1 text-xs text-gray-500">(default)</span>}
                {!l.status && <span className="ml-1 text-xs text-gray-500">(turned off)</span>}
              </td>
              <td className="px-4 py-2 font-semibold" data-testid="stock-qty">{l.quantity}</td>
              <td className="px-4 py-2"><AlertCell productId={productId} row={l} canEdit={can('products', 'edit') && (!own || l.locationId === own)} onSaved={loadStock} /></td>
              <td className="px-4 py-2">{l.low && lowBadge}</td>
            </tr>
          ))}
          {stock.total != null && (
            <tr className="bg-gray-50 text-sm font-semibold text-gray-950">
              <td className="px-4 py-2">Total</td>
              <td className="px-4 py-2" data-testid="stock-total">{stock.total}</td>
              <td className="px-4 py-2">{stock.alertLevel}</td>
              <td className="px-4 py-2">{stock.low && lowBadge}</td>
            </tr>
          )}
        </Table>
      </div>

      <div className="p-4 bg-white border border-gray-200 rounded-lg space-y-3" data-testid="stock-history">
        <div className="flex flex-wrap justify-between items-center gap-2">
          <h2 className="text-lg font-bold text-gray-950">Stock History</h2>
          <div className="flex flex-wrap gap-2">
            <select aria-label="Location" value={filters.location} onChange={setFilter('location')} className={selectCls}>
              <option value="">All locations</option>
              {stock.locations.map((l) => <option key={l.locationId} value={l.locationId}>{l.name}</option>)}
            </select>
            <select aria-label="Reason" value={filters.reason} onChange={setFilter('reason')} className={selectCls}>
              <option value="">All reasons</option>
              {Object.entries(REASON_LABELS).map(([k, v]) => <option key={k} value={k}>{v}</option>)}
            </select>
          </div>
        </div>
        <Table headers={headers}>
          {!loading &&
            moves.movements.map((m) => (
              <tr key={m.id} className="border-b border-gray-100 text-sm text-gray-700" data-testid="movement-row">
                <td className="px-4 py-2 whitespace-nowrap">{formatDateTime(m.createdAt)}</td>
                <td className="px-4 py-2">{m.locationName}</td>
                <td className={`px-4 py-2 font-semibold ${m.delta < 0 ? 'text-red-700' : 'text-green-700'}`}>{signed(m.delta)}</td>
                <td className="px-4 py-2 font-semibold text-gray-950">{m.balanceAfter}</td>
                <td className="px-4 py-2">{REASON_LABELS[m.reason] || m.reason}{m.note && <span className="text-gray-500"> · {m.note}</span>}</td>
                <td className="px-4 py-2"><Reference m={m} /></td>
                <td className="px-4 py-2">{m.userName || '—'}</td>
              </tr>
            ))}
          <TableState loading={loading} empty={!moves.movements.length} colSpan={headers.length} emptyText="No stock changes yet" />
        </Table>
        <Pagination pagination={moves.pagination} onPage={(page) => setFilters((f) => ({ ...f, page }))} />
      </div>
      {adjusting && (
        <AdjustModal
          productId={productId}
          locations={stock.locations}
          own={own}
          onClose={() => setAdjusting(false)}
          onDone={reload}
        />
      )}
    </div>
  );
}
