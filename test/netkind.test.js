'use strict';
// What a visitor's app measured about its own network, read by the desk.
const test = require('node:test');
const assert = require('node:assert');
const { netKind, spanOf, cleanNet, publicV4 } = require('../src/shared/netkind');
const { sweepPorts, SWEEP_MAX } = require('../src/main/door');

const A = '203.0.113.7';
const B = '198.51.100.20';

test('a network that hides its ports is told from one that does not', () => {
  const hides = netKind([[[A, 25041], [A, 31877]], [[A, 9021], [A, 40112]], [[A, 51200], [A, 17733]]]);
  assert.strictEqual(hides.hides, true);
  assert.deepStrictEqual(hides.ips, [A]);
  assert.strictEqual(hides.row, false);
  assert.match(hides.text, /^hides its ports: .*\(25041\/31877, 9021\/40112, 51200\/17733\)$/);

  const shows = netKind([[[A, 25041], [A, 25041]], [[A, 9021], [A, 9021]]]);
  assert.strictEqual(shows.hides, false);
  assert.deepStrictEqual(shows.ports, [25041, 9021]);
  assert.match(shows.text, /^shows one outside port/);
});

test('ports handed out in a row, and a second outside address, are noticed', () => {
  const row = netKind([[[A, 40001], [A, 40002]], [[A, 40005], [A, 40007]], [[A, 40008], [A, 40011]]]);
  assert.strictEqual(row.hides, true);
  assert.strictEqual(row.row, true);
  assert.match(row.text, /handed out in a row/);

  const two = netKind([[[A, 25041], [B, 31877]], [[A, 9021], [B, 40112]], [[A, 51200], [A, 17733]]]);
  assert.strictEqual(two.hides, true);
  assert.deepStrictEqual(two.ips, [A, B], 'the address seen most often comes first');
  assert.match(two.text, /uses 2 outside addresses/);
});

test('too few answers leave the question open, and none at all give nothing', () => {
  const one = netKind([[[A, 25041], null], [null, null], [[A, 9021], null]]);
  assert.strictEqual(one.hides, null);
  assert.match(one.text, /^answered too little/);
  assert.strictEqual(netKind([[null, null], [null, null]]), null);
  assert.strictEqual(netKind('nonsense'), null);
  assert.strictEqual(netKind(null), null);
});

test('what comes over the wire is cut down to addresses and ports', () => {
  const rows = cleanNet([
    [[A, 25041], ['10.0.0.5', 4000], [A, '31877'], [A, 1]],
    [[A, 0], [A, 70000], ['not an address', 5], { ip: A }],
    'x',
    [[A, 5]], [[A, 6]], [[A, 7]],
  ]);
  assert.deepStrictEqual(rows, [[[A, 25041], null, [A, 31877]], [null, null, null], [], [[A, 5]]], 'four rows of three at most; private addresses, impossible ports and other shapes are dropped');
  assert.ok(publicV4(A) && !publicV4('192.168.1.4') && !publicV4('100.64.0.9') && !publicV4('999.1.1.1') && !publicV4('224.0.0.1'));
  assert.deepStrictEqual(cleanNet([[['127.0.0.1', 5000]]], { any: true }), [[['127.0.0.1', 5000]]]);
});

test('the sweep reaches far ahead of the last port on a network that hands them out in a row', () => {
  const ports = sweepPorts({ near: [40011], ahead: 1024, count: 2048, random: (() => { let n = 0; return (max) => (n += 7919) % max; })() });
  for (let p = 40011 - 24; p <= 40011 + 1024; p += 1) assert.ok(ports.includes(p), 'port ' + p);
  assert.ok(ports.length > 2048 && ports.length <= SWEEP_MAX);
  assert.strictEqual(new Set(ports).size, ports.length);
});

test('ports seen close together give the range to sweep; spread out or too few give none', () => {
  assert.deepStrictEqual(spanOf([30100, 30950, 30420, 30011]), [30011, 30950]);
  assert.strictEqual(spanOf([30100, 30950, 30420]), null, 'three can fall this close by chance');
  assert.strictEqual(spanOf([30100, 30950, 30420, 52000]), null);
  assert.strictEqual(spanOf([30100, 30100, 30100, 30100]), null, 'one port seen four times is one port');
  assert.strictEqual(spanOf(null), null);
  const block = netKind([[[A, 30100], [A, 30950]], [[A, 30420], [A, 30011]], [[A, 30777], [A, 30333]]]);
  assert.strictEqual(block.row, false);
  assert.match(block.text, /all within 939 ports of each other/);

  const ports = sweepPorts({ span: [30011, 30950], count: 2048, random: (() => { let n = 0; return (max) => (n += 7919) % max; })() });
  for (let p = 30011 - 600; p <= 30950 + 600; p += 1) assert.ok(ports.includes(p), 'port ' + p);
  assert.ok(ports.length <= SWEEP_MAX && ports.filter((p) => p < 29000 || p > 32000).length >= 900, 'the rest of the round is still picked at random');
  assert.strictEqual(sweepPorts({ span: [1000, 60000], count: 100 }).length, 100, 'a range too wide to sweep is not one');
});
