'use strict';
// How two devices reach each other: reading the addresses each side offers, working out extra
// addresses worth trying, and naming the reason when no path was found. No Node built-ins.

const isV4 = (ip) => /^\d{1,3}(\.\d{1,3}){3}$/.test(ip);

// "candidate:842163049 1 udp 1677729535 203.0.113.7 54321 typ srflx raddr 192.168.1.5 rport 54321 ..."
function parseCandidate(c) {
  const line = String((c && c.candidate) || (typeof c === 'string' ? c : '')).replace(/^a=/, '').trim();
  const t = line.split(/\s+/);
  if (t.length < 8 || !t[0].startsWith('candidate:') || t[6] !== 'typ') return null;
  const out = { protocol: t[2].toLowerCase(), address: t[4], port: Number(t[5]), type: t[7], relatedAddress: '', relatedPort: 0 };
  for (let i = 8; i + 1 < t.length; i += 2) {
    if (t[i] === 'raddr') out.relatedAddress = t[i + 1];
    else if (t[i] === 'rport') out.relatedPort = Number(t[i + 1]);
  }
  return Number.isInteger(out.port) && out.port > 0 && out.port < 65536 ? out : null;
}

// The same candidate at another address, tried after the ones the other side sent itself.
function readdress(candidate, address, tag, rank) {
  const t = String(candidate.candidate).trim().split(/\s+/);
  t[0] = t[0] + tag + rank;
  t[3] = String(Math.max(1, Number(t[3]) - 1000 - rank));
  t[4] = address;
  return { ...candidate, candidate: t.join(' ') };
}

// A visitor behind a second router that is plugged into this device's own network (a Wi-Fi
// router or mesh box that hands out its own addresses) can reach this device, but its packets
// arrive from that router's address, and the firewall here drops packets from an address this
// device has not written to first. Routers nearly always keep the port number, so writing to
// each device nearby at the visitor's port opens the way for the one that is that router.
// It also finds a visitor on this very network whose own address is hidden behind a name.
function detourCandidates(candidate, near, limit = 16) {
  const c = parseCandidate(candidate);
  if (!c || c.protocol !== 'udp' || c.type !== 'host' || c.address.includes(':')) return [];
  if (!Array.isArray(near) || near.includes(c.address)) return [];
  return near.filter(isV4).slice(0, limit).map((ip, i) => readdress(candidate, ip, 'd', i));
}

// Some browsers hide a device's own address behind a made-up ".local" name that the other side
// often cannot look up. When the app knows the real addresses, it offers them as well.
function revealCandidates(candidate, addresses) {
  const c = parseCandidate(candidate);
  if (!c || c.type !== 'host' || !/\.local$/i.test(c.address) || !Array.isArray(addresses)) return [];
  return addresses.filter(isV4).slice(0, 4).map((ip, i) => readdress(candidate, ip, 'r', i));
}

const isOutside = (c) => !!c && c.type === 'srflx' && c.protocol === 'udp' && isV4(c.address);
const outside = (list) => list.filter(isOutside);

// Decides when the nearby addresses are worth trying, and hands them out. They can only help
// when both sides reach the internet through the same address (the other side is then on this
// connection, perhaps behind a second router), or when a side has no way out at all. Sessions
// between two different connections never cause a packet to another device on the network.
//   lookup(address) -> the devices near this one to try instead of that address (a promise)
//   add(candidate)  -> hand one more address to the connection
class Detours {
  constructor({ lookup, add, grace = 2500 }) {
    this.lookup = lookup;
    this.add = add;
    this.grace = grace;
    this.mine = new Set(); // outside addresses seen so far, this side and the other
    this.theirs = new Set();
    this.hosts = [];
    this.open = false;
    this.stopped = false;
    this.count = 0;
    this.timer = null;
  }

  // One of this device's own candidates, parsed.
  local(c) {
    if (!isOutside(c)) return;
    this.mine.add(c.address);
    this._decide(false);
  }

  // A candidate the other side offered, as it arrived and parsed.
  remote(candidate, c) {
    if (this.stopped || !c) return;
    if (isOutside(c)) {
      this.theirs.add(c.address);
    } else if (c.type === 'host' && c.protocol === 'udp') {
      this.hosts.push(candidate);
      if (this.open) this._try(candidate);
    }
    if (this.timer === null && !this.open) this.timer = setTimeout(() => this._decide(true), this.grace);
    this._decide(false);
  }

