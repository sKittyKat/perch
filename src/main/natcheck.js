'use strict';
// Learns how this PC's network treats a packet from an address the PC has not written to yet.
// A connection shared by several customers of one internet provider often moves this PC's
// outside port when that happens, and then the two sides of a session miss each other unless
// this PC writes first. The check asks a public address-echo (STUN) server to answer from its
// second address, then writes to that address and looks at whether the outside port changed.
//
// Answers: 'moves'  a stranger writing first makes the outside port change
//          'keeps'  the outside port stays the same
//          'open'   a stranger's packet even gets in (order does not matter)
//          'strict' every destination gets its own outside port (only a relay helps)
//          ''       could not tell
//
// It also learns the "reach": the smallest hop limit a packet needs to get through this PC's
// own routers and then die on the way. Such a packet opens this side for an address without
// ever arriving there, which matters when the other network blocks whoever writes to it first
// (see main/door.js). 0 when no such hop limit was found.

const dgram = require('dgram');
const dns = require('dns').promises;
const crypto = require('crypto');
const os = require('os');

// Public STUN servers that can answer from a second address, one per operator.
const SERVERS = [
  'stun.voipgate.com', 'stun.epygi.com', 'stun.voipstunt.com', 'stun.t-online.de', 'stun.rockenstein.de', 'stun.voip.aebc.com',
];
const KINDS = ['moves', 'keeps', 'open', 'strict'];
const CHANGE_BOTH = 0x06; // "answer from your other address and your other port"
const FRESH_MS = 6 * 3600 * 1000;
const RETRY_MS = 10 * 60 * 1000;
const MEASURE_LIMIT_MS = 9000;

function request(change = 0) {
  const tid = crypto.randomBytes(12);
  const head = Buffer.alloc(20);
  head.writeUInt16BE(0x0001, 0);
  head.writeUInt32BE(0x2112a442, 4);
  tid.copy(head, 8);
  if (!change) return { buf: head, tid: tid.toString('hex') };
  const attr = Buffer.alloc(8);
  attr.writeUInt16BE(0x0003, 0);
  attr.writeUInt16BE(4, 2);
  attr.writeUInt32BE(change, 4);
  head.writeUInt16BE(8, 2);
  return { buf: Buffer.concat([head, attr]), tid: tid.toString('hex') };
}

function addressOf(value, xor) {
  if (value.length < 8 || value[1] !== 1) return null;
  let port = value.readUInt16BE(2);
  const ip = [...value.subarray(4, 8)];
  if (xor) {
    port ^= 0x2112;
    [0x21, 0x12, 0xa4, 0x42].forEach((b, i) => (ip[i] ^= b));
  }
  return { ip: ip.join('.'), port };
}

// A binding answer: the address this PC was seen under, and the server's second address.
function parse(buf) {
  if (!Buffer.isBuffer(buf) || buf.length < 20 || buf.readUInt16BE(0) !== 0x0101) return null;
  const out = { tid: buf.subarray(8, 20).toString('hex'), mapped: null, other: null };
  const end = Math.min(buf.length, 20 + buf.readUInt16BE(2));
  let xored = false;
  for (let at = 20; at + 4 <= end; ) {
    const type = buf.readUInt16BE(at);
    const len = buf.readUInt16BE(at + 2);
    const value = buf.subarray(at + 4, Math.min(end, at + 4 + len));
    if (type === 0x0020) {
      out.mapped = addressOf(value, true) || out.mapped;
      xored = !!out.mapped;
    } else if (type === 0x0001 && !xored) out.mapped = addressOf(value, false);
    else if (type === 0x802c || type === 0x0005) out.other = addressOf(value, false);
    at += 4 + len + ((4 - (len % 4)) % 4);
  }
  return out;
}

class Probe {
  constructor(sock) {
    this.sock = sock || dgram.createSocket('udp4');
    this.waiting = new Map();
    this.sock.on('error', () => {});
    this.sock.on('message', (buf) => this.hear(buf));
  }

  hear(buf) {
    const r = parse(buf);
    const done = r && this.waiting.get(r.tid);
    if (!done) return;
    this.waiting.delete(r.tid);
    done(r);
  }

  open() {
    return new Promise((resolve, reject) => {
      this.sock.once('error', reject);
      this.sock.bind(0, () => resolve());
    });
  }

  // Send a request (a few times) and wait for its answer; null when none came.
  ask(ip, port, change = 0, ms = 1200, tries = 2) {
    return new Promise((resolve) => {
      const { buf, tid } = request(change);
      let left = tries;
      const send = () => {
        if (!this.waiting.has(tid)) return;
        if (left-- <= 0) {
          this.waiting.delete(tid);
          return resolve(null);
        }
        this.sock.send(buf, port, ip, () => {});
        setTimeout(send, ms / tries);
      };
      this.waiting.set(tid, resolve);
      send();
    });
  }

  close() {
    try {
      this.sock.close();
    } catch {}
  }
}

async function locate(server) {
  const [host, port] = String(server).split(':');
  const { address } = await dns.lookup(host, { family: 4 });
  return { ip: address, port: Number(port) || 3478 };
}

