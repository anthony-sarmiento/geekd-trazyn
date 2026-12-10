// Canoptek Wraith — front end (no build step, plain JS).
const $ = s => document.querySelector(s);
const esc = s => String(s ?? '').replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
const money = n => (n == null ? '—' : `$${Number(n).toFixed(2)}`);
const ago = d => {
  const s = Math.round((Date.now() - new Date(d)) / 1000);
  if (s < 60) return 'just now';
  if (s < 3600) return `${Math.floor(s / 60)}m ago`;
  if (s < 86400) return `${Math.floor(s / 3600)}h ago`;
  return new Date(d).toLocaleDateString();
};

async function api(method, url, body) {
  const res = await fetch(url, {
    method,
    headers: body !== undefined ? { 'Content-Type': typeof body === 'string' ? 'text/plain' : 'application/json' } : {},
    body: body === undefined ? undefined : (typeof body === 'string' ? body : JSON.stringify(body)),
  });
  if (res.status === 401) { location.href = '/login'; throw new Error('Not logged in'); }
  const data = await res.json().catch(() => ({}));
  if (!res.ok) throw new Error(data.error || res.statusText);
  return data;
}

let toastTimer;
function toast(msg, err = false) {
  const t = $('#toast');
  t.textContent = msg; t.className = 'show' + (err ? ' err' : '');
  clearTimeout(toastTimer); toastTimer = setTimeout(() => (t.className = ''), 3200);
}
const run = fn => async (...a) => { try { await fn(...a); } catch (e) { toast(e.message, true); } };

// ---------- product picker (typo-tolerant search-as-you-type) ----------
function picker(container, { placeholder = 'Search catalog…', allowFree = true, onPick } = {}) {
  container.innerHTML = `<input placeholder="${esc(placeholder)}" autocomplete="off"><div class="picker-list hidden"></div>`;
  const input = container.querySelector('input');
  const list = container.querySelector('.picker-list');
  let chosen = null, results = [], hl = -1, timer;

  const close = () => { list.classList.add('hidden'); hl = -1; };
  const choose = p => { chosen = p; input.value = p.name; close(); onPick?.(p); };
  const render = () => {
    const typed = input.value.trim();
    const rows = results.map((p, i) => `<div data-i="${i}" class="${i === hl ? 'hl' : ''}"><span>${esc(p.name)}</span><small>${esc(p.code || '')} · ${money(p.price)}</small></div>`);
    if (allowFree && typed) rows.push(`<div data-free="1" class="${hl === results.length ? 'hl' : ''}"><span>Use “${esc(typed)}” as typed (not in catalog)</span></div>`);
    list.innerHTML = rows.join('');
    list.classList.toggle('hidden', !rows.length);
  };
  input.addEventListener('input', () => {
    chosen = null;
    clearTimeout(timer);
    timer = setTimeout(async () => {
      results = input.value.trim() ? await api('GET', `/api/products?limit=12&q=${encodeURIComponent(input.value)}`) : [];
      hl = results.length ? 0 : -1; render();
    }, 150);
  });
  input.addEventListener('keydown', e => {
    const max = results.length + (allowFree && input.value.trim() ? 1 : 0);
    if (e.key === 'ArrowDown') { hl = Math.min(hl + 1, max - 1); render(); e.preventDefault(); }
    else if (e.key === 'ArrowUp') { hl = Math.max(hl - 1, 0); render(); e.preventDefault(); }
    else if (e.key === 'Enter' && !list.classList.contains('hidden') && hl >= 0) {
      e.preventDefault(); e.stopPropagation();
      if (hl < results.length) choose(results[hl]); else { chosen = { free: input.value.trim() }; close(); onPick?.(chosen); }
    } else if (e.key === 'Escape') close();
  });
  list.addEventListener('mousedown', e => {
    const row = e.target.closest('div[data-i],div[data-free]');
    if (!row) return;
    e.preventDefault();
    if (row.dataset.free) { chosen = { free: input.value.trim() }; close(); onPick?.(chosen); }
    else choose(results[+row.dataset.i]);
  });
  input.addEventListener('blur', () => setTimeout(close, 100));
  return {
    /** {product_id} for a catalog pick, {request} for free text, or null. */
    value() {
      if (chosen?.id) return { product_id: chosen.id };
      const t = input.value.trim();
      return t && allowFree ? { request: t } : null;
    },
    clear() { chosen = null; input.value = ''; results = []; close(); },
    focus() { input.focus(); },
  };
}

