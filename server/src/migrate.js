import bcrypt from 'bcryptjs';
import crypto from 'node:crypto';
import { pool } from './db.js';

const schema = `
CREATE EXTENSION IF NOT EXISTS pgcrypto;

CREATE TABLE IF NOT EXISTS roles (
  id          uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  role_name   text NOT NULL UNIQUE,
  status      boolean NOT NULL DEFAULT true,
  created_at  timestamptz NOT NULL DEFAULT now()
);

CREATE TABLE IF NOT EXISTS role_permissions (
  role_id     uuid NOT NULL REFERENCES roles(id) ON DELETE CASCADE,
  module_slug text NOT NULL,
  can_view    boolean NOT NULL DEFAULT false,
  can_create  boolean NOT NULL DEFAULT false,
  can_edit    boolean NOT NULL DEFAULT false,
  can_delete  boolean NOT NULL DEFAULT false,
  PRIMARY KEY (role_id, module_slug)
);

CREATE TABLE IF NOT EXISTS users (
  id             uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  first_name     text NOT NULL,
  last_name      text NOT NULL DEFAULT '',
  email          text NOT NULL UNIQUE,
  phone          text NOT NULL DEFAULT '',
  password_hash  text NOT NULL,
  user_type      smallint NOT NULL DEFAULT 2,          -- 1 = super admin, 2 = staff
  role_id        uuid REFERENCES roles(id) ON DELETE SET NULL,
  status         boolean NOT NULL DEFAULT true,
  token_version  integer NOT NULL DEFAULT 0,           -- bump to invalidate sessions
  created_at     timestamptz NOT NULL DEFAULT now(),
  updated_at     timestamptz NOT NULL DEFAULT now()
);

CREATE TABLE IF NOT EXISTS categories (
  id          uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  name        text NOT NULL UNIQUE,
  slug        text NOT NULL UNIQUE,
  status      boolean NOT NULL DEFAULT true,
  created_at  timestamptz NOT NULL DEFAULT now()
);

CREATE TABLE IF NOT EXISTS products (
  id                  uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  name                text NOT NULL,
  cost                numeric(14,2) NOT NULL DEFAULT 0,
  selling_price       numeric(14,2) NOT NULL DEFAULT 0,   -- price level 1
  top_customer_price  numeric(14,2) NOT NULL DEFAULT 0,   -- price level 2
  jobber_price        numeric(14,2) NOT NULL DEFAULT 0,   -- price level 3
  quantity            integer NOT NULL DEFAULT 0,
  barcode             text UNIQUE,
  description         text NOT NULL DEFAULT '',
  category_id         uuid REFERENCES categories(id) ON DELETE SET NULL,
  status              boolean NOT NULL DEFAULT true,
  created_at          timestamptz NOT NULL DEFAULT now(),
  updated_at          timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS products_category_idx ON products(category_id);

CREATE SEQUENCE IF NOT EXISTS invoice_number_seq START 1;

-- Invoices are short-lived: kept for the retention window, then emailed to the
-- private archive address and hard-deleted. Line items are a JSON snapshot so the
-- emailed copy is complete even if a product is later edited or removed.
CREATE TABLE IF NOT EXISTS invoices (
  id                uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  invoice_number    text NOT NULL UNIQUE,
  invoice_date      date NOT NULL,
  due_date          date,
  customer_name     text NOT NULL,
  customer_email    text NOT NULL DEFAULT '',
  customer_phone    text NOT NULL DEFAULT '',
  customer_address  text NOT NULL DEFAULT '',
  price_level       text NOT NULL DEFAULT 'selling',
  items             jsonb NOT NULL,
  subtotal          numeric(14,2) NOT NULL,
  discount_total    numeric(14,2) NOT NULL,
  tax_total         numeric(14,2) NOT NULL,
  total             numeric(14,2) NOT NULL,
  notes             text NOT NULL DEFAULT '',
  status            text NOT NULL DEFAULT 'unpaid',
  created_by        uuid REFERENCES users(id) ON DELETE SET NULL,
  created_at        timestamptz NOT NULL DEFAULT now(),
  expires_at        timestamptz NOT NULL,
  archive_attempts  integer NOT NULL DEFAULT 0,
  archive_error     text
);
CREATE INDEX IF NOT EXISTS invoices_expires_idx ON invoices(expires_at);

CREATE TABLE IF NOT EXISTS customers (
  id           uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  name         text NOT NULL,
  company      text NOT NULL DEFAULT '',
  email        text NOT NULL DEFAULT '',
  phone        text NOT NULL DEFAULT '',
  address      text NOT NULL DEFAULT '',
  tax_number   text NOT NULL DEFAULT '',
  price_level  text NOT NULL DEFAULT 'selling',      -- default price level for their invoices
  notes        text NOT NULL DEFAULT '',
  status       boolean NOT NULL DEFAULT true,
  created_at   timestamptz NOT NULL DEFAULT now(),
  updated_at   timestamptz NOT NULL DEFAULT now()
);
-- Email is optional, but two customers cannot share one (it is the import match key).
CREATE UNIQUE INDEX IF NOT EXISTS customers_email_uq ON customers (lower(email)) WHERE email <> '';
CREATE INDEX IF NOT EXISTS customers_name_idx ON customers (lower(name));

-- Matrix items: one parent (e.g. "Vape Juice") with up to two attributes
-- (e.g. Flavor x Size). Every variant is a normal row in products, so stock,
-- barcodes, invoices, reports and import/export keep working unchanged.
CREATE TABLE IF NOT EXISTS product_matrices (
  id                  uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  name                text NOT NULL,
  category_id         uuid REFERENCES categories(id) ON DELETE SET NULL,
  description         text NOT NULL DEFAULT '',
  attr1_name          text NOT NULL,
  attr1_values        jsonb NOT NULL DEFAULT '[]',
  attr2_name          text NOT NULL DEFAULT '',
  attr2_values        jsonb NOT NULL DEFAULT '[]',
  cost                numeric(14,2) NOT NULL DEFAULT 0,
  selling_price       numeric(14,2) NOT NULL DEFAULT 0,
  top_customer_price  numeric(14,2) NOT NULL DEFAULT 0,
  jobber_price        numeric(14,2) NOT NULL DEFAULT 0,
  status              boolean NOT NULL DEFAULT true,
  created_at          timestamptz NOT NULL DEFAULT now(),
  updated_at          timestamptz NOT NULL DEFAULT now()
);
CREATE UNIQUE INDEX IF NOT EXISTS product_matrices_name_uq ON product_matrices (lower(name));
ALTER TABLE products ADD COLUMN IF NOT EXISTS matrix_id uuid REFERENCES product_matrices(id) ON DELETE CASCADE;
ALTER TABLE products ADD COLUMN IF NOT EXISTS option1 text NOT NULL DEFAULT '';
ALTER TABLE products ADD COLUMN IF NOT EXISTS option2 text NOT NULL DEFAULT '';
CREATE INDEX IF NOT EXISTS products_matrix_idx ON products(matrix_id);
CREATE UNIQUE INDEX IF NOT EXISTS products_matrix_opts_uq ON products (matrix_id, lower(option1), lower(option2)) WHERE matrix_id IS NOT NULL;

-- Customer statements: invoices remember which saved customer they belong to.
ALTER TABLE invoices ADD COLUMN IF NOT EXISTS customer_id uuid REFERENCES customers(id) ON DELETE SET NULL;
CREATE INDEX IF NOT EXISTS invoices_customer_idx ON invoices(customer_id);
-- Link older invoices to a saved customer by email, else by exact name (only when that name is unique).
UPDATE invoices i SET customer_id = c.id FROM customers c
 WHERE i.customer_id IS NULL AND i.customer_email <> '' AND lower(c.email) = lower(i.customer_email);
UPDATE invoices i SET customer_id = c.id FROM customers c
 WHERE i.customer_id IS NULL AND lower(trim(c.name)) = lower(trim(i.customer_name))
   AND (SELECT count(*) FROM customers c2 WHERE lower(trim(c2.name)) = lower(trim(i.customer_name))) = 1;

-- Vendors and inventory receiving (purchases). Kept permanently.
CREATE TABLE IF NOT EXISTS vendors (
  id          uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  name        text NOT NULL,
  company     text NOT NULL DEFAULT '',
  email       text NOT NULL DEFAULT '',
  phone       text NOT NULL DEFAULT '',
  address     text NOT NULL DEFAULT '',
  notes       text NOT NULL DEFAULT '',
  status      boolean NOT NULL DEFAULT true,
  created_at  timestamptz NOT NULL DEFAULT now(),
  updated_at  timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS vendors_name_idx ON vendors (lower(name));

CREATE SEQUENCE IF NOT EXISTS receiving_number_seq START 1;
CREATE TABLE IF NOT EXISTS receivings (
  id                 uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  receiving_number   text NOT NULL UNIQUE,
  vendor_id          uuid REFERENCES vendors(id) ON DELETE SET NULL,
  vendor_name        text NOT NULL,
  vendor_invoice_no  text NOT NULL DEFAULT '',
  received_date      date NOT NULL,
  status             text NOT NULL DEFAULT 'unpaid',
  price_rule         text NOT NULL DEFAULT 'percent',
  items              jsonb NOT NULL,
  total              numeric(14,2) NOT NULL,
  notes              text NOT NULL DEFAULT '',
  created_by         uuid REFERENCES users(id) ON DELETE SET NULL,
  created_at         timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS receivings_vendor_idx ON receivings(vendor_id);

-- Returns: items given back against an invoice or by customer name, at the price the customer paid. Kept permanently.
CREATE SEQUENCE IF NOT EXISTS return_number_seq START 1;
CREATE TABLE IF NOT EXISTS returns (
  id              uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  return_number   text NOT NULL UNIQUE,
  invoice_id      uuid,
  invoice_number  text DEFAULT '',
  customer_id     uuid REFERENCES customers(id) ON DELETE SET NULL,
  customer_name   text NOT NULL,
  settlement      text NOT NULL DEFAULT 'credit',
  items           jsonb NOT NULL,
  total           numeric(14,2) NOT NULL,
  reason          text NOT NULL DEFAULT '',
  created_by      uuid REFERENCES users(id) ON DELETE SET NULL,
  created_at      timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS returns_invoice_idx ON returns(invoice_number);
CREATE INDEX IF NOT EXISTS returns_customer_idx ON returns(customer_id);

-- Permanent sales ledger so invoice expiration (1hr retention) never loses what customers owe or purchased.
ALTER TABLE invoices ADD COLUMN IF NOT EXISTS paid_amount numeric(14,2) NOT NULL DEFAULT 0;
ALTER TABLE receivings ADD COLUMN IF NOT EXISTS paid_amount numeric(14,2) NOT NULL DEFAULT 0;

CREATE TABLE IF NOT EXISTS customer_sales_records (
  id             uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  invoice_id     uuid,
  invoice_number text NOT NULL,
  customer_id    uuid REFERENCES customers(id) ON DELETE SET NULL,
  customer_name  text NOT NULL,
  invoice_date   date NOT NULL,
  total          numeric(14,2) NOT NULL,
  paid_amount    numeric(14,2) NOT NULL DEFAULT 0,
  status         text NOT NULL DEFAULT 'unpaid',
  items          jsonb NOT NULL,
  created_at     timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS customer_sales_cust_idx ON customer_sales_records(customer_id);
CREATE INDEX IF NOT EXISTS customer_sales_name_idx ON customer_sales_records(lower(trim(customer_name)));
CREATE INDEX IF NOT EXISTS customer_sales_inv_idx ON customer_sales_records(invoice_number);
CREATE INDEX IF NOT EXISTS customer_sales_date_idx ON customer_sales_records(invoice_date);

ALTER TABLE customer_sales_records ADD COLUMN IF NOT EXISTS invoice_deleted boolean NOT NULL DEFAULT false;
ALTER TABLE customer_sales_records ADD COLUMN IF NOT EXISTS payment_method text DEFAULT '';
ALTER TABLE customer_sales_records ADD COLUMN IF NOT EXISTS notes text DEFAULT '';

-- Backfill any invoices into customer_sales_records so sales values are permanently preserved
INSERT INTO customer_sales_records (invoice_id, invoice_number, customer_id, customer_name, invoice_date, total, paid_amount, status, items, created_at)
SELECT i.id, i.invoice_number, i.customer_id, i.customer_name, i.invoice_date, i.total, i.paid_amount, i.status, i.items, i.created_at
FROM invoices i
WHERE i.status NOT IN ('cancelled', 'pending_approval') AND NOT EXISTS (
  SELECT 1 FROM customer_sales_records csr WHERE csr.invoice_number = i.invoice_number
);

-- Customer item price history: tracks what each customer paid so returns automatically use their lowest paid price.
CREATE TABLE IF NOT EXISTS customer_item_prices (
  id             uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  customer_id    uuid REFERENCES customers(id) ON DELETE SET NULL,
  customer_name  text NOT NULL,
  product_id     uuid REFERENCES products(id) ON DELETE SET NULL,
  product_name   text NOT NULL,
  barcode        text NOT NULL DEFAULT '',
  unit_price     numeric(14,2) NOT NULL,
  quantity       integer NOT NULL DEFAULT 1,
  invoice_number text NOT NULL DEFAULT '',
  invoice_date   date NOT NULL,
  created_at     timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS cip_cust_prod_idx ON customer_item_prices(customer_id, product_id);
CREATE INDEX IF NOT EXISTS cip_name_prod_idx ON customer_item_prices(lower(trim(customer_name)), product_id);

-- Customer payments collected (subtracts automatically from balance owed).
CREATE SEQUENCE IF NOT EXISTS customer_payment_seq START 1;
CREATE TABLE IF NOT EXISTS customer_payments (
  id              uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  payment_number  text NOT NULL UNIQUE,
  customer_id     uuid REFERENCES customers(id) ON DELETE SET NULL,
  customer_name   text NOT NULL,
  amount          numeric(14,2) NOT NULL,
  payment_date    date NOT NULL DEFAULT CURRENT_DATE,
  payment_method  text NOT NULL DEFAULT 'cash',
  notes           text NOT NULL DEFAULT '',
  created_by      uuid REFERENCES users(id) ON DELETE SET NULL,
  created_at      timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS cp_cust_idx ON customer_payments(customer_id);
CREATE INDEX IF NOT EXISTS cp_name_idx ON customer_payments(lower(trim(customer_name)));

-- Supplier payments made (subtracts automatically from balance owed to supplier).
CREATE SEQUENCE IF NOT EXISTS vendor_payment_seq START 1;
CREATE TABLE IF NOT EXISTS vendor_payments (
  id              uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  payment_number  text NOT NULL UNIQUE,
  vendor_id       uuid REFERENCES vendors(id) ON DELETE SET NULL,
  vendor_name     text NOT NULL,
  amount          numeric(14,2) NOT NULL,
  payment_date    date NOT NULL DEFAULT CURRENT_DATE,
  payment_method  text NOT NULL DEFAULT 'cash',
  notes           text NOT NULL DEFAULT '',
  created_by      uuid REFERENCES users(id) ON DELETE SET NULL,
  created_at      timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS vp_vendor_idx ON vendor_payments(vendor_id);
CREATE INDEX IF NOT EXISTS vp_name_idx ON vendor_payments(lower(trim(vendor_name)));
ALTER TABLE vendor_payments ADD COLUMN IF NOT EXISTS reference text DEFAULT '';
ALTER TABLE vendor_payments ADD COLUMN IF NOT EXISTS receiving_id uuid;

-- 2026-11-09: overpayments are kept as credit and used by the next invoice / receiving.
ALTER TABLE customers ADD COLUMN IF NOT EXISTS credit_balance numeric(14,2) NOT NULL DEFAULT 0;
ALTER TABLE vendors ADD COLUMN IF NOT EXISTS credit_balance numeric(14,2) NOT NULL DEFAULT 0;
ALTER TABLE customer_payments ADD COLUMN IF NOT EXISTS reference text NOT NULL DEFAULT '';
-- A receiving saved as "paid" must count as paid in vendor totals.
UPDATE receivings SET paid_amount = total WHERE status = 'paid' AND coalesce(paid_amount, 0) = 0;

-- Per-product low stock alert level (NULL = use the default of 5, see stock.js).
ALTER TABLE products ADD COLUMN IF NOT EXISTS low_stock_alert integer;

-- Purchase orders to vendors (nothing changes stock until the PO is received).
CREATE SEQUENCE IF NOT EXISTS purchase_order_seq START 1;
CREATE TABLE IF NOT EXISTS purchase_orders (
  id            uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  po_number     text NOT NULL UNIQUE,
  vendor_id     uuid REFERENCES vendors(id) ON DELETE SET NULL,
  vendor_name   text NOT NULL,
  order_date    date NOT NULL DEFAULT CURRENT_DATE,
  status        text NOT NULL DEFAULT 'open',   -- open | received | cancelled
  items         jsonb NOT NULL,
  total         numeric(14,2) NOT NULL,
  notes         text NOT NULL DEFAULT '',
  receiving_id  uuid REFERENCES receivings(id) ON DELETE SET NULL,
  created_by    uuid REFERENCES users(id) ON DELETE SET NULL,
  created_at    timestamptz NOT NULL DEFAULT now(),
  updated_at    timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS po_vendor_idx ON purchase_orders(vendor_id);
ALTER TABLE receivings ADD COLUMN IF NOT EXISTS purchase_order_id uuid REFERENCES purchase_orders(id) ON DELETE SET NULL;

-- 2026-11-10: brands (the company that makes a product). Managed with the Categories permission.
CREATE TABLE IF NOT EXISTS brands (
  id          uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  name        text NOT NULL,
  status      boolean NOT NULL DEFAULT true,
  created_at  timestamptz NOT NULL DEFAULT now()
);
CREATE UNIQUE INDEX IF NOT EXISTS brands_name_uq ON brands (lower(name));
ALTER TABLE products ADD COLUMN IF NOT EXISTS brand_id uuid REFERENCES brands(id) ON DELETE SET NULL;
CREATE INDEX IF NOT EXISTS products_brand_idx ON products(brand_id);
ALTER TABLE product_matrices ADD COLUMN IF NOT EXISTS brand_id uuid REFERENCES brands(id) ON DELETE SET NULL;
-- Default low stock alert for a matrix's new variants (each variant keeps its own products.low_stock_alert).
ALTER TABLE product_matrices ADD COLUMN IF NOT EXISTS low_stock_alert integer;
-- When a PO was last emailed to the vendor.
ALTER TABLE purchase_orders ADD COLUMN IF NOT EXISTS emailed_at timestamptz;
ALTER TABLE purchase_orders ADD COLUMN IF NOT EXISTS emailed_to text NOT NULL DEFAULT '';

CREATE TABLE IF NOT EXISTS settings (
  key    text PRIMARY KEY,
  value  jsonb NOT NULL
);

-- Saved barcode lookups, so each barcode is fetched (and paid for) only once.
-- "tried" lists the sources that already said "not found", so a newly added source still gets asked.
CREATE TABLE IF NOT EXISTS barcode_lookups (
  barcode       text PRIMARY KEY,
  found         boolean NOT NULL,
  source        text NOT NULL DEFAULT '',
  product       jsonb,
  tried         text[] NOT NULL DEFAULT '{}',
  looked_up_at  timestamptz NOT NULL DEFAULT now()
);

-- Barcode list: reference data the store imports (e.g. a supplier's or Open Food Facts list).
-- Never products or stock: a scan that matches no product shows what the item is from here,
-- and barcode lookups check it first.
CREATE TABLE IF NOT EXISTS barcode_list (
  barcode      text PRIMARY KEY,
  name         text NOT NULL,
  brand        text NOT NULL DEFAULT '',
  category     text NOT NULL DEFAULT '',
  size         text NOT NULL DEFAULT '',
  image        text NOT NULL DEFAULT '',
  imported_at  timestamptz NOT NULL DEFAULT now()
);

-- Cashier invoice lock: staff without the "See past invoices" permission can open an invoice only
-- while they hold an open window for it (right after creating it, or after an admin approves a request).
-- status: requested | approved | declined. An approved window is open while view_until is in the future.
CREATE TABLE IF NOT EXISTS invoice_access (
  invoice_id    uuid NOT NULL REFERENCES invoices(id) ON DELETE CASCADE,
  user_id       uuid NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  status        text NOT NULL DEFAULT 'requested',
  view_until    timestamptz,
  requested_at  timestamptz,
  decided_by    uuid REFERENCES users(id) ON DELETE SET NULL,
  decided_at    timestamptz,
  PRIMARY KEY (invoice_id, user_id)
);
CREATE INDEX IF NOT EXISTS invoice_access_pending_idx ON invoice_access (requested_at) WHERE status = 'requested';

-- A customer's own price for a product, or for a whole matrix item (every flavor of it).
-- On their invoices it is used before their price level; a product's own row beats its matrix item's.
CREATE TABLE IF NOT EXISTS customer_prices (
  id           uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  customer_id  uuid NOT NULL REFERENCES customers(id) ON DELETE CASCADE,
  product_id   uuid REFERENCES products(id) ON DELETE CASCADE,
  matrix_id    uuid REFERENCES product_matrices(id) ON DELETE CASCADE,
  price        numeric(14,2) NOT NULL CHECK (price >= 0),
  updated_at   timestamptz NOT NULL DEFAULT now(),
  CHECK ((product_id IS NULL) <> (matrix_id IS NULL))
);
CREATE UNIQUE INDEX IF NOT EXISTS customer_prices_product_uq ON customer_prices (customer_id, product_id) WHERE product_id IS NOT NULL;
CREATE UNIQUE INDEX IF NOT EXISTS customer_prices_matrix_uq ON customer_prices (customer_id, matrix_id) WHERE matrix_id IS NOT NULL;

-- Credit returns: applied = the return's value was put toward the invoice / customer credit when it
-- was saved (from 2026-11-22). Older credit returns (applied = false) still lower the customer's
-- balance as a separate offset, the way they always did.
ALTER TABLE returns ADD COLUMN IF NOT EXISTS applied boolean NOT NULL DEFAULT false;

-- Invoice edits: when and by whom an invoice was last changed after it was created.
ALTER TABLE invoices ADD COLUMN IF NOT EXISTS edited_at timestamptz;
ALTER TABLE invoices ADD COLUMN IF NOT EXISTS edited_by uuid REFERENCES users(id) ON DELETE SET NULL;

-- Customer prices follow the cost up. cost_basis = the item's cost when the price was given (a matrix
-- item: its dearest flavor); when the cost is higher now, the price rises by the same percentage.
-- invoice_number = the invoice the price was remembered from (NULL = set on the Custom Prices tab).
ALTER TABLE customer_prices ADD COLUMN IF NOT EXISTS cost_basis numeric(14,2);
ALTER TABLE customer_prices ADD COLUMN IF NOT EXISTS invoice_number text;
UPDATE customer_prices cp SET cost_basis = coalesce(
    (SELECT p.cost FROM products p WHERE p.id = cp.product_id),
    (SELECT max(v.cost) FROM products v WHERE v.matrix_id = cp.matrix_id),
    (SELECT m.cost FROM product_matrices m WHERE m.id = cp.matrix_id),
    0)
 WHERE cp.cost_basis IS NULL;

-- Returns: what each one did with its value, so "Mark Unpaid", refunds and the sales report can tell
-- goods that came back from money. applied_amount = the part taken off the return's own invoice;
-- refund_amount = cash handed back. Both are NULL on returns saved before 2026-11-25 (returnMoney.js
-- then counts a refund as all cash and an applied credit as all taken off the invoice).
ALTER TABLE returns ADD COLUMN IF NOT EXISTS applied_amount numeric(14,2);
ALTER TABLE returns ADD COLUMN IF NOT EXISTS refund_amount numeric(14,2);

-- 2026-11-27: the price level is no longer chosen on invoices (it is set on the customer), so the
-- short-lived "Choose the price level on invoices" permission is gone.
DELETE FROM role_permissions WHERE module_slug = 'invoice_price_level';

-- 2026-11-27: staff can sign in with a username (an employee code like 1023 also works) instead of an
-- email. Email is optional for them; every user needs at least one of the two. Usernames are unique
-- ignoring case and can't contain "@", so a login name is never both a username and an email.
ALTER TABLE users ADD COLUMN IF NOT EXISTS username text;
CREATE UNIQUE INDEX IF NOT EXISTS users_username_uq ON users (lower(username)) WHERE username IS NOT NULL;
ALTER TABLE users ALTER COLUMN email DROP NOT NULL;
DO $$ BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'users_login_ck') THEN
    ALTER TABLE users ADD CONSTRAINT users_login_ck CHECK (email IS NOT NULL OR username IS NOT NULL);
  END IF;
END $$;

-- 2026-11-27: role permissions per invoice status (Unpaid / Paid), for Payment History and per report
-- (modules.js). Once, existing roles get the new rows matching what they could do before, so nobody
-- loses access until an admin unticks something: Unpaid and Paid copy the old Invoices view / edit /
-- delete, Payment History follows the old Invoices view, and each report copies the old Reports row.
DO $$ BEGIN
  IF NOT EXISTS (SELECT 1 FROM settings WHERE key = 'perm_split_2026_11_27') THEN
    INSERT INTO role_permissions (role_id, module_slug, can_view, can_create, can_edit, can_delete)
    SELECT rp.role_id, s.slug, rp.can_view, false, rp.can_edit, rp.can_delete
      FROM role_permissions rp CROSS JOIN (VALUES ('invoices_unpaid'), ('invoices_paid')) AS s(slug)
     WHERE rp.module_slug = 'invoices' AND (rp.can_view OR rp.can_edit OR rp.can_delete)
    ON CONFLICT DO NOTHING;
    INSERT INTO role_permissions (role_id, module_slug, can_view, can_create, can_edit, can_delete)
    SELECT rp.role_id, 'payment_history', true, false, false, false
      FROM role_permissions rp WHERE rp.module_slug = 'invoices' AND rp.can_view
    ON CONFLICT DO NOTHING;
    INSERT INTO role_permissions (role_id, module_slug, can_view, can_create, can_edit, can_delete)
    SELECT rp.role_id, s.slug, rp.can_view, rp.can_create, false, false
      FROM role_permissions rp
      CROSS JOIN (VALUES ('report_sales'), ('report_unpaid'), ('report_paid'), ('report_inventory'),
                         ('report_low_stock'), ('report_out_of_stock'), ('report_price_list')) AS s(slug)
     WHERE rp.module_slug = 'reports' AND (rp.can_view OR rp.can_create)
    ON CONFLICT DO NOTHING;
    INSERT INTO settings (key, value) VALUES ('perm_split_2026_11_27', 'true');
  END IF;
END $$;

-- 2026-11-29: payment clearance (cheque / wire). A payment by a method that needs clearing (setting
-- payments.clearanceMethods, default check + bank_transfer) is saved as 'pending': it touches no invoice,
-- balance or credit until someone marks it cleared (balance.js clearPayment). Every payment saved before
-- this counts as cleared, so nothing changes for old data.
ALTER TABLE customer_payments ADD COLUMN IF NOT EXISTS status text NOT NULL DEFAULT 'cleared';
ALTER TABLE customer_payments ADD COLUMN IF NOT EXISTS invoice_id uuid;              -- taken against (first bill when it settles)
ALTER TABLE customer_payments ADD COLUMN IF NOT EXISTS bank_name text NOT NULL DEFAULT '';
ALTER TABLE customer_payments ADD COLUMN IF NOT EXISTS cheque_date date;             -- date written on the cheque (post-dated)
ALTER TABLE customer_payments ADD COLUMN IF NOT EXISTS deposited_at date;
ALTER TABLE customer_payments ADD COLUMN IF NOT EXISTS cleared_at date;
ALTER TABLE customer_payments ADD COLUMN IF NOT EXISTS bounced_at date;              -- bounced or cancelled on
ALTER TABLE customer_payments ADD COLUMN IF NOT EXISTS bounce_reason text NOT NULL DEFAULT '';
DO $$ BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'customer_payments_status_ck') THEN
    ALTER TABLE customer_payments ADD CONSTRAINT customer_payments_status_ck CHECK (status IN ('pending', 'cleared', 'bounced', 'cancelled'));
  END IF;
END $$;
CREATE INDEX IF NOT EXISTS cp_status_idx ON customer_payments(status) WHERE status = 'pending';
CREATE INDEX IF NOT EXISTS cp_invoice_idx ON customer_payments(invoice_id);
-- Older payments name their invoice only in the notes ("Invoice INV_000123: Cash"): link them once.
UPDATE customer_payments p SET invoice_id = i.id FROM invoices i
 WHERE p.invoice_id IS NULL AND i.invoice_number = substring(p.notes from '^Invoice ([^\\s:(]+)');

-- Money a customer owes that is not an invoice: a cleared cheque that bounced after its invoice was archived,
-- or a bounce charge. Payments settle these like invoices (oldest first) and they count in the balance.
CREATE SEQUENCE IF NOT EXISTS customer_adjustment_seq START 1;
CREATE TABLE IF NOT EXISTS customer_adjustments (
  id                 uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  adjustment_number  text NOT NULL UNIQUE,
  customer_id        uuid NOT NULL REFERENCES customers(id) ON DELETE CASCADE,
  amount             numeric(14,2) NOT NULL CHECK (amount > 0),
  paid_amount        numeric(14,2) NOT NULL DEFAULT 0,
  status             text NOT NULL DEFAULT 'unpaid',     -- unpaid | partial | paid
  reason             text NOT NULL,
  payment_id         uuid REFERENCES customer_payments(id) ON DELETE SET NULL,
  adjustment_date    date NOT NULL DEFAULT CURRENT_DATE,
  created_by         uuid REFERENCES users(id) ON DELETE SET NULL,
  created_at         timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS cadj_customer_idx ON customer_adjustments(customer_id);

-- Which bills each cleared payment paid, so bouncing it later takes back exactly that.
-- reversed = the part already taken back (a bounce, or "Mark Unpaid" on the invoice).
CREATE TABLE IF NOT EXISTS payment_allocations (
  id              uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  payment_id      uuid NOT NULL REFERENCES customer_payments(id) ON DELETE CASCADE,
  invoice_id      uuid,                                 -- may point to an archived (deleted) invoice
  adjustment_id   uuid REFERENCES customer_adjustments(id) ON DELETE SET NULL,
  invoice_number  text NOT NULL DEFAULT '',             -- or the adjustment number
  amount          numeric(14,2) NOT NULL,
  reversed        numeric(14,2) NOT NULL DEFAULT 0,
  to_credit       boolean NOT NULL DEFAULT false,       -- leftover kept as customer credit
  created_at      timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS pa_payment_idx ON payment_allocations(payment_id);
CREATE INDEX IF NOT EXISTS pa_invoice_idx ON payment_allocations(invoice_id);
-- Credit a payment left (to_credit rows) is spent on later bills: spent = how much of it, and each bill it
-- paid gets its own row (from_credit), so "Mark Unpaid" on that bill and a later bounce never take it back twice.
ALTER TABLE payment_allocations ADD COLUMN IF NOT EXISTS spent numeric(14,2) NOT NULL DEFAULT 0;
ALTER TABLE payment_allocations ADD COLUMN IF NOT EXISTS from_credit boolean NOT NULL DEFAULT false;

-- Which receivings each vendor payment paid, as payment_allocations does for customers. A payment runs on to
-- older receivings and into credit, so the receiving it was taken against is not enough: staff tied to a
-- location see the parts paid on their receivings, and "Mark Unpaid" gives back to credit what came from credit.
-- to_credit: a leftover kept as credit (spent: how much of it later paid receivings, each such part a
-- from_credit row). reversed: the part taken back by "Mark Unpaid".
CREATE TABLE IF NOT EXISTS vendor_payment_allocations (
  id            uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  payment_id    uuid NOT NULL REFERENCES vendor_payments(id) ON DELETE CASCADE,
  receiving_id  uuid REFERENCES receivings(id) ON DELETE SET NULL,
  amount        numeric(14,2) NOT NULL,
  reversed      numeric(14,2) NOT NULL DEFAULT 0,
  spent         numeric(14,2) NOT NULL DEFAULT 0,
  to_credit     boolean NOT NULL DEFAULT false,
  from_credit   boolean NOT NULL DEFAULT false,
  created_by    uuid REFERENCES users(id) ON DELETE SET NULL,
  created_at    timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS vpa_payment_idx ON vendor_payment_allocations(payment_id);
CREATE INDEX IF NOT EXISTS vpa_receiving_idx ON vendor_payment_allocations(receiving_id);
-- An adjustment that stands for an archived invoice's money (a bounced cheque that had paid it): paying the
-- adjustment pays that sale again in the permanent sales records.
ALTER TABLE customer_adjustments ADD COLUMN IF NOT EXISTS sales_invoice_id uuid;

-- Every status change of a payment, for audit.
CREATE TABLE IF NOT EXISTS payment_status_log (
  id          uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  payment_id  uuid NOT NULL REFERENCES customer_payments(id) ON DELETE CASCADE,
  from_status text NOT NULL,
  to_status   text NOT NULL,
  note        text NOT NULL DEFAULT '',
  changed_by  uuid REFERENCES users(id) ON DELETE SET NULL,
  changed_at  timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS psl_payment_idx ON payment_status_log(payment_id);

-- Customer credit limit (Module 3): none, a number of open (unpaid / part-paid) invoices, or an amount owed.
ALTER TABLE customers ADD COLUMN IF NOT EXISTS credit_limit_type text NOT NULL DEFAULT 'none';
ALTER TABLE customers ADD COLUMN IF NOT EXISTS credit_limit_value numeric(14,2);
DO $$ BEGIN
  ALTER TABLE customers ADD CONSTRAINT customers_credit_limit_type_ck CHECK (credit_limit_type IN ('none', 'invoice_count', 'amount'));
EXCEPTION WHEN duplicate_object THEN NULL; END $$;

-- Sales rules (rules.js): staff ask an admin to let one exact invoice through a failed check.
CREATE TABLE IF NOT EXISTS rule_approvals (
  id              uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  customer_id     uuid REFERENCES customers(id) ON DELETE CASCADE,
  rules           text[] NOT NULL,
  problems        jsonb NOT NULL,
  draft_total     numeric(14,2) NOT NULL,
  draft_hash      text NOT NULL,              -- the customer, lines, quantities and prices it is for
  status          text NOT NULL DEFAULT 'requested',
  note            text NOT NULL DEFAULT '',
  requested_by    uuid REFERENCES users(id) ON DELETE SET NULL,
  requested_at    timestamptz NOT NULL DEFAULT now(),
  decided_by      uuid REFERENCES users(id) ON DELETE SET NULL,
  decided_at      timestamptz,
  decision_note   text NOT NULL DEFAULT '',
  valid_until     timestamptz,
  used_invoice_id uuid
);
DO $$ BEGIN
  ALTER TABLE rule_approvals ADD CONSTRAINT rule_approvals_status_ck CHECK (status IN ('requested', 'approved', 'declined', 'used'));
EXCEPTION WHEN duplicate_object THEN NULL; END $$;
CREATE INDEX IF NOT EXISTS rule_approvals_status_idx ON rule_approvals(status, requested_at DESC);
ALTER TABLE rule_approvals ADD COLUMN IF NOT EXISTS invoice_id uuid; -- set when the request is for an edit

-- Every invoice let through a failed check (warning accepted, approval used, admin override), for audit.
CREATE TABLE IF NOT EXISTS rule_overrides_log (
  id             uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  invoice_id     uuid,
  invoice_number text,
  customer_id    uuid,
  customer_name  text NOT NULL DEFAULT '',
  rules          text[] NOT NULL,
  problems       jsonb NOT NULL,
  mode           text NOT NULL,               -- warn | approval
  approved_by    uuid REFERENCES users(id) ON DELETE SET NULL,
  requested_by   uuid REFERENCES users(id) ON DELETE SET NULL,
  approval_id    uuid,
  reason         text NOT NULL DEFAULT '',
  created_at     timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS rule_overrides_log_created_idx ON rule_overrides_log(created_at DESC);

-- Customer licences (Module 4): licence types (tobacco, vape, …), the categories each one is needed for,
-- and the licences a customer holds. An invoice line in such a category needs a licence of every type
-- linked to it, not expired on the invoice date (rules.js).
CREATE TABLE IF NOT EXISTS licence_types (
  id          uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  name        text NOT NULL,
  description text NOT NULL DEFAULT '',
  status      boolean NOT NULL DEFAULT true,
  created_at  timestamptz NOT NULL DEFAULT now()
);
CREATE UNIQUE INDEX IF NOT EXISTS licence_types_name_uq ON licence_types (lower(name));
CREATE TABLE IF NOT EXISTS licence_type_categories (
  licence_type_id uuid NOT NULL REFERENCES licence_types(id) ON DELETE CASCADE,
  category_id     uuid NOT NULL REFERENCES categories(id) ON DELETE CASCADE,
  PRIMARY KEY (licence_type_id, category_id)
);
CREATE INDEX IF NOT EXISTS licence_type_categories_cat_idx ON licence_type_categories(category_id);
CREATE TABLE IF NOT EXISTS customer_licences (
  id              uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  customer_id     uuid NOT NULL REFERENCES customers(id) ON DELETE CASCADE,
  licence_type_id uuid NOT NULL REFERENCES licence_types(id),
  licence_number  text NOT NULL,
  expiry_date     date,                       -- NULL = does not expire
  notes           text NOT NULL DEFAULT '',
  created_at      timestamptz NOT NULL DEFAULT now(),
  updated_at      timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS customer_licences_cust_idx ON customer_licences(customer_id);
CREATE INDEX IF NOT EXISTS customer_licences_expiry_idx ON customer_licences(expiry_date);

-- Quotations (Module 6): made like an invoice, sent to the customer, approved / rejected, and converted
-- into one invoice. They never touch stock, balances or payments (quotes.js, routes/quotations.js).
CREATE SEQUENCE IF NOT EXISTS quotation_number_seq START 1;
CREATE TABLE IF NOT EXISTS quotations (
  id                       uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  quote_number             text NOT NULL UNIQUE,
  quote_date               date NOT NULL,
  valid_until              date,                  -- NULL: does not expire
  customer_id              uuid REFERENCES customers(id) ON DELETE SET NULL,
  customer_name            text NOT NULL,
  customer_email           text NOT NULL DEFAULT '',
  customer_phone           text NOT NULL DEFAULT '',
  customer_address         text NOT NULL DEFAULT '',
  price_level              text NOT NULL DEFAULT 'selling',
  items                    jsonb NOT NULL,        -- same line shape as invoices.items
  subtotal                 numeric(14,2) NOT NULL,
  discount_total           numeric(14,2) NOT NULL,
  tax_total                numeric(14,2) NOT NULL,
  total                    numeric(14,2) NOT NULL,
  notes                    text NOT NULL DEFAULT '',
  terms                    text NOT NULL DEFAULT '',
  status                   text NOT NULL DEFAULT 'draft', -- draft | sent | approved | rejected | expired | converted
  sent_at                  timestamptz,
  decided_at               timestamptz,
  decision_note            text NOT NULL DEFAULT '',
  converted_invoice_id     uuid,                  -- the invoice may later be archived / deleted
  converted_invoice_number text,
  converted_at             timestamptz,
  created_by               uuid REFERENCES users(id) ON DELETE SET NULL,
  created_at               timestamptz NOT NULL DEFAULT now(),
  updated_at               timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS quotations_customer_idx ON quotations(customer_id);
CREATE INDEX IF NOT EXISTS quotations_status_idx ON quotations(status);
CREATE INDEX IF NOT EXISTS quotations_created_idx ON quotations(created_at DESC);
ALTER TABLE invoices ADD COLUMN IF NOT EXISTS quotation_id uuid;
-- A decided quotation leaves Quotations: a rejected one is deleted, and one that became an invoice is
-- deleted too, its number kept on the invoice ("From quotation QUO_000012").
ALTER TABLE invoices ADD COLUMN IF NOT EXISTS quotation_number text;
UPDATE invoices i SET quotation_number = q.quote_number FROM quotations q WHERE i.quotation_id = q.id AND i.quotation_number IS NULL;
DELETE FROM quotations WHERE status IN ('rejected', 'converted');

-- Expenses + staff salaries (Module 2, expenses.js). Categories are fixed (rent, salaries) or variable;
-- staff are payroll people (not logins) with a weekly salary; recurring expenses (rent...) and each
-- active staff member get one "due" entry per period, made by a job (never twice for one period).
CREATE TABLE IF NOT EXISTS expense_categories (
  id          uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  name        text NOT NULL,
  kind        text NOT NULL DEFAULT 'variable',   -- fixed | variable
  is_salary   boolean NOT NULL DEFAULT false,     -- the built-in "Salaries" category
  status      boolean NOT NULL DEFAULT true,
  created_at  timestamptz NOT NULL DEFAULT now()
);
CREATE UNIQUE INDEX IF NOT EXISTS expense_categories_name_uq ON expense_categories (lower(name));
CREATE TABLE IF NOT EXISTS staff (
  id             uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  name           text NOT NULL,
  phone          text NOT NULL DEFAULT '',
  email          text NOT NULL DEFAULT '',
  job_title      text NOT NULL DEFAULT '',
  location_id    uuid,                         -- where they work (multi-location, later)
  user_id        uuid REFERENCES users(id) ON DELETE SET NULL,
  weekly_salary  numeric(14,2) NOT NULL DEFAULT 0,
  pay_method     text NOT NULL DEFAULT 'cash',
  start_date     date NOT NULL DEFAULT CURRENT_DATE,
  end_date       date,                         -- left: no salary entries after it
  notes          text NOT NULL DEFAULT '',
  status         boolean NOT NULL DEFAULT true,
  created_at     timestamptz NOT NULL DEFAULT now(),
  updated_at     timestamptz NOT NULL DEFAULT now()
);
CREATE TABLE IF NOT EXISTS recurring_expenses (
  id             uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  category_id    uuid NOT NULL REFERENCES expense_categories(id),
  title          text NOT NULL,
  payee          text NOT NULL DEFAULT '',
  amount         numeric(14,2) NOT NULL,
  frequency      text NOT NULL,                -- weekly | monthly | yearly
  day_of_period  smallint NOT NULL DEFAULT 1,  -- weekday 1 (Mon) - 7 (Sun) for weekly, day 1-28 otherwise
  pay_method     text NOT NULL DEFAULT 'wire',
  location_id    uuid,
  start_date     date NOT NULL,
  end_date       date,
  notes          text NOT NULL DEFAULT '',
  status         boolean NOT NULL DEFAULT true,
  created_at     timestamptz NOT NULL DEFAULT now(),
  updated_at     timestamptz NOT NULL DEFAULT now()
);
CREATE SEQUENCE IF NOT EXISTS expense_number_seq START 1;
CREATE TABLE IF NOT EXISTS expenses (
  id              uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  expense_number  text NOT NULL UNIQUE,
  category_id     uuid NOT NULL REFERENCES expense_categories(id),
  kind            text NOT NULL,                -- copied from the category: fixed | variable
  title           text NOT NULL,
  payee           text NOT NULL DEFAULT '',
  amount          numeric(14,2) NOT NULL CHECK (amount > 0),
  expense_date    date NOT NULL,                -- the day it belongs to
  period_start    date,                         -- salary / recurring: the week, month or year it covers
  period_end      date,
  status          text NOT NULL DEFAULT 'paid', -- due | paid | cancelled
  paid_date       date,
  pay_method      text NOT NULL DEFAULT '',
  reference       text NOT NULL DEFAULT '',
  staff_id        uuid REFERENCES staff(id) ON DELETE SET NULL,
  recurring_id    uuid REFERENCES recurring_expenses(id) ON DELETE SET NULL,
  location_id     uuid,
  notes           text NOT NULL DEFAULT '',
  created_by      uuid REFERENCES users(id) ON DELETE SET NULL,
  created_at      timestamptz NOT NULL DEFAULT now(),
  updated_at      timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS expenses_date_idx ON expenses(expense_date);
CREATE INDEX IF NOT EXISTS expenses_due_idx ON expenses(status) WHERE status = 'due';
CREATE INDEX IF NOT EXISTS expenses_staff_idx ON expenses(staff_id);
-- one automatic entry per staff member / recurring expense and period (a cancelled one too: it is not made again)
CREATE UNIQUE INDEX IF NOT EXISTS expenses_salary_period_uq ON expenses(staff_id, period_start) WHERE staff_id IS NOT NULL AND period_start IS NOT NULL;
CREATE UNIQUE INDEX IF NOT EXISTS expenses_recurring_period_uq ON expenses(recurring_id, period_start) WHERE recurring_id IS NOT NULL AND period_start IS NOT NULL;
-- a bill / receipt (image or PDF) per expense
CREATE TABLE IF NOT EXISTS expense_files (
  expense_id  uuid PRIMARY KEY REFERENCES expenses(id) ON DELETE CASCADE,
  name        text NOT NULL DEFAULT '',
  mime        text NOT NULL,
  size        integer NOT NULL,
  data        bytea NOT NULL,
  created_at  timestamptz NOT NULL DEFAULT now()
);
-- the starting categories, once (an admin may rename or turn them off later)
DO $$ BEGIN
  IF NOT EXISTS (SELECT 1 FROM settings WHERE key = 'expense_categories_seeded') THEN
    INSERT INTO expense_categories (name, kind, is_salary)
    VALUES ('Rent', 'fixed', false), ('Salaries', 'fixed', true), ('Utilities', 'fixed', false), ('Insurance', 'fixed', false),
           ('Fuel / Delivery', 'variable', false), ('Packaging', 'variable', false), ('Repairs & Maintenance', 'variable', false),
           ('Office Supplies', 'variable', false), ('Marketing', 'variable', false), ('Other', 'variable', false)
    ON CONFLICT DO NOTHING;
    INSERT INTO settings (key, value) VALUES ('expense_categories_seeded', 'true');
  END IF;
END $$;

-- Multi-location inventory (Module 8): warehouses and shops, stock per location, every stock change
-- recorded, transfers between locations. products.quantity stays as the total over all locations,
-- kept in step by stock.js moveStock in the same transaction.
CREATE TABLE IF NOT EXISTS locations (
  id              uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  code            text NOT NULL,
  name            text NOT NULL,
  type            text NOT NULL CHECK (type IN ('warehouse', 'shop')),
  address_line1   text NOT NULL DEFAULT '',
  address_line2   text NOT NULL DEFAULT '',
  city            text NOT NULL DEFAULT '',
  state           text NOT NULL DEFAULT '',
  postal_code     text NOT NULL DEFAULT '',
  country         text NOT NULL DEFAULT 'USA',
  phone           text NOT NULL DEFAULT '',
  email           text NOT NULL DEFAULT '',
  contact_person  text NOT NULL DEFAULT '',
  manager_user_id uuid REFERENCES users(id) ON DELETE SET NULL,
  map_url         text NOT NULL DEFAULT '',
  opening_hours   text NOT NULL DEFAULT '',
  can_sell        boolean NOT NULL DEFAULT true,
  is_default      boolean NOT NULL DEFAULT false,
  notes           text NOT NULL DEFAULT '',
  status          boolean NOT NULL DEFAULT true,
  created_at      timestamptz NOT NULL DEFAULT now(),
  updated_at      timestamptz NOT NULL DEFAULT now()
);
CREATE UNIQUE INDEX IF NOT EXISTS locations_code_uq ON locations (lower(code));
CREATE UNIQUE INDEX IF NOT EXISTS locations_one_default ON locations (is_default) WHERE is_default;

-- quantity may go below zero only through a sale with out-of-stock selling on
CREATE TABLE IF NOT EXISTS product_stock (
  product_id      uuid NOT NULL REFERENCES products(id) ON DELETE CASCADE,
  location_id     uuid NOT NULL REFERENCES locations(id) ON DELETE RESTRICT,
  quantity        integer NOT NULL DEFAULT 0,
  low_stock_alert integer,
  updated_at      timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (product_id, location_id)
);
CREATE INDEX IF NOT EXISTS product_stock_loc_idx ON product_stock(location_id);

-- product_id has no foreign key: the history stays when a product is deleted (product_name keeps it readable)
CREATE TABLE IF NOT EXISTS stock_movements (
  id            uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  product_id    uuid NOT NULL,
  product_name  text NOT NULL,
  location_id   uuid NOT NULL REFERENCES locations(id),
  delta         integer NOT NULL,
  balance_after integer NOT NULL,
  reason        text NOT NULL,
  ref_type      text NOT NULL DEFAULT '',
  ref_id        uuid,
  ref_number    text NOT NULL DEFAULT '',
  user_id       uuid REFERENCES users(id) ON DELETE SET NULL,
  created_at    timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS stock_mov_prod_idx ON stock_movements(product_id, created_at DESC);
CREATE INDEX IF NOT EXISTS stock_mov_loc_idx ON stock_movements(location_id, created_at DESC);
-- the stock movement report by date across all locations
CREATE INDEX IF NOT EXISTS stock_mov_created_idx ON stock_movements(created_at DESC);

CREATE SEQUENCE IF NOT EXISTS transfer_number_seq START 1;
CREATE TABLE IF NOT EXISTS stock_transfers (
  id               uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  transfer_number  text NOT NULL UNIQUE,
  from_location_id uuid NOT NULL REFERENCES locations(id),
  to_location_id   uuid NOT NULL REFERENCES locations(id),
  transfer_date    date NOT NULL DEFAULT CURRENT_DATE,
  items            jsonb NOT NULL,
  total_qty        integer NOT NULL,
  status           text NOT NULL DEFAULT 'completed' CHECK (status IN ('completed', 'cancelled')),
  notes            text NOT NULL DEFAULT '',
  created_by       uuid REFERENCES users(id) ON DELETE SET NULL,
  created_at       timestamptz NOT NULL DEFAULT now(),
  cancelled_by     uuid REFERENCES users(id) ON DELETE SET NULL,
  cancelled_at     timestamptz,
  CHECK (from_location_id <> to_location_id)
);
CREATE INDEX IF NOT EXISTS stock_transfers_date_idx ON stock_transfers(transfer_date DESC, created_at DESC);
ALTER TABLE stock_transfers ADD COLUMN IF NOT EXISTS cancel_reason text NOT NULL DEFAULT '';
CREATE INDEX IF NOT EXISTS stock_transfers_from_idx ON stock_transfers(from_location_id);
CREATE INDEX IF NOT EXISTS stock_transfers_to_idx ON stock_transfers(to_location_id);

ALTER TABLE users           ADD COLUMN IF NOT EXISTS location_id uuid REFERENCES locations(id) ON DELETE RESTRICT;
ALTER TABLE invoices        ADD COLUMN IF NOT EXISTS location_id uuid REFERENCES locations(id);
ALTER TABLE receivings      ADD COLUMN IF NOT EXISTS location_id uuid REFERENCES locations(id);
ALTER TABLE returns         ADD COLUMN IF NOT EXISTS location_id uuid REFERENCES locations(id);
ALTER TABLE purchase_orders ADD COLUMN IF NOT EXISTS location_id uuid REFERENCES locations(id);
ALTER TABLE customer_sales_records ADD COLUMN IF NOT EXISTS location_id uuid;
-- Expenses, staff and recurring expenses had the column before locations existed; it may stay empty
-- (an expense of the business as a whole).
DO $$ BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'expenses_location_fk') THEN
    UPDATE expenses SET location_id = NULL WHERE location_id IS NOT NULL AND location_id NOT IN (SELECT id FROM locations);
    UPDATE staff SET location_id = NULL WHERE location_id IS NOT NULL AND location_id NOT IN (SELECT id FROM locations);
    UPDATE recurring_expenses SET location_id = NULL WHERE location_id IS NOT NULL AND location_id NOT IN (SELECT id FROM locations);
    ALTER TABLE expenses ADD CONSTRAINT expenses_location_fk FOREIGN KEY (location_id) REFERENCES locations(id);
    ALTER TABLE staff ADD CONSTRAINT staff_location_fk FOREIGN KEY (location_id) REFERENCES locations(id);
    ALTER TABLE recurring_expenses ADD CONSTRAINT recurring_expenses_location_fk FOREIGN KEY (location_id) REFERENCES locations(id);
  END IF;
END $$;
CREATE INDEX IF NOT EXISTS expenses_location_idx ON expenses(location_id) WHERE location_id IS NOT NULL;

-- Once: all stock so far goes to one "Main Location" (renamed and filled in by the admin later), with an
-- opening movement per product, and every past document points at it.
DO $$
DECLARE main uuid;
BEGIN
  IF NOT EXISTS (SELECT 1 FROM settings WHERE key = 'locations_seeded') THEN
    INSERT INTO locations (code, name, type, is_default) VALUES ('MAIN', 'Main Location', 'shop', true) RETURNING id INTO main;
    INSERT INTO product_stock (product_id, location_id, quantity) SELECT id, main, quantity FROM products;
    INSERT INTO stock_movements (product_id, product_name, location_id, delta, balance_after, reason)
      SELECT id, name, main, quantity, quantity, 'opening' FROM products WHERE quantity <> 0;
    UPDATE invoices SET location_id = main WHERE location_id IS NULL;
    UPDATE receivings SET location_id = main WHERE location_id IS NULL;
    UPDATE returns SET location_id = main WHERE location_id IS NULL;
    UPDATE purchase_orders SET location_id = main WHERE location_id IS NULL;
    UPDATE customer_sales_records SET location_id = main WHERE location_id IS NULL;
    INSERT INTO settings (key, value) VALUES ('locations_seeded', 'true');
  END IF;
END $$;

-- Roles that could manage products get the new Warehouses & shops row the same way, so nobody who ran
-- the stock before loses sight of where it now is.
DO $$ BEGIN
  IF NOT EXISTS (SELECT 1 FROM settings WHERE key = 'perm_locations_2026_12_03') THEN
    INSERT INTO role_permissions (role_id, module_slug, can_view, can_create, can_edit, can_delete)
    SELECT role_id, 'locations', can_view, can_create, can_edit, can_delete
      FROM role_permissions WHERE module_slug = 'products' AND (can_view OR can_create OR can_edit OR can_delete)
    ON CONFLICT DO NOTHING;
    INSERT INTO settings (key, value) VALUES ('perm_locations_2026_12_03', 'true');
  END IF;
END $$;

-- 2026-12-04: a location with users tied to it can't be deleted (routes/locations.js refuses first). The
-- database refuses too, instead of quietly untying them, which would let them see every location.
DO $$ BEGIN
  IF EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'users_location_id_fkey' AND confdeltype = 'n') THEN
    ALTER TABLE users DROP CONSTRAINT users_location_id_fkey;
    ALTER TABLE users ADD CONSTRAINT users_location_id_fkey FOREIGN KEY (location_id) REFERENCES locations(id) ON DELETE RESTRICT;
  END IF;
END $$;

-- 2026-12-04: the reason typed for a stock adjustment (blank for other movements).
ALTER TABLE stock_movements ADD COLUMN IF NOT EXISTS note text NOT NULL DEFAULT '';

-- 2026-12-05: an invoice made by mistake can be cancelled for 5 minutes (routes/invoices.js). It keeps its
-- row with status 'cancelled' (invoices.status is free text, so nothing to widen) and has no sales record.
ALTER TABLE invoices ADD COLUMN IF NOT EXISTS cancelled_at timestamptz;
ALTER TABLE invoices ADD COLUMN IF NOT EXISTS cancelled_by uuid REFERENCES users(id) ON DELETE SET NULL;

-- Once: the "Location Manager" role (REQ-8.10). A manager is a user tied to a location (users.location_id)
-- with this role: their location's stock, and transfers in or out of it; no billing. A role of that name
-- made by hand before is kept as it is. Its id is kept in settings, so the "Create manager login"
-- shortcut still finds it after a rename. ON CONFLICT: another migration may have given the role a row.
DO $$
DECLARE mgr uuid;
BEGIN
  IF NOT EXISTS (SELECT 1 FROM settings WHERE key = 'location_manager_role') THEN
    SELECT id INTO mgr FROM roles WHERE role_name = 'Location Manager';
    IF mgr IS NULL THEN
      INSERT INTO roles (role_name) VALUES ('Location Manager') RETURNING id INTO mgr;
      INSERT INTO role_permissions (role_id, module_slug, can_view, can_create, can_edit, can_delete) VALUES
        (mgr, 'dashboard', true, false, false, false),
        (mgr, 'products', true, false, false, false),
        (mgr, 'stock_locations', true, false, false, false),
        (mgr, 'transfers', true, true, false, false)
      ON CONFLICT DO NOTHING;
    END IF;
    INSERT INTO settings (key, value) VALUES ('location_manager_role', to_jsonb(mgr::text));
  END IF;
END $$;

-- 2026-12-08: the permission rows of the client changes (DECISIONS "shared choices"). One of them keeps
-- what existing roles see today: the Inventory page for roles that see stock by location. The rest start
-- off, "See cost prices" included: the owner ticks it for the roles that need cost, minimum and vendor money.
DO $$ BEGIN
  IF NOT EXISTS (SELECT 1 FROM settings WHERE key = 'perm_dec8_2026_12_08') THEN
    INSERT INTO role_permissions (role_id, module_slug, can_view)
    SELECT role_id, 'inventory', true FROM role_permissions WHERE module_slug = 'stock_locations' AND can_view
    ON CONFLICT DO NOTHING;
    INSERT INTO settings (key, value) VALUES ('perm_dec8_2026_12_08', 'true');
  END IF;
END $$;

-- 2026-12-08: staff pay (REQ-12, staffPay.js). A staff member is paid by the hour, the week or the month,
-- each with its own amount; everyone so far stays Weekly with the salary they have (the column default).
-- "Automatic salary entries" off stops the weekly / monthly job for that person. Hourly staff have preset
-- daily hours and, when theirs differs from the Settings, their own break length (NULL: the Settings').
ALTER TABLE staff ADD COLUMN IF NOT EXISTS pay_type text NOT NULL DEFAULT 'weekly';   -- hourly | weekly | monthly
ALTER TABLE staff ADD COLUMN IF NOT EXISTS hourly_rate numeric(14,2) NOT NULL DEFAULT 0;
ALTER TABLE staff ADD COLUMN IF NOT EXISTS monthly_salary numeric(14,2) NOT NULL DEFAULT 0;
ALTER TABLE staff ADD COLUMN IF NOT EXISTS auto_salary boolean NOT NULL DEFAULT true;
ALTER TABLE staff ADD COLUMN IF NOT EXISTS shift_from text NOT NULL DEFAULT '';        -- 'HH:MM', '' = no preset
ALTER TABLE staff ADD COLUMN IF NOT EXISTS shift_to text NOT NULL DEFAULT '';
ALTER TABLE staff ADD COLUMN IF NOT EXISTS break_minutes smallint;
-- One marked day per hourly staff member: present with From / To on the store's clock (To earlier than
-- From ends the next day; the shift belongs to the day it starts), or absent. A pay-out ties the days it
-- paid to its expense; deleting that expense frees them to be paid again.
CREATE TABLE IF NOT EXISTS staff_days (
  staff_id    uuid NOT NULL REFERENCES staff(id) ON DELETE CASCADE,
  work_day    date NOT NULL,
  present     boolean NOT NULL,
  time_from   text NOT NULL DEFAULT '',
  time_to     text NOT NULL DEFAULT '',
  expense_id  uuid REFERENCES expenses(id) ON DELETE SET NULL,
  marked_by   uuid REFERENCES users(id) ON DELETE SET NULL,
  updated_at  timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (staff_id, work_day)
);
CREATE INDEX IF NOT EXISTS staff_days_expense_idx ON staff_days(expense_id) WHERE expense_id IS NOT NULL;

-- 2026-12-08: the staff search finds a customer by phone however it was typed (REQ-14.04). The phone is
-- kept a second time as digits only, without the leading 1 of an 11-digit number, so "+1 (555) 123-4567",
-- "15551234567" and "5551234567" are stored alike. The trigram index makes "these digits anywhere in the
-- phone" an index lookup; a database whose user may not add pg_trgm searches the column without it.
ALTER TABLE customers ADD COLUMN IF NOT EXISTS phone_digits text
  GENERATED ALWAYS AS (regexp_replace(regexp_replace(phone, '[^0-9]', '', 'g'), '^1([0-9]{10})$', '\\1')) STORED;
ALTER TABLE invoices ADD COLUMN IF NOT EXISTS customer_phone_digits text
  GENERATED ALWAYS AS (regexp_replace(regexp_replace(customer_phone, '[^0-9]', '', 'g'), '^1([0-9]{10})$', '\\1')) STORED;
DO $$ BEGIN
  BEGIN
    CREATE EXTENSION IF NOT EXISTS pg_trgm;
  EXCEPTION WHEN insufficient_privilege OR undefined_file OR feature_not_supported THEN NULL;
  END;
  IF EXISTS (SELECT 1 FROM pg_extension WHERE extname = 'pg_trgm') THEN
    CREATE INDEX IF NOT EXISTS customers_phone_digits_trgm ON customers USING gin (phone_digits gin_trgm_ops);
    CREATE INDEX IF NOT EXISTS invoices_customer_phone_digits_trgm ON invoices USING gin (customer_phone_digits gin_trgm_ops);
  END IF;
END $$;

-- 2026-12-08: customer balance emails (REQ-19). A customer can be opted out on their record. Each change to
-- what a customer owes writes its email here in the same transaction; a job sends them after a short
-- delay (balanceEmail.js). One waiting email per customer: a second change within the delay joins it.
ALTER TABLE customers ADD COLUMN IF NOT EXISTS balance_emails boolean NOT NULL DEFAULT true;
CREATE TABLE IF NOT EXISTS customer_balance_emails (
  id           uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  customer_id  uuid NOT NULL REFERENCES customers(id) ON DELETE CASCADE,
  status       text NOT NULL DEFAULT 'pending' CHECK (status IN ('pending', 'sending', 'sent', 'failed', 'skipped')),
  events       jsonb NOT NULL DEFAULT '[]',
  send_after   timestamptz NOT NULL,
  attempts     int NOT NULL DEFAULT 0,
  claimed_at   timestamptz,
  last_error   text NOT NULL DEFAULT '',
  recipient    text NOT NULL DEFAULT '',   -- the customer's own address
  sent_to      text NOT NULL DEFAULT '',   -- where it went (CUSTOMER_EMAIL_TO on the demo and staging)
  subject      text NOT NULL DEFAULT '',
  body         text NOT NULL DEFAULT '',
  created_at   timestamptz NOT NULL DEFAULT now(),
  sent_at      timestamptz
);
CREATE UNIQUE INDEX IF NOT EXISTS customer_balance_emails_pending_idx ON customer_balance_emails(customer_id) WHERE status = 'pending';
CREATE INDEX IF NOT EXISTS customer_balance_emails_due_idx ON customer_balance_emails(send_after) WHERE status = 'pending';

-- 2026-12-08: pending payments and post-dated cheques (REQ-13). An expense saved as not paid carries the
-- day it is due; the ones already due take their expense date (the pay day of a salary, the due day of a
-- recurring expense), so nothing turns overdue that was not already past its day.
ALTER TABLE expenses ADD COLUMN IF NOT EXISTS due_date date;
UPDATE expenses SET due_date = expense_date WHERE status = 'due' AND due_date IS NULL;
CREATE INDEX IF NOT EXISTS expenses_due_date_idx ON expenses(due_date) WHERE status = 'due';

-- A customer's cheque taken to the bank is 'deposited': a status of its own between pending and cleared
-- (it was a date noted on a pending payment). It still pays nothing until it clears.
DO $$ BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'customer_payments_status_ck' AND pg_get_constraintdef(oid) LIKE '%deposited%') THEN
    ALTER TABLE customer_payments DROP CONSTRAINT IF EXISTS customer_payments_status_ck;
    ALTER TABLE customer_payments ADD CONSTRAINT customer_payments_status_ck
      CHECK (status IN ('pending', 'deposited', 'cleared', 'bounced', 'cancelled'));
  END IF;
  IF NOT EXISTS (SELECT 1 FROM settings WHERE key = 'deposited_status_2026_12_08') THEN
    UPDATE customer_payments SET status = 'deposited' WHERE status = 'pending' AND deposited_at IS NOT NULL;
    INSERT INTO settings (key, value) VALUES ('deposited_status_2026_12_08', 'true');
  END IF;
END $$;
CREATE INDEX IF NOT EXISTS cp_waiting_idx ON customer_payments(status) WHERE status IN ('pending', 'deposited');

-- A cheque we give a vendor has the same statuses: pending, deposited, then cleared or bounced (or
-- cancelled). It pays its receivings when it is handed over; a bounce takes that back through
-- vendor_payment_allocations (vendorCheques.js). Every payment saved before this, and every payment that
-- is not a cheque, counts as cleared.
ALTER TABLE vendor_payments ADD COLUMN IF NOT EXISTS status text NOT NULL DEFAULT 'cleared';
ALTER TABLE vendor_payments ADD COLUMN IF NOT EXISTS cheque_date date;               -- date written on the cheque (post-dated)
ALTER TABLE vendor_payments ADD COLUMN IF NOT EXISTS deposited_at date;
ALTER TABLE vendor_payments ADD COLUMN IF NOT EXISTS cleared_at date;                -- null on a payment that never waited
ALTER TABLE vendor_payments ADD COLUMN IF NOT EXISTS bounced_at date;                -- bounced or cancelled on
ALTER TABLE vendor_payments ADD COLUMN IF NOT EXISTS bounce_reason text NOT NULL DEFAULT '';
DO $$ BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'vendor_payments_status_ck') THEN
    ALTER TABLE vendor_payments ADD CONSTRAINT vendor_payments_status_ck
      CHECK (status IN ('pending', 'deposited', 'cleared', 'bounced', 'cancelled'));
  END IF;
END $$;
CREATE INDEX IF NOT EXISTS vp_waiting_idx ON vendor_payments(status) WHERE status IN ('pending', 'deposited');
CREATE TABLE IF NOT EXISTS vendor_payment_status_log (
  id          uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  payment_id  uuid NOT NULL REFERENCES vendor_payments(id) ON DELETE CASCADE,
  from_status text NOT NULL,
  to_status   text NOT NULL,
  note        text NOT NULL DEFAULT '',
  changed_on  date,                                     -- the day typed for the change
  changed_by  uuid REFERENCES users(id) ON DELETE SET NULL,
  changed_at  timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS vpsl_payment_idx ON vendor_payment_status_log(payment_id);

-- 2026-12-08: a stock count picks its reason from the list in Settings (REQ-15.02). The movement keeps the
-- reason's name as it was when saved, and its key; adjustments made before have only the typed text in note.
ALTER TABLE stock_movements ADD COLUMN IF NOT EXISTS adjust_reason text NOT NULL DEFAULT '';
ALTER TABLE stock_movements ADD COLUMN IF NOT EXISTS adjust_reason_key text NOT NULL DEFAULT '';

-- 2026-12-08: minimum selling price (REQ-11). A category's margin % over cost; blank = the cost itself is
-- the minimum.
ALTER TABLE categories ADD COLUMN IF NOT EXISTS min_margin_percent numeric(6,2);
DO $$ BEGIN
  ALTER TABLE categories ADD CONSTRAINT categories_min_margin_ck CHECK (min_margin_percent IS NULL OR (min_margin_percent >= 0 AND min_margin_percent <= 1000));
EXCEPTION WHEN duplicate_object THEN NULL; END $$;

-- 2026-12-24: or the profit in $ each unit must make; a category has the one or the other. Both blank = the
-- whole shop's (settings.min_profit), and with none set the cost itself is the minimum.
ALTER TABLE categories ADD COLUMN IF NOT EXISTS min_profit_amount numeric(12,2);
DO $$ BEGIN
  ALTER TABLE categories ADD CONSTRAINT categories_min_profit_ck
    CHECK (min_profit_amount IS NULL OR (min_profit_amount >= 0 AND min_margin_percent IS NULL));
EXCEPTION WHEN duplicate_object THEN NULL; END $$;

-- An approver's PIN for approving a sale below the minimum on a staff member's screen (bcrypt, optional).
ALTER TABLE users ADD COLUMN IF NOT EXISTS approval_pin_hash text;
-- Every try at approving on the spot, to stop guessing a PIN or a password. A good one clears the
-- approver's rows; the rest age out of the 15 minute window (minPrice.js).
CREATE TABLE IF NOT EXISTS approval_attempts (
  id            uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  approver_id   uuid REFERENCES users(id) ON DELETE CASCADE,   -- null: no such login
  attempted_by  uuid REFERENCES users(id) ON DELETE CASCADE,
  created_at    timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS approval_attempts_approver_idx ON approval_attempts(approver_id, created_at);
CREATE INDEX IF NOT EXISTS approval_attempts_by_idx ON approval_attempts(attempted_by, created_at);

-- An invoice or quotation saved with a line below the minimum by someone who may not sell at that price:
-- it waits here for an approver. The invoice has status 'pending_approval' meanwhile (invoices.status is
-- free text); the quotation is held by quotations.price_approval.
CREATE TABLE IF NOT EXISTS price_approvals (
  id             uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  invoice_id     uuid REFERENCES invoices(id) ON DELETE CASCADE,
  quotation_id   uuid REFERENCES quotations(id) ON DELETE CASCADE,
  doc_number     text NOT NULL,
  customer_id    uuid,
  customer_name  text NOT NULL DEFAULT '',
  total          numeric(14,2) NOT NULL,
  location_id    uuid,
  problem        jsonb NOT NULL,              -- the lines below the minimum when it was asked (minPrice.js)
  status         text NOT NULL DEFAULT 'requested' CHECK (status IN ('requested', 'approved', 'rejected', 'withdrawn')),
  note           text NOT NULL DEFAULT '',
  requested_by   uuid REFERENCES users(id) ON DELETE SET NULL,
  requested_at   timestamptz NOT NULL DEFAULT now(),
  decided_by     uuid REFERENCES users(id) ON DELETE SET NULL,
  decided_at     timestamptz,
  decision_note  text NOT NULL DEFAULT '',
  CHECK ((invoice_id IS NULL) <> (quotation_id IS NULL))
);
CREATE UNIQUE INDEX IF NOT EXISTS price_approvals_open_invoice_uq ON price_approvals(invoice_id) WHERE status = 'requested';
CREATE UNIQUE INDEX IF NOT EXISTS price_approvals_open_quotation_uq ON price_approvals(quotation_id) WHERE status = 'requested';
CREATE INDEX IF NOT EXISTS price_approvals_status_idx ON price_approvals(status, requested_at);
CREATE INDEX IF NOT EXISTS price_approvals_invoice_idx ON price_approvals(invoice_id);
CREATE INDEX IF NOT EXISTS price_approvals_quotation_idx ON price_approvals(quotation_id);
-- null: nothing waits. 'pending': waiting for an approver. 'rejected': the approver said no; it has to be
-- edited (or deleted) before it can be sent or become an invoice.
ALTER TABLE quotations ADD COLUMN IF NOT EXISTS price_approval text;
DO $$ BEGIN
  ALTER TABLE quotations ADD CONSTRAINT quotations_price_approval_ck CHECK (price_approval IN ('pending', 'rejected'));
EXCEPTION WHEN duplicate_object THEN NULL; END $$;

-- 2026-12-08: a selling location's own price for a product, per price level (REQ-18.06). A level left
-- empty falls back to the product's price. Read only while Settings → Inventory "Prices per location" is on.
CREATE TABLE IF NOT EXISTS location_prices (
  product_id         uuid NOT NULL REFERENCES products(id) ON DELETE CASCADE,
  location_id        uuid NOT NULL REFERENCES locations(id) ON DELETE CASCADE,
  selling_price      numeric(14,2),
  top_customer_price numeric(14,2),
  jobber_price       numeric(14,2),
  updated_by         uuid REFERENCES users(id) ON DELETE SET NULL,
  updated_at         timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (product_id, location_id)
);
CREATE INDEX IF NOT EXISTS location_prices_loc_idx ON location_prices(location_id);

-- 2026-12-08: two-step transfers (REQ-18.08 to 18.12). A transfer may wait as a draft, be dispatched (the
-- stock has left the sender and is at neither location) and then be received. Each line of items keeps the
-- qty that arrived (received). A short receipt leaves short_qty units as a discrepancy the admin resolves:
-- sent back to the sender or written off. One-step transfers stay 'completed'.
DO $$ BEGIN
  IF EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'stock_transfers_status_check'
              AND pg_get_constraintdef(oid) NOT LIKE '%dispatched%') THEN
    ALTER TABLE stock_transfers DROP CONSTRAINT stock_transfers_status_check;
    ALTER TABLE stock_transfers ADD CONSTRAINT stock_transfers_status_check
      CHECK (status IN ('completed', 'cancelled', 'draft', 'dispatched', 'received'));
  END IF;
END $$;
ALTER TABLE stock_transfers ADD COLUMN IF NOT EXISTS dispatched_by uuid REFERENCES users(id) ON DELETE SET NULL;
ALTER TABLE stock_transfers ADD COLUMN IF NOT EXISTS dispatched_at timestamptz;
ALTER TABLE stock_transfers ADD COLUMN IF NOT EXISTS received_by uuid REFERENCES users(id) ON DELETE SET NULL;
ALTER TABLE stock_transfers ADD COLUMN IF NOT EXISTS received_at timestamptz;
ALTER TABLE stock_transfers ADD COLUMN IF NOT EXISTS receive_note text NOT NULL DEFAULT '';
ALTER TABLE stock_transfers ADD COLUMN IF NOT EXISTS short_qty integer NOT NULL DEFAULT 0;
ALTER TABLE stock_transfers ADD COLUMN IF NOT EXISTS discrepancy text
  CHECK (discrepancy IN ('open', 'returned', 'written_off'));
ALTER TABLE stock_transfers ADD COLUMN IF NOT EXISTS resolved_by uuid REFERENCES users(id) ON DELETE SET NULL;
ALTER TABLE stock_transfers ADD COLUMN IF NOT EXISTS resolved_at timestamptz;
ALTER TABLE stock_transfers ADD COLUMN IF NOT EXISTS resolve_note text NOT NULL DEFAULT '';
-- what is on its way to a location, and the discrepancies still open
CREATE INDEX IF NOT EXISTS stock_transfers_transit_idx ON stock_transfers(to_location_id) WHERE status = 'dispatched';
CREATE INDEX IF NOT EXISTS stock_transfers_discrepancy_idx ON stock_transfers(id) WHERE discrepancy = 'open';

-- 2026-12-08: what a paid day was paid as overtime. Days of a week marked after its later days were paid
-- push those paid days past the overtime line; the premium still owed on them is the difference from this.
-- NULL on days paid before the column: they are taken as paid in full.
ALTER TABLE staff_days ADD COLUMN IF NOT EXISTS overtime_minutes integer;

-- 2026-12-08: tries at an approver's PIN or password are counted per target: the approver, or for a login
-- that does not exist what was typed (hashed), so both are limited alike and a day's tries on one approver
-- can be capped (minPrice.js). Rows from before take their approver.
ALTER TABLE approval_attempts ADD COLUMN IF NOT EXISTS target_key text;
UPDATE approval_attempts SET target_key = approver_id::text WHERE target_key IS NULL AND approver_id IS NOT NULL;
CREATE INDEX IF NOT EXISTS approval_attempts_target_idx ON approval_attempts(target_key, created_at);

-- 2026-12-08: a paid day keeps what it was paid as: its minutes at the plain rate (after rounding and the
-- break) beside overtime_minutes, and the overtime line of that pay-out in minutes. Settings → Staff pay
-- changed later then never count a paid day again. NULL on days paid before the columns: they count as the
-- Settings count them now, as they did.
ALTER TABLE staff_days ADD COLUMN IF NOT EXISTS regular_minutes integer;
ALTER TABLE staff_days ADD COLUMN IF NOT EXISTS overtime_after_minutes integer;

-- 2026-12-08: a good sign-on no longer deletes that staff member's wrong tries on the approver, which reset
-- the approver's daily cap and took the tries off the bell. It marks them cleared: a cleared try is out of
-- the 15 minute lock and still counts towards the day (minPrice.js).
ALTER TABLE approval_attempts ADD COLUMN IF NOT EXISTS cleared_at timestamptz;

-- 2026-12-08: the days paid earlier whose overtime a pay-out put right. That pay-out paid, or took back,
-- the premium those days now carry, so it is not deleted while they are still paid (expenses.js).
CREATE TABLE IF NOT EXISTS staff_day_corrections (
  expense_id  uuid NOT NULL REFERENCES expenses(id) ON DELETE CASCADE,
  staff_id    uuid NOT NULL,
  work_day    date NOT NULL,
  PRIMARY KEY (expense_id, staff_id, work_day),
  FOREIGN KEY (staff_id, work_day) REFERENCES staff_days(staff_id, work_day) ON DELETE CASCADE
);
CREATE INDEX IF NOT EXISTS staff_day_corrections_day_idx ON staff_day_corrections(staff_id, work_day);

-- 2026-12-17: Customer Messages (REQ-21). An email sent by hand to many customers at once: what they owe,
-- or that it has been a while since they last bought. Each customer's email is written out when it is
-- queued (the amounts as they were then) and a job sends them a few at a time (customerMessages.js).
CREATE TABLE IF NOT EXISTS customer_message_batches (
  id          uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  kind        text NOT NULL CHECK (kind IN ('balance', 'come_back')),
  subject     text NOT NULL,
  body        text NOT NULL,
  as_of       date,
  idle_days   int,
  created_by  uuid REFERENCES users(id) ON DELETE SET NULL,
  created_at  timestamptz NOT NULL DEFAULT now()
);
CREATE TABLE IF NOT EXISTS customer_messages (
  id          uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  batch_id    uuid NOT NULL REFERENCES customer_message_batches(id) ON DELETE CASCADE,
  customer_id uuid REFERENCES customers(id) ON DELETE SET NULL,
  customer_name text NOT NULL,
  recipient   text NOT NULL,               -- the customer's own address
  sent_to     text NOT NULL DEFAULT '',    -- where it went (CUSTOMER_EMAIL_TO on the demo and staging)
  subject     text NOT NULL,
  body        text NOT NULL,
  status      text NOT NULL DEFAULT 'pending' CHECK (status IN ('pending', 'sending', 'sent', 'failed')),
  send_after  timestamptz NOT NULL DEFAULT now(),
  attempts    int NOT NULL DEFAULT 0,
  claimed_at  timestamptz,
  last_error  text NOT NULL DEFAULT '',
  created_at  timestamptz NOT NULL DEFAULT now(),
  sent_at     timestamptz
);
CREATE INDEX IF NOT EXISTS customer_messages_batch_idx ON customer_messages(batch_id);
CREATE INDEX IF NOT EXISTS customer_messages_due_idx ON customer_messages(send_after) WHERE status = 'pending';
-- A monthly breakdown (REQ-21.08) carries its table as HTML; the body is its plain-text copy.
ALTER TABLE customer_messages ADD COLUMN IF NOT EXISTS html text NOT NULL DEFAULT '';
ALTER TABLE customer_message_batches ADD COLUMN IF NOT EXISTS month text;
ALTER TABLE customer_message_batches DROP CONSTRAINT IF EXISTS customer_message_batches_kind_check;
ALTER TABLE customer_message_batches ADD CONSTRAINT customer_message_batches_kind_check CHECK (kind IN ('balance', 'come_back', 'monthly'));

-- 2026-12-22: who prints the whole document, who prints it raw and who emails it, for invoices and quotations
-- (modules.js). Once, every role gets the rows for what it could do before, so nothing changes until an admin
-- unticks one: printing for roles that make or see them, emailing for roles that see invoices / edit quotations.
DO $$ BEGIN
  IF NOT EXISTS (SELECT 1 FROM settings WHERE key = 'perm_invoice_print_2026_12_22') THEN
    INSERT INTO role_permissions (role_id, module_slug, can_view, can_create, can_edit, can_delete)
    SELECT DISTINCT rp.role_id, s.slug, true, false, false, false
      FROM role_permissions rp CROSS JOIN (VALUES ('invoice_print'), ('invoice_print_raw')) AS s(slug)
     WHERE (rp.module_slug = 'invoices' AND rp.can_create)
        OR (rp.module_slug IN ('invoices_unpaid', 'invoices_paid') AND rp.can_view)
    ON CONFLICT DO NOTHING;
    INSERT INTO role_permissions (role_id, module_slug, can_view, can_create, can_edit, can_delete)
    SELECT DISTINCT rp.role_id, 'invoice_email', true, false, false, false
      FROM role_permissions rp WHERE rp.module_slug IN ('invoices_unpaid', 'invoices_paid') AND rp.can_view
    ON CONFLICT DO NOTHING;
    INSERT INTO role_permissions (role_id, module_slug, can_view, can_create, can_edit, can_delete)
    SELECT rp.role_id, s.slug, true, false, false, false
      FROM role_permissions rp CROSS JOIN (VALUES ('quotation_print'), ('quotation_print_raw'), ('quotation_email')) AS s(slug)
     WHERE rp.module_slug = 'quotations' AND (CASE WHEN s.slug = 'quotation_email' THEN rp.can_edit ELSE rp.can_view END)
    ON CONFLICT DO NOTHING;
    INSERT INTO settings (key, value) VALUES ('perm_invoice_print_2026_12_22', 'true');
  END IF;
END $$;
`;

