'use strict';
const test = require('node:test');
const assert = require('node:assert');
const { Lane, laneKeys, laneTopics } = require('../src/shared/lane');

// Two ends joined by pretend meeting servers: each message takes "delay" ms and may be lost.
function world({ servers = [{ delay: 100 }, { delay: 300 }], seed = 7 } = {}) {
  let clock = 1000;
  let state = seed;
  const random = () => ((state = (state * 1103515245 + 12345) & 0x7fffffff) / 0x7fffffff);
  const flying = [];
  const wire = [];
  const ends = [];
  const end = () => {
    const handlers = new Map();
    const me = {
      sent: [],
      rawLines: () => servers.map((s, i) => (s.down ? -1 : i)).filter((i) => i >= 0),
      lineName: (i) => 'server-' + i,
      subscribeRaw(topic, handler) {
        handlers.set(topic, handler);
        return () => handlers.delete(topic);
      },
      publishRaw(topic, bytes, index) {
        const s = servers[index];
        if (!s || s.down) return false;
        me.sent.push({ at: clock, index, size: bytes.length });
        wire.push(bytes);
        if (s.loss && random() < s.loss) return true;
        if (s.drop && s.drop(bytes, me.sent.length)) return true;
        flying.push({ at: clock + s.delay, to: ends.find((e) => e !== me), topic, bytes: bytes.slice(), index });
        return true;
      },
      deliver(topic, bytes, index) {
        const handler = handlers.get(topic);
        if (handler) handler(bytes, index);
      },
    };
    ends.push(me);
    return me;
  };
  const a = end();
  const b = end();
  const key1 = new Uint8Array(32).fill(1);
  const key2 = new Uint8Array(32).fill(2);
  const desk = new Lane({ transport: a, sendTopic: 't/vl', recvTopic: 't/hl', sendKey: key1, recvKey: key2, lead: true, now: () => clock, timers: false });
  const visitor = new Lane({ transport: b, sendTopic: 't/hl', recvTopic: 't/vl', sendKey: key2, recvKey: key1, now: () => clock, timers: false });
  // time moves in steps of 25 ms
  const run = async (ms) => {
    for (const until = clock + ms; clock < until; clock += 25) {
      flying.sort((x, y) => x.at - y.at);
      while (flying.length && flying[0].at <= clock) {
        const m = flying.shift();
        m.to.deliver(m.topic, m.bytes, m.index);
      }
      for (const lane of [desk, visitor]) {
        lane._beat();
        // as the lane's own timers would: when something waits and the pace allows, or to stay in touch
        if ((lane._pending() && lane._wait(clock) <= 0) || clock - lane.lastSendAt >= 400) lane._flush();
      }
      await null; // channel events that wait for the next turn
    }
  };
  return { desk, visitor, a, b, servers, wire, run, clock: () => clock };
}

test('the two sides find each other and the desk picks the faster server', async () => {
  const w = world();
  let opened = 0;
  w.desk.on('open', () => (opened += 1));
  w.visitor.on('open', () => (opened += 1));
  w.desk.start();
  w.visitor.start();
  await w.run(2000);
  assert.strictEqual(opened, 2);
  assert.strictEqual(w.desk.primary, 0);
  assert.strictEqual(w.visitor.follow, 0);
  assert.strictEqual(w.desk.lineName(), 'server-0');
});

test('channel messages arrive whole, once and in order, also when one in five is lost', async () => {
  const w = world({ servers: [{ delay: 100, loss: 0.2 }] });
  const got = [];
  w.visitor.on('channel', (ch) => {
    assert.strictEqual(ch.label, 'ctl');
    ch.onmessage = (e) => got.push(e.data);
  });
  w.desk.start();
  w.visitor.start();
  const ctl = w.desk.channel('ctl');
  let open = false;
  ctl.onopen = () => (open = true);
  const long = 'clipboard '.repeat(30000); // 300 000 characters: many messages
  const bytes = new Uint8Array(70000).map((_, i) => (i * 7) & 255);
  ctl.send('one');
  ctl.send(long);
  ctl.send(bytes);
  ctl.send('');
  ctl.send('last');
  await w.run(60000);
  assert.ok(open);
  assert.strictEqual(got.length, 5);
  assert.strictEqual(got[0], 'one');
  assert.strictEqual(got[1], long);
  assert.ok(got[2] instanceof ArrayBuffer);
  assert.deepStrictEqual(new Uint8Array(got[2]), bytes);
  assert.strictEqual(got[3], '');
  assert.strictEqual(got[4], 'last');
  assert.ok(w.desk.resent > 0, 'lost messages were sent again');
  assert.strictEqual(ctl.bufferedAmount, 0);
});

