'use strict';
// A small relay (TURN) server for the self-test: just enough of RFC 5766 over UDP for two
// copies of the app on this PC to meet through it. One user, no limits, no TCP: not for real
// use. It counts what it passes on, so the self-test can tell that a session really went
// through it.

const dgram = require('dgram');
const crypto = require('crypto');

const COOKIE = Buffer.from([0x21, 0x12, 0xa4, 0x42]);
const BINDING = 0x1;
const ALLOCATE = 0x3;
const REFRESH = 0x4;
const SEND = 0x6;
const DATA = 0x7;
const PERMISSION = 0x8;
const CHANNEL = 0x9;
const SUCCESS = 0x0100;
const ERROR = 0x0110;
const INDICATION = 0x0010;
const A = { USERNAME: 0x0006, INTEGRITY: 0x0008, ERROR: 0x0009, CHANNEL: 0x000c, LIFETIME: 0x000d, PEER: 0x0012, DATA: 0x0013, REALM: 0x0014, NONCE: 0x0015, RELAYED: 0x0016, MAPPED: 0x0020 };

function xorAddress(ip, port) {
  const b = Buffer.alloc(8);
  b[1] = 1;
  b.writeUInt16BE(port ^ 0x2112, 2);
  ip.split('.').forEach((part, i) => (b[4 + i] = Number(part) ^ COOKIE[i]));
  return b;
}

function readAddress(value) {
  if (!value || value.length < 8 || value[1] !== 1) return null;
  return { ip: [...value.subarray(4, 8)].map((v, i) => v ^ COOKIE[i]).join('.'), port: value.readUInt16BE(2) ^ 0x2112 };
}

function parse(buf) {
  if (buf.length < 20 || (buf[0] & 0xc0) !== 0 || !buf.subarray(4, 8).equals(COOKIE)) return null;
  const end = 20 + buf.readUInt16BE(2);
  if (end > buf.length) return null;
  const type = buf.readUInt16BE(0);
  const attrs = new Map();
  let integrityAt = -1;
  for (let at = 20; at + 4 <= end; ) {
    const t = buf.readUInt16BE(at);
    const len = buf.readUInt16BE(at + 2);
    if (t === A.INTEGRITY && integrityAt < 0) integrityAt = at;
    if (!attrs.has(t)) attrs.set(t, buf.subarray(at + 4, at + 4 + len));
    at += 4 + len + ((4 - (len % 4)) % 4);
  }
  return { method: type & 0x000f, kind: type & 0x0110, tid: Buffer.from(buf.subarray(8, 20)), attrs, integrityAt, raw: buf };
}

function build(type, tid, attrs, key) {
  const parts = [];
  for (const [t, v] of attrs) {
    const head = Buffer.alloc(4);
    head.writeUInt16BE(t, 0);
    head.writeUInt16BE(v.length, 2);
    parts.push(head, v, Buffer.alloc((4 - (v.length % 4)) % 4));
  }
  let body = Buffer.concat(parts);
  const head = Buffer.alloc(20);
  head.writeUInt16BE(type, 0);
  COOKIE.copy(head, 4);
  tid.copy(head, 8);
  if (key) {
    // the signature covers the message as if it ended right after itself
    head.writeUInt16BE(body.length + 24, 2);
    const mac = crypto.createHmac('sha1', key).update(Buffer.concat([head, body])).digest();
    const mi = Buffer.alloc(4);
    mi.writeUInt16BE(A.INTEGRITY, 0);
    mi.writeUInt16BE(20, 2);
    body = Buffer.concat([body, mi, mac]);
  }
  head.writeUInt16BE(body.length, 2);
  return Buffer.concat([head, body]);
}

function signedBy(m, key) {
  if (m.integrityAt < 0) return false;
  const covered = Buffer.from(m.raw.subarray(0, m.integrityAt));
  covered.writeUInt16BE(m.integrityAt - 20 + 24, 2);
  const mac = crypto.createHmac('sha1', key).update(covered).digest();
  return mac.equals(m.raw.subarray(m.integrityAt + 4, m.integrityAt + 24));
}

const errorCode = (code, text) => Buffer.concat([Buffer.from([0, 0, Math.floor(code / 100), code % 100]), Buffer.from(text)]);
const u32 = (n) => {
  const b = Buffer.alloc(4);
  b.writeUInt32BE(n);
  return b;
};

class TurnServer {
  constructor({ address, username = 'perch-test', password = 'perch-test-password', realm = 'perch.test' }) {
    this.address = address;
    this.username = username;
    this.password = password;
    this.realm = realm;
    this.key = crypto.createHash('md5').update(`${username}:${realm}:${password}`).digest();
    this.nonce = crypto.randomBytes(8).toString('hex');
    this.sock = null;
    this.allocations = new Map(); // "ip:port" of a client -> its relay address and who may use it
    this.stats = { allocated: 0, toPeers: 0, toClients: 0 };
  }

  start() {
    return new Promise((resolve, reject) => {
      this.sock = dgram.createSocket('udp4');
      this.sock.once('error', reject);
      this.sock.on('message', (buf, from) => this._fromClient(buf, from));
      this.sock.bind(0, this.address, () => {
        this.sock.removeListener('error', reject);
        this.sock.on('error', () => {});
        this.port = this.sock.address().port;
        resolve({ address: this.address, port: this.port, url: `turn:${this.address}:${this.port}?transport=udp` });
      });
    });
  }

