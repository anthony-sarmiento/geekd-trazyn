// Canoptek Wraith on Vercel: Discord POSTs every slash command, autocomplete, button press and modal
// submission to /interactions. No long-running bot process is needed.
import crypto from 'node:crypto';
import { waitUntil } from '@vercel/functions';
import {
  q, one, openBatch, searchProducts, addCustomerItem, QtyLimitError, rememberCustomer, itemsForOrder, logActivity,
} from './db.js';
import { customerName, mdSafe } from './names.js';
import { editOriginal, deliverOutbox, GREEN, AMBER } from './discord.js';

const STORE_TZ = process.env.STORE_TIMEZONE || 'America/New_York';
const MAX_PER_ITEM = 10;        // most of any one item a player can have on an order
const DAILY_LIMIT = 5;          // confirmed requests per person per day (resets at midnight, store time)
const COOLDOWN_S = 10;          // minimum gap between /order commands
const CONFIDENT = 0.6;          // fuzzy score above which we suggest the match directly
const PENDING_MINUTES = 5;
const EPHEMERAL = 64;
const MANAGE_GUILD = 1n << 5n;  // staff with "Manage Server" skip the limits

// Interaction + response types (Discord API).
const T = { PING: 1, COMMAND: 2, COMPONENT: 3, AUTOCOMPLETE: 4, MODAL: 5 };
const R = { PONG: 1, MESSAGE: 4, DEFER: 5, DEFER_UPDATE: 6, UPDATE: 7, AUTOCOMPLETE: 8, MODAL: 9 };

// ---------- slash command definitions (registered by scripts/register-discord.js) ----------
export const COMMANDS = [
  {
    name: 'order', description: 'Request a model or paint for the next store order',
    options: [
      { type: 3, name: 'item', description: 'Start typing a product name', required: true, autocomplete: true, max_length: 100 },
      { type: 4, name: 'quantity', description: 'How many (default 1, up to 10 of any one item)', min_value: 1, max_value: 10 },
      { type: 3, name: 'name', description: 'Please enter your first and last name (only needed the first time)', max_length: 60 },
    ],
  },
  { name: 'myorder', description: 'See what you have requested for the next store order' },
  {
    name: 'cancel', description: 'Remove something from your request',
    options: [{ type: 3, name: 'item', description: 'Which item to remove', required: true, autocomplete: true }],
  },
  {
    name: 'setname', description: 'Change the first and last name staff will use for your pickup',
    options: [{ type: 3, name: 'name', description: 'Please enter your first and last name', required: true, max_length: 60 }],
  },
  { name: 'help', description: 'Show everything Canoptek Wraith can do' },
];

const helpEmbed = () => ({
  color: GREEN, title: '⟁ Canoptek Wraith — command protocols',
  description: 'Special orders for GEEK’D Orlando. Only you can see these replies.',
  fields: [
    { name: '/order `item` `quantity`', value: 'Request a model or paint for the next store order. Start typing and pick from the list, then press **Confirm**. The first time, you’ll be asked for your first and last name for pickup.' },
    { name: '/myorder', value: 'See everything you have requested for the next order.' },
    { name: '/cancel `item`', value: 'Remove something from your request.' },
    { name: '/setname `name`', value: 'Change the first and last name staff will use for your pickup.' },
    { name: '/help', value: 'Show this list.' },
  ],
  footer: { text: `Limits: ${DAILY_LIMIT} requests per day, one every ${COOLDOWN_S} seconds, ${MAX_PER_ITEM} of any one item. You'll get a DM when your order ships and when it arrives.` },
});

// ---------- signature check (Discord rejects endpoints that skip this) ----------
let publicKey;
export function verifySignature(rawBody, signature, timestamp) {
  try {
    publicKey ??= crypto.createPublicKey({
      key: Buffer.concat([Buffer.from('302a300506032b6570032100', 'hex'), Buffer.from(process.env.DISCORD_PUBLIC_KEY, 'hex')]),
      format: 'der', type: 'spki',
    });
    // Reject stale requests so a captured interaction can't be replayed later.
    if (!/^\d+$/.test(timestamp || '') || Math.abs(Date.now() / 1000 - Number(timestamp)) > 300) return false;
    return crypto.verify(null, Buffer.concat([Buffer.from(timestamp), rawBody]), publicKey, Buffer.from(signature || '', 'hex'));
  } catch { return false; }
}

