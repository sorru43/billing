import { BrowserRouter, Navigate, Route, Routes, useLocation, useNavigate } from 'react-router';
import { ToastContainer } from 'react-toastify';
import 'react-toastify/dist/ReactToastify.css';
import { AuthProvider, useAuth } from './auth.jsx';
import { LanguageProvider, useI18n } from './i18n.jsx';
import Layout from './components/Layout.jsx';
import { Loader } from './components/ui.jsx';
import Login from './pages/Login.jsx';
import Dashboard from './pages/Dashboard.jsx';
import Products from './pages/Products.jsx';
import ProductForm from './pages/ProductForm.jsx';
import ProductStockView from './pages/ProductStockView.jsx';
import Matrices from './pages/Matrices.jsx';
import MatrixForm from './pages/MatrixForm.jsx';
import Categories from './pages/Categories.jsx';
import Brands from './pages/Brands.jsx';
import Customers from './pages/Customers.jsx';
import CustomerView from './pages/CustomerView.jsx';
import VendorView from './pages/VendorView.jsx';
import PurchaseOrders from './pages/PurchaseOrders.jsx';
import PurchaseOrderCreate from './pages/PurchaseOrderCreate.jsx';
import PurchaseOrderView from './pages/PurchaseOrderView.jsx';
import Vendors from './pages/Vendors.jsx';
import VendorCheques from './pages/VendorCheques.jsx';
import Receivings from './pages/Receivings.jsx';
import ReceivingCreate from './pages/ReceivingCreate.jsx';
import ReceivingView from './pages/ReceivingView.jsx';
import Locations from './pages/Locations.jsx';
import Transfers, { TransferView } from './pages/Transfers.jsx';
import TransferCreate from './pages/TransferCreate.jsx';
import StockByLocation from './pages/StockByLocation.jsx';
import Inventory from './pages/Inventory.jsx';
import Forecast from './pages/Forecast.jsx';
import StockTake from './pages/StockTake.jsx';
import Returns from './pages/Returns.jsx';
import ReturnCreate from './pages/ReturnCreate.jsx';
import ReturnView from './pages/ReturnView.jsx';
import Invoices from './pages/Invoices.jsx';
import Payments from './pages/Payments.jsx';
import PendingPayments from './pages/PendingPayments.jsx';
import InvoiceCreate from './pages/InvoiceCreate.jsx';
import InvoiceView from './pages/InvoiceView.jsx';
import Quotations from './pages/Quotations.jsx';
import QuotationView from './pages/QuotationView.jsx';
import Expenses from './pages/Expenses.jsx';
import Staff, { StaffView } from './pages/Staff.jsx';
import StaffAttendance from './pages/StaffAttendance.jsx';
import { RecurringExpenses, ExpenseCategories } from './pages/ExpenseSetup.jsx';
import Roles from './pages/Roles.jsx';
import RolePermissions from './pages/RolePermissions.jsx';
import Users from './pages/Users.jsx';
import Reports from './pages/Reports.jsx';
import PriceApprovals from './pages/PriceApprovals.jsx';
import ImportExport from './pages/ImportExport.jsx';
import CustomerMessages from './pages/CustomerMessages.jsx';
import CustomerEmails from './pages/CustomerEmails.jsx';
import { CompanySettings, Profile } from './pages/Settings.jsx';

function RequireAuth({ children }) {
  const { user, loading } = useAuth();
  const location = useLocation();
  if (loading) return <Loader className="h-screen" />;
  if (!user) return <Navigate to="/admin/login" state={{ from: location.pathname + location.search }} replace />;
  return children;
}

// UI gate only; the API enforces the same permission on every request.
function Guard({ slug, action = 'view', check, children }) {
  const { can } = useAuth();
  const allowed = check ? check(can) : can(slug, action);
  return allowed ? children : <Navigate to="/admin/unauthorized" replace />;
}

