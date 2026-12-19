'use strict';
// The desk's own door, on this machine alone: one socket plays the visitor, one the part of the
// app that holds the connection. (That the opening packets really die on the way and still open
// a real router is checked against the internet by the network check, not here.)

const test = require('node:test');
const assert = require('node:assert/strict');
const dgram = require('dgram');
const { Door, MAX_PEERS } = require('../src/main/door');

const wait = (ms) => new Promise((r) => setTimeout(r, ms));

async function socket() {
  const sock = dgram.createSocket('udp4');
  const got = [];
  sock.on('message', (buf, from) => got.push({ text: buf.toString('latin1'), port: from.port }));
  await new Promise((resolve) => sock.bind(0, '127.0.0.1', resolve));
  return { sock, got, port: sock.address().port, say: (text, port) => sock.send(Buffer.from(text, 'latin1'), port, '127.0.0.1') };
}

async function setup() {
  const door = new Door({ hops: 4, pretend: true, local: '127.0.0.1' });
  const opened = await door.open();
  const visitor = await socket();
  const inner = await socket();
  return { door, opened, visitor, inner, close: () => (door.close(), visitor.sock.close(), inner.sock.close()) };
}

test('the door opens on a port of its own and gives every visitor address a local port', async () => {
  const { door, opened, visitor, inner, close } = await setup();
  try {
    assert.equal(opened.ok, true);
    assert.deepEqual(opened.outside, { ip: '127.0.0.1', port: opened.port });
    const a = await door.peer('127.0.0.1', visitor.port, { address: '127.0.0.1', port: inner.port });
    const again = await door.peer('127.0.0.1', visitor.port);
    assert.equal(a.ok, true);
    assert.equal(again.port, a.port, 'one local port per address');
    assert.notEqual(a.port, opened.port);
    assert.deepEqual(await door.peer('not an address', 5), { ok: false });
    assert.deepEqual(await door.peer('127.0.0.1', 0), { ok: false });
  } finally {
    close();
  }
});

test('nothing goes out in full before the visitor has written; after that it flows both ways', async () => {
  const { door, opened, visitor, inner, close } = await setup();
  try {
    const { port } = await door.peer('127.0.0.1', visitor.port, { address: '127.0.0.1', port: inner.port });
    await wait(150);
    const knocks = visitor.got.length;
    assert.ok(knocks >= 2, 'the opening packets went out (here they arrive: this machine has no router to stop them)');
    assert.ok(visitor.got.every((m) => m.text === '\0' && m.port === opened.port));

    inner.say('too early', port);
    await wait(60);
    assert.ok(!visitor.got.some((m) => m.text === 'too early'), 'held back');

    visitor.say('hello desk', opened.port);
    await wait(60);
    assert.deepEqual(inner.got.filter((m) => m.text !== '\0'), [{ text: 'hello desk', port }], 'the connection sees it coming from the local port');

    inner.say('hello visitor', port);
    await wait(60);
    assert.deepEqual(visitor.got.filter((m) => m.text !== '\0'), [{ text: 'hello visitor', port: opened.port }], 'the visitor sees it coming from the door');

    await wait(700);
    assert.ok(visitor.got.filter((m) => m.text === '\0').length <= knocks + 1, 'no more opening packets once the visitor has been heard');
    const [p] = door.summary().peers;
    assert.equal(p.address, '127.0.0.1:' + visitor.port);
    assert.deepEqual([p.in, p.out, p.early], [1, 1, 1]);
    assert.ok(p.heardAfter >= 0 && p.knocks >= 2);
  } finally {
    close();
  }
});

test('only the visitor and the connection are let through', async () => {
  const { door, opened, visitor, inner, close } = await setup();
  const stranger = await socket();
  try {
    const { port } = await door.peer('127.0.0.1', visitor.port, { address: '127.0.0.1', port: inner.port });
    visitor.say('hello desk', opened.port);
    await wait(60);
    stranger.say('let me in', opened.port); // an address the door was not opened for
    stranger.say('send this out', port); // not the connection
    await wait(80);
    assert.ok(!inner.got.some((m) => m.text === 'let me in'));
    assert.ok(!visitor.got.some((m) => m.text === 'send this out'));
    assert.equal(door.summary().peers[0].out, 0);
  } finally {
    close();
    stranger.sock.close();
  }
});

test('a door keeps to a handful of addresses, and a closed one does nothing', async () => {
  const { door, visitor, inner, close } = await setup();
  try {
    for (let i = 0; i < MAX_PEERS; i += 1) assert.equal((await door.peer('127.0.0.1', 20000 + i)).ok, true);
    assert.deepEqual(await door.peer('127.0.0.1', 30000), { ok: false });
    assert.equal(door.summary().peers.length, MAX_PEERS);
    door.close();
    assert.deepEqual(await door.peer('127.0.0.1', visitor.port, { address: '127.0.0.1', port: inner.port }), { ok: false });
  } finally {
    close();
  }
});

test('where the connection listens is learned from its first packet when it was not told', async () => {
  const { door, opened, visitor, inner, close } = await setup();
  try {
    const { port } = await door.peer('127.0.0.1', visitor.port);
    inner.say('first', port);
    await wait(50);
    visitor.say('hello desk', opened.port);
    await wait(60);
    assert.deepEqual(inner.got, [{ text: 'hello desk', port }]);
  } finally {
    close();
  }
});
