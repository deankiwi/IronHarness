// IronHarness control panel. Plain DOM, no build step. All state lives on the host; this page only
// reads /api/state and posts decisions.
const $ = (s, el = document) => el.querySelector(s);
const $$ = (s, el = document) => [...el.querySelectorAll(s)];
const esc = s => String(s ?? '').replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
const fmtBytes = n => n < 1024 ? `${n} B` : n < 1048576 ? `${(n / 1024).toFixed(n < 10240 ? 1 : 0)} KB` : `${(n / 1048576).toFixed(1)} MB`;
const base = p => String(p).split('/').filter(Boolean).pop() || p;

let S = null;            // last /api/state
let shareMode = 'ro';
const dismissed = new Set();
const logBuf = [];
let logFilter = 'all';

async function api(path, body) {
  const res = await fetch(path, body === undefined ? {} : { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) });
  let json = null; try { json = await res.json(); } catch {}
  if (!res.ok) throw new Error(json?.error || `HTTP ${res.status}`);
  return json;
}
const act = async (path, body, okMsg) => {
  try { const r = await api(path, body); if (okMsg) toast(okMsg); await refresh(); return r; }
  catch (e) { toast(e.message, 'bad'); await refresh(); }
};

function toast(msg, kind = '') {
  const t = document.createElement('div');
  t.className = `toast ${kind}`; t.textContent = msg;
  $('#toasts').append(t);
  setTimeout(() => t.remove(), kind === 'bad' ? 6000 : 3200);
}

// ---------- voice ----------
const VOICE_DEFAULT = { local: 'ggml-small.en.bin', openrouter: 'openai/whisper-large-v3', openai: 'whisper-1', custom: '', command: '' };
function voiceShape() {
  const p = $('#v-provider').value;
  $('#v-base-row').hidden = p !== 'custom'; $('#v-cmd-row').hidden = p !== 'command'; $('#v-model-row').hidden = p === 'command';
}
function renderVoice(v) {
  if (!v) return;
  const sel = $('#v-provider'); const active = document.activeElement;
  if (!sel.options.length) sel.innerHTML = Object.entries(v.providers).map(([k, l]) => `<option value="${k}">${esc(l)}</option>`).join('');
  $('#v-enabled').checked = !!v.enabled;
  $('#v-state').textContent = v.enabled ? 'On' : 'Off';
  $('#v-keyname').textContent = v.key_combo;
  if (!$('#voice-form').contains(active)) {
    sel.value = v.provider; $('#v-model').value = v.model || ''; $('#v-base').value = v.base_url || ''; $('#v-cmd').value = v.command || ''; $('#v-lang').value = v.language || ''; $('#v-key').value = v.key_combo;
  }
  voiceShape();
  $('#v-keystate').textContent = ['command', 'local'].includes(v.provider) ? 'Runs on this Mac; the audio never leaves it.' : v.apikey ? `API key found: ${v.apikey}.` : `No API key for ${v.provider}: run ironharness model key ${v.provider}`;
}
$('#v-enabled').addEventListener('change', e => act('/api/voice', { enabled: e.target.checked }, e.target.checked ? 'Voice on for the next run' : 'Voice off'));
$('#v-provider').addEventListener('change', e => { $('#v-model').value = VOICE_DEFAULT[e.target.value] ?? ''; voiceShape(); });
$('#voice-form').addEventListener('submit', async e => {
  e.preventDefault();
  try {
    await api('/api/voice', { provider: $('#v-provider').value, model: $('#v-model').value.trim(), base_url: $('#v-base').value.trim() || undefined, command: $('#v-cmd').value.trim() || undefined, language: $('#v-lang').value.trim() || undefined, key: $('#v-key').value.trim() });
    $('#v-msg').textContent = 'Saved'; await refresh();
  } catch (err) { $('#v-msg').textContent = err.message; }
});

