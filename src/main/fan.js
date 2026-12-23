'use strict';
// The visitor's side of a swept door (see main/door.js): the fan.
//
// A network that gives every destination a different, random outside port cannot tell anyone
// which port this device will write from. So this device writes to the desk's door from many
// ports at once. The desk has opened its side for a few thousand ports of this device's
// address; where one of the fan's ports comes out on one of those, its packet gets in and the
// door answers on it. That port then carries the session.
//
// The connection itself lives in the app's browser part and cannot take over a port. So the
// fan stands in between, as the door does on the desk: it holds one local port, the connection
// is told that the desk lives there, and the fan passes the packets both ways unchanged. They
// stay encrypted end to end.

const dgram = require('dgram');
const dns = require('dns');
const natcheck = require('./natcheck');
const { NET_SERVERS, NET_PORTS } = require('../shared/netkind');
const { localAddress, bound, FAN_KNOCK, FAN_ACK, FAN_TOKEN } = require('./door');

const VOLLEYS_MS = [0, 150, 400, 800]; // each port writes this often: a lost packet must not cost the try
const WAIT_MS = 1500;
const MAX_SOCKETS = 512;
const noop = () => {};
const isV4 = (ip) => /^\d{1,3}(\.\d{1,3}){3}$/.test(String(ip));

class Fan {
  constructor({ local = '' } = {}) {
    this.local = local;
    this.socks = [];
    this.outer = null; // the port that got through
    this.inner = null; // where the connection on this device writes to
    this.app = null; // the connection's own address on this device
    this.timers = [];
    this.closed = false;
    this.counts = { ports: 0, in: 0, out: 0 };
  }

  // ip, port: the door's outside address.  token: this round's, as the desk sent it.
  // n: how many ports to write from.  inner: the ports the connection on this device uses.
  // Resolves to { ok, address, port }: the local address that now stands for the desk.
  async open({ ip, port, token, n = 256, inner = [], waitMs = WAIT_MS }) {
    port = Number(port);
    const tok = Buffer.isBuffer(token) ? token : Buffer.from(String(token || ''), 'base64');
    if (this.closed || this.socks.length || !isV4(ip) || !Number.isInteger(port) || port < 1 || port > 65535 || tok.length !== FAN_TOKEN) return { ok: false };
    if (!this.local) this.local = await localAddress();
    if (!isV4(this.local)) return { ok: false };
    const knock = Buffer.concat([FAN_KNOCK, tok]);
    const ack = Buffer.concat([FAN_ACK, tok]);
    const count = Math.max(1, Math.min(MAX_SOCKETS, Number(n) || 256));
    const made = await Promise.all(Array.from({ length: count }, () => bound(this.local).catch(() => null)));
    this.socks = made.filter(Boolean);
    if (this.closed) return this._drop(), { ok: false };
    this.counts.ports = this.socks.length;
    if (!this.socks.length) return { ok: false };

    const winner = await new Promise((resolve) => {
      const give = setTimeout(() => resolve(null), waitMs);
      this.timers.push(give);
      for (const sock of this.socks) {
        sock.on('message', (buf, from) => {
          if (from.port === port && from.address === ip && buf.equals(ack)) resolve(sock);
        });
      }
      for (const at of VOLLEYS_MS) {
        this.timers.push(setTimeout(() => {
          for (const sock of this.socks) {
            try {
              sock.send(knock, port, ip, noop);
            } catch {}
          }
        }, at));
      }
    });
    this.timers.splice(0).forEach(clearTimeout);
    if (this.closed || !winner) return this._drop(), { ok: false };

    // the one port that got through stays; the others are given back
    for (const sock of this.socks) if (sock !== winner) this._shut(sock);
    this.socks = [winner];
    this.outer = winner;
    winner.removeAllListeners('message');
    try {
      this.inner = await bound(this.local);
    } catch {
      return this._drop(), { ok: false };
    }
    if (this.closed) return this._drop(), { ok: false };
    winner.on('message', (buf, from) => {
      if (from.port !== port || from.address !== ip || !this.app || buf.equals(ack)) return;
      this.counts.in += 1;
      this.inner.send(buf, this.app.port, this.app.address, noop);
    });
    this.inner.on('message', (buf, from) => {
      if (!this.app) {
        if (from.address !== this.local) return; // only this device's own connection may use it
        this.app = { address: from.address, port: from.port };
      }
      if (from.port !== this.app.port || from.address !== this.app.address) return;
      this.counts.out += 1;
      winner.send(buf, port, ip, noop);
    });
    // lets the connection's packets past a firewall on this device: this side wrote first
    for (const p of [].concat(inner).slice(0, 8)) {
      const at = Number(p);
      if (Number.isInteger(at) && at > 0 && at < 65536) this.inner.send(Buffer.from([0]), at, this.local, noop);
    }
    return { ok: true, address: this.local, port: this.inner.address().port };
  }

