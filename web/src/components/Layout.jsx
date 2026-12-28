import { createContext, useEffect, useMemo, useState } from 'react';
import { Link, NavLink, Outlet, useLocation, useNavigate } from 'react-router';
import {
  ArrowDownUp, ArrowRightLeft, Box, Boxes, CircleCheckBig, FileText, HandCoins, PackagePlus, Undo2, Wallet, ChartNoAxesColumn, Contact, ChevronDown, CircleUserRound, House, KeyRound, LogOut, Mail, Menu, Plus, ReceiptText, Settings, ShieldHalf, TrendingUp, UserRound, Zap,
} from 'lucide-react';
import { api } from '../api.js';
import { useAuth, Logo } from '../auth.jsx';
import { useI18n, LanguageSelector } from '../i18n.jsx';
import { ReminderBell } from './Reminders.jsx';

const MENU = [
  { type: 'header', key: 'nav.main', title: 'Main' },
  { type: 'link', to: '/admin', icon: <House size={16} />, key: 'nav.dashboard', title: 'Dashboard', slug: 'dashboard' },
  { type: 'header', key: 'nav.inventory_sales', title: 'Inventory & Sales' },
  {
    type: 'collapsible',
    id: 'products',
    key: 'nav.products_services',
    icon: <Box size={16} />,
    title: 'Product / Services',
    children: [
      { to: '/admin/products', key: 'nav.products', title: 'Products', slug: 'products', addPath: '/admin/products/new' },
      { to: '/admin/matrix', key: 'nav.matrix_items', title: 'Matrix Items', slug: 'products', addPath: '/admin/matrix/new' },
      { to: '/admin/categories', key: 'nav.categories', title: 'Categories', slug: 'categories' },
      { to: '/admin/brands', key: 'nav.brands', title: 'Brands', slug: 'categories' },
    ],
  },
  { type: 'link', to: '/admin/customers', icon: <Contact size={16} />, key: 'nav.customers', title: 'Customers', slug: 'customers' },
  { type: 'link', to: '/admin/customer-messages', icon: <Mail size={16} />, key: 'nav.customer_messages', title: 'Customer Messages', slug: 'customer_messages' },
  {
    type: 'link',
    to: '/admin/invoices',
    icon: <ReceiptText size={16} />,
    key: 'nav.invoices',
    title: 'Invoices',
    slug: 'invoices',
    addPath: '/admin/invoices/create-invoice',
    createKey: 'nav.new_invoice',
    createTitle: 'New Invoice',
  },
  // the New Invoice screen on one page for the scanner and keyboard: for whoever may make invoices or quotations
  { type: 'link', to: '/admin/invoices/fast', icon: <Zap size={16} />, key: 'nav.fast_invoice', title: 'Fast invoice', check: (can) => can('invoices', 'create') || can('quotations', 'create') },
  {
    type: 'link',
    to: '/admin/quotations',
    icon: <FileText size={16} />,
    key: 'nav.quotations',
    title: 'Quotations',
    slug: 'quotations',
    addPath: '/admin/quotations/create',
    createKey: 'nav.new_quotation',
    createTitle: 'New Quotation',
  },
  // sales below the minimum price waiting for an approver; `waiting` shows how many
  { type: 'link', to: '/admin/price-approvals', icon: <CircleCheckBig size={16} />, key: 'nav.price_approvals', title: 'Pending Approvals', slug: 'sell_below_minimum', waiting: true },
  {
    type: 'collapsible',
    id: 'payments',
    key: 'nav.payments',
    icon: <Wallet size={16} />,
    title: 'Payments',
    children: [
      { to: '/admin/payments', end: true, key: 'nav.payment_history', title: 'Payment History', slug: 'payment_history' },
      { to: '/admin/payments/pending', key: 'nav.pending_payments', title: 'Pending Payments', slug: 'payment_clearance' },
      // vendor money: also needs "See cost prices"
      { to: '/admin/vendor-cheques', key: 'nav.vendor_cheques', title: 'Vendor Checks', slug: 'payment_clearance', also: 'product_cost' },
    ],
  },
  { type: 'link', to: '/admin/returns', icon: <Undo2 size={16} />, key: 'nav.returns', title: 'Returns', slug: 'returns', addPath: '/admin/returns/new' },
  {
    type: 'collapsible',
    id: 'expenses',
    key: 'nav.expenses',
    icon: <HandCoins size={16} />,
    title: 'Expenses',
    children: [
      { to: '/admin/expenses', end: true, key: 'nav.expense_list', title: 'Expenses', slug: 'expenses' },
      { to: '/admin/expenses/staff', key: 'nav.staff', title: 'Staff & Salaries', slug: 'staff' },
      { to: '/admin/expenses/hours', key: 'nav.staff_hours', title: 'Staff Hours', slug: 'staff_attendance' },
      { to: '/admin/expenses/recurring', key: 'nav.recurring', title: 'Recurring', slug: 'expenses' },
      { to: '/admin/expenses/categories', key: 'nav.expense_categories', title: 'Categories', slug: 'expenses' },
    ],
  },
  {
    type: 'collapsible',
    id: 'receiving',
    key: 'nav.receiving_inventory',
    icon: <PackagePlus size={16} />,
    title: 'Receiving Inventory',
    children: [
      { to: '/admin/receiving', key: 'nav.receivings', title: 'Receivings', slug: 'receiving', addPath: '/admin/receiving/new' },
      { to: '/admin/purchase-orders', key: 'nav.purchase_orders', title: 'Purchase Orders', slug: 'receiving', addPath: '/admin/purchase-orders/new' },
      { to: '/admin/vendors', key: 'nav.vendors', title: 'Vendors', slug: 'receiving' },
    ],
  },
  { type: 'link', to: '/admin/inventory', icon: <Boxes size={16} />, key: 'nav.inventory', title: 'Inventory', slug: 'inventory' },
  { type: 'link', to: '/admin/forecast', icon: <TrendingUp size={16} />, key: 'forecast.title', title: 'Forecast', slug: 'inventory' },
  {
    type: 'collapsible',
    id: 'locations',
    key: 'nav.locations',
    icon: <ArrowRightLeft size={16} />,
    title: 'Locations',
    children: [
      { to: '/admin/locations', key: 'nav.warehouses_shops', title: 'Warehouses & Shops', slug: 'locations' },
      // onTheWay: shows how many transfers wait there for this user (GET /transfers/notifications)
      { to: '/admin/transfers', key: 'nav.transfers', title: 'Transfers', slug: 'transfers', addPath: '/admin/transfers/new', onTheWay: true },
      { to: '/admin/stock', key: 'nav.stock_by_location', title: 'Stock by Location', slug: 'stock_locations' },
    ],
  },
  {
    type: 'link',
    to: '/admin/import-export',
    icon: <ArrowDownUp size={16} />,
    key: 'nav.import_export',
    title: 'Import / Export',
    slug: null,
    check: (can) => can('import_export') && (can('products') || can('customers')),
  },
  { type: 'header', key: 'nav.roles_permissions', title: 'Roles & Permissions' },
  {
    type: 'collapsible',
    id: 'roles',
    key: 'nav.roles_permissions',
    icon: <ShieldHalf size={16} />,
    title: 'Roles & Permissions',
    children: [
      { to: '/admin/users', key: 'nav.users', title: 'Users', slug: 'users' },
      { to: '/admin/roles', key: 'nav.roles', title: 'Roles & Permissions', slug: 'roles' },
    ],
  },
  { type: 'header', key: 'nav.reports', title: 'Reports' },
  { type: 'link', to: '/admin/reports', icon: <ChartNoAxesColumn size={16} />, key: 'nav.reports', title: 'Reports', slug: 'reports' },
  { type: 'header', key: 'nav.settings', title: 'Settings' },
  {
    type: 'collapsible',
    id: 'settings',
    key: 'nav.settings',
    icon: <Settings size={16} />,
    title: 'Settings',
    children: [
      { to: '/admin/settings/company-settings', key: 'nav.company_settings', title: 'Company Settings', slug: 'settings' },
      // the admin's own profile; staff have none (their name, login and password come from the admin on Users)
      { to: '/admin/settings/profile', key: 'nav.profile', title: 'Profile', slug: null, adminOnly: true },
    ],
  },
];

