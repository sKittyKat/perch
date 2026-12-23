'use strict';
// The swept door and the fan, on this PC: the door stands in for the networks and lets in only
// a fan port it has "opened", as the real ones do.
const test = require('node:test');
const assert = require('node:assert');
const dgram = require('dgram');
const crypto = require('crypto');
const { Door, sweepPorts, FAN_KNOCK, SWEEP_PORTS, SWEEP_MAX } = require('../src/main/door');
const { Fan } = require('../src/main/fan');

const LOCAL = '127.0.0.1';
const wait = (ms) => new Promise((r) => setTimeout(r, ms));

function socket() {
  return new Promise((resolve) => {
    const sock = dgram.createSocket('udp4');
    sock.bind(0, LOCAL, () => resolve(sock));
  });
}
const next = (sock, ms = 1500) => new Promise((resolve) => {
  const give = setTimeout(() => resolve(null), ms);
  sock.once('message', (buf, from) => (clearTimeout(give), resolve({ buf, from })));
});

test('a round sweeps the neighbourhood of the ports the visitor was seen at, and the rest at random', () => {
  const ports = sweepPorts({ near: [30000, 1030, 70000, 'x'] });
  assert.ok(ports.length > SWEEP_PORTS && ports.length <= SWEEP_MAX);
  assert.strictEqual(new Set(ports).size, ports.length);
  assert.ok(ports.every((p) => Number.isInteger(p) && p >= 1024 && p <= 65535));
  for (const p of [29990, 30000, 30001, 30300, 1024, 1030, 1200]) assert.ok(ports.includes(p), p + ' is near a port the visitor was seen at');
  const plain = sweepPorts();
  assert.strictEqual(plain.length, SWEEP_PORTS);
  // the chance that 256 random ports all miss 2,048 swept ones is three in ten thousand
  const miss = Math.pow(1 - SWEEP_PORTS / (65536 - 1024), 256);
  assert.ok(miss < 0.0005, 'a round fails ' + (miss * 100).toFixed(3) + ' % of the time');
});

test('a fan port that lands on a swept port gets in, and then carries packets both ways', async () => {
  const door = new Door({ hops: 3, pretend: true, local: LOCAL });
  const fan = new Fan({ local: LOCAL });
  const deskApp = await socket(); // the connection on the desk
  const visitorApp = await socket(); // the connection on the visitor's device
  try {
    const opened = await door.open();
    assert.ok(opened.ok);
    const hits = [];
    door.onFan = (hit) => hits.push(hit);
    const token = crypto.randomBytes(12);
    // every port this PC hands out is swept, so that the fan cannot miss here
    const all = [];
    for (let p = 1024; p <= 65535; p += 1) all.push(p);
    for (let i = 0; i < all.length; i += 3200) assert.ok((await door.sweep({ ip: LOCAL, ports: all.slice(i, i + 3200), token })).ok);

    const r = await fan.open({ ip: LOCAL, port: opened.port, token: token.toString('base64'), n: 24, inner: [visitorApp.address().port] });
    assert.ok(r.ok, 'the fan got through');
    assert.strictEqual(r.address, LOCAL);
    await wait(60);
    assert.ok(hits.length >= 1 && hits.length <= 3, hits.length + ' fan ports were taken in');
    const used = fan.outer.address().port;
    const hit = hits.find((h) => h.port === used);
    assert.ok(hit, 'the port the fan kept is one the door took in');

    // visitor to desk: the visitor's connection writes to the fan, the desk's hears it from the door
    const atDesk = next(deskApp);
    deskApp.send(Buffer.from('first'), hit.local, LOCAL); // the desk's connection writes first, so the door knows where it lives
    await wait(40);
    visitorApp.send(Buffer.from('hello desk'), r.port, r.address);
    const got = await atDesk;
    // the desk's own first packet went out to the visitor before anything came back: either order is fine
    const second = got && got.buf.toString() === 'hello desk' ? got : await next(deskApp);
    assert.ok(second && second.buf.toString() === 'hello desk');
    assert.strictEqual(second.from.port, hit.local);

    // desk to visitor
    const atVisitor = next(visitorApp);
    deskApp.send(Buffer.from('hello visitor'), hit.local, LOCAL);
    let back = await atVisitor;
    while (back && back.buf.toString() !== 'hello visitor') back = await next(visitorApp);
    assert.ok(back, 'the answer came back through the fan');
    assert.strictEqual(back.from.port, r.port);

    const sum = door.summary();
    assert.ok(sum.sweep && sum.sweep.hits === hits.length && sum.sweep.ports === all.length);
    assert.ok(sum.sweep.hops.length === sum.sweep.rounds && sum.sweep.hops.every((h) => h === 3), 'each round keeps to the door\'s hop limit unless told otherwise');
    assert.ok(sum.peers.some((p) => p.fan && p.in >= 1 && p.out >= 1));
  } finally {
    fan.close();
    door.close();
    deskApp.close();
    visitorApp.close();
  }
});

