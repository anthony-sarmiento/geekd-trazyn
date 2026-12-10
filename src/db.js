// Postgres (Supabase) storage shared by the website on Vercel and the bot on the store PC.
import pg from 'pg';
import fs from 'node:fs';
import { buildIndex, fuzzySearch } from './fuzzy.js';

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
  SELECT i.id, i.order_id, i.product_id, i.request, i.qty, i.out_of_stock, i.oos_notified_at, i.created_at,
         p.name AS product_name, p.code, COALESCE(i.unit_price, p.price) AS price, p.category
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
  SELECT s.id, s.product_id, s.request, s.qty, p.name AS product_name, p.code, COALESCE(s.unit_price, p.price) AS price
  FROM store_lines s LEFT JOIN products p ON p.id = s.product_id
  WHERE s.batch_id=$1 ORDER BY s.id`, [batchId]);

// The catalog is kept in memory for fast, typo-tolerant search (refreshed every minute).
let catalogCache = null, catalogLoadedAt = 0, catalogLoading = null;
export async function catalogIndex(maxAgeMs = 60_000) {
  if (catalogCache && Date.now() - catalogLoadedAt < maxAgeMs) return catalogCache;
  catalogLoading ??= q(`SELECT id, name, raw_name, code, price, retail, category, system FROM products WHERE active`)
    .then(rows => { catalogCache = buildIndex(rows); catalogLoadedAt = Date.now(); return catalogCache; })
    .finally(() => { catalogLoading = null; });
  // Stale-while-revalidate: once loaded, never make a caller wait on the database for a refresh
  // (Discord autocomplete must answer within 3 seconds).
  if (catalogCache) { catalogLoading.catch(() => {}); return catalogCache; }
  return catalogLoading;
}
export function invalidateCatalog() { catalogLoadedAt = 0; }

/** Fuzzy product search; each result carries a `score` (>= ~0.6 is a confident match). */
export async function searchProducts(text, limit = 25) {
  text = (text || '').trim();
  if (!text) return q(`SELECT * FROM products WHERE active ORDER BY lower(name) LIMIT $1`, [limit]);
  return fuzzySearch(await catalogIndex(), text, limit).map(r => ({ ...r.product, score: r.score }));
}

/** Find or create this customer's order in the open batch, then add an item (merging duplicates). */
/** Thrown by addCustomerItem when a player would go over the per-item limit. `have` = how many they already requested. */
export class QtyLimitError extends Error {
  constructor(have, max) { super(`Limit of ${max} per item`); this.have = have; this.max = max; }
}

export async function addCustomerItem({ irlName, handle, discordId, productId, request, qty, maxQty = null }) {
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
    if (maxQty != null) {
      // Checked inside the transaction (row locked) so two quick confirms can't slip past the limit together.
      const have = existing ? (await t.one(`SELECT qty FROM order_items WHERE id=$1 FOR UPDATE`, [existing.id])).qty : 0;
      if (have + qty > maxQty) throw new QtyLimitError(have, maxQty); // rolls back, nothing is saved
    }
    if (existing) await t.q(`UPDATE order_items SET qty=qty+$1 WHERE id=$2`, [qty, existing.id]);
    else await t.q(`INSERT INTO order_items (order_id, product_id, request, qty) VALUES ($1,$2,$3,$4)`, [order.id, productId || null, request, qty]);
    return order.id;
  });
}

export const rememberCustomer = (discordId, irlName, handle, channelId = null) => q(`
  INSERT INTO customers (discord_id, irl_name, discord_handle, channel_id) VALUES ($1,$2,$3,$4)
  ON CONFLICT (discord_id) DO UPDATE SET irl_name=excluded.irl_name, discord_handle=excluded.discord_handle,
    channel_id = COALESCE(excluded.channel_id, customers.channel_id)`,
[discordId, irlName, handle, channelId]);

export const getCustomer = discordId => one(`SELECT * FROM customers WHERE discord_id=$1`, [discordId]);

/** Record something in the activity log. Never lets a logging problem break the action itself. */
export async function logActivity(actor, source, action) {
  try {
    await q(`INSERT INTO activity (actor, source, action) VALUES ($1,$2,$3)`,
      [String(actor || 'Unknown').slice(0, 80), source, String(action).slice(0, 500)]);
    if (Math.random() < 0.02) await q(`DELETE FROM activity WHERE at < now() - interval '2 years'`);
  } catch (e) { console.error('[activity]', e.message); }
}
