// The three documents generated for each batch: owner (priced), distributor (codes), staff (pickup list).
import { one, ordersWhere, storeLinesForBatch } from './db.js';

// Vercel runs in UTC, so dates are formatted in the store's own time zone.
export const STORE_TZ = process.env.STORE_TIMEZONE || 'America/New_York';
export const fmtDate = d => new Date(d).toLocaleDateString('en-US', { timeZone: STORE_TZ });

const esc = s => String(s ?? '').replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
const oosNote = d => (d.oos.length
  ? `<div class="note no-print"><b>Left off — marked out of stock:</b><ul>${d.oos.map(i => `<li>${esc(i.product_name || i.request)} ×${i.qty} (${esc(i.who)})</li>`).join('')}</ul></div>`
  : '');
const money = n => (n == null ? '?' : `$${Number(n).toFixed(2)}`);

async function batchData(batchId) {
  const batch = await one(`SELECT * FROM batches WHERE id=$1`, [batchId]);
  if (!batch) return null;
  const [all, store] = await Promise.all([ordersWhere('batch_id=$1', [batchId]), storeLinesForBatch(batchId)]);
  // Out-of-stock items can't be ordered, so they're left off every document (and listed on screen only).
  const oos = all.flatMap(o => o.items.filter(i => i.out_of_stock).map(i => ({ ...i, who: o.irl_name })));
  const orders = all.map(o => ({ ...o, items: o.items.filter(i => !i.out_of_stock) })).filter(o => o.items.length);
  return { batch, orders, store, oos, label: fmtDate(batch.submitted_at || new Date()) };
}

/** Combine lines for the same product (or same free-text request) and add up quantities. */
function aggregate(lines) {
  const map = new Map();
  for (const l of lines) {
    const key = l.product_id ? `p${l.product_id}` : `r${l.request.toLowerCase()}`;
    const cur = map.get(key);
    if (cur) cur.qty += l.qty;
    else map.set(key, { name: l.product_name || l.request, code: l.code, price: l.price, qty: l.qty, matched: !!l.product_id });
  }
  return [...map.values()].sort((a, b) => a.name.localeCompare(b.name));
}

function page(title, body, { plain }) {
  return `<!doctype html><html><head><meta charset="utf-8"><title>${esc(title)}</title>
<link rel="stylesheet" href="/doc.css"></head><body>
<div class="toolbar no-print">
  <a href="/">⟵ Back to the Tomb</a>
  <button onclick="window.print()">Print</button>
  <button id="copyRich">Copy for Google Docs</button>
  <button id="copyPlain">Copy as plain text</button>
  <span id="copied"></span>
</div>
<article id="doc">${body}</article>
<textarea id="plain" hidden>${esc(plain)}</textarea>
<script>
const flash = m => { const el = document.getElementById('copied'); el.textContent = m; setTimeout(() => el.textContent = '', 2000); };
document.getElementById('copyRich').onclick = async () => {
  const doc = document.getElementById('doc').cloneNode(true);
  doc.querySelectorAll('.no-print').forEach(n => n.remove());
  const html = doc.innerHTML;
  const text = document.getElementById('plain').value;
  await navigator.clipboard.write([new ClipboardItem({
    'text/html': new Blob([html], { type: 'text/html' }),
    'text/plain': new Blob([text], { type: 'text/plain' }) })]);
  flash('Copied — paste into Google Docs');
};
document.getElementById('copyPlain').onclick = async () => {
  await navigator.clipboard.writeText(document.getElementById('plain').value); flash('Copied');
};
</script></body></html>`;
}

