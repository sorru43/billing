# Decisions

Choices made where the plan left room. Newest first.

## 2026-12-04 · Module 8 review: who is tied where, prices, the form's quantity (REQ-8.04, 8.10, 8.11, 8.12, 8.13)

**A location with users tied to it can't be deleted.** The delete says how many users are tied to it and asks to move them on the Users screen first; it no longer unties them. The database refuses it too (the tie is `ON DELETE RESTRICT`). Should the row go anyway, a user still tied to it sees nothing rather than every location, and moves stock nowhere.

**A Location Manager must be tied to a location.** Saving a user in the Location Manager role (the one kept in settings) without a location is refused on the location field, on create and on edit, and so is untying a manager. A manager with no location would see every location, the opposite of the role. A location deleted between the check and the save gives "That location was just deleted" on the same field.

**No prices for a Location Manager.** A user in the Location Manager role (the one kept in settings) gets no cost and no price levels on every route: products, search, scan, low stock, matrix items and their variants, the product's stock, the dashboard's stock value, and, should an admin give the role these rights, purchase orders and receivings (their lines at cost, totals and payments), the invoice and quotation edit screens, and a customer's prices (which products have one, not the price). The fields are left out of the answer, not blanked, and the screens hide those columns and inputs. A manager who may edit products keeps the stored prices when saving; one who may add products adds them at 0 for the office to price. Everyone else keeps prices, tied to a location or not: a receiving clerk tied to a shop needs the cost. Rejected: deciding by "tied and can't make invoices", which took cost from such a clerk.

**Prices in reports and on Warehouses & Shops follow the same rule.** For someone who doesn't see prices, Inventory, Low stock and Out of stock leave out Cost, Selling and Stock Value, and the two money lines of the summary, on screen and by email. The Price List is not offered to them and is refused if asked for. Warehouses & Shops shows them no stock value.

**Other locations' figures.** On Warehouses & Shops, someone who sees one location gets products in stock, units and stock value for that location only; the other rows show "—". The locations themselves stay listed, as the transfer screens need them.

**The forms never change stock.** An adjustment is always a signed change with a reason. On edit, Quantity is read-only for everyone, the admin included, with an "Adjust stock" link to the Adjust box for those who hold Stock adjustments. A save that changes an existing product's quantity is refused on that field ("Change stock with Adjust stock on the product's stock page"); the same number passes, so an older screen still saves. The number is compared with what the form showed: the one location's count for someone who sees one location, else the total. Comparing needs no turned-on location, so a user whose location is turned off still saves the other fields. The matrix form does the same for existing variants, each with a Stock link to its stock page. Unchanged: the quantity typed when a product or a new variant is created (its opening stock, at the user's own location when they are tied to one, even when the Settings let them see every location; a new matrix variant's opening stock is refused on the variants when that location is turned off) and Import / Export in update mode, which needs its own right and counts as a stock take (see below for staff tied to a location).

**The Adjust box** offers someone tied to a location that location only, already chosen. If it is turned off, the box says "Your location is turned off" instead of an empty list.

**Adjust takes numbers only.** The change must be a whole number, or a string of one (from a form); true, "3.5" or "" are refused.

**Low is the same everywhere:** above zero and at or below the alert, on the product page, the grid, the dashboard and the reports. Zero is out of stock. The one exception is the reorder list (`/products/low-stock?show=alert`), which keeps zero on it because an empty shelf needs reordering most.

**Each location's alert can be set.** On the product's stock, someone with Products edit sets a location's own alert, or clears it to go back to the product's level. Staff tied to a location set only theirs, as with adjustments, even when the Settings let them see every location. The product-wide alert is not theirs: setting it from the product list, or changing it on the product form, is refused with "Set your location's alert on the product's stock page"; so is changing a matrix item's alert or an existing variant's on the matrix form. An unchanged value still saves, and both forms show those alerts read-only to them. A new variant still takes the alert typed for it, as a new product does. A manager's product list shows the location's level. The grid, the product page, the reports, and the dashboard and low-stock list of someone who sees one location, all read the location's own level first.

**A read-only stock page.** `/admin/products/stock/:id` shows a product's name, barcode, category, stock per location and history, for anyone with Products view. Product names link to it for those who can't edit, and every product row has a Stock action. The edit page keeps the same block.

