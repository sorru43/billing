import { HandCoins } from 'lucide-react';
import { useMoney } from '../auth.jsx';
import { ListToolbar, PageHeader, Pagination, Loader } from '../components/ui.jsx';
import { useList } from '../components/useList.js';
import { ChequeTable, useChequeActions } from '../components/VendorCheques.jsx';

const filterCls = 'border border-gray-300 rounded-md px-3 py-2 bg-white text-gray-950 text-sm focus:outline-none focus:ring-2 focus:ring-purple-600';

// Vendor Cheques: the cheques we gave vendors across all of them, soonest cheque date first (role
// permission "Payment clearance"). By default the ones that have not cleared; "Can be deposited today"
// is the list behind the reminder.
export default function VendorCheques() {
  const money = useMoney();
  const list = useList('/vendor-cheques', 'cheques', ['status', 'due']);
  const { actionsFor, modal } = useChequeActions(list.reload);
  const { totalAmount = 0, dueToday } = list.meta;
  const due = list.filter('due') === '1';

  return (
    <div className="space-y-4">
      <PageHeader title="Vendor Cheques" />
      <div className="flex flex-wrap items-center gap-3 bg-amber-50 border border-amber-200 rounded-lg px-4 py-3" data-testid="vendor-cheques-total">
        <HandCoins size={20} className="text-amber-700" />
        <div>
          <p className="text-sm text-amber-900">
            Shown: <b className="text-lg">{money(totalAmount)}</b>{' '}
            <span className="text-xs">({list.pagination.total} {list.pagination.total === 1 ? 'cheque' : 'cheques'})</span>
          </p>
          <p className="text-xs text-amber-800">
            A cheque counts as paid to the vendor from the day it is given. Mark it cleared when it leaves our account, or bounced if the bank returns it.
          </p>
        </div>
        {dueToday?.count > 0 && (
          <button
            type="button"
            onClick={() => list.setFilter('due', due ? '' : '1')}
            aria-pressed={due}
            className={`ml-auto px-3 py-2 text-sm font-semibold rounded-md cursor-pointer border ${due ? 'bg-amber-600 border-amber-600 text-white' : 'bg-white border-amber-300 text-amber-900 hover:bg-amber-100'}`}
          >
            Can be deposited today: {dueToday.count} · {money(dueToday.amount)}
          </button>
        )}
      </div>
      <ListToolbar search={list.search} onSearch={list.setSearch} placeholder="Search vendor, cheque #, payment..." limit={list.limit} onLimit={list.setLimit}>
        <select value={list.filter('status')} onChange={(e) => list.setFilter('status', e.target.value)} className={filterCls} aria-label="Cheque status">
          <option value="">Not cleared yet</option>
          <option value="pending">Pending</option>
          <option value="deposited">Deposited</option>
          <option value="cleared">Cleared</option>
          <option value="bounced">Bounced</option>
          <option value="cancelled">Cancelled</option>
          <option value="all">All cheques</option>
        </select>
      </ListToolbar>
      <div className="overflow-x-auto border border-gray-200 rounded-md bg-white">
        {list.loading ? <Loader className="h-32" /> : <ChequeTable cheques={list.rows} showVendor actionsFor={actionsFor} emptyText="No cheques here." />}
      </div>
      <Pagination pagination={list.pagination} onPage={list.setPage} />
      {modal}
    </div>
  );
}
