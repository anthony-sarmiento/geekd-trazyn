// The management website ("the Tomb"): REST API + static front end + generated documents.
// Runs on Vercel (api/index.js imports `app`) or locally via `npm run web`.
import express from 'express';
import crypto from 'node:crypto';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { q, one, tx, openBatch, ordersWhere, storeLinesForBatch, searchProducts, addCustomerItem, invalidateCatalog, logActivity } from './db.js';
import { importCsv } from './catalog.js';
import { customerName, mdSafe } from './names.js';
import { handleInteraction, verifySignature, later } from './interactions.js';
import { deliverOutbox } from './discord.js';
import { ownerDoc, distributorDoc, staffDoc } from './docs.js';

const PUBLIC = path.join(path.dirname(fileURLToPath(import.meta.url)), '..', 'public');
const ASSETS = path.join(PUBLIC, 'assets'); // css, icons, small scripts — public (Vercel serves these directly)
const COOKIE = 'wraith_session';
const secret = () => {
  if (!process.env.SESSION_SECRET) throw new Error('SESSION_SECRET is not set');
  return process.env.SESSION_SECRET;
};
// Sessions are tied to the current password: changing ADMIN_PASSWORD logs every browser out.
const sign = v => crypto.createHmac('sha256', secret()).update(`${v}:${process.env.ADMIN_PASSWORD || ''}`).digest('hex');

function readCookie(req, name) {
  const m = (req.headers.cookie || '').split(';').map(s => s.trim()).find(s => s.startsWith(name + '='));
  return m ? decodeURIComponent(m.slice(name.length + 1)) : null;
}
// The cookie is "expiry.name.signature": the name staff typed at login, so the activity log can say who did what.
// Returns that name if the session is valid, otherwise null.
function sessionName(req) {
  if (!process.env.ADMIN_PASSWORD) return process.env.VERCEL ? null : 'Local'; // never run open on the internet
  const [exp, name, sig] = (readCookie(req, COOKIE) || '').split('.');
  if (!exp || !name || !sig) return null;
  const expected = Buffer.from(sign(`${exp}.${name}`)), given = Buffer.from(sig);
  const ok = given.length === expected.length && crypto.timingSafeEqual(given, expected) && Number(exp) > Date.now();
  return ok ? Buffer.from(name, 'base64url').toString('utf8') : null;
}
function passwordOk(given) {
  const a = Buffer.from(String(given || '')), b = Buffer.from(process.env.ADMIN_PASSWORD || '');
  return a.length === b.length && b.length > 0 && crypto.timingSafeEqual(a, b);
}

const int = v => { const n = parseInt(v, 10); return Number.isFinite(n) ? n : null; };
const num = v => (v === '' || v == null || !Number.isFinite(Number(v)) ? null : Number(v));
const log = (req, action) => logActivity(req.actor, 'site', action);
const money = v => (v == null ? 'no price' : `$${Number(v).toFixed(2)}`);
const STATUS_WORDS = { requested: 'Requested', ordered: 'Ordered', arrived: 'Arrived', picked_up: 'Picked up' };
// An order line with who it belongs to, for log messages.
const itemInfo = id => one(`SELECT i.*, o.irl_name, COALESCE(p.name, i.request) AS label
  FROM order_items i JOIN orders o ON o.id = i.order_id LEFT JOIN products p ON p.id = i.product_id WHERE i.id=$1`, [id]);
const storeInfo = id => one(`SELECT s.*, COALESCE(p.name, s.request) AS label FROM store_lines s
  LEFT JOIN products p ON p.id = s.product_id WHERE s.id=$1`, [id]);
const productById = id => (id ? one(`SELECT * FROM products WHERE id=$1`, [int(id)]) : null);

async function botStatus() {
  if (!process.env.DISCORD_TOKEN || !process.env.DISCORD_PUBLIC_KEY) return 'not configured';
  const failed = await one(`SELECT COUNT(*) AS n FROM outbox WHERE status='failed' AND created_at > now() - interval '1 day'`);
  return failed.n ? `online · ${failed.n} DM(s) failed today` : 'online';
}

