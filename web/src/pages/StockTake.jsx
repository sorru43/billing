import { useEffect, useRef, useState } from 'react';
import { Link } from 'react-router';
import { toast } from 'react-toastify';
import { ScanBarcode, Trash2 } from 'lucide-react';
import { api } from '../api.js';
import { useAuth } from '../auth.jsx';
import { useScannerKeys } from '../components/BarcodeScan.jsx';
import { LocationSelect, NO_LOCATION_ID, useLocationOptions } from '../components/Locations.jsx';
import { CountDifference, ReasonSelect, typedCount, useAdjustReasons } from '../components/StockCount.jsx';
import { Field, PageHeader, SubmitButton, inputCls, useDebounced } from '../components/ui.jsx';

// A stock take: scan or pick products into a list, type what was counted, and save the lot with one Save
// (server routes/stock.js POST /stock/count: all of it or none). The reason and note at the top cover
// every line that has none of its own. A line whose stock changed since it was added is marked with the
// new figure, and nothing is saved until it has been checked.
const cellCls = 'w-full px-2 py-1.5 border border-gray-300 rounded text-sm text-gray-950 bg-white focus:outline-none focus:ring-1 focus:ring-purple-600';

export default function StockTake() {
  const { ownLocation } = useAuth();
  const locations = useLocationOptions();
  const reasons = useAdjustReasons();
  const [picked, setPicked] = useState('');
  // staff tied to a location count only there
  const locationId = ownLocation || picked || locations.find((l) => l.isDefault)?.id || '';
  const place = locations.find((l) => l.id === locationId);
  const noLocation = ownLocation === NO_LOCATION_ID;
  const ownOff = Boolean(ownLocation && !noLocation && locations.length && !place);
  // { id, name, barcode, seen, count, reasonKey, note, changed }
  const [lines, setLines] = useState([]);
  const [reasonKey, setReasonKey] = useState('');
  const [note, setNote] = useState('');
  const [errors, setErrors] = useState({});
  const [saving, setSaving] = useState(false);
  const [saved, setSaved] = useState('');
  const [q, setQ] = useState('');
  const [results, setResults] = useState([]);
  const debounced = useDebounced(q, 200);
  const boxRef = useRef(null);
  const countRefs = useRef({});
  const [focusOn, setFocusOn] = useState(null);

  useEffect(() => {
    if (!locationId || !debounced.trim()) return setResults([]);
    let live = true;
    api.get('/stock/count/products', { locationId, q: debounced.trim() }).then((r) => live && setResults(r.data)).catch(() => live && setResults([]));
    return () => {
      live = false;
    };
  }, [debounced, locationId]);

  const add = (p) => {
    setSaved('');
    setQ('');
    setResults([]);
    setLines((list) => (list.some((l) => l.id === p.id) ? list : [...list, { id: p.id, name: p.name, barcode: p.barcode, seen: p.quantity, count: '', reasonKey: '', note: '', changed: false }]));
    setFocusOn(p.id);
  };
  // the cursor goes to the count of the product just scanned or picked, also when it was already listed
  useEffect(() => {
    if (!focusOn) return;
    countRefs.current[focusOn]?.focus();
    setFocusOn(null);
  }, [focusOn]);

  // A scanned or typed code: the product whose barcode it is, else the only match by name.
  const scan = async (code) => {
    if (!locationId) return;
    try {
      const found = (await api.get('/stock/count/products', { locationId, q: code })).data;
      const hit = found.find((p) => p.exact) || (found.length === 1 ? found[0] : null);
      if (hit) add(hit);
      else toast.error(found.length ? `Several products match "${code}": pick one from the list` : `No product matches "${code}"`);
    } catch (e) {
      toast.error(e.message);
    }
  };
  useScannerKeys(Boolean(locationId), scan, boxRef);

  const edit = (id, patch) => {
    setLines((list) => list.map((l) => (l.id === id ? { ...l, ...patch } : l)));
    setErrors({});
  };
  const differing = lines.filter((l) => typedCount(l.count) !== null && typedCount(l.count) !== l.seen).length;

  const save = async (e) => {
    e.preventDefault();
    const problems = {};
    lines.forEach((l) => {
      const count = typedCount(l.count);
      if (count === null) problems[`${l.id}.count`] = 'Type the count';
      else if (count !== l.seen) {
        if (!(l.reasonKey || reasonKey)) problems.reasonKey = 'Choose a reason';
        if (!(l.note.trim() || note.trim())) problems.note = 'Add a note: say what happened';
      }
    });
    if (Object.keys(problems).length) return setErrors(problems);
    setErrors({});
    setSaving(true);
    try {
      const r = await api.post('/stock/count', {
        lines: lines.map((l) => ({
          productId: l.id, locationId, count: typedCount(l.count), seen: l.seen, reasonKey: l.reasonKey || reasonKey, note: l.note.trim() || note.trim(),
        })),
      });
      toast.success(r.message);
      setSaved(r.message);
      setLines([]);
      setNote('');
    } catch (err) {
      if (err.status === 409 && err.body?.changed) {
        const now = new Map(err.body.changed.map((c) => [c.productId, c.quantity]));
        setLines((list) => list.map((l) => (now.has(l.id) ? { ...l, seen: now.get(l.id), changed: true } : l)));
      } else {
        // "lines.2.note" → the third line's note
        const mapped = {};
        for (const [k, v] of Object.entries(err.errors || {})) {
          const m = k.match(/^lines\.(\d+)\.(\w+)$/);
          if (m && lines[Number(m[1])]) mapped[`${lines[Number(m[1])].id}.${m[2]}`] = v;
        }
        setErrors(mapped);
      }
      toast.error(err.message);
    } finally {
      setSaving(false);
    }
  };

  // Enter in a count or a note goes back to the scan box for the next product; only the button saves
  const onEnter = (e) => {
    if (e.key !== 'Enter' || e.target.tagName !== 'INPUT' || e.target === boxRef.current) return;
    e.preventDefault();
    boxRef.current?.focus();
  };

  const lineError = (l) => ['productId', 'locationId', 'count', 'reasonKey', 'note'].map((k) => errors[`${l.id}.${k}`]).find(Boolean);

  return (
    <form onSubmit={save} onKeyDown={onEnter} className="space-y-4" noValidate data-testid="stock-take">
      <PageHeader title="Stock Take">
        <Link to="/admin/stock" className="text-sm text-purple-600 font-semibold">← Stock by Location</Link>
      </PageHeader>
      <div className="p-4 bg-white border border-gray-200 rounded-lg grid grid-cols-1 md:grid-cols-3 gap-4">
        <Field label="Location" required htmlFor="take-location">
          {ownLocation ? (
            <p id="take-location" className="mt-1 h-[42px] flex items-center text-sm text-gray-950" data-testid="take-own-location">
              {ownOff ? 'Your location is turned off' : noLocation ? 'no location (ask an admin)' : place?.name || ''}
            </p>
          ) : (
            // every line was read at this location: it is fixed once the list has lines
            <LocationSelect id="take-location" value={locationId} onChange={setPicked} locations={locations} disabled={lines.length > 0} title={lines.length ? 'Save or clear the list to count another location' : undefined} />
          )}
        </Field>
        <Field label="Reason for every line" htmlFor="take-reason" error={errors.reasonKey}>
          <ReasonSelect id="take-reason" value={reasonKey} onChange={(v) => (setReasonKey(v), setErrors({}))} reasons={reasons} />
        </Field>
        <Field label="Note for every line" htmlFor="take-note" error={errors.note}>
          <input id="take-note" maxLength={500} value={note} onChange={(e) => (setNote(e.target.value), setErrors({}))} className={inputCls} placeholder="e.g. Monthly stock take" />
        </Field>
      </div>

      {!ownOff && !noLocation && (
        <div className="relative">
          <div className="flex items-center gap-2 p-3 rounded-lg border border-purple-200 bg-purple-50/60">
            <ScanBarcode size={18} className="text-purple-700 shrink-0" />
            <input
              ref={boxRef}
              value={q}
              onChange={(e) => setQ(e.target.value)}
              onKeyDown={(e) => {
                if (e.key !== 'Enter') return;
                e.preventDefault();
                if (q.trim()) scan(q.trim());
              }}
              autoFocus
              placeholder="Scan a barcode, or type a name and pick the product"
              aria-label="Add a product to the stock take"
              className="w-full px-3 py-2 border border-purple-300 rounded-md text-sm bg-white focus:outline-none focus:ring-1 focus:ring-purple-600"
            />
          </div>
          {results.length > 0 && (
            <ul className="absolute z-20 mt-1 w-full bg-white border border-gray-200 rounded-md shadow-lg max-h-72 overflow-auto" data-testid="take-results">
              {results.map((p) => (
                <li key={p.id}>
                  <button type="button" onMouseDown={(e) => e.preventDefault()} onClick={() => add(p)} className="w-full flex justify-between gap-3 px-3 py-2 text-left text-sm hover:bg-purple-50 cursor-pointer">
                    <span className="min-w-0">
                      <span className="block text-gray-950 break-words">{p.name}</span>
                      {p.barcode && <span className="block text-xs text-gray-500">{p.barcode}</span>}
                    </span>
                    <span className="shrink-0 text-gray-600">In stock: {p.quantity}</span>
                  </button>
                </li>
              ))}
            </ul>
          )}
        </div>
      )}

      {saved && !lines.length && <p className="text-sm text-green-800 bg-green-50 border border-green-200 rounded-md px-3 py-2" data-testid="take-saved">{saved}</p>}

      <div className="overflow-x-auto bg-white border border-gray-200 rounded-lg">
        <table className="w-full text-sm">
          <thead className="bg-gray-50">
            <tr className="text-left text-xs uppercase text-gray-600">
              <th className="px-3 py-2">Product</th>
              <th className="px-3 py-2 text-right">In Stock</th>
              <th className="px-3 py-2 w-28">Counted</th>
              <th className="px-3 py-2">Difference</th>
              <th className="px-3 py-2 w-44">Reason</th>
              <th className="px-3 py-2">Note</th>
              <th className="px-3 py-2 w-10" />
            </tr>
          </thead>
          <tbody>
            {lines.map((l) => (
              <tr key={l.id} className={`border-t border-gray-100 align-top ${l.changed ? 'bg-amber-50' : ''}`} data-testid="take-line">
                <td className="px-3 py-2">
                  <span className="block text-gray-950 break-words">{l.name}</span>
                  {l.barcode && <span className="block text-xs text-gray-500">{l.barcode}</span>}
                  {l.changed && <span className="block text-xs text-amber-800" data-testid="take-changed">The stock changed while you were counting: check this count</span>}
                  {lineError(l) && <span className="block text-xs text-red-600" data-testid="take-line-error">{lineError(l)}</span>}
                </td>
                <td className="px-3 py-2 text-right tabular-nums font-semibold text-gray-950" data-testid="take-seen">{l.seen}</td>
                <td className="px-3 py-2">
                  <input
                    ref={(el) => {
                      countRefs.current[l.id] = el;
                    }}
                    type="number" min="0" step="1" inputMode="numeric" value={l.count}
                    onChange={(e) => edit(l.id, { count: e.target.value, changed: false })}
                    className={`${cellCls} ${errors[`${l.id}.count`] ? 'border-red-500' : ''}`}
                    aria-label={`Counted ${l.name}`}
                  />
                </td>
                <td className="px-3 py-2 whitespace-nowrap" data-testid="take-difference">
                  {typedCount(l.count) === null ? <span className="text-gray-400">—</span> : typedCount(l.count) === l.seen ? <span className="text-gray-500">No change</span> : <CountDifference inStock={l.seen} count={typedCount(l.count)} />}
                </td>
                <td className="px-3 py-2">
                  <ReasonSelect value={l.reasonKey} onChange={(v) => edit(l.id, { reasonKey: v })} reasons={reasons} blank="As above" className={cellCls} aria-label={`Reason for ${l.name}`} />
                </td>
                <td className="px-3 py-2">
                  <input maxLength={500} value={l.note} onChange={(e) => edit(l.id, { note: e.target.value })} className={cellCls} placeholder="As above" aria-label={`Note for ${l.name}`} />
                </td>
                <td className="px-3 py-2">
                  <button type="button" onClick={() => (setLines((list) => list.filter((x) => x.id !== l.id)), setErrors({}))} className="text-gray-500 hover:text-red-600 cursor-pointer" aria-label={`Remove ${l.name}`}>
                    <Trash2 size={16} />
                  </button>
                </td>
              </tr>
            ))}
            {!lines.length && (
              <tr>
                <td colSpan={7} className="px-3 py-8 text-center text-sm text-gray-500">
                  {ownOff ? 'Your location is turned off' : 'Scan or pick the products you count. Nothing changes until you save.'}
                </td>
              </tr>
            )}
          </tbody>
        </table>
      </div>

      <div className="flex flex-wrap justify-between items-center gap-2">
        <p className="text-sm text-gray-600" data-testid="take-summary">
          {lines.length} product{lines.length === 1 ? '' : 's'}{place ? ` at ${place.name}` : ''} · {differing} differ{differing === 1 ? 's' : ''} from the stock
        </p>
        <SubmitButton isLoading={saving} isDisabled={!lines.length}>Save Stock Take</SubmitButton>
      </div>
    </form>
  );
}
