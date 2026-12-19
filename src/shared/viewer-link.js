'use strict';
// The visiting side of pairing: knock on a desk's ID, prove the password, and get an
// encrypted channel back. Used by the Windows viewer and by the Android app.

const pake = require('./pake');
const { SecureChannel } = require('./channel');
const { knockTopic, sessionTopics } = require('./transport');
const { toHex, fromHex, toB64, fromB64, randomBytes } = require('./bytes');

class LinkError extends Error {
  // code: offline | no-answer | busy | wrong-password | impostor | cancelled
  constructor(code, detail) {
    super(code);
    this.code = code;
    this.detail = detail;
  }
}

function normalizeDeskId(text) {
  return String(text || '').replace(/\D/g, '');
}

async function connectToDesk({ transport, deskId, password, signal, onStep = () => {} }) {
  deskId = normalizeDeskId(deskId);
  if (!(await transport.whenOnline(9000))) throw new LinkError('offline');

  const sidHex = toHex(randomBytes(16));
  const viewerNonce = randomBytes(16);
  const topics = sessionTopics(sidHex);
  const prsPromise = pake.derivePrs(password, deskId);
  prsPromise.catch(() => {});

  let channel = null;
  let waiting = null; // { types, resolve }
  const inbox = [];
  const sub = transport.subscribe(topics.toViewer, (m) => {
    if (channel) {
      channel.receive(m);
      return;
    }
    if (waiting && waiting.types.includes(m.t)) {
      const { resolve } = waiting;
      waiting = null;
      resolve(m);
    } else {
      inbox.push(m);
    }
  });

  // Sends `message` to `topic`, repeating it at the given delays, until one of `types` arrives.
  const ask = (topic, message, types, repeatsMs, timeoutMs) =>
    new Promise((resolve, reject) => {
      const timers = [];
      const finish = (fn, value) => {
        timers.forEach(clearTimeout);
        if (signal) signal.removeEventListener('abort', onAbort);
        waiting = null;
        fn(value);
      };
      const onAbort = () => finish(reject, new LinkError('cancelled'));
      if (signal) {
        if (signal.aborted) return reject(new LinkError('cancelled'));
        signal.addEventListener('abort', onAbort);
      }
      const early = inbox.findIndex((m) => types.includes(m.t));
      if (early >= 0) return finish(resolve, inbox.splice(early, 1)[0]);
      waiting = { types, resolve: (m) => finish(resolve, m) };
      transport.publish(topic, message);
      for (const delay of repeatsMs) timers.push(setTimeout(() => transport.publish(topic, message), delay));
      timers.push(setTimeout(() => finish(reject, new LinkError('no-answer')), timeoutMs));
    });

  try {
    await sub.ready;
    const hello = { t: 'hello', v: 1, sid: sidHex, n: toHex(viewerNonce) };
    const hi = await ask(knockTopic(deskId), hello, ['hi', 'busy'], [2000, 5000], 10000);
    if (hi.t === 'busy') throw new LinkError('busy', Number(hi.wait) || 60);
    onStep('answered');

    const hostPubs = (Array.isArray(hi.y) ? hi.y : []).slice(0, 2).map(fromB64);
    const sid = pake.sessionId(deskId, viewerNonce, fromHex(hi.n));
    const me = pake.keypair(await prsPromise, sid);
    const options = hostPubs.map((hostPub) => {
      try {
        return pake.deriveKeys(pake.sharedSecret(me.secret, hostPub), sid, me.pub, hostPub);
      } catch {
        return null;
      }
    });
    if (!options.some(Boolean)) throw new LinkError('impostor');

    const auth = { t: 'auth', y: toB64(me.pub), g: options.map((keys) => toB64(keys ? keys.viewerTag : randomBytes(32))) };
    const verdict = await ask(topics.toHost, auth, ['ok', 'no'], [3000], 12000);
    if (verdict.t === 'no') throw new LinkError('wrong-password');

    const keys = options[verdict.s];
    if (!keys || !pake.equalBytes(keys.hostTag, fromB64(String(verdict.g || '')))) throw new LinkError('impostor');

    channel = new SecureChannel({
      transport,
      sendTopic: topics.toHost,
      sendKey: keys.viewerToHost,
      recvKey: keys.hostToViewer,
    });
    channel.onClose = () => sub.off();
    inbox.splice(0).forEach((m) => channel.receive(m));
    return { channel, slot: verdict.s };
  } catch (err) {
    sub.off();
    throw err instanceof LinkError ? err : new LinkError('no-answer', String(err && err.message));
  }
}

module.exports = { connectToDesk, LinkError, normalizeDeskId };
