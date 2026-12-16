# Requirements

Source: the feature plan agreed with the client on 29 November 2026 (eight modules plus a shared rule check), and the client's later instructions noted in the change log. Each requirement has an ID used in [TRACEABILITY.md](TRACEABILITY.md), in tests and in change notes. Priority: **M** must, **S** should, **C** could.

When a requirement changes, edit it here, add a line to the change log at the bottom, and update the traceability row in the same pull request.

## Non-functional

| ID | Requirement | Pri |
|---|---|---|
| NFR-01 | Interface in English and French. Every label, message and print text exists in both. | M |
| NFR-02 | Money in `$` with two decimals. Stored as `numeric(14,2)`. | M |
| NFR-03 | The store's day (server time zone) decides "today", due dates, salary weeks and report ranges. | M |
| NFR-04 | Every date field uses the shared date picker: pick from the calendar or type the date. | M |
| NFR-05 | Every write that touches money or stock runs in one database transaction with row locks; two users at once can't double-pay, double-convert or push stock below zero. | M |
| NFR-06 | Permissions are checked on the server for every route. New permissions are off for existing roles; the admin has all of them. | M |
| NFR-07 | Schema changes are idempotent migrations that are safe to run again on an existing database. | M |
| NFR-08 | Prints and PDFs on A4; screen print and PDF show the same pages. | M |
| NFR-09 | Works in current Chrome, Edge, Safari and Firefox, on desktop, tablet and phone width (390 px). | S |

## 1. Payment clearance

| ID | Requirement | Pri |
|---|---|---|
| REQ-1.01 | A cheque or wire is saved as **Pending**. The invoice stays unpaid and the customer still owes the amount until someone marks it **Cleared**. | M |
| REQ-1.02 | Payment statuses: pending, cleared, bounced, cancelled. Payments made before this change count as cleared. | M |
| REQ-1.03 | A cheque taken to the bank is marked Deposited with the date, shown as "Deposited (deposited 02 Dec 2026)". It still counts as unpaid until it clears (REQ-13.05). | C |
| REQ-1.04 | Settings → Payments chooses which methods wait for clearing (default Check and Wire; ACH added for this client). Cash, card and Zelle clear at once unless ticked. | M |
| REQ-1.05 | The system records which invoices each payment paid and every status change, with who and when. | M |
| REQ-1.06 | Mark Cleared pays the invoice the payment was taken against first, then the oldest open invoices, then customer credit. The 48-hour archive window starts only now. | M |
| REQ-1.07 | Only the admin can bounce a payment that was already cleared. The money comes back off each invoice; for an invoice already archived, or money that went to credit, the customer's balance goes up by an adjustment. | M |
| REQ-1.08 | Cancel a payment entered by mistake. | M |
| REQ-1.09 | Mark Bounced can add a bounce charge to the customer. | S |
| REQ-1.10 | Invoice badges: "Cheque pending $1,250.00 (#1049)" in amber; "Cheque bounced #1049" in red for 30 days. | M |
| REQ-1.11 | Invoice list tab "Has pending payment". | M |
| REQ-1.12 | The invoice page lists its payments with Mark Cleared / Mark Bounced. | M |
| REQ-1.13 | The printed invoice lists pending payments; Balance Due stays the full unpaid amount. | M |
| REQ-1.14 | Pending Payments screen: filters (method, customer, dates, older than N days), clear or bounce one, clear many at once with one date, total at the top. | M |
| REQ-1.15 | Dashboard card "Pending cheques: 7 · $9,430". | S |
| REQ-1.16 | Payment History shows status, filters by it, and splits totals Cleared / Pending / Bounced. | M |
| REQ-1.17 | Reports: Unpaid shows pending clearance; Sales splits collected and pending; new Cheque register (view and email). | M |
| REQ-1.18 | Permission `payment_clearance` (view, edit). | M |
| REQ-1.19 | Vendor cheques with the same statuses. Confirmed by the client on 7–8 December and built as REQ-13.04. | C |
| REQ-1.20 | Cash payments are paid at once, as before. | M |
| REQ-1.21 | $600 cash + $400 cheque pending on a $1,000 invoice → Partial, $400 due, "Cheque pending $400". | M |
| REQ-1.22 | A pending cheque marked Bounced leaves the invoice unpaid with the bounced badge. | M |

## 2. Expenses and staff salaries