test('both sides can open channels, answer on them and close them', async () => {
  const w = world();
  const seen = [];
  w.desk.on('channel', (ch) => {
    ch.onmessage = (e) => ch.send('got ' + e.data);
    ch.onclose = () => seen.push('desk saw ' + ch.label + ' close');
  });
  w.desk.start();
  w.visitor.start();
  const file = w.visitor.channel('file:abc');
  assert.strictEqual(file.bulk, true);
  file.onmessage = (e) => {
    seen.push(e.data);
    file.close();
  };
  file.onclose = () => seen.push('visitor saw it close');
  file.onopen = () => file.send('header');
  await w.run(3000);
  assert.deepStrictEqual(seen, ['got header', 'visitor saw it close', 'desk saw file:abc close']);
  assert.strictEqual(w.visitor.channels.size, 0);
  assert.strictEqual(w.desk.channels.size, 0);
});

// A session that has moved up to a direct path stops its picture on the lane and takes those
// listeners away, while a file that started on the lane still has to finish there.
test('taking a listener away leaves the lane listening, and it knows while a file is on its way', async () => {
  const w = world();
  const got = [];
  w.desk.on('channel', (ch) => {
    ch.onmessage = (e) => (typeof e.data === 'string' ? ch.send('ready') : got.push(new Uint8Array(e.data).length));
  });
  const offVideo = w.visitor.on('video', () => {});
  const offKey = w.desk.on('key', () => {});
  w.desk.start();
  w.visitor.start();
  await w.run(1500);
  assert.strictEqual(w.visitor.carrying(), false);
  assert.strictEqual(w.desk.carrying(), false);
  offVideo(); // the picture on the lane ends on both sides
  offKey();
  const file = w.visitor.channel('file:late');
  file.onopen = () => file.send('header');
  file.onmessage = () => file.send(new Uint8Array(30000));
  await w.run(4000);
  assert.deepStrictEqual(got, [30000]);
  assert.strictEqual(w.visitor.carrying(), true);
  assert.strictEqual(w.desk.carrying(), true, 'the desk knows of the file for as long as its channel is open');
  file.close();
  await w.run(2000);
  assert.strictEqual(w.visitor.carrying(), false);
  assert.strictEqual(w.desk.carrying(), false);
});

test('a channel for pointer positions carries only the newest one', async () => {
  const w = world();
  const got = [];
  w.desk.on('channel', (ch) => (ch.onmessage = (e) => got.push(e.data)));
  w.desk.start();
  w.visitor.start();
  const ptr = w.visitor.channel('ptr', { loose: true });
  await w.run(1000);
  for (let i = 0; i < 50; i++) ptr.send('move ' + i);
  await w.run(1000);
  assert.deepStrictEqual(got, ['move 49']);
});

test('pictures arrive in order; after a lost one the next whole start is asked for', async () => {
  let lose = false;
  const w = world({ servers: [{ delay: 100, drop: () => lose }] });
  const shown = [];
  let asked = 0;
  w.visitor.on('video', (v) => shown.push((v.key ? 'key ' : 'delta ') + v.data.length + ' codec ' + v.codec));
  w.desk.on('key', () => (asked += 1));
  w.desk.start();
  w.visitor.start();
  await w.run(1000);
  w.desk.sendVideo(new Uint8Array(30000), { key: true, codec: 1 }); // more than one message holds
  await w.run(1500);
  w.desk.sendVideo(new Uint8Array(900), { codec: 1 });
  await w.run(500);
  assert.deepStrictEqual(shown, ['key 30000 codec 1', 'delta 900 codec 1']);
  lose = true;
  w.desk.sendVideo(new Uint8Array(800), { codec: 1 });
  await w.run(500);
  lose = false;
  w.desk.sendVideo(new Uint8Array(700), { codec: 1 }); // builds on the lost one: held back
  await w.run(1500);
  assert.strictEqual(shown.length, 2);
  assert.ok(asked >= 1, 'the desk was asked for a fresh start');
  w.desk.sendVideo(new Uint8Array(5000), { key: true, codec: 1 });
  w.desk.sendVideo(new Uint8Array(600), { codec: 1 });
  await w.run(1000);
  assert.deepStrictEqual(shown.slice(2), ['key 5000 codec 1', 'delta 600 codec 1']);
});