export async function ownerDoc(batchId) {
  const d = await batchData(batchId);
  if (!d) return null;
  // Shelf orders for the store first (as on the hand-made doc), then player special requests.
  const sections = [['STORE', aggregate(d.store)], ['CUSTOMER ORDERS', aggregate(d.orders.flatMap(o => o.items))]];
  let grand = 0, unknown = 0;
  let html = `<h1>Warhammer Orders</h1><p class="sub">Week of ${esc(d.label)}</p>`;
  let plain = `Warhammer Orders\nWeek of ${d.label}\n`;
  for (const [title, lines] of sections) {
    if (!lines.length) continue;
    let sub = 0;
    html += `<h2>${title}:</h2><table class="lines"><tr><th>Item</th><th>Qty</th><th>Each</th><th>Total</th></tr>`;
    plain += `\n${title}:\n`;
    for (const l of lines) {
      const total = l.price != null ? l.price * l.qty : null;
      if (total == null) unknown++; else sub += total;
      html += `<tr class="${l.matched ? '' : 'warn'}"><td>${esc(l.name)}</td><td>x${l.qty}</td><td>${money(l.price)}</td><td>${money(total)}</td></tr>`;
      plain += `${l.name} x${l.qty} ${money(l.price)} each = ${money(total)}\n`;
    }
    html += `<tr class="subtotal"><td colspan="3">${title === 'STORE' ? 'Store' : 'Customer orders'} subtotal</td><td>${money(sub)}</td></tr></table>`;
    plain += `Subtotal: ${money(sub)}
`;
    grand += sub;
  }
  html += `<p class="grand">ORDER TOTAL: ${money(grand)}</p>`;
  plain += `\nORDER TOTAL: ${money(grand)}\n`;
  if (unknown) html += `<p class="note no-print">⚠ ${unknown} line(s) have no price — match them to a catalog product or add a price.</p>`;
  html += oosNote(d);
  return page(`Owner order — ${d.label}`, html, { plain });
}

export async function distributorDoc(batchId) {
  const d = await batchData(batchId);
  if (!d) return null;
  // One line per short code: shelf orders and customer requests go to the distributor together.
  const all = aggregate([...d.store, ...d.orders.flatMap(o => o.items)]);
  const byCode = new Map();
  const missing = [];
  for (const l of all) {
    if (!l.code) { missing.push(l); continue; }
    byCode.set(l.code, (byCode.get(l.code) || 0) + l.qty);
  }
  const rows = [...byCode.entries()].sort((a, b) => a[0].localeCompare(b[0], undefined, { numeric: true }));
  let html = `<h1>Order — ${esc(d.label)}</h1><table class="codes"><tr><th>Code</th><th>Qty</th></tr>`;
  html += rows.map(([c, q]) => `<tr><td>${esc(c)}</td><td>${q}</td></tr>`).join('');
  html += `</table>`;
  if (missing.length) {
    html += `<div class="note no-print"><b>⚠ Not on this list — no short code:</b><ul>${missing.map(m => `<li>${esc(m.name)} ×${m.qty}</li>`).join('')}</ul></div>`;
  }
  html += oosNote(d);
  const plain = `Order — ${d.label}\n` + rows.map(([c, q]) => `${c} x${q}`).join('\n') + '\n';
  return page(`Distributor order — ${d.label}`, html, { plain });
}

export async function staffDoc(batchId) {
  const d = await batchData(batchId);
  if (!d) return null;
  let html = `<h1>Special Order Pickups</h1><p class="sub">Ordered ${esc(d.label)} — cross off when collected</p>
<table class="staff"><tr><th>✓</th><th>Name</th><th>Discord / Phone</th><th>Paid?</th><th>Items ordered</th></tr>`;
  let plain = `Special Order Pickups — ${d.label}\n\n`;
  for (const o of d.orders) {
    const items = o.items.map(i => `${i.product_name || i.request} x${i.qty}`).join(', ');
    html += `<tr><td class="box">☐</td><td>${esc(o.irl_name)}</td><td>${esc(o.discord_handle)}</td>
      <td class="${o.prepaid ? 'paid' : ''}">${o.prepaid ? 'PAID' : 'No'}</td><td>${esc(items)}</td></tr>`;
    plain += `[ ] ${o.irl_name} (${o.discord_handle || '-'}) ${o.prepaid ? '[PAID]' : ''} — ${items}\n`;
  }
  html += `</table>` + oosNote(d);
  return page(`Staff pickup list — ${d.label}`, html, { plain });
}
