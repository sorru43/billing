// Writes a product's past stock moves straight into the database: [[days ago, reason, delta], ...], oldest
// first, at one location, with its count and the product's total kept in step. Every real move is dated now.
export async function history(db, productId, locationId, moves) {
  await db.query(`INSERT INTO product_stock (product_id, location_id) VALUES ($1, $2) ON CONFLICT DO NOTHING`, [productId, locationId]);
  for (const [ago, reason, delta] of moves) {
    const { rows } = await db.query(`UPDATE product_stock SET quantity = quantity + $3 WHERE product_id = $1 AND location_id = $2 RETURNING quantity`, [productId, locationId, delta]);
    await db.query(`UPDATE products SET quantity = quantity + $2 WHERE id = $1`, [productId, delta]);
    await db.query(
      `INSERT INTO stock_movements (product_id, product_name, location_id, delta, balance_after, reason, created_at)
       SELECT id, name, $2, $3, $4, $5, now() - make_interval(days => $6) FROM products WHERE id = $1`,
      [productId, locationId, delta, rows[0].quantity, reason, ago],
    );
  }
}
