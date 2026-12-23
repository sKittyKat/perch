'use strict';
// The desk's own door: a port this app holds itself, so that it decides how each packet leaves.
//
// Two devices on different networks meet by writing to each other's outside address. Some
// networks spoil that for whoever is written to first: this PC's kind moves its outside port
// (see natcheck.js), and some mobile carriers block an address for good once it has written
// to them unasked. When both are of that kind, each side would have to write first.
//
// The door makes that possible. The desk first sends the visitor's address a packet with a low
// hop limit: it passes this PC's own routers, which note that the desk has written there, and
// then dies on the way, long before the visitor's network. The visitor is then told the door's
// outside address and writes to it in full: its own network sees it writing first, and this
// PC's routers let it in. Only then does the desk answer in full.
//
// The connection itself stays inside the app's browser part, which cannot set a hop limit. So
// the door stands in between: for every outside address of the visitor it keeps a local port,
// the connection is told that the visitor lives there, and the door carries the packets both
// ways unchanged. They stay encrypted end to end as before.
//
// A visitor whose network gives every destination a different, random outside port cannot be
// told apart by address: nobody knows which port it will write from. For that visitor the door
// is swept open: short-lived packets to a few thousand ports of the visitor's address, all at
// once. The visitor then writes to the door from a few hundred ports of its own (the "fan",
// main/fan.js and the phone's Fan.java). Where one of those lands on a swept port, its packet
// gets in, the door answers, and the session has its direct path. With 256 ports against
// 2,048 swept ones that happens in 99.9 % of the tries (the "birthday" method of NAT traversal).
//
// The door is one socket on a port of the system's choosing. Its opening packets leave from
// that same socket (natcheck.shortLived), so Windows Firewall takes the visitor's packets for
// replies and neither asks the user about the app nor blocks them.

const dgram = require('dgram');
const dns = require('dns').promises;
const os = require('os');
const crypto = require('crypto');
const natcheck = require('./natcheck');

const ECHO = [['stun.l.google.com', 19302], ['stun.cloudflare.com', 3478]];
const KNOCK = Buffer.from([0]);
const MAX_PEERS = 8;
const KNOCK_FOR_MS = 30000;
// The sweep and the fan.
const FAN_KNOCK = Buffer.from('PFK1'); // the visitor's packet: these four bytes and the round's token
const FAN_ACK = Buffer.from('PFA1'); // the door's answer
const FAN_TOKEN = 12;
const FAN_PEERS = 3; // the first ports of the visitor that got in; it uses whichever answer it hears first
const SWEEP_PORTS = 2048; // ports swept at random in one round
const SWEEP_NEAR = [-24, 320]; // ...and these around each port the visitor was seen at, for networks that count upwards
const SWEEP_MAX = 3200;
const SWEEP_SPAN = 2200; // how much of a round goes to the range the visitor's ports were seen in
const SWEEP_ROW = 1024; // how far ahead of a known port, on a network that hands its ports out in a row
const SWEEP_TICK_MS = 16;
const SWEEP_PER_TICK = 96; // a round takes about two thirds of a second
const FAN_SOCKETS = 256;

// Which ports of the visitor's address one round sweeps: the neighbourhood of every port the
// visitor was seen at, and the rest at random over everything a network hands out.
function sweepPorts({ near = [], span = null, count = SWEEP_PORTS, ahead = SWEEP_NEAR[1], random = (n) => crypto.randomInt(n) } = {}) {
  ahead = Math.max(0, Math.min(SWEEP_ROW, Number(ahead) || 0));
  const ports = new Set();
  // span: [lowest, highest] port the visitor was seen at, when they lie close together. The
  // whole range goes in, with as much on either side as SWEEP_SPAN allows.
  if (Array.isArray(span) && Number.isInteger(span[0]) && Number.isInteger(span[1]) && span[1] >= span[0] && span[1] - span[0] < SWEEP_SPAN) {
    const pad = Math.floor((SWEEP_SPAN - (span[1] - span[0] + 1)) / 2);
    for (let q = Math.max(1024, span[0] - pad); q <= Math.min(65535, span[1] + pad); q += 1) ports.add(q);
  }
  for (const p of near.slice(0, 3)) {
    const at = Number(p);
    if (!Number.isInteger(at) || at < 1024 || at > 65535) continue;
    for (let q = at + SWEEP_NEAR[0]; q <= at + ahead; q += 1) if (q >= 1024 && q <= 65535) ports.add(q);
  }
  const want = Math.min(SWEEP_MAX, ports.size + count);
  while (ports.size < want) ports.add(1024 + random(65536 - 1024));
  return [...ports];
}
const noop = () => {};
const isV4 = (ip) => /^\d{1,3}(\.\d{1,3}){3}$/.test(String(ip));