// ---------- state ----------
let refreshing = null, again = false;
async function refresh() {
  if (refreshing) { again = true; return refreshing; }
  refreshing = (async () => {
    try { S = await api('/api/state'); render(); renderVoice(S.voice); $('#banner').classList.contains('lost') && setBanner(null); }
    catch (e) { setBanner(`Can't reach IronHarness (${e.message}).`, 'bad', 'lost'); }
  })();
  await refreshing; refreshing = null;
  if (again) { again = false; refresh(); }
}
let timer = null;
const soon = () => { clearTimeout(timer); timer = setTimeout(refresh, 120); };

function setBanner(msg, kind = '', cls = '') {
  const b = $('#banner');
  b.hidden = !msg; b.className = `banner ${kind} ${cls}`; b.textContent = msg || '';
}

// ---------- render ----------
let lastKeys = {};
function setHTML(el, html, key) {
  if (lastKeys[el.id] === key) return;
  lastKeys[el.id] = key; el.innerHTML = html;
}

function render() {
  const { policy, grants, requests, pending, uploads, budgetHits, servers, tools, agents, docker, model, alerts } = S;
  const n = policy.network;

  // header chips
  const chips = [
    agents.length ? `<span class="chip-s ok"><i></i><b>Agent running</b></span>` : `<span class="chip-s"><i></i>Agent idle</span>`,
    model.provider === 'mock' ? `<span class="chip-s warn"><i></i><b>Fake model</b></span>` : `<span class="chip-s ok"><i></i>${esc(model.provider)} · <b>${esc(model.id)}</b></span>`,
  ];
  setHTML($('#chips'), chips.join(''), JSON.stringify([agents.length, model.provider, model.id]));
  $('#net-switch').checked = n.enabled;
  $('#net-label').textContent = n.enabled ? 'Network on' : 'Network OFF';

  if (docker && !docker.ok) setBanner(docker.reason, 'bad', 'docker');
  else if (docker && !docker.image) setBanner('The agent image is not built yet. Run `ironharness run` in a terminal once and it will build it.', '', 'docker');
  else if ($('#banner').classList.contains('docker')) setBanner(null);

  // attention
  const cards = [];
  for (const r of requests) cards.push({ k: 'req' + r.id, html: fileCard(r) });
  for (const p of pending) cards.push({ k: 'net' + p.id, html: netCard(p) });
  for (const b of budgetHits) cards.push({ k: 'bud' + b.host + b.ts, html: budgetCard(b) });
  for (const a of alerts.filter(a => a.kind === 'repeated-blocks' && Date.now() - a.ts < 300000)) {
    const k = 'al' + a.ts; if (!dismissed.has(k)) cards.push({ k, html: alertCard(a, k) });
  }
  setHTML($('#attention'), cards.length ? cards.map(c => c.html).join('') : `<div class="quiet">Nothing needs your attention. When the agent asks for a file or a website, it shows up here.</div>`, cards.map(c => c.k).join('|') || 'quiet');
  document.title = (requests.length + pending.length + budgetHits.length ? `(${requests.length + pending.length + budgetHits.length}) ` : '') + 'IronHarness';
  const hot = requests.length + pending.length + budgetHits.length;
  $('#c-files').textContent = requests.length ? requests.length : (grants.filter(g => g.mode !== 'off').length || '');
  $('#c-files').classList.toggle('hot', requests.length > 0);
  $('#c-network').textContent = pending.length || '';
  $('#c-network').classList.toggle('hot', pending.length > 0);

  renderGrants(grants);
  renderNetwork(n, uploads);
  renderTools(servers, tools, policy);
  renderModel(model);
}

const dur = id => `<select class="dur" data-for="${id}" title="How long"><option value="">until I remove it</option><option value="60">for 1 hour</option><option value="480">for 8 hours</option></select>`;

