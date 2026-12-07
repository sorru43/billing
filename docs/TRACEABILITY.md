# Traceability

Each requirement in [REQUIREMENTS.md](REQUIREMENTS.md) → where it lives → the tests that prove it. A requirement is **Done** only with a passing test. Test files are under `tests/api` (`*.test.js`) and `tests/ui` (`*.ui.test.js`); names below are the start of the test title.

Status: **Done**, **Partial** (gap noted), **Missing**, **Waits M8** (needs multi-location inventory), **Open** (question for the client).

Last checked: 2026-12-05.

## Non-functional

| ID | Status | Where | Tests / gap |
|---|---|---|---|
| NFR-01 | Partial | `web/src/i18n.jsx` | Module 1 screens are in French (ui/tester-clearance "French: the Phase 1 screens…"). Modules 2–7 screens, popups and server rule messages are English only. |
| NFR-02 | Done | `server/src/migrate.js` | Covered by every money test. |
| NFR-03 | Done | `server/src/balance.js` localDay | api/expenses "moving the week start day…"; api/tester-licences "the invoice date counts, not today…" |
| NFR-04 | Done | `web/src/components/ui.jsx` DateInput | Every date field in `web/src` goes through it (no raw `type="date"` left). ui/expenses, ui/quotations, ui/licences, ui/payment-clearance date steps |
| NFR-05 | Done | route transactions | api/quotations "two converts at once: one invoice"; api/tester-credit "one approval, two saves at the same time…" |
| NFR-06 | Done | `server/src/modules.js`, `auth.js` | Role tests in every module's API suite. |
| NFR-07 | Done | `server/src/migrate.js` | Every suite migrates a fresh database; migrations re-run on start. |
| NFR-08 | Done | `server/src/pdf.js`, `CompactInvoicePrint.jsx` | ui/compact-print "print and PDF agree…" |
| NFR-09 | Partial | | Phone width tested per module (ui "phone width (390 px)…"). Only Chrome is automated. |

## 1. Payment clearance

| ID | Status | Where | Tests / gap |
|---|---|---|---|
| REQ-1.01 | Done | `balance.js` receiveCustomerPayment, clearPayment | api/payment-clearance "cheque on a $1,000 invoice keeps it unpaid…" |
| REQ-1.02 | Done | `migrate.js`, `balance.js` | api/tester-clearance "clear / bounce / cancel / bulk with bad bodies are 4xx" |
| REQ-1.03 | Done | `routes/payments.js` /deposited, `PaymentActions.jsx`, `PaymentMethods.jsx` | api/payment-clearance "a pending cheque records the day it went to the bank…"; "needs Payment clearance edit"; ui/payment-clearance "Pending Payments: Mark Deposited shows…" |
| REQ-1.04 | Done | `routes/settings.js` /payments | api/payment-clearance "admin setting decides which methods wait…"; api/tester-types "fresh database: Check, Wire and ACH wait…" |
| REQ-1.05 | Done | `payment_allocations`, `payment_status_log` | api/payment-clearance "a payment from before allocations existed…" |
| REQ-1.06 | Done | `balance.js` clearPayment | api/payment-clearance "Mark Cleared → invoice paid, retention starts now…" |
| REQ-1.07 | Done | `balance.js` reversePayment | api/payment-clearance "cleared cheque bounced by admin after the invoice was archived…" |
| REQ-1.08 | Done | `routes/payments.js` cancel | api/tester-types "cancel a pending ACH: nothing changes…" |
| REQ-1.09 | Done | `routes/payments.js` bounce | ui/payment-clearance "Mark Bounced with a bounce charge adds it to the customer" |
| REQ-1.10 | Done | `routes/invoices.js`, `PaymentMethods.jsx` | api/tester-clearance "bounced badge shows for 30 days only" |
| REQ-1.11 | Done | `Invoices.jsx` | ui/payment-clearance "Invoice list: 'Has pending payment' tab and badges" |
| REQ-1.12 | Done | `PaymentActions.jsx` | ui/payment-clearance "Invoice page: Mark Cleared turns it Paid" |
| REQ-1.13 | Done | `pdf.js`, `CompactInvoicePrint.jsx` | ui/payment-clearance "Printing hides the payments table but keeps the pending line" |
| REQ-1.14 | Done | `routes/payments.js` /pending, /clear-bulk | ui/payment-clearance "Pending Payments: totals, select all, bulk Mark Cleared"; api/payment-clearance "pending list filters…" (customer by search) |
| REQ-1.15 | Done | `routes/dashboard.js` | ui/payment-clearance "Dashboard shows the pending payments card…" |
| REQ-1.16 | Done | `routes/payments.js` | api/payment-clearance "Payment History: status column, filter and totals split" |
| REQ-1.17 | Done | `routes/reports.js` | api/payment-clearance "reports: unpaid shows pending, sales splits…" |
| REQ-1.18 | Done | `modules.js` | api/payment-clearance "without Payment clearance…" |
| REQ-1.19 | Done | As REQ-13.04. | As REQ-13.04. |
| REQ-1.20 | Done | `balance.js` | api/payment-clearance "cash payment is paid at once…" |
| REQ-1.21 | Done | `balance.js` | api/payment-clearance "partial: $600 cash + $400 cheque pending…" |
| REQ-1.22 | Done | `balance.js` | api/payment-clearance "Mark Bounced on a pending cheque…" |

## 2. Expenses and staff salaries

| ID | Status | Where | Tests / gap |
|---|---|---|---|
| REQ-2.01 | Done | `migrate.js`, `routes/expenseSetup.js` | api/expenses "the starting categories; Salaries is fixed…" |
| REQ-2.02 | Done | `routes/expenses.js` | api/expenses "a paid variable expense: number, kind copied, method; validation" |
| REQ-2.03 | Done | `routes/expenses.js` attachment | api/expenses "a receipt: photo or PDF only…"; ui/expenses "Add Expense: a cheque payment asks for the check number…" |
| REQ-2.04 | Done | `routes/expenses.js` | api/expenses "list: tabs, filters, totals and the cards" |
| REQ-2.05 | Done | `routes/expenses.js` pay, pay-bulk | ui/expenses "Expenses list: Due tab, pick several and Pay selected" |
| REQ-2.06 | Done | `expenses.js` generateDueExpenses | api/expenses "a $700/week staff member: one due salary this week…"; "moving the week start day adds no second salary…"; "a salary paid by hand this week stops the automatic one" |
| REQ-2.07 | Done | `expenses.js` | api/expenses "no salary for someone inactive…" |
| REQ-2.08 | Done | `expenses.js` | api/expenses "rent $3,000 monthly…"; "weekly and yearly…"; "a recurring expense that ends before its due day is not made" |
| REQ-2.09 | Done | `routes/settings.js` /expenses | api/expenses "Settings → Expenses: week start and pay day…" |
| REQ-2.10 | Done | `routes/reports.js` | api/expenses "profit snapshot (admin)…"; ui/expenses "Settings → Expenses: pay day; the Expense report on screen" |
| REQ-2.11 | Done | `modules.js`, `expenses.js` seesSalaries | api/expenses "salaries are hidden from roles without Staff view"; "how many salaries were paid is hidden without Staff view" |
| REQ-2.12 | Done | `routes/expenses.js`, `routes/expenseSetup.js`, `expenses.js` locationProblem, `components/Locations.jsx` | api/locations "expenses, staff and recurring expenses keep a location…"; ui/expenses "Location: picked on an expense…" |
| REQ-2.13 | Done | | ui/expenses "Staff: $700 a week is due this week; Pay it in cash…" |

