'use strict';
// Patrol grid coverage server: assigns patrol grid zones to members by GPS,
// tracks per-cell last-covered time, broadcasts coverage status only.
// No member positions ever leave this server.
const http = require('http');
const crypto = require('crypto');
const { WebSocketServer } = require('ws');

// Patrol area: Boro Park, Brooklyn (street-grid aligned rectangle).
const AREA = { minLat: 40.6195, maxLat: 40.6455, minLng: -74.0125, maxLng: -73.9780 };
const ROWS = 20, COLS = 20;
const COVER_GAP_MS = 45000;      // gap that ends one coverage "pass"
const ASSIGN_MIN_INTERVAL = 1500;

// Build the cells once.
const cells = [];
for (let r = 0; r < ROWS; r++) {
  for (let c = 0; c < COLS; c++) {
    const lat0 = AREA.minLat + (AREA.maxLat - AREA.minLat) * r / ROWS;
    const lat1 = AREA.minLat + (AREA.maxLat - AREA.minLat) * (r + 1) / ROWS;
    const lng0 = AREA.minLng + (AREA.maxLng - AREA.minLng) * c / COLS;
    const lng1 = AREA.minLng + (AREA.maxLng - AREA.minLng) * (c + 1) / COLS;
    cells.push({
      id: 'g' + r + '_' + c, r, c,
      lat0, lat1, lng0, lng1,
      clat: (lat0 + lat1) / 2, clng: (lng0 + lng1) / 2,
      path: [[lat0, lng0], [lat0, lng1], [lat1, lng1], [lat1, lng0]],
      lastAt: 0, coverStart: 0, dur: 0
    });
  }
}
const cellById = new Map(cells.map(x => [x.id, x]));

function cellAt(lat, lng) {
  if (lat < AREA.minLat || lat >= AREA.maxLat || lng < AREA.minLng || lng >= AREA.maxLng) return null;
  const r = Math.floor((lat - AREA.minLat) / (AREA.maxLat - AREA.minLat) * ROWS);
  const c = Math.floor((lng - AREA.minLng) / (AREA.maxLng - AREA.minLng) * COLS);
  return cells[r * COLS + c];
}

const members = new Map(); // id -> {id,name,pos,ws,zone:[cellIds]}
let lastAssign = 0;
let assignTimer = null;

function cleanName(s) {
  return String(s || '').replace(/[^\w .-]/g, '').trim().slice(0, 24) || ('Unit-' + crypto.randomBytes(2).toString('hex'));
}

// Balanced contiguous partition of cells across members, seeded near each member's position.
function assignZones() {
  const now = Date.now();
  const waitMs = ASSIGN_MIN_INTERVAL - (now - lastAssign);
  if (waitMs > 0) {
    if (!assignTimer) assignTimer = setTimeout(() => { assignTimer = null; assignZones(); }, waitMs + 50);
    return;
  }
  lastAssign = now;
  const ms = [...members.values()];
  const n = ms.length;
  if (!n) return;
  // seed cell per member: nearest cell to their position, else spread
  const seeds = [];
  const usedSeed = new Set();
  ms.forEach((m, i) => {
    let seed = null;
    if (m.pos) {
      let best = null, bd = 1e18;
      for (const cell of cells) {
        const d = (cell.clat - m.pos.lat) ** 2 + (cell.clng - m.pos.lng) ** 2;
        if (d < bd) { bd = d; best = cell; }
      }
      seed = best;
    } else {
      seed = cells[Math.floor(cells.length * (i + 0.5) / n)];
    }
    // de-dup seeds: if taken, nearest free cell
    if (usedSeed.has(seed.id)) {
      let best = null, bd = 1e18;
      for (const cell of cells) {
        if (usedSeed.has(cell.id)) continue;
        const d = (cell.clat - seed.clat) ** 2 + (cell.clng - seed.clng) ** 2;
        if (d < bd) { bd = d; best = cell; }
      }
      seed = best;
    }
    usedSeed.add(seed.id);
    seeds.push(seed);
  });
  // region growing: min-heap by zone size, BFS frontier
  const zoneOf = new Array(cells.length).fill(-1);
  const zones = ms.map(() => []);
  const frontier = ms.map(() => []);
  const heap = ms.map((m, i) => i); // candidate zone indexes, pick smallest size
  seeds.forEach((s, i) => { zoneOf[s.r * COLS + s.c] = i; zones[i].push(s.id); frontier[i].push(s); });
  const neighbors = cell => {
    const out = [];
    const idx = cell.r * COLS + cell.c;
    if (cell.r > 0) out.push(cells[idx - COLS]);
    if (cell.r < ROWS - 1) out.push(cells[idx + COLS]);
    if (cell.c > 0) out.push(cells[idx - 1]);
    if (cell.c < COLS - 1) out.push(cells[idx + 1]);
    return out;
  };
  let assigned = n;
  while (assigned < cells.length) {
    // pick smallest zone that still has frontier
    let zi = -1;
    for (const i of heap) {
      if (!frontier[i].length) continue;
      if (zi === -1 || zones[i].length < zones[zi].length) zi = i;
    }
    if (zi === -1) break;
    // grow one wave
    const next = [];
    let grew = false;
    for (const f of frontier[zi]) {
      for (const nb of neighbors(f)) {
        const idx = nb.r * COLS + nb.c;
        if (zoneOf[idx] === -1) {
          zoneOf[idx] = zi; zones[zi].push(nb.id); next.push(nb); assigned++; grew = true;
        }
      }
      if (grew && zones[zi].length > cells.length / n) break; // stay balanced-ish
    }
    frontier[zi] = next;
  }
  // any leftovers (unreachable): give to smallest zone
  for (let i = 0; i < cells.length; i++) {
    if (zoneOf[i] === -1) {
      let zi = 0;
      for (let j = 1; j < n; j++) if (zones[j].length < zones[zi].length) zi = j;
      zones[zi].push(cells[i].id);
    }
  }
  ms.forEach((m, i) => {
    const changed = JSON.stringify(m.zone) !== JSON.stringify(zones[i]);
    m.zone = zones[i];
    if (changed) sendZone(m);
  });
}

