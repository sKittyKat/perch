'use strict';
// The relay: the way in that works from every network.
//
// Two networks that refuse every direct attempt can still each write out to a relay server,
// which passes the packets on. They stay encrypted end to end; the relay sees who talks to
// whom and how much, never what. With a relay in place a desk can be reached from any network
// that lets a device onto the web at all.
//
// Cloudflare runs such relays (TURN) around the world, also on port 443, and gives 1,000 GB a
// month free of charge. The desk's owner makes a TURN key in their own Cloudflare account and
// enters its two values in Settings. The key never leaves this PC: the desk asks Cloudflare
// for a user and password that work for two days, and only those go to a visitor, after the
// visitor has proved the desk's password.

const API = 'https://rtc.live.cloudflare.com/v1/turn/keys/';
const DASHBOARD = 'https://dash.cloudflare.com/?to=/:account/realtime/turn';
const LIFE_S = 172800; // two days, the longest Cloudflare gives
const FRESH_MS = 24 * 3600 * 1000; // a session starts with at least this much left
const SPARE_MS = 10 * 60 * 1000; // older details are still worth offering when new ones fail
const KEY_ID = /^[A-Za-z0-9_-]{8,80}$/;
const SECRET = /^[\x21-\x7e]{16,400}$/;

const WHY = {
  refused: 'Cloudflare refused this key: check the key ID and the secret',
  unknown: 'Cloudflare does not know this key ID',
  unreachable: 'Cloudflare could not be reached from this PC',
  odd: 'Cloudflare answered with something that is not a relay address',
};

// Of the addresses Cloudflare lists, three reach it from every network: its usual port, the
// web's port over UDP, and the web's own TLS port for networks that let nothing else out.
// Asking at all of them would only make each session start slower.
const BEST = [/^turn:[^?]+:3478\?transport=udp$/i, /^turn:[^?]+:443\?transport=udp$/i, /^turns:[^?]+:443\?transport=tcp$/i];

// What Cloudflare sent, cut down to what a session may use: relay addresses with their user
// and password. Port 53 is left out, since browsers refuse to write to it.
function relayServers(body) {
  const out = [];
  const list = body && Array.isArray(body.iceServers) ? body.iceServers : body && body.iceServers ? [body.iceServers] : [];
  for (const s of list) {
    if (!s || typeof s.username !== 'string' || typeof s.credential !== 'string' || !s.username || !s.credential) continue;
    const all = []
      .concat(s.urls || [])
      .map((u) => String(u).trim())
      .filter((u) => /^turns?:[A-Za-z0-9.-]+(:\d{1,5})?(\?transport=(udp|tcp))?$/i.test(u) && !/:53(\?|$)/.test(u));
    const best = BEST.map((shape) => all.find((u) => shape.test(u))).filter(Boolean);
    const urls = best.length >= 2 ? best : all.slice(0, 4);
    if (urls.length && s.username.length <= 512 && s.credential.length <= 512) out.push({ urls, username: s.username, credential: s.credential });
  }
  return out.slice(0, 2);
}

class Relay {
  // key():   the stored key as { keyId, secret }, or null when none is set up
  // fetch:   how to reach Cloudflare (the app's own network stack)
  constructor({ key, fetch, api = API, now = Date.now, life = LIFE_S }) {
    this.key = key;
    this.fetch = fetch;
    this.api = String(api || API);
    this.now = now;
    this.life = life;
    this.cache = null; // { keyId, servers, until }
    this.asking = null;
    this.last = null; // { ok, why, at }
  }

  // Relay addresses to offer in a session; an empty list when there is none to offer.
  // Details already fetched are used for a day, so a session rarely waits for Cloudflare.
  async servers(wait = 3000) {
    const key = this.key();
    if (!key) {
      this.cache = null;
      this.last = null;
      return [];
    }
    const kept = this.cache && this.cache.keyId === key.keyId ? this.cache : null;
    const left = kept ? kept.until - this.now() : 0;
    if (left > FRESH_MS) return kept.servers;
    const fresh = await this._ask(key, wait);
    if (fresh) return fresh;
    return left > SPARE_MS ? kept.servers : [];
  }

  // Asks Cloudflare now, whatever is kept. For the Test button and right after a key is saved.
  async test(wait = 8000) {
    const key = this.key();
    if (!key) return { ok: false, why: 'No key is set up' };
    this.cache = null;
    const servers = await this._ask(key, wait);
    return servers ? { ok: true, servers } : { ok: false, why: (this.last && this.last.why) || WHY.unreachable };
  }

  _ask(key, wait) {
    if (this.asking && this.asking.keyId === key.keyId) return this.asking.promise;
    const promise = this._fetch(key, wait).finally(() => {
      if (this.asking && this.asking.promise === promise) this.asking = null;
    });
    this.asking = { keyId: key.keyId, promise };
    return promise;
  }

  async _fetch(key, wait) {
    const abort = new AbortController();
    const timer = setTimeout(() => abort.abort(), wait);
    let why = WHY.unreachable;
    try {
      const res = await this.fetch(this.api + encodeURIComponent(key.keyId) + '/credentials/generate-ice-servers', {
        method: 'POST',
        headers: { Authorization: 'Bearer ' + key.secret, 'Content-Type': 'application/json' },
        body: JSON.stringify({ ttl: this.life }),
        signal: abort.signal,
      });
      if (res.ok) {
        const servers = relayServers(await res.json().catch(() => null));
        if (servers.length) {
          // a minute is taken off, so details are never offered in their last moments
          this.cache = { keyId: key.keyId, servers, until: this.now() + this.life * 1000 - 60000 };
          this.last = { ok: true, why: '', at: this.now() };
          return servers;
        }
        why = WHY.odd;
      } else if (res.status === 401 || res.status === 403) why = WHY.refused;
      else if (res.status === 404) why = WHY.unknown;
      else why = `Cloudflare answered with an error (${res.status})`;
    } catch {
      why = WHY.unreachable;
    } finally {
      clearTimeout(timer);
    }
    this.last = { ok: false, why, at: this.now() };
    return null;
  }

  // For the settings screen and the connection log.
  status() {
    const key = this.key();
    if (!key) return { set: false, ok: false, why: '', keyId: '' };
    return { set: true, ok: !!(this.last && this.last.ok), why: this.last && !this.last.ok ? this.last.why : '', keyId: key.keyId };
  }

  forget() {
    this.cache = null;
    this.last = null;
  }

  // Takes over what another relay object has just fetched, such as the trial of a new key.
  adopt(other) {
    this.cache = other.cache;
    this.last = other.last;
  }
}

const validKey = (keyId, secret) => KEY_ID.test(String(keyId || '')) && SECRET.test(String(secret || ''));

module.exports = { Relay, relayServers, validKey, DASHBOARD, WHY };