## 3. Customer credit limit

| ID | Status | Where | Tests / gap |
|---|---|---|---|
| REQ-3.01 | Done | `routes/customers.js` | api/credit-limit "admin sets it; values are checked…" |
| REQ-3.02 | Done | `rules.js` | api/credit-limit "count limit 3: the 4th open invoice is refused…" |
| REQ-3.03 | Done | `rules.js` | api/tester-credit "discount and tax: exactly at the limit passes, one cent over does not" |
| REQ-3.04 | Done | `rules.js` creditStatus | api/credit-limit "paid now in cleared money: passes; a pending cheque does not count…" |
| REQ-3.05 | Done | `rules.js` | api/credit-limit "walk-in invoices and customers without a limit are never checked" |
| REQ-3.06 | Done | `routes/invoices.js`, `rules.js` | api/credit-limit "editing an invoice: checked only when it owes more…"; api/tester-quotations "credit limit: block refuses…" |
| REQ-3.07 | Done | `routes/quotations.js` | api/quotations "credit limit and licence give warnings only" |
| REQ-3.08 | Done | `SalesRules.jsx` CreditBar | api/credit-limit "credit-status: limit, outstanding…"; ui/credit-limit "customer form: admin sets 'Max amount owed'…" |
| REQ-3.09 | Done | `SalesRules.jsx` | ui/tester-credit "popup per mode and role…" |
| REQ-3.10 | Done | `Customers.jsx`, `CustomerView.jsx` | ui/tester-credit "customer form: Max unpaid invoices, No limit…" |
| REQ-3.11 | Done | `rules.js` CREDIT_USED_SQL, `routes/customers.js`, `Customers.jsx` | api/credit-limit "percent used per customer as on its credit status…"; ui/credit-limit "customer list: Credit Used column…" |
| REQ-3.12 | Done | `modules.js` | api/tester-credit "setting limits: customer_credit_limit edit…" |
| REQ-3.13 | Done | `rules.js` | api/credit-limit "mode warn: anyone saves after confirming…" |

## 4. Customer licences

| ID | Status | Where | Tests / gap |
|---|---|---|---|
| REQ-4.01 | Done | `routes/licenceTypes.js` | api/licences "created with their categories; names unique…" |
| REQ-4.02 | Done | `routes/customers.js` licences | api/licences "saved as a list; each shows valid / expiring / expired…" |
| REQ-4.03 | Done | `rules.js` checkLicences | api/licences "no Tobacco Licence: a cigarette line is refused…" |
| REQ-4.04 | Done | `rules.js` | api/licences "a licence that expired yesterday…"; api/tester-licences "the invoice date counts…" |
| REQ-4.05 | Done | `rules.js` | api/tester-licences "a category linked to two types needs both…" |
| REQ-4.06 | Done | `rules.js` | api/licences "a walk-in buying a licensed item has no licence" |
| REQ-4.07 | Done | `rules.js` | api/licences "editing: lines already on the invoice are not checked again…" |
| REQ-4.08 | Done | `SalesRules.jsx` | ui/licences "no licence: the popup lists the line; 'Remove these lines'…" |
| REQ-4.09 | Done | `Licences.jsx` | ui/tester-licences "customer page chips…" |
| REQ-4.10 | Done | `routes/dashboard.js`, `Licences.jsx` | ui/tester-licences "New Invoice: the note shows as soon as the customer is picked…" |
| REQ-4.11 | Done | `Licences.jsx`, `Categories.jsx` | ui/licences "Settings → Licence Types: add one…" |
| REQ-4.12 | Done | `Licences.jsx` CustomerLicencesEditor | ui/licences "customer form: \"+ New type\" adds a licence type on the spot…" |
| REQ-4.13 | Done | `routes/customers.js` licenceCell / parseLicenceCell | api/licences "a Licences column adds them…"; "update: a filled cell replaces the licences…"; "without \"Customer licences\" edit the column is ignored…" |
| REQ-4.14 | Done | `modules.js` | api/tester-licences "who may read and replace customer licences" |
| REQ-4.15 | Done | `rules.js` | api/licences "warn: anyone saves after confirming (logged)…" |
| REQ-4.16 | Open | | Open question 8. |

## 5. Invoice watermark

| ID | Status | Where | Tests / gap |
|---|---|---|---|
| REQ-5.01 | Done | `watermark.js`, `routes/settings.js` | api/watermark "saving checks every value"; api/tester-watermark "opacity: 0.03 and 0.30 accepted…" |
| REQ-5.02 | Done | `routes/settings.js` logo | api/watermark "PNG / JPG only…" |
| REQ-5.03 | Done | `Watermark.jsx` | ui/watermark "Settings → Watermark: off by default; the preview follows every change" |
| REQ-5.04 | Done | `Watermark.jsx` | ui/watermark "the text watermark prints on every page of a 3-page invoice…" |
| REQ-5.05 | Done | `pdf.js` | api/watermark "text: on every page of a 3-page invoice…" |
| REQ-5.06 | Done | `pdf.js`, `Watermark.jsx` | api/watermark "image: one more picture on every page, centred…" |
| REQ-5.07 | Done | | ui/watermark "turning it off removes it from the print"; api/tester-watermark "turning it off removes every trace…" |

## 6. Quotations

| ID | Status | Where | Tests / gap |
|---|---|---|---|
| REQ-6.01 | Done | `quotes.js`, `routes/settings.js` | api/quotations "defaults; a partial save keeps the rest…" |
| REQ-6.02 | Done | `routes/quotations.js` | api/tester-quotations "create, edit, every status… leave stock / invoices / sales / payments / credit untouched" |
| REQ-6.03 | Done | `routes/quotations.js` | api/quotations "price rules as on invoices…" |
| REQ-6.04 | Done | `routes/quotations.js` | api/quotations "draft → sent → approved; locked after…" |
| REQ-6.05 | Done | `quotes.js` expireQuotations | api/quotations "past its valid-until date it expires…" |
| REQ-6.06 | Done | `quotes.js` | api/quotations "only approved ones (or sent, when the setting allows)…" |
| REQ-6.07 | Done | `routes/invoices.js` | api/tester-quotations "three converts at once: exactly one invoice, stock taken once" |
| REQ-6.08 | Done | `InvoiceCreate.jsx` Sell from, `routes/invoices.js` saleLocation | api/locations "converting an approved quotation takes the stock from the location chosen"; ui/quotations "with two shops, converting asks where to sell from…" |
| REQ-6.09 | Done | `Quotations.jsx` | ui/quotations "the list: status tabs and search; a sidebar link"; ui/tester-quotations "the list: tabs, date filters…" |
| REQ-6.10 | Done | `pdf.js` | api/quotations "PDF: QUOTATION, valid until, terms, no balance due" |
| REQ-6.11 | Done | `routes/quotations.js` email | api/tester-quotations "email: … marks a draft sent…" |
| REQ-6.12 | Done | `modules.js` | api/tester-quotations "rights: convert needs quotation_convert AND New invoices" |
| REQ-6.13 | Done | `routes/quotations.js` status, `routes/invoices.js` convert, `migrate.js` | api/quotations "reject from draft or sent deletes the quotation"; api/tester-quotations "the list holds only open and approved quotations…", "migration clears quotations decided before…"; ui/quotations "the quotation page: … Approve with a note straight on to the invoice…" |

