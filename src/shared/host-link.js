'use strict';
// The desk's side of pairing: listen for knocks on this desk's ID, run the password
// handshake, count wrong guesses, and hand out an encrypted channel on success.

const pake = require('./pake');
const { Emitter } = require('./emitter');
const { SecureChannel } = require('./channel');
const { knockTopic, sessionTopics } = require('./transport');
const { toHex, fromHex, toB64, fromB64, randomBytes } = require('./bytes');

const HANDSHAKE_TIMEOUT_MS = 25000;
const MAX_PENDING = 8;

// Slows down password guessing: after `max` wrong passwords inside `windowMs`, knocks are
// refused for a while, and the wait doubles each time it happens again.
class Limiter {
  constructor({ max = 5, windowMs = 5 * 60000, baseBlockMs = 60000, maxBlockMs = 15 * 60000, now = Date.now } = {}) {
    Object.assign(this, { max, windowMs, baseBlockMs, maxBlockMs, now });
    this.fails = [];
    this.blockMs = baseBlockMs;
    this.blockedUntil = 0;
  }

  fail() {
    const t = this.now();
    this.fails = this.fails.filter((at) => t - at < this.windowMs);
    this.fails.push(t);
    if (this.fails.length >= this.max) {
      this.blockedUntil = t + this.blockMs;
      this.blockMs = Math.min(this.blockMs * 2, this.maxBlockMs);
      this.fails = [];
    }
  }

  ok() {
    this.fails = [];
    this.blockMs = this.baseBlockMs;
  }

  // Seconds until knocks are accepted again (0 = open).
  blockedFor() {
    return Math.max(0, Math.ceil((this.blockedUntil - this.now()) / 1000));
  }
}

class HostLink extends Emitter {
  // secrets() returns [oneTimePrs | null, fixedPrs | null]
  constructor({ transport, deskId, secrets, limiter }) {
    super();
    this.transport = transport;
    this.deskId = String(deskId);
    this.secrets = secrets;
    this.limiter = limiter || new Limiter();
    this.pending = new Map();
    this.knockTimes = [];
    this.sub = null;
  }

  start() {
    if (this.sub) return;
    this.sub = this.transport.subscribe(knockTopic(this.deskId), (m) => this._onKnock(m));
  }

  stop() {
    if (this.sub) this.sub.off();
    this.sub = null;
    for (const entry of this.pending.values()) this._drop(entry);
  }

  _onKnock(m) {
    if (!m || m.t !== 'hello' || typeof m.sid !== 'string' || !/^[0-9a-f]{32}$/.test(m.sid)) return;
    if (typeof m.n !== 'string' || !/^[0-9a-f]{32}$/.test(m.n)) return;
    const topics = sessionTopics(m.sid);

    const known = this.pending.get(m.sid);
    if (known) {
      // The viewer repeats its knock when it missed our answer: answer again, unchanged.
      if (known.hi) this.transport.publish(topics.toViewer, known.hi);
      return;
    }

    const now = Date.now();
    this.knockTimes = this.knockTimes.filter((at) => now - at < 10000);
    if (this.knockTimes.length >= 12 || this.pending.size >= MAX_PENDING) return;
    this.knockTimes.push(now);

    const wait = this.limiter.blockedFor();
    if (wait > 0) {
      this.transport.publish(topics.toViewer, { t: 'busy', wait });
      return;
    }

    const hostNonce = randomBytes(16);
    const sid = pake.sessionId(this.deskId, fromHex(m.n), hostNonce);
    const slots = this.secrets().map((prs) => (prs ? pake.keypair(prs, sid) : { secret: null, pub: pake.decoyPub() }));
    const entry = { sidHex: m.sid, sid, slots, topics, hi: null, verdict: null, channel: null, timer: null, sub: null };
    this.pending.set(m.sid, entry);
    entry.timer = setTimeout(() => {
      if (!entry.channel) this._drop(entry);
    }, HANDSHAKE_TIMEOUT_MS);
    entry.sub = this.transport.subscribe(topics.toHost, (msg) => this._onSessionMessage(entry, msg));
    entry.hi = { t: 'hi', n: toHex(hostNonce), y: slots.map((s) => toB64(s.pub)) };
    entry.sub.ready.then(() => {
      if (this.pending.get(m.sid) === entry) this.transport.publish(topics.toViewer, entry.hi);
    });
  }

  _onSessionMessage(entry, m) {
    if (entry.channel) {
      if (m.t === 'auth' && entry.verdict) this.transport.publish(entry.topics.toViewer, entry.verdict);
      else entry.channel.receive(m);
      return;
    }
    if (!m || m.t !== 'auth') return;
    if (entry.verdict) {
      this.transport.publish(entry.topics.toViewer, entry.verdict);
      return;
    }

    let match = null;
    try {
      const viewerPub = fromB64(m.y);
      const tags = Array.isArray(m.g) ? m.g.map(fromB64) : [];
      entry.slots.forEach((slot, i) => {
        if (!slot.secret || match) return;
        const keys = pake.deriveKeys(pake.sharedSecret(slot.secret, viewerPub), entry.sid, viewerPub, slot.pub);
        if (pake.equalBytes(keys.viewerTag, tags[i])) match = { slot: i, keys };
      });
    } catch {
      match = null;
    }

    if (!match) {
      this.limiter.fail();
      entry.verdict = { t: 'no' };
      this.transport.publish(entry.topics.toViewer, entry.verdict);
      this.emit('rejected', { wait: this.limiter.blockedFor() });
      setTimeout(() => this._drop(entry), 4000); // stay briefly to repeat the verdict if asked
      return;
    }

    this.limiter.ok();
    entry.verdict = { t: 'ok', s: match.slot, g: toB64(match.keys.hostTag) };
    entry.channel = new SecureChannel({
      transport: this.transport,
      sendTopic: entry.topics.toViewer,
      sendKey: match.keys.hostToViewer,
      recvKey: match.keys.viewerToHost,
    });
    entry.channel.onClose = () => this._drop(entry);
    this.transport.publish(entry.topics.toViewer, entry.verdict);
    this.emit('session', { sid: entry.sidHex, slot: match.slot, channel: entry.channel });
  }

  _drop(entry) {
    clearTimeout(entry.timer);
    if (entry.sub) entry.sub.off();
    entry.sub = null;
    if (this.pending.get(entry.sidHex) === entry) this.pending.delete(entry.sidHex);
    if (entry.channel && !entry.channel.closed) {
      entry.channel.onClose = null;
      entry.channel.close();
    }
  }
}

module.exports = { HostLink, Limiter };
