'use strict';
// The measurement itself, against address-echo servers on this PC: the Windows visitor's
// (main/fan.js) and the phone's (NetCheck.java, where a JDK is found).
const test = require('node:test');
const assert = require('node:assert');
const dgram = require('dgram');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { spawnSync } = require('child_process');
const { netCheck } = require('../src/main/fan');
const { netKind } = require('../src/shared/netkind');

const LOCAL = '127.0.0.1';
const exe = (name) => (process.platform === 'win32' ? name + '.exe' : name);

// An address-echo server. shift: it reports the port it saw plus this much, which is how a
// network that hides its ports looks from outside. silent: it never answers.
function echo({ shift = 0, silent = false } = {}) {
  return new Promise((resolve) => {
    const sock = dgram.createSocket('udp4');
    sock.on('message', (buf, from) => {
      if (silent || buf.length < 20 || buf.readUInt16BE(0) !== 0x0001) return;
      const out = Buffer.alloc(32);
      out.writeUInt16BE(0x0101, 0);
      out.writeUInt16BE(12, 2);
      buf.copy(out, 4, 4, 20); // cookie and request id
      out.writeUInt16BE(0x0020, 20);
      out.writeUInt16BE(8, 22);
      out[25] = 0x01;
      out.writeUInt16BE((from.port + shift) ^ 0x2112, 26);
      from.address.split('.').forEach((n, i) => (out[28 + i] = Number(n) ^ [0x21, 0x12, 0xa4, 0x42][i]));
      sock.send(out, from.port, from.address);
    });
    sock.bind(0, LOCAL, () => resolve({ sock, at: LOCAL + ':' + sock.address().port }));
  });
}

function jdk() {
  const homes = [process.env.JAVA_HOME, path.join(os.homedir(), '.perch-build', 'jdk-17')].filter(Boolean);
  for (const home of homes) if (fs.existsSync(path.join(home, 'bin', exe('javac')))) return path.join(home, 'bin');
  return '';
}

test('the visitor measures a network that shows its ports, one that hides them, and one that half answers', async () => {
  const a = await echo();
  const b = await echo();
  const c = await echo({ shift: 7 });
  const d = await echo({ silent: true });
  try {
    const plain = await netCheck({ servers: [a.at, b.at], waitMs: 1000 });
    assert.strictEqual(plain.length, 3);
    assert.ok(plain.every((row) => row.length === 2 && row[0] && row[1] && row[0][1] === row[1][1]), JSON.stringify(plain));
    assert.strictEqual(netKind(plain, { any: true }).hides, false);

    const hidden = await netCheck({ servers: [a.at, c.at], waitMs: 1000 });
    assert.ok(hidden.every((row) => row[1][1] - row[0][1] === 7), JSON.stringify(hidden));
    assert.strictEqual(netKind(hidden, { any: true }).hides, true);

    const started = Date.now();
    const half = await netCheck({ servers: [a.at, d.at], waitMs: 500 });
    assert.ok(half.every((row) => row[0] && row[1] === null), JSON.stringify(half));
    assert.ok(Date.now() - started < 1500, 'a server that does not answer costs no more than the wait');
    assert.strictEqual(netKind(half, { any: true }).hides, null);

    assert.deepStrictEqual(await netCheck({ servers: ['nonsense'], ports: 2, waitMs: 300 }), [[null], [null]]);
  } finally {
    for (const s of [a, b, c, d]) s.sock.close();
  }
});

const bin = jdk();
test("the phone's check gives the same answers", { skip: bin ? false : 'no JDK on this PC' }, async () => {
  const out = fs.mkdtempSync(path.join(os.tmpdir(), 'perch-net-'));
  const sources = [
    path.join(__dirname, '..', 'android', 'app', 'src', 'main', 'java', 'app', 'perch', 'android', 'NetCheck.java'),
    path.join(__dirname, 'java', 'app', 'perch', 'android', 'NetProbe.java'),
  ];
  const built = spawnSync(path.join(bin, exe('javac')), ['-d', out, ...sources], { encoding: 'utf8' });
  assert.strictEqual(built.status, 0, built.stderr);
  const a = await echo();
  const c = await echo({ shift: 7 });
  const d = await echo({ silent: true });
  const run = (...servers) => new Promise((resolve) => {
    const { spawn } = require('child_process');
    const java = spawn(path.join(bin, exe('java')), ['-cp', out, 'app.perch.android.NetProbe', ...servers]);
    let text = '';
    java.stdout.on('data', (chunk) => (text += chunk));
    java.on('close', () => resolve(text.trim()));
  });
  try {
    const hidden = JSON.parse(await run(a.at, c.at));
    assert.strictEqual(hidden.length, 3);
    assert.ok(hidden.every((row) => row[0][0] === LOCAL && row[1][1] - row[0][1] === 7), JSON.stringify(hidden));
    assert.strictEqual(netKind(hidden, { any: true }).hides, true);

    const half = JSON.parse(await run(a.at, d.at));
    assert.ok(half.every((row) => row[0] && row[1] === null), JSON.stringify(half));

    assert.strictEqual(await run('no good'), 'refused');
  } finally {
    for (const s of [a, c, d]) s.sock.close();
    fs.rmSync(out, { recursive: true, force: true });
  }
});