function fileCard(r) {
  const what = r.kind === 'dir' ? 'folder' : 'file';
  return `<div class="ask" data-req="${esc(r.id)}">
    <div class="body"><div class="title">The agent wants to ${r.mode === 'rw' ? 'read <u>and change</u>' : 'read'} a ${what}</div>
      <div class="path">${esc(r.path)}</div>${r.reason ? `<div class="why">“${esc(r.reason)}”</div>` : ''}</div>
    <div class="actions">${dur(r.id)}
      <button class="btn primary" data-act="allow-req" data-mode="ro">Allow read-only</button>
      <button class="btn" data-act="allow-req" data-mode="rw">Allow read &amp; write</button>
      <button class="btn" data-act="deny-req">Deny</button></div></div>`;
}
function netCard(p) {
  return `<div class="ask warn" data-net="${esc(p.id)}">
    <div class="body"><div class="title">The agent wants to connect to <code>${esc(p.host)}</code></div><div class="why">port ${p.port}. It is waiting; nothing is sent until you decide.</div></div>
    <div class="actions"><button class="btn primary" data-act="net-temp">Allow for 1 hour</button><button class="btn" data-act="net-allow">Always allow</button>
      <button class="btn" data-act="net-deny">Deny</button><button class="btn danger-outline" data-act="net-block">Block</button></div></div>`;
}
function budgetCard(b) {
  return `<div class="ask bad" data-bud="${esc(b.host)}">
    <div class="body"><div class="title">Upload limit reached for <code>${esc(b.host)}</code></div>
      <div class="why">The agent tried to send ${fmtBytes(b.sent)} (limit ${fmtBytes(b.limit)}). The connection was cut. If that's expected, allow more; otherwise leave it blocked.</div></div>
    <div class="actions"><button class="btn" data-act="bud-raise" data-kb="10240">Allow up to 10 MB</button><button class="btn" data-act="bud-raise" data-kb="102400">Allow up to 100 MB</button>
      <button class="btn danger-outline" data-act="net-block-h" data-host="${esc(b.host)}">Block host</button></div></div>`;
}
function alertCard(a, k) {
  return `<div class="ask bad" data-alert="${esc(k)}">
    <div class="body"><div class="title">Heads up: the agent keeps hitting walls</div><div class="why">${esc(a.message)} It's been told to stop and ask, but you may want to look.</div></div>
    <div class="actions"><button class="btn danger-outline" data-act="stop-agent">Stop the agent</button><button class="btn" data-act="dismiss" data-k="${esc(k)}">Dismiss</button></div></div>`;
}

function renderGrants(grants) {
  const key = JSON.stringify(grants.map(g => [g.id, g.mode, g.expires, g.status?.files, g.status?.error, g.status?.pushed, g.status?.synced && Math.floor(g.status.synced / 5000)]));
  const html = grants.length ? grants.map(g => {
    const st = g.status;
    const left = g.expires ? ` · ends in ${Math.max(1, Math.round((g.expires - Date.now()) / 60000))} min` : '';
    return `<div class="grant ${g.mode === 'off' ? 'off' : ''}" data-id="${esc(g.id)}">
      <div class="ico">${g.kind === 'dir' ? '📁' : '📄'}</div>
      <div class="main"><div class="name">${esc(g.kind === 'file' ? base(g.host_path) : g.name)}</div>
        <div class="paths">${esc(g.host_path)}</div>
        <div class="paths">agent sees: <span class="agent" data-copy="${esc(g.agent_path)}" title="Click to copy">${esc(g.agent_path)}</span></div>
        <div class="meta">${st?.error ? `<span class="err">${esc(st.error)}</span>` : st ? `${st.files} file${st.files === 1 ? '' : 's'}${st.skipped ? ` · ${st.skipped} secret/bulk items hidden` : ''}${st.pushed ? ` · ${st.pushed} written back` : ''}` : ''}${left}${g.reason ? ` · “${esc(g.reason)}”` : ''}</div></div>
      <div class="seg sm" data-modes="${esc(g.id)}">
        <button data-m="off" class="${g.mode === 'off' ? 'on off' : ''}">Off</button><button data-m="ro" class="${g.mode === 'ro' ? 'on' : ''}">Read</button><button data-m="rw" class="${g.mode === 'rw' ? 'on rw' : ''}">Read &amp; write</button></div>
      <button class="btn sm" data-act="rm-grant" title="Remove this share">Remove</button></div>`;
  }).join('') : `<div class="empty">Nothing is shared. The agent can only see its own workspace.</div>`;
  setHTML($('#grants'), html, key);
}