function ownAddresses() {
  const out = [];
  for (const list of Object.values(os.networkInterfaces())) {
    for (const a of list || []) if (a.family === 'IPv4' && !a.internal) out.push(a.address);
  }
  return out;
}

// The address this PC uses to reach the internet. Nothing is sent to find it.
function localAddress() {
  return new Promise((resolve) => {
    const fallback = () => ownAddresses()[0] || '';
    const sock = dgram.createSocket('udp4');
    const done = (ip) => {
      try {
        sock.close();
      } catch {}
      resolve(ip);
    };
    sock.once('error', () => done(fallback()));
    try {
      sock.connect(53, '1.1.1.1', () => {
        let ip = '';
        try {
          ip = sock.address().address;
        } catch {}
        done(isV4(ip) && ip !== '0.0.0.0' ? ip : fallback());
      });
    } catch {
      done(fallback());
    }
  });
}

// Packets are passed on the moment they arrive, so addresses are never looked up by name.
const direct = (host, family, done) => (typeof family === 'function' ? family : done)(null, host, 4);

function bound(address) {
  return new Promise((resolve, reject) => {
    const sock = dgram.createSocket({ type: 'udp4', lookup: direct });
    sock.once('error', reject);
    sock.bind(0, address, () => {
      sock.removeListener('error', reject);
      sock.on('error', noop);
      try {
        sock.setRecvBufferSize(1 << 20);
        sock.setSendBufferSize(1 << 20);
      } catch {}
      resolve(sock);
    });
  });
}

class Door {
  // hops:    the hop limit of the opening packets (this network's reach, and one to spare)
  //          0 where that is not known: the sweep then goes out in full
  // pretend: self-test only; the door's own address stands in for its outside address, and the
  //          door itself keeps out what a network would (a fan port that was not swept)
  // fanOnly: self-test only; nothing but a fan port gets in, as with a visitor whose network
  //          writes from another port than the one it named
  constructor({ hops, pretend = false, fanOnly = false, local = '', echo = ECHO, askFor = 1500 } = {}) {
    this.plainSweep = !(Number(hops) > 0);
    this.hops = Math.max(1, Math.min(32, Number(hops) || 4));
    this.pretend = !!pretend;
    this.fanOnly = !!pretend && !!fanOnly;
    this.fan = null; // the sweep under way: the visitor's address, the round's token, the ports opened
    this.onFan = null; // called with each fan port of the visitor that got in
    this.sweeps = { rounds: 0, ports: 0, hits: 0, kept: 0, hops: [] };
    this.local = local;
    this.echo = echo;
    this.askFor = askFor;
    this.full = null; // the door itself
    this.port = 0;
    this.outside = null;
    this.inner = null; // where the connection listens on this PC
    this.peers = new Map(); // "ip:port" of the visitor -> its local port and counts
    this.asks = null;
    this.closed = false;
  }

  async open() {
    this.why = '';
    try {
      if (!this.local) this.local = await localAddress();
      if (!isV4(this.local)) return { ok: false, why: 'this PC has no network address' };
      this.full = await bound(this.local);
      this.port = this.full.address().port;
      this.full.on('message', (buf, from) => this._fromOutside(buf, from));
      this.outside = this.pretend ? { ip: this.local, port: this.port } : await this._ask();
    } catch (err) {
      this.outside = null;
      this.why = 'its port could not be opened (' + (err && err.code ? err.code : 'error') + ')';
    }
    if (this.closed || !this.outside) {
      this.close();
      return { ok: false, why: this.why || 'its outside address could not be found' };
    }
    return { ok: true, local: this.local, port: this.port, outside: this.outside };
  }

  // Under which address the door is seen from outside. Two servers must not disagree: a
  // network that shows each of them a different port has no single address to hand out.
  async _ask() {
    const servers = (await Promise.all(this.echo.map(([host, port]) => dns.lookup(host, { family: 4 }).then((r) => ({ ip: r.address, port }), () => null)))).filter(Boolean);
    if (!servers.length) return (this.why = 'the address-echo servers could not be looked up'), null;
    const seen = [];
    let settle = noop;
    this.asks = new Map();
    this.onAnswer = (mapped) => {
      seen.push(mapped);
      settle();
    };
    const send = () => {
      for (const s of servers) {
        const { buf, tid } = natcheck.request();
        this.asks.set(tid, true);
        this.full.send(buf, s.port, s.ip, noop);
      }
    };
    send();
    const again = setTimeout(send, 300);
    await new Promise((resolve) => {
      const give = setTimeout(resolve, this.askFor);
      settle = () => {
        if (seen.length >= servers.length) return clearTimeout(give), resolve();
        if (seen.length === 1) setTimeout(resolve, 200); // a moment for the second to agree or not
      };
    });
    clearTimeout(again);
    this.asks = null;
    if (!seen.length) return (this.why = 'no address-echo server answered'), null;
    if (seen.some((m) => m.ip !== seen[0].ip || m.port !== seen[0].port)) return (this.why = 'two servers saw it under different addresses'), null;
    return seen[0];
  }