// ---------- tabs ----------
const views = { current: loadCurrent, catalog: loadCatalog, archive: loadArchive, activity: () => loadActivity() };
document.querySelectorAll('.tab').forEach(t => t.addEventListener('click', () => {
  document.querySelectorAll('.tab').forEach(x => x.classList.toggle('active', x === t));
  for (const v of Object.keys(views)) $(`#view-${v}`).classList.toggle('hidden', v !== t.dataset.view);
  run(views[t.dataset.view])();
}));

// ---------- current order ----------
const newPicker = picker($('#newPicker'), { placeholder: 'Product (typos are fine)…' });
const shelfPicker = picker($('#shelfPicker'), { placeholder: 'Add a product for the shelves (typos are fine)…' });
const SHELF_MIN_ROWS = 6;
let state = null;
const MIN_ROWS = 16; // keep the table full-height even when it's empty

const fromDiscord = o => o.discord_id && !o.discord_id.startsWith('manual:');

function itemCells(i, oosDmFailed = false) {
  const name = i.product_name || i.request;
  let itemHtml;
  if (!i.product_id) {
    const sugg = (i.suggestions || []).map(s =>
      `<button class="chip" data-match="${s.id}" title="${esc(s.code || '')} · ${money(s.price)}">${esc(s.name)}</button>`).join('');
    itemHtml = `<span class="unmatched" title="Not found on the GW sheet — no code or price">⚠ “${esc(name)}”</span>
      <div class="suggest">${sugg ? `<span>Did you mean:</span>${sugg}` : '<span>No close match on the sheet.</span>'}
      <button class="chip ghosty match">Search…</button></div>`;
  } else {
    itemHtml = esc(name);
  }
  const dmNote = !i.oos_notified_at ? '' : oosDmFailed === 'channel' ? ' · posted in channel' : oosDmFailed ? ' · DM failed' : ' · DM sent';
  if (i.out_of_stock) itemHtml += ` <span class="tag oos" title="${!i.oos_notified_at ? '' : oosDmFailed === 'channel' ? 'DMs closed — they were @mentioned in the order channel' : oosDmFailed ? 'Discord refused the message — see Resend under the customer' : 'Customer was messaged on Discord'}">Out of stock${dmNote}</span>`;
  return `
    <td class="item">${itemHtml}</td>
    <td class="code">${esc(i.code || '')}</td>
    <td class="num"><input type="number" min="1" value="${i.qty}" class="qty"></td>
    <td class="num price">${i.price != null ? money(i.price * i.qty) : '—'}</td>`;
}

// ---------- DMs Discord refused ----------
const DM_KIND = { out: 'Out-of-stock', back: 'Back-in-stock', shipped: 'Shipped', arrived: 'Arrived' };
function dmWhy(err = '') {
  if (err.includes('50278')) return 'They have Direct Messages turned off for every server they share with the bot. Ask them to turn on Allow direct messages from server members in that server’s Privacy Settings, then press Resend.';
  if (err.includes('50007')) return 'They have DMs from server members turned off, or have blocked the bot. Ask them to open their DMs, then press Resend.';
  return err || 'Discord refused the message.';
}
const dmFailures = o => (o.dm_failed || []).map(f => f.status === 'channel'
  ? `<div class="dmfail via-channel" title="DMs are closed, so Canoptek Wraith @mentioned them in the channel they ordered from instead. ${esc(dmWhy(f.error))}">↪ ${DM_KIND[f.tone] || ''} update posted in channel
    <button class="resend" data-outbox="${f.id}" title="Try the DM again">Resend DM</button></div>`
  : `<div class="dmfail" title="${esc(dmWhy(f.error))}">⚠ ${DM_KIND[f.tone] || ''} DM failed
    <button class="resend" data-outbox="${f.id}" title="${esc(dmWhy(f.error))}">Resend</button></div>`).join('');
