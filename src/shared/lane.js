'use strict';
// The way through when two networks refuse every direct connection. The session then travels
// through the meeting servers the two sides already found each other on: the screen as small
// encoded pieces, and the pointer, keys, clipboard and files as messages. Everything is sealed
// with keys from the password handshake, so a meeting server passes on noise it cannot read.
//
// The meeting servers are free and shared, so the lane is polite to them: one server at a time,
// at most eight messages a second, and a ceiling on how much it sends. Inside that, nothing
// waits that need not: a click, a key or a fresh picture leaves the moment it is there.
//
// One message holds a short header and any number of records:
//   reliable  a piece of a channel message; numbered, confirmed, sent again when it got lost
//   loose     the newest message of a channel where only the newest matters (pointer position)
//   video     a piece of one encoded picture; never sent again, a lost one asks for a fresh start
//   key       "send a picture that needs no earlier one"
//   probe / echo   how long this server takes there and back
//   bye       the session is over

const { gcm } = require('@noble/ciphers/aes');
const { sha256 } = require('@noble/hashes/sha2');
const { Emitter } = require('./emitter');
const { utf8, fromUtf8, concat } = require('./bytes');

const GAP_MS = 125; // file contents and confirmations go out this far apart
const PER_SECOND = 8; // messages a second on one server, whatever they carry
const URGENT_GAP_MS = 30; // a click, a key or a picture waits no longer than this for the one before
const IDLE_MS = 400; // something goes out this often, so each side knows the other is there
const BEAT_MS = 250;
const MAX_MESSAGE = 48000;
const START_KBPS = 900;
const MIN_KBPS = 150;
const MAX_KBPS = 1500;
const QUIET_MS = 2500; // nothing heard for this long: the link is shaky
const LOST_MS = 15000; // ...and for this long: it is gone
const PROBE_MS = 3000;
const HEADER = 15;
const MAGIC = 0x4c;

const T_RELIABLE = 1;
const T_VIDEO = 2;
const T_KEY = 3;
const T_PROBE = 4;
const T_ECHO = 5;
const T_LOOSE = 6;
const T_BYE = 7;
const K_OPEN = 0;
const K_TEXT = 1;
const K_BYTES = 2;
const K_CLOSE = 3;
const F_MAIN = 1; // "this is the server I am sending on": the other side answers on the same one
const NONE = new Uint8Array(0);

const between = (n, low, high) => Math.min(high, Math.max(low, n));

// Keys and topics of the lane, from the encrypted channel the two sides paired on.
function laneKeys(channel) {
  const mix = (key) => sha256(concat(utf8('perch/lane/v1/'), key));
  return { sendKey: mix(channel.sendKey), recvKey: mix(channel.recvKey) };
}

function laneTopics(channel) {
  const topic = String(channel.sendTopic);
  const other = topic.endsWith('h') ? 'v' : 'h';
  return { sendTopic: topic + 'l', recvTopic: topic.slice(0, -1) + other + 'l' };
}

function nonceFor(counter) {
  const nonce = new Uint8Array(12);
  new DataView(nonce.buffer).setBigUint64(4, BigInt(counter));
  return nonce;
}

class Writer {
  constructor(size) {
    this.buf = new Uint8Array(size);
    this.view = new DataView(this.buf.buffer);
    this.at = 0;
  }
  u8(v) {
    this.buf[this.at++] = v;
  }
  u16(v) {
    this.view.setUint16(this.at, v);
    this.at += 2;
  }
  u32(v) {
    this.view.setUint32(this.at, v >>> 0);
    this.at += 4;
  }
  bytes(b) {
    this.buf.set(b, this.at);
    this.at += b.length;
  }
  done() {
    return this.buf.subarray(0, this.at);
  }
}

class Reader {
  constructor(buf) {
    this.buf = buf;
    this.view = new DataView(buf.buffer, buf.byteOffset, buf.byteLength);
    this.at = 0;
  }
  left() {
    return this.buf.length - this.at;
  }
  u8() {
    return this.view.getUint8(this.at++);
  }
  u16() {
    const v = this.view.getUint16(this.at);
    this.at += 2;
    return v;
  }
  u32() {
    const v = this.view.getUint32(this.at);
    this.at += 4;
    return v;
  }
  bytes(n) {
    if (n > this.left()) throw new RangeError('short message');
    const b = this.buf.subarray(this.at, this.at + n);
    this.at += n;
    return b;
  }
}

