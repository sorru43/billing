import { useCallback, useEffect, useState } from 'react';
import { Link, useNavigate } from 'react-router';
import { toast } from 'react-toastify';
import { Ban, Check, CircleCheckBig, Eye, KeyRound, Lock, Mail, Trash2, Undo2, X } from 'lucide-react';
import { api } from '../api.js';
import { RuleApprovalRequests } from '../components/SalesRules.jsx';
import { confirmUnpaidInvoice, localToday } from '../unpaid.js';
import { useAuth, useMoney, formatDate } from '../auth.jsx';
import { Avatar, ListToolbar, PageHeader, Pagination, Row, StatusBadge, Table, TableState } from '../components/ui.jsx';
import { useList } from '../components/useList.js';
import EmailInvoiceModal from './EmailInvoiceModal.jsx';
import MarkPaidModal from '../components/MarkPaidModal.jsx';
import { InvoicePaymentBadge } from '../components/PaymentMethods.jsx';
import { useI18n } from '../i18n.jsx';
import { CancelInvoiceModal, useCancelWindows } from '../components/CancelInvoice.jsx';
import { NarrowSearch, SearchFirst, searchTooShort } from '../components/SearchFirst.jsx';

const ACCESS_NOTE = { requested: 'Access requested', declined: 'Request declined' };

// Admin only: cashiers asking to open a locked invoice again.
function AccessRequests({ onChange }) {
  const money = useMoney();
  const [requests, setRequests] = useState([]);
  const [busy, setBusy] = useState('');
  const load = useCallback(() => {
    api.get('/invoices/access-requests').then((r) => setRequests(r.data)).catch(() => setRequests([]));
  }, []);
  useEffect(load, [load]);

  const decide = async (req, approve) => {
    setBusy(`${req.invoiceId}:${req.userId}`);
    try {
      const r = await api.post(`/invoices/${req.invoiceId}/access/${req.userId}`, { approve });
      toast.success(`${r.message}: ${req.invoiceNumber} for ${req.userName}`);
      load();
      onChange();
    } catch (e) {
      toast.error(e.message);
      load();
    } finally {
      setBusy('');
    }
  };

  if (!requests.length) return null;
  return (
    <div className="bg-amber-50 border border-amber-200 rounded-lg p-3">
      <h2 className="text-sm font-bold text-amber-900 flex items-center gap-1.5 mb-2">
        <KeyRound size={15} /> Invoice access requests ({requests.length})
      </h2>
      <p className="text-xs text-amber-800 mb-2">
        Approving lets that cashier open the invoice again until they print it, or for 30 minutes.
      </p>
      <div className="divide-y divide-amber-200">
        {requests.map((r) => {
          const key = `${r.invoiceId}:${r.userId}`;
          return (
            <div key={key} className="flex flex-wrap items-center justify-between gap-2 py-2 text-sm">
              <div>
                <span className="font-semibold text-gray-950">{r.userName}</span>
                <span className="text-gray-600"> wants to open </span>
                <Link to={`/admin/invoices/view/${r.invoiceId}`} className="text-purple-600 font-semibold">{r.invoiceNumber}</Link>
                <span className="text-gray-600"> · {r.customerName} · {money(r.total)} · </span>
                <span className="text-gray-500 text-xs">{new Date(r.requestedAt).toLocaleString()}</span>
              </div>
              <div className="flex gap-2">
                <button
                  type="button"
                  disabled={busy === key}
                  onClick={() => decide(r, true)}
                  className="flex items-center gap-1 px-3 py-1 rounded-md bg-emerald-600 hover:bg-emerald-700 text-white text-xs font-semibold cursor-pointer disabled:opacity-50"
                >
                  <Check size={14} /> Approve
                </button>
                <button
                  type="button"
                  disabled={busy === key}
                  onClick={() => decide(r, false)}
                  className="flex items-center gap-1 px-3 py-1 rounded-md border border-gray-300 bg-white hover:bg-gray-100 text-gray-700 text-xs font-semibold cursor-pointer disabled:opacity-50"
                >
                  <X size={14} /> Decline
                </button>
              </div>
            </div>
          );
        })}
      </div>
    </div>
  );
}

