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

// Balanced partition of the area into straight-edged rectangular blocks
// (recursive bisection), each block assigned to the nearest member.
function partitionRects(n) {
  function split(rect, k) {
    if (k === 1) return [rect];
    const rows = rect.r1 - rect.r0 + 1, cols = rect.c1 - rect.c0 + 1;
    const k1 = Math.floor(k / 2), k2 = k - k1;
    if (rows >= cols) {
      const cut = rect.r0 + Math.max(1, Math.round(rows * k1 / k)) - 1;
      const a = { r0: rect.r0, r1: Math.min(cut, rect.r1 - 1), c0: rect.c0, c1: rect.c1 };
      const b = { r0: a.r1 + 1, r1: rect.r1, c0: rect.c0, c1: rect.c1 };
      return split(a, k1).concat(split(b, k2));
    }
    const cut = rect.c0 + Math.max(1, Math.round(cols * k1 / k)) - 1;
    const a = { r0: rect.r0, r1: rect.r1, c0: rect.c0, c1: Math.min(cut, rect.c1 - 1) };
    const b = { r0: rect.r0, r1: rect.r1, c0: a.c1 + 1, c1: rect.c1 };
    return split(a, k1).concat(split(b, k2));
  }
  return split({ r0: 0, r1: ROWS - 1, c0: 0, c1: COLS - 1 }, n);
}

function rectCells(rect) {
  const out = [];
  for (let r = rect.r0; r <= rect.r1; r++)
    for (let c = rect.c0; c <= rect.c1; c++) out.push(cells[r * COLS + c].id);
  return out;
}

function rectCentroid(rect) {
  const a = cells[rect.r0 * COLS + rect.c0], b = cells[rect.r1 * COLS + rect.c1];
  return { lat: (a.clat + b.clat) / 2, lng: (a.clng + b.clng) / 2 };
}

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
  const rects = partitionRects(n);
  // assign each member the nearest unassigned block (greedy on closest pairs)
  const pairs = [];
  ms.forEach((m, mi) => {
    rects.forEach((rect, ri) => {
      const cen = rectCentroid(rect);
      const d = m.pos ? ((cen.lat - m.pos.lat) ** 2 + (cen.lng - m.pos.lng) ** 2) : 0.5 + ri * 1e-6;
      pairs.push({ d, mi, ri });
    });
  });
  pairs.sort((a, b) => a.d - b.d);
  const gotM = new Set(), gotR = new Set(), assignment = new Map();
  for (const p of pairs) {
    if (gotM.has(p.mi) || gotR.has(p.ri)) continue;
    gotM.add(p.mi); gotR.add(p.ri); assignment.set(p.mi, p.ri);
  }
  ms.forEach((m, mi) => {
    const rect = rects[assignment.get(mi)];
    const zone = rectCells(rect);
    const changed = JSON.stringify(m.zone) !== JSON.stringify(zone);
    m.zone = zone;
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