function tag(h, list, extra = '') { return `<span class="tag ${extra}">${esc(h)}<button data-act="rm-host" data-list="${list}" data-host="${esc(h)}" title="Remove">×</button></span>`; }
function renderNetwork(n, uploads) {
  const allow = n.allow.map(h => tag(h, 'allow')).join('');
  const temp = n.temp.map(t => `<span class="tag temp">${esc(t.host)} · ${Math.max(1, Math.round((t.expires - Date.now()) / 60000))} min<button data-act="rm-host" data-list="temp" data-host="${esc(t.host)}" title="Remove">×</button></span>`).join('');
  setHTML($('#allow-list'), allow || temp ? allow + temp : `<span class="muted">Nothing allowed yet. The first time the agent reaches for a site, you'll be asked.</span>`, allow + '|' + temp);
  setHTML($('#deny-list'), n.deny.map(h => tag(h, 'deny')).join(''), n.deny.join());
  $('#c-deny').textContent = n.deny.length || '';
  if (document.activeElement !== $('#upload-kb')) $('#upload-kb').value = n.upload_kb ?? 512;
  setHTML($('#uploads'), uploads.length ? uploads.map(u => `<div class="upl"><span class="h">${esc(u.host)}</span><span>${fmtBytes(u.sent)}${u.limit ? ` of ${fmtBytes(u.limit)}` : ''}</span>
    <div class="meter"><i class="${u.blocked ? 'hot' : ''}" style="width:${u.limit ? Math.min(100, Math.round(u.sent / u.limit * 100)) : 4}%"></i></div></div>`).join('') : `<div class="muted small" style="margin-top:8px">Nothing sent recently.</div>`, JSON.stringify(uploads));
}

function renderTools(servers, tools, policy) {
  const by = {};
  for (const t of tools || []) (by[t.server] ||= []).push(t);
  const key = JSON.stringify([servers, tools]);
  const html = servers.length ? servers.map(s => `<div class="card" data-server="${esc(s.name)}">
    <div class="tool-row"><div><h3>${esc(s.name)} <span class="pill ${s.status === 'ready' ? 'ok' : s.status === 'error' ? 'bad' : ''}">${esc(s.status)}</span></h3>
      ${s.error ? `<div class="muted small" style="color:var(--bad)">${esc(s.error)}</div>` : ''}</div>
      <div class="row"><label class="switch"><input type="checkbox" data-act="srv-toggle" ${s.enabled ? 'checked' : ''}><span class="track"></span><span class="switch-label">${s.enabled ? 'On' : 'Off'}</span></label>
      <button class="btn sm" data-act="srv-rm">Remove</button></div></div>
    ${s.enabled ? `<div class="tools-list">${(by[s.name] || []).map(t => `<div class="t"><div><span class="tn">${esc(t.tool)}</span><div class="muted small">${esc(t.description)}</div></div>
      <label class="switch"><input type="checkbox" data-act="tool-toggle" data-tool="${esc(t.tool)}" ${t.tool_enabled ? 'checked' : ''}><span class="track"></span></label></div>`).join('') || '<div class="muted small">Connecting…</div>'}</div>` : '<div class="muted small">Switch it on to see its tools. Every tool starts off.</div>'}</div>`).join('') : '';
  setHTML($('#servers'), html, key);
}