  _decide(waited) {
    if (this.open || this.stopped) return;
    const shared = [...this.theirs].some((ip) => this.mine.has(ip));
    if (!shared && !(waited && (!this.theirs.size || !this.mine.size))) return;
    this.open = true;
    for (const candidate of this.hosts) this._try(candidate);
  }

  _try(candidate) {
    const c = parseCandidate(candidate);
    Promise.resolve()
      .then(() => this.lookup(c.address))
      .then((near) => {
        if (this.stopped) return;
        for (const extra of detourCandidates(candidate, near || [])) {
          this.count += 1;
          this.add(extra);
        }
      }, () => {});
  }

  stop() {
    this.stopped = true;
    clearTimeout(this.timer);
  }
}

const PRIVATE_V4 = /^(0\.|10\.|127\.|169\.254\.|192\.168\.|172\.(1[6-9]|2\d|3[01])\.|100\.(6[4-9]|[7-9]\d|1[01]\d|12[0-7])\.)/;
const isPublicV4 = (ip) => isV4(ip) && !PRIVATE_V4.test(ip);
// An address of the other side that lies beyond its own network.
const isFar = (c) => !!c && c.protocol === 'udp' && isV4(c.address) && (c.type === 'srflx' || (c.type === 'host' && isPublicV4(c.address)));
const isHeld = (c) => !!c && c.protocol === 'udp' && c.type === 'srflx';

// Which side writes to the other's outside address first. A network that moves a device's
// outside port when a stranger writes first (see main/natcheck.js) must be the one that writes
// first; a network that does not is better written to first, which protects the other side in
// case that one is of the moving kind. Without a measurement the desk goes first: desks sit on
// home and office lines, where the moving kind is common.
function chooseOrder(desk, visitor) {
  if (desk === 'moves') return 'desk';
  if (visitor === 'moves') return 'visitor';
  if (desk === 'keeps' || desk === 'open') return 'visitor';
  return 'desk';
}

// Carries out that order on the desk, which sees both sides' addresses pass by.
//   order "desk":    the desk's outside addresses are kept back until the desk has written to
//                    every outside address of the visitor, so the visitor cannot write first
//   order "visitor": the visitor's outside addresses are put to use a moment after the desk's
//                    went out, so the visitor has had time to write first
//   send(candidate)  -> pass one of this side's addresses to the other side
//   add(candidate)   -> put one of the other side's addresses to use
//   written()        -> a promise of the pairs written to so far, as "localPort>ip:port"
class Handover {
  constructor({ order, send, add, written, every = 60, margin = 60, cap = 4000, lead = 800, late = 1500 }) {
    this.order = order === 'visitor' ? 'visitor' : 'desk';
    this.send = send;
    this.add = add;
    this.written = written || (async () => new Set());
    this.every = every;
    this.margin = margin;
    this.cap = cap;
    this.lead = lead;
    this.late = late;
    this.held = []; // this side's outside addresses not passed on yet
    this.targets = new Set(); // the other side's outside addresses, "ip:port"
    this.waiting = []; // the other side's outside addresses not put to use yet
    this.sentAt = 0; // when this side's first outside address went out
    this.firstRemoteAt = 0;
    this.firstFarAt = 0;
    this.timer = null;
    this.stopped = false;
    this.heldCount = 0;
    this.heldSince = 0;
    this.releasedAfter = -1;
    this.releasedBy = '';
  }

  // One of this side's own addresses, as gathered and parsed.
  local(candidate, c) {
    if (this.stopped) return;
    if (this.order === 'desk' && isHeld(c)) {
      this.held.push({ candidate, base: c.relatedPort || c.port, readyAt: 0 });
      this.heldCount += 1;
      if (!this.heldSince) this.heldSince = Date.now();
      return this._arm(this.every);
    }
    this.send(candidate);
    if (isHeld(c) && !this.sentAt) {
      this.sentAt = Date.now();
      if (this.waiting.length) this._arm(this._due() - Date.now());
    }
  }