const linkCls = (active) =>
  `flex items-center p-2 my-1 text-sm font-medium rounded-lg transition-colors duration-200 relative ${
    active ? 'bg-purple-100 text-purple-600 border-l-4 border-purple-600' : 'text-gray-600 hover:bg-gray-100 border-l-4 border-transparent'
  }`;
const subLinkCls = ({ isActive }) =>
  `block py-2 px-2 text-sm font-medium rounded-md transition-colors duration-200 relative ${
    isActive ? 'bg-purple-100 text-purple-600 border-l-4 border-purple-600' : 'text-gray-600 hover:bg-gray-100 border-l-4 border-transparent'
  }`;
const addBtnCls = (group) =>
  `absolute right-0 top-0 h-full w-8 flex items-center justify-center bg-purple-600 text-white rounded-r-lg opacity-0 ${group} transition-opacity`;

function Sidebar({ isOpen }) {
  const { pathname } = useLocation();
  const navigate = useNavigate();
  const { can, logout, user } = useAuth();
  const isAdmin = user?.user_type === 1;
  const { t } = useI18n();

  const items = useMemo(() => {
    const visible = MENU.map((item) => {
      if (item.type === 'link') {
        if (item.check) return item.check(can) ? item : null;
        if (can(item.slug)) return item;
        // Create-only staff (e.g. a cashier who may make invoices but not see the list): link straight to "new".
        if (item.addPath && can(item.slug, 'create')) {
          return { ...item, to: item.addPath, key: item.createKey || item.key, title: item.createTitle || item.title, addPath: null };
        }
        return null;
      }
      if (item.type === 'collapsible') {
        const children = item.children.filter((c) => (!c.slug || can(c.slug)) && (!c.also || can(c.also)) && (!c.adminOnly || isAdmin));
        return children.length ? { ...item, children } : null;
      }
      return item;
    }).filter(Boolean);
    // Drop section headers that have nothing under them.
    return visible.filter((item, i) => item.type !== 'header' || (visible[i + 1] && visible[i + 1].type !== 'header'));
  }, [can, isAdmin]);

  // How many sales below the minimum price wait for this approver: asked again on each page and every minute.
  const approves = can('sell_below_minimum');
  const [waiting, setWaiting] = useState(0);
  useEffect(() => {
    if (!approves) return undefined;
    const load = () => api.get('/price-approvals/count').then((r) => setWaiting(r.data.count)).catch(() => {});
    load();
    const timer = setInterval(load, 60000);
    window.addEventListener('price-approvals-changed', load);
    return () => {
      clearInterval(timer);
      window.removeEventListener('price-approvals-changed', load);
    };
  }, [approves, pathname]);

  // Stock on its way to this user's location and, for the admin, short receipts to resolve. Asked again
  // on each page change, so the count follows what was just received or dispatched.
  const [onTheWay, setOnTheWay] = useState(0);
  const seesTransfers = can('transfers');
  useEffect(() => {
    if (!seesTransfers) return;
    api.get('/transfers/notifications')
      .then((r) => setOnTheWay(r.data.items.reduce((a, x) => a + x.count, 0)))
      .catch(() => {});
  }, [seesTransfers, pathname]);
  const waitingBadge = (n, testId) => (n > 0 ? (
    <span data-testid={testId} className="ml-2 inline-flex min-w-5 justify-center rounded-full bg-amber-500 px-1.5 text-[11px] font-semibold leading-5 text-white">{n}</span>
  ) : null);

  const activeGroup = items.find((i) => i.type === 'collapsible' && i.children.some((c) => pathname.startsWith(c.to)))?.id;
  const [open, setOpen] = useState({});
  useEffect(() => {
    if (activeGroup) setOpen({ [activeGroup]: true });
  }, [activeGroup]);

  let headerIndex = 0;
  return (
    <aside
      className={`bg-gray-50 text-gray-950 flex flex-col transition-all duration-300 ease-in-out z-0 border-r border-gray-200 shrink-0 ${
        isOpen ? 'w-60' : 'w-0 md:w-20 overflow-hidden'
      }`}
    >
      <div className="p-4 flex items-center h-12">
        <span
          onClick={() => navigate('/admin')}
          className={`text-xl font-medium ml-2 text-gray-950 transition-opacity duration-200 whitespace-nowrap cursor-pointer ${isOpen ? 'opacity-100' : 'opacity-0'}`}
        >
          <Logo kind="dashboard" />
        </span>
      </div>
      <nav className="flex-1 px-3 py-2 overflow-y-auto">
        {items.map((item) => {
          if (item.type === 'header') {
            const first = headerIndex++ === 0;
            return (
              <p
                key={item.key || item.title}
                className={`${first ? '' : 'mt-4 pt-2 border-t border-gray-200'} mb-1 text-xs font-medium text-gray-400 uppercase tracking-wider transition-opacity duration-300 ease-in-out ${
                  isOpen ? 'opacity-100' : 'opacity-0'
                }`}
              >
                {t(item.key, item.title)}
              </p>
            );
          }
          if (item.type === 'link') {
            // a longer link that is the page itself wins (Fast invoice is under /admin/invoices too)
            const active = item.to === '/admin' ? pathname === '/admin' || pathname === '/admin/dashboard'
              : pathname.startsWith(item.to) && !items.some((o) => o.type === 'link' && o.to !== item.to && o.to.startsWith(item.to) && pathname.startsWith(o.to));
            return (
              <div key={item.to} className="relative group">
                <Link to={item.to} className={linkCls(active)}>
                  <div className="flex items-center">
                    {item.icon}
                    <span className={`ml-2 transition-opacity font-medium duration-300 whitespace-nowrap ${isOpen ? 'opacity-100' : 'opacity-0 pointer-events-none'}`}>
                      {t(item.key, item.title)}
                    </span>
                    {item.waiting && waiting > 0 && (
                      <span className="ml-2 rounded-full bg-purple-600 px-1.5 text-[11px] font-semibold leading-5 text-white" data-testid="price-approvals-count">{waiting}</span>
                    )}
                  </div>
                </Link>
                {isOpen && item.addPath && can(item.slug, 'create') && (
                  <Link to={item.addPath} className={addBtnCls('group-hover:opacity-100')} aria-label={`New ${t(item.key, item.title)}`}>
                    <Plus size={18} />
                  </Link>
                )}
              </div>
            );
          }
          const isExpanded = open[item.id] || false;
          return (
            <div key={item.id} className="relative group">
              <button
                onClick={() => setOpen((o) => ({ [item.id]: !o[item.id] }))}
                className={`ml-1 flex items-center justify-between w-full text-sm font-medium rounded-lg transition-colors duration-300 text-left p-2 my-1 cursor-pointer ${
                  activeGroup === item.id && isOpen ? 'bg-gray-100 text-gray-800' : 'text-gray-600 hover:bg-gray-100'
                }`}
              >
                <div className="flex items-center">
                  {item.icon}
                  <span className={`ml-2 transition-opacity duration-300 whitespace-nowrap font-medium ${isOpen ? 'opacity-100' : 'opacity-0 pointer-events-none'}`}>
                    {t(item.key, item.title)}
                    {!isExpanded && waitingBadge(item.children.some((c) => c.onTheWay) ? onTheWay : 0, `nav-${item.id}-waiting`)}
                  </span>
                </div>
                {isOpen && <ChevronDown size={16} className={`transition-transform duration-300 ${isExpanded ? 'rotate-180' : ''}`} />}
              </button>
              <div className={`overflow-hidden transition-all duration-300 ease-in-out ${isExpanded && isOpen ? 'max-h-screen' : 'max-h-0'}`}>
                <div className="space-y-1" style={{ paddingLeft: '1.5rem' }}>
                  {item.children.map((c) => (
                    <div key={c.to} className="relative group/subitem">
                      <NavLink to={c.to} end={c.end} className={subLinkCls}>
                        <span>{t(c.key, c.title)}</span>
                        {waitingBadge(c.onTheWay ? onTheWay : 0, 'nav-transfers-waiting')}
                      </NavLink>
                      {c.addPath && can(c.slug, 'create') && (
                        <Link to={c.addPath} className={addBtnCls('group-hover/subitem:opacity-100')} aria-label={`New ${t(c.key, c.title)}`}>
                          <Plus size={18} />
                        </Link>
                      )}
                    </div>
                  ))}
                </div>
              </div>
            </div>
          );
        })}
      </nav>
      {isOpen && (
        <div className="bottom-0 px-6 py-2 bg-gray-50 border-t border-gray-200">
          <div className="flex justify-between items-center">
            <LogOut
              size={36}
              onClick={logout}
              aria-label="Logout"
              className="text-purple-600 p-2 rounded-lg cursor-pointer bg-gray-200 hover:bg-gray-300 transition-all"
            />
            {can('settings') && (
              <Settings
                size={36}
                onClick={() => navigate('/admin/settings/company-settings')}
                aria-label="Settings"
                className="text-purple-600 p-2 rounded-lg cursor-pointer bg-gray-200 hover:bg-gray-300 transition-all"
              />
            )}
            {isAdmin && (
              <CircleUserRound
                size={36}
                onClick={() => navigate('/admin/settings/profile')}
                aria-label="Profile"
                className="text-purple-600 p-2 rounded-lg cursor-pointer bg-gray-200 hover:bg-gray-300 transition-all"
              />
            )}
          </div>
        </div>
      )}
    </aside>
  );
}

