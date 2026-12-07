import { useEffect, useState } from 'react';
import { Link, useNavigate } from 'react-router';
import { toast } from 'react-toastify';
import { ArrowRightLeft, Pencil, Power, Star, Trash2, UserPlus } from 'lucide-react';
import { api } from '../api.js';
import { useAuth, useMoney } from '../auth.jsx';
import { CancelButton, ConfirmModal, Field, ListToolbar, Modal, PageHeader, Pagination, Row, SubmitButton, Table, TableState, Toggle, inputCls } from '../components/ui.jsx';
import { useList } from '../components/useList.js';
import { LOCATION_TYPES } from '../components/Locations.jsx';

// Warehouses and shops (Module 8, server routes/locations.js). One is the default: it can't be turned
// off or deleted. A location with any history is turned off instead of deleted.
const EMPTY = {
  code: '', name: '', type: 'shop', addressLine1: '', addressLine2: '', city: '', state: '', postalCode: '', country: 'USA',
  phone: '', email: '', contactPerson: '', managerUserId: '', mapUrl: '', openingHours: '', canSell: true, notes: '', status: true,
};
const selectCls = 'border border-gray-300 rounded-md px-2 py-1.5 text-sm bg-white';

function LocationFormModal({ location, onClose, onSaved }) {
  const [f, setF] = useState(EMPTY);
  const [errors, setErrors] = useState({});
  const [saving, setSaving] = useState(false);
  const [managers, setManagers] = useState([]);
  const editing = Boolean(location?.id);
  // staff tied to a location edit its details only: its type, status, selling and manager are an admin's
  const { ownLocation } = useAuth();
  const tied = Boolean(ownLocation);
  useEffect(() => {
    if (!location) return;
    setErrors({});
    setF(editing ? { ...EMPTY, ...Object.fromEntries(Object.keys(EMPTY).map((k) => [k, location[k] ?? EMPTY[k]])) } : EMPTY);
    if (!tied) api.get('/locations/managers').then((r) => setManagers(r.data)).catch(() => setManagers([]));
  }, [location, editing, tied]);
  if (!location) return null;
  const set = (k) => (e) => setF((x) => ({ ...x, [k]: e.target.value }));
  // Naming a manager does not limit what they see: only a Location Manager tied to this location is.
  const picked = managers.find((u) => u.id === f.managerUserId);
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
      // Left out when unchanged, so a manager who has since been disabled stays on the location.
      if (tied || (editing && (f.managerUserId || '') === (location.managerUserId || ''))) delete body.managerUserId;
      // the rest an admin may have changed since the form opened (server locations.js tiedSchema)
      if (tied) for (const k of ['type', 'status', 'canSell']) delete body[k];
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
            <select id="loc-type" value={f.type} disabled={tied} onChange={(e) => setF((x) => ({ ...x, type: e.target.value, canSell: e.target.value === 'shop' }))} className={`${inputCls} bg-white`}>
              {Object.entries(LOCATION_TYPES).map(([value, label]) => <option key={value} value={value}>{label}</option>)}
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
        {tied ? (
          <p className="text-sm text-gray-700" data-testid="manager-readonly">Manager: <b className="text-gray-950">{location.managerName || 'None'}</b> (an admin assigns managers)</p>
        ) : (
          <Field label="Manager" htmlFor="loc-manager" error={errors.managerUserId}>
            <select id="loc-manager" value={f.managerUserId || ''} onChange={set('managerUserId')} className={`${inputCls} bg-white`}>
              <option value="">No manager</option>
              {managers.map((u) => (
                <option key={u.id} value={u.id}>{u.name}{u.isLocationManager ? ' · Location Manager' : ''}</option>
              ))}
              {editing && location.managerUserId && !managers.some((u) => u.id === location.managerUserId) && (
                <option value={location.managerUserId}>{location.managerName || 'Current manager'} (disabled)</option>
              )}
            </select>
            {picked && picked.locationId !== location.id ? (
              <p className="text-xs text-amber-700 mt-1" data-testid="manager-warning">
                {picked.locationId
                  ? `${picked.name} is tied to ${picked.locationName || 'another location'}, not here.`
                  : `${picked.name} is not tied to a location and sees every location.`}
              </p>
            ) : (
              <p className="text-xs text-gray-500 mt-1">Active users. Their login is tied to a location on the Users screen, or use "Create manager login" in the list.</p>
            )}
          </Field>
        )}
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
              <Toggle name="loc-can-sell" checked={f.canSell} onChange={(v) => setF((x) => ({ ...x, canSell: v }))} disabled={location.isDefault || tied} />
              This warehouse sells (invoices can take stock from it)
            </label>
          )}
          <label className="flex items-center gap-2">
            <Toggle name="loc-status" checked={f.status} onChange={(v) => setF((x) => ({ ...x, status: v }))} disabled={location.isDefault || tied} />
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

