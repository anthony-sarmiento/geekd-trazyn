// Import the product catalog from the GW trade range sheet (CSV export or pasted from Google Sheets).
import { q, tx } from './db.js';

/** Minimal RFC-4180 CSV parser (handles quotes, and tab-separated text pasted from Sheets). */
export function parseCsv(text) {
  const rows = [];
  let row = [], field = '', inQuotes = false;
  text = text.replace(/^\uFEFF/, '');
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

// Header names per field, in priority order (compared lower-case with punctuation removed).
// Matches the GW sheet: "Short Code", "Description", "US/$ Trade", "US/$ Retail", "Race", "System", "Barcode".
const HEADER_GUESSES = {
  name: ['description', 'name', 'productname', 'item', 'title'],
  code: ['shortcode', 'code', 'sku', 'itemcode', 'ordercode'],
  price: ['ustrade', 'trade', 'tradeprice', 'price', 'cost', 'wholesale'],
  retail: ['usretail', 'retail', 'rrp', 'msrp'],
  category: ['race', 'category', 'faction', 'army'],
  system: ['system', 'game'],
  barcode: ['barcode', 'ean', 'upc'],
  release: ['releasedate', 'release'],
};

const norm = s => String(s || '').toLowerCase().replace(/[^a-z0-9]/g, '');

export function guessColumns(header) {
  const normalized = header.map(norm);
  const cols = {};
  for (const [field, names] of Object.entries(HEADER_GUESSES)) {
    for (const n of names) {
      const i = normalized.indexOf(n);
      if (i !== -1 && !Object.values(cols).includes(i)) { cols[field] = i; break; }
    }
  }
  return cols;
}

export function parsePrice(v) {
  if (v === undefined || v === null) return null;
  const n = parseFloat(String(v).replace(/[^0-9.\-]/g, ''));
  return Number.isFinite(n) ? n : null;
}

// GW slash-abbreviations, expanded wherever they appear in a name.
const ABBREV = [
  [/\bCHAOS S\/MARINES\b/g, 'CHAOS SPACE MARINES'], [/\bS\/MARINES\b/g, 'SPACE MARINES'], [/\bS\/M\b/g, 'SPACE MARINES'],
  [/\bA\/MILITARUM\b/g, 'ASTRA MILITARUM'], [/\bD\/G\b/g, 'DEATH GUARD'], [/\bG\/KNIGHTS\b/g, 'GREY KNIGHTS'],
  [/\bS\/ETERNALS\b/g, 'STORMCAST ETERNALS'], [/\bS\/E\b/g, 'STORMCAST ETERNALS'], [/\bL\/I\b/g, 'LEGIONS IMPERIALIS'],
  [/\bL\/ASTARTES\b/g, 'LEGIONES ASTARTES'], [/\bK\/T\b/g, 'KILL TEAM'], [/\bU\/HIVE\b/g, 'UNDERHIVE'],
  [/\bG\/GITZ\b/g, 'GLOOMSPITE GITZ'], [/\bF-E COURTS\b/g, 'FLESH-EATER COURTS'], [/\bR-L\b/g, 'REALM-LORDS'],
  [/\bC\/O\/S\b/g, 'CITIES OF SIGMAR'], [/\bB\/K\b/g, 'BLADES OF KHORNE'], [/\bN\/HAUNT\b/g, 'NIGHTHAUNT'],
  [/\bK\/OVERLORDS\b/g, 'KHARADRON OVERLORDS'], [/\bM-E SBG\b/g, 'MIDDLE-EARTH SBG'], [/\bWH UNDERWORLDS\b/g, 'WARHAMMER UNDERWORLDS'],
  [/\bA\/SORORITAS\b/g, 'ADEPTA SORORITAS'], [/\bA\/CUSTODES\b/g, 'ADEPTUS CUSTODES'], [/\bA\/MECHANICUS\b/g, 'ADEPTUS MECHANICUS'],
];
// Prefixes that only mean something at the very start and with a colon (so "NECRONS" isn't read as "NEC:").
const PREFIXES = [
  [/^STD:\s*/, 'Slaves to Darkness: '], [/^NEC:\s*/, 'Necromunda: '], [/^HH:\s*/, 'Horus Heresy: '],
  [/^MECH:\s*/, 'Mechanicum: '], [/^AOS:\s*/, 'Age of Sigmar: '], [/^TN:\s*/, 'Pro Tone: '], [/^B:\s*/, 'Base: '],
  [/^L:\s*/, 'Layer: '], [/^S:\s*/, 'Shade: '], [/^C:\s*/, 'Contrast: '], [/^D:\s*/, 'Dry: '], [/^T:\s*/, 'Technical: '],
];
const KEEP_UPPER = new Set(['II', 'III', 'IV', 'VI', 'VII', 'VIII', 'IX', 'XI', 'MKII', 'MKIII', 'MKIV', 'MKVI', 'HB', 'PB', 'ENG', 'US', 'USA', 'UK', 'RSV', 'SBG', 'TOW', 'HQ', 'NB', 'XL', 'LE', '40K', 'GW']);
const SMALL = new Set(['of', 'the', 'and', 'to', 'in', 'on', 'with', 'for', 'a', 'an', 'w']);

/** "NECRONS: NECRON WARRIORS" -> "Necrons: Necron Warriors"; "B: KHORNE RED 12ML JUC X6" -> "Base: Khorne Red 12ml x6". */
export function prettyName(raw) {
  let s = String(raw || '').trim().replace(/\s+/g, ' ');
  if (!s) return s;
  for (const [re, rep] of ABBREV) s = s.replace(re, rep);
  let prefix = '';
  for (const [re, rep] of PREFIXES) if (re.test(s)) { prefix = rep; s = s.replace(re, ''); break; }
  if (s === s.toUpperCase()) {
    s = s.toLowerCase().replace(/[a-z0-9]+(?:'[a-z]+)?/g, (w, i) => {
      const up = w.toUpperCase();
      if (KEEP_UPPER.has(up)) return up;
      if (/^\d+ml$/.test(w)) return w;
      if (/^x\d+$/.test(w)) return w;
      if (i > 0 && SMALL.has(w)) return w;
      return w[0].toUpperCase() + w.slice(1);
    });
  }
  s = s.replace(/\bJuc\b\s*/g, '').replace(/\s*:\s*/g, ': ').replace(/\s+/g, ' ').trim();
  return prefix + s;
}

/**
 * Import rows. Products are matched on code (or name) and updated in place, so importing next
 * week's sheet refreshes prices without breaking existing orders.
 */
export async function importCsv(text, columns) {
  const rows = parseCsv(text);
  if (rows.length < 2) throw new Error('The CSV needs a header row and at least one product.');
  // The GW sheet sometimes has a title row above the real header; find the first row with a recognisable header.
  let headerIdx = rows.findIndex(r => guessColumns(r).name !== undefined);
  if (headerIdx === -1) throw new Error(`Couldn't find a product name/description column. First row: ${rows[0].join(', ')}`);
  const header = rows[headerIdx];
  const cols = { ...guessColumns(header), ...(columns || {}) };

  const existing = await q(`SELECT id, lower(code) AS code, lower(raw_name) AS raw, lower(name) AS name FROM products`);
  const byCode = new Map(existing.filter(p => p.code).map(p => [p.code, p.id]));
  const byName = new Map();
  for (const p of existing) { if (p.raw) byName.set(p.raw, p.id); byName.set(p.name, p.id); }

  const get = (r, f) => (cols[f] !== undefined ? (r[cols[f]] ?? '').trim() : '');
  const inserts = [], updates = [], seen = new Set();
  let skipped = 0;
  for (const r of rows.slice(headerIdx + 1)) {
    const raw = get(r, 'name');
    if (!raw) { skipped++; continue; }
    const code = get(r, 'code') || null;
    const key = (code || raw).toLowerCase();
    if (seen.has(key)) { skipped++; continue; }
    seen.add(key);
    const rec = {
      name: prettyName(raw), raw_name: raw, code,
      price: parsePrice(get(r, 'price')), retail: parsePrice(get(r, 'retail')),
      category: get(r, 'category') || null, system: get(r, 'system') || null,
      barcode: get(r, 'barcode') || null, release: get(r, 'release') || null,
    };
    rec.id = (code && byCode.get(code.toLowerCase())) || byName.get(raw.toLowerCase()) || byName.get(rec.name.toLowerCase());
    (rec.id ? updates : inserts).push(rec);
  }

  const F = ['name', 'raw_name', 'code', 'price', 'retail', 'category', 'system', 'barcode', 'release'];
  const T = ['text', 'text', 'text', 'numeric', 'numeric', 'text', 'text', 'text', 'text'];
  const arrays = list => F.map(f => list.map(x => x[f] ?? null));
  let hidden = 0, hideSkipped = false;
  await tx(async t => {
    const kept = updates.map(x => x.id);
    for (let i = 0; i < inserts.length; i += 1000) {
      const chunk = inserts.slice(i, i + 1000);
      const ids = await t.q(`INSERT INTO products (${F.join(',')})
        SELECT * FROM unnest(${T.map((ty, j) => `$${j + 1}::${ty}[]`).join(',')}) RETURNING id`, arrays(chunk));
      kept.push(...ids.map(r => r.id));
    }
    for (let i = 0; i < updates.length; i += 1000) {
      const chunk = updates.slice(i, i + 1000);
      await t.q(`UPDATE products p SET ${F.map(f => `${f}=u.${f}`).join(', ')}, active=TRUE
        FROM unnest($1::int[], ${T.map((ty, j) => `$${j + 2}::${ty}[]`).join(',')}) AS u(id, ${F.join(',')})
        WHERE p.id = u.id`, [chunk.map(x => x.id), ...arrays(chunk)]);
    }
    // Hide sheet products GW dropped (no longer orderable, but kept so old orders still show them).
    // Products added by hand on the Catalog tab (no raw_name) are never hidden. If the new file is much
    // smaller than the catalog it's probably a partial sheet, so nothing is hidden.
    const { n: imported } = await t.one(`SELECT COUNT(*) AS n FROM products WHERE active AND raw_name IS NOT NULL`);
    if (kept.length < imported * 0.5) hideSkipped = true;
    else hidden = (await t.q(`UPDATE products SET active=FALSE
      WHERE active AND raw_name IS NOT NULL AND NOT (id = ANY($1)) RETURNING id`, [kept])).length;
  });
  return {
    added: inserts.length, updated: updates.length, skipped, hidden, hideSkipped,
    columns: Object.fromEntries(Object.entries(cols).map(([k, i]) => [k, header[i]])),
  };
}