// What one server sees. '' when it cannot run the check (no second address, no answer).
async function askServer(server, { runs = 2 } = {}) {
  const { ip, port } = await locate(server);
  const usable = (o) => !!o && o.ip !== ip && o.port !== port && o.ip !== '0.0.0.0';

  // With nobody writing first: is this PC seen under one outside port by both addresses?
  const control = async () => {
    const probe = new Probe();
    await probe.open();
    try {
      const first = await probe.ask(ip, port);
      if (!first || !first.mapped || !usable(first.other)) return '';
      const direct = await probe.ask(first.other.ip, first.other.port);
      if (!direct || !direct.mapped) return '';
      return direct.mapped.port === first.mapped.port && direct.mapped.ip === first.mapped.ip ? 'same' : 'differs';
    } finally {
      probe.close();
    }
  };

  // The second address writes first (its answer to a request sent to the first address), then
  // this PC writes to it: did the outside port stay?
  const stranger = async () => {
    const probe = new Probe();
    await probe.open();
    try {
      const before = await probe.ask(ip, port);
      if (!before || !before.mapped || !usable(before.other)) return '';
      if (await probe.ask(ip, port, CHANGE_BOTH, 450, 2)) return 'open';
      const after = await probe.ask(before.other.ip, before.other.port);
      if (!after || !after.mapped) return '';
      return after.mapped.port === before.mapped.port ? 'keeps' : 'moves';
    } finally {
      probe.close();
    }
  };

  const [base, first] = await Promise.all([control(), stranger()]);
  if (!base) return '';
  if (base === 'differs') return 'strict';
  if (first === 'moves') return 'moves'; // seen once is enough
  const second = runs > 1 ? await stranger() : first;
  if (second === 'moves') return 'moves';
  if (first === 'keeps' || second === 'keeps') return 'keeps';
  return first === 'open' || second === 'open' ? 'open' : '';
}

// ---- short-lived packets -------------------------------------------------------------------
// A packet with a low hop limit passes this PC's own routers, which note that this PC has
// written to that address, and dies on the way. It is sent from the very socket that is to hear
// the answer: Windows Firewall then takes what comes back for a reply, as with any request.
// (Two sockets sharing the port were tried first. Windows asks the user about a program that
// takes a port by number, and blocks its unasked packets until the user answers.)

const FULL_TTL = 64;
const SHORT = Buffer.from([0]);
// Addresses are never looked up by name here, so a send leaves in the same step as the call.
const direct = (host, family, done) => (typeof family === 'function' ? family : done)(null, host, 4);

function plain(address) {
  return new Promise((resolve, reject) => {
    const sock = dgram.createSocket({ type: 'udp4', lookup: direct });
    sock.once('error', reject);
    const ready = () => {
      sock.removeListener('error', reject);
      sock.on('error', () => {});
      resolve(sock);
    };
    if (address) sock.bind(0, address, ready);
    else sock.bind(0, ready);
  });
}

// One packet that dies after "hops" routers. The hop limit is lowered for this packet alone and
// put back in the same step, so nothing else can leave with it.
function shortLived(sock, hops, port, ip, data = SHORT) {
  try {
    sock.setTTL(hops);
    sock.send(data, port, ip, () => {});
  } catch {
  } finally {
    try {
      sock.setTTL(FULL_TTL);
    } catch {}
  }
}

// The smallest hop limit at which a short-lived packet opens this network for the server's
// second address: that address's unasked answer then gets in, and the outside port stays.
// 0 when the server can tell and none of them did (a packet sent in full, the control, did);
// -1 when it cannot tell.
const REACH_TRIES = [2, 3, 4, 5, 6, 7];
const wait = (ms) => new Promise((r) => setTimeout(r, ms));

async function reachOf(server, { tries = REACH_TRIES } = {}) {
  const { ip, port } = await locate(server);
  const usable = (o) => !!o && o.ip !== ip && o.port !== port && o.ip !== '0.0.0.0';
  const one = async (hops) => {
    let probe = null;
    try {
      probe = new Probe(await plain());
      const first = await probe.ask(ip, port);
      if (!first || !first.mapped || !usable(first.other)) return -1;
      for (let i = 0; i < 2; i += 1) {
        shortLived(probe.sock, hops, first.other.port, first.other.ip);
        await wait(20);
      }
      await wait(80);
      if (!(await probe.ask(ip, port, CHANGE_BOTH, 600, 2))) return 0;
      const after = await probe.ask(first.other.ip, first.other.port);
      return after && after.mapped && after.mapped.port === first.mapped.port ? hops : 0;
    } catch {
      return -1;
    } finally {
      if (probe) probe.close();
    }
  };
  const answers = await Promise.all([...tries, FULL_TTL].map(one));
  const control = answers.pop();
  const found = answers.filter((r) => r > 0);
  if (found.length) return Math.min(...found);
  return control > 0 ? 0 : -1;
}