## 7. Compact wholesale print

| ID | Status | Where | Tests / gap |
|---|---|---|---|
| REQ-7.01 | Done | `pdf.js`, `CompactInvoicePrint.jsx` | api/compact-print "30 lines → one page…"; ui/compact-print "30 lines print on one A4 page…" |
| REQ-7.02 | Done | | api/compact-print "100 lines → at most 3 pages…"; ui/compact-print "100 lines: at most 3 pages…" |
| REQ-7.03 | Done | `printSettings.js` | api/compact-print "long names stay on one line…" |
| REQ-7.04 | Done | | api/compact-print "Disc and Tax columns only when some line has one" |
| REQ-7.05 | Done | | ui/compact-print "print and PDF agree…" |
| REQ-7.06 | Done | `pdf.js`, `index.css` @page compact | api/compact-print "30 lines → one page…"; ui/compact-print "every printed page is numbered…". "Continued on next page…" is PDF only (see Differences). |
| REQ-7.07 | Done | `CompactInvoicePrint.jsx` | api/tester-print "pending ACH + pending cheque + cash…" |
| REQ-7.08 | Done | `routes/settings.js` /print | api/compact-print "settings: category / brand next to the name…" |
| REQ-7.09 | Done | | api/tester-quotations "classic invoice layout: the quotation stays compact…" |
| REQ-7.10 | Done | `invoicePrint.js` soldFrom, `CompactInvoicePrint.jsx`, `pdf.js` | api/locations "a printed invoice says where it was sold from…" (screen and PDF) |
| REQ-7.11 | Done | `pdf.js` compactInvoicePdf, `CompactInvoicePrint.jsx` roomOnLastPage | ui/compact-print "notes and totals sit at the foot of the last page, with 1 line or many, printed and as the PDF" |

## 8. Multi-location inventory

Phase A (stock per location), phase B (the Warehouses & Shops screen and transfers), the Location Manager role, Stock by Location, stock adjustments, the product's stock page and the stock reports are in, with the Module 8 review fixes of 2026-12-04.

