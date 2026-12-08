// One-time Discord setup: registers the slash commands and points Discord at the Vercel endpoint.
//   npm run register -- https://canoptekwraith.vercel.app
// Run it again whenever the commands change. Commands are added to every server the bot is in (instantly), so run it again after inviting the bot somewhere new.
import 'dotenv/config';
import { COMMANDS } from '../src/interactions.js';
import { discord } from '../src/discord.js';
import { pool } from '../src/db.js';

const site = process.argv[2]?.replace(/\/+$/, '');
const appId = process.env.DISCORD_CLIENT_ID;
try {
  const guilds = await discord('GET', '/users/@me/guilds');
  for (const g of guilds) {
    const cmds = await discord('PUT', `/applications/${appId}/guilds/${g.id}/commands`, COMMANDS);
    console.log(`Registered ${cmds.length} slash commands in ${g.name}.`);
  }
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
