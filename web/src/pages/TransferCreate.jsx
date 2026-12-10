import { useEffect, useMemo, useState } from 'react';
import { useLocation, useNavigate, useParams, useSearchParams } from 'react-router';
import { toast } from 'react-toastify';
import { ArrowRight, CirclePlus, Grid3x3, Send, Trash2 } from 'lucide-react';
import { api } from '../api.js';
import { useAuth } from '../auth.jsx';
import { CancelButton, DateInput, Loader, SubmitButton } from '../components/ui.jsx';
import { LocationSelect, useLocationOptions } from '../components/Locations.jsx';
import { ProductPicker } from './InvoiceCreate.jsx';
import MatrixGridModal from '../components/MatrixGridModal.jsx';
import { refreshReminders } from '../components/Reminders.jsx';

// Move stock from one location to another (server routes/transfers.js). Each line shows what From
// holds; a whole category or brand can be added at once with everything From has of it, and a matrix
// item through its grid with each variant's count at From.
// ?from= / ?to= pick the locations and ?product= the first line (Stock by Location's Transfer button,
// which passes the product's name along so it shows without a lookup).
// With Settings → Inventory "Transfers need Dispatched / Received" on (routes/transferSteps.js) the list
// is saved as a draft or dispatched, and /admin/transfers/edit/:id opens a draft to change it.
const today = () => new Date().toLocaleDateString('en-CA');
const newRow = () => ({ key: crypto.randomUUID(), product: null, quantity: 1 });
const fieldCls = 'border border-gray-300 rounded-md px-3 py-2 w-full text-gray-950 focus:outline-none focus:ring-1 focus:ring-purple-600';
const boxCls = 'p-2 h-10 border text-gray-700 text-sm border-gray-200 rounded focus:outline-none focus:ring-1 focus:ring-purple-600';
const smallCls = 'p-2 h-10 w-full border text-gray-700 text-sm border-gray-200 rounded focus:outline-none focus:ring-1 focus:ring-purple-600';