// Staff without dashboard access land on the first page they can open.
function Home() {
  const { can, user } = useAuth();
  const order = [
    ['dashboard', null],
    ['invoices', '/admin/invoices'],
    ['payment_history', '/admin/payments'],
    ['payment_clearance', '/admin/payments/pending'],
    ['receiving', '/admin/receiving'],
    ['transfers', '/admin/transfers'],
    ['stock_locations', '/admin/stock'],
    ['inventory', '/admin/inventory'],
    ['locations', '/admin/locations'],
    ['returns', '/admin/returns'],
    ['products', '/admin/products'],
    ['customers', '/admin/customers'],
    ['categories', '/admin/categories'],
    ['staff_attendance', '/admin/expenses/hours'],
    ['reports', '/admin/reports'],
    ['users', '/admin/users'],
    ['roles', '/admin/roles'],
    ['settings', '/admin/settings/company-settings'],
  ];
  const first = order.find(([slug]) => can(slug));
  // A cashier who may only make invoices starts on New Invoice.
  if ((!first || first[0] !== 'dashboard') && !can('invoices') && can('invoices', 'create')) {
    return <Navigate to="/admin/invoices/create-invoice" replace />;
  }
  // the admin has every page; staff whose role opens none have no page of their own (no staff profile)
  if (!first) return user?.user_type === 1 ? <Navigate to="/admin/settings/profile" replace /> : <NoPages />;
  return first[1] ? <Navigate to={first[1]} replace /> : <Dashboard />;
}

function NoPages() {
  const { t } = useI18n();
  return (
    <div className="flex flex-col items-center justify-center h-full py-24 text-center" data-testid="no-pages">
      <p className="text-lg text-gray-600">{t('home.no_pages', 'Your role has no pages yet. Ask your admin.')}</p>
    </div>
  );
}

// The profile (name, login email, password) is the admin's alone: staff get theirs from the admin on Users.
function AdminOnly({ children }) {
  const { user } = useAuth();
  return user?.user_type === 1 ? children : <Navigate to="/admin" replace />;
}

function Unauthorized() {
  const navigate = useNavigate();
  return (
    <div className="flex flex-col items-center justify-center h-full py-24">
      <h1 className="text-4xl font-bold text-gray-800 mb-2">401</h1>
      <p className="text-lg text-gray-600 mb-6">Unauthorized – You don’t have access to this page</p>
      <button
        type="button"
        onClick={() => navigate('/admin')}
        className="px-6 py-2 text-white bg-purple-600 rounded-md hover:bg-gray-950 cursor-pointer"
      >
        Go to Home
      </button>
    </div>
  );
}

const g = (slug, el, action) => (
  <Guard slug={slug} action={action}>
    {el}
  </Guard>
);

