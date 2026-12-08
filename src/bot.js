// Canoptek Wraith — the Discord side. Runs on the store PC; shares the Supabase database with the website.
import 'dotenv/config';
import crypto from 'node:crypto';
import {
  Client, GatewayIntentBits, Events, SlashCommandBuilder, REST, Routes, EmbedBuilder, PermissionFlagsBits,
  ModalBuilder, TextInputBuilder, TextInputStyle, ActionRowBuilder, ButtonBuilder, ButtonStyle,
  StringSelectMenuBuilder, MessageFlags,
} from 'discord.js';
import {
  q, one, pool, setupSchema, openBatch, searchProducts, catalogIndex, addCustomerItem, rememberCustomer, getCustomer, itemsForOrder,
} from './db.js';
import { customerName } from './names.js';

const GREEN = 0x39ff88, AMBER = 0xffcf4a, RED = 0xff4a5a;
const EPHEMERAL = MessageFlags.Ephemeral;
const STORE_TZ = process.env.STORE_TIMEZONE || 'America/New_York';

// Abuse protection (staff with "Manage Server" are exempt).
const DAILY_LIMIT = 5;            // confirmed requests per person per day (resets at midnight, store time)
const COOLDOWN_MS = 10_000;       // minimum gap between /order commands
const CONFIDENT = 0.6;            // fuzzy score above which we suggest the match directly
const PENDING_TTL_MS = 5 * 60_000;

const commands = [
  new SlashCommandBuilder().setName('order').setDescription('Request a model or paint for the next store order')
    .addStringOption(o => o.setName('item').setDescription('Start typing a product name').setRequired(true).setAutocomplete(true).setMaxLength(100))
    .addIntegerOption(o => o.setName('quantity').setDescription('How many (default 1)').setMinValue(1).setMaxValue(10))
    .addStringOption(o => o.setName('name').setDescription('Your real name for pickup (only needed the first time)').setMaxLength(60)),
  new SlashCommandBuilder().setName('myorder').setDescription('See what you have requested for the next store order'),
  new SlashCommandBuilder().setName('cancel').setDescription('Remove something from your request')
    .addStringOption(o => o.setName('item').setDescription('Which item to remove').setRequired(true).setAutocomplete(true)),
  new SlashCommandBuilder().setName('setname').setDescription('Change the real name staff will use for your pickup')
    .addStringOption(o => o.setName('name').setDescription('Your real name').setRequired(true).setMaxLength(60)),
].map(c => c.toJSON());

// ---------- state held in memory ----------
const lastOrderAt = new Map();     // userId -> timestamp of last /order
const pending = new Map();         // id -> request awaiting Confirm/Deny
const awaitingName = new Map();    // userId -> pending id, while the "what's your name?" modal is open

setInterval(() => {
  const now = Date.now();
  for (const [id, p] of pending) if (p.expires < now) pending.delete(id);
  for (const [u, t] of lastOrderAt) if (now - t > COOLDOWN_MS) lastOrderAt.delete(u);
}, 60_000).unref();

// ---------- helpers ----------
function allowedChannel(interaction) {
  const ids = (process.env.ORDER_CHANNEL_IDS || '').split(',').map(s => s.trim()).filter(Boolean);
  return !ids.length || ids.includes(interaction.channelId);
}
const isStaff = interaction => !!interaction.memberPermissions?.has(PermissionFlagsBits.ManageGuild);

async function requestsToday(discordId) {
  const r = await one(`SELECT COUNT(*) AS n FROM order_log
    WHERE discord_id=$1 AND created_at >= (date_trunc('day', now() AT TIME ZONE $2) AT TIME ZONE $2)`, [discordId, STORE_TZ]);
  return r.n;
}

async function currentOrderFor(discordId) {
  const batch = await openBatch();
  const order = await one(`SELECT * FROM orders WHERE batch_id=$1 AND discord_id=$2`, [batch.id, discordId]);
  if (order) order.items = await itemsForOrder(order.id);
  return order;
}

