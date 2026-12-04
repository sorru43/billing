import { useCallback, useEffect, useState } from 'react';
import { Link, useNavigate, useParams } from 'react-router';
import { toast } from 'react-toastify';
import { ArrowLeft, ArrowRight, Ban, Eye, FileDown } from 'lucide-react';
import { api } from '../api.js';
import { useAuth, formatDate } from '../auth.jsx';
import { CancelButton, DateInput, Field, ListToolbar, Loader, Modal, PageHeader, Pagination, Row, SubmitButton, Table, TableState, inputCls } from '../components/ui.jsx';
import { useList } from '../components/useList.js';
import { useLocationOptions } from '../components/Locations.jsx';

// Stock transfer history and one transfer (server routes/transfers.js). Cancelling is admin only.
const selectCls = 'border border-gray-300 rounded-md px-2 py-1.5 text-sm bg-white';
const btn = 'flex items-center gap-1 px-3 py-2 text-sm font-medium rounded-md cursor-pointer';
const when = (d) => new Date(d).toLocaleString('en-GB', { day: '2-digit', month: 'short', year: 'numeric', hour: '2-digit', minute: '2-digit' });

function TransferStatus({ status }) {
  return (
    <span data-testid="transfer-status" className={`inline-flex px-2 py-0.5 rounded-sm text-xs font-medium ${status === 'cancelled' ? 'bg-gray-100 text-gray-500' : 'bg-green-100 text-green-800'}`}>
      {status === 'cancelled' ? 'Cancelled' : 'Completed'}
    </span>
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
      <ListToolbar search={list.search} onSearch={list.setSearch} placeholder="Search by transfer #, product or notes..." limit={list.limit} onLimit={list.setLimit}>
        {locSelect('from', 'From', 'From anywhere')}
        {locSelect('to', 'To', 'To anywhere')}
        <select aria-label="Status" value={list.filter('status')} onChange={(e) => list.setFilter('status', e.target.value)} className={selectCls}>
          <option value="">Completed and cancelled</option>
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
                <TransferStatus status={t.status} />,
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
  const [saving, setSaving] = useState(false);
  if (!transfer) return null;
  const submit = async (e) => {
    e.preventDefault();
    setSaving(true);
    try {
      const r = await api.post(`/transfers/${transfer.id}/cancel`, { reason });
      toast.success(r.message);
      onDone();
      onClose();
    } catch (err) {
      toast.error(err.message, { autoClose: 8000 });
    } finally {
      setSaving(false);
    }
  };
  return (
    <Modal isOpen onClose={onClose} title={`Cancel ${transfer.transferNumber}`} size="md">
      <form onSubmit={submit} className="space-y-3">
        <p className="text-sm text-gray-600">
          The {transfer.totalQty} unit{transfer.totalQty === 1 ? '' : 's'} go back from {transfer.toName} to {transfer.fromName}. This only works while they are all still at {transfer.toName}.
        </p>
        <Field label="Reason" htmlFor="trf-cancel-reason">
          <input id="trf-cancel-reason" maxLength={500} value={reason} onChange={(e) => setReason(e.target.value)} className={inputCls} placeholder="e.g. sent to the wrong shop" />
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
  const { user } = useAuth();
  const [t, setT] = useState(null);
  const [error, setError] = useState('');
  const [cancelling, setCancelling] = useState(false);
  const load = useCallback(() => {
    api.get(`/transfers/${id}`).then((r) => setT(r.data)).catch((e) => setError(e.message));
  }, [id]);
  useEffect(load, [load]);
  if (error) return <p className="p-6 text-center text-red-600 font-semibold">{error} · <Link to="/admin/transfers" className="text-purple-600">Back</Link></p>;
  if (!t) return <Loader className="h-64" />;
  return (
    <div className="space-y-4 max-w-5xl">
      <div className="flex flex-wrap justify-between gap-2">
        <button onClick={() => navigate('/admin/transfers')} className={`${btn} text-gray-600 hover:bg-gray-100`}><ArrowLeft size={16} /> Transfers</button>
        <div className="flex gap-2">
          {user?.user_type === 1 && t.status === 'completed' && (
            <button onClick={() => setCancelling(true)} className={`${btn} border border-red-300 text-red-700 hover:bg-red-50`}><Ban size={16} /> Cancel Transfer</button>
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
            <TransferStatus status={t.status} />
            <p>Made by {t.createdByName || '—'} · {when(t.createdAt)}</p>
            {t.status === 'cancelled' && (
              <p className="text-red-700" data-testid="transfer-cancelled">
                Cancelled by {t.cancelledByName || '—'} · {when(t.cancelledAt)}{t.cancelReason ? ` · ${t.cancelReason}` : ''}
              </p>
            )}
          </div>
        </div>
        <table className="w-full">
          <thead>
            <tr className="bg-gray-50 text-left text-xs font-semibold text-gray-600 uppercase">
              <th className="px-3 py-2 w-10">#</th>
              <th className="px-3 py-2">Item</th>
              <th className="px-3 py-2">Barcode</th>
              <th className="px-3 py-2">Category</th>
              <th className="px-3 py-2 text-right">Qty</th>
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
              </tr>
            ))}
          </tbody>
        </table>
        {t.notes && <p className="text-sm text-gray-600"><b>Notes:</b> {t.notes}</p>}
      </div>
      {cancelling && <CancelTransferModal transfer={t} onClose={() => setCancelling(false)} onDone={load} />}
    </div>
  );
}