| ID | Requirement | Pri |
|---|---|---|
| REQ-2.01 | Expense categories, each Fixed or Variable; starting list seeded; Salaries is built in and can't be deleted or turned off. | M |
| REQ-2.02 | Add, edit, delete expenses: number (EXP_000001), category, title, payee, amount, date, paid or due, method and its reference. | M |
| REQ-2.03 | A receipt photo or PDF per expense, shown in the list. | S |
| REQ-2.04 | Expenses list: Due / Paid / All, filters, totals, cards (this week, this month, fixed, variable, due now). | M |
| REQ-2.05 | Pay one due expense, or many at once (e.g. every salary this week in cash). | M |
| REQ-2.06 | Every active staff member gets one Due salary entry per week, never two, however often the job runs. | M |
| REQ-2.07 | No salary before a staff member starts, after they leave, while inactive or at $0. Someone leaving mid-week gets that week. | M |
| REQ-2.08 | Recurring expenses (weekly, monthly, yearly) make one Due entry per period, from their start date until their end date. | M |
| REQ-2.09 | Settings → Expenses: the day the salary week starts and the pay day. | M |
| REQ-2.10 | Reports: Expenses (by category, fixed / variable, by method), Salaries (per staff per week), Profit snapshot (owner only). | M |
| REQ-2.11 | Permissions `expenses`, `staff`, `report_expenses`. Salary amounts only for roles with Staff view. | M |
| REQ-2.12 | Location on expenses, staff and recurring expenses, with a filter. *Needs module 8.* | S |
| REQ-2.13 | A $700 salary paid in cash shows in the Expense report under Fixed / Salaries / Cash. | M |

## 3. Customer credit limit

| ID | Requirement | Pri |
|---|---|---|
| REQ-3.01 | Per customer: no limit, a maximum number of unpaid invoices, or a maximum amount owed. | M |
| REQ-3.02 | Count limit N: the (N+1)th open invoice is refused. | M |
| REQ-3.03 | Amount limit: owed + this invoice exactly at the limit passes; one cent over is refused. | M |
| REQ-3.04 | Invoices with only a pending cheque still count as unpaid; clearing frees the limit at once. | M |
| REQ-3.05 | Walk-in sales and customers without a limit are not checked. | M |
| REQ-3.06 | Checked on new invoices, on edits that raise what is owed, and on quotation convert. | M |
| REQ-3.07 | On a new quotation the limit only warns. | M |
| REQ-3.08 | "Credit used" bar on the invoice screen and the customer page. | M |
| REQ-3.09 | Popup with the numbers, View open invoices, Request admin approval (staff) or Approve & continue (admin). | M |
| REQ-3.10 | Customer form: limit type and value. | M |
| REQ-3.11 | Customer list: "Credit used %" column and an "Over / near limit (≥ 90%)" filter. | S |
| REQ-3.12 | Permission `customer_credit_limit` (edit) to set limits. | M |
| REQ-3.13 | Warn mode: anyone may continue after confirming; the override is logged. | M |

## 4. Customer licences

| ID | Requirement | Pri |
|---|---|---|
| REQ-4.01 | Licence types, each linked to the product categories that need it. | M |
| REQ-4.02 | Any number of licence rows per customer: type, number, expiry. | M |
| REQ-4.03 | Selling a licensed category without that licence is refused; unlicensed items pass. | M |
| REQ-4.04 | An expired licence is refused and the message says expired; the invoice date counts. | M |
| REQ-4.05 | A category linked to several licence types needs all of them. | M |
| REQ-4.06 | A walk-in buying a licensed item counts as having no licence. | M |
| REQ-4.07 | Editing an invoice checks only lines that were added. | M |
| REQ-4.08 | Popup lists the lines and offers "Remove these lines". | M |
| REQ-4.09 | Licence chips: Valid / Expires in N days / Expired. | M |
| REQ-4.10 | Dashboard card for licences running out; a note on the invoice screen when the customer is picked. | S |
| REQ-4.11 | Settings → Licence Types with a searchable category checklist; Categories shows "Requires: …". | M |
| REQ-4.12 | The admin can add a new licence type from the customer form. | C |
| REQ-4.13 | Licence columns in customer import / export. *Later phase.* | C |
| REQ-4.14 | Permission `customer_licences` (view, edit). | M |
| REQ-4.15 | Warn mode: anyone may continue after confirming; logged. | M |
| REQ-4.16 | Day-one licence types and their categories. *Open question 8.* | M |

## 5. Invoice watermark