| ID | Status | Where | Tests / gap |
|---|---|---|---|
| REQ-8.01 | Done | `routes/locations.js` (+ `/managers`, `/:id/manager-login`), `pages/Locations.jsx` | api/locations "create, codes unique without case…"; "the default location cannot be turned off…"; ui/transfers "Warehouses & Shops: add a warehouse…"; api/location-manager "creates a working login with the Location Manager role…"; "follows the user rules…"; "the manager picker lists active staff only…"; ui/location-manager "Warehouses & Shops: Create manager login makes a login tied to the shop…"; api/location-manager "the manager picker sends only the id, name, tied location…"; "on a location that already has a manager, a second login takes over…"; "can't be deleted while users are tied to it, and says how many…"; "the database refuses to delete a location a user is tied to…"; ui/location-manager "Warehouses & Shops: the picker warns about someone who still sees every location; a second manager login is confirmed first". |
| REQ-8.02 | Done | `stock.js` moveStock | api/locations "no product total differs from the sum of its locations…" |
| REQ-8.03 | Done | `migrate.js` locations_seeded | api/locations "every product total lands at one default location…" |
| REQ-8.04 | Done | `stock_movements`, `stock.js`, `routes/productStock.js` /movements, `components/ProductStock.jsx` | api/locations "an invoice is checked against its own location…" (movement row); api/stock-adjustments "newest first with balance, reason, reference, user and time; paged; filtered…"; ui/stock-adjustments "history filters by reason and location, and a transfer row links…" |
| REQ-8.05 | Done | `routes/invoices.js`, `stock.js` saleLocation / MOVE_REASONS, `stockReasons.js` | api/locations "an invoice is checked against its own location…"; "staff tied to a location…". Picker on New Invoice (ui/quotations "with two shops…"). api/location-manager "a receiving goes into their own location, for an order delivering there or anywhere; another is refused"; "a return goes back to their own location, wherever the invoice sold from; another is refused"; "an invoice sold at another location is not theirs to edit; edit screens give their own counts"; ui/location-manager "Receive Stock names a tied clerk's own location; the stock page links only references they may open"; api/locations "selling below zero is for sales only: transfers, adjustments and transfer cancels still stop at zero"; ui/stock-by-location "New Invoice sells below zero only when the setting allows it, at the location it sells from". Deleting and cancelling an invoice: section 10. |
| REQ-8.06 | Done | `routes/returns.js`, `receivings.js` locationName, `purchaseOrders.js`, `pages/Returns.jsx`, `ReturnView.jsx`, `Receivings.jsx`, `ReceivingView.jsx`, `PurchaseOrderView.jsx` | api/locations "a return goes back to the invoice's location…"; "receiving: into the location chosen…"; "returns and receivings name their location in the list and the view"; ui/stock-by-location "Returns and receivings name their location on the list and the view"; ui/location-manager "New Purchase Order: office staff choose where it delivers, or any location". |
| REQ-8.07 | Done | `routes/transfers.js` (+ `/matrices`, `/stock?matrixId`), `pages/TransferCreate.jsx`, `components/MatrixGridModal.jsx`, `pdf.js` transferPdf | api/transfers "stock leaves From and arrives at To…"; "never below zero…"; "the slip PDF…"; ui/transfers "New Transfer: search a product…"; "a whole category at once…"; api/transfers "by products, or every product of a category with stock at the location"; "every product of a brand with stock at the location"; api/location-manager "lists active matrix items with stock at From, gives each variant's count there…"; ui/location-manager "New Transfer: add by matrix grid with what From holds…". |
| REQ-8.08 | Done | `routes/transfers.js` cancel, `pages/Transfers.jsx` | api/transfers "admin only; puts the stock back…"; ui/transfers "cancel as the admin…" |
| REQ-8.09 | Done | `routes/transfers.js` (?userId, /users), `pages/Transfers.jsx` | api/transfers "filters by location, From, To, status, dates, product and who made it…" (By uses active users only, as api/stock-reports "the By filter lists active users only"; for someone tied to a location, those who moved stock or made a transfer there: "the By list of someone tied to a location…"); ui/transfers "history: filter by status and From…". The By select itself is checked through the API only. |
| REQ-8.10 | Done | `migrate.js` location_manager_role, vendor_payment_allocations, `balance.js` unpayReceiving, `locationScope.js` stockScope, `modules.js` MONEY_MODULES, `auth.js` loadPermissions / noMoney, `routes/products.js`, `matrices.js`, `dashboard.js`, `users.js` locationId, `routes/transfers.js` ownLocation, `pages/Products.jsx`, `Dashboard.jsx`, `Settings.jsx` | api/transfers "staff tied to a location move stock only in or out of it…"; api/location-manager "is seeded once with Dashboard, Products view…"; "a manager is refused by the invoice, quotation, payment and customer routes"; "the product list, product view, search and dashboard show the own location quantity, with no total"; "acceptance: a Shop manager sees only Shop qty…"; "transfer history, its detail and the dashboard show only transfers in or out of their location"; "a manager who may edit products can't change the count on the form; with Stock adjustments they adjust only their own location"; "Warehouses & Shops gives only their own location's counts; the stock value only with prices"; "the dashboard counts active products only; a manager's counts are the products stocked at their location"; "off (the default): billing staff tied to a location see its stock…"; "the Users screen ties a user to a turned-on location…"; ui/location-manager "a Location Manager sees only their nav and their own stock…"; api/location-manager "creating one without a location, untying one, or giving the role to an untied user is refused"; "a tie to a location whose row is gone sees no stock rather than every location"; "no cost or price levels on products, matrix items or the dashboard…"; "a manager who may edit products saves without prices…"; ui/location-manager "a Location Manager opens a product's stock page read-only…"; api/location-manager (staff tied to a location) "a receiving clerk keeps cost on search and low stock; only the Location Manager role loses prices"; "put a new product's opening stock at their own location even when they see every location"; "can't change the product-wide alert, on its own or through the form; the same alert saves"; "can't change a matrix item's or an existing variant's alert; the same alerts save"; "the product list gives a manager their location's alert level"; "a quotation checks stock against their own location and reports that count"; "the product export gives their location count, and a manager gets no price columns"; "the stock movement By list follows the stock they see; the transfers By list stays on their location"; "a new matrix variant's opening stock is refused when their own location is turned off"; "an export re-imported unchanged moves no stock; a changed count lands at their own location"; "seeing every location, they may re-import the totals but not change them"; "a Location Manager's import ignores price columns and adds new products at 0"; "the product form compares the quantity with what it showed, and saves when their location is off"; "the reorder list at one location leaves out products never stocked there"; "a purchase order keeps no on-hand figure, and an older order's is not sent"; "a Location Manager given Invoices create still sees only their location when the setting is on"; "staff who may edit users cannot change their own location or role"; "a tied user with Users rights manages staff at their own location only, and never makes a manager"; "a Location Manager given every Users right adds or changes no login but their own"; "billing ticked on the Location Manager role makes no billing role theirs to give"; ui/location-manager "a Location Manager given every Users right gets no New User, Edit, Change Password or Delete"; "staff without the Dashboard but with Stock by Location land on it"; api/location-manager "someone who may only manage users gets the location list"; "Stock by Location suggests only refills to or from the user's own location"; "a Location Manager with no location sells from none, even with Invoices create"; "an invoice saved without a location reads as sold from the default one"; "tied staff with Settings edit cannot change the inventory settings"; "tied staff with Roles rights cannot create, rename, delete or re-permission a role, their own included"; "a tied user gives only roles within their own rights, and never signs in as stronger staff"; "a tied user edits only their own location's details, never its manager, status or selling"; "the transfer stock lookups refuse a turned-off location to a tied user"; "a Location Manager given purchasing, invoice and customer rights still sees no cost or prices"; "deleting an invoice made at another location is refused to tied staff"; "/auth/me sends the server's own location, an id matching none for a manager with no location"; "editing a user who does not exist is not found, for tied staff too"; "a tied editor cannot disable, rename, demote, reset or delete a Location Manager or stronger staff at their location"; "tied staff read the settings but change none of them"; "a tied user lists only the staff at their own location, and gets no manager picker"; "a user moved away while a tied editor waits on them is refused, not changed or deleted"; "a Location Manager with no location reads “no location (ask an admin)” on Stock by Location and the stock reports"; api/location-manager-mail "a Location Manager's emailed purchase order has quantities but no cost, line totals or order total"; ui/location-manager "staff tied to a location get no Settings or Roles pages, whatever their role holds"; "Stock by Location names no location for a Location Manager who has none"; api/location-manager (a Location Manager given Receiving and purchase order rights) "the vendor history for a purchase order names vendors and dates, never a cost"; "vendors come without what was bought, paid or owed, and the statement is refused"; "a receiving keeps the stored cost and prices, is saved unpaid, and answers without them"; "paying or unpaying a vendor is refused, and a vendor still owed is not deleted, with no amount said"; "purchase order lines take the stored cost whatever is sent, and the answers carry no cost"; api/location-manager "tied staff list and open the receivings into their own location, and the orders delivering there or anywhere"; "the dashboard counts the staff at a tied user's own location"; "a Location Manager holding every right reaches no billing or money route, and the screens are told so"; "the customer export a manager holding import_export gets has no money column or figure"; "tied staff email, cancel or delete only their own location's orders, and order for nowhere else"; "tied staff pay only their own location's receivings, and the vendor statement lists only those"; "a vendor payment from a location pays that location's receiving only, and its figures are that location's"; "vendor credit spent on a tied user's receiving pays that receiving only"; "an office payment across locations: a tied clerk's statement lists only their receivings' parts, and their unpay returns credit"; (vendor payment allocations) "the admin's Mark Unpaid gives back to credit what came from credit or ran on, and reverses only cash"; "the migration fills allocations for payments from before them, once"; "a payment for another vendor's receiving is refused and records nothing"; "two payments at once on a receiving with no saved vendor both count"; "a tied clerk's order with no deliver-to is stored at their location, out of another shop's reach"; api/vendor-store-day "credit spent on a tied clerk's receiving reads as the store's day"; ui/location-manager "New Purchase Order: office staff choose where it delivers, or any location"; "New Purchase Order tells a tied clerk whose location is turned off why it isn't saved"; api/location-manager-mail "the emailed purchase order says where it delivers, with the address, and nothing when it goes anywhere"; api/location-manager "the invoice list says where each was sold, the default location for one saved before locations"; "a shared order received at another location doesn't name that receiving to tied staff"; "the Location Manager role is not deleted"; ui/location-manager "a cashier tied to a shop gets no Delete on an invoice sold elsewhere, in the view or the list"; "a tied clerk managing users gets no row actions on a Location Manager or on staff whose role they may not give"; "a shared order received at another location reads so, with no link, for tied staff"; ui/location-manager "a tied clerk pays a vendor per receiving at their location, never on account, and sees that location's figures"; api/stock-reports "a Location Manager given every report gets the stock reports only; each money report is refused on screen and by email"; api/location-manager "the role permissions say which role is the Location Manager one, for the note on billing rights"; ui/location-manager "a Location Manager given buying and billing rights sees no money, no Pay and no billing at all; Roles says why"; api/location-manager "a purchase order's products give their own location's count"; "an import changing a count at their turned-off location is refused on that row; unchanged passes"; "a Location Manager with no location sees no stock and moves none"; "Out of stock and Inventory at one location leave out products never stocked there"; "deleting a product or removing a variant with stock at other locations is refused for them"; "a new product with no opening stock saves at a turned-off location; with some, the quantity says why not"; ui/location-manager "Matrix form: staff tied to a location see the alerts read-only, and Apply to all keeps existing variants' alerts"; "Stock by Location: staff whose location is turned off are told so"; api/location-manager "a tied user's save of their location leaves its status, type, selling and manager as stored"; "a return at a turned-off location: restocking nothing is fine, restocking is refused with why"; "the users list says which rows a tied editor may change, a turned-off role included"; ui/location-manager "New Return tells a cashier whose location is turned off why restocking is refused"; api/location-manager "a tied save without status, type or selling keeps them, even after an admin turned the location off"; "a receiving at a turned-off location tells tied staff to ask office staff"; ui/location-manager "stock history links a receiving or transfer only where a tied clerk may open it, with every location shown"; api/location-manager "a new user at a turned-off location tells tied staff to ask office staff"; ui/location-manager "New User shows a tied clerk their own location fixed, even when it is turned off". |
| REQ-8.11 | Done | `routes/stock.js`, `pages/StockByLocation.jsx`, `pages/TransferCreate.jsx` ?product | api/stock-by-location "one column per turned-on location…"; "search by name or barcode, brand filter…"; "pages on the server…"; "low: above zero and at or below…"; "refill: zero at a shop…"; "export: the filtered grid…"; "403 without the Stock by location right…"; "staff tied to a location see only its column…"; "the transfer screen's own stock lookup…"; api/stock-by-location "export: a count below zero stays a number…"; ui/stock-by-location "Stock by Location: filter the grid, start a pre-filled transfer…"; "the transfer link without the grid…"; "Stock by Location at 390 px: the product column stays put…" |
| REQ-8.12 | Done | `routes/productStock.js` /stock, /movements, PUT /stock/:locationId; `components/ProductStock.jsx` on `pages/ProductForm.jsx` and the read-only `pages/ProductStockView.jsx` | api/stock-adjustments "each turned-on location with its quantity and low-stock alert…"; "needs Products view; staff tied to a location see only it…"; "set from the product page, blank goes back to the product level; Low follows it…"; "staff tied to a location set only its alert, even when they may see every location"; ui/stock-adjustments "product page: stock per location with the low-stock alert, and the total; zero is not low"; "the per-location alert is edited in the stock table…"; ui/location-manager "a Location Manager opens a product's stock page read-only…". A matrix variant's stock page opens from its Stock action; the matrix form has no per-location block. |
| REQ-8.13 | Done | `routes/stock.js` /adjust, `routes/products.js` and `matrices.js` (quantity on the forms), `modules.js` stock_adjustments | api/stock-adjustments "a change at one location moves that location and the total…"; "an adjustment that would go below zero is refused…"; "a missing reason, a zero or fractional change…"; "two adjustments taking the last units at the same time…"; "needs Stock adjustments; no existing role has it…"; ui/stock-adjustments "Adjust from the product page: too much is refused, then it saves…"; "the Adjust button shows only with Stock adjustments…"; api/stock-adjustments "a change that is not a number or a whole number as text…"; "a changed quantity is refused for everyone, the admin included…"; "an existing matrix variant keeps its quantity, the admin included…"; "staff tied to a location who see every location can't move another location's stock through the matrix form"; ui/stock-adjustments "the Adjust box offers a tied user only their own location…"; "matrix form: an existing variant's quantity is read-only with a Stock link…"; ui/stock-adjustments "edit form: Quantity is read-only; "Adjust stock" opens Adjust…" |
| REQ-8.14 | Done | `routes/reports.js` stockMovementReport, transferReport, location filter; `pages/Reports.jsx` | api/stock-reports "Inventory, Low stock and Out of stock read the picked location's quantities"; "filters by location, product, reason, user and date…"; "filters by From, To, status, user and date…"; "rights per report; staff tied to a location…"; api/stock-reports "for a Location Manager, Inventory, Low stock and Out of stock leave out cost, selling and value; the Price List is refused and not listed"; "the By list of someone tied to a location names only those who moved stock or made a transfer there"; ui/stock-by-location "Reports: the Stock movement report filters…" |
| REQ-8.15 | Done | `routes/transfers.js` (products then stock rows locked in id order) | api/transfers "two transfers of the last units at the same time…" |