// Customer-facing names: paints show as the single bottle ("Khorne Red (Base)"), never the trade 6-pack. No prices, ever.
const itemName = i => (i.product_id ? customerName(i.product_name, i.category) : i.request);
const prodName = p => customerName(p.name, p.category);

const itemLine = i => `▸ **${itemName(i)}** ×${i.qty}` +
  (i.out_of_stock ? ' — *out of stock, staff will update you*' : i.product_id ? '' : ' — *staff will confirm*');

const orderEmbed = (order, title) => new EmbedBuilder().setColor(GREEN).setTitle(title)
  .setDescription(order.items.length ? order.items.map(itemLine).join('\n') : '*No items.*')
  .setFooter({ text: `Pickup name: ${order.irl_name} • Canoptek Wraith` });

// Customers only ever see product names: no prices, no distributor short codes.
const productLabel = p => prodName(p).slice(0, 100);

/** Work out what the player meant: an autocomplete pick ("p:123"), or text we fuzzy-match against the GW sheet. */
async function interpret(value) {
  const m = /^p:(\d+)$/.exec(value);
  if (m) {
    const p = await one(`SELECT id, name, code, category FROM products WHERE id=$1`, [Number(m[1])]);
    if (p) {
      const alts = (await searchProducts(p.name, 6)).filter(a => a.id !== p.id).slice(0, 5);
      return { typed: p.name, product: p, alts, picked: true };
    }
  }
  const typed = value.trim();
  const hits = await searchProducts(typed, 6);
  const top = hits[0];
  if (top && top.score >= CONFIDENT) return { typed, product: top, alts: hits.slice(1).filter(h => h.score >= 0.4) };
  return { typed, product: null, alts: hits.filter(h => h.score >= 0.4).slice(0, 5) };
}

// ---------- the Confirm / Deny prompt ----------
function confirmView(id) {
  const p = pending.get(id);
  const embed = new EmbedBuilder().setColor(AMBER).setTitle('⟁ Confirm your request');
  if (p.product) {
    embed.setDescription(`You are requesting: **${prodName(p.product)}** ×${p.qty}?`);
  } else {
    embed.setDescription(`You are requesting: **“${p.typed}”** ×${p.qty}?\n\n*This isn't on the GW list, so staff will check it before ordering.*`);
  }
  embed.setFooter({ text: `Pickup name: ${p.irlName} • expires in 5 minutes` });
  const row = new ActionRowBuilder().addComponents(
    new ButtonBuilder().setCustomId(`wr:c:${id}`).setLabel('Confirm').setEmoji('✅').setStyle(ButtonStyle.Success),
    new ButtonBuilder().setCustomId(`wr:d:${id}`).setLabel('Deny').setEmoji('✖️').setStyle(ButtonStyle.Danger),
  );
  return { embeds: [embed], components: [row] };
}

function alternativesView(id) {
  const p = pending.get(id);
  const options = p.alts.slice(0, 5).map(a => ({ label: prodName(a).slice(0, 100), value: `p:${a.id}` }));
  if (!p.picked && p.product) options.push({ label: `None of these — request “${p.typed}” as written`.slice(0, 100), value: 'free' });
  options.push({ label: 'Cancel this request', value: 'cancel' });
  const menu = new StringSelectMenuBuilder().setCustomId(`wr:s:${id}`).setPlaceholder('Did you mean…').addOptions(options);
  const embed = new EmbedBuilder().setColor(AMBER).setTitle('⟁ Did you mean one of these?')
    .setDescription(p.alts.length ? 'Pick the right product below, or cancel and try `/order` again.' : 'No close matches on the GW list. Cancel and try a different spelling, or request it as written.');
  return { embeds: [embed], components: [new ActionRowBuilder().addComponents(menu)] };
}

async function startConfirm(interaction, { irlName, value, qty }) {
  if (!interaction.deferred && !interaction.replied) await interaction.deferReply({ flags: EPHEMERAL });
  const found = await interpret(value);
  if (!found.typed) return interaction.editReply('I need to know what you want to order.');
  const id = crypto.randomBytes(6).toString('hex');
  pending.set(id, {
    ...found, irlName, qty,
    userId: interaction.user.id, handle: interaction.user.username, staff: isStaff(interaction),
    expires: Date.now() + PENDING_TTL_MS,
  });
  return interaction.editReply(confirmView(id));
}