// A new user with the Location Manager role, tied to this location and made its manager (one step).
function ManagerLoginModal({ location, onClose, onSaved }) {
  const blank = { firstName: '', lastName: '', username: '', email: '', phone: '', password: '' };
  const [f, setF] = useState(blank);
  const [errors, setErrors] = useState({});
  const [saving, setSaving] = useState(false);
  useEffect(() => {
    setF(blank);
    setErrors({});
  }, [location]); // eslint-disable-line react-hooks/exhaustive-deps
  if (!location) return null;
  const set = (k) => (e) => setF((x) => ({ ...x, [k]: e.target.value }));
  const save = async (e) => {
    e.preventDefault();
    setSaving(true);
    setErrors({});
    try {
      const r = await api.post(`/locations/${location.id}/manager-login`, f);
      toast.success(r.message, { autoClose: 6000 });
      onSaved();
      onClose();
    } catch (err) {
      setErrors(err.errors || {});
      toast.error(err.message);
    } finally {
      setSaving(false);
    }
  };
  const input = (k, label, props = {}) => (
    <Field label={label} htmlFor={`mgr-${k}`} error={errors[k]} required={props.required}>
      <input id={`mgr-${k}`} value={f[k]} onChange={set(k)} className={inputCls} autoComplete="off" {...props} />
    </Field>
  );
  return (
    <Modal isOpen onClose={onClose} title={`Create manager login · ${location.name}`} size="xl">
      <form onSubmit={save} className="space-y-4" data-testid="manager-login-form">
        <p className="text-sm text-gray-600">
          A new user with the Location Manager role, tied to {location.name}, who becomes its manager. They see and transfer only this location's stock, with no invoices, quotations, payments or customers.
        </p>
        <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
          {input('firstName', 'First name', { required: true, maxLength: 100 })}
          {input('lastName', 'Last name', { maxLength: 100 })}
          {input('username', 'Username / Employee code', { required: !f.email, maxLength: 50, pattern: '[A-Za-z0-9._\\-]+', title: 'Letters, numbers, dot, dash or underscore (no spaces)' })}
          {input('email', 'Email (optional)', { type: 'email', maxLength: 200 })}
          {input('phone', 'Phone', { maxLength: 30 })}
          {input('password', 'Password', { required: true, type: 'password', minLength: 10, maxLength: 200, autoComplete: 'new-password' })}
        </div>
        <p className="text-xs text-gray-500">Password: at least 10 characters.</p>
        <div className="flex justify-end gap-2">
          <CancelButton onClick={onClose} />
          <SubmitButton isLoading={saving} mode="create">Create Login</SubmitButton>
        </div>
      </form>
    </Modal>
  );
}

export default function Locations() {
  const { can, seesPrices, ownLocation } = useAuth();
  // staff tied to a location edit their own location's details and nothing else here (server routes/locations.js)
  const admin = !ownLocation;
  const navigate = useNavigate();
  const money = useMoney();
  const list = useList('/locations', 'locations', ['type', 'status']);
  const [editing, setEditing] = useState(null);
  const [deleting, setDeleting] = useState(null);
  const [loginFor, setLoginFor] = useState(null);
  // a location that already has a manager: asked first
  const [replacing, setReplacing] = useState(null);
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
    can('locations', 'edit') && (admin || l.id === ownLocation) && { label: 'Edit', icon: <Pencil size={14} />, onClick: () => setEditing(l) },
    admin && can('locations', 'edit') && !l.isDefault && l.status && l.canSell && { label: 'Make default', icon: <Star size={14} />, onClick: () => act(() => api.post(`/locations/${l.id}/default`)) },
    admin && can('locations', 'edit') && !l.isDefault && {
      label: l.status ? 'Turn off' : 'Turn on', icon: <Power size={14} />, onClick: () => act(() => api.patch(`/locations/${l.id}/status`, { status: !l.status })),
    },
    admin && can('locations', 'edit') && can('users', 'create') && l.status && { label: 'Create manager login', icon: <UserPlus size={14} />, onClick: () => (l.managerUserId ? setReplacing(l) : setLoginFor(l)) },
    can('transfers', 'create') && l.status && { label: 'Transfer from here', icon: <ArrowRightLeft size={14} />, onClick: () => navigate(`/admin/transfers/new?from=${l.id}`) },
    admin && can('locations', 'delete') && !l.isDefault && { label: 'Delete', icon: <Trash2 size={14} />, onClick: () => setDeleting(l) },
  ].filter(Boolean);

  const headers = ['#', 'Code', 'Name', 'Type', 'City', 'Manager', 'Products in stock', 'Units', ...(seesPrices ? ['Stock value'] : []), 'Status', 'Actions'];
  // null: another location's figures, which someone tied to one location does not see
  const figure = (v, show = (x) => x) => (v === null || v === undefined ? '—' : show(v));
  return (
    <div className="space-y-4">
      <PageHeader title="Warehouses & Shops" actionLabel={admin && can('locations', 'create') && 'Add Location'} onAction={() => setEditing({})} />
      <ListToolbar search={list.search} onSearch={list.setSearch} placeholder="Search by name, code or city..." limit={list.limit} onLimit={list.setLimit}>
        <select aria-label="Type" value={list.filter('type')} onChange={(e) => list.setFilter('type', e.target.value)} className={selectCls}>
          <option value="">Stores and warehouses</option>
          <option value="shop">Selling (stores)</option>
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
                <span>{LOCATION_TYPES[l.type]}{l.type === 'warehouse' && l.canSell && <span className="block text-[11px] text-gray-400">sells</span>}</span>,
                l.city || '—',
                l.managerName || '—',
                figure(l.productCount),
                figure(l.unitCount),
                ...(seesPrices ? [figure(l.stockValue, money)] : []),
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
      <ManagerLoginModal location={loginFor} onClose={() => setLoginFor(null)} onSaved={list.reload} />
      <ConfirmModal
        isOpen={Boolean(replacing)}
        onClose={() => setReplacing(null)}
        onConfirm={() => {
          setLoginFor(replacing);
          setReplacing(null);
        }}
        title={`${replacing?.name} already has a manager`}
        message={`${replacing?.managerName || 'The current manager'} manages ${replacing?.name} now. The new login becomes its manager; ${replacing?.managerName || 'the current manager'} keeps their own login and location as they are.`}
        confirmLabel="Create another login"
      />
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