// The reach, from the first servers that can tell, two at a time. A lost packet can only make
// it look larger, so the smaller of two answers is taken. 0: short-lived packets do not open
// this network. -1: no server could tell.
async function measureReach({ servers = SERVERS, limit = 6000, ask = reachOf } = {}) {
  const started = Date.now();
  const found = [];
  let none = 0;
  for (let i = 0; i < servers.length && found.length < 2 && Date.now() - started <= limit; i += 2) {
    const answers = await Promise.all(servers.slice(i, i + 2).map((s) => Promise.resolve().then(() => ask(s)).catch(() => -1)));
    for (const r of answers) {
      if (r > 0) found.push(r);
      else if (r === 0) none += 1;
    }
  }
  if (found.length) return Math.min(...found);
  return none ? 0 : -1;
}

// Ask servers until the answer is clear. "moves" from one server settles it: the port can only
// be seen to move if the stranger's packet really arrived. "keeps" needs two servers to agree,
// because a server that quietly ignores the request would look the same.
async function measure({ servers = SERVERS, limit = MEASURE_LIMIT_MS } = {}) {
  const started = Date.now();
  const order = servers.slice();
  for (let i = order.length - 1; i > 0; i -= 1) {
    const j = crypto.randomInt(i + 1);
    [order[i], order[j]] = [order[j], order[i]];
  }
  const seen = { keeps: 0, open: 0, strict: 0 };
  for (const server of order) {
    if (Date.now() - started > limit) break;
    let kind = '';
    try {
      kind = await askServer(server);
    } catch {}
    if (kind === 'moves') return 'moves';
    if (!kind) continue;
    seen[kind] += 1;
    if (seen[kind] >= 2) return kind;
  }
  return '';
}

// ---- the answer for the network this PC is on now ------------------------------------------

const TEST = process.env.PERCH_TEST === '1' && process.env.PERCH_TEST_NAT !== 'real';
const REACH_RETRY_MS = 15 * 1000;
let state = { kind: '', reach: -1, at: 0, reachAt: 0, net: '' };
let running = null;
let runningNet = '';

function netKey() {
  const out = [];
  for (const list of Object.values(os.networkInterfaces())) {
    for (const a of list || []) if (a.family === 'IPv4' && !a.internal) out.push(a.address);
  }
  return out.sort().join(',');
}

const testKind = () => (KINDS.includes(process.env.PERCH_TEST_NAT) ? process.env.PERCH_TEST_NAT : '');
const testReach = () => Math.max(0, Math.min(32, Number(process.env.PERCH_TEST_REACH) || 0));

// The reach only matters where a stranger is kept out.
const needsReach = (kind) => kind === 'moves' || kind === 'keeps';

async function measureAll() {
  const kind = await measure().catch(() => '');
  const reach = needsReach(kind) ? await measureReach().catch(() => -1) : 0;
  return { kind, reach };
}

// What a call to refresh() has to do: nothing, the whole check, or only the reach. A reach that
// could not be measured is never kept as an answer: it is asked for again, the next time
// somebody needs it. (Kept for hours, one bad moment at start-up cost the desk its door.)
function due(s, net, now) {
  if (s.net !== net || now - s.at >= (s.kind ? FRESH_MS : RETRY_MS)) return 'all';
  if (needsReach(s.kind) && s.reach < 0 && now - s.reachAt >= REACH_RETRY_MS) return 'reach';
  return '';
}

// Start a check if the last one is old, was for another network or left the reach open.
// Resolves with the kind.
function refresh() {
  if (TEST) return Promise.resolve(testKind());
  const net = netKey();
  const what = due(state, net, Date.now());
  if (!what && !(running && runningNet === net)) return Promise.resolve(state.kind);
  if (!running || runningNet !== net) {
    runningNet = net;
    const before = state;
    const work = what === 'reach'
      ? measureReach().catch(() => -1).then((reach) => ({ kind: before.kind, reach, at: before.at }))
      : measureAll().then((r) => ({ ...r, at: Date.now() }));
    const mine = (running = work.then(({ kind, reach, at }) => {
      if (runningNet === net) state = { kind, reach, at, reachAt: Date.now(), net };
      if (running === mine) running = null;
      return kind;
    }));
  }
  return running;
}

// The answer, waiting a moment for a check that is under way.
function ready(ms = 1500) {
  return Promise.race([
    refresh(),
    new Promise((resolve) => setTimeout(() => resolve(state.net === netKey() ? state.kind : ''), ms)),
  ]);
}

const kind = () => (TEST ? testKind() : state.net === netKey() ? state.kind : '');
// Hops a short-lived packet needs here; 0 where such packets open nothing, -1 when not known.
const reach = () => (TEST ? testReach() : state.net === netKey() ? state.reach : -1);

// Both answers, waiting a moment for a check that is under way.
const readyInfo = (ms = 1500) => ready(ms).then(() => ({ kind: kind(), reach: reach() }));

module.exports = { refresh, ready, readyInfo, kind, reach, due, measure, measureReach, reachOf, askServer, shortLived, plain, parse, request, SERVERS, KINDS, FULL_TTL };