// Deliver queued DMs right away, then report how this order's newest DM went:
// { dmFailed } if Discord refused it outright, { dmChannel } if it was posted as a channel @mention instead.
async function sendNow(orderId) {
  await deliverOutbox();
  const last = await one(`SELECT status FROM outbox WHERE order_id=$1 ORDER BY id DESC LIMIT 1`, [orderId]);
  return { dmFailed: last?.status === 'failed', dmChannel: last?.status === 'channel' };
}

// Attach each order's newest DM if Discord refused it. Older failures are superseded by whatever was
// sent after them (e.g. out of stock → back in stock), so only the latest one is offered for resending.
async function withDmFailures(orders) {
  if (!orders.length) return orders;
  const failed = await q(`SELECT * FROM (
      SELECT DISTINCT ON (order_id) id, order_id, tone, error, status, created_at FROM outbox
      WHERE order_id = ANY($1) ORDER BY order_id, id DESC) latest
    WHERE status IN ('failed','channel')`, [orders.map(o => o.id)]);
  for (const o of orders) o.dm_failed = failed.filter(f => f.order_id === o.id);
  return orders;
}

export const app = express();
app.disable('x-powered-by');
app.set('trust proxy', true); // Vercel's proxy sets X-Forwarded-For; needed for per-IP login limits

// Browser security headers. No inline scripts anywhere, so scripts are locked to this site.
const CSP = [
  "default-src 'self'", "script-src 'self'", "style-src 'self' 'unsafe-inline' https://fonts.googleapis.com", "img-src 'self' data:",
  "connect-src 'self'", "font-src 'self' https://fonts.gstatic.com", "object-src 'none'", "base-uri 'none'", "form-action 'self'", "frame-ancestors 'none'",
].join('; ');
app.use((req, res, next) => {
  res.setHeader('Content-Security-Policy', CSP);
  res.setHeader('X-Frame-Options', 'DENY');
  res.setHeader('X-Content-Type-Options', 'nosniff');
  res.setHeader('Referrer-Policy', 'same-origin');
  res.setHeader('Permissions-Policy', 'camera=(), microphone=(), geolocation=()');
  if (!req.path.startsWith('/assets') && !/\.(css|svg|js)$/.test(req.path)) res.setHeader('Cache-Control', 'no-store');
  next();
});

// ---- Discord interactions endpoint (the bot). Must read the raw body to check Discord's signature. ----
app.post('/interactions', express.raw({ type: '*/*', limit: '1mb' }), async (req, res) => {
  const raw = Buffer.isBuffer(req.body) ? req.body : Buffer.from(typeof req.body === 'string' ? req.body : JSON.stringify(req.body ?? ''));
  if (!verifySignature(raw, req.get('x-signature-ed25519'), req.get('x-signature-timestamp'))) {
    return res.status(401).send('invalid request signature');
  }
  res.json(await handleInteraction(JSON.parse(raw.toString('utf8'))));
});
app.use(express.json({ limit: '4mb' }));
app.use(express.text({ limit: '4mb', type: 'text/*' }));

// ---- auth ----
app.get('/login', (req, res) => res.sendFile(path.join(PUBLIC, 'login.html')));
// Brute-force protection (kept in the database, since each Vercel request may be a fresh instance):
// 10 wrong passwords from one address, or 100 from everywhere, in 15 minutes locks login for a while.
const LOGIN_WINDOW = "now() - interval '15 minutes'";
app.post('/login', express.urlencoded({ extended: false }), async (req, res) => {
  const ip = String(req.get('x-real-ip') || req.ip || 'unknown').slice(0, 64); // Vercel sets x-real-ip itself
  const r = await one(`SELECT COUNT(*) FILTER (WHERE ip=$1) AS mine, COUNT(*) AS everyone FROM login_failures WHERE at > ${LOGIN_WINDOW}`, [ip]);
  if (r.mine >= 10 || r.everyone >= 100) return res.redirect('/login?locked=1');
  if (!passwordOk(req.body?.password)) {
    await q(`INSERT INTO login_failures (ip) VALUES ($1)`, [ip]);
    await q(`DELETE FROM login_failures WHERE at < now() - interval '1 day'`);
    return res.redirect('/login?bad=1');
  }
  const who = String(req.body?.name || '').replace(/\s+/g, ' ').trim().slice(0, 40);
  if (!who) return res.redirect('/login?noname=1');
  await q(`DELETE FROM login_failures WHERE ip=$1`, [ip]);
  const exp = String(Date.now() + 30 * 24 * 3600 * 1000);
  const value = `${exp}.${Buffer.from(who).toString('base64url')}`;
  const secure = process.env.VERCEL ? '; Secure' : '';
  res.setHeader('Set-Cookie', `${COOKIE}=${value}.${sign(value)}; HttpOnly; SameSite=Lax; Path=/; Max-Age=${30 * 24 * 3600}${secure}`);
  await logActivity(who, 'site', 'Logged in');
  res.redirect('/');
});
app.get('/logout', (req, res) => { res.setHeader('Set-Cookie', `${COOKIE}=; Path=/; Max-Age=0`); res.redirect('/login'); });