**Transfers by who made them.** The Transfers page filters by the user who made the transfer, picked from active users only, the same list as the reports' By filter. The reports' stock movement By list follows whose stock the user sees: for someone who sees one location, only those who moved stock there or made a transfer in or out of it; for billing staff whom the Settings let see every location, every active user. The Transfers page and the transfer report's By list always stay on the user's own location, where they may move stock. The New Transfer matrix list shows only matrix items with stock at From.

**Dashboard counts.** The product counts take active products only. For someone who sees one location, they count the products stocked there, not the whole catalogue: a stock row at the location with a count other than zero, or stock movements there (so a product sold down to zero still counts as out of stock). A row holding only a location's alert does not count.

**Quotations and the export for someone who sees one location.** A quotation checks stock against that location's count and reports it as in stock. The product export writes the location's count in Quantity, and leaves out the price columns for a Location Manager.

**Import for staff tied to a location.** The import works on their own location only, so an exported file re-imported unchanged moves nothing anywhere. (A count below zero is exported as it is, but the import takes only counts of zero or more, so that row is refused and moves nothing either.) When they see their location's stock, the file's Quantity is its count (as the export writes it) and a new count is a stock take there, refused on the row while that location is turned off. When the Settings show them every location, the file has totals, which they can't change here: a row whose Quantity differs from the stored total is refused ("Quantity is the business total here; change stock with Adjust stock"), and an equal one passes. A new product's opening stock goes to their location; if it is turned off, the row is refused. For a Location Manager, price columns are ignored on existing products and new ones start at 0, as on the product form. Everyone else is unchanged: a Quantity is the product's total, and the difference goes to the default receive location.

**The reorder list, the dashboard's value and purchase orders.** For someone who sees one location, the reorder list (`/products/low-stock?show=alert`) takes the products stocked there, as the dashboard counts do; a product never stocked there is not theirs to reorder. The dashboard's stock value takes turned-off products too, as the Inventory report does: their stock is still on the shelf. Only the product counts are limited to active products. A purchase order no longer stores an on-hand figure: no screen read it, and one stored by an admin was the business total. Older orders keep it in the database, but it is not sent.

**Screens.** The Users form shows the Location field whenever a location exists. On Stock by Location, someone whose location is turned off reads "Your location is turned off" instead of "No products match". On the matrix form, "Apply to all variants" keeps a tied user's existing variants' alerts.

