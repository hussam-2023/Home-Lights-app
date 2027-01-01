// Lepro bridge: keeps a connection to the Lepro cloud and to the Home Lights helper on Cloudflare.
// Written for Home Lights; reads its settings from /etc/lepro-bridge.env (see install.sh).
'use strict';
const fs = require('fs');
const crypto = require('crypto');
const mqtt = require('mqtt');
const WebSocket = require('ws');
const makeTapo = require('./tapo');
const makeScenes = require('./scenes');

const DIR = '/opt/lepro-bridge';
const env = Object.assign({}, process.env);
// Pasting into a terminal can wrap text in invisible paste markers; strip them and stray spaces.
for (const k of ['LEPRO_EMAIL', 'LEPRO_PASSWORD', 'APP_KEY', 'WORKER_URL', 'TAPO_EMAIL', 'TAPO_PASSWORD']) if (env[k]) env[k] = env[k].replace(/\x1b\[20[01]~/g, '').replace(/[\x00-\x1f\x7f]/g, '').trim();
const HOSTS = { eu: 'api-eu-iot.lepro.com', na: 'api-na-iot.lepro.com', us: 'api-us-iot.lepro.com', fe: 'api-fe-iot.lepro.com' };
let API = 'https://' + HOSTS[env.LEPRO_REGION || 'eu'];
const LOGS = [];
const log = (...a) => { const line = new Date().toISOString().slice(5, 19).replace('T', ' ') + ' ' + a.map((x) => (typeof x === 'string' ? x : JSON.stringify(x))).join(' '); console.log(line); LOGS.push(line.replace(/[\w.+-]+@[\w-]+\.[\w.]+/g, '(email)')); if (LOGS.length > 80) LOGS.shift(); };

const md5 = (s) => crypto.createHash('md5').update(s).digest('hex');
const h = md5(env.LEPRO_EMAIL || 'x');
const MAC = '02:' + [0, 2, 4, 6, 8].map((i) => h.slice(i, i + 2)).join(':');
let token = null, mqttInfo = null, devices = [], state = {}, client = null;

function headers(extra) {
  return Object.assign({
    'Content-Type': 'application/json', 'App-Version': '1.0.9.202', 'Device-Model': 'home_lights_bridge', 'Device-System': 'linux',
    GMT: '+0', Language: 'en', Platform: '2', 'Screen-Size': '1536*2048', Slanguage: 'en', Timestamp: String(Math.floor(Date.now() / 1000)),
    'User-Agent': 'LE/1.0.9.202 (Home Lights bridge)'
  }, token ? { Authorization: 'Bearer ' + token } : {}, extra || {});
}
async function api(path, body) {
  const r = await fetch(API + path, { method: body ? 'POST' : 'GET', headers: headers(), body: body ? JSON.stringify(body) : undefined });
  const j = await r.json();
  if (j.code !== 0) throw new Error('Lepro ' + path + ' -> ' + j.code + ' ' + (j.msg || ''));
  return j.data;
}
async function regionHint() {
  // Ask Lepro which server the account lives on (same first call as the official app).
  try {
    const ts = String(Math.floor(Date.now() / 1000));
    const r = await fetch('https://api-iot.lepro.com/user/region', {
      method: 'POST', headers: { 'Content-Type': 'application/x-www-form-urlencoded', Platform: '2', Timestamp: ts, Language: 'en', Slanguage: 'en', 'User-Agent': 'LE/1.0.9.202 (Home Lights bridge)' },
      body: new URLSearchParams({ account: env.LEPRO_EMAIL, timestamp: ts }).toString()
    });
    const j = await r.json();
    log('region lookup:', j.code, (j.data && j.data.apiHost) || j.msg || '');
    return j.data && j.data.apiHost;
  } catch (e) { log('region lookup failed:', e.message); return null; }
}
async function loginAt(host) {
  API = 'https://' + host;
  const ts = String(Math.floor(Date.now() / 1000));
  for (const wait of [0, 20, 60, 180]) {
    if (wait) { log('login throttled, waiting', wait, 's'); await new Promise((r) => setTimeout(r, wait * 1000)); }
    try {
      token = null;
      const d = await api('/user/login', { platform: '2', account: env.LEPRO_EMAIL, password: env.LEPRO_PASSWORD, mac: MAC, timestamp: ts, language: 'en', fcmToken: '' });
      token = d.token; log('logged in to Lepro at', host); return;
    } catch (e) { if (!/-905/.test(e.message)) throw e; }
  }
  throw new Error('Lepro keeps refusing the login (too many attempts). Try again later.');
}
async function login() {
  const hint = await regionHint();
  const order = [...new Set([hint, HOSTS[env.LEPRO_REGION || 'eu'], ...Object.values(HOSTS)].filter(Boolean))];
  let last;
  for (const host of order) {
    try { return await loginAt(host); } catch (e) {
      last = e; log('login at', host, 'failed:', e.message);
      if (!/-202/.test(e.message)) throw e; // only "account not exists" is worth trying another server
    }
  }
  throw last;
}
async function download(url, file) {
  const r = await fetch(url, { headers: headers() });
  if (!r.ok) throw new Error('download ' + r.status + ' ' + url);
  fs.writeFileSync(file, Buffer.from(await r.arrayBuffer()));
}
async function loadDevices() {
  const ts = Math.floor(Date.now() / 1000);
  const fam = await api('/family/list/timestamp/' + ts);
  const list = [];
  for (const f of (fam.list || [])) {
    const d = await api('/v3/device/list/fid/' + f.fid + '/timestamp/' + ts);
    (d.list || []).forEach((x) => list.push(x));
  }
  devices = list.map((x) => ({ id: String(x.did), name: x.name, series: x.series || '' }));
  list.forEach((x) => { state[String(x.did)] = Object.assign(state[String(x.did)] || {}, { d1: x.switch !== undefined ? x.switch : x.d1, d3: x.d3, online: x.online !== undefined ? x.online : 1 }); });
  log('found', devices.length, 'Lepro devices');
}
async function startLepro() {
  await login();
  const prof = await api('/user/profile');
  mqttInfo = prof.mqtt;
  await download(mqttInfo.root, DIR + '/root_ca.pem');
  await download(mqttInfo.cert, DIR + '/client_cert.pem');
  await loadDevices();
  // A fresh client id on every start: if an old connection with the same id is still alive somewhere,
  // the broker would otherwise keep kicking one of them off every few seconds.
  const clientId = 'lepro-app-' + crypto.randomBytes(16).toString('hex');
  if (client) client.end(true);
  let flaps = 0, lastUp = 0;
  client = mqtt.connect('mqtts://' + mqttInfo.host + ':' + mqttInfo.port, {
    clientId, reconnectPeriod: 5000, keepalive: 60,
    ca: fs.readFileSync(DIR + '/root_ca.pem'), cert: fs.readFileSync(DIR + '/client_cert.pem'), key: fs.readFileSync(DIR + '/client_key.pem')
  });
  client.on('connect', () => {
    const now = Date.now(); flaps = now - lastUp < 30000 ? flaps + 1 : 0; lastUp = now;
    if (flaps < 3 || flaps % 60 === 0) log('MQTT connected' + (flaps ? ' (reconnect #' + flaps + ')' : ''));
    // Subscribe one bulb at a time. If the broker hangs up right after one of them, that bulb is one
    // this account may no longer see (for example un-shared); skip it from then on so the rest keep working.
    const me = client;
    (async () => {
      for (const d of devices) {
        if (mqttBad.has(d.id) || me !== client || !me.connected) continue;
        subPending = d.id;
        await new Promise((res) => me.subscribe('le/' + d.id + '/prp/#', () => res()));
        await new Promise((res) => setTimeout(res, 150));
        if (me === client && me.connected) badHits.delete(d.id);
      }
      subPending = null;
    })();
  });
  client.on('error', (e) => log('MQTT error', e.message));
  client.on('close', () => {
    if (subPending) {
      // one hang-up can be a network blip: only skip a bulb after the broker drops us on it 3 times in a row
      const id = subPending, d = devices.find((x) => x.id === id), n = (badHits.get(id) || 0) + 1; badHits.set(id, n); subPending = null;
      if (n >= 3) { mqttBad.add(id); log('MQTT: broker hung up after subscribing to', d ? d.name : id, n, 'times - skipping that bulb'); }
      else log('MQTT: connection dropped while subscribing to', d ? d.name : id, '(' + n + '), will try it again');
    }
    else if (flaps < 3) log('MQTT closed');
  });
  client.on('disconnect', (p) => log('MQTT disconnected by broker', p && p.reasonCode));
  // if it keeps getting kicked off, log in to Lepro again from scratch (fresh certificate and token)
  clearInterval(global.__flapT);
  global.__flapT = setInterval(() => { if (flaps >= 20 && Date.now() - lastUp < 60000) { log('MQTT unstable, starting Lepro again'); flaps = 0; startLepro().catch((e) => log('restart failed', e.message)); } }, 60000);
  client.on('message', (topic, buf) => {
    const p = topic.split('/'); if (p[0] !== 'le') return;
    try { const m = JSON.parse(buf.toString()); if (m.d) state[p[1]] = Object.assign(state[p[1]] || {}, m.d); } catch (e) {}
  });
}
function hexToHsv(hex) {
  const n = parseInt(hex.slice(1), 16), r = (n >> 16) / 255, g = ((n >> 8) & 255) / 255, b = (n & 255) / 255;
  const max = Math.max(r, g, b), min = Math.min(r, g, b), d = max - min;
  let hue = 0; if (d) hue = max === r ? ((g - b) / d) % 6 : max === g ? (b - r) / d + 2 : (r - g) / d + 4;
  return { h: Math.round((hue * 60 + 360) % 360), s: max ? d / max : 0 };
}
const WHITES = { '#FFB45C': 0, '#FFF1DC': 500, '#DCEBFF': 1000 };
const hex4 = (v) => Math.max(0, Math.round(v)).toString(16).toUpperCase().padStart(4, '0');
function setLight(m) {
  if (!client || !client.connected) throw new Error('not connected to Lepro yet');
  if (mqttBad.has(m.id)) throw new Error('Lepro does not let the bridge account use this bulb any more: share it again in the Lepro app');
  const cur = state[m.id] || {};
  const bri = m.bri !== undefined ? Math.max(1, Math.min(100, m.bri)) * 10 : null;
  let d;
  if (m.on === false) d = { d1: 0 };
  else if (m.color && WHITES[m.color.toUpperCase()] !== undefined) d = { d1: 1, d2: 0, d3: bri || cur.d3 || 1000, d4: WHITES[m.color.toUpperCase()] };
  else if (m.color) { const c = hexToHsv(m.color); d = { d1: 1, d2: 1, d5: hex4(c.h) + hex4(c.s * 1000) + hex4(bri || hsvV(cur) || 1000) }; }
  else if (bri) d = cur.d2 === 1 && cur.d5 ? { d1: 1, d5: String(cur.d5).slice(0, 8) + hex4(bri) } : { d1: 1, d3: bri };
  else d = { d1: 1 }; // just switch on: the bulb keeps its own colour and brightness
  client.publish('le/' + m.id + '/prp/set', JSON.stringify({ id: Math.floor(Math.random() * 1e9), t: Math.floor(Date.now() / 1000), d }));
  state[m.id] = Object.assign(cur, d);
  return { ok: true, sent: d };
}
const hsvV = (s) => (s && s.d5 ? parseInt(String(s.d5).slice(8, 12), 16) : 0);
function hsvToHex(h, s, v) {
  const f = (n) => { const k = (n + h / 60) % 6; return v - v * s * Math.max(0, Math.min(k, 4 - k, 1)); };
  return '#' + [f(5), f(3), f(1)].map((x) => Math.round(x * 255).toString(16).padStart(2, '0')).join('').toUpperCase();
}
function colorOf(s) {
  if (s.d2 === 1 && s.d5) { const x = String(s.d5); return hsvToHex(parseInt(x.slice(0, 4), 16), parseInt(x.slice(4, 8), 16) / 1000, 1); }
  if (s.d4 !== undefined) return s.d4 < 250 ? '#FFB45C' : s.d4 > 750 ? '#DCEBFF' : '#FFF1DC';
  return undefined;
}
function listForApp() {
  return devices.map((d) => { const s = state[d.id] || {}; return { id: d.id, name: d.name, online: s.online !== 0, model: d.series, state: { on: s.d1 === undefined ? undefined : !!s.d1, bri: s.d2 === 1 && hsvV(s) ? Math.round(hsvV(s) / 10) : s.d3 ? Math.round(s.d3 / 10) : undefined, color: colorOf(s) } }; });
}

let ws = null, wait = 1, tapo = null;
const mqttBad = new Set(), badHits = new Map(); let subPending = null;
setInterval(() => { if (mqttBad.size) { log('MQTT: trying', mqttBad.size, 'skipped bulb(s) again'); mqttBad.clear(); badHits.clear(); startLepro().catch((e) => log('restart failed', e.message)); } }, 6 * 3600 * 1000);

// ---- Scenes and schedules ----
async function runDevice(a) {
  const want = { on: a.on, bri: a.bri, color: a.color };
  if (a.dev.indexOf('L:') === 0) {
    const id = a.dev.slice(2);
    if (tapo && tapo.has(id)) return tapo.set(Object.assign({ id }, want));
    return setLight(Object.assign({ id }, want));
  }
  // Tuya devices go through the Cloudflare helper
  const r = await fetch(env.WORKER_URL.replace(/\/$/, '') + '/devices/' + encodeURIComponent(a.dev), { method: 'POST', headers: { 'Content-Type': 'application/json', 'x-app-key': env.APP_KEY }, body: JSON.stringify(want) });
  if (!r.ok) throw new Error('Tuya ' + r.status + ' ' + (await r.text()).slice(0, 120));
}
async function listTuya() {
  const r = await fetch(env.WORKER_URL.replace(/\/$/, '') + '/devices', { headers: { 'x-app-key': env.APP_KEY } });
  const j = await r.json(); return Array.isArray(j) ? j : j.devices || j.result || [];
}
// settings the app shares between screens (bulb links, wattages...), kept in prefs.json
function prefs(m) {
  const f = DIR + '/prefs.json';
  let cur = {}; try { cur = JSON.parse(fs.readFileSync(f, 'utf8')); } catch (e) {}
  if (m.method === 'POST' && m.body && typeof m.body === 'object') {
    for (const [k, v] of Object.entries(m.body)) if (['tuya_map', 'watts', 'price', 'plnames', 'favs'].includes(k) && v != null) cur[k] = v;
    fs.writeFileSync(f + '.tmp', JSON.stringify(cur)); fs.renameSync(f + '.tmp', f);
    return { ok: true };
  }
  return { prefs: cur };
}
const scenes = makeScenes({ dir: DIR, log, runDevice, listTuya });

// ---- Energy: every minute, note which real lights are on and how bright (saved on this server) ----
const usage = (() => {
  const FILE = DIR + '/usage.json';
  let u = { since: Date.now(), days: {} };
  try { u = JSON.parse(fs.readFileSync(FILE, 'utf8')); } catch (e) {}
  const day = () => new Date().toLocaleDateString('sv-SE', { timeZone: 'Europe/Zurich' });
  const hour = () => +new Date().toLocaleString('en-GB', { timeZone: 'Europe/Zurich', hour: '2-digit', hour12: false }) % 24;
  function now() {
    const out = [];
    devices.forEach((d) => { const s = state[d.id] || {}; if (s.d1) out.push([d.id, s.d2 === 1 && hsvV(s) ? hsvV(s) / 10 : s.d3 ? s.d3 / 10 : 100]); });
    if (tapo) tapo.list().forEach((d) => { if (d.state.on) out.push([d.id, d.state.bri || 100]); });
    return out;
  }
  function tick() {
    const k = day(), h = hour(), D = (u.days[k] = u.days[k] || { dev: {}, hours: Array(24).fill(0) });
    now().forEach(([id, bri]) => {
      const f = 0.1 + 0.9 * Math.max(1, Math.min(100, bri)) / 100; // LED power roughly follows brightness
      const e = (D.dev[id] = D.dev[id] || [0, 0]); e[0] += 1; e[1] += f;
      D.hours[h] += f;
    });
  }
  function save() {
    const keys = Object.keys(u.days).sort(); while (keys.length > 400) delete u.days[keys.shift()];
    try { fs.writeFileSync(FILE, JSON.stringify(u)); } catch (e) { log('usage save failed', e.message); }
  }
  setInterval(tick, 60 * 1000);
  setInterval(save, 5 * 60 * 1000);
  process.on('SIGTERM', () => { save(); process.exit(0); });
  return { forApp: () => ({ since: u.since, days: u.days, now: now(), names: Object.fromEntries(devices.map((d) => [d.id, d.name]).concat(tapo ? tapo.list().map((d) => [d.id, d.name]) : [])) }) };
})();
function connectRelay() {
  ws = new WebSocket(env.WORKER_URL.replace(/^http/, 'ws').replace(/\/$/, '') + '/bridge', { headers: { 'x-app-key': env.APP_KEY, origin: 'https://lepro-bridge.local' } });
  let ping;
  ws.on('open', () => { wait = 1; log('connected to Cloudflare helper'); ping = setInterval(() => ws.readyState === 1 && ws.send('ping'), 30000); });
  ws.on('message', (buf) => {
    const txt = buf.toString(); if (txt === 'pong') return;
    let m; try { m = JSON.parse(txt); } catch (e) { return; }
    let out;
    (async () => {
      try {
        out = m.op === 'devices' ? { list: listForApp().concat(tapo ? tapo.list() : []) }
          : m.op === 'set' ? (tapo && tapo.has(m.id) ? await tapo.set(m) : setLight(m)) : m.op === 'usage' ? usage.forApp()
          : m.op === 'scenes' ? (m.method === 'POST' ? scenes.put(m.body) : scenes.forApp())
          : m.op === 'run' ? await scenes.run(m.arg) : m.op === 'timer' ? scenes.timer(m) : m.op === 'effect' ? scenes.effect(m) : m.op === 'prefs' ? prefs(m) : m.op === 'log' ? { lines: LOGS.slice(-60), tapo: tapo ? tapo.list().map((d) => d.name) : null } : { error: 'unknown op' };
      } catch (e) { out = { error: e.message }; }
      out.rid = m.rid; if (ws.readyState === 1) ws.send(JSON.stringify(out));
    })();
  });
  ws.on('close', (code) => { clearInterval(ping); log('helper connection closed', code, '- retrying in', wait, 's'); setTimeout(connectRelay, wait * 1000); wait = Math.min(wait * 2, 60); });
  ws.on('error', (e) => log('helper connection error', e.message));
}

// ---- Self-update: every 15 minutes, fetch the latest bridge files from GitHub; if any changed, save them and restart ----
const SRC = 'https://raw.githubusercontent.com/hussam-2023/Home-Lights-app/main/bridge/';
async function selfUpdate() {
  try {
    let changed = [];
    const got = {};
    for (const f of ['bridge.js', 'tapo.js', 'scenes.js']) {
      const r = await fetch(SRC + f + '?t=' + Date.now(), { cache: 'no-store' });
      if (!r.ok) return;
      const txt = await r.text();
      if (txt.length < 500 || !/use strict/.test(txt)) return; // looks wrong; keep what we have
      got[f] = txt;
      let cur = ''; try { cur = fs.readFileSync(DIR + '/' + f, 'utf8'); } catch (e) {}
      if (cur !== txt) changed.push(f);
    }
    if (!changed.length) return;
    // syntax check before swapping in
    for (const f of changed) { try { new Function(got[f].replace(/^'use strict';/, '')); } catch (e) { log('update skipped,', f, 'has an error:', e.message); return; } }
    changed.forEach((f) => fs.writeFileSync(DIR + '/' + f, got[f]));
    log('updated', changed.join(', '), '- restarting');
    setTimeout(() => process.exit(0), 500);
  } catch (e) { log('update check failed:', e.message); }
}
setInterval(selfUpdate, 15 * 60 * 1000);
setTimeout(selfUpdate, 60 * 1000);

(async () => {
  for (const k of ['LEPRO_EMAIL', 'LEPRO_PASSWORD', 'WORKER_URL', 'APP_KEY']) if (!env[k]) { log('missing setting', k); process.exit(1); }
  log('settings: email', env.LEPRO_EMAIL.replace(/^(.{0,4}).*(@.*)$/, '$1***$2'), '(' + env.LEPRO_EMAIL.length + ' chars)', '| password length', env.LEPRO_PASSWORD.length, '| app key length', env.APP_KEY.length);
  connectRelay();
  if (env.TAPO_EMAIL && env.TAPO_PASSWORD) {
    tapo = makeTapo({ email: env.TAPO_EMAIL, password: env.TAPO_PASSWORD, dir: DIR, log });
    tapo.start().catch((e) => log('Tapo start failed:', e.message));
  }
  try { await startLepro(); }
  catch (e) { log('Lepro start failed:', e.message); setTimeout(() => process.exit(1), 30000); }
  setInterval(() => loadDevices().catch((e) => { log('refresh failed:', e.message); if (/401|token|-1/.test(e.message)) startLepro().catch((x) => log(x.message)); }), 30 * 60 * 1000);
})();