test('a fan port that was not swept stays out, and so does a stranger without the token', async () => {
  const door = new Door({ hops: 3, pretend: true, local: LOCAL });
  const fan = new Fan({ local: LOCAL });
  const stranger = await socket();
  try {
    const opened = await door.open();
    const hits = [];
    door.onFan = (hit) => hits.push(hit);
    const token = crypto.randomBytes(12);
    assert.ok((await door.sweep({ ip: LOCAL, ports: [1024], token })).ok); // nothing this PC hands out
    const r = await fan.open({ ip: LOCAL, port: opened.port, token, n: 8, waitMs: 500 });
    assert.strictEqual(r.ok, false);
    assert.strictEqual(hits.length, 0);
    assert.ok(door.summary().sweep.kept >= 8, 'the door kept the unswept ports out');

    // a stranger on a swept port, with another token
    assert.ok((await door.sweep({ ip: LOCAL, ports: [stranger.address().port], token })).ok);
    stranger.send(Buffer.concat([FAN_KNOCK, crypto.randomBytes(12)]), opened.port, LOCAL);
    assert.strictEqual(await next(stranger, 300), null);
    assert.strictEqual(hits.length, 0);
    // ...and with the right one it is let in
    stranger.send(Buffer.concat([FAN_KNOCK, token]), opened.port, LOCAL);
    const ack = await next(stranger, 800);
    assert.ok(ack && ack.buf.subarray(0, 4).toString() === 'PFA1');
    await wait(40);
    assert.strictEqual(hits.length, 1);
  } finally {
    fan.close();
    door.close();
    stranger.close();
  }
});

test('a closed fan gives its ports back and answers no', async () => {
  const fan = new Fan({ local: LOCAL });
  const going = fan.open({ ip: LOCAL, port: 9, token: crypto.randomBytes(12), n: 16, waitMs: 400 });
  fan.close();
  assert.strictEqual((await going).ok, false);
  assert.strictEqual(fan.socks.length, 0);
  assert.strictEqual((await fan.open({ ip: LOCAL, port: 9, token: crypto.randomBytes(12) })).ok, false);
});

test('a round can open the door for a second outside address of the visitor, within the same limit', async () => {
  const door = new Door({ hops: 3, pretend: true, local: LOCAL });
  try {
    await door.open();
    const token = crypto.randomBytes(12);
    const r = await door.sweep({ ip: '203.0.113.7', ports: [5000, 5001, 5002], also: { ip: '198.51.100.20', ports: [6000, 6001] }, token });
    assert.deepStrictEqual(r, { ok: true, ports: 5 });
    assert.deepStrictEqual([...door.fan.ips], ['203.0.113.7', '198.51.100.20']);
    assert.deepStrictEqual([...door.fan.swept], [5000, 5001, 5002, 6000, 6001]);
    const big = await door.sweep({ ip: '203.0.113.7', ports: Array.from({ length: SWEEP_MAX }, (_, i) => 10000 + i), also: { ip: '198.51.100.20', ports: [7000] }, token });
    assert.strictEqual(big.ports, SWEEP_MAX, 'both addresses together stay within the most a round may open');
    const sum = door.summary();
    assert.strictEqual(sum.sweep.rounds, 2);
  } finally {
    door.close();
  }
});
