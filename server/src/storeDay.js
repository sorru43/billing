// The store's day is the server's time zone (like balance.js localDay), not the database's.
export const STORE_TZ = Intl.DateTimeFormat().resolvedOptions().timeZone;
const safe = /^[A-Za-z0-9_/+-]+$/.test(STORE_TZ);

// Midnight of a day (SQL date expression) in the store's time zone.
export const dayStart = (expr) => (safe ? `((${expr})::timestamp AT TIME ZONE '${STORE_TZ}')` : `(${expr})::timestamptz`);

// The store's day of a moment (SQL timestamptz expression).
export const storeDate = (expr) => (safe ? `((${expr}) AT TIME ZONE '${STORE_TZ}')::date` : `(${expr})::date`);
