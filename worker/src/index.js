// Home Lights helper: keeps the Tuya secret off the phone and signs Tuya cloud requests.
const enc = new TextEncoder();
const hex = (buf) => [...new Uint8Array(buf)].map((b) => b.toString(16).padStart(2, '0')).join('');
const sha256 = async (s) => hex(await crypto.subtle.digest('SHA-256', enc.encode(s)));
async function hmac(secret, msg) {
  const key = await crypto.subtle.importKey('raw', enc.encode(secret), { name: 'HMAC', hash: 'SHA-256' }, false, ['sign']);
  return hex(await crypto.subtle.sign('HMAC', key, enc.encode(msg))).toUpperCase();
}

let token = null, tokenExp = 0;
const fnCache = new Map();

async function tuya(env, method, path, body, useToken = true) {
  if (useToken && (!token || Date.now() > tokenExp)) {
    const j = await tuya(env, 'GET', '/v1.0/token?grant_type=1', null, false);
    token = j.result.access_token; tokenExp = Date.now() + (j.result.expire_time - 60) * 1000;
  }
  const t = String(Date.now()), nonce = crypto.randomUUID().replace(/-/g, '');
  const bodyStr = body ? JSON.stringify(body) : '';
  const stringToSign = [method, await sha256(bodyStr), '', path].join('\n');
  const sign = await hmac(env.TUYA_SECRET, env.TUYA_ID + (useToken ? token : '') + t + nonce + stringToSign);
  const headers = { client_id: env.TUYA_ID, sign, t, nonce, sign_method: 'HMAC-SHA256', 'Content-Type': 'application/json' };
  if (useToken) headers.access_token = token;
  const r = await fetch(env.TUYA_HOST + path, { method, headers, body: bodyStr || undefined });
  const j = await r.json();
  if (!j.success) {
    if (useToken && (j.code === 1010 || j.code === 1011)) { token = null; return tuya(env, method, path, body, true); }
    throw new Error('Tuya ' + j.code + ': ' + j.msg);
  }
  return j;
}

async function functions(env, id) {
  if (!fnCache.has(id)) {
    const fns = {};
    try { const j = await tuya(env, 'GET', '/v1.0/devices/' + id + '/functions'); (j.result.functions || []).forEach((f) => { fns[f.code] = f; }); } catch (e) {}
    if (!Object.keys(fns).length) {
      const st = await tuya(env, 'GET', '/v1.0/devices/' + id + '/status');
      (st.result || []).forEach((x) => { fns[x.code] = { code: x.code, value: x.value }; });
    }
    if (Object.keys(fns).length) fnCache.set(id, fns); else return {};
  }
  return fnCache.get(id);
}
const pick = (fns, codes) => codes.find((c) => fns[c]);
function hexToHsv(h) {
  const n = parseInt(h.slice(1), 16), r = (n >> 16) / 255, g = ((n >> 8) & 255) / 255, b = (n & 255) / 255;
  const max = Math.max(r, g, b), min = Math.min(r, g, b), d = max - min;
  let hue = 0;
  if (d) hue = max === r ? ((g - b) / d) % 6 : max === g ? (b - r) / d + 2 : (r - g) / d + 4;
  return { h: Math.round((hue * 60 + 360) % 360), s: max ? d / max : 0 };
}
const WHITES = { '#FFB45C': 0, '#FFF1DC': 500, '#DCEBFF': 1000 };

async function setLight(env, id, want) {
  const fns = await functions(env, id), cmds = [];
  const sw = pick(fns, ['switch_led', 'switch_1', 'switch']);
  if (want.on !== undefined && sw) cmds.push({ code: sw, value: !!want.on });
  if (want.on !== false) {
    const briCode = pick(fns, ['bright_value_v2', 'bright_value']);
    const v2 = briCode === 'bright_value_v2';
    const scale = (pct) => Math.round(v2 ? 10 + pct / 100 * 990 : 25 + pct / 100 * 230);
    if (want.color && WHITES[want.color.toUpperCase()] !== undefined) {
      if (fns.work_mode) cmds.push({ code: 'work_mode', value: 'white' });
      const tc = pick(fns, ['temp_value_v2', 'temp_value']);
      if (tc) cmds.push({ code: tc, value: Math.round(WHITES[want.color.toUpperCase()] * (tc === 'temp_value_v2' ? 1 : 0.255)) });
      if (want.bri !== undefined && briCode) cmds.push({ code: briCode, value: scale(want.bri) });
    } else if (want.color) {
      const cc = pick(fns, ['colour_data_v2', 'colour_data']);
      if (cc) {
        const { h, s } = hexToHsv(want.color), bri = want.bri === undefined ? 100 : want.bri;
        if (fns.work_mode) cmds.push({ code: 'work_mode', value: 'colour' });
        cmds.push({ code: cc, value: cc === 'colour_data_v2' ? { h, s: Math.round(s * 1000), v: Math.round(10 + bri / 100 * 990) } : { h, s: Math.round(s * 255), v: Math.round(25 + bri / 100 * 230) } });
      }
    } else if (want.bri !== undefined && briCode) cmds.push({ code: briCode, value: scale(want.bri) });
  }
  if (!cmds.length) throw new Error('No known controls on this device. Its codes: ' + (Object.keys(fns).join(', ') || 'none'));
  const r = await tuya(env, 'POST', '/v1.0/devices/' + id + '/commands', { commands: cmds });
  if (r.result === false) throw new Error('Tuya did not accept: ' + JSON.stringify(cmds));
  return { ok: true, sent: cmds };
}

