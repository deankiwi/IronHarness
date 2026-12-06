// pi-cage UI. No framework; all text inserted via textContent.
const $ = s => document.querySelector(s);
let S = { policy: null, pending: [], tools: null };

function el(tag, props = {}, ...kids) {
  const e = document.createElement(tag);
  for (const [k, v] of Object.entries(props)) {
    if (k.startsWith('on')) e.addEventListener(k.slice(2), v);
    else if (k === 'class') e.className = v;
    else if (k in e) e[k] = v; else e.setAttribute(k, v);
  }
  for (const k of kids.flat()) if (k != null) e.append(k);
  return e;
}

function showErr(msg) {
  const e = $('#err'); e.textContent = msg; e.style.display = 'block';
  clearTimeout(showErr.t); showErr.t = setTimeout(() => (e.style.display = 'none'), 4000);
}

async function api(path, body) {
  const r = await fetch(path, body ? { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) } : {});
  const j = await r.json().catch(() => ({}));
  if (!r.ok) { showErr(j.error || r.statusText); throw new Error(j.error); }
  if (j.policy) { S.policy = j.policy; render(); }
  return j;
}

const ago = ms => { const m = Math.round(ms / 60000); return m < 60 ? `${m}m` : `${Math.round(m / 60)}h`; };

function render() {
  const p = S.policy; if (!p) return;
  const n = p.network;
  const net = $('#net');
  net.textContent = n.enabled ? 'Network ON' : 'Network OFF';
  net.className = n.enabled ? 'on' : 'off';
  $('#lan').checked = n.lan_default;

  $('#pending').replaceChildren(...S.pending.map(q => el('section', { class: 'pending' },
    el('div', {}, 'pi wants ', el('b', { textContent: `${q.host}:${q.port}` })),
    el('div', { class: 'row', style: 'margin-top:10px' },
      el('button', { class: 'ok', textContent: 'Allow always', onclick: () => api('/api/decide', { id: q.id, action: 'allow' }) }),
      el('button', { textContent: 'Allow 1h', onclick: () => api('/api/decide', { id: q.id, action: 'allow-temp', minutes: 60 }) }),
      el('button', { class: 'bad', textContent: 'Deny', onclick: () => api('/api/decide', { id: q.id, action: 'deny' }) }),
      el('button', { class: 'ghost', textContent: 'Always deny', onclick: () => api('/api/decide', { id: q.id, action: 'deny', remember: true }) })))));

  const listItem = (list, host, extra) => el('li', {}, el('span', { class: 'grow', textContent: host }), extra,
    el('button', { class: 'ghost', textContent: '✕', title: 'remove', onclick: () => api('/api/list', { list, op: 'remove', host }) }));
  $('#allow').replaceChildren(...n.allow.map(h => listItem('allow', h)));
  $('#deny').replaceChildren(...n.deny.map(h => listItem('deny', h)));
  $('#temp').replaceChildren(...n.temp.map(t => listItem('temp', t.host, el('span', { class: 'mut', textContent: ago(t.expires - Date.now()) + ' left' }))));

  const servers = Object.entries(p.mcp.servers || {});
  $('#mcp').replaceChildren(...(servers.length ? servers.flatMap(([name, s]) => {
    // S.tools is the gateway's flat list: [{ server, tool, description, enabled, connected, ... }].
    const live = (Array.isArray(S.tools) ? S.tools : []).filter(t => t.server === name);
    const names = new Set([...Object.keys(s.tools || {}), ...live.map(t => t.tool)]);
    return [
      el('li', {}, el('b', { class: 'grow', textContent: name }),
        el('input', { type: 'checkbox', class: 'sw', checked: !!s.enabled, onchange: e => api('/api/mcp', { server: name, enabled: e.target.checked }) })),
      ...[...names].map(tool => el('li', { style: 'padding-left:16px' }, el('span', { class: 'grow mut', textContent: tool }),
        el('input', { type: 'checkbox', class: 'sw', checked: s.tools?.[tool] === true, disabled: !s.enabled,
          onchange: e => api('/api/mcp', { server: name, tool, enabled: e.target.checked }) }))),
    ];
  }) : [el('li', { class: 'mut', textContent: 'No MCP servers configured' })]));

  $('#mounts').replaceChildren(...p.mounts.map(m => el('li', {},
    el('div', { class: 'grow' }, el('div', { textContent: '/mnt/' + m.name }), el('div', { class: 'mut', textContent: m.host_path })),
    el('select', { onchange: e => api('/api/mounts', { op: 'mode', name: m.name, mode: e.target.value }) },
      ...['ro', 'rw', 'off'].map(v => el('option', { value: v, textContent: v, selected: m.mode === v }))),
    el('button', { class: 'ghost', textContent: '✕', onclick: () => confirm(`Remove ${m.name}?`) && api('/api/mounts', { op: 'remove', name: m.name }) }))));
}

function logLine(e) {
  const t = new Date(e.ts).toLocaleTimeString();
  const d = e.decision || e.event || e.action || '';
  const cls = /allow/.test(d) ? 'allow' : /deny|kill|timeout/.test(d) ? 'deny' : /pending/.test(d) ? 'pend' : '';
  const what = [e.kind, e.host && `${e.host}${e.port ? ':' + e.port : ''}`, e.tool, e.reason].filter(Boolean).join(' ');
  return el('div', {}, el('span', { class: 'mut', textContent: t + ' ' }), el('span', { class: cls, textContent: d + ' ' }), what);
}
function addLog(e) {
  const box = $('#log'); box.prepend(logLine(e));
  while (box.children.length > 300) box.lastChild.remove();
}

$('#net').onclick = () => S.policy && api('/api/network', { enabled: !S.policy.network.enabled });
$('#lan').onchange = e => api('/api/network', { lan_default: e.target.checked });
for (const f of document.querySelectorAll('form[data-list]')) f.onsubmit = async ev => {
  ev.preventDefault();
  const host = f.host.value.trim(); if (!host) return;
  await api('/api/list', { list: f.dataset.list, op: 'add', host, minutes: f.minutes ? Number(f.minutes.value) : undefined });
  f.reset();
};
$('#addmount').onsubmit = async ev => {
  ev.preventDefault(); const f = ev.target;
  await api('/api/mounts', { op: 'add', host_path: f.host_path.value.trim(), mode: f.mode.value });
  f.reset();
};

async function load() {
  S = await api('/api/state'); render();
  const log = await api('/api/log?n=200');
  $('#log').replaceChildren(...log.reverse().map(logLine));
}

const es = new EventSource('/api/events');
es.addEventListener('policy', e => { S.policy = JSON.parse(e.data); render(); });
es.addEventListener('pending', e => { const p = JSON.parse(e.data); S.pending = S.pending.filter(x => x.id !== p.id).concat(p); render(); navigator.vibrate?.(200); });
es.addEventListener('resolved', e => { const p = JSON.parse(e.data); S.pending = S.pending.filter(x => x.id !== p.id); render(); });
es.addEventListener('log', e => addLog(JSON.parse(e.data)));
es.onopen = () => load().catch(() => {});
setInterval(render, 60_000); // refresh temp countdowns
