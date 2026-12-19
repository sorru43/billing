import { useEffect, useState } from 'react';
import { Link } from 'react-router';
import { ArrowRightLeft, Bell, Box, Calendar, CircleAlert, Clock, FileCheck, FolderTree, HandCoins, KeyRound, PackageX, ReceiptText, Truck, Users, Wallet } from 'lucide-react';
import { api } from '../api.js';
import { formatDate, useAuth, useMoney } from '../auth.jsx';
import { useI18n } from '../i18n.jsx';
import { Loader, StatusBadge } from '../components/ui.jsx';
import { ReminderLink } from '../components/Reminders.jsx';

function Stat({ icon, label, value, tone = 'purple' }) {
  const tones = {
    purple: 'bg-purple-50 border border-purple-300 text-purple-600',
    green: 'bg-green-50 border border-green-300 text-green-700',
    blue: 'bg-blue-50 border border-blue-300 text-blue-700',
    yellow: 'bg-yellow-50 border border-yellow-300 text-yellow-700',
    red: 'bg-red-50 border border-red-300 text-red-700',
  };
  return (
    <div className="flex items-center gap-3">
      <div className={`w-10 h-10 rounded-full flex items-center justify-center shrink-0 ${tones[tone]}`}>{icon}</div>
      <div>
        <p className="text-sm text-gray-600">{label}</p>
        <p className="font-bold text-gray-950">{value}</p>
      </div>
    </div>
  );
}

function Card({ title, icon, children }) {
  return (
    <div className="bg-white rounded-xl shadow-sm border border-gray-200 p-4">
      <div className="flex items-center gap-2 mb-4">
        <div className="w-10 h-10 rounded-full flex items-center justify-center bg-gradient-to-br from-purple-600 to-blue-500 text-white">{icon}</div>
        <h2 className="text-lg font-bold text-gray-950">{title}</h2>
      </div>
      <div className="grid grid-cols-2 gap-4">{children}</div>
    </div>
  );
}

// Licences running out soonest first, then the ones already expired. Five at first, "Show all" for the rest.
function LicencesCard({ info }) {
  const [all, setAll] = useState(false);
  const { list, days } = info;
  const total = info.total ?? list.length;
  const expired = info.expired ?? list.filter((l) => l.expired).length;
  const soon = total - expired;
  const shown = all ? list : list.slice(0, 5);
  return (
    <Card title={`Licences expiring in ${days} days`} icon={<CircleAlert size={20} />}>
      <div className="col-span-2 space-y-1 text-sm" data-testid="dash-licences">
        <p className="font-semibold text-gray-950">
          {soon} expiring{expired > 0 && <span className="text-red-700"> · {expired} expired</span>}
        </p>
        {shown.map((l) => (
          <Link key={`${l.customerId}-${l.licenceType}-${l.licenceNumber}`} to={`/admin/customers/${l.customerId}`}
            className="flex justify-between gap-2 text-xs text-gray-700 hover:text-purple-700">
            <span className="min-w-0 truncate" title={`${l.customerName} · ${l.licenceType} #${l.licenceNumber}`}>{l.customerName} · {l.licenceType} #{l.licenceNumber}</span>{' '}
            <span className={`shrink-0 ${l.expired ? 'font-semibold text-red-700' : 'text-amber-700'}`}>
              {l.expired ? `Expired ${formatDate(l.expiryDate)}` : `${l.daysLeft === 0 ? 'Today' : formatDate(l.expiryDate)}`}
            </span>
          </Link>
        ))}
        {list.length > 5 && (
          <button type="button" onClick={() => setAll((v) => !v)} className="text-xs font-medium text-purple-700 hover:underline">
            {all ? 'Show fewer' : `Show all (${list.length}${total > list.length ? ` of ${total}` : ''})`}
          </button>
        )}
      </div>
    </Card>
  );
}

