// Import the product catalog from a CSV export of the price spreadsheet.
import { q, tx } from './db.js';

/** Minimal RFC-4180 CSV parser (handles quotes, commas and newlines inside quotes). */
export function parseCsv(text) {
  const rows = [];
  let row = [], field = '', inQuotes = false;
  text = text.replace(/^﻿/, '');
  // Pasting straight from Google Sheets gives tab-separated text; a downloaded .csv uses commas.
  const sep = text.split(/\r?\n/, 1)[0].includes('\t') ? '\t' : ',';
  for (let i = 0; i < text.length; i++) {
    const c = text[i];
    if (inQuotes) {
      if (c === '"' && text[i + 1] === '"') { field += '"'; i++; }
      else if (c === '"') inQuotes = false;
      else field += c;
    } else if (c === '"') inQuotes = true;
    else if (c === sep) { row.push(field); field = ''; }
    else if (c === '\n' || c === '\r') {
      if (c === '\r' && text[i + 1] === '\n') i++;
      row.push(field); rows.push(row); row = []; field = '';
    } else field += c;
  }
  if (field !== '' || row.length) { row.push(field); rows.push(row); }
  return rows.filter(r => r.some(v => v.trim() !== ''));
}

// Header names we recognise for each field (lower-case, compared after stripping punctuation).
const HEADER_GUESSES = {
  name: ['name', 'product', 'productname', 'description', 'item', 'title', 'model'],
  code: ['code', 'shortcode', 'sku', 'itemcode', 'productcode', 'gwcode', 'ordercode', 'id'],
  price: ['price', 'cost', 'wholesale', 'tradeprice', 'unitprice', 'storeprice', 'ourprice'],
  category: ['category', 'faction', 'army', 'range', 'system', 'type', 'group'],
};

const norm = s => String(s || '').toLowerCase().replace(/[^a-z0-9]/g, '');

export function guessColumns(header) {
  const cols = {};
  header.forEach((h, i) => {
    const n = norm(h);
    for (const [field, names] of Object.entries(HEADER_GUESSES)) {
      if (cols[field] === undefined && names.includes(n)) cols[field] = i;
    }
  });
  return cols;
}

export function parsePrice(v) {
  if (v === undefined || v === null) return null;
  const n = parseFloat(String(v).replace(/[^0-9.\-]/g, ''));
  return Number.isFinite(n) ? n : null;
}

/**
 * Import rows. Products are matched on code (or name if no code) and updated in place,
 * so re-importing a newer spreadsheet refreshes prices without breaking existing orders.
 */
export async function importCsv(text, columns) {
  const rows = parseCsv(text);
  if (rows.length < 2) throw new Error('The CSV needs a header row and at least one product.');
  const header = rows[0];
  const cols = { ...guessColumns(header), ...(columns || {}) };
  if (cols.name === undefined) {
    throw new Error(`Couldn't find a product-name column. Headers seen: ${header.join(', ')}`);
  }
  // Load existing products once, then write in bulk — row-by-row round trips to Supabase would be slow.
  const existing = await q(`SELECT id, lower(code) AS code, lower(name) AS name FROM products`);
  const byCode = new Map(existing.filter(p => p.code).map(p => [p.code, p.id]));
  const byName = new Map(existing.map(p => [p.name, p.id]));

  const inserts = [], updates = [], seen = new Set();
  let skipped = 0;
  for (const r of rows.slice(1)) {
    const name = (r[cols.name] || '').trim();
    if (!name) { skipped++; continue; }
    const code = cols.code !== undefined ? (r[cols.code] || '').trim() || null : null;
    const price = cols.price !== undefined ? parsePrice(r[cols.price]) : null;
    const category = cols.category !== undefined ? (r[cols.category] || '').trim() || null : null;
    const key = (code || name).toLowerCase();
    if (seen.has(key)) { skipped++; continue; } // duplicate row within the sheet
    seen.add(key);
    const id = (code && byCode.get(code.toLowerCase())) || byName.get(name.toLowerCase());
    (id ? updates : inserts).push({ id, name, code, price, category });
  }

  const col = (list, f) => list.map(x => x[f]);
  await tx(async t => {
    if (inserts.length) await t.q(`
      INSERT INTO products (name, code, price, category)
      SELECT * FROM unnest($1::text[], $2::text[], $3::numeric[], $4::text[])`,
    [col(inserts, 'name'), col(inserts, 'code'), col(inserts, 'price'), col(inserts, 'category')]);
    if (updates.length) await t.q(`
      UPDATE products p SET name=u.name, code=u.code, price=u.price, category=u.category, active=TRUE
      FROM unnest($1::int[], $2::text[], $3::text[], $4::numeric[], $5::text[]) AS u(id, name, code, price, category)
      WHERE p.id = u.id`,
    [col(updates, 'id'), col(updates, 'name'), col(updates, 'code'), col(updates, 'price'), col(updates, 'category')]);
  });
  return {
    added: inserts.length, updated: updates.length, skipped,
    columns: Object.fromEntries(Object.entries(cols).map(([k, i]) => [k, header[i]])),
  };
}