function zoneCentroid(zone) {
  let la = 0, ln = 0;
  zone.forEach(id => { const x = cellById.get(id); la += x.clat; ln += x.clng; });
  return { lat: la / zone.length, lng: ln / zone.length };
}

function sendZone(m) {
  if (m.ws.readyState !== 1) return;
  m.ws.send(JSON.stringify({ t: 'zone', cells: m.zone, centroid: zoneCentroid(m.zone) }));
}

function send(ws, obj) { if (ws.readyState === 1) ws.send(JSON.stringify(obj)); }

function coveragePayload() {
  const cov = {};
  for (const cell of cells) if (cell.lastAt) cov[cell.id] = { la: cell.lastAt, du: cell.dur };
  return cov;
}

function broadcast(obj) {
  const s = JSON.stringify(obj);
  for (const m of members.values()) if (m.ws.readyState === 1) m.ws.send(s);
}

function roster() {
  broadcast({ t: 'roster', names: [...members.values()].map(m => m.name) });
}

const server = http.createServer((req, res) => {
  res.writeHead(200, { 'content-type': 'text/plain' });
  res.end('patrol-grid ok ' + members.size + ' members\n');
});
const wss = new WebSocketServer({ server, maxPayload: 16 * 1024 });

wss.on('connection', ws => {
  let me = null;
  ws.on('message', raw => {
    let msg;
    try { msg = JSON.parse(raw); } catch { return; }
    if (!msg || typeof msg !== 'object') return;
    if (msg.t === 'join' && !me) {
      const id = crypto.randomBytes(8).toString('hex');
      me = { id, name: cleanName(msg.name), pos: null, ws, zone: [], lastMsg: Date.now() };
      // replace any older session using the same call sign (same device reconnecting)
      for (const other of members.values()) {
        if (other !== me && other.name === me.name) {
          try { other.ws.terminate(); } catch {}
          if (members.get(other.id) === other) members.delete(other.id);
        }
      }
      members.set(id, me);
      send(ws, {
        t: 'welcome', id, area: AREA,
        cells: cells.map(x => ({ id: x.id, path: x.path })),
        cov: coveragePayload(),
        yellowAfterSec: 180, staleAfterSec: 900
      });
      assignZones();
      roster();
    } else if (msg.t === 'ping' && me) {
      me.lastMsg = Date.now();
    } else if (msg.t === 'pos' && me) {
      me.lastMsg = Date.now();
      const lat = +msg.lat, lng = +msg.lng;
      if (!isFinite(lat) || !isFinite(lng)) return;
      const had = !!me.pos;
      me.pos = { lat, lng, ts: Date.now() };
      const now = Date.now();
      const cell = cellAt(lat, lng);
      if (cell) {
        if (!cell.lastAt || now - cell.lastAt > COVER_GAP_MS) cell.coverStart = now;
        cell.lastAt = now;
        cell.dur = now - cell.coverStart;
      }
      if (!had) assignZones(); // first fix: re-seed near real position
    }
  });
  ws.on('close', () => {
    if (me && members.get(me.id) === me) {
      members.delete(me.id);
      assignZones();
      roster();
    }
  });
  ws.on('error', () => {});
});

// coverage broadcast every 2s (timestamps only; clients compute colors)
setInterval(() => {
  if (members.size) broadcast({ t: 'cov', cov: coveragePayload(), now: Date.now() });
}, 2000);

// drop zombie sessions (no message of any kind for 75s)
setInterval(() => {
  const cut = Date.now() - 75000;
  let changed = false;
  for (const m of [...members.values()]) {
    if (m.lastMsg < cut) {
      try { m.ws.terminate(); } catch {}
      if (members.get(m.id) === m) { members.delete(m.id); changed = true; }
    }
  }
  if (changed) { assignZones(); roster(); }
}, 30000);

// drop stale members (no pos for 10 min) from zoning but keep session
setInterval(() => {
  const cut = Date.now() - 10 * 60 * 1000;
  let changed = false;
  for (const m of members.values()) {
    if (m.pos && m.pos.ts < cut) { m.pos = null; changed = true; }
  }
  if (changed) assignZones();
}, 60000);

const PORT = process.env.PORT || 10000;
server.listen(PORT, () => console.log('patrol-grid server on ' + PORT));