  // One of the other side's addresses, as it arrived and parsed.
  remote(candidate, c) {
    if (this.stopped) return undefined;
    const now = Date.now();
    if (!this.firstRemoteAt) this.firstRemoteAt = now;
    if (!isFar(c)) return this.add(candidate);
    if (!this.firstFarAt) this.firstFarAt = now;
    if (this.order === 'desk') {
      this.targets.add(c.address + ':' + c.port);
      for (const h of this.held) h.readyAt = 0;
      if (this.held.length) this._arm(this.every);
      return this.add(candidate);
    }
    if (now >= this._due()) return this.add(candidate);
    this.waiting.push(candidate);
    this._arm(this._due() - now);
    return undefined;
  }

  _due() {
    return this.sentAt ? this.sentAt + this.lead : this.firstFarAt + this.late;
  }

  _arm(ms) {
    clearTimeout(this.timer);
    this.timer = setTimeout(() => this._tick().catch(() => {}), Math.max(0, ms));
  }

  async _tick() {
    if (this.stopped) return;
    const now = Date.now();
    if (this.order === 'visitor') {
      if (now < this._due()) return this._arm(this._due() - now);
      for (const candidate of this.waiting.splice(0)) this.add(candidate);
      return;
    }
    if (!this.held.length) return;
    if (this.firstRemoteAt && now - this.firstRemoteAt >= this.cap) return this._release(this.held.splice(0), 'time');
    if (this.targets.size) {
      const done = await this.written();
      if (this.stopped) return;
      const ready = [];
      for (const h of this.held) {
        if (![...this.targets].every((t) => done.has(h.base + '>' + t))) continue;
        if (!h.readyAt) h.readyAt = Date.now();
        if (Date.now() - h.readyAt >= this.margin) ready.push(h);
      }
      if (ready.length) {
        this.held = this.held.filter((h) => !ready.includes(h));
        this._release(ready, 'written');
      }
    }
    if (this.held.length) this._arm(this.every);
  }

  _release(list, by) {
    if (this.releasedAfter < 0) {
      this.releasedAfter = Date.now() - Math.max(this.heldSince, this.firstFarAt);
      this.releasedBy = by;
    }
    if (!this.sentAt) this.sentAt = Date.now();
    for (const h of list) this.send(h.candidate);
  }

  // For the connection log: what was kept back and what let it go.
  summary() {
    return { order: this.order, held: this.heldCount, after: this.releasedAfter, by: this.releasedBy, waiting: this.held.length };
  }

  stop() {
    this.stopped = true;
    clearTimeout(this.timer);
  }
}

// ---- the desk's own door (see main/door.js) -----------------------------------------------

const EXTRA_SKIP = new Set(['raddr', 'rport', 'tcptype']);
const extras = (t) => {
  const out = [];
  for (let i = 8; i + 1 < t.length; i += 2) if (!EXTRA_SKIP.has(t[i])) out.push(t[i], t[i + 1]);
  return out;
};

// The visitor's outside address as this desk's connection is to see it: the local port the
// door keeps for it.
function indoors(candidate, address, port) {
  const t = String(candidate.candidate).trim().split(/\s+/);
  const out = t.slice(0, 8);
  out[4] = address;
  out[5] = String(port);
  out[7] = 'host';
  return { ...candidate, candidate: out.concat(extras(t)).join(' ') };
}

// The door's outside address, worded like one of this desk's own addresses.
function doorCandidate(template, outside) {
  const t = String(template.candidate).trim().split(/\s+/);
  const pref = (Number(t[3]) >>> 8) & 0xffff;
  const priority = ((100 << 24) | (pref << 8) | 255) >>> 0;
  const out = ['candidate:4077', t[1], 'udp', String(priority), outside.ip, String(outside.port), 'typ', 'srflx', 'raddr', '0.0.0.0', 'rport', '0'];
  return { ...template, candidate: out.concat(extras(t)).join(' ') };
}

// The other side's outside addresses taken out of its answer, to be handled one by one.
function takeFar(sdp, far = isFar) {
  const lines = String(sdp).split(/\r?\n/);
  const mids = [];
  let index = -1;
  for (const line of lines) {
    if (line.startsWith('m=')) index += 1;
    else if (line.startsWith('a=mid:') && index >= 0) mids[index] = line.slice(6).trim();
  }
  const candidates = [];
  const kept = [];
  index = -1;
  for (const line of lines) {
    if (line.startsWith('m=')) index += 1;
    if (index >= 0 && line.startsWith('a=candidate:') && far(parseCandidate(line))) {
      candidates.push({ candidate: line.slice(2).trim(), sdpMLineIndex: index, ...(mids[index] ? { sdpMid: mids[index] } : {}) });
    } else kept.push(line);
  }
  return { sdp: kept.join('\r\n'), candidates };
}

