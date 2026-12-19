'use strict';
// Tests for the shared connection core. They run two real MQTT brokers on this machine,
// so nothing here touches the internet.

const test = require('node:test');
const assert = require('node:assert/strict');
const net = require('node:net');
const createBroker = require('aedes');

const pake = require('../src/shared/pake');
const { Transport } = require('../src/shared/transport');
const { SecureChannel } = require('../src/shared/channel');
const { HostLink, Limiter } = require('../src/shared/host-link');
const { connectToDesk, normalizeDeskId } = require('../src/shared/viewer-link');
const { randomBytes } = require('../src/shared/bytes');

function startBroker() {
  return new Promise((resolve) => {
    const broker = createBroker();
    const server = net.createServer(broker.handle);
    server.listen(0, '127.0.0.1', () => {
      resolve({
        url: 'mqtt://127.0.0.1:' + server.address().port,
        close: () => new Promise((done) => broker.close(() => server.close(done))),
      });
    });
  });
}

const nextMessage = (channel) => new Promise((resolve) => channel.on('message', resolve));

test('pake: the same password gives both sides the same keys', async () => {
  const prs = await pake.derivePrs('correct horse', '123456789');
  const sid = pake.sessionId('123456789', randomBytes(16), randomBytes(16));
  const viewer = pake.keypair(prs, sid);
  const host = pake.keypair(prs, sid);
  const a = pake.deriveKeys(pake.sharedSecret(viewer.secret, host.pub), sid, viewer.pub, host.pub);
  const b = pake.deriveKeys(pake.sharedSecret(host.secret, viewer.pub), sid, viewer.pub, host.pub);
  assert.deepEqual(a, b);
  assert.notDeepEqual(a.viewerToHost, a.hostToViewer);
});

test('pake: a different password or desk ID gives different keys', async () => {
  const sid = pake.sessionId('123456789', randomBytes(16), randomBytes(16));
  const viewer = pake.keypair(await pake.derivePrs('guess', '123456789'), sid);
  const host = pake.keypair(await pake.derivePrs('secret', '123456789'), sid);
  const a = pake.deriveKeys(pake.sharedSecret(viewer.secret, host.pub), sid, viewer.pub, host.pub);
  const b = pake.deriveKeys(pake.sharedSecret(host.secret, viewer.pub), sid, viewer.pub, host.pub);
  assert.notDeepEqual(a.viewerTag, b.viewerTag);
  const otherDesk = await pake.derivePrs('secret', '987654321');
  assert.notDeepEqual(otherDesk, await pake.derivePrs('secret', '123456789'));
});

test('pake: rejects an invalid public value', () => {
  assert.throws(() => pake.sharedSecret(5n, new Uint8Array(32).fill(255)));
});

test('channel: delivers in order, drops duplicates, replays and forgeries', () => {
  const sent = [];
  const transport = { publish: (topic, m) => sent.push(m) && 1 };
  const k1 = randomBytes(32);
  const k2 = randomBytes(32);
  const a = new SecureChannel({ transport, sendTopic: 't', sendKey: k1, recvKey: k2 });
  const b = new SecureChannel({ transport, sendTopic: 't', sendKey: k2, recvKey: k1 });
  const got = [];
  b.on('message', (m) => got.push(m.v));
  a.send({ v: 1 });
  a.send({ v: 2 });
  a.send({ v: 3 });
  b.receive(sent[1]); // arrives early: held back
  assert.deepEqual(got, []);
  b.receive(sent[0]);
  b.receive(sent[0]); // duplicate
  b.receive(sent[2]);
  b.receive(sent[1]); // replay
  b.receive({ t: 'm', n: 4, c: sent[2].c }); // right key, wrong number
  b.receive({ t: 'm', n: 4, c: 'AAAA' });
  assert.deepEqual(got, [1, 2, 3]);
  a.close();
  b.close();
});