// Stands in for a WebRTC data channel, so the code that talks over one works on the lane as it is.
class LaneChannel {
  constructor(lane, id, label, { loose = false, bulk = false } = {}) {
    this.lane = lane;
    this.id = id;
    this.label = label;
    this.loose = loose; // only the newest message matters, and a lost one is not sent again
    this.bulk = bulk; // file contents: they wait while the picture and the controls go first
    this.readyState = 'connecting';
    this.binaryType = 'arraybuffer';
    this.bufferedAmountLowThreshold = 0;
    this.highWater = 192 * 1024; // a sender of much data pauses above this...
    this.lowWater = 48 * 1024; // ...and "bufferedamountlow" tells it to go on
    this.buffered = 0;
    this.queue = [];
    this.parts = [];
    this.latest = null;
    this.onopen = this.onmessage = this.onclose = this.onerror = null;
    this.listeners = new Map();
  }

  get bufferedAmount() {
    return this.buffered;
  }

  send(data) {
    if (this.readyState === 'closed' || this.lane.closed) return;
    const text = typeof data === 'string';
    const bytes = text ? utf8(data) : data instanceof ArrayBuffer ? new Uint8Array(data.slice(0)) : new Uint8Array(data.buffer, data.byteOffset, data.byteLength).slice();
    if (this.loose) {
      this.latest = bytes;
    } else {
      this.queue.push({ kind: text ? K_TEXT : K_BYTES, bytes, at: 0 });
      this.buffered += bytes.length;
    }
    this.lane._wake();
  }

  close() {
    if (this.readyState === 'closed') return;
    this.queue.push({ kind: K_CLOSE, bytes: NONE, at: 0 });
    this.lane._wake();
    this.readyState = 'closed';
    Promise.resolve().then(() => this._emit('close', {}));
  }

  addEventListener(type, fn, options) {
    if (!this.listeners.has(type)) this.listeners.set(type, new Set());
    this.listeners.get(type).add({ fn, once: !!(options && options.once) });
  }

  removeEventListener(type, fn) {
    const set = this.listeners.get(type);
    if (set) for (const l of [...set]) if (l.fn === fn) set.delete(l);
  }

  _emit(type, event) {
    const run = (fn) => {
      try {
        fn(event);
      } catch (err) {
        console.error('[perch] channel handler failed:', err);
      }
    };
    if (typeof this['on' + type] === 'function') run(this['on' + type]);
    const set = this.listeners.get(type);
    if (!set) return;
    for (const l of [...set]) {
      if (l.once) set.delete(l);
      run(l.fn);
    }
  }

  _opened() {
    if (this.readyState !== 'connecting') return;
    this.readyState = 'open';
    this._emit('open', {});
  }

  // The other side closed it, or the lane itself ended.
  _shut() {
    if (this.readyState === 'closed') return;
    this.readyState = 'closed';
    this.queue = [];
    this.latest = null;
    this._emit('close', {});
  }

  _confirmed(size) {
    const before = this.buffered;
    this.buffered = Math.max(0, before - size);
    if (before > this.lowWater && this.buffered <= this.lowWater) this._emit('bufferedamountlow', {});
  }
}

