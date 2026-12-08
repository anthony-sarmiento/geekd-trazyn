// Typo-tolerant product search: "necron warirs" -> "Necrons: Necron Warriors".
// The whole catalog (~2k products) is scored in memory, which is far faster than a database round trip.

const ABBREVIATIONS = {
  sm: 'space marines', am: 'astra militarum', dg: 'death guard', gk: 'grey knights', se: 'stormcast eternals',
  csm: 'chaos space marines', gsc: 'genestealer cults', ba: 'blood angels', da: 'dark angels', sw: 'space wolves',
  bt: 'black templars', ksons: 'thousand sons', tsons: 'thousand sons', admech: 'adeptus mechanicus',
  custodes: 'adeptus custodes', sob: 'adepta sororitas', aos: 'age of sigmar', kt: 'kill team', cp: 'combat patrol',
  hh: 'horus heresy', std: 'slaves to darkness', ec: 'emperors children', wk: 'world eaters', we: 'world eaters',
};

export function normalize(s) {
  return String(s || '').toLowerCase()
    .replace(/&/g, ' and ').replace(/['’]/g, '').replace(/[^a-z0-9]+/g, ' ').trim();
}

function tokens(s) {
  const words = normalize(s).split(' ').filter(Boolean);
  const out = [...words];
  // Joined neighbours, so "bloodbowl" matches "Blood Bowl" and "battleforce" matches "Battle Force".
  for (let i = 0; i + 1 < words.length; i++) out.push(words[i] + words[i + 1]);
  return out;
}

/** Query words, with common player shorthand expanded ("cp" -> "combat patrol"). */
function queryTokens(q) {
  return q.split(' ').filter(Boolean).flatMap(t => (ABBREVIATIONS[t] ? ABBREVIATIONS[t].split(' ') : [t]));
}

/** Optimal-string-alignment distance (Levenshtein + adjacent swaps), bailing out early above `max`. */
function distance(a, b, max) {
  if (Math.abs(a.length - b.length) > max) return max + 1;
  let prev2 = null, prev = Array.from({ length: b.length + 1 }, (_, i) => i);
  for (let i = 1; i <= a.length; i++) {
    const cur = [i];
    let rowMin = i;
    for (let j = 1; j <= b.length; j++) {
      const cost = a[i - 1] === b[j - 1] ? 0 : 1;
      let v = Math.min(prev[j] + 1, cur[j - 1] + 1, prev[j - 1] + cost);
      if (prev2 && i > 1 && j > 1 && a[i - 1] === b[j - 2] && a[i - 2] === b[j - 1]) v = Math.min(v, prev2[j - 2] + 1);
      cur.push(v);
      if (v < rowMin) rowMin = v;
    }
    if (rowMin > max) return max + 1;
    prev2 = prev; prev = cur;
  }
  return prev[b.length];
}

/** How well one typed word matches one catalog word, 0..1. */
function wordScore(q, t) {
  if (q === t) return 1;
  if (t.startsWith(q)) return q.length >= 3 ? 0.92 : 0.6;            // still typing
  if (q === t + 's' || t === q + 's' || (t.length >= 4 && q.startsWith(t) && q.length - t.length <= 2)) return 0.9; // plural slips
  if (q.length < 3) return 0;
  const max = q.length <= 4 ? 1 : q.length <= 7 ? 2 : 3;
  const d = distance(q, t, max);
  if (d > max) return 0;
  return Math.max(0, 1 - d / Math.max(q.length, t.length)) * 0.95;
}

/** Build the in-memory search index. */
export function buildIndex(products) {
  return products.map(p => {
    const nameTokens = tokens(`${p.name} ${p.raw_name || ''}`);
    const extraTokens = tokens(`${p.category || ''} ${p.system || ''}`);
    return {
      p,
      code: normalize(p.code).replace(/ /g, ''),
      name: normalize(p.name),
      nameTokens: [...new Set(nameTokens)],
      extraTokens: [...new Set(extraTokens)],
    };
  });
}

/** Returns [{ product, score }] best first. score >= ~0.6 is a confident match. */
export function fuzzySearch(index, query, limit = 25) {
  const q = normalize(query);
  if (!q) return [];
  const qCode = q.replace(/ /g, '');
  const qTokens = queryTokens(q);
  const results = [];

  for (const e of index) {
    if (e.code && e.code === qCode) { results.push({ product: e.p, score: 1.2 }); continue; }
    let total = 0, weight = 0, misses = 0;
    for (const qt of qTokens) {
      let best = 0;
      for (const t of e.nameTokens) { const s = wordScore(qt, t); if (s > best) best = s; if (best === 1) break; }
      if (best < 1) for (const t of e.extraTokens) { const s = wordScore(qt, t) * 0.85; if (s > best) best = s; }
      const w = Math.min(qt.length, 8);
      total += best * w; weight += w;
      if (best === 0) misses++;
    }
    if (misses === qTokens.length) continue;
    let score = total / weight;
    if (e.name.includes(q)) score += 0.15;                     // the exact phrase appears
    score -= Math.min(0.12, e.nameTokens.length * 0.008);      // prefer short, specific names
    if (score > 0.35) results.push({ product: e.p, score });
  }
  results.sort((a, b) => b.score - a.score || a.product.name.length - b.product.name.length);
  return results.slice(0, limit);
}