function Header({ toggleSidebar }) {
  const { user, logout, can } = useAuth();
  const { t } = useI18n();
  const navigate = useNavigate();
  const [quick, setQuick] = useState(false);
  const [menu, setMenu] = useState(false);
  const quickItems = [
    can('invoices', 'create') && { label: t('nav.new_invoice', 'New Invoice'), icon: <ReceiptText size={18} />, to: '/admin/invoices/create-invoice' },
    (can('invoices', 'create') || can('quotations', 'create')) && { label: t('nav.fast_invoice', 'Fast invoice'), icon: <Zap size={18} />, to: '/admin/invoices/fast' },
    can('products', 'create') && { label: t('nav.new_product', 'New Product'), icon: <Box size={18} />, to: '/admin/products/new' },
  ].filter(Boolean);

  return (
    <header className="flex items-center justify-between px-4 py-1 bg-white shadow z-0">
      <div className="flex items-center">
        <button onClick={toggleSidebar} className="text-gray-500 focus:outline-none cursor-pointer" aria-label="Toggle sidebar">
          <Menu className="w-6 h-6" />
        </button>
      </div>
      <div className="flex items-center space-x-3">
        <LanguageSelector />
        <ReminderBell />
        {quickItems.length > 0 && (
          <div className="relative">
            <button
              onClick={() => setQuick(!quick)}
              className="hidden md:flex items-center justify-center w-10 h-10 bg-purple-600 text-white rounded-full hover:bg-gray-950 transition cursor-pointer"
              aria-label="Quick add"
            >
              <Plus size={24} />
            </button>
            {quick && (
              <div className="absolute right-0 mt-2 w-44 bg-white shadow-lg rounded-lg border border-gray-100 z-50" onMouseLeave={() => setQuick(false)}>
                {quickItems.map((d) => (
                  <button
                    key={d.label}
                    onClick={() => {
                      setQuick(false);
                      navigate(d.to);
                    }}
                    className="flex items-center gap-2 w-full px-3 py-2 text-sm font-semibold text-gray-700 hover:bg-gray-100 transition cursor-pointer"
                  >
                    {d.icon}
                    {d.label}
                  </button>
                ))}
              </div>
            )}
          </div>
        )}
        <div className="relative">
          <button
            onClick={() => setMenu(!menu)}
            className="flex items-center space-x-2 focus:outline-none rounded-full p-1 cursor-pointer"
            aria-expanded={menu}
            aria-haspopup="true"
          >
            <div className="w-10 h-10 bg-gradient-to-br from-purple-600 to-blue-500 text-white rounded-full flex items-center justify-center text-lg font-semibold">
              <CircleUserRound className="w-6 h-6" />
            </div>
          </button>
          {menu && (
            <div
              className="absolute right-0 mt-2 w-56 bg-white rounded-xl shadow-lg ring-1 ring-black/5 divide-y divide-gray-100 z-50"
              onMouseLeave={() => setMenu(false)}
              role="menu"
            >
              <div className="px-4 py-3">
                <p className="text-sm font-medium text-gray-950 truncate">{`${user?.firstName || ''} ${user?.lastName || ''}`.trim()}</p>
                <p className="text-sm text-gray-500 truncate">{user?.user_type === 1 ? user?.email || user?.username : user?.username || user?.email}</p>
                {user?.roleName && <p className="text-xs text-purple-600 truncate mt-0.5">{user.roleName}</p>}
              </div>
              <div className="py-1">
                {/* staff have no profile and change no login: only the admin gets these two */}
                {user?.user_type === 1 && <>
                <Link
                  to="/admin/settings/profile"
                  onClick={() => setMenu(false)}
                  className="flex items-center px-4 py-2 text-sm text-gray-700 hover:bg-blue-50 hover:text-blue-700 rounded-md mx-2 transition-colors duration-200"
                  role="menuitem"
                >
                  <UserRound className="w-4 h-4 mr-3 text-gray-400" />
                  {t('nav.profile', 'Profile')}
                </Link>
                <Link
                  to="/admin/settings/profile#change-login"
                  onClick={() => setMenu(false)}
                  className="flex items-center px-4 py-2 text-sm text-gray-700 hover:bg-blue-50 hover:text-blue-700 rounded-md mx-2 transition-colors duration-200"
                  role="menuitem"
                >
                  <KeyRound className="w-4 h-4 mr-3 text-gray-400" />
                  {t('dash.change_login', 'Change Login')}
                </Link>
                </>}
                <button
                  onClick={logout}
                  className="w-[calc(100%-1rem)] flex items-center px-4 py-2 text-sm text-gray-700 hover:bg-blue-50 hover:text-blue-700 rounded-md mx-2 transition-colors duration-200 cursor-pointer"
                  role="menuitem"
                >
                  <LogOut className="w-4 h-4 mr-3 text-gray-400" />
                  {t('nav.logout', 'Logout')}
                </button>
              </div>
            </div>
          )}
        </div>
      </div>
    </header>
  );
}

