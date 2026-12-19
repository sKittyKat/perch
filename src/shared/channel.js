'use strict';
// The encrypted channel two desks talk over once the password handshake has succeeded.
// AES-256-GCM with a separate key per direction; messages are numbered, delivered in
// order, and a number is accepted only once.

const { gcm } = require('@noble/ciphers/aes');
const { Emitter } = require('./emitter');
const { utf8, fromUtf8, toB64, fromB64 } = require('./bytes');

const GAP_WAIT_MS = 1500;

function nonceFor(counter) {
  const nonce = new Uint8Array(12);
  new DataView(nonce.buffer).setBigUint64(4, BigInt(counter));
  return nonce;
}

class SecureChannel extends Emitter {
  constructor({ transport, sendTopic, sendKey, recvKey }) {
    super();
    this.transport = transport;
    this.sendTopic = sendTopic;
    this.sendKey = sendKey;
    this.recvKey = recvKey;
    this.sent = 0;
    this.next = 1;
    this.waiting = new Map();
    this.gapTimer = null;
    this.closed = false;
    this.onClose = null;
  }

  send(message) {
    if (this.closed) return false;
    const n = ++this.sent;
    const sealed = gcm(this.sendKey, nonceFor(n)).encrypt(utf8(JSON.stringify(message)));
    return this.transport.publish(this.sendTopic, { t: 'm', n, c: toB64(sealed) }) > 0;
  }

  // Called with every raw envelope that arrives on this channel's topic.
  receive(envelope) {
    if (this.closed || !envelope || envelope.t !== 'm') return;
    const n = envelope.n;
    if (!Number.isSafeInteger(n) || n < this.next || this.waiting.has(n) || this.waiting.size > 256) return;
    let message;
    try {
      message = JSON.parse(fromUtf8(gcm(this.recvKey, nonceFor(n)).decrypt(fromB64(envelope.c))));
    } catch {
      return; // not sealed with our key: ignore
    }
    this.waiting.set(n, message);
    this._drain();
  }

  _drain() {
    while (this.waiting.has(this.next)) {
      const message = this.waiting.get(this.next);
      this.waiting.delete(this.next);
      this.next++;
      this.emit('message', message);
    }
    if (!this.waiting.size) {
      clearTimeout(this.gapTimer);
      this.gapTimer = null;
    } else if (!this.gapTimer && !this.closed) {
      // A message is missing. Give it a moment to arrive from a slower broker, then move on.
      this.gapTimer = setTimeout(() => {
        this.gapTimer = null;
        if (!this.waiting.size) return;
        this.next = Math.min(...this.waiting.keys());
        this._drain();
      }, GAP_WAIT_MS);
    }
  }

  close() {
    if (this.closed) return;
    this.closed = true;
    clearTimeout(this.gapTimer);
    if (this.onClose) this.onClose();
    this.emit('close');
  }
}

module.exports = { SecureChannel };
