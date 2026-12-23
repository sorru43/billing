import { Link } from 'react-router';
import { ArrowLeft, RefreshCw } from 'lucide-react';
import { ListToolbar, PageHeader, Pagination, Row, Table, TableState } from '../components/ui.jsx';
import { useList } from '../components/useList.js';

const STATUS = {
  pending: ['Waiting', 'bg-amber-50 text-amber-800'],
  sending: ['Sending', 'bg-amber-50 text-amber-800'],
  sent: ['Sent', 'bg-green-50 text-green-800'],
  skipped: ['Not sent', 'bg-gray-100 text-gray-700'],
  failed: ['Failed', 'bg-red-50 text-red-700'],
};
const when = (t) => (t ? new Date(t).toLocaleString([], { day: 'numeric', month: 'short', hour: '2-digit', minute: '2-digit' }) : '');
const HEADERS = ['#', 'Status', 'Customer', 'To', 'Subject', 'Time', 'Note'];

// Settings → Email → View customer emails: the automatic customer emails, newest first.
export default function CustomerEmails() {
  const list = useList('/settings/email/log', 'emails');
  return (
    <div className="space-y-4" data-testid="email-log">
      <Link to="/admin/settings/company-settings" className="inline-flex items-center gap-1 text-sm text-purple-700 hover:underline">
        <ArrowLeft size={14} /> Back to Settings
      </Link>
      <PageHeader title="Customer Emails">
        <button type="button" onClick={list.reload} className="inline-flex items-center gap-1.5 rounded-md border border-gray-300 bg-white px-3 py-1.5 text-sm text-gray-700 hover:bg-gray-50">
          <RefreshCw size={14} /> Refresh
        </button>
      </PageHeader>
      <ListToolbar search={list.search} onSearch={list.setSearch} placeholder="Search customer, address or subject..." limit={list.limit} onLimit={list.setLimit} />
      <Table headers={HEADERS}>
        {!list.loading && list.rows.map((e, i) => {
          const [label, cls] = STATUS[e.status] || [e.status, 'bg-gray-100 text-gray-700'];
          return (
            <Row
              key={e.id}
              index={(list.pagination.page - 1) * list.pagination.limit + i + 1}
              row={e}
              columns={[
                <span className={`inline-block px-2 py-0.5 rounded text-xs font-medium whitespace-nowrap ${cls}`}>{label}</span>,
                <span className="text-gray-950">{e.customerName}</span>,
                <span className="break-all">{e.to}</span>,
                e.subject,
                <span className="whitespace-nowrap">{e.status === 'pending' ? `Goes ${when(e.sendAfter)}` : when(e.sentAt || e.queuedAt)}</span>,
                e.note,
              ]}
            />
          );
        })}
        <TableState loading={list.loading} empty={!list.rows.length} colSpan={HEADERS.length} emptyText="No customer emails yet." />
      </Table>
      <Pagination pagination={list.pagination} onPage={list.setPage} />
    </div>
  );
}
