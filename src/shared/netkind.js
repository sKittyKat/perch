'use strict';
// What a visitor's app found out about its own network, and what that says about reaching it.
//
// The app asks two address-echo (STUN) servers from a few ports of its own, each port asking
// both. What comes back is, for every port, the outside address the network gave it towards
// each server:
//
//   [ [ [ip, port] | null, [ip, port] | null ],   one row per port, one entry per server
//     ... ]
//
// From that the desk can tell whether the network hides its ports (the same port comes out
// differently towards different servers), whether it uses more than one outside address, and
// whether it hands its ports out in a row. The sweep is aimed with it, and the connection log
// says it in words.

const NET_SERVERS = ['stun.l.google.com:19302', 'stun.cloudflare.com:3478'];
const NET_PORTS = 3;
const MAX_ROWS = 4;
const MAX_ANSWERS = 3;
const ROW_GAP = 64; // ports "in a row": each handed out at most this far after the one before
const BLOCK = 4096; // ports "close together": all within this many of each other
const BLOCK_SEEN = 4; // ...and at least this many different ones were seen

const NOT_PUBLIC = /^(0\.|10\.|127\.|169\.254\.|192\.168\.|172\.(1[6-9]|2\d|3[01])\.|100\.(6[4-9]|[7-9]\d|1[01]\d|12[0-7])\.|22[4-9]\.|2[3-5]\d\.)/;

function publicV4(ip) {
  const m = /^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/.exec(String(ip));
  return !!m && m.slice(1).every((n) => Number(n) <= 255) && !NOT_PUBLIC.test(ip);
}

// What came over the wire, cut down to what it may contain. "any": addresses that are not
// public are kept too (tests on one PC).
function cleanNet(rows, { any = false } = {}) {
  if (!Array.isArray(rows)) return [];
  return rows.slice(0, MAX_ROWS).map((row) =>
    (Array.isArray(row) ? row : []).slice(0, MAX_ANSWERS).map((a) => {
      if (!Array.isArray(a) || a.length < 2) return null;
      const ip = String(a[0]);
      const port = Number(a[1]);
      if (!Number.isInteger(port) || port < 1 || port > 65535) return null;
      if (!(any ? /^\d{1,3}(\.\d{1,3}){3}$/.test(ip) : publicV4(ip))) return null;
      return [ip, port];
    })
  );
}

// The range the ports lie in when they are close together: many providers give each customer
// a block of ports, and the next ports will come from the same block. Null when they are
// spread out, or too few were seen to tell (three ports fall this close by chance now and
// then, four hardly ever).
function spanOf(ports) {
  const seen = [...new Set((Array.isArray(ports) ? ports : []).map(Number).filter((p) => Number.isInteger(p) && p >= 1 && p <= 65535))];
  if (seen.length < BLOCK_SEEN) return null;
  const lo = Math.min(...seen);
  const hi = Math.max(...seen);
  return hi - lo <= BLOCK ? [lo, hi] : null;
}

// { hides, ips, ports, row, text } or null when nothing was measured.
//   hides: true (a port comes out differently towards different servers), false, or null (unknown)
//   ips:   the outside addresses seen, most used first
//   ports: the outside ports seen, in the order they were handed out
//   row:   the ports were handed out one after the other, close together
function netKind(rows, options) {
  const list = cleanNet(rows, options);
  const all = list.flat().filter(Boolean);
  if (!all.length) return null;
  let hides = null;
  const shown = [];
  for (const row of list) {
    const got = row.filter(Boolean);
    if (got.length) shown.push(got.map((a) => a[1]).join('/'));
    if (got.length < 2) continue;
    if (got.some((a) => a[0] !== got[0][0] || a[1] !== got[0][1])) hides = true;
    else if (hides === null) hides = false;
  }
  const count = new Map();
  for (const a of all) count.set(a[0], (count.get(a[0]) || 0) + 1);
  const ips = [...count.keys()].sort((a, b) => count.get(b) - count.get(a));
  // the order of handing out: every answer where ports are hidden, one per port where not
  const order = hides ? all.map((a) => a[1]) : list.map((row) => (row.find(Boolean) || [])[1]).filter(Boolean);
  const steps = order.slice(1).map((p, i) => p - order[i]);
  const row = steps.length >= 2 && steps.every((d) => d > 0 && d <= ROW_GAP);
  const ports = [...new Set(all.map((a) => a[1]))];
  const span = row ? null : spanOf(ports);
  const where = (span ? `, all within ${span[1] - span[0]} ports of each other` : '') + (ips.length > 1 ? `, and uses ${ips.length} outside addresses` : '');
  const text =
    hides === true
      ? `hides its ports: each of the visitor's ports came out differently towards two servers (${shown.join(', ')})${row ? ', handed out in a row' : ''}${where}`
      : hides === false
        ? `shows one outside port for each of the visitor's ports, whoever it writes to (${shown.join(', ')})${where}`
        : `answered too little to tell whether it hides its ports (${shown.join(', ')})${where}`;
  return { hides, ips, ports, row, text };
}

module.exports = { netKind, spanOf, cleanNet, publicV4, NET_SERVERS, NET_PORTS };
