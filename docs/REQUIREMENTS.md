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
| REQ-1.03 | A cheque can carry the date it was deposited, shown as "Pending (deposited 02/12/2026)". | C |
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
| REQ-1.19 | Vendor cheques with the same statuses. *Open question 1; not in scope until confirmed.* | C |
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
| REQ-8.13 | Stock adjustments by the admin, with a reason. | M |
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

## Open questions

From the plan, still to confirm with the client:

1. Vendor cheques with Pending / Cleared status (REQ-1.19).
2. Zelle and card always instant? Built as instant; the setting can change it.
3. Bounce charge: typed each time (built) or a fixed amount.
4. Salary week: Monday start, Friday pay (built as defaults, changeable in Settings).
5. Can a Location Manager adjust stock? Planned as admin only.
6. Cashiers tied to their shop's stock (planned) or free to pick a location.
7. Selling directly from a warehouse (planned: yes, per location).
8. Day-one licence types and their categories (REQ-4.16).

## Change log

| Date | Change |
|---|---|
| 2026-12-03 | First version from the 29 November plan. |
| 2026-12-04 | REQ-7.11 added at the client's request: the totals at the bottom of the page, not under the last line. |
| 2026-12-04 | REQ-6.13 added at the client's request: approved and rejected quotations no longer stay on the Quotations page. REQ-6.04 changed to match. |
| 2026-12-04 | REQ-8.10 wording: the one exception to "own stock only", New Transfer showing what the other end holds, written down (Module 8 review). |
| 2026-12-05 | Section 10 added and REQ-8.05 reworded on the owner's instruction: "paid invoice (only can return) not cancel, cancel option only for new invoices for 5 minutes (by mistake in case)" and "only paid deleted will not return any inventory". Only a paid invoice is deleted, and that moves no stock; a new unpaid invoice can be cancelled for 5 minutes, which puts its stock back. This replaces "deleting an invoice puts its stock back", written here earlier the same day and never released. |