| ID | Requirement | Pri |
|---|---|---|
| REQ-5.01 | Watermark settings: on/off, text or image, opacity 3–30 % (default 8 %), size, angle 0 / −35 / −45, colour, which documents. | M |
| REQ-5.02 | Upload a PNG or JPG as the watermark image. | M |
| REQ-5.03 | Live A4 preview in Settings. | S |
| REQ-5.04 | Browser print: on every page, behind the content. | M |
| REQ-5.05 | PDF: on every page. | M |
| REQ-5.06 | An image watermark is centred. | M |
| REQ-5.07 | Turning it off removes it from print and PDF. | M |

## 6. Quotations

| ID | Requirement | Pri |
|---|---|---|
| REQ-6.01 | Quotations numbered QUO_000001; settings for prefix, validity, default terms, convert when only sent. | M |
| REQ-6.02 | A quotation never changes stock, balances, sales or payments. | M |
| REQ-6.03 | Same price rules as invoices; stock shown for information only. | M |
| REQ-6.04 | Draft → Sent → Approved / Rejected; locked once approved; can be duplicated. | M |
| REQ-6.05 | Past its valid-until date a quotation expires; the admin can extend it. | M |
| REQ-6.06 | Only approved quotations convert (also sent ones when the setting allows). | M |
| REQ-6.07 | Convert opens New Invoice pre-filled; quoted prices are kept; stock is taken once; one quotation makes one invoice. | M |
| REQ-6.08 | Convert takes stock from a chosen location. *Needs module 8.* | M |
| REQ-6.09 | Quotations list with status and date filters; sidebar entry. | M |
| REQ-6.10 | Print / PDF titled QUOTATION with valid-until and terms, no balance; watermark when enabled for quotations. | M |
| REQ-6.11 | Emailing a draft marks it Sent. | M |
| REQ-6.12 | Permissions `quotations` and `quotation_convert`. | M |
| REQ-6.13 | A decided quotation leaves the Quotations page: a rejected one is deleted at once; an approved one is deleted when its invoice is saved, and the invoice keeps the quotation number. | M |

## 7. Compact wholesale print

| ID | Requirement | Pri |
|---|---|---|
| REQ-7.01 | 30 lines fit on one A4 page with the totals. | M |
| REQ-7.02 | 100 lines take at most 3 pages; the column header repeats; totals only on the last page. | M |
| REQ-7.03 | Long names stay on one line, cut with "…", unless "wrap names" is on. | M |
| REQ-7.04 | Disc and Tax columns only when a line has one. | S |
| REQ-7.05 | Browser print and PDF match. | M |
| REQ-7.06 | "Page x of N" and "Continued on next page…" on every page. | S |
| REQ-7.07 | Totals show Paid (cleared), Pending clearance and Balance Due, plus total items and quantity. | M |
| REQ-7.08 | Settings: compact or classic layout, wrap names, category / brand under the name. | M |
| REQ-7.09 | Quotations use the compact layout. | M |
| REQ-7.10 | Ship To / Location block. *Needs module 8.* | S |
| REQ-7.11 | Total items, notes, terms and the money block sit at the foot of the last page, even with one line. | M |

## 8. Multi-location inventory

| ID | Requirement | Pri |
|---|---|---|
| REQ-8.01 | Locations (warehouses and shops) with a full details form; one default location. | M |
| REQ-8.02 | Stock kept per location; the product total is the sum. | M |
| REQ-8.03 | Existing stock moves to "Main Location" once; totals are unchanged. | M |
| REQ-8.04 | Every stock change is recorded (product, location, +/−, balance, reason, reference, user, time). | M |
| REQ-8.05 | Invoices take stock from their location; staff tied to a location sell from it; oversell setting applies to sales only. | M |
| REQ-8.06 | Returns, receivings and purchase orders name their location. | M |
| REQ-8.07 | Transfers between any two locations: add by search, barcode, category, brand or matrix grid; never below zero; slip print / PDF. | M |
| REQ-8.08 | The admin can cancel a transfer while the stock is still at the destination. | M |
| REQ-8.09 | Transfer history with filters; detail view; who and when. | M |
| REQ-8.10 | Location Manager role: sees and transfers only their own location's stock; no billing. One exception: New Transfer shows what the other end of the transfer holds. | M |
| REQ-8.11 | Stock by Location grid with low-stock and refill filters, Transfer from a row, Excel export. | M |
| REQ-8.12 | Product page: stock per location and movement history. | S |
| REQ-8.13 | Stock adjustments by the admin, with a reason (since REQ-15: the new count is typed, with a reason and a note). | M |
| REQ-8.14 | Reports: location filter on inventory reports; Stock movement and Transfer reports. | M |
| REQ-8.15 | Two transfers of the last units at the same time can't take stock below zero. | M |