function renderModel(m) {
  const sel = $('#m-provider');
  if (!sel.options.length) {
    for (const [k, v] of Object.entries(m.providers)) sel.add(new Option(v.label, k));
  }
  if (document.activeElement !== sel && !sel.dataset.touched) sel.value = m.provider;
  const idEl = $('#m-id');
  if (document.activeElement !== idEl && !idEl.dataset.touched) idEl.value = m.id;
  const p = sel.value;
  $('#m-base-row').hidden = !['custom', 'ollama'].includes(p);
  if (document.activeElement !== $('#m-base') && !$('#m-base').dataset.touched) $('#m-base').value = m.base_url || '';
  const prov = m.providers[p];
  $('#key-form').hidden = !!prov?.keyless;
  $('#m-keystate').textContent = m.provider === p && m.key ? `Key found: ${m.key}. It never enters the box.` : prov?.keyless ? '' : 'No key saved for this provider yet.';
  $('#m-key').disabled = $('#m-clear').disabled = false;
}

// ---------- events ----------
document.addEventListener('click', async e => {
  const el = e.target.closest('[data-act], [data-copy], [data-m], .tabs button, #pick-file, #pick-dir, #panic, #share-mode button, #filters .chip, #m-clear, #upload-save');
  if (!el) return;
  if (el.dataset.copy) { navigator.clipboard?.writeText(el.dataset.copy); toast(`Copied ${el.dataset.copy}`); return; }
  if (el.matches('.tabs button')) return showTab(el.dataset.tab);
  if (el.id === 'pick-file' || el.id === 'pick-dir') {
    try { const r = await api('/api/pick', { kind: el.id === 'pick-dir' ? 'dir' : 'file' }); $('#share-path').value = r.path; $('#share-path').focus(); }
    catch (err) { if (err.message !== 'cancelled') toast(err.message, 'bad'); }
    return;
  }
  if (el.matches('#share-mode button')) { shareMode = el.dataset.v; $$('#share-mode button').forEach(b => b.className = b === el ? `on ${shareMode}` : ''); return; }
  if (el.matches('#filters .chip')) { logFilter = el.dataset.f; $$('#filters .chip').forEach(c => c.classList.toggle('on', c === el)); return renderLog(); }
  if (el.id === 'panic') {
    if (!el.dataset.armed) { el.dataset.armed = 1; el.textContent = 'Really stop everything?'; el.classList.add('danger'); setTimeout(() => { delete el.dataset.armed; el.textContent = 'Panic stop'; el.classList.remove('danger'); }, 4000); return; }
    delete el.dataset.armed; el.textContent = 'Panic stop'; el.classList.remove('danger');
    return act('/api/panic', {}, 'Stopped: network off, shares off, agent stopped.');
  }
  if (el.id === 'm-clear') return act('/api/model/key', { provider: $('#m-provider').value, clear: true }, 'Key removed');
  if (el.id === 'upload-save') return act('/api/network', { upload_kb: Number($('#upload-kb').value) || 0 }, 'Saved');
  if (el.dataset.m) { // grant mode
    const id = el.closest('[data-modes]').dataset.modes;
    return act('/api/grants', { op: 'mode', id, mode: el.dataset.m });
  }
  const card = el.closest('[data-req]'), net = el.closest('[data-net]'), bud = el.closest('[data-bud]');
  switch (el.dataset.act) {
    case 'allow-req': { const mins = Number($(`.dur`, card).value) || undefined; return act('/api/request', { id: card.dataset.req, action: 'allow', mode: el.dataset.mode, minutes: mins }, 'Shared'); }
    case 'deny-req': return act('/api/request', { id: card.dataset.req, action: 'deny' }, 'Denied');
    case 'net-allow': return act('/api/decide', { id: net.dataset.net, action: 'allow' });
    case 'net-temp': return act('/api/decide', { id: net.dataset.net, action: 'allow-temp', minutes: 60 });
    case 'net-deny': return act('/api/decide', { id: net.dataset.net, action: 'deny' });
    case 'net-block': return act('/api/decide', { id: net.dataset.net, action: 'deny', remember: true });
    case 'net-block-h': return act('/api/list', { list: 'deny', op: 'add', host: el.dataset.host }, 'Blocked');
    case 'bud-raise': return act('/api/budget', { host: bud.dataset.bud, kb: Number(el.dataset.kb) }, 'Limit raised');
    case 'stop-agent': return act('/api/agent/stop', {}, 'Agent stopped');
    case 'dismiss': dismissed.add(el.dataset.k); return render();
    case 'rm-grant': return act('/api/grants', { op: 'remove', id: el.closest('.grant').dataset.id }, 'Removed');
    case 'rm-host': return act('/api/list', { list: el.dataset.list, op: 'remove', host: el.dataset.host });
    case 'srv-rm': return act('/api/mcp/servers', { op: 'remove', name: el.closest('[data-server]').dataset.server });
  }
});
document.addEventListener('change', e => {
  const el = e.target;
  if (el.id === 'net-switch') return act('/api/network', { enabled: el.checked }, el.checked ? 'Network on' : 'Network cut');
  if (el.dataset.act === 'srv-toggle') return act('/api/mcp', { server: el.closest('[data-server]').dataset.server, enabled: el.checked });
  if (el.dataset.act === 'tool-toggle') return act('/api/mcp', { server: el.closest('[data-server]').dataset.server, tool: el.dataset.tool, enabled: el.checked });
  if (el.id === 'm-provider') { el.dataset.touched = 1; const v = S.model.providers[el.value]; $('#m-id').value = v?.id || ''; $('#m-id').dataset.touched = 1; renderModel(S.model); }
});
['m-id', 'm-base'].forEach(id => $('#' + id).addEventListener('input', e => e.target.dataset.touched = 1));