class Lane extends Emitter {
  // events: open()  channel(ch)  video({data, key, codec, ts})  key()  rate(kbps)
  //         unstable(bool)  line(index)  bye()  lost()
  // lead: the desk. It chooses the server; the visitor answers on the one it hears the desk on.
  // timers false: nothing runs by itself, the unit tests call pump() with a clock of their own.
  constructor({ transport, sendTopic, recvTopic, sendKey, recvKey, lead = false, maxKbps = MAX_KBPS, startKbps = START_KBPS, now = () => Date.now(), timers = true }) {
    super();
    Object.assign(this, { transport, sendTopic, recvTopic, sendKey, recvKey, now, timers });
    this.lead = !!lead;
    this.maxKbps = between(Number(maxKbps) || MAX_KBPS, MIN_KBPS, 4000);
    this.kbps = Math.min(between(Number(startKbps) || START_KBPS, MIN_KBPS, 4000), this.maxKbps);
    this.started = this.opened = this.closed = false;
    this.unstable = false;
    this.timer = null;
    this.beat = null;
    this.unhook = null; // ends the subscription at the meeting servers (not "off": that name takes a listener away)
    // messages
    this.n = 0;
    this.sentAt = new Map();
    this.seen = new Set();
    this.seenOrder = [];
    this.maxSeen = 0;
    this.seenCount = 0;
    this.heardN = 0;
    this.heardNAt = 0;
    this.lastHeardAt = 0;
    this.lastMainAt = 0;
    this.lastSendAt = -GAP_MS;
    this.recent = []; // when the last messages went out
    this.lastProbeAt = -PROBE_MS;
    this.lastAdaptAt = 0;
    this.allow = MAX_MESSAGE; // the first picture goes out whole
    this.lastFill = 0;
    this.sentBytes = 0;
    this.usedBytes = 0;
    // servers
    this.primary = -1;
    this.follow = -1;
    this.rtts = new Map();
    this.probes = new Map();
    this.probeId = 0;
    this.slowRounds = 0;
    this.rtt = 0;
    this.minRtt = Infinity;
    this.minRttAt = 0;
    // reliable records
    this.outSeq = 0;
    this.unacked = [];
    this.flying = 0;
    this.resent = 0;
    this.resentBefore = 0;
    this.inNext = 1;
    this.inWaiting = new Map();
    this.channels = new Map();
    this.nextId = this.lead ? 2 : 1;
    // pictures
    this.videoOut = [];
    this.videoBytes = 0;
    this.frameOut = 0;
    this.dropUntilKey = false;
    this.keySentAt = -5000;
    this.keyAsks = 0;
    this.vin = null;
    this.lastFrame = 0;
    this.needKey = false;
    this.keyAskedAt = 0;
    this.gaps = 0;
    this.coolUntil = 0;
    this.openedAt = 0;
  }

  start() {
    if (this.started || this.closed) return;
    this.started = true;
    this.lastFill = this.lastAdaptAt = this.minRttAt = this.now();
    this.unhook = this.transport.subscribeRaw(this.recvTopic, (bytes, index) => this._receive(bytes, index));
    if (!this.timers) return;
    this.beat = setInterval(() => this._beat(), BEAT_MS);
    this._beat();
  }

  // A channel of this side's making; the other side learns of it through the "channel" event.
  channel(label, { loose = false, bulk } = {}) {
    const id = this.nextId;
    this.nextId += 2;
    const heavy = bulk === undefined ? /^(file|get):/.test(label) : !!bulk;
    const ch = new LaneChannel(this, id, String(label), { loose, bulk: heavy });
    this.channels.set(id, ch);
    ch.queue.push({ kind: K_OPEN, bytes: concat(Uint8Array.of((loose ? 1 : 0) | (heavy ? 2 : 0)), utf8(String(label))), at: 0 });
    Promise.resolve().then(() => ch._opened());
    this._wake();
    return ch;
  }

  // One encoded picture. False when it was not taken: the lane is behind, and it will ask for
  // a picture that needs no earlier one ("key") once it has caught up.
  sendVideo(bytes, { key = false, codec = 0, ts = 0 } = {}) {
    if (this.closed || !bytes || !bytes.length) return false;
    if (this.dropUntilKey && !key) return false;
    if (!key && this.videoBytes > Math.max(60000, this.kbps * 190)) {
      this.dropUntilKey = true;
      this.emit('key');
      return false;
    }
    if (key) {
      // an older picture still waiting is of no use once a fresh start follows it
      this.videoOut = this.videoOut.filter((f) => f.at > 0);
      this.videoBytes = this.videoOut.reduce((sum, f) => sum + f.bytes.length - f.at, 0);
      this.keySentAt = this.now();
    }
    this.dropUntilKey = false;
    this.videoOut.push({ frame: ++this.frameOut, bytes, at: 0, flags: (key ? 1 : 0) | ((codec & 7) << 1), ts: ts >>> 0, queuedAt: this.now() });
    this.videoBytes += bytes.length;
    this._wake();
    return true;
  }