/** Run work after the HTTP response has been sent (Vercel keeps the function alive for it). */
export function later(fn) {
  const p = Promise.resolve().then(fn).catch(e => console.error('[interactions] background error:', e));
  try { waitUntil(p); } catch { /* local dev: the promise just runs */ }
}

// ---------- helpers ----------
const userOf = i => i.member?.user ?? i.user;
const who = (name, user) => (name ? `${name} (@${user.username})` : `@${user.username}`);
const isStaff = i => { try { return (BigInt(i.member?.permissions ?? 0) & MANAGE_GUILD) !== 0n; } catch { return false; } };
const opt = (i, name) => i.data.options?.find(o => o.name === name)?.value;
const reply = (content, extra = {}) => ({ type: R.MESSAGE, data: { content, flags: EPHEMERAL, ...extra } });

function allowedChannel(i) {
  const ids = (process.env.ORDER_CHANNEL_IDS || '').split(',').map(s => s.trim()).filter(Boolean);
  return !ids.length || ids.includes(i.channel_id);
}

// Customers only ever see product names: no prices, no distributor short codes, paints as single bottles.
const itemName = i => (i.product_id ? customerName(i.product_name, i.category) : mdSafe(i.request));
const prodName = p => customerName(p.name, p.category);
const itemLine = i => `▸ **${itemName(i)}** ×${i.qty}` +
  (i.out_of_stock ? ' — *out of stock, staff will update you*' : i.product_id ? '' : ' — *staff will confirm*');

const orderEmbed = (order, title, footer) => ({
  color: GREEN, title,
  description: order.items.length ? order.items.map(itemLine).join('\n') : '*No items.*',
  footer: { text: footer || `Pickup name: ${order.irl_name} • Canoptek Wraith` },
});

async function currentOrderFor(discordId) {
  const batch = await openBatch();
  const order = await one(`SELECT * FROM orders WHERE batch_id=$1 AND discord_id=$2`, [batch.id, discordId]);
  if (order) order.items = await itemsForOrder(order.id);
  return order;
}

const requestsToday = async id => (await one(`SELECT COUNT(*) AS n FROM order_log
  WHERE discord_id=$1 AND created_at >= (date_trunc('day', now() AT TIME ZONE $2) AT TIME ZONE $2)`, [id, STORE_TZ])).n;

// ---------- pending requests (stored in Supabase between button presses) ----------
async function savePending(id, discordId, data) {
  await q(`INSERT INTO pending_requests (id, discord_id, data, expires_at) VALUES ($1,$2,$3, now() + ($4 || ' minutes')::interval)
    ON CONFLICT (id) DO UPDATE SET data=excluded.data, expires_at=excluded.expires_at`, [id, discordId, data, PENDING_MINUTES]);
}
const loadPending = id => one(`SELECT * FROM pending_requests WHERE id=$1 AND expires_at > now()`, [id]);
const dropPending = id => q(`DELETE FROM pending_requests WHERE id=$1 OR expires_at < now() - interval '1 day'`, [id]);

/** Work out what the player meant: an autocomplete pick ("p:123"), or text fuzzy-matched against the GW sheet. */
async function interpret(value) {
  const pick = s => ({ id: s.id, name: s.name, category: s.category });
  const m = /^p:(\d+)$/.exec(value);
  if (m) {
    const p = await one(`SELECT id, name, category FROM products WHERE id=$1`, [Number(m[1])]);
    if (p) {
      const alts = (await searchProducts(p.name, 6)).filter(a => a.id !== p.id).slice(0, 5).map(pick);
      return { typed: p.name, product: pick(p), alts, picked: true };
    }
  }
  const typed = String(value).trim();
  const hits = await searchProducts(typed, 6);
  if (hits[0]?.score >= CONFIDENT) return { typed, product: pick(hits[0]), alts: hits.slice(1).filter(h => h.score >= 0.4).map(pick), picked: false };
  return { typed, product: null, alts: hits.filter(h => h.score >= 0.4).slice(0, 5).map(pick), picked: false };
}

// ---------- the Confirm / Deny prompt ----------
function confirmView(id, p) {
  const description = p.product
    ? `You are requesting: **${prodName(p.product)}** ×${p.qty}?`
    : `You are requesting: **“${mdSafe(p.typed)}”** ×${p.qty}?\n\n*This isn't on the GW list, so staff will check it before ordering.*`;
  return {
    content: '',
    embeds: [{ color: AMBER, title: '⟁ Confirm your request', description, footer: { text: `Pickup name: ${p.irlName} • expires in ${PENDING_MINUTES} minutes` } }],
    components: [{ type: 1, components: [
      { type: 2, style: 3, label: 'Confirm', emoji: { name: '✅' }, custom_id: `wr:c:${id}` },
      { type: 2, style: 4, label: 'Deny', emoji: { name: '✖️' }, custom_id: `wr:d:${id}` },
    ] }],
  };
}

