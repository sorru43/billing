import { useEffect, useMemo, useRef, useState } from 'react';
import { toast } from 'react-toastify';
import { api } from '../api.js';
import { formatDate, useAuth } from '../auth.jsx';
import { DateInput, Field, Loader, Modal, SubmitButton, CancelButton, inputCls } from './ui.jsx';

// Customer licences (Module 4, server rules.js checkLicences): licence types linked to product categories,
// the licences a customer holds, and how they show on the screens.

const STATE_CLS = {
  valid: 'bg-emerald-50 text-emerald-800 border-emerald-200',
  expiring: 'bg-amber-50 text-amber-800 border-amber-300',
  expired: 'bg-red-50 text-red-700 border-red-200',
};
export const expiresIn = (days) => (days === 0 ? 'Expires today' : `Expires in ${days} day${days === 1 ? '' : 's'}`);
export const stateLabel = (l) => (l.state === 'expired' ? 'Expired' : l.state === 'expiring' ? expiresIn(l.daysLeft) : 'Valid');

// Settings → Licence Types: list, and a form with the categories that need each type.
export function LicenceTypesSettings({ editable }) {
  const [types, setTypes] = useState(null);
  const [cats, setCats] = useState([]);
  const [editing, setEditing] = useState(null);
  const [search, setSearch] = useState('');
  const [saving, setSaving] = useState(false);
  const [errors, setErrors] = useState({});
  const load = () => api.get('/licence-types').then((r) => setTypes(r.data)).catch((e) => toast.error(e.message));
  useEffect(() => {
    load();
    api.get('/categories/options').then((r) => setCats(r.data || [])).catch(() => setCats([]));
  }, []);
  // the active categories, plus any turned-off one this type is still linked to (so the count matches)
  const shown = useMemo(() => {
    const linkedOff = (editing?.id ? types?.find((t) => t.id === editing.id) : null);
    const off = linkedOff
      ? linkedOff.categoryIds.map((id, i) => ({ id, name: linkedOff.categoryNames[i], off: true })).filter((c) => !cats.some((a) => a.id === c.id))
      : [];
    return [...cats, ...off].filter((c) => c.name.toLowerCase().includes(search.trim().toLowerCase()));
  }, [cats, search, editing?.id, types]);
  const toggle = (id) => setEditing((t) => ({ ...t, categoryIds: t.categoryIds.includes(id) ? t.categoryIds.filter((x) => x !== id) : [...t.categoryIds, id] }));
  const save = async (e) => {
    e.preventDefault();
    setSaving(true);
    setErrors({});
    try {
      const body = { name: editing.name, description: editing.description, status: editing.status, categoryIds: editing.categoryIds };
      const r = editing.id ? await api.put(`/licence-types/${editing.id}`, body) : await api.post('/licence-types', body);
      toast.success(r.message);
      setEditing(null);
      load();
    } catch (err) {
      setErrors(err.errors || {});
      toast.error(err.message);
    } finally {
      setSaving(false);
    }
  };
  const remove = async (t) => {
    if (!window.confirm(`Delete the licence type "${t.name}"?`)) return;
    try {
      const r = await api.del(`/licence-types/${t.id}`);
      toast.success(r.message);
      load();
    } catch (err) {
      toast.error(err.message);
    }
  };
  return (
    <div className="bg-white p-6 rounded-lg border border-gray-200" data-testid="licence-types-settings">
      <div className="flex items-start justify-between gap-2 mb-1">
        <h3 className="text-xl font-bold text-gray-950">Licence Types</h3>
        {editable && (
          <button type="button" onClick={() => (setErrors({}), setSearch(''), setEditing({ name: '', description: '', status: true, categoryIds: [] }))}
            className="px-3 py-1.5 text-sm font-medium text-white bg-purple-600 rounded-md hover:bg-purple-700">Add licence type</button>
        )}
      </div>
      <p className="text-sm text-gray-500 mb-4">Tobacco, vape, alcohol… and the product categories each one is needed for. Invoices check the customer holds it (Sales Rules).</p>
      {types === null ? <Loader className="h-16" /> : types.length === 0 ? (
        <p className="text-sm text-gray-500">No licence types yet.</p>
      ) : (
        <div className="divide-y divide-gray-200 border border-gray-200 rounded-md">
          {types.map((t) => (
            <div key={t.id} className="flex flex-wrap items-center justify-between gap-2 px-3 py-2 text-sm">
              <div className="min-w-0">
                <p className="font-semibold text-gray-950">{t.name}{!t.status && <span className="ml-2 text-xs font-normal text-gray-500">(off)</span>}</p>
                <p className="text-xs text-gray-600">Needed for: {t.categoryNames.length ? t.categoryNames.join(', ') : 'no categories yet'}</p>
                <p className="text-xs text-gray-400">{t.customerCount} customer{t.customerCount === 1 ? '' : 's'} hold it</p>
              </div>
              {editable && (
                <div className="flex gap-2">
                  <button type="button" onClick={() => (setErrors({}), setSearch(''), setEditing({ ...t }))} className="px-3 py-1 text-xs font-medium border border-gray-300 rounded-md hover:bg-gray-50">Edit</button>
                  <button type="button" onClick={() => remove(t)} className="px-3 py-1 text-xs font-medium text-red-700 border border-red-200 rounded-md hover:bg-red-50">Delete</button>
                </div>
              )}
            </div>
          ))}
        </div>
      )}
      <Modal isOpen={Boolean(editing)} onClose={() => setEditing(null)} title={editing?.id ? 'Edit Licence Type' : 'Add Licence Type'}>
        {editing && (
          <form onSubmit={save} className="space-y-4">
            <Field label="Name" htmlFor="lt-name" error={errors.name}>
              <input id="lt-name" required maxLength={100} value={editing.name} onChange={(e) => setEditing((t) => ({ ...t, name: e.target.value }))} className={inputCls} placeholder="e.g. Tobacco Licence" />
            </Field>
            <Field label="Description (optional)" htmlFor="lt-desc">
              <input id="lt-desc" maxLength={500} value={editing.description} onChange={(e) => setEditing((t) => ({ ...t, description: e.target.value }))} className={inputCls} />
            </Field>
            <label className="flex items-center gap-2 text-sm text-gray-700">
              <input type="checkbox" checked={editing.status} onChange={(e) => setEditing((t) => ({ ...t, status: e.target.checked }))} className="h-4 w-4 accent-purple-600" />
              Active (checked on invoices)
            </label>
            <div>
              <p className="text-sm font-medium text-gray-700 mb-1">Categories that need this licence ({editing.categoryIds.length})</p>
              <input aria-label="Search categories" placeholder="Search categories..." value={search} onChange={(e) => setSearch(e.target.value)} className={`${inputCls} mb-2`} />
              <div className="max-h-56 overflow-y-auto border border-gray-200 rounded-md p-2 grid grid-cols-1 sm:grid-cols-2 gap-1" data-testid="lt-categories">
                {shown.map((c) => (
                  <label key={c.id} className="flex items-center gap-2 text-sm text-gray-700">
                    <input type="checkbox" checked={editing.categoryIds.includes(c.id)} onChange={() => toggle(c.id)} className="h-4 w-4 accent-purple-600" />
                    {c.name}
                    {c.off && <span className="text-xs text-gray-400">(category turned off)</span>}
                  </label>
                ))}
                {!shown.length && <p className="text-xs text-gray-500">No categories match.</p>}
              </div>
            </div>
            <div className="flex justify-end gap-2">
              <CancelButton onClick={() => setEditing(null)} />
              <SubmitButton isLoading={saving} mode={editing.id ? 'edit' : 'create'} />
            </div>
          </form>
        )}
      </Modal>
    </div>
  );
}

