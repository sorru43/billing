// The price fields of a product, matrix item or variant (server locationScope.js). A Location Manager
// neither sees nor sends them; the server keeps the stored ones.
export const PRICE_KEYS = ['cost', 'selling_price', 'top_customer_price', 'jobber_price'];
// Which of them this user neither sees nor sends: all four for a Location Manager, the cost without
// "See cost prices".
export const hiddenPriceKeys = ({ seesPrices, seesCost }) => (!seesPrices ? PRICE_KEYS : !seesCost ? ['cost'] : []);
export const withoutPriceKeys = (o, keys = PRICE_KEYS) => Object.fromEntries(Object.entries(o).filter(([k]) => !keys.includes(k)));

// The lowest price a product sells at without approval: its cost plus the profit it must make, to the
// cent (server minPrice.js). `profit`: { percent, amount } of its category, or of the shop. Counted in whole
// cents and hundredths of a percent, as the server's numeric does.
export function minimumPrice(cost, profit) {
  if (cost === '' || cost === null || cost === undefined || !Number.isFinite(Number(cost))) return null;
  const cents = Math.round(Number(cost) * 100);
  const margin = Math.round((Number(profit?.percent) || 0) * 100);
  return (Math.round((cents * (10000 + margin)) / 10000) + Math.round((Number(profit?.amount) || 0) * 100)) / 100;
}
// "cost + 20%", "cost + $0.25", or "cost" with no profit set
export const profitText = (profit, cost = 'cost') =>
  Number(profit?.percent) ? `${cost} + ${Number(profit.percent)}%` : Number(profit?.amount) ? `${cost} + $${Number(profit.amount).toFixed(2)}` : cost;
export const isBelowMinimum = (price, minimum) =>
  minimum !== null && price !== '' && price !== null && price !== undefined && Math.round(Number(price) * 100) < Math.round(minimum * 100);
