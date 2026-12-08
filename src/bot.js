// Canoptek Wraith — the Discord side. Runs on the store PC; shares the Supabase database with the website.
import 'dotenv/config';
import {
  Client, GatewayIntentBits, Events, SlashCommandBuilder, REST, Routes, EmbedBuilder,
  ModalBuilder, TextInputBuilder, TextInputStyle, ActionRowBuilder, MessageFlags,
} from 'discord.js';
import {
  q, one, pool, setupSchema, openBatch, searchProducts, addCustomerItem, rememberCustomer, getCustomer, itemsForOrder,
} from './db.js';

const GREEN = 0x39ff88;
const money = n => (n == null ? '—' : `$${Number(n).toFixed(2)}`);
const EPHEMERAL = MessageFlags.Ephemeral;

const commands = [
  new SlashCommandBuilder().setName('order').setDescription('Request a model or paint for the next store order')
    .addStringOption(o => o.setName('item').setDescription('Start typing a product name').setRequired(true).setAutocomplete(true))
    .addIntegerOption(o => o.setName('quantity').setDescription('How many (default 1)').setMinValue(1).setMaxValue(50))
    .addStringOption(o => o.setName('name').setDescription('Your real name for pickup (only needed the first time)').setMaxLength(60)),
  new SlashCommandBuilder().setName('myorder').setDescription('See what you have requested for the next store order'),
  new SlashCommandBuilder().setName('cancel').setDescription('Remove something from your request')
    .addStringOption(o => o.setName('item').setDescription('Which item to remove').setRequired(true).setAutocomplete(true)),
  new SlashCommandBuilder().setName('setname').setDescription('Change the real name staff will use for your pickup')
    .addStringOption(o => o.setName('name').setDescription('Your real name').setRequired(true).setMaxLength(60)),
].map(c => c.toJSON());

// Item choice waiting on the "what's your name?" modal, keyed by Discord user id.
const pendingNameModal = new Map();

function allowedChannel(interaction) {
  const ids = (process.env.ORDER_CHANNEL_IDS || '').split(',').map(s => s.trim()).filter(Boolean);
  return !ids.length || ids.includes(interaction.channelId);
}

async function currentOrderFor(discordId) {
  const batch = await openBatch();
  const order = await one(`SELECT * FROM orders WHERE batch_id=$1 AND discord_id=$2`, [batch.id, discordId]);
  if (order) order.items = await itemsForOrder(order.id);
  return order;
}

/** Turn the autocomplete value (or whatever the user typed) into a product or a free-text request. */
async function resolveItem(value) {
  const m = /^p:(\d+)$/.exec(value);
  if (m) {
    const p = await one(`SELECT * FROM products WHERE id=$1`, [Number(m[1])]);
    if (p) return { productId: p.id, request: p.name };
  }
  const exact = await one(`SELECT * FROM products WHERE active AND (lower(name)=lower($1) OR lower(code)=lower($1)) LIMIT 1`, [value]);
  if (exact) return { productId: exact.id, request: exact.name };
  return { productId: null, request: value.trim() };
}

const itemLine = i => `▸ **${i.product_name || i.request}** ×${i.qty}${i.product_id ? '' : ' *(not in catalog yet — staff will confirm)*'}`;

const orderEmbed = (order, title) => new EmbedBuilder().setColor(GREEN).setTitle(title)
  .setDescription(order.items.length ? order.items.map(itemLine).join('\n') : '*No items.*')
  .setFooter({ text: `Pickup name: ${order.irl_name} • Canoptek Wraith` });

async function placeItem(interaction, irlName, itemValue, qty) {
  await interaction.deferReply({ flags: EPHEMERAL }); // database round trips can exceed Discord's 3s limit
  const handle = interaction.user.username;
  await rememberCustomer(interaction.user.id, irlName, handle);
  const item = await resolveItem(itemValue);
  if (!item.request) return interaction.editReply('I need to know what you want to order.');
  await addCustomerItem({ irlName, handle, discordId: interaction.user.id, productId: item.productId, request: item.request, qty });
  const order = await currentOrderFor(interaction.user.id);
  return interaction.editReply({
    embeds: [orderEmbed(order, '⟁ Request logged in the archive').setAuthor({ name: `Added: ${item.request} ×${qty}` })],
  });
}