// Toast text after an action that DMs someone.
const dmToast = (r, done, who) => r.dmFailed ? [`${done} — but Discord refused the DM to ${who}, and there was no channel to @mention them in. Hover the red marker for why.`, true]
  : r.dmChannel ? [`${done} — ${who} has DMs closed, so Wraith @mentioned them in the order channel instead.`, false]
  : [r.notified === false ? done : `${done} — DM sent`, false];
async function resendDm(btn, who) {
  btn.disabled = true;
  const r = await api('POST', `/api/outbox/${btn.dataset.outbox}/resend`);
  if (r.ok) toast(`DM delivered to ${who}`);
  else if (r.channel) toast(`${who} still has DMs closed — posted in the order channel again`);
  else toast(`Still can't reach ${who}: ${dmWhy(r.error)}`, true);
}

function renderCurrent() {
  const { batch, orders, store, bot, productCount, recent } = state;
  const online = bot.startsWith('online');
  $('#botStatus').textContent = `Bot ${bot}`;
  $('#me').textContent = state.me ? `${state.me} · ` : '';
  $('#botDot').classList.toggle('on', online);
  $('#roBot').innerHTML = `<span class="${online ? 'ok' : 'bad'}">${esc(bot)}</span>`;
  $('#roCatalog').textContent = `${productCount.toLocaleString()} products`;
  $('#roSince').textContent = new Date(batch.created_at).toLocaleDateString();
  $('#batchLabel').textContent = `Open since ${new Date(batch.created_at).toLocaleDateString()}`;

  const items = orders.flatMap(o => o.items);
  const live = items.filter(i => !i.out_of_stock);
  $('#stCustomers').textContent = orders.length;
  $('#stItems').textContent = live.reduce((s, i) => s + i.qty, 0);
  const shelfTotal = store.reduce((s, i) => s + (i.price ?? 0) * i.qty, 0);
  $('#stShelf').textContent = store.reduce((s, i) => s + i.qty, 0);
  $('#stTotal').textContent = money(live.reduce((s, i) => s + (i.price ?? 0) * i.qty, 0) + shelfTotal);
  $('#shelfTotal').textContent = store.length ? `Shelf subtotal ${money(shelfTotal)}` : '';
  $('#stWarn').textContent = items.filter(i => !i.product_id).length + store.filter(i => !i.product_id).length;
  $('#stOos').textContent = items.filter(i => i.out_of_stock).length;

  let rows = '';
  for (const o of orders) {
    o.items.forEach((i, n) => {
      const first = n === 0;
      rows += `<tr data-order="${o.id}" data-item="${i.id}" class="${first ? 'first' : ''} ${i.out_of_stock ? 'is-oos' : ''}">
        ${first ? `<td rowspan="${o.items.length}" class="cust"><b>${esc(o.irl_name)}</b>${fromDiscord(o) ? '<span class="tag requested">Discord</span>' : ''}
          <button class="ghost edit" title="Edit name / handle">✎</button>${dmFailures(o)}</td>
          <td rowspan="${o.items.length}" class="handle">${esc(o.discord_handle || '')}</td>` : ''}
        ${itemCells(i, (o.dm_failed || []).find(f => f.tone === 'out')?.status ?? false)}
        ${first ? `<td rowspan="${o.items.length}"><label class="check"><input type="checkbox" class="prepaid" ${o.prepaid ? 'checked' : ''}></label></td>` : ''}
        <td class="actions">
          ${i.out_of_stock
            ? '<button class="restock" title="Back in stock — include it in the order again">Back in stock</button>'
            : `<button class="oosbtn" title="${fromDiscord(o) ? 'Mark out of stock and message the customer on Discord' : 'Mark out of stock'}">Out of stock</button>`}
          <button class="ghost del" title="Remove item">✕</button>
        </td></tr>`;
    });
  }
  const filler = Math.max(0, MIN_ROWS - orders.reduce((n, o) => n + o.items.length, 0));
  if (!orders.length) {
    rows += `<tr class="empty-row"><td colspan="8"><div class="awaiting">⟁ The Wraith awaits requests — players use <code>/order</code> on Discord${productCount ? '' : ' (import the catalog first)'}</div></td></tr>`;
  }
  rows += '<tr class="filler"><td></td><td></td><td></td><td></td><td></td><td></td><td></td><td></td></tr>'.repeat(Math.max(0, filler - (orders.length ? 0 : 1)));
  $('#orders').innerHTML = rows;

  // Shelf orders (the store's own restock).
  let shelf = store.map(sl => {
    const name = sl.product_name || sl.request;
    let itemHtml = esc(name);
    if (!sl.product_id) {
      const sugg = (sl.suggestions || []).map(x => `<button class="chip" data-match="${x.id}" title="${esc(x.code || '')} · ${money(x.price)}">${esc(x.name)}</button>`).join('');
      itemHtml = `<span class="unmatched">⚠ “${esc(name)}”</span><div class="suggest">${sugg ? `<span>Did you mean:</span>${sugg}` : '<span>No close match on the sheet.</span>'}<button class="chip ghosty match">Search…</button></div>`;
    }
    return `<tr data-store="${sl.id}"><td class="item">${itemHtml}</td><td class="code">${esc(sl.code || '')}</td>
      <td class="num"><input type="number" min="1" value="${sl.qty}" class="qty"></td>
      <td class="num price">${money(sl.price)}</td><td class="num price">${sl.price != null ? money(sl.price * sl.qty) : '—'}</td>
      <td class="actions"><button class="ghost del" title="Remove">✕</button></td></tr>`;
  }).join('');
  if (!store.length) shelf += '<tr class="empty-row"><td colspan="6"><div class="awaiting">No shelf orders yet — add paints and kits the store needs</div></td></tr>';
  shelf += '<tr class="filler"><td></td><td></td><td></td><td></td><td></td><td></td></tr>'.repeat(Math.max(0, SHELF_MIN_ROWS - Math.max(store.length, 1)));
  $('#shelf').innerHTML = shelf;

  $('#feed').innerHTML = recent.length
    ? recent.map(r => `<li><b>${esc(r.irl_name)}</b> requested ${esc(r.item)} ×${r.qty}<time>${ago(r.created_at)}</time></li>`).join('')
    : '<li class="muted">No signals yet this order.</li>';
}

