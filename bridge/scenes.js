// Scenes and schedules for the Home Lights bridge.
// Scenes are lists of device commands; schedules run a scene at a clock time or around sunset/sunrise,
// here on the server, so they work with the app closed.
'use strict';
const fs = require('fs');

const LAT = 47.37, LON = 8.54; // Zurich area; close enough for sunset times anywhere nearby
const TZ = 'Europe/Zurich';

// ---- sun position (standard astronomical formulas) ----
const RAD = Math.PI / 180, DAY = 864e5, J1970 = 2440588, J2000 = 2451545, J0 = 0.0009, TILT = RAD * 23.4397;
function sunTimes(date) {
  const lw = -LON * RAD, phi = LAT * RAD;
  const d = date.valueOf() / DAY - 0.5 + J1970 - J2000;
  const n = Math.round(d - J0 - lw / (2 * Math.PI));
  const ds = J0 + lw / (2 * Math.PI) + n;
  const M = RAD * (357.5291 + 0.98560028 * ds);
  const C = RAD * (1.9148 * Math.sin(M) + 0.02 * Math.sin(2 * M) + 0.0003 * Math.sin(3 * M));
  const L = M + C + RAD * 102.9372 + Math.PI;
  const dec = Math.asin(Math.sin(TILT) * Math.sin(L));
  const noon = J2000 + ds + 0.0053 * Math.sin(M) - 0.0069 * Math.sin(2 * L);
  const w = Math.acos((Math.sin(-0.833 * RAD) - Math.sin(phi) * Math.sin(dec)) / (Math.cos(phi) * Math.cos(dec)));
  const a = J0 + (w + lw) / (2 * Math.PI) + n;
  const set = J2000 + a + 0.0053 * Math.sin(M) - 0.0069 * Math.sin(2 * L);
  const rise = noon - (set - noon);
  const toDate = (j) => new Date((j + 0.5 - J1970) * DAY);
  return { sunrise: toDate(rise), sunset: toDate(set) };
}
const hm = (date) => date.toLocaleTimeString('en-GB', { timeZone: TZ, hour: '2-digit', minute: '2-digit', hour12: false });
const today = () => new Date().toLocaleDateString('sv-SE', { timeZone: TZ });
const weekday = () => ({ Sun: 0, Mon: 1, Tue: 2, Wed: 3, Thu: 4, Fri: 5, Sat: 6 })[new Date().toLocaleDateString('en-US', { timeZone: TZ, weekday: 'short' })];
const plus = (hhmm, min) => { const [h, m] = hhmm.split(':').map(Number); const t = ((h * 60 + m + min) % 1440 + 1440) % 1440; return String(Math.floor(t / 60)).padStart(2, '0') + ':' + String(t % 60).padStart(2, '0'); };