// A page can hide the sidebar and top bar (New Invoice's "Full screen"): setHideChrome(true / false).
export const ChromeContext = createContext({ setHideChrome: () => {} });

export default function Layout() {
  const [isOpen, setIsOpen] = useState(true);
  const [hideChrome, setHideChrome] = useState(false);
  const chrome = useMemo(() => ({ setHideChrome }), []);
  useEffect(() => {
    const onResize = () => setIsOpen(window.innerWidth >= 768);
    window.addEventListener('resize', onResize);
    onResize();
    return () => window.removeEventListener('resize', onResize);
  }, []);
  return (
    <ChromeContext.Provider value={chrome}>
    <div className="flex h-screen bg-white font-sans">
      {!hideChrome && <Sidebar isOpen={isOpen} />}
      <div className="flex-1 flex flex-col overflow-hidden">
        {!hideChrome && <Header toggleSidebar={() => setIsOpen((o) => !o)} />}
        <main className="flex-1 overflow-x-hidden overflow-y-auto p-4">
          {/* On paper, .print-edge is the page margin on every printed page (see index.css). */}
          <div className="print-frame">
            <div className="print-edge" aria-hidden="true"><div /></div>
            <div className="print-body">
              <Outlet />
            </div>
            <div className="print-edge print-edge-bottom" aria-hidden="true"><div /></div>
          </div>
        </main>
      </div>
    </div>
    </ChromeContext.Provider>
  );
}
