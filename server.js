import http from 'node:http';
import net from 'node:net';
import { readFileSync } from 'node:fs';
import { WebSocketServer } from 'ws';
import ct from 'countries-and-timezones';
import geoip from 'geoip-country';

const PORT = process.env.PORT || 3000;
const GRACE_MS = 180_000;
const BEAT_MS = 20_000;
const HELLO_MS = 10_000;
const LOG_MAX = 1000;
const TEXT_MAX = 1000;
const BURST = 30;
const REFILL_MS = 250;
const BLOCKED = new Set(['IN']);

const asset = (name, type) => ({
  body: readFileSync(new URL(`./public/${name}`, import.meta.url)),
  type,
});

const assets = {
  '/': asset('index.html', 'text/html; charset=utf-8'),
  '/style.css': asset('style.css', 'text/css; charset=utf-8'),
  '/chat.js': asset('chat.js', 'text/javascript; charset=utf-8'),
};

const sessions = new Map();
const waiting = new Set();

function lookup(ip) {
  if (!net.isIP(ip) || ip.includes('%')) return null;
  try {
    return geoip.lookup(ip)?.country || null;
  } catch {
    return null;
  }
}

function zone(tz) {
  if (typeof tz !== 'string' || !tz || tz.length > 64) return null;
  try {
    const name = new Intl.DateTimeFormat('en', { timeZone: tz }).resolvedOptions().timeZone;
    return ct.getTimezone(name) || ct.getTimezone(tz) || null;
  } catch {
    return null;
  }
}

function zoneCountry(tz) {
  return zone(tz)?.countries[0] || null;
}

function addresses(req) {
  const h = req.headers;
  const real = typeof h['x-real-ip'] === 'string' ? h['x-real-ip'].trim() : '';
  if (net.isIP(real)) return [real];
  return `${h['x-forwarded-for'] || ''},${req.socket.remoteAddress || ''}`.split(',').map((ip) => ip.trim());
}

function countries(req) {
  return addresses(req).map(lookup).filter(Boolean);
}

function unsure(country, tz) {
  if (!country) return false;
  const z = zone(tz);
  if (!z) return true;
  if (!z.countries.length || z.name === 'Atlantic/Reykjavik') return false;
  if (z.countries.includes(country)) return false;
  const local = (ct.getTimezonesForCountry(country) || []).flatMap((t) => [t.utcOffset, t.dstOffset]);
  return !local.includes(z.utcOffset) && !local.includes(z.dstOffset);
}

function blocked(req, tz) {
  return countries(req).some((c) => BLOCKED.has(c)) || BLOCKED.has(zoneCountry(tz));
}

function emit(s, ev) {
  if (s.ws) s.ws.send(JSON.stringify(ev));
}

function push(s, ev) {
  ev.s = ++s.seq;
  ev.e = s.lastN;
  s.log.push(ev);
  if (s.log.length > LOG_MAX) s.log.shift();
  emit(s, ev);
}

function trim(s, seen) {
  if (Number.isInteger(seen)) s.log = s.log.filter((ev) => ev.s > seen);
}

function unpair(s) {
  const peer = s.peer;
  waiting.delete(s);
  s.peer = null;
  if (!peer) return;
  peer.peer = null;
  push(peer, { t: 'ended' });
}

function pair(a) {
  if (!a.ws) return;
  for (const b of waiting) {
    if (b === a || !b.ws) continue;
    waiting.delete(a);
    waiting.delete(b);
    a.peer = b;
    b.peer = a;
    push(a, { t: 'matched', country: b.country, unsure: b.unsure });
    push(b, { t: 'matched', country: a.country, unsure: a.unsure });
    return;
  }
}

function allow(s) {
  const now = Date.now();
  s.tokens = Math.min(BURST, s.tokens + (now - s.refilled) / REFILL_MS);
  s.refilled = now;
  if (s.tokens < 1) return false;
  s.tokens -= 1;
  return true;
}

function command(s, m) {
  if (!Number.isInteger(m.n)) return;
  if (m.n > s.lastN) {
    s.lastN = m.n;
    if (m.t === 'find') {
      unpair(s);
      waiting.add(s);
      pair(s);
    } else if (m.t === 'leave') {
      unpair(s);
    } else if (s.peer && typeof m.text === 'string' && allow(s)) {
      const text = m.text.slice(0, TEXT_MAX).trim();
      if (text) push(s.peer, { t: 'msg', text });
    }
  }
  emit(s, { t: 'ack', n: m.n, online: m.t === 'msg' ? undefined : online() });
}