app.use(express.static(ASSETS)); // locally; on Vercel these are served before the app is reached
app.use((req, res, next) => {
  req.actor = sessionName(req);
  if (req.actor) return next();
  if (req.path.startsWith('/api/')) return res.status(401).json({ error: 'Not logged in' });
  res.redirect('/login');
});
// Refuse changes that come from another website (cross-site request forgery), as a second line of defence
// behind the SameSite cookie.
app.use((req, res, next) => {
  if (req.method === 'GET' || req.method === 'HEAD') return next();
  const site = req.get('sec-fetch-site');
  const origin = req.get('origin');
  const sameOrigin = site ? site === 'same-origin' : !origin || new URL(origin).host === req.get('host');
  if (!sameOrigin) return res.status(403).json({ error: 'Cross-site request refused' });
  next();
});
app.use(express.static(PUBLIC, { index: 'index.html' }));

// ---- state ----
app.get('/api/state', async (req, res) => {
  const batch = await openBatch();
  const [orders, store, bot, count, recent] = await Promise.all([
    ordersWhere('batch_id=$1', [batch.id]).then(withDmFailures),
    storeLinesForBatch(batch.id),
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
  for (const s of store) {
    if (!s.product_id) s.suggestions = (await searchProducts(s.request, 3)).map(p => ({ id: p.id, name: p.name, code: p.code, price: p.price }));
  }
  res.json({ batch, orders, store, bot, productCount: count.n, recent, me: req.actor });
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
  await log(req, `Added product ${name.trim()} (${money(num(price))})`);
  res.json(r);
});
app.put('/api/products/:id', async (req, res) => {
  const { name, code, price, category } = req.body;
  if (!name?.trim()) return res.status(400).json({ error: 'Name is required' });
  const old = await productById(req.params.id);
  if (!old) return res.status(404).json({ error: 'No such product' });
  await q(`UPDATE products SET name=$1, code=$2, price=$3, category=$4 WHERE id=$5`,
    [name.trim(), code?.trim() || null, num(price), category?.trim() || null, old.id]);
  invalidateCatalog();
  const changes = [];
  if (old.name !== name.trim()) changes.push(`renamed to ${name.trim()}`);
  if (Number(old.price) !== Number(num(price)) || (old.price == null) !== (num(price) == null)) changes.push(`price ${money(old.price)} → ${money(num(price))}`);
  if ((old.code || null) !== (code?.trim() || null)) changes.push(`code ${old.code || 'none'} → ${code?.trim() || 'none'}`);
  if ((old.category || null) !== (category?.trim() || null)) changes.push(`category ${old.category || 'none'} → ${category?.trim() || 'none'}`);
  if (changes.length) await log(req, `Edited product ${old.name}: ${changes.join(', ')}`);
  res.json({ ok: true });
});
app.delete('/api/products/:id', async (req, res) => {
  // Soft-delete so past orders keep their names and prices.
  const p = await one(`UPDATE products SET active=FALSE WHERE id=$1 AND active RETURNING name`, [int(req.params.id)]);
  invalidateCatalog();
  if (p) await log(req, `Removed product ${p.name} from the catalog`);
  res.json({ ok: true });
});
app.post('/api/products/import', async (req, res) => {
  try {
    const r = await importCsv(typeof req.body === 'string' ? req.body : req.body.csv);
    invalidateCatalog();
    await log(req, `Imported the catalog spreadsheet: ${r.added} new, ${r.updated} updated, ${r.hidden || 0} hidden`);
    res.json(r);
  }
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
  await log(req, `Added ${what} ×${Math.max(1, int(qty) || 1)} for ${irl_name.trim()}`);
  res.json({ id });
});
app.put('/api/orders/:id', async (req, res) => {
  const o = await one(`SELECT * FROM orders WHERE id=$1`, [int(req.params.id)]);
  if (!o) return res.status(404).json({ error: 'No such order' });
  const b = { ...o, ...req.body };
  if (!['requested', 'ordered', 'arrived', 'picked_up'].includes(b.status)) return res.status(400).json({ error: 'Bad status' });
  await q(`UPDATE orders SET irl_name=$1, discord_handle=$2, prepaid=$3, status=$4, notes=$5 WHERE id=$6`,
    [b.irl_name, b.discord_handle, !!b.prepaid, b.status, b.notes ?? null, o.id]);
  const changes = [];
  if (b.irl_name !== o.irl_name) changes.push(`name → ${b.irl_name}`);
  if ((b.discord_handle || '') !== (o.discord_handle || '')) changes.push(`Discord → ${b.discord_handle || 'none'}`);
  if (!!b.prepaid !== !!o.prepaid) changes.push(b.prepaid ? 'marked prepaid' : 'unmarked prepaid');
  if (b.status !== o.status) changes.push(`status ${STATUS_WORDS[o.status]} → ${STATUS_WORDS[b.status]}`);
  if ((b.notes ?? '') !== (o.notes ?? '')) changes.push(b.notes ? `notes: "${String(b.notes).slice(0, 120)}"` : 'cleared notes');
  if (changes.length) await log(req, `Edited ${o.irl_name}'s order: ${changes.join(', ')}`);
  res.json({ ok: true });
});
app.delete('/api/orders/:id', async (req, res) => {
  const id = int(req.params.id);
  const gone = await tx(async t => {
    await t.q(`DELETE FROM outbox WHERE order_id=$1 AND status <> 'pending'`, [id]);
    return t.one(`DELETE FROM orders WHERE id=$1 RETURNING irl_name, batch_id`, [id]); // items go with it (ON DELETE CASCADE)
  });
  if (gone) await log(req, `Deleted ${gone.irl_name}'s order (order #${gone.batch_id})`);
  res.json({ ok: true });
});
app.put('/api/items/:id', async (req, res) => {
  const it = await itemInfo(int(req.params.id));
  if (!it) return res.status(404).json({ error: 'No such item' });
  const qty = Math.max(1, (req.body.qty !== undefined ? int(req.body.qty) : it.qty) || 1);
  const pid = req.body.product_id !== undefined ? int(req.body.product_id) : it.product_id;
  await q(`UPDATE order_items SET qty=$1, product_id=$2 WHERE id=$3`, [qty, pid, it.id]);
  if (qty !== it.qty) await log(req, `Changed ${it.irl_name}'s ${it.label} from ×${it.qty} to ×${qty}`);
  if (pid !== it.product_id) {
    const p = pid && await productById(pid);
    await log(req, p ? `Matched ${it.irl_name}'s "${it.request}" to ${p.name}` : `Unmatched ${it.irl_name}'s ${it.label}`);
  }
  res.json({ ok: true });
});
app.delete('/api/items/:id', async (req, res) => {
  const info = await itemInfo(int(req.params.id));
  await tx(async t => {
    const it = await t.one(`DELETE FROM order_items WHERE id=$1 RETURNING order_id`, [int(req.params.id)]);
    if (it) await t.q(`DELETE FROM orders o WHERE o.id=$1 AND NOT EXISTS (SELECT 1 FROM order_items WHERE order_id=o.id)`, [it.order_id]);
  });
  if (info) await log(req, `Removed ${info.label} ×${info.qty} from ${info.irl_name}'s order`);
  res.json({ ok: true });
});
// ---- out of stock ----
export const OOS_MESSAGE = 'Your order has been received, but is currently out of stock on the GW website, I will approach you when updates arrive';
export const SHIPPED_MESSAGE = "The shipment protocols on your order(s) have begun. Canoptek Scarabs will be delivering the payload to GEEK'D. You will be updated when it arrives.";
export const arrivedMessage = items => `Your order of ${items} has arrived to GEEKD. We tolerate your cooperation.`;
const itemName = i => (i.product_id ? customerName(i.product_name, i.category) : mdSafe(i.request));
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
  const item = it.product_id ? customerName(it.product_name, it.category) : mdSafe(it.request);

  let message = null, tone = null;
  if (fromDiscord && outOfStock && !it.out_of_stock && !it.oos_notified_at) { message = OOS_MESSAGE; tone = 'out'; }
  if (fromDiscord && !outOfStock && it.out_of_stock) { message = BACK_IN_STOCK_MESSAGE; tone = 'back'; }

  await tx(async t => {
    // Back in stock clears the "notified" mark, so if it sells out again the customer hears about it again.
    await t.q(`UPDATE order_items SET out_of_stock=$1,
        oos_notified_at = CASE WHEN $2 = 'out' THEN now() WHEN NOT $1 THEN NULL ELSE oos_notified_at END
      WHERE id=$3`, [outOfStock, tone, it.id]);
    if (message) await t.q(`INSERT INTO outbox (discord_id, message, tone, order_id) VALUES ($1,$2,$3,$4)`,
      [it.discord_id, `**${item} ×${it.qty}**\n\n${message}`, tone, it.order_id]);
  });
  // Send now (not in the background) so the page can say straight away whether Discord accepted it.
  const dm = message ? await sendNow(it.order_id) : {};
  if (outOfStock !== !!it.out_of_stock) {
    const how = !message ? '' : dm.dmFailed ? ' (DM failed)' : dm.dmChannel ? ' (posted in channel)' : ' (DM sent)';
    await log(req, `Marked ${it.irl_name}'s ${it.product_name || it.request} ${outOfStock ? 'out of stock' : 'back in stock'}${how}`);
  }
  res.json({ ok: true, notified: !!message, ...dm, tone, bot: message ? await botStatus() : undefined, manual: !fromDiscord });
});