async function loadCurrent() { state = await api('GET', '/api/state'); renderCurrent(); }

$('#addOrder').onclick = run(async () => {
  const item = newPicker.value();
  if (!$('#newName').value.trim()) return toast("Enter the customer's name", true);
  if (!item) return toast('Pick a product', true);
  await api('POST', '/api/orders', { irl_name: $('#newName').value, discord_handle: $('#newHandle').value, qty: $('#newQty').value, ...item });
  newPicker.clear(); $('#newQty').value = 1; newPicker.focus();
  await loadCurrent(); toast('Request added');
});
$('#submitBatch').onclick = run(async () => {
  if (!state.orders.length && !state.store.length) return toast('Nothing to submit', true);
  const discordCustomers = state.orders.filter(o => fromDiscord(o) && o.items.some(i => !i.out_of_stock)).length;
  if (!confirm(`Seal this order? Do this after you have sent it to the distributor.\n\n${discordCustomers} Discord customer(s) will be told:\n"The shipment protocols on your order(s) have begun. Canoptek Scarabs will be delivering the payload to GEEK'D. You will be updated when it arrives."\n\nOut-of-stock requests carry over to the next order.`)) return;
  const r = await api('POST', '/api/batch/submit');
  await loadCurrent();
  toast(`Order sealed. ${r.notified} customer(s) notified${r.notified && !r.bot?.startsWith('online') ? ' (DMs queued until the bot is online)' : ''}.${r.carried ? ` ${r.carried} out-of-stock request(s) carried over.` : ''}`);
});