export default function Dashboard() {
  const { user, can } = useAuth();
  const money = useMoney();
  const { t, lang } = useI18n();
  const [data, setData] = useState(null);
  const [now, setNow] = useState(new Date());

  useEffect(() => {
    api.get('/dashboard').then((r) => setData(r.data)).catch(() => setData({}));
    const tTimer = setInterval(() => setNow(new Date()), 30000);
    return () => clearInterval(tTimer);
  }, []);

  const hour = now.getHours();
  const greeting = hour < 12 ? t('dash.morning', 'Good Morning') : hour < 17 ? t('dash.afternoon', 'Good Afternoon') : t('dash.evening', 'Good Evening');

  return (
    <div className="p-4 bg-white border border-gray-200 rounded-lg space-y-4">
      <h1 className="text-2xl font-bold text-gray-600">{t('dash.dashboard', 'Dashboard')}</h1>
      <div className="bg-purple-600 text-white rounded-lg p-4 flex justify-between items-center">
        <div>
          <h2 className="text-2xl font-bold">
            {greeting}, {user?.firstName} {user?.lastName}
          </h2>
          <p className="mt-1" data-testid="dash-welcome">
            {can('invoices') ? t('dash.welcome', 'Welcome back! Stay on top of your products and invoices today.') : t('dash.welcome_stock', 'Welcome back! Stay on top of your stock today.')}
          </p>
          <div className="flex items-center gap-4 mt-3 text-sm">
            <span className="flex items-center gap-1">
              <Calendar size={16} /> {now.toLocaleDateString(lang === 'fr' ? 'fr-FR' : 'en-GB', { day: '2-digit', month: 'short', year: 'numeric' })}
            </span>
            <span className="flex items-center gap-1">
              <Clock size={16} /> {now.toLocaleTimeString(lang === 'fr' ? 'fr-FR' : 'en-US', { hour: '2-digit', minute: '2-digit' })}
            </span>
          </div>
        </div>
        <div className="flex items-center gap-4">
          <img src="/static/dashboard-img.svg" alt="" className="hidden md:block h-24" />
          {/* staff have no profile: the admin gives and resets their login on Users */}
          {user?.user_type === 1 && (
            <Link
              to="/admin/settings/profile#change-login"
              className="flex items-center gap-2 bg-white text-purple-600 font-semibold text-sm px-3 py-2 rounded-lg hover:bg-gray-100 transition whitespace-nowrap"
            >
              <KeyRound size={16} /> {t('dash.change_login', 'Change Login')}
            </Link>
          )}
        </div>
      </div>

      {!data ? (
        <Loader />
      ) : (
        <>
          {/* cheques to take to the bank today, and our checks vendors may bank today (also on the bell) */}
          {data.reminders?.length > 0 && (
            <div className="bg-amber-50 border border-amber-200 rounded-xl p-3" data-testid="dash-reminders">
              <h2 className="flex items-center gap-2 px-3 text-sm font-bold text-amber-900"><Bell size={16} /> Today</h2>
              <div className="grid grid-cols-1 md:grid-cols-2 gap-1 mt-1">
                {data.reminders.map((r) => <ReminderLink key={r.type} item={r} />)}
              </div>
            </div>
          )}
          <div className="grid grid-cols-1 lg:grid-cols-3 gap-4">
            {/* money waiting to go out and to come in (role permission "Money totals on the dashboard") */}
            {data.money && (
              <Card title="Money waiting" icon={<Wallet size={20} />}>
                <div className="col-span-2 grid grid-cols-1 gap-4" data-testid="dash-money">
                  <Link to="/admin/expenses?status=due" className="contents">
                    <Stat icon={<HandCoins size={18} />} label="Pending expenses" value={`${money(data.money.pendingExpenses.amount)} · ${data.money.pendingExpenses.count}`} tone="yellow" />
                  </Link>
                  {/* left out without "See cost prices" */}
                  {data.money.owedToVendors && (
                    <Link to="/admin/vendors" className="contents">
                      <Stat icon={<Truck size={18} />} label="Owed to vendors" value={`${money(data.money.owedToVendors.amount)} · ${data.money.owedToVendors.vendors}`} tone="red" />
                    </Link>
                  )}
                  <Link to="/admin/payments/pending" className="contents">
                    <Stat icon={<FileCheck size={18} />} label="Customer checks waiting" value={`${money(data.money.customerCheques.amount)} · ${data.money.customerCheques.count}`} tone="blue" />
                  </Link>
                </div>
              </Card>
            )}
            {data.overdueExpenses?.count > 0 && (
              <Card title="Overdue expenses" icon={<CircleAlert size={20} />}>
                <Link to="/admin/expenses?status=due&overdue=1" className="contents" data-testid="dash-overdue">
                  <Stat icon={<CircleAlert size={18} />} label="Past the due date" value={data.overdueExpenses.count} tone="red" />
                  <Stat icon={<Wallet size={18} />} label="Not paid yet" value={money(data.overdueExpenses.amount)} tone="red" />
                </Link>
              </Card>
            )}
            {data.products && (
              <Card title={data.stockLocation ? `${t('dash.inventory', 'Inventory')} · ${data.stockLocation.name}` : t('dash.inventory', 'Inventory')} icon={<Box size={20} />}>
                <Stat icon={<Box size={18} />} label={t('dash.products', 'Products')} value={data.products.total} />
                {data.categories !== undefined && <Stat icon={<FolderTree size={18} />} label={t('dash.categories', 'Categories')} value={data.categories} tone="green" />}
                <Stat icon={<CircleAlert size={18} />} label={t('dash.low_stock', 'Low Stock')} value={data.products.low_stock} tone="yellow" />
                <Stat icon={<PackageX size={18} />} label={t('dash.out_of_stock', 'Out of Stock')} value={data.products.out_of_stock} tone="red" />
              </Card>
            )}
            {data.invoices && (
              <Card title={t('dash.sales', 'Sales (live invoices)')} icon={<ReceiptText size={20} />}>
                <Stat icon={<ReceiptText size={18} />} label={t('dash.invoices', 'Invoices')} value={data.invoices.total} />
                <Stat icon={<Wallet size={18} />} label={t('dash.total_sales', 'Total Sales')} value={money(data.invoices.amount, 0)} tone="green" />
                <Stat icon={<Wallet size={18} />} label={t('dash.paid_amount', 'Paid Amount')} value={money(data.invoices.paid, 0)} tone="blue" />
                <Stat icon={<CircleAlert size={18} />} label={t('dash.amount_due', 'Amount Due')} value={money(data.invoices.amount - data.invoices.paid, 0)} tone="red" />
              </Card>
            )}
            {data.pendingPayments && (
              <Card title={t('dash.pending_payments', 'Pending Payments')} icon={<Clock size={20} />}>
                <Link to="/admin/payments/pending" className="contents" data-testid="dash-pending">
                  <Stat
                    icon={<Clock size={18} />}
                    label={t('dash.pending_cheques', 'Pending checks')}
                    value={`${data.pendingPayments.cheques}`}
                    tone="yellow"
                  />
                  <Stat
                    icon={<Wallet size={18} />}
                    label={t('dash.pending_amount', 'Waiting to clear')}
                    value={`${money(data.pendingPayments.amount, 0)} · ${data.pendingPayments.count}`}
                    tone="yellow"
                  />
                </Link>
              </Card>
            )}
            {/* customer licences running out (Settings → Sales Rules → expiry warning days) */}
            {data.licencesExpiring && data.licencesExpiring.list.length > 0 && (
              <LicencesCard info={data.licencesExpiring} />
            )}
            {(data.products?.stock_value !== undefined || data.users !== undefined) && (
              <Card title={t('dash.overview', 'Overview')} icon={<Users size={20} />}>
                {data.products?.stock_value !== undefined && <Stat icon={<Wallet size={18} />} label={t('dash.stock_value', 'Stock Value (Cost)')} value={money(data.products.stock_value, 0)} />}
                {data.users !== undefined && <Stat icon={<Users size={18} />} label={t('dash.staff_users', 'Staff Users')} value={data.users} tone="blue" />}
              </Card>
            )}
          </div>

          <div className="grid grid-cols-1 lg:grid-cols-2 gap-4">
            {data.recentInvoices && (
              <div className="bg-white rounded-xl shadow-sm border border-gray-200 p-4">
                <div className="flex justify-between items-center mb-3">
                  <h2 className="text-lg font-bold text-gray-950">{t('dash.recent_invoices', 'Recent Invoices')}</h2>
                  <Link to="/admin/invoices" className="text-sm text-purple-600 font-medium">
                    {t('dash.view_all', 'View all →')}
                  </Link>
                </div>
                {data.recentInvoices.length === 0 && <p className="text-sm text-gray-500">{t('dash.no_invoices', 'No invoices yet.')}</p>}
                {data.recentInvoices.map((i) => (
                  <Link key={i.id} to={`/admin/invoices/view/${i.id}`} className="flex justify-between items-center py-2 border-b border-gray-100 text-sm hover:bg-gray-50">
                    <span>
                      <span className="font-semibold text-gray-950">{i.invoice_number}</span> <span className="text-gray-500">· {i.customer_name}</span>
                    </span>
                    <span className="flex items-center gap-3">
                      <StatusBadge status={i.status} />
                      <span className="font-semibold text-gray-950">{money(i.total)}</span>
                    </span>
                  </Link>
                ))}
              </div>
            )}
            {data.lowStock && can('products') && (
              <div className="bg-white rounded-xl shadow-sm border border-gray-200 p-4">
                <div className="flex justify-between items-center mb-3">
                  <h2 className="text-lg font-bold text-gray-950" data-testid="dash-low-stock">
                    {t('dash.low_stock', 'Low Stock')}{data.stockLocation && <span className="text-sm font-normal text-gray-500"> · {data.stockLocation.name}</span>}
                  </h2>
                  <span className="flex gap-3">
                    {can('receiving', 'create') && (
                      <Link to="/admin/purchase-orders/new?lowStock=1" className="text-sm text-purple-600 font-medium">
                        {t('dash.order_now', 'Order now →')}
                      </Link>
                    )}
                    <Link to="/admin/products" className="text-sm text-purple-600 font-medium">
                      {t('dash.view_all', 'View all →')}
                    </Link>
                  </span>
                </div>
                {data.lowStock.length === 0 && <p className="text-sm text-gray-500">{t('dash.well_stocked', 'All products are well stocked.')}</p>}
                {/* more than one location: a column each, the low ones marked, and the total */}
                {data.lowStock.length > 0 && (data.stockColumns || []).length > 1 ? (
                  <div className="overflow-x-auto">
                    <table className="w-full text-sm" data-testid="dash-low-table">
                      <thead>
                        <tr className="text-xs uppercase text-gray-500 border-b border-gray-100">
                          <th className="py-1 text-left font-medium">{t('dash.product', 'Product')}</th>
                          {data.stockColumns.map((l) => <th key={l.id} className="py-1 pl-3 text-right font-medium">{l.name}</th>)}
                          <th className="py-1 pl-3 text-right font-medium">{t('dash.total', 'Total')}</th>
                        </tr>
                      </thead>
                      <tbody>
                        {data.lowStock.map((p) => (
                          <tr key={p.id} className="border-b border-gray-100" data-testid="dash-low-row">
                            <td className="py-2 text-gray-950">{p.name}</td>
                            {data.stockColumns.map((l) => (
                              <td key={l.id} className={`py-2 pl-3 text-right tabular-nums ${p.low.includes(l.id) ? 'font-semibold text-yellow-700' : p.stock[l.id] <= 0 ? 'text-gray-400' : 'text-gray-700'}`}>
                                {p.stock[l.id]}
                              </td>
                            ))}
                            <td className="py-2 pl-3 text-right tabular-nums font-semibold text-gray-950">{p.quantity}</td>
                          </tr>
                        ))}
                      </tbody>
                    </table>
                  </div>
                ) : data.lowStock.map((p) => (
                  <div key={p.id} className="flex justify-between py-2 border-b border-gray-100 text-sm">
                    <span className="text-gray-950">{p.name}</span>
                    <span className={`font-semibold ${p.quantity <= 0 ? 'text-red-600' : 'text-yellow-700'}`}>{p.quantity} {t('dash.left', 'left')} <span className="text-xs font-normal text-gray-400">({t('dash.alert_at', 'alert at')} {p.alert_level})</span></span>
                  </div>
                ))}
              </div>
            )}
            {data.recentTransfers && (
              <div className="bg-white rounded-xl shadow-sm border border-gray-200 p-4" data-testid="dash-transfers">
                <div className="flex justify-between items-center mb-3">
                  <h2 className="text-lg font-bold text-gray-950 flex items-center gap-2"><ArrowRightLeft size={18} /> {t('dash.recent_transfers', 'Recent Transfers')}</h2>
                  <Link to="/admin/transfers" className="text-sm text-purple-600 font-medium">
                    {t('dash.view_all', 'View all →')}
                  </Link>
                </div>
                {data.recentTransfers.length === 0 && <p className="text-sm text-gray-500">{t('dash.no_transfers', 'No transfers yet.')}</p>}
                {data.recentTransfers.map((x) => (
                  <Link key={x.id} to={`/admin/transfers/view/${x.id}`} className="flex justify-between items-center gap-2 py-2 border-b border-gray-100 text-sm hover:bg-gray-50">
                    <span className="min-w-0 truncate">
                      <span className="font-semibold text-gray-950">{x.transferNumber}</span> <span className="text-gray-500">· {x.fromName} → {x.toName}</span>
                    </span>
                    <span className={`shrink-0 ${x.status === 'cancelled' ? 'text-gray-400 line-through' : 'font-semibold text-gray-950'}`}>
                      {x.totalQty} {t('dash.units', 'units')} · {formatDate(x.transferDate)}
                    </span>
                  </Link>
                ))}
              </div>
            )}
          </div>
        </>
      )}
    </div>
  );
}
