// Permission modules, grouped the way the Role Permissions screen shows them.
// `actions` limits a row to some of view / create / edit / delete; a group's `labels` renames a column
// (Reports: "create" is "Send by Email").
export const MODULE_GROUPS = [
  {
    moduleName: 'Main',
    children: [
      { slug: 'dashboard', moduleName: 'Dashboard' },
      { slug: 'dashboard_money', moduleName: 'Money totals on the dashboard', actions: ['view'], note: 'Pending expenses, owed to vendors, customer checks waiting.' },
    ],
  },
  {
    moduleName: 'Inventory & Sales',
    children: [
      { slug: 'products', moduleName: 'Products' },
      { slug: 'customers', moduleName: 'Customers' },
      // REQ-21: email all customers, or the ones ticked, what they owe or that it has been a while. No existing role has it.
      { slug: 'customer_messages', moduleName: 'Customer Messages', actions: ['view', 'create'], note: 'View: the page and what was sent. Create: send.' },
      // Without it, staff search invoices and customers instead of seeing the lists (REQ-14.01).
      { slug: 'full_lists', moduleName: 'See full invoice and customer lists', actions: ['view'], note: 'Without it the Invoices and Customers pages are search only, and the customer list has no Invoices Total / Paid.' },
      // REQ-11.10: cost, the minimum selling price and cost values.
      { slug: 'product_cost', moduleName: 'See cost prices', actions: ['view'], note: 'Cost on products, the minimum selling price and stock value at cost.' },
      // Setting a customer's credit limit (rules.js). Admins always can.
      { slug: 'customer_credit_limit', moduleName: 'Customer credit limit', actions: ['edit'], note: "Set or change a customer's credit limit." },
      // A customer's licences (tobacco, vape, …) checked on invoices (rules.js). Admins always can.
      { slug: 'customer_licences', moduleName: 'Customer licences', actions: ['view', 'edit'], note: "See / change a customer's licence numbers and expiry dates." },
      { slug: 'categories', moduleName: 'Categories & Brands' },
      { slug: 'returns', moduleName: 'Returns' },
      { slug: 'receiving', moduleName: 'Receiving Inventory & Vendors' },
      { slug: 'import_export', moduleName: 'Import / Export (products & customers)' },
    ],
  },
  {
    // Module 8: warehouses and shops. Stock itself moves through invoices, receivings, returns and
    // transfers, each under its own permission.
    moduleName: 'Locations',
    children: [
      { slug: 'locations', moduleName: 'Warehouses & shops', note: 'Edit also covers making a location the default.' },
      // Staff tied to a location see only its column.
      { slug: 'stock_locations', moduleName: 'Stock by location', actions: ['view'], note: 'The products × locations grid and its Excel export.' },
      // Staff tied to a location only move stock in or out of it. Cancelling is admin only.
      { slug: 'transfers', moduleName: 'Stock transfers', actions: ['view', 'create'], note: 'Create: move stock between locations. Cancelling a transfer is admin only.' },
      // Client changes of 8 Dec (REQ-18.01): location cards with their goods and value.
      { slug: 'inventory', moduleName: 'Inventory', actions: ['view'], note: 'The Inventory and Forecast pages. Cost values also need See cost prices.' },
      // Changing a location's count by hand (damaged, lost, found), always with a reason and a note. No existing role has it.
      { slug: 'stock_adjustments', moduleName: 'Stock adjustments', createOnly: true, actions: ['create'], note: 'Count stock at a location (Stock by Location, a stock take, the product page), with a reason and a note.' },
    ],
  },
  {
    moduleName: 'Invoices',
    children: [
      // Making invoices. Seeing, editing and deleting them is per status, on the two rows below
      // (auth.js derives "invoices" view / edit / delete from them for the older checks).
      { slug: 'invoices', moduleName: 'New invoices', createOnly: true, actions: ['create'], note: 'Make and print invoices. Seeing the invoice list needs View on Unpaid or Paid below.' },
      { slug: 'invoices_unpaid', moduleName: 'Unpaid invoices', actions: ['view', 'edit', 'delete'], note: 'Includes part-paid invoices. Edit also covers taking a payment on them.' },
      { slug: 'invoices_paid', moduleName: 'Paid invoices', actions: ['view', 'edit', 'delete'] },
      { slug: 'payment_history', moduleName: 'Payment History', actions: ['view'], note: 'Every payment received from customers.' },
      // Checks / wires are pending until marked cleared (balance.js). Taking back a payment that has
      // already cleared is admin only, whatever the role says.
      {
        slug: 'payment_clearance',
        moduleName: 'Payment clearance (check / wire / ACH)',
        actions: ['view', 'edit'],
        note: 'View: Pending Payments, Vendor Checks and the check reminders. Edit: Mark Deposited / Cleared / Bounced / Cancel, for customers and vendors.',
      },
      // Without this, staff can open an invoice only right after creating it (until the first print,
      // or 30 minutes) or after an admin approves their request. Only "view" applies.
      { slug: 'invoice_history', moduleName: 'See past invoices (no admin approval needed)', actions: ['view'] },
      // The two ways to print an invoice (routes/invoices.js). Whole covers Print and the PDF; a role with only
      // Raw gets the Raw print button alone, so nobody hands out the full invoice by mistake.
      { slug: 'invoice_print', moduleName: 'Print whole invoice', actions: ['view'], note: 'The Print and PDF buttons: header, customer and everything else.' },
      { slug: 'invoice_print_raw', moduleName: 'Print raw invoice', actions: ['view'], note: 'The Raw print button: only the parts ticked in Settings → Raw Print.' },
      { slug: 'invoice_email', moduleName: 'Email invoice', actions: ['view'], note: 'The Email button. It sends the whole invoice to the address typed.' },
      // Without it (view only), the invoice screen sets prices by itself and the server holds to it
      // (invoices.js, applyPriceRules): each line gets the customer's own price, else the price of the
      // customer's level. The level itself is never chosen on an invoice: it is set on the customer.
      {
        slug: 'invoice_prices',
        moduleName: 'Change prices on invoices',
        actions: ['view'],
        note: "Type a different price on an invoice line. For a saved customer it is kept as their own price for next time.",
      },
      // Quotations (Module 6): never touch stock or balances. Edit also covers Mark as sent and Approve;
      // Reject deletes, so it takes Edit and Delete. Converting needs the row below (and New invoices).
      // REQ-11.02: price a line under cost + the category's margin, and approve others' requests to.
      { slug: 'sell_below_minimum', moduleName: 'Sell below minimum price', actions: ['view'], note: 'Also approves requests from staff. A note is always needed.' },
      { slug: 'quotations', moduleName: 'Quotations', note: 'Edit also covers Mark as sent and Approve. Reject deletes the quotation, so it needs Edit and Delete.' },
      // The same three for quotations (routes/quotations.js). Emailing also needs Quotations edit: it marks a draft as sent.
      { slug: 'quotation_print', moduleName: 'Print whole quotation', actions: ['view'], note: 'The Print and PDF buttons: header, customer and everything else.' },
      { slug: 'quotation_print_raw', moduleName: 'Print raw quotation', actions: ['view'], note: 'The Raw print button: only the parts ticked in Settings → Raw Print.' },
      { slug: 'quotation_email', moduleName: 'Email quotation', actions: ['view'], note: 'The Email button. Also needs Edit on Quotations.' },
      { slug: 'quotation_convert', moduleName: 'Convert quotations to invoices', actions: ['view'], note: 'Also needs New invoices.' },
    ],
  },
  {
    // Expenses (Module 2). Edit also covers paying due expenses and the expense categories. Salary
    // entries and amounts are only for roles with Staff view.
    moduleName: 'Expenses',
    children: [
      { slug: 'expenses', moduleName: 'Expenses', note: 'Edit also covers paying due expenses and managing categories. Salaries need Staff view too.' },
      { slug: 'staff', moduleName: 'Staff & salaries', note: 'Staff list, pay type and pay. View also shows salary entries in Expenses.' },
      { slug: 'staff_attendance', moduleName: 'Staff hours & pay out', actions: ['view', 'edit'], note: 'Edit: mark the days of hourly staff. Paying them out also needs Staff view.' },
    ],
  },
  {
    // One row per report. View = open it on screen, "Send by Email" (create) = email it as PDF + CSV.
    // Reports are never stored, so there is nothing to edit or delete. auth.js derives "reports"
    // view / create (the Reports page itself) from these rows.
    moduleName: 'Reports',
    labels: { create: 'Send by Email' },
    children: [
      { slug: 'report_sales', moduleName: 'Sales', actions: ['view', 'create'] },
      { slug: 'report_unpaid', moduleName: 'Unpaid invoices', actions: ['view', 'create'] },
      { slug: 'report_paid', moduleName: 'Paid invoices', actions: ['view', 'create'] },
      { slug: 'report_inventory', moduleName: 'Inventory', actions: ['view', 'create'] },
      { slug: 'report_low_stock', moduleName: 'Low stock', actions: ['view', 'create'] },
      { slug: 'report_out_of_stock', moduleName: 'Out of stock', actions: ['view', 'create'] },
      { slug: 'report_price_list', moduleName: 'Price list', actions: ['view', 'create'] },
      { slug: 'report_cheques', moduleName: 'Check register', actions: ['view', 'create'] },
      { slug: 'report_overrides', moduleName: 'Sales rule overrides', actions: ['view', 'create'] },
      { slug: 'report_expenses', moduleName: 'Expenses & salaries', actions: ['view', 'create'], note: 'The salary report also needs Staff view.' },
      { slug: 'report_stock_movement', moduleName: 'Stock movement', actions: ['view', 'create'] },
      { slug: 'report_transfers', moduleName: 'Transfers', actions: ['view', 'create'] },
    ],
  },
  {
    moduleName: 'Roles & Permissions',
    children: [
      { slug: 'users', moduleName: 'Users' },
      { slug: 'roles', moduleName: 'Roles & Permissions' },
    ],
  },
  { moduleName: 'Settings', children: [{ slug: 'settings', moduleName: 'Company & Email Settings' }] },
];

