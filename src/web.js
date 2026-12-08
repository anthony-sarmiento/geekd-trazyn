// The management website ("the Tomb"): REST API + static front end + generated documents.
// Runs on Vercel (api/index.js imports `app`) or locally via `npm run web`.
import express from 'express';
import crypto from 'node:crypto';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { q, one, tx, openBatch, ordersWhere, searchProducts, addCustomerItem, invalidateCatalog } from './db.js';
import { importCsv } from './catalog.js';
import { customerName } from './names.js';
import { ownerDoc, distributorDoc, staffDoc } from './docs.js';

const PUBLIC = path.join(path.dirname(fileURLToPath(import.meta.url)), '..', 'public');
const COOKIE = 'wraith_session';
const secret = () => {
  if (!process.env.SESSION_SECRET) throw new Error('SESSION_SECRET is not set');
  return process.env.SESSION_SECRET;
};
const sign = v => crypto.createHmac('sha256', secret()).update(v).digest('hex');

function readCookie(req, name) {
  const m = (req.headers.cookie || '').split(';').map(s => s.trim()).find(s => s.startsWith(name + '='));
  return m ? decodeURIComponent(m.slice(name.length + 1)) : null;
}
function isAuthed(req) {
  if (!process.env.ADMIN_PASSWORD) return !process.env.VERCEL; // never run open on the internet
  const [exp, sig] = (readCookie(req, COOKIE) || '').split('.');
  if (!exp || !sig) return false;
  const expected = Buffer.from(sign(exp)), given = Buffer.from(sig);
  return given.length === expected.length && crypto.timingSafeEqual(given, expected) && Number(exp) > Date.now();
}
function passwordOk(given) {
  const a = Buffer.from(String(given || '')), b = Buffer.from(process.env.ADMIN_PASSWORD || '');
  return a.length === b.length && b.length > 0 && crypto.timingSafeEqual(a, b);
}

const int = v => { const n = parseInt(v, 10); return Number.isFinite(n) ? n : null; };
const num = v => (v === '' || v == null || !Number.isFinite(Number(v)) ? null : Number(v));
const productById = id => (id ? one(`SELECT * FROM products WHERE id=$1`, [int(id)]) : null);

async function botStatus() {
  const hb = await one(`SELECT tag, seen_at FROM bot_heartbeat WHERE id=1`);
  if (!hb) return 'never connected';
  return Date.now() - new Date(hb.seen_at).getTime() < 90_000 ? `online as ${hb.tag}` : 'offline';
}

export const app = express();
app.disable('x-powered-by');
app.use(express.json({ limit: '4mb' }));
app.use(express.text({ limit: '4mb', type: 'text/*' }));

// ---- auth ----
app.get('/login', (req, res) => res.sendFile(path.join(PUBLIC, 'login.html')));
app.post('/login', express.urlencoded({ extended: false }), (req, res) => {
  if (!passwordOk(req.body?.password)) return res.redirect('/login?bad=1');
  const exp = String(Date.now() + 30 * 24 * 3600 * 1000);
  const secure = process.env.VERCEL ? '; Secure' : '';
  res.setHeader('Set-Cookie', `${COOKIE}=${exp}.${sign(exp)}; HttpOnly; SameSite=Lax; Path=/; Max-Age=${30 * 24 * 3600}${secure}`);
  res.redirect('/');
});
app.get('/logout', (req, res) => { res.setHeader('Set-Cookie', `${COOKIE}=; Path=/; Max-Age=0`); res.redirect('/login'); });

const PUBLIC_ASSETS = /^\/(style|doc)\.css$|^\/favicon\.svg$/;
app.use((req, res, next) => {
  if (PUBLIC_ASSETS.test(req.path) || isAuthed(req)) return next();
  if (req.path.startsWith('/api/')) return res.status(401).json({ error: 'Not logged in' });
  res.redirect('/login');
});
app.use(express.static(PUBLIC));

// ---- state ----
app.get('/api/state', async (req, res) => {
  const batch = await openBatch();
  const [orders, bot, count, recent] = await Promise.all([
    ordersWhere('batch_id=$1', [batch.id]),
    botStatus(),
    one(`SELECT COUNT(*) AS n FROM products WHERE active`),
    q(`SELECT i.qty, i.created_at, COALESCE(p.name, i.request) AS item, o.irl_name
       FROM order_items i JOIN orders o ON o.id = i.order_id LEFT JOIN products p ON p.id = i.product_id
       WHERE o.batch_id = $1 ORDER BY i.created_at DESC LIMIT 8`, [batch.id]),
  ]);
  // Compare unmatched requests against the GW sheet and offer the closest products.
  for (const o of orders) for (const i of o.items) {
    if (!i.product_id) i.suggestions = (await searchProducts(i.request, 3)).map(p => ({ id: p.id, name: p.name, code: p.code, price: p.price }));
  }
  res.json({ batch, orders, bot, productCount: count.n, recent });
});

