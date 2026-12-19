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
// The door is one socket on a port of the system's choosing. Its opening packets leave from
// that same socket (natcheck.shortLived), so Windows Firewall takes the visitor's packets for
// replies and neither asks the user about the app nor blocks them.

const dgram = require('dgram');
const dns = require('dns').promises;
const os = require('os');
const natcheck = require('./natcheck');

const ECHO = [['stun.l.google.com', 19302], ['stun.cloudflare.com', 3478]];
const KNOCK = Buffer.from([0]);
const MAX_PEERS = 8;
const KNOCK_FOR_MS = 30000;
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
  // pretend: self-test only; the door's own address stands in for its outside address
  constructor({ hops, pretend = false, local = '', echo = ECHO, askFor = 1500 } = {}) {
    this.hops = Math.max(1, Math.min(32, Number(hops) || 4));
    this.pretend = !!pretend;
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
    const p = this.peers.get(from.address + ':' + from.port);
    if (!p || !p.sock) return;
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
      peers: [...this.peers.values()].map((p) => ({
        address: p.key,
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

module.exports = { Door, localAddress, MAX_PEERS };
