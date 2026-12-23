'use strict';
// The phone's Fan.java, run on this PC against the real door. Skipped where no JDK is found.
const test = require('node:test');
const assert = require('node:assert');
const dgram = require('dgram');
const crypto = require('crypto');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { spawn, spawnSync } = require('child_process');
const { Door } = require('../src/main/door');

const LOCAL = '127.0.0.1';
const exe = (name) => (process.platform === 'win32' ? name + '.exe' : name);

function jdk() {
  const homes = [process.env.JAVA_HOME, path.join(os.homedir(), '.perch-build', 'jdk-17')].filter(Boolean);
  for (const home of homes) if (fs.existsSync(path.join(home, 'bin', exe('javac')))) return path.join(home, 'bin');
  return '';
}

const bin = jdk();
const next = (sock, ms = 2000) => new Promise((resolve) => {
  const give = setTimeout(() => resolve(null), ms);
  sock.once('message', (buf, from) => (clearTimeout(give), resolve({ buf, from })));
});
const socket = () => new Promise((resolve) => {
  const sock = dgram.createSocket('udp4');
  sock.bind(0, LOCAL, () => resolve(sock));
});

test("the phone's fan gets through a swept door and carries packets both ways", { skip: bin ? false : 'no JDK on this PC' }, async () => {
  const out = fs.mkdtempSync(path.join(os.tmpdir(), 'perch-fan-'));
  const sources = [
    path.join(__dirname, '..', 'android', 'app', 'src', 'main', 'java', 'app', 'perch', 'android', 'Fan.java'),
    path.join(__dirname, 'java', 'app', 'perch', 'android', 'FanProbe.java'),
  ];
  const built = spawnSync(path.join(bin, exe('javac')), ['-d', out, ...sources], { encoding: 'utf8' });
  assert.strictEqual(built.status, 0, built.stderr);

  const door = new Door({ hops: 3, pretend: true, local: LOCAL });
  const deskApp = await socket();
  const phoneApp = await socket();
  let java = null;
  try {
    const opened = await door.open();
    const hits = [];
    door.onFan = (hit) => hits.push(hit);
    const token = crypto.randomBytes(12);
    const all = [];
    for (let p = 1024; p <= 65535; p += 1) all.push(p);
    for (let i = 0; i < all.length; i += 3200) await door.sweep({ ip: LOCAL, ports: all.slice(i, i + 3200), token });

    const hello = next(phoneApp, 9000); // the fan's opening packet to the phone's connection (it lets answers past a firewall)
    java = spawn(path.join(bin, exe('java')), ['-cp', out, 'app.perch.android.FanProbe', LOCAL, String(opened.port), token.toString('base64'), '24', String(phoneApp.address().port)]);
    const said = await new Promise((resolve) => {
      let text = '';
      const give = setTimeout(() => resolve(text || 'nothing'), 8000);
      java.stdout.on('data', (d) => {
        text += d;
        if (text.includes('\n')) (clearTimeout(give), resolve(text.trim()));
      });
    });
    const m = /^ok (\S+) (\d+)$/.exec(said);
    assert.ok(m, 'the fan said: ' + said);
    assert.strictEqual(m[1], LOCAL);
    const fanPort = Number(m[2]);
    assert.ok(hits.length >= 1 && hits.length <= 3);

    const opening = await hello;
    assert.ok(opening && opening.from.port === fanPort && opening.buf.length === 1);

    // the desk's connection writes to every local port the door gave out; the fan kept one of them
    for (const hit of hits) deskApp.send(Buffer.from('first'), hit.local, LOCAL);
    await new Promise((r) => setTimeout(r, 60));
    const atDesk = next(deskApp);
    phoneApp.send(Buffer.from('hello desk'), fanPort, LOCAL);
    const got = await atDesk;
    assert.ok(got && got.buf.toString() === 'hello desk', 'the phone reached the desk through its fan');
    const atPhone = next(phoneApp);
    deskApp.send(Buffer.from('hello phone'), got.from.port, LOCAL);
    const back = await atPhone;
    assert.ok(back && back.buf.toString() === 'hello phone' && back.from.port === fanPort, 'the desk reached the phone through the fan');
  } finally {
    if (java) {
      java.stdin.end();
      java.kill();
    }
    door.close();
    deskApp.close();
    phoneApp.close();
    setTimeout(() => fs.rmSync(out, { recursive: true, force: true }), 500).unref();
  }
});