module.exports = function makeScenes({ dir, log, runDevice, listTuya }) {
  const FILE = dir + '/scenes.json';
  let cfg = { scenes: [], schedules: [], timers: [], away: { on: false, devs: [] } }, ran = {};
  try { cfg = Object.assign(cfg, JSON.parse(fs.readFileSync(FILE, 'utf8'))); } catch (e) {}
  cfg.timers = cfg.timers || []; cfg.away = cfg.away || { on: false, devs: [] };
  const save = () => { try { fs.writeFileSync(FILE, JSON.stringify(cfg)); } catch (e) { log('scenes save failed', e.message); } };

  async function run(id, why) {
    const sc = id === 'alloff' ? { name: 'All off', actions: allOff() } : cfg.scenes.find((s) => s.id === id);
    if (!sc) throw new Error('Scene not found');
    if (fx) startFx(null); // a scene or All off ends any running effect
    let ok = 0, bad = 0;
    for (const a of sc.actions || []) {
      try { await runDevice(a); ok++; } catch (e) { bad++; log('scene', sc.name, a.dev, 'failed:', e.message); }
    }
    log('scene', JSON.stringify(sc.name), why || 'from app', '-', ok, 'ok', bad ? bad + ' failed' : '');
    return { ok: true, done: ok, failed: bad };
  }
  // Wake-up style: switch on at 1% and raise brightness every minute until the scene's level is reached.
  async function runFade(id, minutes, why) {
    const sc = cfg.scenes.find((s) => s.id === id); if (!sc) return;
    const acts = sc.actions || [], steps = Math.max(1, Math.min(60, Math.round(minutes)));
    log('fade', JSON.stringify(sc.name), 'over', steps, 'min', why || '');
    for (let i = 1; i <= steps; i++) {
      for (const a of acts) {
        if (!a.on) { if (i === 1) await runDevice(a).catch(() => {}); continue; }
        const target = a.bri || 100, b = Math.max(1, Math.round(target * i / steps));
        await runDevice(Object.assign({}, a, { bri: b, color: i === 1 || i === steps ? a.color : undefined })).catch(() => {});
      }
      if (i < steps) await new Promise((r) => setTimeout(r, 60 * 1000));
    }
  }
  function allOff() {
    // every device that appears in any scene, switched off
    const seen = new Set(); const out = [];
    cfg.scenes.forEach((s) => (s.actions || []).forEach((a) => { if (!seen.has(a.dev)) { seen.add(a.dev); out.push({ dev: a.dev, on: false }); } }));
    (cfg.allDevices || []).forEach((dev) => { if (!seen.has(dev)) { seen.add(dev); out.push({ dev, on: false }); } });
    return out;
  }
  function when(s, sun) {
    if (s.at === 'sunset') return plus(hm(sun.sunset), +s.offset || 0);
    if (s.at === 'sunrise') return plus(hm(sun.sunrise), +s.offset || 0);
    return s.time;
  }
  function tick() {
    const sun = sunTimes(new Date()), now = hm(new Date()), day = today(), wd = weekday();
    for (const s of cfg.schedules) {
      if (!s.on || (s.days && s.days.length && !s.days.includes(wd))) continue;
      const t = when(s, sun);
      if (t === now && ran[s.id] !== day) {
        ran[s.id] = day;
        if (s.fade > 0 && s.scene !== 'alloff') runFade(s.scene, s.fade, 'by schedule ' + t).catch((e) => log('fade failed', e.message));
        else run(s.scene, 'by schedule ' + t).catch((e) => log('schedule failed', e.message));
      }
    }
    // one-off timers ("room off in 30 minutes")
    const due = cfg.timers.filter((x) => x.at <= Date.now());
    if (due.length) {
      cfg.timers = cfg.timers.filter((x) => x.at > Date.now()); save();
      due.forEach(async (x) => { for (const a of x.actions || []) await runDevice(a).catch((e) => log('timer', x.label, a.dev, e.message)); log('timer done:', x.label); });
    }
    awayTick(sun);
    duskTick().catch((e) => log('dusk check failed', e.message));
  }
  // Dusk rules: from 16:00, when a room's Tuya light sensor says it is dark, light that room once per day.
  // living room -> the Evening scene; bedroom -> the lights of the "Bedroom off" scene, switched on warm at 50%.
  const DUSK = [
    { id: 'living', sensor: /living|wohn/i, scene: /^evening$/i },
    { id: 'bedroom', sensor: /bed|schlaf/i, fromOff: /bedroom off/i, bri: 50, color: '#FFB45C' },
  ];
  let duskLast = 0; const duskRan = cfg.duskRan || { bedroom: today() }; // (first start after this update: the bedroom already ran today) // saved, so a server restart can't make it fire twice in one evening
  async function duskTick() {
    const D = Object.assign({ on: true, from: '16:00', until: '18:00', lux: 50 }, cfg.dusk || {});
    const now = hm(new Date()), day = today();
    if (!D.on || !listTuya || now < D.from || now >= D.until) return;
    if (DUSK.every((r) => duskRan[r.id] === day)) return;
    if (Date.now() - duskLast < 3 * 60 * 1000) return;
    duskLast = Date.now();
    // light sensors only: a Tuya lamp also has bright_value_v2 (its brightness), so anything with an on/off switch is left out
    const sens = (await listTuya()).filter((d) => {
      const codes = (d.status || []).map((x) => x.code);
      if (codes.some((c) => /^switch/.test(c))) return false;
      return d.category === 'ldcg' || codes.some((c) => /^bright_value$|illuminance/.test(c));
    });
    if (!sens.length) { if (!duskTick.warned) { duskTick.warned = true; log('dusk: no light sensor visible yet (is Smart Life linked?)'); } return; }
    for (const r of DUSK) {
      if (duskRan[r.id] === day) continue;
      // by name; the living room also takes any sensor that no other room claims by name
      const sen = sens.find((d) => r.sensor.test(d.name || '')) || (r.id === 'living' ? sens.find((d) => !DUSK.some((o) => o.id !== 'living' && o.sensor.test(d.name || ''))) : null);
      if (!sen) continue;
      const st = {}; (sen.status || []).forEach((x) => { st[x.code] = x.value; });
      // the light level can come under different names depending on the sensor model
      let lux = null, luxKey = '';
      for (const k of ['bright_value', 'illuminance_value', 'illuminance', 'lux']) if (st[k] != null && !isNaN(+st[k])) { lux = +st[k]; luxKey = k; break; }
      if (lux == null) { const k = Object.keys(st).find((c) => /bright|lux|illum/i.test(c) && !/state|sensitiv|interval|report|min|max/i.test(c) && !isNaN(+st[c])); if (k) { lux = +st[k]; luxKey = k; } }
      const bs = st.bright_state || st.illuminance_state;
      const dark = lux != null ? lux < D.lux : bs === 'low';
      log('dusk:', r.id, '-', sen.name, 'lux', lux, bs || '', dark ? '-> dark' : '', '(' + (luxKey || 'none') + ', updated ' + (sen.updated ? new Date(sen.updated * (sen.updated < 1e12 ? 1000 : 1)).toLocaleTimeString('en-GB', { timeZone: TZ, hour: '2-digit', minute: '2-digit' }) : '?') + ')', lux == null ? '| reports: ' + JSON.stringify(st).slice(0, 160) : '');
      if (!dark) continue;
      const why = 'because it got dark (' + (lux != null ? lux + ' lux' : st.bright_state) + ')';
      if (r.scene) {
        const sc = cfg.scenes.find((x) => r.scene.test(x.name)) || cfg.scenes.find((x) => /evening/i.test(x.name));
        if (!sc) { log('dusk:', r.id, 'no Evening scene found'); continue; }
        { duskRan[r.id] = day; cfg.duskRan = duskRan; save(); } await run(sc.id, why);
      } else {
        const off = cfg.scenes.find((x) => r.fromOff.test(x.name));
        if (!off) { log('dusk:', r.id, 'no "Bedroom off" scene to take the lights from'); continue; }
        let ok = 0;
        for (const a of off.actions || []) { try { await runDevice({ dev: a.dev, on: true, bri: r.bri, color: r.color }); ok++; } catch (e) { log('dusk', r.id, a.dev, e.message); } }
        if (ok) { duskRan[r.id] = day; cfg.duskRan = duskRan; save(); } // if no light answered, try again at the next check
        log('dusk:', r.id, 'lights on', why, '-', ok, 'ok');
      }
    }
  }
  // Away mode: between sunset and 23:30, lights in the chosen list go on and off at random, like someone is home.
  const awayNext = {};
  function awayTick(sun) {
    const A = cfg.away; if (!A || !A.on || !A.devs || !A.devs.length) return;
    const now = hm(new Date()), start = hm(sun.sunset), end = A.end || '23:30';
    const inWindow = now >= start && now < end, nowMs = Date.now();
    if (!inWindow) {
      if (awayNext._lit) { awayNext._lit = false; A.devs.forEach((dev) => runDevice({ dev, on: false }).catch(() => {})); log('away: evening over, lights off'); }
      return;
    }
    awayNext._lit = true;
    A.devs.forEach((dev) => {
      const n = awayNext[dev];
      if (!n || nowMs >= n.at) {
        const on = n ? !n.on : Math.random() < 0.6;
        awayNext[dev] = { on, at: nowMs + (on ? 25 + Math.random() * 70 : 10 + Math.random() * 40) * 60 * 1000 };
        runDevice(on ? { dev, on: true, bri: 60, color: '#FFB45C' } : { dev, on: false }).catch(() => {});
      }
    });
  }
  setInterval(tick, 20 * 1000);

  function forApp() {
    const sun = sunTimes(new Date());
    return { scenes: cfg.scenes, schedules: cfg.schedules, timers: cfg.timers.map((x) => ({ id: x.id, label: x.label, at: x.at })), away: cfg.away, dusk: cfg.dusk || null, effect: cfg.effect ? cfg.effect.name : null, sun: { sunrise: hm(sun.sunrise), sunset: hm(sun.sunset) },
      next: cfg.schedules.map((s) => ({ id: s.id, at: when(s, sun) })) };
  }
  function put(body) {
    if (!body || !Array.isArray(body.scenes) || !Array.isArray(body.schedules)) throw new Error('Bad scenes data');
    cfg = Object.assign(cfg, { scenes: body.scenes.slice(0, 50), schedules: body.schedules.slice(0, 50), allDevices: Array.isArray(body.allDevices) ? body.allDevices.slice(0, 200) : cfg.allDevices });
    if (body.dusk && typeof body.dusk === 'object') cfg.dusk = { on: !!body.dusk.on, from: body.dusk.from || '16:00', until: body.dusk.until || '18:00', lux: +body.dusk.lux || 50, scene: body.dusk.scene || null };
    if (body.away && typeof body.away === 'object') cfg.away = { on: !!body.away.on, devs: (body.away.devs || []).slice(0, 60), end: body.away.end };
    save(); return forApp();
  }
  // Light effects that keep running on the server: christmas, candle, rainbow
  let fx = null;
  const FX = {
    christmas: { every: 30, step: (i, k) => ({ on: true, bri: 70, color: ['#FF3B30', '#2ECC71', '#FFB45C'][(i + k) % 3] }) },
    candle: { every: 5, step: () => ({ on: true, bri: 18 + Math.round(Math.random() * 22), color: '#FFB45C' }) },
    rainbow: { every: 12, step: (i, k) => { const h = ((i * 20 + k * 60) % 360) / 60, x = 1 - Math.abs(h % 2 - 1), c = [[1, x, 0], [x, 1, 0], [0, 1, x], [0, x, 1], [x, 0, 1], [1, 0, x]][Math.floor(h) % 6]; return { on: true, bri: 70, color: '#' + c.map((v) => Math.round(v * 255).toString(16).padStart(2, '0')).join('').toUpperCase() }; } }
  };
  function startFx(name, devs) {
    if (fx) { clearInterval(fx.t); fx = null; }
    cfg.effect = null;
    if (!FX[name] || !devs || !devs.length) { save(); return; }
    const def = FX[name]; let i = 0;
    const go = () => { devs.forEach((dev, k) => { if (name === 'candle' && dev.indexOf('L:T:') === 0) return; runDevice(Object.assign({ dev }, def.step(i, k))).catch(() => {}); }); i++; };
    go(); fx = { name, t: setInterval(go, def.every * 1000) };
    cfg.effect = { name, devs }; save(); log('effect', name, 'on', devs.length, 'lights');
  }
  if (cfg.effect && cfg.effect.name) setTimeout(() => startFx(cfg.effect.name, cfg.effect.devs), 15000);
  function effect(m) { const b = m.body || {}; startFx(b.name, (b.devs || []).slice(0, 30)); return forApp(); }
  function timer(m) {
    if (m.arg) { cfg.timers = cfg.timers.filter((x) => x.id !== m.arg); save(); return forApp(); }
    const b = m.body || {}, min = Math.max(1, Math.min(600, +b.minutes || 30));
    cfg.timers = cfg.timers.filter((x) => x.label !== b.label); // one timer per thing
    cfg.timers.push({ id: 't' + Date.now().toString(36), label: String(b.label || 'Timer').slice(0, 60), at: Date.now() + min * 60000, actions: (b.actions || []).slice(0, 60) });
    save(); return forApp();
  }
  return { run, forApp, put, sunTimes, timer, effect };
};
