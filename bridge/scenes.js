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

module.exports = function makeScenes({ dir, log, runDevice }) {
  const FILE = dir + '/scenes.json';
  let cfg = { scenes: [], schedules: [] }, ran = {};
  try { cfg = JSON.parse(fs.readFileSync(FILE, 'utf8')); } catch (e) {}
  const save = () => { try { fs.writeFileSync(FILE, JSON.stringify(cfg)); } catch (e) { log('scenes save failed', e.message); } };

  async function run(id, why) {
    const sc = id === 'alloff' ? { name: 'All off', actions: allOff() } : cfg.scenes.find((s) => s.id === id);
    if (!sc) throw new Error('Scene not found');
    let ok = 0, bad = 0;
    for (const a of sc.actions || []) {
      try { await runDevice(a); ok++; } catch (e) { bad++; log('scene', sc.name, a.dev, 'failed:', e.message); }
    }
    log('scene', JSON.stringify(sc.name), why || 'from app', '-', ok, 'ok', bad ? bad + ' failed' : '');
    return { ok: true, done: ok, failed: bad };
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
      if (t === now && ran[s.id] !== day) { ran[s.id] = day; run(s.scene, 'by schedule ' + t).catch((e) => log('schedule failed', e.message)); }
    }
  }
  setInterval(tick, 20 * 1000);

  function forApp() {
    const sun = sunTimes(new Date());
    return { scenes: cfg.scenes, schedules: cfg.schedules, sun: { sunrise: hm(sun.sunrise), sunset: hm(sun.sunset) },
      next: cfg.schedules.map((s) => ({ id: s.id, at: when(s, sun) })) };
  }
  function put(body) {
    if (!body || !Array.isArray(body.scenes) || !Array.isArray(body.schedules)) throw new Error('Bad scenes data');
    cfg = { scenes: body.scenes.slice(0, 50), schedules: body.schedules.slice(0, 50), allDevices: Array.isArray(body.allDevices) ? body.allDevices.slice(0, 200) : cfg.allDevices };
    save(); return forApp();
  }
  return { run, forApp, put, sunTimes };
};
