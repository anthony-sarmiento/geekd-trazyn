// Creates the tables in Supabase. Run once with: npm run db:setup
import 'dotenv/config';
import { setupSchema, pool } from '../src/db.js';

try {
  await setupSchema();
  console.log('Database ready.');
} catch (e) {
  console.error('Setup failed:', e.message);
  process.exitCode = 1;
} finally {
  await pool.end();
}
