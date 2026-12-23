// End-to-end check on this PC: starts two copies of the app with throwaway profiles, has
// one connect to the other, and verifies that picture, sound, pointer control, the file
// manager, Windows shortcuts and the phone's pointer modes really work. Uses a private
// broker on this machine unless run with --live.
//
//   npm run selftest            private broker, nothing leaves this PC
//   npm run selftest -- --live  through the public meeting servers
//   npm run selftest -- --only=lane   just the sessions that go through the meeting servers
//   npm run selftest -- --only=sweep  just the session through a swept door
//   npm run selftest -- --only=lift   just the session that starts on the meeting servers and moves up
//   npm run selftest -- --only=race   just the session whose direct path opens while the other way is starting

import { spawn } from 'node:child_process';
import { createRequire } from 'node:module';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { networkInterfaces, tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import http from 'node:http';
import net from 'node:net';

const require = createRequire(import.meta.url);
const root = join(dirname(fileURLToPath(import.meta.url)), '..');
const electron = require('electron');
const input = require('../src/main/input-win.js');
const winShell = require('../src/main/win-shell.js');
// --clipboard also copies files through the real clipboard, which replaces what is on it
const clipboardToo = process.argv.includes('--clipboard');
const live = process.argv.includes('--live');
const exe = process.argv.find((a) => a.startsWith('--exe='));
const only = (process.argv.find((a) => a.startsWith('--only=')) || '').slice(7);

const shots = process.argv.includes('--shots') ? join(root, 'design', 'screens') : '';
if (shots) mkdirSync(shots, { recursive: true });

const results = [];
const check = (name, ok, detail = '') => {
  results.push({ name, ok });
  console.log(`${ok ? 'PASS' : 'FAIL'}  ${name}${detail ? '  (' + detail + ')' : ''}`);
};

// Removes a temporary folder. An app that is still closing can hold a file for a moment, and a
// folder left behind in the temp directory is no reason to fail the run.
function tidy(folder) {
  try {
    rmSync(folder, { recursive: true, force: true, maxRetries: 8, retryDelay: 250 });
  } catch {}
}

const children = [];
function launch(label, env) {
  const profile = mkdtempSync(join(tmpdir(), 'perch-selftest-'));
  const cleanEnv = { ...process.env, PERCH_TEST: '1', PERCH_PROFILE: profile, ...(shots ? { PERCH_SHOT: shots, PERCH_TEST_NAME: 'Studio PC' } : {}), ...env };
  delete cleanEnv.ELECTRON_RUN_AS_NODE;
  const child = exe
    ? spawn(exe.slice(6), [], { env: cleanEnv, stdio: ['ignore', 'pipe', 'pipe'] })
    : spawn(electron, ['.'], { cwd: root, env: cleanEnv, stdio: ['ignore', 'pipe', 'pipe'] });
  const waiters = [];
  const events = [];
  let buffer = '';
  child.stdout.on('data', (chunk) => {
    buffer += chunk;
    let nl;
    while ((nl = buffer.indexOf('\n')) >= 0) {
      const line = buffer.slice(0, nl).trim();
      buffer = buffer.slice(nl + 1);
      if (!line.startsWith('PERCH ')) continue;
      const event = JSON.parse(line.slice(6));
      if (event.event === 'console') console.log(`      [${label} page] ${event.level}: ${event.message}  (${String(event.source).split('/').pop()}:${event.line})`);
      events.push(event);
      for (const w of [...waiters]) {
        if (w.match(event)) {
          waiters.splice(waiters.indexOf(w), 1);
          w.resolve(event);
        }
      }
    }
  });
  child.stderr.on('data', (chunk) => {
    const text = String(chunk);
    if (/error|refused|failed/i.test(text) && !/GPU|cache|DevTools|dxgi|WGC/i.test(text)) process.stderr.write(`[${label}] ${text}`);
  });
  const app = {
    label,
    profile,
    child,
    events,
    wait(match, ms = 40000) {
      const seen = events.find(match);
      if (seen) return Promise.resolve(seen);
      return new Promise((resolve) => {
        const w = { match, resolve };
        waiters.push(w);
        setTimeout(() => {
          if (waiters.includes(w)) {
            waiters.splice(waiters.indexOf(w), 1);
            resolve(null);
          }
        }, ms);
      });
    },
  };
  children.push(app);
  return app;
}

// ---- a visitor whose network hides the port it writes from: the swept door ----
// The desk's door lets nothing in but a port it was swept open for, the way two real networks
// do when the visitor's hands out a random port for every destination. The visitor has to get
// in by writing from many ports at once, and the session must then run directly, at full speed.
async function sweepRun(brokerEnv) {
  const desk = launch('sweep desk', { ...brokerEnv, PERCH_TEST_INPUT: 'dry', PERCH_TEST_NAT: 'moves', PERCH_TEST_REACH: '3', PERCH_TEST_FAN: '1' });
  const ready = await desk.wait((e) => e.event === 'ready');
  if (!ready || !ready.online) return check('a desk starts for the run through a swept door', false);
  const viewer = launch('sweep viewer', { ...brokerEnv, PERCH_TEST_CONNECT: `${ready.deskId}:${ready.password}`, PERCH_TEST_NET: 'hides' });
  const trace = await desk.wait((e) => e.event === 'trace' && !(e.live && e.lane), 50000);
  const fan = viewer.events.find((e) => e.event === 'fan');
  const sweep = trace && trace.door ? trace.door.sweep : null;
  check(
    'a visitor whose network hides its port gets a direct path: the desk sweeps its door open and the visitor writes from many ports',
    !!trace && trace.live && !trace.lane && /^door \S+ to outside \S+$/.test(trace.path) && !!sweep && sweep.hits >= 1 && !!fan && fan.ok && !!trace.net && trace.net.hides === true,
    trace ? (trace.live ? `${trace.path}; ${sweep ? sweep.ports + ' ports swept in ' + sweep.rounds + ' round(s), ' + sweep.hits + ' of the visitor\'s ' + (fan ? fan.ports : '?') + ' ports got in' : 'no sweep'}` : 'no path: ' + trace.why) : 'no report'
  );
  const video = trace && trace.live && !trace.lane ? await viewer.wait((e) => e.event === 'viewer' && e.step === 'video', 30000) : null;
  const moved = await desk.wait((e) => e.event === 'dry-input' && e.ev.t === 'mm' && Math.abs(e.ev.x - 0.25) < 0.01 && Math.abs(e.ev.y - 0.75) < 0.01, 15000);
  check(
    'the session runs over that path at full speed, picture and pointer',
    !!video && video.width > 300 && video.frames > 20 && video.route === 'direct' && !!moved,
    video ? `${video.width}x${video.height}, ${video.frames} frames, ${video.fps} fps, ${video.kbps} kbps, there and back ${video.rttMs} ms; pointer and keys through: ${video.input}, a pointer move ${moved ? 'arrived' : 'never arrived'}` : 'no picture'
  );
  if (!moved && process.env.PERCH_SELFTEST_DUMP) {
    const brief = (e) => JSON.stringify(e).slice(0, 260);
    console.log('      DUMP desk:\n        ' + desk.events.filter((e) => e.event !== 'console').slice(-40).map(brief).join('\n        '));
    console.log('      DUMP viewer:\n        ' + viewer.events.slice(-30).map(brief).join('\n        '));
  }
  await viewer.wait((e) => e.event === 'viewer' && e.step === 'done', 60000);
  viewer.child.kill();
  const ended = await desk.wait((e) => e.event === 'session-ended' && e.wasLive, 30000);
  await new Promise((r) => setTimeout(r, 300));
  const logFile = join(desk.profile, 'connections.log');
  const log = existsSync(logFile) ? readFileSync(logFile, 'utf8') : '';
  check(
    'the desk log says the sweep opened the way',
    !!ended && /  (connected: |moved up from the meeting servers to a direct path after [\d.]+ s there: )door \S+ to outside \S+, through this desk's own door, which a sweep of \d+ ports opened for a visitor whose network hides its port \(round \d\)/.test(log),
    (log.split('\n').filter((l) => /connected|moved up|no path/.test(l)).pop() || 'no log').trim().slice(0, 220)
  );
  desk.child.kill();
}

// ---- start through the meeting servers, then move up to a direct path mid-session ----
// No direct path at first, so the session starts through the broker. A few seconds in, the
// desk sweeps its door open and the visitor gets through: picture, sound and channels have to
// move over to the direct path while files are on their way, and nothing may be lost.
// ---- the direct path opens while the way through the meeting servers is still starting ----
// The usual case on a phone: the desk has just begun the other way when the direct path comes
// up. The session must end up entirely on the direct path: picture, pointer, keys and files.
async function raceRun(brokerEnv) {
  const desk = launch('race desk', { ...brokerEnv, PERCH_TEST_INPUT: 'dry', PERCH_TEST_NAT: 'keeps', PERCH_TEST_LANE: 'race' });
  const ready = await desk.wait((e) => e.event === 'ready');
  if (!ready || !ready.online) return check('a desk starts for the run where both ways start together', false);
  const viewer = launch('race viewer', { ...brokerEnv, PERCH_TEST_CONNECT: `${ready.deskId}:${ready.password}`, PERCH_TEST_SLOW_FRAME: '1' });
  const trace = await desk.wait((e) => e.event === 'trace' && !(e.live && e.lane), 50000);
  const video = trace && trace.live ? await viewer.wait((e) => e.event === 'viewer' && e.step === 'video', 30000) : null;
  check(
    'a direct path that opens while the other way is starting takes the whole session: the picture',
    !!trace && trace.live && !!video && video.route === 'direct' && video.frames > 20 && video.width > 300,
    video ? `${trace.path}; ${video.width}x${video.height}, ${video.fps} fps, ${video.kbps} kbps` : trace ? (trace.live ? 'no picture report' : 'no path: ' + trace.why) : 'no report'
  );
  const file = await viewer.wait((e) => e.event === 'viewer' && e.step === 'file', 60000);
  const files = await viewer.wait((e) => e.event === 'viewer' && e.step === 'files', 120000);
  const input = await viewer.wait((e) => e.event === 'viewer' && e.step === 'input', 60000);
  const pointed = input ? await desk.wait((e) => e.event === 'dry-input' && e.ev.t === 'mm' && Math.abs(e.ev.x - 0.35) < 0.01 && Math.abs(e.ev.y - 0.65) < 0.01, 8000) : null;
  check(
    'and pointer, keys and files: they travel the direct path, and still do after the other way has closed',
    !!input && input.via === 'direct' && !!pointed && !!file && file.ok && !!files && files.ok !== false && files.upload && files.same,
    `pointer and keys through: ${input ? input.via : 'no report'}; a late pointer move ${pointed ? 'arrived' : 'never arrived'}; file ${file ? (file.ok ? 'sent' : 'failed: ' + file.reason) : 'no report'}; file manager ${files ? (files.upload && files.same ? 'worked' : JSON.stringify(files).slice(0, 120)) : 'no report'}`
  );
  await viewer.wait((e) => e.event === 'viewer' && e.step === 'done', 30000);
  viewer.child.kill();
  await desk.wait((e) => e.event === 'session-ended' && e.wasLive, 30000);

  // the same from the phone page: what it taps has to reach the desk, seconds into the session
  const from = desk.events.length;
  const phone = launch('race phone', { ...brokerEnv, PERCH_TEST_PHONE: `${ready.deskId}:${ready.password}`, PERCH_TEST_POINTER: '1' });
  const way = await desk.wait((e) => e.event === 'trace' && !(e.live && e.lane) && desk.events.indexOf(e) >= from, 50000);
  const seen = await phone.wait((e) => e.event === 'phone', 60000);
  const ran = await phone.wait((e) => e.event === 'phone-pointer', 90000);
  await new Promise((r) => setTimeout(r, 800));
  const taps = desk.events.slice(from).filter((e) => e.event === 'dry-input' && e.ev.t === 'mb' && e.ev.d).map((e) => e.ev);
  const close = (a, b) => Math.abs(a - b) < 0.02;
  check(
    'the same on the phone page: the picture is the direct one and its taps reach the desk',
    !!way && way.live && !!seen && seen.live && seen.width > 0 && !!ran && taps.length >= 3 && close(taps[0].x, 0.5) && close(taps[0].y, 0.5),
    `${way ? (way.live ? way.path : 'no path: ' + way.why) : 'no report'}; picture ${seen ? seen.width + 'x' + seen.height : 'none'}; ${taps.length} clicks arrived${taps[0] ? ', the first at ' + taps[0].x.toFixed(3) + ',' + taps[0].y.toFixed(3) : ''}`
  );
  phone.child.kill();
  desk.child.kill();
}

async function liftRun(brokerEnv) {
  const desk = launch('lift desk', { ...brokerEnv, PERCH_TEST_INPUT: 'dry', PERCH_TEST_NAT: 'moves', PERCH_TEST_REACH: '3', PERCH_TEST_FAN: 'late', PERCH_TEST_LANE: '1' });
  const ready = await desk.wait((e) => e.event === 'ready');
  if (!ready || !ready.online) return check('a desk starts for the run that moves up to a direct path', false);
  const viewer = launch('lift viewer', { ...brokerEnv, PERCH_TEST_CONNECT: `${ready.deskId}:${ready.password}`, PERCH_TEST_NET: 'hides', PERCH_TEST_SLOW_FRAME: '1' });
  const started = await desk.wait((e) => e.event === 'trace', 50000);
  const before = started && started.live ? await viewer.wait((e) => e.event === 'viewer' && e.step === 'video', 30000) : null;
  check(
    'with no direct path yet, the session starts through the meeting servers',
    !!started && started.live && started.lane && !!before && before.route === 'meeting servers' && before.frames > 3,
    before ? `${before.width}x${before.height} ${before.codec}, ${before.frames} pictures in the first seconds, ${before.fps} a second` : started ? (started.live ? 'no picture' : 'no path: ' + started.why) : 'no report'
  );
  const moved = await desk.wait((e) => e.event === 'trace' && e.live && e.lifted, 40000);
  const after = moved ? await viewer.wait((e) => e.event === 'viewer' && e.step === 'lifted', 30000) : null;
  const sweep = moved && moved.door ? moved.door.sweep : null;
  check(
    'the session moves up to the direct path the moment the sweep opens it: full picture, sound allowed again',
    !!moved && /^door \S+ to outside \S+$/.test(moved.path) && !!sweep && sweep.hits >= 1 && !!after && after.route === 'direct' && !!before && after.width >= before.width && after.fps >= 5 && after.sound === true && after.track === true,
    after ? `${moved.path}; ${after.width}x${after.height}, ${after.fps} fps, ${after.kbps} kbps, there and back ${after.rttMs} ms; sound ${after.sound ? 'allowed' : 'not allowed'}` : moved ? 'moved up, no picture report' : 'never moved up'
  );
  const pointed = await desk.wait((e) => e.event === 'dry-input' && e.ev.t === 'mm' && Math.abs(e.ev.x - 0.6) < 0.01 && Math.abs(e.ev.y - 0.4) < 0.01, 15000);
  const file = await viewer.wait((e) => e.event === 'viewer' && e.step === 'file', 60000);
  const files = await viewer.wait((e) => e.event === 'viewer' && e.step === 'files', 120000);
  const input = await viewer.wait((e) => e.event === 'viewer' && e.step === 'input', 60000);
  const late = input ? await desk.wait((e) => e.event === 'dry-input' && e.ev.t === 'mm' && Math.abs(e.ev.x - 0.35) < 0.01 && Math.abs(e.ev.y - 0.65) < 0.01, 8000) : null;
  check(
    'the pointer works on the new path, and the files that were on their way all arrive',
    !!pointed && !!input && input.via === 'direct' && !!late && !!file && file.ok && !!files && files.ok !== false && files.upload && files.same,
    `pointer ${pointed ? pointed.ev.x + ',' + pointed.ev.y : 'never arrived'}, pointer and keys through: ${input ? input.via : 'no report'}, a late move ${late ? 'arrived' : 'never arrived'}; file ${file ? (file.ok ? 'sent' : 'failed: ' + file.reason) : 'no report'}; file manager ${files ? JSON.stringify(files).slice(0, 160) : 'no report'}`
  );
  await viewer.wait((e) => e.event === 'viewer' && e.step === 'done', 60000);
  viewer.child.kill();
  const ended = await desk.wait((e) => e.event === 'session-ended' && e.wasLive, 30000);
  await new Promise((r) => setTimeout(r, 300));
  const logFile = join(desk.profile, 'connections.log');
  const log = existsSync(logFile) ? readFileSync(logFile, 'utf8') : '';
  check(
    'the desk log tells both halves: started through the meeting servers, then moved up',
    !!ended && /  connected: through the meeting server \S+ for a start, because no direct path had opened after [\d.]+ s: /.test(log) && /  moved up from the meeting servers to a direct path after [\d.]+ s there: door \S+ to outside \S+, through this desk's own door, which a sweep of \d+ ports opened/.test(log),
    (log.split('\n').find((l) => /moved up/.test(l)) || log.split('\n').find((l) => /connected|no path/.test(l)) || 'no log').trim().slice(0, 240)
  );
  desk.child.kill();
}

// ---- networks that refuse every direct connection: through the meeting servers ----
// The desk is told to give up on a direct path at once, so the whole session (picture, pointer,
// files) has to travel through the broker. A second run has a phone page that is sent whole
// pictures, the way a device that can decode nothing else gets them.
async function laneRuns(brokerEnv) {
  const desk = launch('lane desk', { ...brokerEnv, PERCH_TEST_INPUT: 'dry', PERCH_TEST_NAT: 'keeps', PERCH_TEST_LANE: '1' });
  const ready = await desk.wait((e) => e.event === 'ready');
  if (!ready || !ready.online) return check('a desk starts for the run through the meeting servers', false);
  const target = `${ready.deskId}:${ready.password}`;
  const viewer = launch('lane viewer', { ...brokerEnv, PERCH_TEST_CONNECT: target, PERCH_TEST_NET: 'hides' });
  const trace = await desk.wait((e) => e.event === 'trace', 45000);
  check(
    'with no direct path, the session goes through the meeting servers',
    !!trace && trace.live && trace.lane && /^the meeting server /.test(trace.path),
    trace ? (trace.live ? 'through ' + trace.path : 'no path: ' + trace.why) : 'no report'
  );
  const video = await viewer.wait((e) => e.event === 'viewer' && e.step === 'video', 30000);
  const sound = await viewer.wait((e) => e.event === 'viewer' && e.step === 'sound', 5000);
  check(
    'the picture arrives that way, and no sound is promised',
    !!video && video.frames > 3 && video.width >= 640 && video.route === 'meeting servers' && !!sound && !sound.allowed,
    video ? `${video.width}x${video.height} ${video.codec}, ${video.frames} pictures, ${video.fps} a second, ${video.kbps} kbps, there and back ${video.rttMs} ms` : 'no picture'
  );
  const moved = await desk.wait((e) => e.event === 'dry-input' && e.ev.t === 'mm' && Math.abs(e.ev.x - 0.25) < 0.01 && Math.abs(e.ev.y - 0.75) < 0.01, 15000);
  const file = await viewer.wait((e) => e.event === 'viewer' && e.step === 'file', 60000);
  const files = await viewer.wait((e) => e.event === 'viewer' && e.step === 'files', 120000);
  check(
    'pointer, a sent file and the file manager work that way too',
    !!moved && !!file && file.ok && !!files && files.ok !== false && files.upload && files.same,
    `pointer ${moved ? moved.ev.x + ',' + moved.ev.y : 'never arrived'}; file ${file ? (file.ok ? 'sent' : 'failed') : 'no report'}; file manager ${files ? JSON.stringify(files).slice(0, 160) : 'no report'}`
  );
  const switched = await viewer.wait((e) => e.event === 'viewer' && (e.step === 'display' || e.step === 'done'), 60000);
  if (switched && switched.step === 'display') {
    check('another screen can be chosen on that way', switched.switched && switched.width > 0, `${switched.width}x${switched.height}`);
    await viewer.wait((e) => e.event === 'viewer' && e.step === 'done', 20000);
  }
  await new Promise((r) => setTimeout(r, 300));
  const logFile = join(desk.profile, 'connections.log');
  const log = existsSync(logFile) ? readFileSync(logFile, 'utf8') : '';
  check(
    "the desk log says what the visitor's app measured about its network",
    !!trace && !!trace.net && trace.net.hides === true && /    the visitor's network, as its app measured it: hides its ports: .*\(25041\/31877, 9021\/40112, 51200\/17733\)/.test(log),
    (log.split('\n').find((l) => /as its app measured it/.test(l)) || 'not in the log').trim().slice(0, 200)
  );
  check('the desk log says which way the session took and why', /  connected: through the meeting server \S+ for a start, because no direct path had opened after [\d.]+ s: /.test(log), (log.split('\n').find((l) => /connected|no path/.test(l)) || 'no log').trim().slice(0, 200));
  viewer.child.kill();
  const ended = await desk.wait((e) => e.event === 'session-ended' && e.wasLive, 30000);
  check('the desk notices the visitor left on that way', !!ended, ended ? ended.reason : 'still marked connected');
  desk.child.kill();

  const plain = launch('lane desk, whole pictures', { ...brokerEnv, PERCH_TEST_INPUT: 'dry', PERCH_TEST_NAT: 'keeps', PERCH_TEST_LANE: '1', PERCH_TEST_LANE_CODEC: 'jpeg' });
  const plainReady = await plain.wait((e) => e.event === 'ready');
  if (!plainReady || !plainReady.online) return check('a desk starts for the phone run through the meeting servers', false);
  const phone = launch('lane phone', { ...brokerEnv, PERCH_TEST_PHONE: `${plainReady.deskId}:${plainReady.password}` });
  const saw = await phone.wait((e) => e.event === 'phone', 60000);
  check(
    'the phone page gets in through the meeting servers, also as whole pictures',
    !!saw && saw.live && saw.width > 300,
    saw ? saw.error || `${saw.width}x${saw.height}` : 'no report'
  );
  phone.child.kill();
  plain.child.kill();
}

async function main() {
  let broker = null;
  let brokerEnv = {};
  if (!live) {
    // Pages speak MQTT over WebSocket, so each WebSocket is piped into the broker's TCP port.
    const aedes = require('aedes')();
    const { WebSocketServer } = require('ws');
    const tcp = net.createServer(aedes.handle);
    await new Promise((r) => tcp.listen(0, '127.0.0.1', r));
    const server = http.createServer();
    new WebSocketServer({ server }).on('connection', (socket) => {
      const pipe = net.connect(tcp.address().port, '127.0.0.1');
      socket.on('message', (data) => pipe.write(data));
      pipe.on('data', (data) => socket.readyState === 1 && socket.send(data));
      socket.on('close', () => pipe.destroy());
      pipe.on('close', () => socket.close());
      pipe.on('error', () => socket.close());
      socket.on('error', () => pipe.destroy());
    });
    await new Promise((r) => server.listen(0, '127.0.0.1', r));
    broker = { aedes, server, tcp };
    brokerEnv = { PERCH_BROKERS: 'ws://127.0.0.1:' + server.address().port };
  }
  console.log(live ? 'Using the public meeting servers.' : 'Using a private broker on this PC.');
  const closeBroker = () => {
    if (!broker) return;
    broker.aedes.close();
    broker.server.close();
    broker.tcp.close();
  };
  if (only === 'lane' || only === 'sweep' || only === 'lift' || only === 'race') {
    await (only === 'lane' ? laneRuns : only === 'lift' ? liftRun : only === 'race' ? raceRun : sweepRun)(brokerEnv);
    return closeBroker();
  }

  const cursorBefore = input.cursorPosition();

  const host = launch('desk', { ...brokerEnv, PERCH_TEST_NAT: 'keeps' });
  const ready = await host.wait((e) => e.event === 'ready');
  check('desk app starts and reaches a meeting server', !!ready && ready.online, ready ? 'desk ' + ready.deskId : 'no start');
  if (!ready || !ready.online) return;

  const wrong = launch('wrong-password', { ...brokerEnv, PERCH_TEST_CONNECT: `${ready.deskId}:not-the-password` });
  const refused = await wrong.wait((e) => e.event === 'viewer' && e.step === 'error');
  check('a wrong password is refused', !!refused && refused.code === 'wrong-password', refused ? refused.code : 'no reply');
  wrong.child.kill();

  const viewer = launch('viewer', { ...brokerEnv, PERCH_TEST_CONNECT: `${ready.deskId}:${ready.password}` });
  const liveEvent = await host.wait((e) => e.event === 'session-live');
  check('the right password opens a session', !!liveEvent);
  if (!liveEvent) {
    const why = viewer.events.find((e) => e.event === 'viewer' && e.step === 'error');
    console.log('      viewer said:', why ? why.code : 'nothing');
    return;
  }

  const video = await viewer.wait((e) => e.event === 'viewer' && e.step === 'video');
  check(
    'the screen arrives as video',
    !!video && video.width > 300 && video.frames > 20,
    video ? `${video.width}x${video.height}, ${video.frames} frames, ${video.fps} fps, ${video.kbps} kbps, ${video.codec}, ${video.route}` : 'no video'
  );

  const moved = await host.wait((e) => e.event === 'input');
  check(
    'pointer control lands where the visitor pointed',
    !!moved && Math.abs(moved.x - moved.expected.x) <= 2 && Math.abs(moved.y - moved.expected.y) <= 2,
    moved ? `cursor ${moved.x},${moved.y}; aimed ${Math.round(moved.expected.x)},${Math.round(moved.expected.y)}` : 'no input seen'
  );

  check(
    'the delay on this PC is measured and small',
    !!video && video.delayMs != null && video.delayMs < 150,
    video ? `${video.delayMs} ms: buffer and decode ${video.bufferMs} ms, round trip ${video.rttMs} ms, decoder ${video.hardware || 'unknown'}` : 'no numbers'
  );
  const sound = await viewer.wait((e) => e.event === 'viewer' && e.step === 'sound', 5000);
  check(
    "the desk's sound arrives with the picture",
    !!sound && sound.allowed && sound.track && sound.packets > 0,
    sound ? `${sound.packets} sound packets` : 'no report'
  );

  const fileSent = await viewer.wait((e) => e.event === 'viewer' && e.step === 'file');
  const fileGot = await host.wait((e) => e.event === 'file', 15000);
  let sizeOnDisk = -1;
  try {
    sizeOnDisk = statSync(fileGot.path).size;
  } catch {}
  check('a file sent by the visitor is saved on the desk', !!fileSent && fileSent.ok && sizeOnDisk === fileSent.size, `${sizeOnDisk} bytes`);

  const managed = await viewer.wait((e) => e.event === 'viewer' && e.step === 'files', 30000);
  check(
    'the file manager browses, makes a folder, copies both ways, renames and deletes',
    !!managed && managed.ok,
    managed ? Object.entries(managed).filter(([k]) => k !== 'ok' && k !== 'event' && k !== 'step').map(([k, v]) => `${k} ${v}`).join(', ') : 'no report'
  );

  const done = await viewer.wait((e) => e.event === 'viewer' && e.step === 'done', 20000);
  const display = viewer.events.find((e) => e.event === 'viewer' && e.step === 'display');
  if (display) {
    check(
      'switching to the other monitor changes the picture',
      display.switched && display.width === display.expect.width && display.height === display.expect.height,
      `${display.width}x${display.height}, expected ${display.expect.width}x${display.expect.height}`
    );
  }
  check('the visitor finished its run', !!done);

  const phone = launch('phone', { ...brokerEnv, PERCH_TEST_PHONE: `${ready.deskId}:${ready.password}` });
  const phoneSaw = await phone.wait((e) => e.event === 'phone', 60000);
  check(
    'the phone page connects to the same desk at the same time',
    !!phoneSaw && phoneSaw.live && phoneSaw.width > 300,
    phoneSaw ? (phoneSaw.error || `${phoneSaw.width}x${phoneSaw.height}`) : 'no report'
  );
  phone.child.kill();

  viewer.child.kill();
  const ended = await host.wait((e) => e.event === 'session-ended' && e.wasLive, 30000);
  check('the desk notices the visitor left', !!ended, ended ? ended.reason : 'still marked connected');

  if (cursorBefore) input.move(cursorBefore.x, cursorBefore.y);
  host.child.kill();

  // ---- a visitor behind a second router on the desk's own network ----
  // The desk keeps its addresses to itself and the visitor reports one the desk cannot reach,
  // so a session can only open when the desk writes to "a device near it" at the visitor's
  // port. This PC's own network addresses stand in for that router.
  const mine = Object.values(networkInterfaces()).flat().filter((a) => a && a.family === 'IPv4' && !a.internal && !a.address.startsWith('169.254.')).map((a) => a.address);
  if (!mine.length) {
    console.log('SKIP  a visitor behind a second router (this PC has no network address)');
  } else {
    const routed = launch('routed desk', { ...brokerEnv, PERCH_TEST_INPUT: 'dry', PERCH_TEST_NEIGHBOURS: mine.join(','), PERCH_TEST_NAT: 'moves' });
    const routedReady = await routed.wait((e) => e.event === 'ready');
    if (!routedReady || !routedReady.online) {
      check('a desk starts for the second-router run', false);
    } else {
      const far = launch('routed viewer', { ...brokerEnv, PERCH_TEST_CONNECT: `${routedReady.deskId}:${routedReady.password}`, PERCH_TEST_DETOUR: '1' });
      const trace = await routed.wait((e) => e.event === 'trace' && !(e.live && e.lane), 50000);
      check(
        'a visitor behind a second router is reached through that router',
        !!trace && trace.live && trace.detours > 0,
        trace ? (trace.live ? trace.path : 'no path: ' + trace.why) : 'no report'
      );
      await new Promise((r) => setTimeout(r, 300));
      const logFile = join(routed.profile, 'connections.log');
      const log = existsSync(logFile) ? readFileSync(logFile, 'utf8') : '';
      check('the desk writes the path it used to its connection log', /  (connected: |moved up from the meeting servers to a direct path after [\d.]+ s there: )own \S+ to \S+ \S+/.test(log), (log.split('\n').filter((l) => /  connected: own|moved up/.test(l)).pop() || log.split('\n')[1] || 'no log').trim().slice(0, 220));
      // which side writes to the other's outside address first follows from the desk's kind of network
      const firstTrace = host.events.find((e) => e.event === 'trace');
      check(
        'the side whose network needs it writes first',
        !!trace && trace.order === 'desk' && !!firstTrace && firstTrace.order === 'visitor' && /, this desk wrote first/.test(log),
        `a desk whose network moves its port: ${trace ? trace.order : 'no report'} first; one that keeps it: ${firstTrace ? firstTrace.order : 'no report'} first`
      );
      far.child.kill();

      // ---- a visitor on another network, known only by its outside address ----
      // No direct path can open here (this PC cannot reach itself by its outside address), which
      // is the point: the desk must be seen to write first, to say in its log what it tried, and
      // then to take the session through the meeting servers by itself.
      const lost = launch('far viewer', { ...brokerEnv, PERCH_TEST_CONNECT: `${routedReady.deskId}:${routedReady.password}`, PERCH_TEST_DETOUR: 'far' });
      const farFrom = routed.events.length; // only what this visitor's session reports
      const gaveUp = await routed.wait((e) => e.event === 'trace' && (e.lane || !e.live) && routed.events.indexOf(e) >= farFrom, 60000);
      await new Promise((r) => setTimeout(r, 300));
      const farLog = existsSync(logFile) ? readFileSync(logFile, 'utf8') : '';
      const sawFar = !!gaveUp && gaveUp.hold && gaveUp.hold.held > 0;
      if (gaveUp && !sawFar) {
        console.log('SKIP  a desk that must write first (this PC has no outside address to test with)');
      } else {
        check(
          'a desk that must write first names its outside address only after it has written',
          sawFar && gaveUp.order === 'desk' && gaveUp.hold.by === 'written' && /until it had written to the visitor's/.test(farLog) && /: wrote [1-9]\d* times, /.test(farLog),
          gaveUp ? `kept back for ${gaveUp.hold.after} ms; ${(farLog.match(/: wrote \d+ times, \d+ answered, heard from it \d+ times/) || ['nothing noted about what was tried'])[0].slice(2)}` : 'no report'
        );
      }
      const farVideo = gaveUp && gaveUp.lane ? await lost.wait((e) => e.event === 'viewer' && e.step === 'video', 30000) : null;
      check(
        'a visitor that no direct path reaches gets in through the meeting servers, by itself',
        !!gaveUp && gaveUp.live && gaveUp.lane && !!farVideo && farVideo.frames > 3 && /connected: through the meeting server \S+ for a start, because no direct path had opened after [\d.]+ s: /.test(farLog),
        gaveUp ? (gaveUp.lane ? `through ${gaveUp.path}; ${farVideo ? farVideo.frames + ' pictures, ' + farVideo.kbps + ' kbps' : 'no picture'}; ${(farLog.match(/no direct path was found in \d+ s/) || [''])[0]}` : 'no path: ' + gaveUp.why) : 'no report'
      );
      lost.child.kill();
    }
    routed.child.kill();
  }

  // ---- a desk on a network that needs the visitor to write first: the desk's own door ----
  // The door is the only address this desk gives out here, so the whole session has to pass
  // through it. (That its opening packets get past a real router is checked against the
  // internet by the network check; on one PC there is no router in between.)
  if (mine.length) {
    const doorDesk = launch('door desk', { ...brokerEnv, PERCH_TEST_INPUT: 'dry', PERCH_TEST_NAT: 'moves', PERCH_TEST_REACH: '3', PERCH_TEST_DOOR: '1' });
    const doorReady = await doorDesk.wait((e) => e.event === 'ready');
    if (!doorReady || !doorReady.online) {
      check('a desk starts for the run through its own door', false);
    } else {
      const caller = launch('door viewer', { ...brokerEnv, PERCH_TEST_CONNECT: `${doorReady.deskId}:${doorReady.password}` });
      const through = await doorDesk.wait((e) => e.event === 'trace' && !(e.live && e.lane), 50000);
      check(
        'a visitor reaches the desk through the desk\'s own door',
        !!through && through.live && through.order === 'door' && /^door \S+ to outside \S+$/.test(through.path),
        through ? (through.live ? through.path : 'no path: ' + through.why) : 'no report'
      );
      const picture = through && through.live ? await caller.wait((e) => e.event === 'viewer' && e.step === 'video', 30000) : null;
      await caller.wait((e) => e.event === 'viewer' && e.step === 'done', 40000);
      caller.child.kill();
      const passed = await doorDesk.wait((e) => e.event === 'door', 20000);
      const used = passed ? passed.peers.filter((p) => p.in > 0) : [];
      check(
        'the picture and everything else pass through the door',
        !!picture && picture.width > 300 && picture.frames > 20 && used.length > 0 && used[0].in > 50 && used[0].out > 200,
        picture && passed ? `${picture.width}x${picture.height}, ${picture.frames} frames, ${picture.fps} fps, ${picture.kbps} kbps; the door passed on ${used.reduce((n, p) => n + p.in, 0)} packets in and ${used.reduce((n, p) => n + p.out, 0)} out` : 'no picture'
      );
      const doorLog = join(doorDesk.profile, 'connections.log');
      const said = existsSync(doorLog) ? readFileSync(doorLog, 'utf8') : '';
      check('the log says the session came through the door', /  (connected: |moved up from the meeting servers to a direct path after [\d.]+ s there: )door \S+ to outside \S+, through this desk's own door/.test(said), (said.split('\n').filter((l) => /connected: door|moved up/.test(l)).pop() || said.split('\n')[1] || 'no log').trim().slice(0, 220));
    }
    doorDesk.child.kill();
  }

  // ---- networks that refuse every direct path: the relay ----
  // Both sides may use nothing but the relay here. The desk asks a stand-in for Cloudflare for
  // the relay's details, exactly as it does with a real key, and hands them to the visitor.
  // First on a desk whose network needs the visitor to write first (it opens its door as well),
  // then on one that writes first itself.
  if (mine.length) {
    const { TurnServer } = require('./turn-server.cjs');
    const turn = new TurnServer({ address: mine[0] });
    const where = await turn.start();
    const KEY = 'selftestkey0001:selftest-secret-0123456789';
    const asked = [];
    const cloud = http.createServer((req, res) => {
      req.resume();
      const ok = req.method === 'POST' && req.url === '/v1/turn/keys/selftestkey0001/credentials/generate-ice-servers' && req.headers.authorization === 'Bearer selftest-secret-0123456789';
      asked.push(ok);
      res.writeHead(ok ? 201 : 401, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify(ok ? { iceServers: [{ urls: ['stun:' + where.address + ':' + where.port] }, { urls: [where.url], username: turn.username, credential: turn.password }] } : {}));
    });
    await new Promise((r) => cloud.listen(0, '127.0.0.1', r));
    const relayEnv = { ...brokerEnv, PERCH_TEST_RELAY_ONLY: '1' };
    const deskEnv = { ...relayEnv, PERCH_TEST_INPUT: 'dry', PERCH_TEST_RELAY_API: `http://127.0.0.1:${cloud.address().port}/v1/turn/keys/`, PERCH_TEST_RELAY_KEY: KEY };

    const relayDesk = launch('relay desk', { ...deskEnv, PERCH_TEST_NAT: 'moves', PERCH_TEST_REACH: '3' });
    const relayReady = await relayDesk.wait((e) => e.event === 'ready');
    if (!relayReady || !relayReady.online) {
      check('a desk starts for the run through the relay', false);
    } else {
      const caller = launch('relay viewer', { ...relayEnv, PERCH_TEST_CONNECT: `${relayReady.deskId}:${relayReady.password}` });
      const through = await relayDesk.wait((e) => e.event === 'trace' && !(e.live && e.lane), 50000);
      check(
        'with every direct path refused, a visitor reaches the desk through the relay',
        !!through && through.live && through.viaRelay && through.order === 'door' && /^relay \S+( tcp)? to relay \S+( tcp)?$/.test(through.path),
        through ? (through.live ? through.path + ', order ' + through.order : 'no path: ' + through.why) : 'no report'
      );
      const picture = through && through.live ? await caller.wait((e) => e.event === 'viewer' && e.step === 'video', 30000) : null;
      await caller.wait((e) => e.event === 'viewer' && e.step === 'done', 40000);
      caller.child.kill();
      const passed = { ...turn.stats };
      check(
        'the picture and everything else pass through the relay',
        !!picture && picture.width > 300 && picture.frames > 20 && passed.toPeers > 400 && passed.toClients > 400,
        picture ? `${picture.width}x${picture.height}, ${picture.frames} frames, ${picture.fps} fps, ${picture.kbps} kbps; the relay passed on ${passed.toPeers} packets` : `no picture; the relay passed on ${passed.toPeers} packets`
      );
      const relayLog = join(relayDesk.profile, 'connections.log');
      const said = existsSync(relayLog) ? readFileSync(relayLog, 'utf8') : '';
      check('the log says the session went through the relay', /  (connected: |moved up from the meeting servers to a direct path after [\d.]+ s there: )relay \S+( tcp)? to relay \S+( tcp)?, through the relay server/.test(said), (said.split('\n').filter((l) => /connected: relay|moved up/.test(l)).pop() || said.split('\n')[1] || 'no log').trim().slice(0, 220));
      check('the desk asked for the relay\'s details once, with its key', asked.length === 1 && asked[0] === true, `${asked.length} request${asked.length === 1 ? '' : 's'}`);
    }
    relayDesk.child.kill();

    const plainDesk = launch('relay desk 2', deskEnv);
    const plainReady = await plainDesk.wait((e) => e.event === 'ready');
    if (!plainReady || !plainReady.online) {
      check('a second desk starts for the run through the relay', false);
    } else {
      const caller = launch('relay viewer 2', { ...relayEnv, PERCH_TEST_CONNECT: `${plainReady.deskId}:${plainReady.password}` });
      const through = await plainDesk.wait((e) => e.event === 'trace' && !(e.live && e.lane), 50000);
      check(
        'the relay also carries a session to a desk that writes first',
        !!through && through.live && through.viaRelay && through.order !== 'door',
        through ? (through.live ? through.path + ', order ' + through.order : 'no path: ' + through.why) : 'no report'
      );
      caller.child.kill();
    }
    plainDesk.child.kill();

    // the key typed into Settings, as a person does it: a wrong secret first, then the right one
    const formDesk = launch('relay settings', { ...brokerEnv, PERCH_TEST_INPUT: 'dry', PERCH_TEST_RELAY_API: deskEnv.PERCH_TEST_RELAY_API, PERCH_TEST_RELAY_FORM: KEY });
    const form = await formDesk.wait((e) => e.event === 'relay-form', 60000);
    check(
      'Settings: a key that is refused is not kept, and the page says why',
      !!form && !!form.refused && form.refused.tone === 'bad' && /refused this key/.test(form.refused.text) && !form.refused.formHidden && !form.keptAfterRefusal,
      form ? (form.error || (form.refused && form.refused.text)) : 'no report'
    );
    check(
      'Settings: a good key is stored protected by Windows, switched on and tried at the relay',
      !!form && !!form.accepted && form.accepted.tone === 'good' && /relay works/.test(form.accepted.text) && form.accepted.formHidden && form.stored && !form.plain && form.read && form.state.set && form.state.ok,
      form ? (form.error || (form.accepted && form.accepted.text) + (form.plain ? '; the secret is readable in settings.json' : '')) : 'no report'
    );
    formDesk.child.kill();
    cloud.close();
    turn.stop();
  }

  // ---- second part: a desk on a dry run, where nothing typed or clicked reaches Windows ----
  const dry = launch('dry desk', { ...brokerEnv, PERCH_TEST_INPUT: 'dry', ...(clipboardToo ? { PERCH_TEST_CLIPBOARD: '1' } : {}) });
  const dryReady = await dry.wait((e) => e.event === 'ready');
  if (!dryReady || !dryReady.online) return check('a second desk starts for the dry run', false);
  const target = `${dryReady.deskId}:${dryReady.password}`;
  const near = (a, b, by = 0.004) => Math.abs(a - b) <= by;
  const inputs = (from) => dry.events.slice(from).filter((e) => e.event === 'dry-input').map((e) => e.ev);

  // Windows shortcuts: the viewer takes a key before Windows does and passes it to the desk.
  // F15 stands in for the Windows key here, because it does nothing wherever it lands.
  const keys = launch('keys viewer', { ...brokerEnv, PERCH_TEST_CONNECT: target, PERCH_TEST_SYSKEYS: '1' });
  const grabbed = await keys.wait((e) => e.event === 'syskeys' && e.active);
  let passed = null;
  if (grabbed) {
    await new Promise((r) => setTimeout(r, 400));
    input.keyEvent('F15', true);
    input.keyEvent('F15', false);
    passed = await dry.wait((e) => e.event === 'dry-input' && e.ev.t === 'k' && e.ev.c === 'F15' && !e.ev.d, 8000);
  }
  const pressed = dry.events.some((e) => e.event === 'dry-input' && e.ev.t === 'k' && e.ev.c === 'F15' && e.ev.d);
  check('a key taken before Windows sees it reaches the desk, press and release', !!grabbed && !!passed && pressed, grabbed ? (passed ? 'F15 down and up' : 'the key never arrived') : 'the keyboard was not taken');
  await keys.wait((e) => e.event === 'viewer' && e.step === 'done', 40000);
  keys.child.kill();
  await dry.wait((e) => e.event === 'session-ended' && e.wasLive, 30000);

  // The phone page: touch, trackpad, the on-screen buttons and a plugged-in mouse.
  const from = dry.events.length;
  const pointer = launch('pointer phone', { ...brokerEnv, PERCH_TEST_PHONE: target, PERCH_TEST_POINTER: '1' });
  const ran = await pointer.wait((e) => e.event === 'phone-pointer', 90000);
  await new Promise((r) => setTimeout(r, 800));
  const seen = inputs(from);
  const clicks = seen.filter((ev) => ev.t === 'mb' && ev.d);
  const [touchTap, padTap, barRight, mouseMiddle] = clicks;
  const strokes = seen.filter((ev) => ev.t === 'mm');
  const lastStroke = strokes.filter((ev) => near(ev.y, 0.5) && ev.x > 0.5).pop();
  const hover = strokes.find((ev) => near(ev.x, 0.25) && near(ev.y, 0.25));
  const say = (ev) => (ev ? `button ${ev.b} at ${ev.x.toFixed(3)},${ev.y.toFixed(3)}` : 'nothing');
  check('phone, touch: a tap clicks under the finger', !!touchTap && touchTap.b === 0 && near(touchTap.x, 0.5) && near(touchTap.y, 0.5), say(touchTap));
  check(
    'phone, trackpad: the whole screen takes a stroke, it pushes the pointer and a tap clicks where the pointer is',
    !!ran && ran.trackpad && ran.aimShown && ran.padEverywhere && !!lastStroke && !!padTap && padTap.b === 0 && near(padTap.x, lastStroke.x) && near(padTap.y, 0.5) && padTap.x > 0.55,
    `${strokes.length} moves, ${say(padTap)}; the finger was at 0.2,0.8`
  );
  check('phone, on-screen buttons: "Right" is a right click at the pointer', !!ran && ran.barShown && !!barRight && barRight.b === 2 && !!padTap && near(barRight.x, padTap.x) && near(barRight.y, padTap.y), say(barRight));
  check('phone, plugged-in mouse: it points directly and its middle button is passed on', !!hover && !!mouseMiddle && mouseMiddle.b === 1 && near(mouseMiddle.x, 0.25) && near(mouseMiddle.y, 0.25), say(mouseMiddle));
  if (ran && ran.error) console.log('      phone page said:', ran.error);
  pointer.child.kill();

  if (clipboardToo) {
    const start = dry.events.length;
    const clip = launch('clipboard viewer', { ...brokerEnv, PERCH_TEST_CONNECT: target, PERCH_TEST_CLIPBOARD: '1' });
    const pasted = await clip.wait((e) => e.event === 'viewer' && e.step === 'paste', 60000);
    await new Promise((r) => setTimeout(r, 500));
    const onDesk = winShell.clipboardFiles();
    const arrived = onDesk.length === 1 && /\\Perch\\clipboard\\[a-z0-9]+\\pasted by perch\.txt$/.test(onDesk[0]) && readFileSync(onDesk[0], 'utf8') === 'hello';
    const ctrlV = inputs(start).some((ev) => ev.t === 'chord' && ev.keys && ev.keys.join('+') === 'ControlLeft+KeyV');
    check('copy on this PC, paste on the desk: the file reaches the desk clipboard and Ctrl+V is pressed there', !!pasted && arrived && ctrlV, `${onDesk.length} file on the clipboard, Ctrl+V ${ctrlV ? 'sent' : 'not sent'}`);

    // the other way: a file is copied "on the desk" (here: by this script) and turns up on the
    // visitor's clipboard as a copy of its own
    const there = mkdtempSync(join(tmpdir(), 'perch-clip-'));
    const original = join(there, 'copied on the desk.txt');
    writeFileSync(original, 'from the desk');
    winShell.setClipboardFiles([original]);
    const brought = await clip.wait((e) => e.event === 'viewer' && e.step === 'brought', 20000);
    const here = winShell.clipboardFiles();
    clip.child.kill(); // both ends share this PC's clipboard, so they would keep passing the file back and forth
    const copied = here.length === 1 && here[0] !== original && /copied on the desk\.txt$/.test(here[0]) && readFileSync(here[0], 'utf8') === 'from the desk';
    check('copy on the desk, paste on this PC: the file is fetched and put on this clipboard', !!brought && copied, here[0] || 'nothing on the clipboard');
    tidy(there);
    setTimeout(() => tidy(join(tmpdir(), 'Perch', 'clipboard')), 1200);
  }

  await sweepRun(brokerEnv);
  await liftRun(brokerEnv);
  await raceRun(brokerEnv);
  await laneRuns(brokerEnv);
  closeBroker();
}

main()
  .catch((err) => check('selftest ran to the end', false, err.message))
  .finally(() => {
    for (const app of children) {
      app.child.kill();
      setTimeout(() => tidy(app.profile), 1500);
    }
    const failed = results.filter((r) => !r.ok).length;
    console.log(`\n${results.length - failed} of ${results.length} checks passed.`);
    setTimeout(() => process.exit(failed ? 1 : 0), 4500);
  });
