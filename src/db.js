// Postgres (Supabase) storage shared by the website on Vercel and the bot on the store PC.
import pg from 'pg';
import fs from 'node:fs';

// Return NUMERIC and COUNT(*) values as JS numbers instead of strings.
pg.types.setTypeParser(1700, v => (v === null ? null : parseFloat(v)));
pg.types.setTypeParser(20, v => (v === null ? null : parseInt(v, 10)));

if (!process.env.DATABASE_URL) {
  console.error('DATABASE_URL is not set — add your Supabase connection string to .env (or Vercel env vars).');
}

export const pool = new pg.Pool({
  connectionString: process.env.DATABASE_URL,
  ssl: process.env.DATABASE_URL?.includes('localhost') ? false : { rejectUnauthorized: false },
  max: process.env.VERCEL ? 2 : 5, // serverless functions should hold few connections
});

export const q = async (sql, params = []) => (await pool.query(sql, params)).rows;
export const one = async (sql, params = []) => (await pool.query(sql, params)).rows[0];

/** Run fn(client) inside a transaction. */
export async function tx(fn) {
  const client = await pool.connect();
  try {
    await client.query('BEGIN');
    const r = await fn({ q: async (s, p) => (await client.query(s, p)).rows, one: async (s, p) => (await client.query(s, p)).rows[0] });
    await client.query('COMMIT');
    return r;
  } catch (e) {
    await client.query('ROLLBACK').catch(() => {});
    throw e;
  } finally {
    client.release();
  }
}

export async function setupSchema() {
  const sql = fs.readFileSync(new URL('./schema.sql', import.meta.url), 'utf8');
  await pool.query(sql);
}

export async function openBatch() {
  let b = await one(`SELECT * FROM batches WHERE status='open' LIMIT 1`);
  if (!b) {
    // The partial unique index makes this safe if two requests race.
    await q(`INSERT INTO batches (status) VALUES ('open') ON CONFLICT DO NOTHING`);
    b = await one(`SELECT * FROM batches WHERE status='open' LIMIT 1`);
  }
  return b;
}

const ITEM_SELECT = `
  SELECT i.id, i.order_id, i.product_id, i.request, i.qty, p.name AS product_name, p.code, p.price
  FROM order_items i LEFT JOIN products p ON p.id = i.product_id`;

export const itemsForOrder = orderId => q(`${ITEM_SELECT} WHERE i.order_id=$1 ORDER BY i.id`, [orderId]);

/** Orders matching a WHERE clause, each with its items attached (two queries total). */
export async function ordersWhere(where, params = []) {
  const orders = await q(`SELECT * FROM orders WHERE ${where} ORDER BY lower(irl_name)`, params);
  if (!orders.length) return orders;
  const items = await q(`${ITEM_SELECT} WHERE i.order_id = ANY($1) ORDER BY i.id`, [orders.map(o => o.id)]);
  for (const o of orders) o.items = items.filter(i => i.order_id === o.id);
  return orders;
}

export const storeLinesForBatch = batchId => q(`
  SELECT s.id, s.product_id, s.request, s.qty, p.name AS product_name, p.code, p.price
  FROM store_lines s LEFT JOIN products p ON p.id = s.product_id
  WHERE s.batch_id=$1 ORDER BY s.id`, [batchId]);

export async function searchProducts(text, limit = 25) {
  text = (text || '').trim();
  if (!text) return q(`SELECT * FROM products WHERE active ORDER BY lower(name) LIMIT $1`, [limit]);
  // Every word must appear in the name, code or category.
  const words = text.split(/\s+/).filter(Boolean).slice(0, 8);
  const clause = words.map((_, i) => `(name ILIKE $${i + 1} OR code ILIKE $${i + 1} OR category ILIKE $${i + 1})`).join(' AND ');
  const params = words.map(w => `%${w.replace(/[\\%_]/g, '\\$&')}%`);
  const n = params.length;
  return q(`SELECT * FROM products WHERE active AND ${clause}
    ORDER BY (name ILIKE $${n + 1}) DESC, length(name), lower(name) LIMIT $${n + 2}`,
  [...params, `${text.replace(/[\\%_]/g, '\\$&')}%`, limit]);
}

/** Find or create this customer's order in the open batch, then add an item (merging duplicates). */
export async function addCustomerItem({ irlName, handle, discordId, productId, request, qty }) {
  const batch = await openBatch();
  return tx(async t => {
    // One order per customer per batch; the unique index makes this race-free.
    const order = await t.one(`
      INSERT INTO orders (batch_id, irl_name, discord_handle, discord_id) VALUES ($1,$2,$3,$4)
      ON CONFLICT (batch_id, discord_id) DO UPDATE SET irl_name = excluded.irl_name,
        discord_handle = COALESCE(excluded.discord_handle, orders.discord_handle)
      RETURNING *`, [batch.id, irlName, handle || null, discordId || null]);
    const existing = productId
      ? await t.one(`SELECT id FROM order_items WHERE order_id=$1 AND product_id=$2`, [order.id, productId])
      : await t.one(`SELECT id FROM order_items WHERE order_id=$1 AND product_id IS NULL AND lower(request)=lower($2)`, [order.id, request]);
    if (existing) await t.q(`UPDATE order_items SET qty=qty+$1 WHERE id=$2`, [qty, existing.id]);
    else await t.q(`INSERT INTO order_items (order_id, product_id, request, qty) VALUES ($1,$2,$3,$4)`, [order.id, productId || null, request, qty]);
    return order.id;
  });
}

export const rememberCustomer = (discordId, irlName, handle) => q(`
  INSERT INTO customers (discord_id, irl_name, discord_handle) VALUES ($1,$2,$3)
  ON CONFLICT (discord_id) DO UPDATE SET irl_name=excluded.irl_name, discord_handle=excluded.discord_handle`,
[discordId, irlName, handle]);

export const getCustomer = discordId => one(`SELECT * FROM customers WHERE discord_id=$1`, [discordId]);