// Order "door": the visitor writes first, to a door the desk has opened for it beforehand.
// The desk's own outside addresses are never named, and its connection never writes to the
// visitor's outside addresses itself: both would give the visitor's network a reason to block.
//   send(candidate)        -> pass one of this side's addresses to the other side
//   add(candidate)         -> put one of the other side's addresses to use
//   peer(ip, port, inner)  -> open the door for that address; a promise of { ok, port }
//   local, outside         -> the door's address on this PC and as seen from outside
class Doorway {
  constructor({ send, add, peer, local, outside, far = isFar, alone = false, settle = 150, patience = 600, late = 5000 }) {
    this.order = 'door';
    this.send = send;
    this.add = add;
    this.peer = peer;
    this.localAddress = local;
    this.outside = outside;
    this.far = far;
    this.alone = alone; // self-test: the door is the only way in
    this.settle = settle;
    this.patience = patience;
    this.late = late;
    this.template = null;
    this.inner = null;
    this.peers = new Map(); // "ip:port" of the visitor -> the local port that stands for it
    this.pending = 0;
    this.kept = 0;
    this.firstFarAt = 0;
    this.announced = false;
    this.announcedAfter = -1;
    this.timer = null;
    this.armed = false;
    this.stopped = false;
  }

  // One of this side's own addresses, as gathered and parsed.
  local(candidate, c) {
    if (this.stopped) return;
    if (c && c.type === 'host' && c.protocol === 'udp' && isV4(c.address)) {
      if (!this.template) this.template = candidate;
      if (!this.inner || (c.address === this.localAddress && this.inner.address !== this.localAddress)) this.inner = { address: c.address, port: c.port };
    }
    if (this.alone || isHeld(c)) {
      this.kept += 1;
      return;
    }
    this.send(candidate);
  }

  // One of the other side's addresses, as it arrived and parsed.
  async remote(candidate, c) {
    if (this.stopped) return undefined;
    if (!this.armed) this._arm(this.late); // the door is named even to a visitor that names no outside address
    if (!this.far(c)) return this.add(candidate);
    const key = c.address + ':' + c.port;
    if (this.peers.has(key)) return undefined;
    this.peers.set(key, 0);
    if (!this.firstFarAt) this.firstFarAt = Date.now();
    this.pending += 1;
    let r = null;
    try {
      r = await this.peer(c.address, c.port, this.inner);
    } catch {}
    this.pending -= 1;
    if (this.stopped) return undefined;
    if (!r || !r.ok) return this.add(candidate); // the door could not take it: tried as it is
    this.peers.set(key, r.port);
    this.add(indoors(candidate, this.localAddress, r.port));
    // a moment for the visitor's other outside addresses, so the door is open for all of them
    if (!this.announced) this._arm(Math.max(0, Math.min(this.settle, this.firstFarAt + this.patience - Date.now())));
    return undefined;
  }

  _arm(ms) {
    this.armed = true;
    clearTimeout(this.timer);
    this.timer = setTimeout(() => this._announce(), Math.max(0, ms));
  }

  _announce() {
    if (this.stopped || this.announced) return;
    if (this.pending || !this.template) return this._arm(30);
    this.announced = true;
    this.announcedAfter = this.firstFarAt ? Date.now() - this.firstFarAt : -1;
    this.send(doorCandidate(this.template, this.outside));
  }

  // Which outside address of the visitor a local port stands for.
  farOf(port) {
    for (const [key, p] of this.peers) if (p && p === Number(port)) return key;
    return '';
  }

  summary() {
    return { order: 'door', held: this.kept, after: this.announcedAfter, by: this.announced ? 'door' : '', waiting: 0 };
  }

  stop() {
    this.stopped = true;
    clearTimeout(this.timer);
  }
}

// An offer or answer without this side's outside addresses (they follow when it is time).
const withoutOutside = (sdp) => String(sdp).replace(/^a=candidate:.* typ srflx.*\r?\n/gm, '');