export const MODULE_SLUGS = MODULE_GROUPS.flatMap((g) => g.children.map((c) => c.slug));
export const ACTIONS = ['view', 'create', 'edit', 'delete'];

// REQ-8.10: what a Location Manager never holds, whatever their role is given: billing, payments,
// expenses and every report about money (prices are never shown to them, and the role has no billing).
// auth.js loadPermissions drops these rows for them, so every check and the screens (/auth/me) agree.
// The stock reports stay.
export const MONEY_MODULES = [
  'invoices', 'invoices_unpaid', 'invoices_paid', 'invoice_history', 'invoice_print', 'invoice_print_raw', 'invoice_email', 'invoice_prices', 'payment_history', 'payment_clearance',
  'quotations', 'quotation_print', 'quotation_print_raw', 'quotation_email', 'quotation_convert', 'returns', 'customer_credit_limit', 'expenses', 'staff', 'staff_attendance',
  'sell_below_minimum', 'product_cost', 'dashboard_money', 'customer_messages',
  'report_sales', 'report_unpaid', 'report_paid', 'report_price_list', 'report_cheques', 'report_overrides', 'report_expenses',
];
export const NO_MONEY = "A Location Manager doesn't see billing or money; ask office staff";

// Invoice rights per status: an invoice with any balance owed (unpaid or part-paid) is "unpaid".
export const INVOICE_STATUS_SLUGS = ['invoices_unpaid', 'invoices_paid'];
export const invoiceSlug = (status) => (status === 'paid' ? 'invoices_paid' : 'invoices_unpaid');

// Report type (routes/reports.js) -> its permission row.
export const REPORT_SLUGS = {
  sales: 'report_sales',
  unpaid: 'report_unpaid',
  paid: 'report_paid',
  inventory: 'report_inventory',
  'low-stock': 'report_low_stock',
  'out-of-stock': 'report_out_of_stock',
  'price-list': 'report_price_list',
  cheques: 'report_cheques',
  overrides: 'report_overrides',
  expenses: 'report_expenses',
  salaries: 'report_expenses',
  'stock-movement': 'report_stock_movement',
  transfers: 'report_transfers',
  // owner only: no role row, so only admins have it
  profit: 'report_profit',
};