$('#orders').addEventListener('change', run(async e => {
  const tr = e.target.closest('tr[data-item]');
  if (!tr) return;
  if (e.target.classList.contains('qty')) {
    await api('PUT', `/api/items/${tr.dataset.item}`, { qty: e.target.value });
    await loadCurrent();
  } else if (e.target.classList.contains('prepaid')) {
    await api('PUT', `/api/orders/${tr.dataset.order}`, { prepaid: e.target.checked });
    toast(e.target.checked ? 'Marked prepaid' : 'Marked unpaid');
  }
}));
$('#orders').addEventListener('click', run(async e => {
  const tr = e.target.closest('tr[data-item]');
  if (!tr) return;
  const btn = e.target.closest('button');
  if (!btn) return;
  const order = state.orders.find(o => o.id === +tr.dataset.order);
  const item = order?.items.find(i => i.id === +tr.dataset.item);

  if (btn.classList.contains('resend')) {
    await resendDm(btn, order.irl_name); await loadCurrent();
  } else if (btn.classList.contains('del')) {
    if (!confirm(`Remove ${item.product_name || item.request} from ${order.irl_name}'s request?`)) return;
    await api('DELETE', `/api/items/${item.id}`); await loadCurrent();
  } else if (btn.dataset.match) {
    await api('PUT', `/api/items/${item.id}`, { product_id: +btn.dataset.match }); await loadCurrent(); toast('Matched to the GW sheet');
  } else if (btn.classList.contains('match')) {
    // Swap the suggestions for a search box; choosing a product links the request to it.
    const holder = document.createElement('div');
    holder.className = 'picker';
    btn.closest('.suggest').replaceWith(holder);
    picker(holder, { allowFree: false, placeholder: 'Find the real product…', onPick: run(async prod => {
      await api('PUT', `/api/items/${item.id}`, { product_id: prod.id }); await loadCurrent(); toast('Matched');
    }) }).focus();
  } else if (btn.classList.contains('oosbtn')) {
    const msg = fromDiscord(order)
      ? `Mark "${item.product_name || item.request}" out of stock?\n\nCanoptek Wraith will DM ${order.irl_name}:\n"Your order has been received, but is currently out of stock on the GW website, I will approach you when updates arrive"`
      : `Mark "${item.product_name || item.request}" out of stock? (Added by hand, so there's no Discord account to message.)`;
    if (!confirm(msg)) return;
    const r = await api('POST', `/api/items/${item.id}/out-of-stock`, { out_of_stock: true });
    await loadCurrent();
    toast(...dmToast(r, 'Marked out of stock', order.irl_name));
  } else if (btn.classList.contains('restock')) {
    const msg = fromDiscord(order)
      ? `Mark "${item.product_name || item.request}" back in stock?\n\nCanoptek Wraith will DM ${order.irl_name}:\n"News from the warp: your order is back in stock, and shipment protocols will begin soon. Thank you for your patience."`
      : `Mark "${item.product_name || item.request}" back in stock? It will be included in the documents again.`;
    if (!confirm(msg)) return;
    const r = await api('POST', `/api/items/${item.id}/out-of-stock`, { out_of_stock: false });
    await loadCurrent();
    toast(...dmToast(r, 'Back in the order', order.irl_name));
  } else if (btn.classList.contains('edit')) {
    const name = prompt('Real name', order.irl_name); if (name === null) return;
    const handle = prompt('Discord handle / phone', order.discord_handle || ''); if (handle === null) return;
    await api('PUT', `/api/orders/${order.id}`, { irl_name: name.trim() || order.irl_name, discord_handle: handle.trim() });
    await loadCurrent();
  }
}));