  // One outside address of the visitor. Opens this side for it, and gives the local port that
  // stands for it. "inner" is where the connection listens on this PC.
  async peer(ip, port, inner) {
    port = Number(port);
    if (this.closed || !this.full || !isV4(ip) || !Number.isInteger(port) || port < 1 || port > 65535) return { ok: false };
    if (inner && !this.inner) this._setInner(inner);
    const key = ip + ':' + port;
    let p = this.peers.get(key);
    if (!p) {
      if (this.peers.size >= MAX_PEERS) return { ok: false };
      p = { key, ip, port, sock: null, knocks: 0, heardAt: 0, in: 0, out: 0, early: 0, timer: null, since: Date.now(), ready: null };
      this.peers.set(key, p);
      p.ready = this._start(p);
    }
    try {
      await p.ready;
    } catch {
      this.peers.delete(key);
      return { ok: false };
    }
    if (this.closed) return { ok: false };
    return { ok: true, port: p.sock.address().port };
  }

  async _start(p) {
    p.sock = await bound(this.local);
    if (this.closed) return p.sock.close();
    p.sock.on('message', (buf, from) => this._fromInside(p, buf, from));
    if (this.inner) p.sock.send(KNOCK, this.inner.port, this.inner.address, noop); // lets its answers past a firewall on this PC
    this._knock(p);
    let n = 0;
    const next = () => {
      if (this.closed || p.heardAt || Date.now() - p.since > KNOCK_FOR_MS) return;
      this._knock(p);
      n += 1;
      p.timer = setTimeout(next, n < 3 ? 60 : 500);
    };
    p.timer = setTimeout(next, 40);
  }

  // Opens this side for many ports of the visitor's address at once. The packets die on the
  // way like every opening packet; where the network's reach is not known they go out in full.
  // hops: another hop limit than the door's own, for a second round (a provider may translate
  // addresses further out on the way to some networks); 0 sends in full.
  // also: { ip, ports } of a second outside address, for a network that uses more than one;
  // both together stay within the most a round may open.
  // Resolves when the last one has left.
  async sweep({ ip, ports, also, token, hops }) {
    if (this.closed || !this.full || !isV4(ip) || !Buffer.isBuffer(token) || token.length !== FAN_TOKEN) return { ok: false };
    const tidy = (l) => [...new Set(Array.isArray(l) ? l : [])].filter((p) => Number.isInteger(p) && p >= 1 && p <= 65535);
    const list = tidy(ports).slice(0, SWEEP_MAX).map((port) => ({ ip, port }));
    if (!list.length) return { ok: false };
    if (also && isV4(also.ip) && also.ip !== ip) list.push(...tidy(also.ports).slice(0, SWEEP_MAX - list.length).map((port) => ({ ip: also.ip, port })));
    const before = this.fan || { ips: [], swept: [] }; // an earlier round's ports are still open
    this.fan = { token, ips: new Set([...before.ips, ...list.map((t) => t.ip)]), swept: new Set([...before.swept, ...list.map((t) => t.port)]) };
    const plain = this.plainSweep || hops === 0;
    const limit = plain ? 0 : Math.max(1, Math.min(32, Number(hops) || this.hops));
    this.sweeps.rounds += 1;
    this.sweeps.ports += list.length;
    this.sweeps.hops.push(limit);
    if (this.pretend) return { ok: true, ports: list.length };
    for (let i = 0; i < list.length; i += SWEEP_PER_TICK) {
      if (this.closed || !this.full) return { ok: false };
      for (const t of list.slice(i, i + SWEEP_PER_TICK)) {
        if (plain) this.full.send(KNOCK, t.port, t.ip, noop);
        else natcheck.shortLived(this.full, limit, t.port, t.ip, KNOCK);
      }
      await new Promise((r) => setTimeout(r, SWEEP_TICK_MS));
    }
    return { ok: !this.closed, ports: list.length };
  }

