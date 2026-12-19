import { useCallback, useEffect, useState } from 'react';
import { Link, useNavigate, useParams } from 'react-router';
import { toast } from 'react-toastify';
import { ArrowLeft, ArrowRight, Ban, Bell, Eye, FileDown, PackageCheck, Pencil, Scale, Send, Trash2 } from 'lucide-react';
import { api } from '../api.js';
import { useAuth, formatDate } from '../auth.jsx';
import { CancelButton, ConfirmModal, DateInput, Field, ListToolbar, Loader, Modal, PageHeader, Pagination, Row, SubmitButton, Table, TableState, inputCls } from '../components/ui.jsx';
import { useList } from '../components/useList.js';
import { useLocationOptions } from '../components/Locations.jsx';
import { ReceiveModal, ResolveModal, TransferStatus } from '../components/TransferSteps.jsx';
import { refreshReminders } from '../components/Reminders.jsx';

// Stock transfer history and one transfer (server routes/transfers.js). Cancelling is admin only.
// A two-step transfer (routes/transferSteps.js) is a draft, then in transit, then received: its page
// offers the next step to whoever may take it.
const selectCls = 'border border-gray-300 rounded-md px-2 py-1.5 text-sm bg-white';
const btn = 'flex items-center gap-1 px-3 py-2 text-sm font-medium rounded-md cursor-pointer';
const when = (d) => new Date(d).toLocaleString('en-GB', { day: '2-digit', month: 'short', year: 'numeric', hour: '2-digit', minute: '2-digit' });

// What waits for this user: stock on its way to their location, short receipts for the admin.
function Notices() {
  const [items, setItems] = useState([]);
  useEffect(() => {
    api.get('/transfers/notifications').then((r) => setItems(r.data.items)).catch(() => setItems([]));
  }, []);
  if (!items.length) return null;
  return (
    <div className="flex flex-wrap gap-2">
      {items.map((x) => (
        <Link key={x.type} to={x.link} data-testid="transfer-notice" className="flex items-center gap-2 px-3 py-2 rounded-md border border-amber-300 bg-amber-50 text-sm font-medium text-amber-900 hover:bg-amber-100">
          <Bell size={15} /> {x.text}
        </Link>
      ))}
    </div>
  );
}

export default function Transfers() {
  const navigate = useNavigate();
  const { can } = useAuth();
  const locations = useLocationOptions();
  const list = useList('/transfers', 'transfers', ['location', 'from', 'to', 'status', 'dateFrom', 'dateTo', 'userId']);
  const [users, setUsers] = useState([]);
  useEffect(() => {
    api.get('/transfers/users').then((r) => setUsers(r.data)).catch(() => setUsers([]));
  }, []);
  const headers = ['#', 'Transfer', 'Date', 'From → To', 'Lines', 'Units', 'By', 'Status', 'Actions'];
  const locSelect = (key, label, all) => (
    <select aria-label={label} value={list.filter(key)} onChange={(e) => list.setFilter(key, e.target.value)} className={selectCls}>
      <option value="">{all}</option>
      {locations.map((l) => <option key={l.id} value={l.id}>{l.name}</option>)}
    </select>
  );
  return (
    <div className="space-y-4">
      <PageHeader title="Stock Transfers" actionLabel={can('transfers', 'create') && 'New Transfer'} onAction={() => navigate('/admin/transfers/new')} />
      <Notices />
      <ListToolbar search={list.search} onSearch={list.setSearch} placeholder="Search by transfer #, product or notes..." scan limit={list.limit} onLimit={list.setLimit}>
        {locSelect('from', 'From', 'From anywhere')}
        {locSelect('to', 'To', 'To anywhere')}
        <select aria-label="Status" value={list.filter('status')} onChange={(e) => list.setFilter('status', e.target.value)} className={selectCls}>
          <option value="">Any status</option>
          <option value="draft">Draft</option>
          <option value="dispatched">In transit</option>
          <option value="received">Received</option>
          <option value="discrepancy">Short receipts to resolve</option>
          <option value="completed">Completed</option>
          <option value="cancelled">Cancelled</option>
        </select>
        <select aria-label="By" value={list.filter('userId')} onChange={(e) => list.setFilter('userId', e.target.value)} className={selectCls}>
          <option value="">By anyone</option>
          {users.map((u) => <option key={u.id} value={u.id}>{u.name || 'Unnamed user'}</option>)}
        </select>
        <DateInput aria-label="From date" value={list.filter('dateFrom')} onChange={(v) => list.setFilter('dateFrom', v)} className={selectCls} />
        <DateInput aria-label="To date" value={list.filter('dateTo')} onChange={(v) => list.setFilter('dateTo', v)} className={selectCls} />
      </ListToolbar>
      <Table headers={headers}>
        {!list.loading &&
          list.rows.map((t, i) => (
            <Row
              key={t.id}
              index={(list.pagination.page - 1) * list.pagination.limit + i + 1}
              row={t}
              columns={[
                <Link to={`/admin/transfers/view/${t.id}`} className="text-purple-600 font-semibold">{t.transferNumber}</Link>,
                <span className="whitespace-nowrap">{formatDate(t.transferDate)}</span>,
                <span className="flex items-center gap-1 text-gray-700">{t.fromName} <ArrowRight size={13} className="text-gray-400" /> {t.toName}</span>,
                t.lineCount,
                <span className="font-semibold text-gray-950">{t.totalQty}</span>,
                t.createdByName || '—',
                <TransferStatus transfer={t} />,
              ]}
              actions={[{ label: 'View', icon: <Eye size={14} />, onClick: () => navigate(`/admin/transfers/view/${t.id}`) }]}
            />
          ))}
        <TableState loading={list.loading} empty={!list.rows.length} colSpan={headers.length} emptyText="No transfers yet" />
      </Table>
      <Pagination pagination={list.pagination} onPage={list.setPage} />
    </div>
  );
}

