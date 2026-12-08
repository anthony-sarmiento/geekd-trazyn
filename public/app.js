// Canoptek Wraith — front end (no build step, plain JS).
const $ = s => document.querySelector(s);
const esc = s => String(s ?? '').replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
const money = n => (n == null ? '—' : `$${Number(n).toFixed(2)}`);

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
  clearTimeout(toastTimer); toastTimer = setTimeout(() => (t.className = ''), 2600);
}
const run = fn => async (...a) => { try { await fn(...a); } catch (e) { toast(e.message, true); } };

// ---------- product picker (search-as-you-type) ----------
function picker(container, { placeholder = 'Search catalog…', allowFree = true, onPick } = {}) {
  container.innerHTML = `<input placeholder="${esc(placeholder)}" autocomplete="off"><div class="picker-list hidden"></div>`;
  const input = container.querySelector('input');
  const list = container.querySelector('.picker-list');
  let chosen = null, results = [], hl = -1, timer;

  const close = () => { list.classList.add('hidden'); hl = -1; };
  const choose = p => { chosen = p; input.value = p.name; close(); onPick?.(p); };
  const render = () => {
    const typed = input.value.trim();
    const rows = results.map((p, i) => `<div data-i="${i}" class="${i === hl ? 'hl' : ''}"><span>${esc(p.name)}</span><small>${esc(p.code || '')} ${money(p.price)}</small></div>`);
    if (allowFree && typed) rows.push(`<div data-free="1" class="${hl === results.length ? 'hl' : ''}"><span>Use “${esc(typed)}” (not in catalog)</span></div>`);
    list.innerHTML = rows.join('');
    list.classList.toggle('hidden', !rows.length);
  };
  input.addEventListener('input', () => {
    chosen = null;
    clearTimeout(timer);
    timer = setTimeout(async () => {
      results = input.value.trim() ? await api('GET', `/api/products?limit=15&q=${encodeURIComponent(input.value)}`) : [];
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
const views = { current: loadCurrent, pickups: loadPickups, catalog: loadCatalog, archive: loadArchive };
document.querySelectorAll('.tab').forEach(t => t.addEventListener('click', () => {
  document.querySelectorAll('.tab').forEach(x => x.classList.toggle('active', x === t));
  for (const v of Object.keys(views)) $(`#view-${v}`).classList.toggle('hidden', v !== t.dataset.view);
  run(views[t.dataset.view])();
}));

// ---------- current order ----------
const newPicker = picker($('#newPicker'), { placeholder: 'Product…' });
const storePicker = picker($('#storePicker'), { placeholder: 'Product…' });
let state = null;

function itemRow(i, kind) {
  const name = i.product_name || i.request;
  const unmatched = !i.product_id;
  return `<li data-kind="${kind}" data-id="${i.id}">
    <span class="iname">${unmatched ? `<span class="unmatched" title="Not in catalog — no price or code">⚠ ${esc(name)}</span>` : esc(name)}
      ${i.code ? `<span class="code">${esc(i.code)}</span>` : ''}</span>
    ${unmatched ? `<button class="match">Match to catalog</button>` : ''}
    <span class="price">${money(i.price)}</span>
    <input type="number" min="1" value="${i.qty}" class="qty">
    <button class="ghost del" title="Remove">✕</button>
  </li>`;
}

function renderCurrent() {
  const { batch, orders, store, bot, productCount } = state;
  $('#botStatus').textContent = `Bot ${bot}`;
  $('#botDot').classList.toggle('on', bot.startsWith('online'));
  $('#batchLabel').textContent = `Open since ${new Date(batch.created_at).toLocaleDateString()}`;

  const allItems = [...orders.flatMap(o => o.items), ...store];
  const total = allItems.reduce((s, i) => s + (i.price ?? 0) * i.qty, 0);
  $('#stCustomers').textContent = orders.length;
  $('#stItems').textContent = allItems.reduce((s, i) => s + i.qty, 0);
  $('#stTotal').textContent = money(total);
  $('#stWarn').textContent = allItems.filter(i => !i.product_id || i.price == null || !i.code).length;

  $('#orders').innerHTML = orders.length ? orders.map(o => `
    <div class="order" data-order="${o.id}">
      <div class="order-head">
        <span class="name">${esc(o.irl_name)}</span>
        <span class="handle">${esc(o.discord_handle || '')}</span>
        ${o.discord_id && !o.discord_id.startsWith('manual:') ? '<span class="tag requested" title="Came in through Discord">Discord</span>' : ''}
        <span class="spacer" style="flex:1"></span>
        <label class="check"><input type="checkbox" class="prepaid" ${o.prepaid ? 'checked' : ''}> Prepaid</label>
        <button class="edit">Edit</button>
        <button class="ghost delorder" title="Delete whole request">✕</button>
      </div>
      <ul>${o.items.map(i => itemRow(i, 'items')).join('')}</ul>
    </div>`).join('')
    : `<div class="empty">No requests yet. The Wraith awaits orders from <code>/order</code> on Discord${productCount ? '' : ' — import your catalog first (Catalog tab)'}.</div>`;

  $('#storeTable').innerHTML = store.length
    ? `<tbody>${store.map(s => `<tr><td><ul style="list-style:none;margin:0;padding:0">${itemRow(s, 'store')}</ul></td></tr>`).join('')}</tbody>`
    : `<tr><td class="empty">Nothing for the shelves yet.</td></tr>`;
}

async function loadCurrent() { state = await api('GET', '/api/state'); renderCurrent(); }

$('#addOrder').onclick = run(async () => {
  const item = newPicker.value();
  if (!$('#newName').value.trim()) return toast('Enter the customer\'s name', true);
  if (!item) return toast('Pick a product', true);
  await api('POST', '/api/orders', { irl_name: $('#newName').value, discord_handle: $('#newHandle').value, qty: $('#newQty').value, ...item });
  newPicker.clear(); $('#newQty').value = 1; newPicker.focus();
  await loadCurrent(); toast('Request added');
});
$('#addStore').onclick = run(async () => {
  const item = storePicker.value();
  if (!item) return toast('Pick a product', true);
  await api('POST', '/api/store', { qty: $('#storeQty').value, ...item });
  storePicker.clear(); $('#storeQty').value = 1; storePicker.focus();
  await loadCurrent();
});
$('#submitBatch').onclick = run(async () => {
  if (!state.orders.length && !state.store.length) return toast('Nothing to submit', true);
  if (!confirm('Seal this order? Do this after you have sent it to the distributor. Customers will move to Pickups and a fresh order opens.')) return;
  await api('POST', '/api/batch/submit');
  await loadCurrent(); toast('Order sealed. A new cycle begins.');
});

// Event delegation for everything inside the current-order view.
$('#view-current').addEventListener('change', run(async e => {
  const li = e.target.closest('li[data-id]');
  if (e.target.classList.contains('qty') && li) {
    await api('PUT', `/api/${li.dataset.kind}/${li.dataset.id}`, { qty: e.target.value });
    await loadCurrent();
  } else if (e.target.classList.contains('prepaid')) {
    const id = e.target.closest('[data-order]').dataset.order;
    await api('PUT', `/api/orders/${id}`, { prepaid: e.target.checked });
    toast(e.target.checked ? 'Marked prepaid' : 'Marked unpaid');
  }
}));
$('#view-current').addEventListener('click', run(async e => {
  const li = e.target.closest('li[data-id]');
  const orderEl = e.target.closest('[data-order]');
  if (e.target.classList.contains('del') && li) {
    await api('DELETE', `/api/${li.dataset.kind}/${li.dataset.id}`); await loadCurrent();
  } else if (e.target.classList.contains('match') && li) {
    // Swap the warning for an inline picker; choosing a product links the item to it.
    const holder = document.createElement('div');
    holder.className = 'picker'; holder.style.flex = '1';
    li.querySelector('.iname').replaceWith(holder); e.target.remove();
    const p = picker(holder, { allowFree: false, placeholder: 'Find the real product…', onPick: run(async prod => {
      await api('PUT', `/api/${li.dataset.kind}/${li.dataset.id}`, { product_id: prod.id }); await loadCurrent(); toast('Matched');
    }) });
    p.focus();
  } else if (e.target.classList.contains('delorder') && orderEl) {
    if (!confirm('Delete this whole request?')) return;
    await api('DELETE', `/api/orders/${orderEl.dataset.order}`); await loadCurrent();
  } else if (e.target.classList.contains('edit') && orderEl) {
    const o = state.orders.find(x => x.id === +orderEl.dataset.order);
    const name = prompt('Real name', o.irl_name); if (name === null) return;
    const handle = prompt('Discord handle / phone', o.discord_handle || ''); if (handle === null) return;
    await api('PUT', `/api/orders/${o.id}`, { irl_name: name.trim() || o.irl_name, discord_handle: handle.trim() });
    await loadCurrent();
  }
}));

// ---------- pickups ----------
let pickups = [];
const STATUS_LABEL = { requested: 'Requested', ordered: 'Ordered', arrived: 'Arrived', picked_up: 'Collected' };
function renderPickups() {
  const q = $('#pickupSearch').value.toLowerCase();
  const showDone = $('#showCollected').checked;
  const list = pickups.filter(o => (showDone || o.status !== 'picked_up') &&
    (!q || [o.irl_name, o.discord_handle, ...o.items.map(i => i.product_name || i.request)].join(' ').toLowerCase().includes(q)));
  $('#pickups').innerHTML = list.length ? `<table><tr><th>Name</th><th>Handle</th><th>Items</th><th>Paid</th><th>Status</th><th></th></tr>
    ${list.map(o => `<tr data-order="${o.id}" style="${o.status === 'picked_up' ? 'opacity:.45;text-decoration:line-through' : ''}">
      <td><b>${esc(o.irl_name)}</b></td><td>${esc(o.discord_handle || '')}</td>
      <td>${o.items.map(i => `${esc(i.product_name || i.request)} ×${i.qty}`).join('<br>')}</td>
      <td><label class="check"><input type="checkbox" class="prepaid" ${o.prepaid ? 'checked' : ''}></label></td>
      <td><span class="tag ${o.status}">${STATUS_LABEL[o.status]}</span></td>
      <td class="num">
        ${o.status === 'ordered' ? '<button data-set="arrived">Arrived</button>' : ''}
        ${o.status === 'arrived' && o.discord_id && !o.discord_id.startsWith('manual:') ? '<button data-notify="1">DM them</button>' : ''}
        ${o.status !== 'picked_up' ? '<button class="primary" data-set="picked_up">Collected</button>' : '<button data-set="arrived">Undo</button>'}
      </td></tr>`).join('')}</table>`
    : `<div class="empty">No one is waiting on an order.</div>`;
}
async function loadPickups() { pickups = await api('GET', '/api/pickups'); renderPickups(); }
$('#pickupSearch').oninput = renderPickups;
$('#showCollected').onchange = renderPickups;
$('#pickups').addEventListener('click', run(async e => {
  const tr = e.target.closest('[data-order]'); if (!tr) return;
  if (e.target.dataset.set) {
    await api('PUT', `/api/orders/${tr.dataset.order}`, { status: e.target.dataset.set });
    await loadPickups();
  } else if (e.target.dataset.notify) {
    const r = await api('POST', `/api/orders/${tr.dataset.order}/notify`, {});
    toast(r.bot.startsWith('online') ? 'DM queued — the Wraith will deliver it' : `DM queued — bot is ${r.bot}, it will send when it reconnects`);
  }
}));
$('#pickups').addEventListener('change', run(async e => {
  if (!e.target.classList.contains('prepaid')) return;
  await api('PUT', `/api/orders/${e.target.closest('[data-order]').dataset.order}`, { prepaid: e.target.checked });
  toast('Saved');
}));

// ---------- catalog ----------
let catTimer;
async function loadCatalog() {
  const products = await api('GET', `/api/products?limit=300&q=${encodeURIComponent($('#catSearch').value)}`);
  $('#catCount').textContent = `${products.length}${products.length === 300 ? '+' : ''} shown`;
  $('#catTable').innerHTML = `<tr><th>Name</th><th>Code</th><th class="num">Price</th><th>Category</th><th></th></tr>` +
    (products.length ? products.map(p => `<tr data-id="${p.id}">
      <td><input value="${esc(p.name)}" data-f="name" style="width:100%"></td>
      <td><input value="${esc(p.code || '')}" data-f="code" style="width:8rem" class="code"></td>
      <td class="num"><input value="${p.price ?? ''}" data-f="price" style="width:6rem;text-align:right"></td>
      <td><input value="${esc(p.category || '')}" data-f="category" style="width:10rem"></td>
      <td class="num"><button class="ghost del" title="Remove from catalog">✕</button></td></tr>`).join('')
      : `<tr><td colspan="5" class="empty">No products. Import your price spreadsheet below.</td></tr>`);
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
  $('#importResult').textContent = `Added ${r.added}, updated ${r.updated}, skipped ${r.skipped}. Columns used: ` +
    Object.entries(r.columns).map(([k, v]) => `${k} ← “${v}”`).join(', ');
  await loadCatalog(); toast('Catalog imported');
});

// ---------- archive ----------
async function loadArchive() {
  const batches = await api('GET', '/api/batches');
  $('#archiveTable').innerHTML = batches.length ? `<tr><th>#</th><th>Sealed</th><th class="num">Customers</th><th class="num">Store lines</th><th>Documents</th></tr>` +
    batches.map(b => `<tr><td>${b.id}</td><td>${new Date(b.submitted_at).toLocaleString()}</td><td class="num">${b.orders}</td><td class="num">${b.store_lines}</td>
      <td><a class="btn" target="_blank" href="/docs/${b.id}/owner">Owner</a> <a class="btn" target="_blank" href="/docs/${b.id}/distributor">Distributor</a> <a class="btn" target="_blank" href="/docs/${b.id}/staff">Staff</a></td></tr>`).join('')
    : `<tr><td class="empty">No sealed orders yet.</td></tr>`;
}

run(loadCurrent)();
// Keep the current view fresh as Discord orders arrive.
setInterval(() => { if (!$('#view-current').classList.contains('hidden') && !document.activeElement?.matches('input,textarea')) run(loadCurrent)(); }, 15000);
