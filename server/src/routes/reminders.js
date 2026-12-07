import { Router } from 'express';
import { h, ok } from '../http.js';
import { remindersFor } from '../reminders.js';

// The bell in the top bar: what needs doing today, for whoever asks (reminders.js decides what each
// user may see; someone with no reminder rights gets an empty list).
const r = Router();

r.get('/', h(async (req, res) => {
  const items = await remindersFor(req);
  ok(res, { items, count: items.reduce((a, i) => a + i.count, 0) });
}));

export default r;