// ---------- shelf orders ----------
$('#addShelf').onclick = run(async () => {
  const item = shelfPicker.value();
  if (!item) return toast('Pick a product', true);
  await api('POST', '/api/store', { qty: $('#shelfQty').value, ...item });
  shelfPicker.clear(); $('#shelfQty').value = 1; shelfPicker.focus();
  await loadCurrent(); toast('Added to the shelf order');
});
$('#shelf').addEventListener('change', run(async e => {
  const tr = e.target.closest('tr[data-store]');
  if (tr && e.target.classList.contains('qty')) { await api('PUT', `/api/store/${tr.dataset.store}`, { qty: e.target.value }); await loadCurrent(); }
}));
$('#shelf').addEventListener('click', run(async e => {
  const tr = e.target.closest('tr[data-store]');
  const btn = e.target.closest('button');
  if (!tr || !btn) return;
  const id = tr.dataset.store;
  if (btn.classList.contains('del')) { await api('DELETE', `/api/store/${id}`); await loadCurrent(); }
  else if (btn.dataset.match) { await api('PUT', `/api/store/${id}`, { product_id: +btn.dataset.match }); await loadCurrent(); toast('Matched to the GW sheet'); }
  else if (btn.classList.contains('match')) {
    const holder = document.createElement('div');
    holder.className = 'picker';
    btn.closest('.suggest').replaceWith(holder);
    picker(holder, { allowFree: false, placeholder: 'Find the real product…', onPick: run(async prod => {
      await api('PUT', `/api/store/${id}`, { product_id: prod.id }); await loadCurrent(); toast('Matched');
    }) }).focus();
  }
}));

// ---------- catalog ----------
let catTimer;
async function loadCatalog() {
  const products = await api('GET', `/api/products?limit=300&q=${encodeURIComponent($('#catSearch').value)}`);
  $('#catCount').textContent = `${products.length}${products.length === 300 ? '+' : ''} shown`;
  $('#catTable').innerHTML = `<thead><tr><th>Name</th><th>Code</th><th class="num">Trade</th><th class="num">Retail</th><th>Faction</th><th></th></tr></thead>` +
    (products.length ? products.map(p => `<tr data-id="${p.id}">
      <td><input value="${esc(p.name)}" data-f="name" style="width:100%"></td>
      <td><input value="${esc(p.code || '')}" data-f="code" style="width:7rem" class="code"></td>
      <td class="num"><input value="${p.price ?? ''}" data-f="price" style="width:6rem;text-align:right"></td>
      <td class="num muted">${money(p.retail)}</td>
      <td><input value="${esc(p.category || '')}" data-f="category" style="width:12rem"></td>
      <td class="num"><button class="ghost del" title="Remove from catalog">✕</button></td></tr>`).join('')
      : `<tr><td colspan="6" class="empty">No products. Import the GW trade range sheet below.</td></tr>`);
}
$('#catSearch').oninput = () => { clearTimeout(catTimer); catTimer = setTimeout(run(loadCatalog), 200); };
$('#catTable').addEventListener('change', run(async e => {
  const tr = e.target.closest('tr[data-id]'); if (!tr) return;
  const v = f => tr.querySelector(`[data-f=${f}]`).value;
  await api('PUT', `/api/products/${tr.dataset.id}`, { name: v('name'), code: v('code'), price: v('price'), category: v('category') });
  toast('Saved');
}));
$('#catTable').addEventListener('click', run(async e => {
  if (!e.target.classList.contains('del')) return;
  const tr = e.target.closest('tr[data-id]');
  if (!confirm('Remove this product from the catalog? Past orders keep it.')) return;
  await api('DELETE', `/api/products/${tr.dataset.id}`); tr.remove();
}));
$('#addProduct').onclick = run(async () => {
  await api('POST', '/api/products', { name: $('#pName').value, code: $('#pCode').value, price: $('#pPrice').value, category: $('#pCat').value });
  ['#pName', '#pCode', '#pPrice', '#pCat'].forEach(s => ($(s).value = ''));
  await loadCatalog(); toast('Product added');
});
$('#csvFile').onchange = async e => { const f = e.target.files[0]; if (f) $('#csvText').value = await f.text(); };
$('#importCsv').onclick = run(async () => {
  const text = $('#csvText').value;
  if (!text.trim()) return toast('Paste or choose a CSV first', true);
  const r = await api('POST', '/api/products/import', text);
  $('#importResult').textContent = `Added ${r.added}, updated ${r.updated}, skipped ${r.skipped}. ` +
    (r.hideSkipped ? 'This file is much smaller than the catalog, so nothing was hidden (import the full sheet to retire discontinued items). '
      : `Hid ${r.hidden} product(s) no longer on the sheet. `) + 'Columns used: ' +
    Object.entries(r.columns).map(([k, v]) => `${k} ← “${v}”`).join(', ');
  await loadCatalog(); toast('Catalog imported');
});

