// locationScope.js seesPrices on its own: it answers from the signed-in user (requireAuth's
// is_location_manager), so it is not a settings read on every call. No server; the database it is
// pointed at does not exist, so any read would fail the test.
import { test, after } from 'node:test';
import assert from 'node:assert/strict';

process.env.DATABASE_URL = 'postgres://nobody@127.0.0.1:1/none';
process.env.JWT_SECRET ||= 'test-secret-test-secret-test-secret-0123456789';
process.env.SETTINGS_ENC_KEY ||= '0'.repeat(64);
const { seesPrices } = await import('../../server/src/locationScope.js');
const { pool } = await import('../../server/src/db.js');
after(() => pool.end());

test('seesPrices answers from the signed-in user, with no database read', async () => {
  const user = (extra) => ({ user: { id: 'u', user_type: 2, role_id: 'r', location_id: 'l', ...extra } });
  assert.equal(await seesPrices(user({ is_location_manager: true })), false, 'a Location Manager');
  assert.equal(await seesPrices(user({ is_location_manager: false })), true, 'other staff');
  assert.equal(await seesPrices({ user: { id: 'a', user_type: 1 } }), true, 'an admin');
});
