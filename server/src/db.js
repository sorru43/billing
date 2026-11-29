import pg from 'pg';
import { config } from './config.js';

// NUMERIC comes back as string by default; money values are small enough for JS numbers.
pg.types.setTypeParser(1700, (v) => (v === null ? null : Number(v)));
pg.types.setTypeParser(1082, (v) => v); // DATE stays 'YYYY-MM-DD' (no timezone shift)
pg.types.setTypeParser(20, (v) => (v === null ? null : Number(v)));

export const pool = new pg.Pool({ connectionString: config.databaseUrl, max: 10 });

export const query = (text, params) => pool.query(text, params);

// Runs fn(client) in one transaction. Postgres may still pick it as the victim of a deadlock (two saves
// locking the same rows in a different order); everything was rolled back then, so it is run again
// (up to 3 times in all) instead of failing with a 500. fn must only change the database.
export async function tx(fn) {
  for (let attempt = 1; ; attempt++) {
    const client = await pool.connect();
    try {
      await client.query('BEGIN');
      const result = await fn(client);
      await client.query('COMMIT');
      return result;
    } catch (e) {
      await client.query('ROLLBACK').catch(() => {});
      if (e?.code === '40P01' && attempt < 3) {
        await new Promise((r) => setTimeout(r, 20 * attempt + Math.random() * 30));
        continue;
      }
      throw e;
    } finally {
      client.release();
    }
  }
}