## 9. Rule check and admin approval

| ID | Status | Where | Tests / gap |
|---|---|---|---|
| REQ-9.01 | Done | `rules.js` | api/tester-credit "a refused save changes nothing…" |
| REQ-9.02 | Done | `rules.js` | api/credit-limit "mode block: nobody can save it…" |
| REQ-9.03 | Done | `rules.js` | api/tester-credit "…the warning acknowledge is required…" |
| REQ-9.04 | Done | `rules.js` | ui/credit-limit "admin over the limit: 'Approve & continue' needs a reason…" |
| REQ-9.05 | Done | `rules.js`, `routes/invoices.js` | api/credit-limit "staff ask → admin approves → staff save that exact invoice once…"; api/tester-credit "forged, malformed and other-customer approval ids are refused" |
| REQ-9.06 | Done | `routes/ruleApprovals.js`, `SalesRules.jsx` | ui/tester-credit "the staff screen picks up the decision by itself (checks every 10 s)" |
| REQ-9.07 | Done | `rules.js` | api/tester-credit "the approval stays valid for the minutes set in Sales Rules" |
| REQ-9.08 | Done | `routes/settings.js` /sales-rules | api/credit-limit "Sales Rules: defaults, checks, only settings editors save" |
| REQ-9.09 | Done | `routes/reports.js` | api/credit-limit "Overrides report lists each invoice let through…" |
| REQ-9.10 | Done | `rules.js` | api/licences "credit limit and licence together: both listed…" |

## 10. Invoices: delete and cancel

Added on the owner's instruction of 2026-12-05. Tests are in `api/invoice-cancel.test.js` and `ui/invoice-cancel.ui.test.js` unless another file is named.

| ID | Status | Where | Tests / gap |
|---|---|---|---|
| REQ-10.01 | Done | `routes/invoices.js` DELETE /:id, `routes/productStock.js` refId | api/invoice-cancel "a paid invoice is deleted, puts no stock back and writes no movement"; api/locations "only a paid invoice can be deleted, and deleting it moves no stock"; api/location-manager "deleting an invoice made at another location is refused to tied staff"; ui/stock-by-location "a deleted paid invoice's sale reads as plain text in the product's history" |
| REQ-10.02 | Done | `routes/invoices.js` DELETE /:id | api/invoice-cancel "an unpaid or part-paid invoice is refused, inside the cancel window or not"; api/tester-clearance "walk-in: cannot delete while a cheque is pending; after it bounced it is unpaid, so still not"; api/tester-types "delete with a pending ACH…" |
| REQ-10.03 | Done | `routes/invoices.js` POST /:id/cancel, `routes/returns.js` | api/invoice-cancel "is refused after a payment, a pending cheque, a payment that was cancelled, credit used on it, or a return" (the paid invoice); returns: api/locations "a return goes back to the invoice's location…" |
| REQ-10.04 | Done | `routes/invoices.js` POST /:id/cancel, CANCEL_LEFT_SQL, `auth.js` noMoney | api/invoice-cancel "is refused once the invoice is more than 5 minutes old, and an edit does not start the clock again"; "is refused after a payment, a pending cheque, a payment that was cancelled, credit used on it, or a return"; "whoever may edit the invoice: not a role without Edit, not one locked out of it, never a Location Manager"; "staff tied to a location cancel an invoice sold there, not one sold elsewhere" |
| REQ-10.05 | Done | `routes/invoices.js` POST /:id/cancel, `stock.js` MOVE_REASONS / receiveLocation, `stockReasons.js` | api/invoice-cancel "puts every line back where it was sold, a matrix variant included, and takes it off what the customer owes"; "a second cancel, and two at once, put the stock back once"; "a product deleted since is skipped; the rest still goes back"; "at a turned-off location tied staff are refused and nothing changes; office staff put the stock at the default location"; ui/invoice-cancel "Invoices: Cancel invoice on a new unpaid invoice puts its stock back and leaves the row as Cancelled" (the history line) |
| REQ-10.06 | Done | `routes/invoices.js`, `routes/returns.js`, `balance.js` receiveCustomerPayment, `pdf.js`, `archive.js`, `migrate.js` cancelled_at, `pages/InvoiceView.jsx`, `components/CompactInvoicePrint.jsx` | api/invoice-cancel "can't be edited, paid, marked unpaid, returned, emailed, deleted or cancelled again, and its PDF says CANCELLED"; "stays in the invoice list as Cancelled, with its own filter, and out of the unpaid ones"; "removes a cancelled invoice after the retention window, with no email and no sales record; newer ones stay"; ui/invoice-cancel "the invoice page: Cancel invoice while the 5 minutes last, gone by itself when they end; a cancelled invoice offers nothing but print" |
| REQ-10.07 | Done | `rules.js`, `routes/customers.js` TOTALS_SQL, `routes/reports.js`, `balance.js` settle, `invoiceAccess.js` visibleStatuses, `migrate.js` sales record backfill | api/invoice-cancel "counts in no sales report, dashboard figure, unpaid list, statement or credit limit, and takes no payment on account"; "puts every line back where it was sold…" (balance and credit used) |
| REQ-10.08 | Done | `components/CancelInvoice.jsx`, `pages/Invoices.jsx`, `pages/InvoiceView.jsx`, `components/ui.jsx` ConfirmModal | ui/invoice-cancel "Invoices: Cancel invoice on a new unpaid invoice…"; "the invoice page: Cancel invoice while the 5 minutes last, gone by itself when they end…"; "no Cancel on an old or a paid invoice; Delete only on a paid one"; "a cancel the server refuses says why on screen, and the button goes". The new texts are English only, like the other actions on these two screens. |