  _shut(sock) {
    try {
      sock.close();
    } catch {}
  }

  _drop() {
    this.timers.splice(0).forEach(clearTimeout);
    for (const sock of this.socks.splice(0)) this._shut(sock);
    if (this.inner) this._shut(this.inner);
    this.inner = this.outer = null;
  }

  close() {
    this.closed = true;
    this._drop();
  }
}

// What this device's network does with the ports it writes from (see shared/netkind.js): a few
// ports each ask two address-echo servers where they are seen. Resolves to one row per port,
// one entry per server, each [ip, port] or null.
async function netCheck({ servers = NET_SERVERS, ports = NET_PORTS, waitMs = 1400, sends = [0, 250, 600] } = {}) {
  const to = await Promise.all(
    servers.slice(0, 3).map(async (server) => {
      const cut = String(server).lastIndexOf(':');
      const port = Number(String(server).slice(cut + 1));
      if (cut < 1 || !Number.isInteger(port) || port < 1 || port > 65535) return null;
      try {
        return { ip: (await dns.promises.lookup(String(server).slice(0, cut), { family: 4 })).address, port };
      } catch {
        return null;
      }
    })
  );
  const count = Math.max(1, Math.min(4, Number(ports) || NET_PORTS));
  const rows = Array.from({ length: count }, () => to.map(() => null));
  const socks = await Promise.all(
    rows.map(
      () =>
        new Promise((resolve) => {
          const sock = dgram.createSocket('udp4');
          sock.once('error', () => resolve(null));
          sock.bind(0, () => (sock.on('error', noop), resolve(sock)));
        })
    )
  );
  const asked = new Map(); // request id -> [port, server]
  const requests = rows.map((row, p) => to.map((t, s) => {
    if (!t || !socks[p]) return null;
    const r = natcheck.request(0);
    asked.set(r.tid, [p, s]);
    return r.buf;
  }));
  let open = asked.size;
  const timers = [];
  try {
    await new Promise((resolve) => {
      if (!open) return resolve();
      socks.forEach((sock) => sock && sock.on('message', (buf) => {
        const r = natcheck.parse(buf);
        const at = r && r.mapped && asked.get(r.tid);
        if (!at || rows[at[0]][at[1]]) return;
        rows[at[0]][at[1]] = [r.mapped.ip, r.mapped.port];
        if ((open -= 1) === 0) resolve();
      }));
      // in a fixed order, so the order of handing out can be read from the answers
      const write = () => rows.forEach((row, p) => row.forEach((got, s) => {
        if (got || !requests[p][s]) return;
        try {
          socks[p].send(requests[p][s], to[s].port, to[s].ip, noop);
        } catch {}
      }));
      for (const ms of sends) timers.push(setTimeout(write, ms));
      timers.push(setTimeout(resolve, waitMs));
    });
  } finally {
    timers.forEach(clearTimeout);
    for (const sock of socks) {
      try {
        if (sock) sock.close();
      } catch {}
    }
  }
  return rows;
}

module.exports = { Fan, netCheck };
