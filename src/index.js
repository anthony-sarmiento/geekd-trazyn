// Local all-in-one: website on http://localhost:3000 plus the Discord bot.
import 'dotenv/config';
import { startWeb } from './web.js';
import { startBot } from './bot.js';

startWeb();
startBot().catch(e => console.error('[bot] failed to start:', e.message));