async function onComponent(interaction) {
  const [, action, id] = interaction.customId.split(':');
  const p = pending.get(id);
  if (!p || p.expires < Date.now()) {
    return interaction.update({ content: 'This request expired — run `/order` again.', embeds: [], components: [] });
  }
  if (p.userId !== interaction.user.id) return interaction.reply({ content: "That isn't your request.", flags: EPHEMERAL });

  if (action === 'd') {
    if (!p.alts.length && !p.product) {
      pending.delete(id);
      return interaction.update({ content: 'Request cancelled. Try `/order` again with a different spelling.', embeds: [], components: [] });
    }
    return interaction.update(alternativesView(id));
  }

  if (action === 's') {
    const choice = interaction.values[0];
    if (choice === 'cancel') {
      pending.delete(id);
      return interaction.update({ content: 'Request cancelled.', embeds: [], components: [] });
    }
    if (choice === 'free') { if (p.product) p.alts = [p.product, ...p.alts].slice(0, 5); p.product = null; }
    else {
      const chosen = p.alts.find(a => `p:${a.id}` === choice);
      if (chosen) { p.alts = [p.product, ...p.alts.filter(a => a !== chosen)].filter(Boolean).slice(0, 5); p.product = chosen; }
    }
    p.picked = false;
    return interaction.update(confirmView(id));
  }

  if (action === 'c') {
    await interaction.deferUpdate();
    if (!p.staff && (await requestsToday(p.userId)) >= DAILY_LIMIT) {
      pending.delete(id);
      return interaction.editReply({ content: `You've reached the limit of ${DAILY_LIMIT} requests today. It resets at midnight.`, embeds: [], components: [] });
    }
    pending.delete(id);
    await rememberCustomer(p.userId, p.irlName, p.handle);
    await addCustomerItem({
      irlName: p.irlName, handle: p.handle, discordId: p.userId,
      productId: p.product?.id ?? null, request: p.product?.name ?? p.typed, qty: p.qty,
    });
    await q(`INSERT INTO order_log (discord_id) VALUES ($1)`, [p.userId]);
    const used = await requestsToday(p.userId);
    const order = await currentOrderFor(p.userId);
    const embed = orderEmbed(order, '⟁ Request logged in the archive')
      .setAuthor({ name: `Added: ${p.product ? prodName(p.product) : p.typed} ×${p.qty}` });
    if (!p.staff) embed.setFooter({ text: `Pickup name: ${order.irl_name} • ${used}/${DAILY_LIMIT} requests used today` });
    return interaction.editReply({ content: '', embeds: [embed], components: [] });
  }
}

