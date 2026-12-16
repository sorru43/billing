import express from 'express';
import helmet from 'helmet';
import cookieParser from 'cookie-parser';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { config } from './config.js';
import { requireAuth, csrfGuard, noMoney } from './auth.js';
import { purgeExpiredInvoices } from './archive.js';
import authRoutes from './routes/auth.js';
import productRoutes from './routes/products.js';
import barcodeListRoutes from './routes/barcodeList.js';
import matrixRoutes from './routes/matrices.js';
import categoryRoutes from './routes/categories.js';
import brandRoutes from './routes/brands.js';
import customerRoutes from './routes/customers.js';
import invoiceRoutes from './routes/invoices.js';
import paymentRoutes from './routes/payments.js';
import vendorRoutes from './routes/vendors.js';
import vendorChequeRoutes from './routes/vendorCheques.js';
import reminderRoutes from './routes/reminders.js';
import receivingRoutes from './routes/receivings.js';
import purchaseOrderRoutes from './routes/purchaseOrders.js';
import returnRoutes from './routes/returns.js';
import roleRoutes from './routes/roles.js';
import userRoutes from './routes/users.js';
import reportRoutes from './routes/reports.js';
import settingsRoutes from './routes/settings.js';
import dashboardRoutes from './routes/dashboard.js';
import brandingRoutes from './routes/branding.js';
import ruleApprovalRoutes from './routes/ruleApprovals.js';
import priceApprovalRoutes from './routes/priceApprovals.js';
import licenceTypeRoutes from './routes/licenceTypes.js';
import quotationRoutes from './routes/quotations.js';
import { expireQuotations } from './quotes.js';
import expenseRoutes from './routes/expenses.js';
import { categoryRoutes as expenseCategoryRoutes, staffRoutes, recurringRoutes } from './routes/expenseSetup.js';
import { generateDueExpenses } from './expenses.js';
import staffAttendanceRoutes from './routes/staffAttendance.js';
import locationRoutes from './routes/locations.js';
import transferRoutes from './routes/transfers.js';
import transferStepRoutes from './routes/transferSteps.js';
import productStockRoutes from './routes/productStock.js';
import stockRoutes from './routes/stock.js';
import inventoryRoutes from './routes/inventory.js';
import { stockMismatches } from './stock.js';
import { startBalanceEmailJob } from './balanceEmail.js';
import { startCustomerMessageJob } from './customerMessages.js';
import customerMessageRoutes from './routes/customerMessages.js';
import { query } from './db.js';

const app = express();
const WEB = path.join(path.dirname(fileURLToPath(import.meta.url)), '..', '..', 'web', 'dist');

app.disable('x-powered-by');
app.set('trust proxy', 1); // behind nginx: real client IP for rate limiting
app.use(
  helmet({
    contentSecurityPolicy: {
      directives: {
        defaultSrc: ["'self'"],
        scriptSrc: ["'self'"],
        styleSrc: ["'self'", "'unsafe-inline'"],
        // https: lets barcode lookup photos show; they come from many store/CDN hosts, so no fixed list.
        imgSrc: ["'self'", 'data:', 'https:'],
        fontSrc: ["'self'", 'data:'],
        connectSrc: ["'self'"],
        frameSrc: ["'self'"], // invoice PDF preview
        objectSrc: ["'none'"],
        frameAncestors: ["'self'"],
        baseUri: ["'self'"],
        formAction: ["'self'"],
      },
    },
    crossOriginEmbedderPolicy: false,
  }),
);
app.use(express.json({ limit: '200kb' }));
app.use(cookieParser());