function CancelTransferModal({ transfer, onClose, onDone }) {
  const [reason, setReason] = useState('');
  const [error, setError] = useState('');
  const [saving, setSaving] = useState(false);
  if (!transfer) return null;
  const submit = async (e) => {
    e.preventDefault();
    setSaving(true);
    try {
      const r = await api.post(`/transfers/${transfer.id}/cancel`, { reason });
      toast.success(r.message);
      refreshReminders();
      onDone();
      onClose();
    } catch (err) {
      setError(err.errors?.reason || '');
      toast.error(err.message, { autoClose: 8000 });
    } finally {
      setSaving(false);
    }
  };
  const inTransit = transfer.status === 'dispatched';
  return (
    <Modal isOpen onClose={onClose} title={`Cancel ${transfer.transferNumber}`} size="md">
      <form onSubmit={submit} className="space-y-3">
        <p className="text-sm text-gray-600">
          {inTransit
            ? `The ${transfer.totalQty} unit${transfer.totalQty === 1 ? '' : 's'} on the way to ${transfer.toName} go back into the stock of ${transfer.fromName}.`
            : `The ${transfer.totalQty} unit${transfer.totalQty === 1 ? '' : 's'} go back from ${transfer.toName} to ${transfer.fromName}. This only works while they are all still at ${transfer.toName}.`}
        </p>
        <Field label="Reason" required={inTransit} htmlFor="trf-cancel-reason" error={error}>
          <input id="trf-cancel-reason" required={inTransit} maxLength={500} value={reason} onChange={(e) => setReason(e.target.value)} className={inputCls} placeholder="e.g. sent to the wrong shop" />
        </Field>
        <div className="flex justify-end gap-2">
          <CancelButton onClick={onClose}>Keep it</CancelButton>
          <SubmitButton isLoading={saving}>Cancel Transfer</SubmitButton>
        </div>
      </form>
    </Modal>
  );
}

