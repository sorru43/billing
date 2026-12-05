// The price fields of a product, matrix item or variant (server locationScope.js). A Location Manager
// neither sees nor sends them; the server keeps the stored ones.
export const PRICE_KEYS = ['cost', 'selling_price', 'top_customer_price', 'jobber_price'];
export const withoutPriceKeys = (o) => Object.fromEntries(Object.entries(o).filter(([k]) => !PRICE_KEYS.includes(k)));