// ---- shelf orders (the store's own restock, not from players) ----
app.post('/api/store', async (req, res) => {
  const { product_id, request, qty } = req.body;
  const p = await productById(product_id);
  if (!p && !request?.trim()) return res.status(400).json({ error: 'Pick a product' });
  const batch = await openBatch();
  const n = Math.max(1, int(qty) || 1);
  const existing = p && await one(`SELECT id FROM store_lines WHERE batch_id=$1 AND product_id=$2`, [batch.id, p.id]);
  if (existing) await q(`UPDATE store_lines SET qty=qty+$1 WHERE id=$2`, [n, existing.id]);
  else await q(`INSERT INTO store_lines (batch_id, product_id, request, qty) VALUES ($1,$2,$3,$4)`, [batch.id, p?.id ?? null, p?.name || request.trim(), n]);
  await log(req, `Added ${p?.name || request.trim()} ×${n} to the store shelf order`);
  res.json({ ok: true });
});
app.put('/api/store/:id', async (req, res) => {
  const s = await storeInfo(int(req.params.id));
  if (!s) return res.status(404).json({ error: 'No such line' });
  const qty = Math.max(1, (req.body.qty !== undefined ? int(req.body.qty) : s.qty) || 1);
  const pid = req.body.product_id !== undefined ? int(req.body.product_id) : s.product_id;
  await q(`UPDATE store_lines SET qty=$1, product_id=$2 WHERE id=$3`, [qty, pid, s.id]);
  if (qty !== s.qty) await log(req, `Changed store shelf ${s.label} from ×${s.qty} to ×${qty}`);
  if (pid !== s.product_id) {
    const p = pid && await productById(pid);
    await log(req, p ? `Matched store shelf "${s.request}" to ${p.name}` : `Unmatched store shelf ${s.label}`);
  }
  res.json({ ok: true });
});
app.delete('/api/store/:id', async (req, res) => {
  const s = await storeInfo(int(req.params.id));
  await q(`DELETE FROM store_lines WHERE id=$1`, [int(req.params.id)]);
  if (s) await log(req, `Removed ${s.label} ×${s.qty} from the store shelf order`);
  res.json({ ok: true });
});