const api = express.Router();
api.use(csrfGuard);
api.use('/auth', authRoutes);
api.use('/branding', brandingRoutes); // public: logos
api.use(requireAuth); // everything below needs a session
// REQ-8.10: billing, payments and expenses are never a Location Manager's (modules.js MONEY_MODULES)
api.use(['/invoices', '/rule-approvals', '/price-approvals', '/quotations', '/returns', '/payments', '/vendor-cheques', '/expenses', '/expense-categories', '/staff', '/staff-attendance', '/recurring-expenses'], noMoney);
api.use('/dashboard', dashboardRoutes);
api.use('/reminders', reminderRoutes);
api.use('/products', productRoutes);
api.use('/barcode-list', barcodeListRoutes);
api.use('/matrices', matrixRoutes);
api.use('/categories', categoryRoutes);
api.use('/brands', brandRoutes);
api.use('/customers', customerRoutes);
api.use('/customer-messages', noMoney, customerMessageRoutes);
api.use('/invoices', invoiceRoutes);
api.use('/rule-approvals', ruleApprovalRoutes);
api.use('/price-approvals', priceApprovalRoutes);
api.use('/licence-types', licenceTypeRoutes);
api.use('/quotations', quotationRoutes);
api.use('/expenses', expenseRoutes);
api.use('/expense-categories', expenseCategoryRoutes);
api.use('/staff', staffRoutes);
api.use('/staff-attendance', staffAttendanceRoutes);
api.use('/recurring-expenses', recurringRoutes);
api.use('/payments', paymentRoutes);
api.use('/vendors', vendorRoutes);
api.use('/vendor-cheques', vendorChequeRoutes);
api.use('/receivings', receivingRoutes);
api.use('/purchase-orders', purchaseOrderRoutes);
api.use('/locations', locationRoutes);
// the two-step routes first: they pass a one-step transfer on to the routes after them
api.use('/transfers', transferStepRoutes);
api.use('/transfers', transferRoutes);
api.use('/products', productStockRoutes);
api.use('/stock', stockRoutes);
api.use('/inventory', inventoryRoutes);
api.use('/returns', returnRoutes);
api.use('/roles', roleRoutes);
api.use('/users', userRoutes);
api.use('/reports', reportRoutes);
api.use('/settings', settingsRoutes);
api.use((req, res) => res.status(404).json({ success: false, message: 'Not found' }));
app.use('/api', (req, res, next) => {
  res.set('Cache-Control', 'no-store');
  next();
}, api);

// Frontend (built SPA).
app.use('/assets', express.static(path.join(WEB, 'assets'), { immutable: true, maxAge: '1y' }));
app.use(express.static(WEB, { index: false, maxAge: '1h' }));
app.get('/', (req, res) => res.redirect('/admin'));
app.get(['/admin', '/admin/*'], (req, res) => res.sendFile(path.join(WEB, 'index.html'), { headers: { 'Cache-Control': 'no-cache' } }));
app.use((req, res) => res.status(404).send('Not found'));

// Errors: log details server-side, never leak stack traces to clients.
// eslint-disable-next-line no-unused-vars
app.use((err, req, res, next) => {
  if (err.type === 'entity.parse.failed') return res.status(400).json({ success: false, message: 'Invalid JSON' });
  if (err.type === 'entity.too.large') {
    return res.status(413).json({ success: false, message: req.path.includes('/logo/') ? 'Logo must be 1 MB or smaller' : 'Request too large' });
  }
  console.error(err);
  res.status(500).json({ success: false, message: 'Something went wrong. Please try again.' });
});

app.listen(config.port, '127.0.0.1', () => {
  console.log(`billing listening on 127.0.0.1:${config.port}`);
  // Every 5 minutes: email invoices paid more than the retention window ago to the archive address, then delete them.
  purgeExpiredInvoices();
  setInterval(purgeExpiredInvoices, 5 * 60 * 1000).unref();
  // Quotations past their valid-until date become expired (also checked whenever they are opened).
  const expire = () => expireQuotations().catch((e) => console.error('quotation expiry:', e.message));
  expire();
  setInterval(expire, 5 * 60 * 1000).unref();
  // This week's salaries and this period's recurring expenses become due (also when Expenses is opened).
  const dueExpenses = () => generateDueExpenses().catch((e) => console.error('due expenses:', e.message));
  dueExpenses();
  setInterval(dueExpenses, 60 * 60 * 1000).unref();
  // Daily: a product's total must equal the sum of its locations. Logged so it is seen and fixed.
  const checkStock = () => stockMismatches({ query })
    .then((rows) => rows.forEach((p) => console.error(`stock mismatch: ${p.name} (${p.id}) total ${p.quantity}, by location ${p.by_location}`)))
    .catch((e) => console.error('stock check:', e.message));
  checkStock();
  setInterval(checkStock, 24 * 60 * 60 * 1000).unref();
  // Customer balance emails go out a short while after the change that caused them.
  startBalanceEmailJob();
  // Emails sent from Customer Messages go out a few at a time.
  startCustomerMessageJob();
});