## 9. Rule check and admin approval

| ID | Requirement | Pri |
|---|---|---|
| REQ-9.01 | Credit and licence checks run before anything is saved; a refusal saves nothing. | M |
| REQ-9.02 | Block mode refuses everyone, the admin too. | M |
| REQ-9.03 | Warn mode needs the user to confirm. | M |
| REQ-9.04 | Approval mode: the admin approves with a reason. | M |
| REQ-9.05 | Staff ask for approval; it is valid for that exact invoice, customer and requester, once, until it expires. | M |
| REQ-9.06 | The admin approves or declines with a note; the staff screen picks up the answer by itself. | M |
| REQ-9.07 | Approvals last a set number of minutes (default 60). | M |
| REQ-9.08 | Settings → Sales Rules for both rules, expiry warning days and approval minutes. | M |
| REQ-9.09 | Overrides report: every invoice let through, by whom and why. | M |
| REQ-9.10 | Credit and licence problems together show in one popup and need one approval. | M |

## 10. Invoices: delete and cancel

| ID | Requirement | Pri |
|---|---|---|
| REQ-10.01 | Only an invoice paid in full can be deleted. Deleting it puts no stock back (the goods were sold), as the automatic archive does; its sale stays in the reports. | M |
| REQ-10.02 | An unpaid or part-paid invoice can't be deleted. It is cancelled within its 5 minutes, or corrected with a return. | M |
| REQ-10.03 | A paid invoice can never be cancelled. It is corrected with a return, by quantity and price, which puts the returned quantity back. | M |
| REQ-10.04 | Cancel undoes an invoice made by mistake: for 5 minutes after it was created (the server's clock; an edit does not start the time again), while nothing has been paid or recorded as a payment on it and it has no return. Whoever may edit the invoice may cancel it. | M |
| REQ-10.05 | Cancelling puts the full quantity of every line back at the invoice's location, recorded as "Invoice cancelled" with the invoice as the reference, in one transaction and only once. | M |
| REQ-10.06 | A cancelled invoice stays listed as Cancelled, with its own filter, and its page, print and PDF say CANCELLED. It can't be edited, paid, returned, emailed, deleted or cancelled again. | M |
| REQ-10.07 | A cancelled invoice counts nowhere: not in sales reports, dashboard figures, unpaid lists, the customer's balance and statement, or credit used. | M |
| REQ-10.08 | Screens: "Cancel invoice" on the invoice and in the list only while it can still be cancelled, with a warning that the stock goes back and it can't be undone; it leaves by itself when the 5 minutes end. Delete only on paid invoices. A refusal from the server is shown. | M |

Acceptance:

- A $60 unpaid invoice for a customer with a $100 limit, made 1 minute ago at Warehouse 1: Cancel puts every line back at Warehouse 1, the customer owes $0 and uses 0 % of the limit, today's sales drop by $60, and the invoice reads Cancelled.
- The same invoice 5 minutes and 1 second after it was made: refused with "This invoice is more than 5 minutes old: record a return instead."
- An invoice with $5 paid in cash, with a cheque pending, or with a return: Cancel is refused and says which.
- Two people cancel the same invoice at the same moment: one succeeds, the stock goes back once.
- Delete on an unpaid or part-paid invoice: refused with "Only a paid invoice can be deleted. Cancel it within 5 minutes of creating it, or record a return."
- Delete on a paid invoice: the invoice goes, no stock moves, and no stock movement is written.

## 11. Minimum selling price

Source: client feedback point 1 (answers of 7 December 2026, 1a–1i).

| ID | Requirement | Pri |
|---|---|---|
| REQ-11.01 | The admin sets a margin % per category in the app. A product's minimum selling price is its cost + that %. A category with no margin, or a product with no category, has the cost as its minimum. | M |
| REQ-11.02 | Permission `sell_below_minimum` ("Sell below minimum price"). Off for every existing role. | M |
| REQ-11.03 | An invoice line priced below the minimum, by someone without the permission, can't be saved as an ordinary invoice. The screen warns "Below minimum price, needs approval" and offers two ways on: approval on the spot, or saving it as Pending approval. | M |
| REQ-11.04 | On the spot: a person with the permission (or the admin) signs in on the same screen with their login or approval PIN and types a note; the invoice saves at once and records who approved it. | M |
| REQ-11.05 | Later: the invoice is saved as **Pending approval** with the staff member's note and appears on the approver's Pending approvals list. Approve (with a note) turns it into an ordinary invoice; Reject (with a note) undoes it. Until approved it takes no payment, adds nothing to what the customer owes and counts in no sales figure. | M |
| REQ-11.06 | Staff without the cost right see only the warning: the cost and the minimum are never sent to their screen. | M |
| REQ-11.07 | Anyone with the permission, and the admin, may save below the minimum without asking, but must type a note. Every sale below the minimum is logged (who, when, line, price, minimum, note) and shows in the Sales rule overrides report. | M |
| REQ-11.08 | Quotations follow the same rule: a quotation line below the minimum needs the permission and a note, an approval on the spot, or Pending approval. | M |
| REQ-11.09 | The product form shows a yellow warning beside any price level below the minimum. It still saves. | M |
| REQ-11.10 | Permission `product_cost` ("See cost prices"): cost, minimum and cost values are shown only with it, on products, purchase orders, receivings, vendor balances, stock values and the product export. Off for every existing role: the owner ticks it for the roles that need it. Vendor money (Vendor Cheques, the vendor reminder, Owed to vendors) needs it too. | M |

## 12. Staff pay

Source: client feedback point 2 (2a–2j).

| ID | Requirement | Pri |
|---|---|---|
| REQ-12.01 | Each staff member has a pay type, Hourly, Weekly or Monthly, and their own amount: hourly rate, weekly salary or monthly salary. Existing staff are Weekly with their current salary. | M |
| REQ-12.02 | Pay type and amount are set by the admin or a role with Staff edit. | M |
| REQ-12.03 | An hourly staff member can have preset daily hours (e.g. 09:00–17:00). | M |
| REQ-12.04 | Settings → Staff pay: "Daily marking" on or off (off by default). Off: pay is recorded by hand as an expense. | M |
| REQ-12.05 | With daily marking on, a person with permission `staff_attendance` edit (or the admin) marks each day: Present fills in the preset hours; From and To can be changed; Absent clears the day. | M |
| REQ-12.06 | A shift whose To is earlier than its From ends the next day. | M |
| REQ-12.07 | Pay out: pick From–To dates; the app adds up the marked hours × rate (with overtime, breaks and rounding) and shows the total, which can be changed before it is saved as one salary expense for that staff member. A day already paid out can't be paid again. Paying out needs `staff_attendance` edit and Staff view. | M |
| REQ-12.08 | Weekly staff get a salary entry each week as today; Monthly staff get one each month. A switch per staff member ("Automatic salary entries", on by default) stops them. | M |
| REQ-12.09 | Overtime (Settings): weekly hours before overtime starts and the multiplier. Hours over the threshold within a week are paid at rate × multiplier. | M |
| REQ-12.10 | Breaks (Settings): on or off; deduct N minutes from a shift longer than H hours; a staff member can have their own break length. | M |
| REQ-12.11 | Rounding (Settings): off (default), nearest 15 or nearest 30 minutes, applied to each shift. | M |

## 13. Pending payments and post-dated cheques

Source: client feedback point 3 (3a–3f).

| ID | Requirement | Pri |
|---|---|---|
| REQ-13.01 | An expense can be saved as Not paid with a due date. Not paid expenses show in a Pending tab and are marked paid later with the date and method. | M |
| REQ-13.02 | Overdue expenses (due date before today, not paid) show on the dashboard. | M |
| REQ-13.03 | A vendor's Pending tab lists their unpaid and part-paid bills and our cheques to them that have not cleared. | M |
| REQ-13.04 | A cheque to a vendor carries a cheque date and a status: Pending, Deposited, Cleared or Bounced, each change with its date and who made it. A bounced cheque puts its amount back as owed to the vendor. | M |
| REQ-13.05 | Customer cheques get the same statuses: Pending, then Deposited, then Cleared or Bounced. A deposited cheque still counts as not yet paid. Bounced puts the amount back as owed (as REQ-1.07). | M |
| REQ-13.06 | Reminders: "N cheques to deposit today ($X)" for customer cheques dated today or earlier and still Pending; "N cheques ($X) can be deposited today" for our cheques to vendors dated today or earlier and not cleared. | M |
| REQ-13.07 | The reminders show on the dashboard and as a count on a bell in the top bar, for the admin and roles with Payment clearance view. | M |
| REQ-13.08 | Dashboard totals: pending expenses, amount owed to vendors, customer cheques waiting. Only the admin and roles with permission `dashboard_money` see them. | M |
| REQ-13.09 | Cheque statuses are changed by the admin or a role with Payment clearance edit, for customer and vendor cheques alike. | M |

## 14. Search-only invoices and customers for staff

Source: client feedback points 4 and 5 (4a–4c, 5a).

| ID | Requirement | Pri |
|---|---|---|
| REQ-14.01 | Permission `full_lists` ("See full invoice and customer lists"). The admin and roles with it see both lists as today. Off for every existing role. | M |
| REQ-14.02 | Without it, the Invoices and Customers pages show a search bar and no list until something is searched. | M |
| REQ-14.03 | The search matches customer phone, name, address and invoice number, and shows results from 5 letters or digits typed (spaces and punctuation are not counted), as a list below the bar. | M |
| REQ-14.04 | Phone search ignores spaces, brackets, dashes, dots and a leading +1 / 1: "+1 (555) 123-4567", "5551234567" and "15551234567" find the same customer. | M |
| REQ-14.05 | Locked invoices (those the staff member can't open without approval) appear only through the search; from there they ask for access as today. | M |
| REQ-14.06 | For staff without `full_lists` the Customers list leaves out the Invoices Total and Paid columns, on screen and in what the server sends. | M |

## 15. Stock count by location

Source: client feedback point 6 (6a–6d) and 10e.

| ID | Requirement | Pri |
|---|---|---|
| REQ-15.01 | Stock by Location: type the new count for a product at a location; the screen shows the difference before saving. | M |
| REQ-15.02 | The reason comes from a list the admin edits in Settings (starting list: Count correction, Damaged, Expired, Theft, Other). "Other" needs a note; every count that changes the stock needs a reason and a note. | M |
| REQ-15.03 | Several products can be scanned or picked into one list and saved together with one Save (a stock take), in one transaction. | M |
| REQ-15.04 | Only the admin or a role with Stock adjustments create may do it; staff tied to a location count only their own location. | M |

## 16. Low stock per location

Source: client feedback point 7 (7a–7b).

| ID | Requirement | Pri |
|---|---|---|
| REQ-16.01 | A product is low when it is low at any location (at or under that location's alert level, else the product's). | M |
| REQ-16.02 | Low-stock lists (the purchase order picker, the Low stock report and the dashboard) show one column per location plus the total. | M |
| REQ-16.03 | On a purchase order, "Fill up to alert level" fills for the order's deliver-to location. | M |

## 17. Matrix prices on an invoice

Source: client feedback point 8 (8a–8b).

| ID | Requirement | Pri |
|---|---|---|
| REQ-17.01 | Changing the price of one flavour of a matrix on an invoice offers "Set price for all?". Ticked: every line of that matrix on the invoice takes the price; not ticked: only that line. Product prices don't change. | M |
| REQ-17.02 | When a different flavour of that matrix is added afterwards, the screen asks "Use the price set for this matrix?". Adding more of the same product doesn't ask. | M |

## 18. Inventory page and two-step transfers

Source: client feedback point 10 (10a–10k).

| ID | Requirement | Pri |
|---|---|---|
| REQ-18.01 | An Inventory item in the left menu, for the admin and roles with permission `inventory` view. | M |
| REQ-18.02 | One card per location (plus All locations): number of products, total units, retail value (qty × selling price) and, with the cost right, cost value (qty × cost). Staff tied to a location see only their location's card. | M |
| REQ-18.03 | A card opens its goods list, with filters: low or out of stock; sort by highest qty or highest value; category, brand or matrix; search by name or SKU, or scan a barcode. | M |
| REQ-18.04 | From the list: change the qty (REQ-15 rules: right, reason and note), change the price (needs Products edit), and a transfer icon that opens a popup to pick a location and qty. | M |
| REQ-18.05 | A location is Selling (store) or Warehouse. The admin chooses whether a warehouse may sell. | M |
| REQ-18.06 | Settings → Inventory "Prices per location", off by default. On: a selling location may have its own price for a product (each price level), falling back to the product price. Invoices and quotations use the price of the location they sell from. Editing a price in a location's goods list edits the price that applies there. | M |
| REQ-18.07 | Settings → Inventory "Transfers need Dispatched / Received", off by default. Off: transfers move stock at once, as today. | M |
| REQ-18.08 | On: a transfer is built like a cart (many products and quantities), saved as a draft or straight away Dispatched. Dispatched takes the stock off the sender and notifies the receiving location. | M |
| REQ-18.09 | The receiver checks the goods against the list and marks it Received with the qty that arrived per line; the stock arrives at the receiver. | M |
| REQ-18.10 | A short receipt needs a note and is flagged as a discrepancy. The admin resolves it by sending the missing qty back to the sender or writing it off, with a note. | M |
| REQ-18.11 | After dispatch and before receipt only the admin can cancel, with a note; the stock goes back to the sender. | M |
| REQ-18.12 | Goods in transit show on the transfer and in the stock history; they count at neither location until received. | M |

## 19. Customer balance email

Source: client feedback point 11 (11a–11f).

| ID | Requirement | Pri |
|---|---|---|
| REQ-19.01 | Settings → Email "Send customers their balance by email", off by default; a customer can be opted out on their record. Customers without an email are skipped. | M |
| REQ-19.02 | After an invoice is saved the customer gets an email after a short delay; a change within that delay sends one email, not two. | M |
| REQ-19.03 | The email shows amounts only: today's bill, the total owed, a credit balance or a refund. Never an invoice number, products or a PDF. Old balance owed: today's bill and the total owed. No old balance: today's bill. Paid at once: the total, marked Paid. | M |
| REQ-19.04 | Also sent when the balance changes otherwise: an invoice cancelled, a credit note or return, a refund paid back. | M |
| REQ-19.05 | Payments: "Payment received $X. Balance owed $Y."; a bounced cheque: "Payment of $X returned. Balance owed $Y." | M |
| REQ-19.06 | A server setting can send every customer email to one test address instead (demo and staging). Real customer emails on the live site start only on the owner's go. | M |
| REQ-19.07 | Settings → Email chooses what the email sends: the balance only (amounts, as REQ-19.03; the default) or the whole invoice or quote: each new bill's invoice number and PDF with the balance, and a new quotation for the customer with its PDF. Asked for by the client on 11 Dec. | M |
| REQ-19.08 | The wait before sending is a setting: right away, 30 seconds, or 1 to 60 minutes; without it the server's default applies. | M |
| REQ-19.09 | Settings → Email lists the last 50 customer emails: waiting, sent, not sent or failed, with the customer, the address, the time and the reason. | M |
| REQ-19.10 | Saving an invoice (or a quotation, when whole documents are sent) for a customer who will get no email says so: no email address, or turned off for automatic emails. | M |
| REQ-19.11 | The account emails go from can be a Gmail address and app password saved in Settings → Email: the login is checked with Gmail before it is saved, the password is kept encrypted and never shown, a test email can be sent, and removing it falls back to the server's own account. | M |
| REQ-19.12 | The Email button on an invoice or a quotation follows "What the email sends": with Balance only it emails what the customer owes, with no PDF, to the address typed in; a sale or quotation with no customer account still sends its PDF. Asked for by the client on 15 Dec. | M |

## 20. Client changes of 15 December

| ID | Requirement | Priority |
|---|---|---|
| REQ-20.01 | Every screen, PDF, email, report and message says "check", not "cheque" (US spelling). Stored values, links and the French texts stay as they are. | M |
| REQ-20.02 | The browser offers nothing saved on a bill or a quotation (customer name, phone, address, email, notes) or on the login page (email and password); "Remember me" starts unticked, so a login lasts the working day unless ticked. | M |

## 21. Customer Messages

Asked for by the client on 17 December: "Send Email / messages to all customers or selected customers", with the choice of "unpaid balance as of date" or a message that it has "been long time since purchased with us".

| ID | Requirement | Priority |
|---|---|---|
| REQ-21.01 | A Customer Messages page sends an email to every customer the message applies to, or only to the customers ticked. Each customer gets their own email. | M |
| REQ-21.02 | "Unpaid balance": each customer's amount still unpaid on bills dated up to a chosen day (today by default, never later), counted as the balance email counts it (checks waiting to clear count as paid). A customer who owes nothing on those bills does not get it. | M |
| REQ-21.03 | "It's been a while": customers whose last bill is older than the days chosen (30, 60, 90, 180 or 365) get it, with the day of that bill. Customers who bought since, or never bought, do not. | M |
| REQ-21.04 | The subject and the text can be changed before sending; {name}, {company}, {balance}, {date} and {last_purchase} are filled in for each customer. An unknown placeholder is refused, and an unpaid balance message must keep {balance}. A preview shows what the first customer gets. | M |
| REQ-21.05 | A customer with no email address, or turned off for emails on their record, gets nothing, and the page says why. The emails go out a few at a time; one the mail server refuses is tried again twice. | M |
| REQ-21.06 | The page lists each send (when, who sent it, the message, how many customers, sent / waiting / not sent) and, for each one, every customer's email with its status. | M |
| REQ-21.08 | "Monthly breakdown": for a chosen month (this one or the 11 before), each customer's bills and what was received, by day, with the month's totals, what was owed from before the month, and the total owed at its end, as in the client's example (bills 200, 100, … ; received 150, 50, 20; total owed 250). A customer with nothing that month and nothing owed does not get it; the message must keep {breakdown}. Asked for by the client on 17 December. | M |
| REQ-21.07 | A permission of its own, "Customer Messages": view (the page and what was sent) and create (send). No existing role has it; a Location Manager never does. | M |

## Open questions

From the plan, still to confirm with the client:

1. Vendor cheques with Pending / Cleared status (REQ-1.19). Answered on 7–8 December: yes, as REQ-13.04.
2. Zelle and card always instant? Built as instant; the setting can change it.
3. Bounce charge: typed each time (built) or a fixed amount.
4. Salary week: Monday start, Friday pay (built as defaults, changeable in Settings).
5. Can a Location Manager adjust stock? Planned as admin only.
6. Cashiers tied to their shop's stock (planned) or free to pick a location.
7. Selling directly from a warehouse (planned: yes, per location).
8. Day-one licence types and their categories (REQ-4.16).
9. Overtime for hourly staff: built to start at 40 hours a week × 1.5 (changeable in Settings). Should it start switched off (multiplier 1) instead?
10. A monthly staff member who starts or leaves in the middle of a month: built as the full month's salary (as a week is for weekly staff). Should it be pro-rated by days?
11. Paying hourly staff out needs "Staff hours & pay out" edit and Staff view. Should it also need Expenses create?
12. Search-only staff need 5 letters or digits, so a customer whose name is shorter than 5 letters is reachable by them only through the phone, the address or an invoice number. Is that acceptable, or should a short name typed whole also match?

## Change log

| Date | Change |
|---|---|
| 2026-12-03 | First version from the 29 November plan. |
| 2026-12-04 | REQ-7.11 added at the client's request: the totals at the bottom of the page, not under the last line. |
| 2026-12-04 | REQ-6.13 added at the client's request: approved and rejected quotations no longer stay on the Quotations page. REQ-6.04 changed to match. |
| 2026-12-04 | REQ-8.10 wording: the one exception to "own stock only", New Transfer showing what the other end holds, written down (Module 8 review). |
| 2026-12-05 | Section 10 added and REQ-8.05 reworded on the owner's instruction: "paid invoice (only can return) not cancel, cancel option only for new invoices for 5 minutes (by mistake in case)" and "only paid deleted will not return any inventory". Only a paid invoice is deleted, and that moves no stock; a new unpaid invoice can be cancelled for 5 minutes, which puts its stock back. This replaces "deleting an invoice puts its stock back", written here earlier the same day and never released. |
| 2026-12-08 | Sections 11–19 added from the client feedback of 7–8 December (points 1–8, 10 and 11; point 9 was REQ-6.13). |
| 2026-12-08 | REQ-11.10 reworded when section 11 was built: "See cost prices" also covers purchase orders, receivings, vendor balances, stock values and the product export, and the roles that saw those got it once. |
| 2026-12-08 | Review of 8 December: REQ-11.10 reworded ("See cost prices" starts off for every role); open question 12 added; the behaviour changes are listed in DECISIONS, "After the review of 8 December". |
| 2026-12-08 | REQ-12.07: who may pay out written down (`staff_attendance` edit and Staff view), since a pay-out shows the rate and saves a salary. Open questions 9–11 added. |
| 2026-12-08 | REQ-14.03 reworded: the 5 characters are letters or digits, so brackets, dashes and spaces can't stand in for a search (DECISIONS, section 14). |
| 2026-12-08 | REQ-1.03 reworded: Deposited is now a status of its own between Pending and Cleared (REQ-13.05), where it was a date noted on a pending cheque. REQ-1.19 and open question 1 marked answered by REQ-13.04. |
| 2026-12-08 | REQ-15.02 wording: the reason and note are needed on a count that changes the stock; a count that matches it writes nothing. REQ-8.13: an adjustment is now a typed count (REQ-15.01), no longer a signed change. |
| 2026-12-15 | Client changes of 15 December: REQ-19.08 widened (right away, 30 seconds), REQ-19.12 and section 20 added. |
| 2026-12-17 | Section 21 added: Customer Messages, from the client's request of 17 December. |