## 11. Minimum selling price

| ID | Status | Where | Tests / gap |
|---|---|---|---|
| REQ-11.01 | Missing | | |
| REQ-11.02 | Missing | | |
| REQ-11.03 | Missing | | |
| REQ-11.04 | Missing | | |
| REQ-11.05 | Missing | | |
| REQ-11.06 | Missing | | |
| REQ-11.07 | Missing | | |
| REQ-11.08 | Missing | | |
| REQ-11.09 | Missing | | |
| REQ-11.10 | Missing | | |

## 12. Staff pay

| ID | Status | Where | Tests / gap |
|---|---|---|---|
| REQ-12.01 | Done | `migrate.js` (staff pay columns), `routes/expenseSetup.js` staff, `pages/Staff.jsx` | api/staff-pay "a staff member saved the old way is Weekly…"; "each pay type asks for its own amount"; "a changed pay type keeps the amounts of the other types"; "staff from before the change are Weekly with the salary they had"; ui/staff-pay "Staff form: an hourly staff member with a rate…" |
| REQ-12.02 | Done | `routes/expenseSetup.js` staff | api/staff-pay "pay type and amount are set with Staff edit, not with Staff view alone" |
| REQ-12.03 | Done | `routes/expenseSetup.js` staff, `pages/Staff.jsx` | api/staff-pay "preset hours need both times, a real clock time, and two different times…"; ui/staff-pay "Staff form: an hourly staff member with a rate, usual hours and their own break" |
| REQ-12.04 | Done | `staffPay.js` staffPaySettings, `routes/settings.js` /staff-pay, `components/StaffPay.jsx` | api/staff-pay "starts with daily marking off…"; "with daily marking off the day view is empty and nothing can be marked or paid out; pay is recorded by hand"; "saves only the fields sent…"; ui/staff-pay "Staff Hours says daily marking is off until Settings → Staff pay turns it on" |
| REQ-12.05 | Done | `routes/staffAttendance.js`, `pages/StaffAttendance.jsx` | api/staff-pay "Present fills in the preset hours; From and To can be changed; Absent clears them"; "without preset hours Present needs From and To"; "refuses a day that has not come…"; "the day view lists the hourly staff working that day…"; the "who may mark and pay out" tests (no right, view only, edit without Staff view, location-tied, Location Manager); ui/staff-pay "Staff Hours: Present fills in the usual hours…"; "a role that marks hours without Staff view…" |
| REQ-12.06 | Done | `staffPay.js` shiftMinutes | api/staff-pay "a shift whose To is earlier than its From ends the next day and belongs to the day it starts"; "the nights the clocks change count by the clock…" |
| REQ-12.07 | Done | `routes/staffAttendance.js` payout, `staffPay.js` payFor, `pages/StaffAttendance.jsx` | api/staff-pay "saves one paid salary expense for the staff member; the amount can be changed before saving"; "is refused when the hours no longer come to the total that was shown"; "a day paid out is not paid again and can no longer be changed"; "two pay-outs sent together pay the days once"; "deleting the pay-out expense frees its days…"; "edit with Staff view pays out, without any Expenses right"; ui/staff-pay "Pay out: the hours and total of the dates picked, a changed amount, then the day shows Paid" |
| REQ-12.08 | Done | `expenses.js` bookSalaries, salaryMonth | api/staff-pay "a monthly staff member gets one due entry for the month…"; "a cancelled month is not made again"; "someone starting or leaving within the month gets the whole month…"; "hourly staff get no automatic entry…"; '"Automatic salary entries" off stops the weekly and the monthly entry…'; "after a switch from Weekly to Monthly…"; api/expenses "a $700/week staff member…"; ui/staff-pay "Staff form: a monthly salary is due this month; the automatic entries can be switched off" |
| REQ-12.09 | Done | `staffPay.js` payFor | api/staff-pay "45 hours in a week at $20: 40 regular and 5 at 1.5 = $950.00"; "each week is counted on its own…"; "a week paid in two parts comes to the same as the week paid in one"; "days of the week outside the dates picked count towards the 40 hours"; "the threshold and the multiplier come from Settings…" |
| REQ-12.10 | Done | `staffPay.js` shiftMinutes | api/staff-pay "the break comes off only a shift longer than the hours set: 6 h keeps all, 6 h 01 loses 30 minutes"; "a staff member's own break length replaces the Settings' one; 0 takes nothing off" |
| REQ-12.11 | Done | `staffPay.js` shiftMinutes | api/staff-pay "rounding to 15 minutes…"; "rounding to 30 minutes…"; "a shift is rounded first, then the break is taken off" |

## 13. Pending payments and post-dated cheques