test('a lane that falls behind refuses pictures until a fresh start', async () => {
  const w = world();
  w.desk.start();
  w.visitor.start();
  await w.run(1000);
  let asked = 0;
  w.desk.on('key', () => (asked += 1));
  // more is waiting than the lane sends in about a second and a half: the next picture is refused
  const much = Math.round(w.desk.kbps * 170);
  assert.ok(w.desk.sendVideo(new Uint8Array(much), { key: true }));
  assert.ok(w.desk.sendVideo(new Uint8Array(40000)));
  assert.strictEqual(w.desk.sendVideo(new Uint8Array(40000)), false);
  assert.strictEqual(asked, 1);
  assert.strictEqual(w.desk.sendVideo(new Uint8Array(100)), false);
  assert.ok(w.desk.videoBacklogMs() > 1000);
  assert.ok(w.desk.sendVideo(new Uint8Array(2000), { key: true }));
});

test('it stays inside eight messages a second and its allowance', async () => {
  const w = world({ servers: [{ delay: 100 }] });
  w.desk.start();
  w.visitor.start();
  await w.run(1000);
  const from = w.a.sent.length;
  const began = w.clock();
  const file = w.desk.channel('file:big');
  file.send(new Uint8Array(2000000));
  await w.run(10000);
  const sent = w.a.sent.slice(from);
  const seconds = (w.clock() - began) / 1000;
  assert.ok(sent.length / seconds <= 8.5, `${(sent.length / seconds).toFixed(1)} messages a second`);
  const kbps = (sent.reduce((sum, m) => sum + m.size, 0) * 8) / seconds / 1000;
  assert.ok(kbps <= w.desk.maxKbps * 1.05, `${Math.round(kbps)} kbps`);
  assert.ok(kbps > 300, `${Math.round(kbps)} kbps is too little`);
  assert.ok(sent.every((m) => m.size <= 49000));
  assert.ok(file.bufferedAmount < 2000000, 'what arrived is no longer counted as waiting');
});

test('a click leaves at once, and never more than eight messages go out in a second', async () => {
  const w = world({ servers: [{ delay: 100 }] });
  const got = [];
  w.desk.on('channel', (ch) => (ch.onmessage = (e) => got.push({ what: e.data, at: w.clock() })));
  w.desk.start();
  w.visitor.start();
  const ctl = w.visitor.channel('ctl');
  await w.run(2000);
  const pressed = w.clock();
  ctl.send('click');
  await w.run(300);
  assert.strictEqual(got.length, 1);
  assert.ok(got[0].at - pressed <= 150, `a click took ${got[0].at - pressed} ms on a server that takes 100`);
  // a burst of input: all of it arrives, in order, and the pace holds
  const from = w.b.sent.length;
  const began = w.clock();
  for (let i = 0; i < 40; i++) {
    ctl.send('key ' + i);
    await w.run(25);
  }
  await w.run(1000);
  assert.deepStrictEqual(got.slice(1).map((g) => g.what), Array.from({ length: 40 }, (_, i) => 'key ' + i));
  const sent = w.b.sent.slice(from).map((m) => m.at);
  for (const at of sent) assert.ok(sent.filter((t) => t > at - 1000 && t <= at).length <= 8, 'more than eight messages in one second');
  assert.ok(sent.length >= 8, 'the burst was spread over ' + sent.length + ' messages');
  assert.ok(w.clock() - began < 3000);
});

test('a sender of much data is told when to go on', async () => {
  const w = world({ servers: [{ delay: 50 }] });
  w.visitor.on('channel', () => {});
  w.desk.start();
  w.visitor.start();
  const file = w.desk.channel('get:x');
  let low = 0;
  file.addEventListener('bufferedamountlow', () => (low += 1), { once: true });
  file.send(new Uint8Array(250000));
  assert.ok(file.bufferedAmount > file.highWater);
  await w.run(15000);
  assert.strictEqual(low, 1);
  assert.strictEqual(file.bufferedAmount, 0);
});