// Customer form: the licence rows (type, number, expiry). `value` / `onChange` hold the list; saved by the
// form after the customer (PUT /customers/:id/licences). Read-only without the right.
export function CustomerLicencesEditor({ value, onChange, editable, errors = {} }) {
  const { can } = useAuth();
  const [types, setTypes] = useState([]);
  // "+ New type" right here (Settings editors: the same people who manage Settings → Licence Types).
  const [newType, setNewType] = useState(null); // null = closed, else the name being typed
  const [addingType, setAddingType] = useState(false);
  useEffect(() => {
    api.get('/licence-types').then((r) => setTypes(r.data)).catch(() => setTypes([]));
  }, []);
  const rows = value || [];
  // what is typed while "+ New type" is saving must not be lost when the new type is put on a row
  const latest = useRef(rows);
  latest.current = rows;
  const set = (i, patch) => onChange(rows.map((r, k) => (k === i ? { ...r, ...patch } : r)));
  if (!editable) {
    return rows.length ? <LicenceChips licences={rows} /> : <p className="text-sm text-gray-500">No licences on file.</p>;
  }
  const bad = (i, field) => (errors?.[i]?.[field] ? 'border-red-500 ring-1 ring-red-500' : '');
  const addType = async () => {
    if (!newType?.trim()) return;
    setAddingType(true);
    try {
      const r = await api.post('/licence-types', { name: newType.trim() });
      setTypes((ts) => [...ts, r.data].sort((a, b) => a.name.localeCompare(b.name)));
      // The new type goes on the first row still without one, else on a new row.
      const now = latest.current;
      const empty = now.findIndex((x) => !x.licenceTypeId);
      onChange(empty >= 0 ? now.map((x, k) => (k === empty ? { ...x, licenceTypeId: r.data.id } : x))
        : [...now, { licenceTypeId: r.data.id, licenceNumber: '', expiryDate: null }]);
      toast.success(`${r.message}. Link its product categories in Settings → Licence Types.`);
      setNewType(null);
    } catch (e) {
      toast.error(e.message);
    } finally {
      setAddingType(false);
    }
  };
  return (
    <div className="space-y-2" data-testid="customer-licences">
      {rows.map((r, i) => (
        <div key={i} className="border-b border-gray-200 pb-2 last-of-type:border-b-0 sm:border-b-0 sm:pb-0" data-testid={`licence-row-${i + 1}`}>
          <div className="grid grid-cols-1 sm:grid-cols-[1fr_1fr_auto_auto] gap-2 items-center">
            <select aria-label={`Licence type ${i + 1}`} aria-invalid={Boolean(errors?.[i]?.licenceTypeId)} value={r.licenceTypeId || ''}
              onChange={(e) => set(i, { licenceTypeId: e.target.value })} className={`${inputCls} bg-white h-[42px] ${bad(i, 'licenceTypeId')}`}>
              <option value="">Licence type…</option>
              {types.filter((t) => t.status || t.id === r.licenceTypeId).map((t) => <option key={t.id} value={t.id}>{t.name}</option>)}
            </select>
            <input aria-label={`Licence number ${i + 1}`} aria-invalid={Boolean(errors?.[i]?.licenceNumber)} placeholder="Licence number" maxLength={100}
              value={r.licenceNumber || ''} onChange={(e) => set(i, { licenceNumber: e.target.value })} className={`${inputCls} ${bad(i, 'licenceNumber')}`} />
            <DateInput aria-label={`Expiry date ${i + 1}`} aria-invalid={Boolean(errors?.[i]?.expiryDate)} value={r.expiryDate}
              onChange={(v) => set(i, { expiryDate: v || null })} className={`${inputCls} sm:w-44 ${bad(i, 'expiryDate')}`} title="Leave empty if it does not expire" />
            <button type="button" aria-label={`Remove licence ${i + 1}`} onClick={() => onChange(rows.filter((_, k) => k !== i))} className="px-2 py-2 text-sm text-red-700 hover:bg-red-50 rounded-md">Remove</button>
          </div>
          {errors?.[i] && (
            <p className="mt-1 text-xs text-red-600" role="alert">{Object.values(errors[i]).filter(Boolean).join(' · ')}</p>
          )}
        </div>
      ))}
      <div className="flex flex-wrap items-center gap-2">
        <button type="button" onClick={() => onChange([...rows, { licenceTypeId: '', licenceNumber: '', expiryDate: null }])}
          className="px-3 py-1.5 text-sm font-medium text-purple-700 border border-purple-600 rounded-md hover:bg-purple-50">Add licence</button>
        {can('settings', 'edit') && newType === null && (
          <button type="button" onClick={() => setNewType('')} className="px-3 py-1.5 text-sm font-medium text-gray-700 hover:text-purple-700">+ New type</button>
        )}
        {newType !== null && (
          <span className="flex flex-wrap items-center gap-2" data-testid="new-licence-type">
            <input aria-label="New licence type name" placeholder="e.g. Alcohol licence" maxLength={100} autoFocus value={newType}
              onChange={(e) => setNewType(e.target.value)}
              // Enter adds the type; it must not save the whole customer form around it.
              onKeyDown={(e) => { if (e.key === 'Enter') { e.preventDefault(); addType(); } else if (e.key === 'Escape') setNewType(null); }}
              className={`${inputCls} w-56`} />
            <button type="button" disabled={addingType || !newType.trim()} onClick={addType}
              className="px-3 py-1.5 text-sm font-semibold text-white bg-purple-600 hover:bg-gray-950 rounded-md disabled:opacity-60">{addingType ? 'Adding…' : 'Add type'}</button>
            <button type="button" onClick={() => setNewType(null)} className="px-2 py-1.5 text-sm text-gray-600">Cancel</button>
          </span>
        )}
      </div>
      {!types.length && newType === null && <p className="text-xs text-gray-500">No licence types yet: add them in Settings → Licence Types{can('settings', 'edit') ? ' or with + New type' : ''}.</p>}
    </div>
  );
}

