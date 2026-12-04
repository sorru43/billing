import { useCallback, useEffect, useState } from 'react';
import { Link } from 'react-router';
import { toast } from 'react-toastify';
import { SlidersHorizontal } from 'lucide-react';
import { api } from '../api.js';
import { useAuth } from '../auth.jsx';
import { CancelButton, Field, Modal, Pagination, SubmitButton, Table, TableState, inputCls } from './ui.jsx';

// The product page's stock per location, its movement history and the Adjust action
// (server routes/productStock.js).
const REASONS = {
  opening: 'Opening stock',
  invoice: 'Sale',
  invoice_edit: 'Invoice edit',
  return: 'Return',
  receiving: 'Receiving',
  transfer_out: 'Transfer out',
  transfer_in: 'Transfer in',
  transfer_cancel: 'Transfer cancelled',
  adjustment: 'Adjustment',
};
const REF_PATHS = { invoice: 'invoices', transfer: 'transfers', receiving: 'receiving', return: 'returns' };
const selectCls = 'border border-gray-300 rounded-md px-2 py-1.5 text-sm bg-white';
const when = (d) => new Date(d).toLocaleString('en-GB', { day: '2-digit', month: 'short', year: 'numeric', hour: '2-digit', minute: '2-digit' });
const signed = (n) => (n > 0 ? `+${n}` : String(n).replace('-', '−'));

function Reference({ m }) {
  const path = REF_PATHS[m.refType];
  if (path && m.refId) return <Link to={`/admin/${path}/view/${m.refId}`} className="text-purple-600 font-semibold">{m.refNumber || 'Open'}</Link>;
  return m.refNumber || '—';
}

function AdjustModal({ productId, locations, onClose, onDone }) {
  const open = locations.filter((l) => l.status);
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
          <select id="adj-location" required value={form.locationId} onChange={set('locationId')} className={`${inputCls} bg-white`}>
            {open.map((l) => <option key={l.locationId} value={l.locationId}>{l.name} ({l.quantity})</option>)}
          </select>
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
          <SubmitButton isLoading={saving}>Save Adjustment</SubmitButton>
        </div>
      </form>
    </Modal>
  );
}

export default function ProductStock({ productId, onTotal }) {
  const { can } = useAuth();
  const [stock, setStock] = useState(null);
  const [moves, setMoves] = useState({ movements: [], pagination: {} });
  const [loading, setLoading] = useState(true);
  const [filters, setFilters] = useState({ location: '', reason: '', page: 1 });
  const [adjusting, setAdjusting] = useState(false);

  const loadStock = useCallback(() => {
    api.get(`/products/${productId}/stock`).then((r) => {
      setStock(r.data);
      if (r.data.total != null) onTotal?.(r.data.total);
    }).catch((e) => toast.error(e.message));
  }, [productId, onTotal]);
  const loadMoves = useCallback(() => {
    setLoading(true);
    api.get(`/products/${productId}/movements`, { ...filters, limit: 10 })
      .then((r) => setMoves(r.data))
      .catch((e) => toast.error(e.message))
      .finally(() => setLoading(false));
  }, [productId, filters]);
  useEffect(loadStock, [loadStock]);
  useEffect(loadMoves, [loadMoves]);
  const setFilter = (k) => (e) => setFilters((f) => ({ ...f, [k]: e.target.value, page: 1 }));

  if (!stock) return null;
  const headers = ['When', 'Location', 'Change', 'Balance', 'Reason', 'Reference', 'By'];
  return (
    <div className="space-y-4">
      <div className="p-4 bg-white border border-gray-200 rounded-lg space-y-3" data-testid="product-stock">
        <div className="flex flex-wrap justify-between items-center gap-2">
          <h2 className="text-lg font-bold text-gray-950">Stock by Location</h2>
          {can('stock_adjustments', 'create') && (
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
              <td className="px-4 py-2">{l.alertLevel}</td>
              <td className="px-4 py-2">{l.low && <span className="inline-flex px-2 py-0.5 rounded-sm text-xs font-medium bg-amber-100 text-amber-800">Low stock</span>}</td>
            </tr>
          ))}
          {stock.total != null && (
            <tr className="bg-gray-50 text-sm font-semibold text-gray-950">
              <td className="px-4 py-2">Total</td>
              <td className="px-4 py-2" data-testid="stock-total">{stock.total}</td>
              <td className="px-4 py-2">{stock.alertLevel}</td>
              <td className="px-4 py-2">{stock.low && <span className="inline-flex px-2 py-0.5 rounded-sm text-xs font-medium bg-amber-100 text-amber-800">Low stock</span>}</td>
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
              {Object.entries(REASONS).map(([k, v]) => <option key={k} value={k}>{v}</option>)}
            </select>
          </div>
        </div>
        <Table headers={headers}>
          {!loading &&
            moves.movements.map((m) => (
              <tr key={m.id} className="border-b border-gray-100 text-sm text-gray-700" data-testid="movement-row">
                <td className="px-4 py-2 whitespace-nowrap">{when(m.createdAt)}</td>
                <td className="px-4 py-2">{m.locationName}</td>
                <td className={`px-4 py-2 font-semibold ${m.delta < 0 ? 'text-red-700' : 'text-green-700'}`}>{signed(m.delta)}</td>
                <td className="px-4 py-2 font-semibold text-gray-950">{m.balanceAfter}</td>
                <td className="px-4 py-2">{REASONS[m.reason] || m.reason}{m.note && <span className="text-gray-500"> · {m.note}</span>}</td>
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
          onClose={() => setAdjusting(false)}
          onDone={() => { loadStock(); loadMoves(); }}
        />
      )}
    </div>
  );
}
