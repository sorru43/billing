// Licence types (Module 4): tobacco, vape, alcohol, resale certificate… and the product categories each
// one is needed for. An invoice line in a linked category needs the customer to hold that licence, not
// expired on the invoice date (rules.js checkLicences). Anyone signed in may read the list (customer and
// invoice screens); settings editors change it (Settings → Licence Types).
import { Router } from 'express';
import { z } from 'zod';
import { query, tx } from '../db.js';
import { requirePerm } from '../auth.js';
import { h, ok, fail, validate, isUuid } from '../http.js';

const r = Router();

const out = (t) => ({
  id: t.id,
  name: t.name,
  description: t.description,
  status: t.status,
  categoryIds: t.category_ids || [],
  categoryNames: t.category_names || [],
  customerCount: Number(t.customer_count) || 0,
});
const LIST = `SELECT t.*,
    coalesce(array_agg(c.id ORDER BY c.name) FILTER (WHERE c.id IS NOT NULL), '{}') AS category_ids,
    coalesce(array_agg(c.name ORDER BY c.name) FILTER (WHERE c.id IS NOT NULL), '{}') AS category_names,
    (SELECT count(DISTINCT cl.customer_id) FROM customer_licences cl WHERE cl.licence_type_id = t.id) AS customer_count
  FROM licence_types t
  LEFT JOIN licence_type_categories ltc ON ltc.licence_type_id = t.id
  LEFT JOIN categories c ON c.id = ltc.category_id`;

r.get('/', h(async (req, res) => {
  const { rows } = await query(`${LIST} GROUP BY t.id ORDER BY lower(t.name)`);
  ok(res, rows.map(out));
}));

const schema = z.object({
  name: z.string().trim().min(1, 'Name is required').max(100),
  description: z.string().trim().max(500).default(''),
  status: z.boolean().default(true),
  categoryIds: z.array(z.string().uuid()).max(1000).default([]),
});

async function save(req, res, id) {
  const b = validate(schema, req.body, res);
  if (!b) return;
  const cats = [...new Set(b.categoryIds)];
  try {
    const result = await tx(async (client) => {
      if (cats.length) {
        const { rows } = await client.query(`SELECT count(*)::int AS n FROM categories WHERE id = ANY($1::uuid[])`, [cats]);
        if (rows[0].n !== cats.length) return { status: 422, message: 'A category was not found', errors: { categoryIds: 'A category was not found' } };
      }
      let typeId = id;
      if (id) {
        const { rowCount } = await client.query(`UPDATE licence_types SET name = $1, description = $2, status = $3 WHERE id = $4`, [b.name, b.description, b.status, id]);
        if (!rowCount) return { status: 404, message: 'Licence type not found' };
        await client.query(`DELETE FROM licence_type_categories WHERE licence_type_id = $1`, [id]);
      } else {
        typeId = (await client.query(`INSERT INTO licence_types (name, description, status) VALUES ($1, $2, $3) RETURNING id`, [b.name, b.description, b.status])).rows[0].id;
      }
      if (cats.length) {
        await client.query(
          `INSERT INTO licence_type_categories (licence_type_id, category_id) SELECT $1, unnest($2::uuid[])`,
          [typeId, cats],
        );
      }
      return { id: typeId };
    });
    if (!result.id) return fail(res, result.status, result.message, result.errors);
    const { rows } = await query(`${LIST} WHERE t.id = $1 GROUP BY t.id`, [result.id]);
    ok(res, out(rows[0]), id ? 'Licence type updated' : 'Licence type created', id ? 200 : 201);
  } catch (e) {
    if (e.code === '23505') return fail(res, 422, 'A licence type with this name already exists', { name: 'A licence type with this name already exists' });
    throw e;
  }
}

r.post('/', requirePerm('settings', 'edit'), h((req, res) => save(req, res, null)));
r.put('/:id', requirePerm('settings', 'edit'), h((req, res) => (isUuid(req.params.id) ? save(req, res, req.params.id) : fail(res, 404, 'Licence type not found'))));

// Deleting a type customers still hold is refused: turn it off instead (it then stops being checked).
r.delete('/:id', requirePerm('settings', 'edit'), h(async (req, res) => {
  if (!isUuid(req.params.id)) return fail(res, 404, 'Licence type not found');
  const used = (await query(`SELECT count(*)::int AS n FROM customer_licences WHERE licence_type_id = $1`, [req.params.id])).rows[0].n;
  if (used) return fail(res, 409, `${used} customer licence${used === 1 ? '' : 's'} use this type. Turn it off instead of deleting it.`);
  const { rowCount } = await query(`DELETE FROM licence_types WHERE id = $1`, [req.params.id]);
  if (!rowCount) return fail(res, 404, 'Licence type not found');
  ok(res, null, 'Licence type deleted');
}));

export default r;