// One socket that shows up outside under more than one address: the network gives every
// destination its own outside port, so the other side can never learn where to answer.
function changesPorts(list) {
  const seen = new Map();
  for (const c of outside(list)) {
    const from = c.relatedAddress + ':' + c.relatedPort;
    if (!seen.has(from)) seen.set(from, new Set());
    seen.get(from).add(c.address + ':' + c.port);
  }
  return [...seen.values()].some((set) => set.size > 1);
}

// Why no path was found. "mine" and "theirs" are the parsed candidates of this device and of
// the desk; "relay" says whether a relay server was part of the attempt.
function diagnose({ mine = [], theirs = [], relay = false }) {
  mine = mine.filter(Boolean);
  theirs = theirs.filter(Boolean);
  if (relay) return 'relay';
  if (!theirs.length) return 'unknown';
  const here = outside(mine);
  const there = outside(theirs);
  if (!here.length) return 'visitor-blocked';
  if (!there.length) return 'desk-blocked';
  if (here.some((a) => there.some((b) => a.address === b.address))) return 'same-line';
  if (changesPorts(mine)) return 'visitor-strict';
  if (changesPorts(theirs)) return 'desk-strict';
  return 'unknown';
}

const ROUTE_TEXT = {
  'same-line': 'Both seem to share one internet connection, but they are on separate networks that cannot reach each other, such as a guest Wi-Fi or a second router. Join the network the desk is on, or add a relay server in the desk\'s Settings.',
  'visitor-strict': 'This network gives every connection a different outside address, so the desk cannot find its way back. Try another network, or add a relay server in the desk\'s Settings.',
  'desk-strict': 'The desk\'s network gives every connection a different outside address, so this device cannot find its way in. A relay server in the desk\'s Settings fixes this.',
  'visitor-blocked': 'This network blocks direct connections. Try another network, or add a relay server that listens on port 443 in the desk\'s Settings.',
  'desk-blocked': 'The desk\'s network blocks direct connections. A relay server that listens on port 443, set in the desk\'s Settings, fixes this.',
  relay: 'Even the relay server did not carry the connection. Check its address, user and password in the desk\'s Settings.',
  unknown: 'Both sides are online, but their networks block a direct connection. A relay server in the desk\'s Settings fixes this.',
};

// The same reasons, as the desk's own log words them.
const ROUTE_LOG = {
  'same-line': 'both seem to share one internet connection, on separate networks that cannot reach each other',
  'visitor-strict': 'the visitor\'s network gives every connection a different outside address',
  'desk-strict': 'this desk\'s network gives every connection a different outside address',
  'visitor-blocked': 'the visitor\'s network blocks direct connections',
  'desk-blocked': 'this desk\'s network blocks direct connections',
  relay: 'the relay server did not carry the connection',
  unknown: 'both networks refused the direct attempts',
  'visitor-quiet': 'this desk wrote to the visitor\'s outside address first and nothing came back; the visitor\'s network changes its outside port or blocks the attempt, and only a relay server gets past that',
  'door-quiet': 'the visitor never reached the door this desk opened for it; its network gives every connection a different outside port or blocks the attempt, and only a relay server gets past that',
  'door-deaf': 'the visitor reached the door this desk opened, but this desk\'s answers did not get back to it; only a relay server gets past that',
};

// The desk's and the visitor's kind of network, in the log's words.
const NAT_LOG = {
  moves: 'changes its outside port when the other side writes first',
  keeps: 'keeps its outside port whoever writes first',
  open: 'lets anyone write in',
  strict: 'gives every connection a different outside port',
  '': 'not measured',
};

const usesRelay = (iceServers) =>
  (iceServers || []).some((s) => [].concat(s.urls || []).some((u) => /^turns?:/i.test(String(u))));

// A short, readable form of one candidate for the desk's log.
function describeCandidate(c) {
  if (!c) return '';
  const kind = { host: 'own', srflx: 'outside', prflx: 'seen', relay: 'relay' }[c.type] || c.type;
  return `${kind} ${c.address}:${c.port}${c.protocol === 'udp' ? '' : ' ' + c.protocol}`;
}

module.exports = {
  parseCandidate, detourCandidates, revealCandidates, diagnose, changesPorts, usesRelay, describeCandidate,
  Detours, Handover, Doorway, chooseOrder, withoutOutside, indoors, doorCandidate, takeFar, isPublicV4, isV4, ROUTE_TEXT, ROUTE_LOG, NAT_LOG,
};