$('#share-form').addEventListener('submit', async e => {
  e.preventDefault();
  const path = $('#share-path').value.trim(); const msg = $('#share-msg');
  if (!path) { msg.className = 'hint bad'; msg.textContent = 'Paste a path, or choose a file or folder.'; return; }
  try {
    const r = await api('/api/grants', { op: 'add', host_path: path, mode: shareMode, minutes: Number($('#share-for').value) || undefined });
    msg.className = 'hint ok'; msg.textContent = `Shared. The agent sees it at ${r.grant.agent_path}`;
    $('#share-path').value = ''; await refresh();
  } catch (err) { msg.className = 'hint bad'; msg.textContent = err.message; }
});
$('#allow-form').addEventListener('submit', e => { e.preventDefault(); const h = $('#allow-host').value.trim(); if (h) act('/api/list', { list: 'allow', op: 'add', host: h }, `Allowed ${h}`).then(() => $('#allow-host').value = ''); });
$('#deny-form').addEventListener('submit', e => { e.preventDefault(); const h = $('#deny-host').value.trim(); if (h) act('/api/list', { list: 'deny', op: 'add', host: h }, `Blocked ${h}`).then(() => $('#deny-host').value = ''); });
$('#model-form').addEventListener('submit', async e => {
  e.preventDefault(); const msg = $('#m-msg');
  try {
    await api('/api/model', { provider: $('#m-provider').value, id: $('#m-id').value.trim(), base_url: $('#m-base').value.trim() || undefined });
    $$('#model-form [data-touched]').forEach(x => delete x.dataset.touched); delete $('#m-provider').dataset.touched;
    msg.className = 'hint ok'; msg.textContent = 'Saved. Applies to the next request, no restart needed.'; await refresh();
  } catch (err) { msg.className = 'hint bad'; msg.textContent = err.message; }
});
$('#key-form').addEventListener('submit', async e => {
  e.preventDefault(); const k = $('#m-key').value.trim(); if (!k) return;
  const r = await act('/api/model/key', { provider: $('#m-provider').value, key: k });
  if (r) { $('#m-key').value = ''; toast(`Key saved to ${r.source}`); }
});
$('#mcp-form').addEventListener('submit', async e => {
  e.preventDefault(); const msg = $('#mcp-msg');
  const parts = ($('#mcp-cmd').value.match(/"[^"]*"|'[^']*'|\S+/g) || []).map(s => s.replace(/^["']|["']$/g, ''));
  try {
    await api('/api/mcp/servers', { op: 'add', name: $('#mcp-name').value.trim(), command: parts[0], args: parts.slice(1) });
    $('#mcp-name').value = $('#mcp-cmd').value = ''; msg.textContent = 'Added (switched off).'; msg.className = 'hint ok'; await refresh();
  } catch (err) { msg.className = 'hint bad'; msg.textContent = err.message; }
});