// Keeps the Lepro bridge's WebSocket and passes app requests to it.
export class Bridge {
  constructor(ctx, env) {
    this.ctx = ctx; this.env = env; this.pending = new Map();
    ctx.setWebSocketAutoResponse(new WebSocketRequestResponsePair('ping', 'pong'));
  }
  async fetch(req) {
    const url = new URL(req.url);
    if (url.pathname === '/bridge') {
      if (req.headers.get('Upgrade') !== 'websocket') return new Response('Expected WebSocket', { status: 426 });
      this.ctx.getWebSockets().forEach((w) => { try { w.close(1012, 'replaced'); } catch (e) {} });
      const pair = new WebSocketPair();
      this.ctx.acceptWebSocket(pair[1]);
      return new Response(null, { status: 101, webSocket: pair[0] });
    }
    // shared app settings (bulb links, wattages...) live here in the helper's own storage, so they work even while the server restarts
    if (url.pathname === '/lepro/prefs') {
      const KEYS = ['tuya_map', 'watts', 'price', 'plnames', 'favs'];
      const cur = (await this.ctx.storage.get('prefs')) || {};
      if (req.method === 'POST') {
        const body = await req.json().catch(() => ({}));
        for (const k of KEYS) if (body && body[k] != null) cur[k] = body[k];
        await this.ctx.storage.put('prefs', cur);
        return Response.json({ ok: true });
      }
      return Response.json({ prefs: cur });
    }
    const ws = this.ctx.getWebSockets()[0];
    if (!ws) return Response.json({ error: 'Lepro bridge is offline' }, { status: 503 });
    const rid = crypto.randomUUID();
    const body = req.method === 'POST' ? await req.json() : null;
    const parts = url.pathname.split('/').filter(Boolean);
    const msg = parts[1] === 'devices' ? (parts.length === 3 ? Object.assign({ op: 'set', id: decodeURIComponent(parts[2]) }, body) : { op: 'devices' })
      : { op: parts[1], arg: parts[2] && decodeURIComponent(parts[2]), method: req.method, body };
    msg.rid = rid;
    const answer = new Promise((resolve) => {
      this.pending.set(rid, resolve);
      setTimeout(() => { if (this.pending.delete(rid)) resolve({ error: 'Lepro bridge did not answer in time' }); }, msg.op === 'run' ? 25000 : 9000);
    });
    ws.send(JSON.stringify(msg));
    const r = await answer;
    return Response.json(r, { status: r.error ? 502 : 200 });
  }
  async webSocketMessage(ws, data) {
    let m; try { m = JSON.parse(data); } catch (e) { return; }
    const resolve = m.rid && this.pending.get(m.rid);
    if (resolve) { this.pending.delete(m.rid); delete m.rid; resolve(m); }
  }
  async webSocketClose(ws, code) { try { ws.close(code, 'closed'); } catch (e) {} }
}

export default {
  async fetch(req, env) {
    const cors = { 'Access-Control-Allow-Origin': env.APP_ORIGIN, 'Access-Control-Allow-Headers': 'content-type, x-app-key', 'Access-Control-Allow-Methods': 'GET, POST, OPTIONS', 'Vary': 'Origin' };
    const out = (data, status = 200) => new Response(JSON.stringify(data), { status, headers: Object.assign({ 'Content-Type': 'application/json' }, cors) });
    if (req.method === 'OPTIONS') return new Response(null, { headers: cors });
    if (!env.APP_KEY || req.headers.get('x-app-key') !== env.APP_KEY) return out({ error: 'Wrong or missing app key' }, 401);
    const url = new URL(req.url), parts = url.pathname.split('/').filter(Boolean);
    if (parts[0] === 'bridge' || parts[0] === 'lepro') {
      const stub = env.BRIDGE.get(env.BRIDGE.idFromName('lepro'));
      const r = await stub.fetch(req);
      if (parts[0] === 'bridge') return r;
      return new Response(r.body, { status: r.status, headers: Object.assign({ 'Content-Type': 'application/json' }, cors) });
    }
    if (!env.TUYA_SECRET || !env.TUYA_UID) return out({ error: 'TUYA_SECRET or TUYA_UID is not set in Cloudflare' }, 500);
    try {
      if (req.method === 'GET' && parts[0] === 'devices' && parts.length === 1) {
        // Devices of every linked app account (Tuya app and Smart Life), plus the main TUYA_UID as before.
        const all = new Map();
        for (const uid of String(env.TUYA_UID).split(',').map((x) => x.trim()).filter(Boolean)) {
          const j = await tuya(env, 'GET', '/v1.0/users/' + uid + '/devices');
          (j.result || []).forEach((d) => all.set(d.id, d));
        }
        try {
          let key = '';
          for (let page = 0; page < 5; page++) {
            const j = await tuya(env, 'GET', '/v1.0/iot-01/associated-users/devices?' + (key ? 'last_row_key=' + encodeURIComponent(key) + '&' : '') + 'size=100');
            const r = j.result || {};
            (r.devices || []).forEach((d) => { if (!all.has(d.id)) all.set(d.id, d); });
            if (!r.has_more || !r.last_row_key) break;
            key = r.last_row_key;
          }
        } catch (e) {}
        return out([...all.values()].map((d) => ({ id: d.id, name: d.name, online: d.online, category: d.category, status: d.status, updated: d.update_time, product: d.product_name, icon: d.icon })));
      }
      if (req.method === 'POST' && parts[0] === 'devices' && parts.length === 2) {
        return out(await setLight(env, parts[1], await req.json()));
      }
      return out({ error: 'Not found' }, 404);
    } catch (e) {
      return out({ error: String(e.message || e) }, 502);
    }
  }
};