| ID | Status | Where | Tests / gap |
|---|---|---|---|
| REQ-13.01 | Done | `migrate.js` expenses.due_date, `routes/expenses.js`, `expenses.js`, `components/Expenses.jsx`, `pages/Expenses.jsx` | api/pending-payments "a not-paid expense keeps the due date typed, or its own date when none is typed…"; "paying an overdue expense later, with its date and method…"; "editing a not-paid expense moves its due date"; "salary and recurring entries made automatically are due on their own day"; "due entries from before the due date existed get their own date when the migration runs, once"; ui/pending-payments "Add Expense as Not paid asks for a due date…" |
| REQ-13.02 | Done | `routes/dashboard.js` overdueExpenses, `routes/expenses.js` ?overdue=1 and cards, `pages/Dashboard.jsx`, `pages/Expenses.jsx` | api/pending-payments "an expense is overdue from the day after its due date, by the store's day"; "overdue salaries count only for roles with Staff view"; ui/pending-payments "Pending tab: an expense past its due date reads overdue…"; "dashboard: Money waiting shows…overdue expenses are flagged" |
| REQ-13.03 | Done | `routes/vendors.js` statement pendingCheques, `vendorCheques.js` waitingCheques, `pages/VendorView.jsx`, `components/VendorCheques.jsx` | api/pending-payments "a cheque reduces what the vendor is owed at once and starts pending…"; "pending and deposited go either way, then cleared…" (off the tab once cleared); ui/pending-payments "Pay Vendor by cheque asks for the date on the cheque; the vendor Pending tab shows…" |
| REQ-13.04 | Done | `migrate.js` vendor_payments status / cheque_date, vendor_payment_status_log; `vendorCheques.js` setChequeStatus, takeBack; `balance.js` payVendor, unpayReceiving; `routes/vendorCheques.js`; `PayVendorModal.jsx`, `components/VendorCheques.jsx`, `pages/VendorCheques.jsx` | api/pending-payments "a bounce puts back exactly what the cheque paid on each receiving and removes the credit it left"; "a bounce leaves other payments on the same receiving alone"; "a bounce after its credit paid a later receiving…"; "cancelling a cheque entered by mistake…"; "pending and deposited go either way, then cleared…every step is logged"; "only an admin takes back a cheque that has cleared"; "the date of a change is a real day…"; "Mark Unpaid on a receiving cancels the cheque that paid it…"; "a cheque written from the receiving itself…"; "the Vendor Cheques list…"; ui/pending-payments "vendor Pending tab: Mark Deposited, then Mark Bounced…"; "Vendor Cheques: every vendor's cheques not cleared…" |
| REQ-13.05 | Done | `migrate.js` customer_payments status 'deposited'; `balance.js` WAITING_SQL, depositPayment, clearPayment; `routes/payments.js`; WAITING_SQL in `routes/invoices.js`, `customers.js`, `dashboard.js`, `reports.js`, `rules.js`, `archive.js`; `PaymentMethods.jsx`, `PaymentActions.jsx` | api/pending-payments "a deposited cheque keeps the invoice unpaid and the balance owed, and the change is logged with who and when"; "a deposited cheque that clears pays the invoice; one that bounces leaves it unpaid"; "a pending cheque may still clear without being marked deposited…"; "taking the deposit date off puts the cheque back to pending"; "Payment History: the status filter tells pending from deposited, and the Pending total counts both"; "a cheque that was pending with a deposit date before the status existed becomes Deposited, once"; every api/payment-clearance and api/tester-clearance test still passing; ui/pending-payments "a customer's cheque marked deposited reads Deposited…" |
| REQ-13.06 | Done | `reminders.js`, `routes/reminders.js`, `balance.js` chequeToDepositSql, `vendorCheques.js` chequesDue; `routes/payments.js` /pending?toDeposit=1, `routes/vendorCheques.js` ?due=1 | api/pending-payments "a customer's cheque is to deposit from the day written on it, for as long as it is still pending"; "our cheque to a vendor can be deposited from the day written on it until it clears or bounces"; "one cheque reads \"1 cheque\", in the company currency" |
| REQ-13.07 | Done | `components/Reminders.jsx`, `Layout.jsx`, `pages/Dashboard.jsx`, `routes/dashboard.js` reminders | api/pending-payments "reminders go to the admin and to roles with Payment clearance view, on the bell and the dashboard"; ui/pending-payments "dashboard and bell: cheques to deposit today and cheques vendors can bank…"; "without the rights: no Money waiting, no reminders, no bell…"; "phone width: the bell's list opens inside the screen…" |
| REQ-13.08 | Done | `routes/dashboard.js` money, `pages/Dashboard.jsx` | api/pending-payments "pending expenses, owed to vendors and customer cheques waiting follow each change"; "credit with a vendor comes off what that vendor is owed, never off another vendor"; "the totals show only with \"Money totals on the dashboard\"; salaries are in them only with Staff view"; "staff tied to a location get what their location owes vendors"; ui/pending-payments "dashboard: Money waiting shows…" |
| REQ-13.09 | Done | `routes/vendorCheques.js`, `routes/payments.js` (requirePerm payment_clearance), `vendorCheques.js` atLocationSql, `index.js` noMoney | api/pending-payments "the Vendor Cheques list needs Payment clearance view, a status change its edit"; "a customer's cheque is marked deposited only with Payment clearance edit"; "staff tied to a location follow and change only the cheques that paid their location's receivings"; "a Location Manager never sees or changes a cheque, whatever the role was given"; ui/pending-payments "Vendor Cheques with view only: the list, no buttons to change a status" |

## 14. Search-only invoices and customers for staff

| ID | Status | Where | Tests / gap |
|---|---|---|---|
| REQ-14.01 | Done | `modules.js` `full_lists`; `listSearch.js` seesFullLists; `routes/invoices.js`, `routes/customers.js` GET /, /options, /export; `routes/dashboard.js`; `pages/Invoices.jsx`, `pages/Customers.jsx`, `pages/ImportExport.jsx` | api/staff-search "\"See full invoice and customer lists\" is a view-only row…"; "every invoice is listed without a search, and a short search works"; "every customer is listed with Invoices Total, the count and Paid"; "with the right and without \"See past invoices\", locked invoices are listed as before"; "giving a role the right turns its lists on…"; "the customer export is refused without the right…"; "the dashboard's recent invoices are left out without the right…"; "staff tied to a location with the right see the full lists". ui/staff-search "Invoices as admin: the full list straight away…"; "Customers as admin: the full list with Invoices Total and Paid, and Export"; "a role given \"See full invoice and customer lists\" gets both lists like the admin" |
| REQ-14.02 | Done | `listSearch.js` mustSearchMore; `components/SearchFirst.jsx`; `pages/Invoices.jsx`, `pages/Customers.jsx`; `pages/InvoiceCreate.jsx` CustomerPicker | api/staff-search "the invoice list is empty with no search and with a short one…"; "the customer list is empty with no search and with a short one…"; "a page or a status tab asked for by hand gives nothing either"; "New Invoice's customer picker offers nobody before a search…"; "staff tied to a location are search-only like anyone else…"; "a Location Manager given Customers searches too…". ui/staff-search "Invoices as staff: a search bar and no list until five letters or digits are typed"; "Customers as staff: nothing listed before a search…"; "New Invoice as staff: the customer picker offers nobody before typing…" |
| REQ-14.03 | Done | `listSearch.js` MIN_SEARCH; `routes/invoices.js` GET /; `routes/customers.js` matchSql; `components/SearchFirst.jsx` | api/staff-search "an invoice by its number, the customer name, the address and the phone"; "a customer by name, company, address and phone"; "the number of one invoice finds that invoice only…"; "spaces and punctuation are not counted…"; "the search finds by phone and address for them as well". ui/staff-search "Invoices as staff: a search bar and no list until five letters or digits are typed"; "Customers as staff: nothing listed before a search…" (by address) |
| REQ-14.04 | Done | `migrate.js` `customers.phone_digits`, `invoices.customer_phone_digits` and their trigram indexes; `listSearch.js` phoneMatchSql | api/staff-search "\"+1 (555) 123-4567\", \"5551234567\" and \"15551234567\" find the same customer"; "and the same invoice"; "a phone saved with the country code and no formatting is found the same three ways"; "part of a number matches, with or without the country code in front…"; "the phone is kept as digits without the leading 1 of an 11-digit number"; "the digits are indexed…, and running the migration again changes nothing". ui/staff-search "Invoices as staff: a locked invoice is found by phone however it is typed…" |
| REQ-14.05 | Done | `routes/invoices.js` GET / (with `invoiceAccess.js`, unchanged); `pages/Invoices.jsx` | api/staff-search "a cashier without \"See past invoices\" gets no invoices before searching"; "a search shows the locked invoice as number and customer only, and they ask for access from there"; "the invoice they just made is found by search, open, and not listed without one"; "a locked invoice is matched by name, address and phone, never by an email the row does not show". ui/staff-search "Invoices as staff: a locked invoice is found by phone however it is typed, and access is asked for from the result" |
| REQ-14.06 | Done | `routes/customers.js` totalsFor (GET /, GET /:id/balance); `pages/Customers.jsx` list and UpdateBalanceModal | api/staff-search "leaves out Invoices Total, the invoice count and Paid, and keeps what the customer owes"; "the balance the Update Balance box reads leaves them out too"; "every customer is listed with Invoices Total, the count and Paid". ui/staff-search "Customers as staff: nothing listed before a search, then the match without Invoices Total and Paid" |

