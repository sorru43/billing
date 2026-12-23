import { z } from 'zod';

// A minimum profit in $ (a category's, or the whole shop's): blank = none set.
export const moneyAmount = z.preprocess(
  (v) => (typeof v === 'string' && v.trim() === '' ? null : v),
  z.coerce.number({ error: 'Profit must be a number' }).min(0, "Profit can't be below 0").max(100000, 'Profit is too high')
    .refine((n) => Math.abs(n * 100 - Math.round(n * 100)) < 1e-6, 'Use at most 2 decimals').nullable(),
);