  // The picture cannot be shown from here on (the decoder gave up): ask for a fresh start.
  askKey() {
    this._hole();
  }

  // How far behind the pictures are, in milliseconds: the screen sender skips frames by it.
  videoBacklogMs() {
    if (!this.videoOut.length) return 0;
    return Math.max(this.now() - this.videoOut[0].queuedAt, Math.round(this.videoBytes / (this.kbps / 8)));
  }

  // Whether a file is still on its way through this lane, in either direction.
  carrying() {
    for (const ch of this.channels.values()) if (ch.bulk && (ch.readyState !== 'closed' || ch.queue.length)) return true;
    return false;
  }

  lineName() {
    const index = this.lead ? this.primary : this.follow;
    return index >= 0 && this.transport.lineName ? this.transport.lineName(index) : '';
  }

  close() {
    if (this.closed) return;
    if (this.started && this.opened) this._flush(true);
    this.closed = true;
    clearTimeout(this.timer);
    clearInterval(this.beat);
    this.timer = this.beat = null;
    if (this.unhook) this.unhook();
    this.unhook = null;
    for (const ch of this.channels.values()) ch._shut();
    this.channels.clear();
    this.videoOut = [];
    this.unacked = [];
  }

  // Unit tests: one turn of everything the timers would do.
  pump() {
    this._beat();
    this._flush();
  }

  // ---- timing -----------------------------------------------------------------------------

  // What is waiting should not wait: input, a picture, a request for a fresh picture.
  _urgent() {
    if (this.videoOut.length || (this.needKey && this.now() - this.keyAskedAt >= 400)) return true;
    for (const ch of this.channels.values()) if (ch.latest || (!ch.bulk && ch.queue.length)) return true;
    return false;
  }

  // Milliseconds until the next message may leave. Never more than PER_SECOND in any second;
  // file contents and confirmations keep an even pace, everything urgent leaves at once.
  _wait(now, urgent = this._urgent()) {
    while (this.recent.length && this.recent[0] <= now - 1000) this.recent.shift();
    const room = this.recent.length < PER_SECOND ? 0 : this.recent[0] + 1000 - now;
    return Math.max(0, room, this.lastSendAt + (urgent ? URGENT_GAP_MS : GAP_MS) - now);
  }

  // The screen sender asks before it encodes a picture: one that would only wait is skipped.
  sendIn() {
    return this._wait(this.now(), true);
  }

  _wake() {
    if (!this.started || this.closed || !this.timers) return;
    const at = this.now() + this._wait(this.now());
    if (this.timer) {
      if (this.timerAt <= at) return;
      clearTimeout(this.timer); // something urgent came up: the message leaves sooner
    }
    this.timerAt = at;
    this.timer = setTimeout(() => {
      this.timer = null;
      this._flush();
    }, Math.max(0, at - this.now()));
  }

  _beat() {
    if (!this.started || this.closed) return;
    const now = this.now();
    if (!this.opened) {
      // both sides call out on every server until one call is heard
      if (now - this.lastProbeAt >= 500) {
        this.lastProbeAt = now;
        for (const index of this.transport.rawLines()) this._probe(index, now);
      }
      return;
    }
    const silent = now - this.lastHeardAt;
    if (silent > LOST_MS) {
      this.emit('lost');
      return;
    }
    if (silent > QUIET_MS !== this.unstable) {
      this.unstable = silent > QUIET_MS;
      this.emit('unstable', this.unstable);
    }
    if (now - this.lastProbeAt >= PROBE_MS) {
      this.lastProbeAt = now;
      this._round(now);
    }
    if (now - this.lastAdaptAt >= 1000) {
      this.lastAdaptAt = now;
      this._adapt(now);
    }
    if (this.timers && now - this.lastSendAt >= IDLE_MS) this._flush();
  }

