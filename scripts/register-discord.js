// One-time Discord setup: registers the slash commands and points Discord at the Vercel endpoint.
//   npm run register -- https://canoptekwraith.vercel.app
// Run it again whenever the commands change. (Uses DISCORD_TOKEN / DISCORD_CLIENT_ID / DISCORD_GUILD_ID from .env.)
import 'dotenv/config';
import { COMMANDS } from '../src/interactions.js';
import { discord } from '../src/discord.js';
import { pool } from '../src/db.js';

const site = process.argv[2]?.replace(/\/+$/, '');
const { DISCORD_CLIENT_ID: appId, DISCORD_GUILD_ID: guildId } = process.env;
try {
  const route = guildId ? `/applications/${appId}/guilds/${guildId}/commands` : `/applications/${appId}/commands`;
  const cmds = await discord('PUT', route, COMMANDS);
  console.log(`Registered ${cmds.length} slash commands ${guildId ? 'to your server' : 'globally'}.`);
  if (site) {
    // Discord immediately sends a signed test request to this URL and refuses it if verification fails.
    const app = await discord('PATCH', '/applications/@me', { interactions_endpoint_url: `${site}/interactions` });
    console.log('Interactions endpoint set to', app.interactions_endpoint_url);
  }
} catch (e) {
  console.error('Failed:', e.message);
  process.exitCode = 1;
} finally {
  await pool.end();
}