function alternativesView(id, p) {
  const options = p.alts.slice(0, 5).map(a => ({ label: prodName(a).slice(0, 100), value: `p:${a.id}` }));
  if (!p.picked && p.product) options.push({ label: `None of these — request “${p.typed}” as written`.slice(0, 100), value: 'free' });
  options.push({ label: 'Cancel this request', value: 'cancel' });
  return {
    content: '',
    embeds: [{ color: AMBER, title: '⟁ Did you mean one of these?',
      description: p.alts.length ? 'Pick the right product below, or cancel and try `/order` again.' : 'No close matches on the GW list. Cancel and try a different spelling, or request it as written.' }],
    components: [{ type: 1, components: [{ type: 3, custom_id: `wr:s:${id}`, placeholder: 'Did you mean…', options }] }],
  };
}

const done = content => ({ content, embeds: [], components: [] });

// ---------- handlers ----------
async function onAutocomplete(i) {
  const focused = i.data.options?.find(o => o.focused);
  const typed = String(focused?.value ?? '').trim();
  if (i.data.name === 'order') {
    const hits = typed ? await searchProducts(typed, 24) : [];
    const choices = hits.map(p => ({ name: prodName(p).slice(0, 100), value: `p:${p.id}` }));
    if (typed && !(hits[0]?.score >= 1)) choices.push({ name: `“${typed}” (search the GW list for this)`.slice(0, 100), value: typed.slice(0, 100) });
    return { type: R.AUTOCOMPLETE, data: { choices: choices.slice(0, 25) } };
  }
  if (i.data.name === 'cancel') {
    const order = await currentOrderFor(userOf(i).id);
    const text = typed.toLowerCase();
    return { type: R.AUTOCOMPLETE, data: { choices: (order?.items || [])
      .filter(it => itemName(it).toLowerCase().includes(text)).slice(0, 25)
      .map(it => ({ name: `${itemName(it)} ×${it.qty}`.slice(0, 100), value: String(it.id) })) } };
  }
  return { type: R.AUTOCOMPLETE, data: { choices: [] } };
}

// How many of this item the player already has on the open order.
async function alreadyHave(discordId, p) {
  const order = await currentOrderFor(discordId);
  const same = order?.items.find(it => (p.product ? it.product_id === p.product.id : !it.product_id && it.request.toLowerCase() === p.typed.toLowerCase()));
  return same?.qty ?? 0;
}
function qtyLimitMessage(p, have) {
  if (have + p.qty <= MAX_PER_ITEM) return null;
  const what = p.product ? prodName(p.product) : `“${mdSafe(p.typed)}”`;
  const left = MAX_PER_ITEM - have;
  return left <= 0
    ? `You already have **${have}× ${what}** on your request — the limit is ${MAX_PER_ITEM} of any one item.`
    : `You already have **${have}× ${what}** on your request. The limit is ${MAX_PER_ITEM} of any one item, so you can add up to **${left}** more.`;
}

async function startConfirm(i, { irlName, value, qty, pendingId }) {
  const user = userOf(i);
  const found = await interpret(value);
  if (!found.typed) return editOriginal(i.token, done('I need to know what you want to order.'));
  const id = pendingId || crypto.randomBytes(6).toString('hex');
  const p = { ...found, irlName, qty, handle: user.username, staff: isStaff(i) };
  if (!p.staff) {
    const msg = qtyLimitMessage(p, await alreadyHave(user.id, p));
    if (msg) return editOriginal(i.token, done(msg));
  }
  await savePending(id, user.id, p);
  return editOriginal(i.token, confirmView(id, p));
}