// Keep every document-number sequence ahead of the numbers already used. Rows added without the
// sequence (demo data, an import, a restored backup) otherwise make the next "RCV_000001" (etc.)
// collide with an existing one, and every new receiving/invoice/... fails until fixed by hand.
const NUMBER_SEQUENCES = [
  ['invoices', 'invoice_number', 'invoice_number_seq'],
  ['receivings', 'receiving_number', 'receiving_number_seq'],
  ['returns', 'return_number', 'return_number_seq'],
  ['customer_payments', 'payment_number', 'customer_payment_seq'],
  ['vendor_payments', 'payment_number', 'vendor_payment_seq'],
  ['purchase_orders', 'po_number', 'purchase_order_seq'],
  ['customer_adjustments', 'adjustment_number', 'customer_adjustment_seq'],
  ['quotations', 'quote_number', 'quotation_number_seq'],
  ['expenses', 'expense_number', 'expense_number_seq'],
  ['stock_transfers', 'transfer_number', 'transfer_number_seq'],
];
async function syncNumberSequences() {
  for (const [table, column, seq] of NUMBER_SEQUENCES) {
    const used = (await pool.query(`SELECT max(substring(${column} from '(\\d+)$')::bigint) AS n FROM ${table}`)).rows[0].n;
    const next = (await pool.query(`SELECT CASE WHEN is_called THEN last_value + 1 ELSE last_value END AS n FROM ${seq}`)).rows[0].n;
    if (used != null && Number(used) >= Number(next)) {
      await pool.query(`SELECT setval($1, $2, true)`, [seq, used]);
      console.log(`${seq}: moved past ${table}.${column} ${used}`);
    }
  }
}

