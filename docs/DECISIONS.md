# Decisions

Choices made where the plan left room. Newest first.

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