export default function App() {
  return (
    <AuthProvider>
      <LanguageProvider>
        <BrowserRouter>
          <Routes>
            <Route path="/admin/login" element={<Login />} />
            <Route
              path="/admin"
              element={
                <RequireAuth>
                  <Layout />
                </RequireAuth>
              }
            >
              <Route index element={<Home />} />
              <Route path="dashboard" element={<Navigate to="/admin" replace />} />
              <Route path="products" element={g('products', <Products />)} />
              <Route path="products/new" element={g('products', <ProductForm />, 'create')} />
              <Route path="products/edit/:id" element={g('products', <ProductForm />, 'edit')} />
              <Route path="products/stock/:id" element={g('products', <ProductStockView />)} />
              <Route path="matrix" element={g('products', <Matrices />)} />
              <Route path="matrix/new" element={g('products', <MatrixForm />, 'create')} />
              <Route path="matrix/edit/:id" element={g('products', <MatrixForm />, 'edit')} />
              <Route path="categories" element={g('categories', <Categories />)} />
              <Route path="brands" element={g('categories', <Brands />)} />
              <Route path="customers" element={g('customers', <Customers />)} />
              <Route path="customers/:id" element={g('customers', <CustomerView />)} />
              <Route path="customer-messages" element={g('customer_messages', <CustomerMessages />)} />
              <Route path="vendors" element={g('receiving', <Vendors />)} />
              <Route path="vendors/:id" element={g('receiving', <VendorView />)} />
              <Route path="purchase-orders" element={g('receiving', <PurchaseOrders />)} />
              <Route path="purchase-orders/new" element={g('receiving', <PurchaseOrderCreate />, 'create')} />
              <Route path="purchase-orders/view/:id" element={g('receiving', <PurchaseOrderView />)} />
              <Route path="receiving" element={g('receiving', <Receivings />)} />
              <Route path="receiving/new" element={g('receiving', <ReceivingCreate />, 'create')} />
              <Route path="receiving/view/:id" element={g('receiving', <ReceivingView />)} />
              <Route path="locations" element={g('locations', <Locations />)} />
              <Route path="transfers" element={g('transfers', <Transfers />)} />
              <Route path="transfers/new" element={g('transfers', <TransferCreate />, 'create')} />
              <Route path="transfers/edit/:id" element={g('transfers', <TransferCreate key="edit-draft" />, 'create')} />
              <Route path="transfers/view/:id" element={g('transfers', <TransferView />)} />
              <Route path="stock" element={g('stock_locations', <StockByLocation />)} />
              <Route path="inventory" element={g('inventory', <Inventory />)} />
              <Route path="forecast" element={g('inventory', <Forecast />)} />
              <Route path="stock/count" element={g('stock_adjustments', <StockTake />, 'create')} />
              <Route path="returns" element={g('returns', <Returns />)} />
              <Route path="returns/new" element={g('returns', <ReturnCreate />, 'create')} />
              <Route path="returns/view/:id" element={g('returns', <ReturnView />)} />
              <Route path="invoices" element={g('invoices', <Invoices />)} />
              <Route path="invoices/create-invoice" element={g('invoices', <InvoiceCreate key="new-invoice" />, 'create')} />
              <Route path="invoices/fast" element={<Guard check={(can) => can('invoices', 'create') || can('quotations', 'create')}><InvoiceCreate key="fast" layout="fast" /></Guard>} />
              <Route path="invoices/view/:id" element={g('invoices', <InvoiceView />)} />
              <Route path="invoices/edit/:id" element={g('invoices', <InvoiceCreate key="edit-invoice" />, 'edit')} />
              <Route path="price-approvals" element={g('sell_below_minimum', <PriceApprovals />)} />
              <Route path="quotations" element={g('quotations', <Quotations />)} />
              <Route path="quotations/create" element={g('quotations', <InvoiceCreate key="new-quote" kind="quote" />, 'create')} />
              <Route path="quotations/edit/:id" element={g('quotations', <InvoiceCreate key="edit-quote" kind="quote" />, 'edit')} />
              <Route path="quotations/view/:id" element={g('quotations', <QuotationView />)} />
              <Route path="expenses" element={g('expenses', <Expenses />)} />
              <Route path="expenses/staff" element={g('staff', <Staff />)} />
              <Route path="expenses/staff/:id" element={g('staff', <StaffView />)} />
              <Route path="expenses/hours" element={g('staff_attendance', <StaffAttendance />)} />
              <Route path="expenses/recurring" element={g('expenses', <RecurringExpenses />)} />
              <Route path="expenses/categories" element={g('expenses', <ExpenseCategories />)} />
              <Route path="payments" element={g('payment_history', <Payments />)} />
              <Route path="payments/pending" element={g('payment_clearance', <PendingPayments />)} />
              <Route
                path="vendor-cheques"
                element={
                  <Guard check={(can) => can('payment_clearance') && can('product_cost')}>
                    <VendorCheques />
                  </Guard>
                }
              />
              <Route
                path="import-export"
                element={
                  <Guard check={(can) => can('import_export') && (can('products') || can('customers'))}>
                    <ImportExport />
                  </Guard>
                }
              />
              <Route path="roles" element={g('roles', <Roles />)} />
              <Route path="roles/permissions/:id" element={g('roles', <RolePermissions />)} />
              <Route path="users" element={g('users', <Users />)} />
              <Route path="reports" element={g('reports', <Reports />)} />
              <Route path="settings/company-settings" element={g('settings', <CompanySettings />)} />
              <Route path="settings/customer-emails" element={g('settings', <CustomerEmails />)} />
              <Route path="settings/profile" element={<AdminOnly><Profile /></AdminOnly>} />
              <Route path="unauthorized" element={<Unauthorized />} />
              <Route path="*" element={<Navigate to="/admin" replace />} />
            </Route>
            <Route path="*" element={<Navigate to="/admin" replace />} />
          </Routes>
        </BrowserRouter>
        {/* top-center: top-right sat over every list page's "New ..." button, so the next click just closed the toast */}
        <ToastContainer position="top-center" autoClose={3000} hideProgressBar theme="light" />
      </LanguageProvider>
    </AuthProvider>
  );
}