**Own location on receivings, returns and invoice edits.** Staff tied to a location move stock there only. A receiving goes into their location, and only for a purchase order delivering there or with no deliver-to (another location's order is not found to them); a return goes back there, wherever the invoice sold from. Naming another location is refused ("You can only receive stock at your own location", "…return stock to your own location"). The receiving and return screens show where the stock goes. An invoice sold at another location can't be edited by them ("This invoice was made at …; only staff there or an admin can change it"). Deleting an invoice puts no stock back, so it is unchanged.

**What tied staff can never change.** Anything that decides what someone tied to a location may see or do is an admin's or untied office staff's, whatever rights the tied user's role holds:
- every Setting ("Only an admin or office staff can change settings"): each change to `/settings` is refused, reads stay open. Inventory holds the see-every-location switch, and the rest is the business's, not one location's;
- roles and their rights, their own role included ("Only an admin or office staff can change roles");
- giving a role with a right their own role lacks, compared per module and action ("You can only give a role with rights you have yourself"). Nor do they change in any way (edit, disable, rename, re-role, reset the password of, or delete) a Location Manager ("Only an admin can change a Location Manager") or staff holding a right their own role lacks ("You can only change staff whose rights you have yourself"), except themselves. The stored user is locked while the change is checked and saved, so a user moved elsewhere meanwhile is refused rather than changed. `/roles/options` says which roles they may give, and the Users form lists only those (plus the user's current one), with Location fixed to their own. The Users list and its count take only staff tied to their location;
- locations: they edit their own location's details only. Adding, deleting, turning on or off and setting the default are refused, and so are its manager, type and selling on their own location. The Warehouses & Shops screen hides those actions and shows the manager read-only; the manager picker (`/locations/managers`) is refused to them.

The screens hide Settings and Roles from tied staff, in the nav and on a direct link (the access-denied page). A Location Manager with no location reads "no location (ask an admin)" on Stock by Location and in the stock reports' subtitle. Whether someone sees prices comes from the signed-in user (requireAuth reads the Location Manager setting once per request), and a purchase order a Location Manager emails has quantities only: no cost, line totals or order total, in the PDF or the message.

**Buying for a Location Manager.** A Location Manager whose role is given Receiving rights buys without money. A receiving they save takes each product at its stored cost, whatever cost was sent, never changes a cost or a price (its price rule is "none"), and answers without costs, prices, totals or payments. A purchase order's lines likewise take the stored cost (their screen sends 0), and the answers carry no cost or total. The vendor history on New Purchase Order names vendors and dates, not costs. Vendors come without what was bought, paid or owed, the statement is refused ("Only staff who see prices can read a vendor statement"), and the screens hide the totals, Pay and the links to the statement. Staff tied to a location count only the staff tied there on the dashboard, as on the Users list. A location delete that meets a user tied to it after the count answers with the same "users are tied" message.

**No vendor money for a Location Manager.** Paying a vendor and taking a payment back are money, so someone who doesn't see prices can't do either, whatever Receiving rights their role holds: marking a receiving paid or unpaid and recording a vendor payment are refused ("Only staff who see prices can pay or unpay a vendor invoice"). A receiving they save is stored unpaid with no vendor payment, whatever status was sent, for the office to pay. Deleting a vendor still owed is refused with no amount ("This vendor still has unpaid receivings or credit…"). The screens hide Pay, Mark Unpaid, the paid status, the price rule and every cost, total, paid and owed figure on Receivings, the receiving view, New Receiving, Purchase Orders, the purchase order view and New Purchase Order (its reorder list too). Applying a vendor's existing credit stays as it was: it moves no money in or out.

**A Location Manager sees no billing or money (REQ-8.10).** The requirement gives the role no billing, and a Location Manager never sees prices, so billing and money are not theirs at all, viewing included, whatever rights their role holds. One list in `modules.js` (MONEY_MODULES) names them: invoices (new, unpaid, paid, past invoices, changing prices), payments and their clearance, quotations and converting them, returns, customer credit limits, expenses and salaries, and every money report (Sales, Unpaid, Paid, Price List, Cheques, Rule overrides, Expenses). `auth.js` drops those rights when it loads a Location Manager's permissions, so every check on the server and every screen (from `/auth/me`) agree: the nav, the pages, the dashboard's sales figures and recent invoices are gone. The invoice, quotation, return, payment and expense routes are refused whole, before any route, with "A Location Manager doesn't see billing or money; ask office staff"; so are a customer's statement, balance, credit status, payments and custom price changes. On the customer list, the customer picker, a customer and the answer to creating or changing one they get who the customer is, without totals, balances or credit limit; deleting one who still owes is refused without the amount ("This customer still has unpaid invoices or money on account…"), and the customer page (the statement) is refused. The exports open to Import / Export rights carry no money for them either: the customer export never had a balance, credit or total column (contact details, price level, notes, status and licences only), the product export drops cost and the price levels, and there is no vendor, invoice or payment export to refuse. Exports are CSV only; Excel is for import. Roles notes on the Location Manager role that these rights don't apply to it. This replaces the round before's view-only billing, which left their documents open and leaked prices route by route. Rejected: letting the role's rights decide (option a), since a manager who bills sees prices on every line.

**Tied staff's receivings and purchase orders.** Staff tied to a location list and open only the receivings into their location, and the purchase orders delivering there or with no deliver-to (those are received wherever the receiver is). Any other is not found. Untied staff and the admin see all of them. They act on the same ones only: emailing, cancelling, re-opening or deleting another location's order, or paying (or unpaying) another location's receiving, is not found, and a new order for another location is refused ("You can only order for your own location"); one with no deliver-to stays allowed, as their list shows those. A vendor statement lists only the receivings into their location.

**Vendor money from a location.** Staff tied to a location who may pay vendors pay one receiving into their location at a time, and the payment goes to that receiving only: never on to another location's receivings or into credit on account. Paying more than it owes is refused ("Pay at most X: a payment from your location pays this receiving only"), a receiving elsewhere is not found, and paying the vendor on account is the office's ("Only office staff can pay a vendor on account"). A vendor's credit spent on a receiving they save pays that receiving only. What they see of a vendor (on Vendors, the vendor page and its statement) is their location's: bought, paid and owed over its receivings, no credit, and the payments taken against those receivings. The screens hide Pay Vendor and the list's Pay for them; Pay stays on each open receiving. Known gap: a vendor payment records only the receiving it was taken against, so an office payment on account, or credit, that later paid a receiving at their location counts in its paid figure but is not in their payments list. A vendor payment allocation table (as invoices have) would close it; not built.

**Two more figures that are money or every location's.** The customer list's "over or near the credit limit" filter, and its ordering by credit used, are ignored for someone who doesn't see prices (they get the normal list), and the screen hides that filter. The answer to a stock adjustment leaves out the product's total across every location for someone who sees one location (`stockScope`); others still get it.

**Money reports.** The Sales, Unpaid, Paid, Price List, Cheques, Rule overrides and Expenses reports are only for those who see prices, on screen, on the Sales page and by email. A Location Manager gets Inventory, Low stock, Out of stock, Stock movement and Transfers.

A tied user's transfer stock lookups refuse a turned-off location ("That location is turned off"); the other end of a transfer stays readable, as recorded under Location Manager → Transfers. Deleting an invoice follows the edit rule: one made at another location is refused. Taking a payment and emailing an invoice stay open to billing staff of any location, because a customer may pay or ask at any shop. `/auth/me` sends the location the server holds the user to (`ownLocation`, an id matching none for a Location Manager with none), and the screens use it. Rejected: leaving it to how roles are set up, since one wide right let a tied user widen their own view.

**Managing staff from a location.** Assigning managers is an admin's (plan §10.7). Someone tied to a location who may manage users adds staff only at their own location ("You can only add staff at your own location"), and edits, resets the password of or deletes only staff tied there ("You can only change staff at your own location"). Only an untied user (an admin or office staff) gives the Location Manager role or uses "Create manager login" ("Only an admin can make a Location Manager"). Otherwise a tied user could make a login at another location and see or move its stock. The Users screen shows a user's location even when it is turned off, and anyone who may manage users gets the location list.

**A Location Manager makes no logins.** Whatever Users rights their role was given, a Location Manager adds, edits, resets the password of or deletes nobody but themselves ("A Location Manager can't add or change logins; ask office staff"), and gives no role. Their own profile and password are unchanged. The Users screen hides New User and the row actions for them. For other tied editors, "rights they have themselves" means the rights they hold after `auth.js` loadPermissions, not what their role's rows say.

**One path for money reports.** `modules.js` MONEY_MODULES is the only list: loadPermissions drops a manager's money report rows, so `mayReport` asks only the rights, and the refusal names why. The price message on invoice lines and the edit screen's products no longer branch on seeing prices, since a manager never reaches them.

**Where staff without the Dashboard land.** The first page they may open, now including Stock by Location, Warehouses & Shops and Customers.

**Selling from no location.** An invoice's location comes from the same rule as everything else. A Location Manager, with or without a location, doesn't bill at all (see above). An invoice saved before locations reads as sold from the default location, on the view as on the server.

**Staff can't change their own tie.** Someone who may edit users can't change their own location or role ("Ask an admin to change your own location or role"); unchanged values still save. The invoice edit screen refuses an invoice sold at another location up front, and the invoice view hides Edit for it.

**Deleting stock they can't see.** Staff tied to a location can't delete a product or matrix item, or remove a variant, while other locations hold any of it ("2 units are at other locations"). Admins and untied staff are unchanged.

**A Location Manager with no location** (only a database edit makes one; the Users screen refuses it) sees no location's stock and moves none, rather than every location's: their scope is a location named "No location" that matches nothing.

**Stocked there, in the reports too.** For someone who sees one location, Inventory and Out of stock take the products stocked there, as the dashboard and the reorder list do. A new product with no opening stock saves even when their location is turned off; with some, the refusal is on Quantity.

**Small screen rules.** On New Transfer the matrix grid shows what is already listed and caps each cell at what is left. On a product's stock history a reference links to its page only for those who may open it; others see the number.

**The manager picker.** It sends only each user's name, their location and its name, and whether they are a Location Manager. The warning follows the picked user's tie: someone tied to another location gets "<name> is tied to <other>, not here."; someone not tied gets "<name> is not tied to a location and sees every location."; anyone tied here gets none. "Create manager login" on a location that has a manager asks first; the current manager keeps their login and location.

## 2026-12-04 · Location Manager (REQ-8.10, REQ-8.01, REQ-8.07)

**The role.** Seeded once as "Location Manager": Dashboard, Products (view), Stock by location (view), Transfers (view, create). No invoices, quotations, payments, customers, returns or receiving, so those routes refuse a manager like any other role without the right. The admin may change the role afterwards; the migration never puts rights back or makes a second one. A role of that name made by hand before is used as it is. Its id is kept in settings, so the shortcut still finds it after a rename.

**Who is a manager.** Any user tied to a location (`users.location_id`, now set on the Users screen) with this role. Being picked as a location's manager on the location form does not tie the user to it: the picker only names who is in charge. "Create manager login" does both in one step.

**Whose stock a user sees.** Admins and users not tied to a location see every location. Anyone tied to a location sees only its stock, with one exception: billing staff (who may make invoices) see every location when Settings → Inventory → "Billing staff tied to a location see every location's stock" is on. It is off by default. The switch never widens what a Location Manager sees, even one whose role is given Invoices create. Rejected: deciding by role name, which a rename would break.

**What "own stock" covers.** The product list, product view, product search and scan, low stock, matrix items, the dashboard, the invoice and quotation edit screens, a quotation's convert-to-invoice screen and a purchase order's products give the location's count in the quantity field; the product total is not sent to them. A scoped user who may edit products cannot change a count on the form; they adjust their own location (see the Module 8 review entry). The export wrote totals at first; it now writes the location's count (see the Module 8 review entry).

**Transfers.** Unchanged from phase B: anyone tied to a location moves stock only in or out of it and sees only those transfers (Shop ↔ WH1 yes, WH1 → another shop no). The New Transfer screen still shows what From holds for the lines on it, also when From is another location, because a manager pulling stock in needs to know what is there. A manager also sees what the other end holds on the transfer's stock lookup; that is accepted, since a transfer is agreed between the two ends. A warehouse manager's refill suggestion may name a shop at zero; also accepted, as that is the shop the stock should go to.

**Dashboard.** The Inventory card and Low Stock use the user's location when they see one. Recent Transfers (last five) shows for anyone with Transfers view, scoped like the history.

**Create manager login.** Needs Warehouses & shops edit and Users create (an admin has both). Same sign-in rules as the Users screen (username or email, at least 10 characters, unique). Refused on a turned-off location.

**Matrix grid on New Transfer.** A matrix item is picked from a list beside the category / brand adder; its grid shows each variant's count at From, with no prices. A cell can't take more than From holds and empty cells are greyed out. A variant already on the list has the quantity added to its line.

**Open questions 5 and 6, answered with the plan's defaults.** 5: no existing role gets Stock adjustments, so a Location Manager cannot adjust stock unless the admin gives the role that right. 6: cashiers tied to a shop sell from that shop's stock and cannot pick another location (as phase A built it).

## 2026-12-04 · Stock adjustments and the product page's stock (REQ-8.04, 8.12, 8.13)

**A change, not a count.** An adjustment is a signed number at one location (−3 damaged, +2 found), applied to what is there when it is saved. Rejected: typing the counted quantity, which, typed against a screen opened before a sale, would silently undo that sale. The Adjust box shows "12 → 9" before saving.

**Never below zero.** The product, then its row at the location, are locked before the check, the order every stock change locks in, so two adjustments of the last units cannot both pass. Out-of-stock selling never applies. Only turned-on locations can be adjusted.

**The reason is required and kept.** It is free text (up to 500 characters), stored on the movement (`stock_movements.note`, new) with reason `adjustment` and the user. Adjustments have no document number; the history shows the reason instead of a reference.

**Who.** A new "Stock adjustments" permission with Create only. No existing role gets it; the admin has it. Staff tied to a location adjust only there, as with transfers. The Adjust button shows only to those who hold it.

**Product page.** The edit page shows every turned-on location (0 where it has none), plus a turned-off one still holding stock, each with its low-stock alert (the location's own level, else the product's, else 5), and the total. Below it, the stock history: 10 per page, newest first, filtered by location and reason, with links to the invoice, transfer, receiving or return. Who sees one location and who sees all follows the Location Manager rule (`stockScope`): someone tied to a location sees only it, with no total. The history screen of REQ-8.04 is this one; the business-wide report is REQ-8.14.

**Routes.** `POST /api/stock/adjust` lives with the grid in `routes/stock.js` (one router on `/stock`). `GET /api/products/:id/stock`, `/movements` and the alert editor `PUT /api/products/:id/stock/:locationId` live in `routes/productStock.js`, apart from `products.js`.

## 2026-12-04 · Stock by Location and the stock reports (REQ-8.11, REQ-8.14)

**What the grid shows.** Active products against the turned-on locations, default first. Total is the sum of the columns shown, so it always adds up on screen; stock at a turned-off location is not in the grid (the product's own total on Products still counts it). A location that never held a product shows 0.

**Low** means above zero and at or below the alert level at any location shown: the location's own level, else the product's, else 5. Zero is out of stock, not low, as in the Low stock report. **Refill** means a shop at zero (or never stocked) while a turned-on warehouse holds some. Its Transfer button suggests the default shop first, then by name, filled from the warehouse holding the most. For someone tied to a location the suggestion always has their location at one end; when none does, the row has no pre-filled Transfer.

**Who.** A new view-only right, "Stock by location". No existing role gets it. Someone who sees one location (`stockScope`) gets only its column, even if they ask for another, and refill rows only into or out of it. The Transfer button shows only to people who may make transfers.

**Excel export is a CSV with a byte order mark**, like the product and customer exports. The app has no xlsx writer (read-excel-file only reads), and a new dependency was not worth one file type. Excel opens the CSV directly. The export takes the filters on screen and every page.

**New Transfer pre-fill.** `?product=` joins `?from=` and `?to=`. The grid passes the product's name along with the link; opened from elsewhere, the name is looked up (needs Products view, else the line starts empty).

**Inventory reports by location.** With a location picked, Inventory / Low stock / Out of stock read that location's count and its own alert level. Price list ignores it. Someone who sees one location (the Location Manager rule, `stockScope`) gets that location's count whatever location is picked.

**Stock movement and Transfer reports.** Each has its own right, on screen and by email (PDF + CSV) like the others. Someone who sees one location sees only its movements; anyone tied to a location sees only the transfers in or out of it, as on the Transfers page. The product filter matches the name kept on the movement or the barcode, so a deleted product's history is still found. Dates are the store's day. The list stops at 5,000 rows; the totals always count every matching row. A `created_at` index was added for date ranges across all locations.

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

**What a quantity typed on the product form means.** The form, the matrix grid, the export and the import all show the product's total, so a typed or imported number is the new total: the difference goes to the default receive location (Settings → Inventory, else the default location) as an adjustment. A quantity sent with a location is the count at that location instead (for the per-location screens). Rejected: reading the form's number as one location's count, which silently inflates the total once a second location holds stock. Since the Module 8 review this applies to the import and to new products and variants only; an existing product's quantity no longer changes on the form. Staff tied to a location import at their own location (see the Module 8 review entry).

**Fallbacks.** A default sale location that is turned off or stops selling is skipped, so invoices never get stuck on it. A return whose invoice location, or a receiving whose purchase order deliver-to, has since been turned off goes to the default receive location.

**Where documents take stock from.**
- Invoice: staff tied to a location always sell from it; anyone else picks one, else the default sale location, else the default location. Only locations that sell can be chosen. An invoice edit stays at the invoice's location.
- Return: back to the invoice's location unless another is chosen.
- Receiving: the location chosen, else the purchase order's deliver-to, else the default receive location.

**Deleting an invoice still leaves stock as it is.** It never put stock back before Module 8 (the goods left the shop). Unchanged.

**Default location.** Exactly one. It cannot be turned off, stop selling or be deleted; another location has to be made the default first. A location with any history is turned off, never deleted, so old documents keep pointing at it.

**Existing roles.** Roles that could see products get the new Warehouses & shops permission with the same view / create / edit / delete, once, so nobody loses sight of the stock they managed.