  // ---- which server -----------------------------------------------------------------------

  _line() {
    const up = this.transport.rawLines();
    if (!up.length) return -1;
    if (!this.lead) return up.includes(this.follow) ? this.follow : up[0];
    if (up.includes(this.primary)) return this.primary;
    let best = -1;
    for (const i of up) if (this.rtts.has(i) && (best < 0 || this.rtts.get(i).ms < this.rtts.get(best).ms)) best = i;
    this.primary = best >= 0 ? best : up[0];
    return this.primary;
  }

  _probe(index, now) {
    const id = ++this.probeId;
    this.probes.set(id, { t: now, index });
    if (this.probes.size > 64) this.probes.delete(this.probes.keys().next().value);
    this._aside(index, now, (w) => {
      w.u8(T_PROBE);
      w.u32(id);
    });
  }

  _timed(index, ms, now) {
    const old = this.rtts.get(index);
    this.rtts.set(index, { ms: old ? old.ms * 0.6 + ms * 0.4 : ms, at: now });
  }

  // The desk looks at the other servers every few seconds and moves when the present one has
  // gone quiet or has become much slower than another.
  _round(now) {
    const up = this.transport.rawLines();
    if (!this.lead) {
      if (now - this.lastMainAt > QUIET_MS) for (const i of up) this._probe(i, now); // keeps the desk's choice open
      return;
    }
    for (const i of up) if (i !== this.primary) this._probe(i, now);
    const fresh = (r) => !!r && now - r.at < PROBE_MS * 2.5;
    let best = -1;
    for (const i of up) {
      if (i === this.primary || !fresh(this.rtts.get(i))) continue;
      if (best < 0 || this.rtts.get(i).ms < this.rtts.get(best).ms) best = i;
    }
    if (best < 0) return;
    const mine = this.rtts.get(this.primary);
    const slow = fresh(mine) && mine.ms > this.rtts.get(best).ms * 1.6 + 80;
    this.slowRounds = slow ? this.slowRounds + 1 : 0;
    if (now - this.lastMainAt > QUIET_MS || this.slowRounds >= 2 || !up.includes(this.primary)) {
      this.primary = best;
      this.slowRounds = 0;
      this.minRtt = Infinity;
      this.emit('line', best);
      this._wake();
    }
  }

  // ---- how much ---------------------------------------------------------------------------

  // Once a second: less when pictures were lost, messages had to go again or answers come late;
  // a little more when all of the allowance was used and none of that happened.
  _adapt(now) {
    const asked = this.keyAsks > 0 && now - this.openedAt > 5000;
    this.keyAsks = 0;
    const again = this.resent - this.resentBefore;
    this.resentBefore = this.resent;
    const used = this.usedBytes;
    this.usedBytes = 0;
    if (now - this.minRttAt > 60000) {
      this.minRtt = this.rtt || Infinity;
      this.minRttAt = now;
    }
    const late = this.rtt > 0 && this.rtt > this.minRtt + 600;
    let next = this.kbps;
    if (asked || late || again > 6) {
      if (now >= this.coolUntil) {
        next = Math.max(MIN_KBPS, Math.round(this.kbps * 0.7));
        this.coolUntil = now + 3000;
      }
    } else if (now >= this.coolUntil && used > this.kbps * 125 * 0.55) {
      next = Math.min(this.maxKbps, Math.round(this.kbps * 1.07 + 15));
    }
    if (next === this.kbps) return;
    this.kbps = next;
    this.emit('rate', next);
  }

  // ---- sending ----------------------------------------------------------------------------

  _head(w, now, flags) {
    w.u8(flags);
    w.u32(this.inNext - 1);
    w.u32(this.heardN);
    w.u16(Math.min(65535, Math.max(0, now - this.heardNAt)));
    w.u32(this.seenCount);
  }