test('the desk moves to another server when the present one goes quiet', async () => {
  const w = world();
  const got = [];
  w.visitor.on('channel', (ch) => (ch.onmessage = (e) => got.push(e.data)));
  w.desk.start();
  w.visitor.start();
  const ctl = w.desk.channel('ctl');
  await w.run(2000);
  assert.strictEqual(w.desk.primary, 0);
  w.servers[0].down = true;
  ctl.send('after the first server went away');
  await w.run(9000);
  assert.strictEqual(w.desk.primary, 1);
  assert.strictEqual(w.visitor.follow, 1);
  assert.deepStrictEqual(got, ['after the first server went away']);
});

test('nothing readable is on the wire, and foreign or repeated messages are ignored', async () => {
  const w = world({ servers: [{ delay: 50 }] });
  const got = [];
  w.visitor.on('channel', (ch) => (ch.onmessage = (e) => got.push(e.data)));
  w.desk.start();
  w.visitor.start();
  const ctl = w.desk.channel('ctl');
  ctl.send('the password is swordfish');
  await w.run(1500);
  assert.deepStrictEqual(got, ['the password is swordfish']);
  const all = Buffer.concat(w.wire.map((b) => Buffer.from(b))).toString('latin1');
  assert.ok(!all.includes('swordfish') && !all.includes('ctl'));
  // every message once more, and one under another key
  for (const bytes of [...w.wire]) w.b.deliver('t/vl', bytes, 0);
  const stranger = new Lane({ transport: w.a, sendTopic: 't/vl', recvTopic: 't/none', sendKey: new Uint8Array(32).fill(9), recvKey: new Uint8Array(32).fill(9), lead: true, now: w.clock, timers: false });
  stranger.start();
  stranger.opened = true;
  stranger.channel('ctl').send('from a stranger');
  stranger._flush();
  await w.run(1000);
  assert.deepStrictEqual(got, ['the password is swordfish']);
});

test('leaving says goodbye, and silence is noticed', async () => {
  const w = world({ servers: [{ delay: 50 }] });
  const events = [];
  w.desk.on('bye', () => events.push('bye'));
  w.desk.on('unstable', (u) => events.push(u ? 'shaky' : 'steady'));
  w.desk.on('lost', () => events.push('lost'));
  w.desk.start();
  w.visitor.start();
  await w.run(1000);
  w.servers[0].down = true;
  await w.run(4000);
  w.servers[0].down = false;
  await w.run(1000);
  assert.deepStrictEqual(events, ['shaky', 'steady']);
  w.visitor.close();
  await w.run(500);
  assert.deepStrictEqual(events, ['shaky', 'steady', 'bye']);
  const alone = world({ servers: [{ delay: 50 }] });
  let lost = 0;
  alone.desk.on('lost', () => (lost += 1));
  alone.desk.start();
  alone.visitor.start();
  await alone.run(1000);
  alone.servers[0].down = true;
  await alone.run(16000);
  assert.ok(lost >= 1);
});

test('the lane takes its keys and topics from the pairing channel, mirrored on the two sides', () => {
  const desk = { sendKey: new Uint8Array(32).fill(3), recvKey: new Uint8Array(32).fill(4), sendTopic: 'perch/v1/s/abc/v' };
  const visitor = { sendKey: desk.recvKey, recvKey: desk.sendKey, sendTopic: 'perch/v1/s/abc/h' };
  assert.deepStrictEqual(laneKeys(desk).sendKey, laneKeys(visitor).recvKey);
  assert.deepStrictEqual(laneKeys(desk).recvKey, laneKeys(visitor).sendKey);
  assert.notDeepStrictEqual(laneKeys(desk).sendKey, desk.sendKey);
  assert.deepStrictEqual(laneTopics(desk), { sendTopic: 'perch/v1/s/abc/vl', recvTopic: 'perch/v1/s/abc/hl' });
  assert.deepStrictEqual(laneTopics(visitor), { sendTopic: 'perch/v1/s/abc/hl', recvTopic: 'perch/v1/s/abc/vl' });
});