// ---- catalog ----
app.get('/api/products', async (req, res) => {
  res.json(await searchProducts(req.query.q, Math.min(int(req.query.limit) || 100, 1000)));
});
app.post('/api/products', async (req, res) => {
  const { name, code, price, category } = req.body;
  if (!name?.trim()) return res.status(400).json({ error: 'Name is required' });
  const r = await one(`INSERT INTO products (name, code, price, category) VALUES ($1,$2,$3,$4) RETURNING id`,
    [name.trim(), code?.trim() || null, num(price), category?.trim() || null]);
  invalidateCatalog();
  res.json(r);
});
app.put('/api/products/:id', async (req, res) => {
  const { name, code, price, category } = req.body;
  if (!name?.trim()) return res.status(400).json({ error: 'Name is required' });
  await q(`UPDATE products SET name=$1, code=$2, price=$3, category=$4 WHERE id=$5`,
    [name.trim(), code?.trim() || null, num(price), category?.trim() || null, int(req.params.id)]);
  invalidateCatalog();
  res.json({ ok: true });
});
app.delete('/api/products/:id', async (req, res) => {
  // Soft-delete so past orders keep their names and prices.
  await q(`UPDATE products SET active=FALSE WHERE id=$1`, [int(req.params.id)]);
  invalidateCatalog();
  res.json({ ok: true });
});
app.post('/api/products/import', async (req, res) => {
  try { const r = await importCsv(typeof req.body === 'string' ? req.body : req.body.csv); invalidateCatalog(); res.json(r); }
  catch (e) { res.status(400).json({ error: e.message }); }
});

// ---- customer orders ----
app.post('/api/orders', async (req, res) => {
  const { irl_name, discord_handle, product_id, request, qty } = req.body;
  if (!irl_name?.trim()) return res.status(400).json({ error: 'Name is required' });
  const p = await productById(product_id);
  const what = p?.name || request?.trim();
  if (!what) return res.status(400).json({ error: 'Pick a product' });
  // Hand-entered orders are keyed by handle (or name) so adding twice for the same person merges.
  const key = `manual:${(discord_handle?.trim() || irl_name.trim()).toLowerCase()}`;
  const id = await addCustomerItem({ irlName: irl_name.trim(), handle: discord_handle?.trim(), discordId: key, productId: p?.id, request: what, qty: Math.max(1, int(qty) || 1) });
  res.json({ id });
});
app.put('/api/orders/:id', async (req, res) => {
  const o = await one(`SELECT * FROM orders WHERE id=$1`, [int(req.params.id)]);
  if (!o) return res.status(404).json({ error: 'No such order' });
  const b = { ...o, ...req.body };
  if (!['requested', 'ordered', 'arrived', 'picked_up'].includes(b.status)) return res.status(400).json({ error: 'Bad status' });
  await q(`UPDATE orders SET irl_name=$1, discord_handle=$2, prepaid=$3, status=$4, notes=$5 WHERE id=$6`,
    [b.irl_name, b.discord_handle, !!b.prepaid, b.status, b.notes ?? null, o.id]);
  res.json({ ok: true });
});
app.delete('/api/orders/:id', async (req, res) => {
  await q(`DELETE FROM orders WHERE id=$1`, [int(req.params.id)]);
  res.json({ ok: true });
});
app.put('/api/items/:id', async (req, res) => {
  const it = await one(`SELECT * FROM order_items WHERE id=$1`, [int(req.params.id)]);
  if (!it) return res.status(404).json({ error: 'No such item' });
  const qty = req.body.qty !== undefined ? int(req.body.qty) : it.qty;
  const pid = req.body.product_id !== undefined ? int(req.body.product_id) : it.product_id;
  await q(`UPDATE order_items SET qty=$1, product_id=$2 WHERE id=$3`, [Math.max(1, qty || 1), pid, it.id]);
  res.json({ ok: true });
});
app.delete('/api/items/:id', async (req, res) => {
  await tx(async t => {
    const it = await t.one(`DELETE FROM order_items WHERE id=$1 RETURNING order_id`, [int(req.params.id)]);
    if (it) await t.q(`DELETE FROM orders o WHERE o.id=$1 AND NOT EXISTS (SELECT 1 FROM order_items WHERE order_id=o.id)`, [it.order_id]);
  });
  res.json({ ok: true });
});
// ---- out of stock ----
export const OOS_MESSAGE = 'Your order has been received, but is currently out of stock on the GW website, I will approach you when updates arrive';
export const BACK_IN_STOCK_MESSAGE = 'News from the warp: your order is back in stock, and shipment protocols will begin soon. Thank you for your patience.';

