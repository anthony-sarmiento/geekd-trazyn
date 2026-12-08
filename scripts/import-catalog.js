// Import a catalog CSV from the command line: npm run import -- "path/to/sheet.csv"
import 'dotenv/config';
import fs from 'node:fs';
import { pool, setupSchema } from '../src/db.js';
import { importCsv } from '../src/catalog.js';

const file = process.argv[2];
if (!file) { console.error('Usage: npm run import -- "path/to/sheet.csv"'); process.exit(1); }
try {
  await setupSchema();
  const r = await importCsv(fs.readFileSync(file, 'utf8'));
  console.log(`Added ${r.added}, updated ${r.updated}, skipped ${r.skipped}. ` +
    (r.hideSkipped ? 'File is much smaller than the catalog, so nothing was hidden.' : `Hid ${r.hidden} product(s) no longer on the sheet.`));
  console.log('Columns used:', r.columns);
} catch (e) {
  console.error('Import failed:', e.message);
  process.exitCode = 1;
} finally {
  await pool.end();
}
