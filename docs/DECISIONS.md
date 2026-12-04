# Decisions

Choices made where the plan left room. Newest first.

## 2026-12-04 · Stock by Location and the stock reports (REQ-8.11, REQ-8.14)

**What the grid shows.** Active products against the turned-on locations, default first. Total is the sum of the columns shown, so it always adds up on screen; stock at a turned-off location is not in the grid (the product's own total on Products still counts it). A location that never held a product shows 0.

**Low** means above zero and at or below the alert level at any location shown: the location's own level, else the product's, else 5. Zero is out of stock, not low, as in the Low stock report. **Refill** means a shop at zero (or never stocked) while a turned-on warehouse holds some. Its Transfer button suggests the default shop first, then by name, filled from the warehouse holding the most.

**Who.** A new view-only right, "Stock by location". No existing role gets it. Staff tied to a location see only their own column, even if they ask for another, and refill rows only into or out of it, the same rule as transfers. The Transfer button shows only to people who may make transfers.

**Excel export is a CSV with a byte order mark**, like the product and customer exports. The app has no xlsx writer (read-excel-file only reads), and a new dependency was not worth one file type. Excel opens the CSV directly. The export takes the filters on screen and every page.

**New Transfer pre-fill.** `?product=` joins `?from=` and `?to=`. The grid passes the product's name along with the link; opened from elsewhere, the name is looked up (needs Products view, else the line starts empty).

**Inventory reports by location.** With a location picked, Inventory / Low stock / Out of stock read that location's count and its own alert level. Price list ignores it. Staff tied to a location still see these reports in total, as before: narrowing them belongs with the Location Manager role (REQ-8.10).

**Stock movement and Transfer reports.** Each has its own right, on screen and by email (PDF + CSV) like the others. Staff tied to a location see only their location's movements and transfers. The product filter matches the name kept on the movement or the barcode, so a deleted product's history is still found. Dates are the store's day. The list stops at 5,000 rows; the totals always count every matching row. A `created_at` index was added for date ranges across all locations.

## 2026-12-04 · Totals at the foot of the page (REQ-7.11)

**Asked for:** the counts / notes / terms and the money block at the bottom of the invoice every time, even with one line, instead of right under the last line.

**PDF:** the block is drawn at the foot of the last page. Notes too long to finish on that page still start right under the lines and run on, as before.

**Browser print:** CSS cannot place something at the bottom of the last page only (a fixed footer repeats on every page). The compact copy is laid out unseen at the printed width, its rows are measured, and the pages are planned the way the browser breaks them (A4, the column header repeated, the last 3 lines kept with the totals). A spacer above the totals takes the room left on the last page, less 5 mm, so a name that wraps on to one more line in print than on screen can't push the block on to a new page. The plan assumes A4 at 100% scale with the default margins, which is what the print button sets up; a user who picks Letter or shrinks the scale in the print dialog gets the block a little above or below the foot, never a lost line. Rejected: printing the server PDF from the Print button, which would change how printing works for every user.

## 2026-12-04 · Decided quotations leave (REQ-6.13)

**Asked for:** an approved or rejected quotation should not stay on the Quotations page; an approved one lives on as its invoice.

**Reject** deletes the quotation there and then, after a warning that it can't be undone. No note is asked for, since nothing would keep it. Because it deletes, it needs the Delete right as well as Edit, and it works at any status: an approved quotation whose invoice never came (the customer backed out, the save was refused) or an expired one is cleared the same way.

**Approved** waits on the page until its invoice is saved, because Convert to Invoice works from it. Approving now goes straight on to the pre-filled New Invoice for anyone who may convert. When the invoice is saved, the quotation is deleted in the same transaction and the invoice keeps its number ("From quotation QUO_000012", plain text). Not chosen: deleting at approval, which would lose the lines before the invoice exists.

**Already in the database:** the migration deletes the rejected and converted quotations there now, after copying each converted one's number onto its invoice. On the client's server this runs with the next release, which waits for their go.

**Gone with them:** the Rejected and Converted tabs, search by invoice number, and the "(no longer in the app)" note. A second save of the same conversion, or a delete racing it, now gets 404. The invoice keeps `quotation_id` only to count invoices per quotation; it is no longer sent to the screen. Deleting an invoice made from a quotation does not bring the quotation back: its terms and valid-until are gone with it.

## 2026-12-03 · Stock transfers (Module 8, phase B)

**One step, no "in transit".** A transfer takes the stock out of From and puts it into To in the same transaction (the plan leaves in-transit transfers out). The same product on two lines is one line.

**Never below zero.** The products are locked in id order, then From's stock rows, before anything is checked, so two transfers (or a transfer and a sale) of the last units cannot both pass. Out-of-stock selling never applies to transfers.

**Who.** A new "Stock transfers" permission (view, create). No existing role gets it; the admin hands it out. Staff tied to a location move stock only in or out of their own location and see only those transfers. Cancelling is admin only, so the permission has no delete. What a location holds (the "At From" column and adding a whole category) is shown only to people who can make transfers. Staff tied to a shop can see what another location holds, because they may pull stock into their own location from anywhere; whether a shop's staff should pull from the main warehouse without a manager is a question for the client (REQ-8.10).

**Cancelling** puts every line back in one go, and only while all of it is still at To; otherwise it says which items have left and asks to move them back first. A product deleted since is skipped, since its stock went with it. It is recorded as `transfer_cancel` movements on both sides, with the reason.

**Adding a whole category or brand** adds every product From holds of it, at the quantity From holds, to be trimmed before saving.

**Warehouses & Shops screen.** Built with transfers, since there was no other way to add a second location. A new warehouse does not sell until ticked; a shop always sells. The manager picker waits for the Location Manager role.

## 2026-12-03 · Locations outside stock

**Expenses, staff and recurring expenses.** The location is optional: blank is "Whole business" (head-office rent, the accountant), and existing records stay blank rather than being put at the default location. A week's salary is booked at the staff member's location, a recurring entry at the recurring expense's. A turned-off location stays on the records that already have it but cannot be picked anew. A location with expenses or staff is turned off, never deleted, like one with stock history. The field and the list filter appear only once there is more than one location.

**Where a new invoice sells from.** New Invoice (and a quotation being converted) shows "Sell from" when the business has more than one selling location and the user is not tied to one. It starts at Settings → Inventory's default sale location, else the default location. An invoice edit keeps its location, so the field is not shown there.

**Printed location.** The Ship To box adds "From: name · city, state" once there is more than one location; with one it would only repeat the company. Rejected: a third box, which takes a line of rows from page 1.

**Page numbers in the browser print.** The compact print's top and bottom 8 mm became page margins so Chrome can print "Page x of N" in them. The watermark picture's height cap is set in mm for that page so it stays the same size as on the PDF.

## 2026-12-03 · Stock per location (Module 8, phase A)

**Product total stays on the product.** `products.quantity` is kept as the sum over all locations, updated in the same transaction as the location's row by `stock.js` `moveStock`. Every list, report and search that reads one number keeps working unchanged. Rejected: computing the total from `product_stock` on every read (touches every product query and report). A daily check logs any product whose total and locations disagree.

**One function changes stock.** Invoices, invoice edits, returns, receivings, the product form, the import and the matrix editor all go through `moveStock` / `setStockAt`, which also writes the `stock_movements` row. It locks the product before its location row, so callers that lock products sorted by id cannot deadlock each other.

**What a quantity typed on the product form means.** The form, the matrix grid, the export and the import all show the product's total, so a typed or imported number is the new total: the difference goes to the default receive location (Settings → Inventory, else the default location) as an adjustment. A quantity sent with a location is the count at that location instead (for the per-location screens). Rejected: reading the form's number as one location's count, which silently inflates the total once a second location holds stock.

**Fallbacks.** A default sale location that is turned off or stops selling is skipped, so invoices never get stuck on it. A return whose invoice location, or a receiving whose purchase order deliver-to, has since been turned off goes to the default receive location.

**Where documents take stock from.**
- Invoice: staff tied to a location always sell from it; anyone else picks one, else the default sale location, else the default location. Only locations that sell can be chosen. An invoice edit stays at the invoice's location.
- Return: back to the invoice's location unless another is chosen.
- Receiving: the location chosen, else the purchase order's deliver-to, else the default receive location.

**Deleting an invoice still leaves stock as it is.** It never put stock back before Module 8 (the goods left the shop). Unchanged.

**Default location.** Exactly one. It cannot be turned off, stop selling or be deleted; another location has to be made the default first. A location with any history is turned off, never deleted, so old documents keep pointing at it.

**Existing roles.** Roles that could see products get the new Warehouses & shops permission with the same view / create / edit / delete, once, so nobody loses sight of the stock they managed.