// The licences as chips: type, number, Valid / Expires in N days / Expired.
export function LicenceChips({ licences }) {
  if (!licences?.length) return null;
  return (
    <div className="flex flex-wrap gap-2" data-testid="licence-chips">
      {licences.map((l) => (
        <span key={l.id || `${l.licenceTypeId}-${l.licenceNumber}`} className={`inline-flex items-center gap-1 rounded-full border px-2.5 py-0.5 text-xs ${STATE_CLS[l.state] || STATE_CLS.valid}`}>
          <span className="font-semibold">{l.licenceType}</span> #{l.licenceNumber}
          {l.state && (
            <span>
              · {stateLabel(l)}
              {l.expiryDate && (l.state === 'expired' ? ` ${formatDate(l.expiryDate)}` : ` (${l.state === 'valid' ? 'until ' : ''}${formatDate(l.expiryDate)})`)}
            </span>
          )}
        </span>
      ))}
    </div>
  );
}

// New Invoice: as soon as the customer is picked, any licence of theirs that is expired or about to.
export function LicenceNote({ customerId, className = '' }) {
  const [list, setList] = useState([]);
  useEffect(() => {
    setList([]);
    if (!customerId) return undefined;
    let live = true;
    api.get(`/customers/${customerId}/licences`).then((r) => live && setList(r.data)).catch(() => {});
    return () => { live = false; };
  }, [customerId]);
  // one per licence type: the newest licence of that type (a renewed licence hides the old one, as on the dashboard)
  const newest = new Map();
  for (const l of list) {
    if (l.typeActive === false) continue;
    const cur = newest.get(l.licenceTypeId);
    if (!cur || (cur.expiryDate && (!l.expiryDate || l.expiryDate > cur.expiryDate))) newest.set(l.licenceTypeId, l);
  }
  const bad = [...newest.values()].filter((l) => l.state !== 'valid');
  if (!bad.length) return null;
  return (
    <div className={`rounded-md border border-amber-300 bg-amber-50 p-2 text-xs text-amber-900 ${className}`} data-testid="licence-note">
      {bad.map((l) => (
        <p key={l.id}>
          {l.licenceType} #{l.licenceNumber}: {l.state === 'expired' ? `expired ${formatDate(l.expiryDate)}` : `${expiresIn(l.daysLeft).toLowerCase()} (${formatDate(l.expiryDate)})`}
        </p>
      ))}
    </div>
  );
}