## 15. Stock count by location

| ID | Status | Where | Tests / gap |
|---|---|---|---|
| REQ-15.01 | Missing | | |
| REQ-15.02 | Missing | | |
| REQ-15.03 | Missing | | |
| REQ-15.04 | Missing | | |

## 16. Low stock per location

| ID | Status | Where | Tests / gap |
|---|---|---|---|
| REQ-16.01 | Missing | | |
| REQ-16.02 | Missing | | |
| REQ-16.03 | Missing | | |

## 17. Matrix prices on an invoice

| ID | Status | Where | Tests / gap |
|---|---|---|---|
| REQ-17.01 | Missing | | |
| REQ-17.02 | Missing | | |

## 18. Inventory page and two-step transfers

| ID | Status | Where | Tests / gap |
|---|---|---|---|
| REQ-18.01 | Missing | | |
| REQ-18.02 | Missing | | |
| REQ-18.03 | Missing | | |
| REQ-18.04 | Missing | | |
| REQ-18.05 | Missing | | |
| REQ-18.06 | Missing | | |
| REQ-18.07 | Missing | | |
| REQ-18.08 | Missing | | |
| REQ-18.09 | Missing | | |
| REQ-18.10 | Missing | | |
| REQ-18.11 | Missing | | |
| REQ-18.12 | Missing | | |

## 19. Customer balance email

| ID | Status | Where | Tests / gap |
|---|---|---|---|
| REQ-19.01 | Done | `balanceEmail.js` balanceEmailSettings, queue / compose, `routes/settings.js` /email, `routes/customers.js` balanceEmails, `migrate.js` customers.balance_emails, `pages/Settings.jsx` EmailSettings, `pages/Customers.jsx` | api/balance-email "is off until turned on: a new bill queues and sends nothing"; "the setting is read with Settings view and changed with Settings edit, never by staff tied to a location"; "a customer is opted out on their record by whoever may edit customers; a save without the field keeps it"; "an opted-out customer, one without an email and a walk-in get nothing"; "opted out, or the switch turned off, while an email waits: it is not sent"; ui/balance-email "Settings → Email: the switch starts off, says the emails go to customers, and turns on and off"; "Settings → Email: staff who may only view settings see the switch but cannot change it"; "customer form: balance emails are on for a new customer, and one customer is opted out and back in" |
| REQ-19.02 | Done | `balanceEmail.js` queueBalanceEmail, sendDueBalanceEmails, startBalanceEmailJob, `index.js`, `config.js` balanceEmailDelaySeconds, `migrate.js` customer_balance_emails, `routes/invoices.js` (create, edit) | api/balance-email "a bill fixed within the delay sends one email with the fixed amount, after the delay from the fix"; "changes that keep coming do not put the email off for ever"; "a bill and a payment within the delay read as one email, in the order they happened"; "a mistake undone within the delay sends nothing: a bill cancelled, a payment cancelled"; "a failed send is tried again later and goes once; the log names no customer address"; "three failed tries and it is given up: never sent later"; "a change while a send is failing: its lines join the next email"; "a send cut off by a server stop is not sent again"; "two senders at once on the same due emails: each goes once"; "a problem in the email queue never stops the sale from saving"; "the migration runs again over waiting and sent emails and keeps them"; "an invoice waiting for approval sends nothing and counts nowhere until it is approved" |
| REQ-19.03 | Done | `balanceEmail.js` compose, customerAccount | api/balance-email "no old balance: today's bill only, from the company, with no invoice number, product or PDF"; "an old balance owed: today's bill and the total owed"; "paid at once: the total, marked Paid, and nothing else, by cash or by a cheque still to clear"; "part paid at once, or part covered by credit: today's bill and what is still owed"; "an edit after the email went: the new amount; an edit that leaves the total alone says nothing"; "an invoice moved to another customer: cancelled for the one, a new bill for the other" |
| REQ-19.04 | Done | `routes/invoices.js` (cancel), `routes/returns.js`, `balanceEmail.js` compose | api/balance-email "an invoice cancelled after its email: the bill cancelled and what is owed now"; "a credit note: the credit and the new amount owed, or the credit balance it leaves"; "a refund paid back: the refund, and the part of a return that came off an unpaid bill" |
| REQ-19.05 | Done | `routes/customers.js` (payments), `routes/invoices.js` (payment on an invoice, Mark Unpaid), `routes/payments.js` tellCustomer (bounce, cancel), `balanceEmail.js` compose | api/balance-email "a payment recorded on the account or on an invoice: the payment and the balance owed"; "a cheque counts as received while it waits to clear; clearing it sends nothing more"; "a bounced cheque: “Payment of $X returned. Balance owed $Y.”, with the bounce charge when one is added"; "a bill paid by a cheque that bounces: the customer owes it again"; "a payment cancelled, or an invoice marked unpaid, after its email: the payment reversed and the balance owed" |
| REQ-19.06 | Done | `config.js` customerEmailTo (CUSTOMER_EMAIL_TO), `balanceEmail.js` compose / send, `routes/settings.js` testAddress, `pages/Settings.jsx` | api/balance-email "every customer email goes to the test address; the customer's own stays in the stored row only"; ui/balance-email "Settings → Email: the switch starts off, says the emails go to customers, and turns on and off". The live site keeps the switch off until the owner's go. |

## Differences from the plan's wording

- Credit, licence and approval settings are one `sales_rules` settings key rather than three.
- The approval request route is `POST /api/invoices/rule-approvals`.
- Quotation expiry runs every 5 minutes, not daily.
- Settings is one page of cards rather than tabs.
- Pending cheques always count as unpaid for the credit limit; there is no switch for it.
- "Continued on next page…" is on the PDF only. A browser print cannot tell which page is the last, so it numbers every page instead (Chrome; Firefox and Safari leave the number out).
- The Ship To box gains a "From: location" line instead of a separate Location box, and only once the business has more than one location.
