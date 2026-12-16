// Tapo (TP-Link) cloud control for the Home Lights bridge.
// Signs in to the TP-Link cloud with the Tapo account and passes commands to the bulb through it,
// so no device at home is needed.
'use strict';
const https = require('https');
const tls = require('tls');
const fs = require('fs');
const crypto = require('crypto');

const START_HOST = 'https://n-wap-gw.tplinkcloud.com';
const APP = 'TP-Link_Tapo_iOS', APP_VER = '2.8.21';
// Public app keys the Tapo Android app uses to sign its requests (identify the app, not the user).
const AK = '4d11b6b9d5ea4d19a829adbb9714b057';
const SK = '6ed7d97f3e73467f8a5bab90b577ba4c';

module.exports = function makeTapo({ email, password, dir, log }) {
  const termId = (() => {
    const f = dir + '/tapo_term_id';
    if (!fs.existsSync(f)) fs.writeFileSync(f, crypto.randomUUID());
    return fs.readFileSync(f, 'utf8').trim();
  })();
  let ca = [...tls.rootCertificates];
  try { ca.push(fs.readFileSync(dir + '/tplink-ca.pem', 'utf8')); } catch (e) {}
  let host = START_HOST, token = null, devices = [];
  const state = {};

  function post(base, path, body, withToken) {
    const json = JSON.stringify(body);
    const md5 = crypto.createHash('md5').update(json).digest('base64');
    const nonce = crypto.randomUUID(), ts = '9999999999';
    const sig = crypto.createHmac('sha1', SK).update(md5 + '\n' + ts + '\n' + nonce + '\n' + path).digest('hex');
    const q = new URLSearchParams(withToken ? { token } : {});
    Object.entries({ termID: termId, appVer: APP_VER, locale: 'en_US', appName: APP, netType: 'wifi', model: 'iPhone10,5', termName: 'iPhone', termMeta: '3', brand: 'TPLINK', ospf: 'iOS 14.8' }).forEach(([k, v]) => q.set(k, v));
    const u = new URL(base.replace(/\/$/, '') + path + '?' + q);
    return new Promise((resolve, reject) => {
      const req = https.request(u, {
        method: 'POST', ca, timeout: 15000,
        headers: { 'Content-Type': 'application/json;UTF-8', Accept: '*/*', 'User-Agent': 'Tapo/' + APP_VER + ' (iPhone; iOS 14.8; Scale/3.00)', 'Content-MD5': md5,
          'X-Authorization': 'Timestamp=' + ts + ', Nonce=' + nonce + ', AccessKey=' + AK + ', Signature=' + sig, 'Content-Length': Buffer.byteLength(json) }
      }, (res) => {
        let buf = ''; res.on('data', (c) => { buf += c; });
        res.on('end', () => { try { resolve(JSON.parse(buf)); } catch (e) { reject(new Error('Tapo cloud answered ' + res.statusCode)); } });
      });
      req.on('timeout', () => req.destroy(new Error('Tapo cloud timed out')));
      req.on('error', (e) => reject(new Error('Tapo cloud: ' + e.message)));
      req.end(json);
    });
  }
  const check = (j, what) => { if (j.error_code !== 0) throw new Error('Tapo ' + what + ' -> ' + j.error_code + ' ' + (j.msg || '')); return j.result || {}; };

  async function login() {
    const st = check(await post(START_HOST, '/api/v2/account/getAccountStatusAndUrl', { appType: APP, cloudUserName: email }), 'account lookup');
    host = st.appServerUrl || START_HOST;
    const r = await post(START_HOST, '/api/v2/account/login', { appVersion: APP_VER, refreshTokenNeeded: true, platform: 'iOS 14.8', cloudPassword: password, terminalUUID: termId, cloudUserName: email, terminalName: 'Home Lights', terminalMeta: '3', appType: APP });
    if (r.error_code === -20677 || (r.result && (r.result.MFAProcessId || r.result.mfaProcessId))) throw new Error('Tapo account has two-step verification on; switch it off in the Tapo app to let the bridge sign in');
    const res = check(r, 'login'); token = res.token;
    log('logged in to Tapo at', host.replace(/^https:\/\//, ''));
  }
  const nameOf = (a) => { try { const s = Buffer.from(a, 'base64').toString('utf8'); if (s && /^[\x20-\x7e -￿]+$/.test(s) && Buffer.from(s).toString('base64').replace(/=+$/, '') === String(a).replace(/=+$/, '')) return s; } catch (e) {} return a; };
  const TYPES = ['SMART.TAPOBULB', 'SMART.TAPOPLUG', 'SMART.TAPOSWITCH', 'SMART.KASAPLUG', 'SMART.KASASWITCH', 'SMART.TAPOHUB', 'SMART.IPCAMERA', 'SMART.TAPOSENSOR'];
  let listHost = null;
  async function fetchList() {
    // Find which server answers the device list for this account (the login server does not always).
    const hosts = listHost ? [listHost] : [...new Set([host, host.replace('-wap-gw.', '-wap.'), host.replace('-wap-gw.tplinkcloud.com', '-wap.i.tplinkcloud.com'), START_HOST, 'https://n-wap-gw.tplinkcloud.com'])];
    let last = null;
    for (const h of hosts) {
      for (const [path, body] of [['/api/v2/common/getDeviceListByPage', { deviceTypeList: TYPES, index: 0, limit: 50 }], ['/', { method: 'getDeviceList' }]]) {
        let j; try { j = await post(h, path, body, true); } catch (e) { log('Tapo list', h.replace('https://', ''), path, '->', e.message); continue; }
        if (j.error_code === 0) { listHost = h; if (path !== '/' ) log('Tapo list from', h.replace('https://', '')); return j; }
        log('Tapo list', h.replace('https://', ''), path, '->', j.error_code, j.msg || '');
        last = j;
      }
    }
    return last || { error_code: -1, msg: 'no answer' };
  }
  async function loadDevices() {
    let j = await fetchList();
    const list = check(j, 'device list').deviceList || [];
    devices = list.filter((d) => /BULB|PLUG|LIGHT|SWITCH/i.test(d.deviceType || '') || /^(L|P|S|KL)\d/i.test(d.deviceModel || ''))
      .map((d) => ({ id: 'T:' + d.deviceId, deviceId: d.deviceId, name: nameOf(d.alias || d.deviceModel || 'Tapo'), url: d.appServerUrl || host, online: d.status === undefined ? 1 : d.status, model: d.deviceModel }));
    log('found', devices.length, 'Tapo devices', devices.map((d) => d.name + ' [' + d.model + ']').join(', '));
  }
  async function pass(dev, req) {
    const body = { requestData: req, deviceId: dev.deviceId };
    let j = await post(dev.url, '/api/v2/common/passthrough', body, true);
    if (j.error_code === -20651) { await login(); j = await post(dev.url, '/api/v2/common/passthrough', body, true); }
    const r = check(j, 'command');
    let data = r.responseData; if (typeof data === 'string') { try { data = JSON.parse(data); } catch (e) {} }
    if (data && data.error_code && data.error_code !== 0) throw new Error('Tapo bulb refused: ' + data.error_code);
    return data;
  }
  const TEMPS = { '#FFB45C': 2700, '#FFF1DC': 4000, '#DCEBFF': 6500 };
  function hexToHs(hex) {
    const n = parseInt(hex.slice(1), 16), r = (n >> 16) / 255, g = ((n >> 8) & 255) / 255, b = (n & 255) / 255;
    const max = Math.max(r, g, b), min = Math.min(r, g, b), d = max - min;
    let h = 0; if (d) h = max === r ? ((g - b) / d) % 6 : max === g ? (b - r) / d + 2 : (r - g) / d + 4;
    return { hue: Math.round((h * 60 + 360) % 360), saturation: Math.round(max ? d / max * 100 : 0) };
  }
  async function set(m) {
    const dev = devices.find((d) => d.id === m.id);
    if (!dev) throw new Error('Tapo device not found');
    const p = {};
    if (m.on === false) p.device_on = false;
    else {
      p.device_on = true;
      if (m.bri !== undefined) p.brightness = Math.max(1, Math.min(100, Math.round(m.bri)));
      if (m.color && TEMPS[m.color.toUpperCase()]) { p.color_temp = TEMPS[m.color.toUpperCase()]; }
      else if (m.color) Object.assign(p, hexToHs(m.color), { color_temp: 0 });
    }
    await pass(dev, { method: 'set_device_info', params: p });
    state[m.id] = Object.assign(state[m.id] || {}, p);
    return { ok: true, sent: p };
  }
  function list() {
    return devices.map((d) => { const s = state[d.id] || {}; return { id: d.id, name: d.name + ' (Tapo)', online: !!d.online, model: d.model, state: { on: s.device_on, bri: s.brightness } }; });
  }
  async function start() { await login(); await loadDevices(); setInterval(() => loadDevices().catch((e) => log('Tapo refresh failed:', e.message)), 30 * 60 * 1000); }
  return { start, set, list, has: (id) => String(id).startsWith('T:') };
};