// ---- batches ----
app.post('/api/batch/submit', async (req, res) => {
  const batch = await openBatch();
  let carried = 0, notified = 0;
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
    // Freeze today's trade prices on what was ordered, so later catalog imports don't rewrite this order's documents.
    await t.q(`UPDATE order_items i SET unit_price = p.price FROM orders o, products p
      WHERE o.id = i.order_id AND o.batch_id = $1 AND p.id = i.product_id`, [batch.id]);
    await t.q(`UPDATE store_lines s SET unit_price = p.price FROM products p WHERE s.batch_id = $1 AND p.id = s.product_id`, [batch.id]);
    // Tell every Discord customer whose items were just ordered that shipment has begun.
    const shipped = await t.q(`
      SELECT o.id, o.discord_id, i.qty, i.request, i.product_id, p.name AS product_name, p.category
      FROM orders o JOIN order_items i ON i.order_id = o.id LEFT JOIN products p ON p.id = i.product_id
      WHERE o.batch_id=$1 AND o.discord_id NOT LIKE 'manual:%' ORDER BY o.id, i.id`, [batch.id]);
    const byOrder = new Map();
    for (const r of shipped) (byOrder.get(r.id) ?? byOrder.set(r.id, { discord_id: r.discord_id, items: [] }).get(r.id)).items.push(r);
    for (const [orderId, o] of byOrder) {
      await t.q(`INSERT INTO outbox (discord_id, order_id, message, tone) VALUES ($1,$2,$3,'shipped')`,
        [o.discord_id, orderId, `${o.items.map(i => `**${itemName(i)} ×${i.qty}**`).join('\n')}\n\n${SHIPPED_MESSAGE}`]);
      await t.q(`UPDATE orders SET shipped_notified_at=now() WHERE id=$1`, [orderId]);
      notified++;
    }
  });
  await openBatch();
  if (notified) later(() => deliverOutbox(100));
  await log(req, `Sealed order #${batch.id}${carried ? ` (${carried} out-of-stock item${carried === 1 ? '' : 's'} carried to the next order)` : ''}`);
  res.json({ submitted: batch.id, carried, notified, bot: notified ? await botStatus() : undefined });
});
app.get('/api/batches', async (req, res) => {
  res.json(await q(`
    SELECT b.*, (SELECT COUNT(*) FROM orders o WHERE o.batch_id=b.id) AS orders,
           (SELECT COUNT(*) FROM store_lines s WHERE s.batch_id=b.id) AS store_lines
    FROM batches b WHERE b.status='submitted' ORDER BY b.id DESC`));
});
// Permanently delete a sealed order from the archive: its customers, items, shelf lines and DM history.
app.delete('/api/batches/:id', async (req, res) => {
  const id = int(req.params.id);
  const b = await one(`SELECT status FROM batches WHERE id=$1`, [id]);
  if (!b) return res.status(404).json({ error: 'No such order' });
  if (b.status !== 'submitted') return res.status(400).json({ error: 'Only sealed orders can be deleted from the archive.' });
  await tx(async t => {
    await t.q(`DELETE FROM outbox WHERE status <> 'pending' AND order_id IN (SELECT id FROM orders WHERE batch_id=$1)`, [id]);
    await t.q(`DELETE FROM orders WHERE batch_id=$1`, [id]);
    await t.q(`DELETE FROM store_lines WHERE batch_id=$1`, [id]);
    await t.q(`DELETE FROM batches WHERE id=$1`, [id]);
  });
  await log(req, `Deleted sealed order #${id} from the archive`);
  res.json({ ok: true });
});
app.get('/api/batches/:id/orders', async (req, res) => {
  res.json(await withDmFailures(await ordersWhere('batch_id=$1', [int(req.params.id)])));
});