const round2 = (n) => Math.round(Number(n) * 100) / 100;

// Vendor payments from before vendor_payment_allocations. A payment kept only the receiving it was taken
// against, so: that receiving gets as much as it shows paid and no earlier payment took; the rest is put to
// credit. Then each vendor's credit rows are trimmed to the credit they hold now, newest kept (credit is
// spent oldest first), the rest counted as spent. Reversals (negative payments) get no rows: the receiving's
// paid amount already shows them. Only payments with no allocation are touched, so a second run does nothing.
async function backfillVendorAllocations() {
  const client = await pool.connect();
  try {
    await client.query('BEGIN');
    const { rows: pays } = await client.query(
      `SELECT p.id, p.vendor_id, p.amount, p.receiving_id, p.created_by, p.created_at FROM vendor_payments p
        WHERE p.amount > 0 AND NOT EXISTS (SELECT 1 FROM vendor_payment_allocations a WHERE a.payment_id = p.id)
        ORDER BY p.created_at, p.id
        FOR UPDATE OF p`,
    );
    const room = new Map();
    const vendors = new Set();
    for (const p of pays) {
      let onBill = 0;
      if (p.receiving_id) {
        if (!room.has(p.receiving_id)) {
          const r = (await client.query(
            `SELECT greatest(0, coalesce(r.paid_amount, 0) - coalesce((SELECT sum(a.amount - a.reversed) FROM vendor_payment_allocations a
                     WHERE a.receiving_id = r.id AND NOT a.to_credit), 0)) AS room
               FROM receivings r WHERE r.id = $1`,
            [p.receiving_id],
          )).rows[0];
          room.set(p.receiving_id, r ? Number(r.room) : 0);
        }
        onBill = round2(Math.min(Number(p.amount), room.get(p.receiving_id)));
        room.set(p.receiving_id, round2(room.get(p.receiving_id) - onBill));
        if (onBill > 0) {
          await client.query(
            `INSERT INTO vendor_payment_allocations (payment_id, receiving_id, amount, created_by, created_at) VALUES ($1,$2,$3,$4,$5)`,
            [p.id, p.receiving_id, onBill, p.created_by, p.created_at],
          );
        }
      }
      const rest = round2(Number(p.amount) - onBill);
      if (rest > 0 && p.vendor_id) {
        await client.query(
          `INSERT INTO vendor_payment_allocations (payment_id, amount, to_credit, created_by, created_at) VALUES ($1,$2,true,$3,$4)`,
          [p.id, rest, p.created_by, p.created_at],
        );
        vendors.add(p.vendor_id);
      }
    }
    for (const vendorId of vendors) {
      // locked, so a payment saved meanwhile can't change the credit between this read and the trim
      let keep = round2((await client.query(`SELECT credit_balance FROM vendors WHERE id = $1 FOR UPDATE`, [vendorId])).rows[0]?.credit_balance || 0);
      const { rows } = await client.query(
        `SELECT a.id, round(a.amount - a.reversed - a.spent, 2) AS free FROM vendor_payment_allocations a JOIN vendor_payments p ON p.id = a.payment_id
          WHERE p.vendor_id = $1 AND a.to_credit AND a.amount - a.reversed - a.spent > 0
          ORDER BY a.created_at DESC, a.id DESC`,
        [vendorId],
      );
      for (const a of rows) {
        const kept = Math.min(Number(a.free), keep);
        const spent = round2(Number(a.free) - kept);
        if (spent > 0) await client.query(`UPDATE vendor_payment_allocations SET spent = spent + $1 WHERE id = $2`, [spent, a.id]);
        keep = round2(keep - kept);
      }
    }
    await client.query('COMMIT');
  } catch (e) {
    await client.query('ROLLBACK');
    throw e;
  } finally {
    client.release();
  }
}