  // One of the visitor's fan ports wrote to the door, and the networks let it in: this side had
  // written to exactly that port. It gets a local port like every address of the visitor, and
  // an answer in full, since the visitor wrote first.
  _fanKnock(from) {
    const fan = this.fan;
    if (this.pretend && !fan.swept.has(from.port)) return void (this.sweeps.kept += 1);
    const key = from.address + ':' + from.port;
    let p = this.peers.get(key);
    if (!p) {
      if (this.sweeps.hits >= FAN_PEERS) return;
      this.sweeps.hits += 1;
      p = { key, ip: from.address, port: from.port, sock: null, knocks: 0, heardAt: Date.now(), in: 0, out: 0, early: 0, timer: null, since: Date.now(), ready: null, fan: true };
      this.peers.set(key, p);
      p.ready = bound(this.local).then((sock) => {
        if (this.closed) return sock.close();
        p.sock = sock;
        sock.on('message', (buf, who) => this._fromInside(p, buf, who));
        if (this.inner) sock.send(KNOCK, this.inner.port, this.inner.address, noop);
        if (this.onFan) this.onFan({ ip: p.ip, port: p.port, address: this.local, local: sock.address().port });
      });
      p.ready.catch(() => this.peers.delete(key));
    } else if (!p.heardAt) {
      p.heardAt = Date.now();
      clearTimeout(p.timer);
    }
    p.fan = true;
    this.full.send(Buffer.concat([FAN_ACK, fan.token]), from.port, from.address, noop);
  }

  // A packet that opens this side for the visitor's address and dies before it gets there.
  _knock(p) {
    if (this.closed || !this.full) return;
    p.knocks += 1;
    natcheck.shortLived(this.full, this.hops, p.port, p.ip, KNOCK);
  }

  _setInner(inner) {
    const port = Number(inner && inner.port);
    const address = String((inner && inner.address) || '');
    if (!Number.isInteger(port) || port < 1 || port > 65535) return;
    if (address !== this.local && !ownAddresses().includes(address) && !(this.pretend && address === '127.0.0.1')) return;
    this.inner = { address, port };
  }

  // From the connection on this PC, on its way to the visitor.
  _fromInside(p, buf, from) {
    if (this.closed) return;
    if (!this.inner) {
      if (from.address !== this.local) return;
      this.inner = { address: from.address, port: from.port };
    }
    if (from.port !== this.inner.port || from.address !== this.inner.address) return;
    // Nothing goes out in full before the visitor has written: that is the whole point.
    if (!p.heardAt) {
      p.early += 1;
      return;
    }
    p.out += 1;
    this.full.send(buf, p.port, p.ip, noop);
  }

  // From outside, arriving at the door.
  _fromOutside(buf, from) {
    if (this.closed) return;
    if (this.asks) {
      const r = natcheck.parse(buf);
      if (r && r.mapped && this.asks.delete(r.tid)) return this.onAnswer(r.mapped);
    }
    if (this.fan && buf.length === FAN_KNOCK.length + FAN_TOKEN && this.fan.ips.has(from.address) && buf.subarray(0, 4).equals(FAN_KNOCK)) {
      if (buf.subarray(4).equals(this.fan.token)) this._fanKnock(from);
      return;
    }
    const p = this.peers.get(from.address + ':' + from.port);
    if (!p || !p.sock) return;
    if (this.fanOnly && !p.fan) return;
    if (!p.heardAt) {
      p.heardAt = Date.now();
      clearTimeout(p.timer);
    }
    p.in += 1;
    if (this.inner) p.sock.send(buf, this.inner.port, this.inner.address, noop);
  }

  // For the connection log.
  summary() {
    return {
      outside: this.outside ? this.outside.ip + ':' + this.outside.port : '',
      hops: this.hops,
      sweep: this.sweeps.rounds ? { ...this.sweeps, hops: this.sweeps.hops.slice() } : null,
      peers: [...this.peers.values()].map((p) => ({
        address: p.key,
        fan: !!p.fan,
        knocks: p.knocks,
        heardAfter: p.heardAt ? p.heardAt - p.since : -1,
        in: p.in,
        out: p.out,
        early: p.early,
      })),
    };
  }

  close() {
    this.closed = true;
    for (const p of this.peers.values()) {
      clearTimeout(p.timer);
      try {
        if (p.sock) p.sock.close();
      } catch {}
    }
    try {
      if (this.full) this.full.close();
    } catch {}
    this.full = null;
  }
}

module.exports = { Door, localAddress, bound, sweepPorts, MAX_PEERS, FAN_KNOCK, FAN_ACK, FAN_TOKEN, FAN_PEERS, FAN_SOCKETS, SWEEP_PORTS, SWEEP_MAX, SWEEP_ROW };