  _reply(from, buf) {
    this.sock.send(buf, from.port, from.address, () => {});
  }

  _refuse(m, from, code, text, signed) {
    const attrs = [[A.ERROR, errorCode(code, text)]];
    if (code === 401) attrs.push([A.REALM, Buffer.from(this.realm)], [A.NONCE, Buffer.from(this.nonce)]);
    this._reply(from, build(m.method | ERROR, m.tid, attrs, signed ? this.key : null));
  }

  _fromClient(buf, from) {
    const who = from.address + ':' + from.port;
    const mine = this.allocations.get(who);
    // data on a channel: four bytes of header, then the packet for the peer bound to it
    if (buf.length >= 4 && (buf[0] & 0xc0) === 0x40) {
      const peer = mine && mine.channels.get(buf.readUInt16BE(0));
      const len = buf.readUInt16BE(2);
      if (peer && 4 + len <= buf.length) {
        this.stats.toPeers += 1;
        mine.relay.send(buf.subarray(4, 4 + len), peer.port, peer.ip, () => {});
      }
      return;
    }
    const m = parse(buf);
    if (!m) return;
    if (m.kind === INDICATION) {
      if (m.method !== SEND || !mine) return;
      const peer = readAddress(m.attrs.get(A.PEER));
      const data = m.attrs.get(A.DATA);
      if (!peer || !data || !mine.allowed.has(peer.ip)) return;
      this.stats.toPeers += 1;
      mine.relay.send(data, peer.port, peer.ip, () => {});
      return;
    }
    if (m.kind !== 0) return;
    if (m.method === BINDING) return this._reply(from, build(BINDING | SUCCESS, m.tid, [[A.MAPPED, xorAddress(from.address, from.port)]]));
    // everything else needs the user's signature; the first, unsigned ask is told how to sign
    const user = m.attrs.get(A.USERNAME);
    if (m.integrityAt < 0 || !user || user.toString() !== this.username || !signedBy(m, this.key)) return this._refuse(m, from, 401, 'Unauthorized', false);

    if (m.method === ALLOCATE) {
      if (mine) {
        if (mine.tid.equals(m.tid)) return this._reply(from, mine.answer); // the same ask again
        return this._refuse(m, from, 437, 'Allocation Mismatch', true);
      }
      const relay = dgram.createSocket('udp4');
      const made = { relay, tid: m.tid, answer: null, allowed: new Set(), channels: new Map(), byPeer: new Map() };
      this.allocations.set(who, made);
      relay.on('error', () => {});
      relay.on('message', (data, peer) => this._fromPeer(made, from, data, peer));
      relay.bind(0, this.address, () => {
        this.stats.allocated += 1;
        made.answer = build(ALLOCATE | SUCCESS, m.tid, [[A.RELAYED, xorAddress(this.address, relay.address().port)], [A.LIFETIME, u32(600)], [A.MAPPED, xorAddress(from.address, from.port)]], this.key);
        this._reply(from, made.answer);
      });
      return;
    }
    if (!mine) return this._refuse(m, from, 437, 'Allocation Mismatch', true);
    if (m.method === REFRESH) {
      const asked = m.attrs.get(A.LIFETIME);
      const life = asked && asked.length >= 4 ? asked.readUInt32BE(0) : 600;
      if (life === 0) {
        this.allocations.delete(who);
        try {
          mine.relay.close();
        } catch {}
      }
      return this._reply(from, build(REFRESH | SUCCESS, m.tid, [[A.LIFETIME, u32(life ? 600 : 0)]], this.key));
    }
    const peer = readAddress(m.attrs.get(A.PEER));
    if (!peer) return this._refuse(m, from, 400, 'Bad Request', true);
    if (m.method === PERMISSION) {
      mine.allowed.add(peer.ip);
      return this._reply(from, build(PERMISSION | SUCCESS, m.tid, [], this.key));
    }
    if (m.method === CHANNEL) {
      const number = m.attrs.get(A.CHANNEL);
      if (!number || number.length < 2) return this._refuse(m, from, 400, 'Bad Request', true);
      const n = number.readUInt16BE(0);
      mine.allowed.add(peer.ip);
      mine.channels.set(n, peer);
      mine.byPeer.set(peer.ip + ':' + peer.port, n);
      return this._reply(from, build(CHANNEL | SUCCESS, m.tid, [], this.key));
    }
    return this._refuse(m, from, 400, 'Bad Request', true);
  }

  // A packet for a client, arriving at its relay address.
  _fromPeer(made, client, data, peer) {
    if (!made.allowed.has(peer.address)) return;
    this.stats.toClients += 1;
    const channel = made.byPeer.get(peer.address + ':' + peer.port);
    if (channel) {
      const head = Buffer.alloc(4);
      head.writeUInt16BE(channel, 0);
      head.writeUInt16BE(data.length, 2);
      return this._reply(client, Buffer.concat([head, data]));
    }
    this._reply(client, build(DATA | INDICATION, crypto.randomBytes(12), [[A.PEER, xorAddress(peer.address, peer.port)], [A.DATA, data]]));
  }

  stop() {
    for (const a of this.allocations.values()) {
      try {
        a.relay.close();
      } catch {}
    }
    this.allocations.clear();
    try {
      if (this.sock) this.sock.close();
    } catch {}
  }
}

module.exports = { TurnServer };