  _seal(index, plain, now) {
    const n = ++this.n;
    const sealed = gcm(this.sendKey, nonceFor(n)).encrypt(plain);
    const out = new Uint8Array(9 + sealed.length);
    out[0] = MAGIC;
    new DataView(out.buffer).setBigUint64(1, BigInt(n));
    out.set(sealed, 9);
    this.sentAt.set(n, { t: now, index });
    if (this.sentAt.size > 96) this.sentAt.delete(this.sentAt.keys().next().value);
    this.sentBytes += out.length;
    return out;
  }

  // A short message beside the main flow: a probe or its echo, on a server of its own choosing.
  _aside(index, now, fill) {
    const w = new Writer(HEADER + 32);
    this._head(w, now, 0);
    fill(w);
    this.transport.publishRaw(this.sendTopic, this._seal(index, w.done(), now), index);
  }

  _pending() {
    if (this.videoOut.length || (this.needKey && this.now() - this.keyAskedAt >= 400)) return true;
    for (const ch of this.channels.values()) if (ch.queue.length || ch.latest) return true;
    return false;
  }

  _flush(final = false) {
    if (!this.started || this.closed || (!this.opened && !final)) return false;
    const now = this.now();
    const index = this._line();
    if (index < 0) return false;
    // The allowance fills at the present rate and never holds more than half a second of it.
    this.allow = Math.min(this.allow + Math.max(0, now - this.lastFill) * (this.kbps / 8), this.kbps * 62.5, MAX_MESSAGE);
    this.lastFill = now;
    const room = final ? MAX_MESSAGE : between(Math.floor(this.allow), 1200, MAX_MESSAGE);
    const limit = HEADER + room;
    const w = new Writer(limit + 8);
    this._head(w, now, F_MAIN);
    if (final) w.u8(T_BYE);
    if (this.needKey && now - this.keyAskedAt >= 400) {
      w.u8(T_KEY);
      this.keyAskedAt = now;
    }
    for (const ch of this.channels.values()) {
      if (!ch.latest || w.at + 5 + ch.latest.length > limit) continue;
      w.u8(T_LOOSE);
      w.u16(ch.id);
      w.u16(ch.latest.length);
      w.bytes(ch.latest);
      ch.latest = null;
    }
    this._fillReliable(w, limit, now, false);
    // file contents waiting: the picture leaves them a share
    let heavy = false;
    for (const ch of this.channels.values()) if (ch.bulk && ch.queue.length) heavy = true;
    this._fillVideo(w, heavy ? w.at + Math.floor((limit - w.at) * 0.6) : limit);
    this._fillReliable(w, limit, now, true);
    const used = w.at - HEADER;
    this.allow = Math.max(0, this.allow - used);
    this.usedBytes += used;
    this.lastSendAt = now;
    this.recent.push(now);
    const out = this._seal(index, w.done(), now);
    this.transport.publishRaw(this.sendTopic, out, index);
    if (final) this.transport.publishRaw(this.sendTopic, out, index); // the same message twice: one may get lost
    else if (this._pending()) this._wake();
    return true;
  }

  _fillReliable(w, limit, now, bulk) {
    if (!bulk) {
      // what was sent and not confirmed in time goes again, before anything new
      const wait = between(this.rtt * 2 + 300, 800, 4000);
      for (const u of this.unacked) {
        if (now - u.sentAt < wait) continue;
        if (w.at + u.body.length > limit) break;
        w.bytes(u.body);
        u.sentAt = now;
        this.resent += 1;
      }
    }
    const full = () => this.unacked.length >= 600 || this.flying > Math.max(96000, this.kbps * 250);
    for (const ch of [...this.channels.values()]) {
      if (ch.bulk !== bulk) continue;
      while (ch.queue.length && !full()) {
        const head = ch.queue[0];
        const rest = head.bytes.length - head.at;
        const space = limit - w.at - 10;
        if (space < Math.min(rest, 64)) return;
        const take = Math.min(rest, space, 60000);
        const more = head.at + take < head.bytes.length;
        const seq = ++this.outSeq;
        const from = w.at;
        w.u8(T_RELIABLE);
        w.u32(seq);
        w.u16(ch.id);
        w.u8(head.kind | (more ? 0x80 : 0));
        w.u16(take);
        w.bytes(head.bytes.subarray(head.at, head.at + take));
        const data = head.kind === K_TEXT || head.kind === K_BYTES ? take : 0;
        this.unacked.push({ seq, body: w.buf.slice(from, w.at), sentAt: now, ch, size: data });
        this.flying += take;
        head.at += take;
        if (!more) ch.queue.shift();
      }
      // a channel that was closed here leaves once its last word is on its way
      if (ch.readyState === 'closed' && !ch.queue.length) this.channels.delete(ch.id);
    }
  }

