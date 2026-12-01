import { Link, useNavigate } from 'react-router';
import { toast } from 'react-toastify';
import { Copy, Eye, Pencil, Trash2 } from 'lucide-react';
import { api } from '../api.js';
import { useAuth, useMoney, formatDate } from '../auth.jsx';
import { Avatar, ListToolbar, PageHeader, Pagination, Row, Table, TableState } from '../components/ui.jsx';
import { useList } from '../components/useList.js';

// Quotations (Module 6, server routes/quotations.js): made like an invoice, they change no stock or balance.
export const QUOTE_STATUS = {
  draft: { label: 'Draft', cls: 'bg-gray-100 text-gray-700' },
  sent: { label: 'Sent', cls: 'bg-blue-100 text-blue-800' },
  approved: { label: 'Approved', cls: 'bg-green-100 text-green-800' },
  rejected: { label: 'Rejected', cls: 'bg-red-100 text-red-700' },
  expired: { label: 'Expired', cls: 'bg-amber-100 text-amber-800' },
  converted: { label: 'Converted', cls: 'bg-purple-100 text-purple-800' },
};
export const OPEN_QUOTE = ['draft', 'sent'];

export function QuoteStatusBadge({ status }) {
  const s = QUOTE_STATUS[status] || { label: status, cls: 'bg-gray-100 text-gray-700' };
  return <span className={`inline-flex items-center px-2 py-1 rounded-sm text-xs font-medium ${s.cls}`} data-testid="quote-status">{s.label}</span>;
}

export default function Quotations() {
  const navigate = useNavigate();
  const { can } = useAuth();
  const money = useMoney();
  const list = useList('/quotations', 'quotations', ['status', 'from', 'to']);
  const tabs = [{ value: '', label: 'All' }, ...Object.entries(QUOTE_STATUS).map(([value, s]) => ({ value, label: s.label }))];

  const duplicate = async (q) => {
    try {
      const r = await api.post(`/quotations/${q.id}/duplicate`);
      toast.success(r.message);
      navigate(`/admin/quotations/view/${r.data.id}`);
    } catch (e) {
      toast.error(e.message);
    }
  };
  const remove = async (q) => {
    if (!window.confirm(`Delete quotation ${q.quoteNumber}? This can't be undone.`)) return;
    try {
      const r = await api.del(`/quotations/${q.id}`);
      toast.success(r.message);
      list.reload();
    } catch (e) {
      toast.error(e.message);
    }
  };

  const actions = (q) => [
    { label: 'View', icon: <Eye size={14} />, onClick: () => navigate(`/admin/quotations/view/${q.id}`) },
    can('quotations', 'edit') && OPEN_QUOTE.includes(q.status) && { label: 'Edit', icon: <Pencil size={14} />, onClick: () => navigate(`/admin/quotations/edit/${q.id}`) },
    can('quotations', 'create') && { label: 'Duplicate', icon: <Copy size={14} />, onClick: () => duplicate(q) },
    can('quotations', 'delete') && q.status !== 'converted' && { label: 'Delete', icon: <Trash2 size={14} className="text-red-500" />, onClick: () => remove(q) },
  ].filter(Boolean);

  const headers = ['#', 'Quotation', 'Date', 'Customer', 'Total', 'Valid until', 'Status', 'Created by', 'Actions'];
  return (
    <div className="space-y-4">
      <PageHeader title="Quotations" actionLabel={can('quotations', 'create') && 'New Quotation'} onAction={() => navigate('/admin/quotations/create')} />
      <ListToolbar search={list.search} onSearch={list.setSearch} placeholder="Search by quotation, customer or invoice..." limit={list.limit} onLimit={list.setLimit}>
        <div className="flex flex-wrap items-center gap-2">
          <div className="inline-flex max-w-full rounded-md border border-gray-300 overflow-x-auto self-start" role="tablist" aria-label="Quotation status">
            {tabs.map((tab) => (
              <button
                key={tab.value}
                type="button"
                role="tab"
                aria-selected={list.filter('status') === tab.value}
                onClick={() => list.setFilter('status', tab.value)}
                className={`px-3 py-2 text-sm font-semibold whitespace-nowrap cursor-pointer ${list.filter('status') === tab.value ? 'bg-purple-600 text-white' : 'bg-white text-gray-700 hover:bg-gray-100'}`}
              >
                {tab.label}
              </button>
            ))}
          </div>
          <label className="flex items-center gap-1 text-xs text-gray-600">
            From
            <input type="date" aria-label="From date" value={list.filter('from')} onChange={(e) => list.setFilter('from', e.target.value)} className="border border-gray-300 rounded-md px-2 py-1.5 text-sm" />
          </label>
          <label className="flex items-center gap-1 text-xs text-gray-600">
            To
            <input type="date" aria-label="To date" value={list.filter('to')} onChange={(e) => list.setFilter('to', e.target.value)} className="border border-gray-300 rounded-md px-2 py-1.5 text-sm" />
          </label>
        </div>
      </ListToolbar>
      <Table headers={headers}>
        {!list.loading &&
          list.rows.map((q, i) => (
            <Row
              key={q.id}
              index={(list.pagination.page - 1) * list.pagination.limit + i + 1}
              row={q}
              columns={[
                <Link to={`/admin/quotations/view/${q.id}`} className="text-purple-600 font-semibold">{q.quoteNumber}</Link>,
                formatDate(q.quoteDate),
                <Avatar name={q.customerName} sub={q.customerEmail} />,
                <span className="text-gray-950">{money(q.total)}</span>,
                q.validUntil ? formatDate(q.validUntil) : <span className="text-gray-400">No expiry</span>,
                <span className="flex flex-col items-start gap-1">
                  <QuoteStatusBadge status={q.status} />
                  {q.convertedInvoiceNumber && (q.convertedInvoiceGone ? (
                    <span className="text-[11px] text-gray-500">{q.convertedInvoiceNumber} (no longer in the app)</span>
                  ) : (
                    <Link to={`/admin/invoices/view/${q.convertedInvoiceId}`} className="text-[11px] text-purple-700 underline">{q.convertedInvoiceNumber}</Link>
                  ))}
                </span>,
                <span className="text-gray-600">{q.createdByName || '—'}</span>,
              ]}
              actions={actions(q)}
            />
          ))}
        <TableState loading={list.loading} empty={!list.rows.length} colSpan={headers.length} emptyText="No quotations found" />
      </Table>
      <Pagination pagination={list.pagination} onPage={list.setPage} />
    </div>
  );
}