function handle(s, m) {
  s.alive = true;
  s.fresh = false;
  switch (m.t) {
    case 'seen':
      trim(s, m.s);
      break;
    case 'typing':
      if (s.peer) emit(s.peer, { t: 'typing', on: m.on !== false });
      break;
    case 'hidden':
      s.hidden = m.on === true;
      emit(s, { t: 'online', online: online() });
      break;
    case 'find':
    case 'leave':
    case 'msg':
      command(s, m);
      break;
  }
}

function present(s) {
  return !!s.ws && (!s.hidden || !!s.peer || waiting.has(s));
}

function online() {
  let n = 0;
  for (const s of sessions.values()) if (present(s)) n += 1;
  return n;
}

function attach(ws, req, m) {
  let s = sessions.get(m.id);
  if (!s) {
    s = {
      id: m.id,
      fresh: true,
      ws: null,
      hidden: false,
      country: null,
      unsure: false,
      peer: null,
      seq: 0,
      lastN: 0,
      log: [],
      expiry: null,
      alive: true,
      tokens: BURST,
      refilled: Date.now(),
    };
    sessions.set(s.id, s);
  }
  if (s.ws) s.ws.terminate();
  clearTimeout(s.expiry);
  s.ws = ws;
  s.alive = true;
  s.hidden = m.hidden === true;
  const here = countries(req)[0] || null;
  s.country = here || zoneCountry(m.tz) || s.country;
  s.unsure = unsure(here, m.tz);
  trim(s, m.seen);
  for (const ev of s.log) emit(s, ev);
  emit(s, {
    t: 'ready',
    fresh: s.fresh,
    n: s.lastN,
    away: !!s.peer && !s.peer.ws,
    online: online(),
  });
  if (s.peer) emit(s.peer, { t: 'away', on: false });
  if (waiting.has(s)) pair(s);
  return s;
}

function detach(s) {
  s.ws = null;
  if (s.peer) emit(s.peer, { t: 'away', on: true });
  s.expiry = setTimeout(() => drop(s), GRACE_MS);
}

function drop(s) {
  clearTimeout(s.expiry);
  const ws = s.ws;
  s.ws = null;
  if (ws) ws.terminate();
  unpair(s);
  sessions.delete(s.id);
}

const server = http.createServer((req, res) => {
  if (blocked(req)) {
    res.writeHead(451, { 'Content-Type': 'text/plain; charset=utf-8' }).end('Not available in your region.');
    return;
  }
  if (req.method === 'POST' && req.url === '/leave') {
    let body = '';
    req.on('data', (chunk) => {
      body += chunk;
      if (body.length > 64) req.destroy();
    });
    req.on('end', () => {
      const s = sessions.get(body);
      if (s) drop(s);
      res.writeHead(204).end();
    });
    return;
  }
  const a = assets[req.url.split('?')[0]];
  if (!a || (req.method !== 'GET' && req.method !== 'HEAD')) {
    res.writeHead(404).end();
    return;
  }
  res.writeHead(200, {
    'Content-Type': a.type,
    'Cache-Control': 'no-cache',
    'X-Content-Type-Options': 'nosniff',
  });
  res.end(a.body);
});

const wss = new WebSocketServer({
  server,
  path: '/ws',
  maxPayload: 16 * 1024,
  perMessageDeflate: false,
});

wss.on('connection', (ws, req) => {
  let s = null;
  const hello = setTimeout(() => ws.terminate(), HELLO_MS);

  ws.on('message', (data) => {
    try {
      const m = JSON.parse(data);
      if (s) {
        if (s.ws === ws) handle(s, m);
        return;
      }
      if (m.t !== 'hello' || typeof m.id !== 'string' || !/^[a-f0-9]{32}$/.test(m.id)) {
        ws.terminate();
        return;
      }
      clearTimeout(hello);
      if (blocked(req, m.tz)) {
        const old = sessions.get(m.id);
        if (old) drop(old);
        ws.send(JSON.stringify({ t: 'blocked' }));
        ws.close();
        return;
      }
      s = attach(ws, req, m);
    } catch {
      ws.terminate();
    }
  });

  ws.on('close', () => {
    clearTimeout(hello);
    if (s && s.ws === ws) detach(s);
  });

  ws.on('error', () => ws.terminate());
});

setInterval(() => {
  const live = [];
  for (const s of sessions.values()) {
    if (!s.ws) continue;
    if (s.alive) live.push(s);
    else s.ws.terminate();
  }
  const n = live.filter(present).length;
  for (const s of live) {
    s.alive = false;
    emit(s, { t: 'beat', online: n });
  }
}, BEAT_MS);

server.listen(PORT, () => {
  console.log(`listening on http://localhost:${PORT}`);
});
