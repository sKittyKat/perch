'use strict';
// The network check, tried against a made-up address-echo server on this machine. The server
// plays the part of the network as well: it reports the outside port it wants the check to see.

const test = require('node:test');
const assert = require('node:assert/strict');
const dgram = require('dgram');
const { askServer, measure, measureReach, reachOf, due, shortLived, plain, parse, request, FULL_TTL } = require('../src/main/natcheck');

function answer(tid, mapped, other) {
  const attrs = [];
  const put = (type, value) => {
    const head = Buffer.alloc(4);
    head.writeUInt16BE(type, 0);
    head.writeUInt16BE(value.length, 2);
    attrs.push(head, value);
  };
  const addr = ({ ip, port }, xor) => {
    const b = Buffer.alloc(8);
    b[1] = 1;
    b.writeUInt16BE(xor ? port ^ 0x2112 : port, 2);
    const cookie = [0x21, 0x12, 0xa4, 0x42];
    ip.split('.').forEach((n, i) => (b[4 + i] = xor ? Number(n) ^ cookie[i] : Number(n)));
    return b;
  };
  put(0x0020, addr(mapped, true));
  if (other) put(0x802c, addr(other, false));
  const body = Buffer.concat(attrs);
  const head = Buffer.alloc(20);
  head.writeUInt16BE(0x0101, 0);
  head.writeUInt16BE(body.length, 2);
  head.writeUInt32BE(0x2112a442, 4);
  Buffer.from(tid, 'hex').copy(head, 8);
  return Buffer.concat([head, body]);
}

const bind = (sock, ip) => new Promise((resolve, reject) => {
  sock.once('error', reject);
  sock.bind(0, ip, () => resolve(sock.address().port));
});

// kind: how the pretend network behaves when a stranger writes first.
async function fakeServer(kind) {
  const main = dgram.createSocket('udp4');
  const alt = dgram.createSocket('udp4');
  const mainPort = await bind(main, '127.0.0.1');
  const altPort = await bind(alt, '127.0.0.2');
  const other = kind === 'single' ? null : { ip: '127.0.0.2', port: altPort };
  const strangerWrote = new Set();
  const opened = new Set(); // ports that sent the second address a packet too short to be a request
  const tidOf = (buf) => buf.subarray(8, 20).toString('hex');
  main.on('message', (buf, from) => {
    const wantsStranger = buf.length > 20 && buf.readUInt16BE(20) === 0x0003;
    if (!wantsStranger) return main.send(answer(tidOf(buf), { ip: from.address, port: from.port }, other), from.port, from.address);
    const let_in = kind === 'open' || (opened.has(from.port) && kind !== 'deaf');
    if (!let_in) strangerWrote.add(from.port);
    // an open network lets the stranger's answer through, and so does one that was opened first
    if (let_in) alt.send(answer(tidOf(buf), { ip: from.address, port: from.port }, other), from.port, from.address);
  });
  alt.on('message', (buf, from) => {
    if (buf.length < 20) return opened.add(from.port);
    let port = from.port;
    if (kind === 'strict') port = (from.port % 60000) + 1024;
    if (kind === 'moves' && strangerWrote.has(from.port)) port = (from.port % 60000) + 2048;
    alt.send(answer(tidOf(buf), { ip: from.address, port }, other), from.port, from.address);
  });
  return { name: '127.0.0.1:' + mainPort, close: () => (main.close(), alt.close()) };
}

test('a binding request and its answer are read correctly', () => {
  const plain = request();
  assert.equal(plain.buf.length, 20);
  assert.equal(plain.buf.readUInt16BE(0), 1);
  const change = request(0x06);
  assert.equal(change.buf.readUInt16BE(2), 8);
  assert.equal(change.buf.readUInt32BE(24), 6);
  const r = parse(answer(plain.tid, { ip: '203.0.113.7', port: 50060 }, { ip: '198.51.100.9', port: 3479 }));
  assert.deepEqual(r, { tid: plain.tid, mapped: { ip: '203.0.113.7', port: 50060 }, other: { ip: '198.51.100.9', port: 3479 } });
  assert.equal(parse(Buffer.alloc(10)), null);
  assert.equal(parse(plain.buf), null, 'a request is not an answer');
});

for (const kind of ['moves', 'keeps', 'open', 'strict']) {
  test(`a network that ${kind === 'moves' ? 'moves the port when a stranger writes first' : kind === 'keeps' ? 'keeps its port' : kind === 'open' ? 'lets a stranger in' : 'gives each destination its own port'} is told as "${kind}"`, async (t) => {
    let server;
    try {
      server = await fakeServer(kind);
    } catch {
      return t.skip('this machine has no second loopback address');
    }
    try {
      assert.equal(await askServer(server.name), kind);
    } finally {
      server.close();
    }
  });
}

