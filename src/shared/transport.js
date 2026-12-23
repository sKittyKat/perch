'use strict';
// The meeting point two desks use to find each other: a few free public MQTT brokers.
// Every message goes to all of them and duplicates are dropped on arrival, so one broker
// being down or slow does not matter. Brokers only ever see the handshake of pake.js and
// encrypted envelopes. Screen, input and files pass through them only when two networks refuse
// every direct connection, sealed, as lane.js describes.

const mqttModule = require('mqtt');
// The browser build of mqtt.js exposes its API on `default`; the Node build exposes it directly.
const mqtt = mqttModule.connect ? mqttModule : mqttModule.default;
const { sha256 } = require('@noble/hashes/sha2');
const { Emitter } = require('./emitter');
const { toHex, utf8, randomBytes } = require('./bytes');

const DEFAULT_BROKERS = [
  'wss://broker.emqx.io:8084/mqtt',
  'wss://broker.hivemq.com:8884/mqtt',
  'wss://test.mosquitto.org:8081/mqtt',
];

const PREFIX = 'perch/v1/';
const MAX_MESSAGE_BYTES = 96 * 1024;
const MAX_RAW_BYTES = 128 * 1024;

function knockTopic(deskId) {
  return PREFIX + 'd/' + toHex(sha256(utf8('perch/desk/' + deskId))).slice(0, 32);
}

function sessionTopics(sidHex) {
  return { toHost: PREFIX + 's/' + sidHex + '/h', toViewer: PREFIX + 's/' + sidHex + '/v' };
}

class Transport extends Emitter {
  constructor({ urls } = {}) {
    super();
    this.urls = urls && urls.length ? urls : DEFAULT_BROKERS;
    this.clients = [];
    this.topics = new Map(); // topic -> Set of handlers
    this.raw = new Map(); // topic -> Set of handlers that take sealed bytes and the server they came from
    this.seen = new Set();
    this.seenOrder = [];
    this.started = false;
  }

  get connected() {
    return this.clients.filter((c) => c.connected).length;
  }

  start() {
    if (this.started) return;
    this.started = true;
    for (const url of this.urls) {
      const index = this.clients.length;
      let client;
      try {
        client = mqtt.connect(url, {
          clientId: 'perch_' + toHex(randomBytes(8)),
          clean: true,
          keepalive: 45,
          reconnectPeriod: 4000,
          connectTimeout: 12000,
          resubscribe: false,
        });
      } catch (err) {
        console.warn('[perch] broker address rejected:', url, err.message);
        continue;
      }
      client.on('connect', () => {
        const topics = [...this.topics.keys()];
        if (topics.length) client.subscribe(topics, { qos: 1 });
        const raw = [...this.raw.keys()];
        if (raw.length) client.subscribe(raw, { qos: 0 });
        this.emit('status', this.connected);
      });
      client.on('close', () => this.emit('status', this.connected));
      client.on('error', () => {}); // mqtt.js keeps retrying; status reflects the result
      client.on('message', (topic, payload) => this._receive(topic, payload, index));
      client.perchUrl = url;
      this.clients.push(client);
    }
  }

  stop() {
    this.started = false;
    for (const client of this.clients) client.end(true);
    this.clients = [];
    this.emit('status', 0);
  }

  // Resolves true once at least one broker is connected, false after the timeout.
  whenOnline(timeoutMs = 8000) {
    if (this.connected) return Promise.resolve(true);
    return new Promise((resolve) => {
      const off = this.on('status', (count) => {
        if (!count) return;
        clearTimeout(timer);
        off();
        resolve(true);
      });
      const timer = setTimeout(() => {
        off();
        resolve(false);
      }, timeoutMs);
    });
  }

  // Returns { off, ready }. `ready` resolves when a broker has confirmed the subscription
  // (or after a short wait), so a reply sent right afterwards is not missed.
  subscribe(topic, handler) {
    let set = this.topics.get(topic);
    const first = !set;
    if (first) {
      set = new Set();
      this.topics.set(topic, set);
    }
    set.add(handler);

    let ready = Promise.resolve();
    if (first) {
      ready = new Promise((resolve) => {
        const timer = setTimeout(resolve, 1500);
        let asked = 0;
        for (const client of this.clients) {
          if (!client.connected) continue;
          asked++;
          client.subscribe(topic, { qos: 1 }, (err) => {
            if (!err) {
              clearTimeout(timer);
              resolve();
            }
          });
        }
        if (!asked) {
          clearTimeout(timer);
          resolve();
        }
      });
    }

    const off = () => {
      const current = this.topics.get(topic);
      if (!current) return;
      current.delete(handler);
      if (current.size) return;
      this.topics.delete(topic);
      for (const client of this.clients) if (client.connected) client.unsubscribe(topic);
    };
    return { off, ready };
  }

  // Sends to every connected broker. Returns how many took it.
  publish(topic, message) {
    const payload = JSON.stringify({ i: toHex(randomBytes(8)), ...message });
    let sent = 0;
    for (const client of this.clients) {
      if (!client.connected) continue;
      client.publish(topic, payload, { qos: 1 });
      sent++;
    }
    return sent;
  }

  // ---- sealed bytes on one server at a time (lane.js) -------------------------------------

  // The servers that are connected right now, by their place in the list.
  rawLines() {
    const up = [];
    this.clients.forEach((client, index) => client.connected && up.push(index));
    return up;
  }

  lineName(index) {
    const client = this.clients[index];
    try {
      return client ? new URL(client.perchUrl).hostname : '';
    } catch {
      return '';
    }
  }

  // handler(bytes, index). Returns a function that stops it.
  subscribeRaw(topic, handler) {
    let set = this.raw.get(topic);
    if (!set) {
      set = new Set();
      this.raw.set(topic, set);
      for (const client of this.clients) if (client.connected) client.subscribe(topic, { qos: 0 });
    }
    set.add(handler);
    return () => {
      const current = this.raw.get(topic);
      if (!current) return;
      current.delete(handler);
      if (current.size) return;
      this.raw.delete(topic);
      for (const client of this.clients) if (client.connected) client.unsubscribe(topic);
    };
  }

  publishRaw(topic, bytes, index) {
    const client = this.clients[index];
    if (!client || !client.connected) return false;
    client.publish(topic, bytes, { qos: 0 });
    return true;
  }

  _receive(topic, payload, index) {
    const raw = this.raw.get(topic);
    if (raw) {
      if (payload.length > MAX_RAW_BYTES) return;
      const bytes = new Uint8Array(payload.buffer, payload.byteOffset, payload.byteLength);
      for (const handler of [...raw]) {
        try {
          handler(bytes, index);
        } catch (err) {
          console.error('[perch] lane handler failed:', err);
        }
      }
      return;
    }
    if (payload.length > MAX_MESSAGE_BYTES) return;
    const handlers = this.topics.get(topic);
    if (!handlers) return;
    let message;
    try {
      message = JSON.parse(payload.toString());
    } catch {
      return;
    }
    if (!message || typeof message.i !== 'string' || message.i.length > 64) return;
    const key = topic + '|' + message.i;
    if (this.seen.has(key)) return;
    this.seen.add(key);
    this.seenOrder.push(key);
    if (this.seenOrder.length > 2000) this.seen.delete(this.seenOrder.shift());
    for (const handler of [...handlers]) {
      try {
        handler(message);
      } catch (err) {
        console.error('[perch] message handler failed:', err);
      }
    }
  }
}

module.exports = { Transport, DEFAULT_BROKERS, knockTopic, sessionTopics };
