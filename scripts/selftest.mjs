// End-to-end check on this PC: starts two copies of the app with throwaway profiles, has
// one connect to the other, and verifies that picture, sound, pointer control, the file
// manager, Windows shortcuts and the phone's pointer modes really work. Uses a private
// broker on this machine unless run with --live.
//
//   npm run selftest            private broker, nothing leaves this PC
//   npm run selftest -- --live  through the public meeting servers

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
      const trace = await routed.wait((e) => e.event === 'trace', 50000);
      check(
        'a visitor behind a second router is reached through that router',
        !!trace && trace.live && trace.detours > 0,
        trace ? (trace.live ? trace.path : 'no path: ' + trace.why) : 'no report'
      );
      await new Promise((r) => setTimeout(r, 300));
      const logFile = join(routed.profile, 'connections.log');
      const log = existsSync(logFile) ? readFileSync(logFile, 'utf8') : '';
      check('the desk writes the path it used to its connection log', /  connected: own \S+ to \S+ \S+/.test(log), log.split('\n')[1] || 'no log');
      // which side writes to the other's outside address first follows from the desk's kind of network
      const firstTrace = host.events.find((e) => e.event === 'trace');
      check(
        'the side whose network needs it writes first',
        !!trace && trace.order === 'desk' && !!firstTrace && firstTrace.order === 'visitor' && /, this desk wrote first/.test(log),
        `a desk whose network moves its port: ${trace ? trace.order : 'no report'} first; one that keeps it: ${firstTrace ? firstTrace.order : 'no report'} first`
      );
      far.child.kill();

      // ---- a visitor on another network, known only by its outside address ----
      // No path can open here (this PC cannot reach itself by its outside address), which is
      // the point: the desk must be seen to write first and to say in its log what it tried.
      const lost = launch('far viewer', { ...brokerEnv, PERCH_TEST_CONNECT: `${routedReady.deskId}:${routedReady.password}`, PERCH_TEST_DETOUR: 'far' });
      const gaveUp = await routed.wait((e) => e.event === 'trace' && !e.live, 60000);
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
      const through = await doorDesk.wait((e) => e.event === 'trace', 50000);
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
      check('the log says the session came through the door', /  connected: door \S+ to outside \S+, through this desk's own door/.test(said), said.split('\n')[1] || 'no log');
    }
    doorDesk.child.kill();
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

  if (broker) {
    broker.aedes.close();
    broker.server.close();
    broker.tcp.close();
  }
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