test('a server without a second address cannot say', async () => {
  const server = await fakeServer('single').catch(() => null);
  if (!server) return;
  try {
    assert.equal(await askServer(server.name), '');
  } finally {
    server.close();
  }
});

test('"moves" from one server settles it; "keeps" takes two that agree', async (t) => {
  let made;
  try {
    made = await Promise.all(['keeps', 'keeps', 'moves', 'single'].map(fakeServer));
  } catch {
    return t.skip('this machine has no second loopback address');
  }
  const [keepsA, keepsB, moves, single] = made;
  try {
    assert.equal(await measure({ servers: [keepsA.name, single.name] }), '', 'one "keeps" is not enough');
    assert.equal(await measure({ servers: [keepsA.name, keepsB.name] }), 'keeps');
    assert.equal(await measure({ servers: [keepsA.name, moves.name, single.name] }), 'moves');
    assert.equal(await measure({ servers: ['127.0.0.1:9'] }), '', 'no answer at all');
  } finally {
    made.forEach((s) => s.close());
  }
});

test('the reach is the smallest hop limit that opens the network; a server that lets nothing in cannot tell', async (t) => {
  let moving;
  let deaf;
  try {
    moving = await fakeServer('moves');
    deaf = await fakeServer('deaf');
  } catch {
    return t.skip('this machine has no second loopback address');
  }
  try {
    // on this machine nothing stops a packet, so the smallest hop limit tried is enough
    assert.equal(await reachOf(moving.name, { tries: [3, 4, 5] }), 3);
    assert.equal(await reachOf(deaf.name, { tries: [3, 4] }), -1, 'not even a packet sent in full got an answer in: no verdict');
    assert.equal(await askServer(moving.name), 'moves', 'and the kind is still told as before');
  } finally {
    moving.close();
    deaf.close();
  }
});

test('the reach comes from the servers that can tell, and "cannot tell" is not an answer', async () => {
  const from = (answers) => measureReach({ servers: Object.keys(answers), ask: async (s) => { if (answers[s] === 'throws') throw new Error('down'); return answers[s]; } });
  assert.equal(await from({ a: 4, b: 3, c: 9 }), 3, 'the smaller of the first two that can tell');
  assert.equal(await from({ a: -1, b: 'throws', c: 4, d: -1 }), 4, 'servers that cannot tell are passed over');
  assert.equal(await from({ a: 0, b: -1 }), 0, 'a server that can tell says nothing opens this network');
  assert.equal(await from({ a: 0, b: -1, c: 5, d: -1 }), 5, 'one that did open it outweighs one that did not');
  assert.equal(await from({ a: -1, b: 'throws' }), -1, 'nobody could tell');
});

test('a reach that could not be measured is asked for again; it is never kept as the answer', () => {
  const s = { kind: 'moves', reach: -1, at: 1000, reachAt: 1000, net: 'a' };
  assert.equal(due(s, 'a', 1000 + 5000), '', 'not again within a few seconds');
  assert.equal(due(s, 'a', 1000 + 16000), 'reach', 'but soon, and only the reach');
  assert.equal(due({ ...s, reach: 3 }, 'a', 1000 + 3600 * 1000), '', 'a measured reach is kept');
  assert.equal(due({ ...s, reach: 0 }, 'a', 1000 + 3600 * 1000), '', 'and so is "nothing opens this network"');
  assert.equal(due({ ...s, kind: 'open' }, 'a', 1000 + 3600 * 1000), '', 'an open network needs no reach');
  assert.equal(due(s, 'b', 2000), 'all', 'another network: everything again');
  assert.equal(due({ ...s, reach: 3 }, 'a', 1000 + 7 * 3600 * 1000), 'all', 'and after some hours');
  assert.equal(due({ ...s, kind: '' }, 'a', 1000 + 11 * 60 * 1000), 'all', 'a check that found nothing is repeated sooner');
});

test('a short-lived packet leaves from the same socket, and the hop limit is put back', async () => {
  const dgram = require('dgram');
  const far = dgram.createSocket('udp4');
  await new Promise((r) => far.bind(0, '127.0.0.1', r));
  const got = [];
  far.on('message', (buf, from) => got.push({ size: buf.length, port: from.port }));
  const sock = await plain('127.0.0.1');
  const limits = [];
  const real = sock.setTTL.bind(sock);
  sock.setTTL = (n) => { limits.push(n); return real(n); };
  shortLived(sock, 3, far.address().port, '127.0.0.1');
  sock.send(Buffer.from('full'), far.address().port, '127.0.0.1');
  await new Promise((r) => setTimeout(r, 150));
  assert.deepEqual(limits, [3, FULL_TTL], 'lowered for the one packet, then put back');
  assert.deepEqual(got.map((g) => g.size), [1, 4], 'the short-lived packet first, then the ordinary one');
  assert.ok(got.every((g) => g.port === sock.address().port), 'both from the one socket');
  sock.close();
  far.close();
});