// ---------- archive + "arrived" pings ----------
const ITEM = i => `${esc(i.product_name || i.request)} ×${i.qty}`;
async function loadArchive() {
  const batches = await api('GET', '/api/batches');
  $('#archive').innerHTML = batches.length ? batches.map(b => `
    <div class="sealed" data-batch="${b.id}">
      <div class="sealed-head">
        <button class="ghost toggle" title="Show customers">▸</button>
        <b>Order #${b.id}</b><span class="muted">sealed ${new Date(b.submitted_at).toLocaleString()}</span>
        <span class="muted">${b.orders} customer(s) · ${b.store_lines} shelf line(s)</span>
        <span class="spacer" style="flex:1"></span>
        <a class="btn" target="_blank" href="/docs/${b.id}/owner">Owner</a>
        <a class="btn" target="_blank" href="/docs/${b.id}/distributor">Distributor</a>
        <a class="btn" target="_blank" href="/docs/${b.id}/staff">Staff</a>
        <button class="primary pingall">Arrived — ping everyone</button>
        <button class="ghost danger delbatch" title="Delete this sealed order from the archive">🗑</button>
      </div>
      <div class="sealed-body hidden"></div>
    </div>`).join('')
    : '<div class="empty">No sealed orders yet.</div>';
}
async function loadSealedOrders(block) {
  const orders = await api('GET', `/api/batches/${block.dataset.batch}/orders`);
  const body = block.querySelector('.sealed-body');
  body.innerHTML = orders.length ? `<table class="req"><thead><tr><th>Customer</th><th>Discord / Phone</th><th>Items</th><th>Paid</th><th>Shipped DM</th><th></th></tr></thead><tbody>
    ${orders.map(o => `<tr data-order="${o.id}">
      <td class="cust"><b>${esc(o.irl_name)}</b>${dmFailures(o)}</td><td class="handle">${esc(o.discord_handle || '')}</td>
      <td>${o.items.map(ITEM).join('<br>')}</td>
      <td>${o.prepaid ? '<span class="tag paid">Paid</span>' : '<span class="muted">No</span>'}</td>
      <td>${o.shipped_notified_at ? '<span class="ok">✓ sent</span>' : '<span class="muted">—</span>'}</td>
      <td class="actions">${!fromDiscord(o) ? '<span class="muted">No Discord</span>'
        : o.arrived_notified_at ? `<span class="ok">✓ pinged ${new Date(o.arrived_notified_at).toLocaleDateString()}</span> <button class="ping">Ping again</button>`
        : '<button class="primary ping">Ping: arrived</button>'}
        <button class="ghost danger delorder" title="Delete this customer from the archived order">✕</button></td></tr>`).join('')}</tbody></table>`
    : '<div class="empty">No customers on this order.</div>';
  body.classList.remove('hidden');
  block.querySelector('.toggle').textContent = '▾';
}
$('#archive').addEventListener('click', run(async e => {
  const block = e.target.closest('.sealed');
  const btn = e.target.closest('button');
  if (!block || !btn) return;
  if (btn.classList.contains('toggle')) {
    const body = block.querySelector('.sealed-body');
    if (!body.classList.contains('hidden')) { body.classList.add('hidden'); btn.textContent = '▸'; }
    else await loadSealedOrders(block);
  } else if (btn.classList.contains('resend')) {
    await resendDm(btn, btn.closest('tr').querySelector('b').textContent); await loadSealedOrders(block);
  } else if (btn.classList.contains('ping')) {
    const tr = btn.closest('tr[data-order]');
    const who = tr.querySelector('b').textContent;
    if (!confirm(`Ping ${who} that their order has arrived?\n\n"Your order of … has arrived to GEEKD. We tolerate your cooperation."`)) return;
    const r = await api('POST', `/api/orders/${tr.dataset.order}/arrived`);
    await loadSealedOrders(block);
    toast(...dmToast(r, `${who} pinged`, who));
  } else if (btn.classList.contains('delbatch')) {
    const n = block.querySelector('.sealed-head .muted:nth-of-type(2)')?.textContent || '';
    if (!confirm(`Permanently delete sealed order #${block.dataset.batch} (${n}) from the archive?

Its customers, items, shelf lines and documents will be gone. This can't be undone.`)) return;
    await api('DELETE', `/api/batches/${block.dataset.batch}`);
    await loadArchive(); toast(`Order #${block.dataset.batch} deleted`);
  } else if (btn.classList.contains('delorder')) {
    const tr = btn.closest('tr[data-order]');
    const who = tr.querySelector('b').textContent;
    if (!confirm(`Permanently delete ${who} and their items from sealed order #${block.dataset.batch}?

They'll also disappear from that order's documents. This can't be undone.`)) return;
    await api('DELETE', `/api/orders/${tr.dataset.order}`);
    await loadSealedOrders(block); toast(`${who} removed from order #${block.dataset.batch}`);
  } else if (btn.classList.contains('pingall')) {
    if (!confirm(`Ping every Discord customer on order #${block.dataset.batch} who hasn't been told yet that their order has arrived?`)) return;
    const r = await api('POST', `/api/batches/${block.dataset.batch}/arrived`);
    await loadSealedOrders(block);
    toast(`${r.sent} customer(s) pinged${r.sent && !r.bot.startsWith('online') ? ' (queued until the bot is online)' : ''}`);
  }
}));