async function onCommand(i) {
  if (i.data.name === 'help') return { type: R.MESSAGE, data: { flags: EPHEMERAL, embeds: [helpEmbed()] } };
  if (!allowedChannel(i)) return reply('Please use the store order channel for that.');
  const user = userOf(i);

  if (i.data.name === 'order') {
    const staff = isStaff(i);
    const value = String(opt(i, 'item') ?? '');
    const qty = opt(i, 'quantity') ?? 1;
    const typedName = opt(i, 'name')?.trim();
    // One round trip for everything we must know before answering (Discord allows 3 seconds).
    const s = await one(`SELECT
        (SELECT irl_name FROM customers WHERE discord_id=$1) AS name,
        (SELECT COUNT(*) FROM order_log WHERE discord_id=$1
           AND created_at >= (date_trunc('day', now() AT TIME ZONE $2) AT TIME ZONE $2)) AS today,
        (SELECT EXTRACT(EPOCH FROM now() - last_order_at) FROM rate_limits WHERE discord_id=$1) AS since`, [user.id, STORE_TZ]);
    if (!staff) {
      if (s.since != null && s.since < COOLDOWN_S) return reply(`⏳ Slow down — you can place another request in ${Math.ceil(COOLDOWN_S - s.since)}s.`);
      if (s.today >= DAILY_LIMIT) return reply(`You've reached the limit of ${DAILY_LIMIT} requests today. It resets at midnight.`);
      later(() => q(`INSERT INTO rate_limits (discord_id, last_order_at) VALUES ($1, now())
        ON CONFLICT (discord_id) DO UPDATE SET last_order_at = now()`, [user.id]));
    }
    const name = typedName || s.name;
    if (name) {
      later(() => startConfirm(i, { irlName: name, value, qty }));
      return { type: R.DEFER, data: { flags: EPHEMERAL } };
    }
    // First-time customer: ask for their real name, then show the confirmation.
    const id = crypto.randomBytes(6).toString('hex');
    await savePending(id, user.id, { stage: 'name', value, qty });
    return { type: R.MODAL, data: {
      custom_id: `wr:n:${id}`, title: 'Identify yourself',
      components: [{ type: 1, components: [{ type: 4, custom_id: 'irl_name', label: 'Please enter your first and last name', style: 1, required: true, max_length: 60 }] }],
    } };
  }

  if (i.data.name === 'myorder') {
    later(async () => {
      const order = await currentOrderFor(user.id);
      await editOriginal(i.token, order?.items.length
        ? { embeds: [orderEmbed(order, '⟁ Your pending request')] }
        : done('You have nothing requested for the next order. Use `/order` to add something.'));
    });
    return { type: R.DEFER, data: { flags: EPHEMERAL } };
  }

  if (i.data.name === 'cancel') {
    later(async () => {
      const order = await currentOrderFor(user.id);
      const item = order?.items.find(it => String(it.id) === String(opt(i, 'item')));
      if (!item) return editOriginal(i.token, done("That item isn't in your current request (it may already have been ordered — ask staff)."));
      await q(`DELETE FROM order_items WHERE id=$1`, [item.id]);
      await logActivity(who(order.irl_name, user), 'discord', `Cancelled ${item.product_name || item.request} ×${item.qty}`);
      order.items = order.items.filter(it => it.id !== item.id);
      if (!order.items.length) await q(`DELETE FROM orders WHERE id=$1`, [order.id]);
      await editOriginal(i.token, { content: `Removed **${itemName(item)}**.`, embeds: order.items.length ? [orderEmbed(order, '⟁ Your pending request')] : [] });
    });
    return { type: R.DEFER, data: { flags: EPHEMERAL } };
  }

  if (i.data.name === 'setname') {
    const name = String(opt(i, 'name')).trim();
    later(async () => {
      await rememberCustomer(user.id, name, user.username, i.channel_id);
      const batch = await openBatch();
      await q(`UPDATE orders SET irl_name=$1 WHERE batch_id=$2 AND discord_id=$3`, [name, batch.id, user.id]);
      await logActivity(who(name, user), 'discord', `Set pickup name to ${name}`);
      await editOriginal(i.token, done(`Pickup name set to **${name}**.`));
    });
    return { type: R.DEFER, data: { flags: EPHEMERAL } };
  }
  return reply('Unknown command.');
}

async function onModal(i) {
  const [, kind, id] = i.data.custom_id.split(':');
  if (kind !== 'n') return reply('Unknown form.');
  const user = userOf(i);
  const name = i.data.components?.[0]?.components?.[0]?.value?.trim();
  later(async () => {
    await rememberCustomer(user.id, name, user.username, i.channel_id);
    const pending = await loadPending(id);
    if (!pending) return editOriginal(i.token, done(`Pickup name set to **${name}**. Run \`/order\` again to add your item.`));
    await startConfirm(i, { irlName: name, value: pending.data.value, qty: pending.data.qty, pendingId: id });
  });
  return { type: R.DEFER, data: { flags: EPHEMERAL } };
}