// Try a refused DM again (e.g. after the customer joined the server or opened their DMs).
app.post('/api/outbox/:id/resend', async (req, res) => {
  const m = await one(`UPDATE outbox SET status='pending', error=NULL WHERE id=$1 AND status IN ('failed','channel') RETURNING order_id`, [int(req.params.id)]);
  if (!m) return res.status(404).json({ error: 'That DM is not waiting to be resent.' });
  await deliverOutbox();
  const after = await one(`SELECT status, error FROM outbox WHERE id=$1`, [int(req.params.id)]);
  const o = await one(`SELECT irl_name FROM orders WHERE id=$1`, [m.order_id]);
  await log(req, `Resent a DM to ${o?.irl_name || 'a customer'} (${after.status === 'sent' ? 'delivered' : after.status === 'channel' ? 'posted in channel' : 'failed again'})`);
  res.json({ ok: after.status === 'sent', channel: after.status === 'channel', status: after.status, error: after.error, bot: await botStatus() });
});

// ---- "your order has arrived" pings ----
async function pingArrived(orderId) {
  const o = await one(`SELECT * FROM orders WHERE id=$1`, [orderId]);
  if (!o) return { error: 'No such order' };
  if (!o.discord_id || o.discord_id.startsWith('manual:')) return { error: 'This order was added by hand — no Discord account to message.' };
  const items = (await q(`SELECT i.qty, i.request, i.product_id, p.name AS product_name, p.category
    FROM order_items i LEFT JOIN products p ON p.id = i.product_id WHERE i.order_id=$1 AND NOT i.out_of_stock ORDER BY i.id`, [orderId]));
  if (!items.length) return { error: 'Nothing on this order to collect.' };
  const list = items.map(i => `${itemName(i)} ×${i.qty}`).join(', ');
  await tx(async t => {
    await t.q(`INSERT INTO outbox (discord_id, order_id, message, tone) VALUES ($1,$2,$3,'arrived')`, [o.discord_id, orderId, arrivedMessage(list)]);
    await t.q(`UPDATE orders SET status='arrived', arrived_notified_at=now() WHERE id=$1`, [orderId]);
  });
  return { ok: true };
}
app.post('/api/orders/:id/arrived', async (req, res) => {
  const id = int(req.params.id);
  const r = await pingArrived(id);
  if (r.error) return res.status(400).json(r);
  const dm = await sendNow(id);
  const o = await one(`SELECT irl_name FROM orders WHERE id=$1`, [id]);
  await log(req, `Told ${o?.irl_name} their order arrived${dm.dmFailed ? ' (DM failed)' : dm.dmChannel ? ' (posted in channel)' : ''}`);
  res.json({ ...r, ...dm, bot: await botStatus() });
});
app.post('/api/batches/:id/arrived', async (req, res) => {
  // Ping everyone on a sealed order who hasn't been told yet.
  const orders = await q(`SELECT id FROM orders WHERE batch_id=$1 AND discord_id NOT LIKE 'manual:%' AND arrived_notified_at IS NULL`, [int(req.params.id)]);
  let sent = 0;
  for (const o of orders) if ((await pingArrived(o.id)).ok) sent++;
  if (sent) later(() => deliverOutbox(100));
  if (sent) await log(req, `Told ${sent} customer${sent === 1 ? '' : 's'} on order #${int(req.params.id)} their order arrived`);
  res.json({ ok: true, sent, bot: await botStatus() });
});
// ---- activity log ----
app.get('/api/activity', async (req, res) => {
  const limit = Math.min(int(req.query.limit) || 100, 500);
  const before = int(req.query.before);
  const source = ['site', 'discord'].includes(req.query.source) ? req.query.source : null;
  const text = String(req.query.q || '').trim().slice(0, 100);
  const params = [limit];
  const where = [];
  if (before) { params.push(before); where.push(`id < $${params.length}`); }
  if (source) { params.push(source); where.push(`source = $${params.length}`); }
  if (text) { params.push(`%${text.replace(/[\\%_]/g, '\\$&')}%`); where.push(`(actor ILIKE $${params.length} OR action ILIKE $${params.length})`); }
  res.json(await q(`SELECT id, at, actor, source, action FROM activity ${where.length ? 'WHERE ' + where.join(' AND ') : ''}
    ORDER BY id DESC LIMIT $1`, params));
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

// Never leak internals (SQL, stack traces) to the browser.
app.use((err, req, res, next) => {
  console.error('[web]', req.method, req.path, err);
  if (res.headersSent) return next(err);
  res.status(err.status && err.status < 500 ? err.status : 500).json({ error: err.status && err.status < 500 ? err.message : 'Something went wrong on the server.' });
});

export function startWeb() {
  const port = Number(process.env.PORT) || 3000;
  app.listen(port, () => console.log(`[web] the Tomb is open at http://localhost:${port}`));
}