export default function TransferCreate() {
  const navigate = useNavigate();
  const { id: draftId } = useParams();
  const [params] = useSearchParams();
  const { state } = useLocation();
  const { ownLocation } = useAuth();
  const locations = useLocationOptions();
  const own = ownLocation || '';
  const [twoStep, setTwoStep] = useState(null); // null until the setting is known
  const [draft, setDraft] = useState(null); // the draft being changed
  // a draft finishes in two steps whatever the setting says now
  const staged = Boolean(draftId) || twoStep === true;
  const [form, setForm] = useState({ fromLocationId: params.get('from') || '', toLocationId: params.get('to') || '', transferDate: today(), notes: '' });
  const [rows, setRows] = useState(() => {
    const p = state?.product;
    return p && p.id === params.get('product') ? [{ ...newRow(), product: p }, newRow()] : [newRow()];
  });
  const [have, setHave] = useState({}); // productId -> units at From
  const [errors, setErrors] = useState({});
  const [saving, setSaving] = useState(false);
  const [cats, setCats] = useState([]);
  const [brands, setBrands] = useState([]);
  const [bulk, setBulk] = useState({ kind: 'category', id: '' });
  const [matrices, setMatrices] = useState([]);
  const [matrixId, setMatrixId] = useState('');
  const [gridFor, setGridFor] = useState(null); // { matrixId, fromLocationId } while the grid is open

  useEffect(() => {
    api.get('/settings/inventory').then((r) => setTwoStep(r.data.twoStepTransfers)).catch(() => setTwoStep(false));
  }, []);
  useEffect(() => {
    if (!draftId) return;
    api.get(`/transfers/${draftId}`)
      .then((r) => {
        if (r.data.status !== 'draft') return navigate(`/admin/transfers/view/${draftId}`, { replace: true });
        setDraft(r.data);
        setForm({ fromLocationId: r.data.fromLocationId, toLocationId: r.data.toLocationId, transferDate: r.data.transferDate, notes: r.data.notes });
        setRows([...r.data.items.map((it) => ({ ...newRow(), product: { id: it.productId, name: it.name, barcode: it.barcode }, quantity: it.quantity })), newRow()]);
      })
      .catch((e) => {
        toast.error(e.message);
        navigate('/admin/transfers', { replace: true });
      });
  }, [draftId]); // eslint-disable-line react-hooks/exhaustive-deps
  // Opened from a link without the product's name: look it up.
  useEffect(() => {
    const id = params.get('product');
    if (draftId || !id || state?.product?.id === id) return;
    api.get(`/products/${id}`)
      .then((r) => setRows((rs) => (rs.some((x) => x.product) ? rs : [{ ...newRow(), product: { id: r.data.id, name: r.data.name, barcode: r.data.barcode } }, newRow()])))
      .catch(() => {});
  }, []); // eslint-disable-line react-hooks/exhaustive-deps
  useEffect(() => {
    api.get('/categories/options').then((r) => setCats(r.data)).catch(() => setCats([]));
    api.get('/brands/options').then((r) => setBrands(r.data)).catch(() => setBrands([]));
  }, []);
  // Matrix items with stock at From only: the grid could take nothing from the others.
  useEffect(() => {
    setMatrixId('');
    if (!form.fromLocationId) return setMatrices([]);
    let live = true;
    api.get('/transfers/matrices', { locationId: form.fromLocationId })
      .then((r) => live && setMatrices(r.data))
      .catch(() => live && setMatrices([]));
    return () => { live = false; };
  }, [form.fromLocationId]);
  // Someone tied to a location starts with stock coming in to it (or, when transfers take two steps,
  // going out of it: they dispatch only from their own); anyone else from the default.
  useEffect(() => {
    if (!locations.length || draftId || twoStep === null) return;
    setForm((f) => {
      if (f.fromLocationId || f.toLocationId) return f;
      if (own) return twoStep ? { ...f, fromLocationId: own } : { ...f, toLocationId: own };
      return { ...f, fromLocationId: (locations.find((l) => l.isDefault) || locations[0]).id };
    });
  }, [locations, own, draftId, twoStep]);

  const ids = useMemo(() => rows.filter((r) => r.product).map((r) => r.product.id).join(','), [rows]);
  useEffect(() => {
    if (!form.fromLocationId || !ids) return setHave({});
    let live = true; // a slower answer for the previous From must not overwrite this one
    api.get('/transfers/stock', { locationId: form.fromLocationId, ids })
      .then((r) => live && setHave(r.data))
      .catch(() => live && setHave({}));
    return () => { live = false; };
  }, [form.fromLocationId, ids]);

  const setRow = (key, patch) => setRows((rs) => rs.map((r) => (r.key === key ? { ...r, ...patch } : r)));
  const withSpareRow = (rs) => (rs.some((r) => !r.product) ? rs : [...rs, newRow()]);
  // Picking (or scanning) a product already on the list adds 1 to that line.
  const pickProduct = (key, p) => {
    const same = rows.find((r) => r.key !== key && r.product?.id === p.id);
    if (same) {
      setRows((rs) => rs.map((r) => (r.key === same.key ? { ...r, quantity: (Number(r.quantity) || 0) + 1 } : r)));
      toast.info(`${same.product.name}: quantity +1`, { autoClose: 1200 });
      return true;
    }
    setRows((rs) => withSpareRow(rs.map((r) => (r.key === key ? { ...r, product: p } : r))));
    return false;
  };

  const addBulk = async () => {
    if (!form.fromLocationId) return toast.error('Choose where the stock comes from first');
    if (!bulk.id) return;
    try {
      const r = await api.get('/transfers/stock', { locationId: form.fromLocationId, [bulk.kind === 'category' ? 'categoryId' : 'brandId']: bulk.id });
      if (!r.data.length) return toast.info('From has none of it in stock');
      const onList = new Set(rows.filter((x) => x.product).map((x) => x.product.id));
      const count = r.data.filter((p) => !onList.has(p.id)).length;
      if (!count) return toast.info('Those products are already on the list');
      // Filtered again inside the update: a product picked while the request was out is not added twice.
      setRows((rs) => {
        const listed = new Set(rs.filter((x) => x.product).map((x) => x.product.id));
        return withSpareRow([
          ...rs.filter((x) => x.product),
          ...r.data.filter((p) => !listed.has(p.id)).map((p) => ({ ...newRow(), product: { id: p.id, name: p.name, barcode: p.barcode }, quantity: p.available })),
        ]);
      });
      toast.success(`${count} product${count === 1 ? '' : 's'} added with everything From holds`);
    } catch (e) {
      toast.error(e.message);
    }
  };

  const openGrid = () => {
    if (!form.fromLocationId) return toast.error('Choose where the stock comes from first');
    if (matrixId) setGridFor({ matrixId, fromLocationId: form.fromLocationId });
  };
  // Cells picked on the grid: a variant already on the list gets the quantity added to its line.
  const addFromGrid = (picked) => {
    setRows((rs) => {
      const next = rs.filter((x) => x.product).map((x) => {
        const hit = picked.find((p) => p.product.id === x.product.id);
        return hit ? { ...x, quantity: (Number(x.quantity) || 0) + hit.quantity } : x;
      });
      const listed = new Set(next.map((x) => x.product.id));
      const added = picked.filter((p) => !listed.has(p.product.id))
        .map((p) => ({ ...newRow(), product: { id: p.product.id, name: p.product.name, barcode: p.product.barcode }, quantity: p.quantity }));
      return withSpareRow([...next, ...added]);
    });
    toast.success(`${picked.length} variant${picked.length === 1 ? '' : 's'} added`);
  };

  const filled = rows.filter((r) => r.product);
  const totalQty = filled.reduce((a, r) => a + (Number(r.quantity) || 0), 0);
  const fromName = locations.find((l) => l.id === form.fromLocationId)?.name || 'From';

  // staff tied to a location dispatch only from it; into it, they save a draft for the sender
  const senderOnly = staged && Boolean(own) && Boolean(form.fromLocationId) && form.fromLocationId !== own;
  // status: 'draft' or 'dispatched' when transfers take two steps; nothing for a one-step transfer
  const save = async (status) => {
    setErrors({});
    if (!filled.length) return setErrors({ items: 'Scan or add at least one product' });
    setSaving(true);
    try {
      const body = { ...form, items: filled.map((x) => ({ productId: x.product.id, quantity: Number(x.quantity) })), ...(status ? { status } : {}) };
      const r = draftId ? await api.put(`/transfers/${draftId}`, body) : await api.post('/transfers', body);
      toast.success(r.message, { autoClose: 6000 });
      refreshReminders();
      navigate(`/admin/transfers/view/${r.data.id}`);
    } catch (err) {
      const mapped = {};
      for (const [k, v] of Object.entries(err.errors || {})) {
        const m = k.match(/^items\.(\d+)\.(\w+)$/);
        if (m && filled[Number(m[1])]) mapped[`${filled[Number(m[1])].key}.${m[2]}`] = v;
        else mapped[k] = v;
      }
      setErrors(mapped);
      toast.error(err.message);
    } finally {
      setSaving(false);
    }
  };

  const submit = (e) => {
    e.preventDefault();
    save(staged ? (senderOnly ? 'draft' : 'dispatched') : undefined);
  };

  if (twoStep === null || (draftId && !draft)) return <Loader className="h-64" />;
  return (
    <form onSubmit={submit} className="max-w-6xl space-y-4 md:p-4 border border-gray-200 rounded" data-testid="transfer-form">
      <h1 className="text-2xl font-bold text-gray-950">{draft ? `Draft ${draft.transferNumber}` : 'New Transfer'}</h1>
      <div className="grid grid-cols-1 sm:grid-cols-[1fr_auto_1fr_1fr] gap-4 items-start">
        <div>
          <label htmlFor="trf-from" className="block text-sm font-medium text-gray-700 mb-1">From <span className="text-red-500">*</span></label>
          <LocationSelect id="trf-from" required value={form.fromLocationId} onChange={(v) => setForm((f) => ({ ...f, fromLocationId: v }))} locations={locations} blank="Choose…" className={`${fieldCls} bg-white h-[42px]`} />
          {errors.fromLocationId && <p className="text-xs text-red-600 mt-1">{errors.fromLocationId}</p>}
        </div>
        <ArrowRight className="hidden sm:block mt-9 text-gray-400" size={20} />
        <div>
          <label htmlFor="trf-to" className="block text-sm font-medium text-gray-700 mb-1">To <span className="text-red-500">*</span></label>
          <LocationSelect id="trf-to" required value={form.toLocationId} onChange={(v) => setForm((f) => ({ ...f, toLocationId: v }))} locations={locations} blank="Choose…" className={`${fieldCls} bg-white h-[42px]`} />
          {errors.toLocationId && <p className="text-xs text-red-600 mt-1">{errors.toLocationId}</p>}
        </div>
        <div>
          <label htmlFor="trf-date" className="block text-sm font-medium text-gray-700 mb-1">Date</label>
          <DateInput id="trf-date" max={today()} value={form.transferDate} onChange={(v) => setForm((f) => ({ ...f, transferDate: v }))} className={fieldCls} />
          {errors.transferDate && <p className="text-xs text-red-600 mt-1">{errors.transferDate}</p>}
        </div>
      </div>
      {own && (
        <p className="text-xs text-gray-500" data-testid="trf-own-rule">
          {staged
            ? 'You dispatch stock from your own location only. To ask for stock, save a draft into your location: the sender dispatches it.'
            : 'You can move stock in or out of your own location only.'}
        </p>
      )}

      <div className="flex flex-wrap items-end gap-2 rounded-md bg-gray-50 border border-gray-200 p-3">
        <div>
          <label htmlFor="trf-bulk-kind" className="block text-xs font-medium text-gray-600 mb-1">Add everything From holds of a</label>
          <select id="trf-bulk-kind" value={bulk.kind} onChange={(e) => setBulk({ kind: e.target.value, id: '' })} className={`${boxCls} bg-white w-32`}>
            <option value="category">Category</option>
            <option value="brand">Brand</option>
          </select>
        </div>
        <select aria-label={bulk.kind === 'category' ? 'Category to add' : 'Brand to add'} value={bulk.id} onChange={(e) => setBulk((b) => ({ ...b, id: e.target.value }))} className={`${boxCls} bg-white w-56 max-w-full`}>
          <option value="">Choose…</option>
          {(bulk.kind === 'category' ? cats : brands).map((x) => <option key={x.id} value={x.id}>{x.name}</option>)}
        </select>
        <button type="button" onClick={addBulk} disabled={!bulk.id} className="h-10 px-3 text-sm font-semibold rounded-md bg-white border border-purple-600 text-purple-700 hover:bg-purple-50 disabled:opacity-50 cursor-pointer">
          Add to list
        </button>
        {matrices.length > 0 && (
          <>
            <span className="hidden sm:block w-px h-10 bg-gray-200 mx-1" />
            <div>
              <label htmlFor="trf-matrix" className="block text-xs font-medium text-gray-600 mb-1">Or pick by matrix grid</label>
              <select id="trf-matrix" value={matrixId} onChange={(e) => setMatrixId(e.target.value)} className={`${boxCls} bg-white w-56 max-w-full`}>
                <option value="">Choose a matrix item…</option>
                {matrices.map((m) => <option key={m.id} value={m.id}>{m.name}</option>)}
              </select>
            </div>
            <button type="button" onClick={openGrid} disabled={!matrixId} className="h-10 px-3 text-sm font-semibold rounded-md bg-white border border-purple-600 text-purple-700 hover:bg-purple-50 disabled:opacity-50 cursor-pointer flex items-center gap-1">
              <Grid3x3 size={14} /> Open grid
            </button>
          </>
        )}
      </div>

      <div className="overflow-x-auto">
        <table className="w-full min-w-[640px]">
          <thead>
            <tr className="bg-gray-50 text-left text-xs font-semibold text-gray-600 uppercase">
              <th className="p-2 w-[55%]">Product (scan or search)</th>
              <th className="p-2">At {fromName}</th>
              <th className="p-2 w-28">Qty</th>
              <th className="p-2 w-10" />
            </tr>
          </thead>
          <tbody>
            {rows.map((r) => {
              const avail = r.product ? have[r.product.id] : undefined;
              const over = avail !== undefined && Number(r.quantity) > avail;
              return (
                <tr key={r.key} className="border-b border-gray-100 align-top">
                  <td className="p-2">
                    <ProductPicker hideMatrix value={r.product} onPick={(p) => pickProduct(r.key, p)} error={errors[`${r.key}.productId`]} />
                  </td>
                  <td className={`p-2 pt-4 text-sm ${over ? 'text-red-600 font-semibold' : 'text-gray-600'}`} data-testid="trf-available">
                    {r.product ? (avail ?? '…') : '—'}
                  </td>
                  <td className="p-2">
                    <input type="number" aria-label="Quantity" min={1} step={1} value={r.quantity} onChange={(e) => setRow(r.key, { quantity: e.target.value })} className={`${smallCls} ${over ? 'border-red-500' : ''}`} />
                    {errors[`${r.key}.quantity`] && <p className="text-xs text-red-600 mt-1">{errors[`${r.key}.quantity`]}</p>}
                  </td>
                  <td className="p-2 pt-3">
                    <button type="button" onClick={() => setRows((rs) => (rs.length > 1 ? rs.filter((x) => x.key !== r.key) : [newRow()]))}
                      className="text-gray-400 hover:text-red-600 cursor-pointer" aria-label="Remove line">
                      <Trash2 size={16} />
                    </button>
                  </td>
                </tr>
              );
            })}
          </tbody>
        </table>
      </div>
      {errors.items && <p className="text-sm text-red-600">{errors.items}</p>}
      <button type="button" onClick={() => setRows((rs) => [...rs, newRow()])} className="flex items-center gap-1 text-sm text-purple-600 font-semibold cursor-pointer">
        <CirclePlus size={16} /> Add line
      </button>

      <div className="flex flex-wrap justify-between gap-4 items-end">
        <div className="w-full max-w-md">
          <label htmlFor="trf-notes" className="block text-sm font-medium text-gray-700 mb-1">Notes</label>
          <textarea id="trf-notes" rows={2} maxLength={2000} value={form.notes} onChange={(e) => setForm((f) => ({ ...f, notes: e.target.value }))} className={fieldCls} />
        </div>
        <p className="text-lg font-bold text-gray-950" data-testid="trf-total">{filled.length} line{filled.length === 1 ? '' : 's'} · {totalQty} unit{totalQty === 1 ? '' : 's'}</p>
      </div>
      <div className="flex justify-end gap-2">
        <CancelButton onClick={() => navigate(draftId ? `/admin/transfers/view/${draftId}` : '/admin/transfers')} />
        {staged ? (
          <>
            <button type="button" disabled={saving} onClick={() => save('draft')}
              className="px-4 py-2 text-sm font-medium rounded-md border border-purple-600 text-purple-700 hover:bg-purple-50 disabled:opacity-60 cursor-pointer">
              Save Draft
            </button>
            {!senderOnly && <SubmitButton isLoading={saving} icon={<Send size={16} />}>Dispatch</SubmitButton>}
          </>
        ) : (
          <SubmitButton isLoading={saving}>Move Stock</SubmitButton>
        )}
      </div>
      <MatrixGridModal
        matrixId={gridFor?.matrixId}
        load={(id) => api.get('/transfers/stock', { locationId: gridFor.fromLocationId, matrixId: id })}
        showPrice={false}
        stockLabel={`at ${locations.find((l) => l.id === gridFor?.fromLocationId)?.name || 'From'}`}
        addLabel="Add to Transfer"
        listed={rows.reduce((m, r) => (r.product ? m.set(r.product.id, (m.get(r.product.id) || 0) + (Number(r.quantity) || 0)) : m), new Map())}
        onClose={() => setGridFor(null)}
        onAdd={addFromGrid}
      />
    </form>
  );
}
