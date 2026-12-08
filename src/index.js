// Local development: the website plus the Discord interactions endpoint on http://localhost:3000.
// In production both run on Vercel (api/index.js).
import 'dotenv/config';
import { startWeb } from './web.js';

startWeb();