export default function Invoices() {
  const navigate = useNavigate();
  const { can, user, ownLocation } = useAuth();
  // staff tied to a location delete only invoices sold there (the server refuses the rest)
  const madeElsewhere = (inv) => Boolean(ownLocation && inv.locationId !== ownLocation);
  const money = useMoney();
  const { t } = useI18n();
  const list = useList('/invoices', 'invoices', ['status']);
  // Rights per status (Role Permissions: Unpaid / Paid invoices). Part-paid counts as unpaid.
  const slugOf = (status) => (status === 'paid' ? 'invoices_paid' : 'invoices_unpaid');
  const tabs = [
    can('invoices_unpaid') && can('invoices_paid') && { value: '', label: t('inv.tab_all', 'All') },
    can('invoices_unpaid') && { value: 'unpaid', label: t('status.unpaid', 'Unpaid') },
    can('invoices_unpaid') && { value: 'partial', label: t('status.partial', 'Partial') },
    can('invoices_paid') && { value: 'paid', label: t('status.paid', 'Paid') },
    // saved below the minimum price, waiting for an approver
    can('invoices_unpaid') && { value: 'pending_approval', label: 'Pending approval' },
    // kept for the record; they were unpaid when cancelled
    can('invoices_unpaid') && { value: 'cancelled', label: t('status.cancelled', 'Cancelled') },
    // cheques / wires not cleared yet
    { value: 'pending', label: t('pay.has_pending', 'Has pending payment') },
  ].filter(Boolean);
  const [emailing, setEmailing] = useState(null);
  const [payingInvoice, setPayingInvoice] = useState(null);
  const [cancelling, setCancelling] = useState(null);
  const mayCancel = useCancelWindows(list.rows);

  const isAdmin = user?.user_type === 1;
  // without "See full invoice and customer lists" nothing is listed until enough is typed
  const searchFirst = !can('full_lists') && searchTooShort(list.search);

  const setStatus = async (inv, status) => {
    if (status === 'unpaid' && !confirmUnpaidInvoice(inv.invoiceNumber)) return;
    try {
      const r = await api.patch(`/invoices/${inv.id}/status`, { status, paymentDate: localToday() });
      toast.success(r.message || `Invoice marked ${status}`, { autoClose: 6000 });
      list.reload();
    } catch (e) {
      toast.error(e.message);
    }
  };

  const deleteInvoice = async (inv) => {
    if (!window.confirm(`Delete invoice ${inv.invoiceNumber}? The invoice will be removed from active invoices, but its sale value will remain permanently recorded and saved in Reports.`)) {
      return;
    }
    try {
      await api.del(`/invoices/${inv.id}`);
      toast.success(`Invoice ${inv.invoiceNumber} deleted. Sale value preserved in Reports.`);
      list.reload();
    } catch (e) {
      toast.error(e.message);
    }
  };

  const requestAccess = async (inv) => {
    try {
      const r = await api.post(`/invoices/${inv.id}/access-request`);
      toast.success(r.message);
      list.reload();
    } catch (e) {
      toast.error(e.message);
    }
  };

  // A cancelled invoice is only looked at. Delete is for paid invoices; an unpaid one made by mistake is
  // cancelled while its 5 minutes last (the server says for which, and refuses the rest).
  const actions = (inv) => {
    if (inv.locked) {
      return [{ label: inv.accessRequest === 'requested' ? 'Ask again' : 'Request access', icon: <KeyRound size={14} />, onClick: () => requestAccess(inv) }];
    }
    const view = { label: 'View', icon: <Eye size={14} />, onClick: () => navigate(`/admin/invoices/view/${inv.id}`) };
    if (inv.status === 'cancelled' || inv.status === 'pending_approval') return [view];
    return [
      view,
      can('invoice_email') && { label: 'Email to Customer', icon: <Mail size={14} />, onClick: () => setEmailing(inv) },
      can(slugOf(inv.status), 'edit') &&
        (inv.status === 'paid'
          ? (isAdmin && { label: 'Mark Unpaid (Admin)', icon: <Undo2 size={14} />, onClick: () => setStatus(inv, 'unpaid') })
          : { label: 'Mark Paid', icon: <CircleCheckBig size={14} />, onClick: () => setPayingInvoice(inv) }),
      mayCancel(inv) && { label: 'Cancel invoice', icon: <Ban size={14} className="text-red-500" />, onClick: () => setCancelling(inv) },
      inv.status === 'paid' && can('invoices_paid', 'delete') && !madeElsewhere(inv) && {
        label: 'Delete Invoice',
        icon: <Trash2 size={14} className="text-red-500" />,
        onClick: () => deleteInvoice(inv),
      },
    ].filter(Boolean);
  };

  const headers = ['#', 'Invoice ID', 'Customer', 'Amount', 'Status', 'Created On', 'Actions'];
  return (
    <div className="space-y-4">
      <PageHeader title="Invoices" actionLabel={can('invoices', 'create') && 'New Invoice'} onAction={() => navigate('/admin/invoices/create-invoice')} />
      {isAdmin && <AccessRequests onChange={list.reload} />}
      {isAdmin && <RuleApprovalRequests />}
      {!can('invoice_history') && (
        <p className="text-xs text-gray-500 flex items-center gap-1">
          <Lock size={12} /> Invoices lock after you print, download or email them (or 30 minutes after saving). Use Request access to open one again.
        </p>
      )}
      <ListToolbar search={list.search} onSearch={list.setSearch} placeholder="Search by invoice ID or customer..." limit={list.limit} onLimit={list.setLimit}>
        {tabs.length > 1 && (
          <div className="inline-flex max-w-full rounded-md border border-gray-300 overflow-x-auto self-start" role="tablist" aria-label="Invoice status">
            {tabs.map((tab) => (
              <button
                key={tab.value}
                type="button"
                role="tab"
                aria-selected={list.filter('status') === tab.value}
                onClick={() => list.setFilter('status', tab.value)}
                className={`px-3 sm:px-4 py-2 text-sm font-semibold whitespace-nowrap cursor-pointer ${list.filter('status') === tab.value ? 'bg-purple-600 text-white' : 'bg-white text-gray-700 hover:bg-gray-100'}`}
              >
                {tab.label}
              </button>
            ))}
          </div>
        )}
      </ListToolbar>
      {searchFirst && <SearchFirst what="an invoice" by="the invoice number or the customer's name, phone or address" />}
      {!searchFirst && (
        <>
          <Table headers={headers}>
            {!list.loading &&
              list.rows.map((inv, i) => (
                <Row
                  key={inv.id}
                  index={(list.pagination.page - 1) * list.pagination.limit + i + 1}
                  row={inv}
                  columns={
                    inv.locked
                      ? [
                          <span className="font-semibold text-gray-700 flex items-center gap-1">
                            <Lock size={12} className="text-gray-400" /> {inv.invoiceNumber}
                          </span>,
                          <Avatar name={inv.customerName} />,
                          <span className="text-gray-400">—</span>,
                          <span>
                            <span className="inline-flex items-center gap-1 px-2 py-1 rounded-sm text-xs font-medium bg-gray-100 text-gray-600">
                              <Lock size={11} /> Locked
                            </span>
                            {ACCESS_NOTE[inv.accessRequest] && (
                              <span className={`block text-[11px] mt-0.5 ${inv.accessRequest === 'declined' ? 'text-red-600' : 'text-amber-700'}`}>
                                {ACCESS_NOTE[inv.accessRequest]}
                              </span>
                            )}
                          </span>,
                          formatDate(inv.createdAt),
                        ]
                      : [
                          <Link to={`/admin/invoices/view/${inv.id}`} className="text-purple-600 font-semibold">
                            {inv.invoiceNumber}
                          </Link>,
                          <Avatar name={inv.customerName} sub={inv.customerEmail} />,
                          <span className="text-gray-950">{money(inv.total)}</span>,
                          <span className="flex flex-col items-start gap-1">
                            <StatusBadge status={inv.status} />
                            <InvoicePaymentBadge inv={inv} />
                          </span>,
                          formatDate(inv.createdAt),
                        ]
                  }
                  actions={actions(inv)}
                />
              ))}
            <TableState loading={list.loading} empty={!list.rows.length} colSpan={headers.length} emptyText="No records found" />
          </Table>
          <NarrowSearch show={list.meta.narrow} />
          <Pagination pagination={list.pagination} onPage={list.setPage} />
        </>
      )}
      <EmailInvoiceModal invoice={emailing} onClose={() => setEmailing(null)} />
      <CancelInvoiceModal invoice={cancelling} onClose={() => setCancelling(null)} onDone={list.reload} />
      <MarkPaidModal
        isOpen={Boolean(payingInvoice)}
        invoice={payingInvoice}
        onClose={() => setPayingInvoice(null)}
        onDone={list.reload}
      />
    </div>
  );
}