  _fillVideo(w, limit) {
    while (this.videoOut.length) {
      const head = this.videoOut[0];
      const rest = head.bytes.length - head.at;
      const space = limit - w.at - 20;
      if (space < Math.min(rest, 200)) return;
      const take = Math.min(rest, space, 60000);
      w.u8(T_VIDEO);
      w.u32(head.frame);
      w.u32(head.at);
      w.u32(head.bytes.length);
      w.u8(head.flags);
      w.u32(head.ts);
      w.u16(take);
      w.bytes(head.bytes.subarray(head.at, head.at + take));
      head.at += take;
      this.videoBytes -= take;
      if (head.at >= head.bytes.length) this.videoOut.shift();
    }
  }

  // ---- receiving --------------------------------------------------------------------------

  _receive(bytes, index) {
    if (this.closed || !bytes || bytes.length < 9 + 16 + HEADER || bytes[0] !== MAGIC) return;
    const big = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength).getBigUint64(1);
    if (big > 0xffffffffffffn) return;
    const n = Number(big);
    if (this.seen.has(n) || n + 4096 < this.maxSeen) return;
    let plain;
    try {
      plain = gcm(this.recvKey, nonceFor(n)).decrypt(bytes.subarray(9));
    } catch {
      return; // not sealed with this session's key
    }
    const now = this.now();
    this.seen.add(n);
    this.seenOrder.push(n);
    if (this.seenOrder.length > 4096) this.seen.delete(this.seenOrder.shift());
    this.seenCount += 1;
    this.maxSeen = Math.max(this.maxSeen, n);
    this.lastHeardAt = now;
    if (n > this.heardN) {
      this.heardN = n;
      this.heardNAt = now;
    }
    let bye = false;
    let confirm = false;
    try {
      const r = new Reader(plain);
      const flags = r.u8();
      this._acked(r.u32());
      const echoN = r.u32();
      const hold = r.u16();
      r.u32(); // how many of this side's messages the other has seen
      const sent = this.sentAt.get(echoN);
      if (sent && sent.index === index && hold < 2000) {
        const ms = now - sent.t - hold;
        if (ms >= 0 && ms < 20000) {
          this.sentAt.delete(echoN);
          this._timed(sent.index, ms, now);
          this.rtt = this.rtt ? this.rtt * 0.8 + ms * 0.2 : ms;
          this.minRtt = Math.min(this.minRtt, this.rtt);
        }
      }
      if (flags & F_MAIN) {
        this.follow = index;
        this.lastMainAt = now;
      } else if (this.follow < 0) {
        this.follow = index;
      }
      if (this.lead && this.primary < 0) this.primary = index; // heard here first: this server works
      while (r.left() > 0) {
        const type = r.u8();
        if (type === T_RELIABLE) {
          const seq = r.u32();
          const id = r.u16();
          const kind = r.u8();
          this._reliableIn(seq, id, kind & 0x7f, !!(kind & 0x80), r.bytes(r.u16()));
          confirm = true;
        } else if (type === T_VIDEO) {
          const frame = r.u32();
          const offset = r.u32();
          const total = r.u32();
          const vflags = r.u8();
          const ts = r.u32();
          this._videoIn(frame, offset, total, vflags, ts, r.bytes(r.u16()));
        } else if (type === T_LOOSE) {
          const ch = this.channels.get(r.u16());
          const body = r.bytes(r.u16());
          if (ch && ch.readyState !== 'closed') ch._emit('message', { data: fromUtf8(body) });
        } else if (type === T_KEY) {
          this.keyAsks += 1;
          if (now - this.keySentAt > 1200) {
            this.keySentAt = now;
            this.emit('key');
          }
        } else if (type === T_PROBE) {
          const id = r.u32();
          this._aside(index, now, (w) => {
            w.u8(T_ECHO);
            w.u32(id);
          });
        } else if (type === T_ECHO) {
          const probe = this.probes.get(r.u32());
          if (probe) {
            this._timed(probe.index, now - probe.t, now);
            if (this.lead && this.primary < 0) this.primary = probe.index;
          }
        } else if (type === T_BYE) {
          bye = true;
        } else {
          break; // a record from a newer Perch: the rest of this message is left unread
        }
      }
    } catch {
      // a message cut short: what was read stands
    }
    if (!this.opened) {
      this.opened = true;
      this.openedAt = now;
      this.lastMainAt = now;
      this.emit('open');
    }
    if (this.unstable) {
      this.unstable = false;
      this.emit('unstable', false);
    }
    if (bye) this.emit('bye');
    else if (confirm || this._pending()) this._wake();
  }

  _acked(ack) {
    while (this.unacked.length && this.unacked[0].seq <= ack) {
      const u = this.unacked.shift();
      this.flying -= u.body.length - 10;
      if (u.size) u.ch._confirmed(u.size);
    }
  }

  _reliableIn(seq, id, kind, more, body) {
    if (seq < this.inNext || this.inWaiting.has(seq)) return;
    if (seq !== this.inNext) {
      if (this.inWaiting.size < 4096) this.inWaiting.set(seq, { id, kind, more, body });
      return;
    }
    this.inNext += 1;
    this._deliver(id, kind, more, body);
    while (this.inWaiting.has(this.inNext)) {
      const r = this.inWaiting.get(this.inNext);
      this.inWaiting.delete(this.inNext);
      this.inNext += 1;
      this._deliver(r.id, r.kind, r.more, r.body);
    }
  }

  _deliver(id, kind, more, body) {
    let ch = this.channels.get(id);
    if (kind === K_OPEN) {
      if (ch || !body.length) return;
      ch = new LaneChannel(this, id, fromUtf8(body.subarray(1)), { loose: !!(body[0] & 1), bulk: !!(body[0] & 2) });
      ch.readyState = 'open';
      this.channels.set(id, ch);
      this.emit('channel', ch);
      return;
    }
    if (!ch || ch.readyState === 'closed') return;
    if (kind === K_CLOSE) {
      this.channels.delete(id);
      ch._shut();
      return;
    }
    ch.parts.push(body);
    if (more) return;
    const whole = ch.parts.length === 1 ? ch.parts[0].slice() : concat(...ch.parts);
    ch.parts = [];
    ch._emit('message', { data: kind === K_TEXT ? fromUtf8(whole) : whole.buffer });
  }

  // Pieces of one picture arrive in order. A picture that builds on the one before is of no
  // use after a hole, so it is held back and the sender is asked to start afresh.
  _videoIn(frame, offset, total, flags, ts, body) {
    const key = !!(flags & 1);
    let cur = this.vin;
    if (cur && frame < cur.frame) return;
    if (!cur || frame !== cur.frame) {
      if (offset !== 0) return this._hole();
      cur = this.vin = { frame, got: 0, parts: [] };
    }
    if (offset < cur.got) return;
    if (offset > cur.got) return this._hole();
    cur.parts.push(body);
    cur.got += body.length;
    if (cur.got < total) return;
    const data = cur.parts.length === 1 ? cur.parts[0] : concat(...cur.parts);
    cur.parts = [];
    cur.got = Infinity; // whole: a late copy of one of its pieces is ignored
    if (!key && (this.needKey || frame !== this.lastFrame + 1)) return this._hole();
    this.needKey = false;
    this.lastFrame = frame;
    this.emit('video', { data, key, codec: (flags >> 1) & 7, ts });
  }

  _hole() {
    if (!this.needKey) {
      this.needKey = true;
      this.keyAskedAt = 0;
      this.gaps += 1;
    }
    this._wake();
  }
}

module.exports = { Lane, LaneChannel, laneKeys, laneTopics, GAP_MS, MAX_KBPS };
