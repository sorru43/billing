import { useEffect, useState } from 'react';
import { Link, useNavigate } from 'react-router';
import { toast } from 'react-toastify';
import { ArrowRightLeft, Pencil, Power, Star, Trash2 } from 'lucide-react';
import { api } from '../api.js';
import { useAuth, useMoney } from '../auth.jsx';
import { CancelButton, ConfirmModal, Field, ListToolbar, Modal, PageHeader, Pagination, Row, SubmitButton, Table, TableState, Toggle, inputCls } from '../components/ui.jsx';
import { useList } from '../components/useList.js';

// Warehouses and shops (Module 8, server routes/locations.js). One is the default: it can't be turned
// off or deleted. A location with any history is turned off instead of deleted.
const EMPTY = {
  code: '', name: '', type: 'shop', addressLine1: '', addressLine2: '', city: '', state: '', postalCode: '', country: 'USA',
  phone: '', email: '', contactPerson: '', mapUrl: '', openingHours: '', canSell: true, notes: '', status: true,
};
const selectCls = 'border border-gray-300 rounded-md px-2 py-1.5 text-sm bg-white';

function LocationFormModal({ location, onClose, onSaved }) {
  const [f, setF] = useState(EMPTY);
  const [errors, setErrors] = useState({});
  const [saving, setSaving] = useState(false);
  const editing = Boolean(location?.id);
  useEffect(() => {
    if (!location) return;
    setErrors({});
    setF(editing ? { ...EMPTY, ...Object.fromEntries(Object.keys(EMPTY).map((k) => [k, location[k] ?? EMPTY[k]])) } : EMPTY);
  }, [location, editing]);
  if (!location) return null;
  const set = (k) => (e) => setF((x) => ({ ...x, [k]: e.target.value }));
  const text = (k, label, props = {}) => (
    <Field label={label} htmlFor={`loc-${k}`} error={errors[k]} required={props.required}>
      <input id={`loc-${k}`} value={f[k]} onChange={set(k)} className={inputCls} {...props} />
    </Field>
  );
  const save = async (e) => {
    e.preventDefault();
    setSaving(true);
    setErrors({});
    try {
      const body = { ...f, canSell: f.type === 'shop' ? true : f.canSell };
      const r = editing ? await api.put(`/locations/${location.id}`, body) : await api.post('/locations', body);
      toast.success(r.message);
      onSaved();
      onClose();
    } catch (err) {
      setErrors(err.errors || {});
      toast.error(err.message);
    } finally {
      setSaving(false);
    }
  };
  return (
    <Modal isOpen onClose={onClose} title={editing ? `Edit ${location.name}` : 'Add Location'} size="3xl">
      <form onSubmit={save} className="space-y-4" data-testid="location-form">
        <div className="grid grid-cols-1 sm:grid-cols-3 gap-3">
          {text('code', 'Code', { required: true, maxLength: 20, placeholder: 'e.g. WH1' })}
          {text('name', 'Name', { required: true, maxLength: 120 })}
          <Field label="Type" htmlFor="loc-type" error={errors.type}>
            <select id="loc-type" value={f.type} onChange={(e) => setF((x) => ({ ...x, type: e.target.value, canSell: e.target.value === 'shop' }))} className={`${inputCls} bg-white`}>
              <option value="shop">Shop</option>
              <option value="warehouse">Warehouse</option>
            </select>
          </Field>
        </div>
        <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
          {text('addressLine1', 'Address', { maxLength: 200 })}
          {text('addressLine2', 'Address line 2', { maxLength: 200 })}
        </div>
        <div className="grid grid-cols-2 sm:grid-cols-4 gap-3">
          {text('city', 'City', { maxLength: 100 })}
          {text('state', 'State', { maxLength: 100 })}
          {text('postalCode', 'ZIP', { maxLength: 20 })}
          {text('country', 'Country', { maxLength: 100 })}
        </div>
        <div className="grid grid-cols-1 sm:grid-cols-3 gap-3">
          {text('phone', 'Phone', { maxLength: 30 })}
          {text('email', 'Email', { type: 'email', maxLength: 200 })}
          {text('contactPerson', 'Contact person', { maxLength: 120 })}
        </div>
        <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
          {text('mapUrl', 'Map link', { maxLength: 500, placeholder: 'https://…' })}
          {text('openingHours', 'Opening hours', { maxLength: 500, placeholder: 'Mon–Sat 9–6' })}
        </div>
        <Field label="Notes" htmlFor="loc-notes" error={errors.notes}>
          <textarea id="loc-notes" rows={2} maxLength={5000} value={f.notes} onChange={set('notes')} className={inputCls} />
        </Field>
        <div className="flex flex-wrap gap-6 text-sm text-gray-700">
          {f.type === 'warehouse' && (
            <label className="flex items-center gap-2">
              <Toggle name="loc-can-sell" checked={f.canSell} onChange={(v) => setF((x) => ({ ...x, canSell: v }))} disabled={location.isDefault} />
              Sells (invoices can take stock from it)
            </label>
          )}
          <label className="flex items-center gap-2">
            <Toggle name="loc-status" checked={f.status} onChange={(v) => setF((x) => ({ ...x, status: v }))} disabled={location.isDefault} />
            Turned on
          </label>
        </div>
        {(errors.canSell || errors.status) && <p className="text-xs text-red-600">{errors.canSell || errors.status}</p>}
        <div className="flex justify-end gap-2">
          <CancelButton onClick={onClose} />
          <SubmitButton isLoading={saving} mode={editing ? 'edit' : 'create'}>{editing ? 'Save' : 'Add Location'}</SubmitButton>
        </div>
      </form>
    </Modal>
  );
}