test('limiter: blocks after repeated wrong passwords and doubles the wait', () => {
  let now = 0;
  const limiter = new Limiter({ max: 3, windowMs: 1000, baseBlockMs: 10000, maxBlockMs: 30000, now: () => now });
  limiter.fail();
  limiter.fail();
  assert.equal(limiter.blockedFor(), 0);
  limiter.fail();
  assert.equal(limiter.blockedFor(), 10);
  now = 10000;
  assert.equal(limiter.blockedFor(), 0);
  limiter.fail();
  limiter.fail();
  limiter.fail();
  assert.equal(limiter.blockedFor(), 20);
  limiter.ok();
  now = 100000;
  limiter.fail();
  limiter.fail();
  limiter.fail();
  assert.equal(limiter.blockedFor(), 10);
});

test('desk ID is read with or without spaces', () => {
  assert.equal(normalizeDeskId(' 123 456-789 '), '123456789');
});

test('pairing over two brokers', async (t) => {
  const brokers = [await startBroker(), await startBroker()];
  const urls = brokers.map((b) => b.url);
  const deskId = '481516234';
  const once = await pake.derivePrs('k7mp2xq9', deskId);
  const fixed = await pake.derivePrs('My own long password', deskId);

  const hostTransport = new Transport({ urls });
  const viewerTransport = new Transport({ urls });
  hostTransport.start();
  viewerTransport.start();
  const limiter = new Limiter({ max: 2, baseBlockMs: 60000 });
  const host = new HostLink({ transport: hostTransport, deskId, secrets: () => [once, fixed], limiter });
  host.start();
  const sessions = [];
  host.on('session', (s) => sessions.push(s));
  assert.equal(await hostTransport.whenOnline(5000), true);
  await new Promise((r) => setTimeout(r, 300));

  t.after(async () => {
    host.stop();
    hostTransport.stop();
    viewerTransport.stop();
    await Promise.all(brokers.map((b) => b.close()));
  });

  await t.test('one-time password opens an encrypted channel, each message arrives once', async () => {
    const { channel, slot } = await connectToDesk({ transport: viewerTransport, deskId: '481 516 234', password: 'k7mp2xq9' });
    assert.equal(slot, 0);
    assert.equal(sessions.length, 1);
    const hostSide = sessions[0].channel;
    const seen = [];
    hostSide.on('message', (m) => seen.push(m));
    channel.send({ k: 'intro', name: 'phone' });
    channel.send({ k: 'second' });
    const reply = nextMessage(channel);
    await new Promise((r) => setTimeout(r, 400));
    assert.deepEqual(seen, [{ k: 'intro', name: 'phone' }, { k: 'second' }]);
    hostSide.send({ k: 'welcome' });
    assert.deepEqual(await reply, { k: 'welcome' });
    channel.close();
    hostSide.close();
    assert.equal(host.pending.size, 0);
  });

  await t.test('fixed password works too and reports its slot', async () => {
    const { channel, slot } = await connectToDesk({ transport: viewerTransport, deskId, password: 'My own long password' });
    assert.equal(slot, 1);
    channel.close();
    sessions.at(-1).channel.close();
  });

  await t.test('a wrong password is refused, and guessing gets the desk to stop answering', async () => {
    const before = sessions.length;
    await assert.rejects(connectToDesk({ transport: viewerTransport, deskId, password: 'k7mp2xq8' }), { code: 'wrong-password' });
    await assert.rejects(connectToDesk({ transport: viewerTransport, deskId, password: 'nope' }), { code: 'wrong-password' });
    assert.equal(sessions.length, before);
    await assert.rejects(connectToDesk({ transport: viewerTransport, deskId, password: 'k7mp2xq9' }), (err) => {
      assert.equal(err.code, 'busy');
      assert.ok(err.detail > 0 && err.detail <= 60);
      return true;
    });
  });

  await t.test('a desk with no fixed password still answers with two values', async () => {
    const other = new HostLink({ transport: hostTransport, deskId: '111222333', secrets: () => [await0, null] });
    other.start();
    await new Promise((r) => setTimeout(r, 300));
    const { channel, slot } = await connectToDesk({ transport: viewerTransport, deskId: '111222333', password: 'abc12345' });
    assert.equal(slot, 0);
    channel.close();
    other.stop();
  });

  await t.test('an unknown ID gets no answer', async () => {
    await assert.rejects(connectToDesk({ transport: viewerTransport, deskId: '999999999', password: 'x' }), { code: 'no-answer' });
  });
});

let await0;
test.before(async () => {
  await0 = await pake.derivePrs('abc12345', '111222333');
});