export function TransferView() {
  const { id } = useParams();
  const navigate = useNavigate();
  const { user, can, ownLocation } = useAuth();
  const [t, setT] = useState(null);
  const [error, setError] = useState('');
  const [doing, setDoing] = useState(null); // 'cancel' | 'receive' | 'resolve' | 'discard'
  const [busy, setBusy] = useState(false);
  const load = useCallback(() => {
    api.get(`/transfers/${id}`).then((r) => setT(r.data)).catch((e) => setError(e.message));
  }, [id]);
  useEffect(load, [load]);
  if (error) return <p className="p-6 text-center text-red-600 font-semibold">{error} · <Link to="/admin/transfers" className="text-purple-600">Back</Link></p>;
  if (!t) return <Loader className="h-64" />;
  const admin = user?.user_type === 1;
  // staff tied to a location dispatch only from it and receive only at it (the server checks the same)
  const moves = can('transfers', 'create');
  const mayDispatch = moves && (!ownLocation || ownLocation === t.fromLocationId);
  const mayReceive = moves && (!ownLocation || ownLocation === t.toLocationId);
  // a draft is changed or discarded by the sending end, or by whoever made it
  const mayChangeDraft = mayDispatch || (moves && t.createdById === user?.id);
  const dispatch = async () => {
    setBusy(true);
    try {
      const r = await api.post(`/transfers/${t.id}/dispatch`);
      toast.success(r.message, { autoClose: 6000 });
      refreshReminders();
      setT(r.data);
    } catch (e) {
      toast.error(e.message, { autoClose: 8000 });
    } finally {
      setBusy(false);
    }
  };
  const discard = async () => {
    try {
      const r = await api.del(`/transfers/${t.id}`);
      toast.success(r.message);
      navigate('/admin/transfers');
    } catch (e) {
      toast.error(e.message);
      setDoing(null);
    }
  };
  const received = t.status === 'received';
  return (
    <div className="space-y-4 max-w-5xl">
      <div className="flex flex-wrap justify-between gap-2">
        <button onClick={() => navigate('/admin/transfers')} className={`${btn} text-gray-600 hover:bg-gray-100`}><ArrowLeft size={16} /> Transfers</button>
        <div className="flex flex-wrap gap-2">
          {t.status === 'draft' && mayChangeDraft && (
            <>
              <button onClick={() => setDoing('discard')} className={`${btn} border border-gray-300 text-gray-700 hover:bg-gray-50`}><Trash2 size={16} /> Discard</button>
              <button onClick={() => navigate(`/admin/transfers/edit/${t.id}`)} className={`${btn} border border-purple-600 text-purple-700 hover:bg-purple-50`}><Pencil size={16} /> Edit Draft</button>
            </>
          )}
          {t.status === 'draft' && mayDispatch && (
            <button onClick={dispatch} disabled={busy} className={`${btn} bg-purple-600 text-white hover:bg-gray-950 disabled:opacity-60`}><Send size={16} /> Dispatch</button>
          )}
          {t.status === 'dispatched' && mayReceive && (
            <button onClick={() => setDoing('receive')} className={`${btn} bg-purple-600 text-white hover:bg-gray-950`}><PackageCheck size={16} /> Receive</button>
          )}
          {admin && t.discrepancy === 'open' && (
            <button onClick={() => setDoing('resolve')} className={`${btn} bg-purple-600 text-white hover:bg-gray-950`}><Scale size={16} /> Resolve Short Receipt</button>
          )}
          {admin && (t.status === 'completed' || t.status === 'dispatched') && (
            <button onClick={() => setDoing('cancel')} className={`${btn} border border-red-300 text-red-700 hover:bg-red-50`}><Ban size={16} /> Cancel Transfer</button>
          )}
          <a href={`/api/transfers/${t.id}/pdf`} target="_blank" rel="noreferrer" className={`${btn} bg-gray-200 text-gray-700 hover:bg-gray-300`}><FileDown size={16} /> Slip (PDF)</a>
        </div>
      </div>
      <div className="border border-gray-200 rounded-md bg-white p-4 space-y-4">
        <div className="flex flex-wrap justify-between gap-4">
          <div>
            <h1 className="text-2xl font-bold text-gray-950">{t.transferNumber}</h1>
            <p className="text-sm text-gray-700 flex items-center gap-2 mt-1" data-testid="transfer-route">
              <b>{t.fromName}</b> <ArrowRight size={14} className="text-gray-400" /> <b>{t.toName}</b>
            </p>
            <p className="text-sm text-gray-600">{formatDate(t.transferDate)} · {t.totalQty} unit{t.totalQty === 1 ? '' : 's'} on {t.items.length} line{t.items.length === 1 ? '' : 's'}</p>
          </div>
          <div className="text-right text-xs text-gray-500 space-y-1">
            <TransferStatus transfer={t} />
            <p>Made by {t.createdByName || '—'} · {when(t.createdAt)}</p>
            {t.dispatchedAt && <p data-testid="transfer-dispatched">Dispatched by {t.dispatchedByName || '—'} · {when(t.dispatchedAt)}</p>}
            {t.receivedAt && <p data-testid="transfer-received">Received by {t.receivedByName || '—'} · {when(t.receivedAt)}{t.receiveNote ? ` · ${t.receiveNote}` : ''}</p>}
            {t.resolvedAt && (
              <p data-testid="transfer-resolved">
                {t.discrepancy === 'returned' ? `Sent back to ${t.fromName}` : 'Written off'} by {t.resolvedByName || '—'} · {when(t.resolvedAt)} · {t.resolveNote}
              </p>
            )}
            {t.status === 'cancelled' && (
              <p className="text-red-700" data-testid="transfer-cancelled">
                Cancelled by {t.cancelledByName || '—'} · {when(t.cancelledAt)}{t.cancelReason ? ` · ${t.cancelReason}` : ''}
              </p>
            )}
          </div>
        </div>
        {t.status === 'dispatched' && (
          <p className="text-sm text-amber-800 bg-amber-50 border border-amber-200 rounded-md px-3 py-2" data-testid="transfer-in-transit">
            In transit: these units have left {t.fromName} and count at neither location until {t.toName} marks them received.
          </p>
        )}
        {t.status === 'draft' && (
          <p className="text-sm text-gray-600 bg-gray-50 border border-gray-200 rounded-md px-3 py-2" data-testid="transfer-draft">
            A draft: nothing has moved yet. {mayDispatch ? 'Dispatch it when the goods leave.' : `${t.fromName} dispatches it.`}
          </p>
        )}
        <table className="w-full">
          <thead>
            <tr className="bg-gray-50 text-left text-xs font-semibold text-gray-600 uppercase">
              <th className="px-3 py-2 w-10">#</th>
              <th className="px-3 py-2">Item</th>
              <th className="px-3 py-2">Barcode</th>
              <th className="px-3 py-2">Category</th>
              <th className="px-3 py-2 text-right">{received ? 'Sent' : 'Qty'}</th>
              {received && <th className="px-3 py-2 text-right">Received</th>}
            </tr>
          </thead>
          <tbody>
            {t.items.map((it, i) => (
              <tr key={it.productId} className="border-b border-gray-100 text-sm text-gray-700">
                <td className="px-3 py-2">{i + 1}</td>
                <td className="px-3 py-2 text-gray-950">{it.name}</td>
                <td className="px-3 py-2">{it.barcode || '—'}</td>
                <td className="px-3 py-2">{it.category || '—'}</td>
                <td className="px-3 py-2 text-right font-semibold">{it.quantity}</td>
                {received && (
                  <td className={`px-3 py-2 text-right font-semibold ${it.received < it.quantity ? 'text-red-700' : ''}`} data-testid="transfer-line-received">
                    {it.received}{it.received < it.quantity && <span className="font-normal"> ({it.quantity - it.received} short)</span>}
                  </td>
                )}
              </tr>
            ))}
          </tbody>
        </table>
        {t.notes && <p className="text-sm text-gray-600"><b>Notes:</b> {t.notes}</p>}
      </div>
      {doing === 'cancel' && <CancelTransferModal transfer={t} onClose={() => setDoing(null)} onDone={load} />}
      {doing === 'receive' && <ReceiveModal transfer={t} onClose={() => setDoing(null)} onDone={load} />}
      {doing === 'resolve' && <ResolveModal transfer={t} onClose={() => setDoing(null)} onDone={load} />}
      <ConfirmModal isOpen={doing === 'discard'} onClose={() => setDoing(null)} onConfirm={discard} title={`Discard ${t.transferNumber}?`}
        message="The draft is deleted. Nothing has moved, so no stock changes." confirmLabel="Discard" cancelLabel="Keep it" />
    </div>
  );
}