// ---------- activity log ----------
let actOldest = null;
async function loadActivity(more = false) {
  const params = new URLSearchParams({ limit: 100 });
  if ($('#actSource').value) params.set('source', $('#actSource').value);
  if ($('#actSearch').value.trim()) params.set('q', $('#actSearch').value.trim());
  if (more && actOldest) params.set('before', actOldest);
  const rows = await api('GET', `/api/activity?${params}`);
  const html = rows.map(r => `<tr>
    <td class="when" title="${esc(new Date(r.at).toLocaleString())}">${esc(new Date(r.at).toLocaleString([], { month: 'short', day: 'numeric', hour: 'numeric', minute: '2-digit' }))}</td>
    <td><span class="tag ${r.source === 'discord' ? 'src-discord' : 'src-site'}">${r.source === 'discord' ? 'Discord' : 'Staff'}</span> ${esc(r.actor)}</td>
    <td>${esc(r.action)}</td></tr>`).join('');
  if (more) $('#activity').insertAdjacentHTML('beforeend', html);
  else $('#activity').innerHTML = html || '<tr><td colspan="3" class="empty">Nothing logged yet.</td></tr>';
  if (rows.length) actOldest = rows[rows.length - 1].id;
  $('#actMore').classList.toggle('hidden', rows.length < 100);
}
let actTimer;
$('#actSearch').addEventListener('input', () => { clearTimeout(actTimer); actTimer = setTimeout(run(() => loadActivity()), 300); });
$('#actSource').addEventListener('change', run(() => loadActivity()));
$('#actMore').addEventListener('click', run(() => loadActivity(true)));

run(loadCurrent)();
// Keep the view fresh as Discord orders arrive.
setInterval(() => {
  if (!$('#view-current').classList.contains('hidden') && !document.activeElement?.matches('input,textarea')) run(loadCurrent)();
}, 15000);