async function onCommand(interaction) {
  if (!allowedChannel(interaction)) {
    return interaction.reply({ content: 'Please use the store order channel for that.', flags: EPHEMERAL });
  }
  const userId = interaction.user.id;

  if (interaction.commandName === 'order') {
    const itemValue = interaction.options.getString('item', true);
    const qty = interaction.options.getInteger('quantity') ?? 1;
    const typedName = interaction.options.getString('name')?.trim();
    // Look up the remembered name quickly; a modal must be shown within 3 seconds of the command.
    const name = typedName || (await getCustomer(userId))?.irl_name;
    if (name) return placeItem(interaction, name, itemValue, qty);

    pendingNameModal.set(userId, { itemValue, qty });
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
      content: `Removed **${item.product_name || item.request}**.`,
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
    const choices = (await searchProducts(typed, 24)).map(p => ({
      name: `${p.name}${p.price != null ? ` — ${money(p.price)}` : ''}`.slice(0, 100),
      value: `p:${p.id}`,
    }));
    // Let people ask for things that aren't in the catalog yet.
    if (typed && !choices.some(c => c.name.toLowerCase().startsWith(typed.toLowerCase()))) {
      choices.push({ name: `Request "${typed}" (not in catalog)`.slice(0, 100), value: typed.slice(0, 100) });
    }
    return interaction.respond(choices.slice(0, 25));
  }
  if (interaction.commandName === 'cancel') {
    const order = await currentOrderFor(interaction.user.id);
    const text = focused.value.toLowerCase();
    return interaction.respond((order?.items || [])
      .filter(i => (i.product_name || i.request).toLowerCase().includes(text))
      .slice(0, 25)
      .map(i => ({ name: `${i.product_name || i.request} ×${i.qty}`.slice(0, 100), value: String(i.id) })));
  }
  return interaction.respond([]);
}

async function onModal(interaction) {
  if (interaction.customId !== 'wraith-name') return;
  const pending = pendingNameModal.get(interaction.user.id);
  pendingNameModal.delete(interaction.user.id);
  const name = interaction.fields.getTextInputValue('irl_name').trim();
  if (!pending) {
    await rememberCustomer(interaction.user.id, name, interaction.user.username);
    return interaction.reply({ content: `Pickup name set to **${name}**. Run \`/order\` again to add your item.`, flags: EPHEMERAL });
  }
  return placeItem(interaction, name, pending.itemValue, pending.qty);
}

/** Heartbeat so the website can show the bot as online, and deliver DMs the website queued. */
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
          await user.send({ embeds: [new EmbedBuilder().setColor(GREEN).setTitle('⟁ Canoptek Wraith').setDescription(m.message)] });
          await q(`UPDATE outbox SET status='sent' WHERE id=$1`, [m.id]);
        } catch (e) {
          await q(`UPDATE outbox SET status='failed', error=$2 WHERE id=$1`, [m.id, e.message]);
          console.warn('[bot] DM failed for', m.discord_id, e.message);
        }
      }
    } catch (e) {
      console.warn('[bot] outbox check failed:', e.message);
    } finally { busy = false; }
  }, 10_000);
}

export async function startBot() {
  const { DISCORD_TOKEN: token, DISCORD_CLIENT_ID: appId, DISCORD_GUILD_ID: guildId } = process.env;
  if (!token) throw new Error('DISCORD_TOKEN is not set in .env');

  await setupSchema(); // creates any missing tables; harmless if they exist

  if (appId) {
    const rest = new REST().setToken(token);
    // Server-specific commands appear instantly; global ones can take up to an hour.
    const route = guildId ? Routes.applicationGuildCommands(appId, guildId) : Routes.applicationCommands(appId);
    await rest.put(route, { body: commands });
    console.log(`[bot] registered ${commands.length} slash commands ${guildId ? 'to your server' : 'globally (may take up to an hour to appear)'}`);
  }

  const client = new Client({ intents: [GatewayIntentBits.Guilds] });
  client.once(Events.ClientReady, c => {
    console.log(`[bot] awakened as ${c.user.tag}`);
    startBackgroundLoops(c);
  });
  client.on(Events.InteractionCreate, async interaction => {
    try {
      if (interaction.isAutocomplete()) return await onAutocomplete(interaction);
      if (interaction.isChatInputCommand()) return await onCommand(interaction);
      if (interaction.isModalSubmit()) return await onModal(interaction);
    } catch (e) {
      console.error('[bot]', e);
      if (interaction.isAutocomplete()) return;
      const msg = { content: 'Something went wrong — please tell a staff member.', flags: EPHEMERAL };
      (interaction.deferred || interaction.replied ? interaction.editReply(msg) : interaction.reply(msg)).catch(() => {});
    }
  });
  await client.login(token);
  return client;
}

// Run directly: `npm run bot`
if (process.argv[1]?.endsWith('bot.js')) {
  startBot().catch(e => { console.error('[bot] failed to start:', e.message); pool.end(); process.exit(1); });
}