async function onComponent(i) {
  const [prefix, action, id] = i.data.custom_id.split(':');
  if (prefix !== 'wr') return { type: R.DEFER_UPDATE };
  const user = userOf(i);
  const row = await loadPending(id);
  if (!row) return { type: R.UPDATE, data: done('This request expired — run `/order` again.') };
  if (row.discord_id !== user.id) return reply("That isn't your request.");
  const p = row.data;

  if (action === 'd') {
    if (!p.alts.length && !p.product) {
      later(() => dropPending(id));
      return { type: R.UPDATE, data: done('Request cancelled. Try `/order` again with a different spelling.') };
    }
    return { type: R.UPDATE, data: alternativesView(id, p) };
  }

  if (action === 's') {
    const choice = i.data.values?.[0];
    if (choice === 'cancel') { later(() => dropPending(id)); return { type: R.UPDATE, data: done('Request cancelled.') }; }
    if (choice === 'free') { if (p.product) p.alts = [p.product, ...p.alts].slice(0, 5); p.product = null; }
    else {
      const chosen = p.alts.find(a => `p:${a.id}` === choice);
      if (chosen) { p.alts = [p.product, ...p.alts.filter(a => a.id !== chosen.id)].filter(Boolean).slice(0, 5); p.product = chosen; }
    }
    p.picked = false;
    await savePending(id, user.id, p);
    return { type: R.UPDATE, data: confirmView(id, p) };
  }

  if (action === 'c') {
    later(async () => {
      // Claim the pending request so a double-click can't add the item twice.
      const claimed = await one(`DELETE FROM pending_requests WHERE id=$1 RETURNING id`, [id]);
      if (!claimed) return;
      if (!p.staff && (await requestsToday(user.id)) >= DAILY_LIMIT) {
        return editOriginal(i.token, done(`You've reached the limit of ${DAILY_LIMIT} requests today. It resets at midnight.`));
      }
      await rememberCustomer(user.id, p.irlName, p.handle, i.channel_id);
      try {
        await addCustomerItem({
          irlName: p.irlName, handle: p.handle, discordId: user.id,
          productId: p.product?.id ?? null, request: p.product?.name ?? p.typed, qty: p.qty,
          maxQty: p.staff ? null : MAX_PER_ITEM,
        });
      } catch (e) {
        if (e instanceof QtyLimitError) return editOriginal(i.token, done(qtyLimitMessage(p, e.have)));
        throw e;
      }
      await q(`INSERT INTO order_log (discord_id) VALUES ($1)`, [user.id]);
      await logActivity(who(p.irlName, user), 'discord', `Ordered ${p.product?.name ?? `"${p.typed}" (not matched)`} ×${p.qty}`);
      const [used, order] = await Promise.all([requestsToday(user.id), currentOrderFor(user.id)]);
      const embed = orderEmbed(order, '⟁ Request logged in the archive',
        p.staff ? undefined : `Pickup name: ${order.irl_name} • ${used}/${DAILY_LIMIT} requests used today`);
      embed.author = { name: `Added: ${p.product ? prodName(p.product) : p.typed} ×${p.qty}` };
      await editOriginal(i.token, { content: '', embeds: [embed], components: [] });
    });
    return { type: R.DEFER_UPDATE };
  }
  return { type: R.DEFER_UPDATE };
}

/** Entry point: returns the JSON response for Discord. */
export async function handleInteraction(i) {
  if (i.type === T.PING) return { type: R.PONG };
  // Orders belong to a server. Refuse use from DMs or from the app installed on someone's own account.
  if (!i.guild_id) {
    if (i.type === T.AUTOCOMPLETE) return { type: R.AUTOCOMPLETE, data: { choices: [] } };
    return reply('Canoptek Wraith only takes orders inside a server.');
  }
  // Retry any DMs that couldn't be sent earlier, without slowing this response down.
  later(() => deliverOutbox());
  try {
    if (i.type === T.AUTOCOMPLETE) return await onAutocomplete(i);
    if (i.type === T.COMMAND) return await onCommand(i);
    if (i.type === T.MODAL) return await onModal(i);
    if (i.type === T.COMPONENT) return await onComponent(i);
  } catch (e) {
    console.error('[interactions]', e);
    if (i.type === T.AUTOCOMPLETE) return { type: R.AUTOCOMPLETE, data: { choices: [] } };
    return reply('Something went wrong — please tell a staff member.');
  }
  return reply('Unsupported interaction.');
}