export default function Locations() {
  const { can } = useAuth();
  const navigate = useNavigate();
  const money = useMoney();
  const list = useList('/locations', 'locations', ['type', 'status']);
  const [editing, setEditing] = useState(null);
  const [deleting, setDeleting] = useState(null);
  const [busy, setBusy] = useState(false);

  const act = async (fn) => {
    try {
      const r = await fn();
      toast.success(r.message);
      list.reload();
    } catch (e) {
      toast.error(e.message);
    }
  };
  const remove = async () => {
    setBusy(true);
    await act(() => api.del(`/locations/${deleting.id}`));
    setBusy(false);
    setDeleting(null);
  };

  const actions = (l) => [
    can('locations', 'edit') && { label: 'Edit', icon: <Pencil size={14} />, onClick: () => setEditing(l) },
    can('locations', 'edit') && !l.isDefault && l.status && l.canSell && { label: 'Make default', icon: <Star size={14} />, onClick: () => act(() => api.post(`/locations/${l.id}/default`)) },
    can('locations', 'edit') && !l.isDefault && {
      label: l.status ? 'Turn off' : 'Turn on', icon: <Power size={14} />, onClick: () => act(() => api.patch(`/locations/${l.id}/status`, { status: !l.status })),
    },
    can('transfers', 'create') && l.status && { label: 'Transfer from here', icon: <ArrowRightLeft size={14} />, onClick: () => navigate(`/admin/transfers/new?from=${l.id}`) },
    can('locations', 'delete') && !l.isDefault && { label: 'Delete', icon: <Trash2 size={14} />, onClick: () => setDeleting(l) },
  ].filter(Boolean);

  const headers = ['#', 'Code', 'Name', 'Type', 'City', 'Products in stock', 'Units', 'Stock value', 'Status', 'Actions'];
  return (
    <div className="space-y-4">
      <PageHeader title="Warehouses & Shops" actionLabel={can('locations', 'create') && 'Add Location'} onAction={() => setEditing({})} />
      <ListToolbar search={list.search} onSearch={list.setSearch} placeholder="Search by name, code or city..." limit={list.limit} onLimit={list.setLimit}>
        <select aria-label="Type" value={list.filter('type')} onChange={(e) => list.setFilter('type', e.target.value)} className={selectCls}>
          <option value="">Shops and warehouses</option>
          <option value="shop">Shops</option>
          <option value="warehouse">Warehouses</option>
        </select>
        <select aria-label="Status" value={list.filter('status')} onChange={(e) => list.setFilter('status', e.target.value)} className={selectCls}>
          <option value="">On and off</option>
          <option value="active">Turned on</option>
          <option value="inactive">Turned off</option>
        </select>
      </ListToolbar>
      <Table headers={headers}>
        {!list.loading &&
          list.rows.map((l, i) => (
            <Row
              key={l.id}
              index={(list.pagination.page - 1) * list.pagination.limit + i + 1}
              row={l}
              columns={[
                <span className="font-semibold text-gray-700">{l.code}</span>,
                <span>
                  <span className="text-gray-950">{l.name}</span>
                  {l.isDefault && <span className="ml-2 px-1.5 py-0.5 rounded-sm text-[11px] bg-purple-100 text-purple-700">Default</span>}
                </span>,
                <span>{l.type === 'shop' ? 'Shop' : 'Warehouse'}{l.type === 'warehouse' && l.canSell && <span className="block text-[11px] text-gray-400">sells</span>}</span>,
                l.city || '—',
                l.productCount,
                l.unitCount,
                money(l.stockValue),
                <span className={`text-xs font-medium ${l.status ? 'text-green-700' : 'text-gray-400'}`}>{l.status ? 'On' : 'Off'}</span>,
              ]}
              actions={actions(l)}
            />
          ))}
        <TableState loading={list.loading} empty={!list.rows.length} colSpan={headers.length} emptyText="No locations match" />
      </Table>
      <Pagination pagination={list.pagination} onPage={list.setPage} />
      {can('transfers') && <p className="text-sm"><Link to="/admin/transfers" className="text-purple-600 font-semibold">Stock transfers →</Link></p>}
      <LocationFormModal location={editing} onClose={() => setEditing(null)} onSaved={list.reload} />
      <ConfirmModal
        isOpen={Boolean(deleting)}
        onClose={() => setDeleting(null)}
        onConfirm={remove}
        isDeleting={busy}
        title={`Delete ${deleting?.name}?`}
        message="Only a location that never held stock, documents, staff or expenses can be deleted. Otherwise turn it off."
        confirmLabel="Delete"
      />
    </div>
  );
}