// ---------- slash commands ----------
async function onCommand(interaction) {
  if (!allowedChannel(interaction)) {
    return interaction.reply({ content: 'Please use the store order channel for that.', flags: EPHEMERAL });
  }
  const userId = interaction.user.id;

  if (interaction.commandName === 'order') {
    const staff = isStaff(interaction);
    if (!staff) {
      const wait = COOLDOWN_MS - (Date.now() - (lastOrderAt.get(userId) || 0));
      if (wait > 0) return interaction.reply({ content: `⏳ Slow down — you can place another request in ${Math.ceil(wait / 1000)}s.`, flags: EPHEMERAL });
      lastOrderAt.set(userId, Date.now());
    }
    const value = interaction.options.getString('item', true);
    const qty = interaction.options.getInteger('quantity') ?? 1;
    const typedName = interaction.options.getString('name')?.trim();
    const known = typedName ? null : await getCustomer(userId);

    if (!staff && (await requestsToday(userId)) >= DAILY_LIMIT) {
      return interaction.reply({ content: `You've reached the limit of ${DAILY_LIMIT} requests today. It resets at midnight.`, flags: EPHEMERAL });
    }
    const name = typedName || known?.irl_name;
    if (name) return startConfirm(interaction, { irlName: name, value, qty });

    // First-time customer: ask for their real name, then show the confirmation.
    awaitingName.set(userId, { value, qty });
    const modal = new ModalBuilder().setCustomId('wraith-name').setTitle('Identify yourself')
      .addComponents(new ActionRowBuilder().addComponents(
        new TextInputBuilder().setCustomId('irl_name').setLabel('Your real name (for pickup at the store)')
          .setStyle(TextInputStyle.Short).setRequired(true).setMaxLength(60)));
    return interaction.showModal(modal);
  }

  if (interaction.commandName === 'myorder') {
    await interaction.deferReply({ flags: EPHEMERAL });
    const order = await currentOrderFor(userId);
    if (!order?.items.length) return interaction.editReply('You have nothing requested for the next order. Use `/order` to add something.');
    return interaction.editReply({ embeds: [orderEmbed(order, '⟁ Your pending request')] });
  }

  if (interaction.commandName === 'cancel') {
    await interaction.deferReply({ flags: EPHEMERAL });
    const order = await currentOrderFor(userId);
    const item = order?.items.find(i => String(i.id) === interaction.options.getString('item', true));
    if (!item) return interaction.editReply("That item isn't in your current request (it may already have been ordered — ask staff).");
    await q(`DELETE FROM order_items WHERE id=$1`, [item.id]);
    order.items = order.items.filter(i => i.id !== item.id);
    if (!order.items.length) await q(`DELETE FROM orders WHERE id=$1`, [order.id]);
    return interaction.editReply({
      content: `Removed **${itemName(item)}**.`,
      embeds: order.items.length ? [orderEmbed(order, '⟁ Your pending request')] : [],
    });
  }

  if (interaction.commandName === 'setname') {
    await interaction.deferReply({ flags: EPHEMERAL });
    const name = interaction.options.getString('name', true).trim();
    await rememberCustomer(userId, name, interaction.user.username);
    const batch = await openBatch();
    await q(`UPDATE orders SET irl_name=$1 WHERE batch_id=$2 AND discord_id=$3`, [name, batch.id, userId]);
    return interaction.editReply(`Pickup name set to **${name}**.`);
  }
}

async function onAutocomplete(interaction) {
  const focused = interaction.options.getFocused(true);
  if (interaction.commandName === 'order') {
    const typed = focused.value.trim();
    const hits = typed ? await searchProducts(typed, 24) : [];
    const choices = hits.map(p => ({ name: productLabel(p), value: `p:${p.id}` }));
    if (typed && !(hits[0]?.score >= 1)) choices.push({ name: `“${typed}” (search the GW list for this)`.slice(0, 100), value: typed.slice(0, 100) });
    return interaction.respond(choices.slice(0, 25));
  }
  if (interaction.commandName === 'cancel') {
    const order = await currentOrderFor(interaction.user.id);
    const text = focused.value.toLowerCase();
    return interaction.respond((order?.items || [])
      .filter(i => itemName(i).toLowerCase().includes(text))
      .slice(0, 25)
      .map(i => ({ name: `${itemName(i)} ×${i.qty}`.slice(0, 100), value: String(i.id) })));
  }
  return interaction.respond([]);
}

async function onModal(interaction) {
  if (interaction.customId !== 'wraith-name') return;
  const req = awaitingName.get(interaction.user.id);
  awaitingName.delete(interaction.user.id);
  const name = interaction.fields.getTextInputValue('irl_name').trim();
  await interaction.deferReply({ flags: EPHEMERAL });
  await rememberCustomer(interaction.user.id, name, interaction.user.username);
  if (!req) return interaction.editReply(`Pickup name set to **${name}**. Run \`/order\` again to add your item.`);
  return startConfirm(interaction, { irlName: name, value: req.value, qty: req.qty });
}