async function main() {
  await pool.query(schema);
  await syncNumberSequences();
  await backfillVendorAllocations();
  await pool.query("UPDATE invoices SET paid_amount = total WHERE status = 'paid' AND (paid_amount IS NULL OR paid_amount = 0);");

  const { rows } = await pool.query('SELECT count(*)::int AS n FROM users WHERE user_type = 1');
  if (rows[0].n === 0) {
    const email = (process.env.ADMIN_EMAIL || '').trim().toLowerCase();
    if (!email) throw new Error('No admin exists yet: set ADMIN_EMAIL to create the first one.');
    const password = process.env.ADMIN_PASSWORD || crypto.randomBytes(12).toString('base64url');
    const hash = await bcrypt.hash(password, 12);
    await pool.query(
      `INSERT INTO users (first_name, last_name, email, password_hash, user_type) VALUES ($1,$2,$3,$4,1)`,
      [process.env.ADMIN_FIRST_NAME || 'Admin', process.env.ADMIN_LAST_NAME || '', email, hash],
    );
    console.log(`Created super admin ${email}`);
    if (!process.env.ADMIN_PASSWORD) console.log(`Generated password: ${password}`);
  }

  await pool.query(
    `INSERT INTO settings (key, value) VALUES
       ('company', $1), ('invoice', $2), ('email', $3)
     ON CONFLICT (key) DO NOTHING`,
    [
      JSON.stringify({ companyName: 'Wise Hustlers', email: '', phone: '', address: '', currencySymbol: '$' }),
      JSON.stringify({ prefix: 'INV_' }),
      JSON.stringify({ useCustomSmtp: false, archiveEmail: '' }),
    ],
  );
  console.log('Migration complete');
  await pool.end();
}

main().catch((e) => {
  console.error(e);
  process.exit(1);
});