// drag & drop of a path into the page
function pathFromDrop(dt) {
  const uri = (dt.getData('text/uri-list') || '').split('\n').find(l => l && !l.startsWith('#'));
  const txt = dt.getData('text/plain') || '';
  const cand = uri || txt;
  if (/^file:\/\//.test(cand)) { try { return decodeURIComponent(new URL(cand.trim()).pathname); } catch {} }
  if (/^(\/|~\/)/.test(cand.trim())) return cand.trim();
  return null;
}
const drop = $('#drop');
window.addEventListener('dragover', e => { e.preventDefault(); drop.classList.add('over'); });
window.addEventListener('dragleave', e => { if (!e.relatedTarget) drop.classList.remove('over'); });
window.addEventListener('drop', e => {
  e.preventDefault(); drop.classList.remove('over'); showTab('files');
  const p = pathFromDrop(e.dataTransfer);
  if (p) { $('#share-path').value = p; $('#share-path').focus(); }
  else if (e.dataTransfer.files?.length) { const m = $('#share-msg'); m.className = 'hint bad'; m.textContent = `Browsers hide where “${e.dataTransfer.files[0].name}” lives on disk. Use Choose file…, or copy its path in Finder with ⌥⌘C and paste it above.`; }
});

// ---------- tabs ----------
function showTab(name) {
  $$('.tabs button').forEach(b => b.classList.toggle('active', b.dataset.tab === name));
  $$('.panel').forEach(p => p.hidden = p.id !== 'tab-' + name);
  history.replaceState(null, '', '#' + name);
  if (name === 'activity') loadLog();
}

// ---------- activity ----------
function describe(e) {
  const t = e.type, k = e.kind;
  if (k === 'net') {
    const d = e.decision;
    if (d === 'pending') return ['net', `waiting for you: ${e.host}:${e.port}`, 'warn'];
    if (d === 'allow') return ['net', `${e.method || ''} ${e.host}:${e.port} allowed (${e.reason})`, e.reason === 'internal' ? 'quiet' : 'good'];
    if (d === 'deny') return ['net', `${e.method || ''} ${e.host}:${e.port} blocked (${e.reason})`, 'bad'];
    if (d === 'killed') return ['net', `cut ${e.host}:${e.port} (${e.reason})`, 'bad'];
    if (d === 'budget-raised') return ['net', `upload limit for ${e.host} raised to ${e.kb} KB`, ''];
    if (String(d).startsWith('user-')) return ['net', `you ${d.slice(5)}ed ${e.host}`, ''];
    return ['net', `${e.host} ${d}`, ''];
  }
  if (t === 'files') {
    const a = e.action;
    const m = { grant: `shared ${e.host_path} (${e.mode})`, revoke: `stopped sharing ${e.name}`, mode: `${e.name} is now ${e.mode}`, push: `agent wrote ${e.rel} in ${e.name}${e.created ? ' (new)' : ''}`, delete: `agent deleted ${e.rel} in ${e.name} (kept in trash)`,
      request: `agent asked for ${e.host_path} (${e.mode})`, 'request-allowed': `you allowed ${e.host_path}`, 'request-denied': `you denied ${e.host_path}`, conflict: `conflict on ${e.rel} in ${e.name}; your version kept`, expired: `${e.name} expired`, 'sync-error': `sync problem: ${e.rel}: ${e.error}` }[a];
    return ['files', m || `${a}`, a === 'delete' || a === 'conflict' || a === 'sync-error' ? 'warn' : ''];
  }
  if (t === 'mcp') return ['tools', e.action === 'call' ? `${e.server ? e.server + '/' : ''}${e.tool}${e.allowed === false ? ' refused (not enabled)' : e.ok === false ? ' failed' : ''}` : `${e.server} ${e.action}${e.ok === false ? ' failed: ' + e.error : ''}`, e.allowed === false || e.ok === false ? 'bad' : ''];
  if (t === 'voice') return ['voice', e.action ? `${e.action}${e.seconds != null ? ` (${e.seconds}s)` : ''}` : `transcribed via ${e.provider} (${e.status})`, e.status >= 400 ? 'bad' : 'quiet'];
  if (t === 'alert') return ['alert', e.message, 'bad'];
  if (t === 'model') return ['model', e.action ? `${e.action} ${e.provider || ''}` : `${e.provider || 'mock'} ${e.status || ''} ${e.error || ''}`.trim(), e.error ? 'bad' : 'quiet'];
  if (t === 'host' || t === 'agent') return [t, `${e.action}${e.stopped != null ? ` (${e.stopped} stopped)` : ''}`, ''];
  return [t || '?', JSON.stringify(e), ''];
}
const filterOf = e => e.kind === 'net' ? 'net' : e.type === 'mcp' ? 'mcp' : e.type;
function lineHtml(e) {
  const [k, text, cls] = describe(e);
  return `<div class="ev ${cls}" data-f="${filterOf(e)}"><span class="t">${new Date(e.ts).toLocaleTimeString()}</span><span class="k">${esc(k)}</span><span class="m">${esc(text)}</span></div>`;
}
function renderLog() {
  const box = $('#log');
  const rows = logBuf.filter(e => logFilter === 'all' || filterOf(e) === logFilter).filter(e => !(e.kind === 'net' && e.reason === 'internal'));
  box.innerHTML = rows.map(lineHtml).join('') || '<div class="ev"><span class="m muted">Nothing yet.</span></div>';
  box.scrollTop = box.scrollHeight;
}
async function loadLog() { try { logBuf.splice(0, logBuf.length, ...await api('/api/log?n=500')); renderLog(); } catch {} }

// ---------- live updates ----------
function connect() {
  const es = new EventSource('/api/events');
  es.addEventListener('hello', () => { setBanner(null); refresh(); });
  for (const ev of ['change', 'pending', 'resolved', 'request']) es.addEventListener(ev, soon);
  es.addEventListener('alert', e => { const a = JSON.parse(e.data); toast(a.message, 'bad'); soon(); });
  es.addEventListener('log', e => {
    const entry = JSON.parse(e.data); logBuf.push(entry); if (logBuf.length > 1500) logBuf.shift();
    if (!$('#tab-activity').hidden) {
      const box = $('#log'); const near = box.scrollHeight - box.scrollTop - box.clientHeight < 40;
      if ((logFilter === 'all' || filterOf(entry) === logFilter) && !(entry.kind === 'net' && entry.reason === 'internal')) { box.insertAdjacentHTML('beforeend', lineHtml(entry)); if (near) box.scrollTop = box.scrollHeight; }
    }
  });
  es.onerror = () => setBanner('Lost connection to IronHarness. Retrying…', 'bad', 'lost');
}

showTab((location.hash || '#files').slice(1).replace(/[^a-z]/g, '') || 'files');
refresh(); connect();
setInterval(() => { if (!document.hidden) refresh(); }, 15000); // expiry countdowns, upload meters