// ---------- background: heartbeat + DMs queued by the website ----------
function startBackgroundLoops(client) {
  const beat = () => q(`INSERT INTO bot_heartbeat (id, tag, seen_at) VALUES (1, $1, now())
    ON CONFLICT (id) DO UPDATE SET tag=excluded.tag, seen_at=now()`, [client.user.tag]).catch(e => console.warn('[bot] heartbeat failed:', e.message));
  beat();
  setInterval(beat, 30_000);

  let busy = false;
  setInterval(async () => {
    if (busy) return;
    busy = true;
    try {
      const msgs = await q(`SELECT * FROM outbox WHERE status='pending' ORDER BY id LIMIT 10`);
      for (const m of msgs) {
        try {
          const user = await client.users.fetch(m.discord_id);
          await user.send({ embeds: [new EmbedBuilder().setColor(m.tone === 'back' ? GREEN : RED).setTitle('⟁ Canoptek Wraith').setDescription(m.message)] });
          await q(`UPDATE outbox SET status='sent' WHERE id=$1`, [m.id]);
          console.log('[bot] DM sent to', user.tag);
        } catch (e) {
          await q(`UPDATE outbox SET status='failed', error=$2 WHERE id=$1`, [m.id, e.message]);
          console.warn('[bot] DM failed for', m.discord_id, e.message);
        }
      }
    } catch (e) {
      console.warn('[bot] outbox check failed:', e.message);
    } finally { busy = false; }
  }, 10_000);

  // Keep the catalog warm so autocomplete answers inside Discord's 3-second window.
  catalogIndex().catch(() => {});
  setInterval(() => catalogIndex().catch(() => {}), 60_000);
}

export async function startBot() {
  const { DISCORD_TOKEN: token, DISCORD_CLIENT_ID: appId, DISCORD_GUILD_ID: guildId } = process.env;
  if (!token) throw new Error('DISCORD_TOKEN is not set in .env');

  await setupSchema(); // creates/updates tables; harmless if they exist

  if (appId) {
    const rest = new REST().setToken(token);
    const route = guildId ? Routes.applicationGuildCommands(appId, guildId) : Routes.applicationCommands(appId);
    await rest.put(route, { body: commands });
    console.log(`[bot] registered ${commands.length} slash commands ${guildId ? 'to your server' : 'globally (may take up to an hour to appear)'}`);
  }

  // Load the catalog before going online so the very first autocomplete is instant.
  const index = await catalogIndex();
  console.log(`[bot] catalog loaded: ${index.length} products`);

  const client = new Client({ intents: [GatewayIntentBits.Guilds] });
  client.on(Events.Error, e => console.error('[bot] client error:', e.message));
  client.once(Events.ClientReady, c => {
    console.log(`[bot] awakened as ${c.user.tag}`);
    startBackgroundLoops(c);
  });
  client.on(Events.InteractionCreate, async interaction => {
    try {
      if (interaction.isAutocomplete()) return await onAutocomplete(interaction);
      if (interaction.isChatInputCommand()) return await onCommand(interaction);
      if (interaction.isModalSubmit()) return await onModal(interaction);
      if ((interaction.isButton() || interaction.isStringSelectMenu()) && interaction.customId.startsWith('wr:')) return await onComponent(interaction);
    } catch (e) {
      // 10062 = Discord already discarded this interaction (normal for autocomplete when someone types fast).
      if (e?.code === 10062 && interaction.isAutocomplete()) return;
      console.error('[bot]', e);
      if (interaction.isAutocomplete()) return;
      const msg = { content: 'Something went wrong — please tell a staff member.', embeds: [], components: [], flags: EPHEMERAL };
      (interaction.deferred || interaction.replied ? interaction.editReply(msg) : interaction.reply(msg)).catch(() => {});
    }
  });
  await client.login(token);
  return client;
}

// Keep the bot alive through unexpected errors; log them instead of crashing.
process.on('unhandledRejection', e => console.error('[bot] unhandled:', e?.message || e));

// Run directly: `npm run bot`
if (process.argv[1]?.endsWith('bot.js')) {
  startBot().catch(e => { console.error('[bot] failed to start:', e.message); pool.end(); process.exit(1); });
}