app.post('/api/items/:id/out-of-stock', async (req, res) => {
  const it = await one(`
    SELECT i.*, o.discord_id, o.irl_name, p.name AS product_name, p.category
    FROM order_items i JOIN orders o ON o.id = i.order_id LEFT JOIN products p ON p.id = i.product_id
    WHERE i.id=$1`, [int(req.params.id)]);
  if (!it) return res.status(404).json({ error: 'No such item' });
  const outOfStock = req.body?.out_of_stock !== false;
  const fromDiscord = it.discord_id && !it.discord_id.startsWith('manual:');
  // Customer-facing name: paints show as the single bottle, never the trade 6-pack.
  const item = it.product_id ? customerName(it.product_name, it.category) : it.request;

  let message = null, tone = null;
  if (fromDiscord && outOfStock && !it.out_of_stock && !it.oos_notified_at) { message = OOS_MESSAGE; tone = 'out'; }
  if (fromDiscord && !outOfStock && it.out_of_stock) { message = BACK_IN_STOCK_MESSAGE; tone = 'back'; }

  await tx(async t => {
    // Back in stock clears the "notified" mark, so if it sells out again the customer hears about it again.
    await t.q(`UPDATE order_items SET out_of_stock=$1,
        oos_notified_at = CASE WHEN $2 = 'out' THEN now() WHEN NOT $1 THEN NULL ELSE oos_notified_at END
      WHERE id=$3`, [outOfStock, tone, it.id]);
    if (message) await t.q(`INSERT INTO outbox (discord_id, message, tone) VALUES ($1,$2,$3)`,
      [it.discord_id, `**${item} ×${it.qty}**\n\n${message}`, tone]);
  });
  res.json({ ok: true, notified: !!message, tone, bot: message ? await botStatus() : undefined, manual: !fromDiscord });
});

// ---- batches ----
app.post('/api/batch/submit', async (req, res) => {
  const batch = await openBatch();
  let carried = 0;
  await tx(async t => {
    await t.q(`UPDATE batches SET status='submitted', submitted_at=now() WHERE id=$1`, [batch.id]);
    await t.q(`UPDATE orders SET status='ordered' WHERE batch_id=$1 AND status='requested'`, [batch.id]);
    // Out-of-stock requests weren't ordered: carry them into the next order so they aren't forgotten.
    const oos = await t.q(`SELECT i.id, o.id AS order_id, o.irl_name, o.discord_handle, o.discord_id, o.prepaid
      FROM order_items i JOIN orders o ON o.id=i.order_id WHERE o.batch_id=$1 AND i.out_of_stock`, [batch.id]);
    if (oos.length) {
      const next = await t.one(`INSERT INTO batches (status) VALUES ('open') RETURNING id`);
      for (const i of oos) {
        const o = await t.one(`INSERT INTO orders (batch_id, irl_name, discord_handle, discord_id, prepaid) VALUES ($1,$2,$3,$4,$5)
          ON CONFLICT (batch_id, discord_id) DO UPDATE SET irl_name=excluded.irl_name RETURNING id`,
        [next.id, i.irl_name, i.discord_handle, i.discord_id, i.prepaid]);
        await t.q(`UPDATE order_items SET order_id=$1 WHERE id=$2`, [o.id, i.id]);
        carried++;
      }
      await t.q(`DELETE FROM orders o WHERE o.batch_id=$1 AND NOT EXISTS (SELECT 1 FROM order_items WHERE order_id=o.id)`, [batch.id]);
    }
  });
  await openBatch();
  res.json({ submitted: batch.id, carried });
});
app.get('/api/batches', async (req, res) => {
  res.json(await q(`
    SELECT b.*, (SELECT COUNT(*) FROM orders o WHERE o.batch_id=b.id) AS orders,
           (SELECT COUNT(*) FROM store_lines s WHERE s.batch_id=b.id) AS store_lines
    FROM batches b WHERE b.status='submitted' ORDER BY b.id DESC`));
});
// ---- documents ----
const docRoute = fn => async (req, res) => {
  const batchId = req.params.batch === 'current' ? (await openBatch()).id : int(req.params.batch);
  const html = batchId && await fn(batchId);
  if (!html) return res.status(404).send('No such batch');
  res.type('html').send(html);
};
app.get('/docs/:batch/owner', docRoute(ownerDoc));
app.get('/docs/:batch/distributor', docRoute(distributorDoc));
app.get('/docs/:batch/staff', docRoute(staffDoc));

app.use((err, req, res, next) => {
  console.error('[web]', err);
  res.status(500).json({ error: err.message });
});

export function startWeb() {
  const port = Number(process.env.PORT) || 3000;
  app.listen(port, () => console.log(`[web] the Tomb is open at http://localhost:${port}`));
}
